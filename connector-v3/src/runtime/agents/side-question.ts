/**
 * Side questions (`/btw`): a quick question about a conversation that is answered from its context without touching
 * it. The agent's own process (an ACP adapter) has no way to ask one, so the answer comes from a separate, short-lived
 * headless run of the agent's program on the same native session:
 *
 * - Claude Code: `claude -p --input-format stream-json --resume <id> --no-session-persistence`, then a single
 *   `side_question` control request. Claude Code forks the conversation without tools for one turn and answers in the
 *   control response; nothing is written to the session (no transcript line, no new session), so the running
 *   conversation and its timeline stay as they are, and a turn in progress is not interrupted.
 *
 * The process is stopped as soon as the answer (or an error) arrives.
 */

import { spawn } from "node:child_process";
import readline from "node:readline";

import { inheritedEnv } from "../../common/child-env.js";

/** How an agent answers side questions; agents of the catalog name theirs (`CatalogAgent.sideQuestion`). */
export type SideQuestionKind = "claude-code";

export interface SideQuestionLaunch {
  kind: SideQuestionKind;
  /** The agent's own program (not its ACP adapter). */
  program: string;
  /** Overlay on the connector's environment (the agent's launch env, CC Switch provider included). Never logged. */
  env: Record<string, string>;
  /** The session's working directory: Claude Code finds the session by it. */
  cwd: string;
  /** The agent's own session id (the part after `<agent_id>:`). */
  nativeSessionId: string;
  /** The session's model selection, when it names one. */
  model?: string;
}

export interface SideQuestionAnswer {
  /** `null`: the agent had nothing to say (for instance it tried to use a tool). */
  answer: string | null;
}

export type SideQuestionErrorReason = "timeout" | "aborted" | "spawn_failed" | "exited" | "agent_error";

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

const REQUEST_ID = "aa_side_question";
const KEPT_STDERR = 4 * 1024;

/** Selection values that mean "whatever the agent uses by default", not a model to pass on. */
const DEFAULT_MODEL_VALUES = new Set(["", "default"]);

export function sideQuestionModel(selection: unknown): string | undefined {
  if (typeof selection !== "string") return undefined;
  const value = selection.trim();
  return DEFAULT_MODEL_VALUES.has(value) ? undefined : value;
}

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
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== "control_response") return undefined;
  const response = (message as { response?: unknown }).response;
  if (!response || typeof response !== "object") return undefined;
  const r = response as { subtype?: unknown; request_id?: unknown; response?: unknown; error?: unknown };
  if (r.request_id !== REQUEST_ID) return undefined;
  if (r.subtype === "error") {
    return new SideQuestionError("agent_error", typeof r.error === "string" && r.error ? r.error : "the agent could not answer");
  }
  const payload = r.response && typeof r.response === "object" ? (r.response as { response?: unknown }) : {};
  const answer = typeof payload.response === "string" && payload.response.trim() !== "" ? payload.response : null;
  return { answer };
}

/** Production runner: one headless run of the agent's program per question. */
export const runSideQuestion: SideQuestionRunner = (launch, question, { timeoutMs, signal }) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SideQuestionError("aborted", "the side question was cancelled"));
      return;
    }
    const child = spawn(launch.program, claudeSideQuestionArgs(launch), {
      cwd: launch.cwd,
      env: { ...inheritedEnv(), ...launch.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    let settled = false;
    const finish = (result: SideQuestionAnswer | SideQuestionError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.stdin?.end();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (result instanceof SideQuestionError) reject(result);
      else resolve(result);
    };
    const onAbort = () => finish(new SideQuestionError("aborted", "the side question was cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => finish(new SideQuestionError("timeout", `no answer in ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );

    child.once("error", (err) => finish(new SideQuestionError("spawn_failed", `could not start ${launch.program}: ${err.message}`)));
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-KEPT_STDERR);
    });
    child.once("close", (code, sig) => {
      const tail = stderr.trim().split("\n").slice(-3).join(" ").trim();
      finish(new SideQuestionError("exited", `the agent exited before answering (${sig ?? `code ${code}`})${tail ? `: ${tail}` : ""}`));
    });
    if (child.stdout) {
      readline.createInterface({ input: child.stdout }).on("line", (line) => {
        const result = parseClaudeControlResponse(line);
        if (result !== undefined) finish(result);
      });
    }
    // Swallow EPIPE when the program exits before reading its input; `close` reports it.
    child.stdin?.on("error", () => {});
    child.stdin?.write(
      `${JSON.stringify({ type: "control_request", request_id: REQUEST_ID, request: { subtype: "side_question", question } })}\n`,
    );
  });
