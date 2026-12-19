"""Add users.notify_shared_activity column for collaborator/shared-device notification opt-in (default off).

Revision ID: v3_10
Revises: v3_9
Create Date: 2026-12-14
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_10"
down_revision = "v3_9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("users")}
    if "notify_shared_activity" not in cols:
        op.add_column(
            "users",
            sa.Column("notify_shared_activity", sa.Integer(), nullable=False, server_default="0"),
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("users")}
    if "notify_shared_activity" in cols:
        op.drop_column("users", "notify_shared_activity")
