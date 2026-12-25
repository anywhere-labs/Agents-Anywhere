"""Add per-category notification preference columns on users table (expand-first defaults).

Revision ID: v3_13
Revises: v3_12
Create Date: 2026-12-19
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_13"
down_revision = "v3_12"
branch_labels = None
depends_on = None

_NEW_USER_COLUMNS: tuple[tuple[str, str], ...] = (
    ("notify_on_approval", "1"),
    ("notify_on_question", "1"),
    ("notify_on_complete", "1"),
    ("notify_on_error", "1"),
    ("notify_sound", "1"),
)


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("users")}
    for col_name, default_val in _NEW_USER_COLUMNS:
        if col_name not in cols:
            op.add_column(
                "users",
                sa.Column(col_name, sa.Integer(), nullable=False, server_default=default_val),
            )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return
    cols = {col["name"] for col in inspector.get_columns("users")}
    for col_name, _default_val in reversed(_NEW_USER_COLUMNS):
        if col_name in cols:
            op.drop_column("users", col_name)
