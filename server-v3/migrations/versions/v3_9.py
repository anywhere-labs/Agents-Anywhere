"""Add device_shares and device_share_invites tables for cross-user device sharing.

Revision ID: v3_9
Revises: v3_8
Create Date: 2026-12-13
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_9"
down_revision = "v3_8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "device_shares" not in tables:
        op.create_table(
            "device_shares",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("device_id", sa.Text(), sa.ForeignKey("devices.id", ondelete="CASCADE"), nullable=False),
            sa.Column("owner_user_id", sa.Text(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("guest_user_id", sa.Text(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("role", sa.Text(), nullable=False, server_default="collaborator"),
            sa.Column("status", sa.Text(), nullable=False, server_default="active"),
            sa.Column("created_at", sa.Text(), nullable=False),
            sa.Column("revoked_at", sa.Text(), nullable=True),
            sa.Column("revoked_by", sa.Text(), nullable=True),
            sa.Column("device_revoked_at", sa.Text(), nullable=True),
        )
        op.create_index("idx_device_shares_device_status", "device_shares", ["device_id", "status"])
        op.create_index("idx_device_shares_guest_status", "device_shares", ["guest_user_id", "status"])
        op.create_index(
            "uq_device_shares_device_guest_active",
            "device_shares",
            ["device_id", "guest_user_id"],
            unique=True,
            postgresql_where=sa.text("status = 'active'"),
            sqlite_where=sa.text("status = 'active'"),
        )

    if "device_share_invites" not in tables:
        op.create_table(
            "device_share_invites",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("device_id", sa.Text(), sa.ForeignKey("devices.id", ondelete="CASCADE"), nullable=False),
            sa.Column("owner_user_id", sa.Text(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("token_hash", sa.Text(), nullable=False, unique=True),
            sa.Column("invitee_email", sa.Text(), nullable=True),
            sa.Column("role", sa.Text(), nullable=False, server_default="collaborator"),
            sa.Column("max_uses", sa.Integer(), nullable=False, server_default="1"),
            sa.Column("use_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("expires_at", sa.BigInteger(), nullable=False),
            sa.Column("revoked_at", sa.Text(), nullable=True),
            sa.Column("created_at", sa.Text(), nullable=False),
        )
        op.create_index(
            "idx_device_share_invites_device",
            "device_share_invites",
            ["device_id", "revoked_at", "expires_at"],
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "device_share_invites" in tables:
        op.drop_index("idx_device_share_invites_device", table_name="device_share_invites")
        op.drop_table("device_share_invites")

    if "device_shares" in tables:
        op.drop_index("uq_device_shares_device_guest_active", table_name="device_shares")
        op.drop_index("idx_device_shares_guest_status", table_name="device_shares")
        op.drop_index("idx_device_shares_device_status", table_name="device_shares")
        op.drop_table("device_shares")
