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
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    HIGH_PRIORITY_EVENTS,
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


def _short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def build_notice(envelope: PushDeliveryEnvelope) -> PushNotice:
    event_type = envelope.event_type
    high_priority = event_type in HIGH_PRIORITY_EVENTS
    ttl_seconds = PUSH_TTL_SECONDS.get(event_type, DEFAULT_TTL_SECONDS)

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
        )

    default_title = DEFAULT_NORMAL_TITLES.get(event_type, FALLBACK_TITLE)
    title = envelope.title.strip() or default_title
    body = (envelope.body or "").strip() or None
    session_id = envelope.session_id or None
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
    return {"aps": aps, "aa": _custom_data(notice)}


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
    return payload
