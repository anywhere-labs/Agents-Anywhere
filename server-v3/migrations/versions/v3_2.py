"""Add large-scale admin search indexes and analytics daily rollups table.

Revision ID: v3_2
Revises: v3_1
Create Date: 2026-12-07
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

from aa_control.infra.db import schema

revision = "v3_2"
down_revision = "v3_1"
branch_labels = None
depends_on = None

# Standard B-tree indexes introduced in v3_2 (table_name, index_name, columns).
_STANDARD_INDEXES: tuple[tuple[str, str, list[str]], ...] = (
    ("users", "idx_users_created_at", ["created_at"]),
    ("users", "idx_users_role_disabled_created", ["role", "disabled", "created_at"]),
    ("users", "idx_users_display_name", ["display_name"]),
    ("oauth_accounts", "idx_oauth_accounts_email", ["email"]),
    ("devices", "idx_devices_last_seen_at", ["last_seen_at"]),
    ("devices", "idx_devices_created_at", ["created_at"]),
    ("devices", "idx_devices_platform_mode", ["platform", "mode_hint"]),
    ("devices", "idx_devices_connector_version", ["connector_version"]),
    ("clients", "idx_clients_last_seen_at", ["last_seen_at"]),
    ("clients", "idx_clients_platform_last_seen", ["platform", "last_seen_at"]),
    ("previews", "idx_previews_created_at", ["created_at"]),
    ("drive_files", "idx_drive_files_status_completed", ["status", "completed_at"]),
    ("audit_logs", "idx_audit_logs_device_created", ["device_id", "created_at"]),
)

_EXPRESSION_INDEXES: tuple[tuple[str, str], ...] = (
    (
        "idx_users_lower_email",
        "CREATE INDEX IF NOT EXISTS idx_users_lower_email ON users (lower(email))",
    ),
    (
        "idx_users_lower_display_name",
        "CREATE INDEX IF NOT EXISTS idx_users_lower_display_name ON users (lower(display_name))",
    ),
    (
        "idx_oauth_accounts_lower_email",
        "CREATE INDEX IF NOT EXISTS idx_oauth_accounts_lower_email ON oauth_accounts (lower(email))",
    ),
)

_PG_TRGM_INDEXES: tuple[tuple[str, str], ...] = (
    (
        "idx_users_email_trgm",
        "CREATE INDEX IF NOT EXISTS idx_users_email_trgm ON users USING gin (lower(email) gin_trgm_ops)",
    ),
    (
        "idx_users_display_name_trgm",
        "CREATE INDEX IF NOT EXISTS idx_users_display_name_trgm ON users USING gin (lower(display_name) gin_trgm_ops)",
    ),
    (
        "idx_oauth_accounts_email_trgm",
        "CREATE INDEX IF NOT EXISTS idx_oauth_accounts_email_trgm ON oauth_accounts USING gin (lower(email) gin_trgm_ops)",
    ),
)


def _existing_index_names(inspector: sa.Inspector, table_name: str) -> set[str]:
    try:
        return {str(idx["name"]) for idx in inspector.get_indexes(table_name) if idx.get("name")}
    except Exception:  # noqa: BLE001
        return set()


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())

    if "analytics_daily_rollups" not in existing_tables:
        schema.analytics_daily_rollups.create(bind=bind, checkfirst=True)

    for table_name, index_name, columns in _STANDARD_INDEXES:
        if table_name not in existing_tables:
            continue
        if index_name not in _existing_index_names(inspector, table_name):
            op.create_index(index_name, table_name, columns)

    for _index_name, ddl in _EXPRESSION_INDEXES:
        bind.execute(sa.text(ddl))

    if bind.dialect.name == "postgresql":
        # Best-effort pg_trgm GIN indexes for sub-millisecond substring search at 100k+ accounts.
        # Wrapped in a savepoint so restricted DB users without CREATE EXTENSION privilege still upgrade cleanly.
        try:
            with bind.begin_nested():
                bind.execute(sa.text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
                for _index_name, ddl in _PG_TRGM_INDEXES:
                    bind.execute(sa.text(ddl))
        except Exception:  # noqa: BLE001
            pass


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())

    if bind.dialect.name == "postgresql":
        for index_name, _ddl in _PG_TRGM_INDEXES:
            bind.execute(sa.text(f"DROP INDEX IF EXISTS {index_name}"))

    for index_name, _ddl in _EXPRESSION_INDEXES:
        bind.execute(sa.text(f"DROP INDEX IF EXISTS {index_name}"))

    for table_name, index_name, _columns in reversed(_STANDARD_INDEXES):
        if table_name in existing_tables and index_name in _existing_index_names(inspector, table_name):
            op.drop_index(index_name, table_name=table_name)

    if "analytics_daily_rollups" in existing_tables:
        schema.analytics_daily_rollups.drop(bind=bind, checkfirst=True)
