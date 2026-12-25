"""Dedicated read/management repository for the AA v3 Admin Console & Analytics.

Strictly metadata- and count-only: NEVER reads conversation messages, ciphertext,
or encrypted device contents.

All queries are designed for 10k–100k+ accounts and millions of audit rows:
- SQL-side aggregation (COUNT/SUM/GROUP BY/UNION) — never loads raw tables into Python.
- SQL-side pagination & sorting for users, devices, audit logs, and drive policies.
- Persistent daily rollups (`analytics_daily_rollups`) so closed historical days are
  computed once and never re-scanned.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import case, delete, exists, func, insert, or_, select, union, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repositories import (
    DrivePolicyRow,
    PreviewPolicyRow,
    UserRow,
    _to_drive_policy,
    _to_preview_policy,
    _to_user,
)

# SQLite limits bound parameters per statement (~999–32766 depending on compile flags).
# Keep direct IN (...) lists comfortably below that threshold.
_MAX_DIRECT_IN_PARAMS = 800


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
class AdminOAuthAccountRow:
    provider: str
    subject: str
    email: str | None
    display_name: str | None
    created_at: str


@dataclass(frozen=True)
class AdminUserDetailBundle:
    oauth_accounts: list[AdminOAuthAccountRow]
    recent_devices: list[AdminDeviceRow]
    drive_policy: DrivePolicyRow | None
    preview_policy: PreviewPolicyRow | None
    recent_audit_logs: list[AdminAuditRow]
    client_platforms: dict[str, int]


@dataclass(frozen=True)
class TopDriveUserRow:
    user_id: str
    email: str | None
    display_name: str | None
    used_bytes: int
    file_count: int


@dataclass(frozen=True)
class AnalyticsLiveCounts:
    total_users: int
    disabled_users: int
    admin_users: int
    users_with_devices: int
    new_users_24h: int
    new_users_7d: int
    new_users_prev_7d: int
    new_devices_7d: int
    new_devices_prev_7d: int
    total_devices: int
    devices_by_platform: dict[str, int]
    devices_by_mode: dict[str, int]
    clients_by_platform: dict[str, int]
    active_clients_30d_by_platform: dict[str, int]
    active_previews: int
    active_private_previews: int
    active_public_previews: int
    drive_total_files: int
    drive_used_bytes: int
    drive_reserved_bytes: int
    top_drive_users: list[TopDriveUserRow]
    assistant_conversations: int
    assistant_encrypted_conversations: int
    assistant_e2ee_users: int
    assistant_tokens_users: int
    active_mcp_grants: int
    registered_mcp_clients: int
    active_users_24h: int
    active_users_7d: int
    active_users_30d: int
    active_users_prev_7d: int


@dataclass(frozen=True)
class DailyRollupRow:
    timezone: str
    bucket_date: str
    new_users: int
    active_users: int
    new_devices: int
    tunnels_opened: int
    previews_created: int
    mcp_calls: int
    drive_uploads: int
    drive_upload_bytes: int
    audit_events: int
    hourly_activity: list[int]  # length 24 (local hour 0..23)
    actions: dict[str, int]
    finalized: bool
    updated_at: str


@dataclass(frozen=True)
class RetentionCohortSpec:
    cohort_start_label: str
    cohort_end_label: str
    cohort_start_utc: str
    cohort_end_utc: str
    d1_window: tuple[str, str] | None
    d7_window: tuple[str, str] | None
    d30_window: tuple[str, str] | None


@dataclass(frozen=True)
class RetentionCohortResult:
    cohort_start: str
    cohort_end: str
    cohort_size: int
    d1_retained: int | None
    d7_retained: int | None
    d30_retained: int | None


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
    # Users management & fast autocomplete search
    # ------------------------------------------------------------------

    async def count_admins(self) -> int:
        u = schema.users
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(func.count()).select_from(u).where(u.c.role == "admin", u.c.disabled == 0)
            )
            return int(res.scalar_one())

    async def search_users_lightweight(
        self,
        *,
        query: str | None = None,
        limit: int = 10,
        include_disabled: bool = True,
    ) -> list[tuple[UserRow, str]]:
        """Fast autocomplete user lookup without heavy multi-table aggregates.

        Matches exact/prefix user ID, email, display name, and linked OAuth account email.
        Returns ``(user_row, matched_via)`` ranked exact > prefix > substring > oauth_email.
        """
        u = schema.users
        oa = schema.oauth_accounts
        cleaned = (query or "").strip()
        q_lower = cleaned.lower()

        stmt = select(u)
        if not include_disabled:
            stmt = stmt.where(u.c.disabled == 0)

        if not q_lower:
            stmt = stmt.order_by(u.c.created_at.desc()).limit(limit)
            async with self._engine.connect() as conn:
                rows = (await conn.execute(stmt)).mappings().all()
            return [(_to_user(r), "email") for r in rows]

        prefix = f"{q_lower}%"
        needle = f"%{q_lower}%"
        oauth_match = exists(
            select(1).where(oa.c.user_id == u.c.id, func.lower(oa.c.email).like(needle))
        )

        # Avoid leading-wildcard scan on ID when user types a short string; ID prefixes hit PK index.
        id_cond = (
            or_(u.c.id == cleaned, func.lower(u.c.id).like(needle))
            if len(q_lower) >= 4
            else func.lower(u.c.id).like(prefix)
        )

        stmt = stmt.where(
            or_(
                id_cond,
                func.lower(u.c.email).like(needle),
                func.lower(u.c.display_name).like(needle),
                oauth_match,
            )
        )
        rank = case(
            (or_(u.c.id == cleaned, func.lower(u.c.email) == q_lower), 0),
            (or_(func.lower(u.c.id).like(prefix), func.lower(u.c.email).like(prefix)), 1),
            (func.lower(u.c.display_name).like(prefix), 2),
            (or_(func.lower(u.c.email).like(needle), func.lower(u.c.display_name).like(needle)), 3),
            else_=4,
        )
        stmt = stmt.order_by(rank.asc(), u.c.created_at.desc()).limit(limit)

        async with self._engine.connect() as conn:
            rows = (await conn.execute(stmt)).mappings().all()

        results: list[tuple[UserRow, str]] = []
        for raw in rows:
            user = _to_user(raw)
            uid_low = user.id.lower()
            email_low = (user.email or "").lower()
            name_low = (user.display_name or "").lower()
            if uid_low == q_lower or uid_low.startswith(q_lower):
                matched_via = "id"
            elif email_low and q_lower in email_low:
                matched_via = "email"
            elif name_low and q_lower in name_low:
                matched_via = "display_name"
            elif q_lower in uid_low:
                matched_via = "id"
            else:
                matched_via = "oauth_email"
            results.append((user, matched_via))
        return results

    async def list_users_paginated(
        self,
        *,
        query: str | None = None,
        role: str | None = None,
        disabled: bool | None = None,
        sort: str = "created_desc",
        limit: int = 50,
        offset: int = 0,
        now_unix: int | None = None,
    ) -> tuple[list[UserRow], int]:
        u = schema.users
        oa = schema.oauth_accounts
        now_ts = now_unix if now_unix is not None else int(time.time())
        filters: list[Any] = []
        if query and query.strip():
            cleaned = query.strip()
            q_lower = cleaned.lower()
            needle = f"%{q_lower}%"
            oauth_match = exists(
                select(1).where(oa.c.user_id == u.c.id, func.lower(oa.c.email).like(needle))
            )
            filters.append(
                or_(
                    u.c.id == cleaned,
                    func.lower(u.c.email).like(needle),
                    func.lower(u.c.display_name).like(needle),
                    func.lower(u.c.id).like(needle),
                    oauth_match,
                )
            )
        if role in {"admin", "member"}:
            filters.append(u.c.role == role)
        if disabled is not None:
            filters.append(u.c.disabled == (1 if disabled else 0))

        async with self._engine.connect() as conn:
            count_stmt = select(func.count()).select_from(u)
            for cond in filters:
                count_stmt = count_stmt.where(cond)
            total = int((await conn.execute(count_stmt)).scalar_one())
            if total == 0:
                return [], 0

            if sort == "devices_desc":
                d = schema.devices
                dev_cnt = (
                    select(d.c.user_id.label("uid"), func.count().label("cnt"))
                    .group_by(d.c.user_id)
                    .subquery()
                )
                list_stmt = (
                    select(u)
                    .select_from(u.outerjoin(dev_cnt, u.c.id == dev_cnt.c.uid))
                    .order_by(func.coalesce(dev_cnt.c.cnt, 0).desc(), u.c.created_at.desc())
                )
            elif sort == "drive_desc":
                df = schema.drive_files
                drive_sum = (
                    select(
                        df.c.user_id.label("uid"),
                        func.coalesce(func.sum(df.c.size_bytes), 0).label("used_bytes"),
                    )
                    .where(df.c.status == "ready", df.c.expires_at > now_ts)
                    .group_by(df.c.user_id)
                    .subquery()
                )
                list_stmt = (
                    select(u)
                    .select_from(u.outerjoin(drive_sum, u.c.id == drive_sum.c.uid))
                    .order_by(func.coalesce(drive_sum.c.used_bytes, 0).desc(), u.c.created_at.desc())
                )
            elif sort == "last_active_desc":
                a = schema.audit_logs
                d = schema.devices
                c = schema.clients
                audit_max = (
                    select(a.c.user_id.label("uid"), func.max(a.c.created_at).label("last_ts"))
                    .group_by(a.c.user_id)
                    .subquery()
                )
                dev_max = (
                    select(d.c.user_id.label("uid"), func.max(d.c.last_seen_at).label("last_ts"))
                    .group_by(d.c.user_id)
                    .subquery()
                )
                cli_max = (
                    select(c.c.user_id.label("uid"), func.max(c.c.last_seen_at).label("last_ts"))
                    .group_by(c.c.user_id)
                    .subquery()
                )
                a_ts = func.coalesce(audit_max.c.last_ts, "")
                d_ts = func.coalesce(dev_max.c.last_ts, "")
                c_ts = func.coalesce(cli_max.c.last_ts, "")
                max_ad = case((a_ts >= d_ts, a_ts), else_=d_ts)
                max_all = case((max_ad >= c_ts, max_ad), else_=c_ts)
                list_stmt = (
                    select(u)
                    .select_from(
                        u.outerjoin(audit_max, u.c.id == audit_max.c.uid)
                        .outerjoin(dev_max, u.c.id == dev_max.c.uid)
                        .outerjoin(cli_max, u.c.id == cli_max.c.uid)
                    )
                    .order_by(max_all.desc(), u.c.created_at.desc())
                )
            elif sort == "created_asc":
                list_stmt = select(u).order_by(u.c.created_at.asc())
            else:
                list_stmt = select(u).order_by(u.c.created_at.desc())

            for cond in filters:
                list_stmt = list_stmt.where(cond)
            list_stmt = list_stmt.limit(limit).offset(offset)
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

    async def get_user_detail_bundle(
        self,
        *,
        user_id: str,
        user_email: str | None,
        user_display_name: str,
    ) -> AdminUserDetailBundle:
        async with self._engine.connect() as conn:
            oa = schema.oauth_accounts
            oauth_rows = (
                await conn.execute(
                    select(oa).where(oa.c.user_id == user_id).order_by(oa.c.created_at.desc())
                )
            ).mappings().all()
            oauth_accounts = [
                AdminOAuthAccountRow(
                    provider=str(r["provider"]),
                    subject=str(r["subject"]),
                    email=r["email"],
                    display_name=r["display_name"],
                    created_at=str(r["created_at"]),
                )
                for r in oauth_rows
            ]

            d = schema.devices
            dev_rows = (
                await conn.execute(
                    select(d).where(d.c.user_id == user_id).order_by(d.c.last_seen_at.desc()).limit(10)
                )
            ).mappings().all()
            recent_devices = [
                AdminDeviceRow(
                    id=str(r["id"]),
                    user_id=str(r["user_id"]),
                    user_email=user_email,
                    user_display_name=user_display_name,
                    name=str(r["name"]),
                    platform=str(r["platform"]),
                    connector_version=str(r["connector_version"]),
                    mode_hint=str(r["mode_hint"]),
                    created_at=str(r["created_at"]),
                    last_seen_at=str(r["last_seen_at"]),
                )
                for r in dev_rows
            ]

            dp = schema.drive_user_policies
            dp_row = (await conn.execute(select(dp).where(dp.c.user_id == user_id))).mappings().first()
            drive_policy = _to_drive_policy(dp_row) if dp_row else None

            pp = schema.preview_policies
            pp_row = (await conn.execute(select(pp).where(pp.c.user_id == user_id))).mappings().first()
            preview_policy = _to_preview_policy(pp_row) if pp_row else None

            a = schema.audit_logs
            audit_rows = (
                await conn.execute(
                    select(a).where(a.c.user_id == user_id).order_by(a.c.created_at.desc()).limit(10)
                )
            ).mappings().all()
            recent_audit_logs = [
                AdminAuditRow(
                    id=str(r["id"]),
                    user_id=str(r["user_id"]),
                    user_email=user_email,
                    actor=str(r["actor"]),
                    action=str(r["action"]),
                    device_id=r["device_id"],
                    session_id=r["session_id"],
                    metadata=_parse_json_dict(r["metadata_json"]),
                    created_at=str(r["created_at"]),
                )
                for r in audit_rows
            ]

            c = schema.clients
            cli_rows = (
                await conn.execute(
                    select(c.c.platform, func.count()).where(c.c.user_id == user_id).group_by(c.c.platform)
                )
            ).all()
            client_platforms = {str(plat): int(cnt) for plat, cnt in cli_rows}

        return AdminUserDetailBundle(
            oauth_accounts=oauth_accounts,
            recent_devices=recent_devices,
            drive_policy=drive_policy,
            preview_policy=preview_policy,
            recent_audit_logs=recent_audit_logs,
            client_platforms=client_platforms,
        )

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
                schema.user_model_providers,
            ):
                await conn.execute(delete(tbl).where(tbl.c.user_id == user_id))
            await conn.execute(delete(schema.users).where(schema.users.c.id == user_id))
            return device_ids

    # ------------------------------------------------------------------
    # Fleet devices view (SQL-paginated using Redis online-device index)
    # ------------------------------------------------------------------

    async def list_devices_paginated(
        self,
        *,
        query: str | None = None,
        user_id: str | None = None,
        mode: str | None = None,
        platform: str | None = None,
        presence: str | None = None,
        online_device_ids: list[str] | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[AdminDeviceRow], int, int]:
        """Return ``(page_rows, filtered_total, matching_online_total)`` with SQL pagination."""
        d = schema.devices
        u = schema.users
        online_list = list(online_device_ids or ())
        online_set = set(online_list)

        base_filters: list[Any] = []
        needs_user_join_for_filter = False
        if user_id and user_id.strip():
            base_filters.append(d.c.user_id == user_id.strip())
        if mode in {"normal", "encrypted"}:
            base_filters.append(d.c.mode_hint == mode)
        if platform in {"macos", "linux", "windows"}:
            base_filters.append(d.c.platform == platform)
        if query and query.strip():
            needs_user_join_for_filter = True
            needle = f"%{query.strip().lower()}%"
            base_filters.append(
                or_(
                    func.lower(d.c.name).like(needle),
                    func.lower(d.c.id).like(needle),
                    func.lower(u.c.email).like(needle),
                    func.lower(u.c.display_name).like(needle),
                    func.lower(d.c.connector_version).like(needle),
                )
            )

        def _row_select() -> Any:
            return select(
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
            ).select_from(d.outerjoin(u, d.c.user_id == u.c.id))

        def _count_base() -> Any:
            src = d.outerjoin(u, d.c.user_id == u.c.id) if needs_user_join_for_filter else d
            stmt = select(func.count()).select_from(src)
            for cond in base_filters:
                stmt = stmt.where(cond)
            return stmt

        async def _count_matching_online(conn: Any) -> int:
            if not online_list:
                return 0
            if not base_filters:
                # Verify against DB in bounded chunks only if needed; when unfiltered, count in chunks safely.
                if len(online_list) <= _MAX_DIRECT_IN_PARAMS:
                    return int(
                        (
                            await conn.execute(
                                select(func.count()).select_from(d).where(d.c.id.in_(online_list))
                            )
                        ).scalar_one()
                    )
                total_on = 0
                for start in range(0, len(online_list), _MAX_DIRECT_IN_PARAMS):
                    chunk = online_list[start : start + _MAX_DIRECT_IN_PARAMS]
                    total_on += int(
                        (
                            await conn.execute(select(func.count()).select_from(d).where(d.c.id.in_(chunk)))
                        ).scalar_one()
                    )
                return total_on
            total_on = 0
            for start in range(0, len(online_list), _MAX_DIRECT_IN_PARAMS):
                chunk = online_list[start : start + _MAX_DIRECT_IN_PARAMS]
                stmt = _count_base().where(d.c.id.in_(chunk))
                total_on += int((await conn.execute(stmt)).scalar_one())
            return total_on

        async with self._engine.connect() as conn:
            online_total = await _count_matching_online(conn)

            if presence == "online":
                if online_total == 0:
                    return [], 0, 0
                if len(online_list) <= _MAX_DIRECT_IN_PARAMS:
                    stmt = _row_select().where(d.c.id.in_(online_list))
                    for cond in base_filters:
                        stmt = stmt.where(cond)
                    stmt = stmt.order_by(d.c.last_seen_at.desc()).limit(limit).offset(offset)
                    rows = (await conn.execute(stmt)).mappings().all()
                    return [_to_admin_device(r) for r in rows], online_total, online_total
                # Large concurrent online fleet (>800 online): walk newest-heartbeat-first chunks from Redis ZSET.
                collected: list[AdminDeviceRow] = []
                skipped = 0
                for start in range(0, len(online_list), _MAX_DIRECT_IN_PARAMS):
                    if len(collected) >= limit:
                        break
                    chunk = online_list[start : start + _MAX_DIRECT_IN_PARAMS]
                    stmt = _row_select().where(d.c.id.in_(chunk))
                    for cond in base_filters:
                        stmt = stmt.where(cond)
                    stmt = stmt.order_by(d.c.last_seen_at.desc())
                    rows = (await conn.execute(stmt)).mappings().all()
                    for r in rows:
                        if skipped < offset:
                            skipped += 1
                            continue
                        collected.append(_to_admin_device(r))
                        if len(collected) >= limit:
                            break
                return collected, online_total, online_total

            all_total = int((await conn.execute(_count_base())).scalar_one())

            if presence == "offline":
                offline_total = max(0, all_total - online_total)
                if offline_total == 0:
                    return [], 0, online_total
                if not online_list or len(online_list) <= _MAX_DIRECT_IN_PARAMS:
                    stmt = _row_select()
                    for cond in base_filters:
                        stmt = stmt.where(cond)
                    if online_list:
                        stmt = stmt.where(d.c.id.notin_(online_list))
                    stmt = stmt.order_by(d.c.last_seen_at.desc()).limit(limit).offset(offset)
                    rows = (await conn.execute(stmt)).mappings().all()
                    return [_to_admin_device(r) for r in rows], offline_total, online_total
                # Huge online set: scan SQL pages in bounded chunks skipping online IDs.
                collected = []
                skipped = 0
                scan_offset = 0
                batch_size = max(200, limit * 4)
                while len(collected) < limit:
                    stmt = _row_select()
                    for cond in base_filters:
                        stmt = stmt.where(cond)
                    stmt = stmt.order_by(d.c.last_seen_at.desc()).limit(batch_size).offset(scan_offset)
                    rows = (await conn.execute(stmt)).mappings().all()
                    if not rows:
                        break
                    scan_offset += len(rows)
                    for r in rows:
                        if str(r["id"]) in online_set:
                            continue
                        if skipped < offset:
                            skipped += 1
                            continue
                        collected.append(_to_admin_device(r))
                        if len(collected) >= limit:
                            break
                return collected, offline_total, online_total

            # Unfiltered presence: single indexed SQL page!
            if all_total == 0:
                return [], 0, 0
            stmt = _row_select()
            for cond in base_filters:
                stmt = stmt.where(cond)
            stmt = stmt.order_by(d.c.last_seen_at.desc()).limit(limit).offset(offset)
            rows = (await conn.execute(stmt)).mappings().all()
            return [_to_admin_device(r) for r in rows], all_total, online_total

    # ------------------------------------------------------------------
    # Metadata-only audit logs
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
    ) -> tuple[list[AdminAuditRow], int]:
        a = schema.audit_logs
        u = schema.users
        filters: list[Any] = []
        needs_user_join = False
        if user_id and user_id.strip():
            filters.append(a.c.user_id == user_id.strip())
        if action and action.strip():
            filters.append(a.c.action.like(f"{action.strip()}%"))
        if device_id and device_id.strip():
            filters.append(a.c.device_id == device_id.strip())
        if query and query.strip():
            needs_user_join = True
            needle = f"%{query.strip().lower()}%"
            filters.append(
                or_(
                    func.lower(u.c.email).like(needle),
                    func.lower(u.c.display_name).like(needle),
                    func.lower(a.c.user_id).like(needle),
                    func.lower(a.c.device_id).like(needle),
                    func.lower(a.c.action).like(needle),
                    func.lower(a.c.actor).like(needle),
                )
            )

        async with self._engine.connect() as conn:
            count_src = a.outerjoin(u, a.c.user_id == u.c.id) if needs_user_join else a
            count_stmt = select(func.count()).select_from(count_src)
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
            if total == 0:
                return [], 0
            rows = (await conn.execute(list_stmt)).mappings().all()
            items = [
                AdminAuditRow(
                    id=str(r["id"]),
                    user_id=str(r["user_id"]),
                    user_email=r["user_email"],
                    actor=str(r["actor"]),
                    action=str(r["action"]),
                    device_id=r["device_id"],
                    session_id=r["session_id"],
                    metadata=_parse_json_dict(r["metadata_json"]),
                    created_at=str(r["created_at"]),
                )
                for r in rows
            ]
            return items, total

    # ------------------------------------------------------------------
    # Drive policies & top consumers list (SQL-paginated & searchable)
    # ------------------------------------------------------------------

    async def list_drive_policies_and_usage(
        self,
        *,
        query: str | None = None,
        user_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
        now_unix: int | None = None,
    ) -> tuple[list[DrivePolicyWithUsageRow], int]:
        now_ts = now_unix if now_unix is not None else int(time.time())
        dp = schema.drive_user_policies
        df = schema.drive_files
        u = schema.users

        usage_subq = (
            select(
                df.c.user_id.label("user_id"),
                func.coalesce(func.sum(df.c.size_bytes), 0).label("used_bytes"),
                func.count().label("file_count"),
            )
            .where(df.c.status == "ready", df.c.expires_at > now_ts)
            .group_by(df.c.user_id)
            .subquery()
        )

        target_uids_subq = union(
            select(dp.c.user_id.label("user_id")),
            select(df.c.user_id.label("user_id")).where(df.c.status == "ready", df.c.expires_at > now_ts),
        ).subquery()

        joined = (
            target_uids_subq.outerjoin(u, target_uids_subq.c.user_id == u.c.id)
            .outerjoin(dp, target_uids_subq.c.user_id == dp.c.user_id)
            .outerjoin(usage_subq, target_uids_subq.c.user_id == usage_subq.c.user_id)
        )

        filters: list[Any] = []
        if user_id and user_id.strip():
            filters.append(target_uids_subq.c.user_id == user_id.strip())
        if query and query.strip():
            needle = f"%{query.strip().lower()}%"
            filters.append(
                or_(
                    func.lower(target_uids_subq.c.user_id).like(needle),
                    func.lower(u.c.email).like(needle),
                    func.lower(u.c.display_name).like(needle),
                )
            )

        async with self._engine.connect() as conn:
            count_stmt = select(func.count()).select_from(joined)
            list_stmt = (
                select(
                    target_uids_subq.c.user_id.label("target_user_id"),
                    u.c.email.label("user_email"),
                    u.c.display_name.label("user_display_name"),
                    func.coalesce(usage_subq.c.used_bytes, 0).label("used_bytes"),
                    func.coalesce(usage_subq.c.file_count, 0).label("file_count"),
                    dp.c.user_id.label("pol_user_id"),
                    dp.c.quota_bytes,
                    dp.c.max_file_bytes,
                    dp.c.default_ttl_seconds,
                    dp.c.max_ttl_seconds,
                    dp.c.updated_by,
                    dp.c.updated_at,
                )
                .select_from(joined)
                .order_by(
                    case((dp.c.user_id.is_not(None), 1), else_=0).desc(),
                    func.coalesce(usage_subq.c.used_bytes, 0).desc(),
                    target_uids_subq.c.user_id.asc(),
                )
                .limit(limit)
                .offset(offset)
            )
            for cond in filters:
                count_stmt = count_stmt.where(cond)
                list_stmt = list_stmt.where(cond)

            total = int((await conn.execute(count_stmt)).scalar_one())
            if total == 0:
                return [], 0
            rows = (await conn.execute(list_stmt)).mappings().all()

            items: list[DrivePolicyWithUsageRow] = []
            for r in rows:
                policy: DrivePolicyRow | None = None
                if r["pol_user_id"] is not None:
                    policy = _to_drive_policy(
                        {
                            "user_id": r["pol_user_id"],
                            "quota_bytes": r["quota_bytes"],
                            "max_file_bytes": r["max_file_bytes"],
                            "default_ttl_seconds": r["default_ttl_seconds"],
                            "max_ttl_seconds": r["max_ttl_seconds"],
                            "updated_by": r["updated_by"],
                            "updated_at": r["updated_at"],
                        }
                    )
                items.append(
                    DrivePolicyWithUsageRow(
                        user_id=str(r["target_user_id"]),
                        email=r["user_email"],
                        display_name=r["user_display_name"],
                        used_bytes=int(r["used_bytes"] or 0),
                        file_count=int(r["file_count"] or 0),
                        policy=policy,
                    )
                )
            return items, total

    # ------------------------------------------------------------------
    # Analytics live snapshot (100% SQL-aggregated, zero full-table loads)
    # ------------------------------------------------------------------

    async def get_analytics_live_counts(
        self,
        *,
        cutoff_24h_iso: str,
        cutoff_7d_iso: str,
        cutoff_14d_iso: str,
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
            new_users_24h = int(
                (
                    await conn.execute(select(func.count()).select_from(u).where(u.c.created_at >= cutoff_24h_iso))
                ).scalar_one()
            )
            new_users_7d = int(
                (
                    await conn.execute(select(func.count()).select_from(u).where(u.c.created_at >= cutoff_7d_iso))
                ).scalar_one()
            )
            new_users_prev_7d = int(
                (
                    await conn.execute(
                        select(func.count())
                        .select_from(u)
                        .where(u.c.created_at >= cutoff_14d_iso, u.c.created_at < cutoff_7d_iso)
                    )
                ).scalar_one()
            )

            d = schema.devices
            plat_rows = (
                await conn.execute(select(d.c.platform, func.count()).group_by(d.c.platform))
            ).all()
            devices_by_platform = {str(plat): int(cnt) for plat, cnt in plat_rows}
            total_devices = sum(devices_by_platform.values())

            mode_rows = (
                await conn.execute(select(d.c.mode_hint, func.count()).group_by(d.c.mode_hint))
            ).all()
            devices_by_mode = {str(mode): int(cnt) for mode, cnt in mode_rows}

            users_with_devices = int(
                (await conn.execute(select(func.count(func.distinct(d.c.user_id))).select_from(d))).scalar_one()
            )
            new_devices_7d = int(
                (
                    await conn.execute(select(func.count()).select_from(d).where(d.c.created_at >= cutoff_7d_iso))
                ).scalar_one()
            )
            new_devices_prev_7d = int(
                (
                    await conn.execute(
                        select(func.count())
                        .select_from(d)
                        .where(d.c.created_at >= cutoff_14d_iso, d.c.created_at < cutoff_7d_iso)
                    )
                ).scalar_one()
            )

            c = schema.clients
            cli_all_rows = (
                await conn.execute(select(c.c.platform, func.count()).group_by(c.c.platform))
            ).all()
            clients_by_platform = {str(plat): int(cnt) for plat, cnt in cli_all_rows}

            cli_30d_rows = (
                await conn.execute(
                    select(c.c.platform, func.count())
                    .where(c.c.last_seen_at >= cutoff_30d_iso)
                    .group_by(c.c.platform)
                )
            ).all()
            active_clients_30d_by_platform = {str(plat): int(cnt) for plat, cnt in cli_30d_rows}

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

            top_drive_subq = (
                select(
                    df.c.user_id.label("user_id"),
                    func.coalesce(func.sum(df.c.size_bytes), 0).label("used_bytes"),
                    func.count().label("file_count"),
                )
                .where(df.c.status == "ready", df.c.expires_at > now_ts)
                .group_by(df.c.user_id)
                .order_by(func.coalesce(func.sum(df.c.size_bytes), 0).desc())
                .limit(8)
                .subquery()
            )
            top_drive_rows = (
                await conn.execute(
                    select(
                        top_drive_subq.c.user_id,
                        u.c.email,
                        u.c.display_name,
                        top_drive_subq.c.used_bytes,
                        top_drive_subq.c.file_count,
                    )
                    .select_from(top_drive_subq.outerjoin(u, top_drive_subq.c.user_id == u.c.id))
                    .order_by(top_drive_subq.c.used_bytes.desc())
                )
            ).mappings().all()
            top_drive_users = [
                TopDriveUserRow(
                    user_id=str(r["user_id"]),
                    email=r["email"],
                    display_name=r["display_name"],
                    used_bytes=int(r["used_bytes"] or 0),
                    file_count=int(r["file_count"] or 0),
                )
                for r in top_drive_rows
            ]

            ac = schema.assistant_conversations
            asst_total = int(
                (await conn.execute(select(func.count()).select_from(ac).where(ac.c.deleted == 0))).scalar_one()
            )
            asst_enc = int(
                (
                    await conn.execute(
                        select(func.count()).select_from(ac).where(ac.c.encrypted == 1, ac.c.deleted == 0)
                    )
                ).scalar_one()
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

            active_24h = await _count_distinct_active_users_sql(conn, start_iso=cutoff_24h_iso, end_iso=None)
            active_7d = await _count_distinct_active_users_sql(conn, start_iso=cutoff_7d_iso, end_iso=None)
            active_30d = await _count_distinct_active_users_sql(conn, start_iso=cutoff_30d_iso, end_iso=None)
            active_prev_7d = await _count_distinct_active_users_sql(
                conn, start_iso=cutoff_14d_iso, end_iso=cutoff_7d_iso
            )

        return AnalyticsLiveCounts(
            total_users=total_users,
            disabled_users=disabled_users,
            admin_users=admin_users,
            users_with_devices=users_with_devices,
            new_users_24h=new_users_24h,
            new_users_7d=new_users_7d,
            new_users_prev_7d=new_users_prev_7d,
            new_devices_7d=new_devices_7d,
            new_devices_prev_7d=new_devices_prev_7d,
            total_devices=total_devices,
            devices_by_platform=devices_by_platform,
            devices_by_mode=devices_by_mode,
            clients_by_platform=clients_by_platform,
            active_clients_30d_by_platform=active_clients_30d_by_platform,
            active_previews=active_private_previews + active_public_previews,
            active_private_previews=active_private_previews,
            active_public_previews=active_public_previews,
            drive_total_files=drive_total_files,
            drive_used_bytes=drive_used_bytes,
            drive_reserved_bytes=drive_reserved_bytes,
            top_drive_users=top_drive_users,
            assistant_conversations=asst_total,
            assistant_encrypted_conversations=asst_enc,
            assistant_e2ee_users=asst_e2ee_users,
            assistant_tokens_users=asst_tokens_users,
            active_mcp_grants=active_mcp_grants,
            registered_mcp_clients=registered_mcp_clients,
            active_users_24h=active_24h,
            active_users_7d=active_7d,
            active_users_30d=active_30d,
            active_users_prev_7d=active_prev_7d,
        )

    # ------------------------------------------------------------------
    # Pre-aggregated daily rollups (`analytics_daily_rollups`)
    # ------------------------------------------------------------------

    async def get_daily_rollups(
        self,
        *,
        timezone_name: str,
        bucket_dates: list[str],
    ) -> dict[str, DailyRollupRow]:
        if not bucket_dates:
            return {}
        r = schema.analytics_daily_rollups
        result: dict[str, DailyRollupRow] = {}
        async with self._engine.connect() as conn:
            for start in range(0, len(bucket_dates), _MAX_DIRECT_IN_PARAMS):
                chunk = bucket_dates[start : start + _MAX_DIRECT_IN_PARAMS]
                rows = (
                    await conn.execute(
                        select(r).where(r.c.timezone == timezone_name, r.c.bucket_date.in_(chunk))
                    )
                ).mappings().all()
                for row in rows:
                    parsed = _to_daily_rollup(row)
                    result[parsed.bucket_date] = parsed
        return result

    async def compute_and_upsert_daily_rollup(
        self,
        *,
        timezone_name: str,
        bucket_date: str,
        start_utc_iso: str,
        end_utc_iso: str,
        local_tz: ZoneInfo,
        finalized: bool,
    ) -> DailyRollupRow:
        """Compute one local day's metrics purely in SQL and persist to ``analytics_daily_rollups``."""
        async with self._engine.connect() as conn:
            u = schema.users
            new_users = int(
                (
                    await conn.execute(
                        select(func.count())
                        .select_from(u)
                        .where(u.c.created_at >= start_utc_iso, u.c.created_at < end_utc_iso)
                    )
                ).scalar_one()
            )

            d = schema.devices
            new_devices = int(
                (
                    await conn.execute(
                        select(func.count())
                        .select_from(d)
                        .where(d.c.created_at >= start_utc_iso, d.c.created_at < end_utc_iso)
                    )
                ).scalar_one()
            )

            p = schema.previews
            previews_created = int(
                (
                    await conn.execute(
                        select(func.count())
                        .select_from(p)
                        .where(p.c.created_at >= start_utc_iso, p.c.created_at < end_utc_iso)
                    )
                ).scalar_one()
            )

            df = schema.drive_files
            drive_row = (
                await conn.execute(
                    select(func.count(), func.coalesce(func.sum(df.c.size_bytes), 0)).where(
                        df.c.status == "ready",
                        df.c.completed_at.is_not(None),
                        df.c.completed_at >= start_utc_iso,
                        df.c.completed_at < end_utc_iso,
                    )
                )
            ).one()
            drive_uploads = int(drive_row[0] or 0)
            drive_upload_bytes = int(drive_row[1] or 0)

            a = schema.audit_logs
            action_rows = (
                await conn.execute(
                    select(a.c.action, func.count())
                    .where(a.c.created_at >= start_utc_iso, a.c.created_at < end_utc_iso)
                    .group_by(a.c.action)
                )
            ).all()
            actions: dict[str, int] = {}
            audit_events = 0
            tunnels_opened = 0
            mcp_calls = 0
            for raw_act, raw_cnt in action_rows:
                act = str(raw_act)
                cnt = int(raw_cnt or 0)
                actions[act] = cnt
                audit_events += cnt
                if act == "tunnel.open":
                    tunnels_opened += cnt
                elif act.startswith("mcp.") and act not in {"mcp.grant.create", "mcp.grant.revoke"}:
                    mcp_calls += cnt

            # UTC hour-bucketed activity (`YYYY-MM-DDTHH`, <= 24 rows/day) mapped into local 0..23 hours.
            hour_expr = func.substr(a.c.created_at, 1, 13)
            hour_rows = (
                await conn.execute(
                    select(hour_expr, func.count())
                    .where(a.c.created_at >= start_utc_iso, a.c.created_at < end_utc_iso)
                    .group_by(hour_expr)
                )
            ).all()
            hourly = [0] * 24
            for raw_hr, raw_cnt in hour_rows:
                local_hr = _utc_hour_prefix_to_local_hour(str(raw_hr), local_tz)
                if local_hr is not None:
                    hourly[local_hr] += int(raw_cnt or 0)

            active_users = await _count_distinct_active_users_sql(
                conn, start_iso=start_utc_iso, end_iso=end_utc_iso
            )

        now_iso = utc_now_iso()
        values = {
            "new_users": new_users,
            "active_users": active_users,
            "new_devices": new_devices,
            "tunnels_opened": tunnels_opened,
            "previews_created": previews_created,
            "mcp_calls": mcp_calls,
            "drive_uploads": drive_uploads,
            "drive_upload_bytes": drive_upload_bytes,
            "audit_events": audit_events,
            "hourly_activity_json": json.dumps(hourly),
            "actions_json": json.dumps(actions, ensure_ascii=False),
            "finalized": 1 if finalized else 0,
            "updated_at": now_iso,
        }
        r = schema.analytics_daily_rollups
        try:
            async with self._engine.begin() as conn:
                res = await conn.execute(
                    update(r)
                    .where(r.c.timezone == timezone_name, r.c.bucket_date == bucket_date)
                    .values(**values)
                )
                if res.rowcount == 0:
                    await conn.execute(
                        insert(r).values(timezone=timezone_name, bucket_date=bucket_date, **values)
                    )
        except IntegrityError:
            async with self._engine.begin() as conn:
                await conn.execute(
                    update(r)
                    .where(r.c.timezone == timezone_name, r.c.bucket_date == bucket_date)
                    .values(**values)
                )

        return DailyRollupRow(
            timezone=timezone_name,
            bucket_date=bucket_date,
            new_users=new_users,
            active_users=active_users,
            new_devices=new_devices,
            tunnels_opened=tunnels_opened,
            previews_created=previews_created,
            mcp_calls=mcp_calls,
            drive_uploads=drive_uploads,
            drive_upload_bytes=drive_upload_bytes,
            audit_events=audit_events,
            hourly_activity=hourly,
            actions=actions,
            finalized=finalized,
            updated_at=now_iso,
        )

    async def get_cumulative_baselines(self, *, before_iso: str) -> tuple[int, int]:
        """Return ``(users_before, devices_before)`` strictly prior to ``before_iso``."""
        u = schema.users
        d = schema.devices
        async with self._engine.connect() as conn:
            users_before = int(
                (await conn.execute(select(func.count()).select_from(u).where(u.c.created_at < before_iso))).scalar_one()
            )
            devices_before = int(
                (await conn.execute(select(func.count()).select_from(d).where(d.c.created_at < before_iso))).scalar_one()
            )
            return users_before, devices_before

    async def get_connector_versions(self, *, limit: int = 12) -> list[tuple[str, int]]:
        d = schema.devices
        async with self._engine.connect() as conn:
            ver_rows = (
                await conn.execute(
                    select(d.c.connector_version, func.count())
                    .group_by(d.c.connector_version)
                    .order_by(func.count().desc())
                    .limit(limit)
                )
            ).all()
            return [(str(v), int(c)) for v, c in ver_rows]

    async def compute_retention_cohorts(
        self,
        specs: list[RetentionCohortSpec],
    ) -> list[RetentionCohortResult]:
        """Compute weekly signup cohort retention (D1 / D7 / D30) purely in SQL."""
        if not specs:
            return []
        u = schema.users
        a = schema.audit_logs
        d = schema.devices
        c = schema.clients

        async def _retained_in_window(
            conn: Any,
            *,
            c_start: str,
            c_end: str,
            win_start: str,
            win_end: str,
        ) -> int:
            active_exists = or_(
                exists(
                    select(1).where(
                        a.c.user_id == u.c.id,
                        a.c.created_at >= win_start,
                        a.c.created_at < win_end,
                    )
                ),
                exists(
                    select(1).where(
                        d.c.user_id == u.c.id,
                        d.c.last_seen_at >= win_start,
                        d.c.last_seen_at < win_end,
                    )
                ),
                exists(
                    select(1).where(
                        c.c.user_id == u.c.id,
                        c.c.last_seen_at >= win_start,
                        c.c.last_seen_at < win_end,
                    )
                ),
            )
            stmt = (
                select(func.count())
                .select_from(u)
                .where(u.c.created_at >= c_start, u.c.created_at < c_end, active_exists)
            )
            return int((await conn.execute(stmt)).scalar_one())

        results: list[RetentionCohortResult] = []
        async with self._engine.connect() as conn:
            for spec in specs:
                cohort_size = int(
                    (
                        await conn.execute(
                            select(func.count())
                            .select_from(u)
                            .where(
                                u.c.created_at >= spec.cohort_start_utc,
                                u.c.created_at < spec.cohort_end_utc,
                            )
                        )
                    ).scalar_one()
                )
                if cohort_size == 0:
                    results.append(
                        RetentionCohortResult(
                            cohort_start=spec.cohort_start_label,
                            cohort_end=spec.cohort_end_label,
                            cohort_size=0,
                            d1_retained=0 if spec.d1_window else None,
                            d7_retained=0 if spec.d7_window else None,
                            d30_retained=0 if spec.d30_window else None,
                        )
                    )
                    continue
                d1 = (
                    await _retained_in_window(
                        conn,
                        c_start=spec.cohort_start_utc,
                        c_end=spec.cohort_end_utc,
                        win_start=spec.d1_window[0],
                        win_end=spec.d1_window[1],
                    )
                    if spec.d1_window
                    else None
                )
                d7 = (
                    await _retained_in_window(
                        conn,
                        c_start=spec.cohort_start_utc,
                        c_end=spec.cohort_end_utc,
                        win_start=spec.d7_window[0],
                        win_end=spec.d7_window[1],
                    )
                    if spec.d7_window
                    else None
                )
                d30 = (
                    await _retained_in_window(
                        conn,
                        c_start=spec.cohort_start_utc,
                        c_end=spec.cohort_end_utc,
                        win_start=spec.d30_window[0],
                        win_end=spec.d30_window[1],
                    )
                    if spec.d30_window
                    else None
                )
                results.append(
                    RetentionCohortResult(
                        cohort_start=spec.cohort_start_label,
                        cohort_end=spec.cohort_end_label,
                        cohort_size=cohort_size,
                        d1_retained=d1,
                        d7_retained=d7,
                        d30_retained=d30,
                    )
                )
        return results


async def _count_distinct_active_users_sql(
    conn: Any,
    *,
    start_iso: str,
    end_iso: str | None,
) -> int:
    """Count distinct active users across audit_logs, devices, and clients purely in SQL via UNION."""
    a = schema.audit_logs
    d = schema.devices
    c = schema.clients

    a_conds = [a.c.created_at >= start_iso, a.c.user_id != ""]
    d_conds = [d.c.last_seen_at >= start_iso]
    c_conds = [c.c.last_seen_at >= start_iso]
    if end_iso is not None:
        a_conds.append(a.c.created_at < end_iso)
        d_conds.append(d.c.last_seen_at < end_iso)
        c_conds.append(c.c.last_seen_at < end_iso)

    active_union = union(
        select(a.c.user_id.label("uid")).where(*a_conds),
        select(d.c.user_id.label("uid")).where(*d_conds),
        select(c.c.user_id.label("uid")).where(*c_conds),
    ).subquery()
    res = await conn.execute(select(func.count()).select_from(active_union))
    return int(res.scalar_one())


def _to_admin_device(r: Any) -> AdminDeviceRow:
    return AdminDeviceRow(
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


def _to_daily_rollup(r: Any) -> DailyRollupRow:
    hourly_raw = _parse_json_list(r["hourly_activity_json"])
    hourly = [int(hourly_raw[i]) if i < len(hourly_raw) else 0 for i in range(24)]
    actions_raw = _parse_json_dict(r["actions_json"])
    actions = {str(k): int(v) for k, v in actions_raw.items()}
    return DailyRollupRow(
        timezone=str(r["timezone"]),
        bucket_date=str(r["bucket_date"]),
        new_users=int(r["new_users"] or 0),
        active_users=int(r["active_users"] or 0),
        new_devices=int(r["new_devices"] or 0),
        tunnels_opened=int(r["tunnels_opened"] or 0),
        previews_created=int(r["previews_created"] or 0),
        mcp_calls=int(r["mcp_calls"] or 0),
        drive_uploads=int(r["drive_uploads"] or 0),
        drive_upload_bytes=int(r["drive_upload_bytes"] or 0),
        audit_events=int(r["audit_events"] or 0),
        hourly_activity=hourly,
        actions=actions,
        finalized=bool(r["finalized"]),
        updated_at=str(r["updated_at"]),
    )


def _utc_hour_prefix_to_local_hour(prefix: str, local_tz: ZoneInfo) -> int | None:
    try:
        dt = datetime.strptime(prefix, "%Y-%m-%dT%H").replace(tzinfo=UTC)
        return dt.astimezone(local_tz).hour
    except ValueError:
        return None


def _parse_json_dict(raw: Any) -> dict[str, Any]:
    try:
        parsed = json.loads(str(raw or "{}"))
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


def _parse_json_list(raw: Any) -> list[Any]:
    try:
        parsed = json.loads(str(raw or "[]"))
        return parsed if isinstance(parsed, list) else []
    except ValueError:
        return []


def _bump_latest(entry: dict[str, Any], candidate: str | None) -> None:
    if not candidate:
        return
    prev = entry.get("last_active_at")
    if prev is None or candidate > prev:
        entry["last_active_at"] = candidate
