"""Add resumable chat dispatch and correlated execution receipts. Legacy rows have no schedule."""

import sqlalchemy as sa
from alembic import op

revision = "v3_18"
down_revision = "v3_17"
branch_labels = None
depends_on = None

COLUMNS = {
    "rooms": {"client_request_id": "Text", "request_hash": "Text", "nudge_policy": "Text"},
    "participants": {
        "client_request_id": "Text",
        "request_hash": "Text",
        "activity_revision": "BigInteger",
        "activity_detail": "Text",
        "aap_epoch": "Text",
    },
    "events": {
        "request_hash": "Text",
        "original_client_id": "Text",
        "interaction_state": "Text",
        "source_participant_id": "Text",
    },
    "deliveries": {
        "execution_status": "Text",
        "version": "BigInteger",
        "reply_event_id": "Text",
        "aap_client_msg_id": "Text",
        "aap_turn_id": "Text",
        "aap_queue_id": "Text",
        "aap_item_id": "Text",
        "aap_epoch": "Text",
        "last_revision": "BigInteger",
        "finished_at": "Text",
        "has_final_reply": "Boolean",
        "lease_token": "Text",
        "lease_until": "BigInteger",
        "next_attempt_at": "BigInteger",
        "dispatched_at": "Text",
        "nudged_at": "Text",
        "expires_at": "Text",
        "initiator_id": "Text",
    },
}
INDEXES = [
    ("rooms", "request", ["owner_user_id", "client_request_id"], True),
    ("participants", "request", ["room_id", "added_by_user_id", "client_request_id"], True),
    ("deliveries", "ready", ["next_attempt_at", "target_participant_id"], False),
    ("deliveries", "source", ["target_participant_id", "aap_client_msg_id"], False),
    ("events", "interaction", ["room_id", "interaction_state"], False),
]


def upgrade() -> None:
    # v3_1 bootstraps from current metadata. A fresh database already has these fields.
    inspector = sa.inspect(op.get_bind())
    for table, columns in COLUMNS.items():
        existing = {col["name"] for col in inspector.get_columns(f"chat_{table}")}
        for key, kind in columns.items():
            if key in existing:
                continue
            op.add_column(f"chat_{table}", sa.Column(key, getattr(sa, kind)(), nullable=True))
    for table, name, keys, unique in INDEXES:
        if any(
            i["name"] == f"idx_chat_{table}_{name}" for i in inspector.get_indexes(f"chat_{table}")
        ):
            continue
        op.create_index(f"idx_chat_{table}_{name}", f"chat_{table}", keys, unique=unique)


def downgrade() -> None:
    for table, name, _, _ in reversed(INDEXES):
        op.drop_index(f"idx_chat_{table}_{name}", table_name=f"chat_{table}")
    for table, columns in COLUMNS.items():
        for key in reversed(columns):
            op.drop_column(f"chat_{table}", key)
