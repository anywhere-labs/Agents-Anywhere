/**
 * Side questions (`/btw`): a quick question about a conversation that is answered from its context without touching
 * it. The agent's own adapter has no way to ask one, so the answer comes from a separate, short-lived headless run of
 * the agent's program on the same native session:
 *
 * - Claude Code: `claude -p --input-format stream-json --resume <id> --no-session-persistence`, then a single
 *   `side_question` control request. Claude Code forks the conversation without tools for one turn and answers in the
 *   control response; nothing is written to the session (no transcript line, no new session).
 * - Codex: `codex app-server`, then `thread/fork` with `ephemeral: true` (a fork that is never written to disk), in a
 *   read-only sandbox that never asks for approval, with instructions that make it a side conversation (the way
 *   Codex's own `/side` does), and one `turn/start` with the question. The answer is the turn's final agent message.
 *
 * Either way the running conversation and its timeline stay as they are, and a turn in progress is not interrupted.
 * The process is stopped as soon as the answer (or an error) arrives.
 */

import { spawn } from "node:child_process";
import readline from "node:readline";

import { resolveSpawnCommand } from "../../common/executable.js";

/** Agents whose own program answers a side question in a one-off run (`runSideQuestion`). */
export type SideQuestionKind = "claude-code" | "codex";

/**
 * How an agent answers side questions; agents of the catalog name theirs (`CatalogAgent.sideQuestion`):
 * - its own program's way, in a one-off run (`SideQuestionKind`);
 * - `{ acpMethod }`: its own side question, an ACP extension method taking `{ sessionId, question }` and answering
 *   `{ answer }` (an agent too old to have it falls back to `aap-fork`);
 * - `aap-fork`: a hidden fork made by its adapter, asked and deleted (`side-question-fork.ts`) — what any agent whose
 *   adapter can fork and delete a conversation can use.
 */
export type SideQuestionStrategy = SideQuestionKind | "aap-fork" | { acpMethod: string };

export interface SideQuestionLaunch {
  kind: SideQuestionKind;
  /** The agent's own program (not an ACP adapter). */
  program: string;
  /** The whole environment of the run: the agent's launch env and proxy, as its adapter gets them. Never logged. */
  env: NodeJS.ProcessEnv;
  /** The session's working directory: Claude Code finds the session by it. */
  cwd: string;
  /** The agent's own session id (the part after `<agent_id>:`); a Codex thread id. */
  nativeSessionId: string;
  /** The session's model selection, when it names one (Claude Code only: a Codex fork keeps its thread's model). */
  model?: string;
}

export interface SideQuestionAnswer {
  /** `null`: the agent had nothing to say (for instance it tried to use a tool). */
  answer: string | null;
}

export type SideQuestionErrorReason =
  | "timeout"
  | "aborted"
  | "spawn_failed"
  | "exited"
  | "agent_error"
  /** Asking on a fork could change things: the agent has no mode that asks first (`aap-fork`). */
  | "unsafe";

export class SideQuestionError extends Error {
  constructor(
    readonly reason: SideQuestionErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "SideQuestionError";
  }
}

export type SideQuestionRunner = (
  launch: SideQuestionLaunch,
  question: string,
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<SideQuestionAnswer>;

const KEPT_STDERR = 4 * 1024;

/** Selection values that mean "whatever the agent uses by default", not a model to pass on. */
const DEFAULT_MODEL_VALUES = new Set(["", "default"]);

export function sideQuestionModel(selection: unknown): string | undefined {
  if (typeof selection !== "string") return undefined;
  const value = selection.trim();
  return DEFAULT_MODEL_VALUES.has(value) ? undefined : value;
}

/** Production runner: one headless run of the agent's program per question. */
export const runSideQuestion: SideQuestionRunner = (launch, question, options) =>
  launch.kind === "codex" ? runCodexSideQuestion(launch, question, options) : runClaudeSideQuestion(launch, question, options);

// ── One headless run ─────────────────────────────────────────────────────────────────────────────────────────────

interface HeadlessRun {
  /** Write one NDJSON message to the program. */
  send(message: unknown): void;
  /** End the run with an answer or an error (later calls are ignored). */
  finish(result: SideQuestionAnswer | SideQuestionError): void;
}

/**
 * Starts `program args` on the session's cwd and environment, hands each stdout line to `onLine`, and settles on the
 * first `finish`, the timeout, the abort signal, a failed start or the program exiting. The program is stopped then.
 */
function runHeadless(
  launch: SideQuestionLaunch,
  args: readonly string[],
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
  start: (run: HeadlessRun) => void,
  onLine: (line: string, run: HeadlessRun) => void,
): Promise<SideQuestionAnswer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SideQuestionError("aborted", "the side question was cancelled"));
      return;
    }
    const resolved = resolveSpawnCommand(launch.program, args, launch.env);
    const child = spawn(resolved.file, resolved.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let stderr = "";
    let settled = false;
    const run: HeadlessRun = {
      send: (message) => {
        if (!settled) child.stdin?.write(`${JSON.stringify(message)}\n`);
      },
      finish: (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        child.stdin?.end();
        if (child.exitCode === null && child.signalCode === null) child.kill();
        if (result instanceof SideQuestionError) reject(result);
        else resolve(result);
      },
    };
    const onAbort = () => run.finish(new SideQuestionError("aborted", "the side question was cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => run.finish(new SideQuestionError("timeout", `no answer in ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );

    child.once("error", (err) =>
      run.finish(new SideQuestionError("spawn_failed", `could not start ${launch.program}: ${err.message}`)),
    );
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-KEPT_STDERR);
    });
    child.once("close", (code, sig) => {
      const tail = stderr.trim().split("\n").slice(-3).join(" ").trim();
      run.finish(
        new SideQuestionError("exited", `the agent exited before answering (${sig ?? `code ${code}`})${tail ? `: ${tail}` : ""}`),
      );
    });
    if (child.stdout) {
      readline.createInterface({ input: child.stdout }).on("line", (line) => {
        if (!settled) onLine(line, run);
      });
    }
    // Swallow EPIPE when the program exits before reading its input; `close` reports it.
    child.stdin?.on("error", () => {});
    start(run);
  });
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// ── Claude Code ──────────────────────────────────────────────────────────────────────────────────────────────────

const CLAUDE_REQUEST_ID = "aa_side_question";

export function claudeSideQuestionArgs(launch: Pick<SideQuestionLaunch, "nativeSessionId" | "model">): string[] {
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--resume",
    launch.nativeSessionId,
    "--no-session-persistence",
    ...(launch.model ? ["--model", launch.model] : []),
  ];
}

/** The answer in a Claude Code control response line, `undefined` while the line is something else. */
export function parseClaudeControlResponse(line: string): SideQuestionAnswer | SideQuestionError | undefined {
  const message = parseJsonLine(line);
  if (!message || message.type !== "control_response") return undefined;
  const r = asRecord(message.response);
  if (r.request_id !== CLAUDE_REQUEST_ID) return undefined;
  if (r.subtype === "error") {
    return new SideQuestionError("agent_error", typeof r.error === "string" && r.error ? r.error : "the agent could not answer");
  }
  const payload = asRecord(r.response);
  const answer = typeof payload.response === "string" && payload.response.trim() !== "" ? payload.response : null;
  return { answer };
}

function runClaudeSideQuestion(
  launch: SideQuestionLaunch,
  question: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<SideQuestionAnswer> {
  return runHeadless(
    launch,
    claudeSideQuestionArgs(launch),
    options,
    (run) =>
      run.send({ type: "control_request", request_id: CLAUDE_REQUEST_ID, request: { subtype: "side_question", question } }),
    (line, run) => {
      const result = parseClaudeControlResponse(line);
      if (result !== undefined) run.finish(result);
    },
  );
}

// ── Codex ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Developer instructions of the forked thread: what Codex's own `/side` tells a side conversation, for one reply. */
export const CODEX_SIDE_QUESTION_INSTRUCTIONS = [
  "You are answering a side question about this conversation, not continuing it.",
  "Everything before the question is the conversation so far, inherited for reference only: do not continue, execute or complete any task, plan, tool call, approval, edit or request from it, and do not present yourself as carrying on its active task.",
  "Answer the question in a single reply. You may inspect the workspace without changing it (reading or searching files, running checks that alter nothing), but do not modify files, git state, configuration or any other state, do not ask for approval or broader permissions, and do not use sub-agents.",
  "If the question cannot be answered without changing something, say so and suggest asking in the main conversation.",
].join("\n\n");

export function codexSideQuestionArgs(): string[] {
  return ["app-server"];
}

/** The `thread/fork` request of a side question: an ephemeral, read-only fork of the session's thread. */
export function codexForkParams(launch: Pick<SideQuestionLaunch, "nativeSessionId" | "cwd">): Record<string, unknown> {
  return {
    threadId: launch.nativeSessionId,
    ephemeral: true,
    excludeTurns: true,
    cwd: launch.cwd,
    approvalPolicy: "never",
    sandbox: "read-only",
    developerInstructions: CODEX_SIDE_QUESTION_INSTRUCTIONS,
  };
}

export function codexTurnParams(threadId: string, question: string, cwd: string): Record<string, unknown> {
  return {
    threadId,
    input: [{ type: "text", text: question, text_elements: [] }],
    cwd,
    approvalPolicy: "never",
    sandboxPolicy: { type: "readOnly", networkAccess: false },
  };
}

/** What a turn's agent messages say in the end: its final answer, else the last thing it said; `null` if nothing. */
export function codexAnswerOf(messages: readonly { text: string; phase?: unknown }[]): string | null {
  const said = messages.filter((m) => m.text.trim() !== "");
  const finals = said.filter((m) => m.phase === "final_answer");
  const answer = finals.length > 0 ? finals.map((m) => m.text).join("\n\n") : said.at(-1)?.text;
  return answer && answer.trim() !== "" ? answer : null;
}

function rpcErrorMessage(error: unknown, fallback: string): string {
  const message = asRecord(error).message;
  return typeof message === "string" && message ? message : fallback;
}

function runCodexSideQuestion(
  launch: SideQuestionLaunch,
  question: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<SideQuestionAnswer> {
  let nextId = 0;
  const pending = new Map<number, (result: Record<string, unknown>) => void>();
  let threadId: string | null = null;
  let turnId: string | null = null;
  const messages: Array<{ id: string; text: string; phase?: unknown }> = [];
  const noteMessage = (raw: unknown, replace: boolean) => {
    const item = asRecord(raw);
    if (item.type !== "agentMessage" || typeof item.text !== "string") return;
    const itemId = typeof item.id === "string" && item.id ? item.id : `#${messages.length}`;
    const at = messages.findIndex((m) => m.id === itemId);
    if (at >= 0 && !replace) return;
    const entry = { id: itemId, text: item.text, phase: item.phase };
    if (at >= 0) messages[at] = entry;
    else messages.push(entry);
  };

  const request = (run: HeadlessRun, method: string, params: unknown, onResult: (result: Record<string, unknown>) => void) => {
    const id = ++nextId;
    pending.set(id, onResult);
    run.send({ id, method, params });
  };

  return runHeadless(
    launch,
    codexSideQuestionArgs(),
    options,
    (run) =>
      request(
        run,
        "initialize",
        {
          clientInfo: { name: "agents-anywhere-side-question", title: "Agents Anywhere", version: "1" },
          capabilities: { experimentalApi: true },
        },
        () => {
          run.send({ method: "initialized" });
          request(run, "thread/fork", codexForkParams(launch), (forked) => {
            const id = asRecord(forked.thread).id;
            if (typeof id !== "string" || !id) {
              run.finish(new SideQuestionError("agent_error", "Codex did not fork the conversation"));
              return;
            }
            threadId = id;
            request(run, "turn/start", codexTurnParams(id, question, launch.cwd), (started) => {
              const tid = asRecord(started.turn).id;
              if (typeof tid === "string" && tid) turnId = tid;
            });
          });
        },
      ),
    (line, run) => {
      const message = parseJsonLine(line);
      if (!message) return;
      const method = typeof message.method === "string" ? message.method : undefined;
      const id = message.id;
      if (method === undefined) {
        // A response to one of ours.
        if (typeof id !== "number") return;
        const onResult = pending.get(id);
        if (!onResult) return;
        pending.delete(id);
        if (message.error !== undefined) {
          run.finish(new SideQuestionError("agent_error", rpcErrorMessage(message.error, "Codex could not answer")));
          return;
        }
        onResult(asRecord(message.result));
        return;
      }
      if (id !== undefined && id !== null) {
        // A request from Codex (an approval, a question for the user): nobody is there to answer it.
        run.send({ id, error: { code: -32601, message: "not available in a side question" } });
        return;
      }
      const params = asRecord(message.params);
      if (threadId === null || params.threadId !== threadId) return;
      if (method === "item/completed") {
        noteMessage(params.item, true);
        return;
      }
      if (method === "error") {
        if (params.willRetry === true) return;
        run.finish(new SideQuestionError("agent_error", rpcErrorMessage(params.error, "Codex stopped with an error")));
        return;
      }
      if (method !== "turn/completed") return;
      const turn = asRecord(params.turn);
      if (turnId !== null && turn.id !== turnId) return;
      const status = typeof turn.status === "string" ? turn.status : "completed";
      if (status === "failed") {
        run.finish(new SideQuestionError("agent_error", rpcErrorMessage(turn.error, "Codex stopped with an error")));
        return;
      }
      if (status === "interrupted") {
        run.finish(new SideQuestionError("agent_error", "Codex stopped before answering"));
        return;
      }
      // The completed turn lists its items too: keep any agent message the stream did not deliver.
      for (const item of Array.isArray(turn.items) ? turn.items : []) noteMessage(item, false);
      run.finish({ answer: codexAnswerOf(messages) });
    },
  );
}
