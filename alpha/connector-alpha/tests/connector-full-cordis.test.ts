import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { AapError, cap, type AapHandler, type AgentDescriptor } from "@anywhere-labs/aap";

import {
  ConnectorHost,
  defineAgentDriverPlugin,
} from "../src/index.js";
import { makeTempDir as makeSharedTempDir, waitFor } from "./_helpers/test-helpers.js";

function makeTempDir(t: test.TestContext): string {
  return makeSharedTempDir(t, "aa-full-cordis-");
}

function makeStreamingMockHandler(
  agentId: string,
  hooks: {
    onWatchSessionsStarted: () => void;
    onWatchSessionsAborted: () => void;
    onWatchAgentsAborted: () => void;
  },
): AapHandler {
  const descriptor: AgentDescriptor = {
    id: agentId,
    title: "Streaming Cordis Agent",
    protocol_version: "0.1",
    status: "ready",
    auth: { status: "authenticated", methods: [] },
    capabilities: {
      get_sessions: cap(true, true),
      watch_sessions: cap(true, true),
      create_session: cap(true, true),
      inspect_context: cap(false, false, "not_supported"),
    },
  };
  return {
    getAgents: async () => ({ agents: [descriptor] }),
    watchAgents: async function* (_p, ctx) {
      yield { type: "agents_snapshot", agents: [descriptor] };
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) {
          hooks.onWatchAgentsAborted();
          resolve();
        } else {
          ctx.signal?.addEventListener(
            "abort",
            () => {
              hooks.onWatchAgentsAborted();
              resolve();
            },
            { once: true },
          );
        }
      });
    },
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: async () => {
      throw new AapError("internal", "mock");
    },
    getSessions: async () => ({ sessions: [] }),
    watchSessions: async function* (_p, ctx) {
      hooks.onWatchSessionsStarted();
      yield { type: "sessions_snapshot", sessions: [] };
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) {
          hooks.onWatchSessionsAborted();
          resolve();
        } else {
          ctx.signal?.addEventListener(
            "abort",
            () => {
              hooks.onWatchSessionsAborted();
              resolve();
            },
            { once: true },
          );
        }
      });
    },
    getSession: async () => {
      throw new AapError("not_found", "no session");
    },
    createSession: async () => {
      throw new AapError("internal", "mock");
    },
    renameSession: async () => {
      throw new AapError("internal", "mock");
    },
    deleteSession: async () => ({ ok: true }),
    forkSession: async () => {
      throw new AapError("internal", "mock");
    },
    rewindSession: async () => {
      throw new AapError("internal", "mock");
    },
    runSessionAction: async () => ({}),
    getSnapshot: async () => {
      throw new AapError("not_found", "no session");
    },
    getTimeline: async () => ({ epoch: "e1", turns: [], has_more: false }),
    watchSession: async function* () {
      throw new AapError("not_found", "no session");
    },
    send: async () => {
      throw new AapError("internal", "mock");
    },
    cancelQueued: async () => ({ ok: true }),
    promoteQueued: async () => {
      throw new AapError("internal", "mock");
    },
    interrupt: async () => ({ ok: true }),
    setSelections: async () => ({ selections: [] }),
    runCommand: async () => ({}),
    interact: async () => ({ resolved: false }),
    getCommands: async () => ({ commands: [] }),
    getSlots: async () => ({ slots: [] }),
    watchSlots: async function* () {
      yield { type: "slots_snapshot", slots: [] };
    },
    getSlot: async () => {
      throw new AapError("not_found", "no slot");
    },
    watchSlot: async function* () {
      throw new AapError("not_found", "no slot");
    },
  };
}

test("Full ConnectorHost Cordis tree: all 18 services inject cleanly, hub watch Fibers abort on stop, and root teardown cascades completely", async (t) => {
  const dir = makeTempDir(t);
  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    port: 0,
    mcpPort: 0,
    enablePresence: false,
    lanOptions: { disableMdns: true, allowPortFallback: true },
    hubOptions: { tickIntervalMs: 50 },
  });
  t.after(async () => {
    await host.stop();
  });

  await host.start();

  // 1. Verify full Cordis service tree is mounted & injectable via a single consumer plugin
  let inspectedSummary: Record<string, boolean> | null = null;
  let pluginWorkerPid: number | null = null;
  const inspectorFiber = host.cordis.use({
    name: "full-tree-inspector",
    inject: [
      "hostBus",
      "storage",
      "security",
      "agentConfig",
      "agentDrivers",
      "agentSupervisor",
      "terminals",
      "previews",
      "account",
      "hostRemoteUpdate",
      "telemetry",
      "localRouter",
      "pluginHost",
      "hub",
      "pairing",
      "rpcServices",
      "localMesh",
      "localMcpCoordinator",
      "lanCoordinator",
      "remoteConnection",
    ] as const,
    async apply(ctx) {
      const health = await ctx.pluginHost.health();
      const catalog = await ctx.pluginHost.bridge.listCatalog();
      pluginWorkerPid = health.pid;
      inspectedSummary = {
        hasStateDb: Boolean(ctx.storage.stateDb),
        hasGate: Boolean(ctx.security.gate),
        hasAgentConfig: Boolean(ctx.agentConfig.engine),
        hasIsolatedNineteenBuiltins: catalog.length === 19 && ctx.agentDrivers.list().length === 0,
        hasSupervisor: Boolean(ctx.agentSupervisor),
        hasTerminals: ctx.terminals.activeCount === 0,
        hasPreviews: ctx.previews.activeCount === 0,
        hasAccount: Boolean(ctx.account),
        hasRemoteUpdate: Boolean(ctx.hostRemoteUpdate),
        hasTelemetry: Boolean(ctx.telemetry.reporter),
        hasLocalRouter: ctx.localRouter.isRunning,
        hasPluginHostIsolated: health.ok && health.pid !== process.pid && !health.safe_mode,
        hasHub: Boolean(ctx.hub.hub),
        hasPairing: Boolean(ctx.pairing.lanPeers),
        hasRpcServices: ctx.rpcServices.businessServices.length === 7,
        hasLocalMesh: Boolean(ctx.localMesh.url),
        hasLocalMcpCoord: Boolean(ctx.localMcpCoordinator),
        hasLanCoord: Boolean(ctx.lanCoordinator),
        hasRemoteConn: ctx.remoteConnection.connection === "offline",
      };
    },
  });
  await inspectorFiber;
  assert.ok(inspectedSummary, "inspector plugin should resolve all 20 injected Cordis services");
  assert.ok(pluginWorkerPid && pluginWorkerPid !== process.pid, "Plugin Host must run in a separate OS PID");
  for (const [key, val] of Object.entries(inspectedSummary!)) {
    assert.equal(val, true, `expected ${key} to be true`);
  }

  // 2. Mount a live Cordis Agent Driver Plugin and verify Hub's AgentWatchHandle Fiber streams & cleans up
  let watchSessionsStarted = false;
  let watchSessionsAborted = false;
  let watchAgentsAborted = false;
  let handleClosed = false;

  const StreamingPlugin = defineAgentDriverPlugin<void>("agent-driver:streaming-check", () => ({
    id: "streaming-check",
    priority: 200,
    matches: (spec) => spec.agentId === "stream-agent",
    async launch({ spec }) {
      return {
        handler: makeStreamingMockHandler(spec.agentId, {
          onWatchSessionsStarted: () => {
            watchSessionsStarted = true;
          },
          onWatchSessionsAborted: () => {
            watchSessionsAborted = true;
          },
          onWatchAgentsAborted: () => {
            watchAgentsAborted = true;
          },
        }),
        protocolVersion: 2,
        close: async () => {
          handleClosed = true;
        },
        onExit: () => () => undefined,
      };
    },
  }));
  await host.cordis.use(StreamingPlugin);

  const runtimeEvents: string[] = [];
  const offRuntime = host.hub.subscribeRuntime((agentId) => {
    runtimeEvents.push(agentId);
  });

  host.stateDb.upsertCustomAgent({
    agentId: "stream-agent",
    name: "Stream Agent",
    protocol: "acp",
    command: "unused",
    args: [],
    env: {},
    enabled: true,
    scratchDirs: [],
  });

  await host.hub.restartAgent("stream-agent");
  await waitFor(() => watchSessionsStarted);
  assert.ok(runtimeEvents.includes("stream-agent"), "HubEventBus should emit runtime updates");
  assert.deepEqual(host.cordis.get("agentSupervisor")?.listAgentIds(), ["stream-agent"]);
  offRuntime();

  // 3. Full root teardown cascades across Hub watch Fibers, Agent Fibers, isolated Plugin Host, and all 20 Cordis services
  await host.stop();
  await waitFor(() => watchSessionsAborted && watchAgentsAborted && handleClosed);
  assert.throws(() => process.kill(pluginWorkerPid!, 0), /ESRCH/, "Plugin Host worker must exit on host.stop()");

  for (const serviceName of [
    "hostBus",
    "hostLifecycle",
    "storage",
    "security",
    "agentConfig",
    "agentDrivers",
    "agentSupervisor",
    "terminals",
    "previews",
    "account",
    "hostRemoteUpdate",
    "telemetry",
    "localRouter",
    "pluginHost",
    "hub",
    "pairing",
    "rpcServices",
    "localMesh",
    "localMcpCoordinator",
    "lanCoordinator",
    "remoteConnection",
  ] as const) {
    assert.equal(
      host.cordis.get(serviceName),
      undefined,
      `Cordis service "${serviceName}" must be disposed after host.stop()`,
    );
  }
});

test("Connector Cordis architectural guardrails: no #private on Service subclasses, DAG direction, and file-size ratchets", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const connectorRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (entry === "generated" || entry === "node_modules") continue;
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...walk(full));
      else if (full.endsWith(".ts")) out.push(full);
    }
    return out;
  };

  // 1. Repo-wide Cordis Service Proxy safety (zero ES #private on any extends Service class)
  const allSrcFiles = walk(path.join(connectorRoot, "src"));
  assert.ok(allSrcFiles.length >= 60, "expected >= 60 Connector src files scanned");

  let serviceFileCount = 0;
  for (const file of allSrcFiles) {
    const src = readFileSync(file, "utf8");
    if (/\bextends\s+Service\b/.test(src)) {
      serviceFileCount += 1;
      assert.doesNotMatch(
        src,
        /(?:^\s*(?:readonly\s+)?#[a-zA-Z_]|this\.#[a-zA-Z_])/m,
        `${path.relative(connectorRoot, file)}: Cordis Service subclass must use TypeScript private _ (ES #private fails under Cordis Proxy)`,
      );
    }
  }
  assert.ok(serviceFileCount >= 10, "expected >= 10 Cordis Service subclasses scanned");

  // 2. Strict one-way DAG & Cordis plugin caps under src/host/cordis/ and src/runtime/agents/drivers/
  const hostCordisFiles = walk(path.join(connectorRoot, "src", "host", "cordis"));
  const driverFiles = walk(path.join(connectorRoot, "src", "runtime", "agents", "drivers"));
  assert.ok(hostCordisFiles.length >= 10, "expected >= 10 host Cordis modules scanned");
  assert.ok(driverFiles.length >= 4, "expected >= 4 agent driver modules scanned");

  for (const file of hostCordisFiles) {
    const rel = path.relative(connectorRoot, file).replace(/\\/g, "/");
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(
      src,
      /\bfrom\s+["']\.\.\/connector-host(?:\.js)?["']/,
      `${rel} must not back-import ../connector-host — inject services via Cordis ctx/hostBus instead`,
    );
    const lines = src.split("\n").length;
    assert.ok(lines <= 750, `${rel} grew to ${lines} lines (host Cordis plugin cap 750)`);
  }
  for (const file of driverFiles) {
    const rel = path.relative(connectorRoot, file).replace(/\\/g, "/");
    const lines = readFileSync(file, "utf8").split("\n").length;
    assert.ok(lines <= 450, `${rel} grew to ${lines} lines (agent driver module cap 450)`);
  }

  // 3. No dual timers/AbortControllers in hub-cordis.ts or preStarted bridge in agent-supervisor.ts
  const hubCordisSrc = readFileSync(path.join(connectorRoot, "src", "runtime", "agents", "hub-cordis.ts"), "utf8");
  assert.doesNotMatch(hubCordisSrc, /\bnew AbortController\b/, "hub-cordis.ts must use ctx.fiber.signal instead of dual AbortControllers");
  assert.doesNotMatch(hubCordisSrc, /\bpendingTimer\b/, "AgentWatchHandle must not keep a duplicate pendingTimer");
  const supervisorSrc = readFileSync(path.join(connectorRoot, "src", "runtime", "agents", "drivers", "agent-supervisor.ts"), "utf8");
  assert.doesNotMatch(supervisorSrc, /\bpreStarted\b/, "AgentInstanceConfig must not carry dual-track preStarted bridges");

  // 4. Refactored caps + global "no new mega-file" ratchet across src/ (new files <= 1,200 lines)
  const agentProcLines = readFileSync(path.join(connectorRoot, "src", "runtime", "agents", "agent-process.ts"), "utf8").split("\n").length;
  assert.ok(agentProcLines <= 500, `agent-process.ts grew to ${agentProcLines} lines (cap 500)`);

  const legacyCeilings = new Map<string, number>([
    ["src/runtime/agents/multi-agent-aap-hub.ts", 1100],
    ["src/services/agents-service.ts", 1100],
    ["src/cli/orches-cli.ts", 600],
    ["src/storage/state-db.ts", 2500],
    ["src/runtime/mcp/local-mcp-server.ts", 2500],
    ["src/runtime/agents/cc-switch.ts", 2450],
    ["src/cli/cli-runner.ts", 2450],
    ["src/services/device-service.ts", 2250],
    ["src/runtime/terminal/terminal-manager.ts", 2000],
    ["src/runtime/agents/workbuddy/adapter.ts", 2000],
    ["src/runtime/agents/agent-updater.ts", 1850],
    ["src/runtime/device/device-ops.ts", 1850],
    ["src/cli/orches-client.ts", 1750],
    ["src/services/local-admin-service.ts", 1750],
    ["src/cli/orches-installer.ts", 1600],
    ["src/common/network-proxy.ts", 1550],
    ["src/runtime/agents/agent-catalog.ts", 1350],
    ["src/runtime/agents/dsh-bridge.ts", 1300],
    ["src/security/device-gate.ts", 1250],
  ]);
  for (const file of allSrcFiles) {
    const rel = path.relative(connectorRoot, file).replace(/\\/g, "/");
    const lines = readFileSync(file, "utf8").split("\n").length;
    const cap = legacyCeilings.get(rel) ?? 1200;
    assert.ok(
      lines <= cap,
      `${rel} grew to ${lines} lines (ratchet cap ${cap}) — extract a focused sibling module or Cordis plugin instead`,
    );
  }

  // 5. Wave P3-B permanent gate: Connector Core zero-hardcoded-Agent-ID invariant
  const compatFile = path.join(connectorRoot, "src", "services", "legacy-agent-settings-compat.ts");
  const compatLines = readFileSync(compatFile, "utf8").split("\n").length;
  assert.ok(
    compatLines < 150,
    `src/services/legacy-agent-settings-compat.ts grew to ${compatLines} lines (strict cap < 150)`,
  );

  const coreWhitelist = new Set<string>([
    "src/runtime/telemetry/telemetry-reporter.ts",
    "src/services/legacy-agent-settings-compat.ts",
  ]);
  const coreFiles = [
    ...walk(path.join(connectorRoot, "src", "host")),
    ...walk(path.join(connectorRoot, "src", "plugin-host")),
    ...walk(path.join(connectorRoot, "src", "services")),
    path.join(connectorRoot, "src", "runtime", "agents", "multi-agent-aap-hub.ts"),
    path.join(connectorRoot, "src", "runtime", "agents", "hub-cordis.ts"),
    ...walk(path.join(connectorRoot, "src", "runtime", "agents", "hub")),
    path.join(connectorRoot, "src", "cli", "offline-ops.ts"),
    path.join(connectorRoot, "src", "cli", "orches-skill.ts"),
  ];
  assert.ok(coreFiles.length >= 25, `expected >= 25 Core files scanned, got ${coreFiles.length}`);

  const forbiddenImportRe =
    /\b(?:from\s+["'][^"']*(?:agy-native-manager|codex-bridge-manager|dsh-bridge|workbuddy\/|native-drivers|vendor-drivers)[^"']*["']|AGENT_CATALOG)\b/;
  const forbiddenLegacyHelperRe =
    /\b(?:isNativeDshAgent|applyAgyAppDataDir|effectiveAgyTransport|effectiveCodexDesktopBridge|getCodexBridgeManager)\b/;
  const builtinIds =
    "antigravity|agy|codex|claude|dsh|workbuddy|pi|gemini|kimi|qwen|opencode|cursor|copilot|minimax|goose|kilo|qoder|codebuddy|omp|amp|auggie";
  const hardcodedBranchRe = new RegExp(
    `(?:===|!==|case\\s+)\\s*["'\`](?:${builtinIds})["'\`]|["'\`](?:${builtinIds})["'\`]\\s*(?:===|!==)|\\.(?:includes|has|get)\\(\\s*["'\`](?:${builtinIds})["'\`]\\s*\\)`,
  );

  const stripCommentsAndDescriptions = (source: string): string =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\bdescription:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g, 'description: ""');

  for (const file of coreFiles) {
    const rel = path.relative(connectorRoot, file).replace(/\\/g, "/");
    if (coreWhitelist.has(rel)) continue;
    const cleaned = stripCommentsAndDescriptions(readFileSync(file, "utf8"));
    assert.doesNotMatch(
      cleaned,
      forbiddenImportRe,
      `${rel}: Connector Core must not import plugin-owned drivers/managers or AGENT_CATALOG`,
    );
    assert.doesNotMatch(
      cleaned,
      forbiddenLegacyHelperRe,
      `${rel}: Connector Core must not reintroduce legacy hardcoded agent helper`,
    );
    assert.doesNotMatch(
      cleaned,
      hardcodedBranchRe,
      `${rel}: Connector Core must not branch on hardcoded built-in Agent IDs — read plugin manifest / PluginRuntimeBridge instead`,
    );
  }
});

test("AgentWatchHandle single-lifecycle turnEndRefresh & standalone AgentProcess/factory Cordis disposal", async () => {
  const { Context } = await import("cordis");
  const { AgentWatchHandle } = await import("../src/runtime/agents/hub-cordis.js");
  const { AgentProcess, createDefaultAgentHandlerFactory } = await import(
    "../src/runtime/agents/agent-process.js"
  );

  // 1. AgentWatchHandle schedules turnEndRefresh cleanly on tick 0 and cancels via single fiber.dispose()
  const ctx = new Context();
  let refreshes = 0;
  let watchAborted = false;
  const watch = new AgentWatchHandle(ctx, {
    agentId: "w1",
    handler: makeStreamingMockHandler("w1", {
      onWatchSessionsStarted: () => undefined,
      onWatchSessionsAborted: () => {
        watchAborted = true;
      },
      onWatchAgentsAborted: () => undefined,
    }),
    turnEndRefreshDelayMs: 25,
    onSessionsEvent: () => undefined,
    onAgentDescriptor: () => undefined,
    onTurnEndRefresh: () => {
      refreshes += 1;
    },
    onLog: () => undefined,
  });
  watch.scheduleTurnEndRefresh();
  await waitFor(() => refreshes === 1, 2_000);
  watch.scheduleTurnEndRefresh();
  watch.dispose();
  await waitFor(() => watchAborted && !watch.fiber.isLive, 2_000);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(refreshes, 1, "disposing AgentWatchHandle must cancel pending turnEndTimer");
  await ctx.fiber.dispose();

  // 2. Standalone AgentProcess disposes its self-owned fallback Cordis supervisor on stop(),
  //    and createDefaultAgentHandlerFactory exposes a clean dispose() hook.
  const defaultFactory = createDefaultAgentHandlerFactory();
  await defaultFactory.resolveStartupTimeoutMs?.(
    {
      agentId: "custom",
      name: "Custom",
      protocol: "acp",
      native: null,
      command: "echo",
      args: [],
      env: {},
      fingerprint: "fp-default",
    },
    5_000,
  );
  assert.equal(typeof defaultFactory.dispose, "function");
  await defaultFactory.dispose?.();

  let closed = false;
  const proc = new AgentProcess({
    agentId: "standalone",
    title: "Standalone",
    defaultCwd: process.cwd(),
    factory: async () => ({
      handler: makeStreamingMockHandler("standalone", {
        onWatchSessionsStarted: () => undefined,
        onWatchSessionsAborted: () => undefined,
        onWatchAgentsAborted: () => undefined,
      }),
      protocolVersion: 2,
      async close() {
        closed = true;
      },
      onExit: () => () => undefined,
    }),
  });
  await proc.start({
    agentId: "standalone",
    name: "Standalone",
    protocol: "acp",
    native: null,
    command: "unused",
    args: [],
    env: {},
    fingerprint: "fp-standalone",
  });
  assert.equal(proc.status, "running");
  await proc.stop();
  assert.equal(proc.status, "disabled");
  assert.equal(closed, true);
});
