"""Extend user_model_providers for v2 multi-protocol profiles and add Tokens model overrides.

Revision ID: v3_8
Revises: v3_7
Create Date: 2026-12-11
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_8"
down_revision = "v3_7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "user_model_providers" in tables:
        cols = {col["name"] for col in inspector.get_columns("user_model_providers")}
        if "schema_version" not in cols:
            op.add_column(
                "user_model_providers",
                sa.Column("schema_version", sa.Integer(), nullable=False, server_default="1"),
            )
        if "model_mode" not in cols:
            op.add_column(
                "user_model_providers",
                sa.Column("model_mode", sa.Text(), nullable=True),
            )
        if "endpoints_json" not in cols:
            op.add_column(
                "user_model_providers",
                sa.Column("endpoints_json", sa.Text(), nullable=True),
            )
        if "models_meta_json" not in cols:
            op.add_column(
                "user_model_providers",
                sa.Column("models_meta_json", sa.Text(), nullable=True),
            )
        if "models_fetched_at" not in cols:
            op.add_column(
                "user_model_providers",
                sa.Column("models_fetched_at", sa.BigInteger(), nullable=True),
            )

    if "assistant_tokens_connections" in tables:
        cols = {col["name"] for col in inspector.get_columns("assistant_tokens_connections")}
        if "model_overrides_json" not in cols:
            op.add_column(
                "assistant_tokens_connections",
                sa.Column("model_overrides_json", sa.Text(), nullable=True),
            )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "assistant_tokens_connections" in tables:
        cols = {col["name"] for col in inspector.get_columns("assistant_tokens_connections")}
        if "model_overrides_json" in cols:
            op.drop_column("assistant_tokens_connections", "model_overrides_json")

    if "user_model_providers" in tables:
        cols = {col["name"] for col in inspector.get_columns("user_model_providers")}
        for col_name in (
            "models_fetched_at",
            "models_meta_json",
            "endpoints_json",
            "model_mode",
            "schema_version",
        ):
            if col_name in cols:
                op.drop_column("user_model_providers", col_name)
