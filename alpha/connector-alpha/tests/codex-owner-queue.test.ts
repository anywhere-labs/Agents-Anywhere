import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AapSessionEngine, type AapHandler, type Snapshot, type WatchEvent } from "@anywhere-labs/aap";
import type { CallerIdentity } from "../src/common/caller.js";
import { CodexOwnerQueue, type DesktopOwner } from "../src/runtime/agents/codex-owner-queue.js";
import { desktopOwner } from "../src/runtime/agents/codex-desktop-owner.js";
import { digest } from "../src/runtime/agents/codex-owner-receipts.js";
import { coldCapabilities } from "../src/runtime/agents/hub/hub-types.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { StateDb } from "../src/storage/state-db.js";
import { CacheDb } from "../src/storage/cache-db.js";

const phone: CallerIdentity = {
  surface: "remote", kind: "remote_e2e_client", role: "owner", userId: "user", clientPlatform: "ios",
  clientId: "e2e:peer", e2ePeerKey: "peer", tunnelSealed: true, tunnelId: "tunnel",
};
const a = randomUUID(), b = randomUUID();
const message = (thread = a, text = "hello") => ({
  session_id: "codex:" + thread, client_msg_id: randomUUID(), parts: [{ type: "text" as const, text }],
});
const stamp = "2026-01-01T00:00:00Z";
function snapshot(thread = a): Snapshot {
  return {
    session: {
      id: "codex:" + thread, native_session_id: thread, title: "Test", agent: { id: "codex" }, cwd: "C:\\project",
      status: "idle", created_at: stamp, updated_at: stamp, capabilities: coldCapabilities("locked_by_other_writer"),
      commands: [], selections: [], actions: [],
    },
    epoch: "one", has_more: false, load: { state: "ready" }, slots: [], interactions: [], queued: [],
    turns: [{ id: "last", seq: 1, started_at: stamp, status: "completed", items: [] }],
  };
}

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "aa-owner-"));
  const db = new StateDb(dir);
  const cache = new CacheDb(dir);
  let hub: MultiAgentAapHub | undefined;
  t.after(async () => {
    await hub?.dispose();
    cache.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.upsertProfileAuth("profile", "https://example.invalid", "user", {
    accessToken: "fixture", accessLevel: "device", user: { id: "user" },
  });
  db.setActiveProfileId("profile");
  db.upsertPairedClient({ profileId: "profile", clientPubKey: "peer", clientLabel: "Test", platform: "ios", role: "owner" });
  const state = { current: true, fail: false, terminal: "", inspected: 0, direct: 0 };
  const writes: string[] = [];
  const owner: DesktopOwner = {
    async inspect(target) {
      state.inspected++;
      assert.equal(target.turn, "last");
      return {
        current: () => state.current, terminalClient: state.terminal, seen: () => false,
        async request(method, p) {
          assert.equal(method, "thread/queue/add");
          assert.equal(p.threadId, target.thread);
          writes.push(p.clientUserMessageId);
          if (state.fail) throw new Error("lost acknowledgement");
          return { queuedSubmission: { id: "queued" } };
        },
      };
    },
  };
  const owners = new Map([[a, owner], [b, owner]]);
  const queue = new CodexOwnerQueue(db, owners);
  const open = async (snap = snapshot(), caller = phone, q = queue, signal = t.signal) => {
    async function* events(): AsyncIterable<WatchEvent> { yield { type: "snapshot", snapshot: snap }; }
    const iter = q.watch(snap.session.id, events(), caller, signal)[Symbol.asyncIterator]();
    const event = (await iter.next()).value;
    assert.equal(event.type, "snapshot");
    return event.snapshot.session.capabilities.send.available;
  };
  const createHub = async () => {
    const engine = new AapSessionEngine();
    const snap = snapshot();
    snap.session.id = a;
    engine.registerSession(snap.session);
    const handler: Partial<AapHandler> = {
      getAgents: async () => ({ agents: engine.getAgents() }),
      watchAgents: (_, ctx) => engine.watchAgents(ctx.signal),
      getSessions: async () => ({ sessions: [snap.session] }),
      watchSessions: (_, ctx) => engine.watchSessions({}, ctx.signal),
      getSession: async () => ({ session: snap.session }),
      async *watchSession() { yield { type: "snapshot", snapshot: snap }; },
      async send() { state.direct++; throw new Error("unexpected direct send"); },
    };
    hub = new MultiAgentAapHub({
      stateDb: db, cacheDb: cache, dataDir: dir, tickIntervalMs: 0, desktopQueueOwners: owners,
      resolveCaller: () => phone, probeBinary: async () => ({ path: "fixture" }),
      handlerFactory: async () => ({ handler: handler as AapHandler, protocolVersion: null,
        close: async () => {}, onExit: () => () => {} }),
    });
    assert.equal((await hub.enableAgent("codex")).status, "running");
    return hub;
  };
  return { db, state, writes, queue, owners, open, createHub, owner };
}

test("hub offers text only and both send entry points share a durable receipt", async (t) => {
  const { createHub, writes, state } = setup(t);
  const hub = await createHub();
  const p = message();
  const ctx = { signal: t.signal };
  const iter = hub.watchSession({ session_id: p.session_id }, ctx)[Symbol.asyncIterator]();
  try {
    const first = (await iter.next()).value;
    assert.equal(first.type, "snapshot");
    const caps = first.snapshot.session.capabilities;
    assert.equal(caps.send.available, true);
    assert.equal(caps.interrupt.available, false);
    assert.equal(caps.set_selections.available, false);
    assert.deepEqual(await hub.send(p, ctx), { outcome: "queued", queue_id: "queued" });
    assert.equal((await hub.sendWithDedup(p, ctx)).deduplicated, true);
    await assert.rejects(hub.send({ ...p, parts: [{ type: "text", text: "changed" }] }, ctx));
    assert.deepEqual(writes, [p.client_msg_id]);
    assert.equal(state.direct, 0);
  } finally { await iter.return?.(); }
});

test("rejects shared, unsealed, stale and cross-tunnel requests", async (t) => {
  const { queue, open, writes, db } = setup(t);
  for (const patch of [{ role: "collaborator" as const }, { shareId: "share" }, { tunnelSealed: false },
    { clientPlatform: "web" as const }, { userId: "other" }, { e2ePeerKey: "different" }]) {
    const caller = { ...phone, ...patch };
    assert.equal(await open(snapshot(), caller), false);
    await assert.rejects(queue.submit(message(), caller));
  }
  assert.equal(await open(), true);
  await assert.rejects(queue.submit(message(), { ...phone, tunnelId: "other" }));
  db.setActiveProfileId(null);
  await assert.rejects(queue.submit(message(), phone));
  assert.deepEqual(writes, []);
});

test("switching threads revokes the old offer and cancellation revokes the new one", async (t) => {
  const { queue, open, writes } = setup(t);
  const controller = new AbortController();
  assert.equal(await open(), true);
  assert.equal(await open(snapshot(b), phone, queue, controller.signal), true);
  await assert.rejects(queue.submit(message(), phone));
  controller.abort();
  await assert.rejects(queue.submit(message(b), phone));
  assert.equal(await open(snapshot(b)), true);
  const p = message(b);
  await queue.submit(p, phone);
  assert.deepEqual(writes, [p.client_msg_id]);
});

test("no command, attachment, form reply, steering or changed owner", async (t) => {
  const { queue, open, state, writes } = setup(t);
  assert.equal(await open(), true);
  for (const text of ["", "  ", "／compact", "!run", "x\n /action", "<send_user_message_question_reply>", "a".repeat(8001)]) {
    await assert.rejects(queue.submit(message(a, text), phone));
  }
  await assert.rejects(queue.submit({ ...message(), delivery: "steer" }, phone));
  await assert.rejects(queue.submit({ ...message(), slot_id: "slot" }, phone));
  await assert.rejects(queue.submit({ ...message(), parts: [{ type: "attachment", path: "fixture.png" }] }, phone));
  state.current = false;
  await assert.rejects(queue.submit(message(), phone));
  assert.deepEqual(writes, []);
});

test("busy, forked or unverified threads stay read only", async (t) => {
  const { open, state } = setup(t);
  const snap = snapshot();
  snap.session.status = "running";
  assert.equal(await open(snap), false);
  snap.session.status = "idle";
  snap.session.forked_from = { session_id: "parent" };
  assert.equal(await open(snap), false);
  assert.equal(state.inspected, 0);
  state.current = false;
  assert.equal(await open(), false);
});

test("lost acknowledgement survives reconstruction, only a matching terminal turn reopens", async (t) => {
  const { queue, open, state, writes, db, owners } = setup(t);
  const p = message(a, "content must not be stored");
  assert.equal(await open(), true);
  state.fail = true;
  await assert.rejects(queue.submit(p, phone), /unconfirmed/);
  const rebuilt = new CodexOwnerQueue(db, owners);
  state.fail = false;
  state.terminal = "different";
  assert.equal(await open(snapshot(), phone, rebuilt), false);
  await assert.rejects(rebuilt.submit(p, phone));
  await assert.rejects(rebuilt.submit(message(), phone));
  assert.deepEqual(writes, [p.client_msg_id]);
  assert.ok(!JSON.stringify(db.listKvByPrefix("codex-owner-queue:")).includes("content must not be stored"));
  state.terminal = p.client_msg_id;
  assert.equal(await open(snapshot(), phone, rebuilt), true);
  await assert.rejects(rebuilt.submit(p, phone));
  await rebuilt.submit(message(), phone);
  assert.equal(writes.length, 2);
});

test("two simultaneous attempts cannot both dispatch", async (t) => {
  const { queue, open, writes } = setup(t);
  await open();
  const p = message();
  const results = await Promise.allSettled([queue.submit(p, phone), queue.submit(p, phone)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.deepEqual(writes, [p.client_msg_id]);
});

test("a corrupt reservation does not become an empty queue", async (t) => {
  const { queue, open, db, writes } = setup(t);
  db.setKv("codex-owner-queue:" + digest(a), null);
  assert.equal(await open(), false);
  await assert.rejects(queue.submit(message(), phone));
  assert.deepEqual(writes, []);
});

test("pinned RPC verifies the exact turn before queue/add and never resumes or starts a turn", async (t) => {
  const { db, open } = setup(t);
  const calls: string[] = [];
  let latest = "different";
  let queued = false;
  const p = message();
  const native = desktopOwner(async () => ({
    current: () => true,
    async request<T>(method: string, params: unknown) {
      calls.push(method);
      if (method === "thread/read") return { thread: { id: a, cwd: "C:\\project", ephemeral: false, source: "vscode",
        parentThreadId: null, forkedFromId: null, status: { type: "idle" } } } as T;
      if (method === "thread/queue/list") return { data: queued ? [{}] : [], nextCursor: null } as T;
      if (method === "thread/turns/list") return { data: [{ id: latest, status: "completed", items: [] }] } as T;
      assert.equal(method, "thread/queue/add");
      assert.deepEqual(params, { threadId: a, clientUserMessageId: p.client_msg_id,
        input: [{ type: "text", text: "hello", text_elements: [] }] });
      return { queuedSubmission: { id: "native" } } as T;
    },
  }));
  const q = new CodexOwnerQueue(db, new Map([[a, native]]));
  assert.equal(await open(snapshot(), phone, q), false);
  latest = "last";
  assert.equal(await open(snapshot(), phone, q), true);
  queued = true;
  await assert.rejects(q.submit(p, phone));
  queued = false;
  assert.equal((await q.submit(p, phone)).result.outcome, "queued");
  assert.deepEqual(calls.filter(method => !method.endsWith("/list") && method !== "thread/read"), ["thread/queue/add"]);
});

test("cancel while checking the writer prevents dispatch", async (t) => {
  const { queue, open, writes } = setup(t);
  const controller = new AbortController();
  assert.equal(await open(), true);
  const sent = queue.submit(message(), phone, controller.signal);
  controller.abort();
  await assert.rejects(sent);
  assert.deepEqual(writes, []);
});

test("a late desktop check cannot restore the old route after switching conversations", async (t) => {
  const { queue, owner, open, writes } = setup(t);
  const inspect = owner.inspect;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  owner.inspect = async (target) => {
    if (target.thread === a) await gate;
    return inspect(target);
  };
  const old = open();
  assert.equal(await open(snapshot(b)), true);
  resume();
  assert.equal(await old, false);
  await assert.rejects(queue.submit(message(), phone));
  assert.equal(await open(snapshot(randomUUID())), false);
  await assert.rejects(queue.submit(message(b), phone));
  assert.deepEqual(writes, []);
});
