import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { LocalRouter, Mesh } from "meshcall";
import { SendResultSchema, type WatchEvent } from "@anywhere-labs/aap";
import { fixtureService, snapshot } from "./chat-aap-fixture.js";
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
  assert.match(JSON.stringify(reports[0]), /"tone":"accent"/);
  assert.match(JSON.stringify(reports[2]), /"tool_kind":"read"/);
  assert.doesNotMatch(JSON.stringify(reports), /SECRET/);
});
