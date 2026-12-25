"""Persist per-user announcement read timestamp for cross-device dismissal sync.

Revision ID: v3_6
Revises: v3_5
Create Date: 2026-12-10
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_6"
down_revision = "v3_5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("users")}
    if "announcement_read_at" not in cols:
        op.add_column("users", sa.Column("announcement_read_at", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("users")}
    if "announcement_read_at" in cols:
        op.drop_column("users", "announcement_read_at")
