"""Anonymous Product Improvement Program telemetry ingestion and admin insights aggregation."""

from __future__ import annotations

import hashlib
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta

from loguru import logger

from aa_control.core.errors import RateLimitError, ValidationError
from aa_control.core.models import (
    AdminKeyCountItem,
    AdminTelemetryAgentUsageItem,
    AdminTelemetryConnectionItem,
    AdminTelemetryDailyPoint,
    AdminTelemetryDimensionItem,
    AdminTelemetryErrorItem,
    AdminTelemetryInsightsResponse,
    AdminTelemetryLifecycleItem,
    TelemetryBatchRequest,
    TelemetryBatchResponse,
)
from aa_control.core.telemetry import (
    ANON_SEEN_RETENTION_DAYS,
    ENV_ACTIVE_ALL_EVENT,
    ENV_ACTIVE_CHANNEL_EVENT,
    ENV_AGENT_ACTIVE_EVENT,
    ENV_CONNECTION_EVENT,
    ENV_DEVICE_EVENT,
    ENV_FORM_FACTOR_EVENT,
    ENV_OS_EVENT,
    ENV_WEBVIEW_EVENT,
    LATENCY_BUCKETS,
    ROLLUP_WILDCARD,
    TELEMETRY_CHANNELS_SET,
    TELEMETRY_RATE_LIMIT_PER_MIN,
    TelemetryChannel,
    bucket_latency_ms,
    bucket_turns,
    canonicalize_dim_key,
    compute_anon_hash,
    compute_metric_hash,
    is_telemetry_disabled_by_env,
    normalize_agent_id,
    normalize_error_code,
    normalize_telemetry_event,
    parse_dim_key,
    sanitize_form_factor,
    sanitize_short_version,
    sanitize_webview_major,
)
from aa_control.core.utc import utc_now, utc_now_iso
from aa_control.infra.db.repositories import ControlRepository, TelemetryMetricDelta
from aa_control.infra.redis_store import RedisControlStore

__all__ = [
    "TelemetryService",
    "bucket_latency_ms",
    "bucket_turns",
    "canonicalize_dim_key",
    "is_telemetry_disabled_by_env",
    "normalize_agent_id",
    "normalize_error_code",
    "normalize_telemetry_event",
    "sanitize_form_factor",
    "sanitize_short_version",
    "sanitize_webview_major",
]

_DEFAULT_PRUNE_INTERVAL_SECONDS = 3600.0
_TOP_LIFECYCLE_ERRORS_LIMIT = 10


class TelemetryService:
    """Privacy-preserving anonymous telemetry ingestion and SQL-backed admin insights."""

    def __init__(
        self,
        *,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        rate_limit_per_min: int = TELEMETRY_RATE_LIMIT_PER_MIN,
        anon_seen_retention_days: int = ANON_SEEN_RETENTION_DAYS,
        prune_interval_seconds: float = _DEFAULT_PRUNE_INTERVAL_SECONDS,
    ) -> None:
        self._repo = repo
        self._redis = redis_store
        self._rate_limit_per_min = max(1, rate_limit_per_min)
        self._anon_seen_retention_days = max(1, anon_seen_retention_days)
        self._prune_interval_seconds = max(0.0, prune_interval_seconds)
        self._last_prune_monotonic: float = 0.0

    async def ingest_batch(
        self,
        req: TelemetryBatchRequest,
        *,
        rate_key: str | None = None,
        now: datetime | None = None,
    ) -> TelemetryBatchResponse:
        """Ingest an unauthenticated anonymous telemetry batch.

        ``rate_key`` (client IP) is hashed for an ephemeral 60s Redis rate-limit bucket
        and is NEVER persisted or forwarded to the database layer.
        """
        if rate_key is not None:
            rate_hash = hashlib.sha256(rate_key.encode("utf-8")).hexdigest()[:16]
            allowed = await self._redis.check_rate_limit(
                bucket=f"telemetry:{rate_hash}",
                limit=self._rate_limit_per_min,
                window_seconds=60,
            )
            if not allowed:
                raise RateLimitError(
                    "telemetry batch rate limit exceeded",
                    code="telemetry_rate_limited",
                )

        now_dt = now or utc_now()
        bucket_date = now_dt.strftime("%Y-%m-%d")
        updated_at = now_dt.isoformat().replace("+00:00", "Z")

        channel = req.channel
        platform = req.platform
        app_version = sanitize_short_version(req.app_version)
        os_version = sanitize_short_version(req.os_version)
        form_factor = sanitize_form_factor(req.form_factor)
        webview_major = sanitize_webview_major(req.webview_major)
        anon_hash = compute_anon_hash(bucket_date=bucket_date, anon_id=req.anon_id)

        accepted = 0
        dropped = 0
        total_weight = 0
        coalesced: dict[tuple[str, str, str, str, str], int] = {}
        active_agent_weights: dict[str, int] = {}
        connection_weights: dict[str, int] = {}

        for item in req.events:
            norm = normalize_telemetry_event(
                name=item.name,
                dims=item.dims,
                count=item.count,
            )
            if norm is None:
                dropped += 1
                continue
            accepted += 1
            total_weight += norm.count
            key = (channel, platform, app_version, norm.name, norm.dim_key)
            coalesced[key] = coalesced.get(key, 0) + norm.count

            if norm.name in ("agent.session_created", "agent.turn_sent"):
                agent_id = norm.dims["agent_id"]
                active_agent_weights[agent_id] = active_agent_weights.get(agent_id, 0) + norm.count
            elif norm.name == "connection.result":
                conn_type = norm.dims["connection"]
                connection_weights[conn_type] = connection_weights.get(conn_type, 0) + norm.count

        if accepted > 0:
            # Synthetic daily rollups allow exact, double-count-free unique device breakdowns
            # across all dimensions while keeping the database schema to just 2 tables.
            def _add_rollup(
                r_channel: str,
                r_platform: str,
                r_app_version: str,
                r_event: str,
                r_dim_key: str,
                weight: int,
            ) -> None:
                rk = (r_channel, r_platform, r_app_version, r_event, r_dim_key)
                coalesced[rk] = coalesced.get(rk, 0) + weight

            _add_rollup(
                ROLLUP_WILDCARD,
                ROLLUP_WILDCARD,
                ROLLUP_WILDCARD,
                ENV_ACTIVE_ALL_EVENT,
                "",
                total_weight,
            )
            _add_rollup(
                channel,
                ROLLUP_WILDCARD,
                ROLLUP_WILDCARD,
                ENV_ACTIVE_CHANNEL_EVENT,
                "",
                total_weight,
            )
            _add_rollup(channel, platform, app_version, ENV_DEVICE_EVENT, "", total_weight)
            _add_rollup(
                channel,
                platform,
                ROLLUP_WILDCARD,
                ENV_OS_EVENT,
                canonicalize_dim_key({"os_version": os_version}),
                total_weight,
            )
            _add_rollup(
                channel,
                platform,
                ROLLUP_WILDCARD,
                ENV_FORM_FACTOR_EVENT,
                canonicalize_dim_key({"form_factor": form_factor}),
                total_weight,
            )
            if webview_major is not None:
                _add_rollup(
                    channel,
                    platform,
                    ROLLUP_WILDCARD,
                    ENV_WEBVIEW_EVENT,
                    canonicalize_dim_key({"webview_major": str(webview_major)}),
                    total_weight,
                )
            for agent_id, weight in active_agent_weights.items():
                _add_rollup(
                    channel,
                    ROLLUP_WILDCARD,
                    ROLLUP_WILDCARD,
                    ENV_AGENT_ACTIVE_EVENT,
                    canonicalize_dim_key({"agent_id": agent_id}),
                    weight,
                )
            for conn_type, weight in connection_weights.items():
                _add_rollup(
                    channel,
                    ROLLUP_WILDCARD,
                    ROLLUP_WILDCARD,
                    ENV_CONNECTION_EVENT,
                    canonicalize_dim_key({"connection": conn_type}),
                    weight,
                )

            deltas = [
                TelemetryMetricDelta(
                    channel=c,
                    platform=p,
                    app_version=v,
                    event_name=ev,
                    dim_key=dk,
                    event_count=cnt,
                    metric_hash=compute_metric_hash(
                        channel=c,
                        platform=p,
                        app_version=v,
                        event_name=ev,
                        dim_key=dk,
                    ),
                )
                for (c, p, v, ev, dk), cnt in coalesced.items()
            ]
            await self._repo.ingest_telemetry_metrics(
                bucket_date=bucket_date,
                anon_hash=anon_hash,
                items=deltas,
                updated_at=updated_at,
            )

            now_mono = time.monotonic()
            if (
                self._last_prune_monotonic == 0.0
                or (now_mono - self._last_prune_monotonic) >= self._prune_interval_seconds
            ):
                self._last_prune_monotonic = now_mono
                try:
                    await self.prune_stale_anon_seen(now=now_dt)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("telemetry anon_seen lazy prune failed: {}", exc)

        return TelemetryBatchResponse(
            ok=True,
            accepted=accepted,
            dropped=dropped,
            bucket_date=bucket_date,
        )

    async def prune_stale_anon_seen(self, *, now: datetime | None = None) -> int:
        """Delete per-day dedup hashes older than ``anon_seen_retention_days`` (default 90d)."""
        now_dt = now or utc_now()
        cutoff_date = (now_dt.date() - timedelta(days=self._anon_seen_retention_days)).isoformat()
        return await self._repo.prune_telemetry_anon_seen_before(cutoff_date=cutoff_date)

    async def get_admin_telemetry_insights(
        self,
        *,
        days: int = 30,
        channel: TelemetryChannel | None = None,
        now: datetime | None = None,
    ) -> AdminTelemetryInsightsResponse:
        if days < 1 or days > 90:
            raise ValidationError("days must be between 1 and 90")
        if channel is not None and channel not in TELEMETRY_CHANNELS_SET:
            raise ValidationError("invalid telemetry channel")

        now_dt = now or utc_now()
        to_dt = now_dt.date()
        from_dt = to_dt - timedelta(days=days - 1)
        from_date = from_dt.isoformat()
        to_date = to_dt.isoformat()

        snap = await self._repo.fetch_telemetry_rollups(
            from_date=from_date,
            to_date=to_date,
            channel=channel,
        )

        # Daily series + overall totals.
        day_events: dict[str, int] = defaultdict(int)
        day_sessions: dict[str, int] = defaultdict(int)
        day_turns: dict[str, int] = defaultdict(int)
        total_events = 0
        for bucket_date, ev_name, count in snap.daily_events:
            total_events += count
            day_events[bucket_date] += count
            if ev_name == "agent.session_created":
                day_sessions[bucket_date] += count
            elif ev_name == "agent.turn_sent":
                day_turns[bucket_date] += count

        active_anon_devices = sum(snap.daily_active_devices.values())

        daily_series = [
            AdminTelemetryDailyPoint(
                date=(from_dt + timedelta(days=offset)).isoformat(),
                events=day_events.get((from_dt + timedelta(days=offset)).isoformat(), 0),
                active_devices=snap.daily_active_devices.get(
                    (from_dt + timedelta(days=offset)).isoformat(), 0
                ),
                sessions=day_sessions.get((from_dt + timedelta(days=offset)).isoformat(), 0),
                turns=day_turns.get((from_dt + timedelta(days=offset)).isoformat(), 0),
            )
            for offset in range(days)
        ]

        by_channel = sorted(
            [
                AdminKeyCountItem(key=ch, count=cnt)
                for ch, cnt in snap.channel_devices
                if ch != ROLLUP_WILDCARD and cnt > 0
            ],
            key=lambda item: (-item.count, item.key),
        )

        app_versions = sorted(
            [
                AdminTelemetryDimensionItem(
                    platform=plat,
                    key=ver,
                    events=ev,
                    devices=dev,
                )
                for plat, ver, ev, dev in snap.app_versions
                if plat != ROLLUP_WILDCARD
            ],
            key=lambda item: (-item.devices, -item.events, item.platform or "", item.key),
        )

        # Environment dimensions: OS versions, Android WebView major, form factors.
        os_acc: dict[tuple[str, str], list[int]] = defaultdict(lambda: [0, 0])
        wv_acc: dict[str, list[int]] = defaultdict(lambda: [0, 0])
        ff_acc: dict[str, list[int]] = defaultdict(lambda: [0, 0])

        for ev_name, plat, dim_key, ev_cnt, dev_cnt in snap.env_dims:
            dims = parse_dim_key(dim_key)
            if ev_name == ENV_OS_EVENT and plat != ROLLUP_WILDCARD:
                os_ver = dims.get("os_version") or "unknown"
                os_acc[(plat, os_ver)][0] += ev_cnt
                os_acc[(plat, os_ver)][1] += dev_cnt
            elif ev_name == ENV_WEBVIEW_EVENT and plat == "android":
                raw_major = dims.get("webview_major")
                if raw_major:
                    label = raw_major if raw_major.startswith("M") else f"M{raw_major}"
                    wv_acc[label][0] += ev_cnt
                    wv_acc[label][1] += dev_cnt
            elif ev_name == ENV_FORM_FACTOR_EVENT:
                ff = dims.get("form_factor") or "unknown"
                ff_acc[ff][0] += ev_cnt
                ff_acc[ff][1] += dev_cnt

        os_versions = sorted(
            [
                AdminTelemetryDimensionItem(
                    platform=plat,
                    key=os_ver,
                    events=counts[0],
                    devices=counts[1],
                )
                for (plat, os_ver), counts in os_acc.items()
            ],
            key=lambda item: (-item.devices, -item.events, item.platform or "", item.key),
        )

        android_webviews = sorted(
            [
                AdminTelemetryDimensionItem(
                    platform="android",
                    key=label,
                    events=counts[0],
                    devices=counts[1],
                )
                for label, counts in wv_acc.items()
            ],
            key=lambda item: (-item.devices, -item.events, item.key),
        )

        form_factors = sorted(
            [
                AdminTelemetryDimensionItem(
                    platform=None,
                    key=ff,
                    events=counts[0],
                    devices=counts[1],
                )
                for ff, counts in ff_acc.items()
            ],
            key=lambda item: (-item.devices, -item.events, item.key),
        )

        # Product & diagnostic breakdowns.
        installed_acc: dict[str, list[int]] = defaultdict(lambda: [0, 0])
        # agent_id -> [sessions, turns, devices]
        active_agents_acc: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0])
        features_acc: dict[str, list[int]] = defaultdict(lambda: [0, 0])
        # connection -> [ok_count, error_count, devices, Counter(latency_bucket)]
        conn_counts: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0])
        conn_latencies: dict[str, Counter[str]] = defaultdict(Counter)
        # (agent_id, op) -> [ok_count, error_count]
        lifecycle_counts: dict[tuple[str, str], list[int]] = defaultdict(lambda: [0, 0])
        lifecycle_errors: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
        # (module, error_code) -> [events, devices]
        client_errors_acc: dict[tuple[str, str], list[int]] = defaultdict(lambda: [0, 0])

        for ev_name, dim_key, ev_cnt, dev_cnt in snap.event_breakdowns:
            dims = parse_dim_key(dim_key)
            if ev_name == "agent.installed":
                aid = dims.get("agent_id") or "custom"
                installed_acc[aid][0] += ev_cnt
                installed_acc[aid][1] += dev_cnt
            elif ev_name == "agent.session_created":
                aid = dims.get("agent_id") or "custom"
                active_agents_acc[aid][0] += ev_cnt
            elif ev_name == "agent.turn_sent":
                aid = dims.get("agent_id") or "custom"
                active_agents_acc[aid][1] += ev_cnt
            elif ev_name == ENV_AGENT_ACTIVE_EVENT:
                aid = dims.get("agent_id") or "custom"
                active_agents_acc[aid][2] += dev_cnt
            elif ev_name == "feature.used":
                feat = dims.get("feature")
                if feat:
                    features_acc[feat][0] += ev_cnt
                    features_acc[feat][1] += dev_cnt
            elif ev_name == "connection.result":
                conn_type = dims.get("connection")
                outcome = dims.get("outcome")
                if conn_type and outcome in ("ok", "error"):
                    if outcome == "ok":
                        conn_counts[conn_type][0] += ev_cnt
                    else:
                        conn_counts[conn_type][1] += ev_cnt
                    lb = dims.get("latency_bucket")
                    if lb in LATENCY_BUCKETS:
                        conn_latencies[conn_type][lb] += ev_cnt
            elif ev_name == ENV_CONNECTION_EVENT:
                conn_type = dims.get("connection")
                if conn_type:
                    conn_counts[conn_type][2] += dev_cnt
            elif ev_name == "agent.lifecycle":
                aid = dims.get("agent_id") or "custom"
                op = dims.get("op")
                outcome = dims.get("outcome")
                if op and outcome in ("ok", "error"):
                    if outcome == "ok":
                        lifecycle_counts[(aid, op)][0] += ev_cnt
                    else:
                        lifecycle_counts[(aid, op)][1] += ev_cnt
                        err_code = dims.get("error_code") or "unknown"
                        lifecycle_errors[(aid, op)][err_code] += ev_cnt
            elif ev_name == "client.error":
                mod = dims.get("module") or "other"
                err_code = dims.get("error_code") or "unknown"
                client_errors_acc[(mod, err_code)][0] += ev_cnt
                client_errors_acc[(mod, err_code)][1] += dev_cnt

        agents_installed = sorted(
            [
                AdminTelemetryDimensionItem(
                    platform=None,
                    key=aid,
                    events=counts[0],
                    devices=counts[1],
                )
                for aid, counts in installed_acc.items()
            ],
            key=lambda item: (-item.devices, -item.events, item.key),
        )

        agents_active = sorted(
            [
                AdminTelemetryAgentUsageItem(
                    agent_id=aid,
                    sessions=counts[0],
                    turns=counts[1],
                    devices=counts[2],
                )
                for aid, counts in active_agents_acc.items()
            ],
            key=lambda item: (-item.turns, -item.sessions, -item.devices, item.agent_id),
        )

        features = sorted(
            [
                AdminTelemetryDimensionItem(
                    platform=None,
                    key=feat,
                    events=counts[0],
                    devices=counts[1],
                )
                for feat, counts in features_acc.items()
            ],
            key=lambda item: (-item.events, -item.devices, item.key),
        )

        connections = sorted(
            [
                AdminTelemetryConnectionItem(
                    connection=conn_type,
                    ok_count=counts[0],
                    error_count=counts[1],
                    latency_buckets={b: conn_latencies[conn_type].get(b, 0) for b in LATENCY_BUCKETS},
                    devices=counts[2],
                )
                for conn_type, counts in conn_counts.items()
            ],
            key=lambda item: (-(item.ok_count + item.error_count), -item.devices, item.connection),
        )

        agent_lifecycle = sorted(
            [
                AdminTelemetryLifecycleItem(
                    agent_id=aid,
                    op=op,
                    ok_count=counts[0],
                    error_count=counts[1],
                    top_errors=[
                        AdminKeyCountItem(key=err, count=cnt)
                        for err, cnt in sorted(
                            lifecycle_errors[(aid, op)].items(),
                            key=lambda kv: (-kv[1], kv[0]),
                        )[:_TOP_LIFECYCLE_ERRORS_LIMIT]
                    ],
                )
                for (aid, op), counts in lifecycle_counts.items()
            ],
            key=lambda item: (-(item.ok_count + item.error_count), item.agent_id, item.op),
        )

        client_errors = sorted(
            [
                AdminTelemetryErrorItem(
                    module=mod,
                    error_code=err_code,
                    events=counts[0],
                    devices=counts[1],
                )
                for (mod, err_code), counts in client_errors_acc.items()
            ],
            key=lambda item: (-item.events, -item.devices, item.module, item.error_code),
        )

        return AdminTelemetryInsightsResponse(
            from_date=from_date,
            to_date=to_date,
            days=days,
            channel=channel,
            total_events=total_events,
            active_anon_devices=active_anon_devices,
            by_channel=by_channel,
            app_versions=app_versions,
            os_versions=os_versions,
            android_webviews=android_webviews,
            form_factors=form_factors,
            agents_installed=agents_installed,
            agents_active=agents_active,
            features=features,
            connections=connections,
            agent_lifecycle=agent_lifecycle,
            client_errors=client_errors,
            daily_series=daily_series,
            server_time=utc_now_iso(),
        )
