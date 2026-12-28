"""Shared immutable row/value objects and base SQL helpers for domain repositories."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from sqlalchemy import Table, insert
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from aa_control.core.entitlements import EntitlementMap


class RepositoryBase:
    """Shared async engine holder inherited by every domain repository mixin."""

    _engine: AsyncEngine

    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine


def _insert_ignoring_conflicts(conn: AsyncConnection, table: Table, values: dict[str, Any]) -> Any:
    if conn.dialect.name == "postgresql":
        return pg_insert(table).values(**values).on_conflict_do_nothing()
    if conn.dialect.name == "sqlite":
        return sqlite_insert(table).values(**values).on_conflict_do_nothing()
    return insert(table).values(**values)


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
class UserPushPreferencesRow:
    notify_shared_activity: bool = False
    notify_on_approval: bool = True
    notify_on_question: bool = True
    notify_on_complete: bool = True
    notify_on_error: bool = True
    notify_sound: bool = True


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
    orches_cli_installed: bool | None = None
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
    push_token_version: str | None = None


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
    already_ready: bool = False
    expired: bool = False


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
class AssistantConversationTombstoneRow:
    user_id: str
    conversation_id: str
    deleted_at: int
    device: str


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
    client_id: str | None = None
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
