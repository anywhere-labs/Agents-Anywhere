"""Add nullable `client_id` column on `assistant_tokens_connections` for multi-client OAuth refresh/revoke.

Revision ID: v3_16
Revises: v3_15
Create Date: 2026-12-22
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_16"
down_revision = "v3_15"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "assistant_tokens_connections" not in set(inspector.get_table_names()):
        return
    cols = {col["name"] for col in inspector.get_columns("assistant_tokens_connections")}
    if "client_id" not in cols:
        op.add_column("assistant_tokens_connections", sa.Column("client_id", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "assistant_tokens_connections" not in set(inspector.get_table_names()):
        return
    cols = {col["name"] for col in inspector.get_columns("assistant_tokens_connections")}
    if "client_id" in cols:
        with op.batch_alter_table("assistant_tokens_connections") as batch_op:
            batch_op.drop_column("client_id")
