import assert from "node:assert/strict";
import test from "node:test";

import { AapSessionEngine } from "@anywhere-labs/aap";

import {
  BASE_TURN_SEQ,
  OpenCodeSessionProjection,
  buildTurns,
  createSessionProjection,
  mapSession,
} from "../src/runtime/agents/opencode/index.js";
import type { OcMessage } from "../src/runtime/agents/opencode/types.js";
import {
  FIXTURE_MESSAGES_ASC,
  FIXTURE_SESSION,
  makeAssistantMessage,
  makeIdleMessage,
  makeUserMessage,
} from "./helpers/opencode-fixtures.js";

function makeProjection(sessionId = FIXTURE_SESSION.id): {
  engine: AapSessionEngine;
  proj: OpenCodeSessionProjection;
} {
  const engine = new AapSessionEngine();
  const session = mapSession(
    { ...FIXTURE_SESSION, id: sessionId, title: "proj" },
    { agentId: "opencode", agentTitle: "OpenCode", version: "2.6.7" },
  );
  engine.registerSession(session, { epoch: "epoch-1" });
  return { engine, proj: new OpenCodeSessionProjection(engine, sessionId) };
}

test("buildTurns: user/idle boundaries, no-idle last turn running only when active", () => {
  const messages: OcMessage[] = [
    makeUserMessage("msg_u1", 1000, "first"),
    makeAssistantMessage("msg_a1", 2000, [{ type: "text", text: "reply one" }]),
    makeIdleMessage("msg_i1", 3000, "succeeded"),
    makeUserMessage("msg_u2", 4000, "second"),
    makeAssistantMessage("msg_a2", 5000, [{ type: "text", text: "reply two" }]),
  ];
  const running = buildTurns(messages, { baseSeq: BASE_TURN_SEQ, running: true });
  assert.equal(running.length, 2);
  assert.deepEqual(running.map((t) => t.id), ["t_msg_u1", "t_msg_u2"]);
  assert.equal(running[0]!.seq, BASE_TURN_SEQ);
  assert.equal(running[1]!.seq, BASE_TURN_SEQ + 1);
  assert.equal(running[0]!.status, "completed");
  assert.equal(running[0]!.ended_at, new Date(3000).toISOString());
  assert.equal(running[0]!.stable_id, "t_msg_u1");
  assert.equal(running[1]!.status, "running");
  assert.equal(running[1]!.ended_at, undefined);
  assert.deepEqual(running[0]!.items.map((i) => i.id), ["msg_u1#u", "msg_a1#0"]);
  assert.deepEqual(running[0]!.items.map((i) => i.seq), [0, 1]);
  assert.deepEqual(running[1]!.items.map((i) => i.id), ["msg_u2#u", "msg_a2#0"]);

  const idle = buildTurns(messages, { baseSeq: BASE_TURN_SEQ, running: false });
  assert.equal(idle[1]!.status, "completed");
});

test("buildTurns: idle outcomes map to error/interrupted with error details; stray idle ignored", () => {
  const messages: OcMessage[] = [
    makeIdleMessage("msg_stray", 100),
    makeUserMessage("msg_u", 1000, "go"),
    makeAssistantMessage("msg_a", 2000, [{ type: "text", text: "oops" }], { error: { code: 500, message: "assistant failed" } }),
    makeIdleMessage("msg_i", 3000, "failed", { code: "provider_error", message: "boom" }),
    makeUserMessage("msg_u2", 4000, "again"),
    makeIdleMessage("msg_i2", 5000, "interrupted"),
  ];
  const turns = buildTurns(messages, { baseSeq: 100, running: false });
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map((t) => t.status), ["error", "interrupted"]);
  assert.deepEqual(turns[0]!.error, { code: "provider_error", message: "boom", retryable: false });
  assert.equal(turns[0]!.items.some((i) => i.type === "notice"), false);
  // assistant error used when idle has no error
  const noIdleErr = buildTurns(
    [
      makeUserMessage("u", 1, "x"),
      makeAssistantMessage("a", 2, [{ type: "text", text: "t" }], { error: { code: "e1", message: "m1" } }),
      makeIdleMessage("i", 3, "failed"),
    ],
    { baseSeq: 0, running: false },
  );
  assert.deepEqual(noIdleErr[0]!.error, { code: "e1", message: "m1", retryable: false });
});

test("buildTurns: item mapping covers tool states, shell, notices, client_msg_id", () => {
  const messages: OcMessage[] = [
    makeUserMessage("msg_u", 1000, "run", { "aa.client_msg_id": "c-1" }),
    makeAssistantMessage("msg_a", 2000, [
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "answer" },
      { type: "tool", id: "t1", name: "edit_file", state: { type: "completed", input: { path: "a" }, content: "ok" } },
    ]),
    { id: "msg_shell", type: "shell", time: { created: 3000 }, command: "npm test", status: "completed", exit: 0, output: "pass" },
    { id: "msg_syn", type: "synthetic", time: { created: 3500 }, text: "context compacted", description: "synthetic notice" },
    makeIdleMessage("msg_i", 4000, "succeeded"),
  ];
  const [turn] = buildTurns(messages, { baseSeq: 0, running: false });
  assert.ok(turn);
  const summary = turn.items.map((item) => {
    if (item.type === "user") return [item.type, item.seq, item.client_msg_id];
    if (item.type === "tool") return [item.type, item.seq, item.kind, item.status, item.title];
    if (item.type === "notice") return [item.type, item.seq, item.kind];
    return [item.type, item.seq];
  });
  assert.deepEqual(summary, [
    ["user", 0, "c-1"],
    ["thinking", 1],
    ["message", 2],
    ["tool", 3, "edit", "completed", "edit_file"],
    ["tool", 4, "execute", "completed", "npm test"],
    ["notice", 5, "synthetic"],
  ]);
});

test("mergeLatestPage initial load upserts turns; incremental merge only upserts changed turns", () => {
  const { engine, proj } = makeProjection();
  const initial = [...FIXTURE_MESSAGES_ASC];
  const first = proj.mergeLatestPage(initial);
  assert.equal(first.reset, false);
  assert.equal(first.upserted.length, 1);
  assert.equal(proj.state.loaded, false);
  const turns = engine.getTurns(FIXTURE_SESSION.id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.id, `t_${initial[0]!.id}`);
  assert.equal(turns[0]!.seq, BASE_TURN_SEQ);
  assert.equal(turns[0]!.status, "completed");

  // no-change refresh upserts nothing
  const noop = proj.mergeLatestPage(initial);
  assert.equal(noop.changed, false);
  assert.equal(noop.upserted.length, 0);

  // append a new running turn
  proj.state.running = true;
  const nextMessages = [
    ...initial,
    makeUserMessage("msg_u2", 1798338800000, "next"),
    makeAssistantMessage("msg_u2a", 1798338801000, [{ type: "text", text: "working" }]),
  ];
  const incremental = proj.mergeLatestPage(nextMessages.slice(-2));
  assert.equal(incremental.reset, false);
  assert.equal(incremental.upserted.length, 1);
  assert.equal(incremental.upserted[0]!.id, "t_msg_u2");
  assert.equal(incremental.upserted[0]!.seq, BASE_TURN_SEQ + 1);
  assert.equal(incremental.upserted[0]!.status, "running");
  assert.equal(engine.getTurns(FIXTURE_SESSION.id).length, 2);
});

test("mergeOlderPage prepends turns with decremented baseSeq while existing turn seq stays stable", () => {
  const { engine, proj } = makeProjection();
  const newer: OcMessage[] = [
    makeUserMessage("msg_u2", 5000, "newer"),
    makeAssistantMessage("msg_a2", 6000, [{ type: "text", text: "two" }]),
    makeIdleMessage("msg_i2", 7000, "succeeded"),
  ];
  proj.mergeLatestPage(newer);
  const before = engine.getTurns(FIXTURE_SESSION.id);
  assert.equal(before.length, 1);
  assert.equal(before[0]!.id, "t_msg_u2");
  assert.equal(before[0]!.seq, BASE_TURN_SEQ);

  const older: OcMessage[] = [
    makeUserMessage("msg_u1", 1000, "older"),
    makeAssistantMessage("msg_a1", 2000, [{ type: "text", text: "one" }]),
    makeIdleMessage("msg_i1", 3000, "succeeded"),
  ];
  const res = proj.mergeOlderPage(older);
  assert.equal(res.added, 3);
  assert.equal(res.reset, false);
  assert.equal(res.upserted.length, 1);
  assert.equal(res.upserted[0]!.id, "t_msg_u1");
  assert.equal(res.upserted[0]!.seq, BASE_TURN_SEQ - 1);
  assert.equal(proj.state.baseSeq, BASE_TURN_SEQ - 1);

  const after = engine.getTurns(FIXTURE_SESSION.id).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(after.map((t) => [t.id, t.seq]), [
    ["t_msg_u1", BASE_TURN_SEQ - 1],
    ["t_msg_u2", BASE_TURN_SEQ],
  ]);

  // merging an overlapping older page adds nothing and keeps seq stable
  const again = proj.mergeOlderPage([...older.slice(1), makeUserMessage("msg_u2", 5000, "newer")]);
  assert.equal(again.added, 0);
  assert.equal(again.upserted.length, 0);
});

test("mergeLatestPage same-millisecond window boundary is not mistaken for divergence", () => {
  const { engine, proj } = makeProjection();
  const messages: OcMessage[] = [
    makeUserMessage("msg_same_a", 5000, "first at 5000"),
    makeUserMessage("msg_same_b", 5000, "second at 5000"),
    makeIdleMessage("msg_later", 6000, "succeeded"),
  ];
  proj.mergeLatestPage(messages);
  proj.setOlderCursor("older-still-here", true);
  const epochBefore = engine.getEpoch(FIXTURE_SESSION.id);

  // Sliding window drops msg_same_a, whose created === page minCreated (5000) -> NOT disappeared.
  const res = proj.mergeLatestPage([messages[1]!, messages[2]!]);
  assert.equal(res.reset, false);
  assert.equal(engine.getEpoch(FIXTURE_SESSION.id), epochBefore);
  assert.equal(proj.state.messages.has("msg_same_a"), true);
  assert.equal(proj.state.olderCursor, "older-still-here");
  assert.equal(proj.state.hasOlder, true);

  // A message strictly newer than the window's oldest entry disappearing IS a divergence;
  // the reset must also clear olderCursor/hasOlder.
  const reset = proj.mergeLatestPage([messages[0]!, makeUserMessage("msg_newer", 7000, "new")]);
  assert.equal(reset.reset, true);
  assert.notEqual(engine.getEpoch(FIXTURE_SESSION.id), epochBefore);
  assert.equal(proj.state.olderCursor, undefined);
  assert.equal(proj.state.hasOlder, false);
  assert.equal(proj.state.messages.has("msg_later"), false);
  assert.equal(proj.state.messages.has("msg_newer"), true);
});

test("mergeLatestPage divergence (messages disappeared) rotates epoch and rebuilds turns", () => {
  const { engine, proj } = makeProjection();
  proj.mergeLatestPage(FIXTURE_MESSAGES_ASC);
  const epochBefore = engine.getEpoch(FIXTURE_SESSION.id);
  assert.equal(engine.getTurns(FIXTURE_SESSION.id).length, 1);

  // the assistant message id changes inside the same fetched window -> disappearance
  const rewritten: OcMessage[] = [
    FIXTURE_MESSAGES_ASC[0]!,
    makeAssistantMessage("msg_replaced_assistant", 1798338710000, [{ type: "text", text: "rewritten" }]),
    makeIdleMessage("msg_replaced_idle", 1798338760502, "succeeded"),
  ];
  const res = proj.mergeLatestPage(rewritten);
  assert.equal(res.reset, true);
  assert.notEqual(engine.getEpoch(FIXTURE_SESSION.id), epochBefore);
  const turns = engine.getTurns(FIXTURE_SESSION.id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.id, `t_${rewritten[0]!.id}`);
  assert.equal(turns[0]!.seq, BASE_TURN_SEQ);
  assert.equal(turns[0]!.items.some((i) => i.id === "msg_replaced_assistant#0"), true);
});

test("streaming delta produces optimistic temp items; ended/authoritative message replaces them", () => {
  const { engine, proj } = makeProjection();
  const base: OcMessage[] = [makeUserMessage("msg_u1", 1000, "stream please")];
  proj.state.running = true;
  proj.mergeLatestPage(base);
  const turnId = `t_msg_u1`;
  assert.equal(engine.getTurn(FIXTURE_SESSION.id, turnId)?.status, "running");

  proj.applyStreamDelta("reasoning", "msg_asst_live", "thinking...");
  proj.applyStreamDelta("text", "msg_asst_live", "Hello ");
  proj.applyStreamDelta("text", "msg_asst_live", "world");
  const flushed = proj.flushStreaming(turnId);
  assert.equal(flushed.length, 2);
  let turn = engine.getTurn(FIXTURE_SESSION.id, turnId)!;
  const tempText = turn.items.find((i) => i.id === "msg_asst_live#stream-text");
  const tempReasoning = turn.items.find((i) => i.id === "msg_asst_live#stream-reasoning");
  assert.ok(tempText && tempText.type === "message");
  assert.equal(tempText.type === "message" ? (tempText.parts[0] as { text?: string }).text : "", "Hello world");
  assert.ok(tempReasoning && tempReasoning.type === "thinking");
  assert.equal(tempReasoning.seq >= 1, true);

  // stable seq across subsequent flushes
  proj.applyStreamDelta("text", "msg_asst_live", "!");
  const textSeqBefore = tempText.seq;
  proj.flushStreaming(turnId);
  turn = engine.getTurn(FIXTURE_SESSION.id, turnId)!;
  const tempText2 = turn.items.find((i) => i.id === "msg_asst_live#stream-text");
  assert.equal(tempText2?.seq, textSeqBefore);

  // authoritative message arrives via message/:id refresh
  const authoritative = makeAssistantMessage("msg_asst_live", 2000, [{ type: "text", text: "Hello world!" }]);
  proj.mergeMessage(authoritative);
  proj.clearStreaming("msg_asst_live");
  turn = engine.getTurn(FIXTURE_SESSION.id, turnId)!;
  assert.equal(turn.items.some((i) => i.id.includes("#stream-")), false);
  const textItem = turn.items.find((i) => i.id === "msg_asst_live#0");
  assert.ok(textItem && textItem.type === "message");
  assert.equal(textItem.type === "message" ? (textItem.parts[0] as { text?: string }).text : "", "Hello world!");

  // setStreamText overwrites the buffer (ended carries full text)
  const buf = proj.setStreamText("text", "msg_other", "full text");
  assert.equal(buf.text, "full text");
  assert.equal(proj.state.streaming.get("msg_other")?.text, "full text");
});

test("turn lookup helpers and createSessionProjection defaults", () => {
  const fresh = createSessionProjection("ses_x");
  assert.equal(fresh.baseSeq, BASE_TURN_SEQ);
  assert.equal(fresh.hasOlder, false);
  assert.equal(fresh.loaded, false);
  assert.equal(fresh.pending.size, 0);

  const { engine, proj } = makeProjection();
  proj.mergeLatestPage(FIXTURE_MESSAGES_ASC);
  const userMsgId = FIXTURE_MESSAGES_ASC[0]!.id;
  const turnId = `t_${userMsgId}`;
  assert.equal(proj.turnIdForUserMessage(userMsgId), turnId);
  assert.equal(proj.firstMessageIdForTurn(turnId), userMsgId);
  assert.equal(proj.firstMessageIdForTurn("t_unknown"), undefined);
  proj.state.running = true;
  proj.mergeLatestPage([...FIXTURE_MESSAGES_ASC, makeUserMessage("msg_live", 1798338900000, "live")]);
  assert.equal(proj.latestRunningTurnId(), "t_msg_live");

  proj.noteClientMessageId("msg_x", "client-x");
  assert.equal(proj.state.clientMsgIdByMsgId.get("msg_x"), "client-x");
  proj.setOlderCursor("cur-1", true);
  assert.equal(proj.state.olderCursor, "cur-1");
  assert.equal(proj.state.hasOlder, true);
  assert.equal(proj.lastMessageType(), "user");
  assert.equal(engine.hasSession(FIXTURE_SESSION.id), true);
});
