"""Cloud Drive transactional filesystem namespace: folders, paths, moves, and recursive deletes."""

from __future__ import annotations

import asyncio
import hashlib
import secrets
from collections.abc import AsyncIterator, Callable, Sequence
from contextlib import asynccontextmanager
from typing import Any

from sqlalchemy import and_, bindparam, delete, func, or_, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection

from aa_control.core.drive import (
    dedupe_drive_name,
    drive_ancestors,
    drive_basename,
    drive_parent,
    join_drive_path,
)
from aa_control.core.errors import ConflictError
from aa_control.core.utc import utc_now, utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import (
    DriveFileRow,
    DriveFolderDeletion,
    DriveFolderMove,
    DriveFolderRow,
    DrivePathProbe,
    DrivePlacement,
    RepositoryBase,
    _insert_ignoring_conflicts,
)

# ---------------------------------------------------------------------------
# Drive filesystem bookkeeping shared by the path-changing repository methods
# ---------------------------------------------------------------------------

_DRIVE_ACTIVE_STATUSES = ("pending", "ready")


def _drive_lock_key(user_id: str) -> int:
    digest = hashlib.blake2b(f"aa-drive-namespace:{user_id}".encode(), digest_size=8).digest()
    return int.from_bytes(digest, "big", signed=True)


def _wall_clock_now() -> int:
    return int(utc_now().timestamp())


def _path_within(column: Any, path: str) -> Any:
    """``column`` is ``path`` or lies below it. Uses substr rather than LIKE: paths may hold % and _, and SQLite's
    LIKE ignores ASCII case."""
    below = path + "/"
    return or_(column == path, func.substr(column, 1, len(below)) == below)


def _path_below(column: Any, path: str) -> Any:
    below = path + "/"
    return func.substr(column, 1, len(below)) == below


def _drive_conflict(path: str, kind: str) -> ConflictError:
    return ConflictError(f"a {kind} already exists at {path}", code="drive_path_conflict")


def _to_drive_file(row: Any) -> DriveFileRow:
    return DriveFileRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        purpose=str(row["purpose"]),
        status=str(row["status"]),
        object_key=str(row["object_key"]),
        size_bytes=int(row["size_bytes"]),
        sha256=str(row["sha256"]),
        etag=row["etag"],
        filename=row["filename"],
        mime_type=row["mime_type"],
        vfs_path=row["vfs_path"],
        path=str(row["path"]),
        parent_path=str(row["parent_path"]),
        on_conflict=row["on_conflict"],
        encryption_mode=str(row["encryption_mode"]),
        encryption_nonce=row["encryption_nonce"],
        encryption_key_version=(
            int(row["encryption_key_version"]) if row["encryption_key_version"] is not None else None
        ),
        encrypted_meta=row["encrypted_meta"],
        source_device_id=row["source_device_id"],
        ttl_seconds=int(row["ttl_seconds"]),
        upload_expires_at=int(row["upload_expires_at"]),
        expires_at=int(row["expires_at"]),
        created_at=str(row["created_at"]),
        completed_at=row["completed_at"],
        updated_at=str(row["updated_at"]),
    )


def _to_drive_folder(row: Any) -> DriveFolderRow:
    return DriveFolderRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        path=str(row["path"]),
        parent_path=str(row["parent_path"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


class _DriveNamespace:
    """Path checks and changes for one account inside one transaction.

    On PostgreSQL every path-changing transaction first takes a per-account advisory lock, so the check-then-write
    steps below cannot interleave (files and folders live in two tables, which no unique index spans). The
    partial unique index on ready files' paths stays as the last line of defence.
    """

    def __init__(self, conn: AsyncConnection, user_id: str, now_ts: int) -> None:
        self._conn = conn
        self._user_id = user_id
        self._now_ts = now_ts
        self.now_iso = utc_now_iso()

    async def lock(self) -> None:
        if self._conn.dialect.name == "postgresql":
            await self._conn.execute(
                text("SELECT pg_advisory_xact_lock(:key)"),
                {"key": _drive_lock_key(self._user_id)},
            )

    async def file(self, file_id: str) -> DriveFileRow | None:
        tbl = schema.drive_files
        row = (await self._conn.execute(select(tbl).where(tbl.c.id == file_id))).mappings().first()
        return _to_drive_file(row) if row else None

    async def folder(self, path: str) -> DriveFolderRow | None:
        tbl = schema.drive_folders
        row = (
            await self._conn.execute(select(tbl).where(tbl.c.user_id == self._user_id, tbl.c.path == path))
        ).mappings().first()
        return _to_drive_folder(row) if row else None

    async def folder_by_id(self, folder_id: str) -> DriveFolderRow | None:
        tbl = schema.drive_folders
        row = (await self._conn.execute(select(tbl).where(tbl.c.id == folder_id))).mappings().first()
        if row is None or str(row["user_id"]) != self._user_id:
            return None
        return _to_drive_folder(row)

    async def live_file(self, path: str, *, exclude_id: str | None = None) -> DriveFileRow | None:
        tbl = schema.drive_files
        stmt = select(tbl).where(
            tbl.c.user_id == self._user_id,
            tbl.c.path == path,
            tbl.c.status == "ready",
            tbl.c.expires_at > self._now_ts,
        )
        if exclude_id is not None:
            stmt = stmt.where(tbl.c.id != exclude_id)
        row = (await self._conn.execute(stmt.limit(1))).mappings().first()
        return _to_drive_file(row) if row else None

    async def evict_expired(self, path: str, *, subtree: bool = False) -> None:
        """Expired files keep their row until the cleanup worker removes them; any at ``path`` (and below it with
        ``subtree``) give the path up now and wait for cleanup as deleted rows."""
        tbl = schema.drive_files
        where_path = _path_within(tbl.c.path, path) if subtree else tbl.c.path == path
        await self._conn.execute(
            update(tbl)
            .where(
                tbl.c.user_id == self._user_id,
                where_path,
                tbl.c.status == "ready",
                tbl.c.expires_at <= self._now_ts,
            )
            .values(status="deleted", updated_at=self.now_iso)
        )

    async def insert_folder(self, path: str) -> DriveFolderRow:
        tbl = schema.drive_folders
        await self._conn.execute(
            _insert_ignoring_conflicts(
                self._conn,
                tbl,
                {
                    "id": f"dfd_{secrets.token_hex(12)}",
                    "user_id": self._user_id,
                    "path": path,
                    "parent_path": drive_parent(path),
                    "created_at": self.now_iso,
                    "updated_at": self.now_iso,
                },
            )
        )
        row = await self.folder(path)
        assert row is not None
        return row

    async def ensure_folders(self, path: str) -> None:
        """Create every missing folder above ``path`` (mkdir -p); a file standing in the way is a conflict."""
        for ancestor in drive_ancestors(path):
            if await self.folder(ancestor) is not None:
                continue
            await self.evict_expired(ancestor)
            if await self.live_file(ancestor) is not None:
                raise ConflictError(
                    f"{ancestor} is a file, so nothing can be placed inside it",
                    code="drive_parent_is_file",
                )
            await self.insert_folder(ancestor)

    async def taken_names(self, parent: str) -> set[str]:
        folders = schema.drive_folders
        files = schema.drive_files
        folder_paths = (
            await self._conn.execute(
                select(folders.c.path).where(folders.c.user_id == self._user_id, folders.c.parent_path == parent)
            )
        ).scalars().all()
        file_paths = (
            await self._conn.execute(
                select(files.c.path).where(
                    files.c.user_id == self._user_id,
                    files.c.parent_path == parent,
                    files.c.status == "ready",
                    files.c.expires_at > self._now_ts,
                )
            )
        ).scalars().all()
        return {drive_basename(str(p)) for p in (*folder_paths, *file_paths)}

    async def mark_deleted(self, file_ids: Sequence[str]) -> None:
        if not file_ids:
            return
        tbl = schema.drive_files
        await self._conn.execute(
            update(tbl)
            .where(tbl.c.id.in_(list(file_ids)), tbl.c.status != "deleted")
            .values(status="deleted", updated_at=self.now_iso)
        )

    async def claim(self, path: str, policy: str) -> tuple[str, list[DriveFileRow]]:
        """Free ``path`` for a file according to ``policy``; returns the path to use and the files it replaced.

        rename: a taken path becomes the first free ``name (n)`` in the same folder; fail: a taken path raises
        409 drive_path_conflict; replace: a file standing there is soft-deleted (a folder never is).
        """
        await self.ensure_folders(path)
        await self.evict_expired(path)
        folder = await self.folder(path)
        occupant = await self.live_file(path)
        if folder is None and occupant is None:
            return path, []
        if policy == "replace" and folder is None and occupant is not None:
            await self.mark_deleted([occupant.id])
            return path, [occupant]
        if policy == "rename":
            parent = drive_parent(path)
            renamed = join_drive_path(parent, dedupe_drive_name(drive_basename(path), await self.taken_names(parent)))
            await self.evict_expired(renamed)
            return renamed, []
        raise _drive_conflict(path, "folder" if folder is not None else "file")


class DriveFilesystemRepoMixin(RepositoryBase):
    """Persistence methods for Drive folders, path lookups, atomic placements, moves, and recursive deletes."""

    def _get_non_pg_drive_lock(self) -> asyncio.Lock:
        lock: asyncio.Lock | None = getattr(self, "_non_pg_drive_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._non_pg_drive_lock = lock
        return lock

    @asynccontextmanager
    async def _drive_account_tx(self, user_id: str) -> AsyncIterator[AsyncConnection]:
        """Serialize account-scoped drive mutations inside one DB transaction.

        PostgreSQL uses a per-account transaction-scoped advisory lock (``pg_advisory_xact_lock``);
        non-PostgreSQL engines (in-memory SQLite unit tests) fall back to a repo-scoped ``asyncio.Lock``.
        """
        if self._engine.dialect.name == "postgresql":
            async with self._engine.begin() as conn:
                await conn.execute(
                    text("SELECT pg_advisory_xact_lock(:key)"),
                    {"key": _drive_lock_key(user_id)},
                )
                yield conn
        else:
            async with self._get_non_pg_drive_lock():
                async with self._engine.begin() as conn:
                    yield conn

    async def get_drive_folder(self, folder_id: str) -> DriveFolderRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(schema.drive_folders).where(schema.drive_folders.c.id == folder_id))
            ).mappings().first()
            return _to_drive_folder(row) if row else None

    async def get_drive_folder_by_path(self, user_id: str, path: str) -> DriveFolderRow | None:
        async with self._engine.connect() as conn:
            return await _DriveNamespace(conn, user_id, 0).folder(path)

    async def get_live_drive_file_by_path(self, user_id: str, path: str, *, now_ts: int) -> DriveFileRow | None:
        async with self._engine.connect() as conn:
            return await _DriveNamespace(conn, user_id, now_ts).live_file(path)

    async def probe_drive_path(self, user_id: str, path: str, *, now_ts: int) -> DrivePathProbe:
        async with self._engine.connect() as conn:
            ns = _DriveNamespace(conn, user_id, now_ts)
            for ancestor in drive_ancestors(path):
                if await ns.folder(ancestor) is None and await ns.live_file(ancestor) is not None:
                    return DrivePathProbe(kind=None, blocking_file=ancestor)
            if await ns.folder(path) is not None:
                return DrivePathProbe(kind="folder", blocking_file=None)
            if await ns.live_file(path) is not None:
                return DrivePathProbe(kind="file", blocking_file=None)
            return DrivePathProbe(kind=None, blocking_file=None)

    async def list_drive_children(
        self,
        user_id: str,
        *,
        parent_path: str,
        now_ts: int,
        limit: int,
        offset: int,
    ) -> tuple[list[DriveFolderRow], list[DriveFileRow], int]:
        """Direct subfolders (all) and live files (paged) of one folder, ordered by path."""
        folders = schema.drive_folders
        files = schema.drive_files
        live = and_(
            files.c.user_id == user_id,
            files.c.parent_path == parent_path,
            files.c.status == "ready",
            files.c.expires_at > now_ts,
        )
        async with self._engine.connect() as conn:
            folder_rows = (
                await conn.execute(
                    select(folders)
                    .where(folders.c.user_id == user_id, folders.c.parent_path == parent_path)
                    .order_by(folders.c.path)
                )
            ).mappings().all()
            file_rows = (
                await conn.execute(select(files).where(live).order_by(files.c.path).limit(limit).offset(offset))
            ).mappings().all()
            total = (await conn.execute(select(func.count()).select_from(files).where(live))).scalar_one()
            return (
                [_to_drive_folder(r) for r in folder_rows],
                [_to_drive_file(r) for r in file_rows],
                int(total),
            )

    async def create_drive_folder(
        self,
        *,
        user_id: str,
        path: str,
        exist_ok: bool,
        now_ts: int | None = None,
        clock: Callable[[], int] | None = None,
    ) -> tuple[DriveFolderRow, bool]:
        """mkdir -p ``path``; returns the folder and whether it was created."""
        try:
            async with self._drive_account_tx(user_id) as conn:
                current_now = clock() if clock is not None else (now_ts if now_ts is not None else _wall_clock_now())
                ns = _DriveNamespace(conn, user_id, current_now)
                existing = await ns.folder(path)
                if existing is not None:
                    if exist_ok:
                        return existing, False
                    raise _drive_conflict(path, "folder")
                await ns.ensure_folders(path)
                await ns.evict_expired(path)
                if await ns.live_file(path) is not None:
                    raise _drive_conflict(path, "file")
                return await ns.insert_folder(path), True
        except IntegrityError as exc:
            raise ConflictError(f"{path} changed while creating it; try again", code="drive_path_conflict") from exc

    async def place_drive_file(
        self,
        *,
        file_id: str,
        user_id: str,
        on_conflict: str,
        fallback_path: str | None,
        etag: str | None,
        rename_filename: bool,
        supersede_vfs_path: str | None,
        now_ts: int | None = None,
        expires_at: int | None = None,
        clock: Callable[[], int] | None = None,
    ) -> DrivePlacement | None:
        """Turn a pending upload into a ready file at its freshly re-read DB ``row.path`` (settled by ``on_conflict``).

        Re-reads both the row and wall clock inside the per-account lock so concurrent folder renames and upload
        reservation expiry cannot race with placement:
        - Conflict resolution, fallback, and returned path always use the fresh ``row.path`` from the DB.
        - Expired pending reservations (``upload_expires_at <= now``) are atomically transitioned to
          ``status = 'deleted'`` inside the transaction and reported with ``expired=True`` so quota cannot be
          overcommitted.
        - Already-ready rows return idempotently (with ``already_ready=True``).
        - Missing or already soft-deleted rows return ``None``.
        """
        tbl = schema.drive_files
        for attempt in range(3):
            current_path = file_id
            try:
                async with self._drive_account_tx(user_id) as conn:
                    current_now = (
                        clock() if clock is not None else (now_ts if now_ts is not None else _wall_clock_now())
                    )
                    ns = _DriveNamespace(conn, user_id, current_now)
                    row = await ns.file(file_id)
                    if row is None or row.user_id != user_id:
                        return None
                    if row.status == "ready":
                        if row.expires_at <= current_now:
                            return DrivePlacement(file=row, superseded=[], already_ready=True, expired=True)
                        return DrivePlacement(file=row, superseded=[], already_ready=True)
                    if row.status != "pending":
                        return None
                    if row.upload_expires_at <= current_now:
                        await ns.mark_deleted([row.id])
                        deleted_row = await ns.file(file_id)
                        return DrivePlacement(file=deleted_row or row, superseded=[], expired=True)

                    current_path = row.path
                    try:
                        final_path, replaced = await ns.claim(current_path, on_conflict)
                    except ConflictError:
                        if fallback_path is None or fallback_path == current_path:
                            raise
                        final_path, replaced = await ns.claim(fallback_path, "rename")
                    superseded = {old.id: old for old in replaced}
                    if supersede_vfs_path is not None:
                        older = (
                            await conn.execute(
                                select(tbl).where(
                                    tbl.c.user_id == user_id,
                                    tbl.c.purpose == "assistant_vfs",
                                    tbl.c.vfs_path == supersede_vfs_path,
                                    tbl.c.status == "ready",
                                    tbl.c.id != file_id,
                                )
                            )
                        ).mappings().all()
                        for item in older:
                            superseded.setdefault(str(item["id"]), _to_drive_file(item))
                        await ns.mark_deleted(list(superseded))
                    effective_expires_at = expires_at if expires_at is not None else (current_now + row.ttl_seconds)
                    values: dict[str, Any] = {
                        "status": "ready",
                        "path": final_path,
                        "parent_path": drive_parent(final_path),
                        "etag": etag,
                        "expires_at": effective_expires_at,
                        "completed_at": ns.now_iso,
                        "updated_at": ns.now_iso,
                    }
                    if rename_filename:
                        values["filename"] = drive_basename(final_path)
                    res = await conn.execute(
                        update(tbl)
                        .where(tbl.c.id == file_id, tbl.c.status == "pending")
                        .values(**values)
                    )
                    if res.rowcount != 1:
                        raise ConflictError(
                            f"{current_path} changed while placing the file; try again",
                            code="drive_path_conflict",
                        )
                    placed = await ns.file(file_id)
                    assert placed is not None
                    return DrivePlacement(file=placed, superseded=list(superseded.values()))
            except IntegrityError as exc:
                if attempt == 2:
                    raise ConflictError(
                        f"{current_path} changed while placing the file; try again",
                        code="drive_path_conflict",
                    ) from exc
        return None

    async def move_drive_file(
        self,
        *,
        file_id: str,
        user_id: str,
        new_path: str,
        rename_filename: bool,
        now_ts: int | None = None,
        clock: Callable[[], int] | None = None,
    ) -> DriveFileRow | None:
        """Rename/move one ready file; a taken target is 409 drive_path_conflict. None when the file is gone."""
        tbl = schema.drive_files
        try:
            async with self._drive_account_tx(user_id) as conn:
                current_now = clock() if clock is not None else (now_ts if now_ts is not None else _wall_clock_now())
                ns = _DriveNamespace(conn, user_id, current_now)
                row = await ns.file(file_id)
                if row is None or row.user_id != user_id or row.status != "ready" or row.expires_at <= current_now:
                    return None
                if row.path == new_path:
                    return row
                await ns.ensure_folders(new_path)
                await ns.evict_expired(new_path)
                if await ns.folder(new_path) is not None:
                    raise _drive_conflict(new_path, "folder")
                if await ns.live_file(new_path, exclude_id=file_id) is not None:
                    raise _drive_conflict(new_path, "file")
                values: dict[str, Any] = {
                    "path": new_path,
                    "parent_path": drive_parent(new_path),
                    "updated_at": ns.now_iso,
                }
                if rename_filename:
                    values["filename"] = drive_basename(new_path)
                await conn.execute(update(tbl).where(tbl.c.id == file_id).values(**values))
                return await ns.file(file_id)
        except IntegrityError as exc:
            raise ConflictError(f"{new_path} changed while moving; try again", code="drive_path_conflict") from exc

    async def move_drive_folder(
        self,
        *,
        folder_id: str,
        user_id: str,
        new_path: str,
        now_ts: int | None = None,
        clock: Callable[[], int] | None = None,
    ) -> DriveFolderMove | None:
        """Rename/move a folder with its whole subtree (subfolders, files and pending uploads into it)."""
        folders = schema.drive_folders
        files = schema.drive_files
        try:
            async with self._drive_account_tx(user_id) as conn:
                current_now = clock() if clock is not None else (now_ts if now_ts is not None else _wall_clock_now())
                ns = _DriveNamespace(conn, user_id, current_now)
                folder = await ns.folder_by_id(folder_id)
                if folder is None:
                    return None
                old_path = folder.path
                if new_path == old_path:
                    return DriveFolderMove(folder=folder, moved_folders=0, moved_files=0)
                await ns.ensure_folders(new_path)
                await ns.evict_expired(new_path, subtree=True)
                if await ns.folder(new_path) is not None:
                    raise _drive_conflict(new_path, "folder")
                if await ns.live_file(new_path) is not None:
                    raise _drive_conflict(new_path, "file")
                leftovers = (
                    await conn.execute(
                        select(func.count())
                        .select_from(files)
                        .where(
                            files.c.user_id == user_id,
                            files.c.status == "ready",
                            _path_below(files.c.path, new_path),
                        )
                    )
                ).scalar_one()
                if leftovers:
                    raise ConflictError(
                        f"{new_path} still holds files; pick another name",
                        code="drive_path_conflict",
                    )

                subtree_folders = (
                    await conn.execute(
                        select(folders.c.id, folders.c.path).where(
                            folders.c.user_id == user_id,
                            _path_within(folders.c.path, old_path),
                        )
                    )
                ).all()
                subtree_files = (
                    await conn.execute(
                        select(files.c.id, files.c.path).where(
                            files.c.user_id == user_id,
                            files.c.status.in_(_DRIVE_ACTIVE_STATUSES),
                            _path_below(files.c.path, old_path),
                        )
                    )
                ).all()

                def moved(path: str) -> str:
                    return new_path + str(path)[len(old_path) :]

                folder_updates = [
                    {"b_id": fid, "b_path": moved(fpath), "b_parent": drive_parent(moved(fpath))}
                    for fid, fpath in subtree_folders
                ]
                file_updates = [
                    {"b_id": fid, "b_path": moved(fpath), "b_parent": drive_parent(moved(fpath))}
                    for fid, fpath in subtree_files
                ]
                if folder_updates:
                    await conn.execute(
                        update(folders)
                        .where(folders.c.id == bindparam("b_id"))
                        .values(path=bindparam("b_path"), parent_path=bindparam("b_parent"), updated_at=ns.now_iso),
                        folder_updates,
                    )
                if file_updates:
                    await conn.execute(
                        update(files)
                        .where(files.c.id == bindparam("b_id"))
                        .values(path=bindparam("b_path"), parent_path=bindparam("b_parent"), updated_at=ns.now_iso),
                        file_updates,
                    )
                updated = await ns.folder_by_id(folder_id)
                assert updated is not None
                return DriveFolderMove(
                    folder=updated,
                    moved_folders=len(folder_updates),
                    moved_files=len(file_updates),
                )
        except IntegrityError as exc:
            raise ConflictError(f"{new_path} changed while moving; try again", code="drive_path_conflict") from exc

    async def soft_delete_drive_folder(
        self,
        *,
        folder_id: str,
        user_id: str,
        now_ts: int | None = None,
        clock: Callable[[], int] | None = None,
    ) -> DriveFolderDeletion | None:
        """Delete a folder recursively: its folder rows go, every file (and pending upload) below it is soft-deleted."""
        folders = schema.drive_folders
        files = schema.drive_files
        async with self._drive_account_tx(user_id) as conn:
            current_now = clock() if clock is not None else (now_ts if now_ts is not None else _wall_clock_now())
            ns = _DriveNamespace(conn, user_id, current_now)
            folder = await ns.folder_by_id(folder_id)
            if folder is None:
                return None
            below = and_(
                files.c.user_id == user_id,
                files.c.status.in_(_DRIVE_ACTIVE_STATUSES),
                _path_below(files.c.path, folder.path),
            )
            doomed = (await conn.execute(select(files).where(below))).mappings().all()
            await conn.execute(update(files).where(below).values(status="deleted", updated_at=ns.now_iso))
            removed = await conn.execute(
                delete(folders).where(folders.c.user_id == user_id, _path_within(folders.c.path, folder.path))
            )
            return DriveFolderDeletion(
                deleted_folders=int(removed.rowcount),
                deleted_files=[_to_drive_file(r) for r in doomed],
            )
