"""Add drive_share_links table for revocable short public Cloud Drive download links.

Revision ID: v3_11
Revises: v3_10
Create Date: 2026-12-15
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_11"
down_revision = "v3_10"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "drive_share_links" not in tables:
        op.create_table(
            "drive_share_links",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("file_id", sa.Text(), sa.ForeignKey("drive_files.id", ondelete="CASCADE"), nullable=False),
            sa.Column("user_id", sa.Text(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("code", sa.Text(), nullable=False, unique=True),
            sa.Column("expires_at", sa.BigInteger(), nullable=False),
            sa.Column("download_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("last_downloaded_at", sa.Text(), nullable=True),
            sa.Column("revoked_at", sa.Text(), nullable=True),
            sa.Column("created_at", sa.Text(), nullable=False),
        )
        op.create_index(
            "idx_drive_share_links_file",
            "drive_share_links",
            ["file_id", "revoked_at", "expires_at"],
        )
        op.create_index(
            "idx_drive_share_links_user",
            "drive_share_links",
            ["user_id", "created_at"],
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "drive_share_links" in tables:
        op.drop_index("idx_drive_share_links_user", table_name="drive_share_links")
        op.drop_index("idx_drive_share_links_file", table_name="drive_share_links")
        op.drop_table("drive_share_links")
