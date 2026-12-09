"""Persist device indicator color on devices.

Revision ID: v3_5
Revises: v3_4
Create Date: 2026-12-09
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_5"
down_revision = "v3_4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "devices" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("devices")}
    if "color" not in cols:
        op.add_column("devices", sa.Column("color", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "devices" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("devices")}
    if "color" in cols:
        op.drop_column("devices", "color")
