"""Add anonymous aggregated telemetry tables (`telemetry_daily_metrics` & `telemetry_daily_anon_seen`).

Revision ID: v3_14
Revises: v3_13
Create Date: 2026-12-19
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "v3_14"
down_revision = "v3_13"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "telemetry_daily_metrics" not in tables:
        op.create_table(
            "telemetry_daily_metrics",
            sa.Column("bucket_date", sa.Text(), nullable=False),
            sa.Column("channel", sa.Text(), nullable=False),
            sa.Column("platform", sa.Text(), nullable=False),
            sa.Column("app_version", sa.Text(), nullable=False),
            sa.Column("event_name", sa.Text(), nullable=False),
            sa.Column("dim_key", sa.Text(), nullable=False, server_default=""),
            sa.Column("event_count", sa.BigInteger(), nullable=False, server_default="0"),
            sa.Column("unique_devices", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("updated_at", sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint(
                "bucket_date",
                "channel",
                "platform",
                "app_version",
                "event_name",
                "dim_key",
            ),
        )
        op.create_index(
            "idx_telemetry_daily_metrics_date_event",
            "telemetry_daily_metrics",
            ["bucket_date", "event_name"],
        )
        op.create_index(
            "idx_telemetry_daily_metrics_date_channel",
            "telemetry_daily_metrics",
            ["bucket_date", "channel"],
        )

    if "telemetry_daily_anon_seen" not in tables:
        op.create_table(
            "telemetry_daily_anon_seen",
            sa.Column("bucket_date", sa.Text(), nullable=False),
            sa.Column("metric_hash", sa.Text(), nullable=False),
            sa.Column("anon_hash", sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint("bucket_date", "metric_hash", "anon_hash"),
        )
        op.create_index(
            "idx_telemetry_daily_anon_seen_date",
            "telemetry_daily_anon_seen",
            ["bucket_date"],
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "telemetry_daily_anon_seen" in tables:
        op.drop_index("idx_telemetry_daily_anon_seen_date", table_name="telemetry_daily_anon_seen")
        op.drop_table("telemetry_daily_anon_seen")

    if "telemetry_daily_metrics" in tables:
        op.drop_index("idx_telemetry_daily_metrics_date_channel", table_name="telemetry_daily_metrics")
        op.drop_index("idx_telemetry_daily_metrics_date_event", table_name="telemetry_daily_metrics")
        op.drop_table("telemetry_daily_metrics")
