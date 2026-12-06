from __future__ import annotations

import time
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from aa_control.core.auth import hash_password
from aa_control.core.config import ControlSettings
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError, ValidationError
from aa_control.core.models import (
    AdminAnalyticsDailyPoint,
    AdminAnalyticsLiveResponse,
    AdminAnalyticsTrendsResponse,
    AdminAnnouncementSettings,
    AdminAuditLogListResponse,
    AdminAuditLogView,
    AdminCreateUserRequest,
    AdminDeviceListResponse,
    AdminDeviceSummaryView,
    AdminDrivePolicyListItem,
    AdminDrivePolicyListResponse,
    AdminKeyCountItem,
    AdminSystemSettingsView,
    AdminUpdateUserRequest,
    AdminUserListResponse,
    AdminUserSummaryView,
    DrivePolicyOverrideView,
    PublicAnnouncementResponse,
    PublicAnnouncementView,
    UpdateAdminSystemSettingsRequest,
    WatchDevicesEvent,
)
from aa_control.core.utc import utc_now, utc_now_iso
from aa_control.infra.db.admin_repository import AdminRepository
from aa_control.infra.db.repositories import ControlRepository, UserRow
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import RouterPoolPort

APP_VERSION = "3.0.0"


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

    async def get_public_announcement(self) -> PublicAnnouncementResponse:
        ann = await self._load_announcement()
        if not ann.enabled or not ann.markdown.strip() or not ann.published_at:
            return PublicAnnouncementResponse(announcement=None)
        return PublicAnnouncementResponse(
            announcement=PublicAnnouncementView(
                markdown=ann.markdown,
                published_at=ann.published_at,
            )
        )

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
            published_at = req.announcement.published_at
            if req.announcement.enabled and not published_at:
                published_at = prev.published_at or utc_now_iso()
            elif not req.announcement.enabled:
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
    # Users Management
    # ------------------------------------------------------------------

    async def list_users(
        self,
        *,
        query: str | None = None,
        role: str | None = None,
        disabled: bool | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> AdminUserListResponse:
        rows, total = await self._admin_repo.list_users_paginated(
            query=query,
            role=role,
            disabled=disabled,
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
        return _user_to_admin_summary(updated)

    async def delete_user(self, *, target_user_id: str, admin_user_id: str) -> bool:
        if target_user_id == admin_user_id:
            raise ConflictError("cannot delete your own account", code="self_modification_forbidden")
        target = await self._repo.get_user_by_id(target_user_id)
        if target is None:
            raise NotFoundError(f"user {target_user_id} not found")
        if target.role == "admin" and not target.disabled and (await self._admin_repo.count_admins()) <= 1:
            raise ConflictError("cannot delete the last active administrator", code="last_admin")

        device_ids = await self._admin_repo.delete_user(target.id)
        for did in device_ids:
            await self._redis.clear_presence(did)
            await self._redis.clear_normal_device_digest(user_id=target.id, device_id=did)
        await self._repo.record_audit(
            user_id=admin_user_id,
            actor=f"admin:{admin_user_id}",
            action="admin.user.delete",
            metadata={"deleted_user_id": target.id, "deleted_devices": len(device_ids)},
        )
        return True

    # ------------------------------------------------------------------
    # Fleet Devices Management
    # ------------------------------------------------------------------

    async def list_devices(
        self,
        *,
        query: str | None = None,
        mode: str | None = None,
        presence: str | None = None,
        platform: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> AdminDeviceListResponse:
        rows = await self._admin_repo.list_all_devices(query=query, mode=mode, platform=platform)
        presences = await self._redis.get_presences([r.id for r in rows]) if rows else {}

        merged: list[AdminDeviceSummaryView] = []
        online_total = 0
        for row in rows:
            snap = presences.get(row.id)
            state = "online" if snap is not None else "offline"
            if state == "online":
                online_total += 1
            if presence in {"online", "offline"} and state != presence:
                continue
            merged.append(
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
        total = len(merged)
        page = merged[offset : offset + limit]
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
        await self._redis.clear_presence(row.id)
        await self._redis.clear_normal_device_digest(user_id=row.user_id, device_id=row.id)
        await self._repo.close_all_previews_for_device(row.id)
        deleted = await self._repo.delete_device(row.id)
        if deleted:
            await self._redis.publish_device_event(row.user_id, WatchDevicesEvent(type="remove", device_id=row.id))
            await self._repo.record_audit(
                user_id=row.user_id,
                actor=f"admin:{admin_user_id}",
                action="admin.device.delete",
                device_id=row.id,
            )
        return deleted

    # ------------------------------------------------------------------
    # Audit Logs & Drive Policy Overview
    # ------------------------------------------------------------------

    async def list_audit_logs(
        self,
        *,
        user_id: str | None = None,
        action: str | None = None,
        device_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> AdminAuditLogListResponse:
        rows, total = await self._admin_repo.list_audit_logs(
            user_id=user_id,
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

    async def list_drive_policies(self, *, limit: int = 50) -> AdminDrivePolicyListResponse:
        rows = await self._admin_repo.list_drive_policies_and_usage(limit=limit)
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
            ]
        )

    # ------------------------------------------------------------------
    # Analytics: Real-time Snapshot & Time-Series Trends
    # ------------------------------------------------------------------

    async def analytics_live(
        self,
        *,
        postgres_ok: bool,
        redis_ok: bool,
        routers_ok: bool,
        uptime_seconds: int,
        drive_enabled: bool,
    ) -> AdminAnalyticsLiveResponse:
        now = utc_now()
        counts = await self._admin_repo.get_analytics_live_counts(
            cutoff_24h_iso=(now - timedelta(hours=24)).isoformat().replace("+00:00", "Z"),
            cutoff_7d_iso=(now - timedelta(days=7)).isoformat().replace("+00:00", "Z"),
            cutoff_30d_iso=(now - timedelta(days=30)).isoformat().replace("+00:00", "Z"),
            now_unix=int(time.time()),
        )
        presences = await self._redis.get_presences(counts.all_device_ids) if counts.all_device_ids else {}
        online_normal = 0
        online_encrypted = 0
        for did, snap in presences.items():
            mode = snap.mode_hint or counts.device_modes.get(did, "normal")
            if mode == "encrypted":
                online_encrypted += 1
            else:
                online_normal += 1
        push_queues = await self._redis.push_queue_lengths() if redis_ok else {"ready": 0, "delayed": 0, "dead": 0}

        return AdminAnalyticsLiveResponse(
            total_users=counts.total_users,
            active_users_24h=counts.active_users_24h,
            active_users_7d=counts.active_users_7d,
            active_users_30d=counts.active_users_30d,
            disabled_users=counts.disabled_users,
            admin_users=counts.admin_users,
            total_devices=counts.total_devices,
            online_devices=online_normal + online_encrypted,
            online_normal_devices=online_normal,
            online_encrypted_devices=online_encrypted,
            devices_by_platform=counts.devices_by_platform,
            devices_by_mode=counts.devices_by_mode,
            active_previews=counts.active_previews,
            active_private_previews=counts.active_private_previews,
            active_public_previews=counts.active_public_previews,
            drive_enabled=drive_enabled,
            drive_total_files=counts.drive_total_files,
            drive_used_bytes=counts.drive_used_bytes,
            drive_reserved_bytes=counts.drive_reserved_bytes,
            assistant_conversations=counts.assistant_conversations,
            assistant_encrypted_conversations=counts.assistant_encrypted_conversations,
            assistant_e2ee_users=counts.assistant_e2ee_users,
            assistant_tokens_users=counts.assistant_tokens_users,
            active_mcp_grants=counts.active_mcp_grants,
            registered_mcp_clients=counts.registered_mcp_clients,
            postgres_ok=postgres_ok,
            redis_ok=redis_ok,
            meshcall_routers_ok=routers_ok,
            push_queues=push_queues,
            uptime_seconds=uptime_seconds,
            version=APP_VERSION,
            auth_mode=self._settings.auth_mode,
            server_time=utc_now_iso(),
        )

    async def analytics_trends(
        self,
        *,
        days: int = 30,
        timezone_name: str = "UTC",
    ) -> AdminAnalyticsTrendsResponse:
        if days < 1 or days > 90:
            raise ValidationError("days must be between 1 and 90")
        try:
            tz = ZoneInfo(timezone_name)
        except ZoneInfoNotFoundError as exc:
            raise ValidationError(f"unknown timezone: {timezone_name}") from exc

        now_local = datetime.now(tz)
        end_date = now_local.date()
        start_date = end_date - timedelta(days=days - 1)
        # Fetch slightly earlier in UTC so timezone offsets never clip the first bucket.
        since_utc = (datetime.now(UTC) - timedelta(days=days + 1)).isoformat().replace("+00:00", "Z")
        window = await self._admin_repo.get_analytics_window_records(since_iso=since_utc)

        date_keys = [(start_date + timedelta(days=offset)).isoformat() for offset in range(days)]
        buckets: dict[str, dict[str, Any]] = {
            key: {
                "new_users": 0,
                "active_user_set": set(),
                "new_devices": 0,
                "tunnels_opened": 0,
                "previews_created": 0,
                "mcp_calls": 0,
                "drive_uploads": 0,
                "drive_upload_bytes": 0,
            }
            for key in date_keys
        }

        def _day_of(iso_ts: str) -> str | None:
            parsed = _parse_iso(iso_ts)
            if parsed is None:
                return None
            day = parsed.astimezone(tz).date().isoformat()
            return day if day in buckets else None

        for ts in window.user_created_ats:
            day = _day_of(ts)
            if day:
                buckets[day]["new_users"] += 1

        for ts in window.device_created_ats:
            day = _day_of(ts)
            if day:
                buckets[day]["new_devices"] += 1

        for ts in window.preview_created_ats:
            day = _day_of(ts)
            if day:
                buckets[day]["previews_created"] += 1

        for ts, size_bytes in window.drive_uploads:
            day = _day_of(ts)
            if day:
                buckets[day]["drive_uploads"] += 1
                buckets[day]["drive_upload_bytes"] += size_bytes

        action_counts: Counter[str] = Counter()
        for ts, action, uid in window.audit_events:
            day = _day_of(ts)
            if not day:
                continue
            action_counts[action] += 1
            if uid:
                buckets[day]["active_user_set"].add(uid)
            if action == "tunnel.open":
                buckets[day]["tunnels_opened"] += 1
            elif action.startswith("mcp.") and action not in {"mcp.grant.create", "mcp.grant.revoke"}:
                buckets[day]["mcp_calls"] += 1

        series = [
            AdminAnalyticsDailyPoint(
                date=key,
                new_users=buckets[key]["new_users"],
                active_users=len(buckets[key]["active_user_set"]),
                new_devices=buckets[key]["new_devices"],
                tunnels_opened=buckets[key]["tunnels_opened"],
                previews_created=buckets[key]["previews_created"],
                mcp_calls=buckets[key]["mcp_calls"],
                drive_uploads=buckets[key]["drive_uploads"],
                drive_upload_bytes=buckets[key]["drive_upload_bytes"],
            )
            for key in date_keys
        ]

        top_actions = [
            AdminKeyCountItem(key=act, count=cnt)
            for act, cnt in action_counts.most_common(12)
        ]
        connector_versions = [
            AdminKeyCountItem(key=ver, count=cnt)
            for ver, cnt in window.connector_versions[:12]
        ]

        return AdminAnalyticsTrendsResponse(
            from_date=start_date.isoformat(),
            to_date=end_date.isoformat(),
            days=days,
            timezone=timezone_name,
            series=series,
            top_actions=top_actions,
            connector_versions=connector_versions,
            server_time=utc_now_iso(),
        )

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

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
        role=row.role,
        disabled=row.disabled,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _parse_iso(raw: str) -> datetime | None:
    try:
        cleaned = raw.strip()
        if cleaned.endswith("Z"):
            cleaned = cleaned[:-1] + "+00:00"
        dt = datetime.fromisoformat(cleaned)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt
    except ValueError:
        return None
