/**
 * Core types for Cordis-managed Agent Driver Plugins & Agent runtime handles.
 */

import type { AapHandler, Command, Selection } from "@anywhere-labs/aap";

import type { FindExecutableOptions } from "../../../common/executable.js";
import type { DetectedSystemProxy } from "../../../common/network-proxy.js";
import type { AgentLaunchSpec } from "../agent-catalog.js";
import type { CodexBridgeManager } from "../codex-bridge-manager.js";

export type AgentProcessStatus = "disabled" | "starting" | "running" | "error";

/** A started agent: the AAP handler to talk to and how to stop it / learn it is gone. */
export interface AgentHandle {
  handler: AapHandler;
  /** ACP version negotiated (acp agents only). */
  protocolVersion?: 1 | 2 | null;
  /** Optional live update when Antigravity's conversation save directory changes (no restart required). */
  setCreateAppDataDir?: (appDataDir: string) => void;
  /**
   * A request the agent's adapter does not model, sent straight to the agent (ACP agents: an extension method such as
   * a side question). Absent when the agent is not spoken to over ACP.
   */
  extRequest?: (method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
  close(): Promise<void>;
  /** The process died or its connection closed. Returns an unsubscribe. */
  onExit(cb: (reason: string) => void): () => void;
}

export interface InitialAgentCatalog {
  selections?: readonly Selection[];
  commands?: readonly Command[];
}

export interface AgentHandlerFactoryInput {
  spec: AgentLaunchSpec;
  title: string;
  defaultCwd: string;
  /** Previously cached selections/commands so generic ACP adapters avoid re-probing on restart. */
  initialCatalog?: InitialAgentCatalog;
  /** Optional override for DSH auto-start (set false during transient reload auto-reconnect). */
  dshAutoStart?: boolean;
  /** Lines of the child's stderr (the factory never logs env values). */
  onStderr: (line: string) => void;
  /** Aborted if the caller stops or times out startup while still connecting/launching. */
  signal?: AbortSignal;
}

export interface AgentHandlerFactory {
  (input: AgentHandlerFactoryInput): Promise<AgentHandle>;
  /** Optional per-spec startup timeout override when the caller did not pin an explicit timeout. */
  resolveStartupTimeoutMs?: (spec: AgentLaunchSpec, defaultMs: number) => Promise<number> | number;
  /** Optional disposer releasing any standalone Cordis scope created for this factory. */
  dispose?: () => Promise<void>;
}

/** Fully resolved launch context passed to an `AgentDriver.launch(...)` implementation. */
export interface AgentDriverLaunchContext extends AgentHandlerFactoryInput {
  /** Child environment after proxy normalization and `ELECTRON_RUN_AS_NODE` stripping. */
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Pluggable Agent backend driver registered onto `ctx.agentDrivers`.
 *
 * Each built-in agent backend (Claude, Codex, Antigravity, Pi, DSH, WorkBuddy,
 * generic ACP, custom stdio AAP) — as well as any third-party or test driver —
 * implements this single contract and registers via a Cordis plugin.
 */
export interface AgentDriver {
  /** Unique identifier (e.g. `"claude"`, `"codex"`, `"agy"`, `"acp"`, `"aap-stdio"`). */
  readonly id: string;
  /** Higher priority wins when multiple drivers match a launch spec (default `50`). */
  readonly priority?: number;
  /** Return `true` when this driver can launch `spec`. */
  matches(spec: AgentLaunchSpec): boolean;
  /** Optional startup timeout override (e.g. DSH bridge cold-start budget). */
  resolveStartupTimeoutMs?(
    spec: AgentLaunchSpec,
    defaultMs: number,
    env: NodeJS.ProcessEnv,
  ): Promise<number> | number;
  /** Launch the backend and return a live `AgentHandle`. */
  launch(context: AgentDriverLaunchContext): Promise<AgentHandle>;
}

/** Optional runtime collaborators shared by built-in native drivers. */
export interface BuiltinAgentDriverDeps {
  readonly findExecutable?: (names: readonly string[], opts?: FindExecutableOptions) => string | undefined;
  readonly detectSystemProxy?: () => Promise<DetectedSystemProxy>;
  readonly forkParent?: (agentId: string, sessionId: string) => string | undefined;
  readonly hasInteractionReceipt?: (agentId: string, sessionId: string, interactionId: string) => boolean;
  readonly shouldAutoTitle?: (agentId: string, sessionId: string) => boolean;
  readonly codexBridgeManager?: CodexBridgeManager;
}
