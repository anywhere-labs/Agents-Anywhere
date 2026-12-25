"""Anonymous aggregated telemetry repository (ZERO PII, SQLite + PostgreSQL compatible)."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass

from sqlalchemy import delete, func, insert, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from aa_control.core.telemetry import (
    ENV_ACTIVE_ALL_EVENT,
    ENV_ACTIVE_CHANNEL_EVENT,
    ENV_AGENT_ACTIVE_EVENT,
    ENV_CONNECTION_EVENT,
    ENV_DEVICE_EVENT,
    ENV_FORM_FACTOR_EVENT,
    ENV_OS_EVENT,
    ENV_WEBVIEW_EVENT,
    REAL_EVENT_NAMES,
)
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import RepositoryBase

_ENV_DIM_EVENTS: tuple[str, ...] = (
    ENV_OS_EVENT,
    ENV_WEBVIEW_EVENT,
    ENV_FORM_FACTOR_EVENT,
)

_BREAKDOWN_EVENTS: tuple[str, ...] = (
    "agent.installed",
    "agent.session_created",
    "agent.turn_sent",
    ENV_AGENT_ACTIVE_EVENT,
    "feature.used",
    "connection.result",
    ENV_CONNECTION_EVENT,
    "agent.lifecycle",
    "client.error",
)

_METRIC_PK_COLS: tuple[str, ...] = (
    "bucket_date",
    "channel",
    "platform",
    "app_version",
    "event_name",
    "dim_key",
)


@dataclass(frozen=True)
class TelemetryMetricDelta:
    channel: str
    platform: str
    app_version: str
    event_name: str
    dim_key: str
    event_count: int
    metric_hash: str


@dataclass(frozen=True)
class TelemetryRollupSnapshot:
    daily_events: list[tuple[str, str, int]]
    daily_active_devices: dict[str, int]
    channel_devices: list[tuple[str, int]]
    app_versions: list[tuple[str, str, int, int]]
    env_dims: list[tuple[str, str, str, int, int]]
    event_breakdowns: list[tuple[str, str, int, int]]


class TelemetryRepoMixin(RepositoryBase):
    """Persistence and pure-SQL aggregation methods for anonymous telemetry."""

    def _get_non_pg_telemetry_lock(self) -> asyncio.Lock:
        lock: asyncio.Lock | None = getattr(self, "_non_pg_telemetry_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._non_pg_telemetry_lock = lock
        return lock

    async def ingest_telemetry_metrics(
        self,
        *,
        bucket_date: str,
        anon_hash: str,
        items: Sequence[TelemetryMetricDelta],
        updated_at: str,
    ) -> None:
        if not items:
            return

        # Canonical PK order avoids lock-order deadlocks under concurrent batch ingestion.
        ordered = sorted(
            items,
            key=lambda m: (m.channel, m.platform, m.app_version, m.event_name, m.dim_key),
        )
        seen_tbl = schema.telemetry_daily_anon_seen
        metrics_tbl = schema.telemetry_daily_metrics

        # SQLite `:memory:` uses StaticPool (a single shared DBAPI connection); serialize
        # non-PostgreSQL writes so concurrent transactions cannot interleave on one connection.
        async def _execute_ingest() -> None:
            async with self._engine.begin() as conn:
                dialect = conn.dialect.name
                seen_values = [
                    {
                        "bucket_date": bucket_date,
                        "metric_hash": item.metric_hash,
                        "anon_hash": anon_hash,
                    }
                    for item in ordered
                ]
                if dialect == "postgresql":
                    seen_stmt = (
                        pg_insert(seen_tbl)
                        .values(seen_values)
                        .on_conflict_do_nothing()
                        .returning(seen_tbl.c.metric_hash)
                    )
                elif dialect == "sqlite":
                    seen_stmt = (
                        sqlite_insert(seen_tbl)
                        .values(seen_values)
                        .on_conflict_do_nothing()
                        .returning(seen_tbl.c.metric_hash)
                    )
                else:
                    seen_stmt = insert(seen_tbl).values(seen_values).returning(seen_tbl.c.metric_hash)

                inserted_hashes = {str(row[0]) for row in (await conn.execute(seen_stmt)).all()}

                metric_values = [
                    {
                        "bucket_date": bucket_date,
                        "channel": item.channel,
                        "platform": item.platform,
                        "app_version": item.app_version,
                        "event_name": item.event_name,
                        "dim_key": item.dim_key,
                        "event_count": item.event_count,
                        "unique_devices": 1 if item.metric_hash in inserted_hashes else 0,
                        "updated_at": updated_at,
                    }
                    for item in ordered
                ]

                insert_fn = pg_insert if dialect == "postgresql" else sqlite_insert
                upsert_stmt = insert_fn(metrics_tbl).values(metric_values)
                upsert_stmt = upsert_stmt.on_conflict_do_update(
                    index_elements=list(_METRIC_PK_COLS),
                    set_={
                        "event_count": metrics_tbl.c.event_count + upsert_stmt.excluded.event_count,
                        "unique_devices": metrics_tbl.c.unique_devices + upsert_stmt.excluded.unique_devices,
                        "updated_at": upsert_stmt.excluded.updated_at,
                    },
                )
                await conn.execute(upsert_stmt)

        if self._engine.dialect.name == "postgresql":
            await _execute_ingest()
        else:
            async with self._get_non_pg_telemetry_lock():
                await _execute_ingest()

    async def prune_telemetry_anon_seen_before(self, *, cutoff_date: str) -> int:
        tbl = schema.telemetry_daily_anon_seen
        async with self._engine.begin() as conn:
            res = await conn.execute(delete(tbl).where(tbl.c.bucket_date < cutoff_date))
            return int(res.rowcount or 0)

    async def fetch_telemetry_rollups(
        self,
        *,
        from_date: str,
        to_date: str,
        channel: str | None = None,
    ) -> TelemetryRollupSnapshot:
        tbl = schema.telemetry_daily_metrics
        date_filter = (tbl.c.bucket_date >= from_date) & (tbl.c.bucket_date <= to_date)

        def _with_channel(stmt):
            if channel is not None:
                return stmt.where(tbl.c.channel == channel)
            return stmt

        async with self._engine.connect() as conn:
            # 1. Real daily event totals (also feeds total_events, sessions, turns).
            daily_events_stmt = _with_channel(
                select(
                    tbl.c.bucket_date,
                    tbl.c.event_name,
                    func.coalesce(func.sum(tbl.c.event_count), 0).label("events"),
                )
                .where(date_filter)
                .where(tbl.c.event_name.in_(REAL_EVENT_NAMES))
                .group_by(tbl.c.bucket_date, tbl.c.event_name)
            )
            daily_events = [
                (str(r[0]), str(r[1]), int(r[2] or 0))
                for r in (await conn.execute(daily_events_stmt)).all()
            ]

            # 2. Deduplicated daily active anon devices.
            if channel is None:
                active_stmt = (
                    select(
                        tbl.c.bucket_date,
                        func.coalesce(func.sum(tbl.c.unique_devices), 0).label("devices"),
                    )
                    .where(date_filter)
                    .where(tbl.c.event_name == ENV_ACTIVE_ALL_EVENT)
                    .group_by(tbl.c.bucket_date)
                )
            else:
                active_stmt = (
                    select(
                        tbl.c.bucket_date,
                        func.coalesce(func.sum(tbl.c.unique_devices), 0).label("devices"),
                    )
                    .where(date_filter)
                    .where(tbl.c.event_name == ENV_ACTIVE_CHANNEL_EVENT)
                    .where(tbl.c.channel == channel)
                    .group_by(tbl.c.bucket_date)
                )
            daily_active_devices = {
                str(r[0]): int(r[1] or 0) for r in (await conn.execute(active_stmt)).all()
            }

            # 3. Channel split (active devices per channel).
            channel_stmt = _with_channel(
                select(
                    tbl.c.channel,
                    func.coalesce(func.sum(tbl.c.unique_devices), 0).label("devices"),
                )
                .where(date_filter)
                .where(tbl.c.event_name == ENV_ACTIVE_CHANNEL_EVENT)
                .group_by(tbl.c.channel)
            )
            channel_devices = [
                (str(r[0]), int(r[1] or 0)) for r in (await conn.execute(channel_stmt)).all()
            ]

            # 4. App versions by (platform, app_version).
            app_ver_stmt = _with_channel(
                select(
                    tbl.c.platform,
                    tbl.c.app_version,
                    func.coalesce(func.sum(tbl.c.event_count), 0).label("events"),
                    func.coalesce(func.sum(tbl.c.unique_devices), 0).label("devices"),
                )
                .where(date_filter)
                .where(tbl.c.event_name == ENV_DEVICE_EVENT)
                .group_by(tbl.c.platform, tbl.c.app_version)
            )
            app_versions = [
                (str(r[0]), str(r[1]), int(r[2] or 0), int(r[3] or 0))
                for r in (await conn.execute(app_ver_stmt)).all()
            ]

            # 5. OS versions, Android WebView major versions, and form factors.
            env_dims_stmt = _with_channel(
                select(
                    tbl.c.event_name,
                    tbl.c.platform,
                    tbl.c.dim_key,
                    func.coalesce(func.sum(tbl.c.event_count), 0).label("events"),
                    func.coalesce(func.sum(tbl.c.unique_devices), 0).label("devices"),
                )
                .where(date_filter)
                .where(tbl.c.event_name.in_(_ENV_DIM_EVENTS))
                .group_by(tbl.c.event_name, tbl.c.platform, tbl.c.dim_key)
            )
            env_dims = [
                (str(r[0]), str(r[1]), str(r[2]), int(r[3] or 0), int(r[4] or 0))
                for r in (await conn.execute(env_dims_stmt)).all()
            ]

            # 6. Agents, features, connections, lifecycle, and client errors.
            breakdown_stmt = _with_channel(
                select(
                    tbl.c.event_name,
                    tbl.c.dim_key,
                    func.coalesce(func.sum(tbl.c.event_count), 0).label("events"),
                    func.coalesce(func.sum(tbl.c.unique_devices), 0).label("devices"),
                )
                .where(date_filter)
                .where(tbl.c.event_name.in_(_BREAKDOWN_EVENTS))
                .group_by(tbl.c.event_name, tbl.c.dim_key)
            )
            event_breakdowns = [
                (str(r[0]), str(r[1]), int(r[2] or 0), int(r[3] or 0))
                for r in (await conn.execute(breakdown_stmt)).all()
            ]

        return TelemetryRollupSnapshot(
            daily_events=daily_events,
            daily_active_devices=daily_active_devices,
            channel_devices=channel_devices,
            app_versions=app_versions,
            env_dims=env_dims,
            event_breakdowns=event_breakdowns,
        )
