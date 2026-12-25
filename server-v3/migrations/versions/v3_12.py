"""Add persistent deletion tombstone columns (`deleted`, `deleted_at`) to `assistant_conversations`.

Revision ID: v3_12
Revises: v3_11
Create Date: 2026-12-19
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_12"
down_revision = "v3_11"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "assistant_conversations" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("assistant_conversations")}
    if "deleted" not in cols:
        op.add_column(
            "assistant_conversations",
            sa.Column("deleted", sa.Integer(), nullable=False, server_default="0"),
        )
    if "deleted_at" not in cols:
        op.add_column(
            "assistant_conversations",
            sa.Column("deleted_at", sa.BigInteger(), nullable=True),
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "assistant_conversations" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("assistant_conversations")}
    if "deleted_at" in cols:
        op.drop_column("assistant_conversations", "deleted_at")
    if "deleted" in cols:
        op.drop_column("assistant_conversations", "deleted")
