import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cap,
  type AapHandler,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type CallOptions,
  type Session,
  type SessionsWatchEvent,
  type SlotSummary,
  type SlotsWatchEvent,
  type Snapshot,
  type WatchEvent,
} from "@anywhere-labs/aap";
import { InvalidArgumentError, LocalRouter, Mesh, Router, mutates, service, z } from "meshcall";

import { runWithCaller, type CallerIdentity } from "../src/common/caller.js";
import { ConnectorHost } from "../src/host/connector-host.js";
import type { ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";
import { AA_EXT, MultiAgentAapHub, type SessionNotificationEvent } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { DEFAULT_PROGRESS_PUSH_THROTTLE_MS } from "../src/runtime/agents/session-progress-watcher.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

const LOCAL_ADMIN = "aa.v3.LocalAdmin";
const SERVER = "https://aa.example.test";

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

interface ControllableAgent {
  factory: AgentHandlerFactory;
  emitSessions: (ev: SessionsWatchEvent) => void;
  emitSlots: (sessionId: string, ev: SlotsWatchEvent) => void;
  makeSession: (id: string, status: Session["status"], title?: string) => Session;
}

function createControllableAgent(cwd: string): ControllableAgent {
  const listeners = new Set<(ev: SessionsWatchEvent) => void>();
  const slotListeners = new Map<string, Set<(ev: SlotsWatchEvent) => void>>();
  const sessions = new Map<string, Session>();
  const slotsBySession = new Map<string, Map<string, SlotSummary>>();
  const sessionCaps = {
    send: cap(true, true),
    steer: cap(true, true),
    queue: cap(true, true),
    interrupt: cap(true, true),
    rename: cap(true, true),
    delete: cap(true, true),
    fork: cap(false, false, "not_supported"),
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

  const makeSession = (id: string, status: Session["status"], title = "Refactor push"): Session => ({
    id,
    agent: { id: "claude", title: "Claude Code" },
    cwd,
    title,
    status,
    created_at: "2026-12-10T00:00:00.000Z",
    updated_at: new Date().toISOString(),
    capabilities: sessionCaps,
    selections: [],
    commands: [],
    actions: [],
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
    for (const fn of listeners) fn(ev);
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
    if (set) {
      for (const fn of set) fn(ev);
    }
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
      listeners.add(push);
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
        listeners.delete(push);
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
    forkSession: async () => {
      throw new Error("not supported");
    },
    rewindSession: async () => {
      throw new Error("not supported");
    },
    getSnapshot: async ({ session_id }): Promise<Snapshot> => ({
      session: sessions.get(session_id)!,
      epoch: "e1",
      load: { state: "ready" },
      turns: [],
      has_more: false,
      queued: [],
      interactions: [],
      slots: [],
    }),
    getTimeline: async () => ({ epoch: "e1", turns: [], has_more: false }),
    watchSession: async function* (): AsyncIterable<WatchEvent> {
      return;
    },
    send: async () => ({ outcome: "started", turn_id: "t1", item_id: "i1" }),
    cancelQueued: async () => ({ ok: true }),
    promoteQueued: async () => ({ outcome: "started", turn_id: "t2", item_id: "i2" }),
    interrupt: async () => ({ ok: true }),
    setSelections: async () => ({ selections: [] }),
    getCommands: async () => ({ commands: [] }),
    runCommand: async () => ({}),
    interact: async () => ({ resolved: true }),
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

  return { factory, emitSessions, emitSlots, makeSession };
}

test("MultiAgentAapHub emits live approval/activity/error notifications, skips snapshot & user interrupts, and reports presence summary", async (t) => {
  const dir = makeTempDir(t, "aa-hub-push-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  let nowMs = 1_700_000_000_000;
  const events: SessionNotificationEvent[] = [];
  const agent = createControllableAgent(dir);

  // Seed a historical session already waiting_interaction before the snapshot arrives.
  const seed = agent.makeSession("s_hist", "waiting_interaction", "Old session");
  agent.emitSessions({ type: "sessions_snapshot", sessions: [seed] });

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    handlerFactory: agent.factory,
    probeBinary: claudeProbe,
    now: () => nowMs,
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 3_600_000,
    onSessionNotification: (ev) => events.push(ev),
  });
  t.after(() => hub.dispose());

  stateDb.upsertAgentConfig("claude", { enabled: true });
  hub.start();
  await waitFor(
    () => hub.getPresenceSummary().pending_approvals === 1,
    "initial snapshot hydrated into presence summary",
  );

  // Initial sessions_snapshot MUST NOT trigger notifications.
  assert.equal(events.length, 0);
  assert.deepEqual(hub.getPresenceSummary(), {
    runtimes: ["claude"],
    active_sessions: 1,
    pending_approvals: 1,
  });

  // 1) Live session transitions: running (started) -> waiting_interaction (approval) -> idle (activity)
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "running", "Deploy fix") });
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "waiting_interaction", "Deploy fix") });
  await waitFor(() => events.some((e) => e.eventType === "approval"), "approval notification");
  assert.deepEqual(events.map((e) => e.eventType), ["started", "approval"]);
  assert.equal(events[1]!.sessionId, "claude:s1");
  assert.equal(events[1]!.title, "Deploy fix");
  assert.equal(events[1]!.agentName, "Claude Code");

  // Duplicate waiting_interaction upsert does not re-emit
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "waiting_interaction", "Deploy fix") });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(events.length, 2);

  // Transition to idle emits activity (turn completed)
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "idle", "Deploy fix") });
  await waitFor(() => events.length >= 3, "activity notification");
  assert.equal(events.length, 3);
  assert.equal(events[2]!.eventType, "activity");

  // 2) Transition to error emits error
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "error", "Deploy fix") });
  await waitFor(() => events.length >= 4, "error notification");
  assert.equal(events.length, 4);
  assert.equal(events[3]!.eventType, "error");

  // 3) User-interrupted turn emits started then silent "interrupted" (for Live Activity dismissal only, never "activity" alert) and exposes aa/last_interrupted_at
  stateDb.updateSessionMeta("claude:s1", { unread: false });
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "running", "Deploy fix") });
  await waitFor(() => hub.getPresenceSummary().active_sessions === 2, "s1 running");
  await hub.interrupt({ session_id: "claude:s1" }, {});
  nowMs += 1_000;
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "idle", "Deploy fix") });
  await waitFor(() => events.some((e) => e.eventType === "interrupted"), "interrupted Live Activity dismissal notification");
  assert.deepEqual(
    events.slice(4).map((e) => e.eventType),
    ["started", "interrupted"],
    "user-interrupted running -> idle must emit only started + interrupted (never activity)",
  );
  const interruptedSummary = (await hub.getSessions({}, {})).sessions.find((s) => s.id === "claude:s1");
  assert.equal(typeof interruptedSummary?.ext?.[AA_EXT.lastInterruptedAt], "string");
  assert.equal(interruptedSummary?.ext?.[AA_EXT.unread], false, "manual interrupt must not mark session unread");

  // Next send clears the interrupt guard & marker so a subsequent normal turn notifies again
  await hub.send(
    { session_id: "claude:s1", client_msg_id: "c1", parts: [{ type: "text", text: "go" }] },
    {},
  );
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "running", "Deploy fix") });
  await waitFor(() => hub.getPresenceSummary().active_sessions === 2, "s1 running again");
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s1", "idle", "Deploy fix") });
  await waitFor(() => events.filter((e) => e.eventType === "activity").length >= 2, "post-send activity notification");
  assert.deepEqual(events.slice(6).map((e) => e.eventType), ["started", "activity"]);
  const resumedSummary = (await hub.getSessions({}, {})).sessions.find((s) => s.id === "claude:s1");
  assert.equal(resumedSummary?.ext?.[AA_EXT.lastInterruptedAt], undefined);
});

test("ConnectorHost forwards live notifications to aa.v3.Control/notify_push (normal vs encrypted redline + cooldown)", async (t) => {
  await using cloudRouter = await LocalRouter.start({ port: 0 });
  const receivedPushes: Array<Record<string, unknown>> = [];

  @service("aa.v3.Control", { description: "Mock control plane for push tests." })
  class MockControlService {
    @mutates({
      description: "Receive a push notification request from a Connector device.",
      idempotent: false,
      input: {
        device_id: z.string(),
        event_type: z.enum(["approval", "activity", "error"]),
        session_id: z.string().optional(),
        title: z.string().optional(),
        body: z.string().optional(),
      },
      output: z.object({ queued: z.number(), content_stripped: z.boolean() }),
    })
    async notify_push(
      device_id: string,
      event_type: "approval" | "activity" | "error",
      session_id?: string,
      title?: string,
      body?: string,
    ) {
      receivedPushes.push({ device_id, event_type, session_id, title, body });
      return { queued: 1, content_stripped: false };
    }
  }

  await using controlMesh = new Mesh(cloudRouter);
  controlMesh.mount(new MockControlService());
  await using _controlServing = await controlMesh.startServing({ accessLog: false });

  const makeMockFetch = (): typeof fetch => {
    let polls = 0;
    return (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      const json = (status: number, data?: unknown) =>
        new Response(data === undefined ? null : JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (method === "POST" && url.pathname === "/auth/device/start") {
        return json(200, {
          device_code: "dc_1",
          user_code: "PUSH-1234",
          verification_uri: `${SERVER}/claim`,
          expires_in: 600,
          interval: 1,
          access_level: "full",
        });
      }
      if (method === "POST" && url.pathname === "/auth/device/poll") {
        polls += 1;
        return json(200, {
          access_token: `at_${polls}`,
          refresh_token: `rt_${polls}`,
          access_level: "full",
          expires_in: 3600,
          user: { id: "u_push", email: "push@example.test", display_name: "Push User" },
        });
      }
      if (method === "POST" && url.pathname === "/devices/register") {
        return json(200, {
          device: {
            id: body?.device_id,
            name: body?.name,
            platform: body?.platform,
            mode_hint: body?.mode_hint,
            connector_version: body?.connector_version,
          },
          device_secret: "sec_push_1",
        });
      }
      if (method === "POST" && url.pathname === "/devices/router-token") {
        return json(200, {
          device_id: body?.device_id,
          principal: `device:${body?.device_id}`,
          tokens: [
            {
              router_id: "r1",
              router_url: cloudRouter.url,
              token: "",
              token_id: "tok_1",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ],
        });
      }
      if (method === "PATCH" && url.pathname.startsWith("/devices/")) {
        return json(200, { device: { id: url.pathname.split("/").pop() } });
      }
      return json(404, { detail: "no route" });
    }) as typeof fetch;
  };

  // --- Scenario A: Normal mode with cooldown ---
  const dirNormal = makeTempDir(t, "aa-host-push-normal-");
  {
    const seedDb = new StateDb(dirNormal);
    seedDb.upsertAgentConfig("claude", { enabled: true });
    seedDb.close();
  }
  const agentNormal = createControllableAgent(dirNormal);
  const hostNormal = new ConnectorHost({
    dataDir: dirNormal,
    mode: "rpc",
    deviceName: "Office Mac",
    ccSwitchDir: path.join(dirNormal, ".cc-switch"),
    agentHandlerFactory: agentNormal.factory,
    hubOptions: { probeBinary: claudeProbe, tickIntervalMs: 0, turnEndRefreshDelayMs: 3_600_000 },
    fetchImpl: makeMockFetch(),
    defaultServerUrl: SERVER,
    enablePresence: false,
    notifyPushCooldownMs: 60_000,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const readyNormal = await hostNormal.start();
  await using _stopNormal = { [Symbol.asyncDispose]: () => hostNormal.stop() };

  await using adminNormal = await Mesh.connect(new Router(readyNormal.router_url), {
    token: readyNormal.admin_token,
    retry: false,
  });
  await adminNormal.unary(LOCAL_ADMIN, "login_start", { server_url: SERVER, access_level: "full" });
  await adminNormal.unary(LOCAL_ADMIN, "login_poll", {});
  await adminNormal.unary(LOCAL_ADMIN, "online", { mode: "normal" });
  const statusNormal = await adminNormal.unary<Record<string, never>, { device_id: string }>(LOCAL_ADMIN, "status", {});

  // Wait until the enabled agent is running and its child session stream is attached
  await waitFor(
    async () => (await hostNormal.hub.getAgents({}, {})).agents.some((a) => a.id === "claude" && a.status === "ready"),
    "claude runtime running (normal)",
  );
  await new Promise((r) => setTimeout(r, 60));

  agentNormal.emitSessions({ type: "session_upsert", session: agentNormal.makeSession("s_norm", "running", "Build release") });
  agentNormal.emitSessions({ type: "session_upsert", session: agentNormal.makeSession("s_norm", "waiting_interaction", "Build release") });

  await waitFor(() => receivedPushes.length >= 1, "normal mode approval push");
  assert.equal(receivedPushes[0]!.device_id, statusNormal.device_id);
  assert.equal(receivedPushes[0]!.event_type, "approval");
  assert.equal(receivedPushes[0]!.session_id, "claude:s_norm");
  assert.match(String(receivedPushes[0]!.title), /Build release/);
  assert.match(String(receivedPushes[0]!.body), /Office Mac/);

  // Cooldown suppresses immediate repeat of same (sessionId, approval)
  agentNormal.emitSessions({ type: "session_upsert", session: agentNormal.makeSession("s_norm", "running", "Build release") });
  agentNormal.emitSessions({ type: "session_upsert", session: agentNormal.makeSession("s_norm", "waiting_interaction", "Build release") });
  // Different eventType ("activity") on same session goes through immediately
  agentNormal.emitSessions({ type: "session_upsert", session: agentNormal.makeSession("s_norm", "idle", "Build release") });
  await waitFor(() => receivedPushes.length >= 2, "normal mode activity push");
  assert.equal(receivedPushes.length, 2);
  assert.equal(receivedPushes[1]!.event_type, "activity");

  // Starting a quick follow-up turn with checklist progress resets terminal cooldown so the next completion is not swallowed
  agentNormal.emitSessions({ type: "session_upsert", session: agentNormal.makeSession("s_norm", "running", "Build release") });
  await new Promise((r) => setTimeout(r, 40));
  agentNormal.emitSlots("s_norm", {
    type: "slot_summary_upsert",
    slot: {
      id: "todos",
      kind: "checklist",
      role: "todos",
      title: "Todo",
      status: "running",
      summary: "1/2",
      updated_at: new Date().toISOString(),
      ext: { "aap/checklist_done": 1, "aap/checklist_total": 2, "aap/checklist_active": "Next turn" },
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  agentNormal.emitSessions({ type: "session_upsert", session: agentNormal.makeSession("s_norm", "idle", "Build release") });
  await waitFor(() => receivedPushes.length >= 3, "follow-up turn activity push after progress resets cooldown");
  assert.equal(receivedPushes[2]!.event_type, "activity");

  // --- Scenario B: Encrypted mode strips session_id / title / body before leaving device ---
  receivedPushes.length = 0;
  const dirEnc = makeTempDir(t, "aa-host-push-enc-");
  {
    const seedDb = new StateDb(dirEnc);
    seedDb.upsertAgentConfig("claude", { enabled: true });
    seedDb.close();
  }
  const agentEnc = createControllableAgent(dirEnc);
  const hostEnc = new ConnectorHost({
    dataDir: dirEnc,
    mode: "rpc",
    deviceName: "Secret Laptop",
    ccSwitchDir: path.join(dirEnc, ".cc-switch"),
    agentHandlerFactory: agentEnc.factory,
    hubOptions: { probeBinary: claudeProbe, tickIntervalMs: 0, turnEndRefreshDelayMs: 3_600_000 },
    fetchImpl: makeMockFetch(),
    defaultServerUrl: SERVER,
    enablePresence: false,
    notifyPushCooldownMs: 0,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const readyEnc = await hostEnc.start();
  await using _stopEnc = { [Symbol.asyncDispose]: () => hostEnc.stop() };

  await using adminEnc = await Mesh.connect(new Router(readyEnc.router_url), {
    token: readyEnc.admin_token,
    retry: false,
  });
  await adminEnc.unary(LOCAL_ADMIN, "login_start", { server_url: SERVER, access_level: "full" });
  await adminEnc.unary(LOCAL_ADMIN, "login_poll", {});
  await adminEnc.unary(LOCAL_ADMIN, "online", { mode: "encrypted" });
  const statusEnc = await adminEnc.unary<Record<string, never>, { device_id: string }>(LOCAL_ADMIN, "status", {});

  await waitFor(
    async () => (await hostEnc.hub.getAgents({}, {})).agents.some((a) => a.id === "claude" && a.status === "ready"),
    "claude runtime running (encrypted)",
  );
  await new Promise((r) => setTimeout(r, 60));

  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_top_secret", "running", "TOP SECRET TITLE") });
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_top_secret", "waiting_interaction", "TOP SECRET TITLE") });

  await waitFor(() => receivedPushes.length >= 1, "encrypted mode approval push");
  assert.equal(receivedPushes[0]!.device_id, statusEnc.device_id);
  assert.equal(receivedPushes[0]!.event_type, "approval");
  assert.equal(receivedPushes[0]!.session_id, undefined, "encrypted mode must never send session_id");
  assert.equal(receivedPushes[0]!.title, undefined, "encrypted mode must never send title");
  assert.equal(receivedPushes[0]!.body, undefined, "encrypted mode must never send body");
});

test("MultiAgentAapHub tracks aa/last_actor_role and emits actorRole (including restart recovery)", async (t) => {
  const dir = makeTempDir(t, "aa-hub-actor-role-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const events: SessionNotificationEvent[] = [];
  const agent = createControllableAgent(dir);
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

  const collaboratorCaller: CallerIdentity = {
    surface: "remote",
    kind: "remote_plain_client",
    clientId: "principal:share:sh1/user:u_guest/client:c_guest",
    role: "collaborator",
    shareId: "sh1",
    userId: "u_guest",
    userDisplayName: "Guest Collaborator",
  };
  const ownerCaller: CallerIdentity = {
    surface: "remote",
    kind: "remote_plain_client",
    clientId: "principal:user:u_owner/client:c_owner",
    role: "owner",
    userId: "u_owner",
    userDisplayName: "Owner",
  };

  // Seed session & send as collaborator
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_collab", "idle", "Collab Task") });
  await waitFor(async () => (await hub.getSessions({}, {})).sessions.some((s) => s.id === "claude:s_collab"), "session listed");

  await runWithCaller(collaboratorCaller, () =>
    hub.send({ session_id: "claude:s_collab", client_msg_id: "cm_1", parts: [{ type: "text", text: "hi" }] }, {}),
  );

  const listedAfterCollab = (await hub.getSessions({}, {})).sessions.find((s) => s.id === "claude:s_collab");
  assert.equal(listedAfterCollab?.ext?.[AA_EXT.lastActorRole], "collaborator");
  assert.equal(listedAfterCollab?.ext?.[AA_EXT.lastActorUserId], "u_guest");

  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_collab", "running", "Collab Task") });
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_collab", "idle", "Collab Task") });
  await waitFor(() => events.some((e) => e.eventType === "activity"), "collaborator activity event");
  const collabActivity = events.find((e) => e.eventType === "activity")!;
  assert.equal(collabActivity.actorRole, "collaborator");
  assert.equal(collabActivity.actorUserId, "u_guest");

  // Cold restart with a brand new hub reading the same stateDb recovers collaborator attribution from sidecar
  const hub2 = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    handlerFactory: agent.factory,
    probeBinary: claudeProbe,
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 3_600_000,
  });
  t.after(() => hub2.dispose());
  const coldList = (await hub2.getSessions({}, {})).sessions.find((s) => s.id === "claude:s_collab");
  assert.equal(coldList?.ext?.[AA_EXT.lastActorRole], "collaborator");
  assert.equal(coldList?.ext?.[AA_EXT.lastActorUserId], "u_guest");

  // Owner subsequently sends on the same session -> attribution switches back to owner
  await runWithCaller(ownerCaller, () =>
    hub.send({ session_id: "claude:s_collab", client_msg_id: "cm_2", parts: [{ type: "text", text: "take over" }] }, {}),
  );
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_collab", "running", "Collab Task") });
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_collab", "idle", "Collab Task") });
  await waitFor(() => events.filter((e) => e.eventType === "activity").length >= 2, "owner activity event");
  const ownerActivity = events.filter((e) => e.eventType === "activity")[1]!;
  assert.equal(ownerActivity.actorRole, "owner");
  assert.equal(ownerActivity.actorUserId, "u_owner");
});

test("ConnectorHost forwards actor_role (normal + encrypted) and retries without actor_role on legacy server", async (t) => {
  await using cloudRouter = await LocalRouter.start({ port: 0 });
  const receivedPushes: Array<Record<string, unknown>> = [];
  let rejectActorRoleOnce = false;
  let rejectCount = 0;

  @service("aa.v3.Control", { description: "Mock control plane supporting actor_role + legacy rejection mode." })
  class ActorAwareControlService {
    @mutates({
      description: "Receive a push notification request.",
      idempotent: false,
      input: {
        device_id: z.string(),
        event_type: z.enum(["approval", "activity", "error"]),
        session_id: z.string().optional(),
        agent_id: z.string().optional(),
        title: z.string().optional(),
        body: z.string().optional(),
        actor_role: z.enum(["owner", "collaborator"]).optional(),
      },
      output: z.object({ queued: z.number(), content_stripped: z.boolean() }),
    })
    async notify_push(
      device_id: string,
      event_type: "approval" | "activity" | "error",
      session_id?: string,
      agent_id?: string,
      title?: string,
      body?: string,
      actor_role?: "owner" | "collaborator",
    ) {
      if (rejectActorRoleOnce && actor_role !== undefined) {
        rejectCount += 1;
        throw new InvalidArgumentError("Extra inputs are not permitted: actor_role");
      }
      receivedPushes.push({ device_id, event_type, session_id, agent_id, title, body, actor_role });
      return { queued: 1, content_stripped: false };
    }
  }

  await using controlMesh = new Mesh(cloudRouter);
  controlMesh.mount(new ActorAwareControlService());
  await using _controlServing = await controlMesh.startServing({ accessLog: false });

  const makeMockFetch = (): typeof fetch => {
    let polls = 0;
    return (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      const json = (status: number, data?: unknown) =>
        new Response(data === undefined ? null : JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (method === "POST" && url.pathname === "/auth/device/start") {
        return json(200, {
          device_code: "dc_actor",
          user_code: "ACT-1234",
          verification_uri: `${SERVER}/claim`,
          expires_in: 600,
          interval: 1,
          access_level: "full",
        });
      }
      if (method === "POST" && url.pathname === "/auth/device/poll") {
        polls += 1;
        return json(200, {
          access_token: `at_${polls}`,
          refresh_token: `rt_${polls}`,
          access_level: "full",
          expires_in: 3600,
          user: { id: "u_owner", email: "owner@example.test", display_name: "Owner" },
        });
      }
      if (method === "POST" && url.pathname === "/devices/register") {
        return json(200, {
          device: {
            id: body?.device_id,
            name: body?.name,
            platform: body?.platform,
            mode_hint: body?.mode_hint,
            connector_version: body?.connector_version,
          },
          device_secret: "sec_actor_1",
        });
      }
      if (method === "POST" && url.pathname === "/devices/router-token") {
        return json(200, {
          device_id: body?.device_id,
          principal: `device:${body?.device_id}`,
          tokens: [
            {
              router_id: "r1",
              router_url: cloudRouter.url,
              token: "",
              token_id: "tok_actor",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ],
        });
      }
      if (method === "PATCH" && url.pathname.startsWith("/devices/")) {
        return json(200, { device: { id: url.pathname.split("/").pop() } });
      }
      return json(404, { detail: "no route" });
    }) as typeof fetch;
  };

  const collabCaller: CallerIdentity = {
    surface: "remote",
    kind: "remote_plain_client",
    clientId: "principal:share:sh1/user:u_guest/client:c_guest",
    role: "collaborator",
    shareId: "sh1",
    userId: "u_guest",
  };

  // 1) Encrypted mode includes actor_role while still stripping title/body/session_id
  const dirEnc = makeTempDir(t, "aa-host-actor-enc-");
  {
    const seedDb = new StateDb(dirEnc);
    seedDb.upsertAgentConfig("claude", { enabled: true });
    seedDb.close();
  }
  const agentEnc = createControllableAgent(dirEnc);
  const hostEnc = new ConnectorHost({
    dataDir: dirEnc,
    mode: "rpc",
    deviceName: "Encrypted Box",
    ccSwitchDir: path.join(dirEnc, ".cc-switch"),
    agentHandlerFactory: agentEnc.factory,
    hubOptions: { probeBinary: claudeProbe, tickIntervalMs: 0, turnEndRefreshDelayMs: 3_600_000 },
    fetchImpl: makeMockFetch(),
    defaultServerUrl: SERVER,
    enablePresence: false,
    notifyPushCooldownMs: 0,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const readyEnc = await hostEnc.start();
  await using _stopEnc = { [Symbol.asyncDispose]: () => hostEnc.stop() };
  await using adminEnc = await Mesh.connect(new Router(readyEnc.router_url), {
    token: readyEnc.admin_token,
    retry: false,
  });
  await adminEnc.unary(LOCAL_ADMIN, "login_start", { server_url: SERVER, access_level: "full" });
  await adminEnc.unary(LOCAL_ADMIN, "login_poll", {});
  await adminEnc.unary(LOCAL_ADMIN, "online", { mode: "encrypted" });
  await waitFor(
    async () => (await hostEnc.hub.getAgents({}, {})).agents.some((a) => a.id === "claude" && a.status === "ready"),
    "claude ready (enc)",
  );
  await new Promise((r) => setTimeout(r, 60));

  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_e1", "idle", "Secret Collab") });
  await waitFor(async () => (await hostEnc.hub.getSessions({}, {})).sessions.some((s) => s.id === "claude:s_e1"), "s_e1 listed");
  await runWithCaller(collabCaller, () =>
    hostEnc.hub.send({ session_id: "claude:s_e1", client_msg_id: "c_e1", parts: [{ type: "text", text: "go" }] }, {}),
  );
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_e1", "running", "Secret Collab") });
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_e1", "idle", "Secret Collab") });

  await waitFor(() => receivedPushes.length >= 1, "encrypted collaborator push");
  assert.equal(receivedPushes[0]!.actor_role, "collaborator");
  assert.equal(receivedPushes[0]!.session_id, undefined);
  assert.equal(receivedPushes[0]!.title, undefined);
  assert.equal(receivedPushes[0]!.body, undefined);

  // 2) Legacy control server rejecting actor_role triggers automatic retry without actor_role and remembers fallback
  receivedPushes.length = 0;
  rejectActorRoleOnce = true;
  rejectCount = 0;
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_e1", "running", "Secret Collab") });
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_e1", "waiting_interaction", "Secret Collab") });
  await waitFor(() => receivedPushes.length >= 1, "legacy fallback retry #1");
  assert.equal(rejectCount, 1, "should have retried once after legacy InvalidArgumentError");
  assert.equal(receivedPushes[0]!.actor_role, undefined);

  // Second event on same connection should NOT send actor_role again (no extra failed RPC)
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_e1", "idle", "Secret Collab") });
  await waitFor(() => receivedPushes.length >= 2, "legacy fallback #2");
  assert.equal(rejectCount, 1, "subsequent push must remember legacy server and skip actor_role");
  assert.equal(receivedPushes[1]!.actor_role, undefined);
});

test("MultiAgentAapHub watches checklist slots with throttling/dedup and cancels pending progress on interrupt", async (t) => {
  const dir = makeTempDir(t, "aa-hub-progress-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const events: SessionNotificationEvent[] = [];
  const agent = createControllableAgent(dir);
  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    handlerFactory: agent.factory,
    probeBinary: claudeProbe,
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 3_600_000,
    progressPushThrottleMs: 120,
    onSessionNotification: (ev) => events.push(ev),
  });
  t.after(() => hub.dispose());

  stateDb.upsertAgentConfig("claude", { enabled: true });
  hub.start();
  await waitFor(
    async () => (await hub.getAgents({}, {})).agents.some((a) => a.id === "claude" && a.status === "ready"),
    "claude ready",
  );

  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_todo", "running", "Ship Live Activity") });
  // Give hub's background watchSlots subscription a tick to attach.
  await new Promise((r) => setTimeout(r, 30));

  const makeChecklist = (done: number, total: number, active?: string): SlotSummary => ({
    id: "todos",
    kind: "checklist",
    role: "todos",
    title: "Todo",
    status: done < total ? "running" : "completed",
    summary: `${done}/${total}`,
    updated_at: new Date().toISOString(),
    ext: {
      "aap/checklist_done": done,
      "aap/checklist_total": total,
      ...(active ? { "aap/checklist_active": active } : {}),
    },
  });

  // 1) Leading update fires immediately (following initial `started`)
  agent.emitSlots("s_todo", { type: "slot_summary_upsert", slot: makeChecklist(1, 4, "分析日志") });
  await waitFor(() => events.some((e) => e.eventType === "progress"), "leading progress event");
  assert.deepEqual(events.map((e) => e.eventType), ["started", "progress"]);
  assert.equal(events[1]!.todoDone, 1);
  assert.equal(events[1]!.todoTotal, 4);
  assert.equal(events[1]!.detail, "分析日志");

  // 2) Duplicate update with identical done/total/detail is ignored
  agent.emitSlots("s_todo", { type: "slot_summary_upsert", slot: makeChecklist(1, 4, "分析日志") });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(events.length, 2);

  // 3) Burst updates within throttle window coalesce into one trailing emission with the latest state
  agent.emitSlots("s_todo", { type: "slot_summary_upsert", slot: makeChecklist(2, 4, "修改服务端") });
  agent.emitSlots("s_todo", { type: "slot_summary_upsert", slot: makeChecklist(3, 4, "补齐单测") });
  assert.equal(events.length, 2, "burst updates must wait for throttle window");
  await waitFor(() => events.filter((e) => e.eventType === "progress").length >= 2, "coalesced trailing progress event");
  assert.equal(events.length, 3);
  assert.equal(events[2]!.eventType, "progress");
  assert.equal(events[2]!.todoDone, 3);
  assert.equal(events[2]!.todoTotal, 4);
  assert.equal(events[2]!.detail, "补齐单测");

  // 4) Interrupt cancels any pending throttled progress and emits interrupted on idle
  agent.emitSlots("s_todo", { type: "slot_summary_upsert", slot: makeChecklist(4, 4, "收尾") });
  await hub.interrupt({ session_id: "claude:s_todo" }, {});
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_todo", "idle", "Ship Live Activity") });
  await waitFor(() => events.some((e) => e.eventType === "interrupted"), "interrupted event");
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(events.length, 4, "pending throttled progress must not leak after interrupt");
  assert.equal(events[3]!.eventType, "interrupted");
});

test("ConnectorHost forwards progress & interrupted (normal vs encrypted redline) and degrades on legacy server", async (t) => {
  await using cloudRouter = await LocalRouter.start({ port: 0 });
  const receivedPushes: Array<Record<string, unknown>> = [];
  let rejectNewEventTypes = false;
  let rejectedNewEventCount = 0;

  @service("aa.v3.Control", { description: "Mock control plane supporting progress/interrupted + legacy rejection." })
  class LiveActivityControlService {
    @mutates({
      description: "Receive a push notification request.",
      idempotent: false,
      input: {
        device_id: z.string(),
        event_type: z.enum(["approval", "activity", "error", "progress", "interrupted"]),
        session_id: z.string().optional(),
        agent_id: z.string().optional(),
        title: z.string().optional(),
        body: z.string().optional(),
        actor_role: z.enum(["owner", "collaborator"]).optional(),
        todo_done: z.number().optional(),
        todo_total: z.number().optional(),
        detail: z.string().optional(),
      },
      output: z.object({ queued: z.number(), content_stripped: z.boolean() }),
    })
    async notify_push(
      device_id: string,
      event_type: "approval" | "activity" | "error" | "progress" | "interrupted",
      session_id?: string,
      agent_id?: string,
      title?: string,
      body?: string,
      actor_role?: "owner" | "collaborator",
      todo_done?: number,
      todo_total?: number,
      detail?: string,
    ) {
      if (rejectNewEventTypes && (event_type === "progress" || event_type === "interrupted")) {
        rejectedNewEventCount += 1;
        throw new InvalidArgumentError(`Invalid event_type: ${event_type}`);
      }
      receivedPushes.push({
        device_id,
        event_type,
        session_id,
        agent_id,
        title,
        body,
        actor_role,
        todo_done,
        todo_total,
        detail,
      });
      return { queued: 1, content_stripped: false };
    }
  }

  await using controlMesh = new Mesh(cloudRouter);
  controlMesh.mount(new LiveActivityControlService());
  await using _controlServing = await controlMesh.startServing({ accessLog: false });

  const makeMockFetch = (): typeof fetch => {
    let polls = 0;
    return (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      const json = (status: number, data?: unknown) =>
        new Response(data === undefined ? null : JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (method === "POST" && url.pathname === "/auth/device/start") {
        return json(200, {
          device_code: "dc_la",
          user_code: "LA-1234",
          verification_uri: `${SERVER}/claim`,
          expires_in: 600,
          interval: 1,
          access_level: "full",
        });
      }
      if (method === "POST" && url.pathname === "/auth/device/poll") {
        polls += 1;
        return json(200, {
          access_token: `at_la_${polls}`,
          refresh_token: `rt_la_${polls}`,
          access_level: "full",
          expires_in: 3600,
          user: { id: "u_la", email: "la@example.test", display_name: "LA" },
        });
      }
      if (method === "POST" && url.pathname === "/devices/register") {
        return json(200, {
          device: {
            id: body?.device_id,
            name: body?.name,
            platform: body?.platform,
            mode_hint: body?.mode_hint,
            connector_version: body?.connector_version,
          },
          device_secret: "sec_la_1",
        });
      }
      if (method === "POST" && url.pathname === "/devices/router-token") {
        return json(200, {
          device_id: body?.device_id,
          principal: `device:${body?.device_id}`,
          tokens: [
            {
              router_id: "r1",
              router_url: cloudRouter.url,
              token: "",
              token_id: "tok_la",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ],
        });
      }
      if (method === "PATCH" && url.pathname.startsWith("/devices/")) {
        return json(200, { device: { id: url.pathname.split("/").pop() } });
      }
      return json(404, { detail: "no route" });
    }) as typeof fetch;
  };

  // 1) Normal mode: forwards progress (with todo_done/todo_total/detail) and interrupted
  const dirNorm = makeTempDir(t, "aa-host-la-norm-");
  {
    const seedDb = new StateDb(dirNorm);
    seedDb.upsertAgentConfig("claude", { enabled: true });
    seedDb.close();
  }
  const agentNorm = createControllableAgent(dirNorm);
  const hostNorm = new ConnectorHost({
    dataDir: dirNorm,
    mode: "rpc",
    deviceName: "Work Mac",
    ccSwitchDir: path.join(dirNorm, ".cc-switch"),
    agentHandlerFactory: agentNorm.factory,
    hubOptions: {
      probeBinary: claudeProbe,
      tickIntervalMs: 0,
      turnEndRefreshDelayMs: 3_600_000,
      progressPushThrottleMs: 0,
    },
    fetchImpl: makeMockFetch(),
    defaultServerUrl: SERVER,
    enablePresence: false,
    notifyPushCooldownMs: 0,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const readyNorm = await hostNorm.start();
  await using _stopNorm = { [Symbol.asyncDispose]: () => hostNorm.stop() };
  await using adminNorm = await Mesh.connect(new Router(readyNorm.router_url), {
    token: readyNorm.admin_token,
    retry: false,
  });
  await adminNorm.unary(LOCAL_ADMIN, "login_start", { server_url: SERVER, access_level: "full" });
  await adminNorm.unary(LOCAL_ADMIN, "login_poll", {});
  await adminNorm.unary(LOCAL_ADMIN, "online", { mode: "normal" });
  await waitFor(
    async () => (await hostNorm.hub.getAgents({}, {})).agents.some((a) => a.id === "claude" && a.status === "ready"),
    "claude ready (norm)",
  );
  await new Promise((r) => setTimeout(r, 60));

  agentNorm.emitSessions({ type: "session_upsert", session: agentNorm.makeSession("s_n1", "running", "Deploy v3") });
  await new Promise((r) => setTimeout(r, 40));
  agentNorm.emitSlots("s_n1", {
    type: "slot_summary_upsert",
    slot: {
      id: "todos",
      kind: "checklist",
      role: "todos",
      title: "Todo",
      status: "running",
      summary: "2/5",
      updated_at: new Date().toISOString(),
      ext: {
        "aap/checklist_done": 2,
        "aap/checklist_total": 5,
        "aap/checklist_active": "编译原生镜像",
      },
    },
  });
  await waitFor(() => receivedPushes.length >= 1, "normal progress push");
  assert.equal(receivedPushes[0]!.event_type, "progress");
  assert.equal(receivedPushes[0]!.session_id, "claude:s_n1");
  assert.equal(receivedPushes[0]!.todo_done, 2);
  assert.equal(receivedPushes[0]!.todo_total, 5);
  assert.equal(receivedPushes[0]!.detail, "编译原生镜像");

  await hostNorm.hub.interrupt({ session_id: "claude:s_n1" }, {});
  agentNorm.emitSessions({ type: "session_upsert", session: agentNorm.makeSession("s_n1", "idle", "Deploy v3") });
  await waitFor(() => receivedPushes.length >= 2, "normal interrupted push");
  assert.equal(receivedPushes[1]!.event_type, "interrupted");
  assert.equal(receivedPushes[1]!.session_id, "claude:s_n1");

  // 2) Legacy server rejecting progress/interrupted caches downgrade flag and stops retrying
  rejectNewEventTypes = true;
  rejectedNewEventCount = 0;
  receivedPushes.length = 0;
  agentNorm.emitSessions({ type: "session_upsert", session: agentNorm.makeSession("s_n2", "running", "Legacy Test") });
  await new Promise((r) => setTimeout(r, 40));
  agentNorm.emitSlots("s_n2", {
    type: "slot_summary_upsert",
    slot: {
      id: "todos",
      kind: "checklist",
      role: "todos",
      title: "Todo",
      status: "running",
      summary: "1/3",
      updated_at: new Date().toISOString(),
      ext: { "aap/checklist_done": 1, "aap/checklist_total": 3, "aap/checklist_active": "Step 1" },
    },
  });
  await waitFor(() => rejectedNewEventCount >= 1, "legacy server rejects first progress");
  // Second progress + interrupt must be suppressed without hitting server again
  agentNorm.emitSlots("s_n2", {
    type: "slot_summary_upsert",
    slot: {
      id: "todos",
      kind: "checklist",
      role: "todos",
      title: "Todo",
      status: "running",
      summary: "2/3",
      updated_at: new Date().toISOString(),
      ext: { "aap/checklist_done": 2, "aap/checklist_total": 3, "aap/checklist_active": "Step 2" },
    },
  });
  await hostNorm.hub.interrupt({ session_id: "claude:s_n2" }, {});
  agentNorm.emitSessions({ type: "session_upsert", session: agentNorm.makeSession("s_n2", "idle", "Legacy Test") });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(rejectedNewEventCount, 1, "subsequent progress/interrupted must not spam legacy server");
  // Normal activity completion on another turn still works fine
  agentNorm.emitSessions({ type: "session_upsert", session: agentNorm.makeSession("s_n3", "running", "Still Works") });
  agentNorm.emitSessions({ type: "session_upsert", session: agentNorm.makeSession("s_n3", "idle", "Still Works") });
  await waitFor(() => receivedPushes.length >= 1, "normal activity still delivered after legacy downgrade");
  assert.equal(receivedPushes[0]!.event_type, "activity");

  // 3) Encrypted mode: NEVER sends progress, yet local progress still clears terminal cooldown so rapid back-to-back turns notify,
  //    and sends stripped interrupted (zero session_id/title/body/detail/todo)
  rejectNewEventTypes = false;
  receivedPushes.length = 0;
  const dirEnc = makeTempDir(t, "aa-host-la-enc-");
  {
    const seedDb = new StateDb(dirEnc);
    seedDb.upsertAgentConfig("claude", { enabled: true });
    seedDb.close();
  }
  const agentEnc = createControllableAgent(dirEnc);
  const hostEnc = new ConnectorHost({
    dataDir: dirEnc,
    mode: "rpc",
    deviceName: "Secret Box",
    ccSwitchDir: path.join(dirEnc, ".cc-switch"),
    agentHandlerFactory: agentEnc.factory,
    hubOptions: {
      probeBinary: claudeProbe,
      tickIntervalMs: 0,
      turnEndRefreshDelayMs: 3_600_000,
      progressPushThrottleMs: 0,
    },
    fetchImpl: makeMockFetch(),
    defaultServerUrl: SERVER,
    enablePresence: false,
    notifyPushCooldownMs: 60_000,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const readyEnc = await hostEnc.start();
  await using _stopEnc = { [Symbol.asyncDispose]: () => hostEnc.stop() };
  await using adminEnc = await Mesh.connect(new Router(readyEnc.router_url), {
    token: readyEnc.admin_token,
    retry: false,
  });
  await adminEnc.unary(LOCAL_ADMIN, "login_start", { server_url: SERVER, access_level: "full" });
  await adminEnc.unary(LOCAL_ADMIN, "login_poll", {});
  await adminEnc.unary(LOCAL_ADMIN, "online", { mode: "encrypted" });
  await waitFor(
    async () => (await hostEnc.hub.getAgents({}, {})).agents.some((a) => a.id === "claude" && a.status === "ready"),
    "claude ready (enc)",
  );
  await new Promise((r) => setTimeout(r, 60));

  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_enc", "running", "TOP SECRET") });
  await new Promise((r) => setTimeout(r, 40));
  agentEnc.emitSlots("s_enc", {
    type: "slot_summary_upsert",
    slot: {
      id: "todos",
      kind: "checklist",
      role: "todos",
      title: "Todo",
      status: "running",
      summary: "1/2",
      updated_at: new Date().toISOString(),
      ext: { "aap/checklist_done": 1, "aap/checklist_total": 2, "aap/checklist_active": "SECRET STEP" },
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(receivedPushes.length, 0, "encrypted device must never emit progress pushes");

  // Turn 1 completes -> Turn 2 progress (not uploaded in encrypted mode, still resets local cooldown) -> Turn 2 completes!
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_enc", "idle", "TOP SECRET") });
  await waitFor(() => receivedPushes.length >= 1, "encrypted turn 1 activity push");
  assert.equal(receivedPushes[0]!.event_type, "activity");

  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_enc", "running", "TOP SECRET") });
  await new Promise((r) => setTimeout(r, 40));
  agentEnc.emitSlots("s_enc", {
    type: "slot_summary_upsert",
    slot: {
      id: "todos",
      kind: "checklist",
      role: "todos",
      title: "Todo",
      status: "running",
      summary: "2/2",
      updated_at: new Date().toISOString(),
      ext: { "aap/checklist_done": 2, "aap/checklist_total": 2, "aap/checklist_active": "SECRET STEP 2" },
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_enc", "idle", "TOP SECRET") });
  await waitFor(() => receivedPushes.length >= 2, "encrypted turn 2 activity push after local progress reset");
  assert.equal(receivedPushes[1]!.event_type, "activity");

  receivedPushes.length = 0;
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_enc", "running", "TOP SECRET") });
  await new Promise((r) => setTimeout(r, 40));
  await hostEnc.hub.interrupt({ session_id: "claude:s_enc" }, {});
  agentEnc.emitSessions({ type: "session_upsert", session: agentEnc.makeSession("s_enc", "idle", "TOP SECRET") });
  await waitFor(() => receivedPushes.length >= 1, "encrypted interrupted push");
  assert.equal(receivedPushes[0]!.event_type, "interrupted");
  assert.equal(receivedPushes[0]!.session_id, undefined);
  assert.equal(receivedPushes[0]!.title, undefined);
  assert.equal(receivedPushes[0]!.body, undefined);
  assert.equal(receivedPushes[0]!.detail, undefined);
  assert.equal(receivedPushes[0]!.todo_done, undefined);
  assert.equal(receivedPushes[0]!.todo_total, undefined);
});

test("ConnectorHost coalesces queued progress under slow RPCs and drops stale progress before terminal activity", async (t) => {
  await using cloudRouter = await LocalRouter.start({ port: 0 });
  const receivedPushes: Array<Record<string, unknown>> = [];
  const gate: { release?: () => void; started?: () => void } = {};
  const firstProgressStarted = new Promise<void>((r) => {
    gate.started = r;
  });

  @service("aa.v3.Control", { description: "Slow control plane for coalescing test." })
  class SlowControlService {
    @mutates({
      description: "Receive a push notification request.",
      idempotent: false,
      input: {
        device_id: z.string(),
        event_type: z.enum(["approval", "activity", "error", "progress", "interrupted"]),
        session_id: z.string().optional(),
        agent_id: z.string().optional(),
        title: z.string().optional(),
        body: z.string().optional(),
        actor_role: z.enum(["owner", "collaborator"]).optional(),
        todo_done: z.number().optional(),
        todo_total: z.number().optional(),
        detail: z.string().optional(),
      },
      output: z.object({ queued: z.number(), content_stripped: z.boolean() }),
    })
    async notify_push(
      device_id: string,
      event_type: "approval" | "activity" | "error" | "progress" | "interrupted",
      session_id?: string,
      agent_id?: string,
      title?: string,
      body?: string,
      actor_role?: "owner" | "collaborator",
      todo_done?: number,
      todo_total?: number,
      detail?: string,
    ) {
      if (event_type === "progress" && todo_done === 1) {
        gate.started?.();
        await new Promise<void>((r) => {
          gate.release = r;
        });
      }
      receivedPushes.push({ event_type, session_id, todo_done, todo_total, detail });
      return { queued: 1, content_stripped: false };
    }
  }

  await using controlMesh = new Mesh(cloudRouter);
  controlMesh.mount(new SlowControlService());
  await using _controlServing = await controlMesh.startServing({ accessLog: false });

  let polls = 0;
  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const json = (status: number, data?: unknown) =>
      new Response(data === undefined ? null : JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (method === "POST" && url.pathname === "/auth/device/start") {
      return json(200, {
        device_code: "dc_coal",
        user_code: "CO-1234",
        verification_uri: "https://push.local/claim",
        expires_in: 600,
        interval: 1,
        access_level: "full",
      });
    }
    if (method === "POST" && url.pathname === "/auth/device/poll") {
      polls += 1;
      return json(200, {
        access_token: `at_coal_${polls}`,
        refresh_token: `rt_coal_${polls}`,
        access_level: "full",
        expires_in: 3600,
        user: { id: "u_coal", email: "coal@example.test", display_name: "Coal" },
      });
    }
    if (method === "POST" && url.pathname === "/devices/register") {
      return json(200, {
        device: {
          id: body?.device_id,
          name: body?.name,
          platform: body?.platform,
          mode_hint: body?.mode_hint,
          connector_version: body?.connector_version,
        },
        device_secret: "sec_coal",
      });
    }
    if (method === "POST" && url.pathname === "/devices/router-token") {
      return json(200, {
        device_id: body?.device_id,
        principal: `device:${body?.device_id}`,
        tokens: [
          {
            router_id: "r1",
            router_url: cloudRouter.url,
            token: "",
            token_id: "tok_coal",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      });
    }
    if (method === "PATCH" && url.pathname.startsWith("/devices/")) {
      return json(200, { device: { id: url.pathname.split("/").pop() } });
    }
    return json(404, { detail: "no route" });
  }) as typeof fetch;

  const dir = makeTempDir(t, "aa-host-coal-");
  {
    const seedDb = new StateDb(dir);
    seedDb.upsertAgentConfig("claude", { enabled: true });
    seedDb.close();
  }
  const agent = createControllableAgent(dir);
  const host = new ConnectorHost({
    dataDir: dir,
    mode: "rpc",
    deviceName: "Slow Net Mac",
    ccSwitchDir: path.join(dir, ".cc-switch"),
    agentHandlerFactory: agent.factory,
    hubOptions: {
      probeBinary: claudeProbe,
      tickIntervalMs: 0,
      turnEndRefreshDelayMs: 3_600_000,
      progressPushThrottleMs: 0,
    },
    fetchImpl: mockFetch,
    defaultServerUrl: "https://push.local",
    enablePresence: false,
    notifyPushCooldownMs: 0,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const ready = await host.start();
  await using _stop = { [Symbol.asyncDispose]: () => host.stop() };
  await using admin = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
  await admin.unary(LOCAL_ADMIN, "login_start", { server_url: "https://push.local", access_level: "full" });
  await admin.unary(LOCAL_ADMIN, "login_poll", {});
  await admin.unary(LOCAL_ADMIN, "online", { mode: "normal" });
  await waitFor(
    async () => (await host.hub.getAgents({}, {})).agents.some((a) => a.id === "claude" && a.status === "ready"),
    "claude ready",
  );
  await new Promise((r) => setTimeout(r, 40));

  const emitTodo = (done: number, total: number, active: string) =>
    agent.emitSlots("s_coal", {
      type: "slot_summary_upsert",
      slot: {
        id: "todos",
        kind: "checklist",
        role: "todos",
        title: "Todo",
        status: "running",
        summary: `${done}/${total}`,
        updated_at: new Date().toISOString(),
        ext: { "aap/checklist_done": done, "aap/checklist_total": total, "aap/checklist_active": active },
      },
    });

  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_coal", "running", "Coalesce") });
  await new Promise((r) => setTimeout(r, 30));

  // Progress #1 starts and blocks in flight; burst #2..#5 arrive while blocked, followed by terminal `activity`.
  emitTodo(1, 5, "Step 1");
  await firstProgressStarted;
  emitTodo(2, 5, "Step 2");
  emitTodo(3, 5, "Step 3");
  emitTodo(4, 5, "Step 4");
  emitTodo(5, 5, "Step 5");
  await new Promise((r) => setTimeout(r, 30));
  agent.emitSessions({ type: "session_upsert", session: agent.makeSession("s_coal", "idle", "Coalesce") });
  await new Promise((r) => setTimeout(r, 30));

  // Release in-flight progress #1: obsolete queued progress #2..#5 must have been dropped so `activity` goes next!
  gate.release?.();
  await waitFor(() => receivedPushes.length >= 2, "progress #1 + immediate activity");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(
    receivedPushes.map((p) => p.event_type),
    ["progress", "activity"],
    "obsolete queued progress burst must be dropped ahead of terminal activity",
  );
  assert.equal(receivedPushes[0]!.todo_done, 1);
});

test("DEFAULT_PROGRESS_PUSH_THROTTLE_MS is tuned to 1000ms for low-latency Live Activity updates", () => {
  assert.equal(DEFAULT_PROGRESS_PUSH_THROTTLE_MS, 1_000);
});
