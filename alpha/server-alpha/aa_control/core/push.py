"""Push notification constants shared by the enqueue service and platform senders.

Hard privacy invariant: notices about encrypted devices carry only the fixed,
content-free texts below. Senders rebuild encrypted payloads from these
constants instead of trusting whatever title/body the queued job holds.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

from cryptography.hazmat.primitives.asymmetric import ec

from aa_control.core.models import PushEventType

ENCRYPTED_PUSH_TITLE = "Agents Anywhere"
ENCRYPTED_LIVE_ACTIVITY_TITLE = "已加密"

GENERIC_ENCRYPTED_ALERTS: dict[PushEventType, str] = {
    "started": "加密设备有新动态，请打开客户端查看。",
    "progress": "加密设备有新动态，请打开客户端查看。",
    "approval": "您有一条待处理的审批请求，请打开客户端查看。",
    "question": "您有一条待查看的 Agent 提问，请打开客户端查看。",
    "activity": "加密设备有新动态，请打开客户端查看。",
    "error": "加密设备有状态提醒，请打开客户端查看。",
    "interrupted": "加密设备有新动态，请打开客户端查看。",
}

DEFAULT_NORMAL_TITLES: dict[PushEventType, str] = {
    "started": "正在处理对话",
    "progress": "正在处理对话",
    "approval": "待处理审批",
    "question": "Agent 提问",
    "activity": "会话更新",
    "error": "运行异常",
    "interrupted": "会话已停止",
}

# How long APNs / JPush / Web Push keep an undelivered notice before dropping it.
PUSH_TTL_SECONDS: dict[PushEventType, int] = {
    "started": 600,
    "progress": 600,
    "approval": 24 * 3600,
    "question": 24 * 3600,
    "activity": 3600,
    "error": 24 * 3600,
    "interrupted": 600,
}

# Approvals and errors wake the device immediately; activity and non-blocking questions are less intrusive.
HIGH_PRIORITY_EVENTS: frozenset[PushEventType] = frozenset({"approval", "error"})

# Live Activity-only events never fan out to alert push channels (APNs alert / JPush / Web Push).
LIVE_ACTIVITY_ONLY_EVENTS: frozenset[PushEventType] = frozenset({"started", "progress", "interrupted"})

# Events eligible to start a brand-new iOS 17.2+ Live Activity via APNs Push-to-Start.
PUSH_TO_START_EVENTS: frozenset[PushEventType] = frozenset({"started", "progress", "approval", "question"})

# Bundled 50 ms silent CAF audio in iOS app bundle root; required to expand Dynamic Island without ringing.
LIVE_ACTIVITY_SILENT_SOUND = "aa-silent.caf"
# Two-step terminal Live Activity flow: `update` with `aps.alert` expands the island first, then `end` follows +5s later.
LIVE_ACTIVITY_DELAYED_END_SECONDS = 5.0
# Per-activity cooldown between silent `progress` alert expansions so rapid todo updates don't block top-of-screen taps.
LIVE_ACTIVITY_PROGRESS_ALERT_COOLDOWN_SECONDS = 5
# APNs Live Activity staleness threshold (4 hours).
LIVE_ACTIVITY_STALE_AFTER_SECONDS = 14_400
# Per-(user, client, device, session) suppression window after user manually dismisses a Live Activity.
LIVE_ACTIVITY_DISMISSAL_SUPPRESSION_SECONDS = 600
# Single-flight lock while Push-to-Start is spawning a new Live Activity for a client.
LIVE_ACTIVITY_PTS_INFLIGHT_SECONDS = 15
# Backoff window after APNs returns 429 on Push-to-Start.
LIVE_ACTIVITY_PTS_RATE_LIMIT_SECONDS = 60
# Stable event_id deduplication TTL (15 minutes).
PUSH_EVENT_DEDUP_TTL_SECONDS = 900
FALLBACK_ENCRYPTED_ALERT = "加密设备有新动态，请打开客户端查看。"

PUSH_PAYLOAD_VERSION = 1
_OPAQUE_ENCRYPTED_EVENT_ID_RE = re.compile(r"^enc:[0-9a-f]{16,64}$")


def sanitize_encrypted_event_id(device_id: str, event_id: str | None) -> str | None:
    """Preserve already-opaque `enc:<hex>` IDs or irreversibly hash raw IDs so E2EE never leaks identifiers."""
    if not event_id:
        return None
    cleaned = event_id.strip()
    if not cleaned:
        return None
    if _OPAQUE_ENCRYPTED_EVENT_ID_RE.match(cleaned):
        return cleaned
    digest = hashlib.sha256(f"{device_id}:{cleaned}".encode()).hexdigest()[:24]
    return f"enc:{digest}"


def build_encrypted_event_id(device_salt: str, raw_event_id: str) -> str:
    """Compute the canonical E2EE opaque event_id (`enc:<sha256_24>`) matching the shared contract."""
    digest = hashlib.sha256(f"{device_salt}:{raw_event_id}".encode()).hexdigest()[:24]
    return f"enc:{digest}"


def live_activity_session_hash(device_id: str, session_id: str) -> str:
    """Compute an irreversible per-device session digest for mixed-mode Live Activity routing without storing plaintext."""
    return hashlib.sha256(f"{device_id}:{session_id}".encode()).hexdigest()[:24]


def _sanitize_encrypted_session_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "device_id": str(row.get("device_id") or ""),
        "device_name": str(row.get("device_name") or ""),
        "device_color": row.get("device_color"),
        "session_id": None,
        "agent_id": None,
        "agent_name": None,
        "title": ENCRYPTED_LIVE_ACTIVITY_TITLE,
        "detail": None,
        "phase": str(row.get("phase") or "running"),
        "todo_done": 0,
        "todo_total": 0,
        "started_at_epoch": float(row.get("started_at_epoch") or 0.0),
        "encrypted": True,
    }


def sanitize_encrypted_push_job(job: dict[str, Any]) -> dict[str, Any]:
    """Rebuild an encrypted push job (including nested `live_activity` and `fallback_alert_job`) from fixed constants.

    Shared by `PushService` (before writing to Redis) and `PushRetryWorker` (before sending, retrying, or
    dead-lettering) so plaintext never touches Redis or APNs even on mode-transition or malformed-job paths.
    """
    raw_la = job.get("live_activity") if isinstance(job.get("live_activity"), dict) else None
    is_encrypted = bool(job.get("encrypted_device")) or bool(raw_la and raw_la.get("encrypted"))
    if not is_encrypted:
        return job

    event_type = str(job.get("event_type") or "activity")
    device_id = str(job.get("device_id") or "")
    generic_body = GENERIC_ENCRYPTED_ALERTS.get(event_type, FALLBACK_ENCRYPTED_ALERT)  # type: ignore[arg-type]
    safe_event_id = sanitize_encrypted_event_id(
        device_id,
        job.get("event_id") if isinstance(job.get("event_id"), str) else None,
    )
    sanitized: dict[str, Any] = {
        "job_id": str(job.get("job_id") or ""),
        "client_id": str(job.get("client_id") or ""),
        "platform": str(job.get("platform") or ""),
        "push_token": str(job.get("push_token") or ""),
        "device_id": device_id,
        "event_type": event_type,
        "encrypted_device": True,
        "title": ENCRYPTED_PUSH_TITLE,
        "body": generic_body,
        "session_id": None,
        "agent_id": None,
        "attempt": int(job.get("attempt", 0)),
    }
    if isinstance(job.get("user_id"), str) and job["user_id"]:
        sanitized["user_id"] = job["user_id"]
    if "push_token_version" in job:
        raw_ver = job.get("push_token_version")
        sanitized["push_token_version"] = str(raw_ver) if raw_ver is not None else ""
    if safe_event_id is not None:
        sanitized["event_id"] = safe_event_id
    if bool(job.get("silent")):
        sanitized["silent"] = True
    if isinstance(job.get("apns_environment"), str) and job["apns_environment"]:
        sanitized["apns_environment"] = job["apns_environment"]
    if job.get("device_color") is not None:
        sanitized["device_color"] = job.get("device_color")
    if job.get("created_at") is not None:
        sanitized["created_at"] = job.get("created_at")
    if job.get("last_error") is not None:
        sanitized["last_error"] = job.get("last_error")
    if job.get("schema_version") is not None:
        sanitized["schema_version"] = int(job["schema_version"])

    if raw_la is not None:
        apns_override = raw_la.get("apns_event_override")
        clean_la: dict[str, Any] = {
            "user_id": str(raw_la.get("user_id") or ""),
            "activity_id": str(raw_la.get("activity_id") or ""),
            "device_name": str(raw_la.get("device_name") or ""),
            "encrypted": True,
            "title": None,
            "detail": None,
            "started_at_epoch": float(raw_la.get("started_at_epoch") or 0.0),
            "todo_done": 0,
            "todo_total": 0,
            "apns_environment": str(raw_la.get("apns_environment") or "production"),
        }
        if apns_override in ("start", "update", "end"):
            clean_la["apns_event_override"] = apns_override
        if bool(raw_la.get("push_to_start")):
            clean_la["push_to_start"] = True
        if "registration_id" in raw_la:
            raw_reg_id = raw_la.get("registration_id")
            clean_la["registration_id"] = str(raw_reg_id) if raw_reg_id is not None else ""
        if isinstance(raw_la.get("attributes"), dict):
            raw_attrs = raw_la["attributes"]
            clean_la["attributes"] = {
                "device_id": str(raw_attrs.get("device_id") or device_id),
                "device_name": str(raw_attrs.get("device_name") or raw_la.get("device_name") or ""),
                "device_color": raw_attrs.get("device_color"),
                "session_id": None,
                "agent_id": None,
                "agent_name": None,
                "encrypted": True,
                "started_at_epoch": float(raw_attrs.get("started_at_epoch") or raw_la.get("started_at_epoch") or 0.0),
            }
        if isinstance(raw_la.get("sessions"), list):
            clean_la["sessions"] = [
                _sanitize_encrypted_session_row(row)
                for row in raw_la["sessions"]
                if isinstance(row, dict)
            ]
        if isinstance(raw_la.get("total_active_count"), int):
            clean_la["total_active_count"] = max(0, int(raw_la["total_active_count"]))
        if isinstance(raw_la.get("alert_focus"), dict):
            raw_af = raw_la["alert_focus"]
            clean_la["alert_focus"] = {
                "device_id": str(raw_af.get("device_id") or device_id),
                "session_id": None,
                "event_type": str(raw_af.get("event_type") or event_type),
                "title": ENCRYPTED_LIVE_ACTIVITY_TITLE,
                "detail": None,
                "encrypted": True,
            }
        if isinstance(raw_la.get("relevance_score"), (int, float)):
            clean_la["relevance_score"] = float(raw_la["relevance_score"])
        if isinstance(raw_la.get("expected_activity_version"), str) and raw_la["expected_activity_version"]:
            clean_la["expected_activity_version"] = raw_la["expected_activity_version"]
        if bool(raw_la.get("require_absent")):
            clean_la["require_absent"] = True
        if bool(raw_la.get("delete_on_success")):
            clean_la["delete_on_success"] = True
        delayed_end = raw_la.get("delayed_end_after_seconds")
        if isinstance(delayed_end, (int, float)) and delayed_end > 0:
            clean_la["delayed_end_after_seconds"] = float(delayed_end)
        raw_alert = raw_la.get("alert")
        if (
            event_type not in LIVE_ACTIVITY_ONLY_EVENTS
            and apns_override != "end"
            and isinstance(raw_alert, dict)
            and raw_alert
        ):
            raw_sound = str(raw_alert.get("sound") or "").strip()
            clean_la["alert"] = {
                "title": ENCRYPTED_PUSH_TITLE,
                "body": generic_body,
                "sound": "default" if raw_sound == "default" else LIVE_ACTIVITY_SILENT_SOUND,
            }
        sanitized["live_activity"] = clean_la

    raw_fallback = job.get("fallback_alert_job")
    if isinstance(raw_fallback, dict):
        fb = dict(raw_fallback)
        fb["encrypted_device"] = True
        sanitized["fallback_alert_job"] = sanitize_encrypted_push_job(fb)

    if bool(job.get("fallback_only")):
        sanitized["fallback_only"] = True
    if bool(job.get("schedule_end_only")):
        sanitized["schedule_end_only"] = True
        if job.get("deliver_at_unix") is not None:
            sanitized["deliver_at_unix"] = float(job["deliver_at_unix"])
        raw_end = job.get("end_job")
        if isinstance(raw_end, dict):
            ej = dict(raw_end)
            ej["encrypted_device"] = True
            sanitized["end_job"] = sanitize_encrypted_push_job(ej)
    if bool(job.get("schedule_retry_only")):
        sanitized["schedule_retry_only"] = True
        if job.get("deliver_at_unix") is not None:
            sanitized["deliver_at_unix"] = float(job["deliver_at_unix"])
        if job.get("retry_dedup_id") is not None:
            sanitized["retry_dedup_id"] = str(job["retry_dedup_id"])
        raw_retry = job.get("retry_job")
        if isinstance(raw_retry, dict):
            rj = dict(raw_retry)
            rj["encrypted_device"] = True
            sanitized["retry_job"] = sanitize_encrypted_push_job(rj)

    return sanitized

# Exact 16-swatch categorical palette shared with web-v3's `DEVICE_COLOR_PALETTE` / `resolveDeviceColor`.
# The first 8 primary swatches are kept in fixed order for deterministic fallback hashing.
DEFAULT_DEVICE_COLOR_COUNT = 8
DEVICE_COLOR_PALETTE: tuple[str, ...] = (
    "emerald",
    "blue",
    "violet",
    "amber",
    "rose",
    "orange",
    "green",
    "crimson",
    "teal",
    "cyan",
    "sky",
    "indigo",
    "purple",
    "fuchsia",
    "lime",
    "yellow",
)


def resolve_device_color_id(device_id: str, custom_color: str | None = None) -> str:
    """Resolve a device's palette ID identically to web-v3's `resolveDeviceColor`."""
    if custom_color and custom_color in DEVICE_COLOR_PALETTE:
        return custom_color
    h = 0
    for ch in device_id:
        h = (h * 31 + ord(ch)) & 0xFFFFFFFF
    return DEVICE_COLOR_PALETTE[h % DEFAULT_DEVICE_COLOR_COUNT]

MAX_WEB_PUSH_ENDPOINT_LEN = 1500
MAX_WEB_PUSH_TOKEN_LEN = 2048
MAX_MOBILE_PUSH_TOKEN_LEN = 512


@dataclass(frozen=True, slots=True)
class WebPushSubscription:
    """Validated browser PushSubscription ready for RFC 8291 encryption."""

    endpoint: str
    p256dh: bytes
    auth: bytes

    def to_storage_json(self) -> str:
        return json.dumps(
            {
                "endpoint": self.endpoint,
                "keys": {
                    "p256dh": b64url_encode(self.p256dh),
                    "auth": b64url_encode(self.auth),
                },
            },
            separators=(",", ":"),
        )


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(value: str, *, field_name: str) -> bytes:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{field_name} must be non-empty")
    padding = "=" * (-len(cleaned) % 4)
    try:
        return base64.urlsafe_b64decode(cleaned + padding)
    except (ValueError, binascii.Error):
        raise ValueError(f"{field_name} is not valid base64url") from None


def validate_web_push_subscription(
    *,
    endpoint: str,
    p256dh: str,
    auth: str,
) -> WebPushSubscription:
    """Validate an HTTPS Web Push endpoint and its P-256 ECDH / auth secret keys."""
    cleaned_endpoint = endpoint.strip()
    if not cleaned_endpoint or len(cleaned_endpoint) > MAX_WEB_PUSH_ENDPOINT_LEN:
        raise ValueError("Web Push endpoint must be a non-empty HTTPS URL")
    parsed = urlparse(cleaned_endpoint)
    if parsed.scheme != "https" or not parsed.netloc or not parsed.hostname:
        raise ValueError("Web Push endpoint must use https:// with a valid host")
    if parsed.username or parsed.password:
        raise ValueError("Web Push endpoint must not contain user credentials")

    p256dh_bytes = b64url_decode(p256dh, field_name="keys.p256dh")
    if len(p256dh_bytes) != 65 or p256dh_bytes[0] != 0x04:
        raise ValueError("keys.p256dh must be a 65-byte uncompressed P-256 public key")
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh_bytes)
    except ValueError:
        raise ValueError("keys.p256dh is not a valid point on P-256") from None

    auth_bytes = b64url_decode(auth, field_name="keys.auth")
    if len(auth_bytes) != 16:
        raise ValueError("keys.auth must decode to 16 bytes")

    sub = WebPushSubscription(endpoint=cleaned_endpoint, p256dh=p256dh_bytes, auth=auth_bytes)
    if len(sub.to_storage_json()) > MAX_WEB_PUSH_TOKEN_LEN:
        raise ValueError("Web Push subscription exceeds maximum stored size")
    return sub


def parse_web_push_subscription_json(raw: str) -> WebPushSubscription:
    """Decode and validate a stored Web Push subscription JSON string."""
    try:
        data = json.loads(raw)
    except ValueError:
        raise ValueError("Web Push subscription is not valid JSON") from None
    if not isinstance(data, dict):
        raise ValueError("Web Push subscription must be a JSON object")
    endpoint = data.get("endpoint")
    keys = data.get("keys")
    if not isinstance(endpoint, str) or not isinstance(keys, dict):
        raise ValueError("Web Push subscription must contain endpoint and keys")
    p256dh = keys.get("p256dh")
    auth = keys.get("auth")
    if not isinstance(p256dh, str) or not isinstance(auth, str):
        raise ValueError("Web Push subscription keys must contain p256dh and auth")
    return validate_web_push_subscription(endpoint=endpoint, p256dh=p256dh, auth=auth)


def validate_mobile_push_token(raw: str) -> str:
    """Validate a native mobile push token (JPush registration_id or APNs device token)."""
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > MAX_MOBILE_PUSH_TOKEN_LEN:
        raise ValueError("push_token must be a non-empty string up to 512 characters")
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise ValueError("push_token must not contain whitespace or control characters")
    return cleaned
