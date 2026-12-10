import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh, MeshCallError } from "meshcall";

import { AGENT_CATALOG, findCatalogAgent, scanAgents } from "../src/runtime/agents/agent-catalog.js";
import { readAgentAuthStatus, runAgentSignOut } from "../src/runtime/agents/agent-auth.js";
import { CcSwitchStore } from "../src/runtime/agents/cc-switch.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { AgentsService } from "../src/services/agents-service.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("scanAgents probes real install tool availability and missing npx launcher", async (t) => {
  const dir = makeTempDir(t, "aa-scan-tools-");
  const cacheDb = new CacheDb(dir);
  t.after(() => cacheDb.close());

  const entries = await scanAgents({
    catalog: AGENT_CATALOG,
    customAgents: [],
    cacheDb,
    platform: "macos",
    probeBinary: async (programs) => {
      if (programs[0] === "pi") return { path: "/usr/local/bin/pi", version: "1.0.0" };
      if (programs[0] === "claude") return { path: "/usr/local/bin/claude", version: "2.0.0" };
      return { path: undefined, version: null };
    },
    probeTool: async (tool) => tool === "curl",
  });

  const claude = entries.find((e) => e.agent_id === "claude")!;
  assert.equal(claude.installed, true);
  assert.equal(claude.missing, null, "native claude does not require npx");
  assert.equal(claude.install_methods.find((m) => m.id === "script")?.available, true);
  assert.equal(claude.install_methods.find((m) => m.id === "brew")?.available, false);
  assert.equal(claude.install_methods.find((m) => m.id === "npm")?.available, false);

  const pi = entries.find((e) => e.agent_id === "pi")!;
  assert.equal(pi.installed, true);
  assert.equal(pi.missing, "npx", "installed npm-adapter agent reports missing npx when unavailable");
});

test("CcSwitchStore editing Antigravity provider model updates gateway.models and creates gateway when missing", (t) => {
  const dir = makeTempDir(t, "aa-agy-cc-");
  const agyConfigPath = path.join(dir, "config.json");
  const store = new CcSwitchStore(path.join(dir, "cc-switch"), { agyConfigPath });

  // 1. Created without model, then edited to add model -> must populate gateway + models.available
  const created = store.save("agy", {
    name: "Gateway A",
    baseUrl: "https://gw.example.com",
    apiKey: "sk-agy-1",
  });
  store.switch("agy", created.id);
  let live = JSON.parse(readFileSync(agyConfigPath, "utf8")) as Record<string, unknown>;
  assert.equal(live.models, undefined);

  const withModel = store.save(
    "agy",
    { name: "Gateway A", baseUrl: "https://gw.example.com", model: "gemini-3-pro" },
    created.id,
  );
  assert.equal(withModel.model, "gemini-3-pro");
  live = JSON.parse(readFileSync(agyConfigPath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(live.models, { default: "gemini-3-pro", available: ["gemini-3-pro"] });

  // 2. Edited to another model -> replaces single default model cleanly in models.available
  const changed = store.save(
    "agy",
    { name: "Gateway A", baseUrl: "https://gw.example.com", model: "gemini-4-pro" },
    created.id,
  );
  assert.equal(changed.model, "gemini-4-pro");
  live = JSON.parse(readFileSync(agyConfigPath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(live.models, { default: "gemini-4-pro", available: ["gemini-4-pro"] });

  // 3. Clearing model removes models block cleanly
  const cleared = store.save(
    "agy",
    { name: "Gateway A", baseUrl: "https://gw.example.com", model: "" },
    created.id,
  );
  assert.equal(cleared.model, undefined);
  live = JSON.parse(readFileSync(agyConfigPath, "utf8")) as Record<string, unknown>;
  assert.equal(live.models, undefined);
});

test("readAgentAuthStatus parses claude, codex, cursor, minimax, opencode, pi and antigravity", async () => {
  const claude = await readAgentAuthStatus({
    agentId: "claude",
    catalogAgent: findCatalogAgent(AGENT_CATALOG, "claude"),
    installed: true,
    program: "/bin/claude",
    execCommand: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, authMethod: "oauth_token", email: "user@example.com" }),
      stderr: "",
    }),
  });
  assert.equal(claude.status, "authenticated");
  assert.equal(claude.account_label, "user@example.com");
  assert.equal(claude.auth_method, "oauth_token");
  assert.equal(claude.can_sign_in, true);
  assert.equal(claude.can_sign_out, true);

  const codex = await readAgentAuthStatus({
    agentId: "codex",
    catalogAgent: findCatalogAgent(AGENT_CATALOG, "codex"),
    installed: true,
    program: "/bin/codex",
    execCommand: async () => ({ exitCode: 0, stdout: "Logged in using ChatGPT\n", stderr: "" }),
  });
  assert.equal(codex.status, "authenticated");
  assert.equal(codex.account_label, "ChatGPT");
  assert.equal(codex.auth_method, "chatgpt");
  assert.equal(codex.can_sign_out, true);

  const cursorOut = await readAgentAuthStatus({
    agentId: "cursor",
    catalogAgent: findCatalogAgent(AGENT_CATALOG, "cursor"),
    installed: true,
    program: "/bin/cursor-agent",
    execCommand: async () => ({ exitCode: 1, stdout: "Not logged in\n", stderr: "" }),
  });
  assert.equal(cursorOut.status, "unauthenticated");
  assert.equal(cursorOut.can_sign_in, true);
  assert.equal(cursorOut.can_sign_out, true);

  const minimax = await readAgentAuthStatus({
    agentId: "minimax",
    catalogAgent: findCatalogAgent(AGENT_CATALOG, "minimax"),
    installed: true,
    program: "/bin/mcode",
    execCommand: async () => ({
      exitCode: 0,
      stdout: "* minimax_oauth\tactive\tmanaged login\n  minimax_api\tenabled\tno key\n",
      stderr: "",
    }),
  });
  assert.equal(minimax.status, "authenticated");
  assert.equal(minimax.account_label, "MiniMax OAuth");
  assert.equal(minimax.can_sign_out, true);

  const opencode = await readAgentAuthStatus({
    agentId: "opencode",
    catalogAgent: findCatalogAgent(AGENT_CATALOG, "opencode"),
    installed: true,
    program: "/bin/opencode",
    readTextFile: async () => JSON.stringify({ anthropic: { type: "api" }, openai: { type: "oauth" } }),
  });
  assert.equal(opencode.status, "authenticated");
  assert.equal(opencode.account_label, "anthropic, openai");
  assert.equal(opencode.can_sign_in, true);
  assert.equal(opencode.can_sign_out, false);

  const agy = await readAgentAuthStatus({
    agentId: "antigravity",
    catalogAgent: findCatalogAgent(AGENT_CATALOG, "antigravity"),
    installed: true,
    program: "/bin/agy",
    cachedUsage: { agent: "antigravity", status: "ok", plan: "Pro", windows: [], queriedAt: Date.now() },
  });
  assert.equal(agy.status, "authenticated");
  assert.equal(agy.account_label, "Pro");
  assert.equal(agy.can_sign_in, true);
  assert.equal(agy.can_sign_out, true);
});

test("runAgentSignOut executes CLI logout or ACP logout and rejects unsupported agents", async () => {
  const ran: Array<{ cmd: string; args: readonly string[] }> = [];
  const res = await runAgentSignOut({
    agentId: "claude",
    catalogAgent: findCatalogAgent(AGENT_CATALOG, "claude"),
    program: "/custom/claude",
    execCommand: async (cmd, args) => {
      ran.push({ cmd, args });
      return { exitCode: 0, stdout: "Logged out\n", stderr: "" };
    },
  });
  assert.deepEqual(ran, [{ cmd: "/custom/claude", args: ["auth", "logout"] }]);
  assert.equal(res.message, "Logged out");

  let acpCalled = false;
  await runAgentSignOut({
    agentId: "antigravity",
    catalogAgent: findCatalogAgent(AGENT_CATALOG, "antigravity"),
    acpLogout: async () => {
      acpCalled = true;
    },
  });
  assert.equal(acpCalled, true);

  await assert.rejects(
    () =>
      runAgentSignOut({
        agentId: "pi",
        catalogAgent: findCatalogAgent(AGENT_CATALOG, "pi"),
        program: "/bin/pi",
      }),
    (err: unknown) => (err as { reason?: string }).reason === "sign_out_unsupported",
  );
});

test("AgentsService returns subscription_usage.extra and wires auth_status + sign_out", async (t) => {
  const dir = makeTempDir(t, "aa-svc-auth-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  const ccSwitch = new CcSwitchStore(path.join(dir, "cc-switch"));
  t.after(() => {
    cacheDb.close();
    stateDb.close();
  });

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    ccSwitch,
    tickIntervalMs: 0,
    probeBinary: async (programs) =>
      programs[0] === "claude" ? { path: "/usr/local/bin/claude", version: "2.1.0" } : { path: undefined, version: null },
    probeTool: async () => true,
  });
  t.after(() => hub.dispose());

  let signedOutCalls = 0;
  const svc = new AgentsService({
    hub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch,
    usageReader: async (agent) => ({
      agent,
      status: "ok",
      plan: "Max 20x",
      windows: [{ name: "five_hour", usedPercent: 25 }],
      extra: { enabled: true, monthlyLimit: 200, used: 14.5, currency: "USD" },
      queriedAt: 1_700_000_000_000,
    }),
    authStatusReader: async ({ agentId }) => ({
      agent_id: agentId,
      status: signedOutCalls > 0 ? "unauthenticated" : "authenticated",
      account_label: signedOutCalls > 0 ? null : "dev@example.com",
      auth_method: signedOutCalls > 0 ? null : "oauth_token",
      can_sign_in: true,
      can_sign_out: agentId === "claude",
      error: null,
    }),
    signOutRunner: async () => {
      signedOutCalls += 1;
      return { message: "Signed out" };
    },
  });

  const router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router);
  serverMesh.mount(svc, { instanceId: "dev-auth", accessLog: false, strict: true });
  await serverMesh.startServing();
  const clientMesh = new Mesh(router);
  await clientMesh.connect();
  t.after(async () => {
    await clientMesh.close();
    await serverMesh.close();
    await router.close();
  });

  const usage = await clientMesh.unary<{ agent_id: string }, { usage: { extra: { enabled: boolean; monthly_limit: number; used: number; currency: string } | null } }>(
    "aa.v3.Agents",
    "subscription_usage",
    { agent_id: "claude" },
    { instance: "dev-auth" },
  );
  assert.deepEqual(usage.usage.extra, { enabled: true, monthly_limit: 200, used: 14.5, currency: "USD" });

  const statusBefore = await clientMesh.unary<{ agent_id: string }, { status: string; account_label: string | null; can_sign_out: boolean }>(
    "aa.v3.Agents",
    "auth_status",
    { agent_id: "claude" },
    { instance: "dev-auth" },
  );
  assert.equal(statusBefore.status, "authenticated");
  assert.equal(statusBefore.account_label, "dev@example.com");
  assert.equal(statusBefore.can_sign_out, true);

  const out = await clientMesh.unary<{ agent_id: string }, { signed_out: boolean; message: string | null }>(
    "aa.v3.Agents",
    "sign_out",
    { agent_id: "claude" },
    { instance: "dev-auth" },
  );
  assert.equal(out.signed_out, true);
  assert.equal(out.message, "Signed out");
  assert.equal(cacheDb.getSubscriptionUsage("claude"), null, "sign_out invalidates usage cache");

  await assert.rejects(
    () => clientMesh.unary("aa.v3.Agents", "sign_out", { agent_id: "pi" }, { instance: "dev-auth" }),
    (err: unknown) => err instanceof MeshCallError && (err.details as { reason?: string })?.reason === "sign_out_unsupported",
  );
});
