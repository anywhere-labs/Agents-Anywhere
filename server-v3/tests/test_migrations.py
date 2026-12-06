"""Verify Alembic v3_1 initial migration upgrades and downgrades cleanly."""

from __future__ import annotations

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text

from aa_control.infra.db.schema import metadata

SERVER_ROOT = Path(__file__).resolve().parents[1]


def test_alembic_v3_1_upgrade_and_downgrade(tmp_path: Path) -> None:
    db_file = tmp_path / "alembic_test.sqlite"
    sync_engine = create_engine(f"sqlite:///{db_file}")

    cfg = Config(str(SERVER_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(SERVER_ROOT / "migrations"))

    with sync_engine.connect() as conn:
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "head")
        tables_after_up = set(inspect(conn).get_table_names()) - {"alembic_version"}
        assert tables_after_up == set(metadata.tables.keys())

        command.downgrade(cfg, "base")
        tables_after_down = set(inspect(conn).get_table_names()) - {"alembic_version"}
        assert tables_after_down == set()

        command.upgrade(cfg, "head")
        tables_re_up = set(inspect(conn).get_table_names()) - {"alembic_version"}
        assert tables_re_up == set(metadata.tables.keys())

        # Incremental v3_1 -> v3_2 -> v3_1 -> head check (verifies idempotent indexes & rollup table).
        command.downgrade(cfg, "v3_1")
        tables_v3_1 = set(inspect(conn).get_table_names()) - {"alembic_version"}
        assert "analytics_daily_rollups" not in tables_v3_1

        command.upgrade(cfg, "v3_2")
        tables_v3_2 = set(inspect(conn).get_table_names()) - {"alembic_version"}
        assert "analytics_daily_rollups" in tables_v3_2
        sqlite_indexes = {
            row[0]
            for row in conn.execute(
                text("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='users'")
            ).all()
        }
        assert "idx_users_created_at" in sqlite_indexes
        assert "idx_users_lower_email" in sqlite_indexes
        assert "idx_users_lower_display_name" in sqlite_indexes

    sync_engine.dispose()
