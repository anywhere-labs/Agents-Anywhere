import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { LocalRouter, Mesh, MeshCallError, Router } from "meshcall";

import { AgentsClient, LocalAdminClient } from "../generated/clients/index.js";
import { ConnectorHost } from "../src/host/connector-host.js";
import type { CallerIdentity } from "../src/common/caller.js";
import { AGENT_CATALOG } from "../src/runtime/agents/agent-catalog.js";
import { readAgentAuthStatus } from "../src/runtime/agents/agent-auth.js";
import { CcSwitchStore } from "../src/runtime/agents/cc-switch.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import {
  AA_MAGPIE_TOKENS_PROVIDER_ID,
  assertNotPortableMagpieDir,
  buildAaMagpieProviderId,
  buildMagpieEnv,
  findMagpieBinary,
  installManagedMagpie,
  isNativeModelForAgent,
  MAGPIE_SUPPORTED_AA_AGENT_IDS,
  MagpieGatewayManager,
  normalizeMagpieEndpointUrl,
  parseMagpieLsOutput,
  parseSha256Sums,
  probeAgentMagpieWiring,
  readRawProvidersFile,
  removeAaMagpieProvider,
  upsertAaMagpieProvider,
} from "../src/runtime/magpie/index.js";
import { AgentsService } from "../src/services/agents-service.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { LogStore } from "../src/storage/log-store.js";
import { StateDb } from "../src/storage/state-db.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

test("magpie constants: 15 supported agents, kilo/amp/auggie excluded, safe env & native model matching", () => {
  assert.equal(MAGPIE_SUPPORTED_AA_AGENT_IDS.length, 15);
  assert.ok(MAGPIE_SUPPORTED_AA_AGENT_IDS.includes("claude"));
  assert.ok(MAGPIE_SUPPORTED_AA_AGENT_IDS.includes("codex"));
  assert.ok(MAGPIE_SUPPORTED_AA_AGENT_IDS.includes("codebuddy"));
  assert.ok(MAGPIE_SUPPORTED_AA_AGENT_IDS.includes("dsh"));
  assert.ok(!MAGPIE_SUPPORTED_AA_AGENT_IDS.includes("kilo"));
  assert.ok(!MAGPIE_SUPPORTED_AA_AGENT_IDS.includes("amp"));
  assert.ok(!MAGPIE_SUPPORTED_AA_AGENT_IDS.includes("auggie"));

  assert.equal(buildAaMagpieProviderId("tokens-anywhere"), AA_MAGPIE_TOKENS_PROVIDER_ID);
  assert.equal(buildAaMagpieProviderId("My Relay #1"), "aa-my-relay-1");
  assert.equal(buildAaMagpieProviderId("aa-existing"), "aa-existing");

  const env = buildMagpieEnv({
    baseEnv: { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" },
    gatewayAddr: "127.0.0.1:43425",
  });
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.MAGPIE_NO_ACCOUNTS, "1");
  assert.equal(env.MAGPIE_NO_STATS, "1");
  assert.equal(env.NO_COLOR, "1");
  assert.equal(env.MAGPIE_ADDR, "127.0.0.1:43425");

  assert.equal(isNativeModelForAgent("claude", "aa-tokens-anywhere/claude-sonnet-4-6", ["/v1/messages"]), true);
  assert.equal(isNativeModelForAgent("claude", "aa-tokens-anywhere/gpt-5.4", ["/v1/responses"]), false);
  assert.equal(isNativeModelForAgent("codex", "aa-tokens-anywhere/gpt-5.4", ["/v1/responses"]), true);
  assert.equal(isNativeModelForAgent("codex", "aa-tokens-anywhere/claude-sonnet-4-6", ["/v1/messages"]), false);
  assert.equal(isNativeModelForAgent("opencode", "aa-tokens-anywhere/deepseek-chat", ["/v1/chat/completions"]), true);
});

test("magpie binary discovery: priority env > system > managed and portable-dir guard", () => {
  const tmp = makeTempDir("aa-magpie-bin-");
  try {
    const managedDir = path.join(tmp, "managed-bin");
    const pathDir = path.join(tmp, "sys-bin");
    const envDir = path.join(tmp, "env-bin");
    fs.mkdirSync(managedDir, { recursive: true });
    fs.mkdirSync(pathDir, { recursive: true });
    fs.mkdirSync(envDir, { recursive: true });

    const exe = process.platform === "win32" ? "magpie.exe" : "magpie";
    const managedBin = path.join(managedDir, exe);
    const sysBin = path.join(pathDir, exe);
    const envBin = path.join(envDir, exe);

    for (const p of [managedBin, sysBin, envBin]) {
      fs.writeFileSync(p, "#!/bin/sh\necho magpie 0.1.6465\n", { mode: 0o755 });
    }

    // 1. Env override wins.
    const rEnv = findMagpieBinary({
      managedPath: managedBin,
      homeDir: tmp,
      env: { PATH: pathDir, AA_MAGPIE_BIN: envBin },
    });
    assert.deepEqual(rEnv, { path: envBin, source: "env" });

    // 2. System PATH wins over managed.
    const rSys = findMagpieBinary({
      managedPath: managedBin,
      homeDir: tmp,
      env: { PATH: pathDir },
    });
    assert.deepEqual(rSys, { path: sysBin, source: "system" });

    // 3. Managed fallback when absent from PATH (and isolated home has no system bundle when mocked as linux).
    const rManaged = findMagpieBinary({
      managedPath: managedBin,
      homeDir: tmp,
      platform: "linux",
      env: { PATH: path.join(tmp, "empty") },
    });
    assert.deepEqual(rManaged, { path: managedBin, source: "managed" });

    // 4. Portable-mode safety guard refuses sibling `data/` or `.portable`.
    assert.doesNotThrow(() => assertNotPortableMagpieDir(managedBin));
    fs.mkdirSync(path.join(managedDir, "data"));
    assert.throws(() => assertNotPortableMagpieDir(managedBin), /portable/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("magpie installer: ModelScope gzipped mirror with SHA-256 verification and GitHub fallback on tamper", async () => {
  const tmp = makeTempDir("aa-magpie-dl-");
  const payload = Buffer.from("#!/bin/sh\necho 'magpie 0.1.9999'\n", "utf8");
  const goodSha = crypto.createHash("sha256").update(payload).digest("hex");
  const gzPayload = gzipSync(payload);
  const tamperedGz = gzipSync(Buffer.from("#!/bin/sh\necho evil\n", "utf8"));

  let mirrorMode: "ok" | "tampered" = "ok";
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (url === "/mirror/v0.1.9999/magpie-cli-linux-amd64.gz") {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(mirrorMode === "ok" ? gzPayload : tamperedGz);
      return;
    }
    if (url === "/mirror/v0.1.9999/magpie-cli-linux-amd64") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (url === "/github/SHA256SUMS") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`${goodSha}  magpie-cli-linux-amd64\n`);
      return;
    }
    if (url === "/github/magpie-cli-linux-amd64") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Parse SHA256SUMS helper check
    const parsedSums = parseSha256Sums(`${goodSha}  magpie-cli-linux-amd64\n`);
    assert.equal(parsedSums.get("magpie-cli-linux-amd64"), goodSha);

    // Case 1: ModelScope gzipped mirror succeeds and verifies SHA-256
    const dest1 = path.join(tmp, "bin1", "magpie");
    const stages: string[] = [];
    const res1 = await installManagedMagpie({
      version: "0.1.9999",
      platform: "linux",
      arch: "x64",
      destPath: dest1,
      mirrorBaseUrl: `${base}/mirror`,
      githubBaseUrl: `${base}/github`,
      skipVerifyExec: true,
      onProgress: (p) => stages.push(p.stage),
    });
    assert.equal(res1.downloadSource, "mirror");
    assert.equal(res1.sha256, goodSha);
    assert.deepEqual(fs.readFileSync(dest1), payload);
    assert.ok(stages.includes("downloading"));
    assert.ok(stages.includes("verifying"));
    assert.ok(stages.includes("installing"));

    // Case 2: Mirror serves tampered gzip -> SHA-256 rejected -> falls back to GitHub Release cleanly
    mirrorMode = "tampered";
    const dest2 = path.join(tmp, "bin2", "magpie");
    const res2 = await installManagedMagpie({
      version: "0.1.9999",
      platform: "linux",
      arch: "x64",
      destPath: dest2,
      mirrorBaseUrl: `${base}/mirror`,
      githubBaseUrl: `${base}/github`,
      skipVerifyExec: true,
    });
    assert.equal(res2.downloadSource, "github");
    assert.equal(res2.sha256, goodSha);
    assert.deepEqual(fs.readFileSync(dest2), payload);
    // Ensure no leaked `.tmp` files remain
    const leftovers = fs.readdirSync(path.dirname(dest2)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);

    // Case 3: Tampered hash everywhere fails cleanly and leaves no binary
    const dest3 = path.join(tmp, "bin3", "magpie");
    await assert.rejects(
      () =>
        installManagedMagpie({
          version: "0.1.9999",
          platform: "linux",
          arch: "x64",
          destPath: dest3,
          mirrorBaseUrl: `${base}/mirror`,
          githubBaseUrl: `${base}/github`,
          expectedSha256: "0".repeat(64),
          skipVerifyExec: true,
        }),
      /SHA-256 mismatch/,
    );
    assert.equal(fs.existsSync(dest3), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("magpie config-store: atomic upsert preserves user providers, orders responses key first, and refuses removing user providers", async () => {
  const tmp = makeTempDir("aa-magpie-cfg-");
  try {
    const cfgDir = path.join(tmp, "magpie");
    fs.mkdirSync(cfgDir, { recursive: true });
    // Pre-populate with a user's own Magpie provider + routing groups + custom fields.
    fs.writeFileSync(
      path.join(cfgDir, "providers.json"),
      JSON.stringify(
        {
          providers: [
            { id: "deepseek", name: "DeepSeek", preset: "deepseek", key: "sk-user-secret", chat: "https://api.deepseek.com/v1" },
          ],
          groups: [{ id: "coder", name: "Coder", models: ["deepseek/deepseek-chat"] }],
          order: ["deepseek"],
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    // URL normalization check
    assert.equal(normalizeMagpieEndpointUrl("anthropic", "https://api.tokens.cn/v1/messages/"), "https://api.tokens.cn");
    assert.equal(normalizeMagpieEndpointUrl("anthropic", "https://api.tokens.cn/v1"), "https://api.tokens.cn");
    assert.equal(normalizeMagpieEndpointUrl("responses", "https://api.tokens.cn/v1/responses"), "https://api.tokens.cn/v1");

    // Upsert multi-protocol Tokens Anywhere with shared key
    const ta = await upsertAaMagpieProvider(cfgDir, {
      source_provider_id: "tokens-anywhere",
      name: "Tokens Anywhere",
      default_api_key: "sk-ta-shared-key",
      endpoints: [
        { protocol: "chat", base_url: "https://api.tokens.cn/v1" },
        { protocol: "responses", base_url: "https://api.tokens.cn/v1" },
        { protocol: "anthropic", base_url: "https://api.tokens.cn/v1" },
        { protocol: "gemini", base_url: "https://api.tokens.cn/v1beta" },
      ],
      models: ["claude-sonnet-4-6", "gpt-5.4"],
    });
    assert.equal(ta.id, AA_MAGPIE_TOKENS_PROVIDER_ID);
    assert.equal(ta.managed_by_aa, true);
    assert.equal(ta.has_key, true);
    assert.equal(ta.searches, true);
    assert.equal(ta.endpoints.anthropic, "https://api.tokens.cn");
    assert.equal("key" in ta, false); // never exposes raw key

    // Upsert custom provider with separate per-protocol keys -> responses MUST be primary ahead of chat
    const multi = await upsertAaMagpieProvider(cfgDir, {
      source_provider_id: "relay-1",
      name: "My Relay",
      endpoints: [
        { protocol: "chat", base_url: "https://relay.example.com/v1", api_key: "sk-chat-only" },
        { protocol: "responses", base_url: "https://relay.example.com/v1", api_key: "sk-resp-only" },
        { protocol: "anthropic", base_url: "https://relay.example.com/v1", api_key: "sk-anth-only" },
      ],
    });
    assert.equal(multi.id, "aa-relay-1");

    const raw = readRawProvidersFile(cfgDir);
    assert.equal(raw.providers.length, 3);
    assert.equal(raw.providers[0]?.id, "deepseek");
    assert.equal(raw.providers[0]?.key, "sk-user-secret");
    assert.deepEqual(raw.order, ["deepseek"]);
    assert.equal(Array.isArray(raw.groups), true);

    const rawMulti = raw.providers.find((p) => p.id === "aa-relay-1")!;
    assert.equal(rawMulti.keyProtocol, "responses");
    assert.equal(rawMulti.key, "sk-resp-only");
    assert.equal(rawMulti.keys?.[0]?.protocol, "anthropic");
    assert.equal(rawMulti.keys?.[1]?.protocol, "chat");

    // Refuses removing user's own provider
    await assert.rejects(() => removeAaMagpieProvider(cfgDir, "deepseek"), /Refusing to remove non-AA/);

    // Removes AA provider cleanly
    assert.equal(await removeAaMagpieProvider(cfgDir, "aa-relay-1"), true);
    assert.equal(readRawProvidersFile(cfgDir).providers.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("magpie auth integration: wired Claude is authenticated only when gateway is running (placeholder token ignored)", async () => {
  const tmp = makeTempDir("aa-magpie-auth-");
  try {
    const claudeDir = path.join(tmp, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
          ANTHROPIC_AUTH_TOKEN: "magpie",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "aa-tokens-anywhere/claude-sonnet-4-6[1m]",
        },
      }),
    );

    const probe = probeAgentMagpieWiring("claude", { homeDir: tmp, gatewayUrl: "http://127.0.0.1:3425" });
    assert.equal(probe.wired, true);
    assert.equal(probe.active_model, "aa-tokens-anywhere/claude-sonnet-4-6");
    assert.equal(probe.active_provider_id, "aa-tokens-anywhere");

    const claudeCatalog = AGENT_CATALOG.find((a) => a.id === "claude")!;

    // Gateway running -> authenticated via provider
    const authed = await readAgentAuthStatus({
      agentId: "claude",
      catalogAgent: claudeCatalog,
      installed: true,
      homeDir: tmp,
      magpieAuth: {
        wired: true,
        gateway_running: true,
        authenticated: true,
        account_label: "Tokens Anywhere (Magpie)",
        active_model: "aa-tokens-anywhere/claude-sonnet-4-6",
        active_provider_id: "aa-tokens-anywhere",
      },
    });
    assert.equal(authed.status, "authenticated");
    assert.equal(authed.auth_method, "provider");
    assert.equal(authed.account_label, "Tokens Anywhere (Magpie)");

    // Gateway stopped -> unauthenticated with clear error (never fooled by ANTHROPIC_AUTH_TOKEN="magpie")
    const stopped = await readAgentAuthStatus({
      agentId: "claude",
      catalogAgent: claudeCatalog,
      installed: true,
      homeDir: tmp,
      magpieAuth: {
        wired: true,
        gateway_running: false,
        authenticated: false,
        account_label: "Tokens Anywhere (Magpie)",
        active_model: "aa-tokens-anywhere/claude-sonnet-4-6",
        active_provider_id: "aa-tokens-anywhere",
      },
    });
    assert.equal(stopped.status, "unauthenticated");
    assert.match(stopped.error ?? "", /Model gateway is not running/i);

    // `magpie ls` parser check
    const lsParsed = parseMagpieLsOutput(
      [
        "Claude Code       aa-tokens-anywhere/claude-sonnet-4-6[1m]  ~/.claude/settings.json",
        "Codex             —  ·  effort —                            ~/.codex/config.toml",
        "Antigravity CLI   magpie/aa-tokens-anywhere/gemini-2.5-pro  ~/.gemini/antigravity-cli/settings.json",
      ].join("\n"),
    );
    assert.equal(lsParsed.get("claude")?.activeModel, "aa-tokens-anywhere/claude-sonnet-4-6");
    assert.equal(lsParsed.get("codex")?.activeModel, null);
    assert.equal(lsParsed.get("antigravity")?.activeModel, "aa-tokens-anywhere/gemini-2.5-pro");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgentsService Magpie RPCs over LocalRouter: owner succeeds, unsupported kilo rejected, collaborator forbidden", async () => {
  const tmp = makeTempDir("aa-magpie-rpc-");
  const stateDb = new StateDb(tmp);
  const cacheDb = new CacheDb(tmp);
  const logStore = new LogStore(tmp);
  const ccSwitch = new CcSwitchStore(path.join(tmp, "cc-switch"));
  const port = await getFreePort();
  const magpie = new MagpieGatewayManager({
    homeDir: tmp,
    configDir: path.join(tmp, "cfg", "magpie"),
    gatewayAddr: `127.0.0.1:${port}`,
    binaryOverride: path.join(tmp, "nonexistent-magpie"),
    managedBinPath: path.join(tmp, "managed", "magpie"),
    platform: "linux",
    env: { PATH: path.join(tmp, "empty-path") },
  });
  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: tmp,
    logStore,
    ccSwitch,
    magpie,
    catalog: AGENT_CATALOG,
  });

  let activeCaller: CallerIdentity = {
    surface: "remote",
    kind: "remote_plain_client",
    clientId: "owner-1",
    role: "owner",
  };
  const agentsSvc = new AgentsService({
    hub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch,
    magpie,
    resolveCaller: () => activeCaller,
  });

  const router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router);
  serverMesh.mount(agentsSvc);
  const serving = await serverMesh.startServing({ instanceId: "dev-magpie-1", strict: true });
  const clientMesh = await Mesh.connect(router);
  const client = new AgentsClient(clientMesh, "dev-magpie-1");

  try {
    // 1. Owner reads status
    const st = await client.magpie_status();
    assert.equal(st.running, false);
    assert.equal(st.ownership, "stopped");
    assert.equal(st.supported_agents.length, 15);
    assert.ok(!st.supported_agents.includes("kilo"));

    // 2. Owner syncs provider & lists providers + models
    const synced = await client.magpie_sync_provider(
      "tokens-anywhere",
      null,
      "Tokens Anywhere",
      "sk-rpc-test-key",
      [
        { protocol: "anthropic", base_url: "https://api.tokens.cn/v1" },
        { protocol: "responses", base_url: "https://api.tokens.cn/v1" },
      ],
      ["claude-sonnet-4-6", "gpt-5.4"],
      undefined,
      true,
      undefined,
      false,
    );
    assert.equal(synced.id, AA_MAGPIE_TOKENS_PROVIDER_ID);
    assert.equal(synced.has_key, true);
    assert.equal(synced.searches, true);

    const listed = await client.magpie_list_providers();
    assert.equal(listed.providers.length, 1);
    assert.equal(listed.providers[0]?.id, AA_MAGPIE_TOKENS_PROVIDER_ID);

    const claudeModels = await client.magpie_list_models("claude");
    assert.equal(claudeModels.models.length, 2);
    // Native Claude model sorted first
    assert.equal(claudeModels.models[0]?.id, "aa-tokens-anywhere/claude-sonnet-4-6");
    assert.equal(claudeModels.models[0]?.native_match, true);
    assert.equal(claudeModels.models[1]?.id, "aa-tokens-anywhere/gpt-5.4");
    assert.equal(claudeModels.models[1]?.native_match, false);

    // 3. Unsupported agent (`kilo`) returns structured invalid_argument
    await assert.rejects(
      () => client.magpie_set_agent_model("kilo", "aa-tokens-anywhere/claude-sonnet-4-6"),
      (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
    );

    // 4. Collaborator & MCP callers are denied
    activeCaller = {
      surface: "remote",
      kind: "remote_plain_client",
      clientId: "collab-1",
      role: "collaborator",
    };
    await assert.rejects(
      () => client.magpie_status(),
      (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
    );
    activeCaller = {
      surface: "local",
      kind: "mcp",
      clientId: "mcp-1",
      role: "owner",
    };
    await assert.rejects(
      () => client.magpie_list_providers(),
      (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
    );

    // 5. Owner removes provider
    activeCaller = {
      surface: "remote",
      kind: "remote_plain_client",
      clientId: "owner-1",
      role: "owner",
    };
    const removed = await client.magpie_remove_provider(AA_MAGPIE_TOKENS_PROVIDER_ID);
    assert.equal(removed.removed, true);
    assert.equal((await client.magpie_list_providers()).providers.length, 0);
  } finally {
    await clientMesh.close().catch(() => undefined);
    await serving.close({ drain: false }).catch(() => undefined);
    await serverMesh.close().catch(() => undefined);
    await router.stop().catch(() => undefined);
    await magpie.dispose();
    await hub.dispose();
    cacheDb.close();
    stateDb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── Real-machine E2E sandbox test (runs automatically when Magpie is installed locally) ──────────────────────

const localMagpie = findMagpieBinary();

test(
  "real Magpie sandbox E2E: sync -> wire Claude & Codex -> live Anthropic & Responses passthrough -> attached coexistence -> clean teardown",
  { skip: !localMagpie ? "No local magpie binary installed" : false },
  async () => {
    const tmp = makeTempDir("aa-magpie-e2e-");
    const homeDir = path.join(tmp, "home");
    const xdgCfg = path.join(tmp, "cfg");
    const xdgCache = path.join(tmp, "cache");
    const configDir = path.join(xdgCfg, "magpie");
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".claude", "settings.json"), "{}\n");
    fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), "");

    // Mock upstream speaking BOTH native Anthropic Messages and native OpenAI Responses.
    const receivedRequests: Array<{ path: string; auth: string | undefined; xApiKey: string | undefined; model: string }> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { model?: string };
        receivedRequests.push({
          path: req.url ?? "",
          auth: req.headers.authorization,
          xApiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
          model: body.model ?? "",
        });
        if ((req.url ?? "").startsWith("/v1/messages")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "msg_mock_1",
              type: "message",
              role: "assistant",
              model: body.model ?? "claude-sonnet-4-6",
              content: [{ type: "text", text: "pong-anthropic" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 5, output_tokens: 3 },
            }),
          );
          return;
        }
        if ((req.url ?? "").startsWith("/v1/responses")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "resp_mock_1",
              object: "response",
              status: "completed",
              model: body.model ?? "gpt-5.4",
              output: [
                {
                  id: "msg_1",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "pong-responses" }],
                },
              ],
              usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;
    const gwPort = await getFreePort();
    const gwAddr = `127.0.0.1:${gwPort}`;

    const ownershipEvents: string[] = [];
    const manager1 = new MagpieGatewayManager({
      binaryOverride: localMagpie!.path,
      homeDir,
      configDir,
      cacheDir: xdgCache,
      gatewayAddr: gwAddr,
      onOwnershipChanged: (mode) => ownershipEvents.push(mode),
    });

    const manager2 = new MagpieGatewayManager({
      binaryOverride: localMagpie!.path,
      homeDir,
      configDir,
      cacheDir: xdgCache,
      gatewayAddr: gwAddr,
    });

    try {
      // 1. Sync Tokens Anywhere provider pointing at local mock upstream
      const synced = await manager1.syncProvider({
        source_provider_id: "tokens-anywhere",
        name: "Tokens Anywhere",
        default_api_key: "sk-e2e-real-upstream-key",
        endpoints: [
          { protocol: "anthropic", base_url: `http://127.0.0.1:${upstreamPort}/v1` },
          { protocol: "responses", base_url: `http://127.0.0.1:${upstreamPort}/v1` },
          { protocol: "chat", base_url: `http://127.0.0.1:${upstreamPort}/v1` },
        ],
        models: ["claude-sonnet-4-6", "gpt-5.4"],
        searches: true,
      });
      assert.equal(synced.id, AA_MAGPIE_TOKENS_PROVIDER_ID);

      // 2. Wire Claude Code -> automatically spawns managed `magpie serve`!
      const claudeRes = await manager1.setAgentModel("claude", `${AA_MAGPIE_TOKENS_PROVIDER_ID}/claude-sonnet-4-6`);
      assert.equal(claudeRes.gateway_running, true);
      assert.equal(claudeRes.agent.wired, true);
      assert.equal(manager1.isManagedRunning(), true);
      assert.ok(ownershipEvents.includes("managed"));

      const claudeSettings = JSON.parse(await fsp.readFile(path.join(homeDir, ".claude", "settings.json"), "utf8")) as {
        env?: Record<string, string>;
      };
      assert.equal(claudeSettings.env?.ANTHROPIC_BASE_URL, `http://${gwAddr}`);
      assert.equal(claudeSettings.env?.ANTHROPIC_AUTH_TOKEN, "magpie");

      // 3. Wire Codex -> reuses running managed gateway
      const codexRes = await manager1.setAgentModel("codex", `${AA_MAGPIE_TOKENS_PROVIDER_ID}/gpt-5.4`);
      assert.equal(codexRes.gateway_running, true);
      assert.equal(codexRes.agent.wired, true);
      const codexToml = await fsp.readFile(path.join(homeDir, ".codex", "config.toml"), "utf8");
      assert.match(codexToml, /model_provider\s*=\s*"magpie"/);

      // 4. Auth hint reports both Claude and Codex as authenticated via Magpie!
      const claudeHint = await manager1.readAuthHint("claude");
      assert.equal(claudeHint.authenticated, true);
      assert.equal(claudeHint.gateway_running, true);
      const codexHint = await manager1.readAuthHint("codex");
      assert.equal(codexHint.authenticated, true);

      // 5. Live `/v1/models` returns native_match accurately
      const claudeModels = await manager1.listModels("claude");
      assert.ok(claudeModels.some((m) => m.id === `${AA_MAGPIE_TOKENS_PROVIDER_ID}/claude-sonnet-4-6` && m.native_match));

      // 6. Real native Anthropic Messages passthrough through live `magpie serve`
      const anthResp = await fetch(`http://${gwAddr}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": "magpie",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: `${AA_MAGPIE_TOKENS_PROVIDER_ID}/claude-sonnet-4-6`,
          max_tokens: 32,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(anthResp.status, 200);
      const anthJson = (await anthResp.json()) as { content?: Array<{ text?: string }> };
      assert.equal(anthJson.content?.[0]?.text, "pong-anthropic");

      // 7. Real native OpenAI Responses passthrough through live `magpie serve`
      const respResp = await fetch(`http://${gwAddr}/v1/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer magpie",
        },
        body: JSON.stringify({
          model: `${AA_MAGPIE_TOKENS_PROVIDER_ID}/gpt-5.4`,
          input: "hi",
        }),
      });
      assert.equal(respResp.status, 200);
      const respJson = (await respResp.json()) as { output?: Array<{ content?: Array<{ text?: string }> }> };
      assert.equal(respJson.output?.[0]?.content?.[0]?.text, "pong-responses");

      // Verify BOTH hit our mock upstream on their NATIVE endpoints with the real API key (zero translation!)
      const anthHit = receivedRequests.find((r) => r.path.startsWith("/v1/messages"));
      assert.ok(anthHit, "expected native /v1/messages passthrough");
      assert.equal(anthHit.model, "claude-sonnet-4-6");
      assert.ok(
        anthHit.xApiKey === "sk-e2e-real-upstream-key" || anthHit.auth === "Bearer sk-e2e-real-upstream-key",
        "expected upstream key injected by Magpie",
      );

      const respHit = receivedRequests.find((r) => r.path.startsWith("/v1/responses"));
      assert.ok(respHit, "expected native /v1/responses passthrough");
      assert.equal(respHit.model, "gpt-5.4");
      assert.equal(respHit.auth, "Bearer sk-e2e-real-upstream-key");

      // 8. Coexistence test: second manager attaches cleanly and stopping it does NOT kill manager1's gateway!
      const st2 = await manager2.ensureRunning();
      assert.equal(st2.running, true);
      assert.equal(st2.ownership, "attached");
      assert.equal(manager2.isManagedRunning(), false);
      await manager2.stop();
      const stillAlive = await manager1.status();
      assert.equal(stillAlive.running, true);
      assert.equal(stillAlive.ownership, "managed");

      // 9. Reset Claude & Codex back to default
      const resetClaude = await manager1.setAgentModel("claude", null);
      assert.equal(resetClaude.agent.wired, false);
      const resetCodex = await manager1.setAgentModel("codex", "default");
      assert.equal(resetCodex.agent.wired, false);

      // 10. Explicit quit teardown stops managed `magpie serve` cleanly
      await manager1.dispose();
      const afterStop = await manager1.status();
      assert.equal(afterStop.running, false);
      assert.equal(afterStop.ownership, "stopped");
    } finally {
      await manager2.dispose();
      await manager1.dispose();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "ConnectorHost integrates Magpie lifecycle: LocalAdmin model_gateway_managed flips true on start and stops cleanly on host.stop()",
  { skip: !localMagpie ? "No local magpie binary installed" : false },
  async () => {
    const tmp = makeTempDir("aa-magpie-host-");
    const homeDir = path.join(tmp, "home");
    const configDir = path.join(tmp, "cfg", "magpie");
    const cacheDir = path.join(tmp, "cache");
    fs.mkdirSync(homeDir, { recursive: true });
    const gwPort = await getFreePort();
    const gwAddr = `127.0.0.1:${gwPort}`;

    const host = new ConnectorHost({
      dataDir: path.join(tmp, "data"),
      port: 0,
      mcpPort: 0,
      skipLock: true,
      skipMagpieAutoStart: true,
      enablePresence: false,
      magpieOptions: {
        binaryOverride: localMagpie!.path,
        homeDir,
        configDir,
        cacheDir,
        gatewayAddr: gwAddr,
      },
    });

    const ready = await host.start();
    const adminMesh = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token });
    const tunnelMesh = await Mesh.connect(new Router(ready.router_url), { tunnel: ready.local_tunnel.credential });
    const localAdmin = new LocalAdminClient(adminMesh);
    const agents = new AgentsClient(tunnelMesh, ready.local_tunnel.device_id);

    try {
      const s0 = await localAdmin.status();
      assert.equal(s0.model_gateway_managed, false);

      const started = await agents.magpie_start();
      assert.equal(started.running, true);
      assert.equal(started.ownership, "managed");

      const s1 = await localAdmin.status();
      assert.equal(s1.model_gateway_managed, true);

      // Stopping host must terminate the managed `magpie serve` child cleanly.
      await tunnelMesh.close().catch(() => undefined);
      await adminMesh.close().catch(() => undefined);
      await host.stop();

      // Verify port is no longer answering `/api/hello`.
      let stillAnswering = false;
      try {
        const res = await fetch(`http://${gwAddr}/api/hello`);
        stillAnswering = res.ok;
      } catch {
        stillAnswering = false;
      }
      assert.equal(stillAnswering, false, "managed magpie serve should stop when ConnectorHost stops");
    } finally {
      await tunnelMesh.close().catch(() => undefined);
      await adminMesh.close().catch(() => undefined);
      await host.stop().catch(() => undefined);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
