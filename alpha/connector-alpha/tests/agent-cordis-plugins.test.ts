import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Context } from "cordis";
import { AapError, cap, type AapHandler, type AgentDescriptor } from "@anywhere-labs/aap";

import {
  AgentDriverRegistryService,
  AgentProcess,
  AgentSupervisorService,
  BuiltinAgentDriversPlugin,
  ConnectorHost,
  defineAgentDriverPlugin,
  type AgentHandle,
  type AgentHandlerFactory,
  type AgentLaunchSpec,
} from "../src/index.js";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-agent-cordis-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSpec(overrides: Partial<AgentLaunchSpec> = {}): AgentLaunchSpec {
  return {
    agentId: "custom-agent",
    name: "Custom Agent",
    protocol: "acp",
    native: null,
    command: "fake-agent",
    args: [],
    env: {},
    fingerprint: "fp-1",
    ...overrides,
  };
}

function makeMockDescriptor(agentId: string): AgentDescriptor {
  return {
    id: agentId,
    title: "Mock Agent",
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
}

function makeMockHandler(agentId = "custom-agent"): AapHandler {
  const descriptor = makeMockDescriptor(agentId);
  return {
    getAgents: async () => ({ agents: [descriptor] }),
    watchAgents: async function* (_p, ctx) {
      yield { type: "agents_snapshot", agents: [descriptor] };
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) resolve();
        else ctx.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: async () => {
      throw new AapError("internal", "mock");
    },
    getSessions: async () => ({ sessions: [] }),
    watchSessions: async function* (_p, ctx) {
      yield { type: "sessions_snapshot", sessions: [] };
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) resolve();
        else ctx.signal?.addEventListener("abort", () => resolve(), { once: true });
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

test("AgentDriverRegistryService resolves all 8 built-in drivers and auto-unregisters custom Driver Plugins on Fiber dispose", async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });

  const registry = await ctx.use(AgentDriverRegistryService);
  await ctx.use(BuiltinAgentDriversPlugin);

  const ids = registry.list().map((d) => d.id);
  for (const expected of ["agy", "claude", "codex", "pi", "dsh", "workbuddy", "acp", "aap-stdio"]) {
    assert.ok(ids.includes(expected), `expected built-in driver ${expected} to be registered`);
  }

  assert.equal(registry.resolve(makeSpec({ native: "agy" }))?.id, "agy");
  assert.equal(registry.resolve(makeSpec({ native: "claude" }))?.id, "claude");
  assert.equal(registry.resolve(makeSpec({ native: "codex" }))?.id, "codex");
  assert.equal(registry.resolve(makeSpec({ native: "pi" }))?.id, "pi");
  assert.equal(registry.resolve(makeSpec({ native: "dsh" }))?.id, "dsh");
  assert.equal(registry.resolve(makeSpec({ native: "workbuddy" }))?.id, "workbuddy");
  assert.equal(registry.resolve(makeSpec({ protocol: "acp" }))?.id, "acp");
  assert.equal(registry.resolve(makeSpec({ protocol: "aap" }))?.id, "aap-stdio");

  // Mount a higher-priority custom Cordis Driver Plugin overriding ACP for a specific agentId
  let customLaunches = 0;
  const CustomPlugin = defineAgentDriverPlugin<{ targetId: string }>(
    "agent-driver:test-override",
    ({ targetId }) => ({
      id: "custom-override",
      priority: 200,
      matches: (spec) => spec.agentId === targetId,
      async launch() {
        customLaunches += 1;
        return {
          handler: makeMockHandler(targetId),
          protocolVersion: 2,
          close: async () => undefined,
          onExit: () => () => undefined,
        };
      },
    }),
  );

  const overrideFiber = ctx.use(CustomPlugin, { targetId: "my-custom" });
  await overrideFiber;

  assert.equal(registry.resolve(makeSpec({ agentId: "my-custom", protocol: "acp" }))?.id, "custom-override");
  assert.equal(registry.resolve(makeSpec({ agentId: "other-acp", protocol: "acp" }))?.id, "acp");

  const factory = registry.createHandlerFactory();
  const handle = await factory({
    spec: makeSpec({ agentId: "my-custom", protocol: "acp" }),
    title: "My Custom",
    defaultCwd: os.tmpdir(),
    onStderr: () => undefined,
  });
  assert.equal(customLaunches, 1);
  assert.equal(handle.protocolVersion, 2);
  await handle.close();

  // Disposing the custom plugin Fiber automatically removes the driver and restores fallback resolution
  await overrideFiber.dispose();
  assert.equal(registry.resolve(makeSpec({ agentId: "my-custom", protocol: "acp" }))?.id, "acp");
});

test("AgentSupervisorService + AgentProcess: lifecycle, unexpected exit, timeout, and instant stop-while-starting", async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  const supervisor = await ctx.use(AgentSupervisorService);

  const events: string[] = [];
  supervisor.on("agent:started", (id) => events.push(`started:${id}`));
  supervisor.on("agent:stopped", (id) => events.push(`stopped:${id}`));
  supervisor.on("agent:exited", (id, reason) => events.push(`exited:${id}:${reason}`));
  supervisor.on("agent:failed", (id) => events.push(`failed:${id}`));

  // 1. Normal startup -> unexpected exit cleans up Fiber and transitions to error
  let triggerExit: ((reason: string) => void) | null = null;
  const proc = new AgentProcess({
    agentId: "alpha-agent",
    title: "Alpha Agent",
    defaultCwd: os.tmpdir(),
    supervisor,
    factory: async () => ({
      handler: makeMockHandler("alpha-agent"),
      protocolVersion: 2,
      close: async () => undefined,
      onExit: (cb) => {
        triggerExit = cb;
        return () => {
          triggerExit = null;
        };
      },
    }),
  });

  await proc.start(makeSpec({ agentId: "alpha-agent" }));
  assert.equal(proc.status, "running");
  assert.equal(proc.protocolVersion, 2);
  assert.ok(proc.fiber, "running AgentProcess should expose its active Cordis Fiber");
  assert.deepEqual(supervisor.listAgentIds(), ["alpha-agent"]);

  triggerExit!("process crashed with code 1");
  assert.equal(proc.status, "error");
  assert.equal(proc.lastError, "process crashed with code 1");
  assert.equal(proc.fiber, null);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(supervisor.listAgentIds(), []);
  assert.ok(events.includes("started:alpha-agent"));
  assert.ok(events.includes("exited:alpha-agent:process crashed with code 1"));

  // 2. Startup timeout -> error + late handle auto-closed
  let lateClosed = false;
  let releaseSlowLaunch: ((h: AgentHandle) => void) | null = null;
  const timeoutProc = new AgentProcess({
    agentId: "slow-agent",
    title: "Slow Agent",
    defaultCwd: os.tmpdir(),
    startupTimeoutMs: 40,
    supervisor,
    factory: () =>
      new Promise<AgentHandle>((resolve) => {
        releaseSlowLaunch = resolve;
      }),
  });
  await assert.rejects(() => timeoutProc.start(makeSpec({ agentId: "slow-agent" })), /did not finish starting/);
  assert.equal(timeoutProc.status, "error");
  assert.deepEqual(supervisor.listAgentIds(), []);

  releaseSlowLaunch!({
    handler: makeMockHandler("slow-agent"),
    close: async () => {
      lateClosed = true;
    },
    onExit: () => () => undefined,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lateClosed, true, "late handle after startup timeout must be closed automatically");

  // 3. stop() while starting -> aborts signal immediately, rejects start with cancelled, stays disabled
  let sawAbort = false;
  const cancelProc = new AgentProcess({
    agentId: "cancel-agent",
    title: "Cancel Agent",
    defaultCwd: os.tmpdir(),
    startupTimeoutMs: 10_000,
    supervisor,
    factory: async ({ signal }) => {
      return await new Promise<AgentHandle>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            sawAbort = true;
            reject(new AapError("cancelled", "aborted by supervisor"));
          },
          { once: true },
        );
      });
    },
  });

  const startPromise = cancelProc.start(makeSpec({ agentId: "cancel-agent" }));
  assert.equal(cancelProc.status, "starting");
  await new Promise((r) => setTimeout(r, 15));
  await cancelProc.stop();
  assert.equal(sawAbort, true, "stop() while starting must immediately abort launch signal");
  assert.equal(cancelProc.status, "disabled");
  await assert.rejects(
    () => startPromise,
    (err: unknown) => err instanceof AapError && err.code === "cancelled",
  );
  assert.deepEqual(supervisor.listAgentIds(), []);
});

test("AgentProcess.updateSpec uses native Cordis v4 fiber.on('update'): hot-patches same fingerprint and reloads on fingerprint change", async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  const supervisor = await ctx.use(AgentSupervisorService);

  let launches = 0;
  let closes = 0;
  const appliedDirs: string[] = [];

  const factory: AgentHandlerFactory = async ({ spec }) => {
    launches += 1;
    return {
      handler: makeMockHandler(spec.agentId),
      protocolVersion: null,
      setCreateAppDataDir: (dir) => {
        appliedDirs.push(dir);
      },
      close: async () => {
        closes += 1;
      },
      onExit: () => () => undefined,
    };
  };

  const proc = new AgentProcess({
    agentId: "antigravity",
    title: "Antigravity",
    defaultCwd: os.tmpdir(),
    supervisor,
    factory,
  });

  const spec1 = makeSpec({
    agentId: "antigravity",
    native: "agy",
    agyAppDataDir: "antigravity-cli",
    fingerprint: "agy-fp-v1",
  });
  await proc.start(spec1);
  assert.equal(launches, 1);
  assert.equal(closes, 0);
  const originalFiber = proc.fiber;

  // Same fingerprint + updated agyAppDataDir -> hot-patched in place without restarting!
  const spec1Hot = makeSpec({
    agentId: "antigravity",
    native: "agy",
    agyAppDataDir: "antigravity",
    fingerprint: "agy-fp-v1",
  });
  await proc.updateSpec(spec1Hot);
  assert.equal(launches, 1, "same-fingerprint hot update must NOT relaunch the process");
  assert.equal(closes, 0, "same-fingerprint hot update must NOT close the active handle");
  assert.deepEqual(appliedDirs, ["antigravity"]);
  assert.equal(proc.fiber, originalFiber);
  assert.equal(proc.status, "running");

  // Changed fingerprint -> Cordis reloads the Fiber (closes old handle, starts new handle)
  const spec2 = makeSpec({
    agentId: "antigravity",
    native: "agy",
    agyAppDataDir: "antigravity",
    fingerprint: "agy-fp-v2",
  });
  await proc.updateSpec(spec2);
  assert.equal(closes, 1, "changed fingerprint must close the previous handle via Fiber unload");
  assert.equal(launches, 2, "changed fingerprint must relaunch via Fiber reload");
  assert.equal(proc.fingerprint, "agy-fp-v2");
  assert.equal(proc.status, "running");

  await proc.stop();
  assert.equal(closes, 2);
});

test("ConnectorHost exposes live agentDrivers & agentSupervisor Cordis services and tears down plugin-driven agents on stop()", async (t) => {
  const dir = makeTempDir(t);
  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    port: 0,
    mcpPort: 0,
    enablePresence: false,
    lanOptions: { disableMdns: true, allowPortFallback: true },
    hubOptions: { tickIntervalMs: 0 },
  });
  t.after(async () => {
    await host.stop();
  });

  await host.start();

  const drivers = host.cordis.get("agentDrivers");
  const supervisor = host.cordis.get("agentSupervisor");
  const pluginHost = host.cordis.get("pluginHost");
  assert.ok(drivers, "ConnectorHost must mount agentDrivers service");
  assert.ok(supervisor, "ConnectorHost must mount agentSupervisor service");
  assert.ok(pluginHost, "ConnectorHost must mount isolated pluginHost service");
  assert.equal(
    drivers.list().length,
    0,
    "built-in agents run in isolated PluginHost; host agentDrivers stays clean for custom host driver plugins",
  );
  const catalog = await pluginHost.bridge.listCatalog();
  assert.equal(catalog.length, 19, "all 19 built-in Agent Cordis plugins should be active in isolated PluginHost");

  // Plug a live third-party Cordis Agent Driver directly onto host.cordis (no agentHandlerFactory override!)
  let pluginLaunches = 0;
  let pluginCloses = 0;
  const LiveDemoDriverPlugin = defineAgentDriverPlugin<void>("agent-driver:live-demo", () => ({
    id: "live-demo",
    priority: 200,
    matches: (spec) => spec.agentId === "demo-plugin-agent",
    async launch({ spec }) {
      pluginLaunches += 1;
      return {
        handler: makeMockHandler(spec.agentId),
        protocolVersion: 2,
        close: async () => {
          pluginCloses += 1;
        },
        onExit: () => () => undefined,
      };
    },
  }));
  await host.cordis.use(LiveDemoDriverPlugin);

  host.stateDb.upsertCustomAgent({
    agentId: "demo-plugin-agent",
    name: "Demo Plugin Agent",
    protocol: "acp",
    command: "unused-by-plugin",
    args: [],
    env: {},
    enabled: true,
    scratchDirs: [],
  });

  await host.hub.restartAgent("demo-plugin-agent");
  assert.equal(pluginLaunches, 1, "hub should launch agent via the registered Cordis Driver Plugin");
  assert.deepEqual(supervisor.listAgentIds(), ["demo-plugin-agent"]);

  // Stopping ConnectorHost tears down the Cordis root Fiber -> closes live agent handle + disposes services
  await host.stop();
  assert.equal(pluginCloses, 1, "ConnectorHost.stop() must close live supervised agent Fibers");
  assert.equal(host.cordis.get("agentDrivers"), undefined);
  assert.equal(host.cordis.get("agentSupervisor"), undefined);
});
