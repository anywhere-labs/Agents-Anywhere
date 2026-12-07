import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  SideQuestionError,
  claudeSideQuestionArgs,
  parseClaudeControlResponse,
  runSideQuestion,
  sideQuestionModel,
  type SideQuestionLaunch,
} from "../src/runtime/agents/side-question.js";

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
  return { kind: "claude-code", program, cwd, nativeSessionId: "sess-123", env: { FAKE_MODE: mode, FAKE_SECRET: "from-launch-env" }, ...extra };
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
