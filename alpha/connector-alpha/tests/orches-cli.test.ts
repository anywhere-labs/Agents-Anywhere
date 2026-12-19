import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../src/cli/cli-runner.js";
import { runOrchesCli } from "../src/cli/orches-cli.js";
import {
  EXIT_ORCHES_AUTH,
  EXIT_ORCHES_FORBIDDEN,
  EXIT_ORCHES_TIMEOUT,
  ORCHES_MCP_AUTH_FILE,
} from "../src/cli/orches-client.js";
import { ORCHES_SKILL_MD, ORCHES_SKILL_TOOLS_MD } from "../src/cli/orches-skill-bundle.js";
import { LOCAL_MCP_DISCOVERY_FILE } from "../src/runtime/mcp/local-mcp-server.js";
import { StateDb } from "../src/storage/state-db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = [
  path.resolve(__dirname, "..", "..", ".."),
  path.resolve(__dirname, "..", "..", "..", ".."),
].find((candidate) => existsSync(path.join(candidate, "skills", "agents-anywhere", "SKILL.md"))) ??
  path.resolve(__dirname, "..", "..", "..");

function createMemoryIo(inputText = "") {
  let stdoutText = "";
  let stderrText = "";
  const stdin = new PassThrough();
  if (inputText) stdin.end(inputText);
  else stdin.end();
  return {
    stdout: {
      write(chunk: string | Uint8Array) {
        stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    stderr: {
      write(chunk: string | Uint8Array) {
        stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    stdin,
    isTTY: false,
    out: () => stdoutText,
    err: () => stderrText,
  };
}

interface MockServerState {
  oauthRegisterCalls: number;
  oauthAuthorizeCalls: number;
  oauthTokenCalls: number;
  validMcpTokens: Set<string>;
  expireNextMcpCall: boolean;
  toolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  waitCallCount: number;
  url: string;
  close: () => Promise<void>;
}

async function startMockCloudMcpServer(): Promise<MockServerState> {
  let tokenCounter = 0;
  const state: MockServerState = {
    oauthRegisterCalls: 0,
    oauthAuthorizeCalls: 0,
    oauthTokenCalls: 0,
    validMcpTokens: new Set(),
    expireNextMcpCall: false,
    toolCalls: [],
    waitCallCount: 0,
    url: "",
    close: async () => undefined,
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (req.method === "POST" && req.url === "/oauth/register") {
      state.oauthRegisterCalls += 1;
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: `cli_${state.oauthRegisterCalls}` }));
      return;
    }

    if (req.method === "POST" && req.url === "/oauth/authorize") {
      state.oauthAuthorizeCalls += 1;
      if (req.headers.authorization !== "Bearer full_user_tok") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "full access required" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: `code_${state.oauthAuthorizeCalls}` }));
      return;
    }

    if (req.method === "POST" && req.url === "/oauth/token") {
      state.oauthTokenCalls += 1;
      tokenCounter += 1;
      const tok = `aamcp_test_${tokenCounter}`;
      state.validMcpTokens.add(tok);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: tok, token_type: "Bearer", expires_in: 3600 }));
      return;
    }

    if (req.method === "POST" && req.url === "/mcp") {
      const authHeader = req.headers.authorization ?? "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (state.expireNextMcpCall) {
        state.expireNextMcpCall = false;
        state.validMcpTokens.delete(bearer);
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "token_expired" }));
        return;
      }
      if (!state.validMcpTokens.has(bearer)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const rpc = JSON.parse(rawBody) as { id?: number; method?: string; params?: Record<string, unknown> };
      const reply = (result: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
      };

      if (rpc.method === "initialize") {
        reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "agents-anywhere-v3-mock", version: "3.0.0" },
        });
        return;
      }

      if (rpc.method === "tools/list") {
        reply({
          tools: [
            {
              name: "list_devices",
              description: "List authorized normal-mode devices",
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: "object",
                properties: {
                  presence: { type: "string", enum: ["online", "offline"] },
                  limit: { type: "integer" },
                },
              },
            },
            {
              name: "run_shell",
              description: "Execute a one-shot non-interactive shell command",
              annotations: { readOnlyHint: false },
              inputSchema: {
                type: "object",
                required: ["device_id", "command"],
                properties: {
                  device_id: { type: "string" },
                  command: { type: "string" },
                },
              },
            },
          ],
        });
        return;
      }

      if (rpc.method === "tools/call") {
        const name = String(rpc.params?.name ?? "");
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
        state.toolCalls.push({ name, arguments: args });

        const okJson = (payload: unknown) =>
          reply({ content: [{ type: "text", text: JSON.stringify(payload) }], isError: false });

        if (name === "list_devices") {
          okJson({
            devices: [
              { id: "11111111-1111-4111-8111-111111111111", name: "MacBook-Pro", platform: "darwin", presence: "online" },
              { id: "22222222-2222-4222-8222-222222222222", name: "Linux-Build", platform: "linux", presence: "online" },
            ],
            total: 2,
            offset: 0,
            limit: 50,
            has_more: false,
          });
          return;
        }
        if (name === "list_agents") {
          okJson({
            device_id: args.device_id,
            agents: [{ id: "codex", name: "Codex", status: "ready", auth_status: "authenticated", can_create_session: true }],
          });
          return;
        }
        if (name === "list_sessions") {
          okJson({
            sessions: [
              {
                id: "ses_alpha_001",
                title: "Refactor auth",
                agent: "codex",
                device_id: "11111111-1111-4111-8111-111111111111",
                device_name: "MacBook-Pro",
                cwd: "/repo",
                state: "idle",
                updated_at: new Date().toISOString(),
              },
            ],
            total: 1,
            offset: 0,
            limit: 20,
            has_more: false,
          });
          return;
        }
        if (name === "read_session") {
          okJson({
            session: {
              id: args.session_id,
              device_id: args.device_id,
              title: "Refactor auth",
              agent: "codex",
              status: "idle",
              read_only: false,
            },
            turns: [{ seq: 3, status: "completed", items: [{ role: "assistant", text: "Done!" }] }],
            pending_interactions: [],
            has_more: false,
          });
          return;
        }
        if (name === "create_session") {
          okJson({
            device_id: args.device_id,
            session_id: "ses_created_99",
            session: { id: "ses_created_99", device_id: args.device_id, status: "running" },
          });
          return;
        }
        if (name === "wait_session") {
          state.waitCallCount += 1;
          if (args.session_id === "ses_timeout") {
            okJson({
              session: { id: "ses_timeout", device_id: args.device_id, status: "running" },
              status: "running",
              settled: false,
              timed_out: true,
              turns: [],
            });
            return;
          }
          okJson({
            session: { id: args.session_id, device_id: args.device_id, status: "idle" },
            status: "idle",
            settled: true,
            timed_out: false,
            turns: [{ seq: 1, status: "completed", items: [{ role: "assistant", text: "All tests pass." }] }],
          });
          return;
        }
        if (name === "send_message") {
          if (args.session_id === "ses_locked") {
            reply({ content: [{ type: "text", text: "Session is read-only (locked_by_other_writer)" }], isError: true });
            return;
          }
          okJson({ device_id: args.device_id, session_id: args.session_id, outcome: "accepted" });
          return;
        }
        if (name === "read_file") {
          const offset = Number(args.offset_bytes ?? 0);
          if (offset === 0) {
            okJson({
              device_id: args.device_id,
              path: args.path,
              is_binary: false,
              content: "hello ",
              size_bytes: 11,
              offset_bytes: 0,
              bytes_read: 6,
              eof: false,
              next_offset_bytes: 6,
            });
            return;
          }
          okJson({
            device_id: args.device_id,
            path: args.path,
            is_binary: false,
            content: "world",
            size_bytes: 11,
            offset_bytes: 6,
            bytes_read: 5,
            eof: true,
          });
          return;
        }
        if (name === "run_shell") {
          const isFail = String(args.command ?? "").includes("exit 7");
          okJson({
            device_id: args.device_id,
            command: args.command,
            exit_code: isFail ? 7 : 0,
            timed_out: false,
            stdout: "line1\n",
            stderr: isFail ? "boom\n" : "",
            duration_ms: 12,
          });
          return;
        }
        okJson({ ok: true, echoed: args });
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  state.url = `http://127.0.0.1:${addr.port}`;
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}

function seedConnectorProfile(dataDir: string, serverUrl: string, accessLevel: "full" | "device"): void {
  const db = new StateDb(dataDir);
  try {
    const profileId = "prof_test_1";
    db.upsertProfileAuth(profileId, serverUrl, "user_1", {
      accessToken: accessLevel === "full" ? "full_user_tok" : "dev_user_tok",
      accessLevel,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      user: { id: "user_1", email: "dev@example.com", name: "Tester" },
    });
    db.setActiveProfileId(profileId);
  } finally {
    db.close();
  }
}

test("embedded Orches skill bundle stays strictly in sync with skills/agents-anywhere/", () => {
  const canonicalSkill = readFileSync(path.join(REPO_ROOT, "skills", "agents-anywhere", "SKILL.md"), "utf8");
  const canonicalTools = readFileSync(
    path.join(REPO_ROOT, "skills", "agents-anywhere", "references", "tools.md"),
    "utf8",
  );
  assert.equal(ORCHES_SKILL_MD, canonicalSkill);
  assert.equal(ORCHES_SKILL_TOOLS_MD, canonicalTools);
});

test("orches skill print/install/status auto-detects agent homes and supports --dry-run and --dir", async (t) => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "aa-orches-skill-"));
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }));
  mkdirSync(path.join(tmpHome, ".codex"), { recursive: true });

  // print
  const printIo = createMemoryIo();
  const printCode = await runOrchesCli(["skill", "print"], { ...printIo, homeDir: tmpHome });
  assert.equal(printCode, 0);
  assert.equal(printIo.out(), ORCHES_SKILL_MD);

  // dry-run install
  const dryIo = createMemoryIo();
  const dryCode = await runOrchesCli(["skill", "install", "--dry-run", "--json"], { ...dryIo, homeDir: tmpHome });
  assert.equal(dryCode, 0);
  const dryParsed = JSON.parse(dryIo.out()) as { ok: boolean; data: { entries: Array<{ id: string; status: string }> } };
  assert.equal(dryParsed.ok, true);
  assert.deepEqual(
    dryParsed.data.entries.map((e) => [e.id, e.status]),
    [
      ["agents", "would_install"],
      ["codex", "would_install"],
    ],
  );
  assert.equal(existsSync(path.join(tmpHome, ".agents", "skills", "agents-anywhere", "SKILL.md")), false);

  // real install
  const instIo = createMemoryIo();
  const instCode = await runOrchesCli(["skill", "install", "--json"], { ...instIo, homeDir: tmpHome });
  assert.equal(instCode, 0);
  assert.equal(existsSync(path.join(tmpHome, ".agents", "skills", "agents-anywhere", "SKILL.md")), true);
  assert.equal(existsSync(path.join(tmpHome, ".codex", "skills", "agents-anywhere", "references", "tools.md")), true);

  // second install is idempotent (`unchanged`)
  const inst2Io = createMemoryIo();
  await runOrchesCli(["skill", "install", "--json"], { ...inst2Io, homeDir: tmpHome });
  const inst2 = JSON.parse(inst2Io.out()) as { data: { entries: Array<{ status: string }> } };
  assert.equal(inst2.data.entries.every((e) => e.status === "unchanged"), true);

  // custom --dir
  const customDir = path.join(tmpHome, "my-skills");
  const customIo = createMemoryIo();
  assert.equal(await runOrchesCli(["skill", "install", "--dir", customDir], { ...customIo, homeDir: tmpHome }), 0);
  assert.equal(existsSync(path.join(customDir, "agents-anywhere", "SKILL.md")), true);
});

test("Orches CLI proxies Cloud /mcp using shared Connector full credentials, caches aamcp token, and re-provisions on 401", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-cloud-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const mock = await startMockCloudMcpServer();
  t.after(() => mock.close());

  seedConnectorProfile(dataDir, mock.url, "full");

  // 1. status probes initialize + tools/list & caches OAuth token at 0600
  const stIo = createMemoryIo();
  const stCode = await runOrchesCli(["--data-dir", dataDir, "status", "--json"], stIo);
  assert.equal(stCode, 0, stIo.err());
  const st = JSON.parse(stIo.out()) as { ok: boolean; mode: string; data: { ready: boolean; tool_count: number; mode: string } };
  assert.equal(st.ok, true);
  assert.equal(st.data.ready, true);
  assert.equal(st.data.mode, "cloud");
  assert.equal(st.data.tool_count, 2);
  assert.equal(mock.oauthTokenCalls, 1);
  if (process.platform !== "win32") {
    assert.equal(statSync(path.join(dataDir, ORCHES_MCP_AUTH_FILE)).mode & 0o777, 0o600);
  }

  // 2. Subsequent command reuses cached aamcp token (0 additional OAuth calls) and resolves fuzzy device name
  const agIo = createMemoryIo();
  const agCode = await runCli(["--data-dir", dataDir, "orches", "agents", "macbook", "--json"], agIo);
  assert.equal(agCode, 0, agIo.err());
  assert.equal(mock.oauthTokenCalls, 1, "should reuse cached cloud MCP token");
  const agParsed = JSON.parse(agIo.out()) as { ok: boolean; tool: string; data: { device_id: string } };
  assert.equal(agParsed.tool, "list_agents");
  assert.equal(agParsed.data.device_id, "11111111-1111-4111-8111-111111111111");

  // 3. On HTTP 401 from /mcp, Orches CLI transparently re-provisions once and succeeds
  mock.expireNextMcpCall = true;
  const devIo = createMemoryIo();
  const devCode = await runOrchesCli(["--data-dir", dataDir, "devices", "--presence", "online", "--json"], devIo);
  assert.equal(devCode, 0, devIo.err());
  assert.equal(mock.oauthTokenCalls, 2, "should re-provision after 401");

  // 4. `orches use macbook` saves default device, enabling 1-arg commands and omitted device
  const useIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "use", "macbook"], useIo), 0);
  const read1ArgIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "sessions", "read", "ses_alpha", "--json"], read1ArgIo), 0);
  const read1Arg = JSON.parse(read1ArgIo.out()) as { data: { session: { id: string; device_id: string } } };
  assert.equal(read1Arg.data.session.id, "ses_alpha_001");
  assert.equal(read1Arg.data.session.device_id, "11111111-1111-4111-8111-111111111111");

  // 5. `sessions create --prompt ... --wait` creates and waits in one command
  const createIo = createMemoryIo();
  assert.equal(
    await runOrchesCli(
      ["--data-dir", dataDir, "sessions", "create", "codex", "-C", "/repo", "-p", "Run tests", "--wait", "--json"],
      createIo,
    ),
    0,
  );
  const createRes = JSON.parse(createIo.out()) as { data: { session_id: string; wait_result: { settled: boolean } } };
  assert.equal(createRes.data.session_id, "ses_created_99");
  assert.equal(createRes.data.wait_result.settled, true);

  // 6. `sessions wait` timeout returns EXIT_ORCHES_TIMEOUT (124) while still emitting JSON payload
  const toIo = createMemoryIo();
  const toCode = await runOrchesCli(
    ["--data-dir", dataDir, "sessions", "wait", "11111111-1111-4111-8111-111111111111", "ses_timeout", "--timeout", "1", "--json"],
    toIo,
  );
  assert.equal(toCode, EXIT_ORCHES_TIMEOUT);
  assert.equal(JSON.parse(toIo.out()).data.timed_out, true);

  // 7. `sessions send` on locked session returns EXIT_ORCHES_FORBIDDEN (4)
  const lockIo = createMemoryIo();
  const lockCode = await runOrchesCli(
    ["--data-dir", dataDir, "sessions", "send", "11111111-1111-4111-8111-111111111111", "ses_locked", "hi", "--json"],
    lockIo,
  );
  assert.equal(lockCode, EXIT_ORCHES_FORBIDDEN);

  // 8. `files read --all -o <file>` auto-paginates across chunks
  const outFile = path.join(dataDir, "downloaded.txt");
  const frIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "files", "read", "/tmp/hello.txt", "--all", "-o", outFile], frIo), 0);
  assert.equal(readFileSync(outFile, "utf8"), "hello world");

  // 9. `exec` propagates remote stdout, stderr, and non-zero exit code in default mode
  const exOkIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "exec", "--", "echo", "ok"], exOkIo), 0);
  assert.equal(exOkIo.out(), "line1\n");

  const exFailIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "exec", "--", "exit 7"], exFailIo), 7);
  assert.equal(exFailIo.err(), "boom\n");

  // 10. `call` supports ergonomic key=value & key:=json pairs
  const callIo = createMemoryIo();
  assert.equal(
    await runOrchesCli(["--data-dir", dataDir, "call", "list_devices", "presence=online", "limit:=5", "--json"], callIo),
    0,
  );
  const lastCall = mock.toolCalls[mock.toolCalls.length - 1]!;
  assert.equal(lastCall.name, "list_devices");
  assert.deepEqual(lastCall.arguments, { presence: "online", limit: 5 });

  // 11. `tools <name>` shows detailed schema without errors
  const toolIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "tools", "run_shell"], toolIo), 0);
  assert.match(toolIo.out(), /device_id\*/);
  assert.match(toolIo.out(), /orches call run_shell/);
});

test("device-tier account falls back cleanly to Local MCP in auto mode and gives exit 3 with hint on --cloud", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-local-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const mock = await startMockCloudMcpServer();
  t.after(() => mock.close());

  seedConnectorProfile(dataDir, mock.url, "device");

  // --cloud with device-tier session -> EXIT_ORCHES_AUTH (3) with actionable hint
  const cloudErrIo = createMemoryIo();
  const cloudErrCode = await runOrchesCli(["--data-dir", dataDir, "--cloud", "devices", "--json"], cloudErrIo);
  assert.equal(cloudErrCode, EXIT_ORCHES_AUTH);
  const cloudErr = JSON.parse(cloudErrIo.out()) as { ok: false; error: { code: string; hint?: string } };
  assert.equal(cloudErr.error.code, "full_access_required");
  assert.match(cloudErr.error.hint ?? "", /orches login/);

  // Seed local-mcp.json pointing at mock `/mcp` with a valid local token
  mock.validMcpTokens.add("aamcp_local_xyz");
  writeFileSync(
    path.join(dataDir, LOCAL_MCP_DISCOVERY_FILE),
    JSON.stringify({
      v: 1,
      pid: process.pid,
      url: `${mock.url}/mcp`,
      token: "aamcp_local_xyz",
      device_id: "local_dev_1",
      device_name: "This Mac",
      updated_at: new Date().toISOString(),
    }),
  );

  // Auto mode transparently falls back to Local MCP!
  const localIo = createMemoryIo();
  const localCode = await runOrchesCli(["--data-dir", dataDir, "devices", "--json"], localIo);
  assert.equal(localCode, 0, localIo.err());
  const localRes = JSON.parse(localIo.out()) as { ok: boolean; mode: string };
  assert.equal(localRes.ok, true);
  assert.equal(localRes.mode, "local");
});

test("orches login defaults to --access-level full, logout --cache-only keeps connector login, and typos suggest commands", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-misc-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeFileSync(path.join(dataDir, ORCHES_MCP_AUTH_FILE), JSON.stringify({ v: 1 }));

  let capturedDelegateArgv: readonly string[] | null = null;
  const loginIo = createMemoryIo();
  const loginCode = await runOrchesCli(["--data-dir", dataDir, "login", "--server", "https://aa.test"], {
    ...loginIo,
    delegateConnectorCli: async (argv) => {
      capturedDelegateArgv = argv;
      return 0;
    },
  });
  assert.equal(loginCode, 0);
  assert.deepEqual(capturedDelegateArgv, [
    "--data-dir",
    dataDir,
    "login",
    "--server",
    "https://aa.test",
    "--access-level",
    "full",
  ]);
  assert.equal(existsSync(path.join(dataDir, ORCHES_MCP_AUTH_FILE)), false, "login should clear stale MCP cache");

  // logout --cache-only clears cache without invoking Connector logout
  writeFileSync(path.join(dataDir, ORCHES_MCP_AUTH_FILE), JSON.stringify({ v: 1 }));
  let logoutCalled = false;
  const outIo = createMemoryIo();
  assert.equal(
    await runOrchesCli(["--data-dir", dataDir, "logout", "--cache-only"], {
      ...outIo,
      delegateConnectorCli: async () => {
        logoutCalled = true;
        return 0;
      },
    }),
    0,
  );
  assert.equal(logoutCalled, false);
  assert.equal(existsSync(path.join(dataDir, ORCHES_MCP_AUTH_FILE)), false);

  // Fuzzy suggestion on typo
  const typoIo = createMemoryIo();
  const typoCode = await runOrchesCli(["devies"], typoIo);
  assert.equal(typoCode, 2);
  assert.match(typoIo.err(), /Did you mean 'orches devices'\?/);

  // Completion scripts
  for (const sh of ["zsh", "bash", "fish"]) {
    const compIo = createMemoryIo();
    assert.equal(await runOrchesCli(["completion", sh], compIo), 0);
    assert.match(compIo.out(), /orches/);
  }
});

test("TS Orches CLI supports short handles, list index, implicit last session, write ambiguity guard, and idempotency keys", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-handles-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const sid1 = "antigravity:d916ffa1-e0f3-46f2-8df5-4aa01d95b54e";
  const sid2 = "antigravity:d916ffb2-e0f3-46f2-8df5-4aa01d95b54e";
  const sid3 = "codex:c0de1234-1111-2222-3333-444444444444";
  const devMac = "11111111-1111-4111-8111-111111111111";
  const devGpu = "22222222-2222-4222-8222-222222222222";

  const sentByKey = new Map<string, Record<string, unknown>>();
  let sendCount = 0;
  let lastSentArgs: Record<string, unknown> = {};

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const reply = (result: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
    };
    if (rpc.method === "initialize") {
      reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "3.0.0" } });
      return;
    }
    const name = String(rpc.params?.name ?? "");
    const args = rpc.params?.arguments ?? {};
    const ok = (payload: unknown) => reply({ content: [{ type: "text", text: JSON.stringify(payload) }], isError: false });

    if (name === "list_devices") {
      ok({
        devices: [
          { id: devMac, name: "mac", platform: "macos", presence: "online" },
          { id: devGpu, name: "gpu-box", platform: "linux", presence: "online" },
        ],
        total: 2,
      });
      return;
    }
    if (name === "list_sessions") {
      ok({
        sessions: [
          { id: sid1, title: "aa 全站", agent: "antigravity", device_id: devMac, device_name: "mac", state: "idle", updated_at: new Date().toISOString() },
          { id: sid2, title: "Dup Build", agent: "antigravity", device_id: devMac, device_name: "mac", state: "idle", updated_at: new Date().toISOString() },
          { id: sid3, title: "Dup Build", agent: "codex", device_id: devGpu, device_name: "gpu-box", state: "idle", updated_at: new Date().toISOString() },
        ],
        total: 3,
        offset: 0,
        has_more: false,
      });
      return;
    }
    if (name === "read_session") {
      const sid = String(args.session_id ?? "");
      ok({
        session: { id: sid, device_id: args.device_id, title: sid === sid1 ? "aa 全站" : "Dup Build", agent: "antigravity", status: "idle" },
        turns: [{ seq: 1, status: "completed", items: [{ role: "assistant", text: "ready" }] }],
      });
      return;
    }
    if (name === "send_message") {
      lastSentArgs = args;
      const key = String(args.client_msg_id ?? "");
      if (key && sentByKey.has(key)) {
        ok({ outcome: "started", client_msg_id: key, deduplicated: true });
        return;
      }
      sendCount += 1;
      const payload = { outcome: "started", client_msg_id: key };
      if (key) sentByKey.set(key, payload);
      ok(payload);
      return;
    }
    ok({ ok: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const endpoint = `http://127.0.0.1:${addr.port}/mcp`;
  const baseArgs = ["--data-dir", dataDir, "--endpoint", endpoint, "--token", "tok_test"];

  // 1. sessions list prints handles s1..s3, shortened IDs, and canonical aa:// links; --json preserves full ID
  const lsIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "sessions"], lsIo), 0, lsIo.err());
  assert.match(lsIo.out(), /\bs1\b/);
  assert.match(lsIo.out(), /antigravity:d916ffa1\b/);
  assert.equal(
    lsIo.out().includes(`aa://sessions/${devMac}/${encodeURIComponent(sid1)}`),
    true,
  );
  // Display SESSION column stays shortened (only the canonical aa:// link carries the full encoded UUID)
  assert.equal(lsIo.out().includes(sid1), false);

  const lsJsonIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "sessions", "--json"], lsJsonIo), 0);
  assert.equal(lsJsonIo.out().includes(sid1), true);
  assert.equal(lsJsonIo.out().includes('"handle":"s1"'), true);

  // 2. List index `1`, implicit last session (0 args), prefix, and title all resolve
  const readIdxIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "sessions", "read", "1"], readIdxIo), 0, readIdxIo.err());
  assert.match(readIdxIo.out(), /session=s1 \(antigravity:d916ffa1\)/);

  const readImplicitIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "sessions", "read"], readImplicitIo), 0, readImplicitIo.err());
  assert.match(readImplicitIo.out(), /aa 全站/);

  const readTitleIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "sessions", "read", "aa 全站"], readTitleIo), 0, readTitleIo.err());
  assert.match(readTitleIo.out(), /session=s1/);

  // 3. Implicit last-session stdin send (`-`) strips trailing newline, auto-generates client_msg_id, echoes full target
  const sendStdinIo = createMemoryIo("hello with `backticks`\n");
  assert.equal(await runOrchesCli([...baseArgs, "sessions", "send", "-"], sendStdinIo), 0, sendStdinIo.err());
  assert.equal(lastSentArgs.text, "hello with `backticks`");
  assert.match(sendStdinIo.out(), /Sent message to "aa 全站" \(s1 · antigravity:d916ffa1\) on mac \(client_msg_id: msg_/);

  // 4. Bare handle without message text is refused instead of sent as text
  const bareHandleIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "sessions", "send", "s1"], bareHandleIo), 2);
  assert.match(bareHandleIo.err(), /Missing message text/);

  // 5. Explicit --client-msg-id deduplicates on retry
  const beforeCount = sendCount;
  const retry1Io = createMemoryIo();
  assert.equal(
    await runOrchesCli([...baseArgs, "sessions", "send", "s1", "ping", "--client-msg-id", "msg_ts_1"], retry1Io),
    0,
  );
  const retry2Io = createMemoryIo();
  assert.equal(
    await runOrchesCli([...baseArgs, "sessions", "send", "s1", "ping", "--client-msg-id", "msg_ts_1"], retry2Io),
    0,
  );
  assert.equal(sendCount, beforeCount + 1);
  assert.match(retry2Io.out(), /already delivered \(deduplicated\)/);

  // 6. Write ambiguity guard refuses ambiguous title and lists candidate handles
  const ambigIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "sessions", "send", "Dup Build", "hi"], ambigIo), 2);
  assert.equal(sendCount, beforeCount + 1);
  assert.match(ambigIo.err(), /ambiguous/i);
  assert.match(ambigIo.err(), /\[s2\]/);
  assert.match(ambigIo.err(), /\[s3\]/);
});

test("TS Orches CLI validates --timeout and --after-turn BEFORE making any RPC calls on sessions create/send", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-cli-preval-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const rpcCalls: string[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    const rpc = JSON.parse(raw) as { id?: unknown; params?: { name?: string } };
    rpcCalls.push(rpc.params?.name ?? "unknown");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }], isError: false },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const baseArgs = [
    "--data-dir",
    dataDir,
    "--endpoint",
    `http://127.0.0.1:${addr.port}/mcp`,
    "--token",
    "tok_test",
  ];

  const badSendTimeout = createMemoryIo();
  assert.equal(
    await runOrchesCli([...baseArgs, "sessions", "send", "s1", "hello", "--wait", "--timeout", "0"], badSendTimeout),
    2,
  );
  assert.match(badSendTimeout.err(), /--timeout/);
  assert.deepEqual(rpcCalls, [], "invalid --timeout on sessions send must make 0 RPC calls");

  const badSendAfterTurn = createMemoryIo();
  assert.equal(
    await runOrchesCli([...baseArgs, "sessions", "send", "s1", "hello", "--after-turn", "-1"], badSendAfterTurn),
    2,
  );
  assert.match(badSendAfterTurn.err(), /--after-turn/);
  assert.deepEqual(rpcCalls, [], "invalid --after-turn on sessions send must make 0 RPC calls");

  const badCreateTimeout = createMemoryIo();
  assert.equal(
    await runOrchesCli(
      [...baseArgs, "sessions", "create", "mac", "codex", "--prompt", "hi", "--wait", "--timeout", "0"],
      badCreateTimeout,
    ),
    2,
  );
  assert.match(badCreateTimeout.err(), /--timeout/);
  assert.deepEqual(rpcCalls, [], "invalid --timeout on sessions create must make 0 RPC calls");

  const badCreateSelection = createMemoryIo();
  assert.equal(
    await runOrchesCli(
      [...baseArgs, "sessions", "create", "mac", "codex", "--selection", "broken"],
      badCreateSelection,
    ),
    2,
  );
  assert.match(badCreateSelection.err(), /--selection/);
  assert.deepEqual(rpcCalls, [], "invalid --selection on sessions create must make 0 RPC calls");
});
