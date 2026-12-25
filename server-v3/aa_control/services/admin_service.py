from __future__ import annotations

import asyncio
import time
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from loguru import logger

from aa_control.core.auth import format_device_principal, hash_password
from aa_control.core.config import ControlSettings
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError, ValidationError
from aa_control.core.models import (
    AcknowledgeAnnouncementResponse,
    AdminAnalyticsDailyPoint,
    AdminAnalyticsLiveResponse,
    AdminAnalyticsPeriodComparison,
    AdminAnalyticsTrendsResponse,
    AdminAnnouncementSettings,
    AdminAuditLogListResponse,
    AdminAuditLogView,
    AdminCreateUserRequest,
    AdminDeviceListResponse,
    AdminDeviceSummaryView,
    AdminDrivePolicyListItem,
    AdminDrivePolicyListResponse,
    AdminHourlyActivityPoint,
    AdminKeyCountItem,
    AdminMetricDelta,
    AdminPreviewPolicyRecord,
    AdminRetentionCohortPoint,
    AdminSystemSettingsView,
    AdminTopDriveUserItem,
    AdminUpdateUserRequest,
    AdminUserDetailResponse,
    AdminUserListResponse,
    AdminUserOAuthAccountView,
    AdminUserSearchHit,
    AdminUserSearchResponse,
    AdminUserSummaryView,
    AnalyticsCacheSource,
    DrivePolicyOverrideView,
    PublicAnnouncementResponse,
    PublicAnnouncementView,
    UpdateAdminSystemSettingsRequest,
    WatchDevicesEvent,
)
from aa_control.core.utc import utc_now, utc_now_iso
from aa_control.infra.db.admin_repository import (
    AdminRepository,
    DailyRollupRow,
    RetentionCohortSpec,
)
from aa_control.infra.db.repositories import ControlRepository, UserRow
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import RouterPoolPort

APP_VERSION = "3.0.0"

_LIVE_CACHE_KEY = "live"
_SINGLE_FLIGHT_POLL_ATTEMPTS = 4
_SINGLE_FLIGHT_POLL_SLEEP_SECONDS = 0.12


class AdminService:
    """Admin console management, fleet governance, runtime settings, and privacy-safe analytics."""

    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        admin_repo: AdminRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
    ) -> None:
        self._settings = settings
        self._repo = repo
        self._admin_repo = admin_repo
        self._redis = redis_store
        self._routers = router_pool

    # ------------------------------------------------------------------
    # Public & Admin Announcements + Runtime System Settings
    # ------------------------------------------------------------------

    @staticmethod
    def _next_monotonic_published_at(prev_published_at: str | None) -> str:
        now_dt = datetime.now(UTC).replace(microsecond=0)
        if prev_published_at:
            try:
                prev_dt = datetime.fromisoformat(prev_published_at.replace("Z", "+00:00"))
                if prev_dt.tzinfo is None:
                    prev_dt = prev_dt.replace(tzinfo=UTC)
                if now_dt <= prev_dt:
                    now_dt = prev_dt.replace(microsecond=0) + timedelta(seconds=1)
            except ValueError:
                pass
        return now_dt.isoformat().replace("+00:00", "Z")

    async def get_public_announcement(self, *, user_id: str | None = None) -> PublicAnnouncementResponse:
        ann = await self._load_announcement()
        read_at = await self._repo.get_user_announcement_read_at(user_id) if user_id else None
        if not ann.enabled or not ann.markdown.strip() or not ann.published_at:
            return PublicAnnouncementResponse(announcement=None, read_at=read_at)
        return PublicAnnouncementResponse(
            announcement=PublicAnnouncementView(
                markdown=ann.markdown,
                published_at=ann.published_at,
            ),
            read_at=read_at,
        )

    async def acknowledge_announcement(
        self, *, user_id: str, published_at: str
    ) -> AcknowledgeAnnouncementResponse:
        trimmed = published_at.strip()
        try:
            datetime.fromisoformat(trimmed.replace("Z", "+00:00"))
        except ValueError as exc:
            raise ValidationError("published_at must be a valid ISO-8601 timestamp") from exc
        read_at = await self._repo.set_user_announcement_read_at(user_id, trimmed)
        return AcknowledgeAnnouncementResponse(read_at=read_at)

    async def get_system_settings(self) -> AdminSystemSettingsView:
        all_overrides = await self._repo.get_all_system_settings()
        reg_open = all_overrides.get("registration_open")
        prv_enabled = all_overrides.get("preview_enabled")
        prv_public = all_overrides.get("preview_public_enabled")
        return AdminSystemSettingsView(
            auth_mode=self._settings.auth_mode,
            registration_open=(
                reg_open if isinstance(reg_open, bool) else self._settings.registration_open
            ),
            preview_enabled=(
                prv_enabled if isinstance(prv_enabled, bool) else self._settings.previews.enabled
            ),
            preview_public_enabled=(
                prv_public if isinstance(prv_public, bool) else self._settings.previews.public_enabled
            ),
            announcement=self._decode_announcement(all_overrides.get("announcement")),
            server_time=utc_now_iso(),
        )

    async def update_system_settings(
        self,
        *,
        req: UpdateAdminSystemSettingsRequest,
        admin_user_id: str,
    ) -> AdminSystemSettingsView:
        actor = f"admin:{admin_user_id}"
        changed: dict[str, Any] = {}
        if req.registration_open is not None:
            await self._repo.set_system_setting(
                key="registration_open",
                value=req.registration_open,
                updated_by=admin_user_id,
            )
            changed["registration_open"] = req.registration_open
        if req.preview_enabled is not None:
            await self._repo.set_system_setting(
                key="preview_enabled",
                value=req.preview_enabled,
                updated_by=admin_user_id,
            )
            changed["preview_enabled"] = req.preview_enabled
        if req.preview_public_enabled is not None:
            await self._repo.set_system_setting(
                key="preview_public_enabled",
                value=req.preview_public_enabled,
                updated_by=admin_user_id,
            )
            changed["preview_public_enabled"] = req.preview_public_enabled
        if req.announcement is not None:
            prev = await self._load_announcement()
            markdown = req.announcement.markdown.strip()
            if req.announcement.enabled and not markdown:
                raise ValidationError("announcement markdown cannot be empty when enabled")
            if len(req.announcement.markdown) > 20_000:
                raise ValidationError("announcement markdown must be <= 20000 characters")
            if req.announcement.enabled:
                content_changed = markdown != prev.markdown.strip()
                newly_enabled = not prev.enabled
                if newly_enabled or content_changed or not prev.published_at:
                    published_at = self._next_monotonic_published_at(prev.published_at)
                else:
                    published_at = prev.published_at
            else:
                published_at = prev.published_at
            payload = {
                "enabled": req.announcement.enabled,
                "markdown": req.announcement.markdown,
                "published_at": published_at,
            }
            await self._repo.set_system_setting(
                key="announcement",
                value=payload,
                updated_by=admin_user_id,
            )
            changed["announcement_enabled"] = req.announcement.enabled

        if changed:
            await self._repo.record_audit(
                user_id=admin_user_id,
                actor=actor,
                action="admin.settings.update",
                metadata=changed,
            )
        return await self.get_system_settings()

    # ------------------------------------------------------------------
    # Users Management, Fast Search & Detail Inspector
    # ------------------------------------------------------------------

    async def search_users(
        self,
        *,
        query: str | None = None,
        limit: int = 10,
        include_disabled: bool = True,
    ) -> AdminUserSearchResponse:
        hits = await self._admin_repo.search_users_lightweight(
            query=query,
            limit=limit,
            include_disabled=include_disabled,
        )
        return AdminUserSearchResponse(
            users=[
                AdminUserSearchHit(
                    id=user.id,
                    email=user.email,
                    display_name=user.display_name,
                    avatar=user.avatar,
                    role=user.role,
                    disabled=user.disabled,
                    matched_via=matched_via,  # type: ignore[arg-type]
                )
                for user, matched_via in hits
            ]
        )

    async def get_user_detail(self, *, target_user_id: str) -> AdminUserDetailResponse:
        target = await self._repo.get_user_by_id(target_user_id)
        if target is None:
            raise NotFoundError(f"user {target_user_id} not found")

        aggregates = await self._admin_repo.get_user_aggregates([target.id])
        agg = aggregates.get(target.id, {})
        all_device_ids: list[str] = agg.get("device_ids", [])

        bundle = await self._admin_repo.get_user_detail_bundle(
            user_id=target.id,
            user_email=target.email,
            user_display_name=target.display_name,
        )
        presences = await self._redis.get_presences(all_device_ids) if all_device_ids else {}
        online_count = sum(1 for did in all_device_ids if did in presences)

        summary = AdminUserSummaryView(
            id=target.id,
            email=target.email,
            display_name=target.display_name,
            avatar=target.avatar,
            role=target.role,
            disabled=target.disabled,
            created_at=target.created_at,
            updated_at=target.updated_at,
            device_count=len(all_device_ids),
            online_device_count=online_count,
            drive_used_bytes=int(agg.get("drive_used_bytes") or 0),
            active_previews=int(agg.get("active_previews") or 0),
            active_mcp_grants=int(agg.get("active_mcp_grants") or 0),
            last_active_at=agg.get("last_active_at"),
        )

        recent_devices = []
        for row in bundle.recent_devices:
            snap = presences.get(row.id)
            state = "online" if snap is not None else "offline"
            recent_devices.append(
                AdminDeviceSummaryView(
                    id=row.id,
                    user_id=row.user_id,
                    user_email=row.user_email,
                    user_display_name=row.user_display_name,
                    name=row.name,
                    platform=(snap.platform if snap is not None else row.platform),  # type: ignore[arg-type]
                    connector_version=snap.connector_version if snap is not None else row.connector_version,
                    mode_hint=(snap.mode_hint if snap is not None else row.mode_hint),  # type: ignore[arg-type]
                    presence=state,  # type: ignore[arg-type]
                    created_at=row.created_at,
                    last_seen_at=snap.last_seen_at if snap is not None else row.last_seen_at,
                )
            )

        drive_override = (
            DrivePolicyOverrideView(
                quota_bytes=bundle.drive_policy.quota_bytes,
                max_file_bytes=bundle.drive_policy.max_file_bytes,
                default_ttl_seconds=bundle.drive_policy.default_ttl_seconds,
                max_ttl_seconds=bundle.drive_policy.max_ttl_seconds,
                updated_by=bundle.drive_policy.updated_by,
                updated_at=bundle.drive_policy.updated_at,
            )
            if bundle.drive_policy is not None
            else None
        )
        preview_override = (
            AdminPreviewPolicyRecord(
                user_id=bundle.preview_policy.user_id,
                email=target.email,
                display_name=target.display_name,
                allow_private=bundle.preview_policy.allow_private,
                allow_public=bundle.preview_policy.allow_public,
                max_active=bundle.preview_policy.max_active,
                max_ttl_minutes=bundle.preview_policy.max_ttl_minutes,
            )
            if bundle.preview_policy is not None
            else None
        )

        return AdminUserDetailResponse(
            user=summary,
            oauth_accounts=[
                AdminUserOAuthAccountView(
                    provider=oa.provider,
                    subject=oa.subject,
                    email=oa.email,
                    display_name=oa.display_name,
                    created_at=oa.created_at,
                )
                for oa in bundle.oauth_accounts
            ],
            recent_devices=recent_devices,
            drive_policy=drive_override,
            preview_policy=preview_override,
            recent_audit_logs=[
                AdminAuditLogView(
                    id=log.id,
                    user_id=log.user_id,
                    user_email=log.user_email,
                    actor=log.actor,
                    action=log.action,
                    device_id=log.device_id,
                    session_id=log.session_id,
                    metadata=log.metadata,
                    created_at=log.created_at,
                )
                for log in bundle.recent_audit_logs
            ],
            client_platforms=bundle.client_platforms,
            server_time=utc_now_iso(),
        )

    async def list_users(
        self,
        *,
        query: str | None = None,
        role: str | None = None,
        disabled: bool | None = None,
        sort: str = "created_desc",
        limit: int = 50,
        offset: int = 0,
    ) -> AdminUserListResponse:
        rows, total = await self._admin_repo.list_users_paginated(
            query=query,
            role=role,
            disabled=disabled,
            sort=sort,
            limit=limit,
            offset=offset,
        )
        user_ids = [r.id for r in rows]
        aggregates = await self._admin_repo.get_user_aggregates(user_ids)
        all_device_ids = [did for uid in user_ids for did in aggregates.get(uid, {}).get("device_ids", [])]
        presences = await self._redis.get_presences(all_device_ids) if all_device_ids else {}

        items: list[AdminUserSummaryView] = []
        for u in rows:
            agg = aggregates.get(u.id, {})
            dids: list[str] = agg.get("device_ids", [])
            online_count = sum(1 for did in dids if did in presences)
            items.append(
                AdminUserSummaryView(
                    id=u.id,
                    email=u.email,
                    display_name=u.display_name,
                    avatar=u.avatar,
                    role=u.role,
                    disabled=u.disabled,
                    created_at=u.created_at,
                    updated_at=u.updated_at,
                    device_count=len(dids),
                    online_device_count=online_count,
                    drive_used_bytes=int(agg.get("drive_used_bytes") or 0),
                    active_previews=int(agg.get("active_previews") or 0),
                    active_mcp_grants=int(agg.get("active_mcp_grants") or 0),
                    last_active_at=agg.get("last_active_at"),
                )
            )
        return AdminUserListResponse(users=items, total=total, server_time=utc_now_iso())

    async def create_user(
        self,
        *,
        req: AdminCreateUserRequest,
        admin_user_id: str,
    ) -> AdminUserSummaryView:
        if self._settings.auth_mode != "local":
            raise ForbiddenError(
                "creating password users is disabled in oidc auth mode",
                code="local_auth_disabled",
            )
        email = req.email.strip().lower()
        if "@" not in email:
            raise ValidationError("valid email is required")
        existing = await self._repo.get_user_by_email(email)
        if existing is not None:
            raise ConflictError("email is already registered")
        pw_hash = hash_password(req.password, iterations=self._settings.password_iterations)
        created = await self._repo.create_user(
            email=email,
            password_hash=pw_hash,
            display_name=req.display_name.strip(),
            role=req.role,
        )
        await self._repo.record_audit(
            user_id=created.id,
            actor=f"admin:{admin_user_id}",
            action="admin.user.create",
            metadata={"role": created.role},
        )
        await self._invalidate_live_cache()
        return _user_to_admin_summary(created)

    async def update_user(
        self,
        *,
        target_user_id: str,
        req: AdminUpdateUserRequest,
        admin_user_id: str,
    ) -> AdminUserSummaryView:
        target = await self._repo.get_user_by_id(target_user_id)
        if target is None:
            raise NotFoundError(f"user {target_user_id} not found")

        if target.id == admin_user_id:
            if req.role is not None and req.role != target.role:
                raise ConflictError("cannot change your own role", code="self_modification_forbidden")
            if req.disabled is True:
                raise ConflictError("cannot disable your own account", code="self_modification_forbidden")

        # Prevent removing or disabling the last active administrator.
        losing_admin = (
            target.role == "admin"
            and not target.disabled
            and ((req.role is not None and req.role != "admin") or req.disabled is True)
        )
        if losing_admin and (await self._admin_repo.count_admins()) <= 1:
            raise ConflictError("cannot demote or disable the last active administrator", code="last_admin")

        password_hash: str | None = None
        if req.password is not None:
            if self._settings.auth_mode != "local":
                raise ForbiddenError("password reset is disabled in oidc auth mode", code="local_auth_disabled")
            password_hash = hash_password(req.password, iterations=self._settings.password_iterations)

        updated = await self._admin_repo.update_user_admin(
            user_id=target.id,
            display_name=req.display_name.strip() if req.display_name is not None else None,
            role=req.role,
            disabled=req.disabled,
            password_hash=password_hash,
        )
        assert updated is not None

        if req.disabled is True:
            await self._repo.revoke_all_refresh_tokens_for_user(target.id)
            client_ids = await self._repo.list_client_ids_for_user(target.id)
            await self._redis.clear_all_user_push_state(user_id=target.id, client_ids=client_ids)
            await self._repo.close_all_previews_for_user(target.id)

        await self._repo.record_audit(
            user_id=target.id,
            actor=f"admin:{admin_user_id}",
            action="admin.user.update",
            metadata={
                "role": updated.role,
                "disabled": updated.disabled,
                "password_reset": password_hash is not None,
            },
        )
        await self._invalidate_live_cache()
        return _user_to_admin_summary(updated)

    async def delete_user(self, *, target_user_id: str, admin_user_id: str) -> bool:
        if target_user_id == admin_user_id:
            raise ConflictError("cannot delete your own account", code="self_modification_forbidden")
        target = await self._repo.get_user_by_id(target_user_id)
        if target is None:
            raise NotFoundError(f"user {target_user_id} not found")
        if target.role == "admin" and not target.disabled and (await self._admin_repo.count_admins()) <= 1:
            raise ConflictError("cannot delete the last active administrator", code="last_admin")

        client_ids = await self._repo.list_client_ids_for_user(target.id)
        device_ids = await self._admin_repo.delete_user(target.id)
        await self._redis.clear_all_user_push_state(user_id=target.id, client_ids=client_ids)
        for did in device_ids:
            await self._redis.clear_presence(did)
            await self._redis.clear_normal_device_digest(user_id=target.id, device_id=did)
        await self._repo.record_audit(
            user_id=admin_user_id,
            actor=f"admin:{admin_user_id}",
            action="admin.user.delete",
            metadata={"deleted_user_id": target.id, "deleted_devices": len(device_ids)},
        )
        await self._invalidate_live_cache()
        return True

    # ------------------------------------------------------------------
    # Fleet Devices Management (SQL-paginated + Redis online ZSET index)
    # ------------------------------------------------------------------

    async def list_devices(
        self,
        *,
        query: str | None = None,
        user_id: str | None = None,
        mode: str | None = None,
        presence: str | None = None,
        platform: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> AdminDeviceListResponse:
        online_ids = await self._redis.get_online_device_ids()
        rows, total, online_total = await self._admin_repo.list_devices_paginated(
            query=query,
            user_id=user_id,
            mode=mode,
            platform=platform,
            presence=presence,
            online_device_ids=online_ids,
            limit=limit,
            offset=offset,
        )
        presences = await self._redis.get_presences([r.id for r in rows]) if rows else {}
        page: list[AdminDeviceSummaryView] = []
        for row in rows:
            snap = presences.get(row.id)
            state = "online" if snap is not None else "offline"
            page.append(
                AdminDeviceSummaryView(
                    id=row.id,
                    user_id=row.user_id,
                    user_email=row.user_email,
                    user_display_name=row.user_display_name,
                    name=row.name,
                    platform=(snap.platform if snap is not None else row.platform),  # type: ignore[arg-type]
                    connector_version=snap.connector_version if snap is not None else row.connector_version,
                    mode_hint=(snap.mode_hint if snap is not None else row.mode_hint),  # type: ignore[arg-type]
                    presence=state,  # type: ignore[arg-type]
                    created_at=row.created_at,
                    last_seen_at=snap.last_seen_at if snap is not None else row.last_seen_at,
                )
            )
        return AdminDeviceListResponse(
            devices=page,
            total=total,
            online_total=online_total,
            server_time=utc_now_iso(),
        )

    async def force_delete_device(self, *, device_id: str, admin_user_id: str) -> bool:
        row = await self._repo.get_device(device_id)
        if row is None:
            raise NotFoundError(f"device {device_id} not found")
        presence = await self._redis.get_presence(row.id)
        await self._redis.clear_presence(row.id)
        await self._redis.clear_normal_device_digest(user_id=row.user_id, device_id=row.id)
        await self._repo.close_all_previews_for_device(row.id)
        deleted = await self._repo.delete_device(row.id)
        if deleted:
            if presence is not None:
                try:
                    await self._routers.call_device_admin(
                        device_id=row.id,
                        method="force_logout",
                        payload={"reason": "admin_remote_logout"},
                        timeout=2.5,
                    )
                except Exception as exc:  # noqa: BLE001
                    logger.warning("DeviceAdmin/force_logout failed for device={} err={}", row.id, exc)
            revoke_tokens = getattr(self._routers, "revoke_principal_tokens", None)
            if revoke_tokens is not None:
                try:
                    await revoke_tokens(format_device_principal(row.id))
                except Exception as exc:  # noqa: BLE001
                    logger.warning("revoke_principal_tokens failed for device={} err={}", row.id, exc)
            await self._redis.publish_device_event(row.user_id, WatchDevicesEvent(type="remove", device_id=row.id))
            await self._repo.record_audit(
                user_id=row.user_id,
                actor=f"admin:{admin_user_id}",
                action="admin.device.delete",
                device_id=row.id,
            )
            await self._invalidate_live_cache()
        return deleted

    # ------------------------------------------------------------------
    # Audit Logs & Drive Policy Overview
    # ------------------------------------------------------------------

    async def list_audit_logs(
        self,
        *,
        user_id: str | None = None,
        query: str | None = None,
        action: str | None = None,
        device_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> AdminAuditLogListResponse:
        rows, total = await self._admin_repo.list_audit_logs(
            user_id=user_id,
            query=query,
            action=action,
            device_id=device_id,
            limit=limit,
            offset=offset,
        )
        return AdminAuditLogListResponse(
            logs=[
                AdminAuditLogView(
                    id=r.id,
                    user_id=r.user_id,
                    user_email=r.user_email,
                    actor=r.actor,
                    action=r.action,
                    device_id=r.device_id,
                    session_id=r.session_id,
                    metadata=r.metadata,
                    created_at=r.created_at,
                )
                for r in rows
            ],
            total=total,
        )

    async def list_drive_policies(
        self,
        *,
        query: str | None = None,
        user_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> AdminDrivePolicyListResponse:
        rows, total = await self._admin_repo.list_drive_policies_and_usage(
            query=query,
            user_id=user_id,
            limit=limit,
            offset=offset,
        )
        return AdminDrivePolicyListResponse(
            policies=[
                AdminDrivePolicyListItem(
                    user_id=r.user_id,
                    email=r.email,
                    display_name=r.display_name,
                    used_bytes=r.used_bytes,
                    file_count=r.file_count,
                    override=(
                        DrivePolicyOverrideView(
                            quota_bytes=r.policy.quota_bytes,
                            max_file_bytes=r.policy.max_file_bytes,
                            default_ttl_seconds=r.policy.default_ttl_seconds,
                            max_ttl_seconds=r.policy.max_ttl_seconds,
                            updated_by=r.policy.updated_by,
                            updated_at=r.policy.updated_at,
                        )
                        if r.policy is not None
                        else None
                    ),
                )
                for r in rows
            ],
            total=total,
        )

    # ------------------------------------------------------------------
    # Analytics: Cached Live Snapshot & Rollup-Backed Trends
    # ------------------------------------------------------------------

    async def analytics_live(
        self,
        *,
        postgres_ok: bool,
        redis_ok: bool,
        routers_ok: bool,
        uptime_seconds: int,
        drive_enabled: bool,
        fresh: bool = False,
        cache_source_override: AnalyticsCacheSource | None = None,
    ) -> AdminAnalyticsLiveResponse:
        started = time.monotonic()
        # Fast O(1) Redis real-time overlays are always fetched live when Redis is healthy.
        if redis_ok:
            online_total, online_normal, online_encrypted = await self._redis.prune_and_count_online_devices()
            push_queues = await self._redis.push_queue_lengths()
            last_prewarm_at = await self._redis.get_analytics_last_prewarm()
        else:
            online_total, online_normal, online_encrypted = 0, 0, 0
            push_queues = {"ready": 0, "delayed": 0, "dead": 0}
            last_prewarm_at = None

        cached: dict[str, Any] | None = None
        if redis_ok and not fresh:
            cached = await self._redis.get_analytics_cache(_LIVE_CACHE_KEY)

        if cached is not None and isinstance(cached.get("counts"), dict):
            elapsed_ms = max(0, int((time.monotonic() - started) * 1000))
            return self._assemble_live_response(
                counts_dict=cached["counts"],
                online_total=online_total,
                online_normal=online_normal,
                online_encrypted=online_encrypted,
                push_queues=push_queues,
                postgres_ok=postgres_ok,
                redis_ok=redis_ok,
                routers_ok=routers_ok,
                uptime_seconds=uptime_seconds,
                drive_enabled=drive_enabled,
                cache_hit=True,
                cache_source=_coerce_cache_source(cached.get("source"), fallback="cache"),
                cached_at=str(cached.get("cached_at")) if cached.get("cached_at") else None,
                compute_ms=elapsed_ms,
                last_prewarm_at=last_prewarm_at,
            )

        # Single-flight distributed lock to avoid thundering-herd DB recomputation.
        lock_token: str | None = None
        if redis_ok:
            lock_token = await self._redis.acquire_lock("analytics:live", ttl_seconds=30)
            if lock_token is None and not fresh:
                for _ in range(_SINGLE_FLIGHT_POLL_ATTEMPTS):
                    await asyncio.sleep(_SINGLE_FLIGHT_POLL_SLEEP_SECONDS)
                    waited = await self._redis.get_analytics_cache(_LIVE_CACHE_KEY)
                    if waited is not None and isinstance(waited.get("counts"), dict):
                        elapsed_ms = max(0, int((time.monotonic() - started) * 1000))
                        return self._assemble_live_response(
                            counts_dict=waited["counts"],
                            online_total=online_total,
                            online_normal=online_normal,
                            online_encrypted=online_encrypted,
                            push_queues=push_queues,
                            postgres_ok=postgres_ok,
                            redis_ok=redis_ok,
                            routers_ok=routers_ok,
                            uptime_seconds=uptime_seconds,
                            drive_enabled=drive_enabled,
                            cache_hit=True,
                            cache_source=_coerce_cache_source(waited.get("source"), fallback="cache"),
                            cached_at=str(waited.get("cached_at")) if waited.get("cached_at") else None,
                            compute_ms=elapsed_ms,
                            last_prewarm_at=last_prewarm_at,
                        )

        try:
            now = utc_now()
            counts = await self._admin_repo.get_analytics_live_counts(
                cutoff_24h_iso=_to_utc_iso(now - timedelta(hours=24)),
                cutoff_7d_iso=_to_utc_iso(now - timedelta(days=7)),
                cutoff_14d_iso=_to_utc_iso(now - timedelta(days=14)),
                cutoff_30d_iso=_to_utc_iso(now - timedelta(days=30)),
                now_unix=int(time.time()),
            )
            counts_dict = _serialize_live_counts(counts)
            cached_at = utc_now_iso()
            stored_source: AnalyticsCacheSource = (
                cache_source_override if cache_source_override is not None else "cache"
            )
            if redis_ok:
                await self._redis.set_analytics_cache(
                    _LIVE_CACHE_KEY,
                    {"counts": counts_dict, "cached_at": cached_at, "source": stored_source},
                    ttl_seconds=self._settings.analytics.live_cache_ttl_seconds,
                )
            elapsed_ms = max(0, int((time.monotonic() - started) * 1000))
            return self._assemble_live_response(
                counts_dict=counts_dict,
                online_total=online_total,
                online_normal=online_normal,
                online_encrypted=online_encrypted,
                push_queues=push_queues,
                postgres_ok=postgres_ok,
                redis_ok=redis_ok,
                routers_ok=routers_ok,
                uptime_seconds=uptime_seconds,
                drive_enabled=drive_enabled,
                cache_hit=False,
                cache_source=cache_source_override or "live",
                cached_at=cached_at,
                compute_ms=elapsed_ms,
                last_prewarm_at=last_prewarm_at,
            )
        finally:
            if redis_ok and lock_token is not None:
                await self._redis.release_lock("analytics:live", lock_token)

    async def analytics_trends(
        self,
        *,
        days: int = 30,
        timezone_name: str = "UTC",
        fresh: bool = False,
        cache_source_override: AnalyticsCacheSource | None = None,
        record_timezone: bool = True,
    ) -> AdminAnalyticsTrendsResponse:
        started = time.monotonic()
        if days < 1 or days > 90:
            raise ValidationError("days must be between 1 and 90")
        try:
            tz = ZoneInfo(timezone_name)
        except ZoneInfoNotFoundError as exc:
            raise ValidationError(f"unknown timezone: {timezone_name}") from exc

        if record_timezone:
            try:
                await self._redis.record_analytics_timezone(timezone_name)
            except Exception:  # noqa: BLE001
                pass

        cache_key = f"trends:{days}:{timezone_name}"
        if not fresh:
            cached = await self._safe_get_analytics_cache(cache_key)
            if cached is not None and isinstance(cached.get("response"), dict):
                elapsed_ms = max(0, int((time.monotonic() - started) * 1000))
                payload = dict(cached["response"])
                payload["cache_hit"] = True
                payload["cache_source"] = _coerce_cache_source(cached.get("source"), fallback="cache")
                payload["cached_at"] = cached.get("cached_at")
                payload["compute_ms"] = elapsed_ms
                payload["server_time"] = utc_now_iso()
                return AdminAnalyticsTrendsResponse.model_validate(payload)

        lock_name = f"analytics:{cache_key}"
        lock_token = await self._safe_acquire_lock(lock_name, ttl_seconds=60)
        if lock_token is None and not fresh:
            for _ in range(_SINGLE_FLIGHT_POLL_ATTEMPTS):
                await asyncio.sleep(_SINGLE_FLIGHT_POLL_SLEEP_SECONDS)
                waited = await self._safe_get_analytics_cache(cache_key)
                if waited is not None and isinstance(waited.get("response"), dict):
                    elapsed_ms = max(0, int((time.monotonic() - started) * 1000))
                    payload = dict(waited["response"])
                    payload["cache_hit"] = True
                    payload["cache_source"] = _coerce_cache_source(waited.get("source"), fallback="cache")
                    payload["cached_at"] = waited.get("cached_at")
                    payload["compute_ms"] = elapsed_ms
                    payload["server_time"] = utc_now_iso()
                    return AdminAnalyticsTrendsResponse.model_validate(payload)

        try:
            now_local = datetime.now(tz)
            end_date = now_local.date()
            start_date = end_date - timedelta(days=days - 1)
            prev_end_date = start_date - timedelta(days=1)
            prev_start_date = prev_end_date - timedelta(days=days - 1)

            prev_dates = [prev_start_date + timedelta(days=offset) for offset in range(days)]
            current_dates = [start_date + timedelta(days=offset) for offset in range(days)]
            all_dates = prev_dates + current_dates
            all_date_strs = [d.isoformat() for d in all_dates]

            existing = await self._admin_repo.get_daily_rollups(
                timezone_name=timezone_name,
                bucket_dates=all_date_strs,
            )

            rollups: dict[str, DailyRollupRow] = {}
            reused = 0
            computed = 0
            for d in all_dates:
                d_str = d.isoformat()
                is_closed = d < end_date
                cached_row = existing.get(d_str)
                if cached_row is not None and cached_row.finalized and not (fresh and d == end_date):
                    rollups[d_str] = cached_row
                    reused += 1
                    continue
                start_utc_iso, end_utc_iso = _local_day_utc_bounds(d, tz)
                rollups[d_str] = await self._admin_repo.compute_and_upsert_daily_rollup(
                    timezone_name=timezone_name,
                    bucket_date=d_str,
                    start_utc_iso=start_utc_iso,
                    end_utc_iso=end_utc_iso,
                    local_tz=tz,
                    finalized=is_closed,
                )
                computed += 1

            cur_start_utc, _ = _local_day_utc_bounds(start_date, tz)
            cum_users, cum_devices = await self._admin_repo.get_cumulative_baselines(before_iso=cur_start_utc)

            series: list[AdminAnalyticsDailyPoint] = []
            hourly_totals = [0] * 24
            action_counts: Counter[str] = Counter()
            cur_totals = _empty_period_totals()
            for d in current_dates:
                row = rollups[d.isoformat()]
                cum_users += row.new_users
                cum_devices += row.new_devices
                series.append(
                    AdminAnalyticsDailyPoint(
                        date=row.bucket_date,
                        new_users=row.new_users,
                        active_users=row.active_users,
                        new_devices=row.new_devices,
                        tunnels_opened=row.tunnels_opened,
                        previews_created=row.previews_created,
                        mcp_calls=row.mcp_calls,
                        drive_uploads=row.drive_uploads,
                        drive_upload_bytes=row.drive_upload_bytes,
                        audit_events=row.audit_events,
                        cumulative_users=cum_users,
                        cumulative_devices=cum_devices,
                    )
                )
                for h in range(24):
                    hourly_totals[h] += row.hourly_activity[h]
                for act, cnt in row.actions.items():
                    action_counts[act] += cnt
                _add_period_totals(cur_totals, row)

            prev_totals = _empty_period_totals()
            for d in prev_dates:
                _add_period_totals(prev_totals, rollups[d.isoformat()])

            comparison = AdminAnalyticsPeriodComparison(
                new_users=_make_delta(cur_totals["new_users"], prev_totals["new_users"]),
                new_devices=_make_delta(cur_totals["new_devices"], prev_totals["new_devices"]),
                tunnels_opened=_make_delta(cur_totals["tunnels_opened"], prev_totals["tunnels_opened"]),
                previews_created=_make_delta(cur_totals["previews_created"], prev_totals["previews_created"]),
                mcp_calls=_make_delta(cur_totals["mcp_calls"], prev_totals["mcp_calls"]),
                drive_uploads=_make_delta(cur_totals["drive_uploads"], prev_totals["drive_uploads"]),
                drive_upload_bytes=_make_delta(cur_totals["drive_upload_bytes"], prev_totals["drive_upload_bytes"]),
            )

            hourly_activity = [
                AdminHourlyActivityPoint(hour=h, events=hourly_totals[h]) for h in range(24)
            ]

            cohort_specs = _build_weekly_retention_specs(end_date=end_date, tz=tz, num_weeks=6)
            cohort_rows = await self._admin_repo.compute_retention_cohorts(cohort_specs)
            retention = [
                AdminRetentionCohortPoint(
                    cohort_start=row.cohort_start,
                    cohort_end=row.cohort_end,
                    cohort_size=row.cohort_size,
                    d1_retained=row.d1_retained,
                    d1_rate=_pct(row.d1_retained, row.cohort_size),
                    d7_retained=row.d7_retained,
                    d7_rate=_pct(row.d7_retained, row.cohort_size),
                    d30_retained=row.d30_retained,
                    d30_rate=_pct(row.d30_retained, row.cohort_size),
                )
                for row in cohort_rows
            ]

            top_actions = [
                AdminKeyCountItem(key=act, count=cnt) for act, cnt in action_counts.most_common(12)
            ]
            connector_versions = [
                AdminKeyCountItem(key=ver, count=cnt)
                for ver, cnt in await self._admin_repo.get_connector_versions(limit=12)
            ]

            cached_at = utc_now_iso()
            elapsed_ms = max(0, int((time.monotonic() - started) * 1000))
            response = AdminAnalyticsTrendsResponse(
                from_date=start_date.isoformat(),
                to_date=end_date.isoformat(),
                days=days,
                timezone=timezone_name,
                series=series,
                comparison=comparison,
                hourly_activity=hourly_activity,
                retention=retention,
                top_actions=top_actions,
                connector_versions=connector_versions,
                cache_hit=False,
                cache_source=cache_source_override or "live",
                cached_at=cached_at,
                compute_ms=elapsed_ms,
                rollup_days_reused=reused,
                rollup_days_computed=computed,
                server_time=cached_at,
            )

            stored_source: AnalyticsCacheSource = (
                cache_source_override if cache_source_override is not None else "cache"
            )
            await self._safe_set_analytics_cache(
                cache_key,
                {
                    "response": response.model_dump(),
                    "cached_at": cached_at,
                    "source": stored_source,
                },
                ttl_seconds=self._settings.analytics.trends_cache_ttl_seconds,
            )
            return response
        finally:
            if lock_token is not None:
                await self._safe_release_lock(lock_name, lock_token)

    async def prewarm_live(self, *, drive_enabled: bool) -> None:
        """Refresh the cached ``live`` analytics snapshot from the background prewarm worker."""
        await self.analytics_live(
            postgres_ok=True,
            redis_ok=True,
            routers_ok=True,
            uptime_seconds=0,
            drive_enabled=drive_enabled,
            fresh=True,
            cache_source_override="prewarm",
        )
        await self._redis.set_analytics_last_prewarm(utc_now_iso())

    async def prewarm_trends(self) -> int:
        """Refresh configured + recently requested timezones and day windows into Redis & daily rollups."""
        configured_tzs = list(self._settings.analytics.prewarm_timezones)
        try:
            recent_tzs = await self._redis.get_recent_analytics_timezones()
        except Exception:  # noqa: BLE001
            recent_tzs = []
        target_tzs = list(dict.fromkeys([*configured_tzs, *recent_tzs]))[:6]
        windows = sorted(self._settings.analytics.prewarm_windows_days, reverse=True)
        warmed = 0
        for tz_name in target_tzs:
            try:
                ZoneInfo(tz_name)
            except ZoneInfoNotFoundError:
                continue
            for days in windows:
                await self.analytics_trends(
                    days=days,
                    timezone_name=tz_name,
                    fresh=True,
                    cache_source_override="prewarm",
                    record_timezone=False,
                )
                warmed += 1
        await self._redis.set_analytics_last_prewarm(utc_now_iso())
        return warmed

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _assemble_live_response(
        self,
        *,
        counts_dict: dict[str, Any],
        online_total: int,
        online_normal: int,
        online_encrypted: int,
        push_queues: dict[str, int],
        postgres_ok: bool,
        redis_ok: bool,
        routers_ok: bool,
        uptime_seconds: int,
        drive_enabled: bool,
        cache_hit: bool,
        cache_source: AnalyticsCacheSource,
        cached_at: str | None,
        compute_ms: int,
        last_prewarm_at: str | None,
    ) -> AdminAnalyticsLiveResponse:
        total_devices = int(counts_dict.get("total_devices", 0))
        devices_by_mode = dict(counts_dict.get("devices_by_mode") or {})
        active_24h = int(counts_dict.get("active_users_24h", 0))
        active_7d = int(counts_dict.get("active_users_7d", 0))
        active_30d = int(counts_dict.get("active_users_30d", 0))
        dau_mau = round((active_24h / active_30d) * 100.0, 1) if active_30d > 0 else 0.0
        wau_mau = round((active_7d / active_30d) * 100.0, 1) if active_30d > 0 else 0.0
        enc_total = int(devices_by_mode.get("encrypted", 0))
        e2ee_ratio = round((enc_total / total_devices) * 100.0, 1) if total_devices > 0 else 0.0
        top_drive = [
            AdminTopDriveUserItem.model_validate(item)
            for item in (counts_dict.get("top_drive_users") or [])
        ]
        # Clamp online counts against total_devices in case a device was deleted externally.
        bounded_online = min(online_total, total_devices) if total_devices > 0 else 0
        bounded_normal = min(online_normal, bounded_online)
        bounded_encrypted = min(online_encrypted, bounded_online)

        return AdminAnalyticsLiveResponse(
            total_users=int(counts_dict.get("total_users", 0)),
            active_users_24h=active_24h,
            active_users_7d=active_7d,
            active_users_30d=active_30d,
            disabled_users=int(counts_dict.get("disabled_users", 0)),
            admin_users=int(counts_dict.get("admin_users", 0)),
            users_with_devices=int(counts_dict.get("users_with_devices", 0)),
            dau_mau_ratio=dau_mau,
            wau_mau_ratio=wau_mau,
            new_users_24h=int(counts_dict.get("new_users_24h", 0)),
            new_users_7d=int(counts_dict.get("new_users_7d", 0)),
            new_users_prev_7d=int(counts_dict.get("new_users_prev_7d", 0)),
            active_users_prev_7d=int(counts_dict.get("active_users_prev_7d", 0)),
            new_devices_7d=int(counts_dict.get("new_devices_7d", 0)),
            new_devices_prev_7d=int(counts_dict.get("new_devices_prev_7d", 0)),
            total_devices=total_devices,
            online_devices=bounded_online,
            online_normal_devices=bounded_normal,
            online_encrypted_devices=bounded_encrypted,
            e2ee_device_ratio=e2ee_ratio,
            devices_by_platform=dict(counts_dict.get("devices_by_platform") or {}),
            devices_by_mode=devices_by_mode,
            clients_by_platform=dict(counts_dict.get("clients_by_platform") or {}),
            active_clients_30d_by_platform=dict(counts_dict.get("active_clients_30d_by_platform") or {}),
            active_previews=int(counts_dict.get("active_previews", 0)),
            active_private_previews=int(counts_dict.get("active_private_previews", 0)),
            active_public_previews=int(counts_dict.get("active_public_previews", 0)),
            drive_enabled=drive_enabled,
            drive_total_files=int(counts_dict.get("drive_total_files", 0)),
            drive_used_bytes=int(counts_dict.get("drive_used_bytes", 0)),
            drive_reserved_bytes=int(counts_dict.get("drive_reserved_bytes", 0)),
            top_drive_users=top_drive,
            assistant_conversations=int(counts_dict.get("assistant_conversations", 0)),
            assistant_encrypted_conversations=int(counts_dict.get("assistant_encrypted_conversations", 0)),
            assistant_e2ee_users=int(counts_dict.get("assistant_e2ee_users", 0)),
            assistant_tokens_users=int(counts_dict.get("assistant_tokens_users", 0)),
            active_mcp_grants=int(counts_dict.get("active_mcp_grants", 0)),
            registered_mcp_clients=int(counts_dict.get("registered_mcp_clients", 0)),
            postgres_ok=postgres_ok,
            redis_ok=redis_ok,
            meshcall_routers_ok=routers_ok,
            push_queues=push_queues,
            uptime_seconds=uptime_seconds,
            version=APP_VERSION,
            auth_mode=self._settings.auth_mode,
            cache_hit=cache_hit,
            cache_source=cache_source,
            cached_at=cached_at,
            compute_ms=compute_ms,
            prewarm_enabled=self._settings.analytics.prewarm_enabled,
            last_prewarm_at=last_prewarm_at,
            server_time=utc_now_iso(),
        )

    async def _invalidate_live_cache(self) -> None:
        try:
            await self._redis.delete_analytics_cache(_LIVE_CACHE_KEY)
        except Exception:  # noqa: BLE001
            pass

    async def _safe_get_analytics_cache(self, key: str) -> dict[str, Any] | None:
        try:
            return await self._redis.get_analytics_cache(key)
        except Exception:  # noqa: BLE001
            return None

    async def _safe_set_analytics_cache(self, key: str, payload: dict[str, Any], *, ttl_seconds: int) -> None:
        try:
            await self._redis.set_analytics_cache(key, payload, ttl_seconds=ttl_seconds)
        except Exception:  # noqa: BLE001
            pass

    async def _safe_acquire_lock(self, name: str, *, ttl_seconds: int) -> str | None:
        try:
            return await self._redis.acquire_lock(name, ttl_seconds=ttl_seconds)
        except Exception:  # noqa: BLE001
            return None

    async def _safe_release_lock(self, name: str, token: str) -> None:
        try:
            await self._redis.release_lock(name, token)
        except Exception:  # noqa: BLE001
            pass

    async def _load_announcement(self) -> AdminAnnouncementSettings:
        raw = await self._repo.get_system_setting("announcement")
        return self._decode_announcement(raw)

    @staticmethod
    def _decode_announcement(raw: Any) -> AdminAnnouncementSettings:
        if not isinstance(raw, dict):
            return AdminAnnouncementSettings()
        return AdminAnnouncementSettings(
            enabled=bool(raw.get("enabled", False)),
            markdown=str(raw.get("markdown") or ""),
            published_at=str(raw["published_at"]) if raw.get("published_at") else None,
        )


def _user_to_admin_summary(row: UserRow) -> AdminUserSummaryView:
    return AdminUserSummaryView(
        id=row.id,
        email=row.email,
        display_name=row.display_name,
        avatar=row.avatar,
        role=row.role,
        disabled=row.disabled,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _to_utc_iso(dt: datetime) -> str:
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _local_day_utc_bounds(day: date, tz: ZoneInfo) -> tuple[str, str]:
    next_day = day + timedelta(days=1)
    start_local = datetime(day.year, day.month, day.day, 0, 0, 0, tzinfo=tz)
    end_local = datetime(next_day.year, next_day.month, next_day.day, 0, 0, 0, tzinfo=tz)
    return _to_utc_iso(start_local), _to_utc_iso(end_local)


def _serialize_live_counts(counts: Any) -> dict[str, Any]:
    return {
        "total_users": counts.total_users,
        "disabled_users": counts.disabled_users,
        "admin_users": counts.admin_users,
        "users_with_devices": counts.users_with_devices,
        "new_users_24h": counts.new_users_24h,
        "new_users_7d": counts.new_users_7d,
        "new_users_prev_7d": counts.new_users_prev_7d,
        "new_devices_7d": counts.new_devices_7d,
        "new_devices_prev_7d": counts.new_devices_prev_7d,
        "total_devices": counts.total_devices,
        "devices_by_platform": counts.devices_by_platform,
        "devices_by_mode": counts.devices_by_mode,
        "clients_by_platform": counts.clients_by_platform,
        "active_clients_30d_by_platform": counts.active_clients_30d_by_platform,
        "active_previews": counts.active_previews,
        "active_private_previews": counts.active_private_previews,
        "active_public_previews": counts.active_public_previews,
        "drive_total_files": counts.drive_total_files,
        "drive_used_bytes": counts.drive_used_bytes,
        "drive_reserved_bytes": counts.drive_reserved_bytes,
        "top_drive_users": [
            {
                "user_id": item.user_id,
                "email": item.email,
                "display_name": item.display_name,
                "used_bytes": item.used_bytes,
                "file_count": item.file_count,
            }
            for item in counts.top_drive_users
        ],
        "assistant_conversations": counts.assistant_conversations,
        "assistant_encrypted_conversations": counts.assistant_encrypted_conversations,
        "assistant_e2ee_users": counts.assistant_e2ee_users,
        "assistant_tokens_users": counts.assistant_tokens_users,
        "active_mcp_grants": counts.active_mcp_grants,
        "registered_mcp_clients": counts.registered_mcp_clients,
        "active_users_24h": counts.active_users_24h,
        "active_users_7d": counts.active_users_7d,
        "active_users_30d": counts.active_users_30d,
        "active_users_prev_7d": counts.active_users_prev_7d,
    }


def _coerce_cache_source(raw: Any, *, fallback: AnalyticsCacheSource) -> AnalyticsCacheSource:
    if raw in ("prewarm", "cache", "live"):
        return raw
    return fallback


def _empty_period_totals() -> dict[str, int]:
    return {
        "new_users": 0,
        "new_devices": 0,
        "tunnels_opened": 0,
        "previews_created": 0,
        "mcp_calls": 0,
        "drive_uploads": 0,
        "drive_upload_bytes": 0,
    }


def _add_period_totals(totals: dict[str, int], row: DailyRollupRow) -> None:
    totals["new_users"] += row.new_users
    totals["new_devices"] += row.new_devices
    totals["tunnels_opened"] += row.tunnels_opened
    totals["previews_created"] += row.previews_created
    totals["mcp_calls"] += row.mcp_calls
    totals["drive_uploads"] += row.drive_uploads
    totals["drive_upload_bytes"] += row.drive_upload_bytes


def _make_delta(current: int, previous: int) -> AdminMetricDelta:
    if previous <= 0:
        return AdminMetricDelta(current=current, previous=previous, delta_pct=None)
    pct = round(((current - previous) / previous) * 100.0, 1)
    return AdminMetricDelta(current=current, previous=previous, delta_pct=pct)


def _pct(part: int | None, whole: int) -> float | None:
    if part is None:
        return None
    if whole <= 0:
        return 0.0
    return round((part / whole) * 100.0, 1)


def _build_weekly_retention_specs(
    *,
    end_date: date,
    tz: ZoneInfo,
    num_weeks: int = 6,
) -> list[RetentionCohortSpec]:
    """Build contiguous 7-day signup cohorts from oldest to newest ending at ``end_date``.

    Post-cohort return windows strictly start after ``cohort_end`` to prevent Day-0 inflation:
    - D1: active on ``cohort_end + 1d`` (mature once ``end_date >= cohort_end + 1d``)
    - D7: active within ``[cohort_end + 1d, cohort_end + 8d)`` (mature once ``end_date >= cohort_end + 7d``)
    - D30: active within ``[cohort_end + 1d, cohort_end + 31d)`` (mature once ``end_date >= cohort_end + 30d``)
    """
    specs: list[RetentionCohortSpec] = []
    for idx in range(num_weeks - 1, -1, -1):
        c_end = end_date - timedelta(days=idx * 7)
        c_start = c_end - timedelta(days=6)
        c_start_utc, _ = _local_day_utc_bounds(c_start, tz)
        _, c_end_utc = _local_day_utc_bounds(c_end, tz)

        d1_win: tuple[str, str] | None = None
        if end_date >= c_end + timedelta(days=1):
            d1_s, d1_e = _local_day_utc_bounds(c_end + timedelta(days=1), tz)
            d1_win = (d1_s, d1_e)

        d7_win: tuple[str, str] | None = None
        if end_date >= c_end + timedelta(days=7):
            d7_s, _ = _local_day_utc_bounds(c_end + timedelta(days=1), tz)
            _, d7_e = _local_day_utc_bounds(c_end + timedelta(days=7), tz)
            d7_win = (d7_s, d7_e)

        d30_win: tuple[str, str] | None = None
        if end_date >= c_end + timedelta(days=30):
            d30_s, _ = _local_day_utc_bounds(c_end + timedelta(days=1), tz)
            _, d30_e = _local_day_utc_bounds(c_end + timedelta(days=30), tz)
            d30_win = (d30_s, d30_e)

        specs.append(
            RetentionCohortSpec(
                cohort_start_label=c_start.isoformat(),
                cohort_end_label=c_end.isoformat(),
                cohort_start_utc=c_start_utc,
                cohort_end_utc=c_end_utc,
                d1_window=d1_win,
                d7_window=d7_win,
                d30_window=d30_win,
            )
        )
    return specs
