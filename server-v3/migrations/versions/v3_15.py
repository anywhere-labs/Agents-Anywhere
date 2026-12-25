"""Add nullable `push_token_version` column on `clients` for push registration generation verification.

Revision ID: v3_15
Revises: v3_14
Create Date: 2026-12-21
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_15"
down_revision = "v3_14"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "clients" not in set(inspector.get_table_names()):
        return
    cols = {col["name"] for col in inspector.get_columns("clients")}
    if "push_token_version" not in cols:
        op.add_column("clients", sa.Column("push_token_version", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "clients" not in set(inspector.get_table_names()):
        return
    cols = {col["name"] for col in inspector.get_columns("clients")}
    if "push_token_version" in cols:
        with op.batch_alter_table("clients") as batch_op:
            batch_op.drop_column("push_token_version")
