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

        # Incremental v3_3 -> v3_4 -> v3_3 -> head check (user plan & entitlements persistence).
        command.upgrade(cfg, "v3_3")
        user_cols_v3_3 = {col["name"] for col in inspect(conn).get_columns("users")}
        assert "plan" not in user_cols_v3_3
        assert "entitlements_json" not in user_cols_v3_3
        assert "entitlements_synced_at" not in user_cols_v3_3

        command.upgrade(cfg, "v3_4")
        user_cols_v3_4 = {col["name"] for col in inspect(conn).get_columns("users")}
        assert {"plan", "entitlements_json", "entitlements_synced_at"} <= user_cols_v3_4

        command.downgrade(cfg, "v3_3")
        user_cols_after_down = {col["name"] for col in inspect(conn).get_columns("users")}
        assert "entitlements_json" not in user_cols_after_down

        command.upgrade(cfg, "head")
        user_cols_head = {col["name"] for col in inspect(conn).get_columns("users")}
        assert {"plan", "entitlements_json", "entitlements_synced_at"} <= user_cols_head

        # Incremental v3_4 -> v3_5 -> v3_4 -> head check (device indicator color persistence).
        command.downgrade(cfg, "v3_4")
        dev_cols_v3_4 = {col["name"] for col in inspect(conn).get_columns("devices")}
        assert "color" not in dev_cols_v3_4

        command.upgrade(cfg, "v3_5")
        dev_cols_v3_5 = {col["name"] for col in inspect(conn).get_columns("devices")}
        assert "color" in dev_cols_v3_5

        command.downgrade(cfg, "v3_4")
        assert "color" not in {col["name"] for col in inspect(conn).get_columns("devices")}

        command.upgrade(cfg, "head")
        assert "color" in {col["name"] for col in inspect(conn).get_columns("devices")}

        # Incremental v3_6 -> v3_7 -> v3_6 -> head check (user_model_providers table).
        command.downgrade(cfg, "v3_6")
        assert "user_model_providers" not in set(inspect(conn).get_table_names())

        command.upgrade(cfg, "v3_7")
        assert "user_model_providers" in set(inspect(conn).get_table_names())
        prov_cols = {col["name"] for col in inspect(conn).get_columns("user_model_providers")}
        assert {"user_id", "provider_id", "encrypted", "deleted", "api_key_enc", "nonce", "ciphertext"} <= prov_cols

        command.downgrade(cfg, "v3_6")
        assert "user_model_providers" not in set(inspect(conn).get_table_names())

        command.upgrade(cfg, "head")
        assert "user_model_providers" in set(inspect(conn).get_table_names())

        # Incremental v3_7 -> v3_8 -> v3_7 -> head check (v2 multi-protocol providers & Tokens model overrides).
        command.downgrade(cfg, "v3_7")
        prov_cols_v3_7 = {col["name"] for col in inspect(conn).get_columns("user_model_providers")}
        tok_cols_v3_7 = {col["name"] for col in inspect(conn).get_columns("assistant_tokens_connections")}
        assert "endpoints_json" not in prov_cols_v3_7
        assert "models_meta_json" not in prov_cols_v3_7
        assert "model_overrides_json" not in tok_cols_v3_7

        command.upgrade(cfg, "v3_8")
        prov_cols_v3_8 = {col["name"] for col in inspect(conn).get_columns("user_model_providers")}
        tok_cols_v3_8 = {col["name"] for col in inspect(conn).get_columns("assistant_tokens_connections")}
        assert {
            "schema_version",
            "model_mode",
            "endpoints_json",
            "models_meta_json",
            "models_fetched_at",
        } <= prov_cols_v3_8
        assert "model_overrides_json" in tok_cols_v3_8

        command.downgrade(cfg, "v3_7")
        assert "endpoints_json" not in {col["name"] for col in inspect(conn).get_columns("user_model_providers")}
        assert "model_overrides_json" not in {
            col["name"] for col in inspect(conn).get_columns("assistant_tokens_connections")
        }

        command.upgrade(cfg, "head")
        assert "endpoints_json" in {col["name"] for col in inspect(conn).get_columns("user_model_providers")}
        assert "model_overrides_json" in {
            col["name"] for col in inspect(conn).get_columns("assistant_tokens_connections")
        }

        # Incremental v3_8 -> v3_9 -> v3_8 -> head check (device_shares & device_share_invites).
        command.downgrade(cfg, "v3_8")
        tables_v3_8 = set(inspect(conn).get_table_names())
        assert "device_shares" not in tables_v3_8
        assert "device_share_invites" not in tables_v3_8

        command.upgrade(cfg, "v3_9")
        tables_v3_9 = set(inspect(conn).get_table_names())
        assert {"device_shares", "device_share_invites"} <= tables_v3_9

        command.downgrade(cfg, "v3_8")
        assert "device_shares" not in set(inspect(conn).get_table_names())

        command.upgrade(cfg, "head")
        assert {"device_shares", "device_share_invites"} <= set(inspect(conn).get_table_names())

        # Incremental v3_9 -> v3_10 -> v3_9 -> head check (users.notify_shared_activity).
        command.downgrade(cfg, "v3_9")
        assert "notify_shared_activity" not in {col["name"] for col in inspect(conn).get_columns("users")}

        command.upgrade(cfg, "v3_10")
        assert "notify_shared_activity" in {col["name"] for col in inspect(conn).get_columns("users")}

        command.downgrade(cfg, "v3_9")
        assert "notify_shared_activity" not in {col["name"] for col in inspect(conn).get_columns("users")}

        command.upgrade(cfg, "head")
        assert "notify_shared_activity" in {col["name"] for col in inspect(conn).get_columns("users")}

        # Incremental v3_10 -> v3_11 -> v3_10 -> head check (drive_share_links table).
        command.downgrade(cfg, "v3_10")
        assert "drive_share_links" not in set(inspect(conn).get_table_names())

        command.upgrade(cfg, "v3_11")
        assert "drive_share_links" in set(inspect(conn).get_table_names())
        link_cols = {col["name"] for col in inspect(conn).get_columns("drive_share_links")}
        assert {"id", "file_id", "user_id", "code", "expires_at", "download_count", "revoked_at"} <= link_cols

        command.downgrade(cfg, "v3_10")
        assert "drive_share_links" not in set(inspect(conn).get_table_names())

        command.upgrade(cfg, "head")
        assert "drive_share_links" in set(inspect(conn).get_table_names())

        # Incremental v3_11 -> v3_12 -> v3_11 -> head check (assistant_conversations tombstones).
        command.downgrade(cfg, "v3_11")
        asst_cols_v3_11 = {col["name"] for col in inspect(conn).get_columns("assistant_conversations")}
        assert "deleted" not in asst_cols_v3_11
        assert "deleted_at" not in asst_cols_v3_11

        # Insert an existing user + live assistant conversation before upgrading to v3_12
        # to verify Expand-First migration preserves existing rows with deleted=0, deleted_at=NULL.
        conn.execute(
            text(
                "INSERT INTO users (id, password_hash, role, disabled, display_name, created_at, updated_at) "
                "VALUES ('u_mig_12', 'h', 'member', 0, 'Mig', '2026-12-19T00:00:00Z', '2026-12-19T00:00:00Z')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO assistant_conversations "
                "(user_id, conversation_id, encrypted, title, updated_at, content_hash, device, size_bytes, server_updated_at) "
                "VALUES ('u_mig_12', 'conv_pre_12', 0, 'Pre-v3_12', 1700000000000, 'h_pre', 'web-1', 12, '2026-12-19T00:00:00Z')"
            )
        )
        conn.commit()

        command.upgrade(cfg, "v3_12")
        asst_cols_v3_12 = {col["name"] for col in inspect(conn).get_columns("assistant_conversations")}
        assert {"deleted", "deleted_at"} <= asst_cols_v3_12
        migrated_row = conn.execute(
            text(
                "SELECT deleted, deleted_at, title FROM assistant_conversations "
                "WHERE user_id = 'u_mig_12' AND conversation_id = 'conv_pre_12'"
            )
        ).first()
        assert migrated_row == (0, None, "Pre-v3_12")

        command.downgrade(cfg, "v3_11")
        asst_cols_after_down = {col["name"] for col in inspect(conn).get_columns("assistant_conversations")}
        assert "deleted" not in asst_cols_after_down
        assert "deleted_at" not in asst_cols_after_down

        command.upgrade(cfg, "head")
        assert {"deleted", "deleted_at"} <= {
            col["name"] for col in inspect(conn).get_columns("assistant_conversations")
        }

        # Incremental v3_12 -> v3_13 -> v3_12 -> head check (per-category notification preferences on users).
        new_pref_cols = {
            "notify_on_approval",
            "notify_on_question",
            "notify_on_complete",
            "notify_on_error",
            "notify_sound",
        }
        command.downgrade(cfg, "v3_12")
        assert new_pref_cols.isdisjoint({col["name"] for col in inspect(conn).get_columns("users")})

        command.upgrade(cfg, "v3_13")
        assert new_pref_cols <= {col["name"] for col in inspect(conn).get_columns("users")}
        migrated_prefs = conn.execute(
            text(
                "SELECT notify_on_approval, notify_on_question, notify_on_complete, "
                "notify_on_error, notify_sound FROM users WHERE id = 'u_mig_12'"
            )
        ).first()
        assert migrated_prefs == (1, 1, 1, 1, 1)

        command.downgrade(cfg, "v3_12")
        assert new_pref_cols.isdisjoint({col["name"] for col in inspect(conn).get_columns("users")})

        command.upgrade(cfg, "head")
        assert new_pref_cols <= {col["name"] for col in inspect(conn).get_columns("users")}

        # Incremental v3_13 -> v3_14 -> v3_13 -> head check (anonymous telemetry tables).
        command.downgrade(cfg, "v3_13")
        tables_v3_13 = set(inspect(conn).get_table_names())
        assert "telemetry_daily_metrics" not in tables_v3_13
        assert "telemetry_daily_anon_seen" not in tables_v3_13

        command.upgrade(cfg, "v3_14")
        tables_v3_14 = set(inspect(conn).get_table_names())
        assert {"telemetry_daily_metrics", "telemetry_daily_anon_seen"} <= tables_v3_14
        metric_cols = {col["name"] for col in inspect(conn).get_columns("telemetry_daily_metrics")}
        assert {
            "bucket_date",
            "channel",
            "platform",
            "app_version",
            "event_name",
            "dim_key",
            "event_count",
            "unique_devices",
            "updated_at",
        } <= metric_cols
        seen_cols = {col["name"] for col in inspect(conn).get_columns("telemetry_daily_anon_seen")}
        assert {"bucket_date", "metric_hash", "anon_hash"} <= seen_cols

        command.downgrade(cfg, "v3_13")
        tables_after_down_14 = set(inspect(conn).get_table_names())
        assert "telemetry_daily_metrics" not in tables_after_down_14
        assert "telemetry_daily_anon_seen" not in tables_after_down_14

        command.upgrade(cfg, "head")
        assert {"telemetry_daily_metrics", "telemetry_daily_anon_seen"} <= set(
            inspect(conn).get_table_names()
        )

        # Incremental v3_14 -> v3_15 -> v3_14 -> head check (clients.push_token_version Expand-First column).
        command.downgrade(cfg, "v3_14")
        assert "push_token_version" not in {col["name"] for col in inspect(conn).get_columns("clients")}
        conn.execute(
            text(
                "INSERT INTO clients (id, user_id, platform, label, push_token, created_at, last_seen_at) "
                "VALUES ('cli_pre_15', 'u_mig_12', 'web', 'Chrome', '{\"endpoint\":\"https://p.test/1\"}', "
                "'2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z')"
            )
        )
        conn.commit()

        command.upgrade(cfg, "v3_15")
        assert "push_token_version" in {col["name"] for col in inspect(conn).get_columns("clients")}
        migrated_client = conn.execute(
            text("SELECT push_token, push_token_version FROM clients WHERE id = 'cli_pre_15'")
        ).first()
        assert migrated_client == ('{"endpoint":"https://p.test/1"}', None)

        command.downgrade(cfg, "v3_14")
        assert "push_token_version" not in {col["name"] for col in inspect(conn).get_columns("clients")}

        command.upgrade(cfg, "head")
        assert "push_token_version" in {col["name"] for col in inspect(conn).get_columns("clients")}

        # Incremental v3_16 -> v3_17 -> v3_16 -> head check (aa.chat.v1 tables & partial unique indexes).
        chat_tables = {
            "chat_rooms",
            "chat_participants",
            "chat_events",
            "chat_deliveries",
            "chat_read_cursors",
            "chat_invites",
            "chat_wake_states",
        }
        command.downgrade(cfg, "v3_16")
        assert chat_tables.isdisjoint(set(inspect(conn).get_table_names()))

        command.upgrade(cfg, "v3_17")
        assert chat_tables <= set(inspect(conn).get_table_names())
        chat_indexes = {
            row[0]
            for row in conn.execute(
                text(
                    "SELECT name FROM sqlite_master WHERE type='index' "
                    "AND tbl_name IN ('chat_participants', 'chat_events')"
                )
            ).all()
        }
        assert {
            "uq_chat_participants_agent_session_active",
            "uq_chat_participants_room_handle_active",
            "uq_chat_participants_room_human_active",
            "uq_chat_events_room_seq",
            "uq_chat_events_room_client_msg_id",
        } <= chat_indexes

        # A v3_17 process may have sent an apparently pending row just before an upgrade.
        conn.execute(text("INSERT INTO chat_deliveries (id,room_id,event_id,event_seq,target_participant_id,role,created_at,updated_at) VALUES ('old','r','e',1,'p','primary','now','now')"))
        command.upgrade(cfg,"v3_18")
        assert not inspect(conn).has_table("chat_artifacts")
        command.upgrade(cfg, "v3_19")
        assert {index["name"] for index in inspect(conn).get_indexes("chat_artifacts")} == {
            "uq_chat_artifacts_request", "idx_chat_artifacts_room", "idx_chat_artifacts_kind"
        }
        command.upgrade(cfg, "v3_20")
        for table, name in [("devices", "orches_cli_installed"), ("chat_participants", "last_artifact_id")]:
            column = next(col for col in inspect(conn).get_columns(table) if col["name"] == name)
            assert column["nullable"]
        command.downgrade(cfg, "v3_19")
        assert "orches_cli_installed" not in {c["name"] for c in inspect(conn).get_columns("devices")}
        assert "last_artifact_id" not in {c["name"] for c in inspect(conn).get_columns("chat_participants")}
        command.downgrade(cfg, "v3_18")
        assert not inspect(conn).has_table("chat_artifacts")
        assert conn.execute(text("SELECT id,status,next_attempt_at FROM chat_deliveries")).one()==("old","pending",None)
        command.downgrade(cfg,"v3_17")
        assert conn.scalar(text("SELECT id FROM chat_deliveries"))=="old"

        command.downgrade(cfg, "v3_16")
        assert chat_tables.isdisjoint(set(inspect(conn).get_table_names()))

        command.upgrade(cfg, "head")
        assert chat_tables <= set(inspect(conn).get_table_names())

    sync_engine.dispose()
