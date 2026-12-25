import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { Interaction, Selection, Turn } from "@anywhere-labs/aap";

import {
  CODEX_SIDE_QUESTION_INSTRUCTIONS,
  SideQuestionError,
  claudeSideQuestionArgs,
  codexAnswerOf,
  codexForkParams,
  codexTurnParams,
  parseClaudeControlResponse,
  runSideQuestion,
  sideQuestionModel,
  type SideQuestionLaunch,
} from "../src/runtime/agents/side-question.js";
import { acpSideQuestionAnswer, answerOfTurn, forkSideQuestionPrompt, rejectActionOf, restrictiveMode } from "../src/runtime/agents/side-question-fork.js";

/**
 * A stand-in for `claude -p --input-format stream-json`: prints some stream-json noise, reads one control request and
 * answers it the way Claude Code does. `FAKE_MODE` picks the behaviour.
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
import readline from "node:readline";
const mode = process.env.FAKE_MODE ?? "answer";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "hook_started" });
process.stdout.write("not json at all\\n");
if (mode === "exit") { process.stderr.write("No conversation found with session ID\\n"); process.exit(1); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (mode === "hang") return;
  out({ type: "system", subtype: "control_request_progress" });
  out({ type: "control_response", response: { subtype: "success", request_id: "someone_else", response: { response: "wrong" } } });
  if (mode === "error") {
    out({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: "side question failed" } });
    return;
  }
  const answer = mode === "empty" ? "   " : JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env.FAKE_SECRET ?? null, request: msg.request });
  out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { response: answer, synthetic: false } } });
});
setInterval(() => {}, 1000);
`;

function fakeClaude(t: test.TestContext): { program: string; cwd: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-side-question-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const program = path.join(dir, "claude.mjs");
  writeFileSync(program, FAKE_CLAUDE);
  chmodSync(program, 0o755);
  return { program, cwd: realpathSync(dir) };
}

function launchOf(program: string, cwd: string, mode: string, extra: Partial<SideQuestionLaunch> = {}): SideQuestionLaunch {
  return {
    kind: "claude-code",
    program,
    cwd,
    nativeSessionId: "sess-123",
    env: { ...process.env, FAKE_MODE: mode, FAKE_SECRET: "from-launch-env" },
    ...extra,
  };
}

const unix = process.platform !== "win32";

test("side question: args resume the native session without saving anything; the session's model goes along", () => {
  assert.deepEqual(claudeSideQuestionArgs({ nativeSessionId: "abc" }), [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--resume",
    "abc",
    "--no-session-persistence",
  ]);
  assert.deepEqual(claudeSideQuestionArgs({ nativeSessionId: "abc", model: "opus" }).slice(-2), ["--model", "opus"]);
  assert.equal(sideQuestionModel("opus[1m]"), "opus[1m]");
  assert.equal(sideQuestionModel("default"), undefined);
  assert.equal(sideQuestionModel(""), undefined);
  assert.equal(sideQuestionModel(null), undefined);
  assert.equal(sideQuestionModel({ id: "x" }), undefined);
});

test("side question: only our control response counts", () => {
  assert.equal(parseClaudeControlResponse("garbage"), undefined);
  assert.equal(parseClaudeControlResponse(JSON.stringify({ type: "assistant" })), undefined);
  assert.equal(
    parseClaudeControlResponse(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "other", response: { response: "x" } } })),
    undefined,
  );
  assert.deepEqual(
    parseClaudeControlResponse(
      JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "aa_side_question", response: { response: "hi", synthetic: false } } }),
    ),
    { answer: "hi" },
  );
  assert.deepEqual(
    parseClaudeControlResponse(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "aa_side_question", response: { response: null } } })),
    { answer: null },
  );
  const err = parseClaudeControlResponse(
    JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: "aa_side_question", error: "boom" } }),
  );
  assert.ok(err instanceof SideQuestionError);
  assert.equal(err.reason, "agent_error");
  assert.equal(err.message, "boom");
});

test("side question: one headless run answers from the session's cwd with the launch env", { skip: !unix, timeout: 20_000 }, async (t) => {
  const { program, cwd } = fakeClaude(t);
  const { answer } = await runSideQuestion(launchOf(program, cwd, "answer", { model: "sonnet" }), "what is the code word?", { timeoutMs: 10_000 });
  const seen = JSON.parse(answer!) as { argv: string[]; cwd: string; env: string | null; request: Record<string, unknown> };
  assert.deepEqual(seen.argv, claudeSideQuestionArgs({ nativeSessionId: "sess-123", model: "sonnet" }));
  assert.equal(realpathSync(seen.cwd), cwd);
  assert.equal(seen.env, "from-launch-env");
  assert.deepEqual(seen.request, { subtype: "side_question", question: "what is the code word?" });

  assert.deepEqual(await runSideQuestion(launchOf(program, cwd, "empty"), "q", { timeoutMs: 10_000 }), { answer: null });
});

test("side question: errors, early exits, timeouts and cancellation end the run", { skip: !unix, timeout: 30_000 }, async (t) => {
  const { program, cwd } = fakeClaude(t);
  const reasonOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      assert.ok(err instanceof SideQuestionError, String(err));
      return err;
    }
    assert.fail("expected a SideQuestionError");
  };

  const agentError = await reasonOf(runSideQuestion(launchOf(program, cwd, "error"), "q", { timeoutMs: 10_000 }));
  assert.equal(agentError.reason, "agent_error");
  assert.equal(agentError.message, "side question failed");

  const exited = await reasonOf(runSideQuestion(launchOf(program, cwd, "exit"), "q", { timeoutMs: 10_000 }));
  assert.equal(exited.reason, "exited");
  assert.match(exited.message, /No conversation found/);

  const started = Date.now();
  const timeout = await reasonOf(runSideQuestion(launchOf(program, cwd, "hang"), "q", { timeoutMs: 400 }));
  assert.equal(timeout.reason, "timeout");
  assert.ok(Date.now() - started < 5_000);

  const controller = new AbortController();
  const pending = runSideQuestion(launchOf(program, cwd, "hang"), "q", { timeoutMs: 10_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  assert.equal((await reasonOf(pending)).reason, "aborted");

  const missing = await reasonOf(runSideQuestion(launchOf(path.join(cwd, "no-such-claude"), cwd, "answer"), "q", { timeoutMs: 10_000 }));
  assert.equal(missing.reason, "spawn_failed");
});

/**
 * A stand-in for `codex app-server`: answers `initialize`, an ephemeral `thread/fork` and `turn/start` the way Codex
 * 0.179 does, streams notifications for the fork (and some for another thread), and ends the turn. `FAKE_MODE` picks
 * the behaviour; the final answer echoes what it was asked.
 */
const FAKE_CODEX = `#!/usr/bin/env node
import readline from "node:readline";
const mode = process.env.FAKE_MODE ?? "answer";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const seen = { argv: process.argv.slice(2), cwd: process.cwd(), env: process.env.FAKE_SECRET ?? null, calls: [] };
out({ method: "remoteControl/status/changed", params: { status: "disabled" } });
if (mode === "exit") { process.stderr.write("codex: failed to load config\\n"); process.exit(3); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 99) { seen.reply = msg; return; }
  seen.calls.push({ method: msg.method, params: msg.params });
  if (msg.method === "initialize") return out({ id: msg.id, result: { userAgent: "fake", codexHome: "/tmp" } });
  if (msg.method === "initialized") return;
  if (msg.method === "thread/fork") {
    if (mode === "fork_error") return out({ id: msg.id, error: { code: -32600, message: "no rollout found for thread id " + msg.params.threadId } });
    out({ id: msg.id, result: { thread: { id: "fork-1", ephemeral: msg.params.ephemeral, forkedFromId: msg.params.threadId, turns: [] }, model: "gpt-x" } });
    return out({ method: "thread/started", params: { thread: { id: "fork-1" } } });
  }
  if (msg.method === "turn/start") {
    out({ id: msg.id, result: { turn: { id: "turn-1", status: "inProgress", items: [] } } });
    if (mode === "hang") return;
    out({ id: 99, method: "item/commandExecution/requestApproval", params: { threadId: "fork-1", turnId: "turn-1" } });
    out({ method: "item/completed", params: { threadId: "other", turnId: "x", item: { type: "agentMessage", id: "o", text: "wrong thread", phase: "final_answer" } } });
    out({ method: "turn/started", params: { threadId: "fork-1", turn: { id: "turn-1" } } });
    if (mode === "failed") {
      out({ method: "error", params: { threadId: "fork-1", turnId: "turn-1", willRetry: true, error: { message: "retrying" } } });
      return out({ method: "turn/completed", params: { threadId: "fork-1", turn: { id: "turn-1", status: "failed", error: { message: "model overloaded" }, items: [] } } });
    }
    if (mode === "empty") return out({ method: "turn/completed", params: { threadId: "fork-1", turn: { id: "turn-1", status: "completed", items: [] } } });
    out({ method: "item/agentMessage/delta", params: { threadId: "fork-1", turnId: "turn-1", itemId: "m1", delta: "Let me look." } });
    out({ method: "item/completed", params: { threadId: "fork-1", turnId: "turn-1", item: { type: "agentMessage", id: "m1", text: "Let me look.", phase: "commentary" } } });
    setTimeout(() => {
      const answer = JSON.stringify(seen);
      out({ method: "item/completed", params: { threadId: "fork-1", turnId: "turn-1", item: { type: "agentMessage", id: "m2", text: answer, phase: "final_answer" } } });
      out({ method: "turn/completed", params: { threadId: "fork-1", turn: { id: "turn-1", status: "completed", items: [] } } });
    }, 50);
  }
});
setInterval(() => {}, 1000);
`;

function fakeCodex(t: test.TestContext): { program: string; cwd: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-side-question-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const program = path.join(dir, "codex.mjs");
  writeFileSync(program, FAKE_CODEX);
  chmodSync(program, 0o755);
  return { program, cwd: realpathSync(dir) };
}

function codexLaunchOf(program: string, cwd: string, mode: string): SideQuestionLaunch {
  return { ...launchOf(program, cwd, mode), kind: "codex", nativeSessionId: "thread-abc", model: "ignored" };
}

test("side question (Codex): an ephemeral, read-only fork of the thread answers in one turn", () => {
  const fork = codexForkParams({ nativeSessionId: "thread-abc", cwd: "/work" });
  assert.equal(fork.threadId, "thread-abc");
  assert.equal(fork.ephemeral, true, "never written to disk");
  assert.equal(fork.sandbox, "read-only");
  assert.equal(fork.approvalPolicy, "never");
  assert.equal(fork.developerInstructions, CODEX_SIDE_QUESTION_INSTRUCTIONS);
  assert.equal("model" in fork, false, "the fork keeps its thread's model");
  const turn = codexTurnParams("fork-1", "why?", "/work");
  assert.deepEqual(turn.input, [{ type: "text", text: "why?", text_elements: [] }]);
  assert.deepEqual(turn.sandboxPolicy, { type: "readOnly", networkAccess: false });
  assert.equal(turn.approvalPolicy, "never");

  assert.equal(codexAnswerOf([]), null);
  assert.equal(codexAnswerOf([{ text: "  " }]), null);
  assert.equal(codexAnswerOf([{ text: "looking", phase: "commentary" }, { text: "42", phase: "final_answer" }]), "42");
  assert.equal(codexAnswerOf([{ text: "first" }, { text: "last" }]), "last", "no final answer: the last thing said");
});

test("side question (Codex): one app-server run answers from the session's cwd with the launch env", { skip: !unix, timeout: 20_000 }, async (t) => {
  const { program, cwd } = fakeCodex(t);
  const { answer } = await runSideQuestion(codexLaunchOf(program, cwd, "answer"), "what is the code word?", { timeoutMs: 10_000 });
  const seen = JSON.parse(answer!) as {
    argv: string[];
    cwd: string;
    env: string | null;
    calls: Array<{ method: string; params: Record<string, unknown> }>;
    reply?: { id: number; error?: unknown };
  };
  assert.deepEqual(seen.argv, ["app-server"]);
  assert.equal(realpathSync(seen.cwd), cwd);
  assert.equal(seen.env, "from-launch-env");
  assert.deepEqual(
    seen.calls.map((c) => c.method),
    ["initialize", "initialized", "thread/fork", "turn/start"],
  );
  assert.deepEqual(seen.calls[2]!.params, codexForkParams({ nativeSessionId: "thread-abc", cwd }));
  assert.deepEqual(seen.calls[3]!.params, codexTurnParams("fork-1", "what is the code word?", cwd));
  assert.ok(seen.reply?.error, "an approval request is refused, not left hanging");

  assert.deepEqual(await runSideQuestion(codexLaunchOf(program, cwd, "empty"), "q", { timeoutMs: 10_000 }), { answer: null });
});

test("side question (Codex): failures, early exits, timeouts and cancellation end the run", { skip: !unix, timeout: 30_000 }, async (t) => {
  const { program, cwd } = fakeCodex(t);
  const reasonOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      assert.ok(err instanceof SideQuestionError, String(err));
      return err;
    }
    assert.fail("expected a SideQuestionError");
  };

  const failed = await reasonOf(runSideQuestion(codexLaunchOf(program, cwd, "failed"), "q", { timeoutMs: 10_000 }));
  assert.equal(failed.reason, "agent_error");
  assert.equal(failed.message, "model overloaded", "a retried error is not the end");

  const forkError = await reasonOf(runSideQuestion(codexLaunchOf(program, cwd, "fork_error"), "q", { timeoutMs: 10_000 }));
  assert.equal(forkError.reason, "agent_error");
  assert.match(forkError.message, /no rollout found for thread id thread-abc/);

  const exited = await reasonOf(runSideQuestion(codexLaunchOf(program, cwd, "exit"), "q", { timeoutMs: 10_000 }));
  assert.equal(exited.reason, "exited");
  assert.match(exited.message, /failed to load config/);

  const timeout = await reasonOf(runSideQuestion(codexLaunchOf(program, cwd, "hang"), "q", { timeoutMs: 400 }));
  assert.equal(timeout.reason, "timeout");

  const controller = new AbortController();
  const pending = runSideQuestion(codexLaunchOf(program, cwd, "hang"), "q", { timeoutMs: 10_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  assert.equal((await reasonOf(pending)).reason, "aborted");
});

// ── aap-fork: the generic way, on a hidden fork ────────────────────────────────────────────────────────────────

test("aap-fork: the fork goes to the most restrictive mode it offers, and is refused when none asks first", () => {
  const mode = (value: string, options: string[]) =>
    [{ id: "mode", kind: "single", role: "mode", label: "Mode", value, options: options.map((v) => ({ value: v, label: v })) }] as unknown as Selection[];
  assert.deepEqual(restrictiveMode(undefined), { values: null });
  assert.deepEqual(restrictiveMode([]), { values: null });
  assert.deepEqual(restrictiveMode(mode("full-access", ["ask", "full-access", "plan", "readonly"])), { values: { mode: "readonly" } });
  assert.deepEqual(restrictiveMode(mode("bypassPermissions", ["default", "acceptEdits", "auto", "bypassPermissions", "plan"])), { values: { mode: "plan" } });
  assert.deepEqual(restrictiveMode(mode("turbo", ["default", "auto", "request-review", "turbo"])), { values: { mode: "default" } });
  assert.deepEqual(restrictiveMode(mode("plan", ["default", "plan"])), { values: null }, "already there");
  const pi = [{ ...mode("full-access", ["full-access", "ask", "ask_all", "plan", "readonly"])[0], role: "permission" }] as unknown as Selection[];
  assert.deepEqual(restrictiveMode(pi), { values: { mode: "readonly" } }, "a permission selection counts as a mode");
  const refused = restrictiveMode(mode("auto", ["auto", "yolo"]));
  assert.ok("refuse" in refused && refused.refuse.includes("auto, yolo"));
});

test("aap-fork: interactions are turned down by their reject button, never one that allows", () => {
  const interaction = (actions: Array<[string, string]>) =>
    ({ id: "i1", kind: "permission", blocking: true, actions: actions.map(([id, label]) => ({ kind: "button", id, label })) }) as unknown as Interaction;
  assert.equal(rejectActionOf(interaction([["allow_once", "Allow once"], ["deny", "Deny"]])), "deny");
  assert.equal(rejectActionOf(interaction([["opt_1", "Yes, proceed"], ["opt_2", "No, and tell Claude what to do"]])), "opt_2");
  assert.equal(rejectActionOf(interaction([["reject_once", "Reject"], ["allow_always", "Always allow"]])), "reject_once");
  assert.equal(rejectActionOf(interaction([["a", "Allow"], ["b", "Always allow"]])), null);
  assert.equal(rejectActionOf(interaction([["cancel", "Cancel and allow later"]])), null, "reads as allowing too");
});

test("aap-fork: the answer is what the turn says after its last tool call", () => {
  let seq = 0;
  const msg = (text: string, role = "assistant") => ({ id: `m${++seq}`, seq, type: "message", role, parts: [{ type: "text", text }] });
  const tool = () => ({ id: `t${++seq}`, seq, type: "tool" });
  const turn = (...items: unknown[]) => ({ items }) as unknown as Turn;
  assert.equal(answerOfTurn(turn()), null);
  assert.equal(answerOfTurn(turn(msg("Let me look."), tool(), msg("It is 42."), msg("Hope that helps."))), "It is 42.\n\nHope that helps.");
  assert.equal(answerOfTurn(turn(msg("Only answer"))), "Only answer");
  assert.equal(answerOfTurn(turn(msg("Before"), tool())), "Before", "nothing after the tool: its last message");
  assert.match(forkSideQuestionPrompt("why?"), /^\[Side question\][\s\S]*Question: why\?$/);
});

test("ACP method: the answer of an agent's own side question, or nothing to say", () => {
  assert.equal(acpSideQuestionAnswer({ answer: "PEAR-4" }), "PEAR-4");
  assert.equal(acpSideQuestionAnswer({ sessionId: "s1", answer: "PEAR-4" }), "PEAR-4", "Qwen echoes the session");
  assert.equal(acpSideQuestionAnswer({ sessionId: "s1", answer: null }), null);
  assert.equal(acpSideQuestionAnswer({ answer: "  " }), null);
  for (const odd of [undefined, null, {}, { answer: 42 }, "PEAR-4"]) {
    assert.throws(() => acpSideQuestionAnswer(odd), (err: unknown) => err instanceof SideQuestionError && err.reason === "agent_error");
  }
});
