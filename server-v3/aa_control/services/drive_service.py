"""Cloud Drive domain service: presigned S3 upload/download orchestration, virtual folder
namespace, per-user quota/retention enforcement, short share links (max 10 active per file),
and account-wide transfer progress tracking.

Invariants:
- Zero-plaintext-metadata for `account_dek` and `ephemeral_key` encryption modes: omits
  plaintext `filename`/`mime_type`, validates `encryption_nonce`, and forces S3
  `Content-Type` to `application/octet-stream`.
- Quota checks sum `used_bytes + reserved_bytes + req.size_bytes` before issuing SigV4
  presigned PUT URLs (which sign exact `Content-Length`).

Gotchas:
- Upload destination paths resolve on `create_upload` and settle again on completion to
  handle concurrent renames; expired pending uploads must release reserved quota.
"""

from __future__ import annotations

import secrets
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, Literal

from loguru import logger

from aa_control.core.config import ControlSettings
from aa_control.core.drive import (
    DRIVE_ROOT,
    NONCE_B64_RE,
    ORCHES_FOLDER,
    DrivePolicyOverride,
    default_transfer_path,
    drive_basename,
    format_drive_ref,
    is_orches_path,
    is_within_drive_path,
    join_drive_path,
    normalize_drive_path,
    normalize_vfs_path,
    orches_drive_path,
    parse_drive_ref,
    resolve_drive_policy,
    safe_drive_name,
    sanitize_filename,
    system_folder_kind,
)
from aa_control.core.entitlements import merge_entitlements
from aa_control.core.errors import (
    ConflictError,
    ForbiddenError,
    NotFoundError,
    PayloadTooLargeError,
    RateLimitError,
    UpstreamUnavailableError,
    ValidationError,
)
from aa_control.core.models import (
    AdminDrivePolicyResponse,
    CompleteDriveUploadRequest,
    CreateDriveFolderRequest,
    CreateDriveShareLinkRequest,
    CreateDriveUploadRequest,
    CreateDriveUploadResponse,
    DriveConflictPolicy,
    DriveDownloadUrlResponse,
    DriveEntriesResponse,
    DriveFileView,
    DriveFolderDeleteResponse,
    DriveFolderMoveResponse,
    DriveFolderView,
    DrivePolicyOverrideView,
    DrivePurpose,
    DriveQuotaView,
    DriveResolveResponse,
    DriveShareLinkView,
    DriveTransferSourceKind,
    DriveTransferTaskView,
    ListDriveFilesResponse,
    ListDriveShareLinksResponse,
    ListDriveTransfersResponse,
    MoveDriveEntryRequest,
    ReportDriveTransferProgressRequest,
    UpdateDrivePolicyRequest,
)
from aa_control.core.utc import unix_ms_to_iso, utc_now
from aa_control.infra.db.repositories import (
    ControlRepository,
    DriveFileRow,
    DriveFolderRow,
    DrivePolicyRow,
    DriveShareLinkRow,
)
from aa_control.infra.object_store import ObjectStorePort
from aa_control.infra.redis_store import (
    DRIVE_TRANSFERS_ACTIVE_STATUSES,
    DriveTransferEventSubscription,
    RedisControlStore,
)


@dataclass(frozen=True)
class DriveCaller:
    """Authenticated caller for cloud drive endpoints (end-user Bearer JWT or Connector device)."""

    user_id: str
    actor: str
    device_id: str | None = None
    is_admin: bool = False
    entitlements: Mapping[str, Any] | None = None


def _file_view(row: DriveFileRow) -> DriveFileView:
    return DriveFileView(
        id=row.id,
        purpose=row.purpose,  # type: ignore[arg-type]
        status=row.status,  # type: ignore[arg-type]
        size_bytes=row.size_bytes,
        sha256=row.sha256,
        etag=row.etag,
        filename=row.filename,
        mime_type=row.mime_type,
        vfs_path=row.vfs_path,
        path=row.path,
        name=drive_basename(row.path),
        parent_path=row.parent_path,
        ref=format_drive_ref(row.path),
        managed=is_orches_path(row.path),
        encryption_mode=row.encryption_mode,  # type: ignore[arg-type]
        encryption_nonce=row.encryption_nonce,
        encryption_key_version=row.encryption_key_version,
        encrypted_meta=row.encrypted_meta,
        source_device_id=row.source_device_id,
        ttl_seconds=row.ttl_seconds,
        created_at=row.created_at,
        completed_at=row.completed_at,
        expires_at=unix_ms_to_iso(row.expires_at * 1000),
    )


def _folder_view(row: DriveFolderRow) -> DriveFolderView:
    return DriveFolderView(
        id=row.id,
        path=row.path,
        name=drive_basename(row.path),
        parent_path=row.parent_path,
        ref=format_drive_ref(row.path),
        system=system_folder_kind(row.path),  # type: ignore[arg-type]
        managed=is_orches_path(row.path),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _managed_error(path: str) -> ConflictError:
    return ConflictError(
        f"{ORCHES_FOLDER} is Orches' workspace and only Orches' own sync writes there ({path})",
        code="drive_managed_path",
    )


# Objects removed right away after a delete; anything beyond waits for the cleanup worker.
_IMMEDIATE_PURGE_LIMIT = 100
MAX_ACTIVE_SHARE_LINKS_PER_FILE = 10
_SHORT_CODE_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
_SHORT_CODE_LENGTH = 12


def _generate_short_code() -> str:
    return "".join(secrets.choice(_SHORT_CODE_ALPHABET) for _ in range(_SHORT_CODE_LENGTH))


def _is_valid_short_code(code: str) -> bool:
    return 8 <= len(code) <= 32 and all(ch in _SHORT_CODE_ALPHABET for ch in code)


def _share_link_view(row: DriveShareLinkRow, *, base_url: str) -> DriveShareLinkView:
    return DriveShareLinkView(
        id=row.id,
        file_id=row.file_id,
        code=row.code,
        url=f"{base_url.rstrip('/')}/d/{row.code}",
        expires_at=unix_ms_to_iso(row.expires_at * 1000),
        download_count=row.download_count,
        last_downloaded_at=row.last_downloaded_at,
        created_at=row.created_at,
    )


def _policy_override_view(row: DrivePolicyRow | None) -> DrivePolicyOverrideView | None:
    if row is None:
        return None
    return DrivePolicyOverrideView(
        quota_bytes=row.quota_bytes,
        max_file_bytes=row.max_file_bytes,
        default_ttl_seconds=row.default_ttl_seconds,
        max_ttl_seconds=row.max_ttl_seconds,
        updated_by=row.updated_by,
        updated_at=row.updated_at,
    )


def _to_override(row: DrivePolicyRow | None) -> DrivePolicyOverride | None:
    if row is None:
        return None
    return DrivePolicyOverride(
        quota_bytes=row.quota_bytes,
        max_file_bytes=row.max_file_bytes,
        default_ttl_seconds=row.default_ttl_seconds,
        max_ttl_seconds=row.max_ttl_seconds,
    )


class DriveService:
    """Quota-limited cloud drive & large-file S3 presigned transfer orchestration."""

    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        object_store: ObjectStorePort | None = None,
        clock: Callable[[], int] | None = None,
    ) -> None:
        self._settings = settings
        self._repo = repo
        self._redis = redis_store
        self._objects = object_store
        self._now = clock or (lambda: int(utc_now().timestamp()))

    @property
    def enabled(self) -> bool:
        return self._objects is not None

    @property
    def sse_heartbeat_seconds(self) -> float:
        return float(getattr(self._settings, "assistant_sse_heartbeat_seconds", 15.0))

    def _now_ms(self) -> int:
        return int(self._now() * 1000)

    async def _best_effort_device_name(self, device_id: str | None) -> str | None:
        if not device_id:
            return None
        try:
            dev = await self._repo.get_device(device_id)
            return dev.name if dev is not None else None
        except Exception:  # noqa: BLE001
            return None

    async def _seed_transfer_record(
        self,
        *,
        caller: DriveCaller,
        req: CreateDriveUploadRequest,
        row: DriveFileRow,
    ) -> None:
        if row.purpose == "assistant_vfs":
            return
        now_ms = self._now_ms()
        is_encrypted = row.encryption_mode != "none"
        source_device_id = (req.source_device_id or caller.device_id or "").strip() or None
        source_kind: DriveTransferSourceKind = (
            req.source_kind
            if req.source_kind is not None
            else ("device" if source_device_id else "browser")
        )
        source_device_name = (req.source_device_name or "").strip() or None
        if source_device_name is None and source_device_id is not None:
            source_device_name = await self._best_effort_device_name(source_device_id)

        record = DriveTransferTaskView(
            id=row.id,
            file_id=row.id,
            name=None if is_encrypted else (row.filename or drive_basename(row.path)),
            encrypted=is_encrypted,
            folder=row.parent_path or DRIVE_ROOT,
            drive_path=None if is_encrypted else row.path,
            size_bytes=row.size_bytes,
            transferred_bytes=0,
            bytes_per_second=None,
            status="uploading",
            source_kind=source_kind,
            source_device_id=source_device_id,
            source_device_name=source_device_name,
            source_path=None if is_encrypted else ((req.source_path or "").strip() or None),
            error=None,
            created_at_ms=now_ms,
            updated_at_ms=now_ms,
            completed_at_ms=None,
        )
        try:
            await self._redis.upsert_drive_transfer(caller.user_id, record.model_dump())
        except Exception:  # noqa: BLE001
            logger.debug("drive transfer ledger seed failed for {}", row.id)

    async def report_upload_progress(
        self,
        *,
        caller: DriveCaller,
        file_id: str,
        req: ReportDriveTransferProgressRequest,
    ) -> DriveTransferTaskView:
        existing = await self._redis.get_drive_transfer(caller.user_id, file_id)
        if existing is None:
            row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)
            if row.purpose == "assistant_vfs":
                raise ValidationError("assistant_vfs uploads are not tracked in drive transfers")
            is_encrypted = row.encryption_mode != "none"
            now_ms = self._now_ms()
            existing = DriveTransferTaskView(
                id=row.id,
                file_id=row.id,
                name=None if is_encrypted else (row.filename or drive_basename(row.path)),
                encrypted=is_encrypted,
                folder=row.parent_path or DRIVE_ROOT,
                drive_path=None if is_encrypted else row.path,
                size_bytes=row.size_bytes,
                transferred_bytes=0,
                bytes_per_second=None,
                status="done" if row.status == "ready" else "uploading",
                source_kind="device" if (row.source_device_id or caller.device_id) else "browser",
                source_device_id=row.source_device_id or caller.device_id,
                source_device_name=await self._best_effort_device_name(row.source_device_id or caller.device_id),
                source_path=None,
                error=None,
                created_at_ms=now_ms,
                updated_at_ms=now_ms,
                completed_at_ms=now_ms if row.status == "ready" else None,
            ).model_dump()

        if existing.get("status") not in DRIVE_TRANSFERS_ACTIVE_STATUSES:
            return DriveTransferTaskView.model_validate(existing)

        total = int(existing.get("size_bytes") or 0)
        if req.total_bytes is not None and req.total_bytes > 0:
            total = req.total_bytes
        transferred = max(0, int(req.transferred_bytes))
        if total > 0:
            transferred = min(total, transferred)

        now_ms = self._now_ms()
        updated = {
            **existing,
            "status": req.phase,
            "size_bytes": total,
            "transferred_bytes": transferred,
            "bytes_per_second": req.bytes_per_second,
            "updated_at_ms": now_ms,
        }
        view = DriveTransferTaskView.model_validate(updated)
        await self._redis.upsert_drive_transfer(caller.user_id, view.model_dump())
        return view

    async def list_transfers(self, *, caller: DriveCaller) -> ListDriveTransfersResponse:
        rows = await self._redis.list_drive_transfers(caller.user_id, now_ms=self._now_ms())
        items: list[DriveTransferTaskView] = []
        for raw in rows:
            try:
                items.append(DriveTransferTaskView.model_validate(raw))
            except Exception:  # noqa: BLE001
                continue
        return ListDriveTransfersResponse(transfers=items)

    async def dismiss_transfer(self, *, caller: DriveCaller, file_id: str) -> bool:
        return await self._redis.delete_drive_transfer(caller.user_id, file_id)

    async def clear_finished_transfers(self, *, caller: DriveCaller) -> int:
        removed = await self._redis.clear_finished_drive_transfers(caller.user_id)
        return len(removed)

    @asynccontextmanager
    async def open_transfer_events(self, user_id: str) -> AsyncIterator[DriveTransferEventSubscription]:
        async with self._redis.open_drive_transfer_events(user_id) as sub:
            yield sub

    def _require_store(self) -> ObjectStorePort:
        if self._objects is None:
            raise UpstreamUnavailableError(
                "cloud drive object storage is not configured",
                code="drive_not_configured",
            )
        return self._objects

    async def _effective_entitlements(
        self,
        user_id: str,
        direct_entitlements: Mapping[str, Any] | None,
    ) -> dict[str, Any]:
        if direct_entitlements is not None:
            return merge_entitlements(self._settings.default_entitlements, direct_entitlements)
        user = await self._repo.get_user_by_id(user_id)
        return merge_entitlements(
            self._settings.default_entitlements,
            user.entitlements if user is not None else None,
        )

    async def get_quota(
        self,
        *,
        user_id: str,
        entitlements: Mapping[str, Any] | None = None,
    ) -> DriveQuotaView:
        now = self._now()
        override_row = await self._repo.get_drive_policy(user_id)
        merged_ent = await self._effective_entitlements(user_id, entitlements)
        policy = resolve_drive_policy(
            defaults=self._settings.drive.policy_defaults(),
            entitlements=merged_ent,
            override=_to_override(override_row),
        )
        usage = await self._repo.get_drive_usage(user_id, now_ts=now)
        remaining: int | None = None
        if policy.quota_bytes is not None:
            remaining = max(0, policy.quota_bytes - usage.used_bytes - usage.reserved_bytes)
        return DriveQuotaView(
            enabled=self.enabled,
            rpc_direct_max_bytes=policy.rpc_direct_max_bytes,
            quota_bytes=policy.quota_bytes,
            used_bytes=usage.used_bytes,
            reserved_bytes=usage.reserved_bytes,
            remaining_bytes=remaining,
            max_file_bytes=policy.max_file_bytes,
            default_ttl_seconds=policy.default_ttl_seconds,
            max_ttl_seconds=policy.max_ttl_seconds,
            file_count=usage.file_count,
            policy_source=policy.source,
        )

    async def create_upload(
        self,
        *,
        caller: DriveCaller,
        req: CreateDriveUploadRequest,
    ) -> CreateDriveUploadResponse:
        store = self._require_store()
        now = self._now()

        # 1. Validate encryption metadata & enforce zero-plaintext-metadata invariant for encrypted modes.
        filename: str | None = None
        mime_type: str | None = None
        encryption_nonce: str | None = None
        encryption_key_version: int | None = None
        encrypted_meta: str | None = None

        if req.encryption_mode == "account_dek":
            if not req.encryption_nonce or not NONCE_B64_RE.match(req.encryption_nonce):
                raise ValidationError("account_dek encryption requires a valid encryption_nonce")
            if req.encryption_key_version is None or req.encryption_key_version < 1:
                raise ValidationError("account_dek encryption requires encryption_key_version >= 1")
            if not req.encrypted_meta or not req.encrypted_meta.strip():
                raise ValidationError("account_dek encryption requires encrypted_meta")
            encryption_nonce = req.encryption_nonce
            encryption_key_version = req.encryption_key_version
            encrypted_meta = req.encrypted_meta.strip()
        elif req.encryption_mode == "ephemeral_key":
            if not req.encryption_nonce or not NONCE_B64_RE.match(req.encryption_nonce):
                raise ValidationError("ephemeral_key encryption requires a valid encryption_nonce")
            encryption_nonce = req.encryption_nonce
            encrypted_meta = req.encrypted_meta.strip() if req.encrypted_meta and req.encrypted_meta.strip() else None
        else:
            filename = sanitize_filename(req.filename)
            mime_type = req.mime_type.strip()[:128] if req.mime_type and req.mime_type.strip() else None

        # 2. Validate VFS path rules.
        vfs_path: str | None = None
        if req.purpose == "assistant_vfs":
            if req.vfs_path is not None:
                vfs_path = normalize_vfs_path(req.vfs_path)
            elif req.encryption_mode == "none":
                raise ValidationError("vfs_path is required for unencrypted assistant_vfs uploads")

        # 2b. Decide where the file lands in the drive filesystem (settled again on completion).
        file_id = f"drv_{secrets.token_hex(12)}"
        target_path, on_conflict = await self._upload_target(
            caller=caller,
            req=req,
            file_id=file_id,
            filename=filename,
            vfs_path=vfs_path,
            now=now,
        )
        if req.purpose == "transfer" and req.encryption_mode == "none" and (filename is not None or req.path):
            # A plaintext transfer file is downloaded under the name it has in the drive.
            filename = drive_basename(target_path)

        # 3. Resolve effective policy and enforce single-file limit, total quota, and TTL cap.
        override_row = await self._repo.get_drive_policy(caller.user_id)
        merged_ent = await self._effective_entitlements(caller.user_id, caller.entitlements)
        policy = resolve_drive_policy(
            defaults=self._settings.drive.policy_defaults(),
            entitlements=merged_ent,
            override=_to_override(override_row),
        )

        if policy.max_file_bytes is not None and req.size_bytes > policy.max_file_bytes:
            raise PayloadTooLargeError(
                f"file size {req.size_bytes} exceeds maximum allowed ({policy.max_file_bytes} bytes)",
                code="file_too_large",
            )

        ttl_seconds = policy.default_ttl_seconds if req.ttl_seconds is None else req.ttl_seconds
        if ttl_seconds > policy.max_ttl_seconds:
            raise ValidationError(
                f"ttl_seconds {ttl_seconds} exceeds maximum allowed ({policy.max_ttl_seconds} seconds)"
            )

        # 4. Atomically enforce quota and reserve the pending metadata row inside a single DB transaction,
        # then issue the SigV4 presigned PUT URL outside the DB transaction/lock.
        object_key = store.build_object_key(user_id=caller.user_id, purpose=req.purpose, file_id=file_id)
        upload_ttl = self._settings.drive.upload_url_ttl_seconds
        upload_content_type = mime_type if req.encryption_mode == "none" else "application/octet-stream"
        row = await self._repo.create_drive_file(
            file_id=file_id,
            user_id=caller.user_id,
            purpose=req.purpose,
            object_key=object_key,
            size_bytes=req.size_bytes,
            sha256=req.sha256,
            filename=filename,
            mime_type=mime_type,
            vfs_path=vfs_path,
            path=target_path,
            on_conflict=on_conflict,
            encryption_mode=req.encryption_mode,
            encryption_nonce=encryption_nonce,
            encryption_key_version=encryption_key_version,
            encrypted_meta=encrypted_meta,
            source_device_id=caller.device_id,
            ttl_seconds=ttl_seconds,
            upload_expires_at=now + upload_ttl,
            expires_at=now + ttl_seconds,
            quota_bytes=policy.quota_bytes,
            now_ts=now,
            clock=self._now,
        )
        try:
            upload_target = await store.presign_upload(
                object_key=object_key,
                size_bytes=req.size_bytes,
                content_type=upload_content_type,
                expires_seconds=upload_ttl,
            )
        except Exception:
            try:
                await self._repo.delete_drive_file(row.id, expected_status="pending")
            except Exception:  # noqa: BLE001
                logger.warning("failed to release pending drive reservation {} after presign failure", row.id)
            raise
        await self._seed_transfer_record(caller=caller, req=req, row=row)
        return CreateDriveUploadResponse(file=_file_view(row), upload=upload_target)

    async def complete_upload(
        self,
        *,
        caller: DriveCaller,
        file_id: str,
        req: CompleteDriveUploadRequest,
    ) -> DriveFileView:
        store = self._require_store()
        now = self._now()
        row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)

        if row.status == "ready":
            if row.expires_at <= now:
                raise NotFoundError("file has expired")
            return _file_view(row)

        if row.upload_expires_at <= now:
            claimed = await self._repo.claim_pending_drive_file_for_abort(
                file_id=row.id,
                user_id=caller.user_id,
                require_expired=True,
                clock=self._now,
            )
            if claimed is not None:
                await self._purge_objects([claimed])
            raise ValidationError("upload reservation has expired", code="upload_expired")

        head = await store.head_object(row.object_key)
        if head is None:
            raise ValidationError("uploaded object not found in storage", code="upload_not_found")
        if head.size_bytes != row.size_bytes:
            claimed = await self._repo.claim_pending_drive_file_for_abort(
                file_id=row.id,
                user_id=caller.user_id,
            )
            if claimed is not None:
                await self._purge_objects([claimed])
            raise ValidationError(
                f"uploaded object size mismatch (expected {row.size_bytes}, got {head.size_bytes})",
                code="upload_size_mismatch",
            )

        orches = row.purpose == "assistant_vfs"
        if orches and req.on_conflict is not None:
            raise ValidationError(
                "assistant_vfs uploads settle their path by vfs_path; on_conflict is not accepted",
                code="drive_invalid_path",
            )
        policy = req.on_conflict or row.on_conflict or ("replace" if orches and row.vfs_path else "rename")
        placement = await self._repo.place_drive_file(
            file_id=row.id,
            user_id=caller.user_id,
            on_conflict=policy,
            # An Orches file whose mirrored path is blocked (a folder there, a file above it) still syncs.
            fallback_path=join_drive_path(ORCHES_FOLDER, row.id) if orches else None,
            etag=head.etag or req.etag,
            rename_filename=(row.purpose == "transfer" and row.encryption_mode == "none" and row.filename is not None),
            # Overwriting an Orches vfs_path supersedes its older versions; their objects are reclaimed now.
            supersede_vfs_path=row.vfs_path if orches else None,
            clock=self._now,
        )
        if placement is None:
            raise NotFoundError(f"file {file_id} not found")
        if placement.already_ready:
            if placement.expired:
                raise NotFoundError("file has expired")
            return _file_view(placement.file)
        if placement.expired:
            await self._purge_objects([placement.file])
            raise ValidationError("upload reservation has expired", code="upload_expired")
        updated = placement.file
        await self._purge_objects(placement.superseded)

        await self._repo.record_audit(
            user_id=caller.user_id,
            actor=caller.actor,
            action="drive.upload_complete",
            device_id=caller.device_id,
            metadata={
                "file_id": updated.id,
                "purpose": updated.purpose,
                "size_bytes": updated.size_bytes,
                "encryption_mode": updated.encryption_mode,
            },
        )
        if updated.purpose != "assistant_vfs":
            try:
                now_ms = self._now_ms()
                existing = await self._redis.get_drive_transfer(caller.user_id, updated.id)
                is_encrypted = updated.encryption_mode != "none"
                done_device_id = (
                    (existing.get("source_device_id") if existing else None)
                    or updated.source_device_id
                    or caller.device_id
                )
                done_device_name = (
                    existing.get("source_device_name") if existing else None
                ) or await self._best_effort_device_name(done_device_id)
                done_record = DriveTransferTaskView(
                    id=updated.id,
                    file_id=updated.id,
                    name=None if is_encrypted else (updated.filename or drive_basename(updated.path)),
                    encrypted=is_encrypted,
                    folder=updated.parent_path or (existing.get("folder") if existing else DRIVE_ROOT) or DRIVE_ROOT,
                    drive_path=None if is_encrypted else updated.path,
                    size_bytes=updated.size_bytes,
                    transferred_bytes=updated.size_bytes,
                    bytes_per_second=None,
                    status="done",
                    source_kind=(existing.get("source_kind") if existing else None)
                    or ("device" if done_device_id else "browser"),
                    source_device_id=done_device_id,
                    source_device_name=done_device_name,
                    source_path=None if is_encrypted else (existing.get("source_path") if existing else None),
                    error=None,
                    created_at_ms=int(existing.get("created_at_ms") or now_ms) if existing else now_ms,
                    updated_at_ms=now_ms,
                    completed_at_ms=now_ms,
                )
                await self._redis.upsert_drive_transfer(caller.user_id, done_record.model_dump())
            except Exception:  # noqa: BLE001
                logger.debug("drive transfer ledger complete failed for {}", updated.id)
        return _file_view(updated)

    async def list_files(
        self,
        *,
        caller: DriveCaller,
        purpose: DrivePurpose | None = None,
        vfs_prefix: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> ListDriveFilesResponse:
        now = self._now()
        cleaned_prefix: str | None = None
        if vfs_prefix is not None and vfs_prefix.strip():
            cleaned_prefix = normalize_vfs_path(vfs_prefix)
        rows = await self._repo.list_drive_files(
            caller.user_id,
            now_ts=now,
            purpose=purpose,
            vfs_prefix=cleaned_prefix,
            limit=max(1, min(200, limit)),
            offset=max(0, offset),
        )
        quota = await self.get_quota(user_id=caller.user_id, entitlements=caller.entitlements)
        return ListDriveFilesResponse(files=[_file_view(r) for r in rows], quota=quota)

    async def get_file(self, *, caller: DriveCaller, file_id: str) -> DriveFileView:
        now = self._now()
        row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)
        if row.status != "ready" or row.expires_at <= now:
            raise NotFoundError(f"file {file_id} is unavailable or expired")
        return _file_view(row)

    async def create_download_url(
        self,
        *,
        caller: DriveCaller,
        file_id: str,
    ) -> DriveDownloadUrlResponse:
        store = self._require_store()
        now = self._now()
        row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)
        if row.status != "ready" or row.expires_at <= now:
            raise NotFoundError(f"file {file_id} is unavailable or expired")
        is_plain = row.encryption_mode == "none"
        target = await store.presign_download(
            object_key=row.object_key,
            filename=row.filename if is_plain else None,
            content_type=(row.mime_type if is_plain else "application/octet-stream"),
            expires_seconds=self._settings.drive.download_url_ttl_seconds,
        )
        return DriveDownloadUrlResponse(file=_file_view(row), download=target)

    def _short_link_base(self, origin_fallback: str) -> str:
        return (self._settings.web_origin or self._settings.public_origin or origin_fallback).rstrip("/")

    async def list_share_links(
        self,
        *,
        caller: DriveCaller,
        file_id: str,
        origin_fallback: str,
    ) -> ListDriveShareLinksResponse:
        now = self._now()
        row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)
        if row.status != "ready" or row.expires_at <= now:
            raise NotFoundError(f"file {file_id} is unavailable or expired")
        links = await self._repo.list_active_drive_share_links(
            user_id=caller.user_id,
            file_id=row.id,
            now_ts=now,
        )
        base = self._short_link_base(origin_fallback)
        return ListDriveShareLinksResponse(links=[_share_link_view(link, base_url=base) for link in links])

    async def create_share_link(
        self,
        *,
        caller: DriveCaller,
        file_id: str,
        req: CreateDriveShareLinkRequest,
        origin_fallback: str,
    ) -> DriveShareLinkView:
        self._require_store()
        now = self._now()
        row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)
        if row.status != "ready" or row.expires_at <= now:
            raise NotFoundError(f"file {file_id} is unavailable or expired")
        if row.encryption_mode != "none":
            raise ValidationError(
                "encrypted drive files cannot have public download links",
                code="drive_encrypted_file_no_public_link",
            )
        existing = await self._repo.list_active_drive_share_links(
            user_id=caller.user_id,
            file_id=row.id,
            now_ts=now,
        )
        if len(existing) >= MAX_ACTIVE_SHARE_LINKS_PER_FILE:
            raise ForbiddenError(
                f"maximum {MAX_ACTIVE_SHARE_LINKS_PER_FILE} active download links allowed per file",
                code="drive_share_link_limit_reached",
            )

        effective_expires_at = (
            row.expires_at
            if req.expires_in_seconds is None
            else min(row.expires_at, now + int(req.expires_in_seconds))
        )
        if effective_expires_at <= now:
            raise ValidationError("file expires too soon to create a download link", code="drive_file_expired")

        created: DriveShareLinkRow | None = None
        last_exc: Exception | None = None
        for _ in range(5):
            code = _generate_short_code()
            try:
                created = await self._repo.create_drive_share_link(
                    file_id=row.id,
                    user_id=caller.user_id,
                    code=code,
                    expires_at=effective_expires_at,
                )
                break
            except Exception as exc:  # noqa: BLE001
                last_exc = exc
                existing_code = await self._repo.get_drive_share_link_by_code(code)
                if existing_code is not None:
                    continue
                raise
        if created is None:
            raise ConflictError("failed to allocate unique short link code") from last_exc

        await self._repo.record_audit(
            user_id=caller.user_id,
            actor=caller.actor,
            action="drive.share_link_create",
            device_id=caller.device_id,
            metadata={
                "file_id": row.id,
                "link_id": created.id,
                "expires_at": created.expires_at,
            },
        )
        return _share_link_view(created, base_url=self._short_link_base(origin_fallback))

    async def revoke_share_link(
        self,
        *,
        caller: DriveCaller,
        file_id: str,
        link_id: str,
    ) -> bool:
        row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)
        revoked = await self._repo.revoke_drive_share_link(
            link_id=link_id,
            file_id=row.id,
            user_id=caller.user_id,
        )
        if not revoked:
            raise NotFoundError(f"download link {link_id} not found", code="drive_share_link_not_found")
        await self._repo.record_audit(
            user_id=caller.user_id,
            actor=caller.actor,
            action="drive.share_link_revoke",
            device_id=caller.device_id,
            metadata={"file_id": row.id, "link_id": link_id},
        )
        return True

    async def resolve_public_download_link(
        self,
        *,
        code: str,
        client_ip: str,
        increment_count: bool = True,
    ) -> str:
        allowed = await self._redis.check_rate_limit(
            bucket=f"drive-public-dl:{client_ip or 'unknown'}",
            limit=60,
            window_seconds=60,
        )
        if not allowed:
            raise RateLimitError("too many download link requests; please try again shortly")

        cleaned = code.strip()
        if not _is_valid_short_code(cleaned):
            raise NotFoundError("download link not found or expired", code="drive_share_link_invalid")

        store = self._require_store()
        now = self._now()
        link = await self._repo.get_drive_share_link_by_code(cleaned)
        if link is None or link.revoked_at is not None or link.expires_at <= now:
            raise NotFoundError("download link not found or expired", code="drive_share_link_invalid")

        row = await self._repo.get_drive_file(link.file_id)
        if row is None or row.status != "ready" or row.expires_at <= now or row.encryption_mode != "none":
            raise NotFoundError("download link not found or expired", code="drive_share_link_invalid")

        remaining = max(30, min(link.expires_at, row.expires_at) - now)
        presign_ttl = min(self._settings.drive.download_url_ttl_seconds, remaining)
        target = await store.presign_download(
            object_key=row.object_key,
            filename=row.filename,
            content_type=row.mime_type or "application/octet-stream",
            expires_seconds=presign_ttl,
        )
        if increment_count:
            await self._repo.record_drive_share_link_download(link.id)
        return target.url

    async def delete_file(
        self,
        *,
        caller: DriveCaller,
        file_id: str,
        reason: Literal["cancelled", "failed"] | None = None,
        error: str | None = None,
    ) -> bool:
        """Delete one file (or abandon a pending upload). It disappears at once; its object is removed right away
        when storage answers, otherwise by the cleanup worker."""
        row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)
        was_pending = row.status == "pending"
        deleted = await self._repo.mark_drive_files_deleted([row.id], user_id=caller.user_id) > 0
        if deleted:
            await self._purge_objects([row])
            await self._repo.record_audit(
                user_id=caller.user_id,
                actor=caller.actor,
                action="drive.delete",
                device_id=caller.device_id,
                metadata={"file_id": row.id, "purpose": row.purpose, "size_bytes": row.size_bytes},
            )
            if was_pending and row.purpose != "assistant_vfs":
                try:
                    existing = await self._redis.get_drive_transfer(caller.user_id, row.id)
                    if existing is not None and existing.get("status") in DRIVE_TRANSFERS_ACTIVE_STATUSES:
                        now_ms = self._now_ms()
                        terminal_status = "failed" if reason == "failed" else "cancelled"
                        clean_error = (error or "").strip()[:500] or None
                        updated = {
                            **existing,
                            "status": terminal_status,
                            "bytes_per_second": None,
                            "error": clean_error if terminal_status == "failed" else None,
                            "updated_at_ms": now_ms,
                            "completed_at_ms": now_ms,
                        }
                        await self._redis.upsert_drive_transfer(
                            caller.user_id,
                            DriveTransferTaskView.model_validate(updated).model_dump(),
                        )
                except Exception:  # noqa: BLE001
                    logger.debug("drive transfer ledger abort update failed for {}", row.id)
        return deleted

    async def cleanup_expired(self, *, limit: int = 100, max_batches: int = 10) -> int:
        """Remove objects and rows of soft-deleted files, expired files and abandoned upload reservations."""
        removed = 0
        for _ in range(max_batches):
            batch = await self._repo.list_expired_drive_files(now_ts=self._now(), limit=limit)
            batch_removed = 0
            for row in batch:
                claimed = await self._repo.claim_drive_file_for_cleanup(
                    file_id=row.id,
                    user_id=row.user_id,
                    clock=self._now,
                )
                if claimed is None:
                    continue
                if self._objects is not None:
                    if not await self._safe_delete_object(self._objects, claimed.object_key):
                        continue
                if await self._repo.delete_drive_file(claimed.id, expected_status="deleted"):
                    batch_removed += 1
            removed += batch_removed
            if batch_removed == 0 or len(batch) < limit:
                break
        return removed

    async def purge_account_dek_files(self, *, user_id: str, actor: str) -> int:
        """Delete all drive files encrypted under the account's assistant DEK (used during encryption reset)."""
        files = await self._repo.list_account_dek_drive_files(user_id)
        if not files:
            return 0
        purged = await self._repo.mark_drive_files_deleted([item.id for item in files], user_id=user_id)
        await self._purge_objects(files)
        if purged:
            await self._repo.record_audit(
                user_id=user_id,
                actor=actor,
                action="drive.purge_account_dek",
                metadata={"purged_files": purged},
            )
        return purged

    # ------------------------------------------------------------------
    # Drive filesystem: placement, listing, folders, moves, references
    # ------------------------------------------------------------------

    async def _upload_target(
        self,
        *,
        caller: DriveCaller,
        req: CreateDriveUploadRequest,
        file_id: str,
        filename: str | None,
        vfs_path: str | None,
        now: int,
    ) -> tuple[str, DriveConflictPolicy]:
        """Target path and conflict policy of a new upload (see CreateDriveUploadRequest)."""
        if req.purpose == "assistant_vfs":
            if req.path is not None or req.folder is not None:
                raise ValidationError(
                    "assistant_vfs uploads land at /Orches/<vfs_path>; path and folder are not accepted",
                    code="drive_invalid_path",
                )
            if req.on_conflict is not None:
                raise ValidationError(
                    "assistant_vfs uploads always replace the previous version of their vfs_path",
                    code="drive_invalid_path",
                )
            return orches_drive_path(vfs_path, file_id), ("replace" if vfs_path else "rename")

        if req.path is not None and req.folder is not None:
            raise ValidationError("give either path or folder, not both", code="drive_invalid_path")
        if req.path is not None:
            if req.encryption_mode != "none":
                raise ValidationError(
                    "an encrypted upload cannot name its file on the server; give folder instead of path",
                    code="drive_encrypted_name",
                )
            target = normalize_drive_path(req.path)
            if target == DRIVE_ROOT:
                raise ValidationError("path must name a file, not the root folder", code="drive_invalid_path")
        elif req.folder is not None:
            target = join_drive_path(normalize_drive_path(req.folder), safe_drive_name(filename, file_id))
        else:
            target = default_transfer_path(filename, file_id)
        if is_orches_path(target):
            raise _managed_error(target)
        policy: DriveConflictPolicy = req.on_conflict or "rename"
        await self._check_target(caller.user_id, target, policy, now)
        return target, policy

    async def _check_target(self, user_id: str, path: str, policy: DriveConflictPolicy, now: int) -> None:
        """Early 409s for an upload whose target is already blocked (completion checks again)."""
        probe = await self._repo.probe_drive_path(user_id, path, now_ts=now)
        if probe.blocking_file is not None:
            raise ConflictError(
                f"{probe.blocking_file} is a file, so nothing can be placed inside it",
                code="drive_parent_is_file",
            )
        if probe.kind == "folder" and policy != "rename":
            raise ConflictError(f"a folder already exists at {path}", code="drive_path_conflict")
        if probe.kind == "file" and policy == "fail":
            raise ConflictError(f"a file already exists at {path}", code="drive_path_conflict")

    async def list_entries(
        self,
        *,
        caller: DriveCaller,
        path: str = DRIVE_ROOT,
        limit: int = 200,
        offset: int = 0,
    ) -> DriveEntriesResponse:
        """Direct children of one folder: all subfolders, then live files (paged, each with its expiry)."""
        now = self._now()
        folder_path = normalize_drive_path(path)
        folder_row: DriveFolderRow | None = None
        if folder_path != DRIVE_ROOT:
            folder_row = await self._repo.get_drive_folder_by_path(caller.user_id, folder_path)
            if folder_row is None:
                if await self._repo.get_live_drive_file_by_path(caller.user_id, folder_path, now_ts=now):
                    raise ValidationError(f"{folder_path} is a file, not a folder", code="drive_not_a_folder")
                raise NotFoundError(f"no folder at {folder_path}", code="drive_path_not_found")
        folders, files, total = await self._repo.list_drive_children(
            caller.user_id,
            parent_path=folder_path,
            now_ts=now,
            limit=max(1, min(1000, limit)),
            offset=max(0, offset),
        )
        quota = await self.get_quota(user_id=caller.user_id, entitlements=caller.entitlements)
        return DriveEntriesResponse(
            path=folder_path,
            ref=format_drive_ref(folder_path),
            folder=_folder_view(folder_row) if folder_row is not None else None,
            folders=[_folder_view(r) for r in folders],
            files=[_file_view(r) for r in files],
            total_files=total,
            quota=quota,
        )

    async def create_folder(
        self,
        *,
        caller: DriveCaller,
        req: CreateDriveFolderRequest,
    ) -> tuple[DriveFolderView, bool]:
        """Create a folder and any missing parents; returns the folder and whether it is new."""
        self._require_store()
        path = normalize_drive_path(req.path)
        if path == DRIVE_ROOT:
            raise ValidationError("the root folder always exists", code="drive_invalid_path")
        if is_orches_path(path):
            raise _managed_error(path)
        row, created = await self._repo.create_drive_folder(
            user_id=caller.user_id,
            path=path,
            exist_ok=req.exist_ok,
            clock=self._now,
        )
        if created:
            await self._repo.record_audit(
                user_id=caller.user_id,
                actor=caller.actor,
                action="drive.folder_create",
                device_id=caller.device_id,
                metadata={"folder_id": row.id},
            )
        return _folder_view(row), created

    async def move_file(
        self,
        *,
        caller: DriveCaller,
        file_id: str,
        req: MoveDriveEntryRequest,
    ) -> DriveFileView:
        """Rename and/or move a ready file. Its TTL, content and id stay the same."""
        now = self._now()
        row = await self._require_owned_file(user_id=caller.user_id, file_id=file_id)
        if row.status != "ready" or row.expires_at <= now:
            raise NotFoundError(f"file {file_id} is unavailable or expired")
        new_path = normalize_drive_path(req.path)
        if new_path == DRIVE_ROOT:
            raise ValidationError("path must name the file, not the root folder", code="drive_invalid_path")
        if is_orches_path(row.path):
            raise _managed_error(row.path)
        if is_orches_path(new_path):
            raise _managed_error(new_path)
        if row.encryption_mode != "none" and drive_basename(new_path) != drive_basename(row.path):
            raise ValidationError(
                "an encrypted file keeps its server-side name; it can move to another folder but not be renamed",
                code="drive_encrypted_name",
            )
        moved = await self._repo.move_drive_file(
            file_id=row.id,
            user_id=caller.user_id,
            new_path=new_path,
            rename_filename=row.purpose == "transfer" and row.encryption_mode == "none",
            clock=self._now,
        )
        if moved is None:
            raise NotFoundError(f"file {file_id} is unavailable or expired")
        if moved.path != row.path:
            await self._repo.record_audit(
                user_id=caller.user_id,
                actor=caller.actor,
                action="drive.move",
                device_id=caller.device_id,
                metadata={"file_id": row.id},
            )
        return _file_view(moved)

    async def move_folder(
        self,
        *,
        caller: DriveCaller,
        folder_id: str,
        req: MoveDriveEntryRequest,
    ) -> DriveFolderMoveResponse:
        """Rename and/or move a folder; its whole subtree follows."""
        folder = await self._require_owned_folder(user_id=caller.user_id, folder_id=folder_id)
        new_path = normalize_drive_path(req.path)
        if new_path == DRIVE_ROOT:
            raise ValidationError("a folder cannot become the root folder", code="drive_invalid_path")
        if system_folder_kind(folder.path) is not None:
            raise ConflictError(
                f"{folder.path} is created by the server and cannot be renamed or moved",
                code="drive_system_folder",
            )
        if is_orches_path(folder.path):
            raise _managed_error(folder.path)
        if is_orches_path(new_path):
            raise _managed_error(new_path)
        if new_path != folder.path and is_within_drive_path(new_path, folder.path):
            raise ValidationError(f"cannot move {folder.path} into itself", code="drive_move_into_self")
        result = await self._repo.move_drive_folder(
            folder_id=folder.id,
            user_id=caller.user_id,
            new_path=new_path,
            clock=self._now,
        )
        if result is None:
            raise NotFoundError(f"folder {folder_id} not found", code="drive_folder_not_found")
        if result.moved_folders:
            await self._repo.record_audit(
                user_id=caller.user_id,
                actor=caller.actor,
                action="drive.folder_move",
                device_id=caller.device_id,
                metadata={
                    "folder_id": folder.id,
                    "moved_folders": result.moved_folders,
                    "moved_files": result.moved_files,
                },
            )
        return DriveFolderMoveResponse(
            folder=_folder_view(result.folder),
            moved_folders=result.moved_folders,
            moved_files=result.moved_files,
        )

    async def delete_folder(self, *, caller: DriveCaller, folder_id: str) -> DriveFolderDeleteResponse:
        """Delete a folder with everything in it (pending uploads into it are cancelled)."""
        await self._require_owned_folder(user_id=caller.user_id, folder_id=folder_id)
        now = self._now()
        result = await self._repo.soft_delete_drive_folder(
            folder_id=folder_id,
            user_id=caller.user_id,
            clock=self._now,
        )
        if result is None:
            raise NotFoundError(f"folder {folder_id} not found", code="drive_folder_not_found")
        await self._purge_objects(result.deleted_files)
        live_files = sum(1 for r in result.deleted_files if r.status == "ready" and r.expires_at > now)
        await self._repo.record_audit(
            user_id=caller.user_id,
            actor=caller.actor,
            action="drive.folder_delete",
            device_id=caller.device_id,
            metadata={
                "folder_id": folder_id,
                "deleted_folders": result.deleted_folders,
                "deleted_files": len(result.deleted_files),
            },
        )
        return DriveFolderDeleteResponse(
            ok=True,
            deleted_folders=result.deleted_folders,
            deleted_files=live_files,
        )

    async def resolve(
        self,
        *,
        caller: DriveCaller,
        path: str | None = None,
        ref: str | None = None,
    ) -> DriveResolveResponse:
        """Resolve a path or a `drive:/…` reference to the folder or live file it names."""
        if (path is None) == (ref is None):
            raise ValidationError("give exactly one of path or ref", code="drive_invalid_path")
        target = parse_drive_ref(ref) if ref is not None else normalize_drive_path(path or "")
        target_ref = format_drive_ref(target)
        if target == DRIVE_ROOT:
            return DriveResolveResponse(kind="folder", path=target, ref=target_ref)
        folder = await self._repo.get_drive_folder_by_path(caller.user_id, target)
        if folder is not None:
            return DriveResolveResponse(kind="folder", path=target, ref=target_ref, folder=_folder_view(folder))
        found = await self._repo.get_live_drive_file_by_path(caller.user_id, target, now_ts=self._now())
        if found is not None:
            return DriveResolveResponse(kind="file", path=target, ref=target_ref, file=_file_view(found))
        raise NotFoundError(f"nothing at {target}", code="drive_path_not_found")

    # ------------------------------------------------------------------
    # Admin per-account policy overrides
    # ------------------------------------------------------------------

    async def get_admin_policy(self, *, target_user_id: str) -> AdminDrivePolicyResponse:
        user = await self._repo.get_user_by_id(target_user_id)
        if user is None:
            raise NotFoundError(f"user {target_user_id} not found")
        override = await self._repo.get_drive_policy(target_user_id)
        effective = await self.get_quota(user_id=target_user_id)
        return AdminDrivePolicyResponse(
            user_id=target_user_id,
            override=_policy_override_view(override),
            effective=effective,
        )

    async def update_admin_policy(
        self,
        *,
        target_user_id: str,
        req: UpdateDrivePolicyRequest,
        admin_user_id: str,
    ) -> AdminDrivePolicyResponse:
        user = await self._repo.get_user_by_id(target_user_id)
        if user is None:
            raise NotFoundError(f"user {target_user_id} not found")
        if (
            req.default_ttl_seconds is not None
            and req.max_ttl_seconds is not None
            and req.max_ttl_seconds < req.default_ttl_seconds
        ):
            raise ValidationError("max_ttl_seconds must be >= default_ttl_seconds")
        override = await self._repo.upsert_drive_policy(
            user_id=target_user_id,
            quota_bytes=req.quota_bytes,
            max_file_bytes=req.max_file_bytes,
            default_ttl_seconds=req.default_ttl_seconds,
            max_ttl_seconds=req.max_ttl_seconds,
            updated_by=admin_user_id,
        )
        await self._repo.record_audit(
            user_id=target_user_id,
            actor=f"user:{admin_user_id}",
            action="admin.drive_policy_update",
            metadata={
                "quota_bytes": req.quota_bytes,
                "max_file_bytes": req.max_file_bytes,
                "default_ttl_seconds": req.default_ttl_seconds,
                "max_ttl_seconds": req.max_ttl_seconds,
            },
        )
        effective = await self.get_quota(user_id=target_user_id)
        return AdminDrivePolicyResponse(
            user_id=target_user_id,
            override=_policy_override_view(override),
            effective=effective,
        )

    async def delete_admin_policy(
        self,
        *,
        target_user_id: str,
        admin_user_id: str,
    ) -> AdminDrivePolicyResponse:
        user = await self._repo.get_user_by_id(target_user_id)
        if user is None:
            raise NotFoundError(f"user {target_user_id} not found")
        await self._repo.delete_drive_policy(target_user_id)
        await self._repo.record_audit(
            user_id=target_user_id,
            actor=f"user:{admin_user_id}",
            action="admin.drive_policy_reset",
        )
        effective = await self.get_quota(user_id=target_user_id)
        return AdminDrivePolicyResponse(user_id=target_user_id, override=None, effective=effective)

    async def _require_owned_file(self, *, user_id: str, file_id: str) -> DriveFileRow:
        row = await self._repo.get_drive_file(file_id)
        if row is None or row.status == "deleted":
            raise NotFoundError(f"file {file_id} not found")
        if row.user_id != user_id:
            raise ForbiddenError("file belongs to another account")
        return row

    async def _require_owned_folder(self, *, user_id: str, folder_id: str) -> DriveFolderRow:
        row = await self._repo.get_drive_folder(folder_id)
        if row is None:
            raise NotFoundError(f"folder {folder_id} not found", code="drive_folder_not_found")
        if row.user_id != user_id:
            raise ForbiddenError("folder belongs to another account")
        return row

    async def _purge_objects(self, rows: Sequence[DriveFileRow]) -> int:
        """Remove the objects of soft-deleted files now, then their rows. Best effort and bounded: whatever is
        left (storage errors, very large deletes) stays soft-deleted for the cleanup worker."""
        purged = 0
        for row in rows[:_IMMEDIATE_PURGE_LIMIT]:
            if self._objects is not None and not await self._safe_delete_object(self._objects, row.object_key):
                continue
            if await self._repo.delete_drive_file(row.id, expected_status="deleted"):
                purged += 1
        return purged

    @staticmethod
    async def _safe_delete_object(store: ObjectStorePort, object_key: str) -> bool:
        try:
            return await store.delete_object(object_key)
        except UpstreamUnavailableError as exc:
            logger.warning("object store delete failed for key={} err={}", object_key, exc)
            return False
