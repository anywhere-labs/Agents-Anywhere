"""Add aa.chat.v1 multi-party human + AI collaboration tables (`chat_*`).

Revision ID: v3_17
Revises: v3_16
Create Date: 2026-12-27
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_17"
down_revision = "v3_16"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing = set(inspector.get_table_names())

    if "chat_rooms" not in existing:
        op.create_table(
            "chat_rooms",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("kind", sa.Text(), nullable=False, server_default="group"),
            sa.Column("title", sa.Text(), nullable=False),
            sa.Column("encryption", sa.Text(), nullable=False, server_default="none"),
            sa.Column("owner_user_id", sa.Text(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("has_external_humans", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("epoch", sa.Integer(), nullable=False, server_default="1"),
            sa.Column("roster_version", sa.Integer(), nullable=False, server_default="1"),
            sa.Column("next_seq", sa.BigInteger(), nullable=False, server_default="1"),
            sa.Column("leader_participant_id", sa.Text(), nullable=True),
            sa.Column("busy_delivery_policy", sa.Text(), nullable=False, server_default="queue"),
            sa.Column("paused", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("pause_reason", sa.Text(), nullable=True),
            sa.Column("max_auto_hops", sa.Integer(), nullable=False, server_default="20"),
            sa.Column("current_auto_hops", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("ext_json", sa.Text(), nullable=True),
            sa.Column("created_at", sa.Text(), nullable=False),
            sa.Column("updated_at", sa.Text(), nullable=False),
            sa.Column("archived_at", sa.Text(), nullable=True),
        )
        op.create_index("idx_chat_rooms_owner", "chat_rooms", ["owner_user_id", "archived_at"])

    if "chat_participants" not in existing:
        op.create_table(
            "chat_participants",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("room_id", sa.Text(), sa.ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
            sa.Column("kind", sa.Text(), nullable=False),
            sa.Column("handle", sa.Text(), nullable=False),
            sa.Column("display_name", sa.Text(), nullable=False),
            sa.Column("role", sa.Text(), nullable=False, server_default="member"),
            sa.Column("user_id", sa.Text(), nullable=True),
            sa.Column("email", sa.Text(), nullable=True),
            sa.Column("avatar_url", sa.Text(), nullable=True),
            sa.Column("device_id", sa.Text(), nullable=True),
            sa.Column("device_name", sa.Text(), nullable=True),
            sa.Column("device_color", sa.Text(), nullable=True),
            sa.Column("session_id", sa.Text(), nullable=True),
            sa.Column("agent_id", sa.Text(), nullable=True),
            sa.Column("agent_name", sa.Text(), nullable=True),
            sa.Column("cwd", sa.Text(), nullable=True),
            sa.Column("subject_owner_user_id", sa.Text(), nullable=True),
            sa.Column("added_by_user_id", sa.Text(), nullable=True),
            sa.Column("activity", sa.Text(), nullable=False, server_default="idle"),
            sa.Column("activity_updated_at", sa.Text(), nullable=True),
            sa.Column("last_delivered_seq", sa.BigInteger(), nullable=False, server_default="0"),
            sa.Column("last_roster_version", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("last_session_epoch", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("joined_at", sa.Text(), nullable=False),
            sa.Column("removed_at", sa.Text(), nullable=True),
        )
        op.create_index("idx_chat_participants_room_active", "chat_participants", ["room_id", "removed_at"])
        op.create_index("idx_chat_participants_user_active", "chat_participants", ["user_id", "removed_at"])
        op.create_index("idx_chat_participants_device_active", "chat_participants", ["device_id", "removed_at"])
        op.create_index(
            "uq_chat_participants_agent_session_active",
            "chat_participants",
            ["device_id", "session_id"],
            unique=True,
            postgresql_where=sa.text("kind = 'agent' AND removed_at IS NULL"),
            sqlite_where=sa.text("kind = 'agent' AND removed_at IS NULL"),
        )
        op.create_index(
            "uq_chat_participants_room_handle_active",
            "chat_participants",
            ["room_id", "handle"],
            unique=True,
            postgresql_where=sa.text("removed_at IS NULL"),
            sqlite_where=sa.text("removed_at IS NULL"),
        )
        op.create_index(
            "uq_chat_participants_room_human_active",
            "chat_participants",
            ["room_id", "user_id"],
            unique=True,
            postgresql_where=sa.text("kind = 'human' AND removed_at IS NULL"),
            sqlite_where=sa.text("kind = 'human' AND removed_at IS NULL"),
        )

    if "chat_events" not in existing:
        op.create_table(
            "chat_events",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("room_id", sa.Text(), sa.ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
            sa.Column("epoch", sa.Integer(), nullable=False, server_default="1"),
            sa.Column("seq", sa.BigInteger(), nullable=False),
            sa.Column("kind", sa.Text(), nullable=False),
            sa.Column("payload_json", sa.Text(), nullable=False),
            sa.Column("client_msg_id", sa.Text(), nullable=True),
            sa.Column("created_at", sa.Text(), nullable=False),
        )
        op.create_index("uq_chat_events_room_seq", "chat_events", ["room_id", "seq"], unique=True)
        op.create_index(
            "uq_chat_events_room_client_msg_id",
            "chat_events",
            ["room_id", "client_msg_id"],
            unique=True,
            postgresql_where=sa.text("client_msg_id IS NOT NULL"),
            sqlite_where=sa.text("client_msg_id IS NOT NULL"),
        )
        op.create_index("idx_chat_events_room_kind_seq", "chat_events", ["room_id", "kind", "seq"])

    if "chat_deliveries" not in existing:
        op.create_table(
            "chat_deliveries",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("room_id", sa.Text(), sa.ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
            sa.Column("event_id", sa.Text(), sa.ForeignKey("chat_events.id", ondelete="CASCADE"), nullable=False),
            sa.Column("event_seq", sa.BigInteger(), nullable=False),
            sa.Column(
                "target_participant_id",
                sa.Text(),
                sa.ForeignKey("chat_participants.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("role", sa.Text(), nullable=False),
            sa.Column("requested_policy", sa.Text(), nullable=False, server_default="queue"),
            sa.Column("status", sa.Text(), nullable=False, server_default="pending"),
            sa.Column("error_code", sa.Text(), nullable=True),
            sa.Column("error_message", sa.Text(), nullable=True),
            sa.Column("created_at", sa.Text(), nullable=False),
            sa.Column("updated_at", sa.Text(), nullable=False),
        )
        op.create_index("idx_chat_deliveries_room_event_seq", "chat_deliveries", ["room_id", "event_seq"])
        op.create_index("idx_chat_deliveries_target_status", "chat_deliveries", ["target_participant_id", "status"])

    if "chat_read_cursors" not in existing:
        op.create_table(
            "chat_read_cursors",
            sa.Column("room_id", sa.Text(), sa.ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
            sa.Column("user_id", sa.Text(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("last_read_seq", sa.BigInteger(), nullable=False, server_default="0"),
            sa.Column("updated_at", sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint("room_id", "user_id"),
        )

    if "chat_invites" not in existing:
        op.create_table(
            "chat_invites",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("room_id", sa.Text(), sa.ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
            sa.Column("created_by_user_id", sa.Text(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("token_hash", sa.Text(), nullable=False, unique=True),
            sa.Column("invitee_email", sa.Text(), nullable=True),
            sa.Column("expires_at", sa.BigInteger(), nullable=False),
            sa.Column("accepted_by_user_id", sa.Text(), nullable=True),
            sa.Column("accepted_at", sa.Text(), nullable=True),
            sa.Column("revoked_at", sa.Text(), nullable=True),
            sa.Column("created_at", sa.Text(), nullable=False),
        )
        op.create_index("idx_chat_invites_room", "chat_invites", ["room_id", "revoked_at", "expires_at"])

    if "chat_wake_states" not in existing:
        op.create_table(
            "chat_wake_states",
            sa.Column("room_id", sa.Text(), sa.ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False),
            sa.Column(
                "participant_id",
                sa.Text(),
                sa.ForeignKey("chat_participants.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("wake_id", sa.Text(), nullable=False),
            sa.Column("active_event_id", sa.Text(), nullable=False),
            sa.Column("active_event_seq", sa.BigInteger(), nullable=False),
            sa.Column("role", sa.Text(), nullable=False),
            sa.Column("posted_since_wake", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("nudged", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("updated_at", sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint("room_id", "participant_id"),
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing = set(inspector.get_table_names())
    for table_name in (
        "chat_wake_states",
        "chat_invites",
        "chat_read_cursors",
        "chat_deliveries",
        "chat_events",
        "chat_participants",
        "chat_rooms",
    ):
        if table_name in existing:
            op.drop_table(table_name)
