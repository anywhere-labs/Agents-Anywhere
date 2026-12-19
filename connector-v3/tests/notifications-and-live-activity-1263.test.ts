import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  cap,
  type AapHandler,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type CallOptions,
  type Interaction,
  type Session,
  type SessionsWatchEvent,
  type SlotSummary,
  type SlotsWatchEvent,
  type Snapshot,
  type WatchEvent,
} from "@anywhere-labs/aap";
import { InvalidArgumentError } from "meshcall";

import {
  buildEncryptedEventId,
  buildInteractionEventId,
  buildNotifyPushPayload,
  buildTurnEventId,
  EventIdDedupCache,
  isLiveActivityOnlyEvent,
  SessionPushDispatcher,
} from "../src/host/push-notify.js";
import type { ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";
import {
  AA_EXT,
  MultiAgentAapHub,
  type PendingInteractionSummary,
  type SessionNotificationEvent,
  type SessionPushEventType,
} from "../src/runtime/agents/multi-agent-aap-hub.js";
import { selectPrimaryChecklistSlot } from "../src/runtime/agents/session-progress-watcher.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CONTRACT_PATH = path.join(REPO_ROOT, "contracts", "aa-v3", "notifications-and-live-activity.json");

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const claudeProbe: ProbeBinary = async (programs) => {
  const hit = programs.includes("claude");
  return { path: hit ? "/usr/local/bin/claude" : undefined, version: hit ? "1.0.0" : null };
};

interface RichControllableAgent {
  factory: AgentHandlerFactory;
  emitSessions: (ev: SessionsWatchEvent) => void;
  emitSlots: (sessionId: string, ev: SlotsWatchEvent) => void;
  emitWatch: (sessionId: string, ev: WatchEvent) => void;
  seedInitialInteractions: (sessionId: string, interactions: Interaction[]) => void;
  makeSession: (id: string, status: Session["status"], title?: string, forkedFrom?: string) => Session;
}

function createRichControllableAgent(cwd: string): RichControllableAgent {
  const sessionListeners = new Set<(ev: SessionsWatchEvent) => void>();
  const slotListeners = new Map<string, Set<(ev: SlotsWatchEvent) => void>>();
  const watchListeners = new Map<string, Set<(ev: WatchEvent) => void>>();
  const sessions = new Map<string, Session>();
  const slotsBySession = new Map<string, Map<string, SlotSummary>>();
  const interactionsBySession = new Map<string, Interaction[]>();

  const sessionCaps = {
    send: cap(true, true),
    steer: cap(true, true),
    queue: cap(true, true),
    interrupt: cap(true, true),
    rename: cap(true, true),
    delete: cap(true, true),
    fork: cap(true, true),
    rewind: cap(false, false, "not_supported"),
    set_selections: cap(true, true),
    run_command: cap(false, false, "not_supported"),
    input_image: cap(false, false, "not_supported"),
    input_audio: cap(false, false, "not_supported"),
    input_file: cap(false, false, "not_supported"),
  };

  const descriptor: AgentDescriptor = {
    id: "claude",
    title: "Claude Code",
    version: "1.0.0",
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

  const makeSession = (id: string, status: Session["status"], title = "Task", forkedFrom?: string): Session => ({
    id,
    agent: { id: "claude", title: "Claude Code" },
    cwd,
    title,
    status,
    created_at: "2026-12-19T00:00:00.000Z",
    updated_at: new Date().toISOString(),
    capabilities: sessionCaps,
    selections: [],
    commands: [],
    actions: [],
    ...(forkedFrom ? { forked_from: { session_id: forkedFrom } } : {}),
  });

  const emitSessions = (ev: SessionsWatchEvent) => {
    if (ev.type === "sessions_snapshot") {
      sessions.clear();
      for (const s of ev.sessions) sessions.set(s.id, s);
    } else if (ev.type === "session_upsert") {
      sessions.set(ev.session.id, ev.session);
    } else if (ev.type === "session_deleted") {
      sessions.delete(ev.session_id);
    }
    for (const fn of sessionListeners) fn(ev);
  };

  const emitSlots = (sessionId: string, ev: SlotsWatchEvent) => {
    let map = slotsBySession.get(sessionId);
    if (!map) {
      map = new Map();
      slotsBySession.set(sessionId, map);
    }
    if (ev.type === "slots_snapshot") {
      map.clear();
      for (const s of ev.slots) map.set(s.id, s);
    } else if (ev.type === "slot_summary_upsert") {
      map.set(ev.slot.id, ev.slot);
    } else if (ev.type === "slot_deleted") {
      map.delete(ev.slot_id);
    }
    const set = slotListeners.get(sessionId);
    if (set) for (const fn of set) fn(ev);
  };

  const emitWatch = (sessionId: string, ev: WatchEvent) => {
    if (ev.type === "interactions_upsert") {
      interactionsBySession.set(sessionId, [...ev.interactions]);
    }
    const set = watchListeners.get(sessionId);
    if (set) for (const fn of set) fn(ev);
  };

  const seedInitialInteractions = (sessionId: string, interactions: Interaction[]) => {
    interactionsBySession.set(sessionId, [...interactions]);
  };

  const handler: AapHandler = {
    getAgents: async () => ({ agents: [descriptor] }),
    watchAgents: async function* (_params, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
      yield { type: "agents_snapshot", agents: [descriptor] };
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) return resolve();
        ctx.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: async () => ({
      agent: { id: "claude", title: "Claude Code" },
      capabilities: sessionCaps,
      selections: [],
      commands: [],
    }),
    createSession: async (params) => {
      const s = makeSession("s_new", "idle", params.title ?? "New");
      sessions.set(s.id, s);
      return { session: s };
    },
    getSessions: async () => ({ sessions: [...sessions.values()] }),
    watchSessions: async function* (_params, ctx: CallOptions): AsyncIterable<SessionsWatchEvent> {
      const queue: SessionsWatchEvent[] = [];
      let wake: (() => void) | null = null;
      const push = (ev: SessionsWatchEvent) => {
        queue.push(ev);
        const w = wake;
        wake = null;
        w?.();
      };
      sessionListeners.add(push);
      yield { type: "sessions_snapshot", sessions: [...sessions.values()] };
      try {
        while (!ctx.signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) return resolve();
            const onAbort = () => {
              wake = null;
              resolve();
            };
            ctx.signal?.addEventListener("abort", onAbort, { once: true });
            wake = () => {
              ctx.signal?.removeEventListener("abort", onAbort);
              resolve();
            };
          });
        }
      } finally {
        sessionListeners.delete(push);
      }
    },
    getSession: async ({ session_id }) => {
      const s = sessions.get(session_id);
      if (!s) throw new Error(`missing ${session_id}`);
      return { session: s };
    },
    renameSession: async ({ session_id, title }) => {
      const s = { ...sessions.get(session_id)!, title };
      sessions.set(session_id, s);
      return { session: s };
    },
    deleteSession: async ({ session_id }) => {
      sessions.delete(session_id);
      return { ok: true };
    },
    forkSession: async ({ session_id, title }) => {
      const forked = makeSession(`${session_id}_fork`, "running", title ?? "Forked", session_id);
      sessions.set(forked.id, forked);
      const inherited = interactionsBySession.get(session_id) ?? [];
      interactionsBySession.set(forked.id, [...inherited]);
      return { session: forked };
    },
    rewindSession: async () => {
      throw new Error("not supported");
    },
    getSnapshot: async ({ session_id }): Promise<Snapshot> => ({
      session: sessions.get(session_id) ?? makeSession(session_id, "idle"),
      epoch: "e1",
      load: { state: "ready" },
      turns: [],
      has_more: false,
      queued: [],
      interactions: [...(interactionsBySession.get(session_id) ?? [])],
      slots: [],
    }),
    getTimeline: async () => ({ epoch: "e1", turns: [], has_more: false }),
    watchSession: async function* ({ session_id }, ctx: CallOptions): AsyncIterable<WatchEvent> {
      const queue: WatchEvent[] = [];
      let wake: (() => void) | null = null;
      const push = (ev: WatchEvent) => {
        queue.push(ev);
        const w = wake;
        wake = null;
        w?.();
      };
      let set = watchListeners.get(session_id);
      if (!set) {
        set = new Set();
        watchListeners.set(session_id, set);
      }
      set.add(push);
      yield {
        type: "snapshot",
        snapshot: {
          session: sessions.get(session_id) ?? makeSession(session_id, "running"),
          epoch: "e1",
          load: { state: "ready" },
          turns: [],
          has_more: false,
          queued: [],
          interactions: [...(interactionsBySession.get(session_id) ?? [])],
          slots: [],
        },
      };
      try {
        while (!ctx.signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) return resolve();
            const onAbort = () => {
              wake = null;
              resolve();
            };
            ctx.signal?.addEventListener("abort", onAbort, { once: true });
            wake = () => {
              ctx.signal?.removeEventListener("abort", onAbort);
              resolve();
            };
          });
        }
      } finally {
        set.delete(push);
      }
    },
    send: async () => ({ outcome: "started", turn_id: "t1", item_id: "i1" }),
    cancelQueued: async () => ({ ok: true }),
    promoteQueued: async () => ({ outcome: "started", turn_id: "t2", item_id: "i2" }),
    interrupt: async () => ({ ok: true }),
    setSelections: async () => ({ selections: [] }),
    getCommands: async () => ({ commands: [] }),
    runCommand: async () => ({}),
    interact: async ({ session_id, interaction_id }) => {
      const prev = interactionsBySession.get(session_id) ?? [];
      interactionsBySession.set(
        session_id,
        prev.filter((i) => i.id !== interaction_id),
      );
      return { resolved: true };
    },
    runSessionAction: async () => ({}),
    getSlots: async ({ session_id }) => ({ slots: [...(slotsBySession.get(session_id)?.values() ?? [])] }),
    getSlot: async () => {
      throw new Error("no slots");
    },
    watchSlots: async function* ({ session_id, kinds }, ctx: CallOptions): AsyncIterable<SlotsWatchEvent> {
      const kindSet = kinds ? new Set(kinds) : null;
      const queue: SlotsWatchEvent[] = [];
      let wake: (() => void) | null = null;
      const push = (ev: SlotsWatchEvent) => {
        if (ev.type === "slot_summary_upsert" && kindSet && !kindSet.has(ev.slot.kind)) return;
        queue.push(ev);
        const w = wake;
        wake = null;
        w?.();
      };
      let set = slotListeners.get(session_id);
      if (!set) {
        set = new Set();
        slotListeners.set(session_id, set);
      }
      set.add(push);
      const initial = [...(slotsBySession.get(session_id)?.values() ?? [])].filter(
        (s) => !kindSet || kindSet.has(s.kind),
      );
      yield { type: "slots_snapshot", slots: initial };
      try {
        while (!ctx.signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) return resolve();
            const onAbort = () => {
              wake = null;
              resolve();
            };
            ctx.signal?.addEventListener("abort", onAbort, { once: true });
            wake = () => {
              ctx.signal?.removeEventListener("abort", onAbort);
              resolve();
            };
          });
        }
      } finally {
        set.delete(push);
      }
    },
    watchSlot: async function* () {
      return;
    },
  };

  const factory: AgentHandlerFactory = async () => ({
    handler,
    protocolVersion: 2,
    close: async () => undefined,
    onExit: () => () => undefined,
  });

  return { factory, emitSessions, emitSlots, emitWatch, seedInitialInteractions, makeSession };
}

function makeInteraction(id: string, opts: { role: string; blocking: boolean; title: string }): Interaction {
  return {
    id,
    role: opts.role,
    blocking: opts.blocking,
    title: opts.title,
    actions: [{ id: "allow", kind: "button", label: "Allow" }],
    created_at: "2026-12-19T12:00:00.000Z",
  };
}

// ---------------------------------------------------------------------------
// 1. Shared SSOT contract vector verification
// ---------------------------------------------------------------------------

test("connector-v3 matches contracts/aa-v3/notifications-and-live-activity.json vectors", () => {
  const contract = JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) as {
    schema_version: number;
    contract: string;
    event_types: {
      ordered: SessionPushEventType[];
      live_activity_only: SessionPushEventType[];
    };
    event_id_rules: {
      vectors: Array<{
        id: string;
        kind: "interaction" | "turn";
        device_id: string;
        session_id: string;
        interaction_id?: string;
        turn_key?: string;
        event_type?: SessionPushEventType;
        device_salt: string;
        expected_normal_event_id: string;
        expected_encrypted_event_id: string;
      }>;
    };
    deduplication_vectors: Array<{
      id: string;
      events?: Array<{ t_seconds: number; event_id: string | null }>;
      expected_delivered_count?: number;
      expected_delivered_indices?: number[];
    }>;
    e2ee_redaction: {
      stripped_fields: string[];
      vectors: Array<{
        id: string;
        input?: {
          device_id: string;
          event_type: SessionPushEventType;
          session_id: string;
          title: string;
          detail: string;
          agent_id: string;
          agent_name: string;
          interaction_id: string;
          interaction_role: string;
          blocking: boolean;
          todo_done?: number;
          todo_total?: number;
          device_salt: string;
          raw_event_id: string;
        };
        expected?: {
          event_id: string;
          forbidden_substrings: string[];
        };
      }>;
    };
  };

  assert.equal(contract.schema_version, 1);
  assert.equal(contract.contract, "aa-v3/notifications-and-live-activity");

  for (const evType of contract.event_types.ordered) {
    assert.equal(
      isLiveActivityOnlyEvent(evType),
      contract.event_types.live_activity_only.includes(evType),
      `isLiveActivityOnlyEvent(${evType})`,
    );
  }

  for (const vec of contract.event_id_rules.vectors) {
    const normal =
      vec.kind === "interaction"
        ? buildInteractionEventId(vec.device_id, vec.session_id, vec.interaction_id!)
        : buildTurnEventId(vec.device_id, vec.session_id, vec.turn_key!, vec.event_type!);
    assert.equal(normal, vec.expected_normal_event_id, vec.id);
    assert.equal(buildEncryptedEventId(vec.device_salt, normal), vec.expected_encrypted_event_id, `${vec.id}.enc`);
  }

  for (const dv of contract.deduplication_vectors) {
    if (!dv.events || dv.events.some((e) => e.event_id === null)) continue;
    const cache = new EventIdDedupCache();
    const delivered: number[] = [];
    const base = 1_800_000_000_000;
    dv.events.forEach((ev, idx) => {
      if (cache.claim(ev.event_id!, base + ev.t_seconds * 1_000)) {
        delivered.push(idx);
      }
    });
    assert.equal(delivered.length, dv.expected_delivered_count, dv.id);
    assert.deepEqual(delivered, dv.expected_delivered_indices, dv.id);
  }

  for (const ev of contract.e2ee_redaction.vectors) {
    if (!ev.input || !ev.expected) continue;
    const inp = ev.input;
    const payload = buildNotifyPushPayload({
      deviceId: inp.device_id,
      deviceSalt: inp.device_salt,
      mode: "encrypted",
      deviceName: "Secret Mac",
      includeActorRole: true,
      includeProgressFields: true,
      includeV2Fields: true,
      event: {
        eventType: inp.event_type,
        sessionId: inp.session_id,
        agentId: inp.agent_id,
        agentName: inp.agent_name,
        title: inp.title,
        activeWatchers: 0,
        eventId: inp.raw_event_id,
        interactionRole: inp.interaction_role,
        blocking: inp.blocking,
        interactionTitle: inp.detail,
        detail: inp.detail,
        ...(inp.todo_done !== undefined ? { todoDone: inp.todo_done } : {}),
        ...(inp.todo_total !== undefined ? { todoTotal: inp.todo_total } : {}),
      },
    });
    assert.equal(payload.event_id, ev.expected.event_id, ev.id);
    for (const stripped of contract.e2ee_redaction.stripped_fields) {
      assert.equal(payload[stripped], undefined, `${ev.id} must strip ${stripped}`);
    }
    const dumped = JSON.stringify(payload);
    for (const forbidden of ev.expected.forbidden_substrings) {
      assert.ok(!dumped.includes(forbidden), `${ev.id} must not leak ${forbidden}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Non-blocking question, consecutive approvals, ext["aa/pending_interactions"]
// ---------------------------------------------------------------------------

test("MultiAgentAapHub emits non-blocking question, consecutive approvals with distinct eventIds, and updates aa/pending_interactions without incrementing activeWatchers", async (t) => {
  const dir = makeTempDir(t, "aa-hub-int-1263-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const events: SessionNotificationEvent[] = [];
  const agent = createRichControllableAgent(dir);
  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    handlerFactory: agent.factory,
    probeBinary: claudeProbe,
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 3_600_000,
    onSessionNotification: (ev) => events.push(ev),
  });
  t.after(() => hub.dispose());

  stateDb.upsertAgentConfig("claude", { enabled: true });
  hub.start();
  await waitFor(
    async () => (await hub.getAgents({}, {})).agents.some((a) => a.id === "claude" && a.status === "ready"),
    "claude ready",
  );

  // Subscribe to watchSessions to verify live `ext["aa/pending_interactions"]` broadcasts!
  const watchAc = new AbortController();
  t.after(() => watchAc.abort());
  const sessionUpserts: Session[] = [];
  void (async () => {
    for await (const ev of hub.watchSessions({}, { signal: watchAc.signal })) {
      if (ev.type === "session_upsert") sessionUpserts.push(ev.session);
    }
  })();

  // Start running turn -> emits `started`
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "running", "Implement 1263") });
  await waitFor(() => events.some((e) => e.eventType === "started"), "started event");
  await new Promise((r) => setTimeout(r, 30));

  // 1) Non-blocking question arrives while session is STILL `running` (e.g. Codex request_user_input_async)!
  const q1 = makeInteraction("q_async_1", { role: "question", blocking: false, title: "Use Postgres or SQLite?" });
  agent.emitWatch("s1", { type: "interactions_upsert", interactions: [q1] });
  await waitFor(() => events.some((e) => e.eventType === "question"), "non-blocking question notification");
  const qEvent = events.find((e) => e.eventType === "question")!;
  assert.equal(qEvent.interactionId, "q_async_1");
  assert.equal(qEvent.interactionRole, "question");
  assert.equal(qEvent.blocking, false);
  assert.equal(qEvent.eventId, "int:claude:s1:q_async_1");
  assert.equal(qEvent.activeWatchers, 0, "hub-internal watcher must never count as user activeWatcher");

  // Verify `ext["aa/pending_interactions"]` was broadcast via watchSessions!
  await waitFor(
    () =>
      sessionUpserts.some((s) => {
        const pending = s.ext?.[AA_EXT.pendingInteractions] as PendingInteractionSummary[] | undefined;
        return s.id === "claude:s1" && pending?.some((p) => p.id === "q_async_1" && p.blocking === false);
      }),
    "aa/pending_interactions broadcast for non-blocking question",
  );

  // 2) Two independent blocking approvals arrive back-to-back -> BOTH emit with distinct eventIds (zero fallback dup!)
  const a1 = makeInteraction("int_app_1", { role: "permission", blocking: true, title: "Run yarn test?" });
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "waiting_interaction", "Implement 1263") });
  agent.emitWatch("s1", { type: "interactions_upsert", interactions: [q1, a1] });
  await waitFor(() => events.filter((e) => e.eventType === "approval").length >= 1, "approval #1");

  const a2 = makeInteraction("int_app_2", { role: "permission", blocking: true, title: "Run alembic upgrade?" });
  agent.emitWatch("s1", { type: "interactions_upsert", interactions: [q1, a1, a2] });
  await waitFor(() => events.filter((e) => e.eventType === "approval").length >= 2, "approval #2");
  await new Promise((r) => setTimeout(r, 80));

  const approvals = events.filter((e) => e.eventType === "approval");
  assert.equal(approvals.length, 2, "exact 2 approvals without fallback double-emit");
  assert.deepEqual(
    approvals.map((e) => e.eventId),
    ["int:claude:s1:int_app_1", "int:claude:s1:int_app_2"],
  );

  // 3) Re-transmitting same interaction ID does NOT re-emit
  agent.emitWatch("s1", { type: "interactions_upsert", interactions: [q1, a1, a2] });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(events.filter((e) => e.eventType === "approval").length, 2);

  // 4) Resolving `q_async_1` via hub.interact removes it from `ext["aa/pending_interactions"]`
  await hub.interact({ session_id: "claude:s1", interaction_id: "q_async_1", action_id: "allow" }, {});
  const afterInteract = (await hub.getSessions({}, {})).sessions.find((s) => s.id === "claude:s1");
  const pendingAfter = (afterInteract?.ext?.[AA_EXT.pendingInteractions] as PendingInteractionSummary[] | undefined) ?? [];
  assert.ok(!pendingAfter.some((p) => p.id === "q_async_1"));
  assert.equal(pendingAfter.length, 2);
});

// ---------------------------------------------------------------------------
// 3. Reconnect snapshot hydration, fork inheritance silence, stale checklist fix
// ---------------------------------------------------------------------------

test("MultiAgentAapHub suppresses snapshot replay, forked parent interactions, and stale Turn-1 completed checklists", async (t) => {
  const dir = makeTempDir(t, "aa-hub-replay-1263-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const events: SessionNotificationEvent[] = [];
  const agent = createRichControllableAgent(dir);

  // Seed historical active session with pending interaction + active checklist BEFORE hub starts (reconnect snapshot)
  const histInt = makeInteraction("int_hist_1", { role: "permission", blocking: true, title: "Old approval" });
  agent.seedInitialInteractions("s_hist", [histInt]);
  agent.emitSlots("s_hist", {
    type: "slots_snapshot",
    slots: [
      {
        id: "todos",
        kind: "checklist",
        role: "todos",
        title: "Todo",
        status: "running",
        summary: "1/3",
        updated_at: "2026-12-19T12:00:00.000Z",
        ext: { "aap/checklist_done": 1, "aap/checklist_total": 3, "aap/checklist_active": "Old step" },
      },
    ],
  });
  agent.emitSessions({
    type: "sessions_snapshot",
    sessions: [agent.makeSession("s_hist", "waiting_interaction", "Historical")],
  });

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    handlerFactory: agent.factory,
    probeBinary: claudeProbe,
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 3_600_000,
    progressPushThrottleMs: 0,
    onSessionNotification: (ev) => events.push(ev),
  });
  t.after(() => hub.dispose());

  stateDb.upsertAgentConfig("claude", { enabled: true });
  hub.start();
  await waitFor(
    async () => {
      const s = (await hub.getSessions({}, {})).sessions.find((x) => x.id === "claude:s_hist");
      const pending = s?.ext?.[AA_EXT.pendingInteractions] as PendingInteractionSummary[] | undefined;
      return Boolean(pending?.some((p) => p.id === "int_hist_1"));
    },
    "historical pending interaction hydrated into ext without alerting",
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(events.length, 0, "snapshot hydration must emit ZERO started/progress/approval alerts");

  // Fork `claude:s_hist` -> child inherits `int_hist_1` in its history -> MUST emit 0 alerts for inherited interaction!
  const { session: forked } = await hub.forkSession({ session_id: "claude:s_hist", title: "Forked" }, {});
  agent.emitSessions({
    type: "session_upsert",
    session: agent.makeSession("s_hist_fork", "running", "Forked", "s_hist"),
  });
  await new Promise((r) => setTimeout(r, 40));
  // Adapter replays parent's `int_hist_1` on forked child -> MUST be suppressed!
  agent.emitWatch("s_hist_fork", { type: "interactions_upsert", interactions: [histInt] });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    events.filter((e) => e.sessionId === forked.id && (e.eventType === "approval" || e.eventType === "question")).length,
    0,
    "forked session inheriting parent interaction must emit 0 alerts",
  );

  // Brand-new interaction on forked session DOES emit!
  const childNew = makeInteraction("int_child_fresh", { role: "question", blocking: false, title: "Fresh child question" });
  agent.emitWatch("s_hist_fork", { type: "interactions_upsert", interactions: [histInt, childNew] });
  await waitFor(
    () => events.some((e) => e.sessionId === forked.id && e.eventType === "question" && e.interactionId === "int_child_fresh"),
    "fresh child interaction notifies",
  );

  // Verify `selectPrimaryChecklistSlot` ignores completed/ready stale Turn-1 checklists
  const completedSlot: SlotSummary = {
    id: "todos",
    kind: "checklist",
    role: "todos",
    title: "Todo",
    status: "completed",
    summary: "3/3",
    updated_at: "2026-12-19T12:00:00.000Z",
    ext: { "aap/checklist_done": 3, "aap/checklist_total": 3 },
  };
  const readySlot: SlotSummary = { ...completedSlot, id: "todos_2", status: "ready" };
  assert.equal(selectPrimaryChecklistSlot([completedSlot, readySlot]), null);

  // Stale completed Turn-1 checklist is NOT emitted on Turn-2 start!
  events.length = 0;
  agent.emitSlots("s_turn2", { type: "slots_snapshot", slots: [completedSlot] });
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_turn2", "running", "Turn 2") });
  await waitFor(() => events.some((e) => e.eventType === "started"), "turn2 started");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(events.filter((e) => e.eventType === "progress").length, 0, "stale Turn-1 completed checklist must not emit");

  // Interrupt then native CLI restarts running WITHOUT hub.send -> clears recentlyInterrupted so completion notifies!
  await hub.interrupt({ session_id: "claude:s_turn2" }, {});
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_turn2", "idle", "Turn 2") });
  await waitFor(() => events.some((e) => e.eventType === "interrupted"), "interrupted");
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_turn2", "running", "Turn 2") });
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_turn2", "idle", "Turn 2") });
  await waitFor(() => events.some((e) => e.eventType === "activity"), "native restart clears interrupt guard");
});

// ---------------------------------------------------------------------------
// 4. SessionPushDispatcher: event_id dedup, 2 approvals 2s apart, E2EE, legacy downgrade
// ---------------------------------------------------------------------------

test("SessionPushDispatcher handles event_id dedup, E2EE opaque event_id, and granular legacy server downgrade", async () => {
  const sent: Array<Record<string, unknown>> = [];
  let mode: "normal" | "encrypted" = "normal";
  let rejectStartedAndQuestion = false;
  let rejectV2Fields = false;
  let rejectCount = 0;

  const mockMesh = {
    unary: async (_svc: string, _method: string, payload: Record<string, unknown>) => {
      if (rejectStartedAndQuestion && (payload.event_type === "started" || payload.event_type === "question")) {
        rejectCount += 1;
        throw new InvalidArgumentError(`Invalid event_type: ${String(payload.event_type)}`);
      }
      if (rejectV2Fields && (payload.event_id !== undefined || payload.session_title !== undefined)) {
        rejectCount += 1;
        throw new InvalidArgumentError("Extra inputs are not permitted: event_id");
      }
      sent.push(payload);
      return { queued: 1, content_stripped: mode === "encrypted" };
    },
  };

  let nowMs = 1_800_000_000_000;
  const dispatcher = new SessionPushDispatcher({
    controlService: "aa.v3.Control",
    getContext: () => ({
      deviceId: "dev_1",
      deviceSalt: "salt-device-01",
      mode,
      deviceName: "Work Mac",
      mesh: mockMesh as never,
    }),
    cooldownMs: 60_000,
    now: () => nowMs,
  });

  // 1) Two independent approvals 2s apart -> BOTH sent (even with 60s legacy cooldown!)
  dispatcher.enqueue({
    eventType: "approval",
    sessionId: "claude:s1",
    agentId: "claude",
    agentName: "Claude Code",
    title: "Deploy",
    activeWatchers: 0,
    interactionId: "int_101",
    interactionRole: "permission",
    blocking: true,
    interactionTitle: "Allow bash?",
  });
  nowMs += 2_000;
  dispatcher.enqueue({
    eventType: "approval",
    sessionId: "claude:s1",
    agentId: "claude",
    agentName: "Claude Code",
    title: "Deploy",
    activeWatchers: 0,
    interactionId: "int_102",
    interactionRole: "permission",
    blocking: true,
    interactionTitle: "Allow bash?",
  });
  await waitFor(() => sent.length >= 2, "2 distinct approvals sent");
  assert.equal(sent[0]!.event_id, "int:dev_1:claude:s1:int_101");
  assert.equal(sent[1]!.event_id, "int:dev_1:claude:s1:int_102");
  assert.equal(sent[0]!.interaction_id, "int_101");
  assert.equal(sent[0]!.blocking, true);

  // 2) Retransmit int_101 4 more times (5x total) -> suppressed!
  for (let i = 0; i < 4; i++) {
    nowMs += 5_000;
    dispatcher.enqueue({
      eventType: "approval",
      sessionId: "claude:s1",
      agentId: "claude",
      agentName: "Claude Code",
      title: "Deploy",
      activeWatchers: 0,
      interactionId: "int_101",
    });
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 2, "5x identical event_id must send once");

  // 3) Encrypted mode: drops progress, hashes event_id to enc:<sha256_24>, strips all plaintext
  sent.length = 0;
  mode = "encrypted";
  dispatcher.enqueue({
    eventType: "progress",
    sessionId: "claude:secret",
    agentId: "claude",
    agentName: "Claude Code",
    title: "SECRET",
    activeWatchers: 0,
    todoDone: 1,
    todoTotal: 4,
    detail: "SECRET STEP",
  });
  dispatcher.enqueue({
    eventType: "question",
    sessionId: "claude:s1",
    agentId: "claude",
    agentName: "Claude Code",
    title: "SECRET QUESTION",
    activeWatchers: 0,
    interactionId: "int_103",
    interactionRole: "question",
    blocking: false,
    interactionTitle: "SECRET BODY",
  });
  await waitFor(() => sent.length >= 1, "encrypted question sent");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.event_type, "question");
  assert.match(String(sent[0]!.event_id), /^enc:[0-9a-f]{24}$/);
  assert.equal(sent[0]!.session_id, undefined);
  assert.equal(sent[0]!.title, undefined);
  assert.equal(sent[0]!.interaction_id, undefined);

  // 4) Legacy server rejecting started/question + v2 fields gracefully downgrades without looping
  sent.length = 0;
  mode = "normal";
  rejectStartedAndQuestion = true;
  rejectV2Fields = true;
  rejectCount = 0;

  dispatcher.enqueue({
    eventType: "started",
    sessionId: "claude:s_leg",
    agentId: "claude",
    agentName: "Claude Code",
    title: "Legacy",
    activeWatchers: 0,
    turnKey: "1",
  });
  dispatcher.enqueue({
    eventType: "question",
    sessionId: "claude:s_leg",
    agentId: "claude",
    agentName: "Claude Code",
    title: "Legacy",
    activeWatchers: 0,
    interactionId: "q_leg_1",
  });
  dispatcher.enqueue({
    eventType: "question",
    sessionId: "claude:s_leg",
    agentId: "claude",
    agentName: "Claude Code",
    title: "Legacy",
    activeWatchers: 0,
    interactionId: "q_leg_2",
  });
  dispatcher.enqueue({
    eventType: "activity",
    sessionId: "claude:s_leg",
    agentId: "claude",
    agentName: "Claude Code",
    title: "Legacy",
    activeWatchers: 0,
    turnKey: "1",
  });
  await waitFor(() => sent.length >= 1, "legacy activity delivered after stripping v2 fields");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.event_type, "activity");
  assert.equal(sent[0]!.event_id, undefined);
  // started rejected once, q_leg_1 rejected once (q_leg_2 skipped!), activity v2 rejected once -> 3 total
  assert.equal(rejectCount, 3);

  // Resetting connection state re-enables v2 & question for a freshly upgraded server
  dispatcher.resetConnectionState();
  rejectStartedAndQuestion = false;
  rejectV2Fields = false;
  dispatcher.enqueue({
    eventType: "question",
    sessionId: "claude:s_leg",
    agentId: "claude",
    agentName: "Claude Code",
    title: "Upgraded",
    activeWatchers: 0,
    interactionId: "q_after_upgrade",
    interactionRole: "question",
    blocking: false,
  });
  await waitFor(() => sent.length >= 2, "question delivered after reconnect reset");
  assert.equal(sent[1]!.event_type, "question");
  assert.equal(sent[1]!.event_id, "int:dev_1:claude:s_leg:q_after_upgrade");
});
