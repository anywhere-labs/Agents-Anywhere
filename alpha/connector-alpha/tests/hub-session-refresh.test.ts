import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { AapSessionEngine, type AapHandler, type Session } from "@anywhere-labs/aap";
import { coldCapabilities } from "../src/runtime/agents/hub/hub-types.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";
import { createDeferred, makeTempDir } from "./_helpers/test-helpers.js";

const agent = "codex";
const stamp = "2026-12-01T00:00:00.000Z";
type Page = Awaited<ReturnType<AapHandler["getSessions"]>>;

async function setup(t: test.TestContext) {
  const dir = makeTempDir(t, "aa-refresh-");
  const state = new StateDb(path.join(dir, "state.db"));
  const cache = new CacheDb(path.join(dir, "cache.db"));
  // No advancing clock: an equal timestamp does not make a late list authoritative.
  const session = (id: string, title = id): Session => ({
    id, title, agent: { id: agent }, cwd: dir, status: "idle", created_at: stamp, updated_at: stamp,
    capabilities: coldCapabilities("fixture"), commands: [], selections: [], actions: [],
  });
  let current: AapSessionEngine;
  let starts = 0;
  let list: AapHandler["getSessions"] = async () => ({ sessions: current.listSessions() });
  const hub = new MultiAgentAapHub({
    stateDb: state, cacheDb: cache, dataDir: dir, tickIntervalMs: 0, now: () => Date.parse(stamp),
    probeBinary: async () => ({ path: "fixture" }),
    handlerFactory: async () => {
      const engine = new AapSessionEngine();
      current = engine;
      engine.registerSession(session("keep"));
      if (++starts === 1) engine.registerSession(session("old"));
      const handler: Partial<AapHandler> = {
        getAgents: async () => ({ agents: engine.getAgents() }),
        watchAgents: (_, ctx) => engine.watchAgents(ctx.signal),
        getSessions: (params, ctx) => list(params, ctx),
        watchSessions: (_, ctx) => engine.watchSessions({}, ctx.signal),
        // Local create can succeed before the adapter emits a watch event.
        createSession: async () => ({ session: session("created") }),
        getSession: async ({ session_id }) => ({ session: session(session_id) }),
      };
      return { handler: handler as AapHandler, protocolVersion: null, close: async () => {}, onExit: () => () => {} };
    },
  });
  const refresh = () => hub.refreshSessions({ agentId: agent, force: true });
  t.after(async () => {
    await hub.dispose();
    cache.close();
    state.close();
  });
  assert.equal((await hub.enableAgent(agent)).status, "running");
  await refresh();
  const watch = hub.watchSessions({ agent }, { signal: t.signal })[Symbol.asyncIterator]();
  t.after(async () => { await watch.return?.(); });
  assert.equal((await watch.next()).value.type, "sessions_snapshot");

  async function next() {
    const { value: event, done } = await watch.next();
    assert.ok(!done);
    if (event.type === "session_deleted") return "-" + event.session_id;
    assert.equal(event.type, "session_upsert");
    return "+" + event.session.id + "/" + event.session.status;
  }

  // A subsequent real watch event bounds the queue; no sleep or negative timeout.
  async function drain() {
    current.registerSession(session("marker"));
    const events: string[] = [];
    for (;;) {
      const item = await next();
      if (item === "+codex:marker/idle") return events;
      events.push(item);
    }
  }

  async function pause(snapshot: Page = { sessions: current.listSessions() }, firstPage?: Session[]) {
    const entered = createDeferred<void>();
    const reply = createDeferred<Page>();
    list = async ({ cursor }) => {
      if (firstPage && !cursor) return { sessions: firstPage, next_cursor: "second" };
      entered.resolve();
      return reply.promise;
    };
    const pending = refresh();
    await entered.promise;
    return async () => {
      reply.resolve(snapshot);
      await pending;
    };
  }

  async function view(id: string) {
    const key = agent + ":" + id;
    const meta = state.getSessionMeta(key);
    const cached = cache.listCachedSessions(agent).find(s => s.nativeSessionId === id);
    const live = (await hub.getSessions({ agent }, {})).sessions.find(s => s.id === key);
    return [meta?.title, cached?.title, live?.title, live?.status];
  }

  return {
    hub, dir, state, cache, session, refresh, pause, next, drain, view,
    get engine() { return current; },
    setList(fn: AapHandler["getSessions"]) { list = fn; },
  };
}

test("refresh keeps both local creates and watch-only additions made after the list started", { timeout: 5000 }, async t => {
  const h = await setup(t);
  const finish = await h.pause();
  await h.hub.createSession({ agent, cwd: h.dir }, {});
  assert.equal(await h.next(), "+codex:created/idle");
  h.engine.registerSession(h.session("pushed"));
  assert.equal(await h.next(), "+codex:pushed/idle");
  await finish();
  assert.deepEqual(await h.drain(), []);
  for (const id of ["created", "pushed"]) {
    assert.deepEqual(await h.view(id), [id, id, id, "idle"]);
  }
});

test("a live update wins even at the same timestamp; untouched sessions still reconcile", { timeout: 5000 }, async t => {
  const h = await setup(t);
  const finish = await h.pause({ sessions: [h.session("discovered")] }, [h.session("old")]);
  h.engine.updateSession("old", s => ({ ...s, status: "running", title: "live" }));
  assert.equal(await h.next(), "+codex:old/running");
  await finish();
  assert.deepEqual(await h.view("old"), ["live", "live", "live", "running"]);
  assert.deepEqual((await h.drain()).sort(), ["+codex:discovered/idle", "-codex:keep"]);
});

test("a watched deletion cannot be resurrected by a stale page", { timeout: 5000 }, async t => {
  const h = await setup(t);
  const finish = await h.pause();
  h.engine.deleteSession("old");
  assert.equal(await h.next(), "-codex:old");
  await finish();
  assert.deepEqual(await h.drain(), []);
  assert.deepEqual(await h.view("old"), [undefined, undefined, undefined, undefined]);
  // The ID is protected for one request only. A later authoritative list can reuse it.
  h.setList(async () => ({ sessions: [h.session("old", "reused")] }));
  await h.refresh();
  assert.deepEqual(await h.view("old"), ["reused", "reused", "reused", "idle"]);
});

test("a replacement process refreshes independently and ignores the old process's late list", { timeout: 5000 }, async t => {
  const h = await setup(t);
  const finish = await h.pause({ sessions: [h.session("obsolete")] });
  let calls = 0;
  h.setList(async () => {
    calls++;
    return { sessions: [h.engine.getSession("keep"), h.session("replacement")] };
  });
  await h.hub.restartAgent(agent);
  const replacement = h.refresh();
  assert.ok(calls > 0, "replacement must not join the old process's pending refresh");
  await replacement;
  await finish();
  assert.deepEqual(await h.view("obsolete"), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(await h.view("replacement"), ["replacement", "replacement", "replacement", "idle"]);
  assert.deepEqual((await h.drain()).sort(), ["+codex:replacement/idle", "-codex:old"]);
});

test("50 pages with a continuation merge the prefix and keep unvisited rows until a complete refresh", { timeout: 5000 }, async t => {
  const h = await setup(t);
  h.engine.setSessionStatus("old", "running", stamp);
  assert.equal(await h.next(), "+codex:old/running");
  let pages = 0;
  h.setList(async ({ cursor }) => {
    assert.equal(cursor, pages ? String(pages) : undefined);
    return { sessions: [h.session("page-" + ++pages)], next_cursor: String(pages) };
  });
  await h.refresh();
  assert.equal(pages, 50);
  assert.deepEqual(await h.view("old"), ["old", "old", "old", "running"]);
  assert.deepEqual(await h.view("page-50"), ["page-50", "page-50", "page-50", "idle"]);
  const events = await h.drain();
  assert.equal(events.length, 50);
  assert.ok(events.every(e => e.startsWith("+codex:page-")));
  // Exactly 50 pages without a continuation IS complete, so deletions apply again.
  pages = 0;
  h.setList(async () => ({
    sessions: [h.session("page-" + ++pages)],
    ...(pages < 50 ? { next_cursor: String(pages) } : {}),
  }));
  await h.refresh();
  assert.equal(pages, 50);
  assert.deepEqual(await h.view("old"), [undefined, undefined, undefined, undefined]);
});

test("a complete nonempty list removes missing sessions, while a cwd-only empty list stays conservative", { timeout: 5000 }, async t => {
  const h = await setup(t);
  h.setList(async () => ({ sessions: [] }));
  await h.refresh();
  assert.deepEqual(await h.view("old"), ["old", "old", "old", "idle"]);
  h.setList(async () => ({ sessions: [h.engine.getSession("keep")] }));
  await h.refresh();
  assert.deepEqual(await h.drain(), ["-codex:old"]);
  assert.deepEqual(await h.view("old"), [undefined, undefined, undefined, undefined]);
});

test("a failed second page leaves the prefix unapplied and releases the in-flight refresh", { timeout: 5000 }, async t => {
  const h = await setup(t);
  h.setList(async ({ cursor }) => {
    if (!cursor) return { sessions: [h.session("partial")], next_cursor: "second" };
    throw new Error("second page failed");
  });
  await assert.rejects(h.refresh(), /second page failed/);
  assert.deepEqual(await h.view("partial"), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(await h.drain(), []);
  h.setList(async () => ({ sessions: [h.session("recovered")] }));
  await h.refresh();
  assert.deepEqual(await h.view("recovered"), ["recovered", "recovered", "recovered", "idle"]);
});

test("disabling an agent invalidates a pending page before its next cursor or any writes", { timeout: 5000 }, async t => {
  const h = await setup(t);
  const finish = await h.pause({ sessions: [h.session("orphan")], next_cursor: "obsolete" });
  await h.hub.disableAgent(agent);
  h.setList(async () => { throw new Error("unexpected page after disable"); });
  await finish();
  assert.deepEqual(h.cache.listCachedSessions(agent), []);
  assert.equal(h.state.getSessionMeta("codex:orphan"), null);
  assert.ok(h.state.getSessionMeta("codex:old"));
});
