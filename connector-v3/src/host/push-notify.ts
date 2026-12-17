import { InvalidArgumentError, MeshCallError } from "meshcall";
import type { DeviceMode } from "../contracts/timeline-types.js";
import type { SessionNotificationEvent } from "../runtime/agents/multi-agent-aap-hub.js";

export function isLiveActivityOnlyEvent(eventType: SessionNotificationEvent["eventType"]): boolean {
  return eventType === "progress" || eventType === "interrupted";
}

export function isInvalidArgumentPushError(error: unknown): boolean {
  return (
    error instanceof InvalidArgumentError ||
    (error instanceof MeshCallError && error.code === "invalid_argument")
  );
}

export function formatSessionPushTitle(event: SessionNotificationEvent): string {
  const cleanTitle = event.title.trim().replace(/\s+/gu, " ").slice(0, 120);
  if (isLiveActivityOnlyEvent(event.eventType)) {
    return cleanTitle || event.agentName;
  }
  const prefix =
    event.eventType === "approval"
      ? "等待审批"
      : event.eventType === "error"
        ? "运行出错"
        : "回复已完成";
  return cleanTitle ? `${prefix} · ${cleanTitle}`.slice(0, 160) : prefix;
}

export function buildNotifyPushPayload(params: {
  deviceId: string;
  mode: DeviceMode;
  deviceName: string;
  event: SessionNotificationEvent;
  includeActorRole: boolean;
  includeProgressFields: boolean;
}): Record<string, unknown> {
  const { deviceId, mode, deviceName, event, includeActorRole, includeProgressFields } = params;
  if (mode === "encrypted") {
    // Encrypted-mode redline: never send session_id, title, body, detail, or todo counters off the device.
    return {
      device_id: deviceId,
      event_type: event.eventType,
      ...(includeActorRole && event.actorRole !== undefined ? { actor_role: event.actorRole } : {}),
    };
  }
  const liveOnly = isLiveActivityOnlyEvent(event.eventType);
  return {
    device_id: deviceId,
    event_type: event.eventType,
    session_id: event.sessionId,
    ...(event.agentId ? { agent_id: event.agentId } : {}),
    ...(includeActorRole && event.actorRole !== undefined ? { actor_role: event.actorRole } : {}),
    ...(includeProgressFields && event.todoDone !== undefined ? { todo_done: event.todoDone } : {}),
    ...(includeProgressFields && event.todoTotal !== undefined ? { todo_total: event.todoTotal } : {}),
    ...(includeProgressFields && event.detail ? { detail: event.detail.slice(0, 160) } : {}),
    title: formatSessionPushTitle(event),
    ...(!liveOnly ? { body: `${event.agentName} · ${deviceName}`.slice(0, 512) } : {}),
  };
}

export function stripExtendedNotifyPushFields(payload: Record<string, unknown>): {
  legacyPayload: Record<string, unknown>;
  droppedActorRole: boolean;
  droppedProgressFields: boolean;
} {
  const droppedActorRole = payload.actor_role !== undefined;
  const droppedProgressFields =
    payload.todo_done !== undefined || payload.todo_total !== undefined || payload.detail !== undefined;
  const {
    actor_role: _dropRole,
    todo_done: _dropDone,
    todo_total: _dropTotal,
    detail: _dropDetail,
    ...legacyPayload
  } = payload;
  void _dropRole;
  void _dropDone;
  void _dropTotal;
  void _dropDetail;
  return { legacyPayload, droppedActorRole, droppedProgressFields };
}
