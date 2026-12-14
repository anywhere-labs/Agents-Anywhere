import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AapError,
  AapSessionEngine,
  applySlotWatchEvent,
  applyWatchEvent,
  cap,
  createClientSessionView,
  type AapHandler,
  type AgentDescriptor,
  type Session,
  type SlotSnapshot,
  type SlotSummary,
  type SlotWatchEvent,
  type WatchEvent,
} from "@anywhere-labs/aap";

import { AGENT_CATALOG } from "../src/runtime/agents/agent-catalog.js";
import { waitForAbort } from "../src/runtime/agents/dsh-bridge.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import {
  StreamEventCoalescer,
  classifySlotWatchEvent,
  classifyWatchEvent,
} from "../src/runtime/agents/stream-coalescer.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

function makeAgent(id: string, title: string): AgentDescriptor {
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

function makeSession(id: string, agentId: string, cwd: string): Session {
  return {
    id,
    agent: { id: agentId, title: agentId },
    cwd,
    title: `Session ${id}`,
    status: "running",
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    turn_count: 1,
    capabilities: {
      send: cap(true, true),
      queue: cap(true, true),
      steer: cap(true, true),
      interrupt: cap(true, true),
      rename: cap(true, true),
      delete: cap(true, true),
      fork: cap(false, false),
      interact: cap(true, true),
      delete_session: cap(false, false),
      rename_session: cap(true, true),
      fork_session: cap(false, false),
      rewind: cap(false, false),
      run_command: cap(false, false),
      set_selections: cap(false, false),
      subagents: cap(true, true),
      slots: cap(true, true),
      input_text: cap(true, true),
      input_image: cap(false, false),
      input_audio: cap(false, false),
      input_file: cap(false, false),
      input_file_host_path: cap(false, false),
    },
    selections: [],
    commands: [],
    actions: [],
  };
}

function createStubHandler(overrides: Partial<AapHandler>): AapHandler {
  const unsupported = async (): Promise<never> => {
    throw new AapError("unsupported_capability", "unsupported in stub");
  };
  return {
    getAgents: async () => ({ agents: [] }),
    watchAgents: async function* (_p, ctx) {
      yield { type: "agents_snapshot", agents: [] };
      await waitForAbort(ctx.signal);
    },
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: unsupported,
    getSessions: async () => ({ sessions: [] }),
    watchSessions: async function* (_p, ctx) {
      yield { type: "sessions_snapshot", sessions: [] };
      await waitForAbort(ctx.signal);
    },
    getSession: unsupported,
    createSession: unsupported,
    renameSession: unsupported,
    deleteSession: async () => ({ ok: true }),
    forkSession: unsupported,
    rewindSession: unsupported,
    runSessionAction: unsupported,
    getSnapshot: unsupported,
    getTimeline: unsupported,
    watchSession: async function* () {},
    send: unsupported,
    cancelQueued: async () => ({ ok: true }),
    promoteQueued: unsupported,
    interrupt: async () => ({ ok: true }),
    setSelections: async () => ({ selections: [] }),
    runCommand: async () => ({}),
    interact: async () => ({ resolved: true }),
    getCommands: async () => ({ commands: [] }),
    getSlots: async () => ({ slots: [] }),
    watchSlots: async function* (_p, ctx) {
      yield { type: "slots_snapshot", slots: [] };
      await waitForAbort(ctx.signal);
    },
    getSlot: unsupported,
    watchSlot: async function* () {},
    ...overrides,
  };
}

test("StreamEventCoalescer: leading-edge 0ms TTFT, in-window coalescing, causal barriers, and supersede semantics", () => {
  let clock = 1000;
  const coalescer = new StreamEventCoalescer<WatchEvent>({
    throttleMs: 50,
    nowMs: () => clock,
  });

  const msg = (text: string): WatchEvent => ({
    type: "item_upsert",
    epoch: "ep_1",
    turn_id: "t1",
    item: { id: "m1", seq: 0, type: "message", parts: [{ type: "text", text }] },
  });
  const tool = (status: "in_progress" | "completed", output: string): WatchEvent => ({
    type: "item_upsert",
    epoch: "ep_1",
    turn_id: "t1",
    item: { id: "tool1", seq: 1, type: "tool", title: "Run", kind: "execute", status, output },
  });

  // 1) First streaming token emits immediately on the leading edge (0ms TTFT).
  coalescer.push(msg("H"), classifyWatchEvent(msg("H")));
  assert.equal(coalescer.hasPending, false);
  assert.equal(coalescer.msUntilFlush(), null);
  const first = coalescer.shiftReady();
  assert.ok(first && first.type === "item_upsert" && first.item.type === "message");
  assert.equal(first.item.parts[0]?.type === "text" ? first.item.parts[0].text : "", "H");

  // 2) Rapid tokens within 50ms coalesce in-place under one entity key.
  clock = 1010;
  coalescer.push(msg("He"), classifyWatchEvent(msg("He")));
  clock = 1020;
  coalescer.push(msg("Hel"), classifyWatchEvent(msg("Hel")));
  clock = 1030;
  coalescer.push(msg("Hello"), classifyWatchEvent(msg("Hello")));
  assert.equal(coalescer.shiftReady(), undefined);
  assert.equal(coalescer.hasPending, true);
  assert.equal(coalescer.msUntilFlush(), 20);

  // 3) Running session_upsert passes through immediately WITHOUT breaking the throttle window.
  const runningSess: WatchEvent = {
    type: "session_upsert",
    session: makeSession("s1", "dsh", "/tmp"),
  };
  coalescer.push(runningSess, classifyWatchEvent(runningSess));
  const pass = coalescer.shiftReady();
  assert.equal(pass?.type, "session_upsert");
  assert.equal(coalescer.hasPending, true);

  // 4) Early flushDue before cooldown expires must NOT flush.
  clock = 1049;
  assert.equal(coalescer.flushDue(), false);
  assert.equal(coalescer.msUntilFlush(), 1);

  // 5) Once cooldown expires, flushDue emits the single coalesced item ("Hello").
  clock = 1050;
  assert.equal(coalescer.flushDue(), true);
  const second = coalescer.shiftReady();
  assert.ok(second && second.type === "item_upsert" && second.item.type === "message");
  assert.equal(second.item.parts[0]?.type === "text" ? second.item.parts[0].text : "", "Hello");
  assert.equal(coalescer.shiftReady(), undefined);

  // 6) Terminal tool completion replaces pending in_progress update for the same tool and flushes pending text first.
  clock = 1060;
  coalescer.push(msg("Hello world"), classifyWatchEvent(msg("Hello world")));
  coalescer.push(tool("in_progress", "line 1"), classifyWatchEvent(tool("in_progress", "line 1")));
  coalescer.push(tool("in_progress", "line 2"), classifyWatchEvent(tool("in_progress", "line 2")));
  assert.equal(coalescer.shiftReady(), undefined);

  clock = 1065;
  coalescer.push(tool("completed", "done"), classifyWatchEvent(tool("completed", "done")));
  const drained: WatchEvent[] = [];
  for (let ev = coalescer.shiftReady(); ev; ev = coalescer.shiftReady()) drained.push(ev);
  assert.equal(drained.length, 2, "must emit flushed message then terminal tool (not stale in_progress)");
  assert.equal(drained[0]?.type === "item_upsert" ? drained[0].item.id : "", "m1");
  assert.equal(
    drained[1]?.type === "item_upsert" && drained[1].item.type === "tool" ? drained[1].item.status : "",
    "completed",
  );

  // 7) Snapshot supersedes stale pending deltas.
  clock = 1070;
  coalescer.push(msg("a"), classifyWatchEvent(msg("a")));
  coalescer.shiftReady(); // leading edge
  clock = 1075;
  coalescer.push(msg("ab"), classifyWatchEvent(msg("ab")));
  assert.equal(coalescer.hasPending, true);
  const snap: WatchEvent = {
    type: "snapshot",
    snapshot: {
      session: makeSession("s1", "dsh", "/tmp"),
      load: { state: "ready" },
      epoch: "ep_2",
      turns: [],
      has_more: false,
      queued: [],
      interactions: [],
      slots: [],
    },
  };
  coalescer.push(snap, classifyWatchEvent(snap));
  assert.equal(coalescer.hasPending, false);
  const snapOut = coalescer.shiftReady();
  assert.equal(snapOut?.type, "snapshot");
  assert.equal(coalescer.shiftReady(), undefined);
});

test("MultiAgentAapHub coalesces and throttles unthrottled per-token AAP/ACP streams in watchSession and watchSlot", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-hub-throttle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDb = new StateDb(path.join(dir, "state.db"));
  const cacheDb = new CacheDb(path.join(dir, "cache.db"));
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const session = makeSession("s1", "dsh", dir);
  const agent = makeAgent("dsh", "DSH");

  // Unthrottled synthetic child emitting 60 rapid token item_upserts over ~90ms (~1.5ms/token)
  // followed immediately by interactions_upsert and turn completion.
  const unthrottledHandler = createStubHandler({
    getAgents: async () => ({ agents: [agent] }),
    getSessions: async () => ({ sessions: [session] }),
    getSession: async () => ({ session }),
    watchSession: async function* (_params, ctx): AsyncGenerator<WatchEvent> {
      yield {
        type: "snapshot",
        snapshot: {
          session,
          load: { state: "ready" },
          epoch: "ep_1",
          turns: [{ id: "t1", seq: 1, status: "running", started_at: "2026-12-10T00:00:01Z", items: [] }],
          has_more: false,
          queued: [],
          interactions: [],
          slots: [],
        },
      };

      let text = "";
      for (let i = 1; i <= 60; i++) {
        if (ctx.signal?.aborted) return;
        text += `t${i} `;
        yield {
          type: "item_upsert",
          epoch: "ep_1",
          turn_id: "t1",
          item: {
            id: "msg_1",
            seq: 0,
            type: "message",
            parts: [{ type: "text", text }],
          },
        };
        if (i % 5 === 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 7);
            timer.unref?.();
          });
        }
      }

      // Causal barrier: interaction arrives immediately after token 60.
      yield {
        type: "interactions_upsert",
        interactions: [
          {
            id: "int_1",
            role: "approval",
            blocking: true,
            title: "Run command",
            turn_id: "t1",
            actions: [{ id: "allow", kind: "button", label: "Allow", tone: "accent" }],
            created_at: "2026-12-10T00:00:02Z",
          },
        ],
      };

      // Turn finishes immediately after.
      yield {
        type: "turn_upsert",
        epoch: "ep_1",
        turn: {
          id: "t1",
          seq: 1,
          status: "completed",
          started_at: "2026-12-10T00:00:01Z",
          ended_at: "2026-12-10T00:00:03Z",
          items: [
            {
              id: "msg_1",
              seq: 0,
              type: "message",
              parts: [{ type: "text", text }],
            },
          ],
        },
      };
    },
    watchSlot: async function* (_params, ctx): AsyncGenerator<SlotWatchEvent> {
      yield {
        type: "slot_snapshot",
        snapshot: {
          kind: "log",
          slot: {
            id: "log_1",
            kind: "log",
            role: "terminal",
            title: "Build",
            status: "running",
            updated_at: "2026-12-10T00:00:01Z",
          },
          text: "start\n",
        },
      };
      let text = "start\n";
      for (let i = 1; i <= 50; i++) {
        if (ctx.signal?.aborted) return;
        text += `line ${i}\n`;
        yield {
          type: "slot_snapshot",
          snapshot: {
            kind: "log",
            slot: {
              id: "log_1",
              kind: "log",
              role: "terminal",
              title: "Build",
              status: i === 50 ? "completed" : "running",
              updated_at: "2026-12-10T00:00:02Z",
            },
            text,
          },
        };
        if (i % 10 === 0 && i < 50) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 10);
            timer.unref?.();
          });
        }
      }
    },
  });

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    catalog: AGENT_CATALOG.filter((a) => a.id === "dsh"),
    tickIntervalMs: 0,
    streamThrottleMs: 40,
    probeBinary: async () => ({ path: "/usr/bin/dsh-agent-bridge", version: "1.1.0" }),
    handlerFactory: async () => ({
      handler: unthrottledHandler,
      close: async () => undefined,
      onExit: () => () => undefined,
    }),
  });
  t.after(() => hub.dispose());
  await hub.enableAgent("dsh");
  await hub.refreshSessions({ agentId: "dsh", force: true });

  // 1) watchSession throttling & causal ordering check
  const ac = new AbortController();
  const events: WatchEvent[] = [];
  let view = null as ReturnType<typeof createClientSessionView> | null;
  let textBeforeInteraction = "";
  for await (const ev of hub.watchSession({ session_id: "dsh:s1" }, { signal: ac.signal })) {
    events.push(ev);
    if (ev.type === "snapshot") {
      view = createClientSessionView(ev.snapshot);
    } else if (view) {
      if (ev.type === "interactions_upsert") {
        const m = view.turns[0]?.items.find((it) => it.id === "msg_1");
        textBeforeInteraction =
          m && m.type === "message" && m.parts[0]?.type === "text" ? m.parts[0].text : "";
      }
      view = applyWatchEvent(view, ev) ?? null;
    }
  }

  const itemUpserts = events.filter((e) => e.type === "item_upsert");
  assert.ok(
    itemUpserts.length >= 2 && itemUpserts.length <= 12,
    `60 rapid per-token item_upserts must coalesce into <= 12 frames (got ${itemUpserts.length})`,
  );
  // First token delivered immediately on leading edge.
  const firstUpsert = itemUpserts[0];
  assert.ok(firstUpsert?.type === "item_upsert" && firstUpsert.item.type === "message");
  assert.equal(firstUpsert.item.parts[0]?.type === "text" ? firstUpsert.item.parts[0].text : "", "t1 ");
  // Final token flushed BEFORE interactions_upsert barrier.
  assert.ok(
    textBeforeInteraction.endsWith("t60 "),
    `expected full text flushed before interactions_upsert, got tail: ${JSON.stringify(textBeforeInteraction.slice(-20))}`,
  );
  assert.equal(view?.turns[0]?.status, "completed");

  // 2) watchSlot noisy log throttling & terminal flush check
  const slotAc = new AbortController();
  const slotEvents: SlotWatchEvent[] = [];
  let slotView: SlotSnapshot | undefined;
  for await (const ev of hub.watchSlot({ session_id: "dsh:s1", slot_id: "log_1" }, { signal: slotAc.signal })) {
    slotEvents.push(ev);
    slotView = applySlotWatchEvent(slotView, ev);
  }
  assert.ok(
    slotEvents.length >= 2 && slotEvents.length <= 10,
    `51 rapid log slot_snapshots must coalesce into <= 10 frames (got ${slotEvents.length})`,
  );
  assert.ok(slotView && slotView.kind === "log");
  assert.equal(slotView.slot.status, "completed");
  assert.ok(slotView.text.endsWith("line 50\n"));
});

test("MultiAgentAapHub.watchSlots bridges live slot updates from legacy watchSession when child lacks watch_slots", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-hub-legacy-slots-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDb = new StateDb(path.join(dir, "state.db"));
  const cacheDb = new CacheDb(path.join(dir, "cache.db"));
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const engine = new AapSessionEngine();
  engine.upsertAgent(makeAgent("dsh", "DSH"));
  engine.registerSession(makeSession("s1", "dsh", dir), { epoch: "ep_1" });
  const initialPlan: SlotSummary & { kind: "document" } = {
    id: "plan",
    kind: "document",
    role: "plan",
    title: "Initial Plan",
    status: "ready",
    updated_at: "2026-12-10T00:00:01Z",
  };
  engine.upsertDocumentSlot("s1", initialPlan, "text/markdown", "# Plan");

  // Legacy child: watchSession ignores `slot_kinds` (delivers ALL slot_summary_upsert events),
  // while watchSlots behaves like DshAgentAdapter fallback (yields initial slots_snapshot and waits for abort).
  const legacyHandler = createStubHandler({
    getAgents: async () => ({ agents: engine.getAgents() }),
    getSessions: async () => ({ sessions: engine.listSessions() }),
    getSession: async ({ session_id }) => ({ session: engine.getSession(session_id) }),
    getSnapshot: async ({ session_id, max_turns }) => engine.getSnapshot(session_id, max_turns),
    watchSession: ({ session_id, max_turns }, ctx) => engine.watchSession(session_id, max_turns, ctx.signal),
    getSlots: async ({ session_id, kinds }) => ({ slots: engine.getSlots(session_id, kinds) }),
    watchSlots: async function* ({ session_id, kinds }, ctx) {
      yield { type: "slots_snapshot", slots: engine.getSlots(session_id, kinds) };
      await waitForAbort(ctx.signal);
    },
  });

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    catalog: AGENT_CATALOG.filter((a) => a.id === "dsh"),
    tickIntervalMs: 0,
    probeBinary: async () => ({ path: "/usr/bin/dsh-agent-bridge", version: "1.1.0" }),
    handlerFactory: async () => ({
      handler: legacyHandler,
      close: async () => undefined,
      onExit: () => () => undefined,
    }),
  });
  t.after(() => hub.dispose());
  await hub.enableAgent("dsh");
  await hub.refreshSessions({ agentId: "dsh", force: true });

  // Open main timeline watchSession with slot_kinds=["timeline"] (same as web-v3).
  const sessAc = new AbortController();
  const sessIter = hub
    .watchSession({ session_id: "dsh:s1", slot_kinds: ["timeline"] }, { signal: sessAc.signal })
    [Symbol.asyncIterator]();
  const sessInit = await sessIter.next();
  assert.equal(sessInit.done, false);
  assert.equal(sessInit.value.type, "snapshot");
  assert.deepEqual(sessInit.value.snapshot.slots, [], "timeline-only watchSession omits document slots");

  // Open side-panel watchSlots for document/checklist/log.
  const slotsAc = new AbortController();
  const slotsIter = hub
    .watchSlots({ session_id: "dsh:s1", kinds: ["document", "checklist", "log"] }, { signal: slotsAc.signal })
    [Symbol.asyncIterator]();
  const slotsInit = await slotsIter.next();
  assert.equal(slotsInit.done, false);
  assert.equal(slotsInit.value.type, "slots_snapshot");
  assert.deepEqual(slotsInit.value.slots.map((s) => s.id), ["plan"]);

  // Keep watchSession actively draining in the background (just like web-v3).
  const sessDrain = (async () => {
    for (;;) {
      const next = await sessIter.next();
      if (next.done) break;
    }
  })();

  // Legacy child now creates a `todos` checklist slot mid-turn!
  engine.upsertChecklistSlot(
    "s1",
    { id: "todos", kind: "checklist", role: "todo", title: "Tasks", status: "running", updated_at: "2026-12-10T00:00:02Z" },
    [{ id: "1", text: "Fix watch_slots", status: "in_progress" }],
  );

  // Side-panel watchSlots receives the live slot_summary_upsert bridged from watchSession!
  const liveUpsert = await slotsIter.next();
  assert.equal(liveUpsert.done, false);
  assert.equal(liveUpsert.value.type, "slot_summary_upsert");
  assert.equal(liveUpsert.value.slot.id, "todos");

  // Deleting `todos` also bridges cleanly as `slot_deleted`.
  engine.deleteSlot("s1", "todos");
  const liveDelete = await slotsIter.next();
  assert.equal(liveDelete.done, false);
  assert.equal(liveDelete.value.type, "slot_deleted");
  assert.equal(liveDelete.value.slot_id, "todos");

  slotsAc.abort();
  sessAc.abort();
  await sessDrain;
});

test("classifySlotWatchEvent never throttles initial snapshot and throttles running log snapshots", () => {
  const runningLog: SlotWatchEvent = {
    type: "slot_snapshot",
    snapshot: {
      kind: "log",
      slot: { id: "l1", kind: "log", role: "terminal", title: "Log", status: "running", updated_at: "2026-12-10T00:00:00Z" },
      text: "hello",
    },
  };
  const completedLog: SlotWatchEvent = {
    type: "slot_snapshot",
    snapshot: {
      kind: "log",
      slot: { id: "l1", kind: "log", role: "terminal", title: "Log", status: "completed", updated_at: "2026-12-10T00:00:01Z" },
      text: "done",
    },
  };
  assert.deepEqual(classifySlotWatchEvent(runningLog, false), { kind: "supersede" });
  assert.deepEqual(classifySlotWatchEvent(runningLog, true), { kind: "throttle", key: "slot_snapshot" });
  assert.deepEqual(classifySlotWatchEvent(completedLog, true), { kind: "supersede" });
});
