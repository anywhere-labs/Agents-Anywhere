"""Platform payload builders for APNs, JPush (Android & iOS), and Web Push.

Privacy invariant: for encrypted devices the payload is rebuilt from fixed,
content-free constants (title, generic alert text, event type, device id) and
never reads ``envelope.title`` / ``envelope.body`` / ``envelope.session_id``,
even if a malformed job carried them.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from aa_control.core.live_activity_merge import normalize_phase, to_apns_session_item
from aa_control.core.push import (
    DEFAULT_NORMAL_TITLES,
    ENCRYPTED_LIVE_ACTIVITY_TITLE,
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    HIGH_PRIORITY_EVENTS,
    LIVE_ACTIVITY_ONLY_EVENTS,
    LIVE_ACTIVITY_SILENT_SOUND,
    LIVE_ACTIVITY_STALE_AFTER_SECONDS,
    PUSH_PAYLOAD_VERSION,
    PUSH_TTL_SECONDS,
    sanitize_encrypted_event_id,
)
from aa_control.infra.push.base import PushDeliveryEnvelope

DEFAULT_TTL_SECONDS = 3600
FALLBACK_TITLE = "Agents Anywhere"
FALLBACK_ENCRYPTED_ALERT = "加密设备有新动态，请打开客户端查看。"


@dataclass(frozen=True, slots=True)
class PushNotice:
    """Platform-neutral notification derived from a queued delivery envelope."""

    title: str
    body: str | None
    event_type: str
    device_id: str
    session_id: str | None
    encrypted_device: bool
    high_priority: bool
    ttl_seconds: int
    collapse_key: str | None
    thread_id: str
    agent_id: str | None = None
    device_color: str | None = None
    event_id: str | None = None
    interaction_id: str | None = None
    interaction_role: str | None = None
    blocking: bool | None = None
    silent: bool = False
    todo_done: int | None = None
    todo_total: int | None = None
    detail: str | None = None
    user_id: str | None = None
    client_id: str | None = None
    subscription_version: str | None = None
    room_id: str | None = None
    deep_link: str | None = None


def _short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def _interruption_level(event_type: str) -> str:
    if event_type in HIGH_PRIORITY_EVENTS:
        return "time-sensitive"
    if event_type == "question":
        return "passive"
    return "active"


def build_notice(envelope: PushDeliveryEnvelope) -> PushNotice:
    event_type = envelope.event_type
    high_priority = event_type in HIGH_PRIORITY_EVENTS
    ttl_seconds = PUSH_TTL_SECONDS.get(event_type, DEFAULT_TTL_SECONDS)
    # Non-blocking questions are silent by default unless explicitly opted into sound (`silent=False`).
    silent = (event_type == "question") if envelope.silent is None else bool(envelope.silent)

    device_color = (envelope.device_color or "").strip() or None
    user_id = (envelope.user_id or "").strip() or None
    client_id = (envelope.client_id or "").strip() or None
    subscription_version = (envelope.push_token_version or "").strip() or None
    if envelope.encrypted_device:
        body = GENERIC_ENCRYPTED_ALERTS.get(event_type, FALLBACK_ENCRYPTED_ALERT)
        safe_event_id = sanitize_encrypted_event_id(envelope.device_id, envelope.event_id)
        collapse_key = (
            f"aa-ev-{_short_hash(safe_event_id)}"
            if safe_event_id
            else f"aa-{event_type}-{_short_hash(envelope.device_id)}"
        )
        return PushNotice(
            title=ENCRYPTED_PUSH_TITLE,
            body=body,
            event_type=event_type,
            device_id=envelope.device_id,
            session_id=None,
            encrypted_device=True,
            high_priority=high_priority,
            ttl_seconds=ttl_seconds,
            collapse_key=collapse_key,
            thread_id=f"device:{envelope.device_id}",
            agent_id=None,
            device_color=device_color,
            event_id=safe_event_id,
            interaction_id=None,
            interaction_role=None,
            blocking=None,
            silent=silent,
            todo_done=None,
            todo_total=None,
            detail=None,
            user_id=user_id,
            client_id=client_id,
            subscription_version=subscription_version,
        )

    default_title = DEFAULT_NORMAL_TITLES.get(event_type, FALLBACK_TITLE)
    title = envelope.title.strip() or default_title
    body = (envelope.body or "").strip() or None
    session_id = envelope.session_id or None
    agent_id = (envelope.agent_id or "").strip() or None
    event_id = (envelope.event_id or "").strip() or None
    interaction_id = (envelope.interaction_id or "").strip() or None
    interaction_role = (envelope.interaction_role or "").strip() or None
    blocking = envelope.blocking
    todo_done = envelope.todo_done
    todo_total = envelope.todo_total
    detail = (envelope.detail or "").strip() or None
    room_id = (envelope.room_id or "").strip() or None
    deep_link = (envelope.deep_link or "").strip() or None

    collapse_key: str | None = None
    if event_id is not None:
        collapse_key = f"aa-ev-{_short_hash(event_id)}"
    elif event_type == "activity":
        # Progress/completion updates for the same session replace each other; approvals and errors stack.
        collapse_key = f"aa-activity-{_short_hash(room_id or session_id or envelope.device_id)}"
    if room_id is not None:
        thread_id = f"room:{room_id}"
    elif session_id:
        thread_id = f"session:{session_id}"
    else:
        thread_id = f"device:{envelope.device_id}"
    return PushNotice(
        title=title,
        body=body,
        event_type=event_type,
        device_id=envelope.device_id,
        session_id=session_id,
        encrypted_device=False,
        high_priority=high_priority,
        ttl_seconds=ttl_seconds,
        collapse_key=collapse_key,
        thread_id=thread_id,
        agent_id=agent_id,
        device_color=device_color,
        event_id=event_id,
        interaction_id=interaction_id,
        interaction_role=interaction_role,
        blocking=blocking,
        silent=silent,
        todo_done=todo_done,
        todo_total=todo_total,
        detail=detail,
        user_id=user_id,
        client_id=client_id,
        subscription_version=subscription_version,
        room_id=room_id,
        deep_link=deep_link,
    )


def _custom_data(notice: PushNotice) -> dict[str, Any]:
    data: dict[str, Any] = {
        "v": PUSH_PAYLOAD_VERSION,
        "event_type": notice.event_type,
        "encrypted": notice.encrypted_device,
    }
    if notice.device_id or notice.room_id is None:
        data["device_id"] = notice.device_id
    if not notice.encrypted_device and notice.room_id is not None:
        data["room_id"] = notice.room_id
    if not notice.encrypted_device and notice.deep_link is not None:
        data["deep_link"] = notice.deep_link
    if notice.session_id is not None:
        data["session_id"] = notice.session_id
    if not notice.encrypted_device and notice.agent_id is not None:
        data["agent_id"] = notice.agent_id
    if notice.device_color is not None:
        data["device_color"] = notice.device_color
    if notice.event_id is not None:
        data["event_id"] = notice.event_id
    if not notice.encrypted_device:
        if notice.interaction_id is not None:
            data["interaction_id"] = notice.interaction_id
        if notice.interaction_role is not None:
            data["interaction_role"] = notice.interaction_role
        if notice.blocking is not None:
            data["blocking"] = notice.blocking
        if notice.todo_done is not None:
            data["todo_done"] = notice.todo_done
        if notice.todo_total is not None:
            data["todo_total"] = notice.todo_total
        if notice.detail is not None:
            data["detail"] = notice.detail
    return data


def build_apns_payload(notice: PushNotice) -> dict[str, Any]:
    alert: dict[str, str] = {"title": notice.title}
    if notice.body is not None:
        alert["body"] = notice.body
    aps: dict[str, Any] = {
        "alert": alert,
        "sound": LIVE_ACTIVITY_SILENT_SOUND if notice.silent else "default",
        "thread-id": notice.thread_id,
        "interruption-level": _interruption_level(notice.event_type),
    }
    if notice.agent_id is not None or notice.device_color is not None:
        # Allows iOS UNNotificationServiceExtension to attach the sidebar-matching Agent + device color icon.
        aps["mutable-content"] = 1
    return {"aps": aps, "aa": _custom_data(notice)}


LIVE_ACTIVITY_DISMISS_AFTER_SECONDS = 300


def _truncate_live_activity_text(raw: str, limit: int) -> str:
    cleaned = " ".join(raw.replace("\r\n", "\n").splitlines()).strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: max(1, limit - 1)] + "…"


def _sanitize_live_activity_attributes(
    raw_attrs: dict[str, Any],
    *,
    fallback_device_id: str,
    fallback_device_name: str,
    fallback_started_at: float,
    is_encrypted: bool,
) -> dict[str, Any]:
    eff_enc = is_encrypted or bool(raw_attrs.get("encrypted"))
    device_id = str(raw_attrs.get("device_id") or fallback_device_id)
    device_name = _truncate_live_activity_text(
        str(raw_attrs.get("device_name") or fallback_device_name or "工作设备"),
        40,
    )
    device_color = raw_attrs.get("device_color")
    started_at = float(raw_attrs.get("started_at_epoch") or fallback_started_at or 0.0)
    if eff_enc:
        return {
            "device_id": device_id,
            "device_name": device_name,
            "device_color": device_color,
            "session_id": None,
            "agent_id": None,
            "agent_name": None,
            "encrypted": True,
            "started_at_epoch": started_at,
        }
    return {
        "device_id": device_id,
        "device_name": device_name,
        "device_color": device_color,
        "session_id": raw_attrs.get("session_id"),
        "agent_id": raw_attrs.get("agent_id"),
        "agent_name": raw_attrs.get("agent_name"),
        "encrypted": False,
        "started_at_epoch": started_at,
    }


def _sanitize_live_activity_alert_focus(
    raw_focus: dict[str, Any],
    *,
    fallback_device_id: str,
    is_encrypted: bool,
) -> dict[str, Any]:
    eff_enc = is_encrypted or bool(raw_focus.get("encrypted"))
    event_type = str(raw_focus.get("event_type") or "approval")
    if eff_enc:
        return {
            "device_id": str(raw_focus.get("device_id") or fallback_device_id),
            "session_id": None,
            "event_type": event_type,
            "title": ENCRYPTED_LIVE_ACTIVITY_TITLE,
            "detail": None,
            "encrypted": True,
        }
    raw_title = str(raw_focus.get("title") or "").strip()
    raw_detail = str(raw_focus.get("detail") or "").strip()
    return {
        "device_id": str(raw_focus.get("device_id") or fallback_device_id),
        "session_id": raw_focus.get("session_id"),
        "event_type": event_type,
        "title": _truncate_live_activity_text(raw_title or DEFAULT_NORMAL_TITLES.get(event_type, FALLBACK_TITLE), 80),
        "detail": _truncate_live_activity_text(raw_detail, 100) if raw_detail else None,
        "encrypted": False,
    }


def _default_relevance_score(event_type: str, phase: str) -> float:
    if event_type == "approval" or phase == "waiting_approval":
        return 100.0
    if event_type == "question" or phase == "waiting_question":
        return 75.0
    if event_type == "error" or phase == "error":
        return 90.0
    return 50.0


def build_apns_live_activity_payload(
    envelope: PushDeliveryEnvelope,
    *,
    now_unix: float,
) -> dict[str, Any]:
    """Build an APNs `apns-push-type: liveactivity` payload matching iOS `SessionActivityState` 1:1.

    Supports `"start"` (iOS 17.2+ Push-to-Start), `"update"` (single- or multi-session), and `"end"`.
    Hard privacy invariant: when `envelope.encrypted_device` is True, never reads session title,
    body, agent info, or todo progress — emits generic content-free constants only.
    """
    ts = int(now_unix)
    la = envelope.live_activity or {}
    event_type = envelope.event_type
    is_encrypted = envelope.encrypted_device or bool(la.get("encrypted"))

    if event_type in ("started", "progress"):
        phase = "running"
        apns_event = "update"
        dismissal_date: int | None = None
    elif event_type == "approval":
        phase = "waiting_approval"
        apns_event = "update"
        dismissal_date = None
    elif event_type == "question":
        phase = "waiting_question"
        apns_event = "update"
        dismissal_date = None
    elif event_type == "interrupted":
        phase = "completed"
        apns_event = "end"
        # Immediately dismiss the island on manual interrupt (never linger 5 min as "completed").
        dismissal_date = ts
    elif event_type == "error":
        phase = "error"
        apns_event = "end"
        dismissal_date = ts + LIVE_ACTIVITY_DISMISS_AFTER_SECONDS
    else:
        phase = "completed"
        apns_event = "end"
        dismissal_date = ts + LIVE_ACTIVITY_DISMISS_AFTER_SECONDS

    phase_override = la.get("phase_override")
    if isinstance(phase_override, str) and phase_override.strip():
        phase = normalize_phase(phase_override)

    apns_event_override = la.get("apns_event_override")
    if apns_event_override == "start":
        apns_event = "start"
        dismissal_date = None
    elif apns_event_override == "update":
        apns_event = "update"
        dismissal_date = None
    elif apns_event_override == "end":
        apns_event = "end"
        dismissal_date = ts if event_type == "interrupted" else ts + LIVE_ACTIVITY_DISMISS_AFTER_SECONDS

    started_at = float(la.get("started_at_epoch") or 0.0)
    display_title = ENCRYPTED_LIVE_ACTIVITY_TITLE
    detail_text: str | None = None

    if is_encrypted:
        # Ultra-minimal E2EE Live Activity: show only "已加密" with no explanatory banner or todo counts.
        content_state: dict[str, Any] = {
            "phase": phase,
            "title": ENCRYPTED_LIVE_ACTIVITY_TITLE,
            "detail": None,
            "todo_done": 0,
            "todo_total": 0,
            "started_at_epoch": started_at,
            "updated_at_epoch": float(ts),
            "encrypted": True,
        }
    else:
        stored_title = str(la.get("title") or "").strip()
        fallback_title = envelope.title.strip() or DEFAULT_NORMAL_TITLES.get(event_type, FALLBACK_TITLE)
        display_title = _truncate_live_activity_text(stored_title or fallback_title, 80)
        todo_done = max(0, int(la.get("todo_done") or 0))
        todo_total = max(0, int(la.get("todo_total") or 0))
        raw_la_detail = str(la.get("detail") or "").strip()
        raw_body = (envelope.body or "").strip()

        if event_type == "interrupted" and apns_event == "end":
            todo_done = 0
            todo_total = 0
            detail_text = None
        elif event_type in ("started", "progress") or (apns_event == "update" and phase == "running"):
            if todo_total > 0 and todo_done > todo_total:
                todo_done = todo_total
            raw_progress_detail = raw_la_detail or (raw_body if event_type == "progress" else "")
            detail_text = _truncate_live_activity_text(raw_progress_detail, 100) if raw_progress_detail else None
        else:
            if phase == "completed" and todo_total > 0:
                todo_done = todo_total
            raw_detail = raw_la_detail or raw_body
            if raw_detail:
                detail_text = _truncate_live_activity_text(raw_detail, 100)
            elif phase == "waiting_approval":
                detail_text = "Agent 等待你的确认 · 轻点前往审批"
            elif phase == "waiting_question":
                detail_text = "Agent 有个问题 · 轻点查看并回复"
            elif phase == "error":
                detail_text = "执行出错 · 轻点查看详情"
            elif todo_total > 0:
                detail_text = f"全部 {todo_total} 项步骤已完成 · 轻点查看回复"
            else:
                detail_text = "回复已完成 · 轻点查看结果"

        content_state = {
            "phase": phase,
            "title": display_title,
            "detail": detail_text,
            "todo_done": todo_done,
            "todo_total": todo_total,
            "started_at_epoch": started_at,
            "updated_at_epoch": float(ts),
            "encrypted": False,
        }

    # Optional multi-session rows + overflow count (strictly per-row E2EE sanitized).
    raw_sessions = la.get("sessions")
    if isinstance(raw_sessions, list):
        is_multi_row = len(raw_sessions) > 1
        sanitized_rows = []
        for row in raw_sessions[:3]:
            if not isinstance(row, dict):
                continue
            if is_encrypted or bool(row.get("encrypted")):
                row = {**row, "encrypted": True}
            sanitized_rows.append(to_apns_session_item(row, compact=is_multi_row))
        content_state["sessions"] = sanitized_rows
        total_active = la.get("total_active_count")
        content_state["total_active_count"] = (
            max(len(sanitized_rows), int(total_active))
            if isinstance(total_active, int)
            else len(sanitized_rows)
        )

    raw_focus = la.get("alert_focus")
    if isinstance(raw_focus, dict) and raw_focus:
        content_state["alert_focus"] = _sanitize_live_activity_alert_focus(
            raw_focus,
            fallback_device_id=envelope.device_id,
            is_encrypted=is_encrypted,
        )

    aps: dict[str, Any] = {
        "timestamp": ts,
        "event": apns_event,
        "content-state": content_state,
    }
    if apns_event == "start":
        aps["attributes-type"] = "SessionActivityAttributes"
        raw_attrs = la.get("attributes") if isinstance(la.get("attributes"), dict) else {}
        aps["attributes"] = _sanitize_live_activity_attributes(
            raw_attrs,
            fallback_device_id=envelope.device_id,
            fallback_device_name=str(la.get("device_name") or ""),
            fallback_started_at=started_at or float(ts),
            is_encrypted=is_encrypted,
        )
        aps["stale-date"] = ts + LIVE_ACTIVITY_STALE_AFTER_SECONDS
        raw_rel = la.get("relevance_score")
        aps["relevance-score"] = (
            float(raw_rel)
            if isinstance(raw_rel, (int, float))
            else _default_relevance_score(event_type, phase)
        )
    elif apns_event == "update":
        if isinstance(raw_sessions, list) or la.get("stale_date_enabled"):
            aps["stale-date"] = ts + LIVE_ACTIVITY_STALE_AFTER_SECONDS
            raw_rel = la.get("relevance_score")
            aps["relevance-score"] = (
                float(raw_rel)
                if isinstance(raw_rel, (int, float))
                else _default_relevance_score(event_type, phase)
            )

    if apns_event in ("start", "update"):
        raw_alert = la.get("alert")
        if isinstance(raw_alert, dict) and raw_alert:
            raw_sound = str(raw_alert.get("sound") or "").strip()
            if is_encrypted:
                # Hard E2EE redline: encrypted devices never expand on started/progress/interrupted
                # and never emit plaintext in `aps.alert`.
                if event_type not in LIVE_ACTIVITY_ONLY_EVENTS:
                    aps["alert"] = {
                        "title": ENCRYPTED_PUSH_TITLE,
                        "body": GENERIC_ENCRYPTED_ALERTS.get(event_type, FALLBACK_ENCRYPTED_ALERT),
                        "sound": "default" if raw_sound == "default" else LIVE_ACTIVITY_SILENT_SOUND,
                    }
            else:
                raw_alert_title = str(raw_alert.get("title") or "").strip()
                raw_alert_body = str(raw_alert.get("body") or "").strip()
                alert_title = _truncate_live_activity_text(raw_alert_title or display_title, 80)
                fallback_body = detail_text or str(la.get("device_name") or "").strip() or display_title
                alert_body = _truncate_live_activity_text(raw_alert_body or fallback_body, 120)
                aps["alert"] = {
                    "title": alert_title,
                    "body": alert_body,
                    "sound": raw_sound or LIVE_ACTIVITY_SILENT_SOUND,
                }
    elif dismissal_date is not None:
        aps["dismissal-date"] = dismissal_date
    return {"aps": aps}


JPUSH_MAX_TTL_SECONDS = 864_000


def _jpush_sendno(job_id: str) -> int:
    """Deterministic positive 31-bit integer sendno derived from job_id for JPush log correlation."""
    digest = hashlib.sha256(f"aa-jpush:{job_id}".encode()).digest()
    return (int.from_bytes(digest[:4], "big") & 0x7FFFFFFF) or 1


def build_jpush_payload(
    notice: PushNotice,
    *,
    platform: str,
    registration_id: str,
    job_id: str,
    apns_production: bool = True,
    android_channel_high: str = "aa_alerts",
    android_channel_default: str = "aa_activity",
    third_party_channel: dict[str, Any] | None = None,
    classification: int | None = None,
) -> dict[str, Any]:
    """Build a JPush REST API v3 push payload targeting one Android or iOS registration_id."""
    if platform not in ("android", "ios"):
        raise ValueError(f"JPush supports 'android' and 'ios' platforms, got {platform!r}")

    extras: dict[str, Any] = {f"aa_{key}": value for key, value in _custom_data(notice).items()}
    if notice.silent:
        extras["aa_silent"] = "1"
    ttl = max(0, min(JPUSH_MAX_TTL_SECONDS, notice.ttl_seconds))
    options: dict[str, Any] = {
        "time_to_live": ttl,
        "sendno": _jpush_sendno(job_id),
    }

    if platform == "android":
        use_high = notice.high_priority and notice.event_type != "question"
        android_notification: dict[str, Any] = {
            "alert": notice.body or notice.title,
            "title": notice.title,
            "channel_id": android_channel_high if use_high else android_channel_default,
            "priority": 1 if use_high else 0,
            "extras": extras,
        }
        if classification is not None:
            options["classification"] = classification
        if third_party_channel:
            options["third_party_channel"] = third_party_channel
        notification: dict[str, Any] = {"android": android_notification}
    else:
        ios_alert: dict[str, str] = {"title": notice.title}
        if notice.body is not None:
            ios_alert["body"] = notice.body
        ios_notification: dict[str, Any] = {
            "alert": ios_alert,
            "sound": LIVE_ACTIVITY_SILENT_SOUND if notice.silent else "default",
            "badge": "+1",
            "thread-id": notice.thread_id,
            "interruption-level": _interruption_level(notice.event_type),
            "extras": extras,
        }
        if notice.agent_id is not None or notice.device_color is not None:
            ios_notification["mutable-content"] = True
        options["apns_production"] = apns_production
        notification = {"ios": ios_notification}

    return {
        "platform": [platform],
        "audience": {"registration_id": [registration_id]},
        "notification": notification,
        "options": options,
    }


def _web_push_url(notice: PushNotice) -> str:
    if not notice.encrypted_device and notice.room_id is not None:
        room_segment = quote(notice.room_id, safe="")
        return f"/groups/{room_segment}"
    device_segment = quote(notice.device_id, safe="")
    if not notice.encrypted_device and notice.session_id is not None:
        session_segment = quote(notice.session_id, safe="")
        return f"/sessions/{device_segment}/{session_segment}"
    return f"/devices/{device_segment}"


def build_web_push_payload(notice: PushNotice) -> dict[str, Any]:
    """Build the JSON payload delivered to the Web/PWA Service Worker."""
    tag = (
        f"aa-ev-{notice.event_id}"
        if notice.event_id is not None
        else (notice.collapse_key or f"aa-{notice.event_type}-{_short_hash(notice.thread_id)}")
    )
    payload: dict[str, Any] = {
        "v": PUSH_PAYLOAD_VERSION,
        "title": notice.title,
        "event_type": notice.event_type,
        "encrypted": notice.encrypted_device,
        "tag": tag,
        "url": _web_push_url(notice),
    }
    if notice.device_id or notice.room_id is None:
        payload["device_id"] = notice.device_id
    if not notice.encrypted_device and notice.room_id is not None:
        payload["room_id"] = notice.room_id
    if not notice.encrypted_device and notice.deep_link is not None:
        payload["deep_link"] = notice.deep_link
    if notice.event_id is not None:
        payload["event_id"] = notice.event_id
    if notice.silent:
        payload["silent"] = True
    if notice.body is not None:
        payload["body"] = notice.body
    if notice.session_id is not None:
        payload["session_id"] = notice.session_id
    if not notice.encrypted_device and notice.agent_id is not None:
        payload["agent_id"] = notice.agent_id
    if notice.device_color is not None:
        payload["device_color"] = notice.device_color
    if notice.user_id is not None:
        payload["user_id"] = notice.user_id
    if notice.client_id is not None:
        payload["client_id"] = notice.client_id
    if notice.subscription_version is not None:
        payload["subscription_version"] = notice.subscription_version
    return payload
