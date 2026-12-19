"""Cloud Drive policies, file metadata, quota usage, cleanup queries, and share links repository."""

from __future__ import annotations

import asyncio
import secrets
import time
from collections.abc import Sequence
from typing import Any

from sqlalchemy import and_, delete, func, insert, or_, select, update
from sqlalchemy.ext.asyncio import AsyncConnection

from aa_control.core.drive import drive_parent
from aa_control.core.errors import ForbiddenError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.drive_fs import (
    DriveFilesystemRepoMixin,
    _to_drive_file,
)
from aa_control.infra.db.repos.drive_fs import (
    _DriveNamespace as _DriveNamespace,
)
from aa_control.infra.db.repos.rows import (
    DriveFileRow,
    DrivePolicyRow,
    DriveShareLinkRow,
    DriveUsageSnapshot,
)


def _to_drive_policy(row: Any) -> DrivePolicyRow:
    return DrivePolicyRow(
        user_id=str(row["user_id"]),
        quota_bytes=int(row["quota_bytes"]) if row["quota_bytes"] is not None else None,
        max_file_bytes=int(row["max_file_bytes"]) if row["max_file_bytes"] is not None else None,
        default_ttl_seconds=int(row["default_ttl_seconds"]) if row["default_ttl_seconds"] is not None else None,
        max_ttl_seconds=int(row["max_ttl_seconds"]) if row["max_ttl_seconds"] is not None else None,
        updated_by=row["updated_by"],
        updated_at=str(row["updated_at"]),
    )


def _to_drive_share_link(row: Any) -> DriveShareLinkRow:
    return DriveShareLinkRow(
        id=str(row["id"]),
        file_id=str(row["file_id"]),
        user_id=str(row["user_id"]),
        code=str(row["code"]),
        expires_at=int(row["expires_at"]),
        download_count=int(row["download_count"]),
        last_downloaded_at=row["last_downloaded_at"],
        revoked_at=row["revoked_at"],
        created_at=str(row["created_at"]),
    )


async def _query_drive_usage(conn: AsyncConnection, user_id: str, now_ts: int) -> DriveUsageSnapshot:
    ready_row = (
        await conn.execute(
            select(
                func.coalesce(func.sum(schema.drive_files.c.size_bytes), 0),
                func.count(),
            ).where(
                schema.drive_files.c.user_id == user_id,
                schema.drive_files.c.status == "ready",
                schema.drive_files.c.expires_at > now_ts,
            )
        )
    ).one()
    pending_bytes = (
        await conn.execute(
            select(func.coalesce(func.sum(schema.drive_files.c.size_bytes), 0)).where(
                schema.drive_files.c.user_id == user_id,
                schema.drive_files.c.status == "pending",
                schema.drive_files.c.upload_expires_at > now_ts,
            )
        )
    ).scalar_one()
    return DriveUsageSnapshot(
        used_bytes=int(ready_row[0]),
        reserved_bytes=int(pending_bytes),
        file_count=int(ready_row[1]),
    )


class DriveRepoMixin(DriveFilesystemRepoMixin):
    """Persistence methods for Cloud Drive policies, files, share links, and filesystem operations."""

    # ------------------------------------------------------------------
    # Quota-limited cloud drive policies & file metadata (T517)
    # ------------------------------------------------------------------

    async def get_drive_policy(self, user_id: str) -> DrivePolicyRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.drive_user_policies).where(schema.drive_user_policies.c.user_id == user_id)
                )
            ).mappings().first()
            return _to_drive_policy(row) if row else None

    async def upsert_drive_policy(
        self,
        *,
        user_id: str,
        quota_bytes: int | None,
        max_file_bytes: int | None,
        default_ttl_seconds: int | None,
        max_ttl_seconds: int | None,
        updated_by: str | None,
    ) -> DrivePolicyRow:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            existing = (
                await conn.execute(
                    select(schema.drive_user_policies.c.user_id).where(schema.drive_user_policies.c.user_id == user_id)
                )
            ).scalar_one_or_none()
            values = {
                "quota_bytes": quota_bytes,
                "max_file_bytes": max_file_bytes,
                "default_ttl_seconds": default_ttl_seconds,
                "max_ttl_seconds": max_ttl_seconds,
                "updated_by": updated_by,
                "updated_at": now,
            }
            if existing is None:
                await conn.execute(insert(schema.drive_user_policies).values(user_id=user_id, **values))
            else:
                await conn.execute(
                    update(schema.drive_user_policies)
                    .where(schema.drive_user_policies.c.user_id == user_id)
                    .values(**values)
                )
            row = (
                await conn.execute(
                    select(schema.drive_user_policies).where(schema.drive_user_policies.c.user_id == user_id)
                )
            ).mappings().one()
            return _to_drive_policy(row)

    async def delete_drive_policy(self, user_id: str) -> bool:
        async with self._engine.begin() as conn:
            res = await conn.execute(
                delete(schema.drive_user_policies).where(schema.drive_user_policies.c.user_id == user_id)
            )
            return res.rowcount > 0

    def _get_non_pg_drive_lock(self) -> asyncio.Lock:
        lock: asyncio.Lock | None = getattr(self, "_non_pg_drive_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._non_pg_drive_lock = lock
        return lock

    async def get_drive_usage(self, user_id: str, *, now_ts: int) -> DriveUsageSnapshot:
        async with self._engine.connect() as conn:
            return await _query_drive_usage(conn, user_id, now_ts)

    async def create_drive_file(
        self,
        *,
        file_id: str,
        user_id: str,
        purpose: str,
        object_key: str,
        size_bytes: int,
        sha256: str,
        filename: str | None,
        mime_type: str | None,
        vfs_path: str | None,
        path: str,
        on_conflict: str,
        encryption_mode: str,
        encryption_nonce: str | None,
        encryption_key_version: int | None,
        encrypted_meta: str | None,
        source_device_id: str | None,
        ttl_seconds: int,
        upload_expires_at: int,
        expires_at: int,
        quota_bytes: int | None = None,
        now_ts: int | None = None,
    ) -> DriveFileRow:
        effective_now = now_ts if now_ts is not None else int(time.time())
        now = utc_now_iso()

        async def _reserve_and_insert() -> DriveFileRow:
            async with self._engine.begin() as conn:
                # Serialize per-account quota check + pending row insertion across workers on PostgreSQL
                # via the shared per-account transaction-scoped advisory lock (pg_advisory_xact_lock).
                await _DriveNamespace(conn, user_id, effective_now).lock()
                if quota_bytes is not None:
                    usage = await _query_drive_usage(conn, user_id, effective_now)
                    if (usage.used_bytes + usage.reserved_bytes + size_bytes) > quota_bytes:
                        raise ForbiddenError(
                            f"cloud drive quota exceeded ({quota_bytes} bytes allowed)",
                            code="drive_quota_exceeded",
                        )
                await conn.execute(
                    insert(schema.drive_files).values(
                        id=file_id,
                        user_id=user_id,
                        purpose=purpose,
                        status="pending",
                        object_key=object_key,
                        size_bytes=size_bytes,
                        sha256=sha256,
                        etag=None,
                        filename=filename,
                        mime_type=mime_type,
                        vfs_path=vfs_path,
                        path=path,
                        parent_path=drive_parent(path),
                        on_conflict=on_conflict,
                        encryption_mode=encryption_mode,
                        encryption_nonce=encryption_nonce,
                        encryption_key_version=encryption_key_version,
                        encrypted_meta=encrypted_meta,
                        source_device_id=source_device_id,
                        ttl_seconds=ttl_seconds,
                        upload_expires_at=upload_expires_at,
                        expires_at=expires_at,
                        created_at=now,
                        completed_at=None,
                        updated_at=now,
                    )
                )
                row = (
                    await conn.execute(select(schema.drive_files).where(schema.drive_files.c.id == file_id))
                ).mappings().one()
                return _to_drive_file(row)

        if self._engine.dialect.name == "postgresql":
            return await _reserve_and_insert()
        # Non-PostgreSQL fallback (in-memory SQLite unit tests): serialize check-then-insert per repo.
        async with self._get_non_pg_drive_lock():
            return await _reserve_and_insert()

    async def get_drive_file(self, file_id: str) -> DriveFileRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(schema.drive_files).where(schema.drive_files.c.id == file_id))
            ).mappings().first()
            return _to_drive_file(row) if row else None

    async def list_drive_files(
        self,
        user_id: str,
        *,
        now_ts: int,
        purpose: str | None = None,
        vfs_prefix: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[DriveFileRow]:
        stmt = select(schema.drive_files).where(
            schema.drive_files.c.user_id == user_id,
            schema.drive_files.c.status == "ready",
            schema.drive_files.c.expires_at > now_ts,
        )
        if purpose is not None:
            stmt = stmt.where(schema.drive_files.c.purpose == purpose)
        if vfs_prefix is not None:
            stmt = stmt.where(schema.drive_files.c.vfs_path.startswith(vfs_prefix))
        stmt = stmt.order_by(schema.drive_files.c.created_at.desc()).limit(limit).offset(offset)
        async with self._engine.connect() as conn:
            rows = (await conn.execute(stmt)).mappings().all()
            return [_to_drive_file(r) for r in rows]

    async def delete_drive_file(self, file_id: str) -> bool:
        async with self._engine.begin() as conn:
            res = await conn.execute(delete(schema.drive_files).where(schema.drive_files.c.id == file_id))
            return res.rowcount > 0

    async def mark_drive_files_deleted(self, file_ids: Sequence[str]) -> int:
        """Soft-delete files: they vanish from listings, paths and quota at once; the cleanup worker (or the caller,
        right away) removes their objects and then their rows."""
        tbl = schema.drive_files
        marked = 0
        ids = list(file_ids)
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            for start in range(0, len(ids), 500):
                res = await conn.execute(
                    update(tbl)
                    .where(tbl.c.id.in_(ids[start : start + 500]), tbl.c.status != "deleted")
                    .values(status="deleted", updated_at=now)
                )
                marked += res.rowcount
        return marked

    # ------------------------------------------------------------------
    # Cloud Drive short revocable public download links
    # ------------------------------------------------------------------

    async def create_drive_share_link(
        self,
        *,
        file_id: str,
        user_id: str,
        code: str,
        expires_at: int,
    ) -> DriveShareLinkRow:
        link_id = f"dsl_{secrets.token_hex(12)}"
        now = utc_now_iso()
        tbl = schema.drive_share_links
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(tbl).values(
                    id=link_id,
                    file_id=file_id,
                    user_id=user_id,
                    code=code,
                    expires_at=expires_at,
                    download_count=0,
                    last_downloaded_at=None,
                    revoked_at=None,
                    created_at=now,
                )
            )
        return DriveShareLinkRow(
            id=link_id,
            file_id=file_id,
            user_id=user_id,
            code=code,
            expires_at=expires_at,
            download_count=0,
            last_downloaded_at=None,
            revoked_at=None,
            created_at=now,
        )

    async def list_active_drive_share_links(
        self,
        *,
        user_id: str,
        file_id: str,
        now_ts: int,
    ) -> list[DriveShareLinkRow]:
        tbl = schema.drive_share_links
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(tbl)
                    .where(
                        tbl.c.user_id == user_id,
                        tbl.c.file_id == file_id,
                        tbl.c.revoked_at.is_(None),
                        tbl.c.expires_at > now_ts,
                    )
                    .order_by(tbl.c.created_at.desc())
                )
            ).mappings().all()
            return [_to_drive_share_link(r) for r in rows]

    async def get_drive_share_link_by_code(self, code: str) -> DriveShareLinkRow | None:
        tbl = schema.drive_share_links
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(tbl).where(tbl.c.code == code))).mappings().first()
            return _to_drive_share_link(row) if row is not None else None

    async def record_drive_share_link_download(self, link_id: str) -> None:
        tbl = schema.drive_share_links
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                update(tbl)
                .where(tbl.c.id == link_id)
                .values(download_count=tbl.c.download_count + 1, last_downloaded_at=now)
            )

    async def revoke_drive_share_link(
        self,
        *,
        link_id: str,
        file_id: str,
        user_id: str,
    ) -> bool:
        tbl = schema.drive_share_links
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(
                    tbl.c.id == link_id,
                    tbl.c.file_id == file_id,
                    tbl.c.user_id == user_id,
                    tbl.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            return int(res.rowcount or 0) > 0

    async def list_expired_drive_files(self, *, now_ts: int, limit: int = 100) -> list[DriveFileRow]:
        """Rows the cleanup worker removes: soft-deleted files, expired files and abandoned upload reservations."""
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.drive_files)
                    .where(
                        or_(
                            schema.drive_files.c.status == "deleted",
                            and_(
                                schema.drive_files.c.status == "ready",
                                schema.drive_files.c.expires_at <= now_ts,
                            ),
                            and_(
                                schema.drive_files.c.status == "pending",
                                schema.drive_files.c.upload_expires_at <= now_ts,
                            ),
                        )
                    )
                    .order_by(schema.drive_files.c.expires_at.asc())
                    .limit(limit)
                )
            ).mappings().all()
            return [_to_drive_file(r) for r in rows]

    async def list_account_dek_drive_files(self, user_id: str) -> list[DriveFileRow]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.drive_files).where(
                        schema.drive_files.c.user_id == user_id,
                        schema.drive_files.c.encryption_mode == "account_dek",
                        schema.drive_files.c.status != "deleted",
                    )
                )
            ).mappings().all()
            return [_to_drive_file(r) for r in rows]
