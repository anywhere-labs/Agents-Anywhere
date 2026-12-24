import {
  AapError,
  cap,
  type AgentDescriptor,
  type CallOptions,
  type InspectContextResponse,
  type Selection,
  type Session,
  type SessionCapabilities,
  type SessionsWatchEvent,
  type SlotsWatchEvent,
} from "@anywhere-labs/aap";

import type { CallerIdentity, CallerRole } from "../../../common/caller.js";
import type { CacheDb } from "../../../storage/cache-db.js";
import type { LogStore } from "../../../storage/log-store.js";
import type { StateDb } from "../../../storage/state-db.js";
import type { AgentConfigEngine } from "../../agent-config/index.js";
import type { TelemetrySink } from "../../telemetry/telemetry-reporter.js";
import type { AgentProtocol, CatalogAgent, ProbeBinary, ProbeTool } from "../agent-catalog.js";
import type { AgentHandlerFactory, AgentProcess, AgentProcessStatus } from "../agent-process.js";
import type { CcSwitchStore } from "../cc-switch.js";
import type { CodexBridgeManager } from "../codex-bridge-manager.js";
import type { PendingInteractionSummary } from "../session-interaction-watcher.js";

// ── Small utilities ──────────────────────────────────────────────────────────────────────────────────────────────

export class Bus<T> {
  private readonly subs = new Set<(event: T) => void>();

  emit(event: T): void {
    for (const sub of [...this.subs]) {
      try {
        sub(event);
      } catch {
        // one subscriber's trouble must not reach the others
      }
    }
  }

  subscribe(fn: (event: T) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }
}

export const noop = (): void => undefined;

export function errMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

export function isNotFound(err: unknown): boolean {
  return err instanceof AapError && err.code === "not_found";
}

/** What the client sees of a session whose agent is not running: it can be listed, but nothing acts on it yet. */
export function coldCapabilities(reason: string): SessionCapabilities {
  const c = () => cap(true, false, reason);
  return {
    send: c(),
    steer: c(),
    queue: c(),
    interrupt: c(),
    rename: cap(true, true),
    delete: cap(false, false, "not_supported"),
    fork: c(),
    rewind: c(),
    set_selections: c(),
    run_command: c(),
    input_image: c(),
    input_audio: c(),
    input_file: c(),
  };
}

// ── Constants & Public Types ─────────────────────────────────────────────────────────────────────────────────────

export const AA_EXT = {
  pinned: "aa/pinned",
  sortKey: "aa/sort_key",
  unread: "aa/unread",
  layout: "aa/layout",
  /** Moved out of the main list by the user; the conversation stays fully usable. */
  archived: "aa/archived",
  /**
   * Set by AA itself, never by a user action: a hidden conversation stays in every list it is sent to and each client
   * drops it. No event marks the change.
   */
  hidden: "aa/hidden",
  authorDeviceId: "aa/author_device_id",
  authorLabel: "aa/author_label",
  authorPlatform: "aa/author_platform",
  authorUserId: "aa/author_user_id",
  authorName: "aa/author_name",
  lastActorRole: "aa/last_actor_role",
  lastActorUserId: "aa/last_actor_user_id",
  lastInterruptedAt: "aa/last_interrupted_at",
  pendingInteractions: "aa/pending_interactions",
  resolvedBy: "aa/resolved_by",
  sleeping: "aa/sleeping",
  processStatus: "aa/process_status",
  restartRequired: "aa/restart_required",
} as const;

export const SLOW_REFRESH_PAGE_LIMIT = 50;

/** Cached in `cache.db` `agent_caps`: what is known without starting the agent. */
export interface AgentCapsCache {
  protocol_version: 1 | 2 | null;
  agent_capabilities: AgentDescriptor["capabilities"] | null;
  session_capabilities: SessionCapabilities | null;
  selections: Selection[];
  commands: InspectContextResponse["commands"];
  observed_at: string;
}

export interface AgentRuntimeInfo {
  agent_id: string;
  name: string;
  kind: "builtin" | "custom";
  protocol: AgentProtocol;
  enabled: boolean;
  status: AgentProcessStatus;
  /** Enabled, but its process was stopped by idle sleep; a client call wakes it. */
  sleeping: boolean;
  restart_required: boolean;
  last_error: string | null;
  protocol_version: number | null;
  started_at: string | null;
  provider_id: string | null;
  session_count: number;
}

export type SessionPushEventType =
  | "started"
  | "progress"
  | "approval"
  | "question"
  | "activity"
  | "error"
  | "interrupted";

export interface SessionNotificationEvent {
  eventType: SessionPushEventType;
  sessionId: string;
  agentId: string;
  agentName: string;
  title: string;
  activeWatchers: number;
  turnKey?: string;
  eventId?: string;
  interactionId?: string;
  interactionRole?: string;
  blocking?: boolean;
  interactionTitle?: string;
  actorRole?: CallerRole;
  actorUserId?: string;
  todoDone?: number;
  todoTotal?: number;
  detail?: string;
}

export type { PendingInteractionSummary };

export interface MultiAgentAapHubOptions {
  stateDb: StateDb;
  cacheDb: CacheDb;
  dataDir?: string;
  logStore?: LogStore;
  catalog?: readonly CatalogAgent[];
  agentConfig?: AgentConfigEngine;
  ccSwitch?: CcSwitchStore;
  /** How agents are started (tests inject an adapter over in-memory streams). */
  handlerFactory?: AgentHandlerFactory;
  probeBinary?: ProbeBinary;
  probeTool?: ProbeTool;
  env?: NodeJS.ProcessEnv;
  /** Who is calling (for sidecar attribution and "does this wake the agents"). Default: the caller ALS. */
  resolveCaller?: () => CallerIdentity | undefined;
  /** Invoked on live session transitions (approval waiting, turn completion, runtime error). */
  onSessionNotification?: (event: SessionNotificationEvent) => void;
  /** Invoked when a session auto-registers a new project in `state.db`. */
  onProjectsChanged?: () => void;
  /** Optional anonymized telemetry sink for installed agents, session/turn counts, and launch outcomes. */
  telemetry?: TelemetrySink;
  now?: () => number;
  /** Default 10 minutes. */
  refreshIntervalMs?: number;
  /** Default 2s. */
  refreshDebounceMs?: number;
  /** After a turn ends, the agent's session list is refreshed after this long (default 2s). */
  turnEndRefreshDelayMs?: number;
  /** How often idle sleep and the periodic refresh are checked (default 10s). `0` leaves ticks to the caller. */
  tickIntervalMs?: number;
  startupTimeoutMs?: number;
  /** Max distinct coalesced frames buffered per slow hub watch subscriber before degrading to a fresh snapshot. */
  watchMaxBufferedFrames?: number;
  /** Max approximate buffered bytes per slow hub watch subscriber before degrading to a fresh snapshot. */
  watchMaxBufferedBytes?: number;
  /** Minimum interval (ms) between hub-coalesced streaming item/log updates (default `50`; `0` disables throttling). */
  streamThrottleMs?: number;
  /** TTL (ms) for hub-level create_session / send idempotency deduplication (default 15 minutes). */
  idempotencyTtlMs?: number;
  /** Minimum interval (ms) between throttled checklist progress notifications per session (default `2500`). */
  progressPushThrottleMs?: number;
  /** Bounded backoff schedule (ms) for transient DSH plugin-reload reconnect (default `[250, 500, 1000, 2000, 4000]`). */
  dshReconnectBackoffMs?: readonly number[];
  /** Optional injected Codex desktop bridge manager (tests inject mocks). */
  codexBridgeManager?: CodexBridgeManager;
}

// ── Internal Runtime & Bus Event Types ───────────────────────────────────────────────────────────────────────────

export interface AgentRuntime {
  id: string;
  process: AgentProcess;
  startPromise: Promise<void> | null;
  startGeneration: number;
  startDshAutoStart: boolean | null;
  lastDescriptor: AgentDescriptor | null;
  /** The child's own sessions, by child session id. */
  childSessions: Map<string, Session>;
  /** Child session ids the child is known to have registered (cwd aligned) during this process. */
  aligned: Set<string>;
  /** In-flight alignment promises by child session id so concurrent cold-open calls do not race past alignment. */
  aligning: Map<string, Promise<void>>;
  watchAbort: AbortController | null;
  lastRefreshAt: number;
  refreshing: Promise<void> | null;
  turnEndTimer: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectGeneration: number;
}

export interface SessionsBusEvent {
  event: SessionsWatchEvent;
  agentId: string;
  cwd: string | undefined;
}

export interface MetaBusEvent {
  composite: string;
  /** `null`: the session is gone. */
  session: Session | null;
}

export interface LegacySlotBusEvent {
  composite: string;
  event: Extract<SlotsWatchEvent, { type: "slot_summary_upsert" | "slot_deleted" }>;
}

export interface SidecarOverlay {
  resolvedInteractions: Set<string>;
  byClientMsg: Map<
    string,
    {
      deviceId: string | null;
      label: string | null;
      platform: string | null;
      userId: string | null;
      userName: string | null;
    }
  >;
  byItem: Map<
    string,
    {
      device_id: string | null;
      label: string | null;
      platform?: string;
      user_id?: string;
      user_name?: string;
      at: string;
      action_id?: string;
    }
  >;
}

export type ScopedRunner = <T>(
  composite: string,
  fn: (handler: import("@anywhere-labs/aap").AapHandler, childId: string, rt: AgentRuntime) => Promise<T>,
  ctx?: CallOptions,
) => Promise<T>;
