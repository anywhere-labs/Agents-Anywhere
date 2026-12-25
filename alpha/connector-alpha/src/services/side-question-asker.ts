/**
 * Behind `aa.v3.Agents/side_question` (`/btw`): picks how an agent answers a side question about one of its sessions
 * (a one-off run of its own program, its own ACP method, or a hidden fork), asks, and turns failures into errors
 * callers can act on.
 */

import { MeshCallError, z } from "meshcall";
import { AapError } from "@anywhere-labs/aap";
import { JsonRpcRemoteError } from "@anywhere-labs/aap-adapter-acp";

import { inheritedEnv } from "../common/child-env.js";
import { DEFAULT_PROXY_CONFIG, applyAgentProxyEnv, type DetectedSystemProxy } from "../common/network-proxy.js";
import { findCatalogAgent, type AgentLaunchSpec, type CatalogAgent } from "../runtime/agents/agent-catalog.js";
import type { MultiAgentAapHub } from "../runtime/agents/multi-agent-aap-hub.js";
import { acpSideQuestionAnswer, answerOnFork } from "../runtime/agents/side-question-fork.js";
import {
  SideQuestionError,
  runSideQuestion,
  sideQuestionModel,
  type SideQuestionRunner,
  type SideQuestionStrategy,
} from "../runtime/agents/side-question.js";
import type { StateDb } from "../storage/state-db.js";

export const SIDE_QUESTION_MAX_CHARS = 8_000;
/** Below the 120s callers are told to wait, so the caller hears why instead of a bare deadline. */
const SIDE_QUESTION_TIMEOUT_MS = 110_000;

export const SideQuestionResponseSchema = z
  .object({
    session_id: z.string(),
    /** `null`: the agent had nothing to say (for instance it tried to use a tool instead of answering). */
    answer: z.string().nullable(),
  })
  .meta({ id: "SideQuestionResponse" });

export interface SideQuestionAskerDeps {
  hub: MultiAgentAapHub;
  stateDb: StateDb;
  catalog: readonly CatalogAgent[];
  detectSystemProxy: () => Promise<DetectedSystemProxy>;
  /** The service's mapping for errors that are not a side question's own. */
  toMeshError: (err: unknown) => MeshCallError;
  /** Answers side questions (default: a one-off headless run of the agent's own program). */
  runner?: SideQuestionRunner;
  /** Asks on a hidden fork (`aap-fork` agents); tests replace it. */
  forkRunner?: typeof answerOnFork;
  timeoutMs?: number;
}

const JSON_RPC_METHOD_NOT_FOUND = -32601;

export class SideQuestionAsker {
  private readonly runner: SideQuestionRunner;
  private readonly forkRunner: typeof answerOnFork;
  private readonly timeoutMs: number;

  constructor(private readonly deps: SideQuestionAskerDeps) {
    this.runner = deps.runner ?? runSideQuestion;
    this.forkRunner = deps.forkRunner ?? answerOnFork;
    this.timeoutMs = deps.timeoutMs ?? SIDE_QUESTION_TIMEOUT_MS;
  }

  /** Builtin agents whose catalog entry says how; custom agents never (their program is unknown). */
  kindOf(agentId: string): SideQuestionStrategy | undefined {
    if (this.deps.stateDb.getCustomAgent(agentId)) return undefined;
    return findCatalogAgent(this.deps.catalog, agentId)?.sideQuestion;
  }

  async ask(session_id: string, question: string, signal?: AbortSignal): Promise<{ session_id: string; answer: string | null }> {
    const text = question.trim();
    if (text === "") {
      throw new MeshCallError("invalid_argument", "question is empty", { retryable: false, details: { reason: "question_empty" } });
    };
    let agentId: string;
    try {
      ({ agentId } = this.deps.hub.parseSessionId(session_id));
    } catch (err) {
      throw this.deps.toMeshError(err);
    }
    const kind = this.kindOf(agentId);
    if (kind === undefined) {
      throw new MeshCallError("failed_precondition", `${this.deps.hub.agentName(agentId)} does not take side questions`, {
        retryable: false,
        details: { reason: "side_question_unsupported", agent_id: agentId },
      });
    }
    const meta = this.deps.stateDb.getSessionMeta(session_id);
    if (!meta || !this.deps.hub.isEnabled(agentId)) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, { retryable: false, details: { reason: "session_not_found" } });
    }
    if (typeof kind === "object") {
      const answer = await this.acpSideQuestion(session_id, kind.acpMethod, text, signal).catch((err: unknown) => {
        throw sideQuestionMeshError(err, this.deps.toMeshError, this.deps.hub.agentName(agentId));
      });
      return { session_id, answer };
    }
    if (kind === "aap-fork") {
      const answer = await this.forkSideQuestion(session_id, text, signal).catch((err: unknown) => {
        throw sideQuestionMeshError(err, this.deps.toMeshError, this.deps.hub.agentName(agentId));
      });
      return { session_id, answer };
    }
    const resolved = await this.deps.hub.resolveSpec(agentId);
    if (!resolved.ok) {
      throw new MeshCallError("failed_precondition", resolved.error, { retryable: false, details: { reason: "agent_unavailable", agent_id: agentId } });
    }
    const program = await this.sideQuestionProgram(agentId, resolved.spec);
    if (!program) {
      throw new MeshCallError("failed_precondition", `${this.deps.hub.agentName(agentId)} is not installed on this device`, {
        retryable: false,
        details: { reason: "agent_not_installed", agent_id: agentId },
      });
    }
    // A Codex fork keeps its thread's model; Claude Code takes the session's.
    const model = kind === "claude-code" ? sideQuestionModel(meta.selections["model"]) : undefined;
    const env = await this.sideQuestionEnv(resolved.spec);
    try {
      const { answer } = await this.runner(
        { kind, program, env, cwd: meta.cwd, nativeSessionId: this.deps.hub.currentNativeSessionId(meta), ...(model ? { model } : {}) },
        text,
        { timeoutMs: this.timeoutMs, ...(signal ? { signal } : {}) },
      );
      return { session_id, answer };
    } catch (err) {
      throw sideQuestionMeshError(err, this.deps.toMeshError, this.deps.hub.agentName(agentId));
    }
  }

  /**
   * `{ acpMethod }`: the agent's own side question over ACP. An agent too old to have the method is asked on a hidden
   * fork instead.
   */
  private async acpSideQuestion(sessionId: string, method: string, question: string, caller?: AbortSignal): Promise<string | null> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    try {
      const result = await this.deps.hub.sessionExtRequest(sessionId, method, (nativeSessionId) => ({ sessionId: nativeSessionId, question }), signal);
      return acpSideQuestionAnswer(result);
    } catch (err) {
      if (err instanceof JsonRpcRemoteError && err.code === JSON_RPC_METHOD_NOT_FOUND) return this.forkSideQuestion(sessionId, question, caller);
      if (err instanceof SideQuestionError) throw err;
      if (caller?.aborted) throw new SideQuestionError("aborted", "the side question was cancelled");
      if (timeout.aborted) throw new SideQuestionError("timeout", `no answer in ${Math.round(this.timeoutMs / 1000)}s`);
      if (err instanceof JsonRpcRemoteError) throw new SideQuestionError("agent_error", err.message);
      throw err;
    }
  }

  /** `aap-fork`: asks on a hidden fork of the session that the agent's adapter makes, and deletes it afterwards. */
  private async forkSideQuestion(sessionId: string, question: string, caller?: AbortSignal): Promise<string | null> {
    const timeoutMs = this.timeoutMs;
    const started = Date.now();
    return this.deps.hub.withHiddenFork(
      sessionId,
      async (fork) => {
        const left = Math.max(1_000, timeoutMs - (Date.now() - started));
        return (await this.forkRunner(fork, question, { timeoutMs: left, ...(caller ? { signal: caller } : {}) })).answer;
      },
      { title: "Side question", ...(caller ? { signal: caller } : {}) },
    );
  }

  /**
   * The agent's own program: what its adapter is told to run (its program env, else the command of an agent that runs
   * its own program rather than an npm adapter), else where the scan found it.
   */
  private async sideQuestionProgram(agentId: string, spec: AgentLaunchSpec): Promise<string | null> {
    const catalogAgent = findCatalogAgent(this.deps.catalog, agentId);
    const programEnv = catalogAgent?.programEnv;
    const fromEnv = programEnv ? spec.env[programEnv]?.trim() : undefined;
    if (fromEnv) return fromEnv;
    if (catalogAgent && catalogAgent.adapter === undefined && spec.command.trim()) return spec.command.trim();
    const scan = await this.deps.hub.scan(false).catch(() => this.deps.hub.lastScanEntries());
    const entry = scan.find((e) => e.agent_id === agentId);
    return entry?.installed && entry.program ? entry.program : null;
  }

  /** The environment the agent's adapter runs with (launch env and the agent's proxy), for a side question's run. */
  private async sideQuestionEnv(spec: AgentLaunchSpec): Promise<NodeJS.ProcessEnv> {
    const proxy = spec.proxy ?? DEFAULT_PROXY_CONFIG;
    const none: DetectedSystemProxy = { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" };
    const systemProxy = proxy.mode === "system" ? await this.deps.detectSystemProxy().catch(() => none) : none;
    return applyAgentProxyEnv(inheritedEnv(), proxy, systemProxy, spec.env);
  }
}

/** A side question's failure, as the caller gets it (`details.reason`: `side_question_<reason>`). */
function sideQuestionMeshError(err: unknown, toMeshError: (err: unknown) => MeshCallError, agentName: string): MeshCallError {
  if (err instanceof MeshCallError) return err;
  if (err instanceof AapError && err.code === "busy") {
    return new MeshCallError("failed_precondition", `${agentName} takes side questions only between turns; ask again when it is done`, {
      retryable: true,
      details: { reason: "side_question_busy" },
    });
  }
  if (err instanceof AapError && err.code === "unsupported_capability") {
    return new MeshCallError("failed_precondition", err.message, { retryable: false, details: { reason: "side_question_unsupported" } });
  }
  if (!(err instanceof SideQuestionError)) return toMeshError(err);
  const code =
    err.reason === "timeout"
      ? "deadline_exceeded"
      : err.reason === "aborted"
        ? "cancelled"
        : err.reason === "agent_error"
          ? "internal"
          : err.reason === "unsafe"
            ? "failed_precondition"
            : "unavailable";
  return new MeshCallError(code, err.message, {
    retryable: err.reason !== "agent_error" && err.reason !== "unsafe",
    details: { reason: `side_question_${err.reason}` },
  });
}
