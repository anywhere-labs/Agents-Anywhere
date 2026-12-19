"""Store per-user Tokens Anywhere site origin on assistant_tokens_connections.

Revision ID: v3_3
Revises: v3_2
Create Date: 2026-12-07
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_3"
down_revision = "v3_2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "assistant_tokens_connections" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("assistant_tokens_connections")}
    if "tokens_url" not in cols:
        op.add_column("assistant_tokens_connections", sa.Column("tokens_url", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "assistant_tokens_connections" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("assistant_tokens_connections")}
    if "tokens_url" in cols:
        op.drop_column("assistant_tokens_connections", "tokens_url")
