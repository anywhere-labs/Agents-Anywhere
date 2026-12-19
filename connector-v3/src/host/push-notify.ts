import { createHash } from "node:crypto";
import { InvalidArgumentError, MeshCallError, type Mesh } from "meshcall";
import type { DeviceMode } from "../contracts/timeline-types.js";
import type { SessionNotificationEvent, SessionPushEventType } from "../runtime/agents/multi-agent-aap-hub.js";

export const EVENT_ID_DEDUP_TTL_MS = 5 * 60_000;
export const EVENT_ID_DEDUP_MAX_ENTRIES = 500;
const DEFAULT_LEGACY_COOLDOWN_MS = 4_000;
const DEFAULT_NOTIFY_PUSH_TIMEOUT_MS = 8_000;
const MAX_WIRE_EVENT_ID_LENGTH = 128;

export function isLiveActivityOnlyEvent(eventType: SessionPushEventType): boolean {
  return eventType === "started" || eventType === "progress" || eventType === "interrupted";
}

export function isInvalidArgumentPushError(error: unknown): boolean {
  return (
    error instanceof InvalidArgumentError ||
    (error instanceof MeshCallError && error.code === "invalid_argument")
  );
}

function isMethodNotFoundPushError(error: unknown): boolean {
  return error instanceof MeshCallError && error.code === "method_not_found";
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function compactEventIdIfNeeded(prefix: "int" | "turn", raw: string): string {
  if (raw.length <= MAX_WIRE_EVENT_ID_LENGTH) return raw;
  return `${prefix}:h:${sha256Hex(raw).slice(0, 32)}`;
}

export function buildInteractionEventId(deviceId: string, sessionId: string, interactionId: string): string {
  return compactEventIdIfNeeded("int", `int:${deviceId}:${sessionId}:${interactionId}`);
}

export function buildTurnEventId(
  deviceId: string,
  sessionId: string,
  turnKey: string | number,
  eventType: SessionPushEventType,
): string {
  return compactEventIdIfNeeded("turn", `turn:${deviceId}:${sessionId}:${turnKey}:${eventType}`);
}

/**
 * Computes the canonical E2EE opaque `event_id` (`enc:<sha256_24>`) matching
 * `contracts/aa-v3/notifications-and-live-activity.json`.
 */
export function buildEncryptedEventId(deviceSalt: string, rawEventId: string): string {
  return `enc:${sha256Hex(`${deviceSalt}:${rawEventId}`).slice(0, 24)}`;
}

export function resolveWireEventId(params: {
  deviceId: string;
  mode: DeviceMode;
  deviceSalt: string;
  event: SessionNotificationEvent;
}): string | undefined {
  const { deviceId, mode, deviceSalt, event } = params;
  let raw: string | undefined;
  if (event.interactionId) {
    raw = buildInteractionEventId(deviceId, event.sessionId, event.interactionId);
  } else if (event.turnKey !== undefined && event.eventType !== "progress") {
    raw = buildTurnEventId(deviceId, event.sessionId, event.turnKey, event.eventType);
  } else if (event.eventId) {
    raw = event.eventId.length <= MAX_WIRE_EVENT_ID_LENGTH
      ? event.eventId
      : `ev:h:${sha256Hex(event.eventId).slice(0, 32)}`;
  }
  if (!raw) return undefined;
  if (mode === "encrypted") {
    return buildEncryptedEventId(deviceSalt || deviceId, raw);
  }
  return raw;
}

export function formatSessionPushTitle(event: SessionNotificationEvent): string {
  const cleanSessionTitle = event.title.trim().replace(/\s+/gu, " ").slice(0, 120);
  const cleanInteractionTitle = (event.interactionTitle ?? "").trim().replace(/\s+/gu, " ").slice(0, 80);
  if (isLiveActivityOnlyEvent(event.eventType)) {
    return cleanSessionTitle || event.agentName;
  }
  const prefix =
    event.eventType === "approval"
      ? "等待审批"
      : event.eventType === "question"
        ? "Agent 提问"
        : event.eventType === "error"
          ? "运行出错"
          : "回复已完成";
  const subject =
    (event.eventType === "approval" || event.eventType === "question") && cleanInteractionTitle
      ? cleanSessionTitle
        ? `${cleanSessionTitle} · ${cleanInteractionTitle}`
        : cleanInteractionTitle
      : cleanSessionTitle;
  return subject ? `${prefix} · ${subject}`.slice(0, 160) : prefix;
}

export function buildNotifyPushPayload(params: {
  deviceId: string;
  deviceSalt?: string;
  mode: DeviceMode;
  deviceName: string;
  event: SessionNotificationEvent;
  includeActorRole: boolean;
  includeProgressFields: boolean;
  includeV2Fields?: boolean;
}): Record<string, unknown> {
  const {
    deviceId,
    deviceSalt,
    mode,
    deviceName,
    event,
    includeActorRole,
    includeProgressFields,
    includeV2Fields = true,
  } = params;
  const wireEventId = resolveWireEventId({
    deviceId,
    mode,
    deviceSalt: deviceSalt ?? deviceId,
    event,
  });

  if (mode === "encrypted") {
    // Encrypted-mode redline: NEVER send session_id, agent_id, agent_name, session_title, title, body,
    // detail, interaction_id, interaction_role, blocking, or todo counters off the device.
    // Only opaque hashed `enc:<sha256_24>` event_id (plus optional actor_role) may leave the device.
    return {
      device_id: deviceId,
      event_type: event.eventType,
      ...(includeActorRole && event.actorRole !== undefined ? { actor_role: event.actorRole } : {}),
      ...(includeV2Fields && wireEventId ? { event_id: wireEventId } : {}),
    };
  }

  const liveOnly = isLiveActivityOnlyEvent(event.eventType);
  const cleanSessionTitle = event.title.trim().replace(/\s+/gu, " ").slice(0, 160);
  const cleanDetail = (event.detail ?? event.interactionTitle ?? "").trim().replace(/\s+/gu, " ").slice(0, 160);
  return {
    device_id: deviceId,
    event_type: event.eventType,
    session_id: event.sessionId,
    ...(event.agentId ? { agent_id: event.agentId } : {}),
    ...(includeActorRole && event.actorRole !== undefined ? { actor_role: event.actorRole } : {}),
    ...(includeProgressFields && event.todoDone !== undefined ? { todo_done: event.todoDone } : {}),
    ...(includeProgressFields && event.todoTotal !== undefined ? { todo_total: event.todoTotal } : {}),
    ...(includeProgressFields && cleanDetail ? { detail: cleanDetail } : {}),
    ...(includeV2Fields && wireEventId ? { event_id: wireEventId } : {}),
    ...(includeV2Fields && event.interactionId ? { interaction_id: event.interactionId.slice(0, 128) } : {}),
    ...(includeV2Fields && event.interactionRole ? { interaction_role: event.interactionRole.slice(0, 64) } : {}),
    ...(includeV2Fields && event.blocking !== undefined ? { blocking: event.blocking } : {}),
    ...(includeV2Fields && event.agentName ? { agent_name: event.agentName.slice(0, 64) } : {}),
    ...(includeV2Fields && cleanSessionTitle ? { session_title: cleanSessionTitle } : {}),
    title: formatSessionPushTitle(event),
    ...(!liveOnly ? { body: `${event.agentName} · ${deviceName}`.slice(0, 512) } : {}),
  };
}

export function stripV2NotifyPushFields(payload: Record<string, unknown>): {
  v1Payload: Record<string, unknown>;
  droppedV2Fields: boolean;
} {
  const droppedV2Fields =
    payload.event_id !== undefined ||
    payload.interaction_id !== undefined ||
    payload.interaction_role !== undefined ||
    payload.blocking !== undefined ||
    payload.agent_name !== undefined ||
    payload.session_title !== undefined;
  const {
    event_id: _e,
    interaction_id: _ii,
    interaction_role: _ir,
    blocking: _b,
    agent_name: _an,
    session_title: _st,
    ...v1Payload
  } = payload;
  void _e;
  void _ii;
  void _ir;
  void _b;
  void _an;
  void _st;
  return { v1Payload, droppedV2Fields };
}

export function stripExtendedNotifyPushFields(payload: Record<string, unknown>): {
  legacyPayload: Record<string, unknown>;
  droppedActorRole: boolean;
  droppedProgressFields: boolean;
  droppedV2Fields: boolean;
} {
  const { v1Payload, droppedV2Fields } = stripV2NotifyPushFields(payload);
  const droppedActorRole = v1Payload.actor_role !== undefined;
  const droppedProgressFields =
    v1Payload.todo_done !== undefined || v1Payload.todo_total !== undefined || v1Payload.detail !== undefined;
  const {
    actor_role: _dropRole,
    todo_done: _dropDone,
    todo_total: _dropTotal,
    detail: _dropDetail,
    ...legacyPayload
  } = v1Payload;
  void _dropRole;
  void _dropDone;
  void _dropTotal;
  void _dropDetail;
  return { legacyPayload, droppedActorRole, droppedProgressFields, droppedV2Fields };
}

/**
 * Bounded TTL deduplication cache keyed by stable `event_id` (5 min TTL, max 500 entries).
 * Returns `true` if the event_id is newly claimed, `false` if it was already sent within TTL.
 */
export class EventIdDedupCache {
  private readonly entries = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(opts?: { ttlMs?: number; maxEntries?: number }) {
    this.ttlMs = Math.max(0, opts?.ttlMs ?? EVENT_ID_DEDUP_TTL_MS);
    this.maxEntries = Math.max(1, opts?.maxEntries ?? EVENT_ID_DEDUP_MAX_ENTRIES);
  }

  claim(eventId: string, nowMs: number = Date.now()): boolean {
    if (this.ttlMs <= 0) return true;
    const prev = this.entries.get(eventId);
    if (prev !== undefined && nowMs - prev < this.ttlMs) {
      return false;
    }
    this.entries.delete(eventId);
    this.entries.set(eventId, nowMs);
    if (this.entries.size > this.maxEntries) {
      for (const [k, ts] of this.entries) {
        if (nowMs - ts >= this.ttlMs) {
          this.entries.delete(k);
        }
      }
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    return true;
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface SessionPushDispatchContext {
  deviceId: string;
  deviceSalt: string;
  mode: DeviceMode;
  deviceName: string;
  mesh: Pick<Mesh, "unary">;
}

export interface SessionPushDispatcherOptions {
  controlService: string;
  getContext: () => SessionPushDispatchContext | null;
  onAttentionEvent?: () => void;
  cooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

/**
 * Serializes per-session `notify_push` RPCs, coalesces trailing `progress` bursts, enforces
 * `event_id` deduplication + E2EE stripping, and gracefully degrades against legacy control servers.
 */
export class SessionPushDispatcher {
  private readonly controlService: string;
  private readonly getContext: () => SessionPushDispatchContext | null;
  private readonly onAttentionEvent?: () => void;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly log?: (level: "info" | "warn", message: string) => void;

  private readonly eventIdDedup = new EventIdDedupCache();
  private readonly legacyCooldowns = new Map<string, number>();
  private readonly sessionQueues = new Map<
    string,
    { running: boolean; inFlightType: SessionPushEventType | null; pending: SessionNotificationEvent[] }
  >();

  private methodMissingLogged = false;
  private serverRejectsActorRole = false;
  private serverRejectsLiveActivityEvents = false;
  private serverRejectsStartedEvent = false;
  private serverRejectsQuestionEvent = false;
  private serverRejectsV2Fields = false;

  constructor(options: SessionPushDispatcherOptions) {
    this.controlService = options.controlService;
    this.getContext = options.getContext;
    this.onAttentionEvent = options.onAttentionEvent;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_LEGACY_COOLDOWN_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_NOTIFY_PUSH_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log;
  }

  resetConnectionState(): void {
    this.serverRejectsActorRole = false;
    this.serverRejectsLiveActivityEvents = false;
    this.serverRejectsStartedEvent = false;
    this.serverRejectsQuestionEvent = false;
    this.serverRejectsV2Fields = false;
  }

  enqueue(event: SessionNotificationEvent): void {
    const key = event.sessionId;
    let state = this.sessionQueues.get(key);
    if (!state) {
      state = { running: false, inFlightType: null, pending: [] };
      this.sessionQueues.set(key, state);
    }
    const pending = state.pending;
    if (event.eventType === "started") {
      this.legacyCooldowns.delete(`${event.sessionId}:activity`);
      this.legacyCooldowns.delete(`${event.sessionId}:error`);
      pending.push(event);
    } else if (event.eventType === "progress") {
      this.legacyCooldowns.delete(`${event.sessionId}:activity`);
      this.legacyCooldowns.delete(`${event.sessionId}:error`);
      if (pending.length > 0 && pending[pending.length - 1]!.eventType === "progress") {
        pending[pending.length - 1] = event;
      } else {
        pending.push(event);
      }
    } else if (event.eventType === "interrupted") {
      while (
        pending.length > 0 &&
        (pending[pending.length - 1]!.eventType === "progress" || pending[pending.length - 1]!.eventType === "started")
      ) {
        pending.pop();
      }
      pending.push(event);
    } else if (event.eventType === "activity" || event.eventType === "error") {
      while (pending.length > 0 && pending[pending.length - 1]!.eventType === "progress") {
        const beforeType =
          pending.length >= 2 ? pending[pending.length - 2]!.eventType : state.inFlightType;
        if (beforeType === "activity" || beforeType === "error") {
          break;
        }
        pending.pop();
      }
      pending.push(event);
    } else {
      pending.push(event);
    }

    if (state.running) return;
    state.running = true;
    void (async () => {
      try {
        while (state.pending.length > 0) {
          const nextEvent = state.pending.shift()!;
          state.inFlightType = nextEvent.eventType;
          try {
            await this.dispatchOne(nextEvent);
          } catch {
            // `dispatchOne` handles its own logging; never break the session drain loop.
          }
        }
      } finally {
        state.running = false;
        state.inFlightType = null;
        if (state.pending.length === 0 && this.sessionQueues.get(key) === state) {
          this.sessionQueues.delete(key);
        }
      }
    })();
  }

  private async dispatchOne(event: SessionNotificationEvent): Promise<void> {
    const ctx = this.getContext();
    if (!ctx) return;

    const isLiveActivityEvent = isLiveActivityOnlyEvent(event.eventType);
    if (event.eventType === "started" || event.eventType === "progress") {
      this.legacyCooldowns.delete(`${event.sessionId}:activity`);
      this.legacyCooldowns.delete(`${event.sessionId}:error`);
    }
    if (event.eventType === "started" && this.serverRejectsStartedEvent) return;
    if (event.eventType === "question" && this.serverRejectsQuestionEvent) return;
    if (
      (event.eventType === "progress" || event.eventType === "interrupted") &&
      this.serverRejectsLiveActivityEvents
    ) {
      return;
    }
    // Encrypted-mode redline: never leak Todo progress timing or metadata off an encrypted device.
    if (ctx.mode === "encrypted" && event.eventType === "progress") return;

    const nowMs = this.now();
    const wireEventId = resolveWireEventId({
      deviceId: ctx.deviceId,
      mode: ctx.mode,
      deviceSalt: ctx.deviceSalt,
      event,
    });
    if (wireEventId) {
      if (!this.eventIdDedup.claim(wireEventId, nowMs)) return;
    } else if (this.cooldownMs > 0 && !isLiveActivityEvent) {
      const key = `${event.sessionId}:${event.eventType}`;
      const prev = this.legacyCooldowns.get(key);
      if (prev !== undefined && nowMs - prev < this.cooldownMs) return;
      this.legacyCooldowns.set(key, nowMs);
      if (this.legacyCooldowns.size > 200) {
        for (const [k, ts] of this.legacyCooldowns) {
          if (nowMs - ts >= this.cooldownMs) this.legacyCooldowns.delete(k);
        }
      }
    }

    const payload = buildNotifyPushPayload({
      deviceId: ctx.deviceId,
      deviceSalt: ctx.deviceSalt,
      mode: ctx.mode,
      deviceName: ctx.deviceName,
      event,
      includeActorRole: !this.serverRejectsActorRole,
      includeProgressFields: !this.serverRejectsLiveActivityEvents,
      includeV2Fields: !this.serverRejectsV2Fields,
    });

    if (event.eventType === "approval" || event.eventType === "question") {
      this.onAttentionEvent?.();
    }

    try {
      await ctx.mesh.unary(this.controlService, "notify_push", payload, { timeoutMs: this.timeoutMs });
    } catch (error) {
      if (isMethodNotFoundPushError(error)) {
        if (!this.methodMissingLogged) {
          this.methodMissingLogged = true;
          this.log?.("warn", `control plane does not implement ${this.controlService}/notify_push yet`);
        }
        return;
      }
      if (isInvalidArgumentPushError(error)) {
        await this.handleLegacyDowngrade(ctx.mesh, event, payload, error);
        return;
      }
      this.log?.("warn", `push notification dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleLegacyDowngrade(
    mesh: Pick<Mesh, "unary">,
    event: SessionNotificationEvent,
    payload: Record<string, unknown>,
    error: unknown,
  ): Promise<void> {
    const errMsg = error instanceof Error ? error.message.toLowerCase() : "";
    const mentionsEventType =
      errMsg.includes("event_type") ||
      errMsg.includes("started") ||
      errMsg.includes("question") ||
      errMsg.includes("progress") ||
      errMsg.includes("interrupted");
    const { v1Payload, droppedV2Fields } = stripV2NotifyPushFields(payload);

    if (event.eventType === "started") {
      if (!mentionsEventType && droppedV2Fields) {
        this.serverRejectsV2Fields = true;
        try {
          await mesh.unary(this.controlService, "notify_push", v1Payload, { timeoutMs: this.timeoutMs });
          return;
        } catch (retryErr) {
          if (isInvalidArgumentPushError(retryErr)) this.serverRejectsStartedEvent = true;
          return;
        }
      }
      this.serverRejectsStartedEvent = true;
      this.log?.("info", `control plane rejected started on ${this.controlService}/notify_push; disabling started pushes for this connection`);
      return;
    }

    if (event.eventType === "question") {
      if (!mentionsEventType && droppedV2Fields) {
        this.serverRejectsV2Fields = true;
        try {
          await mesh.unary(this.controlService, "notify_push", v1Payload, { timeoutMs: this.timeoutMs });
          return;
        } catch (retryErr) {
          if (isInvalidArgumentPushError(retryErr)) this.serverRejectsQuestionEvent = true;
          return;
        }
      }
      this.serverRejectsQuestionEvent = true;
      this.log?.("info", `control plane rejected question on ${this.controlService}/notify_push; disabling question pushes for this connection`);
      return;
    }

    if (event.eventType === "progress" || event.eventType === "interrupted") {
      if (!mentionsEventType && droppedV2Fields) {
        this.serverRejectsV2Fields = true;
        try {
          await mesh.unary(this.controlService, "notify_push", v1Payload, { timeoutMs: this.timeoutMs });
          return;
        } catch (retryErr) {
          if (isInvalidArgumentPushError(retryErr)) this.serverRejectsLiveActivityEvents = true;
          return;
        }
      }
      this.serverRejectsLiveActivityEvents = true;
      this.log?.(
        "info",
        `control plane rejected ${event.eventType} on ${this.controlService}/notify_push; disabling Live Activity progress/interrupt pushes for this connection`,
      );
      return;
    }

    const { legacyPayload, droppedActorRole, droppedProgressFields } = stripExtendedNotifyPushFields(payload);
    if (droppedActorRole && errMsg.includes("actor_role")) {
      this.serverRejectsActorRole = true;
      if (droppedProgressFields) this.serverRejectsLiveActivityEvents = true;
      if (droppedV2Fields) this.serverRejectsV2Fields = true;
      this.log?.(
        "info",
        `control plane rejected extended fields on ${this.controlService}/notify_push; retrying without them for backward compatibility`,
      );
      try {
        await mesh.unary(this.controlService, "notify_push", legacyPayload, { timeoutMs: this.timeoutMs });
      } catch (retryErr) {
        this.log?.("warn", `push notification dispatch failed after legacy retry: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`);
      }
      return;
    }

    if (droppedV2Fields) {
      this.serverRejectsV2Fields = true;
      try {
        await mesh.unary(this.controlService, "notify_push", v1Payload, { timeoutMs: this.timeoutMs });
        return;
      } catch (v1Err) {
        if (isInvalidArgumentPushError(v1Err) && (droppedActorRole || droppedProgressFields)) {
          if (droppedActorRole) this.serverRejectsActorRole = true;
          if (droppedProgressFields) this.serverRejectsLiveActivityEvents = true;
          try {
            await mesh.unary(this.controlService, "notify_push", legacyPayload, { timeoutMs: this.timeoutMs });
          } catch (legacyErr) {
            this.log?.("warn", `push notification dispatch failed after legacy retry: ${legacyErr instanceof Error ? legacyErr.message : String(legacyErr)}`);
          }
          return;
        }
        this.log?.("warn", `push notification dispatch failed after v1 retry: ${v1Err instanceof Error ? v1Err.message : String(v1Err)}`);
        return;
      }
    }

    if (droppedActorRole || droppedProgressFields) {
      if (droppedActorRole) this.serverRejectsActorRole = true;
      if (droppedProgressFields) this.serverRejectsLiveActivityEvents = true;
      try {
        await mesh.unary(this.controlService, "notify_push", legacyPayload, { timeoutMs: this.timeoutMs });
      } catch (retryErr) {
        this.log?.("warn", `push notification dispatch failed after legacy retry: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`);
      }
    }
  }
}
