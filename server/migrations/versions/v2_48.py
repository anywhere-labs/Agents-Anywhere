"""User credential epochs for token revocation.

Revision ID: v2_48
Revises: v2_47
"""

from alembic import op

revision = "v2_48"
down_revision = "v2_47"
branch_labels = None
depends_on = None


def upgrade():
    op.execute(
        """
ALTER TABLE users ADD COLUMN auth_epoch BIGINT NOT NULL DEFAULT 0
"""
    )
    op.execute(
        """
CREATE TABLE revoked_users (
 user_id TEXT PRIMARY KEY,
 auth_epoch BIGINT NOT NULL
)
"""
    )


def downgrade():
    op.execute("DROP TABLE revoked_users")
    op.execute("ALTER TABLE users DROP COLUMN auth_epoch")
