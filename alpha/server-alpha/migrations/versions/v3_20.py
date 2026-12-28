"""Record per-device Orches availability and an independent sidebar catchup cursor."""

import sqlalchemy as sa
from alembic import op

revision = "v3_20"
down_revision = "v3_19"
branch_labels = None
depends_on = None

_COLUMNS = (
    ("devices", "orches_cli_installed", sa.Boolean()),
    ("chat_participants", "last_artifact_id", sa.Text()),
)


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    for table, name, dtype in _COLUMNS:
        # A fresh v3_1 installation already contains current metadata.
        if name not in {col["name"] for col in inspector.get_columns(table)}:
            op.add_column(table, sa.Column(name, dtype, nullable=True))


def downgrade() -> None:
    for table, name, _ in reversed(_COLUMNS):
        op.drop_column(table, name)
