"""Dedicated read/management repository for the AA v3 Admin Console & Analytics.

Strictly metadata- and count-only: NEVER reads conversation messages, ciphertext,
or encrypted device contents.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from typing import Any

from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repositories import DrivePolicyRow, UserRow, _to_drive_policy, _to_user


@dataclass(frozen=True)
class AdminDeviceRow:
    id: str
    user_id: str
    user_email: str | None
    user_display_name: str | None
    name: str
    platform: str
    connector_version: str
    mode_hint: str
    created_at: str
    last_seen_at: str


@dataclass(frozen=True)
class AdminAuditRow:
    id: str
    user_id: str
    user_email: str | None
    actor: str
    action: str
    device_id: str | None
    session_id: str | None
    metadata: dict[str, Any]
    created_at: str


@dataclass(frozen=True)
class AnalyticsLiveCounts:
    total_users: int
    disabled_users: int
    admin_users: int
    total_devices: int
    devices_by_platform: dict[str, int]
    devices_by_mode: dict[str, int]
    active_previews: int
    active_private_previews: int
    active_public_previews: int
    drive_total_files: int
    drive_used_bytes: int
    drive_reserved_bytes: int
    assistant_conversations: int
    assistant_encrypted_conversations: int
    assistant_e2ee_users: int
    assistant_tokens_users: int
    active_mcp_grants: int
    registered_mcp_clients: int
    all_device_ids: list[str]
    device_modes: dict[str, str]
    active_users_24h: int
    active_users_7d: int
    active_users_30d: int


@dataclass(frozen=True)
class AnalyticsWindowRecords:
    user_created_ats: list[str]
    device_created_ats: list[str]
    preview_created_ats: list[str]
    drive_uploads: list[tuple[str, int]]
    audit_events: list[tuple[str, str, str]]  # (created_at, action, user_id)
    connector_versions: list[tuple[str, int]]


@dataclass(frozen=True)
class DrivePolicyWithUsageRow:
    user_id: str
    email: str | None
    display_name: str | None
    used_bytes: int
    file_count: int
    policy: DrivePolicyRow | None


class AdminRepository:
    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine

    # ------------------------------------------------------------------
    # Users management
    # ------------------------------------------------------------------

    async def count_admins(self) -> int:
        u = schema.users
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(func.count()).select_from(u).where(u.c.role == "admin", u.c.disabled == 0)
            )
            return int(res.scalar_one())

    async def list_users_paginated(
        self,
        *,
        query: str | None = None,
        role: str | None = None,
        disabled: bool | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[UserRow], int]:
        u = schema.users
        filters: list[Any] = []
        if query and query.strip():
            needle = f"%{query.strip().lower()}%"
            filters.append(
                or_(
                    func.lower(u.c.email).like(needle),
                    func.lower(u.c.display_name).like(needle),
                    func.lower(u.c.id).like(needle),
                )
            )
        if role in {"admin", "member"}:
            filters.append(u.c.role == role)
        if disabled is not None:
            filters.append(u.c.disabled == (1 if disabled else 0))

        async with self._engine.connect() as conn:
            count_stmt = select(func.count()).select_from(u)
            list_stmt = select(u).order_by(u.c.created_at.desc()).limit(limit).offset(offset)
            for cond in filters:
                count_stmt = count_stmt.where(cond)
                list_stmt = list_stmt.where(cond)
            total = int((await conn.execute(count_stmt)).scalar_one())
            rows = (await conn.execute(list_stmt)).mappings().all()
            return [_to_user(r) for r in rows], total

    async def get_user_aggregates(
        self,
        user_ids: list[str],
        *,
        now_unix: int | None = None,
    ) -> dict[str, dict[str, Any]]:
        """Collect per-user device IDs, drive usage, active previews, active MCP grants, and last activity."""
        if not user_ids:
            return {}
        now_ts = now_unix if now_unix is not None else int(time.time())
        stats: dict[str, dict[str, Any]] = {
            uid: {
                "device_ids": [],
                "drive_used_bytes": 0,
                "active_previews": 0,
                "active_mcp_grants": 0,
                "last_active_at": None,
            }
            for uid in user_ids
        }
        async with self._engine.connect() as conn:
            d = schema.devices
            dev_rows = (
                await conn.execute(
                    select(d.c.user_id, d.c.id, d.c.last_seen_at).where(d.c.user_id.in_(user_ids))
                )
            ).all()
            for uid, did, last_seen in dev_rows:
                entry = stats[str(uid)]
                entry["device_ids"].append(str(did))
                _bump_latest(entry, str(last_seen) if last_seen else None)

            c = schema.clients
            cli_rows = (
                await conn.execute(
                    select(c.c.user_id, func.max(c.c.last_seen_at))
                    .where(c.c.user_id.in_(user_ids))
                    .group_by(c.c.user_id)
                )
            ).all()
            for uid, last_seen in cli_rows:
                _bump_latest(stats[str(uid)], str(last_seen) if last_seen else None)

            df = schema.drive_files
            drive_rows = (
                await conn.execute(
                    select(df.c.user_id, func.coalesce(func.sum(df.c.size_bytes), 0))
                    .where(df.c.user_id.in_(user_ids), df.c.status == "ready", df.c.expires_at > now_ts)
                    .group_by(df.c.user_id)
                )
            ).all()
            for uid, used in drive_rows:
                stats[str(uid)]["drive_used_bytes"] = int(used or 0)

            p = schema.previews
            prv_rows = (
                await conn.execute(
                    select(p.c.user_id, func.count())
                    .where(p.c.user_id.in_(user_ids), p.c.status == "active", p.c.expires_at > now_ts)
                    .group_by(p.c.user_id)
                )
            ).all()
            for uid, cnt in prv_rows:
                stats[str(uid)]["active_previews"] = int(cnt or 0)

            g = schema.mcp_grants
            mcp_rows = (
                await conn.execute(
                    select(g.c.user_id, func.count())
                    .where(g.c.user_id.in_(user_ids), g.c.revoked_at.is_(None), g.c.expires_at > now_ts)
                    .group_by(g.c.user_id)
                )
            ).all()
            for uid, cnt in mcp_rows:
                stats[str(uid)]["active_mcp_grants"] = int(cnt or 0)

            a = schema.audit_logs
            audit_rows = (
                await conn.execute(
                    select(a.c.user_id, func.max(a.c.created_at))
                    .where(a.c.user_id.in_(user_ids))
                    .group_by(a.c.user_id)
                )
            ).all()
            for uid, last_at in audit_rows:
                _bump_latest(stats[str(uid)], str(last_at) if last_at else None)

        return stats

    async def update_user_admin(
        self,
        *,
        user_id: str,
        display_name: str | None = None,
        role: str | None = None,
        disabled: bool | None = None,
        password_hash: str | None = None,
    ) -> UserRow | None:
        values: dict[str, Any] = {"updated_at": utc_now_iso()}
        if display_name is not None:
            values["display_name"] = display_name
        if role is not None:
            values["role"] = role
        if disabled is not None:
            values["disabled"] = 1 if disabled else 0
        if password_hash is not None:
            values["password_hash"] = password_hash
        u = schema.users
        async with self._engine.begin() as conn:
            res = await conn.execute(update(u).where(u.c.id == user_id).values(**values))
            if res.rowcount == 0:
                return None
            row = (await conn.execute(select(u).where(u.c.id == user_id))).mappings().first()
            return _to_user(row) if row else None

    async def delete_user(self, user_id: str) -> list[str]:
        """Delete a user and all dependent rows; returns deleted device IDs for Redis cleanup."""
        async with self._engine.begin() as conn:
            device_ids = [
                str(r[0])
                for r in (
                    await conn.execute(select(schema.devices.c.id).where(schema.devices.c.user_id == user_id))
                ).all()
            ]
            # Explicit child deletes so SQLite (without PRAGMA foreign_keys=ON) behaves identically to PostgreSQL.
            if device_ids:
                await conn.execute(
                    delete(schema.device_credentials).where(schema.device_credentials.c.device_id.in_(device_ids))
                )
            for tbl in (
                schema.previews,
                schema.preview_policies,
                schema.devices,
                schema.clients,
                schema.refresh_tokens,
                schema.oauth_accounts,
                schema.mcp_auth_codes,
                schema.mcp_grants,
                schema.drive_files,
                schema.drive_folders,
                schema.drive_user_policies,
                schema.assistant_conversations,
                schema.assistant_key_envelopes,
                schema.assistant_tokens_connections,
            ):
                await conn.execute(delete(tbl).where(tbl.c.user_id == user_id))
            await conn.execute(delete(schema.users).where(schema.users.c.id == user_id))
            return device_ids

    # ------------------------------------------------------------------
    # Fleet devices view
    # ------------------------------------------------------------------

    async def list_all_devices(
        self,
        *,
        query: str | None = None,
        mode: str | None = None,
        platform: str | None = None,
    ) -> list[AdminDeviceRow]:
        d = schema.devices
        u = schema.users
        stmt = (
            select(
                d.c.id,
                d.c.user_id,
                u.c.email.label("user_email"),
                u.c.display_name.label("user_display_name"),
                d.c.name,
                d.c.platform,
                d.c.connector_version,
                d.c.mode_hint,
                d.c.created_at,
                d.c.last_seen_at,
            )
            .select_from(d.outerjoin(u, d.c.user_id == u.c.id))
            .order_by(d.c.last_seen_at.desc())
        )
        if mode in {"normal", "encrypted"}:
            stmt = stmt.where(d.c.mode_hint == mode)
        if platform in {"macos", "linux", "windows"}:
            stmt = stmt.where(d.c.platform == platform)
        if query and query.strip():
            needle = f"%{query.strip().lower()}%"
            stmt = stmt.where(
                or_(
                    func.lower(d.c.name).like(needle),
                    func.lower(d.c.id).like(needle),
                    func.lower(u.c.email).like(needle),
                    func.lower(d.c.connector_version).like(needle),
                )
            )
        async with self._engine.connect() as conn:
            rows = (await conn.execute(stmt)).mappings().all()
            return [
                AdminDeviceRow(
                    id=str(r["id"]),
                    user_id=str(r["user_id"]),
                    user_email=r["user_email"],
                    user_display_name=r["user_display_name"],
                    name=str(r["name"]),
                    platform=str(r["platform"]),
                    connector_version=str(r["connector_version"]),
                    mode_hint=str(r["mode_hint"]),
                    created_at=str(r["created_at"]),
                    last_seen_at=str(r["last_seen_at"]),
                )
                for r in rows
            ]

    # ------------------------------------------------------------------
    # Metadata-only audit logs
    # ------------------------------------------------------------------

    async def list_audit_logs(
        self,
        *,
        user_id: str | None = None,
        action: str | None = None,
        device_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[AdminAuditRow], int]:
        a = schema.audit_logs
        u = schema.users
        filters: list[Any] = []
        if user_id and user_id.strip():
            filters.append(a.c.user_id == user_id.strip())
        if action and action.strip():
            filters.append(a.c.action.like(f"{action.strip()}%"))
        if device_id and device_id.strip():
            filters.append(a.c.device_id == device_id.strip())

        async with self._engine.connect() as conn:
            count_stmt = select(func.count()).select_from(a)
            list_stmt = (
                select(
                    a.c.id,
                    a.c.user_id,
                    u.c.email.label("user_email"),
                    a.c.actor,
                    a.c.action,
                    a.c.device_id,
                    a.c.session_id,
                    a.c.metadata_json,
                    a.c.created_at,
                )
                .select_from(a.outerjoin(u, a.c.user_id == u.c.id))
                .order_by(a.c.created_at.desc())
                .limit(limit)
                .offset(offset)
            )
            for cond in filters:
                count_stmt = count_stmt.where(cond)
                list_stmt = list_stmt.where(cond)
            total = int((await conn.execute(count_stmt)).scalar_one())
            rows = (await conn.execute(list_stmt)).mappings().all()
            items: list[AdminAuditRow] = []
            for r in rows:
                try:
                    meta = json.loads(str(r["metadata_json"] or "{}"))
                    if not isinstance(meta, dict):
                        meta = {}
                except ValueError:
                    meta = {}
                items.append(
                    AdminAuditRow(
                        id=str(r["id"]),
                        user_id=str(r["user_id"]),
                        user_email=r["user_email"],
                        actor=str(r["actor"]),
                        action=str(r["action"]),
                        device_id=r["device_id"],
                        session_id=r["session_id"],
                        metadata=meta,
                        created_at=str(r["created_at"]),
                    )
                )
            return items, total

    # ------------------------------------------------------------------
    # Drive policies & top consumers list
    # ------------------------------------------------------------------

    async def list_drive_policies_and_usage(
        self,
        *,
        limit: int = 50,
        now_unix: int | None = None,
    ) -> list[DrivePolicyWithUsageRow]:
        now_ts = now_unix if now_unix is not None else int(time.time())
        async with self._engine.connect() as conn:
            pol_rows = (await conn.execute(select(schema.drive_user_policies))).mappings().all()
            policies_by_uid = {str(r["user_id"]): _to_drive_policy(r) for r in pol_rows}

            df = schema.drive_files
            usage_rows = (
                await conn.execute(
                    select(
                        df.c.user_id,
                        func.coalesce(func.sum(df.c.size_bytes), 0).label("used_bytes"),
                        func.count().label("file_count"),
                    )
                    .where(df.c.status == "ready", df.c.expires_at > now_ts)
                    .group_by(df.c.user_id)
                )
            ).mappings().all()
            usage_by_uid = {
                str(r["user_id"]): (int(r["used_bytes"] or 0), int(r["file_count"] or 0))
                for r in usage_rows
            }

            target_uids = list(dict.fromkeys([*policies_by_uid.keys(), *usage_by_uid.keys()]))
            if not target_uids:
                return []

            u = schema.users
            user_rows = (
                await conn.execute(select(u.c.id, u.c.email, u.c.display_name).where(u.c.id.in_(target_uids)))
            ).mappings().all()
            user_info = {str(r["id"]): (r["email"], r["display_name"]) for r in user_rows}

            items = [
                DrivePolicyWithUsageRow(
                    user_id=uid,
                    email=user_info.get(uid, (None, None))[0],
                    display_name=user_info.get(uid, (None, None))[1],
                    used_bytes=usage_by_uid.get(uid, (0, 0))[0],
                    file_count=usage_by_uid.get(uid, (0, 0))[1],
                    policy=policies_by_uid.get(uid),
                )
                for uid in target_uids
            ]
            items.sort(key=lambda item: (item.policy is not None, item.used_bytes), reverse=True)
            return items[:limit]

    # ------------------------------------------------------------------
    # Analytics live snapshot & time-series window
    # ------------------------------------------------------------------

    async def get_analytics_live_counts(
        self,
        *,
        cutoff_24h_iso: str,
        cutoff_7d_iso: str,
        cutoff_30d_iso: str,
        now_unix: int | None = None,
    ) -> AnalyticsLiveCounts:
        now_ts = now_unix if now_unix is not None else int(time.time())
        async with self._engine.connect() as conn:
            u = schema.users
            total_users = int((await conn.execute(select(func.count()).select_from(u))).scalar_one())
            disabled_users = int(
                (await conn.execute(select(func.count()).select_from(u).where(u.c.disabled == 1))).scalar_one()
            )
            admin_users = int(
                (await conn.execute(select(func.count()).select_from(u).where(u.c.role == "admin"))).scalar_one()
            )

            d = schema.devices
            dev_rows = (await conn.execute(select(d.c.id, d.c.platform, d.c.mode_hint))).all()
            devices_by_platform: dict[str, int] = {}
            devices_by_mode: dict[str, int] = {}
            all_device_ids: list[str] = []
            device_modes: dict[str, str] = {}
            for did, plat, mode in dev_rows:
                sdid = str(did)
                splat = str(plat)
                smode = str(mode)
                all_device_ids.append(sdid)
                device_modes[sdid] = smode
                devices_by_platform[splat] = devices_by_platform.get(splat, 0) + 1
                devices_by_mode[smode] = devices_by_mode.get(smode, 0) + 1

            p = schema.previews
            prv_rows = (
                await conn.execute(
                    select(p.c.visibility, func.count())
                    .where(p.c.status == "active", p.c.expires_at > now_ts)
                    .group_by(p.c.visibility)
                )
            ).all()
            prv_map = {str(vis): int(cnt) for vis, cnt in prv_rows}
            active_private_previews = prv_map.get("private", 0)
            active_public_previews = prv_map.get("public", 0)

            df = schema.drive_files
            ready_row = (
                await conn.execute(
                    select(func.count(), func.coalesce(func.sum(df.c.size_bytes), 0)).where(
                        df.c.status == "ready", df.c.expires_at > now_ts
                    )
                )
            ).one()
            drive_total_files = int(ready_row[0] or 0)
            drive_used_bytes = int(ready_row[1] or 0)
            drive_reserved_bytes = int(
                (
                    await conn.execute(
                        select(func.coalesce(func.sum(df.c.size_bytes), 0)).where(
                            df.c.status == "pending", df.c.upload_expires_at > now_ts
                        )
                    )
                ).scalar_one()
                or 0
            )

            ac = schema.assistant_conversations
            asst_total = int((await conn.execute(select(func.count()).select_from(ac))).scalar_one())
            asst_enc = int(
                (await conn.execute(select(func.count()).select_from(ac).where(ac.c.encrypted == 1))).scalar_one()
            )
            asst_e2ee_users = int(
                (await conn.execute(select(func.count()).select_from(schema.assistant_key_envelopes))).scalar_one()
            )
            asst_tokens_users = int(
                (
                    await conn.execute(select(func.count()).select_from(schema.assistant_tokens_connections))
                ).scalar_one()
            )

            g = schema.mcp_grants
            active_mcp_grants = int(
                (
                    await conn.execute(
                        select(func.count())
                        .select_from(g)
                        .where(g.c.revoked_at.is_(None), g.c.expires_at > now_ts)
                    )
                ).scalar_one()
            )
            registered_mcp_clients = int(
                (await conn.execute(select(func.count()).select_from(schema.mcp_oauth_clients))).scalar_one()
            )

            active_24h = await _count_distinct_active_users(conn, cutoff_24h_iso)
            active_7d = await _count_distinct_active_users(conn, cutoff_7d_iso)
            active_30d = await _count_distinct_active_users(conn, cutoff_30d_iso)

        return AnalyticsLiveCounts(
            total_users=total_users,
            disabled_users=disabled_users,
            admin_users=admin_users,
            total_devices=len(all_device_ids),
            devices_by_platform=devices_by_platform,
            devices_by_mode=devices_by_mode,
            active_previews=active_private_previews + active_public_previews,
            active_private_previews=active_private_previews,
            active_public_previews=active_public_previews,
            drive_total_files=drive_total_files,
            drive_used_bytes=drive_used_bytes,
            drive_reserved_bytes=drive_reserved_bytes,
            assistant_conversations=asst_total,
            assistant_encrypted_conversations=asst_enc,
            assistant_e2ee_users=asst_e2ee_users,
            assistant_tokens_users=asst_tokens_users,
            active_mcp_grants=active_mcp_grants,
            registered_mcp_clients=registered_mcp_clients,
            all_device_ids=all_device_ids,
            device_modes=device_modes,
            active_users_24h=active_24h,
            active_users_7d=active_7d,
            active_users_30d=active_30d,
        )

    async def get_analytics_window_records(self, *, since_iso: str) -> AnalyticsWindowRecords:
        async with self._engine.connect() as conn:
            u = schema.users
            user_ats = [
                str(r[0])
                for r in (await conn.execute(select(u.c.created_at).where(u.c.created_at >= since_iso))).all()
            ]
            d = schema.devices
            dev_ats = [
                str(r[0])
                for r in (await conn.execute(select(d.c.created_at).where(d.c.created_at >= since_iso))).all()
            ]
            ver_rows = (
                await conn.execute(
                    select(d.c.connector_version, func.count())
                    .group_by(d.c.connector_version)
                    .order_by(func.count().desc())
                )
            ).all()
            connector_versions = [(str(v), int(c)) for v, c in ver_rows]

            p = schema.previews
            prv_ats = [
                str(r[0])
                for r in (await conn.execute(select(p.c.created_at).where(p.c.created_at >= since_iso))).all()
            ]

            df = schema.drive_files
            drive_rows = (
                await conn.execute(
                    select(df.c.completed_at, df.c.size_bytes).where(
                        df.c.status == "ready",
                        df.c.completed_at.is_not(None),
                        df.c.completed_at >= since_iso,
                    )
                )
            ).all()
            drive_uploads = [(str(ts), int(sz or 0)) for ts, sz in drive_rows]

            a = schema.audit_logs
            audit_rows = (
                await conn.execute(
                    select(a.c.created_at, a.c.action, a.c.user_id).where(a.c.created_at >= since_iso)
                )
            ).all()
            audit_events = [(str(ts), str(act), str(uid)) for ts, act, uid in audit_rows]

        return AnalyticsWindowRecords(
            user_created_ats=user_ats,
            device_created_ats=dev_ats,
            preview_created_ats=prv_ats,
            drive_uploads=drive_uploads,
            audit_events=audit_events,
            connector_versions=connector_versions,
        )


async def _count_distinct_active_users(conn: Any, since_iso: str) -> int:
    uids: set[str] = set()
    for tbl, col in (
        (schema.audit_logs, schema.audit_logs.c.created_at),
        (schema.devices, schema.devices.c.last_seen_at),
        (schema.clients, schema.clients.c.last_seen_at),
    ):
        rows = (await conn.execute(select(tbl.c.user_id).where(col >= since_iso).distinct())).scalars().all()
        uids.update(str(u) for u in rows if u)
    return len(uids)


def _bump_latest(entry: dict[str, Any], candidate: str | None) -> None:
    if not candidate:
        return
    prev = entry.get("last_active_at")
    if prev is None or candidate > prev:
        entry["last_active_at"] = candidate
