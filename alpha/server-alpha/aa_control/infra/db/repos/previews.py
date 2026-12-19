"""Port previews and per-user preview policy overrides repository."""

from __future__ import annotations

import secrets
import time
from typing import Any

from sqlalchemy import func, insert, or_, select, update

from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import PreviewPolicyRow, PreviewRow, RepositoryBase


def _to_preview(row: Any) -> PreviewRow:
    return PreviewRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        device_id=str(row["device_id"]),
        subdomain=str(row["subdomain"]),
        local_host=str(row["local_host"]),
        local_port=int(row["local_port"]),
        visibility=str(row["visibility"]),
        title=row["title"],
        ticket_hash=str(row["ticket_hash"]),
        ticket_used_at=row["ticket_used_at"],
        status=str(row["status"]),
        created_at=str(row["created_at"]),
        expires_at=int(row["expires_at"]),
        closed_at=row["closed_at"],
    )


def _to_preview_policy(row: Any) -> PreviewPolicyRow:
    return PreviewPolicyRow(
        user_id=str(row["user_id"]),
        allow_private=None if row["allow_private"] is None else bool(row["allow_private"]),
        allow_public=None if row["allow_public"] is None else bool(row["allow_public"]),
        max_active=int(row["max_active"]) if row["max_active"] is not None else None,
        max_ttl_minutes=int(row["max_ttl_minutes"]) if row["max_ttl_minutes"] is not None else None,
        updated_by=row["updated_by"],
        updated_at=str(row["updated_at"]),
    )


class PreviewsRepoMixin(RepositoryBase):
    """Persistence methods for port previews and per-user preview policy overrides."""

    async def get_preview_policy(self, user_id: str) -> PreviewPolicyRow | None:
        tbl = schema.preview_policies
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(tbl).where(tbl.c.user_id == user_id))).mappings().first()
            return _to_preview_policy(row) if row else None

    async def upsert_preview_policy(
        self,
        *,
        user_id: str,
        allow_private: bool | None,
        allow_public: bool | None,
        max_active: int | None,
        max_ttl_minutes: int | None,
        updated_by: str,
    ) -> PreviewPolicyRow:
        now = utc_now_iso()
        tbl = schema.preview_policies
        values: dict[str, Any] = {
            "allow_private": None if allow_private is None else (1 if allow_private else 0),
            "allow_public": None if allow_public is None else (1 if allow_public else 0),
            "max_active": max_active,
            "max_ttl_minutes": max_ttl_minutes,
            "updated_by": updated_by,
            "updated_at": now,
        }
        async with self._engine.begin() as conn:
            existing = (await conn.execute(select(tbl.c.user_id).where(tbl.c.user_id == user_id))).scalar_one_or_none()
            if existing is None:
                await conn.execute(insert(tbl).values(user_id=user_id, **values))
            else:
                await conn.execute(update(tbl).where(tbl.c.user_id == user_id).values(**values))
            row = (await conn.execute(select(tbl).where(tbl.c.user_id == user_id))).mappings().one()
            return _to_preview_policy(row)

    async def list_preview_policies_with_users(
        self,
        *,
        user_id: str | None = None,
        query: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> list[tuple[PreviewPolicyRow, str | None, str | None]]:
        p = schema.preview_policies
        u = schema.users
        stmt = (
            select(
                p.c.user_id,
                p.c.allow_private,
                p.c.allow_public,
                p.c.max_active,
                p.c.max_ttl_minutes,
                p.c.updated_by,
                p.c.updated_at,
                u.c.email,
                u.c.display_name,
            )
            .select_from(p.outerjoin(u, p.c.user_id == u.c.id))
            .order_by(p.c.updated_at.desc())
        )
        if user_id and user_id.strip():
            stmt = stmt.where(p.c.user_id == user_id.strip())
        if query and query.strip():
            needle = f"%{query.strip().lower()}%"
            stmt = stmt.where(
                or_(
                    func.lower(p.c.user_id).like(needle),
                    func.lower(u.c.email).like(needle),
                    func.lower(u.c.display_name).like(needle),
                )
            )
        stmt = stmt.limit(limit).offset(offset)
        async with self._engine.connect() as conn:
            rows = (await conn.execute(stmt)).mappings().all()
            return [(_to_preview_policy(r), r["email"], r["display_name"]) for r in rows]

    async def count_active_previews_for_user(self, user_id: str, *, now_unix: int | None = None) -> int:
        now_ts = now_unix if now_unix is not None else int(time.time())
        tbl = schema.previews
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(func.count())
                .select_from(tbl)
                .where(tbl.c.user_id == user_id, tbl.c.status == "active", tbl.c.expires_at > now_ts)
            )
            return int(res.scalar_one())

    async def create_preview(
        self,
        *,
        user_id: str,
        device_id: str,
        subdomain: str,
        local_host: str,
        local_port: int,
        visibility: str,
        title: str | None,
        ticket_hash: str,
        expires_at: int,
    ) -> PreviewRow:
        now = utc_now_iso()
        preview_id = f"prv_{secrets.token_hex(10)}"
        tbl = schema.previews
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(tbl).values(
                    id=preview_id,
                    user_id=user_id,
                    device_id=device_id,
                    subdomain=subdomain,
                    local_host=local_host,
                    local_port=local_port,
                    visibility=visibility,
                    title=title,
                    ticket_hash=ticket_hash,
                    ticket_used_at=None,
                    status="active",
                    created_at=now,
                    expires_at=expires_at,
                    closed_at=None,
                )
            )
            row = (await conn.execute(select(tbl).where(tbl.c.id == preview_id))).mappings().one()
            return _to_preview(row)

    async def get_preview(self, preview_id: str) -> PreviewRow | None:
        tbl = schema.previews
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(tbl).where(tbl.c.id == preview_id))).mappings().first()
            return _to_preview(row) if row else None

    async def get_preview_by_subdomain(self, subdomain: str) -> PreviewRow | None:
        tbl = schema.previews
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(tbl).where(tbl.c.subdomain == subdomain.lower()))).mappings().first()
            return _to_preview(row) if row else None

    async def list_active_previews_for_user(
        self,
        user_id: str,
        *,
        now_unix: int | None = None,
    ) -> list[PreviewRow]:
        now_ts = now_unix if now_unix is not None else int(time.time())
        tbl = schema.previews
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(tbl)
                    .where(tbl.c.user_id == user_id, tbl.c.status == "active", tbl.c.expires_at > now_ts)
                    .order_by(tbl.c.created_at.desc())
                )
            ).mappings().all()
            return [_to_preview(r) for r in rows]

    async def list_all_active_previews_with_users(
        self,
        *,
        user_id: str | None = None,
        query: str | None = None,
        limit: int = 200,
        offset: int = 0,
        now_unix: int | None = None,
    ) -> list[tuple[PreviewRow, str | None]]:
        now_ts = now_unix if now_unix is not None else int(time.time())
        p = schema.previews
        u = schema.users
        stmt = (
            select(p, u.c.email.label("user_email"))
            .select_from(p.outerjoin(u, p.c.user_id == u.c.id))
            .where(p.c.status == "active", p.c.expires_at > now_ts)
            .order_by(p.c.created_at.desc())
        )
        if user_id and user_id.strip():
            stmt = stmt.where(p.c.user_id == user_id.strip())
        if query and query.strip():
            needle = f"%{query.strip().lower()}%"
            stmt = stmt.where(
                or_(
                    func.lower(p.c.user_id).like(needle),
                    func.lower(p.c.subdomain).like(needle),
                    func.lower(p.c.title).like(needle),
                    func.lower(u.c.email).like(needle),
                    func.lower(u.c.display_name).like(needle),
                )
            )
        stmt = stmt.limit(limit).offset(offset)
        async with self._engine.connect() as conn:
            rows = (await conn.execute(stmt)).mappings().all()
            return [(_to_preview(r), r["user_email"]) for r in rows]

    async def update_preview(
        self,
        *,
        preview_id: str,
        visibility: str | None = None,
        title: str | None = None,
        update_title: bool = False,
    ) -> PreviewRow | None:
        tbl = schema.previews
        values: dict[str, Any] = {}
        if visibility is not None:
            values["visibility"] = visibility
        if update_title:
            values["title"] = title
        async with self._engine.begin() as conn:
            if values:
                await conn.execute(update(tbl).where(tbl.c.id == preview_id).values(**values))
            row = (await conn.execute(select(tbl).where(tbl.c.id == preview_id))).mappings().first()
            return _to_preview(row) if row else None

    async def mark_preview_ticket_used(self, preview_id: str) -> bool:
        now = utc_now_iso()
        tbl = schema.previews
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.id == preview_id, tbl.c.ticket_used_at.is_(None), tbl.c.status == "active")
                .values(ticket_used_at=now)
            )
            return res.rowcount > 0

    async def close_preview(self, preview_id: str) -> bool:
        now = utc_now_iso()
        tbl = schema.previews
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.id == preview_id, tbl.c.status == "active")
                .values(status="closed", closed_at=now)
            )
            return res.rowcount > 0

    async def close_all_previews_for_user(self, user_id: str) -> int:
        now = utc_now_iso()
        tbl = schema.previews
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.user_id == user_id, tbl.c.status == "active")
                .values(status="closed", closed_at=now)
            )
            return int(res.rowcount or 0)

    async def close_all_previews_for_device(self, device_id: str) -> int:
        now = utc_now_iso()
        tbl = schema.previews
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.device_id == device_id, tbl.c.status == "active")
                .values(status="closed", closed_at=now)
            )
            return int(res.rowcount or 0)

    async def close_expired_previews(self, *, now_unix: int | None = None) -> int:
        now_ts = int(now_unix if now_unix is not None else time.time())
        now_iso = utc_now_iso()
        tbl = schema.previews
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.status == "active", tbl.c.expires_at <= now_ts)
                .values(status="closed", closed_at=now_iso)
            )
            return int(res.rowcount or 0)
