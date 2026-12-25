import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AapSessionEngine,
  applyAgentsWatchEvent,
  applySessionsWatchEvent,
  applySlotWatchEvent,
  applySlotsWatchEvent,
  applyWatchEvent,
  cap,
  createClientSessionView,
  type AapHandler,
  type AgentDescriptor,
  type Session,
  type SessionCapabilities,
  type SlotSnapshot,
  type SlotSummary,
  type WatchEvent,
} from "@anywhere-labs/aap";

import { AGENT_CATALOG } from "../src/runtime/agents/agent-catalog.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

const CAPS: SessionCapabilities = {
  send: cap(true, true),
  steer: cap(true, true),
  queue: cap(true, true),
  interrupt: cap(true, true),
  rename: cap(true, true),
  delete: cap(false, false),
  fork: cap(true, true),
  rewind: cap(false, false),
  set_selections: cap(true, true),
  run_command: cap(true, true),
  input_image: cap(true, true),
  input_audio: cap(false, false),
  input_file: cap(true, true),
};

function makeSession(id: string, agentId = "antigravity", cwd = "/repo"): Session {
  const now = "2026-12-10T00:00:00Z";
  return {
    id,
    agent: { id: agentId, title: `Agent ${agentId}` },
    title: `Session ${id}`,
    cwd,
    status: "idle",
    created_at: now,
    updated_at: now,
    capabilities: CAPS,
    selections: [],
    commands: [],
    actions: [],
  };
}

function makeAgent(id: string, title = `Agent ${id}`): AgentDescriptor {
  return {
    id,
    title,
    protocol_version: "0.1",
    status: "ready",
    auth: { status: "authenticated", methods: [] },
    capabilities: {
      create_session: cap(true, true),
      get_sessions: cap(true, true),
      watch_sessions: cap(true, true),
      inspect_context: cap(true, true),
    },
  };
}

function createEngineHandler(engine: AapSessionEngine): AapHandler {
  return {
    getAgents: async () => ({ agents: engine.getAgents() }),
    watchAgents: (_p, ctx) => engine.watchAgents(ctx.signal),
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: async () => ({
      agent: { id: "antigravity", title: "Antigravity" },
      capabilities: CAPS,
      selections: [],
      commands: [],
    }),
    getSessions: async (p) => ({
      sessions: engine.listSessions({
        ...(p.agent ? { agent: p.agent } : {}),
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.limit ? { limit: p.limit } : {}),
        ...(p.summary_only ? { summaryOnly: p.summary_only } : {}),
      }),
    }),
    watchSessions: (p, ctx) =>
      engine.watchSessions(
        {
          ...(p.agent ? { agent: p.agent } : {}),
          ...(p.cwd ? { cwd: p.cwd } : {}),
          ...(p.summary_only ? { summaryOnly: p.summary_only } : {}),
        },
        ctx.signal,
      ),
    getSession: async ({ session_id }) => ({ session: engine.getSession(session_id) }),
    createSession: async () => {
      throw new Error("unused");
    },
    renameSession: async () => {
      throw new Error("unused");
    },
    deleteSession: async () => ({ ok: true }),
    forkSession: async () => {
      throw new Error("unused");
    },
    rewindSession: async () => {
      throw new Error("unused");
    },
    runSessionAction: async () => ({}),
    getSnapshot: async ({ session_id, max_turns, include_commands, slot_kinds }) =>
      engine.getSnapshot(session_id, max_turns, {
        ...(include_commands !== undefined ? { includeCommands: include_commands } : {}),
        ...(slot_kinds ? { slotKinds: slot_kinds } : {}),
      }),
    getTimeline: async (p) => engine.getTimeline(p),
    watchSession: ({ session_id, max_turns, include_commands, slot_kinds }, ctx) =>
      engine.watchSession(session_id, max_turns, ctx.signal, {
        ...(include_commands !== undefined ? { includeCommands: include_commands } : {}),
        ...(slot_kinds ? { slotKinds: slot_kinds } : {}),
      }),
    send: async () => {
      throw new Error("unused");
    },
    cancelQueued: async () => ({ ok: true }),
    promoteQueued: async () => {
      throw new Error("unused");
    },
    interrupt: async () => ({ ok: true }),
    setSelections: async () => ({ selections: [] }),
    runCommand: async () => ({}),
    interact: async () => ({ resolved: true }),
    getCommands: async ({ session_id }) => ({ commands: engine.getCommands(session_id) }),
    getSlots: async ({ session_id, kinds }) => ({ slots: engine.getSlots(session_id, kinds) }),
    watchSlots: ({ session_id, kinds }, ctx) => engine.watchSlots(session_id, kinds, ctx.signal),
    getSlot: async ({ session_id, slot_id, max_turns }) => engine.getSlotSnapshot(session_id, slot_id, max_turns),
    watchSlot: ({ session_id, slot_id, max_turns }, ctx) => engine.watchSlot(session_id, slot_id, max_turns, ctx.signal),
  };
}

test("MultiAgentAapHub.watchSession propagates backpressure, coalesces bursts, and never drops terminal states", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-hub-bp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDb = new StateDb(path.join(dir, "state.db"));
  const cacheDb = new CacheDb(path.join(dir, "cache.db"));
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const engine = new AapSessionEngine({ maxWatchBufferedFrames: 32 });
  engine.upsertAgent(makeAgent("antigravity", "Antigravity"));
  engine.registerSession(makeSession("s1", "antigravity", dir), { epoch: "ep_1" });
  engine.upsertTurn("s1", {
    id: "t1",
    seq: 1,
    status: "running",
    started_at: "2026-12-10T00:00:01Z",
    items: [],
  });
  engine.upsertItem("s1", "t1", {
    id: "tool_a",
    seq: 0,
    type: "tool",
    title: "Tool A",
    kind: "execute",
    status: "in_progress",
  });
  engine.putInteraction("s1", {
    id: "int_1",
    role: "permission",
    blocking: true,
    title: "Approve Tool A",
    actions: [{ id: "allow", kind: "button", label: "Allow" }],
    created_at: "2026-12-10T00:00:02Z",
  });

  const baseHandler = createEngineHandler(engine);
  let childPulls = 0;
  const instrumentedHandler: AapHandler = {
    ...baseHandler,
    watchSession: (params, ctx) => {
      const inner = baseHandler.watchSession(params, ctx);
      return {
        [Symbol.asyncIterator]() {
          const it = inner[Symbol.asyncIterator]();
          return {
            next: () => {
              childPulls += 1;
              return it.next();
            },
            return: () => (it.return ? it.return() : Promise.resolve({ value: undefined, done: true })),
          };
        },
      };
    },
  };

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    catalog: AGENT_CATALOG.filter((a) => a.id === "antigravity"),
    tickIntervalMs: 0,
    probeBinary: async () => ({ path: "/usr/bin/agy", version: "1.0.0" }),
    handlerFactory: async () => ({
      handler: instrumentedHandler,
      close: async () => undefined,
      onExit: () => () => undefined,
    }),
  });
  t.after(() => hub.dispose());
  await hub.enableAgent("antigravity");
  await hub.refreshSessions({ agentId: "antigravity", force: true });

  const ac = new AbortController();
  const iter = hub.watchSession({ session_id: "antigravity:s1" }, { signal: ac.signal })[Symbol.asyncIterator]();
  const init = await iter.next();
  assert.equal(init.done, false);
  assert.equal(init.value.type, "snapshot");
  assert.equal(init.value.snapshot.session.id, "antigravity:s1");
  let view = createClientSessionView(init.value.snapshot);

  // Pull-driven backpressure check: after reading initial snapshot, child was pulled only once (no runaway IIFE!).
  assert.equal(childPulls, 1);

  // Consumer stalls while Tool A completes, interaction closes, Tool B floods 3,000 chunks,
  // and metaBus fires 500 metadata overlay updates.
  engine.closeInteraction("s1", "int_1");
  engine.upsertItem("s1", "t1", {
    id: "tool_a",
    seq: 0,
    type: "tool",
    title: "Tool A",
    kind: "execute",
    status: "completed",
    output: "tool-a-done",
  });
  for (let i = 1; i <= 3000; i++) {
    engine.upsertItem("s1", "t1", {
      id: "tool_b",
      seq: 1,
      type: "tool",
      title: "Tool B",
      kind: "execute",
      status: i === 3000 ? "completed" : "in_progress",
      output: `chunk-${i}`,
    });
  }
  for (let i = 1; i <= 500; i++) {
    stateDb.setSessionCustomTitle("antigravity:s1", `Renamed ${i}`);
    hub.notifySessionMetaChanged("antigravity:s1");
  }

  // Child still has NOT been drained while consumer was stalled!
  assert.equal(childPulls, 1);

  // Drain coalesced events until Tool B reaches its final chunk (3,500+ raw events must coalesce into <= 10 frames).
  const received: WatchEvent[] = [];
  for (let i = 0; i < 15; i++) {
    const ev = await iter.next();
    assert.equal(ev.done, false);
    received.push(ev.value);
    view = applyWatchEvent(view, ev.value)!;
    const tb = view.turns[0]?.items.find((it) => it.id === "tool_b");
    if (tb && tb.type === "tool" && tb.status === "completed") break;
  }

  assert.ok(received.length <= 10, `expected <= 10 coalesced frames for 3500+ raw events, got ${received.length}`);
  assert.equal(
    received.filter((e) => e.type === "item_upsert" && e.item.id === "tool_b").length,
    1,
    "3000 Tool B chunks must coalesce into 1 item_upsert",
  );
  assert.deepEqual(view.interactions, []);
  const toolA = view.turns[0]?.items.find((it) => it.id === "tool_a");
  const toolB = view.turns[0]?.items.find((it) => it.id === "tool_b");
  assert.ok(toolA && toolA.type === "tool" && toolA.status === "completed" && toolA.output === "tool-a-done");
  assert.ok(toolB && toolB.type === "tool" && toolB.status === "completed" && toolB.output === "chunk-3000");
  assert.equal(view.session.title, "Renamed 500");

  ac.abort();
});

test("MultiAgentAapHub slow watchSession, watchSessions, watchAgents, watchSlots, and watchSlot self-heal via snapshots", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-hub-resync-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDb = new StateDb(path.join(dir, "state.db"));
  const cacheDb = new CacheDb(path.join(dir, "cache.db"));
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const engine = new AapSessionEngine({ maxWatchBufferedFrames: 4 });
  engine.upsertAgent(makeAgent("antigravity", "Antigravity"));
  engine.registerSession(makeSession("s1", "antigravity", dir), { epoch: "ep_1" });
  engine.upsertTurn("s1", {
    id: "t1",
    seq: 1,
    status: "running",
    started_at: "2026-12-10T00:00:01Z",
    items: [],
  });
  engine.upsertLogSlot(
    "s1",
    { id: "log_0", kind: "log", role: "terminal", title: "Log 0", status: "running", updated_at: "2026-12-10T00:00:01Z" },
    "init",
  );

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    catalog: AGENT_CATALOG.filter((a) => a.id === "antigravity"),
    tickIntervalMs: 0,
    watchMaxBufferedFrames: 3,
    probeBinary: async () => ({ path: "/usr/bin/agy", version: "1.0.0" }),
    handlerFactory: async () => ({
      handler: createEngineHandler(engine),
      close: async () => undefined,
      onExit: () => () => undefined,
    }),
  });
  t.after(() => hub.dispose());
  await hub.enableAgent("antigravity");
  await hub.refreshSessions({ agentId: "antigravity", force: true });

  // 1) watchSession distinct-item overflow -> fresh mapped snapshot
  const sessAc = new AbortController();
  const sessIter = hub.watchSession({ session_id: "antigravity:s1" }, { signal: sessAc.signal })[Symbol.asyncIterator]();
  const sessInit = await sessIter.next();
  assert.equal(sessInit.done, false);
  assert.equal(sessInit.value.type, "snapshot");
  for (let i = 0; i < 20; i++) {
    engine.upsertItem("s1", "t1", {
      id: `distinct_${i}`,
      seq: i,
      type: "message",
      parts: [{ type: "text", text: `msg ${i}` }],
    });
  }
  const sessResync = await sessIter.next();
  assert.equal(sessResync.done, false);
  assert.equal(sessResync.value.type, "snapshot");
  assert.equal(sessResync.value.snapshot.session.id, "antigravity:s1");
  assert.equal(sessResync.value.snapshot.turns[0]?.items.length, 20);
  sessAc.abort();

  // 2) watchSlot on noisy log slot -> 200 updates collapse into 1 latest slot_snapshot
  const slotAc = new AbortController();
  const slotIter = hub
    .watchSlot({ session_id: "antigravity:s1", slot_id: "log_0" }, { signal: slotAc.signal })
    [Symbol.asyncIterator]();
  const slotInit = await slotIter.next();
  assert.equal(slotInit.done, false);
  let slotView: SlotSnapshot | undefined = applySlotWatchEvent(undefined, slotInit.value);
  for (let i = 1; i <= 200; i++) {
    engine.upsertLogSlot(
      "s1",
      { id: "log_0", kind: "log", role: "terminal", title: "Log 0", status: i === 200 ? "completed" : "running", updated_at: "2026-12-10T00:00:02Z" },
      `log-line-${i}`,
    );
  }
  const slotLatest = await slotIter.next();
  assert.equal(slotLatest.done, false);
  assert.equal(slotLatest.value.type, "slot_snapshot");
  slotView = applySlotWatchEvent(slotView, slotLatest.value);
  assert.ok(slotView && slotView.kind === "log" && slotView.text === "log-line-200");
  slotAc.abort();

  // 3) watchSlots overflow -> fresh slots_snapshot
  const slotsAc = new AbortController();
  const slotsIter = hub
    .watchSlots({ session_id: "antigravity:s1", kinds: ["log"] }, { signal: slotsAc.signal })
    [Symbol.asyncIterator]();
  const slotsInit = await slotsIter.next();
  assert.equal(slotsInit.done, false);
  let slotsList: SlotSummary[] = applySlotsWatchEvent([], slotsInit.value);
  for (let i = 1; i <= 10; i++) {
    engine.upsertLogSlot(
      "s1",
      { id: `log_${i}`, kind: "log", role: "terminal", title: `Log ${i}`, status: "completed", updated_at: "2026-12-10T00:00:03Z" },
      `out ${i}`,
    );
  }
  const slotsResync = await slotsIter.next();
  assert.equal(slotsResync.done, false);
  assert.equal(slotsResync.value.type, "slots_snapshot");
  slotsList = applySlotsWatchEvent(slotsList, slotsResync.value);
  assert.equal(slotsList.length, 11);
  slotsAc.abort();

  // 4) watchSessions overflow -> fresh sessions_snapshot
  const listAc = new AbortController();
  const listIter = hub.watchSessions({}, { signal: listAc.signal })[Symbol.asyncIterator]();
  const listInit = await listIter.next();
  assert.equal(listInit.done, false);
  let sessionsList: Session[] = applySessionsWatchEvent([], listInit.value);
  for (let i = 2; i <= 12; i++) {
    const sid = `antigravity:s_${i}`;
    stateDb.upsertSessionMeta({
      id: sid,
      nativeSessionId: `s_${i}`,
      agentId: "antigravity",
      cwd: dir,
      title: `Session ${i}`,
    });
    hub.notifySessionMetaChanged(sid);
  }
  const listResync = await listIter.next();
  assert.equal(listResync.done, false);
  assert.equal(listResync.value.type, "sessions_snapshot");
  sessionsList = applySessionsWatchEvent(sessionsList, listResync.value);
  assert.ok(sessionsList.length >= 11, `expected >= 11 sessions in resync snapshot, got ${sessionsList.length}`);
  listAc.abort();

  // 5) watchAgents overflow -> fresh agents_snapshot
  const agentsAc = new AbortController();
  const agentsIter = hub.watchAgents({}, { signal: agentsAc.signal })[Symbol.asyncIterator]();
  const agentsInit = await agentsIter.next();
  assert.equal(agentsInit.done, false);
  let agentsList: AgentDescriptor[] = applyAgentsWatchEvent([], agentsInit.value);
  assert.ok(agentsList.some((a) => a.id === "antigravity"));

  for (let i = 1; i <= 6; i++) {
    const id = `custom_${i}`;
    stateDb.upsertCustomAgent({
      agentId: id,
      name: `Custom ${i}`,
      protocol: "aap",
      command: "/usr/bin/env",
      args: [],
      env: {},
      gateway: null,
      providerId: null,
      enabled: false,
    });
    await hub.enableAgent(id);
  }
  const agentsResync = await agentsIter.next();
  assert.equal(agentsResync.done, false);
  assert.equal(agentsResync.value.type, "agents_snapshot");
  agentsList = applyAgentsWatchEvent(agentsList, agentsResync.value);
  assert.ok(agentsList.some((a) => a.id === "custom_6"));
  agentsAc.abort();
});
