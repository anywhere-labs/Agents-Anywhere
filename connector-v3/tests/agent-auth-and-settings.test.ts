import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh, MeshCallError } from "meshcall";

import { AGENT_CATALOG, findCatalogAgent, isNodeVersionAtLeast, resolveAgentLaunchSpec, scanAgents } from "../src/runtime/agents/agent-catalog.js";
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
      if (programs[0] === "pi") return { path: "/usr/local/bin/pi", version: "1.10.0" };
      if (programs[0] === "amp") return { path: "/usr/local/bin/amp", version: "1.0.0" };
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
  assert.equal(pi.missing, null, "native pi does not require npx");

  const amp = entries.find((e) => e.agent_id === "amp")!;
  assert.equal(amp.installed, true);
  assert.equal(amp.missing, "npx", "installed npm-adapter agent reports missing npx when unavailable");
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

  const qoderCatalog = findCatalogAgent(AGENT_CATALOG, "qoder");
  assert.ok(qoderCatalog);
  assert.deepEqual(qoderCatalog.args, ["--acp"]);
  assert.deepEqual(qoderCatalog.programs, ["qodercli", "qoder"]);

  const qoderOut = await readAgentAuthStatus({
    agentId: "qoder",
    catalogAgent: qoderCatalog,
    installed: true,
    program: "/usr/local/bin/qodercli",
    env: {},
    execCommand: async (_cmd, args) => {
      assert.deepEqual(args, ["status", "-o", "json"]);
      return { exitCode: 0, stdout: JSON.stringify({ logged_in: false, version: "1.1.111", allow_byok: 0 }), stderr: "" };
    },
  });
  assert.equal(qoderOut.status, "unauthenticated");
  assert.equal(qoderOut.can_sign_in, true);
  assert.equal(qoderOut.can_sign_out, false);

  const qoderPat = await readAgentAuthStatus({
    agentId: "qoder",
    catalogAgent: qoderCatalog,
    installed: true,
    program: "/usr/local/bin/qodercli",
    env: { QODER_PERSONAL_ACCESS_TOKEN: "pat-secret-123" },
    execCommand: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ logged_in: false, version: "1.1.111" }),
      stderr: "",
    }),
  });
  assert.equal(qoderPat.status, "authenticated");
  assert.equal(qoderPat.account_label, "Personal Access Token");
  assert.equal(qoderPat.auth_method, "pat");

  const qoderAuthed = await readAgentAuthStatus({
    agentId: "qoder",
    catalogAgent: qoderCatalog,
    installed: true,
    program: "/usr/local/bin/qodercli",
    env: {},
    execCommand: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ logged_in: true, email: "dev@qoder.com", version: "1.1.111" }),
      stderr: "",
    }),
  });
  assert.equal(qoderAuthed.status, "authenticated");
  assert.equal(qoderAuthed.account_label, "dev@qoder.com");
  assert.equal(qoderAuthed.auth_method, "qoder");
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

test("AgentsService subscription_usage runs detached past caller cancel, deduplicates, and serves stale-while-revalidate from cache.db", async (t) => {
  const dir = makeTempDir(t, "aa-svc-usage-swr-");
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
      programs[0] === "claude" || programs[0] === "codex"
        ? { path: `/usr/local/bin/${programs[0]}`, version: "2.0.0" }
        : { path: undefined, version: null },
    probeTool: async () => true,
  });
  t.after(() => hub.dispose());

  let fakeNow = 1_700_000_000_000;
  type Deferred = { resolve: (u: any) => void; reject: (e: unknown) => void };
  const pendingByAgent = new Map<string, Deferred[]>();
  const callCounts = new Map<string, number>();

  const nextDeferred = (agent: string): Deferred => {
    const list = pendingByAgent.get(agent);
    assert.ok(list && list.length > 0, `expected pending usageReader for ${agent}`);
    return list.shift()!;
  };

  const svc = new AgentsService({
    hub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch,
    now: () => fakeNow,
    usageReader: (agent) => {
      callCounts.set(agent, (callCounts.get(agent) ?? 0) + 1);
      return new Promise((resolve, reject) => {
        const list = pendingByAgent.get(agent) ?? [];
        list.push({ resolve, reject });
        pendingByAgent.set(agent, list);
      });
    },
    signOutRunner: async () => ({ message: "Signed out" }),
  });

  const router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router);
  serverMesh.mount(svc, { instanceId: "dev-usage", accessLog: false, strict: true });
  await serverMesh.startServing();
  const clientMesh = new Mesh(router);
  await clientMesh.connect();
  t.after(async () => {
    await clientMesh.close();
    await serverMesh.close();
    await router.close();
  });

  type UsageResp = {
    agent_id: string;
    supported: boolean;
    cached: boolean;
    usage: { status: string; plan: string | null; windows: Array<{ name: string; used_percent: number }>; error: string | null; queried_at: number } | null;
  };
  const callUsage = (agentId: string, refresh?: boolean, signal?: AbortSignal) =>
    clientMesh.unary<{ agent_id: string; refresh?: boolean }, UsageResp>(
      "aa.v3.Agents",
      "subscription_usage",
      { agent_id: agentId, ...(refresh !== undefined ? { refresh } : {}) },
      { instance: "dev-usage", ...(signal ? { signal } : {}) },
    );

  // 1. Caller cancels while cold fetch is still running -> underlying fetch keeps running and populates cache.db!
  const abort1 = new AbortController();
  const abandonedPromise = callUsage("codex", false, abort1.signal);
  // Wait until usageReader actually started on the device.
  while ((callCounts.get("codex") ?? 0) === 0) await new Promise((r) => setTimeout(r, 5));
  abort1.abort();
  await assert.rejects(() => abandonedPromise);

  // Resolve the detached fetch AFTER the caller gave up.
  nextDeferred("codex").resolve({
    agent: "codex",
    status: "ok",
    plan: "Pro 200",
    windows: [{ name: "five_hour", usedPercent: 18 }],
    queriedAt: fakeNow,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cacheDb.getSubscriptionUsage("codex")?.data !== undefined, true, "detached fetch persisted to cache.db");

  // Subsequent caller gets the device-cached result immediately with zero extra upstream calls.
  const cachedCodex = await callUsage("codex", false);
  assert.equal(cachedCodex.cached, true);
  assert.equal(cachedCodex.usage?.plan, "Pro 200");
  assert.equal(cachedCodex.usage?.windows[0]?.used_percent, 18);
  assert.equal(callCounts.get("codex"), 1);

  // 2. Concurrent callers on cold cache deduplicate onto a single in-flight fetch.
  const p1 = callUsage("claude", false);
  const p2 = callUsage("claude", false);
  while ((callCounts.get("claude") ?? 0) === 0) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(callCounts.get("claude"), 1, "concurrent cold callers must share one in-flight fetch");
  nextDeferred("claude").resolve({
    agent: "claude",
    status: "ok",
    plan: "Max 20x",
    windows: [{ name: "five_hour", usedPercent: 25 }],
    queriedAt: fakeNow,
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.usage?.windows[0]?.used_percent, 25);
  assert.equal(r2.usage?.windows[0]?.used_percent, 25);

  // 3. Within the 10-minute fresh TTL, reads serve device cache with zero upstream calls.
  fakeNow += 5 * 60_000;
  const warmResp = await callUsage("claude", false);
  assert.equal(warmResp.cached, true);
  assert.equal(warmResp.usage?.windows[0]?.used_percent, 25);
  assert.equal(callCounts.get("claude"), 1, "warm cache hit must not trigger an upstream fetch");

  // 4. Stale-while-revalidate after 10-minute TTL expires: returns cached snapshot immediately AND refreshes in background.
  fakeNow += 6 * 60_000;
  const swrResp = await callUsage("claude", false);
  assert.equal(swrResp.cached, true);
  assert.equal(swrResp.usage?.windows[0]?.used_percent, 25);
  assert.equal(callCounts.get("claude"), 2, "stale cache hit starts detached background refresh");

  // Explicit refresh=true joins that already-running background refresh instead of starting a 3rd upstream fetch!
  const joinedRefresh = callUsage("claude", true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(callCounts.get("claude"), 2, "refresh=true deduplicates onto background SWR fetch");
  nextDeferred("claude").resolve({
    agent: "claude",
    status: "ok",
    plan: "Max 20x",
    windows: [{ name: "five_hour", usedPercent: 42 }],
    queriedAt: fakeNow,
  });
  const freshResp = await joinedRefresh;
  assert.equal(freshResp.cached, false);
  assert.equal(freshResp.usage?.windows[0]?.used_percent, 42);

  // 4. Upstream error on refresh does NOT clobber the last good cached snapshot in cache.db.
  fakeNow += 120_000;
  const errRefresh = callUsage("claude", true);
  while ((callCounts.get("claude") ?? 0) < 3) await new Promise((r) => setTimeout(r, 5));
  nextDeferred("claude").resolve({
    agent: "claude",
    status: "error",
    windows: [],
    error: "HTTP 502",
    queriedAt: fakeNow,
  });
  const errResp = await errRefresh;
  assert.equal(errResp.usage?.status, "error");
  assert.equal(errResp.usage?.error, "HTTP 502");
  const preserved = cacheDb.getSubscriptionUsage<{ windows: Array<{ usedPercent: number }> }>("claude");
  assert.equal(preserved?.data.windows[0]?.usedPercent, 42, "transient error must preserve last good cache");

  // 5. sign_out invalidates generation so an in-flight pre-logout fetch cannot repopulate cache.db.
  const preLogoutFetch = callUsage("claude", true);
  while ((callCounts.get("claude") ?? 0) < 4) await new Promise((r) => setTimeout(r, 5));
  const preLogoutDeferred = nextDeferred("claude");
  await clientMesh.unary("aa.v3.Agents", "sign_out", { agent_id: "claude" }, { instance: "dev-usage" });
  preLogoutDeferred.resolve({
    agent: "claude",
    status: "ok",
    plan: "Stale Pre-Logout",
    windows: [{ name: "five_hour", usedPercent: 99 }],
    queriedAt: fakeNow,
  });
  await preLogoutFetch;
  assert.equal(cacheDb.getSubscriptionUsage("claude"), null, "pre-logout in-flight fetch must not repopulate cache.db");
});

test("CodeBuddy catalog entry resolves companion codebuddy-acp-server with ACP v1 pin and reports missing launcher", async (t) => {
  const codebuddy = findCatalogAgent(AGENT_CATALOG, "codebuddy");
  assert.ok(codebuddy, "codebuddy must be registered in AGENT_CATALOG");
  assert.equal(codebuddy.protocol, "acp");
  assert.deepEqual(codebuddy.programs, ["codebuddy", "codebuddy-code", "cbc"]);
  assert.deepEqual(codebuddy.serverPrograms, ["codebuddy-acp-server"]);
  assert.equal(codebuddy.acpPreferredVersion, 1);
  assert.deepEqual(codebuddy.login, []);
  assert.deepEqual(codebuddy.scratchDirs, ["~/.codebuddy"]);

  // Companion binary placed right next to `codebuddy` wins over PATH.
  const binDir = makeTempDir(t, "aa-codebuddy-bin-");
  const cliPath = path.join(binDir, "codebuddy");
  const acpServerPath = path.join(binDir, "codebuddy-acp-server");
  writeFileSync(cliPath, "#!/bin/sh\necho 2.191.1\n");
  chmodSync(cliPath, 0o755);
  writeFileSync(acpServerPath, "#!/bin/sh\necho 0.2.0-beta.16\n");
  chmodSync(acpServerPath, 0o755);

  const launch = resolveAgentLaunchSpec({
    agentId: "codebuddy",
    catalog: AGENT_CATALOG,
    config: null,
    custom: null,
    installed: true,
    program: cliPath,
    platform: "macos",
    env: { PATH: "" },
  });
  assert.equal(launch.ok, true);
  assert.equal(launch.spec.command, acpServerPath);
  assert.deepEqual(launch.spec.args, []);
  assert.equal(launch.spec.acpPreferredVersion, 1);

  // Explicit command override replaces the companion launcher directly.
  const customLaunch = resolveAgentLaunchSpec({
    agentId: "codebuddy",
    catalog: AGENT_CATALOG,
    config: {
      agentId: "codebuddy",
      enabled: true,
      command: "/custom/codebuddy-acp-server",
      args: ["--acp-version", "v1"],
      env: {},
      providerId: null,
      gateway: null,
      scratchDirs: null,
      autoTitle: null,
      agyAppDataDir: null,
      proxy: null,
      updatedAt: new Date().toISOString(),
    },
    custom: null,
    installed: true,
    program: cliPath,
    platform: "macos",
    env: { PATH: "" },
  });
  assert.equal(customLaunch.ok, true);
  assert.equal(customLaunch.spec.command, "/custom/codebuddy-acp-server");
  assert.deepEqual(customLaunch.spec.args, ["--acp-version", "v1"]);

  // scanAgents flags `missing: "codebuddy-acp-server"` when only `codebuddy` is installed without companion binary.
  const soloDir = makeTempDir(t, "aa-codebuddy-solo-");
  const soloCli = path.join(soloDir, "codebuddy");
  writeFileSync(soloCli, "#!/bin/sh\necho 2.191.1\n");
  chmodSync(soloCli, 0o755);
  const cacheDb = new CacheDb(makeTempDir(t, "aa-codebuddy-cache-"));
  t.after(() => cacheDb.close());
  const scanned = await scanAgents({
    catalog: [codebuddy],
    customAgents: [],
    cacheDb,
    forceRefresh: true,
    platform: "macos",
    env: { PATH: soloDir, HOME: soloDir },
  });
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0]?.installed, true);
  assert.equal(scanned[0]?.version, "2.191.1");
  assert.equal(scanned[0]?.missing, "codebuddy-acp-server");
});

test("ZCode catalog entry launches the managed ACP bridge and enforces its Node runtime", async (t) => {
  const zcode = findCatalogAgent(AGENT_CATALOG, "zcode");
  assert.ok(zcode, "zcode must be registered in AGENT_CATALOG");
  assert.equal(zcode.protocol, "acp");
  assert.deepEqual(zcode.programs, ["zcode-acp-server"]);
  assert.deepEqual(zcode.args, undefined);
  assert.equal(zcode.native, undefined);
  assert.equal(zcode.login, undefined);
  assert.deepEqual(zcode.scratchDirs, ["~/.zcode"]);
  assert.equal(zcode.minNodeVersion, "22.16.0");
  assert.deepEqual(zcode.install, [
    {
      id: "npm",
      platforms: ["macos", "linux", "windows"],
      command: "npm install -g zcode-acp-server@0.117.0",
      needs: "npm",
    },
  ]);
  assert.equal(isNodeVersionAtLeast("22.16.0", "22.16.0"), true);
  assert.equal(isNodeVersionAtLeast("24.22.3", "22.16.0"), true);
  assert.equal(isNodeVersionAtLeast("22.15.0", "22.16.0"), false);

  const bridgePath = "/home/zhi/.npm-global/bin/zcode-acp-server";
  const launch = resolveAgentLaunchSpec({
    agentId: "zcode",
    catalog: AGENT_CATALOG,
    config: null,
    custom: null,
    installed: true,
    program: bridgePath,
    platform: "linux",
    env: { PATH: "" },
    nodeVersion: "24.22.3",
  });
  assert.equal(launch.ok, true);
  assert.equal(launch.spec.command, bridgePath);
  assert.deepEqual(launch.spec.args, []);
  assert.equal(launch.spec.protocol, "acp");
  assert.equal(launch.spec.native, null);

  const tooOld = resolveAgentLaunchSpec({
    agentId: "zcode",
    catalog: AGENT_CATALOG,
    config: null,
    custom: null,
    installed: true,
    program: bridgePath,
    platform: "linux",
    env: { PATH: "" },
    nodeVersion: "22.15.0",
  });
  assert.equal(tooOld.ok, false);
  assert.match((tooOld as { error: string }).error, /requires Node\.js 22\.16\.0/);

  const cacheDb = new CacheDb(makeTempDir(t, "aa-zcode-cache-"));
  t.after(() => cacheDb.close());
  const scanned = await scanAgents({
    catalog: [zcode],
    customAgents: [],
    cacheDb,
    forceRefresh: true,
    platform: "linux",
    env: { PATH: "" },
    probeBinary: async (programs) =>
      programs[0] === "zcode-acp-server"
        ? { path: bridgePath, version: "0.117.0" }
        : { path: undefined, version: null },
    probeTool: async (tool) => tool === "npm",
  });
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0]?.installed, true);
  assert.equal(scanned[0]?.version, "0.117.0");
  assert.equal(scanned[0]?.missing, null);
});

test("readAgentAuthStatus inspects CodeBuddy env credentials and ACP auth/status", async () => {
  const codebuddy = findCatalogAgent(AGENT_CATALOG, "codebuddy")!;

  const envApiKey = await readAgentAuthStatus({
    agentId: "codebuddy",
    catalogAgent: codebuddy,
    installed: true,
    program: "/usr/local/bin/codebuddy",
    env: { CODEBUDDY_API_KEY: "ck_test_123" },
    probeCodeBuddyAuthStatus: async () => {
      throw new Error("should not spawn server when env key is set");
    },
  });
  assert.equal(envApiKey.status, "authenticated");
  assert.equal(envApiKey.account_label, "API Key");
  assert.equal(envApiKey.auth_method, "api_key");
  assert.equal(envApiKey.can_sign_in, true);

  const envToken = await readAgentAuthStatus({
    agentId: "codebuddy",
    catalogAgent: codebuddy,
    installed: true,
    program: "/usr/local/bin/codebuddy",
    env: { CODEBUDDY_AUTH_TOKEN: "tok_test_123" },
    probeCodeBuddyAuthStatus: async () => {
      throw new Error("should not spawn server when env token is set");
    },
  });
  assert.equal(envToken.status, "authenticated");
  assert.equal(envToken.account_label, "OAuth Token");
  assert.equal(envToken.auth_method, "auth_token");

  const acpAuthed = await readAgentAuthStatus({
    agentId: "codebuddy",
    catalogAgent: codebuddy,
    installed: true,
    program: "/usr/local/bin/codebuddy",
    env: {},
    probeCodeBuddyAuthStatus: async () => ({
      state: "authenticated",
      accounts: [{ name: "Alice", email: "alice@example.com", type: "internal", active: true }],
    }),
  });
  assert.equal(acpAuthed.status, "authenticated");
  assert.equal(acpAuthed.account_label, "alice@example.com");
  assert.equal(acpAuthed.auth_method, "internal");
  assert.equal(acpAuthed.can_sign_in, true);

  const acpSignedOut = await readAgentAuthStatus({
    agentId: "codebuddy",
    catalogAgent: codebuddy,
    installed: true,
    program: "/usr/local/bin/codebuddy",
    env: {},
    probeCodeBuddyAuthStatus: async () => ({ state: "unauthenticated" }),
  });
  assert.equal(acpSignedOut.status, "unauthenticated");
  assert.equal(acpSignedOut.account_label, null);
  assert.equal(acpSignedOut.can_sign_in, true);
});

test("readAgentAuthStatus inspects Pi auth.json OAuth expiry, models.json providers, and Pi 1.10 subscription env vars", async (t) => {
  const pi = findCatalogAgent(AGENT_CATALOG, "pi")!;
  const home = makeTempDir(t, "aa-pi-auth-home-");

  // 1. Empty agent dir + no env vars -> unauthenticated
  const emptyDir = makeTempDir(t, "aa-pi-empty-");
  const emptyStatus = await readAgentAuthStatus({
    agentId: "pi",
    catalogAgent: pi,
    installed: true,
    program: "/usr/local/bin/pi",
    homeDir: home,
    env: { PI_CODING_AGENT_DIR: emptyDir },
  });
  assert.equal(emptyStatus.status, "unauthenticated");
  assert.equal(emptyStatus.auth_method, null);
  assert.equal(emptyStatus.can_sign_in, true);

  // 2. Expired OAuth without refresh token -> unauthenticated with oauth_expired
  const expiredDir = makeTempDir(t, "aa-pi-expired-");
  writeFileSync(
    path.join(expiredDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "oauth", access: "old-tok", expires: Date.now() - 60_000 } }),
  );
  const expiredStatus = await readAgentAuthStatus({
    agentId: "pi",
    catalogAgent: pi,
    installed: true,
    program: "/usr/local/bin/pi",
    homeDir: home,
    env: { PI_CODING_AGENT_DIR: expiredDir },
  });
  assert.equal(expiredStatus.status, "unauthenticated");
  assert.equal(expiredStatus.auth_method, "oauth_expired");

  // 3. Expired OAuth WITH refresh token -> still authenticated via auth.json
  const refreshableDir = makeTempDir(t, "aa-pi-refresh-");
  writeFileSync(
    path.join(refreshableDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "oauth", access: "old-tok", refresh: "ref-tok", expires: Date.now() - 60_000 } }),
  );
  const refreshStatus = await readAgentAuthStatus({
    agentId: "pi",
    catalogAgent: pi,
    installed: true,
    program: "/usr/local/bin/pi",
    homeDir: home,
    env: { PI_CODING_AGENT_DIR: refreshableDir },
  });
  assert.equal(refreshStatus.status, "authenticated");
  assert.equal(refreshStatus.auth_method, "auth.json");
  assert.equal(refreshStatus.account_label, "anthropic");

  // 4. Expired OAuth in auth.json + custom provider with Authorization header in models.json -> models.json wins
  const modelsDir = makeTempDir(t, "aa-pi-models-");
  writeFileSync(
    path.join(modelsDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "oauth", access: "old-tok", expires: Date.now() - 60_000 } }),
  );
  writeFileSync(
    path.join(modelsDir, "models.json"),
    JSON.stringify({
      providers: {
        "custom-gw": { baseUrl: "https://gw.example/v1", headers: { Authorization: "Bearer gw-tok" } },
      },
    }),
  );
  const modelsStatus = await readAgentAuthStatus({
    agentId: "pi",
    catalogAgent: pi,
    installed: true,
    program: "/usr/local/bin/pi",
    homeDir: home,
    env: { PI_CODING_AGENT_DIR: modelsDir },
  });
  assert.equal(modelsStatus.status, "authenticated");
  assert.equal(modelsStatus.auth_method, "models.json");
  assert.equal(modelsStatus.account_label, "custom-gw");

  // 5. Pi 1.10 subscription/provider env vars (e.g. QWEN_TOKEN_PLAN_TEAM_API_KEY)
  const subEnvStatus = await readAgentAuthStatus({
    agentId: "pi",
    catalogAgent: pi,
    installed: true,
    program: "/usr/local/bin/pi",
    homeDir: home,
    env: { PI_CODING_AGENT_DIR: emptyDir, QWEN_TOKEN_PLAN_TEAM_API_KEY: "qwen-team-key" },
  });
  assert.equal(subEnvStatus.status, "authenticated");
  assert.equal(subEnvStatus.auth_method, "api_key");
  assert.equal(subEnvStatus.account_label, "API Key");
});
