from __future__ import annotations

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    PrimaryKeyConstraint,
    Table,
    Text,
    false,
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
    Column("plan", Text),
    Column("entitlements_json", Text),
    Column("entitlements_synced_at", Text),
    Column("announcement_read_at", Text),
    Column("notify_shared_activity", Integer, nullable=False, server_default="0"),
    Column("notify_on_approval", Integer, nullable=False, server_default="1"),
    Column("notify_on_question", Integer, nullable=False, server_default="1"),
    Column("notify_on_complete", Integer, nullable=False, server_default="1"),
    Column("notify_on_error", Integer, nullable=False, server_default="1"),
    Column("notify_sound", Integer, nullable=False, server_default="1"),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
    Index("idx_users_email", "email", unique=True),
    Index("idx_users_created_at", "created_at"),
    Index("idx_users_role_disabled_created", "role", "disabled", "created_at"),
    Index("idx_users_display_name", "display_name"),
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
    Index("idx_oauth_accounts_email", "email"),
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
    Column("color", Text),
    Column("platform", Text, nullable=False),
    Column("connector_version", Text, nullable=False),
    Column("orches_cli_installed", Boolean),
    Column("mode_hint", Text, nullable=False),
    Column("e2e_public_key_hint", Text),
    Column("created_at", Text, nullable=False),
    Column("last_seen_at", Text, nullable=False),
    Index("idx_devices_user_id", "user_id"),
    Index("idx_devices_last_seen_at", "last_seen_at"),
    Index("idx_devices_created_at", "created_at"),
    Index("idx_devices_platform_mode", "platform", "mode_hint"),
    Index("idx_devices_connector_version", "connector_version"),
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
    Column("push_token_version", Text),
    Column("created_at", Text, nullable=False),
    Column("last_seen_at", Text, nullable=False),
    Index("idx_clients_user_id", "user_id"),
    Index("idx_clients_last_seen_at", "last_seen_at"),
    Index("idx_clients_platform_last_seen", "platform", "last_seen_at"),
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
    Index("idx_audit_logs_device_created", "device_id", "created_at"),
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
    Index("idx_previews_created_at", "created_at"),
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
    Index("idx_drive_files_status_completed", "status", "completed_at"),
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

drive_share_links = Table(
    "drive_share_links",
    metadata,
    Column("id", Text, primary_key=True),
    Column("file_id", Text, ForeignKey("drive_files.id", ondelete="CASCADE"), nullable=False),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("code", Text, nullable=False, unique=True),
    Column("expires_at", BigInteger, nullable=False),
    Column("download_count", Integer, nullable=False, server_default="0"),
    Column("last_downloaded_at", Text),
    Column("revoked_at", Text),
    Column("created_at", Text, nullable=False),
    Index("idx_drive_share_links_file", "file_id", "revoked_at", "expires_at"),
    Index("idx_drive_share_links_user", "user_id", "created_at"),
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
    Column("deleted", Integer, nullable=False, server_default="0"),
    Column("deleted_at", BigInteger),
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
    Column("tokens_url", Text),
    Column("client_id", Text),
    Column("model_overrides_json", Text),
    Column("refreshed_at", BigInteger, nullable=False),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
)

user_model_providers = Table(
    "user_model_providers",
    metadata,
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("provider_id", Text, nullable=False),
    Column("schema_version", Integer, nullable=False, server_default="1"),
    Column("encrypted", Integer, nullable=False, server_default="0"),
    Column("deleted", Integer, nullable=False, server_default="0"),
    Column("updated_at", BigInteger, nullable=False),
    Column("content_hash", Text, nullable=False),
    Column("device", Text, nullable=False),
    Column("name", Text),
    Column("base_url", Text),
    Column("api_format", Text),
    Column("api_key_enc", Text),
    Column("model", Text),
    Column("models_json", Text),
    Column("model_mode", Text),
    Column("endpoints_json", Text),
    Column("models_meta_json", Text),
    Column("models_fetched_at", BigInteger),
    Column("key_version", Integer),
    Column("dek_epoch", Integer),
    Column("nonce", Text),
    Column("ciphertext", Text),
    Column("server_updated_at", Text, nullable=False),
    PrimaryKeyConstraint("user_id", "provider_id"),
    Index("idx_user_providers_user_updated", "user_id", "updated_at"),
)

# ---------------------------------------------------------------------------
# Pre-aggregated daily analytics rollups (metadata & counts ONLY)
# ---------------------------------------------------------------------------

analytics_daily_rollups = Table(
    "analytics_daily_rollups",
    metadata,
    Column("timezone", Text, nullable=False),
    Column("bucket_date", Text, nullable=False),
    Column("new_users", Integer, nullable=False, server_default="0"),
    Column("active_users", Integer, nullable=False, server_default="0"),
    Column("new_devices", Integer, nullable=False, server_default="0"),
    Column("tunnels_opened", Integer, nullable=False, server_default="0"),
    Column("previews_created", Integer, nullable=False, server_default="0"),
    Column("mcp_calls", Integer, nullable=False, server_default="0"),
    Column("drive_uploads", Integer, nullable=False, server_default="0"),
    Column("drive_upload_bytes", BigInteger, nullable=False, server_default="0"),
    Column("audit_events", Integer, nullable=False, server_default="0"),
    Column("hourly_activity_json", Text, nullable=False, server_default="[]"),
    Column("actions_json", Text, nullable=False, server_default="{}"),
    Column("finalized", Integer, nullable=False, server_default="0"),
    Column("updated_at", Text, nullable=False),
    PrimaryKeyConstraint("timezone", "bucket_date"),
    Index("idx_analytics_rollups_tz_date", "timezone", "bucket_date"),
)

# ---------------------------------------------------------------------------
# Device sharing (collaborator grants & invite tokens)
# ---------------------------------------------------------------------------

device_shares = Table(
    "device_shares",
    metadata,
    Column("id", Text, primary_key=True),
    Column("device_id", Text, ForeignKey("devices.id", ondelete="CASCADE"), nullable=False),
    Column("owner_user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("guest_user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("role", Text, nullable=False, server_default="collaborator"),
    Column("status", Text, nullable=False, server_default="active"),
    Column("created_at", Text, nullable=False),
    Column("revoked_at", Text),
    Column("revoked_by", Text),
    Column("device_revoked_at", Text),
    Index("idx_device_shares_device_status", "device_id", "status"),
    Index("idx_device_shares_guest_status", "guest_user_id", "status"),
    Index(
        "uq_device_shares_device_guest_active",
        "device_id",
        "guest_user_id",
        unique=True,
        postgresql_where=text("status = 'active'"),
        sqlite_where=text("status = 'active'"),
    ),
)

device_share_invites = Table(
    "device_share_invites",
    metadata,
    Column("id", Text, primary_key=True),
    Column("device_id", Text, ForeignKey("devices.id", ondelete="CASCADE"), nullable=False),
    Column("owner_user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("token_hash", Text, nullable=False, unique=True),
    Column("invitee_email", Text),
    Column("role", Text, nullable=False, server_default="collaborator"),
    Column("max_uses", Integer, nullable=False, server_default="1"),
    Column("use_count", Integer, nullable=False, server_default="0"),
    Column("expires_at", BigInteger, nullable=False),
    Column("revoked_at", Text),
    Column("created_at", Text, nullable=False),
    Index("idx_device_share_invites_device", "device_id", "revoked_at", "expires_at"),
)

# ---------------------------------------------------------------------------
# Product Improvement Program (anonymous aggregated telemetry ONLY, ZERO PII)
# ---------------------------------------------------------------------------

telemetry_daily_metrics = Table(
    "telemetry_daily_metrics",
    metadata,
    Column("bucket_date", Text, nullable=False),
    Column("channel", Text, nullable=False),
    Column("platform", Text, nullable=False),
    Column("app_version", Text, nullable=False),
    Column("event_name", Text, nullable=False),
    Column("dim_key", Text, nullable=False, server_default=""),
    Column("event_count", BigInteger, nullable=False, server_default="0"),
    Column("unique_devices", Integer, nullable=False, server_default="0"),
    Column("updated_at", Text, nullable=False),
    PrimaryKeyConstraint("bucket_date", "channel", "platform", "app_version", "event_name", "dim_key"),
    Index("idx_telemetry_daily_metrics_date_event", "bucket_date", "event_name"),
    Index("idx_telemetry_daily_metrics_date_channel", "bucket_date", "channel"),
)

telemetry_daily_anon_seen = Table(
    "telemetry_daily_anon_seen",
    metadata,
    Column("bucket_date", Text, nullable=False),
    Column("metric_hash", Text, nullable=False),
    Column("anon_hash", Text, nullable=False),
    PrimaryKeyConstraint("bucket_date", "metric_hash", "anon_hash"),
    Index("idx_telemetry_daily_anon_seen_date", "bucket_date"),
)

# ---------------------------------------------------------------------------
# aa.chat.v1 Multi-Party Human + AI Collaboration Groups (v3_17)
# ---------------------------------------------------------------------------

chat_rooms = Table(
    "chat_rooms",
    metadata,
    Column("id", Text, primary_key=True),
    Column("kind", Text, nullable=False, server_default="group"),
    Column("title", Text, nullable=False),
    Column("encryption", Text, nullable=False, server_default="none"),
    Column("owner_user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("has_external_humans", Boolean, nullable=False, server_default=false()),
    Column("epoch", Integer, nullable=False, server_default="1"),
    Column("roster_version", Integer, nullable=False, server_default="1"),
    Column("next_seq", BigInteger, nullable=False, server_default="1"),
    Column("leader_participant_id", Text),
    Column("busy_delivery_policy", Text, nullable=False, server_default="queue"),
    Column("paused", Boolean, nullable=False, server_default=false()),
    Column("pause_reason", Text),
    Column("max_auto_hops", Integer, nullable=False, server_default="20"),
    Column("current_auto_hops", Integer, nullable=False, server_default="0"),
    Column("ext_json", Text),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
    Column("archived_at", Text),
    Column("client_request_id", Text),
    Column("request_hash", Text),
    Column("nudge_policy", Text),
    Index("idx_chat_rooms_request", "owner_user_id", "client_request_id", unique=True),
    Index("idx_chat_rooms_owner", "owner_user_id", "archived_at"),
)

chat_participants = Table(
    "chat_participants",
    metadata,
    Column("id", Text, primary_key=True),
    Column("room_id", Text, ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
    Column("kind", Text, nullable=False),
    Column("handle", Text, nullable=False),
    Column("display_name", Text, nullable=False),
    Column("role", Text, nullable=False, server_default="member"),
    Column("user_id", Text),
    Column("email", Text),
    Column("avatar_url", Text),
    Column("device_id", Text),
    Column("device_name", Text),
    Column("device_color", Text),
    Column("session_id", Text),
    Column("agent_id", Text),
    Column("agent_name", Text),
    Column("cwd", Text),
    Column("subject_owner_user_id", Text),
    Column("added_by_user_id", Text),
    Column("activity", Text, nullable=False, server_default="idle"),
    Column("activity_updated_at", Text),
    Column("last_artifact_id", Text),
    Column("last_delivered_seq", BigInteger, nullable=False, server_default="0"),
    Column("last_roster_version", Integer, nullable=False, server_default="0"),
    Column("last_session_epoch", Integer, nullable=False, server_default="0"),
    Column("joined_at", Text, nullable=False),
    Column("removed_at", Text),
    Column("client_request_id", Text),
    Column("request_hash", Text),
    Column("activity_revision", BigInteger),
    Column("activity_detail", Text),
    Column("aap_epoch", Text),
    Index("idx_chat_participants_request", "room_id", "added_by_user_id", "client_request_id", unique=True),
    Index("idx_chat_participants_room_active", "room_id", "removed_at"),
    Index("idx_chat_participants_user_active", "user_id", "removed_at"),
    Index("idx_chat_participants_device_active", "device_id", "removed_at"),
    Index(
        "uq_chat_participants_agent_session_active",
        "device_id",
        "session_id",
        unique=True,
        postgresql_where=text("kind = 'agent' AND removed_at IS NULL"),
        sqlite_where=text("kind = 'agent' AND removed_at IS NULL"),
    ),
    Index(
        "uq_chat_participants_room_handle_active",
        "room_id",
        "handle",
        unique=True,
        postgresql_where=text("removed_at IS NULL"),
        sqlite_where=text("removed_at IS NULL"),
    ),
    Index(
        "uq_chat_participants_room_human_active",
        "room_id",
        "user_id",
        unique=True,
        postgresql_where=text("kind = 'human' AND removed_at IS NULL"),
        sqlite_where=text("kind = 'human' AND removed_at IS NULL"),
    ),
)

chat_events = Table(
    "chat_events",
    metadata,
    Column("id", Text, primary_key=True),
    Column("room_id", Text, ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
    Column("epoch", Integer, nullable=False, server_default="1"),
    Column("seq", BigInteger, nullable=False),
    Column("kind", Text, nullable=False),
    Column("payload_json", Text, nullable=False),
    Column("client_msg_id", Text),
    Column("created_at", Text, nullable=False),
    Column("request_hash", Text),
    Column("original_client_id", Text),
    Column("interaction_state", Text),
    Column("source_participant_id", Text),
    Index("idx_chat_events_interaction", "room_id", "interaction_state", unique=False),
    Index("uq_chat_events_room_seq", "room_id", "seq", unique=True),
    Index(
        "uq_chat_events_room_client_msg_id",
        "room_id",
        "client_msg_id",
        unique=True,
        postgresql_where=text("client_msg_id IS NOT NULL"),
        sqlite_where=text("client_msg_id IS NOT NULL"),
    ),
    Index("idx_chat_events_room_kind_seq", "room_id", "kind", "seq"),
)

chat_deliveries = Table(
    "chat_deliveries",
    metadata,
    Column("id", Text, primary_key=True),
    Column("room_id", Text, ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
    Column("event_id", Text, ForeignKey("chat_events.id", ondelete="CASCADE"), nullable=False),
    Column("event_seq", BigInteger, nullable=False),
    Column("target_participant_id", Text, ForeignKey("chat_participants.id", ondelete="CASCADE"), nullable=False),
    Column("role", Text, nullable=False),
    Column("requested_policy", Text, nullable=False, server_default="queue"),
    Column("status", Text, nullable=False, server_default="pending"),
    Column("error_code", Text),
    Column("error_message", Text),
    Column("created_at", Text, nullable=False),
    Column("updated_at", Text, nullable=False),
    Column("execution_status", Text),
    Column("version", BigInteger),
    Column("reply_event_id", Text),
    Column("aap_client_msg_id", Text),
    Column("aap_turn_id", Text),
    Column("aap_queue_id", Text),
    Column("aap_item_id", Text),
    Column("aap_epoch", Text),
    Column("last_revision", BigInteger),
    Column("finished_at", Text),
    Column("has_final_reply", Boolean),
    Column("lease_token", Text),
    Column("lease_until", BigInteger),
    Column("next_attempt_at", BigInteger),
    Column("dispatched_at", Text),
    Column("nudged_at", Text),
    Column("expires_at", Text),
    Column("initiator_id", Text),
    Index("idx_chat_deliveries_ready", "next_attempt_at", "target_participant_id", unique=False),
    Index("idx_chat_deliveries_source", "target_participant_id", "aap_client_msg_id", unique=False),
    Index("idx_chat_deliveries_room_event_seq", "room_id", "event_seq"),
    Index("idx_chat_deliveries_target_status", "target_participant_id", "status"),
)

chat_read_cursors = Table(
    "chat_read_cursors",
    metadata,
    Column("room_id", Text, ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
    Column("user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("last_read_seq", BigInteger, nullable=False, server_default="0"),
    Column("updated_at", Text, nullable=False),
    PrimaryKeyConstraint("room_id", "user_id"),
)

chat_invites = Table(
    "chat_invites",
    metadata,
    Column("id", Text, primary_key=True),
    Column("room_id", Text, ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
    Column("created_by_user_id", Text, ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
    Column("token_hash", Text, nullable=False, unique=True),
    Column("invitee_email", Text),
    Column("expires_at", BigInteger, nullable=False),
    Column("accepted_by_user_id", Text),
    Column("accepted_at", Text),
    Column("revoked_at", Text),
    Column("created_at", Text, nullable=False),
    Index("idx_chat_invites_room", "room_id", "revoked_at", "expires_at"),
)

chat_wake_states = Table(
    "chat_wake_states",
    metadata,
    Column("room_id", Text, ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
    Column("participant_id", Text, ForeignKey("chat_participants.id", ondelete="CASCADE"), nullable=False),
    Column("wake_id", Text, nullable=False),
    Column("active_event_id", Text, nullable=False),
    Column("active_event_seq", BigInteger, nullable=False),
    Column("role", Text, nullable=False),
    Column("posted_since_wake", Boolean, nullable=False, server_default=false()),
    Column("nudged", Boolean, nullable=False, server_default=false()),
    Column("updated_at", Text, nullable=False),
    PrimaryKeyConstraint("room_id", "participant_id"),
)


chat_artifacts = Table(
    "chat_artifacts",
    metadata,
    Column("artifact_id", Text, primary_key=True),
    Column("room_id", Text, ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
    Column("producer_participant_id", Text, nullable=False),
    Column("published_by_user_id", Text, nullable=False),
    Column("client_artifact_id", Text, nullable=False),
    Column("request_hash", Text, nullable=False),
    Column("kind", Text, nullable=False),
    Column("title", Text, nullable=False),
    Column("summary", Text),
    Column("drive_file_id", Text),
    Column("payload_json", Text, nullable=False),
    Column("source_event_seq", BigInteger),
    Column("created_at", Text, nullable=False),
    Column("archived_at", Text),
    Index(
        "uq_chat_artifacts_request",
        "room_id",
        "published_by_user_id",
        "producer_participant_id",
        "client_artifact_id",
        unique=True,
    ),
    Index("idx_chat_artifacts_room", "room_id", "archived_at", "created_at", "artifact_id"),
    Index("idx_chat_artifacts_kind", "room_id", "archived_at", "kind", "created_at", "artifact_id"),
)
