"""Store room-scoped artifacts alongside the existing message timeline."""

import sqlalchemy as sa
from alembic import op

revision = "v3_19"
down_revision = "v3_18"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # v3_1 creates the current metadata on a fresh installation.
    if sa.inspect(op.get_bind()).has_table("chat_artifacts"):
        return
    op.create_table(
        "chat_artifacts",
        sa.Column("artifact_id", sa.Text, primary_key=True),
        sa.Column(
            "room_id", sa.Text, sa.ForeignKey("chat_rooms.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("producer_participant_id", sa.Text, nullable=False),
        sa.Column("published_by_user_id", sa.Text, nullable=False),
        sa.Column("client_artifact_id", sa.Text, nullable=False),
        sa.Column("request_hash", sa.Text, nullable=False),
        sa.Column("kind", sa.Text, nullable=False),
        sa.Column("title", sa.Text, nullable=False),
        sa.Column("summary", sa.Text),
        sa.Column("drive_file_id", sa.Text),
        sa.Column("payload_json", sa.Text, nullable=False),
        sa.Column("source_event_seq", sa.BigInteger),
        sa.Column("created_at", sa.Text, nullable=False),
        sa.Column("archived_at", sa.Text),
    )
    op.create_index(
        "uq_chat_artifacts_request",
        "chat_artifacts",
        ["room_id", "published_by_user_id", "producer_participant_id", "client_artifact_id"],
        unique=True,
    )
    for name, keys in [("room", []), ("kind", ["kind"])]:
        op.create_index(
            f"idx_chat_artifacts_{name}",
            "chat_artifacts",
            ["room_id", "archived_at", *keys, "created_at", "artifact_id"],
        )


def downgrade() -> None:
    op.drop_table("chat_artifacts")
