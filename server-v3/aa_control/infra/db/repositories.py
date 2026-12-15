from __future__ import annotations

import hashlib
import json
import secrets
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import Table, and_, bindparam, delete, func, insert, or_, select, text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from aa_control.core.drive import (
    dedupe_drive_name,
    drive_ancestors,
    drive_basename,
    drive_parent,
    join_drive_path,
)
from aa_control.core.entitlements import EntitlementMap, sanitize_entitlements
from aa_control.core.errors import ConflictError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema


@dataclass(frozen=True)
class UserRow:
    id: str
    password_hash: str
    role: str
    disabled: bool
    email: str | None
    display_name: str
    created_at: str
    updated_at: str
    avatar: str | None = None
    plan: str | None = None
    entitlements: EntitlementMap | None = None
    entitlements_synced_at: str | None = None


@dataclass(frozen=True)
class DeviceRow:
    id: str
    user_id: str
    name: str
    platform: str
    connector_version: str
    mode_hint: str
    e2e_public_key_hint: str | None
    created_at: str
    last_seen_at: str
    color: str | None = None


@dataclass(frozen=True)
class DeviceShareRow:
    id: str
    device_id: str
    owner_user_id: str
    guest_user_id: str
    role: str
    status: str
    created_at: str
    revoked_at: str | None = None
    revoked_by: str | None = None
    device_revoked_at: str | None = None


@dataclass(frozen=True)
class DeviceShareMemberRow:
    share: DeviceShareRow
    guest_email: str | None
    guest_display_name: str
    guest_avatar: str | None


@dataclass(frozen=True)
class SharedDeviceRow:
    device: DeviceRow
    share: DeviceShareRow
    owner_display_name: str


@dataclass(frozen=True)
class DeviceShareInviteRow:
    id: str
    device_id: str
    owner_user_id: str
    token_hash: str
    invitee_email: str | None
    role: str
    max_uses: int
    use_count: int
    expires_at: int
    revoked_at: str | None
    created_at: str


@dataclass(frozen=True)
class ClientRow:
    id: str
    user_id: str
    platform: str
    label: str
    push_token: str | None
    created_at: str
    last_seen_at: str


@dataclass(frozen=True)
class RefreshTokenRow:
    id: str
    user_id: str
    client_id: str
    access_level: str
    token_hash: str
    expires_at: int
    revoked_at: str | None
    created_at: str


@dataclass(frozen=True)
class PreviewRow:
    id: str
    user_id: str
    device_id: str
    subdomain: str
    local_host: str
    local_port: int
    visibility: str
    title: str | None
    ticket_hash: str
    ticket_used_at: str | None
    status: str
    created_at: str
    expires_at: int
    closed_at: str | None


@dataclass(frozen=True)
class PreviewPolicyRow:
    user_id: str
    allow_private: bool | None
    allow_public: bool | None
    max_active: int | None
    max_ttl_minutes: int | None
    updated_by: str | None
    updated_at: str


@dataclass(frozen=True)
class McpClientRow:
    client_id: str
    client_name: str
    redirect_uris: list[str]
    client_secret_hash: str | None
    created_at: str


@dataclass(frozen=True)
class McpAuthCodeRow:
    code_hash: str
    client_id: str
    user_id: str
    redirect_uri: str
    code_challenge: str
    scopes: list[str]
    device_ids: list[str]
    expires_at: int
    consumed_at: str | None
    created_at: str


@dataclass(frozen=True)
class McpGrantRow:
    id: str
    user_id: str
    client_id: str
    client_name: str
    scopes: list[str]
    device_ids: list[str]
    access_token_hash: str
    expires_at: int
    revoked_at: str | None
    created_at: str


@dataclass(frozen=True)
class DrivePolicyRow:
    user_id: str
    quota_bytes: int | None
    max_file_bytes: int | None
    default_ttl_seconds: int | None
    max_ttl_seconds: int | None
    updated_by: str | None
    updated_at: str


@dataclass(frozen=True)
class DriveFileRow:
    id: str
    user_id: str
    purpose: str
    status: str
    object_key: str
    size_bytes: int
    sha256: str
    etag: str | None
    filename: str | None
    mime_type: str | None
    vfs_path: str | None
    path: str
    parent_path: str
    on_conflict: str | None
    encryption_mode: str
    encryption_nonce: str | None
    encryption_key_version: int | None
    encrypted_meta: str | None
    source_device_id: str | None
    ttl_seconds: int
    upload_expires_at: int
    expires_at: int
    created_at: str
    completed_at: str | None
    updated_at: str


@dataclass(frozen=True)
class DriveFolderRow:
    id: str
    user_id: str
    path: str
    parent_path: str
    created_at: str
    updated_at: str


@dataclass(frozen=True)
class DriveShareLinkRow:
    id: str
    file_id: str
    user_id: str
    code: str
    expires_at: int
    download_count: int
    last_downloaded_at: str | None
    revoked_at: str | None
    created_at: str


@dataclass(frozen=True)
class DrivePathProbe:
    """What stands at a drive path right now (expired files do not count)."""

    kind: str | None  # "file" | "folder" | None
    blocking_file: str | None  # an ancestor that is a file, so nothing can be placed at the path


@dataclass(frozen=True)
class DrivePlacement:
    file: DriveFileRow
    superseded: list[DriveFileRow]  # soft-deleted older versions whose objects should be removed


@dataclass(frozen=True)
class DriveFolderMove:
    folder: DriveFolderRow
    moved_folders: int
    moved_files: int


@dataclass(frozen=True)
class DriveFolderDeletion:
    deleted_folders: int
    deleted_files: list[DriveFileRow]  # now soft-deleted; their objects still need removing


@dataclass(frozen=True)
class DriveUsageSnapshot:
    used_bytes: int
    reserved_bytes: int
    file_count: int


@dataclass(frozen=True)
class AssistantConversationMetaRow:
    user_id: str
    conversation_id: str
    encrypted: bool
    title: str | None
    updated_at: int
    content_hash: str
    device: str
    size_bytes: int
    key_version: int | None
    dek_epoch: int | None
    encrypted_meta: str | None
    meta_nonce: str | None
    server_updated_at: str


@dataclass(frozen=True)
class AssistantConversationRow(AssistantConversationMetaRow):
    messages_json: str | None
    settings_json: str | None
    nonce: str | None
    ciphertext: str | None


@dataclass(frozen=True)
class AssistantKeyEnvelopeRow:
    user_id: str
    kdf: str
    kdf_params: dict[str, Any]
    salt: str
    wrap_alg: str
    wrap_nonce: str | None
    wrapped_dek: str
    key_version: int
    dek_epoch: int
    created_at: str
    updated_at: str


@dataclass(frozen=True)
class AssistantTokensConnectionRow:
    user_id: str
    key_enc: str
    key_hash: str
    key_prefix: str
    refresh_enc: str | None
    refreshed_at: int
    created_at: str
    updated_at: str
    tokens_url: str | None = None
    model_overrides_json: str | None = None


@dataclass(frozen=True)
class UserModelProviderRow:
    user_id: str
    provider_id: str
    encrypted: bool
    deleted: bool
    updated_at: int
    content_hash: str
    device: str
    name: str | None
    base_url: str | None
    api_format: str | None
    api_key_enc: str | None
    model: str | None
    models_json: str | None
    key_version: int | None
    dek_epoch: int | None
    nonce: str | None
    ciphertext: str | None
    server_updated_at: str
    schema_version: int = 1
    model_mode: str | None = None
    endpoints_json: str | None = None
    models_meta_json: str | None = None
    models_fetched_at: int | None = None


# ---------------------------------------------------------------------------
# Drive filesystem bookkeeping shared by the path-changing repository methods
# ---------------------------------------------------------------------------

_DRIVE_ACTIVE_STATUSES = ("pending", "ready")


def _drive_lock_key(user_id: str) -> int:
    digest = hashlib.blake2b(f"aa-drive-namespace:{user_id}".encode(), digest_size=8).digest()
    return int.from_bytes(digest, "big", signed=True)


def _path_within(column: Any, path: str) -> Any:
    """``column`` is ``path`` or lies below it. Uses substr rather than LIKE: paths may hold % and _, and SQLite's
    LIKE ignores ASCII case."""
    below = path + "/"
    return or_(column == path, func.substr(column, 1, len(below)) == below)


def _path_below(column: Any, path: str) -> Any:
    below = path + "/"
    return func.substr(column, 1, len(below)) == below


def _insert_ignoring_conflicts(conn: AsyncConnection, table: Table, values: dict[str, Any]) -> Any:
    if conn.dialect.name == "postgresql":
        return pg_insert(table).values(**values).on_conflict_do_nothing()
    if conn.dialect.name == "sqlite":
        return sqlite_insert(table).values(**values).on_conflict_do_nothing()
    return insert(table).values(**values)


def _drive_conflict(path: str, kind: str) -> ConflictError:
    return ConflictError(f"a {kind} already exists at {path}", code="drive_path_conflict")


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


class ControlRepository:
    """Async PostgreSQL repository for the AA v3 lightweight control plane."""

    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine

    # ------------------------------------------------------------------
    # Users & OAuth accounts
    # ------------------------------------------------------------------

    async def count_users(self) -> int:
        async with self._engine.connect() as conn:
            res = await conn.execute(select(func.count()).select_from(schema.users))
            return int(res.scalar_one())

    async def get_user_by_id(self, user_id: str) -> UserRow | None:
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(schema.users).where(schema.users.c.id == user_id))).mappings().first()
            return _to_user(row) if row else None

    async def get_user_by_email(self, email: str) -> UserRow | None:
        normalized = email.strip().lower()
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(schema.users).where(func.lower(schema.users.c.email) == normalized))
            ).mappings().first()
            return _to_user(row) if row else None

    async def create_user(
        self,
        *,
        email: str | None,
        password_hash: str,
        display_name: str,
        role: str = "member",
    ) -> UserRow:
        now = utc_now_iso()
        user_id = f"usr_{secrets.token_hex(12)}"
        normalized_email = email.strip().lower() if email else None
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.users).values(
                    id=user_id,
                    password_hash=password_hash,
                    role=role,
                    disabled=0,
                    email=normalized_email,
                    email_verified_at=None,
                    display_name=display_name or (normalized_email.split("@")[0] if normalized_email else user_id),
                    avatar=None,
                    created_at=now,
                    updated_at=now,
                )
            )
        return UserRow(
            id=user_id,
            password_hash=password_hash,
            role=role,
            disabled=False,
            email=normalized_email,
            display_name=display_name or (normalized_email.split("@")[0] if normalized_email else user_id),
            created_at=now,
            updated_at=now,
        )

    async def get_or_create_oauth_user(
        self,
        *,
        provider: str,
        subject: str,
        email: str | None,
        display_name: str,
        allow_create: bool,
        avatar: str | None = None,
        sync_avatar: bool = False,
        plan: str | None = None,
        sync_plan: bool = False,
        entitlements: Mapping[str, Any] | None = None,
        sync_entitlements: bool = False,
    ) -> UserRow | None:
        now = utc_now_iso()
        normalized_email = email.strip().lower() if email else None
        cleaned_plan = plan.strip() if isinstance(plan, str) and plan.strip() else None
        encoded_ent = (
            json.dumps(sanitize_entitlements(entitlements), sort_keys=True)
            if sync_entitlements
            else None
        )

        def _sync_updates(current: Any) -> dict[str, Any]:
            values: dict[str, Any] = {}
            if sync_avatar and current["avatar"] != avatar:
                values["avatar"] = avatar
            if sync_plan and current["plan"] != cleaned_plan:
                values["plan"] = cleaned_plan
            if sync_entitlements:
                values["entitlements_json"] = encoded_ent
                values["entitlements_synced_at"] = now
            if values:
                values["updated_at"] = now
            return values

        async with self._engine.begin() as conn:
            acct = (
                await conn.execute(
                    select(schema.oauth_accounts).where(
                        schema.oauth_accounts.c.provider == provider,
                        schema.oauth_accounts.c.subject == subject,
                    )
                )
            ).mappings().first()
            if acct is not None:
                user_row = (
                    await conn.execute(select(schema.users).where(schema.users.c.id == acct["user_id"]))
                ).mappings().first()
                if user_row is None:
                    return None
                updates = _sync_updates(user_row)
                if updates:
                    await conn.execute(
                        update(schema.users)
                        .where(schema.users.c.id == user_row["id"])
                        .values(**updates)
                    )
                    user_row = (
                        await conn.execute(select(schema.users).where(schema.users.c.id == user_row["id"]))
                    ).mappings().one()
                return _to_user(user_row)

            user_row = None
            if normalized_email:
                user_row = (
                    await conn.execute(select(schema.users).where(func.lower(schema.users.c.email) == normalized_email))
                ).mappings().first()

            if user_row is None:
                if not allow_create:
                    return None
                count = int((await conn.execute(select(func.count()).select_from(schema.users))).scalar_one())
                role = "admin" if count == 0 else "member"
                user_id = f"usr_{secrets.token_hex(12)}"
                await conn.execute(
                    insert(schema.users).values(
                        id=user_id,
                        password_hash="",
                        role=role,
                        disabled=0,
                        email=normalized_email,
                        email_verified_at=now if normalized_email else None,
                        display_name=display_name or (normalized_email.split("@")[0] if normalized_email else subject),
                        avatar=avatar if sync_avatar else None,
                        plan=cleaned_plan if sync_plan else None,
                        entitlements_json=encoded_ent if sync_entitlements else None,
                        entitlements_synced_at=now if sync_entitlements else None,
                        created_at=now,
                        updated_at=now,
                    )
                )
                user_row = (
                    await conn.execute(select(schema.users).where(schema.users.c.id == user_id))
                ).mappings().one()
            else:
                updates = _sync_updates(user_row)
                if updates:
                    await conn.execute(
                        update(schema.users)
                        .where(schema.users.c.id == user_row["id"])
                        .values(**updates)
                    )
                    user_row = (
                        await conn.execute(select(schema.users).where(schema.users.c.id == user_row["id"]))
                    ).mappings().one()

            await conn.execute(
                insert(schema.oauth_accounts).values(
                    provider=provider,
                    subject=subject,
                    user_id=user_row["id"],
                    email=normalized_email,
                    display_name=display_name,
                    created_at=now,
                    updated_at=now,
                )
            )
            return _to_user(user_row)

    async def upsert_oidc_user(
        self,
        *,
        issuer: str,
        subject: str,
        email: str | None,
        email_verified: bool,
        display_name: str,
        role: str,
        avatar: str | None = None,
        sync_avatar: bool = False,
        sync_display_name: bool = True,
        plan: str | None = None,
        sync_plan: bool = False,
        entitlements: Mapping[str, Any] | None = None,
        sync_entitlements: bool = False,
    ) -> UserRow:
        """Resolve or JIT-provision the local shadow user for a verified OIDC subject.

        Uses the verified global ``sub`` as ``users.id`` so migrated AA 2.x accounts
        and ``anywhere-auth`` accounts share the exact same primary key, while keeping
        steady-state authenticated requests read-only (zero DB writes when unchanged).
        """
        normalized_email = email.strip().lower() if email and email.strip() else None
        cleaned_name = display_name.strip() or (
            normalized_email.split("@", 1)[0] if normalized_email and "@" in normalized_email else subject
        )
        cleaned_role = "admin" if role == "admin" else "member"
        cleaned_plan = plan.strip() if isinstance(plan, str) and plan.strip() else None
        sanitized_ent = sanitize_entitlements(entitlements) if sync_entitlements else None

        # Fast read-only lookup (hot path).
        existing = await self._find_oidc_user(issuer=issuer, subject=subject)
        if existing is not None:
            if existing.disabled:
                return existing
            needs_name = sync_display_name and existing.display_name != cleaned_name
            needs_role = existing.role != cleaned_role
            needs_email = normalized_email is not None and existing.email != normalized_email
            needs_avatar = sync_avatar and existing.avatar != avatar
            # Never overwrite already-synced OAuth plan/entitlements from a stateless JWT.
            needs_plan = sync_plan and existing.entitlements_synced_at is None and existing.plan != cleaned_plan
            needs_ent = sync_entitlements and existing.entitlements_synced_at is None
            if not (needs_name or needs_role or needs_email or needs_avatar or needs_plan or needs_ent):
                return existing

            now = utc_now_iso()
            async with self._engine.begin() as conn:
                values: dict[str, Any] = {
                    "role": cleaned_role,
                    "updated_at": now,
                }
                if needs_name:
                    values["display_name"] = cleaned_name
                if needs_avatar:
                    values["avatar"] = avatar
                if needs_plan:
                    values["plan"] = cleaned_plan
                if needs_ent and sanitized_ent is not None:
                    values["entitlements_json"] = json.dumps(sanitized_ent, sort_keys=True)
                    values["entitlements_synced_at"] = now
                if needs_email and normalized_email is not None:
                    owner = (
                        await conn.execute(
                            select(schema.users.c.id).where(func.lower(schema.users.c.email) == normalized_email)
                        )
                    ).scalar_one_or_none()
                    if owner is None or str(owner) == existing.id:
                        values["email"] = normalized_email
                        if email_verified:
                            values["email_verified_at"] = now
                await conn.execute(update(schema.users).where(schema.users.c.id == existing.id).values(**values))
                row = (await conn.execute(select(schema.users).where(schema.users.c.id == existing.id))).mappings().one()
                return _to_user(row)

        now = utc_now_iso()
        try:
            async with self._engine.begin() as conn:
                stored_email = normalized_email
                if stored_email is not None:
                    owner = (
                        await conn.execute(
                            select(schema.users.c.id).where(func.lower(schema.users.c.email) == stored_email)
                        )
                    ).scalar_one_or_none()
                    if owner is not None:
                        # Never crash on unique email index or silently hijack an existing local account.
                        stored_email = None
                await conn.execute(
                    insert(schema.users).values(
                        id=subject,
                        password_hash="",
                        role=cleaned_role,
                        disabled=0,
                        email=stored_email,
                        email_verified_at=now if (stored_email and email_verified) else None,
                        display_name=cleaned_name,
                        avatar=avatar if sync_avatar else None,
                        plan=cleaned_plan if sync_plan else None,
                        entitlements_json=(
                            json.dumps(sanitized_ent, sort_keys=True)
                            if (sync_entitlements and sanitized_ent is not None)
                            else None
                        ),
                        entitlements_synced_at=now if sync_entitlements else None,
                        created_at=now,
                        updated_at=now,
                    )
                )
                await conn.execute(
                    insert(schema.oauth_accounts).values(
                        provider=issuer,
                        subject=subject,
                        user_id=subject,
                        email=normalized_email,
                        display_name=cleaned_name,
                        created_at=now,
                        updated_at=now,
                    )
                )
                row = (await conn.execute(select(schema.users).where(schema.users.c.id == subject))).mappings().one()
                return _to_user(row)
        except IntegrityError:
            # Concurrent first-login race for the same subject: re-read winning row.
            raced = await self._find_oidc_user(issuer=issuer, subject=subject)
            if raced is not None:
                return raced
            raise

    async def update_user_oidc_profile(
        self,
        user_id: str,
        *,
        display_name: str | None = None,
        email: str | None = None,
        email_verified: bool = False,
        avatar: str | None = None,
        sync_avatar: bool = False,
        role: str | None = None,
        plan: str | None = None,
        sync_plan: bool = False,
        entitlements: Mapping[str, Any] | None = None,
        sync_entitlements: bool = False,
    ) -> UserRow | None:
        """Persist fresh upstream OIDC profile, role, plan, and entitlements atomically."""
        existing = await self.get_user_by_id(user_id)
        if existing is None:
            return None
        cleaned_name = display_name.strip() if display_name and display_name.strip() else None
        normalized_email = email.strip().lower() if (email and email.strip() and email_verified) else None
        cleaned_role = "admin" if role == "admin" else ("member" if role == "member" else None)
        cleaned_plan = plan.strip() if isinstance(plan, str) and plan.strip() else None
        sanitized_ent = sanitize_entitlements(entitlements) if sync_entitlements else None

        needs_name = cleaned_name is not None and existing.display_name != cleaned_name
        needs_email = normalized_email is not None and existing.email != normalized_email
        needs_avatar = sync_avatar and existing.avatar != avatar
        needs_role = cleaned_role is not None and existing.role != cleaned_role
        needs_plan = sync_plan and existing.plan != cleaned_plan
        needs_ent = sync_entitlements
        if not (needs_name or needs_email or needs_avatar or needs_role or needs_plan or needs_ent):
            return existing

        now = utc_now_iso()
        async with self._engine.begin() as conn:
            values: dict[str, Any] = {"updated_at": now}
            if needs_name and cleaned_name is not None:
                values["display_name"] = cleaned_name
            if needs_avatar:
                values["avatar"] = avatar
            if needs_role and cleaned_role is not None:
                values["role"] = cleaned_role
            if needs_plan:
                values["plan"] = cleaned_plan
            if needs_ent and sanitized_ent is not None:
                values["entitlements_json"] = json.dumps(sanitized_ent, sort_keys=True)
                values["entitlements_synced_at"] = now
            if needs_email and normalized_email is not None:
                owner = (
                    await conn.execute(
                        select(schema.users.c.id).where(func.lower(schema.users.c.email) == normalized_email)
                    )
                ).scalar_one_or_none()
                if owner is None or str(owner) == existing.id:
                    values["email"] = normalized_email
                    values["email_verified_at"] = now
            if len(values) == 1:
                return existing
            await conn.execute(update(schema.users).where(schema.users.c.id == existing.id).values(**values))
            row = (await conn.execute(select(schema.users).where(schema.users.c.id == existing.id))).mappings().one()
            return _to_user(row)

    async def _find_oidc_user(self, *, issuer: str, subject: str) -> UserRow | None:
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(schema.users).where(schema.users.c.id == subject))).mappings().first()
            if row is not None:
                return _to_user(row)
            acct = (
                await conn.execute(
                    select(schema.oauth_accounts).where(
                        schema.oauth_accounts.c.provider == issuer,
                        schema.oauth_accounts.c.subject == subject,
                    )
                )
            ).mappings().first()
            if acct is None:
                return None
            linked = (
                await conn.execute(select(schema.users).where(schema.users.c.id == acct["user_id"]))
            ).mappings().first()
            return _to_user(linked) if linked is not None else None

    # ------------------------------------------------------------------
    # Refresh tokens (account sessions)
    # ------------------------------------------------------------------

    async def create_refresh_token(
        self,
        *,
        user_id: str,
        client_id: str,
        token_hash: str,
        expires_at: int,
        access_level: str = "full",
    ) -> RefreshTokenRow:
        now = utc_now_iso()
        token_id = f"rt_{secrets.token_hex(12)}"
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.refresh_tokens).values(
                    id=token_id,
                    user_id=user_id,
                    client_id=client_id,
                    access_level=access_level,
                    token_hash=token_hash,
                    expires_at=expires_at,
                    revoked_at=None,
                    created_at=now,
                )
            )
        return RefreshTokenRow(
            id=token_id,
            user_id=user_id,
            client_id=client_id,
            access_level=access_level,
            token_hash=token_hash,
            expires_at=expires_at,
            revoked_at=None,
            created_at=now,
        )

    async def get_refresh_token_by_hash(self, token_hash: str) -> RefreshTokenRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.refresh_tokens).where(schema.refresh_tokens.c.token_hash == token_hash)
                )
            ).mappings().first()
            return _to_refresh(row) if row else None

    async def revoke_refresh_token(self, token_hash: str) -> bool:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.refresh_tokens)
                .where(
                    schema.refresh_tokens.c.token_hash == token_hash,
                    schema.refresh_tokens.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            return res.rowcount > 0

    async def revoke_all_refresh_tokens_for_user(self, user_id: str) -> int:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.refresh_tokens)
                .where(
                    schema.refresh_tokens.c.user_id == user_id,
                    schema.refresh_tokens.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            return int(res.rowcount or 0)

    async def set_user_disabled(self, user_id: str, disabled: bool) -> UserRow | None:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                update(schema.users)
                .where(schema.users.c.id == user_id)
                .values(disabled=1 if disabled else 0, updated_at=now)
            )
            row = (await conn.execute(select(schema.users).where(schema.users.c.id == user_id))).mappings().first()
            return _to_user(row) if row else None

    async def get_user_announcement_read_at(self, user_id: str) -> str | None:
        async with self._engine.connect() as conn:
            val = (
                await conn.execute(
                    select(schema.users.c.announcement_read_at).where(schema.users.c.id == user_id)
                )
            ).scalar_one_or_none()
            return str(val) if isinstance(val, str) and val.strip() else None

    async def set_user_announcement_read_at(self, user_id: str, read_at: str) -> str:
        async with self._engine.begin() as conn:
            current = (
                await conn.execute(
                    select(schema.users.c.announcement_read_at).where(schema.users.c.id == user_id)
                )
            ).scalar_one_or_none()
            effective = read_at
            if isinstance(current, str) and current.strip():
                try:
                    cur_dt = datetime.fromisoformat(current.replace("Z", "+00:00"))
                    next_dt = datetime.fromisoformat(read_at.replace("Z", "+00:00"))
                    if cur_dt >= next_dt:
                        effective = current
                except ValueError:
                    pass
            if effective != current:
                await conn.execute(
                    update(schema.users)
                    .where(schema.users.c.id == user_id)
                    .values(announcement_read_at=effective)
                )
            return effective

    async def get_user_notify_shared_activity(self, user_id: str) -> bool:
        async with self._engine.connect() as conn:
            val = (
                await conn.execute(
                    select(schema.users.c.notify_shared_activity).where(schema.users.c.id == user_id)
                )
            ).scalar_one_or_none()
            return bool(val)

    async def set_user_notify_shared_activity(self, user_id: str, enabled: bool) -> bool:
        flag = 1 if enabled else 0
        async with self._engine.begin() as conn:
            await conn.execute(
                update(schema.users)
                .where(schema.users.c.id == user_id)
                .values(notify_shared_activity=flag, updated_at=utc_now_iso())
            )
        return bool(flag)

    async def list_oidc_subjects(self, *, issuer: str) -> list[tuple[str, str]]:
        """Return ``[(user_id, subject)]`` pairs linked to the given OIDC issuer."""
        tbl = schema.oauth_accounts
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(tbl.c.user_id, tbl.c.subject).where(tbl.c.provider == issuer)
                )
            ).all()
            return [(str(r[0]), str(r[1])) for r in rows]

    # ------------------------------------------------------------------
    # Devices & credentials
    # ------------------------------------------------------------------

    async def create_device(
        self,
        *,
        user_id: str,
        name: str,
        platform: str,
        connector_version: str,
        mode_hint: str,
        e2e_public_key_hint: str | None,
        secret_hash: str,
        device_id: str | None = None,
        color: str | None = None,
    ) -> DeviceRow:
        now = utc_now_iso()
        resolved_id = (device_id or "").strip() or f"dev_{secrets.token_hex(12)}"
        try:
            async with self._engine.begin() as conn:
                existing = (
                    await conn.execute(select(schema.devices.c.id).where(schema.devices.c.id == resolved_id))
                ).scalar_one_or_none()
                if existing is not None:
                    raise ConflictError(
                        f"device_id {resolved_id} is already registered",
                        code="device_id_conflict",
                    )
                await conn.execute(
                    insert(schema.devices).values(
                        id=resolved_id,
                        user_id=user_id,
                        name=name,
                        color=color,
                        platform=platform,
                        connector_version=connector_version,
                        mode_hint=mode_hint,
                        e2e_public_key_hint=e2e_public_key_hint,
                        created_at=now,
                        last_seen_at=now,
                    )
                )
                await conn.execute(
                    insert(schema.device_credentials).values(
                        device_id=resolved_id,
                        secret_hash=secret_hash,
                        rotated_at=now,
                        revoked_at=None,
                    )
                )
        except IntegrityError as exc:
            raise ConflictError(
                f"device_id {resolved_id} is already registered",
                code="device_id_conflict",
            ) from exc
        return DeviceRow(
            id=resolved_id,
            user_id=user_id,
            name=name,
            platform=platform,
            connector_version=connector_version,
            mode_hint=mode_hint,
            e2e_public_key_hint=e2e_public_key_hint,
            created_at=now,
            last_seen_at=now,
            color=color,
        )

    async def update_device(
        self,
        *,
        device_id: str,
        name: str | None = None,
        color: str | None = None,
        clear_color: bool = False,
        mode_hint: str | None = None,
        connector_version: str | None = None,
        e2e_public_key_hint: str | None = None,
        clear_e2e_key_hint: bool = False,
    ) -> DeviceRow | None:
        values: dict[str, Any] = {}
        if name is not None:
            values["name"] = name
        if clear_color:
            values["color"] = None
        elif color is not None:
            values["color"] = color
        if mode_hint is not None:
            values["mode_hint"] = mode_hint
        if connector_version is not None:
            values["connector_version"] = connector_version
        if clear_e2e_key_hint:
            values["e2e_public_key_hint"] = None
        elif e2e_public_key_hint is not None:
            values["e2e_public_key_hint"] = e2e_public_key_hint
        async with self._engine.begin() as conn:
            if values:
                await conn.execute(update(schema.devices).where(schema.devices.c.id == device_id).values(**values))
            row = (await conn.execute(select(schema.devices).where(schema.devices.c.id == device_id))).mappings().first()
            return _to_device(row) if row else None

    async def list_devices_for_user(self, user_id: str) -> list[DeviceRow]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.devices)
                    .where(schema.devices.c.user_id == user_id)
                    .order_by(schema.devices.c.created_at.asc())
                )
            ).mappings().all()
            return [_to_device(r) for r in rows]

    async def count_devices_for_user(self, user_id: str) -> int:
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(func.count()).select_from(schema.devices).where(schema.devices.c.user_id == user_id)
            )
            return int(res.scalar_one())

    async def get_device(self, device_id: str) -> DeviceRow | None:
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(schema.devices).where(schema.devices.c.id == device_id))).mappings().first()
            return _to_device(row) if row else None

    async def get_device_secret_hash(self, device_id: str) -> str | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.device_credentials).where(
                        schema.device_credentials.c.device_id == device_id,
                        schema.device_credentials.c.revoked_at.is_(None),
                    )
                )
            ).mappings().first()
            return str(row["secret_hash"]) if row else None

    async def update_device_heartbeat_meta(
        self,
        *,
        device_id: str,
        platform: str,
        connector_version: str,
        mode_hint: str,
        e2e_public_key_hint: str | None,
        last_seen_at: str,
        color: str | None = None,
        clear_color: bool = False,
    ) -> DeviceRow | None:
        async with self._engine.begin() as conn:
            values: dict[str, Any] = {
                "platform": platform,
                "connector_version": connector_version,
                "mode_hint": mode_hint,
                "last_seen_at": last_seen_at,
            }
            if clear_color:
                values["color"] = None
            elif color is not None:
                values["color"] = color
            if mode_hint == "encrypted" and e2e_public_key_hint is not None:
                values["e2e_public_key_hint"] = e2e_public_key_hint
            elif mode_hint == "normal":
                values["e2e_public_key_hint"] = None
            await conn.execute(update(schema.devices).where(schema.devices.c.id == device_id).values(**values))
            row = (await conn.execute(select(schema.devices).where(schema.devices.c.id == device_id))).mappings().first()
            return _to_device(row) if row else None

    async def rename_device(self, *, device_id: str, name: str) -> DeviceRow | None:
        async with self._engine.begin() as conn:
            await conn.execute(update(schema.devices).where(schema.devices.c.id == device_id).values(name=name))
            row = (await conn.execute(select(schema.devices).where(schema.devices.c.id == device_id))).mappings().first()
            return _to_device(row) if row else None

    async def delete_device(self, device_id: str) -> bool:
        async with self._engine.begin() as conn:
            await conn.execute(delete(schema.device_credentials).where(schema.device_credentials.c.device_id == device_id))
            res = await conn.execute(delete(schema.devices).where(schema.devices.c.id == device_id))
            return res.rowcount > 0

    # ------------------------------------------------------------------
    # Clients (installations + push tokens)
    # ------------------------------------------------------------------

    async def get_client(self, client_id: str) -> ClientRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(schema.clients).where(schema.clients.c.id == client_id))
            ).mappings().first()
            return _to_client(row) if row else None

    async def upsert_client(
        self,
        *,
        client_id: str,
        user_id: str,
        platform: str,
        label: str = "",
        push_token: str | None = None,
        update_push_token: bool = False,
    ) -> ClientRow:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            existing = (
                await conn.execute(select(schema.clients).where(schema.clients.c.id == client_id))
            ).mappings().first()
            if existing is None:
                await conn.execute(
                    insert(schema.clients).values(
                        id=client_id,
                        user_id=user_id,
                        platform=platform,
                        label=label,
                        push_token=push_token if update_push_token else None,
                        created_at=now,
                        last_seen_at=now,
                    )
                )
            else:
                values: dict[str, Any] = {
                    "user_id": user_id,
                    "platform": platform,
                    "last_seen_at": now,
                }
                if label:
                    values["label"] = label
                if update_push_token:
                    values["push_token"] = push_token
                elif existing["user_id"] != user_id:
                    # Never let a different account inherit a previous user's push subscription.
                    values["push_token"] = None
                await conn.execute(update(schema.clients).where(schema.clients.c.id == client_id).values(**values))
            row = (await conn.execute(select(schema.clients).where(schema.clients.c.id == client_id))).mappings().one()
            return _to_client(row)

    async def list_push_clients_for_user(self, user_id: str) -> list[ClientRow]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.clients).where(
                        schema.clients.c.user_id == user_id,
                        schema.clients.c.push_token.is_not(None),
                    )
                )
            ).mappings().all()
            return [_to_client(r) for r in rows if r["push_token"]]

    async def clear_client_push_token(self, *, client_id: str, push_token: str) -> bool:
        """Drop a push token the platform reported dead, unless the client re-registered meanwhile."""
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.clients)
                .where(
                    schema.clients.c.id == client_id,
                    schema.clients.c.push_token == push_token,
                )
                .values(push_token=None)
            )
            return res.rowcount > 0

    async def clear_client_push_token_for_user(self, *, user_id: str, client_id: str) -> bool:
        """Clear a client's push subscription when requested by the owning user."""
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.clients)
                .where(
                    schema.clients.c.id == client_id,
                    schema.clients.c.user_id == user_id,
                    schema.clients.c.push_token.is_not(None),
                )
                .values(push_token=None)
            )
            return res.rowcount > 0

    # ------------------------------------------------------------------
    # MCP OAuth 2.1 clients, codes, and grants
    # ------------------------------------------------------------------

    async def create_mcp_oauth_client(
        self,
        *,
        client_name: str,
        redirect_uris: list[str],
        client_secret_hash: str | None = None,
    ) -> McpClientRow:
        now = utc_now_iso()
        client_id = f"mcpc_{secrets.token_hex(12)}"
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.mcp_oauth_clients).values(
                    client_id=client_id,
                    client_name=client_name,
                    redirect_uris_json=json.dumps(redirect_uris),
                    client_secret_hash=client_secret_hash,
                    created_at=now,
                )
            )
        return McpClientRow(
            client_id=client_id,
            client_name=client_name,
            redirect_uris=list(redirect_uris),
            client_secret_hash=client_secret_hash,
            created_at=now,
        )

    async def get_mcp_oauth_client(self, client_id: str) -> McpClientRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.mcp_oauth_clients).where(schema.mcp_oauth_clients.c.client_id == client_id)
                )
            ).mappings().first()
            return _to_mcp_client(row) if row else None

    async def find_mcp_oauth_client_by_name_and_redirects(
        self,
        *,
        client_name: str,
        redirect_uris: list[str],
    ) -> McpClientRow | None:
        redirects_json = json.dumps(redirect_uris)
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.mcp_oauth_clients)
                    .where(
                        schema.mcp_oauth_clients.c.client_name == client_name,
                        schema.mcp_oauth_clients.c.redirect_uris_json == redirects_json,
                    )
                    .order_by(schema.mcp_oauth_clients.c.created_at.asc())
                    .limit(1)
                )
            ).mappings().first()
            return _to_mcp_client(row) if row else None

    async def create_mcp_auth_code(
        self,
        *,
        code_hash: str,
        client_id: str,
        user_id: str,
        redirect_uri: str,
        code_challenge: str,
        scopes: list[str],
        device_ids: list[str],
        expires_at: int,
    ) -> None:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.mcp_auth_codes).values(
                    code_hash=code_hash,
                    client_id=client_id,
                    user_id=user_id,
                    redirect_uri=redirect_uri,
                    code_challenge=code_challenge,
                    scopes_json=json.dumps(scopes),
                    device_ids_json=json.dumps(device_ids),
                    expires_at=expires_at,
                    consumed_at=None,
                    created_at=now,
                )
            )

    async def consume_mcp_auth_code(self, code_hash: str) -> McpAuthCodeRow | None:
        now = utc_now_iso()
        now_ts = int(time.time())
        async with self._engine.begin() as conn:
            row = (
                await conn.execute(
                    select(schema.mcp_auth_codes).where(schema.mcp_auth_codes.c.code_hash == code_hash)
                )
            ).mappings().first()
            if row is None or row["consumed_at"] is not None or int(row["expires_at"]) < now_ts:
                return None
            res = await conn.execute(
                update(schema.mcp_auth_codes)
                .where(
                    schema.mcp_auth_codes.c.code_hash == code_hash,
                    schema.mcp_auth_codes.c.consumed_at.is_(None),
                )
                .values(consumed_at=now)
            )
            if res.rowcount != 1:
                return None
            return McpAuthCodeRow(
                code_hash=str(row["code_hash"]),
                client_id=str(row["client_id"]),
                user_id=str(row["user_id"]),
                redirect_uri=str(row["redirect_uri"]),
                code_challenge=str(row["code_challenge"]),
                scopes=list(json.loads(row["scopes_json"])),
                device_ids=list(json.loads(row["device_ids_json"])),
                expires_at=int(row["expires_at"]),
                consumed_at=now,
                created_at=str(row["created_at"]),
            )

    async def create_mcp_grant(
        self,
        *,
        user_id: str,
        client_id: str,
        client_name: str,
        scopes: list[str],
        device_ids: list[str],
        access_token_hash: str,
        expires_at: int,
    ) -> McpGrantRow:
        now = utc_now_iso()
        grant_id = f"mcpg_{secrets.token_hex(12)}"
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.mcp_grants).values(
                    id=grant_id,
                    user_id=user_id,
                    client_id=client_id,
                    client_name=client_name,
                    scopes_json=json.dumps(scopes),
                    device_ids_json=json.dumps(device_ids),
                    access_token_hash=access_token_hash,
                    expires_at=expires_at,
                    revoked_at=None,
                    created_at=now,
                )
            )
        return McpGrantRow(
            id=grant_id,
            user_id=user_id,
            client_id=client_id,
            client_name=client_name,
            scopes=list(scopes),
            device_ids=list(device_ids),
            access_token_hash=access_token_hash,
            expires_at=expires_at,
            revoked_at=None,
            created_at=now,
        )

    async def get_active_mcp_grant_by_token_hash(self, token_hash: str) -> McpGrantRow | None:
        now_ts = int(time.time())
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.mcp_grants).where(
                        schema.mcp_grants.c.access_token_hash == token_hash,
                        schema.mcp_grants.c.revoked_at.is_(None),
                        schema.mcp_grants.c.expires_at >= now_ts,
                    )
                )
            ).mappings().first()
            return _to_mcp_grant(row) if row else None

    async def list_mcp_grants_for_user(
        self,
        user_id: str,
        *,
        include_inactive: bool = False,
    ) -> list[McpGrantRow]:
        stmt = select(schema.mcp_grants).where(schema.mcp_grants.c.user_id == user_id)
        if not include_inactive:
            now_ts = int(time.time())
            stmt = stmt.where(
                schema.mcp_grants.c.revoked_at.is_(None),
                schema.mcp_grants.c.expires_at > now_ts,
            )
        stmt = stmt.order_by(schema.mcp_grants.c.created_at.desc())
        async with self._engine.connect() as conn:
            rows = (await conn.execute(stmt)).mappings().all()
            return [_to_mcp_grant(r) for r in rows]

    async def revoke_active_mcp_grants_for_client(
        self,
        *,
        user_id: str,
        client_id: str,
        exclude_grant_id: str | None = None,
    ) -> int:
        now = utc_now_iso()
        conditions = [
            schema.mcp_grants.c.user_id == user_id,
            schema.mcp_grants.c.client_id == client_id,
            schema.mcp_grants.c.revoked_at.is_(None),
        ]
        if exclude_grant_id:
            conditions.append(schema.mcp_grants.c.id != exclude_grant_id)
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.mcp_grants).where(*conditions).values(revoked_at=now)
            )
            return int(res.rowcount or 0)

    async def revoke_mcp_grant(self, *, user_id: str, grant_id: str) -> bool:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.mcp_grants)
                .where(
                    schema.mcp_grants.c.id == grant_id,
                    schema.mcp_grants.c.user_id == user_id,
                    schema.mcp_grants.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            return res.rowcount > 0

    # ------------------------------------------------------------------
    # Metadata-only audit log
    # ------------------------------------------------------------------

    async def record_audit(
        self,
        *,
        user_id: str,
        actor: str,
        action: str,
        device_id: str | None = None,
        session_id: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.audit_logs).values(
                    id=f"aud_{secrets.token_hex(12)}",
                    user_id=user_id,
                    actor=actor,
                    action=action,
                    device_id=device_id,
                    session_id=session_id,
                    metadata_json=json.dumps(metadata or {}),
                    created_at=utc_now_iso(),
                )
            )

    async def list_audit_logs(self, user_id: str, limit: int = 50) -> list[dict[str, Any]]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.audit_logs)
                    .where(schema.audit_logs.c.user_id == user_id)
                    .order_by(schema.audit_logs.c.created_at.desc())
                    .limit(limit)
                )
            ).mappings().all()
            return [
                {
                    "id": str(r["id"]),
                    "user_id": str(r["user_id"]),
                    "actor": str(r["actor"]),
                    "action": str(r["action"]),
                    "device_id": r["device_id"],
                    "session_id": r["session_id"],
                    "metadata": json.loads(r["metadata_json"]),
                    "created_at": str(r["created_at"]),
                }
                for r in rows
            ]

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

    async def get_drive_usage(self, user_id: str, *, now_ts: int) -> DriveUsageSnapshot:
        async with self._engine.connect() as conn:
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
    ) -> DriveFileRow:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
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

    # ------------------------------------------------------------------
    # Drive filesystem: folders, paths, moves and recursive deletes (v3_3)
    # ------------------------------------------------------------------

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
        now_ts: int,
    ) -> tuple[DriveFolderRow, bool]:
        """mkdir -p ``path``; returns the folder and whether it was created."""
        try:
            async with self._engine.begin() as conn:
                ns = _DriveNamespace(conn, user_id, now_ts)
                await ns.lock()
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
        target_path: str,
        on_conflict: str,
        fallback_path: str | None,
        now_ts: int,
        etag: str | None,
        expires_at: int,
        rename_filename: bool,
        supersede_vfs_path: str | None,
    ) -> DrivePlacement | None:
        """Turn a pending upload into a ready file at ``target_path`` (settled by ``on_conflict``).

        ``fallback_path`` is used when the target cannot be taken at all (Orches files whose path collides with a
        folder or sits under a file). ``supersede_vfs_path`` soft-deletes older ready versions of an Orches file.
        Returns None when the reservation is gone (deleted meanwhile).
        """
        tbl = schema.drive_files
        for attempt in range(3):
            try:
                async with self._engine.begin() as conn:
                    ns = _DriveNamespace(conn, user_id, now_ts)
                    await ns.lock()
                    row = await ns.file(file_id)
                    if row is None or row.user_id != user_id or row.status != "pending":
                        return None
                    try:
                        final_path, replaced = await ns.claim(target_path, on_conflict)
                    except ConflictError:
                        if fallback_path is None or fallback_path == target_path:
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
                    values: dict[str, Any] = {
                        "status": "ready",
                        "path": final_path,
                        "parent_path": drive_parent(final_path),
                        "etag": etag,
                        "expires_at": expires_at,
                        "completed_at": ns.now_iso,
                        "updated_at": ns.now_iso,
                    }
                    if rename_filename:
                        values["filename"] = drive_basename(final_path)
                    await conn.execute(update(tbl).where(tbl.c.id == file_id).values(**values))
                    placed = await ns.file(file_id)
                    assert placed is not None
                    return DrivePlacement(file=placed, superseded=list(superseded.values()))
            except IntegrityError as exc:
                if attempt == 2:
                    raise ConflictError(
                        f"{target_path} changed while placing the file; try again",
                        code="drive_path_conflict",
                    ) from exc
        return None

    async def move_drive_file(
        self,
        *,
        file_id: str,
        user_id: str,
        new_path: str,
        now_ts: int,
        rename_filename: bool,
    ) -> DriveFileRow | None:
        """Rename/move one ready file; a taken target is 409 drive_path_conflict. None when the file is gone."""
        tbl = schema.drive_files
        try:
            async with self._engine.begin() as conn:
                ns = _DriveNamespace(conn, user_id, now_ts)
                await ns.lock()
                row = await ns.file(file_id)
                if row is None or row.user_id != user_id or row.status != "ready" or row.expires_at <= now_ts:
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
        now_ts: int,
    ) -> DriveFolderMove | None:
        """Rename/move a folder with its whole subtree (subfolders, files and pending uploads into it)."""
        folders = schema.drive_folders
        files = schema.drive_files
        try:
            async with self._engine.begin() as conn:
                ns = _DriveNamespace(conn, user_id, now_ts)
                await ns.lock()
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
        now_ts: int,
    ) -> DriveFolderDeletion | None:
        """Delete a folder recursively: its folder rows go, every file (and pending upload) below it is soft-deleted."""
        folders = schema.drive_folders
        files = schema.drive_files
        async with self._engine.begin() as conn:
            ns = _DriveNamespace(conn, user_id, now_ts)
            await ns.lock()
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

    # ------------------------------------------------------------------
    # Portable assistant conversation sync (T516)
    # ------------------------------------------------------------------

    async def list_assistant_conversations(self, user_id: str) -> list[AssistantConversationMetaRow]:
        tbl = schema.assistant_conversations
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(
                        tbl.c.user_id,
                        tbl.c.conversation_id,
                        tbl.c.encrypted,
                        tbl.c.title,
                        tbl.c.updated_at,
                        tbl.c.content_hash,
                        tbl.c.device,
                        tbl.c.size_bytes,
                        tbl.c.key_version,
                        tbl.c.dek_epoch,
                        tbl.c.encrypted_meta,
                        tbl.c.meta_nonce,
                        tbl.c.server_updated_at,
                    )
                    .where(tbl.c.user_id == user_id)
                    .order_by(tbl.c.updated_at.desc(), tbl.c.conversation_id.desc())
                )
            ).mappings().all()
            return [_to_assistant_conversation_meta(r) for r in rows]

    async def get_assistant_conversation(
        self,
        *,
        user_id: str,
        conversation_id: str,
    ) -> AssistantConversationRow | None:
        tbl = schema.assistant_conversations
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.conversation_id == conversation_id,
                    )
                )
            ).mappings().first()
            return _to_assistant_conversation(row) if row else None

    async def upsert_assistant_conversation_and_trim(
        self,
        *,
        user_id: str,
        conversation_id: str,
        encrypted: bool,
        title: str | None,
        updated_at: int,
        content_hash: str,
        device: str,
        size_bytes: int,
        messages_json: str | None,
        settings_json: str | None,
        key_version: int | None,
        dek_epoch: int | None,
        nonce: str | None,
        ciphertext: str | None,
        encrypted_meta: str | None,
        meta_nonce: str | None,
        max_conversations: int,
    ) -> AssistantConversationMetaRow:
        tbl = schema.assistant_conversations
        now = utc_now_iso()
        values = {
            "encrypted": 1 if encrypted else 0,
            "title": title,
            "updated_at": updated_at,
            "content_hash": content_hash,
            "device": device,
            "size_bytes": size_bytes,
            "messages_json": messages_json,
            "settings_json": settings_json,
            "key_version": key_version,
            "dek_epoch": dek_epoch,
            "nonce": nonce,
            "ciphertext": ciphertext,
            "encrypted_meta": encrypted_meta,
            "meta_nonce": meta_nonce,
            "server_updated_at": now,
        }
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.user_id == user_id, tbl.c.conversation_id == conversation_id)
                .values(**values)
            )
            if res.rowcount == 0:
                try:
                    async with conn.begin_nested():
                        await conn.execute(
                            insert(tbl).values(
                                user_id=user_id,
                                conversation_id=conversation_id,
                                **values,
                            )
                        )
                except IntegrityError:
                    await conn.execute(
                        update(tbl)
                        .where(tbl.c.user_id == user_id, tbl.c.conversation_id == conversation_id)
                        .values(**values)
                    )

            stale_ids = list(
                (
                    await conn.execute(
                        select(tbl.c.conversation_id)
                        .where(tbl.c.user_id == user_id)
                        .order_by(tbl.c.updated_at.desc(), tbl.c.conversation_id.desc())
                        .offset(max_conversations)
                    )
                ).scalars().all()
            )
            if stale_ids:
                await conn.execute(
                    delete(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.conversation_id.in_(stale_ids),
                    )
                )

        return AssistantConversationMetaRow(
            user_id=user_id,
            conversation_id=conversation_id,
            encrypted=encrypted,
            title=title,
            updated_at=updated_at,
            content_hash=content_hash,
            device=device,
            size_bytes=size_bytes,
            key_version=key_version,
            dek_epoch=dek_epoch,
            encrypted_meta=encrypted_meta,
            meta_nonce=meta_nonce,
            server_updated_at=now,
        )

    async def delete_assistant_conversation(self, *, user_id: str, conversation_id: str) -> bool:
        tbl = schema.assistant_conversations
        async with self._engine.begin() as conn:
            res = await conn.execute(
                delete(tbl).where(
                    tbl.c.user_id == user_id,
                    tbl.c.conversation_id == conversation_id,
                )
            )
            return res.rowcount > 0

    async def count_encrypted_assistant_conversations(self, user_id: str) -> int:
        tbl = schema.assistant_conversations
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(func.count()).select_from(tbl).where(
                    tbl.c.user_id == user_id,
                    tbl.c.encrypted == 1,
                )
            )
            return int(res.scalar_one())

    async def delete_encrypted_assistant_conversations(self, user_id: str) -> int:
        tbl = schema.assistant_conversations
        async with self._engine.begin() as conn:
            res = await conn.execute(
                delete(tbl).where(
                    tbl.c.user_id == user_id,
                    tbl.c.encrypted == 1,
                )
            )
            return int(res.rowcount or 0)

    # ------------------------------------------------------------------
    # Account-level KEK/DEK key envelope (T516)
    # ------------------------------------------------------------------

    async def get_assistant_key_envelope(self, user_id: str) -> AssistantKeyEnvelopeRow | None:
        tbl = schema.assistant_key_envelopes
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(tbl).where(tbl.c.user_id == user_id))
            ).mappings().first()
            return _to_assistant_key_envelope(row) if row else None

    async def create_assistant_key_envelope_if_absent(
        self,
        *,
        user_id: str,
        kdf: str,
        kdf_params: dict[str, Any],
        salt: str,
        wrap_alg: str,
        wrap_nonce: str | None,
        wrapped_dek: str,
    ) -> tuple[AssistantKeyEnvelopeRow, bool]:
        tbl = schema.assistant_key_envelopes
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            try:
                async with conn.begin_nested():
                    await conn.execute(
                        insert(tbl).values(
                            user_id=user_id,
                            kdf=kdf,
                            kdf_params_json=json.dumps(kdf_params, separators=(",", ":"), sort_keys=True),
                            salt=salt,
                            wrap_alg=wrap_alg,
                            wrap_nonce=wrap_nonce,
                            wrapped_dek=wrapped_dek,
                            key_version=1,
                            dek_epoch=1,
                            created_at=now,
                            updated_at=now,
                        )
                    )
                    created = True
            except IntegrityError:
                created = False
            row = (
                await conn.execute(select(tbl).where(tbl.c.user_id == user_id))
            ).mappings().one()
            return _to_assistant_key_envelope(row), created

    async def rotate_assistant_key_envelope(
        self,
        *,
        user_id: str,
        expected_version: int,
        kdf: str,
        kdf_params: dict[str, Any],
        salt: str,
        wrap_alg: str,
        wrap_nonce: str | None,
        wrapped_dek: str,
    ) -> AssistantKeyEnvelopeRow | None:
        """Optimistically update envelope for password change (increments key_version, keeps dek_epoch)."""
        tbl = schema.assistant_key_envelopes
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(
                    tbl.c.user_id == user_id,
                    tbl.c.key_version == expected_version,
                )
                .values(
                    kdf=kdf,
                    kdf_params_json=json.dumps(kdf_params, separators=(",", ":"), sort_keys=True),
                    salt=salt,
                    wrap_alg=wrap_alg,
                    wrap_nonce=wrap_nonce,
                    wrapped_dek=wrapped_dek,
                    key_version=expected_version + 1,
                    updated_at=now,
                )
            )
            if res.rowcount == 0:
                return None
            row = (
                await conn.execute(select(tbl).where(tbl.c.user_id == user_id))
            ).mappings().one()
            return _to_assistant_key_envelope(row)

    async def reset_assistant_encryption(
        self,
        *,
        user_id: str,
        new_envelope: dict[str, Any] | None,
    ) -> tuple[AssistantKeyEnvelopeRow | None, int, int]:
        """Destructively wipe encrypted conversations + encrypted providers and rotate/remove the DEK envelope."""
        conv_tbl = schema.assistant_conversations
        prov_tbl = schema.user_model_providers
        env_tbl = schema.assistant_key_envelopes
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            del_res = await conn.execute(
                delete(conv_tbl).where(
                    conv_tbl.c.user_id == user_id,
                    conv_tbl.c.encrypted == 1,
                )
            )
            wiped_convs = int(del_res.rowcount or 0)
            prov_res = await conn.execute(
                delete(prov_tbl).where(
                    prov_tbl.c.user_id == user_id,
                    prov_tbl.c.encrypted == 1,
                )
            )
            wiped_provs = int(prov_res.rowcount or 0)
            existing = (
                await conn.execute(select(env_tbl).where(env_tbl.c.user_id == user_id))
            ).mappings().first()

            if new_envelope is None:
                if existing is not None:
                    await conn.execute(delete(env_tbl).where(env_tbl.c.user_id == user_id))
                return None, wiped_convs, wiped_provs

            next_version = int(existing["key_version"]) + 1 if existing is not None else 1
            next_epoch = int(existing["dek_epoch"]) + 1 if existing is not None else 1
            params_json = json.dumps(new_envelope["kdf_params"], separators=(",", ":"), sort_keys=True)
            if existing is None:
                await conn.execute(
                    insert(env_tbl).values(
                        user_id=user_id,
                        kdf=new_envelope["kdf"],
                        kdf_params_json=params_json,
                        salt=new_envelope["salt"],
                        wrap_alg=new_envelope["wrap_alg"],
                        wrap_nonce=new_envelope["wrap_nonce"],
                        wrapped_dek=new_envelope["wrapped_dek"],
                        key_version=next_version,
                        dek_epoch=next_epoch,
                        created_at=now,
                        updated_at=now,
                    )
                )
            else:
                await conn.execute(
                    update(env_tbl)
                    .where(env_tbl.c.user_id == user_id)
                    .values(
                        kdf=new_envelope["kdf"],
                        kdf_params_json=params_json,
                        salt=new_envelope["salt"],
                        wrap_alg=new_envelope["wrap_alg"],
                        wrap_nonce=new_envelope["wrap_nonce"],
                        wrapped_dek=new_envelope["wrapped_dek"],
                        key_version=next_version,
                        dek_epoch=next_epoch,
                        updated_at=now,
                    )
                )
            row = (
                await conn.execute(select(env_tbl).where(env_tbl.c.user_id == user_id))
            ).mappings().one()
            return _to_assistant_key_envelope(row), wiped_convs, wiped_provs

    # ------------------------------------------------------------------
    # Account-level synced model providers (Step 3B)
    # ------------------------------------------------------------------

    async def list_user_providers(self, user_id: str) -> list[UserModelProviderRow]:
        tbl = schema.user_model_providers
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(tbl)
                    .where(tbl.c.user_id == user_id)
                    .order_by(tbl.c.updated_at.desc(), tbl.c.provider_id.asc())
                )
            ).mappings().all()
            return [_to_user_model_provider(r) for r in rows]

    async def get_user_provider(
        self,
        *,
        user_id: str,
        provider_id: str,
    ) -> UserModelProviderRow | None:
        tbl = schema.user_model_providers
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id == provider_id,
                    )
                )
            ).mappings().first()
            return _to_user_model_provider(row) if row else None

    async def count_encrypted_user_providers(self, user_id: str) -> int:
        tbl = schema.user_model_providers
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(func.count())
                .select_from(tbl)
                .where(
                    tbl.c.user_id == user_id,
                    tbl.c.encrypted == 1,
                    tbl.c.deleted == 0,
                )
            )
            return int(res.scalar_one())

    async def upsert_user_provider(
        self,
        *,
        user_id: str,
        provider_id: str,
        schema_version: int = 1,
        encrypted: bool,
        updated_at: int,
        content_hash: str,
        device: str,
        name: str | None,
        base_url: str | None,
        api_format: str | None,
        api_key_enc: str | None,
        model: str | None,
        models_json: str | None,
        model_mode: str | None = None,
        endpoints_json: str | None = None,
        models_meta_json: str | None = None,
        models_fetched_at: int | None = None,
        key_version: int | None,
        dek_epoch: int | None,
        nonce: str | None,
        ciphertext: str | None,
        max_providers: int,
    ) -> UserModelProviderRow | None:
        """Upsert an active user provider. Returns None if creating a new row would exceed max_providers."""
        tbl = schema.user_model_providers
        now = utc_now_iso()
        values = {
            "schema_version": schema_version,
            "encrypted": 1 if encrypted else 0,
            "deleted": 0,
            "updated_at": updated_at,
            "content_hash": content_hash,
            "device": device,
            "name": name,
            "base_url": base_url,
            "api_format": api_format,
            "api_key_enc": api_key_enc,
            "model": model,
            "models_json": models_json,
            "model_mode": model_mode,
            "endpoints_json": endpoints_json,
            "models_meta_json": models_meta_json,
            "models_fetched_at": models_fetched_at,
            "key_version": key_version,
            "dek_epoch": dek_epoch,
            "nonce": nonce,
            "ciphertext": ciphertext,
            "server_updated_at": now,
        }
        async with self._engine.begin() as conn:
            existing = (
                await conn.execute(
                    select(tbl.c.provider_id, tbl.c.deleted).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id == provider_id,
                    )
                )
            ).mappings().first()
            if existing is None or int(existing["deleted"]) == 1:
                active_count = int(
                    (
                        await conn.execute(
                            select(func.count())
                            .select_from(tbl)
                            .where(tbl.c.user_id == user_id, tbl.c.deleted == 0)
                        )
                    ).scalar_one()
                )
                if active_count >= max_providers:
                    return None
            if existing is not None:
                await conn.execute(
                    update(tbl)
                    .where(tbl.c.user_id == user_id, tbl.c.provider_id == provider_id)
                    .values(**values)
                )
            else:
                try:
                    async with conn.begin_nested():
                        await conn.execute(
                            insert(tbl).values(
                                user_id=user_id,
                                provider_id=provider_id,
                                **values,
                            )
                        )
                except IntegrityError:
                    await conn.execute(
                        update(tbl)
                        .where(tbl.c.user_id == user_id, tbl.c.provider_id == provider_id)
                        .values(**values)
                    )
            row = (
                await conn.execute(
                    select(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id == provider_id,
                    )
                )
            ).mappings().one()
            return _to_user_model_provider(row)

    async def tombstone_user_provider(
        self,
        *,
        user_id: str,
        provider_id: str,
        updated_at: int,
        device: str,
        max_tombstones: int = 200,
    ) -> UserModelProviderRow:
        """Mark a provider deleted (tombstone) and wipe all secret/plaintext/ciphertext columns."""
        tbl = schema.user_model_providers
        now = utc_now_iso()
        values = {
            "schema_version": 1,
            "encrypted": 0,
            "deleted": 1,
            "updated_at": updated_at,
            "content_hash": "deleted",
            "device": device,
            "name": None,
            "base_url": None,
            "api_format": None,
            "api_key_enc": None,
            "model": None,
            "models_json": None,
            "model_mode": None,
            "endpoints_json": None,
            "models_meta_json": None,
            "models_fetched_at": None,
            "key_version": None,
            "dek_epoch": None,
            "nonce": None,
            "ciphertext": None,
            "server_updated_at": now,
        }
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.user_id == user_id, tbl.c.provider_id == provider_id)
                .values(**values)
            )
            if res.rowcount == 0:
                try:
                    async with conn.begin_nested():
                        await conn.execute(
                            insert(tbl).values(
                                user_id=user_id,
                                provider_id=provider_id,
                                **values,
                            )
                        )
                except IntegrityError:
                    await conn.execute(
                        update(tbl)
                        .where(tbl.c.user_id == user_id, tbl.c.provider_id == provider_id)
                        .values(**values)
                    )
            stale_tombstones = list(
                (
                    await conn.execute(
                        select(tbl.c.provider_id)
                        .where(tbl.c.user_id == user_id, tbl.c.deleted == 1)
                        .order_by(tbl.c.updated_at.desc(), tbl.c.provider_id.desc())
                        .offset(max_tombstones)
                    )
                ).scalars().all()
            )
            if stale_tombstones:
                await conn.execute(
                    delete(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id.in_(stale_tombstones),
                    )
                )
            row = (
                await conn.execute(
                    select(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id == provider_id,
                    )
                )
            ).mappings().one()
            return _to_user_model_provider(row)

    async def delete_assistant_key_envelope(self, user_id: str) -> bool:
        tbl = schema.assistant_key_envelopes
        async with self._engine.begin() as conn:
            res = await conn.execute(delete(tbl).where(tbl.c.user_id == user_id))
            return res.rowcount > 0

    # ------------------------------------------------------------------
    # Tokens Anywhere managed key connections (T516)
    # ------------------------------------------------------------------

    async def get_assistant_tokens(self, user_id: str) -> AssistantTokensConnectionRow | None:
        tbl = schema.assistant_tokens_connections
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(tbl).where(tbl.c.user_id == user_id))
            ).mappings().first()
            return _to_assistant_tokens(row) if row else None

    async def insert_assistant_tokens_if_absent(
        self,
        *,
        user_id: str,
        key_enc: str,
        key_hash: str,
        key_prefix: str,
        refresh_enc: str | None,
        refreshed_at: int,
        tokens_url: str | None = None,
    ) -> tuple[AssistantTokensConnectionRow, bool]:
        tbl = schema.assistant_tokens_connections
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            try:
                async with conn.begin_nested():
                    await conn.execute(
                        insert(tbl).values(
                            user_id=user_id,
                            key_enc=key_enc,
                            key_hash=key_hash,
                            key_prefix=key_prefix,
                            refresh_enc=refresh_enc,
                            tokens_url=tokens_url,
                            refreshed_at=refreshed_at,
                            created_at=now,
                            updated_at=now,
                        )
                    )
                    created = True
            except IntegrityError:
                created = False
            row = (
                await conn.execute(select(tbl).where(tbl.c.user_id == user_id))
            ).mappings().one()
            return _to_assistant_tokens(row), created

    async def replace_assistant_tokens(
        self,
        *,
        user_id: str,
        key_enc: str,
        key_hash: str,
        key_prefix: str,
        refresh_enc: str | None,
        refreshed_at: int,
        tokens_url: str | None = None,
    ) -> AssistantTokensConnectionRow:
        tbl = schema.assistant_tokens_connections
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.user_id == user_id)
                .values(
                    key_enc=key_enc,
                    key_hash=key_hash,
                    key_prefix=key_prefix,
                    refresh_enc=refresh_enc,
                    tokens_url=tokens_url,
                    refreshed_at=refreshed_at,
                    created_at=now,
                    updated_at=now,
                )
            )
            if res.rowcount == 0:
                await conn.execute(
                    insert(tbl).values(
                        user_id=user_id,
                        key_enc=key_enc,
                        key_hash=key_hash,
                        key_prefix=key_prefix,
                        refresh_enc=refresh_enc,
                        tokens_url=tokens_url,
                        refreshed_at=refreshed_at,
                        created_at=now,
                        updated_at=now,
                    )
                )
            row = (
                await conn.execute(select(tbl).where(tbl.c.user_id == user_id))
            ).mappings().one()
            return _to_assistant_tokens(row)

    async def update_assistant_tokens_refresh(
        self,
        *,
        user_id: str,
        refresh_enc: str | None,
        refreshed_at: int | None = None,
    ) -> bool:
        tbl = schema.assistant_tokens_connections
        values: dict[str, Any] = {
            "refresh_enc": refresh_enc,
            "updated_at": utc_now_iso(),
        }
        if refreshed_at is not None:
            values["refreshed_at"] = refreshed_at
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl).where(tbl.c.user_id == user_id).values(**values)
            )
            return res.rowcount > 0

    async def update_assistant_tokens_overrides(
        self,
        *,
        user_id: str,
        model_overrides_json: str | None,
    ) -> AssistantTokensConnectionRow | None:
        tbl = schema.assistant_tokens_connections
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.user_id == user_id)
                .values(
                    model_overrides_json=model_overrides_json,
                    updated_at=now,
                )
            )
            if res.rowcount == 0:
                return None
            row = (
                await conn.execute(select(tbl).where(tbl.c.user_id == user_id))
            ).mappings().first()
            return _to_assistant_tokens(row) if row else None

    async def delete_assistant_tokens(
        self,
        *,
        user_id: str,
        expected_key_hash: str | None = None,
    ) -> tuple[AssistantTokensConnectionRow | None, bool]:
        tbl = schema.assistant_tokens_connections
        async with self._engine.begin() as conn:
            row = (
                await conn.execute(select(tbl).where(tbl.c.user_id == user_id))
            ).mappings().first()
            if row is None:
                return None, False
            current = _to_assistant_tokens(row)
            if expected_key_hash is not None and current.key_hash != expected_key_hash:
                return current, False
            res = await conn.execute(
                delete(tbl).where(
                    tbl.c.user_id == user_id,
                    tbl.c.key_hash == current.key_hash,
                )
            )
            return current, res.rowcount > 0

    # ------------------------------------------------------------------
    # Port Previews & per-user policy overrides (spec §5)
    # ------------------------------------------------------------------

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

    # ------------------------------------------------------------------
    # Runtime instance settings (key-value overrides in PG)
    # ------------------------------------------------------------------

    async def get_system_setting(self, key: str) -> Any | None:
        tbl = schema.system_settings
        async with self._engine.connect() as conn:
            raw = (await conn.execute(select(tbl.c.value_json).where(tbl.c.key == key))).scalar_one_or_none()
            if raw is None:
                return None
            return json.loads(str(raw))

    async def get_all_system_settings(self) -> dict[str, Any]:
        tbl = schema.system_settings
        async with self._engine.connect() as conn:
            rows = (await conn.execute(select(tbl.c.key, tbl.c.value_json))).all()
            return {str(k): json.loads(str(v)) for k, v in rows}

    async def set_system_setting(self, *, key: str, value: Any, updated_by: str) -> None:
        now = utc_now_iso()
        encoded = json.dumps(value, ensure_ascii=False)
        tbl = schema.system_settings
        async with self._engine.begin() as conn:
            existing = (await conn.execute(select(tbl.c.key).where(tbl.c.key == key))).scalar_one_or_none()
            if existing is None:
                await conn.execute(
                    insert(tbl).values(key=key, value_json=encoded, updated_by=updated_by, updated_at=now)
                )
            else:
                await conn.execute(
                    update(tbl).where(tbl.c.key == key).values(value_json=encoded, updated_by=updated_by, updated_at=now)
                )

    # ------------------------------------------------------------------
    # Device Sharing (`device_shares` & `device_share_invites`)
    # ------------------------------------------------------------------

    async def create_share_invite(
        self,
        *,
        device_id: str,
        owner_user_id: str,
        token_hash: str,
        invitee_email: str | None,
        role: str,
        max_uses: int,
        expires_at: int,
    ) -> DeviceShareInviteRow:
        invite_id = f"dsi_{secrets.token_hex(12)}"
        now = utc_now_iso()
        tbl = schema.device_share_invites
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(tbl).values(
                    id=invite_id,
                    device_id=device_id,
                    owner_user_id=owner_user_id,
                    token_hash=token_hash,
                    invitee_email=invitee_email,
                    role=role,
                    max_uses=max_uses,
                    use_count=0,
                    expires_at=expires_at,
                    revoked_at=None,
                    created_at=now,
                )
            )
        return DeviceShareInviteRow(
            id=invite_id,
            device_id=device_id,
            owner_user_id=owner_user_id,
            token_hash=token_hash,
            invitee_email=invitee_email,
            role=role,
            max_uses=max_uses,
            use_count=0,
            expires_at=expires_at,
            revoked_at=None,
            created_at=now,
        )

    async def list_active_share_invites_for_device(
        self,
        device_id: str,
        *,
        now_unix: int | None = None,
    ) -> list[DeviceShareInviteRow]:
        now_ts = int(now_unix if now_unix is not None else time.time())
        tbl = schema.device_share_invites
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(tbl)
                    .where(
                        tbl.c.device_id == device_id,
                        tbl.c.revoked_at.is_(None),
                        tbl.c.expires_at > now_ts,
                        tbl.c.use_count < tbl.c.max_uses,
                    )
                    .order_by(tbl.c.created_at.desc())
                )
            ).mappings().all()
            return [_to_share_invite(r) for r in rows]

    async def get_share_invite_by_token_hash(self, token_hash: str) -> DeviceShareInviteRow | None:
        tbl = schema.device_share_invites
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(tbl).where(tbl.c.token_hash == token_hash))
            ).mappings().first()
            return _to_share_invite(row) if row is not None else None

    async def revoke_share_invite(self, *, invite_id: str, device_id: str) -> bool:
        tbl = schema.device_share_invites
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(
                    tbl.c.id == invite_id,
                    tbl.c.device_id == device_id,
                    tbl.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            return int(res.rowcount or 0) > 0

    async def accept_share_invite(
        self,
        *,
        invite_id: str,
        device_id: str,
        owner_user_id: str,
        guest_user_id: str,
        role: str,
        now_unix: int | None = None,
    ) -> tuple[DeviceShareRow, bool]:
        """Atomically consume one invite use and create an active share (or return existing active share idempotently).

        Returns ``(share_row, created_new)``. Raises ``ConflictError`` if the invite was concurrently
        exhausted, expired, or revoked.
        """
        now_ts = int(now_unix if now_unix is not None else time.time())
        now_iso = utc_now_iso()
        shares_tbl = schema.device_shares
        inv_tbl = schema.device_share_invites
        async with self._engine.begin() as conn:
            existing = (
                await conn.execute(
                    select(shares_tbl).where(
                        shares_tbl.c.device_id == device_id,
                        shares_tbl.c.guest_user_id == guest_user_id,
                        shares_tbl.c.status == "active",
                    )
                )
            ).mappings().first()
            if existing is not None:
                return _to_device_share(existing), False

            consumed = await conn.execute(
                update(inv_tbl)
                .where(
                    inv_tbl.c.id == invite_id,
                    inv_tbl.c.revoked_at.is_(None),
                    inv_tbl.c.expires_at > now_ts,
                    inv_tbl.c.use_count < inv_tbl.c.max_uses,
                )
                .values(use_count=inv_tbl.c.use_count + 1)
            )
            if int(consumed.rowcount or 0) == 0:
                raise ConflictError("share invite has expired, been revoked, or reached its use limit")

            share_id = f"dsh_{secrets.token_hex(12)}"
            try:
                await conn.execute(
                    insert(shares_tbl).values(
                        id=share_id,
                        device_id=device_id,
                        owner_user_id=owner_user_id,
                        guest_user_id=guest_user_id,
                        role=role,
                        status="active",
                        created_at=now_iso,
                        revoked_at=None,
                        revoked_by=None,
                        device_revoked_at=None,
                    )
                )
            except IntegrityError:
                existing_after = (
                    await conn.execute(
                        select(shares_tbl).where(
                            shares_tbl.c.device_id == device_id,
                            shares_tbl.c.guest_user_id == guest_user_id,
                            shares_tbl.c.status == "active",
                        )
                    )
                ).mappings().first()
                if existing_after is not None:
                    return _to_device_share(existing_after), False
                raise
            return (
                DeviceShareRow(
                    id=share_id,
                    device_id=device_id,
                    owner_user_id=owner_user_id,
                    guest_user_id=guest_user_id,
                    role=role,
                    status="active",
                    created_at=now_iso,
                ),
                True,
            )

    async def get_active_share(self, *, device_id: str, guest_user_id: str) -> DeviceShareRow | None:
        s = schema.device_shares
        u = schema.users
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(s)
                    .select_from(s.join(u, u.c.id == s.c.owner_user_id))
                    .where(
                        s.c.device_id == device_id,
                        s.c.guest_user_id == guest_user_id,
                        s.c.status == "active",
                        u.c.disabled == 0,
                    )
                )
            ).mappings().first()
            return _to_device_share(row) if row is not None else None

    async def get_active_shared_device_for_user(
        self,
        *,
        device_id: str,
        guest_user_id: str,
    ) -> SharedDeviceRow | None:
        s = schema.device_shares
        d = schema.devices
        u = schema.users
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(
                        d.c.id.label("d_id"),
                        d.c.user_id.label("d_user_id"),
                        d.c.name.label("d_name"),
                        d.c.color.label("d_color"),
                        d.c.platform.label("d_platform"),
                        d.c.connector_version.label("d_connector_version"),
                        d.c.mode_hint.label("d_mode_hint"),
                        d.c.e2e_public_key_hint.label("d_e2e_public_key_hint"),
                        d.c.created_at.label("d_created_at"),
                        d.c.last_seen_at.label("d_last_seen_at"),
                        s.c.id.label("s_id"),
                        s.c.device_id.label("s_device_id"),
                        s.c.owner_user_id.label("s_owner_user_id"),
                        s.c.guest_user_id.label("s_guest_user_id"),
                        s.c.role.label("s_role"),
                        s.c.status.label("s_status"),
                        s.c.created_at.label("s_created_at"),
                        s.c.revoked_at.label("s_revoked_at"),
                        s.c.revoked_by.label("s_revoked_by"),
                        s.c.device_revoked_at.label("s_device_revoked_at"),
                        u.c.display_name.label("owner_display_name"),
                        u.c.email.label("owner_email"),
                    )
                    .select_from(
                        s.join(d, d.c.id == s.c.device_id).join(u, u.c.id == s.c.owner_user_id)
                    )
                    .where(
                        s.c.device_id == device_id,
                        s.c.guest_user_id == guest_user_id,
                        s.c.status == "active",
                        u.c.disabled == 0,
                    )
                )
            ).mappings().first()
            return _to_shared_device(row) if row is not None else None

    async def list_active_shared_devices_for_user(self, guest_user_id: str) -> list[SharedDeviceRow]:
        s = schema.device_shares
        d = schema.devices
        u = schema.users
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(
                        d.c.id.label("d_id"),
                        d.c.user_id.label("d_user_id"),
                        d.c.name.label("d_name"),
                        d.c.color.label("d_color"),
                        d.c.platform.label("d_platform"),
                        d.c.connector_version.label("d_connector_version"),
                        d.c.mode_hint.label("d_mode_hint"),
                        d.c.e2e_public_key_hint.label("d_e2e_public_key_hint"),
                        d.c.created_at.label("d_created_at"),
                        d.c.last_seen_at.label("d_last_seen_at"),
                        s.c.id.label("s_id"),
                        s.c.device_id.label("s_device_id"),
                        s.c.owner_user_id.label("s_owner_user_id"),
                        s.c.guest_user_id.label("s_guest_user_id"),
                        s.c.role.label("s_role"),
                        s.c.status.label("s_status"),
                        s.c.created_at.label("s_created_at"),
                        s.c.revoked_at.label("s_revoked_at"),
                        s.c.revoked_by.label("s_revoked_by"),
                        s.c.device_revoked_at.label("s_device_revoked_at"),
                        u.c.display_name.label("owner_display_name"),
                        u.c.email.label("owner_email"),
                    )
                    .select_from(
                        s.join(d, d.c.id == s.c.device_id).join(u, u.c.id == s.c.owner_user_id)
                    )
                    .where(
                        s.c.guest_user_id == guest_user_id,
                        s.c.status == "active",
                        u.c.disabled == 0,
                    )
                    .order_by(s.c.created_at.desc())
                )
            ).mappings().all()
            return [_to_shared_device(r) for r in rows]

    async def list_active_shares_for_device(self, device_id: str) -> list[DeviceShareMemberRow]:
        s = schema.device_shares
        u = schema.users
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(
                        s.c.id,
                        s.c.device_id,
                        s.c.owner_user_id,
                        s.c.guest_user_id,
                        s.c.role,
                        s.c.status,
                        s.c.created_at,
                        s.c.revoked_at,
                        s.c.revoked_by,
                        s.c.device_revoked_at,
                        u.c.email.label("guest_email"),
                        u.c.display_name.label("guest_display_name"),
                        u.c.avatar.label("guest_avatar"),
                    )
                    .select_from(s.join(u, u.c.id == s.c.guest_user_id))
                    .where(s.c.device_id == device_id, s.c.status == "active")
                    .order_by(s.c.created_at.asc())
                )
            ).mappings().all()
            return [
                DeviceShareMemberRow(
                    share=_to_device_share(r),
                    guest_email=r["guest_email"],
                    guest_display_name=str(r["guest_display_name"] or ""),
                    guest_avatar=r["guest_avatar"],
                )
                for r in rows
            ]

    async def list_active_guest_user_ids_for_device(self, device_id: str) -> list[str]:
        s = schema.device_shares
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(s.c.guest_user_id).where(s.c.device_id == device_id, s.c.status == "active")
                )
            ).scalars().all()
            return [str(uid) for uid in rows]

    async def get_share_by_id(self, share_id: str) -> DeviceShareRow | None:
        s = schema.device_shares
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(s).where(s.c.id == share_id))).mappings().first()
            return _to_device_share(row) if row is not None else None

    async def revoke_share(
        self,
        *,
        share_id: str,
        revoked_by: str,
        mark_device_revoked: bool = False,
    ) -> DeviceShareRow | None:
        s = schema.device_shares
        now = utc_now_iso()
        values: dict[str, Any] = {
            "status": "revoked",
            "revoked_at": now,
            "revoked_by": revoked_by,
        }
        if mark_device_revoked:
            values["device_revoked_at"] = now
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(s).where(s.c.id == share_id, s.c.status == "active").values(**values)
            )
            if int(res.rowcount or 0) == 0:
                return None
            row = (await conn.execute(select(s).where(s.c.id == share_id))).mappings().first()
            return _to_device_share(row) if row is not None else None

    async def list_pending_device_share_revocations(self, device_id: str) -> list[DeviceShareRow]:
        s = schema.device_shares
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(s)
                    .where(
                        s.c.device_id == device_id,
                        s.c.status == "revoked",
                        s.c.device_revoked_at.is_(None),
                    )
                    .order_by(s.c.revoked_at.asc())
                )
            ).mappings().all()
            return [_to_device_share(r) for r in rows]

    async def mark_share_device_revoked(self, share_id: str) -> None:
        s = schema.device_shares
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                update(s).where(s.c.id == share_id).values(device_revoked_at=now)
            )


def _to_user(row: Any) -> UserRow:
    raw_ent_json = row["entitlements_json"] if "entitlements_json" in row else None
    entitlements: EntitlementMap | None = None
    if raw_ent_json is not None:
        try:
            parsed = json.loads(str(raw_ent_json))
            entitlements = sanitize_entitlements(parsed) if isinstance(parsed, Mapping) else {}
        except (ValueError, TypeError):
            entitlements = {}
    return UserRow(
        id=str(row["id"]),
        password_hash=str(row["password_hash"]),
        role=str(row["role"]),
        disabled=bool(row["disabled"]),
        email=row["email"],
        display_name=str(row["display_name"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
        avatar=row["avatar"],
        plan=row["plan"] if "plan" in row else None,
        entitlements=entitlements,
        entitlements_synced_at=row["entitlements_synced_at"] if "entitlements_synced_at" in row else None,
    )


def _to_device(row: Any) -> DeviceRow:
    return DeviceRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        name=str(row["name"]),
        platform=str(row["platform"]),
        connector_version=str(row["connector_version"]),
        mode_hint=str(row["mode_hint"]),
        e2e_public_key_hint=row["e2e_public_key_hint"],
        created_at=str(row["created_at"]),
        last_seen_at=str(row["last_seen_at"]),
        color=row.get("color"),
    )


def _to_client(row: Any) -> ClientRow:
    return ClientRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        platform=str(row["platform"]),
        label=str(row["label"]),
        push_token=row["push_token"],
        created_at=str(row["created_at"]),
        last_seen_at=str(row["last_seen_at"]),
    )


def _to_refresh(row: Any) -> RefreshTokenRow:
    return RefreshTokenRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        client_id=str(row["client_id"]),
        access_level=str(row.get("access_level") or "full") if hasattr(row, "get") else str(row["access_level"]),
        token_hash=str(row["token_hash"]),
        expires_at=int(row["expires_at"]),
        revoked_at=row["revoked_at"],
        created_at=str(row["created_at"]),
    )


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


def _to_mcp_client(row: Any) -> McpClientRow:
    return McpClientRow(
        client_id=str(row["client_id"]),
        client_name=str(row["client_name"]),
        redirect_uris=list(json.loads(row["redirect_uris_json"])),
        client_secret_hash=row["client_secret_hash"],
        created_at=str(row["created_at"]),
    )


def _to_mcp_grant(row: Any) -> McpGrantRow:
    return McpGrantRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        client_id=str(row["client_id"]),
        client_name=str(row["client_name"]),
        scopes=list(json.loads(row["scopes_json"])),
        device_ids=list(json.loads(row["device_ids_json"])),
        access_token_hash=str(row["access_token_hash"]),
        expires_at=int(row["expires_at"]),
        revoked_at=row["revoked_at"],
        created_at=str(row["created_at"]),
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


def _to_assistant_conversation_meta(row: Any) -> AssistantConversationMetaRow:
    return AssistantConversationMetaRow(
        user_id=str(row["user_id"]),
        conversation_id=str(row["conversation_id"]),
        encrypted=bool(row["encrypted"]),
        title=row["title"],
        updated_at=int(row["updated_at"]),
        content_hash=str(row["content_hash"]),
        device=str(row["device"]),
        size_bytes=int(row["size_bytes"]),
        key_version=int(row["key_version"]) if row["key_version"] is not None else None,
        dek_epoch=int(row["dek_epoch"]) if row["dek_epoch"] is not None else None,
        encrypted_meta=row["encrypted_meta"],
        meta_nonce=row["meta_nonce"],
        server_updated_at=str(row["server_updated_at"]),
    )


def _to_assistant_conversation(row: Any) -> AssistantConversationRow:
    return AssistantConversationRow(
        user_id=str(row["user_id"]),
        conversation_id=str(row["conversation_id"]),
        encrypted=bool(row["encrypted"]),
        title=row["title"],
        updated_at=int(row["updated_at"]),
        content_hash=str(row["content_hash"]),
        device=str(row["device"]),
        size_bytes=int(row["size_bytes"]),
        key_version=int(row["key_version"]) if row["key_version"] is not None else None,
        dek_epoch=int(row["dek_epoch"]) if row["dek_epoch"] is not None else None,
        encrypted_meta=row["encrypted_meta"],
        meta_nonce=row["meta_nonce"],
        server_updated_at=str(row["server_updated_at"]),
        messages_json=row["messages_json"],
        settings_json=row["settings_json"],
        nonce=row["nonce"],
        ciphertext=row["ciphertext"],
    )


def _to_assistant_key_envelope(row: Any) -> AssistantKeyEnvelopeRow:
    return AssistantKeyEnvelopeRow(
        user_id=str(row["user_id"]),
        kdf=str(row["kdf"]),
        kdf_params=dict(json.loads(row["kdf_params_json"])),
        salt=str(row["salt"]),
        wrap_alg=str(row["wrap_alg"]),
        wrap_nonce=row["wrap_nonce"],
        wrapped_dek=str(row["wrapped_dek"]),
        key_version=int(row["key_version"]),
        dek_epoch=int(row["dek_epoch"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _to_assistant_tokens(row: Any) -> AssistantTokensConnectionRow:
    return AssistantTokensConnectionRow(
        user_id=str(row["user_id"]),
        key_enc=str(row["key_enc"]),
        key_hash=str(row["key_hash"]),
        key_prefix=str(row["key_prefix"]),
        refresh_enc=row["refresh_enc"],
        refreshed_at=int(row["refreshed_at"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
        tokens_url=row["tokens_url"],
        model_overrides_json=row["model_overrides_json"],
    )


def _to_user_model_provider(row: Any) -> UserModelProviderRow:
    return UserModelProviderRow(
        user_id=str(row["user_id"]),
        provider_id=str(row["provider_id"]),
        schema_version=int(row["schema_version"]) if row["schema_version"] is not None else 1,
        encrypted=bool(row["encrypted"]),
        deleted=bool(row["deleted"]),
        updated_at=int(row["updated_at"]),
        content_hash=str(row["content_hash"]),
        device=str(row["device"]),
        name=row["name"],
        base_url=row["base_url"],
        api_format=row["api_format"],
        api_key_enc=row["api_key_enc"],
        model=row["model"],
        models_json=row["models_json"],
        model_mode=row["model_mode"],
        endpoints_json=row["endpoints_json"],
        models_meta_json=row["models_meta_json"],
        models_fetched_at=int(row["models_fetched_at"]) if row["models_fetched_at"] is not None else None,
        key_version=int(row["key_version"]) if row["key_version"] is not None else None,
        dek_epoch=int(row["dek_epoch"]) if row["dek_epoch"] is not None else None,
        nonce=row["nonce"],
        ciphertext=row["ciphertext"],
        server_updated_at=str(row["server_updated_at"]),
    )


def _to_device_share(row: Any) -> DeviceShareRow:
    return DeviceShareRow(
        id=str(row["id"]),
        device_id=str(row["device_id"]),
        owner_user_id=str(row["owner_user_id"]),
        guest_user_id=str(row["guest_user_id"]),
        role=str(row["role"]),
        status=str(row["status"]),
        created_at=str(row["created_at"]),
        revoked_at=row["revoked_at"],
        revoked_by=row["revoked_by"],
        device_revoked_at=row["device_revoked_at"],
    )


def _to_shared_device(row: Any) -> SharedDeviceRow:
    device = DeviceRow(
        id=str(row["d_id"]),
        user_id=str(row["d_user_id"]),
        name=str(row["d_name"]),
        platform=str(row["d_platform"]),
        connector_version=str(row["d_connector_version"]),
        mode_hint=str(row["d_mode_hint"]),
        e2e_public_key_hint=row["d_e2e_public_key_hint"],
        created_at=str(row["d_created_at"]),
        last_seen_at=str(row["d_last_seen_at"]),
        color=row["d_color"],
    )
    share = DeviceShareRow(
        id=str(row["s_id"]),
        device_id=str(row["s_device_id"]),
        owner_user_id=str(row["s_owner_user_id"]),
        guest_user_id=str(row["s_guest_user_id"]),
        role=str(row["s_role"]),
        status=str(row["s_status"]),
        created_at=str(row["s_created_at"]),
        revoked_at=row["s_revoked_at"],
        revoked_by=row["s_revoked_by"],
        device_revoked_at=row["s_device_revoked_at"],
    )
    owner_display = str(row["owner_display_name"] or row["owner_email"] or "")
    return SharedDeviceRow(
        device=device,
        share=share,
        owner_display_name=owner_display,
    )


def _to_share_invite(row: Any) -> DeviceShareInviteRow:
    return DeviceShareInviteRow(
        id=str(row["id"]),
        device_id=str(row["device_id"]),
        owner_user_id=str(row["owner_user_id"]),
        token_hash=str(row["token_hash"]),
        invitee_email=row["invitee_email"],
        role=str(row["role"]),
        max_uses=int(row["max_uses"]),
        use_count=int(row["use_count"]),
        expires_at=int(row["expires_at"]),
        revoked_at=row["revoked_at"],
        created_at=str(row["created_at"]),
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
