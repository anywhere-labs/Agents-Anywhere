import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AapError, cap, type AapHandler, type AgentDescriptor } from "@anywhere-labs/aap";

import {
  ConnectorHost,
  defineAgentDriverPlugin,
} from "../src/index.js";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-full-cordis-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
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
      "hub",
      "pairing",
      "rpcServices",
      "localMesh",
      "localMcpCoordinator",
      "lanCoordinator",
      "remoteConnection",
    ] as const,
    apply(ctx) {
      inspectedSummary = {
        hasStateDb: Boolean(ctx.storage.stateDb),
        hasGate: Boolean(ctx.security.gate),
        hasAgentConfig: Boolean(ctx.agentConfig.engine),
        hasEightDrivers: ctx.agentDrivers.list().length === 8,
        hasSupervisor: Boolean(ctx.agentSupervisor),
        hasTerminals: ctx.terminals.activeCount === 0,
        hasPreviews: ctx.previews.activeCount === 0,
        hasAccount: Boolean(ctx.account),
        hasRemoteUpdate: Boolean(ctx.hostRemoteUpdate),
        hasTelemetry: Boolean(ctx.telemetry.reporter),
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
  assert.ok(inspectedSummary, "inspector plugin should resolve all 18 injected Cordis services");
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

  // 3. Full root teardown cascades across Hub watch Fibers, Agent Fibers, and all 18 Cordis services
  await host.stop();
  await waitFor(() => watchSessionsAborted && watchAgentsAborted && handleClosed);

  for (const serviceName of [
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
