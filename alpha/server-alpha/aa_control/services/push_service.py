from __future__ import annotations

import hashlib
import secrets
import time
from typing import Any

from loguru import logger

from aa_control.core.errors import ForbiddenError, NotFoundError, ValidationError
from aa_control.core.live_activity_merge import (
    event_type_to_phase,
    is_category_enabled,
    merge_live_activity_sessions,
    order_live_activity_sessions,
    sanitize_tracked_session,
    to_apns_session_item,
)
from aa_control.core.models import (
    AndroidPushRoute,
    IosPushRoute,
    MobilePushPlatform,
    PushNotificationAck,
    PushNotificationRequest,
    PushPreferencesResponse,
    PutLiveActivityStartTokenRequest,
    PutLiveActivityTokenRequest,
    PutMobilePushTokenRequest,
    PutPushPreferencesRequest,
    PutWebPushSubscriptionRequest,
)
from aa_control.core.push import (
    DEFAULT_NORMAL_TITLES,
    ENCRYPTED_LIVE_ACTIVITY_TITLE,
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    LIVE_ACTIVITY_DELAYED_END_SECONDS,
    LIVE_ACTIVITY_ONLY_EVENTS,
    LIVE_ACTIVITY_PROGRESS_ALERT_COOLDOWN_SECONDS,
    LIVE_ACTIVITY_SILENT_SOUND,
    PUSH_EVENT_DEDUP_TTL_SECONDS,
    PUSH_TO_START_EVENTS,
    live_activity_session_hash,
    resolve_device_color_id,
    sanitize_encrypted_event_id,
    sanitize_encrypted_push_job,
    validate_mobile_push_token,
    validate_web_push_subscription,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.repositories import ControlRepository, UserPushPreferencesRow
from aa_control.infra.redis_store import RedisControlStore


def _truncate_alert_text(raw: str, limit: int) -> str:
    cleaned = " ".join(raw.replace("\r\n", "\n").splitlines()).strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: max(1, limit - 1)] + "…"


def _format_live_activity_alert_body(title: str, device_name: str) -> str:
    clean_title = title.strip()
    clean_device = device_name.strip()
    if clean_title and clean_device:
        return f"{clean_title} · {clean_device}"
    return clean_title or clean_device


def _live_activity_matches_event(
    la: dict[str, Any],
    *,
    device_id: str,
    is_encrypted: bool,
    session_id: str | None,
) -> bool:
    """Shared strict matcher used both on initial list results and after CAS refresh."""
    if bool(la.get("multi_session")):
        return True
    if str(la.get("device_id") or "") != device_id:
        return False
    la_enc = is_encrypted or bool(la.get("encrypted"))
    if la_enc:
        return True
    la_sess = la.get("session_id") if isinstance(la.get("session_id"), str) else None
    if la_sess is not None:
        return la_sess == session_id
    la_sess_hash = la.get("session_id_hash") if isinstance(la.get("session_id_hash"), str) else None
    if la_sess_hash is not None:
        return bool(session_id) and la_sess_hash == live_activity_session_hash(device_id, session_id)
    return True


def _dedup_meta_matches_current(
    meta: dict[str, Any] | str,
    *,
    current_version: str,
    event_type: str,
    device_id: str,
    session_id: str | None,
) -> bool:
    """Check whether a stored per-activity dedup record matches the activity's current committed version."""
    if not isinstance(meta, dict):
        # Backward compatibility with legacy `"1"` dedup markers during rolling upgrades.
        return True
    if str(meta.get("event_type") or "") != event_type:
        return False
    if str(meta.get("device_id") or "") != device_id:
        return False
    if (meta.get("session_id") or None) != (session_id or None):
        return False
    recorded_new = str(meta.get("new_version") or "")
    if current_version and recorded_new:
        return recorded_new == current_version
    return True


def _dedup_meta_matches_concurrent_winner(
    meta: dict[str, Any] | str,
    *,
    prev_version: str,
    event_type: str,
    device_id: str,
    session_id: str | None,
) -> bool:
    """Strictly verify that a CAS conflict was caused by a concurrent duplicate transitioning from `prev_version`."""
    if not isinstance(meta, dict):
        # Never suppress a fallback on an unversioned legacy `"1"` marker (fail open).
        return False
    if str(meta.get("event_type") or "") != event_type:
        return False
    if str(meta.get("device_id") or "") != device_id:
        return False
    if (meta.get("session_id") or None) != (session_id or None):
        return False
    return str(meta.get("prev_version") or "") == prev_version


def _should_expand_live_activity_alert(la: dict[str, Any], event_type: str) -> bool:
    default_alerts = bool(la.get("expand_on_alerts"))
    if event_type == "approval":
        specific = la.get("expand_on_approval")
        return default_alerts if specific is None else bool(specific)
    if event_type == "question":
        specific = la.get("expand_on_question")
        return default_alerts if specific is None else bool(specific)
    if event_type == "activity":
        specific = la.get("expand_on_complete")
        return default_alerts if specific is None else bool(specific)
    if event_type == "error":
        specific = la.get("expand_on_error")
        return default_alerts if specific is None else bool(specific)
    return False


def _merge_effective_prefs(
    user_prefs: UserPushPreferencesRow,
    client_prefs: dict[str, Any] | None = None,
    record: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Combine account-level DB preferences, per-client Redis overrides, and LA/PTS flags.

    Disabling notifications or a category at EITHER account or client level disables that alert.
    """
    cp = client_prefs or {}
    rec = record or {}
    notifications_enabled = True
    if cp.get("notifications_enabled") is False or rec.get("notifications_enabled") is False:
        notifications_enabled = False

    def _eff_cat(user_val: bool, key: str) -> bool:
        if not user_val:
            return False
        if cp.get(key) is False:
            return False
        if rec.get(f"user_{key}") is False:
            return False
        return True

    notify_sound = bool(user_prefs.notify_sound)
    if cp.get("notify_sound") is False or rec.get("user_notify_sound") is False:
        notify_sound = False

    return {
        "notifications_enabled": notifications_enabled,
        "notify_on_approval": _eff_cat(user_prefs.notify_on_approval, "notify_on_approval"),
        "notify_on_question": _eff_cat(user_prefs.notify_on_question, "notify_on_question"),
        "notify_on_complete": _eff_cat(user_prefs.notify_on_complete, "notify_on_complete"),
        "notify_on_error": _eff_cat(user_prefs.notify_on_error, "notify_on_error"),
        "notify_sound": notify_sound,
        "apns_environment": cp.get("apns_environment"),
    }


def _build_la_alert(
    *,
    event_type: str,
    la_encrypted: bool,
    display_title: str,
    device_name: str,
    body: str | None,
    alert_sound: str,
    question_sound: str,
) -> dict[str, str] | None:
    if event_type == "approval":
        if la_encrypted:
            return {
                "title": ENCRYPTED_PUSH_TITLE,
                "body": GENERIC_ENCRYPTED_ALERTS["approval"],
                "sound": alert_sound,
            }
        return {
            "title": "等待确认",
            "body": body or _format_live_activity_alert_body(display_title, device_name) or "Agent 等待你的确认",
            "sound": alert_sound,
        }
    if event_type == "question":
        if la_encrypted:
            return {
                "title": ENCRYPTED_PUSH_TITLE,
                "body": GENERIC_ENCRYPTED_ALERTS["question"],
                "sound": question_sound,
            }
        return {
            "title": "Agent 提问",
            "body": body or _format_live_activity_alert_body(display_title, device_name) or "Agent 有个问题等你回复",
            "sound": question_sound,
        }
    if event_type == "activity":
        if la_encrypted:
            return {
                "title": ENCRYPTED_PUSH_TITLE,
                "body": GENERIC_ENCRYPTED_ALERTS["activity"],
                "sound": alert_sound,
            }
        return {
            "title": "回复已完成",
            "body": _format_live_activity_alert_body(display_title, device_name) or body or "回复已完成",
            "sound": alert_sound,
        }
    if event_type == "error":
        if la_encrypted:
            return {
                "title": ENCRYPTED_PUSH_TITLE,
                "body": GENERIC_ENCRYPTED_ALERTS["error"],
                "sound": alert_sound,
            }
        return {
            "title": "执行出错",
            "body": body or _format_live_activity_alert_body(display_title, device_name) or "执行出错",
            "sound": alert_sound,
        }
    return None


def _build_updated_live_activity_record(
    la: dict[str, Any],
    *,
    user_id: str,
    device_id: str,
    device_name: str,
    device_color: str | None,
    encrypted: bool,
    scrub_content: bool = False,
    todo_done: int,
    todo_total: int,
    activity_version: str,
    last_event_type: str,
    updated_at: str,
    tracked_sessions: list[dict[str, Any]] | None = None,
    total_active_count: int | None = None,
) -> dict[str, Any]:
    """Build the persisted Redis Live Activity record with strict E2EE allowlist.

    Separates the activity's own `encrypted` ownership from temporary mixed-mode privacy scrubbing (`scrub_content`):
    when a normal session activity is updated while a sibling encrypted activity exists on the same device, its
    plaintext metadata is stripped and its session routing is preserved via an irreversible `session_id_hash` digest
    instead of permanently mutating `encrypted=True` or moving it into the wildcard `*` index.
    """
    is_multi = bool(la.get("multi_session"))
    base: dict[str, Any] = {
        "user_id": user_id,
        "client_id": str(la.get("client_id") or ""),
        "activity_id": str(la.get("activity_id") or ""),
        "push_token": str(la.get("push_token") or ""),
        "device_id": str(la.get("device_id") or device_id) if is_multi else device_id,
        "device_name": str(la.get("device_name") or device_name) if is_multi else device_name,
        "device_color": la.get("device_color") if is_multi else (device_color or la.get("device_color")),
        "encrypted": encrypted,
        "started_at_epoch": float(la.get("started_at_epoch") or 0.0),
        "apns_environment": str(la.get("apns_environment") or "production"),
        "expand_on_progress": bool(la.get("expand_on_progress")),
        "expand_on_alerts": bool(la.get("expand_on_alerts")),
        "expand_on_approval": la.get("expand_on_approval"),
        "expand_on_question": la.get("expand_on_question"),
        "expand_on_complete": la.get("expand_on_complete"),
        "expand_on_error": la.get("expand_on_error"),
        "alert_sound_enabled": bool(la.get("alert_sound_enabled", True)),
        "question_sound_enabled": bool(la.get("question_sound_enabled", False)),
        "notifications_enabled": la.get("notifications_enabled"),
        "user_notify_on_approval": la.get("user_notify_on_approval", True),
        "user_notify_on_question": la.get("user_notify_on_question", True),
        "user_notify_on_complete": la.get("user_notify_on_complete", True),
        "user_notify_on_error": la.get("user_notify_on_error", True),
        "user_notify_sound": la.get("user_notify_sound", True),
        "multi_session": is_multi,
        "pinned_device_id": la.get("pinned_device_id"),
        "pinned_session_id": None if encrypted else la.get("pinned_session_id"),
        "registration_id": la.get("registration_id"),
        "activity_version": activity_version,
        "last_event_type": last_event_type,
        "updated_at": updated_at,
    }
    if is_multi:
        if tracked_sessions is not None:
            base["tracked_sessions"] = tracked_sessions
        elif isinstance(la.get("tracked_sessions"), list):
            base["tracked_sessions"] = la["tracked_sessions"]
        if total_active_count is not None:
            base["total_active_count"] = max(0, int(total_active_count))
        elif isinstance(la.get("total_active_count"), int):
            base["total_active_count"] = int(la["total_active_count"])

    if encrypted:
        base.update(
            {
                "session_id": None,
                "session_id_hash": None,
                "title": None,
                "agent_id": None,
                "agent_name": None,
                "todo_done": 0,
                "todo_total": 0,
            }
        )
    elif scrub_content:
        existing_hash = la.get("session_id_hash") if isinstance(la.get("session_id_hash"), str) else None
        existing_sess = la.get("session_id") if isinstance(la.get("session_id"), str) and la.get("session_id") else None
        preserved_hash = existing_hash or (
            live_activity_session_hash(device_id, existing_sess) if existing_sess else None
        )
        base.update(
            {
                "session_id": None,
                "session_id_hash": preserved_hash,
                "title": None,
                "agent_id": None,
                "agent_name": None,
                "todo_done": 0,
                "todo_total": 0,
            }
        )
    else:
        base.update(
            {
                "session_id": la.get("session_id"),
                "session_id_hash": la.get("session_id_hash"),
                "title": la.get("title"),
                "agent_id": la.get("agent_id"),
                "agent_name": la.get("agent_name"),
                "todo_done": todo_done,
                "todo_total": todo_total,
            }
        )
    return base


class PushService:
    """Enqueues push notifications into Redis retry queue and manages Web Push / Live Activity subscriptions.

    Hard privacy invariant: encrypted devices NEVER include conversation titles,
    message bodies, or session IDs in push payloads — only a content-free alert.
    """

    def __init__(
        self,
        *,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        vapid_public_key: str | None = None,
        ios_route: IosPushRoute = "disabled",
        android_route: AndroidPushRoute = "disabled",
        apns_live_activity_enabled: bool = False,
        dedup_window_seconds: int = 5,
        chat_lifecycle_hook: Any | None = None,
    ) -> None:
        self._repo = repo
        self._redis = redis_store
        self._vapid_public_key = vapid_public_key
        self._ios_route: IosPushRoute = ios_route
        self._android_route: AndroidPushRoute = android_route
        self._apns_live_activity_enabled = apns_live_activity_enabled
        self._dedup_window_seconds = max(0, dedup_window_seconds)
        self._chat_lifecycle_hook = chat_lifecycle_hook

    def set_chat_lifecycle_hook(self, hook: Any | None) -> None:
        self._chat_lifecycle_hook = hook

    async def notify_chat_mention(
        self, *, user_id: str, room_id: str, room_title: str,
        sender_display_name: str, preview_text: str, event_id: str,
    ) -> int:
        if not await self._redis.claim_push_event_dedup(user_id=user_id, event_id=f"chat:{event_id}"):
            return 0
        queued = 0
        for client in await self._repo.list_push_clients_for_user(user_id):
            if not client.push_token:
                continue
            await self._redis.enqueue_push_job({
                "job_id": f"push_chat_{secrets.token_hex(10)}", "user_id": user_id, "client_id": client.id,
                "platform": client.platform, "push_token": client.push_token, "device_id": room_id,
                "event_type": "activity", "encrypted_device": False, "room_id": room_id,
                "deep_link": f"aa://groups/{room_id}", "title": f"{sender_display_name} · {room_title}",
                "body": preview_text or f"{sender_display_name} 提到了你", "event_id": event_id,
                "attempt": 0, "created_at": utc_now_iso(),
            })
            queued += 1
        return queued

    @property
    def vapid_public_key(self) -> str | None:
        return self._vapid_public_key

    @property
    def ios_route(self) -> IosPushRoute:
        return self._ios_route

    @property
    def android_route(self) -> AndroidPushRoute:
        return self._android_route

    @property
    def apns_live_activity_enabled(self) -> bool:
        return self._apns_live_activity_enabled

    async def _get_user_prefs_safe(self, user_id: str) -> UserPushPreferencesRow:
        if hasattr(self._repo, "get_user_push_preferences"):
            return await self._repo.get_user_push_preferences(user_id)
        if hasattr(self._repo, "get_user_notify_shared_activity"):
            shared = await self._repo.get_user_notify_shared_activity(user_id)
            return UserPushPreferencesRow(notify_shared_activity=bool(shared))
        return UserPushPreferencesRow()

    async def register_web_push_subscription(
        self,
        *,
        user_id: str,
        req: PutWebPushSubscriptionRequest,
    ) -> tuple[str, str | None]:
        cleaned_client_id = req.client_id.strip()
        if not cleaned_client_id:
            raise ValidationError("client_id must be non-empty")
        try:
            validated = validate_web_push_subscription(
                endpoint=req.subscription.endpoint,
                p256dh=req.subscription.keys.p256dh,
                auth=req.subscription.keys.auth,
            )
        except ValueError as exc:
            raise ValidationError(str(exc), code="invalid_web_push_subscription") from None

        existing = await self._repo.get_client(cleaned_client_id)
        if existing is not None and existing.user_id != user_id:
            raise ForbiddenError("client_id belongs to another account")

        client_row = await self._repo.upsert_client(
            client_id=cleaned_client_id,
            user_id=user_id,
            platform="web",
            label=(req.label or "").strip(),
            push_token=validated.to_storage_json(),
            update_push_token=True,
        )
        return cleaned_client_id, client_row.push_token_version

    async def unregister_web_push_subscription(
        self,
        *,
        user_id: str,
        client_id: str,
        subscription_version: str | None = None,
    ) -> bool:
        cleaned_client_id = client_id.strip()
        if not cleaned_client_id:
            raise ValidationError("client_id must be non-empty")
        existing = await self._repo.get_client(cleaned_client_id)
        if existing is not None and existing.user_id != user_id:
            raise ForbiddenError("client_id belongs to another account")
        cleaned_version = (subscription_version or "").strip() or None
        removed = await self._repo.clear_client_push_token_for_user(
            user_id=user_id,
            client_id=cleaned_client_id,
            expected_version=cleaned_version,
        )
        if removed or cleaned_version is None:
            await self._redis.delete_client_push_preferences(user_id=user_id, client_id=cleaned_client_id)
        return removed

    async def register_mobile_push_token(
        self,
        *,
        user_id: str,
        req: PutMobilePushTokenRequest,
    ) -> tuple[str, MobilePushPlatform]:
        cleaned_client_id = req.client_id.strip()
        if not cleaned_client_id:
            raise ValidationError("client_id must be non-empty")
        try:
            cleaned_token = validate_mobile_push_token(req.push_token)
        except ValueError as exc:
            raise ValidationError(str(exc), code="invalid_push_token") from None

        existing = await self._repo.get_client(cleaned_client_id)
        if existing is not None and existing.user_id != user_id:
            raise ForbiddenError("client_id belongs to another account")

        await self._repo.upsert_client(
            client_id=cleaned_client_id,
            user_id=user_id,
            platform=req.platform,
            label=(req.label or "").strip(),
            push_token=cleaned_token,
            update_push_token=True,
        )
        client_prefs = {
            "notifications_enabled": req.notifications_enabled,
            "notify_on_approval": req.notify_on_approval,
            "notify_on_question": req.notify_on_question,
            "notify_on_complete": req.notify_on_complete,
            "notify_on_error": req.notify_on_error,
            "notify_sound": req.notify_sound,
            "apns_environment": req.apns_environment,
        }
        if any(v is not None for v in client_prefs.values()):
            await self._redis.set_client_push_preferences(
                user_id=user_id,
                client_id=cleaned_client_id,
                prefs=client_prefs,
            )
        return cleaned_client_id, req.platform

    async def unregister_mobile_push_token(
        self,
        *,
        user_id: str,
        client_id: str,
    ) -> bool:
        cleaned_client_id = client_id.strip()
        if not cleaned_client_id:
            raise ValidationError("client_id must be non-empty")
        existing = await self._repo.get_client(cleaned_client_id)
        if existing is not None and existing.user_id != user_id:
            raise ForbiddenError("client_id belongs to another account")
        await self._redis.delete_live_activity_start_token(user_id=user_id, client_id=cleaned_client_id)
        await self._redis.delete_client_push_preferences(user_id=user_id, client_id=cleaned_client_id)
        return await self._repo.clear_client_push_token_for_user(
            user_id=user_id,
            client_id=cleaned_client_id,
        )

    async def register_live_activity_start_token(
        self,
        *,
        user_id: str,
        req: PutLiveActivityStartTokenRequest,
    ) -> int:
        cleaned_client_id = req.client_id.strip()
        if not cleaned_client_id:
            raise ValidationError("client_id must be non-empty")
        try:
            cleaned_token = validate_mobile_push_token(req.push_to_start_token)
        except ValueError as exc:
            raise ValidationError(str(exc), code="invalid_push_token") from None

        if hasattr(self._repo, "get_client"):
            existing = await self._repo.get_client(cleaned_client_id)
            if existing is not None and existing.user_id != user_id:
                raise ForbiddenError("client_id belongs to another account")

        existing_pts = await self._redis.get_live_activity_start_token(
            user_id=user_id,
            client_id=cleaned_client_id,
        )
        if (
            existing_pts is not None
            and str(existing_pts.get("push_to_start_token") or "") == cleaned_token
            and bool(existing_pts.get("enabled", True)) == bool(req.enabled)
            and isinstance(existing_pts.get("registration_id"), str)
            and existing_pts["registration_id"]
        ):
            registration_id = existing_pts["registration_id"]
        else:
            registration_id = secrets.token_hex(8)

        user_prefs = await self._get_user_prefs_safe(user_id)
        record: dict[str, Any] = {
            "user_id": user_id,
            "client_id": cleaned_client_id,
            "push_to_start_token": cleaned_token,
            "registration_id": registration_id,
            "apns_environment": req.apns_environment,
            "enabled": bool(req.enabled),
            "expand_on_progress": bool(req.expand_on_progress),
            "expand_on_alerts": bool(req.expand_on_alerts),
            "expand_on_approval": req.expand_on_approval,
            "expand_on_question": req.expand_on_question,
            "expand_on_complete": req.expand_on_complete,
            "expand_on_error": req.expand_on_error,
            "alert_sound_enabled": bool(req.alert_sound_enabled),
            "question_sound_enabled": bool(req.question_sound_enabled),
            "notifications_enabled": req.notifications_enabled,
            "user_notify_on_approval": user_prefs.notify_on_approval,
            "user_notify_on_question": user_prefs.notify_on_question,
            "user_notify_on_complete": user_prefs.notify_on_complete,
            "user_notify_on_error": user_prefs.notify_on_error,
            "user_notify_sound": user_prefs.notify_sound,
            "updated_at": utc_now_iso(),
        }
        return await self._redis.upsert_live_activity_start_token(
            user_id=user_id,
            client_id=cleaned_client_id,
            record=record,
        )

    async def unregister_live_activity_start_token(
        self,
        *,
        user_id: str,
        client_id: str,
    ) -> bool:
        cleaned_client_id = client_id.strip()
        if not cleaned_client_id:
            raise ValidationError("client_id must be non-empty")
        return await self._redis.delete_live_activity_start_token(
            user_id=user_id,
            client_id=cleaned_client_id,
        )

    async def register_live_activity_token(
        self,
        *,
        user_id: str,
        req: PutLiveActivityTokenRequest,
    ) -> int:
        cleaned_activity_id = req.activity_id.strip()
        cleaned_client_id = req.client_id.strip()
        cleaned_device_id = req.device_id.strip()
        if not cleaned_activity_id or not cleaned_client_id or not cleaned_device_id:
            raise ValidationError("activity_id, client_id, and device_id must be non-empty")
        try:
            cleaned_token = validate_mobile_push_token(req.push_token)
        except ValueError as exc:
            raise ValidationError(str(exc), code="invalid_push_token") from None

        device = await self._repo.get_device(cleaned_device_id)
        if device is None or device.user_id != user_id:
            raise NotFoundError(f"device {cleaned_device_id} not found")

        presence = await self._redis.get_presence(device.id)
        effective_mode = presence.mode_hint if presence is not None else device.mode_hint
        is_encrypted = bool(req.encrypted) or (effective_mode == "encrypted")
        cleaned_session_id = (req.session_id or "").strip() or None
        user_prefs = await self._get_user_prefs_safe(user_id)

        # Mixed-mode privacy safeguard (P1-1 + P2-2): if another active Live Activity on this device is
        # encrypted (wildcard `*` index), scrub plaintext metadata on registration too, while preserving
        # session routing via an irreversible `session_id_hash` digest and keeping `encrypted=False` so
        # unregistering the encrypted sibling cleanly restores normal mode.
        sibling_encrypted = False
        if not is_encrypted:
            existing_wildcard = await self._redis.list_live_activities(
                user_id=user_id,
                device_id=device.id,
                session_id=None,
            )
            sibling_encrypted = any(
                bool(item.get("encrypted")) and str(item.get("activity_id") or "") != cleaned_activity_id
                for item in existing_wildcard
            )
        scrub_registration = is_encrypted or sibling_encrypted
        reg_session_hash = (
            live_activity_session_hash(device.id, cleaned_session_id)
            if (not is_encrypted and cleaned_session_id)
            else None
        )

        is_multi_session = (
            req.sessions is not None
            or req.pinned_device_id is not None
            or req.total_active_count is not None
        )
        pinned_device_id = (req.pinned_device_id or "").strip() or None
        pinned_session_id = None if scrub_registration else ((req.pinned_session_id or "").strip() or None)

        tracked_sessions: list[dict[str, Any]] | None = None
        total_active_count: int | None = None
        if is_multi_session:
            raw_items: list[dict[str, Any]] = []
            if req.sessions:
                for item in req.sessions[:12]:
                    item_dev = await self._repo.get_device(item.device_id)
                    if item_dev is None or item_dev.user_id != user_id:
                        continue
                    item_pres = await self._redis.get_presence(item_dev.id)
                    item_mode = item_pres.mode_hint if item_pres is not None else item_dev.mode_hint
                    item_enc = bool(item.encrypted) or (item_mode == "encrypted") or is_encrypted
                    dumped = item.model_dump()
                    dumped["device_name"] = item_dev.name or dumped.get("device_name") or ""
                    dumped["device_color"] = item_dev.color or dumped.get("device_color")
                    raw_items.append(sanitize_tracked_session(dumped, force_encrypted=item_enc))
            if not raw_items:
                raw_items.append(
                    sanitize_tracked_session(
                        {
                            "device_id": device.id,
                            "device_name": device.name or (req.device_name or "").strip(),
                            "device_color": device.color or (req.device_color or "").strip() or None,
                            "session_id": None if scrub_registration else cleaned_session_id,
                            "agent_id": None if scrub_registration else ((req.agent_id or "").strip() or None),
                            "agent_name": None if scrub_registration else ((req.agent_name or "").strip() or None),
                            "title": None if scrub_registration else ((req.title or "").strip() or None),
                            "phase": "running",
                            "todo_done": 0 if scrub_registration else int(req.todo_done or 0),
                            "todo_total": 0 if scrub_registration else int(req.todo_total or 0),
                            "started_at_epoch": float(req.started_at_epoch or 0.0),
                            "updated_at_epoch": time.time(),
                            "encrypted": scrub_registration,
                        },
                        force_encrypted=scrub_registration,
                    )
                )
            ordered = order_live_activity_sessions(
                raw_items,
                pinned_device_id=pinned_device_id,
                pinned_session_id=pinned_session_id,
                force_encrypted=is_encrypted,
            )
            tracked_sessions = ordered.ordered_tracked
            total_active_count = max(
                ordered.total_active_count,
                int(req.total_active_count) if req.total_active_count is not None else 0,
            )

        # Strict E2EE redline: encrypted devices (and registrations while a sibling encrypted activity exists)
        # never persist plaintext session_id, title, agent, or todo metadata in Redis.
        base_record: dict[str, Any] = {
            "user_id": user_id,
            "client_id": cleaned_client_id,
            "activity_id": cleaned_activity_id,
            "push_token": cleaned_token,
            "device_id": device.id,
            "encrypted": is_encrypted,
            "device_name": device.name or (req.device_name or "").strip(),
            "device_color": device.color or (req.device_color or "").strip() or None,
            "started_at_epoch": float(req.started_at_epoch or 0.0),
            "apns_environment": req.apns_environment,
            "expand_on_progress": bool(req.expand_on_progress),
            "expand_on_alerts": bool(req.expand_on_alerts),
            "expand_on_approval": req.expand_on_approval,
            "expand_on_question": req.expand_on_question,
            "expand_on_complete": req.expand_on_complete,
            "expand_on_error": req.expand_on_error,
            "alert_sound_enabled": bool(req.alert_sound_enabled),
            "question_sound_enabled": bool(req.question_sound_enabled),
            "notifications_enabled": req.notifications_enabled,
            "user_notify_on_approval": user_prefs.notify_on_approval,
            "user_notify_on_question": user_prefs.notify_on_question,
            "user_notify_on_complete": user_prefs.notify_on_complete,
            "user_notify_on_error": user_prefs.notify_on_error,
            "user_notify_sound": user_prefs.notify_sound,
            "multi_session": is_multi_session,
            "pinned_device_id": pinned_device_id,
            "pinned_session_id": pinned_session_id,
            "registration_id": secrets.token_hex(8),
            "activity_version": secrets.token_hex(8),
            "last_event_type": None,
            "updated_at": utc_now_iso(),
        }
        if is_multi_session:
            base_record["tracked_sessions"] = tracked_sessions or []
            base_record["total_active_count"] = int(total_active_count or 0)

        scrubbed_tracked = (
            [sanitize_tracked_session(s, force_encrypted=True) for s in (tracked_sessions or [])]
            if is_multi_session
            else None
        )
        scrubbed_record: dict[str, Any] = {
            **base_record,
            "session_id": None,
            "session_id_hash": None if is_encrypted else reg_session_hash,
            "pinned_session_id": None,
            "title": None,
            "agent_id": None,
            "agent_name": None,
            "todo_done": 0,
            "todo_total": 0,
        }
        if scrubbed_tracked is not None:
            scrubbed_record["tracked_sessions"] = scrubbed_tracked

        if scrub_registration:
            record = scrubbed_record
            atomic_scrubbed_fallback = None
        else:
            record = {
                **base_record,
                "session_id": cleaned_session_id,
                "session_id_hash": None,
                "title": (req.title or "").strip() or None,
                "agent_id": (req.agent_id or "").strip() or None,
                "agent_name": (req.agent_name or "").strip() or None,
                "todo_done": int(req.todo_done or 0),
                "todo_total": int(req.todo_total or 0),
            }
            atomic_scrubbed_fallback = scrubbed_record
        return await self._redis.upsert_live_activity(
            user_id=user_id,
            activity_id=cleaned_activity_id,
            record=record,
            scrubbed_record=atomic_scrubbed_fallback,
            clear_alert_session_id=None if is_encrypted else cleaned_session_id,
        )

    async def unregister_live_activity_token(
        self,
        *,
        user_id: str,
        activity_id: str,
        dismissed: bool = False,
        device_id: str | None = None,
        session_id: str | None = None,
    ) -> bool:
        cleaned = activity_id.strip()
        if not cleaned:
            raise ValidationError("activity_id must be non-empty")
        existing: dict[str, Any] | None = None
        if dismissed:
            existing = await self._redis.get_live_activity(user_id=user_id, activity_id=cleaned)
        removed = await self._redis.delete_live_activity(user_id=user_id, activity_id=cleaned)
        if dismissed:
            cid = str(existing.get("client_id") or "").strip() if existing else ""
            eff_dev = (device_id or "").strip() or (str(existing.get("device_id") or "").strip() if existing else "")
            eff_sess = (session_id or "").strip() or (
                str(existing["session_id"]).strip()
                if existing and isinstance(existing.get("session_id"), str) and existing.get("session_id")
                else None
            )
            if cid and eff_dev:
                await self._redis.mark_live_activity_dismissed(
                    user_id=user_id,
                    client_id=cid,
                    device_id=eff_dev,
                    session_id=eff_sess,
                )
        return removed

    async def get_preferences(self, *, user_id: str) -> PushPreferencesResponse:
        row = await self._get_user_prefs_safe(user_id)
        return PushPreferencesResponse(
            notify_shared_activity=row.notify_shared_activity,
            notify_on_approval=row.notify_on_approval,
            notify_on_question=row.notify_on_question,
            notify_on_complete=row.notify_on_complete,
            notify_on_error=row.notify_on_error,
            notify_sound=row.notify_sound,
        )

    async def set_preferences(
        self,
        *,
        user_id: str,
        req: PutPushPreferencesRequest,
    ) -> PushPreferencesResponse:
        row = await self._repo.set_user_push_preferences(
            user_id,
            notify_shared_activity=req.notify_shared_activity,
            notify_on_approval=req.notify_on_approval,
            notify_on_question=req.notify_on_question,
            notify_on_complete=req.notify_on_complete,
            notify_on_error=req.notify_on_error,
            notify_sound=req.notify_sound,
        )
        # Immediately propagate updated preferences to active Live Activities & Push-to-Start records.
        await self._redis.sync_user_live_activity_preferences(
            user_id=user_id,
            prefs_patch={
                "user_notify_on_approval": row.notify_on_approval,
                "user_notify_on_question": row.notify_on_question,
                "user_notify_on_complete": row.notify_on_complete,
                "user_notify_on_error": row.notify_on_error,
                "user_notify_sound": row.notify_sound,
            },
        )
        return PushPreferencesResponse(
            notify_shared_activity=row.notify_shared_activity,
            notify_on_approval=row.notify_on_approval,
            notify_on_question=row.notify_on_question,
            notify_on_complete=row.notify_on_complete,
            notify_on_error=row.notify_on_error,
            notify_sound=row.notify_sound,
        )

    async def notify_from_device(
        self,
        *,
        authenticated_device_id: str,
        req: PushNotificationRequest,
    ) -> PushNotificationAck:
        if req.device_id != authenticated_device_id:
            raise ForbiddenError("push device_id does not match authenticated device")
        device = await self._repo.get_device(authenticated_device_id)
        if device is None:
            raise NotFoundError(f"device {authenticated_device_id} not found")

        presence = await self._redis.get_presence(device.id)
        effective_mode = presence.mode_hint if presence is not None else device.mode_hint
        is_encrypted = effective_mode == "encrypted"
        if self._chat_lifecycle_hook is not None and not is_encrypted and req.session_id:
            try:
                await self._chat_lifecycle_hook.on_device_session_event(
                    device_id=device.id, session_id=req.session_id, event_type=req.event_type,
                    interaction_id=req.interaction_id, interaction_role=req.interaction_role,
                    blocking=req.blocking, title=req.title, detail=req.detail,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("chat lifecycle hook failed device={} err={}", device.id, exc)
        user_prefs = await self._get_user_prefs_safe(device.user_id)

        # Suppress collaborator-triggered pushes to the device owner unless explicitly opted in.
        # Backward compatibility: older Connectors omit `actor_role` (`None`), which continues to notify normally.
        if req.actor_role == "collaborator":
            if not user_prefs.notify_shared_activity:
                return PushNotificationAck(queued=0, content_stripped=is_encrypted)

        device_color = resolve_device_color_id(device.id, device.color)
        is_live_activity_only = req.event_type in LIVE_ACTIVITY_ONLY_EVENTS

        # Fetch active Live Activities BEFORE dedup & content extraction so an encrypted Live Activity
        # during a mode-hint transition conservatively protects BOTH normal alerts and ALL Live Activities
        # on this device (P1-3). Also include user-indexed multi-session LAs for cross-device updates.
        device_las = await self._redis.list_live_activities(
            user_id=device.user_id,
            device_id=device.id,
            session_id=None if is_encrypted else req.session_id,
        )
        all_user_las = await self._redis.list_user_live_activities(
            user_id=device.user_id,
            multi_session_only=False,
        )
        by_aid: dict[str, dict[str, Any]] = {}
        for item in device_las:
            aid = str(item.get("activity_id") or "")
            by_aid[aid or f"tok:{item.get('push_token')}"] = item
        for item in all_user_las:
            if bool(item.get("multi_session")):
                aid = str(item.get("activity_id") or "")
                if aid and aid not in by_aid:
                    by_aid[aid] = item
        live_activities = list(by_aid.values())
        # Prefer the most recently updated Live Activity per client so per-client alert dedup targets the freshest island.
        live_activities.sort(key=lambda item: str(item.get("updated_at") or ""), reverse=True)

        clients_with_any_active_la: set[str] = {
            str(item.get("client_id") or "").strip()
            for item in (all_user_las or live_activities)
            if str(item.get("client_id") or "").strip() and str(item.get("push_token") or "").strip()
        }

        any_la_encrypted_on_device = any(
            bool(la.get("encrypted")) and (str(la.get("device_id") or "") == device.id or not bool(la.get("multi_session")))
            for la in live_activities
        )
        effective_encrypted = is_encrypted or any_la_encrypted_on_device

        raw_event_id = (req.event_id or "").strip() or None
        if effective_encrypted:
            # Strictly strip all content, agent, session, interaction, and todo identifiers for encrypted devices.
            title = ENCRYPTED_PUSH_TITLE
            body: str | None = GENERIC_ENCRYPTED_ALERTS[req.event_type]
            session_id: str | None = None
            session_title: str | None = None
            agent_id: str | None = None
            agent_name: str | None = None
            detail: str | None = None
            req_todo_done: int | None = None
            req_todo_total: int | None = None
            interaction_id: str | None = None
            interaction_role: str | None = None
            blocking: bool | None = None
            event_id = sanitize_encrypted_event_id(device.id, raw_event_id)
            content_stripped = True
        else:
            title = (req.title or "").strip() or DEFAULT_NORMAL_TITLES[req.event_type]
            body = (req.body or "").strip() or None
            session_id = req.session_id
            session_title = (req.session_title or "").strip() or None
            agent_id = (req.agent_id or "").strip() or None
            agent_name = (req.agent_name or "").strip() or None
            detail = (req.detail or "").strip() or None
            req_todo_done = req.todo_done
            req_todo_total = req.todo_total
            interaction_id = (req.interaction_id or "").strip() or None
            interaction_role = (req.interaction_role or "").strip() or None
            blocking = req.blocking
            event_id = raw_event_id
            content_stripped = False

        # Banner deduplication: prefer stable `event_id` (900s TTL) so two distinct approvals 2s apart
        # both deliver while 5x retransmits collapse to 1; fall back to 5s content-hash for legacy clients.
        alert_allowed = not is_live_activity_only
        if alert_allowed:
            if event_id is not None:
                alert_allowed = await self._redis.claim_push_event_dedup(
                    user_id=device.user_id,
                    event_id=event_id,
                    ttl_seconds=PUSH_EVENT_DEDUP_TTL_SECONDS,
                )
            elif self._dedup_window_seconds > 0:
                if effective_encrypted:
                    dedup_parts = f"{device.user_id}:{device.id}:{req.event_type}"
                else:
                    dedup_parts = f"{device.user_id}:{device.id}:{req.event_type}:{session_id or ''}:{title}:{body or ''}"
                dedup_key = hashlib.sha256(dedup_parts.encode("utf-8")).hexdigest()[:24]
                alert_allowed = await self._redis.claim_push_dedup(
                    dedup_key,
                    ttl_seconds=self._dedup_window_seconds,
                )

        event_session_key = "*" if effective_encrypted else (session_id or "*")
        event_alert_sig = (
            hashlib.sha256(
                (
                    f"ev:{event_id}"
                    if event_id is not None
                    else (req.event_type if effective_encrypted else f"{req.event_type}:{title}:{body or ''}")
                ).encode()
            ).hexdigest()[:24]
            if (not is_live_activity_only and (event_id is not None or self._dedup_window_seconds > 0))
            else None
        )

        # Resolve per-client prefs cache once to keep Redis round-trips minimal.
        client_prefs_cache: dict[str, dict[str, Any] | None] = {}

        async def _get_client_prefs(cid: str) -> dict[str, Any] | None:
            if not cid:
                return None
            if cid not in client_prefs_cache:
                client_prefs_cache[cid] = await self._redis.get_client_push_preferences(
                    user_id=device.user_id,
                    client_id=cid,
                )
            return client_prefs_cache[cid]

        # Discover eligible iOS 17.2+ Push-to-Start clients (only when APNs Live Activity is enabled,
        # event triggers Push-to-Start, client has no active LA, is not dismissed, and not rate-limited).
        eligible_pts_records: list[dict[str, Any]] = []
        pts_alert_covered_clients: set[str] = set()
        if self._apns_live_activity_enabled and req.event_type in PUSH_TO_START_EVENTS:
            pts_records = await self._redis.list_live_activity_start_tokens(user_id=device.user_id)
            for pts in pts_records:
                pts_cid = str(pts.get("client_id") or "").strip()
                pts_tok = str(pts.get("push_to_start_token") or "").strip()
                if not pts_cid or not pts_tok or not bool(pts.get("enabled", True)):
                    continue
                if pts_cid in clients_with_any_active_la:
                    continue
                if await self._redis.is_live_activity_dismissed(
                    user_id=device.user_id,
                    client_id=pts_cid,
                    device_id=device.id,
                    session_id=None if effective_encrypted else session_id,
                ):
                    continue
                if await self._redis.is_live_activity_pts_rate_limited(
                    user_id=device.user_id,
                    client_id=pts_cid,
                ):
                    continue
                if not await self._redis.claim_live_activity_pts_inflight(
                    user_id=device.user_id,
                    client_id=pts_cid,
                ):
                    continue
                eligible_pts_records.append(pts)
                if req.event_type in ("approval", "question"):
                    cp = await _get_client_prefs(pts_cid)
                    eff = _merge_effective_prefs(user_prefs, cp, pts)
                    if is_category_enabled(eff, req.event_type) and _should_expand_live_activity_alert(
                        pts, req.event_type
                    ):
                        pts_alert_covered_clients.add(pts_cid)

        # Suppress duplicate normal alert banners on iPhones already covered by an auto-expanding Live Activity
        # (or Push-to-Start with alert) for this event category when that category is enabled.
        covered_client_ids: set[str] = set(pts_alert_covered_clients)
        transition_fallback_client_ids: set[str] = set()
        if self._apns_live_activity_enabled and not is_live_activity_only:
            for la in live_activities:
                la_token = str(la.get("push_token") or "").strip()
                la_client_id = str(la.get("client_id") or "").strip()
                if not la_token or not la_client_id:
                    continue
                cp = await _get_client_prefs(la_client_id)
                eff = _merge_effective_prefs(user_prefs, cp, la)
                if is_category_enabled(eff, req.event_type) and _should_expand_live_activity_alert(
                    la, req.event_type
                ):
                    covered_client_ids.add(la_client_id)
                    if str(la.get("last_event_type") or "") != req.event_type:
                        transition_fallback_client_ids.add(la_client_id)

        queued = 0
        suppressed_normal_jobs: dict[str, dict[str, Any]] = {}

        def _escalate_to_encrypted_mode() -> None:
            nonlocal effective_encrypted, content_stripped, title, body, session_id, session_title
            nonlocal agent_id, agent_name, detail, req_todo_done, req_todo_total
            nonlocal interaction_id, interaction_role, blocking, event_id
            nonlocal event_session_key, event_alert_sig, suppressed_normal_jobs
            effective_encrypted = True
            content_stripped = True
            title = ENCRYPTED_PUSH_TITLE
            body = GENERIC_ENCRYPTED_ALERTS[req.event_type]
            session_id = None
            session_title = None
            agent_id = None
            agent_name = None
            detail = None
            req_todo_done = None
            req_todo_total = None
            interaction_id = None
            interaction_role = None
            blocking = None
            event_id = sanitize_encrypted_event_id(device.id, raw_event_id)
            event_session_key = "*"
            event_alert_sig = (
                hashlib.sha256(
                    (f"ev:{event_id}" if event_id is not None else req.event_type).encode()
                ).hexdigest()[:24]
                if (not is_live_activity_only and (event_id is not None or self._dedup_window_seconds > 0))
                else None
            )
            suppressed_normal_jobs = {
                cid: sanitize_encrypted_push_job({**sjob, "encrypted_device": True})
                for cid, sjob in suppressed_normal_jobs.items()
            }

        # Live Activity-only events (`started`, `progress`, `interrupted`) never fan out to alert banners.
        if not is_live_activity_only and (alert_allowed or transition_fallback_client_ids):
            clients = await self._repo.list_push_clients_for_user(device.user_id)
            for client in clients:
                if not client.push_token:
                    continue
                cp = await _get_client_prefs(client.id)
                eff = _merge_effective_prefs(user_prefs, cp)
                if not is_category_enabled(eff, req.event_type):
                    # Category-off invariant: disabled category NEVER fans out or bypasses via normal push!
                    continue
                is_covered = client.id in covered_client_ids
                if not alert_allowed and client.id not in transition_fallback_client_ids:
                    continue
                is_silent = (req.event_type == "question") or (not bool(eff["notify_sound"]))
                job: dict[str, Any] = {
                    "job_id": f"push_{secrets.token_hex(10)}",
                    "user_id": device.user_id,
                    "client_id": client.id,
                    "platform": client.platform,
                    "push_token": client.push_token,
                    "push_token_version": getattr(client, "push_token_version", None) or "",
                    "device_id": device.id,
                    "event_type": req.event_type,
                    "encrypted_device": effective_encrypted,
                    "title": title,
                    "body": body,
                    "session_id": session_id,
                    "agent_id": agent_id,
                    "device_color": device_color,
                    "attempt": 0,
                    "created_at": utc_now_iso(),
                }
                if event_id is not None:
                    job["event_id"] = event_id
                if is_silent:
                    job["silent"] = True
                if isinstance(eff.get("apns_environment"), str) and eff["apns_environment"]:
                    job["apns_environment"] = eff["apns_environment"]
                if not effective_encrypted:
                    if interaction_id is not None:
                        job["interaction_id"] = interaction_id
                    if interaction_role is not None:
                        job["interaction_role"] = interaction_role
                    if blocking is not None:
                        job["blocking"] = blocking
                    if req_todo_done is not None:
                        job["todo_done"] = req_todo_done
                    if req_todo_total is not None:
                        job["todo_total"] = req_todo_total
                    if detail is not None:
                        job["detail"] = detail
                if effective_encrypted:
                    job = sanitize_encrypted_push_job(job)
                if is_covered:
                    suppressed_normal_jobs[client.id] = job
                    continue
                if alert_allowed:
                    enc_fallback = (
                        None
                        if effective_encrypted
                        else sanitize_encrypted_push_job({**job, "encrypted_device": True})
                    )
                    enq_status = await self._redis.enqueue_push_job_checked(
                        job,
                        user_id=device.user_id,
                        device_id=device.id,
                        encrypted_fallback_job=enc_fallback,
                    )
                    if enq_status == 2:
                        _escalate_to_encrypted_mode()
                    queued += 1

        alerted_client_ids: set[str] = set()
        la_dedup_suppressed_clients: set[str] = set()
        now_ts = time.time()
        raw_routing_session_id = None if is_encrypted else req.session_id

        for initial_la in live_activities:
            la: dict[str, Any] | None = initial_la
            la_activity_id = str(la.get("activity_id") or "")
            is_multi_la = bool(la.get("multi_session"))
            # Strict single-attempt atomic CAS for ALL events (a second pass executes ONLY if the Lua
            # commit-time encrypted-sibling guard returned `-1`, triggering immediate E2EE escalation).
            for _encrypt_retry in range(2):
                if la is None or not _live_activity_matches_event(
                    la,
                    device_id=device.id,
                    is_encrypted=is_encrypted,
                    session_id=raw_routing_session_id,
                ):
                    break
                la_token = str(la.get("push_token") or "").strip()
                if not la_token:
                    break
                la_client_id = str(la.get("client_id") or "").strip()
                cp = await _get_client_prefs(la_client_id)
                eff_la_prefs = _merge_effective_prefs(user_prefs, cp, la)
                category_enabled_for_la = is_category_enabled(eff_la_prefs, req.event_type)

                la_encrypted = effective_encrypted or bool(la.get("encrypted"))
                la_record_encrypted = (
                    bool(la.get("encrypted")) if is_multi_la else (is_encrypted or bool(la.get("encrypted")))
                )
                expand_this_alert = category_enabled_for_la and _should_expand_live_activity_alert(la, req.event_type)
                expand_on_progress = bool(la.get("expand_on_progress"))
                eff_sound_enabled = bool(eff_la_prefs["notify_sound"])
                alert_sound_enabled = bool(la.get("alert_sound_enabled", True)) and eff_sound_enabled
                question_sound_enabled = bool(la.get("question_sound_enabled", False)) and eff_sound_enabled
                alert_sound = "default" if alert_sound_enabled else LIVE_ACTIVITY_SILENT_SOUND
                question_sound = "default" if question_sound_enabled else LIVE_ACTIVITY_SILENT_SOUND

                device_name = str(device.name or la.get("device_name") or "").strip()
                display_title = (
                    session_title
                    or (str(la.get("title") or "").strip() if not is_multi_la else "")
                    or title
                )
                prev_version = str(la.get("activity_version") or "")
                prev_event_type = str(la.get("last_event_type") or "")
                prev_session_id = la.get("session_id") if isinstance(la.get("session_id"), str) else None
                prev_session_id_hash = la.get("session_id_hash") if isinstance(la.get("session_id_hash"), str) else None
                dedup_session_id = None if la_encrypted else (prev_session_id or prev_session_id_hash)

                stored_done = max(0, int(la.get("todo_done") or 0))
                stored_total = max(0, int(la.get("todo_total") or 0))
                if la_encrypted:
                    la_todo_done = 0
                    la_todo_total = 0
                    la_detail: str | None = None
                else:
                    if req_todo_total is not None:
                        la_todo_total = max(0, req_todo_total)
                        raw_done = req_todo_done if req_todo_done is not None else stored_done
                        la_todo_done = max(0, min(raw_done, la_todo_total)) if la_todo_total > 0 else 0
                    elif req_todo_done is not None:
                        la_todo_done = max(0, req_todo_done)
                        la_todo_total = max(stored_total, la_todo_done)
                    else:
                        la_todo_done = stored_done
                        la_todo_total = stored_total
                    la_detail = detail

                # Per-Live-Activity deduplication:
                # 1) When `event_id` is present: dedup strictly by (user_id, activity_id, event_id) for 900s!
                # 2) Legacy fallback (no `event_id`): version-bound 5s content-hash dedup.
                la_dedup_key: str | None = None
                la_dedup_full_key: str | None = None
                la_dedup_ttl = self._dedup_window_seconds
                if event_id is not None and req.event_type != "interrupted" and la_activity_id:
                    existing_ev_dedup = await self._redis.get_live_activity_event_dedup(
                        user_id=device.user_id,
                        activity_id=la_activity_id,
                        event_id=event_id,
                    )
                    if existing_ev_dedup is not None:
                        if la_client_id:
                            la_dedup_suppressed_clients.add(la_client_id)
                            if expand_this_alert:
                                alerted_client_ids.add(la_client_id)
                        break
                    la_dedup_full_key = self._redis.live_activity_event_dedup_key(
                        device.user_id, la_activity_id, event_id
                    )
                    la_dedup_ttl = PUSH_EVENT_DEDUP_TTL_SECONDS
                elif self._dedup_window_seconds > 0 and req.event_type != "interrupted":
                    if la_encrypted:
                        la_dedup_parts = f"{la_activity_id or la_token}:{req.event_type}"
                    elif req.event_type == "progress":
                        la_dedup_parts = (
                            f"{la_activity_id or la_token}:{req.event_type}:"
                            f"{la_todo_done}:{la_todo_total}:{la_detail or ''}"
                        )
                    else:
                        la_dedup_parts = f"{la_activity_id or la_token}:{req.event_type}:{title}:{body or ''}"
                    la_dedup_key = hashlib.sha256(la_dedup_parts.encode("utf-8")).hexdigest()[:24]
                    if prev_event_type == req.event_type and not is_multi_la:
                        existing_dedup = await self._redis.get_live_activity_dedup(la_dedup_key)
                        if existing_dedup is not None and _dedup_meta_matches_current(
                            existing_dedup,
                            current_version=prev_version,
                            event_type=req.event_type,
                            device_id=device.id,
                            session_id=dedup_session_id,
                        ):
                            if la_client_id:
                                la_dedup_suppressed_clients.add(la_client_id)
                                if expand_this_alert:
                                    alerted_client_ids.add(la_client_id)
                            break

                # Multi-session merge when LA tracks multiple sessions.
                merge_res = (
                    merge_live_activity_sessions(
                        la,
                        device_id=device.id,
                        device_name=device_name,
                        device_color=device_color,
                        session_id=None if la_encrypted else session_id,
                        event_type=req.event_type,
                        title=session_title or title,
                        detail=la_detail,
                        agent_id=agent_id,
                        agent_name=agent_name,
                        todo_done=req_todo_done,
                        todo_total=req_todo_total,
                        encrypted=la_encrypted,
                        now_epoch=now_ts,
                    )
                    if is_multi_la
                    else None
                )

                # At most one Live Activity per `client_id` attaches `aps.alert` per event to prevent double rings.
                can_alert_client = (not la_client_id) or (la_client_id not in alerted_client_ids)
                la_alert: dict[str, str] | None = None
                if can_alert_client and expand_this_alert and req.event_type in ("approval", "question", "activity", "error"):
                    la_alert = _build_la_alert(
                        event_type=req.event_type,
                        la_encrypted=la_encrypted,
                        display_title=display_title,
                        device_name=device_name,
                        body=body,
                        alert_sound=alert_sound,
                        question_sound=question_sound,
                    )
                elif (
                    can_alert_client
                    and req.event_type == "progress"
                    and expand_on_progress
                    and not la_encrypted
                    and la_todo_total > 0
                    and (la_todo_done, la_todo_total) != (stored_done, stored_total)
                ):
                    cooldown_id = la_activity_id or la_token
                    if await self._redis.claim_live_activity_progress_alert_cooldown(
                        user_id=device.user_id,
                        activity_id=cooldown_id,
                        ttl_seconds=LIVE_ACTIVITY_PROGRESS_ALERT_COOLDOWN_SECONDS,
                    ):
                        short_title = _truncate_alert_text(display_title, 40)
                        la_alert = {
                            "title": f"{la_todo_done}/{la_todo_total} · {short_title}",
                            "body": la_detail or device_name or "任务进度已更新",
                            "sound": LIVE_ACTIVITY_SILENT_SOUND,
                        }

                is_immediate_delete_interrupt = req.event_type == "interrupted" and (
                    merge_res is None or merge_res.is_terminal_empty
                )
                new_version = (
                    prev_version
                    if is_immediate_delete_interrupt
                    else (secrets.token_hex(8) if la_activity_id else prev_version)
                )

                if merge_res is not None:
                    primary = merge_res.primary
                    if primary is not None:
                        la_meta: dict[str, Any] = {
                            "user_id": device.user_id,
                            "activity_id": la_activity_id,
                            "device_name": str(primary.get("device_name") or device_name),
                            "encrypted": bool(la_record_encrypted or primary.get("encrypted")),
                            "title": None if (la_record_encrypted or primary.get("encrypted")) else primary.get("title"),
                            "detail": None if (la_record_encrypted or primary.get("encrypted")) else primary.get("detail"),
                            "started_at_epoch": float(primary.get("started_at_epoch") or la.get("started_at_epoch") or 0.0),
                            "todo_done": 0 if (la_record_encrypted or primary.get("encrypted")) else int(primary.get("todo_done") or 0),
                            "todo_total": 0 if (la_record_encrypted or primary.get("encrypted")) else int(primary.get("todo_total") or 0),
                            "apns_environment": str(la.get("apns_environment") or "production"),
                            "phase_override": primary.get("phase"),
                            "sessions": merge_res.visible_sessions,
                            "total_active_count": merge_res.total_active_count,
                        }
                    else:
                        la_meta = {
                            "user_id": device.user_id,
                            "activity_id": la_activity_id,
                            "device_name": device_name,
                            "encrypted": la_encrypted,
                            "title": None if la_encrypted else display_title,
                            "detail": la_detail,
                            "started_at_epoch": float(la.get("started_at_epoch") or 0.0),
                            "todo_done": la_todo_done,
                            "todo_total": la_todo_total,
                            "apns_environment": str(la.get("apns_environment") or "production"),
                            "sessions": [],
                            "total_active_count": 0,
                        }
                    if merge_res.alert_focus is not None:
                        la_meta["alert_focus"] = merge_res.alert_focus

                    if is_immediate_delete_interrupt:
                        la_meta["require_absent"] = True
                        la_meta["apns_event_override"] = "end"
                    else:
                        if new_version:
                            la_meta["expected_activity_version"] = new_version
                        if merge_res.is_terminal_empty:
                            if req.event_type in ("activity", "error") and expand_this_alert and la_alert is not None:
                                la_meta["apns_event_override"] = "update"
                                la_meta["delayed_end_after_seconds"] = LIVE_ACTIVITY_DELAYED_END_SECONDS
                                la_meta["alert"] = la_alert
                            else:
                                la_meta["apns_event_override"] = "end"
                                la_meta["delete_on_success"] = True
                        else:
                            # Multi-session island STILL has active sessions -> MUST send `update`, NEVER `end`!
                            la_meta["apns_event_override"] = "update"
                            if la_alert is not None:
                                la_meta["alert"] = la_alert
                else:
                    la_meta = {
                        "user_id": device.user_id,
                        "activity_id": la_activity_id,
                        "device_name": device_name,
                        "encrypted": la_encrypted,
                        "title": None if la_encrypted else la.get("title"),
                        "detail": la_detail,
                        "started_at_epoch": float(la.get("started_at_epoch") or 0.0),
                        "todo_done": la_todo_done,
                        "todo_total": la_todo_total,
                        "apns_environment": str(la.get("apns_environment") or "production"),
                    }
                    if req.event_type == "interrupted":
                        la_meta["require_absent"] = True
                    elif new_version:
                        la_meta["expected_activity_version"] = new_version

                    if req.event_type in ("activity", "error") and expand_this_alert:
                        la_meta["apns_event_override"] = "update"
                        la_meta["delayed_end_after_seconds"] = LIVE_ACTIVITY_DELAYED_END_SECONDS
                        if la_alert is not None:
                            la_meta["alert"] = la_alert
                    elif la_alert is not None:
                        la_meta["alert"] = la_alert

                # Peek (do not pop yet) so a CAS failure preserves the fallback for leftover delivery.
                fallback_job: dict[str, Any] | None = (
                    suppressed_normal_jobs.get(la_client_id)
                    if (expand_this_alert and la_alert is not None and la_client_id and la_client_id in suppressed_normal_jobs)
                    else None
                )

                job_encrypted_flag = la_record_encrypted if (is_multi_la and merge_res and not merge_res.is_terminal_empty) else la_encrypted
                la_job: dict[str, Any] = {
                    "schema_version": 2,
                    "job_id": f"push_la_{secrets.token_hex(10)}",
                    "user_id": device.user_id,
                    "client_id": la_client_id,
                    "platform": "ios_live_activity",
                    "push_token": la_token,
                    "device_id": device.id,
                    "event_type": req.event_type,
                    "encrypted_device": job_encrypted_flag,
                    "title": ENCRYPTED_PUSH_TITLE if job_encrypted_flag else title,
                    "body": GENERIC_ENCRYPTED_ALERTS[req.event_type] if job_encrypted_flag else body,
                    "session_id": None if job_encrypted_flag else session_id,
                    "live_activity": la_meta,
                    "attempt": 0,
                    "created_at": utc_now_iso(),
                }
                if event_id is not None:
                    la_job["event_id"] = event_id
                if fallback_job is not None:
                    la_job["fallback_alert_job"] = fallback_job
                sanitized_la_job = sanitize_encrypted_push_job(la_job)

                # Pre-build silent twin (no `aps.alert`, no `fallback_alert_job`) for atomic multi-LA client alert
                # arbitration when two concurrent requests race on different Live Activities of the same client.
                sanitized_silent_job: dict[str, Any] | None = None
                cas_client_alert_scope: tuple[str, str, str] | None = None
                cas_client_alert_sig: str | None = None
                cas_client_alert_ttl = 0
                if la_client_id:
                    if req.event_type in ("started", "progress"):
                        cas_client_alert_scope = (la_client_id, device.id, event_session_key)
                        cas_client_alert_sig = "__CLEAR__"
                    elif not is_live_activity_only and la_alert is not None and event_alert_sig:
                        cas_client_alert_scope = (la_client_id, device.id, event_session_key)
                        cas_client_alert_sig = event_alert_sig
                        cas_client_alert_ttl = (
                            PUSH_EVENT_DEDUP_TTL_SECONDS if event_id is not None else self._dedup_window_seconds
                        )
                        silent_la_meta = {k: v for k, v in la_meta.items() if k != "alert"}
                        silent_raw = {k: v for k, v in la_job.items() if k != "fallback_alert_job"}
                        silent_raw["live_activity"] = silent_la_meta
                        sanitized_silent_job = sanitize_encrypted_push_job(silent_raw)

                dedup_meta_value: dict[str, Any] | None = (
                    {
                        "prev_version": prev_version,
                        "new_version": new_version,
                        "event_type": req.event_type,
                        "device_id": device.id,
                        "session_id": dedup_session_id,
                    }
                    if (la_dedup_key or la_dedup_full_key)
                    else None
                )

                if is_immediate_delete_interrupt and la_activity_id:
                    del_status = await self._redis.delete_live_activity_if_match_status(
                        user_id=device.user_id,
                        activity_id=la_activity_id,
                        expected_push_token=la_token,
                        expected_version=prev_version,
                        expected_device_id=None if is_multi_la else device.id,
                        expected_session_id=prev_session_id,
                        expected_session_id_hash=prev_session_id_hash,
                        check_session_id=not is_multi_la,
                        enqueue_job=sanitized_la_job,
                        clear_client_alert_scope=(la_client_id, device.id, event_session_key) if la_client_id else None,
                        require_no_encrypted_sibling=not la_encrypted,
                    )
                    if del_status == -1 and not la_encrypted:
                        _escalate_to_encrypted_mode()
                        continue
                    if del_status > 0:
                        queued += 1
                    break

                if la_activity_id:
                    updated_record = _build_updated_live_activity_record(
                        la,
                        user_id=device.user_id,
                        device_id=device.id,
                        device_name=device_name,
                        device_color=device.color,
                        encrypted=la_record_encrypted,
                        scrub_content=la_encrypted and not is_multi_la,
                        todo_done=la_todo_done if req.event_type == "progress" else stored_done,
                        todo_total=la_todo_total if req.event_type == "progress" else stored_total,
                        activity_version=new_version,
                        last_event_type=req.event_type,
                        updated_at=utc_now_iso(),
                        tracked_sessions=merge_res.tracked_sessions if merge_res is not None else None,
                        total_active_count=merge_res.total_active_count if merge_res is not None else None,
                    )
                    cas_status = await self._redis.cas_update_live_activity_status(
                        user_id=device.user_id,
                        activity_id=la_activity_id,
                        expected_push_token=la_token,
                        expected_version=prev_version,
                        expected_device_id=None if is_multi_la else device.id,
                        expected_session_id=prev_session_id,
                        expected_session_id_hash=prev_session_id_hash,
                        check_session_id=not is_multi_la,
                        new_record=updated_record,
                        enqueue_job=sanitized_la_job,
                        silent_enqueue_job=sanitized_silent_job,
                        dedup_key=la_dedup_key,
                        dedup_full_key=la_dedup_full_key,
                        dedup_value=dedup_meta_value,
                        dedup_ttl_seconds=la_dedup_ttl,
                        client_alert_scope=cas_client_alert_scope,
                        client_alert_sig=cas_client_alert_sig,
                        client_alert_ttl_seconds=cas_client_alert_ttl,
                        require_no_encrypted_sibling=not la_encrypted,
                    )
                    if cas_status == -1 and not la_encrypted:
                        _escalate_to_encrypted_mode()
                        continue
                    if cas_status == 0:
                        if la_client_id and (la_dedup_key or la_dedup_full_key):
                            conflict_dedup = (
                                await self._redis.get_live_activity_event_dedup(
                                    user_id=device.user_id,
                                    activity_id=la_activity_id,
                                    event_id=event_id,
                                )
                                if (la_dedup_full_key and event_id is not None)
                                else (
                                    await self._redis.get_live_activity_dedup(la_dedup_key)
                                    if la_dedup_key
                                    else None
                                )
                            )
                            dup_won = conflict_dedup is not None and _dedup_meta_matches_concurrent_winner(
                                conflict_dedup,
                                prev_version=prev_version,
                                event_type=req.event_type,
                                device_id=device.id,
                                session_id=dedup_session_id,
                            )
                            if dup_won and not prev_version and isinstance(conflict_dedup, dict):
                                latest = await self._redis.get_live_activity(
                                    user_id=device.user_id,
                                    activity_id=la_activity_id,
                                )
                                dup_won = (
                                    latest is not None
                                    and str(latest.get("device_id") or "") == device.id
                                    and str(latest.get("activity_version") or "")
                                    == str(conflict_dedup.get("new_version") or "")
                                    and str(latest.get("last_event_type") or "") == req.event_type
                                )
                            if dup_won:
                                la_dedup_suppressed_clients.add(la_client_id)
                                if expand_this_alert:
                                    alerted_client_ids.add(la_client_id)
                        break
                    if cas_status == 2 and la_client_id:
                        alerted_client_ids.add(la_client_id)
                        la_dedup_suppressed_clients.add(la_client_id)
                        suppressed_normal_jobs.pop(la_client_id, None)
                    else:
                        if la_alert is not None and la_client_id:
                            alerted_client_ids.add(la_client_id)
                        if fallback_job is not None and la_client_id:
                            suppressed_normal_jobs.pop(la_client_id, None)
                    queued += 1
                    break

                # Defensive fallback if a synthetic record lacked `activity_id`
                enc_la_fallback = (
                    None
                    if la_encrypted
                    else sanitize_encrypted_push_job({**sanitized_la_job, "encrypted_device": True})
                )
                synth_status = await self._redis.enqueue_push_job_checked(
                    sanitized_la_job,
                    user_id=device.user_id,
                    device_id=device.id,
                    encrypted_fallback_job=enc_la_fallback,
                )
                if synth_status == 2:
                    _escalate_to_encrypted_mode()
                    if self._dedup_window_seconds > 0 and req.event_type != "interrupted":
                        la_dedup_key = hashlib.sha256(f"{la_token}:{req.event_type}".encode()).hexdigest()[:24]
                if la_dedup_key and self._dedup_window_seconds > 0:
                    await self._redis.claim_live_activity_dedup(
                        la_dedup_key,
                        ttl_seconds=self._dedup_window_seconds,
                        value="1",
                    )
                if la_alert is not None and la_client_id:
                    alerted_client_ids.add(la_client_id)
                if fallback_job is not None and la_client_id:
                    suppressed_normal_jobs.pop(la_client_id, None)
                queued += 1
                break

        # Dispatch iOS 17.2+ Push-to-Start jobs for eligible clients without an active Live Activity.
        for pts in eligible_pts_records:
            pts_cid = str(pts.get("client_id") or "").strip()
            pts_tok = str(pts.get("push_to_start_token") or "").strip()
            if not pts_cid or not pts_tok:
                continue
            cp = await _get_client_prefs(pts_cid)
            eff_pts = _merge_effective_prefs(user_prefs, cp, pts)
            pts_cat_enabled = is_category_enabled(eff_pts, req.event_type)
            pts_expand = (
                req.event_type in ("approval", "question")
                and pts_cat_enabled
                and _should_expand_live_activity_alert(pts, req.event_type)
            )
            eff_sound = bool(eff_pts["notify_sound"])
            pts_alert_sound = (
                "default" if (bool(pts.get("alert_sound_enabled", True)) and eff_sound) else LIVE_ACTIVITY_SILENT_SOUND
            )
            pts_question_sound = (
                "default" if (bool(pts.get("question_sound_enabled", False)) and eff_sound) else LIVE_ACTIVITY_SILENT_SOUND
            )
            device_name = str(device.name or "工作设备").strip()
            pts_title = ENCRYPTED_LIVE_ACTIVITY_TITLE if effective_encrypted else (session_title or title)
            pts_phase = event_type_to_phase(req.event_type)
            initial_item = to_apns_session_item(
                sanitize_tracked_session(
                    {
                        "device_id": device.id,
                        "device_name": device_name,
                        "device_color": device_color,
                        "session_id": None if effective_encrypted else session_id,
                        "agent_id": None if effective_encrypted else agent_id,
                        "agent_name": None if effective_encrypted else agent_name,
                        "title": pts_title,
                        "detail": None if effective_encrypted else detail,
                        "phase": pts_phase,
                        "todo_done": 0 if effective_encrypted else (req_todo_done or 0),
                        "todo_total": 0 if effective_encrypted else (req_todo_total or 0),
                        "started_at_epoch": now_ts,
                        "updated_at_epoch": now_ts,
                        "encrypted": effective_encrypted,
                    },
                    force_encrypted=effective_encrypted,
                ),
                compact=False,
            )
            pts_attributes: dict[str, Any] = {
                "device_id": device.id,
                "device_name": device_name,
                "device_color": device_color,
                "session_id": None if effective_encrypted else session_id,
                "agent_id": None if effective_encrypted else agent_id,
                "agent_name": None if effective_encrypted else agent_name,
                "encrypted": effective_encrypted,
                "started_at_epoch": now_ts,
            }
            pts_la_meta: dict[str, Any] = {
                "user_id": device.user_id,
                "activity_id": "",
                "push_to_start": True,
                "registration_id": str(pts.get("registration_id") or ""),
                "apns_event_override": "start",
                "device_name": device_name,
                "encrypted": effective_encrypted,
                "title": None if effective_encrypted else pts_title,
                "detail": None if effective_encrypted else detail,
                "started_at_epoch": now_ts,
                "todo_done": 0 if effective_encrypted else (req_todo_done or 0),
                "todo_total": 0 if effective_encrypted else (req_todo_total or 0),
                "apns_environment": str(pts.get("apns_environment") or "production"),
                "attributes": pts_attributes,
                "sessions": [initial_item],
                "total_active_count": 1,
            }
            pts_alert: dict[str, str] | None = None
            if pts_expand:
                pts_alert = _build_la_alert(
                    event_type=req.event_type,
                    la_encrypted=effective_encrypted,
                    display_title=pts_title,
                    device_name=device_name,
                    body=body,
                    alert_sound=pts_alert_sound,
                    question_sound=pts_question_sound,
                )
                if pts_alert is not None:
                    pts_la_meta["alert"] = pts_alert

            pts_fallback = (
                suppressed_normal_jobs.get(pts_cid)
                if (pts_expand and pts_alert is not None and pts_cid in suppressed_normal_jobs)
                else None
            )
            pts_job: dict[str, Any] = {
                "schema_version": 2,
                "job_id": f"push_pts_{secrets.token_hex(10)}",
                "user_id": device.user_id,
                "client_id": pts_cid,
                "platform": "ios_live_activity",
                "push_token": pts_tok,
                "device_id": device.id,
                "event_type": req.event_type,
                "encrypted_device": effective_encrypted,
                "title": ENCRYPTED_PUSH_TITLE if effective_encrypted else title,
                "body": GENERIC_ENCRYPTED_ALERTS[req.event_type] if effective_encrypted else body,
                "session_id": None if effective_encrypted else session_id,
                "live_activity": pts_la_meta,
                "attempt": 0,
                "created_at": utc_now_iso(),
            }
            if event_id is not None:
                pts_job["event_id"] = event_id
            if pts_fallback is not None:
                pts_job["fallback_alert_job"] = pts_fallback
            sanitized_pts_job = sanitize_encrypted_push_job(pts_job)
            enc_pts_fallback = (
                None
                if effective_encrypted
                else sanitize_encrypted_push_job({**sanitized_pts_job, "encrypted_device": True})
            )
            pts_status = await self._redis.enqueue_push_job_checked(
                sanitized_pts_job,
                user_id=device.user_id,
                device_id=device.id,
                encrypted_fallback_job=enc_pts_fallback,
            )
            if pts_status == 2:
                _escalate_to_encrypted_mode()
            if pts_fallback is not None:
                suppressed_normal_jobs.pop(pts_cid, None)
            queued += 1

        # If a suppressed client's Live Activity vanished or conflicted before any LA job was committed
        # (and was not intentionally deduplicated), immediately enqueue its normal alert with commit-time E2EE guard.
        for leftover_cid in list(suppressed_normal_jobs):
            if leftover_cid in la_dedup_suppressed_clients:
                continue
            leftover_job = suppressed_normal_jobs[leftover_cid]
            if effective_encrypted:
                leftover_job = sanitize_encrypted_push_job({**leftover_job, "encrypted_device": True})
            enc_leftover = (
                None
                if effective_encrypted
                else sanitize_encrypted_push_job({**leftover_job, "encrypted_device": True})
            )
            lo_status = await self._redis.enqueue_push_job_checked(
                leftover_job,
                user_id=device.user_id,
                device_id=device.id,
                encrypted_fallback_job=enc_leftover,
            )
            if lo_status == 2:
                _escalate_to_encrypted_mode()
            queued += 1

        return PushNotificationAck(queued=queued, content_stripped=content_stripped)
