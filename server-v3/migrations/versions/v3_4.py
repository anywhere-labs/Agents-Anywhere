"""Persist synced OAuth/OIDC plan and entitlements on users.

Revision ID: v3_4
Revises: v3_3
Create Date: 2026-12-08
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_4"
down_revision = "v3_3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("users")}
    if "plan" not in cols:
        op.add_column("users", sa.Column("plan", sa.Text(), nullable=True))
    if "entitlements_json" not in cols:
        op.add_column("users", sa.Column("entitlements_json", sa.Text(), nullable=True))
    if "entitlements_synced_at" not in cols:
        op.add_column("users", sa.Column("entitlements_synced_at", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("users")}
    if "entitlements_synced_at" in cols:
        op.drop_column("users", "entitlements_synced_at")
    if "entitlements_json" in cols:
        op.drop_column("users", "entitlements_json")
    if "plan" in cols:
        op.drop_column("users", "plan")
