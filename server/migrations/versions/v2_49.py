"""OAuth pending token one-shot consumption.

Revision ID: v2_49
Revises: v2_48
"""

from alembic import op

revision = "v2_49"
down_revision = "v2_48"
branch_labels = None
depends_on = None


def upgrade():
    op.execute(
        """
CREATE TABLE oauth_pending_nonces (
 nonce_hash TEXT PRIMARY KEY,
 expires_at TEXT NOT NULL,
 created_at TEXT NOT NULL
)
"""
    )


def downgrade():
    op.execute("DROP TABLE oauth_pending_nonces")
