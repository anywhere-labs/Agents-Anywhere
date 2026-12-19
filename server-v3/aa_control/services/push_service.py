from __future__ import annotations

import hashlib
import secrets
from typing import Any

from aa_control.core.errors import ForbiddenError, NotFoundError, ValidationError
from aa_control.core.models import (
    AndroidPushRoute,
    IosPushRoute,
    MobilePushPlatform,
    PushNotificationAck,
    PushNotificationRequest,
    PutLiveActivityTokenRequest,
    PutMobilePushTokenRequest,
    PutWebPushSubscriptionRequest,
)
from aa_control.core.push import (
    DEFAULT_NORMAL_TITLES,
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    LIVE_ACTIVITY_DELAYED_END_SECONDS,
    LIVE_ACTIVITY_ONLY_EVENTS,
    LIVE_ACTIVITY_PROGRESS_ALERT_COOLDOWN_SECONDS,
    LIVE_ACTIVITY_SILENT_SOUND,
    live_activity_session_hash,
    resolve_device_color_id,
    sanitize_encrypted_push_job,
    validate_mobile_push_token,
    validate_web_push_subscription,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.repositories import ControlRepository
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
    if event_type == "activity":
        specific = la.get("expand_on_complete")
        return default_alerts if specific is None else bool(specific)
    if event_type == "error":
        specific = la.get("expand_on_error")
        return default_alerts if specific is None else bool(specific)
    return False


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
) -> dict[str, Any]:
    """Build the persisted Redis Live Activity record with strict E2EE allowlist.

    Separates the activity's own `encrypted` ownership from temporary mixed-mode privacy scrubbing (`scrub_content`):
    when a normal session activity is updated while a sibling encrypted activity exists on the same device, its
    plaintext metadata is stripped and its session routing is preserved via an irreversible `session_id_hash` digest
    instead of permanently mutating `encrypted=True` or moving it into the wildcard `*` index.
    """
    base: dict[str, Any] = {
        "user_id": user_id,
        "client_id": str(la.get("client_id") or ""),
        "activity_id": str(la.get("activity_id") or ""),
        "push_token": str(la.get("push_token") or ""),
        "device_id": device_id,
        "device_name": device_name,
        "device_color": device_color or la.get("device_color"),
        "encrypted": encrypted,
        "started_at_epoch": float(la.get("started_at_epoch") or 0.0),
        "apns_environment": str(la.get("apns_environment") or "production"),
        "expand_on_progress": bool(la.get("expand_on_progress")),
        "expand_on_alerts": bool(la.get("expand_on_alerts")),
        "expand_on_approval": la.get("expand_on_approval"),
        "expand_on_complete": la.get("expand_on_complete"),
        "expand_on_error": la.get("expand_on_error"),
        "alert_sound_enabled": bool(la.get("alert_sound_enabled", True)),
        "registration_id": la.get("registration_id"),
        "activity_version": activity_version,
        "last_event_type": last_event_type,
        "updated_at": updated_at,
    }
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
    """Enqueues push notifications into Redis retry queue and manages Web Push subscriptions.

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
    ) -> None:
        self._repo = repo
        self._redis = redis_store
        self._vapid_public_key = vapid_public_key
        self._ios_route: IosPushRoute = ios_route
        self._android_route: AndroidPushRoute = android_route
        self._apns_live_activity_enabled = apns_live_activity_enabled
        self._dedup_window_seconds = max(0, dedup_window_seconds)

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

    async def register_web_push_subscription(
        self,
        *,
        user_id: str,
        req: PutWebPushSubscriptionRequest,
    ) -> str:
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

        await self._repo.upsert_client(
            client_id=cleaned_client_id,
            user_id=user_id,
            platform="web",
            label=(req.label or "").strip(),
            push_token=validated.to_storage_json(),
            update_push_token=True,
        )
        return cleaned_client_id

    async def unregister_web_push_subscription(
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
        return await self._repo.clear_client_push_token_for_user(
            user_id=user_id,
            client_id=cleaned_client_id,
        )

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
        return await self._repo.clear_client_push_token_for_user(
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

        # Strict E2EE redline: encrypted devices (and registrations while a sibling encrypted activity exists)
        # never persist plaintext session_id, title, agent, or todo metadata in Redis.
        base_record = {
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
            "expand_on_complete": req.expand_on_complete,
            "expand_on_error": req.expand_on_error,
            "alert_sound_enabled": bool(req.alert_sound_enabled),
            "registration_id": secrets.token_hex(8),
            "activity_version": secrets.token_hex(8),
            "last_event_type": None,
            "updated_at": utc_now_iso(),
        }
        scrubbed_record = {
            **base_record,
            "session_id": None,
            "session_id_hash": None if is_encrypted else reg_session_hash,
            "title": None,
            "agent_id": None,
            "agent_name": None,
            "todo_done": 0,
            "todo_total": 0,
        }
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
            # Pass `scrubbed_record` into the atomic Lua upsert so if an encrypted sibling registers
            # concurrently between `list_live_activities` and commit, Redis atomically persists the scrubbed
            # hashed-routing record instead of plaintext (zero concurrent plaintext window).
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
    ) -> bool:
        cleaned = activity_id.strip()
        if not cleaned:
            raise ValidationError("activity_id must be non-empty")
        return await self._redis.delete_live_activity(user_id=user_id, activity_id=cleaned)

    async def get_preferences(self, *, user_id: str) -> bool:
        return await self._repo.get_user_notify_shared_activity(user_id)

    async def set_preferences(self, *, user_id: str, notify_shared_activity: bool) -> bool:
        return await self._repo.set_user_notify_shared_activity(user_id, notify_shared_activity)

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

        # Suppress collaborator-triggered pushes to the device owner unless explicitly opted in.
        # Backward compatibility: older Connectors omit `actor_role` (`None`), which continues to notify normally.
        if req.actor_role == "collaborator":
            allow_shared = await self._repo.get_user_notify_shared_activity(device.user_id)
            if not allow_shared:
                return PushNotificationAck(queued=0, content_stripped=is_encrypted)

        device_color = resolve_device_color_id(device.id, device.color)
        is_live_activity_only = req.event_type in LIVE_ACTIVITY_ONLY_EVENTS

        # Fetch active Live Activities BEFORE dedup & content extraction so an encrypted Live Activity
        # during a mode-hint transition conservatively protects BOTH normal alerts and ALL Live Activities
        # on this device (P1-3).
        live_activities = await self._redis.list_live_activities(
            user_id=device.user_id,
            device_id=device.id,
            session_id=None if is_encrypted else req.session_id,
        )
        # Prefer the most recently updated Live Activity per client so per-client alert dedup targets the freshest island.
        live_activities.sort(key=lambda item: str(item.get("updated_at") or ""), reverse=True)

        any_la_encrypted = any(bool(la.get("encrypted")) for la in live_activities)
        effective_encrypted = is_encrypted or any_la_encrypted

        if effective_encrypted:
            # Strictly strip all content, agent, session, and todo identifiers for encrypted devices
            # (or devices with any active encrypted Live Activity).
            title = ENCRYPTED_PUSH_TITLE
            body: str | None = GENERIC_ENCRYPTED_ALERTS[req.event_type]
            session_id: str | None = None
            agent_id: str | None = None
            detail: str | None = None
            req_todo_done: int | None = None
            req_todo_total: int | None = None
            content_stripped = True
        else:
            title = (req.title or "").strip() or DEFAULT_NORMAL_TITLES[req.event_type]
            body = (req.body or "").strip() or None
            session_id = req.session_id
            agent_id = (req.agent_id or "").strip() or None
            detail = (req.detail or "").strip() or None
            req_todo_done = req.todo_done
            req_todo_total = req.todo_total
            content_stripped = False

        # Separate normal alert-banner deduplication from Live Activity lifecycle transitions so
        # rapid turn-restart sequences (`progress` -> `activity` -> `progress` -> `activity`) never
        # get swallowed before invalidating/scheduling Live Activity state updates.
        alert_allowed = not is_live_activity_only
        if alert_allowed and self._dedup_window_seconds > 0:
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
                (req.event_type if effective_encrypted else f"{req.event_type}:{title}:{body or ''}").encode()
            ).hexdigest()[:24]
            if (self._dedup_window_seconds > 0 and not is_live_activity_only)
            else None
        )

        # Suppress duplicate normal alert banners on iPhones already covered by an auto-expanding Live Activity
        # for this event category. Keep a pre-sanitized fallback job in case APNs Live Activity delivery fails
        # or is superseded — including for genuine cross-turn transitions even when global 5s banner dedup fired.
        covered_client_ids: set[str] = set()
        transition_fallback_client_ids: set[str] = set()
        if self._apns_live_activity_enabled and not is_live_activity_only:
            for la in live_activities:
                la_token = str(la.get("push_token") or "").strip()
                la_client_id = str(la.get("client_id") or "").strip()
                if la_token and la_client_id and _should_expand_live_activity_alert(la, req.event_type):
                    covered_client_ids.add(la_client_id)
                    if str(la.get("last_event_type") or "") != req.event_type:
                        transition_fallback_client_ids.add(la_client_id)

        queued = 0
        suppressed_normal_jobs: dict[str, dict[str, Any]] = {}

        def _escalate_to_encrypted_mode() -> None:
            nonlocal effective_encrypted, content_stripped, title, body, session_id, agent_id
            nonlocal detail, req_todo_done, req_todo_total, event_session_key, event_alert_sig
            nonlocal suppressed_normal_jobs
            effective_encrypted = True
            content_stripped = True
            title = ENCRYPTED_PUSH_TITLE
            body = GENERIC_ENCRYPTED_ALERTS[req.event_type]
            session_id = None
            agent_id = None
            detail = None
            req_todo_done = None
            req_todo_total = None
            event_session_key = "*"
            event_alert_sig = (
                hashlib.sha256(req.event_type.encode()).hexdigest()[:24]
                if (self._dedup_window_seconds > 0 and not is_live_activity_only)
                else None
            )
            suppressed_normal_jobs = {
                cid: sanitize_encrypted_push_job({**sjob, "encrypted_device": True})
                for cid, sjob in suppressed_normal_jobs.items()
            }

        # Live Activity-only events (`progress`, `interrupted`) never fan out to alert banners.
        if not is_live_activity_only and (alert_allowed or transition_fallback_client_ids):
            clients = await self._repo.list_push_clients_for_user(device.user_id)
            for client in clients:
                if not client.push_token:
                    continue
                is_covered = client.id in covered_client_ids
                if not alert_allowed and client.id not in transition_fallback_client_ids:
                    continue
                job: dict[str, Any] = {
                    "job_id": f"push_{secrets.token_hex(10)}",
                    "client_id": client.id,
                    "platform": client.platform,
                    "push_token": client.push_token,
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

        raw_routing_session_id = None if is_encrypted else req.session_id
        for initial_la in live_activities:
            la: dict[str, Any] | None = initial_la
            la_activity_id = str(la.get("activity_id") or "")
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
                # Outbound privacy uses `effective_encrypted` (covers mixed-mode sibling encrypted LA), while
                # the activity's own persisted `encrypted` flag stays tied to device mode or its own registration.
                la_encrypted = effective_encrypted or bool(la.get("encrypted"))
                la_record_encrypted = is_encrypted or bool(la.get("encrypted"))
                expand_this_alert = _should_expand_live_activity_alert(la, req.event_type)
                expand_on_progress = bool(la.get("expand_on_progress"))
                alert_sound_enabled = bool(la.get("alert_sound_enabled", True))
                alert_sound = "default" if alert_sound_enabled else LIVE_ACTIVITY_SILENT_SOUND
                device_name = str(device.name or la.get("device_name") or "").strip()
                display_title = str(la.get("title") or "").strip() or title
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

                # Read-only version-bound per-Live-Activity dedup check BEFORE CAS; the versioned dedup
                # record is written atomically inside the CAS Lua transaction alongside `RPUSH`.
                la_dedup_key: str | None = None
                if self._dedup_window_seconds > 0 and req.event_type != "interrupted":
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
                    if prev_event_type == req.event_type:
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

                # At most one Live Activity per `client_id` attaches `aps.alert` per event to prevent double rings.
                can_alert_client = (not la_client_id) or (la_client_id not in alerted_client_ids)
                la_alert: dict[str, str] | None = None
                if can_alert_client and req.event_type == "approval" and expand_this_alert:
                    if la_encrypted:
                        la_alert = {
                            "title": ENCRYPTED_PUSH_TITLE,
                            "body": GENERIC_ENCRYPTED_ALERTS["approval"],
                            "sound": alert_sound,
                        }
                    else:
                        la_alert = {
                            "title": "等待确认",
                            "body": body or _format_live_activity_alert_body(display_title, device_name) or "Agent 等待你的确认",
                            "sound": alert_sound,
                        }
                elif can_alert_client and req.event_type == "activity" and expand_this_alert:
                    if la_encrypted:
                        la_alert = {
                            "title": ENCRYPTED_PUSH_TITLE,
                            "body": GENERIC_ENCRYPTED_ALERTS["activity"],
                            "sound": alert_sound,
                        }
                    else:
                        la_alert = {
                            "title": "回复已完成",
                            "body": _format_live_activity_alert_body(display_title, device_name) or body or "回复已完成",
                            "sound": alert_sound,
                        }
                elif can_alert_client and req.event_type == "error" and expand_this_alert:
                    if la_encrypted:
                        la_alert = {
                            "title": ENCRYPTED_PUSH_TITLE,
                            "body": GENERIC_ENCRYPTED_ALERTS["error"],
                            "sound": alert_sound,
                        }
                    else:
                        la_alert = {
                            "title": "执行出错",
                            "body": body or _format_live_activity_alert_body(display_title, device_name) or "执行出错",
                            "sound": alert_sound,
                        }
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

                new_version = prev_version if req.event_type == "interrupted" else (secrets.token_hex(8) if la_activity_id else prev_version)

                la_meta: dict[str, Any] = {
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

                la_job: dict[str, Any] = {
                    "schema_version": 2,
                    "job_id": f"push_la_{secrets.token_hex(10)}",
                    "client_id": la_client_id,
                    "platform": "ios_live_activity",
                    "push_token": la_token,
                    "device_id": device.id,
                    "event_type": req.event_type,
                    "encrypted_device": la_encrypted,
                    "title": ENCRYPTED_PUSH_TITLE if la_encrypted else title,
                    "body": GENERIC_ENCRYPTED_ALERTS[req.event_type] if la_encrypted else body,
                    "session_id": None if la_encrypted else session_id,
                    "live_activity": la_meta,
                    "attempt": 0,
                    "created_at": utc_now_iso(),
                }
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
                    if req.event_type == "progress":
                        cas_client_alert_scope = (la_client_id, device.id, event_session_key)
                        cas_client_alert_sig = "__CLEAR__"
                    elif not is_live_activity_only and la_alert is not None and event_alert_sig:
                        cas_client_alert_scope = (la_client_id, device.id, event_session_key)
                        cas_client_alert_sig = event_alert_sig
                        cas_client_alert_ttl = self._dedup_window_seconds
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
                    if la_dedup_key
                    else None
                )

                if req.event_type == "interrupted" and la_activity_id:
                    # Strictly match `prev_version` (including `""` for legacy records), device, session, and token,
                    # and atomically delete + clear alert state + check encrypted sibling + enqueue in ONE Lua call.
                    del_status = await self._redis.delete_live_activity_if_match_status(
                        user_id=device.user_id,
                        activity_id=la_activity_id,
                        expected_push_token=la_token,
                        expected_version=prev_version,
                        expected_device_id=device.id,
                        expected_session_id=prev_session_id,
                        expected_session_id_hash=prev_session_id_hash,
                        check_session_id=True,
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
                        scrub_content=la_encrypted,
                        todo_done=la_todo_done if req.event_type == "progress" else stored_done,
                        todo_total=la_todo_total if req.event_type == "progress" else stored_total,
                        activity_version=new_version,
                        last_event_type=req.event_type,
                        updated_at=utc_now_iso(),
                    )
                    # Atomic Lua CAS: verifies exact token, device, session, version, AND commit-time encrypted
                    # sibling state (`-1` triggers immediate E2EE escalation without writing plaintext!), refreshes
                    # encrypted-set TTL, arbitrates client alert right, enqueues job, and writes versioned dedup.
                    cas_status = await self._redis.cas_update_live_activity_status(
                        user_id=device.user_id,
                        activity_id=la_activity_id,
                        expected_push_token=la_token,
                        expected_version=prev_version,
                        expected_device_id=device.id,
                        expected_session_id=prev_session_id,
                        expected_session_id_hash=prev_session_id_hash,
                        check_session_id=True,
                        new_record=updated_record,
                        enqueue_job=sanitized_la_job,
                        silent_enqueue_job=sanitized_silent_job,
                        dedup_key=la_dedup_key,
                        dedup_value=dedup_meta_value,
                        dedup_ttl_seconds=self._dedup_window_seconds,
                        client_alert_scope=cas_client_alert_scope,
                        client_alert_sig=cas_client_alert_sig,
                        client_alert_ttl_seconds=cas_client_alert_ttl,
                        require_no_encrypted_sibling=not la_encrypted,
                    )
                    if cas_status == -1 and not la_encrypted:
                        _escalate_to_encrypted_mode()
                        continue
                    if cas_status == 0:
                        # Strict version-bound conflict check (P1-1 + P1-2): only suppress leftover normal
                        # fallback and sibling-activity alerts when a concurrent duplicate literally won from
                        # our exact `prev_version` — never from a previous turn's stale dedup key.
                        if la_client_id and la_dedup_key:
                            conflict_dedup = await self._redis.get_live_activity_dedup(la_dedup_key)
                            dup_won = conflict_dedup is not None and _dedup_meta_matches_concurrent_winner(
                                conflict_dedup,
                                prev_version=prev_version,
                                event_type=req.event_type,
                                device_id=device.id,
                                session_id=dedup_session_id,
                            )
                            if dup_won and not prev_version and isinstance(conflict_dedup, dict):
                                # Legacy record with empty initial version: also confirm current Redis record
                                # matches the winner's committed version and event.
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
                        # Another concurrent request/activity already alerted this client; this activity was
                        # updated silently without attaching `aps.alert` or a duplicate fallback.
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
                        la_dedup_key = hashlib.sha256(
                            f"{la_token}:{req.event_type}".encode()
                        ).hexdigest()[:24]
                if la_dedup_key and self._dedup_window_seconds > 0:
                    # Synthetic records lacking `activity_id` never enter CAS conflict paths; write only `"1"`
                    # so no plaintext `session_id` can ever be written even if an encrypted activity registers concurrently.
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

        # If a suppressed client's Live Activity vanished or conflicted before any LA job was committed
        # (and was not intentionally deduplicated), immediately enqueue its normal alert with commit-time E2EE guard.
        # Iterate over a key snapshot and re-read from `suppressed_normal_jobs` (plus enforce `effective_encrypted`)
        # so mid-loop E2EE escalation on client #1 ALWAYS sanitizes client #2+ too.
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
