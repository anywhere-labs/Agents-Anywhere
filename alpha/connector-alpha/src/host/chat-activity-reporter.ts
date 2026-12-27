/**
 * `ChatActivityReporter`: tracks which sessions on this Connector device belong to active
 * `aa.chat.v1` group rooms and emits content-free 1v1 private-chat notices back to the
 * control plane (`aa.chat.v1.Chat/report_private_chat_activity`).
 *
 * Security & privacy invariants:
 * - Strictly `normal` mode only: in `encrypted` mode, NEVER fetches tracked sessions, NEVER
 *   retains session IDs, and NEVER calls `report_private_chat_activity`.
 * - Private notices contain no message body. Approval progress contains only identifiers, role,
 *   a fixed title, expiry and confirmed interaction IDs. The latest revision survives reconnects.
 * - Loop suppression: messages with `client_msg_id` starting with `chat_msg_` or `chat_nudge_`
 *   are immediately enrolled into `trackedSessions` (for instant tracking without waiting for
 *   the periodic poll) and NEVER reported as private 1v1 chats.
 * - Backward compatibility & rolling upgrades: gracefully degrades on old servers returning
 *   `method_not_found`, and triggers at most 1 forced Router Token refresh per cached token
 *   (and never loops if the refreshed token still lacks `aa.chat.v1.Chat` scope).
 */

import { MeshCallError, MethodNotFoundError, PermissionDeniedError, type Mesh } from "meshcall";

import { observeChatTurn, type ChatTurn } from "./chat-turn.js";
import type { DeviceMode } from "../contracts/timeline-types.js";

export const CHAT_SERVICE_NAME = "aa.chat.v1.Chat";
export const CHAT_MSG_CLIENT_ID_PREFIX = "chat_msg_";
export const CHAT_NUDGE_CLIENT_ID_PREFIX = "chat_nudge_";
export const DEFAULT_CHAT_TRACKED_REFRESH_INTERVAL_MS = 60_000;
export const DEFAULT_CHAT_RPC_TIMEOUT_MS = 8_000;
const MAX_PERMISSION_REFRESHED_TOKENS = 32;

export type ChatActivityActorRole = "owner" | "collaborator";

export interface SessionSendAcceptedEvent {
  readonly sessionId: string;
  readonly chatTurn?: ChatTurn;
  readonly clientMsgId: string;
  readonly occurredAt: string;
  readonly actorUserId?: string;
  readonly actorRole?: ChatActivityActorRole;
}

export interface ChatActivityContext {
  readonly deviceId: string;
  readonly mode: DeviceMode;
  readonly mesh: Pick<Mesh, "unary">;
  readonly routerToken?: string | null;
}

export interface ChatActivityReporterOptions {
  readonly getContext: () => ChatActivityContext | null;
  /**
   * Optional 1-shot forced Router Token refresh callback invoked when `aa.chat.v1.Chat/*`
   * fails with a router-level `PermissionDeniedError` (rolling upgrade from pre-chat tokens).
   * Returns `true` when a refreshed token/connection is now available for a single retry.
   */
  readonly onPermissionDeniedRefresh?: (failedToken: string) => Promise<boolean>;
  /** Periodic tracked-session reconciliation interval in ms (default 60s; 0 disables timer). */
  readonly refreshIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly log?: (level: "debug" | "info" | "warn", message: string) => void;
}

function isMethodNotFoundChatError(error: unknown): boolean {
  if (error instanceof MethodNotFoundError) return true;
  if (error instanceof MeshCallError) {
    return error.code === "method_not_found" || error.code === "unimplemented";
  }
  return false;
}

function isPermissionDeniedChatError(error: unknown): boolean {
  if (error instanceof PermissionDeniedError) return true;
  return error instanceof MeshCallError && error.code === "permission_denied";
}

function isServerSourcedError(error: unknown): boolean {
  if (!(error instanceof MeshCallError)) return false;
  const details = error.details;
  return (
    typeof details === "object" &&
    details !== null &&
    !Array.isArray(details) &&
    (details as Record<string, unknown>).source === "server"
  );
}

export class ChatActivityReporter {
  private readonly getContext: () => ChatActivityContext | null;
  private readonly onPermissionDeniedRefresh: ((failedToken: string) => Promise<boolean>) | undefined;
  private readonly refreshIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly log: ((level: "debug" | "info" | "warn", message: string) => void) | undefined;

  private disconnected = false;
  private readonly turns = new Map<string, { abort(): void; resume(): void }>();
  private readonly trackedSessions = new Set<string>();
  private readonly enrolledDuringRefresh = new Set<string>();
  private readonly inFlightReports = new Set<Promise<void>>();
  private readonly permissionRefreshedTokens = new Set<string>();

  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshInFlight: Promise<boolean> | null = null;
  private permissionRefreshInFlight: Promise<boolean> | null = null;
  private methodUnsupportedOnConnection = false;
  private permissionUnsupportedOnConnection = false;
  private permissionDeniedAfterRefresh = false;
  private methodMissingLogged = false;
  private permissionDeniedLogged = false;
  private activeDeviceId: string | null = null;

  constructor(options: ChatActivityReporterOptions) {
    this.getContext = options.getContext;
    this.onPermissionDeniedRefresh = options.onPermissionDeniedRefresh;
    this.refreshIntervalMs = Math.max(
      0,
      options.refreshIntervalMs ?? DEFAULT_CHAT_TRACKED_REFRESH_INTERVAL_MS,
    );
    this.timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_CHAT_RPC_TIMEOUT_MS);
    this.log = options.log;
  }

  get trackedSessionIds(): ReadonlySet<string> {
    return this.trackedSessions;
  }

  isTracked(sessionId: string): boolean {
    return this.trackedSessions.has(sessionId);
  }

  /** Called when `RemoteMesh` comes online. Starts reconciliation timer and pulls initial list. */
  onConnected(): void {
    this.stopTimer();
    this.methodUnsupportedOnConnection = false;
    this.permissionUnsupportedOnConnection = false;
    const ctx = this.getContext();
    if (!ctx) return;
    this.disconnected = false;
    if (this.activeDeviceId !== null && this.activeDeviceId !== ctx.deviceId) {
      this.stopTurns();
      this.trackedSessions.clear();
      this.permissionRefreshedTokens.clear();
      this.permissionDeniedAfterRefresh = false;
    }
    this.activeDeviceId = ctx.deviceId;
    if (ctx.mode !== "normal") {
      this.stopTurns();
      this.trackedSessions.clear();
      return;
    }
    for (const turn of this.turns.values()) turn.resume();
    if (this.refreshIntervalMs > 0) {
      this.refreshTimer = setInterval(() => {
        void this.refreshTrackedSessions();
      }, this.refreshIntervalMs);
      this.refreshTimer.unref?.();
    }
    void this.refreshTrackedSessions();
  }

  private stopTurns(): void {
    for (const turn of this.turns.values()) turn.abort();
  }

  dispose(): void {
    this.onDisconnected();
    this.stopTurns();
  }

  /** The local AAP stream outlives a router connection. */
  onDisconnected(): void {
    this.disconnected = true;
    this.stopTimer();
    this.methodUnsupportedOnConnection = false;
    this.permissionUnsupportedOnConnection = false;
    this.trackedSessions.clear();
    this.enrolledDuringRefresh.clear();
  }

  /** Manually enroll a session into local tracking (no-op in encrypted mode). */
  trackSession(sessionId: string): void {
    const sid = sessionId.trim();
    if (!sid) return;
    const ctx = this.getContext();
    if (!ctx || ctx.mode !== "normal") return;
    this.trackedSessions.add(sid);
    if (this.refreshInFlight) {
      this.enrolledDuringRefresh.add(sid);
    }
  }

  /** Pull authoritative `tracked_session_ids` from `aa.chat.v1.Chat/list_tracked_sessions`. */
  refreshTrackedSessions(): Promise<boolean> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const task = this.refreshTrackedSessionsInternal().finally(() => {
      if (this.refreshInFlight === task) {
        this.refreshInFlight = null;
      }
      this.enrolledDuringRefresh.clear();
    });
    this.refreshInFlight = task;
    return task;
  }

  /**
   * Non-blocking hook called by `MultiAgentAapHub` (`sendWithDedup`) whenever a user/client
   * message is accepted on a session. Never throws and never delays the send path.
   */
  handleSessionSendAccepted(event: SessionSendAcceptedEvent): void {
    const ctx = this.getContext();
    if (!ctx || ctx.mode !== "normal") {
      return;
    }
    const sid = event.sessionId.trim();
    const cmid = event.clientMsgId.trim();
    if (!sid) return;

    // Inbound group-router messages and 1-shot nudges: enroll instantly for zero-lag tracking,
    // and never echo back as private 1v1 chat activity.
    if (cmid.startsWith(CHAT_MSG_CLIENT_ID_PREFIX) || cmid.startsWith(CHAT_NUDGE_CLIENT_ID_PREFIX)) {
      this.trackSession(sid);
      if (event.chatTurn && !this.turns.has(cmid)) {
        this.observe(event.chatTurn, sid, cmid, ctx.deviceId);
      }
      return;
    }

    if (!cmid || !this.trackedSessions.has(sid)) {
      return;
    }
    if (this.methodUnsupportedOnConnection || this.permissionUnsupportedOnConnection) {
      return;
    }

    const p = this.reportPrivateChatInternal({
      sessionId: sid,
      clientMsgId: cmid,
      occurredAt: event.occurredAt,
      ...(event.actorUserId ? { actorUserId: event.actorUserId } : {}),
      ...(event.actorRole ? { actorRole: event.actorRole } : {}),
    })
      .catch(() => undefined)
      .finally(() => {
        this.inFlightReports.delete(p);
      });
    this.inFlightReports.add(p);
  }

  /** Keep one latest revision per local turn, including a terminal frame awaiting acknowledgement. */
  private observe(turn: ChatTurn, sid: string, cmid: string, deviceId: string): void {
    const ac = new AbortController();
    const abort = () => ac.abort();
    const deadline = setTimeout(abort, 24 * 60 * 60 * 1000);
    deadline.unref();
    let retry: NodeJS.Timeout | undefined;
    let delay = 250;
    let latest: Record<string, unknown> | undefined;
    let pending = false;
    let sending = false;
    let ended = false;
    const flush = async (): Promise<void> => {
      if (sending || retry || this.disconnected || ac.signal.aborted) return;
      sending = true;
      try {
        while (pending && !this.disconnected && !ac.signal.aborted) {
          const active = this.getContext();
          if (!active) return; // onConnected will resume.
          if (active.mode !== "normal" || active.deviceId !== deviceId) return abort();
          pending = false;
          try {
            const result = await active.mesh.unary<Record<string, unknown>, { ok?: boolean }>(
              CHAT_SERVICE_NAME,
              "report_agent_activity",
              { session_id: sid, client_msg_id: cmid, ...latest },
              { timeoutMs: this.timeoutMs },
            );
            if (result?.ok === false) return abort();
            delay = 250;
          } catch (error) {
            if (ac.signal.aborted || isMethodNotFoundChatError(error)) return abort();
            if (
              error instanceof MeshCallError &&
              (error.code.startsWith("aa.chat.v1.") ||
                ["invalid_argument", "not_found", "failed_precondition"].includes(error.code))
            ) {
              return abort();
            }
            pending = true;
            if (isPermissionDeniedChatError(error)) {
              if (await this.tryRefreshOnceForPermissionDenied(active, error)) continue;
              return abort();
            }
            retry = setTimeout(() => {
              retry = undefined;
              void flush();
            }, delay);
            retry.unref();
            delay = Math.min(30000, delay * 2);
            return;
          }
        }
      } finally {
        sending = false;
        if (ended && !pending) abort();
      }
    };
    this.activeDeviceId = deviceId;
    this.turns.set(cmid, {
      abort,
      resume: () => {
        clearTimeout(retry);
        retry = undefined;
        if (latest) pending = true;
        void flush();
      },
    });
    ac.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(deadline);
        clearTimeout(retry);
        this.turns.delete(cmid);
      },
      { once: true },
    );
    void observeChatTurn(turn, cmid, ac.signal, async (data) => {
      latest = data;
      pending = true;
      await flush();
    })
      .catch(() => {
        if (!ac.signal.aborted) this.log?.("debug", "Group activity stream unavailable");
      })
      .finally(() => {
        ended = true;
        if (!pending && !sending) abort();
      });
  }

  /** Await all currently in-flight refreshes and activity reports (deterministic teardown & tests). */
  async drain(): Promise<void> {
    while (this.refreshInFlight || this.inFlightReports.size > 0 || this.permissionRefreshInFlight) {
      const pending: Promise<unknown>[] = [];
      if (this.refreshInFlight) pending.push(this.refreshInFlight);
      if (this.permissionRefreshInFlight) pending.push(this.permissionRefreshInFlight);
      for (const r of this.inFlightReports) pending.push(r);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  private stopTimer(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private async refreshTrackedSessionsInternal(allowPermissionRetry = true): Promise<boolean> {
    const ctx = this.getContext();
    if (!ctx) return false;
    if (ctx.mode !== "normal") {
      this.trackedSessions.clear();
      return false;
    }
    if (this.methodUnsupportedOnConnection || this.permissionUnsupportedOnConnection) {
      return false;
    }

    this.enrolledDuringRefresh.clear();
    try {
      const res = await ctx.mesh.unary<
        Record<string, never>,
        { device_id?: string; tracked_session_ids?: unknown }
      >(CHAT_SERVICE_NAME, "list_tracked_sessions", {}, { timeoutMs: this.timeoutMs });

      const afterCtx = this.getContext();
      if (this.disconnected || !afterCtx || afterCtx.mode !== "normal") {
        this.trackedSessions.clear();
        return false;
      }

      if (afterCtx.deviceId !== ctx.deviceId) return false;
      const nextSet = new Set<string>();
      if (Array.isArray(res?.tracked_session_ids)) {
        for (const item of res.tracked_session_ids) {
          if (typeof item === "string" && item.trim()) {
            nextSet.add(item.trim());
          }
        }
      }
      for (const newlyEnrolled of this.enrolledDuringRefresh) {
        nextSet.add(newlyEnrolled);
      }
      this.trackedSessions.clear();
      for (const sid of nextSet) {
        this.trackedSessions.add(sid);
      }
      this.permissionDeniedAfterRefresh = false;
      this.permissionUnsupportedOnConnection = false;
      return true;
    } catch (error) {
      if (isMethodNotFoundChatError(error)) {
        this.methodUnsupportedOnConnection = true;
        this.trackedSessions.clear();
        if (!this.methodMissingLogged) {
          this.methodMissingLogged = true;
          this.log?.(
            "info",
            `${CHAT_SERVICE_NAME}/list_tracked_sessions unavailable on server; degrading gracefully`,
          );
        }
        return false;
      }
      if (isPermissionDeniedChatError(error)) {
        const refreshed = allowPermissionRetry
          ? await this.tryRefreshOnceForPermissionDenied(ctx, error)
          : false;
        if (refreshed) {
          return this.refreshTrackedSessionsInternal(false);
        }
        this.permissionUnsupportedOnConnection = true;
        if (!this.permissionDeniedLogged) {
          this.permissionDeniedLogged = true;
          this.log?.(
            "debug",
            `${CHAT_SERVICE_NAME} scope unavailable on active device router token; skipping tracked session sync`,
          );
        }
        return false;
      }
      this.log?.(
        "debug",
        `chat tracked sessions refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private async reportPrivateChatInternal(
    event: SessionSendAcceptedEvent,
    allowPermissionRetry = true,
  ): Promise<void> {
    const ctx = this.getContext();
    if (!ctx || ctx.mode !== "normal") return;
    if (this.methodUnsupportedOnConnection || this.permissionUnsupportedOnConnection) return;

    // Strictly content-free payload: NEVER includes prompt text, attachments, or titles.
    const payload: Record<string, unknown> = {
      session_id: event.sessionId,
      client_msg_id: event.clientMsgId,
      occurred_at: event.occurredAt,
      ...(event.actorUserId ? { actor_user_id: event.actorUserId } : {}),
      ...(event.actorRole ? { actor_role: event.actorRole } : {}),
    };

    try {
      await ctx.mesh.unary<Record<string, unknown>, { ok?: boolean }>(
        CHAT_SERVICE_NAME,
        "report_private_chat_activity",
        payload,
        { timeoutMs: this.timeoutMs },
      );
      this.permissionDeniedAfterRefresh = false;
    } catch (error) {
      if (isMethodNotFoundChatError(error)) {
        this.methodUnsupportedOnConnection = true;
        if (!this.methodMissingLogged) {
          this.methodMissingLogged = true;
          this.log?.(
            "info",
            `${CHAT_SERVICE_NAME}/report_private_chat_activity unavailable on server; degrading gracefully`,
          );
        }
        return;
      }
      if (isPermissionDeniedChatError(error)) {
        const refreshed = allowPermissionRetry
          ? await this.tryRefreshOnceForPermissionDenied(ctx, error)
          : false;
        if (refreshed) {
          await this.reportPrivateChatInternal(event, false);
          return;
        }
        this.permissionUnsupportedOnConnection = true;
        if (!this.permissionDeniedLogged) {
          this.permissionDeniedLogged = true;
          this.log?.(
            "debug",
            `${CHAT_SERVICE_NAME} scope unavailable on active device router token; skipping private-chat activity report`,
          );
        }
        return;
      }
      this.log?.(
        "debug",
        `chat private activity report skipped for ${event.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async tryRefreshOnceForPermissionDenied(
    ctx: ChatActivityContext,
    error: unknown,
  ): Promise<boolean> {
    if (!this.onPermissionDeniedRefresh) return false;
    if (isServerSourcedError(error)) return false;
    if (this.permissionDeniedAfterRefresh) return false;

    const tokenKey = ctx.routerToken?.trim() || `device:${ctx.deviceId}`;
    if (this.permissionRefreshedTokens.has(tokenKey)) {
      return false;
    }
    if (this.permissionRefreshInFlight) {
      return this.permissionRefreshInFlight;
    }

    if (this.permissionRefreshedTokens.size >= MAX_PERMISSION_REFRESHED_TOKENS) {
      this.permissionRefreshedTokens.clear();
    }
    this.permissionRefreshedTokens.add(tokenKey);
    this.permissionDeniedAfterRefresh = true;

    const task = Promise.resolve()
      .then(() => this.onPermissionDeniedRefresh!(tokenKey))
      .catch(() => false)
      .finally(() => {
        if (this.permissionRefreshInFlight === task) {
          this.permissionRefreshInFlight = null;
        }
      });
    this.permissionRefreshInFlight = task;
    return task;
  }
}
