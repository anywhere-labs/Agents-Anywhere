/**
 * Shared internal types and constants for `MultiAgentAapHub` sub-modules (`src/runtime/agents/hub/*`).
 */

import {
  cap,
  type AgentDescriptor,
  type InspectContextResponse,
  type Selection,
  type Session,
  type SessionCapabilities,
} from "@anywhere-labs/aap";

import type { RuntimeActivation } from "./hub-activation.js";
import type { CallerRole } from "../../../common/caller.js";
import type { AgentProtocol } from "../agent-catalog.js";
import type { AgentProcess, AgentProcessStatus } from "../agent-process.js";
import type { AgentReconnectHandle, AgentWatchHandle } from "../hub-cordis.js";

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

export interface SessionRefresh {
  readonly promise: Promise<void>;
  /** Native IDs changed while this list was in flight, including deletions. */
  readonly changed: Set<string>;
}

export interface AgentRuntime {
  id: string;
  process: AgentProcess;
  activation: RuntimeActivation;
  submissions: number;
  submissionRevision: number;
  startPromise: Promise<void> | null;
  startGeneration: number;
  startLaunchMode: "interactive" | "background_reconnect" | null;
  lastDescriptor: AgentDescriptor | null;
  /** The child's own sessions, by child session id. */
  childSessions: Map<string, Session>;
  /** Child session ids the child is known to have registered (cwd aligned) during this process. */
  aligned: Set<string>;
  /** In-flight alignment promises by child session id so concurrent cold-open calls do not race past alignment. */
  aligning: Map<string, Promise<void>>;
  /** Cordis child Fiber owning `watchSessions`, `watchAgents`, and `turnEndTimer` while running. */
  watchHandle: AgentWatchHandle | null;
  lastRefreshAt: number;
  refreshing: SessionRefresh | null;
  /** Cordis child Fiber owning manifest-driven exponential-backoff auto-reconnect attempts. */
  reconnectHandle: AgentReconnectHandle | null;
  /** True when currently backed by `PluginRuntimeBridge` (subject to Worker crash recovery). */
  backedByPluginBridge: boolean;
  /** Active Worker runtime epoch for early-exit tombstone & crash matching. */
  activeRuntimeEpoch: number | null;
  /** Forces the active plugin-backed handle's exit channel during Worker restart. */
  forcePluginExit: ((reason: string) => void) | null;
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

export const SLOW_REFRESH_PAGE_LIMIT = 50;

export const noop = (): void => undefined;

export function errMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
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
