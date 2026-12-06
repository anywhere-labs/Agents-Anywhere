from __future__ import annotations

from sqlalchemy import (
    BigInteger,
    Column,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    PrimaryKeyConstraint,
    Table,
    Text,
    text,
)

metadata = MetaData()

# ---------------------------------------------------------------------------
# Identity tables (column-compatible with AA v2 for smooth upgrade)
# ---------------------------------------------------------------------------

users = Table(
    "users",
    metadata,
    Column("id", Text, primary_key=True),
    Column("password_hash", Text, nullable=False),
    Column("role", Text, nullable=False, server_default="member"),
    Column("disabled", Integer, nullable=False, server_default="0"),
    Column("email", Text),
    Column("email_verified_at", Text),
    Column("display_name", Text, nullable=False, server_default=""),
    Column("avatar", Text),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
    Index("idx_users_email", "email", unique=True),
)

oauth_accounts = Table(
    "oauth_accounts",
    metadata,
    Column("provider", Text, nullable=False),
    Column("subject", Text, nullable=False),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("email", Text),
    Column("display_name", Text),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
    PrimaryKeyConstraint("provider", "subject"),
    Index("idx_oauth_accounts_user_id", "user_id"),
)

# ---------------------------------------------------------------------------
# AA v3 control-plane core tables (ZERO conversation content)
# ---------------------------------------------------------------------------

refresh_tokens = Table(
    "refresh_tokens",
    metadata,
    Column("id", Text, primary_key=True),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("client_id", Text, nullable=False),
    Column("access_level", Text, nullable=False, server_default="full"),
    Column("token_hash", Text, nullable=False, unique=True),
    Column("expires_at", BigInteger, nullable=False),
    Column("revoked_at", Text),
    Column("created_at", Text, nullable=False),
    Index("idx_refresh_tokens_user_id", "user_id"),
)

devices = Table(
    "devices",
    metadata,
    Column("id", Text, primary_key=True),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("name", Text, nullable=False),
    Column("platform", Text, nullable=False),
    Column("connector_version", Text, nullable=False),
    Column("mode_hint", Text, nullable=False),
    Column("e2e_public_key_hint", Text),
    Column("created_at", Text, nullable=False),
    Column("last_seen_at", Text, nullable=False),
    Index("idx_devices_user_id", "user_id"),
)

device_credentials = Table(
    "device_credentials",
    metadata,
    Column("device_id", Text, ForeignKey("devices.id", ondelete="CASCADE"), primary_key=True),
    Column("secret_hash", Text, nullable=False),
    Column("rotated_at", Text, nullable=False),
    Column("revoked_at", Text),
)

clients = Table(
    "clients",
    metadata,
    Column("id", Text, primary_key=True),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("platform", Text, nullable=False),
    Column("label", Text, nullable=False, server_default=""),
    Column("push_token", Text),
    Column("created_at", Text, nullable=False),
    Column("last_seen_at", Text, nullable=False),
    Index("idx_clients_user_id", "user_id"),
)

mcp_oauth_clients = Table(
    "mcp_oauth_clients",
    metadata,
    Column("client_id", Text, primary_key=True),
    Column("client_name", Text, nullable=False),
    Column("redirect_uris_json", Text, nullable=False),
    Column("client_secret_hash", Text),
    Column("created_at", Text, nullable=False),
)

mcp_auth_codes = Table(
    "mcp_auth_codes",
    metadata,
    Column("code_hash", Text, primary_key=True),
    Column("client_id", Text, ForeignKey("mcp_oauth_clients.client_id", ondelete="CASCADE"), nullable=False),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("redirect_uri", Text, nullable=False),
    Column("code_challenge", Text, nullable=False),
    Column("scopes_json", Text, nullable=False),
    Column("device_ids_json", Text, nullable=False),
    Column("expires_at", BigInteger, nullable=False),
    Column("consumed_at", Text),
    Column("created_at", Text, nullable=False),
)

mcp_grants = Table(
    "mcp_grants",
    metadata,
    Column("id", Text, primary_key=True),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("client_id", Text, ForeignKey("mcp_oauth_clients.client_id", ondelete="CASCADE"), nullable=False),
    Column("client_name", Text, nullable=False),
    Column("scopes_json", Text, nullable=False),
    Column("device_ids_json", Text, nullable=False),
    Column("access_token_hash", Text, nullable=False, unique=True),
    Column("expires_at", BigInteger, nullable=False),
    Column("revoked_at", Text),
    Column("created_at", Text, nullable=False),
    Index("idx_mcp_grants_user_id", "user_id"),
)

audit_logs = Table(
    "audit_logs",
    metadata,
    Column("id", Text, primary_key=True),
    Column("user_id", Text, nullable=False),
    Column("actor", Text, nullable=False),
    Column("action", Text, nullable=False),
    Column("device_id", Text),
    Column("session_id", Text),
    Column("metadata_json", Text, nullable=False, server_default="{}"),
    Column("created_at", Text, nullable=False),
    Index("idx_audit_logs_user_created", "user_id", "created_at"),
    Index("idx_audit_logs_action_created", "action", "created_at"),
    Index("idx_audit_logs_created", "created_at"),
)

# ---------------------------------------------------------------------------
# Runtime instance settings & site-wide announcements
# ---------------------------------------------------------------------------

system_settings = Table(
    "system_settings",
    metadata,
    Column("key", Text, primary_key=True),
    Column("value_json", Text, nullable=False),
    Column("updated_by", Text),
    Column("updated_at", Text, nullable=False),
)

# ---------------------------------------------------------------------------
# Port Previews & per-user policy overrides (spec §5)
# ---------------------------------------------------------------------------

preview_policies = Table(
    "preview_policies",
    metadata,
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
    Column("allow_private", Integer),
    Column("allow_public", Integer),
    Column("max_active", Integer),
    Column("max_ttl_minutes", Integer),
    Column("updated_by", Text),
    Column("updated_at", Text, nullable=False),
)

previews = Table(
    "previews",
    metadata,
    Column("id", Text, primary_key=True),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("device_id", Text, ForeignKey("devices.id", ondelete="CASCADE"), nullable=False),
    Column("subdomain", Text, nullable=False, unique=True),
    Column("local_host", Text, nullable=False),
    Column("local_port", Integer, nullable=False),
    Column("visibility", Text, nullable=False, server_default="private"),
    Column("title", Text),
    Column("ticket_hash", Text, nullable=False),
    Column("ticket_used_at", Text),
    Column("status", Text, nullable=False, server_default="active"),
    Column("created_at", Text, nullable=False),
    Column("expires_at", BigInteger, nullable=False),
    Column("closed_at", Text),
    Index("idx_previews_user_status_exp", "user_id", "status", "expires_at"),
    Index("idx_previews_device_status", "device_id", "status"),
    Index("idx_previews_status_exp", "status", "expires_at"),
)

# ---------------------------------------------------------------------------
# Quota-limited cloud drive & large-file relay tables
# ---------------------------------------------------------------------------

drive_user_policies = Table(
    "drive_user_policies",
    metadata,
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
    Column("quota_bytes", BigInteger),
    Column("max_file_bytes", BigInteger),
    Column("default_ttl_seconds", Integer),
    Column("max_ttl_seconds", Integer),
    Column("updated_by", Text),
    Column("updated_at", Text, nullable=False),
)

drive_files = Table(
    "drive_files",
    metadata,
    Column("id", Text, primary_key=True),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("purpose", Text, nullable=False),
    Column("status", Text, nullable=False),
    Column("object_key", Text, nullable=False, unique=True),
    Column("size_bytes", BigInteger, nullable=False),
    Column("sha256", Text, nullable=False),
    Column("etag", Text),
    Column("filename", Text),
    Column("mime_type", Text),
    Column("vfs_path", Text),
    Column("path", Text, nullable=False),
    Column("parent_path", Text, nullable=False),
    Column("on_conflict", Text),
    Column("encryption_mode", Text, nullable=False, server_default="none"),
    Column("encryption_nonce", Text),
    Column("encryption_key_version", Integer),
    Column("encrypted_meta", Text),
    Column("source_device_id", Text),
    Column("ttl_seconds", Integer, nullable=False),
    Column("upload_expires_at", BigInteger, nullable=False),
    Column("expires_at", BigInteger, nullable=False),
    Column("created_at", Text, nullable=False),
    Column("completed_at", Text),
    Column("updated_at", Text, nullable=False),
    Index("idx_drive_files_user_status_exp", "user_id", "status", "expires_at"),
    Index("idx_drive_files_user_vfs", "user_id", "purpose", "vfs_path"),
    Index("idx_drive_files_status_exp", "status", "expires_at"),
    Index("idx_drive_files_status_upload_exp", "status", "upload_expires_at"),
    Index("idx_drive_files_user_parent", "user_id", "parent_path", "status"),
    Index(
        "uq_drive_files_user_path_ready",
        "user_id",
        "path",
        unique=True,
        postgresql_where=text("status = 'ready'"),
        sqlite_where=text("status = 'ready'"),
    ),
)

drive_folders = Table(
    "drive_folders",
    metadata,
    Column("id", Text, primary_key=True),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("path", Text, nullable=False),
    Column("parent_path", Text, nullable=False),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
    Index("uq_drive_folders_user_path", "user_id", "path", unique=True),
    Index("idx_drive_folders_user_parent", "user_id", "parent_path"),
)

# ---------------------------------------------------------------------------
# Portable assistant (Orches) sync, KEK/DEK key envelope & Tokens Anywhere
# ---------------------------------------------------------------------------

assistant_conversations = Table(
    "assistant_conversations",
    metadata,
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("conversation_id", Text, nullable=False),
    Column("encrypted", Integer, nullable=False, server_default="0"),
    Column("title", Text),
    Column("updated_at", BigInteger, nullable=False),
    Column("content_hash", Text, nullable=False),
    Column("device", Text, nullable=False),
    Column("size_bytes", BigInteger, nullable=False),
    Column("messages_json", Text),
    Column("settings_json", Text),
    Column("key_version", Integer),
    Column("dek_epoch", Integer),
    Column("nonce", Text),
    Column("ciphertext", Text),
    Column("encrypted_meta", Text),
    Column("meta_nonce", Text),
    Column("server_updated_at", Text, nullable=False),
    PrimaryKeyConstraint("user_id", "conversation_id"),
    Index("idx_assistant_conv_user_updated", "user_id", "updated_at"),
)

assistant_key_envelopes = Table(
    "assistant_key_envelopes",
    metadata,
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
    Column("kdf", Text, nullable=False),
    Column("kdf_params_json", Text, nullable=False),
    Column("salt", Text, nullable=False),
    Column("wrap_alg", Text, nullable=False, server_default="AES-256-GCM"),
    Column("wrap_nonce", Text),
    Column("wrapped_dek", Text, nullable=False),
    Column("key_version", Integer, nullable=False, server_default="1"),
    Column("dek_epoch", Integer, nullable=False, server_default="1"),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
)

assistant_tokens_connections = Table(
    "assistant_tokens_connections",
    metadata,
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
    Column("key_enc", Text, nullable=False),
    Column("key_hash", Text, nullable=False),
    Column("key_prefix", Text, nullable=False),
    Column("refresh_enc", Text),
    Column("refreshed_at", BigInteger, nullable=False),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
)
