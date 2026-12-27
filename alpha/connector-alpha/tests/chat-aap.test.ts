import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { LocalRouter, Mesh } from "meshcall";
import { SendResultSchema, SnapshotSchema, type WatchEvent } from "@anywhere-labs/aap";
import { fixtureService, snapshot } from "./chat-aap-fixture.js";
import { ChatActivityReporter } from "../src/host/chat-activity-reporter.js";
import { ChatInteractions } from "../src/runtime/agents/hub/chat-interactions.js";
import { observeChatTurn } from "../src/host/chat-turn.js";

test("Chat wire vectors through real AAP MeshCall request and result schemas", async () => {
  const vectors = JSON.parse(readFileSync("../contracts/aa-chat-v1/aap-rpc-vectors.json", "utf8"));
  await using router = await LocalRouter.start({ port: 0 });
  const opts = { instanceId: "chat-device", strict: true, accessLog: false };
  const server = new Mesh(router).mount(fixtureService(), opts);
  await using _running = await server.startServing(opts);
  await using client = await Mesh.connect(router);
  const call = (method: string, payload: Record<string, unknown>) =>
    client.unary(vectors.service, method, payload, { instance: opts.instanceId, timeoutMs: 3000 });
  for (const { method, payload } of vectors.requests) {
    const result = await call(method, payload);
    if (method === "get_snapshot") assert.deepEqual(result, snapshot);
  }
  for (const { method, payload } of vectors.invalid) {
    await assert.rejects(call(method, payload), { code: "invalid_argument" });
  }
  for (const result of vectors.invalid_receipts)
    assert.equal(SendResultSchema.safeParse(result).success, false);
  for (const [i, delivery] of ["auto", "steer", "queue"].entries()) {
    assert.deepEqual(
      await call("send", { session_id: "s1", parts: [], client_msg_id: "req" + i, delivery }),
      vectors.receipts[i],
    );
  }
  await assert.rejects(call("interact", { session_id: "s1", interaction_id: "closed", action_id: "yes" }), {
    code: "invalid_argument",
    details: { aap_code: "interaction_closed" },
  });
});

test("Queued activity waits for its own user item and never uploads a private body", async () => {
  const reports: Record<string, unknown>[] = [];
  const user = { id: "i", type: "user" as const, seq: 1, parts: [], client_msg_id: "queued-id" };
  const turn = { id: "t1", seq: 1, started_at: "2026-01-01T00:00:00Z", items: [user] };
  async function* watch(): AsyncGenerator<WatchEvent> {
    yield { type: "snapshot", snapshot };
    yield {
      type: "turn_upsert",
      epoch: snapshot.epoch,
      turn: { ...turn, id: "private", status: "completed", items: [] },
    };
    yield { type: "turn_upsert", epoch: snapshot.epoch, turn: { ...turn, status: "running" } };
    yield { type: "interactions_upsert", interactions: [] };
    yield {
      type: "item_upsert",
      turn_id: "t1",
      epoch: snapshot.epoch,
      item: {
        type: "tool",
        id: "tool",
        seq: 2,
        title: "SECRET",
        kind: "read",
        status: "in_progress",
        input: "SECRET",
      },
    };
    yield {
      type: "turn_upsert",
      epoch: snapshot.epoch,
      turn: {
        ...turn,
        status: "completed",
        items: [user, { type: "message", id: "out", seq: 3, parts: [{ type: "text", text: "SECRET" }] }],
      },
    };
  }
  await observeChatTurn(
    { watch, result: { outcome: "queued", queue_id: "q1" } },
    "queued-id",
    new AbortController().signal,
    async (data) => {
      reports.push(data);
    },
  );
  assert.deepEqual(
    reports.map((r) => r.phase),
    ["waiting_approval", "running", "running", "completed"],
  );
  assert.ok(reports.every((r) => r.turn_id === "t1" && r.epoch === "ep-77"));
  assert.equal(reports.at(-1)?.has_final_reply, true);
  assert.deepEqual(reports[0]?.interactions, [
    { interaction_id: "approval", role: "approval", title: "pending_approval" },
  ]);
  assert.doesNotMatch(JSON.stringify(reports), /private|Approve|accent|options|summary/);
  assert.match(JSON.stringify(reports[2]), /"tool_kind":"read"/);
  assert.doesNotMatch(JSON.stringify(reports), /SECRET/);
});

const running = {
  id: "t1",
  seq: 1,
  started_at: "2026-01-01T00:00:00Z",
  status: "running" as const,
  items: [],
};
const result = { outcome: "started" as const, turn_id: "t1", item_id: "i1" };

test("Blocking AAP permissions, child slots, WorkBuddy and optional Claude feedback", async () => {
  const card = snapshot.interactions[0]!;
  const feedback = [
    ...card.actions,
    { kind: "button", id: "always", label: "Always" },
    { kind: "button", id: "deny", label: "Deny" },
    { kind: "text_input", id: "deny_feedback", label: "Why?" },
  ];
  const frame = SnapshotSchema.parse({
    ...snapshot,
    turns: [running],
    interactions: [
      { ...card, title: "cat /secret/config", summary: "PRIVATE ARGUMENTS", actions: feedback },
      { ...card, id: "workbuddy", role: "approval", turn_id: undefined },
      { ...card, id: "child", slot_id: "sub", turn_id: "child-turn" },
      { ...card, id: "other", turn_id: "other" },
      { ...card, id: "note", blocking: false },
      { ...card, id: "ask", role: "question" },
      { ...card, id: "plan", role: "plan_approval" },
      {
        ...card,
        id: "form",
        role: "plan_review",
        actions: [...feedback, { id: "f", label: "Form", kind: "form", fields: [] }],
      },
      {
        ...card,
        id: "url",
        role: "external_action",
        actions: [...feedback, { id: "link", label: "Go", kind: "open_url", url: "https://example.test" }],
      },
    ],
  });
  async function* watch(): AsyncGenerator<WatchEvent> {
    yield { type: "snapshot", snapshot: frame };
    yield { type: "snapshot", snapshot: { ...frame, turns: [] } };
    yield { type: "interactions_upsert", interactions: frame.interactions.slice(1, 3) };
  }
  const reports: Record<string, unknown>[] = [];
  await observeChatTurn({ watch, result }, "id", new AbortController().signal, async (data) => {
    reports.push(data);
  });
  const cards = reports[0]!.interactions as {
    interaction_id: string;
    role: string;
    title: string;
  }[];
  assert.deepEqual(
    cards.map((c) => c.interaction_id),
    ["approval", "workbuddy", "child", "ask", "plan", "form", "url"],
  );
  assert.deepEqual(
    cards.map((c) => c.role),
    ["approval", "approval", "approval", "question", "approval", "approval", "approval"],
  );
  for (const item of cards) {
    assert.deepEqual(Object.keys(item).sort(), ["interaction_id", "role", "title"]);
    assert.equal(item.title, "pending_" + item.role);
  }
  assert.doesNotMatch(
    JSON.stringify(reports),
    /private|secret|PRIVATE|Approve|deny_feedback|example.test|options|summary/,
  );
  assert.deepEqual(reports.at(-1)?.interactions, []);
});

test(
  "Router disconnect retains a local completion, retries with backoff, never crosses a binding",
  { timeout: 5000 },
  async (t) => {
    const attempts: number[] = [];
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const delivered = new Promise<void>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    let active = true;
    let deviceId = "d1";
    const mesh = {
      unary: async <Req, Res>(_svc: string, method: string, req: Req): Promise<Res> => {
        if (method === "report_agent_activity") {
          attempts.push(Date.now());
          if (attempts.length < 3) throw new Error("transient");
          if ((req as Record<string, unknown>).phase === "completed") resolve();
        }
        return { ok: true } as Res;
      },
    };
    const reporter = new ChatActivityReporter({
      getContext: () => (active ? { deviceId, mode: "normal", mesh } : null),
      refreshIntervalMs: 0,
    });
    t.after(() => reporter.dispose());
    reporter.onConnected();
    const start = async (suffix: string) => {
      let watched = false;
      reporter.handleSessionSendAccepted({
        sessionId: "s",
        clientMsgId: "chat_msg_" + suffix,
        occurredAt: running.started_at,
        chatTurn: {
          result,
          async *watch(signal): AsyncGenerator<WatchEvent> {
            active = false;
            reporter.onDisconnected();
            yield { type: "snapshot", snapshot: { ...snapshot, turns: [running] } };
            watched = !signal.aborted;
            yield { type: "turn_upsert", epoch: snapshot.epoch, turn: { ...running, status: "completed" } };
          },
        },
      });
      await new Promise<void>((ok) => setImmediate(ok));
      assert.ok(watched);
    };
    await start("1");
    assert.equal(attempts.length, 0);
    active = true;
    reporter.onConnected();
    const keepAlive = setTimeout(() => reject(new Error("no terminal report")), 4000);
    t.after(() => clearTimeout(keepAlive));
    await delivered;
    assert.equal(attempts.length, 3);
    assert.ok(attempts[1]! - attempts[0]! >= 200 && attempts[2]! - attempts[1]! >= 450);
    await start("2");
    active = true;
    deviceId = "d2";
    reporter.onConnected();
    await reporter.drain();
    assert.equal(attempts.length, 3);
  },
);

test("Only successful native interaction for the watched session and card confirms resolution", async () => {
  const tracker = new ChatInteractions();
  const reports: Record<string, unknown>[] = [];
  const native = async (resolved = true) => ({ resolved });
  async function* watch(): AsyncGenerator<WatchEvent> {
    yield { type: "snapshot", snapshot: { ...snapshot, turns: [running] } };
    await tracker.interact("elsewhere", "approval", native);
    await tracker.interact("s1", "elsewhere", native);
    await tracker.interact("s1", "approval", () => native(false));
    await assert.rejects(
      tracker.interact("s1", "approval", async () => {
        throw new Error("PRIVATE REASON");
      }),
    );
    assert.equal(reports.length, 1);
    const call = tracker.interact("s1", "approval", async () => {
      await new Promise<void>((done) => setImmediate(done));
      return { resolved: true };
    });
    // The adapter removes the card *before* returning resolved=true.
    yield { type: "interactions_upsert", interactions: [] };
    await call;
    yield { type: "interactions_upsert", interactions: snapshot.interactions };
    yield { type: "turn_upsert", epoch: snapshot.epoch, turn: { ...running, status: "completed" } };
  }
  await observeChatTurn(
    { watch, result, onInteract: tracker.forSession("s1") },
    "id",
    new AbortController().signal,
    async (data) => {
      reports.push(data);
    },
  );
  assert.deepEqual(
    reports.map((r) => r.phase),
    ["waiting_approval", "running", "completed"],
  );
  assert.deepEqual(
    reports.slice(1).map((r) => r.resolved_interaction_ids),
    [["approval"], ["approval"]],
  );
  assert.doesNotMatch(JSON.stringify(reports), /PRIVATE|Approve|accent|"input"|"action_id"/);
});

test("A disappearing interaction is not evidence of a decision", async () => {
  const reports: Record<string, unknown>[] = [];
  async function* watch(): AsyncGenerator<WatchEvent> {
    yield { type: "snapshot", snapshot: { ...snapshot, turns: [running] } };
    yield { type: "turn_upsert", epoch: snapshot.epoch, turn: { ...running, status: "completed" } };
  }
  await observeChatTurn({ watch, result }, "id", new AbortController().signal, async (data) => {
    reports.push(data);
  });
  assert.deepEqual(
    reports.map((r) => r.phase),
    ["waiting_approval", "completed"],
  );
  assert.ok(reports.every((r) => !("resolved_interaction_ids" in r)));
});
