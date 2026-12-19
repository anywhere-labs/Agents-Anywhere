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

from aa_control.core.push import (
    DEFAULT_NORMAL_TITLES,
    ENCRYPTED_LIVE_ACTIVITY_TITLE,
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    HIGH_PRIORITY_EVENTS,
    LIVE_ACTIVITY_SILENT_SOUND,
    PUSH_PAYLOAD_VERSION,
    PUSH_TTL_SECONDS,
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


def _short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def build_notice(envelope: PushDeliveryEnvelope) -> PushNotice:
    event_type = envelope.event_type
    high_priority = event_type in HIGH_PRIORITY_EVENTS
    ttl_seconds = PUSH_TTL_SECONDS.get(event_type, DEFAULT_TTL_SECONDS)

    device_color = (envelope.device_color or "").strip() or None
    if envelope.encrypted_device:
        body = GENERIC_ENCRYPTED_ALERTS.get(event_type, FALLBACK_ENCRYPTED_ALERT)
        return PushNotice(
            title=ENCRYPTED_PUSH_TITLE,
            body=body,
            event_type=event_type,
            device_id=envelope.device_id,
            session_id=None,
            encrypted_device=True,
            high_priority=high_priority,
            ttl_seconds=ttl_seconds,
            # Generic notices are interchangeable: keep only the latest per device + event type.
            collapse_key=f"aa-{event_type}-{_short_hash(envelope.device_id)}",
            thread_id=f"device:{envelope.device_id}",
            agent_id=None,
            device_color=device_color,
        )

    default_title = DEFAULT_NORMAL_TITLES.get(event_type, FALLBACK_TITLE)
    title = envelope.title.strip() or default_title
    body = (envelope.body or "").strip() or None
    session_id = envelope.session_id or None
    agent_id = (envelope.agent_id or "").strip() or None
    collapse_key: str | None = None
    if event_type == "activity":
        # Progress updates for the same session replace each other; approvals and errors stack.
        collapse_key = f"aa-activity-{_short_hash(session_id or envelope.device_id)}"
    thread_id = f"session:{session_id}" if session_id else f"device:{envelope.device_id}"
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
    )


def _custom_data(notice: PushNotice) -> dict[str, Any]:
    data: dict[str, Any] = {
        "v": PUSH_PAYLOAD_VERSION,
        "event_type": notice.event_type,
        "device_id": notice.device_id,
        "encrypted": notice.encrypted_device,
    }
    if notice.session_id is not None:
        data["session_id"] = notice.session_id
    if not notice.encrypted_device and notice.agent_id is not None:
        data["agent_id"] = notice.agent_id
    if notice.device_color is not None:
        data["device_color"] = notice.device_color
    return data


def build_apns_payload(notice: PushNotice) -> dict[str, Any]:
    alert: dict[str, str] = {"title": notice.title}
    if notice.body is not None:
        alert["body"] = notice.body
    aps: dict[str, Any] = {
        "alert": alert,
        "sound": "default",
        "thread-id": notice.thread_id,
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


def build_apns_live_activity_payload(
    envelope: PushDeliveryEnvelope,
    *,
    now_unix: float,
) -> dict[str, Any]:
    """Build an APNs `apns-push-type: liveactivity` payload matching iOS `SessionActivityState` 1:1.

    Hard privacy invariant: when `envelope.encrypted_device` is True, never reads session title,
    body, agent info, or todo progress — emits generic content-free constants only.
    """
    ts = int(now_unix)
    la = envelope.live_activity or {}
    event_type = envelope.event_type
    is_encrypted = envelope.encrypted_device or bool(la.get("encrypted"))

    if event_type == "progress":
        phase = "running"
        apns_event = "update"
        dismissal_date: int | None = None
    elif event_type == "approval":
        phase = "waiting_approval"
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

    apns_event_override = la.get("apns_event_override")
    if apns_event_override == "update":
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

        if event_type == "interrupted":
            todo_done = 0
            todo_total = 0
            detail_text = None
        elif event_type == "progress":
            if todo_total > 0 and todo_done > todo_total:
                todo_done = todo_total
            raw_progress_detail = raw_la_detail or raw_body
            detail_text = _truncate_live_activity_text(raw_progress_detail, 100) if raw_progress_detail else None
        else:
            if phase == "completed" and todo_total > 0:
                todo_done = todo_total
            raw_detail = raw_body or raw_la_detail
            if raw_detail:
                detail_text = _truncate_live_activity_text(raw_detail, 100)
            elif phase == "waiting_approval":
                detail_text = "Agent 等待你的确认 · 轻点前往审批"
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

    aps: dict[str, Any] = {
        "timestamp": ts,
        "event": apns_event,
        "content-state": content_state,
    }
    if apns_event == "update":
        raw_alert = la.get("alert")
        if isinstance(raw_alert, dict) and raw_alert:
            raw_sound = str(raw_alert.get("sound") or "").strip()
            if is_encrypted:
                # Hard E2EE redline: encrypted devices never expand on progress and never emit plaintext in `aps.alert`.
                if event_type != "progress":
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

    extras = {f"aa_{key}": value for key, value in _custom_data(notice).items()}
    ttl = max(0, min(JPUSH_MAX_TTL_SECONDS, notice.ttl_seconds))
    options: dict[str, Any] = {
        "time_to_live": ttl,
        "sendno": _jpush_sendno(job_id),
    }

    if platform == "android":
        android_notification: dict[str, Any] = {
            "alert": notice.body or notice.title,
            "title": notice.title,
            "channel_id": android_channel_high if notice.high_priority else android_channel_default,
            "priority": 1 if notice.high_priority else 0,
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
            "sound": "default",
            "badge": "+1",
            "thread-id": notice.thread_id,
            "interruption-level": "time-sensitive" if notice.high_priority else "active",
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
    device_segment = quote(notice.device_id, safe="")
    if not notice.encrypted_device and notice.session_id is not None:
        session_segment = quote(notice.session_id, safe="")
        return f"/sessions/{device_segment}/{session_segment}"
    return f"/devices/{device_segment}"


def build_web_push_payload(notice: PushNotice) -> dict[str, Any]:
    """Build the JSON payload delivered to the Web/PWA Service Worker."""
    payload: dict[str, Any] = {
        "v": PUSH_PAYLOAD_VERSION,
        "title": notice.title,
        "event_type": notice.event_type,
        "device_id": notice.device_id,
        "encrypted": notice.encrypted_device,
        "tag": notice.collapse_key or f"aa-{notice.event_type}-{_short_hash(notice.thread_id)}",
        "url": _web_push_url(notice),
    }
    if notice.body is not None:
        payload["body"] = notice.body
    if notice.session_id is not None:
        payload["session_id"] = notice.session_id
    if not notice.encrypted_device and notice.agent_id is not None:
        payload["agent_id"] = notice.agent_id
    if notice.device_color is not None:
        payload["device_color"] = notice.device_color
    return payload
