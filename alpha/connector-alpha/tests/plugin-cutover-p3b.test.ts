/**
 * Wave P3-B end-to-end cutover regression tests:
 *  1. Real dual-process `ConnectorHost` (`LocalRouterHost` <-> `PluginHostSupervisor`):
 *     `AgentsService` + `MultiAgentAapHub` full production flow (`list`, `update_settings`
 *     live hot-update vs restart-required, 5 legacy desktop integration forwarders, `auth_status`
 *     with `cachedUsage`, `sign_out` lossless `reason` forwarding, `subscription_usage`,
 *     `inspect_agent_config`, and `CacheDb.plugin_manifests` snapshot).
 *  2. Real dual-process Worker `SIGKILL` crash & automatic recovery: hard-killing the isolated
 *     Worker child leaves `ConnectorHost` connected, automatically respawns a new Worker PID,
 *     clears stale `RemoteAapHandler` / watch handles, recovers enabled plugin agents, and
 *     serves subsequent `MultiAgentAapHub` + `AgentsService` RPCs cleanly.
 *  3. `runtime_epoch` early-exit tombstone (cross-stream race guard) + `StateDb` idempotent
 *     `codex_desktop_bridge_backup` KV migration and `agent_configs.settings_json` persistence.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Context } from "cordis";
import { AapError, type AapHandler } from "@anywhere-labs/aap";
import { Mesh, MeshCallError, Router } from "meshcall";

import {
  AgentPlatformService,
  CacheDb,
  ConnectorHost,
  MultiAgentAapHub,
  StateDb,
  type AgentPluginManifest,
  type PluginAgentExitedEvent,
  type PluginHostSnapshot,
  type PluginRuntimeBridge,
} from "../src/index.js";
import { getOrchesSkillStatus, installOrchesSkill } from "../src/cli/orches-skill.js";
import { makeTempDir, waitFor } from "./_helpers/test-helpers.js";

function installEchoWorkerPlugin(dataDir: string): void {
  const pluginDir = path.join(dataDir, "plugins", "p3b-echo-plugin");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    path.join(pluginDir, "aa-plugin.json"),
    JSON.stringify({
      id: "p3b-echo-plugin",
      name: "P3-B Echo Plugin",
      version: "1.0.0",
      apiVersion: 1,
      entry: "./index.mjs",
    }),
    "utf8",
  );
  writeFileSync(
    path.join(pluginDir, "index.mjs"),
    `
    import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";
    import { AapError } from "@anywhere-labs/aap";

    let liveSettingsHistory = [];
    let lastLaunchEnv = null;
    let lastAuthEnv = null;

    export default defineAgentPlugin("p3b-echo-plugin", () => ({
      manifest: {
        id: "p3b-echo",
        name: "P3-B Echo",
        protocol: "aap",
        platforms: ["macos", "linux", "windows"],
        settingsSchema: [
          {
            key: "hot_dir",
            type: "text",
            defaultValue: "default",
            restartRequired: false,
            label: { default: "Hot Dir" },
          },
          {
            key: "cold_mode",
            type: "text",
            defaultValue: "v1",
            restartRequired: true,
            label: { default: "Cold Mode" },
          },
        ],
        capabilities: {
          supportsArgs: true,
          supportsLogin: false,
          supportsLogout: true,
          supportsInstall: false,
          supportsUpdate: false,
          supportsConfig: false,
          supportsUsage: false,
        },
      },
      async probe() {
        return { installed: true, program: "/virtual/p3b-echo", version: "1.0.0" };
      },
      async createRuntime(launchCtx) {
        lastLaunchEnv = {
          HTTP_PROXY: launchCtx.env?.HTTP_PROXY ?? null,
          HTTPS_PROXY: launchCtx.env?.HTTPS_PROXY ?? null,
          ALL_PROXY: launchCtx.env?.ALL_PROXY ?? null,
          SSH_AUTH_SOCK: launchCtx.env?.SSH_AUTH_SOCK ?? null,
        };
        const pid = process.pid;
        const sessionObj = {
          id: "echo-session-1",
          agent: "p3b-echo",
          cwd: "/tmp/p3b-echo",
          title: "worker-" + String(pid),
          status: "idle",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          turn_count: 0,
          selections: [],
          commands: [],
          capabilities: {},
        };
        return {
          protocolVersion: null,
          canRestart: () => sessionObj.status === "idle",
          handler: {
            async getAgents() {
              return {
                agents: [
                  {
                    id: "p3b-echo",
                    title: "P3-B Echo (pid=" + String(pid) + ")",
                    protocol_version: "0.1",
                    status: "ready",
                    auth: { status: "authenticated", methods: [] },
                    capabilities: {},
                  },
                ],
              };
            },
            async *watchAgents(_p, callCtx) {
              yield {
                type: "agents_snapshot",
                agents: [
                  {
                    id: "p3b-echo",
                    title: "P3-B Echo (pid=" + String(pid) + ")",
                    protocol_version: "0.1",
                    status: "ready",
                    auth: { status: "authenticated", methods: [] },
                    capabilities: {},
                  },
                ],
              };
              await new Promise((resolve) => {
                if (callCtx.signal?.aborted) resolve();
                else callCtx.signal?.addEventListener("abort", () => resolve(), { once: true });
              });
            },
            async authenticate() { return { status: "authenticated" }; },
            async inspectContext() {
              return {
                agent: { id: "p3b-echo", title: "P3-B Echo" },
                cwd: "/tmp/p3b-echo",
                selections: [],
                commands: [],
                capabilities: {},
              };
            },
            async getSessions() { return { sessions: [sessionObj] }; },
            async *watchSessions(_p, callCtx) {
              yield { type: "sessions_snapshot", sessions: [sessionObj] };
              await new Promise((resolve) => {
                if (callCtx.signal?.aborted) resolve();
                else callCtx.signal?.addEventListener("abort", () => resolve(), { once: true });
              });
            },
            async getSession(params) {
              if (params.session_id === "echo-session-1") return { session: sessionObj };
              throw new AapError("not_found", "missing");
            },
            async createSession() { return { session: sessionObj }; },
            async renameSession() { return { session: sessionObj }; },
            async deleteSession() { return { ok: true }; },
            async forkSession() { return { session: sessionObj }; },
            async rewindSession() { return { epoch: "e1" }; },
            async runSessionAction() { return {}; },
            async getSnapshot() {
              return { epoch: "e1", session: sessionObj, turns: [], has_more: false, slots: [] };
            },
            async getTimeline() { return { epoch: "e1", turns: [], has_more: false }; },
            async *watchSession() {},
            async send() { return { turn_id: "t1", status: "accepted" }; },
            async cancelQueued() { return { ok: true }; },
            async promoteQueued() { return { turn_id: "t2", status: "accepted" }; },
            async interrupt() { return { ok: true }; },
            async setSelections() { return { selections: [] }; },
            async runCommand() { return {}; },
            async interact() { return { resolved: true }; },
            async getCommands() { return { commands: [] }; },
            async getSlots() { return { slots: [] }; },
            async *watchSlots() {},
            async getSlot() { return { slot: {} }; },
            async *watchSlot() {},
          },
          async close() {},
          onExit() { return () => undefined; },
        };
      },
      lifecycle: {
        async onSettingsChanged(_handle, nextSettings) {
          liveSettingsHistory.push(nextSettings);
          return { restartRequired: Object.prototype.hasOwnProperty.call(nextSettings, "cold_mode") };
        },
      },
      auth: {
        async checkStatus(authCtx) {
          lastAuthEnv = {
            HTTP_PROXY: authCtx.env?.HTTP_PROXY ?? null,
            HTTPS_PROXY: authCtx.env?.HTTPS_PROXY ?? null,
            SSH_AUTH_SOCK: authCtx.env?.SSH_AUTH_SOCK ?? null,
          };
          return {
            authenticated: true,
            status: "authenticated",
            account: "echo-user",
            authMethod: "token",
            canSignIn: false,
            canSignOut: true,
            detail: null,
          };
        },
        async signOut() {
          throw new AapError("not_found", "echo binary missing", {
            retryable: false,
            details: { reason: "program_not_found" },
          });
        },
      },
      actions: {
        async invoke(actionId) {
          if (actionId === "get_live_history") {
            return { ok: true, data: { count: liveSettingsHistory.length, history: liveSettingsHistory } };
          }
          if (actionId === "get_env_snapshot") {
            return { ok: true, data: { launch: lastLaunchEnv, auth: lastAuthEnv } };
          }
          return { ok: true };
        },
      },
    }));
    `,
    "utf8",
  );
}

async function connectLocalBusinessClient(
  t: test.TestContext,
  host: ConnectorHost,
): Promise<{ mesh: Mesh; instance: string }> {
  const tunnel = await host.openLocalTunnel({
    principal: "desktop-p3b-test",
    ttlSeconds: 300,
    scopes: ["aa.v3.Agents", "aap.v1.Agents", "aap.v1.Sessions"],
  });
  const mesh = await Mesh.connect(new Router(tunnel.router_url), {
    tunnel: tunnel.credential,
  });
  t.after(async () => {
    await mesh[Symbol.asyncDispose]().catch(() => undefined);
  });
  return { mesh, instance: tunnel.device_id };
}

test(
  "Wave P3-B E2E (Scenario 1): real dual-process ConnectorHost routes AgentsService & MultiAgentAapHub end-to-end through isolated PluginHost",
  { timeout: 60_000 },
  async (t) => {
    const dir = makeTempDir(t, "aa-p3b-e2e-");
    installEchoWorkerPlugin(dir);

    const host = new ConnectorHost({
      dataDir: dir,
      skipLock: true,
      port: 0,
      mcpPort: 0,
      enablePresence: false,
      lanOptions: { disableMdns: true, allowPortFallback: true },
      hubOptions: { tickIntervalMs: 0 },
      pluginHostOptions: {
        userPluginDirs: [path.join(dir, "plugins")],
        backoffScheduleMs: [50, 100, 200],
      },
    });
    t.after(async () => {
      await host.stop();
    });
    await host.start();

    const pluginHost = host.cordis.get("pluginHost");
    assert.ok(pluginHost, "ConnectorHost must mount isolated pluginHost");
    const health = await pluginHost.health();
    assert.equal(health.ok, true);
    assert.ok(health.pid && health.pid !== process.pid, "Plugin Host must run in a separate OS PID");

    const { mesh, instance } = await connectLocalBusinessClient(t, host);

    // 1. AgentsService.list returns all 19 built-ins + external p3b-echo plugin sourced from isolated Worker
    const listed = await mesh.unary<Record<string, never>, { agents: Array<Record<string, unknown>> }>(
      "aa.v3.Agents",
      "list",
      {},
      { instance },
    );
    assert.ok(listed.agents.length >= 20, `expected >= 20 agents (19 built-ins + p3b-echo), got ${listed.agents.length}`);
    assert.ok(listed.agents.some((a) => a.agent_id === "codex"));
    assert.ok(listed.agents.some((a) => a.agent_id === "antigravity"));
    assert.ok(listed.agents.some((a) => a.agent_id === "claude"));
    assert.ok(listed.agents.some((a) => a.agent_id === "p3b-echo"));

    // CacheDb.plugin_manifests snapshot is persisted for offline CLI commands
    const cachedManifests = host.cacheDb.getPluginManifests();
    assert.ok(cachedManifests.length >= 20, "CacheDb must persist plugin manifest snapshot on boot");

    // 2. Settings persistence to generic `settings_json` + live hot-update vs restart-required via Worker
    const agyHot = await mesh.unary<
      Record<string, unknown>,
      { settings: { agy_app_data_dir: string | null }; restart_required: boolean; restarted: boolean }
    >(
      "aa.v3.Agents",
      "update_settings",
      { agent_id: "antigravity", agy_app_data_dir: "antigravity" },
      { instance },
    );
    assert.equal(agyHot.restart_required, false);
    assert.equal(agyHot.settings.agy_app_data_dir, "antigravity");
    assert.equal(host.stateDb.getAgentConfig("antigravity")?.settings?.agy_app_data_dir, "antigravity");

    // Verify real live hot-update (`hot_dir`, restartRequired: false) vs restart-required (`cold_mode`) on running Worker plugin
    await host.hub.enableAgent("p3b-echo");
    const hotLive = await pluginHost.bridge.updateAgentRuntime({
      agentId: "p3b-echo",
      settings: { hot_dir: "custom-dir" },
    });
    assert.equal(hotLive.restartRequired, false);
    const coldLive = await pluginHost.bridge.updateAgentRuntime({
      agentId: "p3b-echo",
      settings: { cold_mode: "v2" },
    });
    assert.equal(coldLive.restartRequired, true);
    const historyAction = await pluginHost.bridge.invokeAction("p3b-echo", "get_live_history");
    assert.equal((historyAction.data as { count: number }).count, 2);

    // 3. Backward-compatible desktop integration RPC forwarded via PluginRuntimeBridge
    const agyStatus = await mesh.unary<
      { agent_id: string },
      { agent_id: string; antigravity: Record<string, unknown> | null; codex: Record<string, unknown> | null }
    >("aa.v3.Agents", "get_desktop_integration_status", { agent_id: "antigravity" }, { instance });
    assert.equal(agyStatus.agent_id, "antigravity");
    assert.ok(agyStatus.antigravity && typeof agyStatus.antigravity.transport === "string");
    assert.equal(agyStatus.codex, null);

    const codexStatus = await mesh.unary<
      { agent_id: string },
      { agent_id: string; antigravity: Record<string, unknown> | null; codex: Record<string, unknown> | null }
    >("aa.v3.Agents", "get_desktop_integration_status", { agent_id: "codex" }, { instance });
    assert.equal(codexStatus.agent_id, "codex");
    assert.equal(codexStatus.antigravity, null);
    assert.ok(
      codexStatus.codex &&
        typeof codexStatus.codex.bridge_available === "boolean" &&
        typeof codexStatus.codex.config_path === "string",
    );

    const claudeStatus = await mesh.unary<
      { agent_id: string },
      { agent_id: string; antigravity: unknown; codex: unknown }
    >("aa.v3.Agents", "get_desktop_integration_status", { agent_id: "claude" }, { instance });
    assert.deepEqual(claudeStatus, { agent_id: "claude", antigravity: null, codex: null });

    // 4. `auth_status` with fresh seeded `cachedUsage` forwarded cleanly to Worker plugin
    host.cacheDb.setSubscriptionUsage(
      "antigravity",
      {
        agent: "antigravity",
        status: "ok",
        plan: "Cached Plan",
        windows: [{ name: "Daily", usedPercent: 12 }],
        queriedAt: Date.now(),
      },
      null,
      new Date().toISOString(),
    );
    const agyAuth = await mesh.unary<{ agent_id: string }, { agent_id: string; status: string }>(
      "aa.v3.Agents",
      "auth_status",
      { agent_id: "antigravity" },
      { instance },
    );
    assert.equal(agyAuth.agent_id, "antigravity");
    assert.ok(["authenticated", "unauthenticated", "unknown"].includes(agyAuth.status));

    // 5. `sign_out` preserves structured `reason` across Worker RPC boundary
    await assert.rejects(
      () => mesh.unary("aa.v3.Agents", "sign_out", { agent_id: "pi" }, { instance }),
      (err: unknown) =>
        err instanceof MeshCallError &&
        err.code === "failed_precondition" &&
        (err.details as { reason?: string } | undefined)?.reason === "sign_out_unsupported",
    );
    await assert.rejects(
      () => mesh.unary("aa.v3.Agents", "sign_out", { agent_id: "p3b-echo" }, { instance }),
      (err: unknown) =>
        err instanceof MeshCallError &&
        err.code === "failed_precondition" &&
        (err.details as { reason?: string } | undefined)?.reason === "program_not_found",
    );

    // 6. `subscription_usage` on unsupported agent & cached supported agent
    const piUsage = await mesh.unary<
      { agent_id: string },
      { agent_id: string; supported: boolean; usage: unknown }
    >("aa.v3.Agents", "subscription_usage", { agent_id: "pi" }, { instance });
    assert.deepEqual(piUsage, { agent_id: "pi", supported: false, cached: false, usage: null });

    const agyUsage = await mesh.unary<
      { agent_id: string },
      { agent_id: string; supported: boolean; cached: boolean; usage: { plan: string | null } | null }
    >("aa.v3.Agents", "subscription_usage", { agent_id: "antigravity" }, { instance });
    assert.equal(agyUsage.supported, true);
    assert.equal(agyUsage.cached, true);
    assert.equal(agyUsage.usage?.plan, "Cached Plan");

    // 7. `inspect_agent_config` routes to isolated Worker plugin's `configDriver`
    const claudeCfg = await mesh.unary<
      { agent_id: string },
      { agent_id: string; supports_model_config: boolean; can_inspect: boolean; mode: string }
    >("aa.v3.Agents", "inspect_agent_config", { agent_id: "claude" }, { instance });
    assert.equal(claudeCfg.agent_id, "claude");
    assert.equal(claudeCfg.supports_model_config, true);
    assert.equal(claudeCfg.can_inspect, true);
    assert.equal(typeof claudeCfg.mode, "string");
  },
);

test(
  "Wave P3-B E2E (Scenario 2): SIGKILL on isolated Plugin Host Worker triggers auto-respawn and Hub runtime recovery without disconnecting ConnectorHost",
  { timeout: 60_000 },
  async (t) => {
    const dir = makeTempDir(t, "aa-p3b-sigkill-");
    installEchoWorkerPlugin(dir);

    const host = new ConnectorHost({
      dataDir: dir,
      skipLock: true,
      port: 0,
      mcpPort: 0,
      enablePresence: false,
      lanOptions: { disableMdns: true, allowPortFallback: true },
      hubOptions: { tickIntervalMs: 0 },
      pluginHostOptions: {
        userPluginDirs: [path.join(dir, "plugins")],
        backoffScheduleMs: [50, 100, 200],
      },
    });
    t.after(async () => {
      await host.stop();
    });
    await host.start();

    const pluginHost = host.cordis.get("pluginHost");
    const localRouter = host.cordis.get("localRouter");
    assert.ok(pluginHost && localRouter);

    const pid1 = (await pluginHost.health()).pid;
    assert.ok(pid1 && pid1 !== process.pid, "initial Worker must have a separate PID");

    const { mesh, instance } = await connectLocalBusinessClient(t, host);

    // Enable p3b-echo running inside Worker pid1
    await host.hub.enableAgent("p3b-echo");
    await waitFor(() => host.hub.runtimeInfo("p3b-echo").status === "running", 10_000);
    await waitFor(async () => {
      const { sessions } = await host.hub.getSessions({ agent: "p3b-echo" }, {});
      return sessions.some((s) => s.title === `worker-${pid1}`);
    }, 10_000);

    // Hard-kill the isolated Plugin Host Worker with SIGKILL
    process.kill(pid1, "SIGKILL");

    // 1. ConnectorHost LocalRouter stays alive continuously
    assert.equal(localRouter.isRunning, true, "LocalRouter must remain up while Worker crashes");

    // 2. PluginHostSupervisor automatically respawns a new Worker with a different PID
    let pid2: number | null = null;
    await waitFor(() => {
      const snap = pluginHost.snapshot;
      if (snap.state === "running" && snap.pid !== null && snap.pid !== pid1) {
        pid2 = snap.pid;
        return true;
      }
      return false;
    }, 15_000);
    assert.ok(pid2 && pid2 !== pid1 && pid2 !== process.pid);

    // 3. HubPluginBridge + HubRuntimeCoordinator clear dead handles & automatically recover p3b-echo on pid2
    await waitFor(() => host.hub.runtimeInfo("p3b-echo").status === "running", 15_000);
    await waitFor(async () => {
      const { sessions } = await host.hub.getSessions({ agent: "p3b-echo" }, {});
      return sessions.some((s) => s.title === `worker-${pid2}`);
    }, 15_000);

    // 4. Subsequent AgentsService RPCs over the same connected Mesh client work seamlessly on pid2
    const listedAfter = await mesh.unary<Record<string, never>, { agents: Array<{ agent_id: string }> }>(
      "aa.v3.Agents",
      "list",
      {},
      { instance },
    );
    assert.ok(listedAfter.agents.some((a) => a.agent_id === "p3b-echo"));
    const claudeCfgAfter = await mesh.unary<
      { agent_id: string },
      { agent_id: string; supports_model_config: boolean; can_inspect: boolean }
    >(
      "aa.v3.Agents",
      "inspect_agent_config",
      { agent_id: "claude" },
      { instance },
    );
    assert.equal(claudeCfgAfter.supports_model_config, true);
    assert.equal(claudeCfgAfter.can_inspect, true);
  },
);

test("Wave P3-B (Scenario 3a): runtime_epoch early-exit tombstone prevents dead plugin runtime from sticking in running state", async (t) => {
  const dir = makeTempDir(t, "aa-p3b-tombstone-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const exitListeners = new Set<(event: PluginAgentExitedEvent) => void>();
  const stateListeners = new Set<(snap: PluginHostSnapshot) => void>();
  const manifest: AgentPluginManifest = {
    id: "tombstone-agent",
    name: "Tombstone Agent",
    protocol: "aap",
    platforms: ["macos", "linux", "windows"],
  };

  const fakeHandler = {
    getAgents: async () => ({ agents: [] }),
    watchAgents: async function* () {},
    getSessions: async () => ({ sessions: [] }),
    watchSessions: async function* () {},
  } as unknown as AapHandler;

  const fakeBridge: PluginRuntimeBridge = {
    mode: "worker",
    ready: Promise.resolve(),
    listCatalog: async () => [manifest],
    listPlugins: async () => [],
    enablePlugin: async (id) => ({ id, name: id, version: "1.0.0", source: "user", enabled: true, status: "loaded", error: null }),
    disablePlugin: async (id) => ({ id, name: id, version: "1.0.0", source: "user", enabled: false, status: "disabled", error: null }),
    reloadPlugin: async (id) => ({ id, name: id, version: "1.0.0", source: "user", enabled: true, status: "loaded", error: null }),
    rescanPlugins: async () => [],
    exitSafeMode: async () => ({ state: "running", pid: 1, instanceId: "fake", safeMode: false, restartCount: 0, lastError: null }),
    probeAgent: async () => ({ installed: true, program: "/virtual/tombstone", version: "1.0.0" }),
    resolveStartupTimeout: async (_id, defaultMs) => defaultMs,
    async startAgent(params) {
      // Simulate cross-stream race: Worker's notify_agent_exited(epoch=7) arrives on Core
      // BEFORE the startAgent() RPC response resolves!
      for (const listener of exitListeners) {
        listener({
          agentId: params.agentId,
          runtimeEpoch: 7,
          reason: "early crash before start reply",
        });
      }
      return { agentId: params.agentId, protocolVersion: null, runtimeEpoch: 7 };
    },
    canRestartAgent: async () => false,
    stopAgent: async () => undefined,
    updateAgentRuntime: async () => ({ restartRequired: false }),
    createRemoteAapHandler: () => fakeHandler,
    checkAuthStatus: async () => ({ authenticated: false }),
    signOutAgent: async () => ({ ok: true }),
    finishAgentOperation: async () => ({}),
    checkAgentUpdate: async () => ({ supported: false, updateAvailable: false }),
    prepareAgentUpdate: async () => ({ stopRunning: false, preCommands: [] }),
    readUsage: async () => ({ available: false }),
    inspectConfig: async () => ({} as never),
    diffConfig: async () => ({} as never),
    applyConfig: async () => ({} as never),
    restoreConfig: async () => ({} as never),
    listMcp: async () => [],
    diffMcp: async () => [],
    applyMcp: async () => ({ ok: true, changed: 0 }),
    removeMcp: async () => ({ ok: true }),
    getAddonStatus: async () => null,
    invokeAction: async () => ({ ok: true }),
    onAgentExit: (cb) => {
      exitListeners.add(cb);
      return () => exitListeners.delete(cb);
    },
    onHostStateChange: (cb) => {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    getHostSnapshot: () => ({
      state: "running",
      instanceId: "plugin-host-fake",
      pid: 999_999,
      restartCount: 0,
      safeMode: false,
      lastError: null,
      pluginCount: 1,
      agentCount: 1,
      startedAt: new Date().toISOString(),
    }),
    dispose: async () => undefined,
  };

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    pluginBridge: fakeBridge,
    tickIntervalMs: 0,
  });
  t.after(() => hub.dispose());

  await hub.ready;
  await hub.enableAgent("tombstone-agent");

  // Early-exit tombstone must immediately transition the runtime out of `running` into `error`.
  await waitFor(() => hub.runtimeInfo("tombstone-agent").status === "error", 3_000);
  const info = hub.runtimeInfo("tombstone-agent");
  assert.equal(info.status, "error");
  assert.match(info.last_error ?? "", /early crash before start reply/);
});

test("Wave P3-B (Scenario 3b): StateDb idempotently migrates legacy codex_desktop_bridge_backup into Plugin KV and persists settings_json", (t) => {
  const dir = makeTempDir(t, "aa-p3b-statedb-");

  // 1. Seed legacy pre-P3-B key in kv table (stored as JSON object by CodexBridgeManager) and close DB
  const legacyObj = {
    version: 1,
    originalToml: "model = 'gpt-5'\n",
    savedAt: "2026-01-01T00:00:00.000Z",
  };
  const legacyPayload = JSON.stringify(legacyObj);
  {
    const db1 = new StateDb(dir);
    db1.setKv("codex_desktop_bridge_backup", legacyObj);
    db1.upsertAgentConfig("antigravity", {
      enabled: true,
      settings: { agy_app_data_dir: "antigravity", custom_toggle: true },
    });
    db1.close();
  }

  // 2. Reopen: migration copies legacy backup into plugin_kv:builtin-codex:codex_desktop_bridge_backup
  //    AND deletes the legacy key so later uninstall/recovery cannot resurrect it!
  const migratedKey = "plugin_kv:builtin-codex:codex_desktop_bridge_backup";
  {
    const db2 = new StateDb(dir);
    assert.equal(db2.getKv(migratedKey), legacyPayload);
    assert.equal(
      db2.getKv("codex_desktop_bridge_backup"),
      null,
      "legacy codex_desktop_bridge_backup key must be deleted immediately after migration",
    );
    const cfg = db2.getAgentConfig("antigravity");
    assert.deepEqual(cfg?.settings, { agy_app_data_dir: "antigravity", custom_toggle: true });

    // Simulate plugin updating its own backup later
    const newerBackup = JSON.stringify({ version: 2, originalToml: "model = 'gpt-5.4'\n" });
    db2.setKv(migratedKey, newerBackup);
    db2.close();
  }

  // 3. Reopen again: migration must be idempotent and NEVER overwrite newer plugin KV edits
  {
    const db3 = new StateDb(dir);
    assert.equal(
      db3.getKv(migratedKey),
      JSON.stringify({ version: 2, originalToml: "model = 'gpt-5.4'\n" }),
    );
    // Simulate bridge uninstall / stale recovery consuming the new plugin KV key
    db3.deleteKv(migratedKey);
    db3.close();
  }

  // 4. Reopen after consuming plugin KV key: deleted legacy key must NEVER resurrect!
  {
    const db4 = new StateDb(dir);
    assert.equal(
      db4.getKv(migratedKey),
      null,
      "consuming plugin KV backup must not resurrect deleted legacy codex_desktop_bridge_backup",
    );
    db4.close();
  }
});

test(
  "Wave P3-B E2E (P0-1): custom proxy and user shell env (SSH_AUTH_SOCK) reach isolated Worker on launch and auth_status, while direct mode strips host proxy",
  { timeout: 60_000 },
  async (t) => {
    const dir = makeTempDir(t, "aa-p3b-proxy-env-");
    installEchoWorkerPlugin(dir);

    const prevSshSock = process.env.SSH_AUTH_SOCK;
    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    process.env.SSH_AUTH_SOCK = "/tmp/p3b-test-ssh.sock";
    process.env.HTTP_PROXY = "http://127.0.0.1:9999";
    process.env.HTTPS_PROXY = "http://127.0.0.1:9999";
    t.after(() => {
      if (prevSshSock === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = prevSshSock;
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttpsProxy;
    });

    const host = new ConnectorHost({
      dataDir: dir,
      skipLock: true,
      port: 0,
      mcpPort: 0,
      enablePresence: false,
      lanOptions: { disableMdns: true, allowPortFallback: true },
      hubOptions: { tickIntervalMs: 0 },
      pluginHostOptions: {
        userPluginDirs: [path.join(dir, "plugins")],
        backoffScheduleMs: [50, 100, 200],
      },
    });
    t.after(async () => {
      await host.stop();
    });
    await host.start();

    const pluginHost = host.cordis.get("pluginHost");
    assert.ok(pluginHost);
    const { mesh, instance } = await connectLocalBusinessClient(t, host);

    // 1. Configure custom proxy and start p3b-echo inside the isolated Worker
    await mesh.unary(
      "aa.v3.Agents",
      "update_settings",
      {
        agent_id: "p3b-echo",
        proxy: { mode: "custom", url: "http://127.0.0.1:7890" },
      },
      { instance },
    );
    await host.hub.enableAgent("p3b-echo");
    await waitFor(() => host.hub.runtimeInfo("p3b-echo").status === "running", 10_000);

    // Trigger auth_status as well to verify proxy + user shell env propagation
    const authRes = await mesh.unary<{ agent_id: string }, { status: string }>(
      "aa.v3.Agents",
      "auth_status",
      { agent_id: "p3b-echo" },
      { instance },
    );
    assert.equal(authRes.status, "authenticated");

    const customSnap = (
      await pluginHost.bridge.invokeAction("p3b-echo", "get_env_snapshot")
    ).data as {
      launch: { HTTP_PROXY: string | null; HTTPS_PROXY: string | null; SSH_AUTH_SOCK: string | null };
      auth: { HTTP_PROXY: string | null; HTTPS_PROXY: string | null; SSH_AUTH_SOCK: string | null };
    };
    assert.equal(customSnap.launch.HTTP_PROXY, "http://127.0.0.1:7890");
    assert.equal(customSnap.launch.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.equal(customSnap.launch.SSH_AUTH_SOCK, "/tmp/p3b-test-ssh.sock");
    assert.equal(customSnap.auth.HTTP_PROXY, "http://127.0.0.1:7890");
    assert.equal(customSnap.auth.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.equal(customSnap.auth.SSH_AUTH_SOCK, "/tmp/p3b-test-ssh.sock");

    // 2. Switch to `mode: "direct"` and restart: host proxy env must be cleanly stripped while SSH_AUTH_SOCK stays
    await mesh.unary(
      "aa.v3.Agents",
      "update_settings",
      {
        agent_id: "p3b-echo",
        proxy: { mode: "direct" },
        restart_if_running: true,
      },
      { instance },
    );
    await waitFor(() => host.hub.runtimeInfo("p3b-echo").status === "running", 10_000);
    await mesh.unary("aa.v3.Agents", "auth_status", { agent_id: "p3b-echo" }, { instance });

    const directSnap = (
      await pluginHost.bridge.invokeAction("p3b-echo", "get_env_snapshot")
    ).data as {
      launch: { HTTP_PROXY: string | null; HTTPS_PROXY: string | null; ALL_PROXY: string | null; SSH_AUTH_SOCK: string | null };
      auth: { HTTP_PROXY: string | null; HTTPS_PROXY: string | null; SSH_AUTH_SOCK: string | null };
    };
    assert.equal(directSnap.launch.HTTP_PROXY, null, "direct mode must strip HTTP_PROXY");
    assert.equal(directSnap.launch.HTTPS_PROXY, null, "direct mode must strip HTTPS_PROXY");
    assert.equal(directSnap.launch.ALL_PROXY, null, "direct mode must strip ALL_PROXY");
    assert.equal(directSnap.launch.SSH_AUTH_SOCK, "/tmp/p3b-test-ssh.sock");
    assert.equal(directSnap.auth.HTTP_PROXY, null, "direct mode auth_status must strip HTTP_PROXY");
    assert.equal(directSnap.auth.HTTPS_PROXY, null, "direct mode auth_status must strip HTTPS_PROXY");
    assert.equal(directSnap.auth.SSH_AUTH_SOCK, "/tmp/p3b-test-ssh.sock");
  },
);

test("Wave P3-B (P1-3): AgentPlatformService.stopAgent enforces expectedEpoch CAS against stale late closes", async (t) => {
  const ctx = new Context();
  const platform = await ctx.use(AgentPlatformService);
  t.after(() => ctx.fiber.dispose());

  let closeCalls = 0;
  let createCalls = 0;
  let holdSecondStart: (() => void) | null = null;

  platform.registerAgent({
    manifest: {
      id: "cas-agent",
      name: "CAS Agent",
      protocol: "aap",
      platforms: ["macos", "linux", "windows"],
    },
    async probe() {
      return { installed: true };
    },
    async createRuntime() {
      createCalls += 1;
      if (createCalls === 2) {
        await new Promise<void>((resolve) => {
          holdSecondStart = resolve;
        });
      }
      return {
        handler: {} as never,
        protocolVersion: null,
        async close() {
          closeCalls += 1;
        },
        onExit: () => () => undefined,
      };
    },
  });

  // 1. Start epoch 1 and stop it with matching expectedEpoch=1
  const s1 = await platform.startAgent("cas-agent", {
    title: "CAS",
    defaultCwd: os.tmpdir(),
    args: [],
    env: {},
    settings: {},
  });
  assert.equal(s1.runtimeEpoch, 1);
  await platform.stopAgent("cas-agent", { expectedEpoch: 1 });
  assert.equal(closeCalls, 1);
  assert.equal(platform.isAgentRunning("cas-agent"), false);

  // 2. While epoch 2 is starting in-flight, a stale stopAgent(expectedEpoch=1) arrives:
  //    it MUST NOT cancel epoch 2's start or kill epoch 2 once it finishes!
  const s2Promise = platform.startAgent("cas-agent", {
    title: "CAS",
    defaultCwd: os.tmpdir(),
    args: [],
    env: {},
    settings: {},
  });
  await waitFor(() => holdSecondStart !== null, 2_000);
  const staleStopPromise = platform.stopAgent("cas-agent", { expectedEpoch: 1 });
  holdSecondStart!();
  const s2 = await s2Promise;
  await staleStopPromise;
  assert.equal(s2.runtimeEpoch, 2);
  assert.equal(platform.isAgentRunning("cas-agent"), true);
  assert.equal(closeCalls, 1, "stale expectedEpoch=1 must never close live epoch=2");

  // 3. Another stale stopAgent(expectedEpoch=1) while epoch 2 is live is a no-op
  await platform.stopAgent("cas-agent", { expectedEpoch: 1 });
  assert.equal(platform.isAgentRunning("cas-agent"), true);
  assert.equal(closeCalls, 1);

  // 4. Matching expectedEpoch=2 stops epoch 2 cleanly
  await platform.stopAgent("cas-agent", { expectedEpoch: 2 });
  assert.equal(platform.isAgentRunning("cas-agent"), false);
  assert.equal(closeCalls, 2);
});

test("Wave P3-B (P2-1): orches-skill merges CacheDb plugin manifests and synthesizes targets from third-party skillDirs", (t) => {
  const dataDir = makeTempDir(t, "aa-p3b-skill-data-");
  const homeDir = makeTempDir(t, "aa-p3b-skill-home-");
  mkdirSync(path.join(homeDir, ".third-party-agent"), { recursive: true });

  const cacheDb = new CacheDb(dataDir);
  cacheDb.setPluginManifests([
    {
      id: "third-party-agent",
      name: "Third Party Agent",
      protocol: "aap",
      platforms: ["macos", "linux", "windows"],
      skillDirs: ["~/.third-party-agent/skills"],
    },
  ]);
  cacheDb.close();

  const statuses = getOrchesSkillStatus({ homeDir, dataDir });
  const thirdParty = statuses.find((s) => s.id === "third-party-agent");
  assert.ok(thirdParty, "third-party plugin skillDirs should be synthesized from CacheDb manifest snapshot");
  assert.equal(thirdParty.detected, true);
  assert.equal(thirdParty.installed, false);

  const installed = installOrchesSkill({ homeDir, dataDir, targets: ["third-party-agent"] });
  assert.equal(installed.entries.length, 1);
  assert.equal(installed.entries[0]?.id, "third-party-agent");
  assert.equal(installed.entries[0]?.status, "installed");
  assert.equal(
    existsSync(path.join(homeDir, ".third-party-agent", "skills", "agents-anywhere", "SKILL.md")),
    true,
  );
});
