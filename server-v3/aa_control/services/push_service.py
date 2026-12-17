from __future__ import annotations

import hashlib
import secrets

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
    LIVE_ACTIVITY_ONLY_EVENTS,
    resolve_device_color_id,
    validate_mobile_push_token,
    validate_web_push_subscription,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.repositories import ControlRepository
from aa_control.infra.redis_store import RedisControlStore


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

        # Strict E2EE redline: encrypted devices never persist session_id, title, agent, or todo metadata in Redis.
        record = {
            "user_id": user_id,
            "client_id": cleaned_client_id,
            "activity_id": cleaned_activity_id,
            "push_token": cleaned_token,
            "device_id": device.id,
            "session_id": None if is_encrypted else ((req.session_id or "").strip() or None),
            "encrypted": is_encrypted,
            "device_name": device.name or (req.device_name or "").strip(),
            "device_color": device.color or (req.device_color or "").strip() or None,
            "title": None if is_encrypted else ((req.title or "").strip() or None),
            "agent_id": None if is_encrypted else ((req.agent_id or "").strip() or None),
            "agent_name": None if is_encrypted else ((req.agent_name or "").strip() or None),
            "started_at_epoch": float(req.started_at_epoch or 0.0),
            "todo_done": 0 if is_encrypted else int(req.todo_done or 0),
            "todo_total": 0 if is_encrypted else int(req.todo_total or 0),
            "apns_environment": req.apns_environment,
            "updated_at": utc_now_iso(),
        }
        return await self._redis.upsert_live_activity(
            user_id=user_id,
            activity_id=cleaned_activity_id,
            record=record,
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
        if is_encrypted:
            # Strictly strip all content, agent, session, and todo identifiers for encrypted devices.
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

        # Skip dedup for `interrupted` (idempotent because matching Live Activity records are deleted immediately).
        # For `progress`, include todo counters & detail in the dedup key so sequential steps are never dropped.
        if self._dedup_window_seconds > 0 and req.event_type != "interrupted":
            if is_encrypted:
                dedup_parts = f"{device.user_id}:{device.id}:{req.event_type}"
            elif req.event_type == "progress":
                dedup_parts = (
                    f"{device.user_id}:{device.id}:{req.event_type}:{session_id or ''}:"
                    f"{req_todo_done}:{req_todo_total}:{detail or ''}"
                )
            else:
                dedup_parts = f"{device.user_id}:{device.id}:{req.event_type}:{session_id or ''}:{title}:{body or ''}"
            dedup_key = hashlib.sha256(dedup_parts.encode("utf-8")).hexdigest()[:24]
            claimed = await self._redis.claim_push_dedup(
                dedup_key,
                ttl_seconds=self._dedup_window_seconds,
            )
            if not claimed:
                return PushNotificationAck(queued=0, content_stripped=content_stripped)

        queued = 0
        # Live Activity-only events (`progress`, `interrupted`) never fan out to alert banners.
        if not is_live_activity_only:
            clients = await self._repo.list_push_clients_for_user(device.user_id)
            for client in clients:
                if not client.push_token:
                    continue
                job = {
                    "job_id": f"push_{secrets.token_hex(10)}",
                    "client_id": client.id,
                    "platform": client.platform,
                    "push_token": client.push_token,
                    "device_id": device.id,
                    "event_type": req.event_type,
                    "encrypted_device": is_encrypted,
                    "title": title,
                    "body": body,
                    "session_id": session_id,
                    "agent_id": agent_id,
                    "device_color": device_color,
                    "attempt": 0,
                    "created_at": utc_now_iso(),
                }
                await self._redis.enqueue_push_job(job)
                queued += 1

        live_activities = await self._redis.list_live_activities(
            user_id=device.user_id,
            device_id=device.id,
            session_id=None if is_encrypted else session_id,
        )
        for la in live_activities:
            la_token = str(la.get("push_token") or "").strip()
            if not la_token:
                continue
            la_activity_id = str(la.get("activity_id") or "")
            la_encrypted = is_encrypted or bool(la.get("encrypted"))

            if la_encrypted:
                la_todo_done = 0
                la_todo_total = 0
                la_detail: str | None = None
            else:
                stored_done = max(0, int(la.get("todo_done") or 0))
                stored_total = max(0, int(la.get("todo_total") or 0))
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

                if req.event_type == "progress" and la_activity_id:
                    updated_record = dict(la)
                    updated_record["todo_done"] = la_todo_done
                    updated_record["todo_total"] = la_todo_total
                    updated_record["updated_at"] = utc_now_iso()
                    await self._redis.upsert_live_activity(
                        user_id=device.user_id,
                        activity_id=la_activity_id,
                        record=updated_record,
                    )

            la_job = {
                "job_id": f"push_la_{secrets.token_hex(10)}",
                "client_id": str(la.get("client_id") or ""),
                "platform": "ios_live_activity",
                "push_token": la_token,
                "device_id": device.id,
                "event_type": req.event_type,
                "encrypted_device": la_encrypted,
                "title": ENCRYPTED_PUSH_TITLE if la_encrypted else title,
                "body": GENERIC_ENCRYPTED_ALERTS[req.event_type] if la_encrypted else body,
                "session_id": None if la_encrypted else session_id,
                "live_activity": {
                    "user_id": device.user_id,
                    "activity_id": la_activity_id,
                    "device_name": str(device.name or la.get("device_name") or ""),
                    "encrypted": la_encrypted,
                    "title": None if la_encrypted else la.get("title"),
                    "detail": la_detail,
                    "started_at_epoch": float(la.get("started_at_epoch") or 0.0),
                    "todo_done": la_todo_done,
                    "todo_total": la_todo_total,
                    "apns_environment": str(la.get("apns_environment") or "production"),
                },
                "attempt": 0,
                "created_at": utc_now_iso(),
            }
            await self._redis.enqueue_push_job(la_job)
            queued += 1

            if req.event_type == "interrupted" and la_activity_id:
                await self._redis.delete_live_activity(
                    user_id=device.user_id,
                    activity_id=la_activity_id,
                )

        return PushNotificationAck(queued=queued, content_stripped=content_stripped)
