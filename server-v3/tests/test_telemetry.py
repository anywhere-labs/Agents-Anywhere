"""Tests for Product Improvement Program anonymous telemetry ingestion & admin insights."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from sqlalchemy import select

from aa_control.core.errors import RateLimitError
from aa_control.core.models import TelemetryBatchRequest, TelemetryEventItem
from aa_control.core.telemetry import (
    ANON_ID_PATTERN,
    BUILTIN_AGENT_IDS,
    FALLBACK_AGENT_ID,
    FALLBACK_ERROR_CODE,
    FORBIDDEN_FIELDS,
    LATENCY_BUCKETS,
    MAX_COUNT_PER_EVENT,
    MAX_EVENTS_PER_BATCH,
    REAL_EVENT_NAMES_SET,
    TELEMETRY_CHANNELS,
    TELEMETRY_CONTRACT_VERSION,
    TELEMETRY_ENDPOINT_PATH,
    TELEMETRY_ERROR_CODES,
    TELEMETRY_FORM_FACTORS,
    TELEMETRY_PLATFORMS,
    TURN_BUCKETS,
    bucket_latency_ms,
    bucket_turns,
    is_telemetry_disabled_by_env,
    normalize_agent_id,
    normalize_error_code,
    normalize_telemetry_event,
    sanitize_form_factor,
    sanitize_short_version,
    sanitize_webview_major,
)
from aa_control.infra.db import schema

CONTRACT_PATH = Path(__file__).resolve().parents[2] / "contracts" / "aa-v3" / "telemetry.json"


async def _register(client: httpx.AsyncClient, email: str) -> dict:
    resp = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": email.split("@")[0]},
    )
    assert resp.status_code == 200
    return resp.json()


# ---------------------------------------------------------------------------
# 1. SSOT Contract Parity & Deterministic Vector Tests
# ---------------------------------------------------------------------------


def test_ssot_telemetry_contract_parity_and_vectors() -> None:
    contract = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))

    assert contract["version"] == TELEMETRY_CONTRACT_VERSION
    assert contract["endpoint_path"] == TELEMETRY_ENDPOINT_PATH
    assert contract["max_events_per_batch"] == MAX_EVENTS_PER_BATCH
    assert contract["max_count_per_event"] == MAX_COUNT_PER_EVENT
    assert contract["anon_id_pattern"] == ANON_ID_PATTERN
    assert tuple(contract["channels"]) == TELEMETRY_CHANNELS
    assert tuple(contract["platforms"]) == TELEMETRY_PLATFORMS
    assert tuple(contract["form_factors"]) == TELEMETRY_FORM_FACTORS
    assert tuple(contract["builtin_agent_ids"]) == BUILTIN_AGENT_IDS
    assert contract["fallback_agent_id"] == FALLBACK_AGENT_ID
    assert tuple(contract["error_codes"]) == TELEMETRY_ERROR_CODES
    assert contract["fallback_error_code"] == FALLBACK_ERROR_CODE
    assert tuple(contract["latency_buckets"]) == LATENCY_BUCKETS
    assert tuple(contract["turn_buckets"]) == TURN_BUCKETS
    assert set(contract["events"].keys()) == set(REAL_EVENT_NAMES_SET)
    assert set(contract["forbidden_fields"]) == set(FORBIDDEN_FIELDS)

    vectors = contract["vectors"]

    for vec in vectors["agent_id_normalization"]:
        assert normalize_agent_id(vec["input"]) == vec["expected"]

    for vec in vectors["error_code_normalization"]:
        assert normalize_error_code(vec["input"]) == vec["expected"]

    for vec in vectors["latency_buckets"]:
        assert bucket_latency_ms(vec["ms"]) == vec["expected"]

    for vec in vectors["turn_buckets"]:
        assert bucket_turns(vec["turns"]) == vec["expected"]

    for vec in vectors["env_opt_out"]:
        assert is_telemetry_disabled_by_env(vec["env"]) is vec["expected_disabled"]


def test_version_and_dimension_sanitizers_and_forbidden_field_stripping() -> None:
    assert sanitize_short_version("3.0.1-beta.11+abc") == "3.0.1-beta.11+abc"
    assert sanitize_short_version("macOS 15.3") == "macOS 15.3"
    assert sanitize_short_version("") == "unknown"
    assert sanitize_short_version("   ") == "unknown"
    assert sanitize_short_version("a" * 33) == "unknown"
    assert sanitize_short_version("3.0.0/Users/alice") == "unknown"
    assert sanitize_short_version("3.0.0\nInjected") == "unknown"
    assert sanitize_short_version("foo=bar&baz=1") == "unknown"
    assert sanitize_short_version(None) == "unknown"

    assert sanitize_form_factor("DESKTOP") == "desktop"
    assert sanitize_form_factor("foldable") == "foldable"
    assert sanitize_form_factor("smartwatch") == "unknown"
    assert sanitize_form_factor(None) == "unknown"

    assert sanitize_webview_major(139) == 139
    assert sanitize_webview_major("M144") == 144
    assert sanitize_webview_major("133") == 133
    assert sanitize_webview_major(0) is None
    assert sanitize_webview_major(-5) is None
    assert sanitize_webview_major(True) is None
    assert sanitize_webview_major("not-a-ver") is None

    # Forbidden & unknown dim keys are stripped cleanly.
    ev = normalize_telemetry_event(
        name="agent.turn_sent",
        dims={
            "agent_id": "my-secret-company-agent",
            "connection": "cloud",
            "turn_bucket": "2-5",
            "prompt": "please steal my secrets",
            "user_id": "u_123",
            "email": "alice@example.test",
            "cwd": "/Users/alice/private-repo",
            "unknown_dim": "should_drop",
        },
        count=3,
    )
    assert ev is not None
    assert ev.name == "agent.turn_sent"
    assert ev.dims == {"agent_id": "custom", "connection": "cloud", "turn_bucket": "2-5"}
    assert ev.dim_key == "agent_id=custom&connection=cloud&turn_bucket=2-5"
    assert ev.count == 3

    # Unknown event name & invalid required dims return None.
    assert normalize_telemetry_event(name="evil.custom_event", dims={}, count=1) is None
    assert normalize_telemetry_event(name="feature.used", dims={"feature": "unknown_feat"}, count=1) is None
    assert normalize_telemetry_event(name="connection.result", dims={"connection": "cloud"}, count=1) is None
    assert normalize_telemetry_event(name="agent.lifecycle", dims={"op": "install"}, count=1) is None
    assert normalize_telemetry_event(name="client.active", dims={}, count=0) is None
    assert normalize_telemetry_event(name="client.active", dims={}, count=MAX_COUNT_PER_EVENT + 1) is None


# ---------------------------------------------------------------------------
# 2. Unauthenticated Ingestion, Privacy Guarantees, Dedup & Limits
# ---------------------------------------------------------------------------


async def test_telemetry_batch_unauthenticated_strips_pii_and_deduplicates_devices(
    db_engine,
    http_client: httpx.AsyncClient,
) -> None:
    anon_1 = "a" * 32
    anon_2 = "b" * 32

    # Completely unauthenticated request, deliberately stuffed with forbidden PII fields
    # at both top-level and inside event dims + an invalid Authorization header.
    resp1 = await http_client.post(
        "/telemetry/batch",
        headers={"Authorization": "Bearer totally-invalid-token-ignored"},
        json={
            "schema_version": 1,
            "anon_id": anon_1,
            "channel": "release",
            "platform": "macos",
            "app_version": "3.0.1-beta.11",
            "os_version": "macOS 15.3",
            "webview_major": None,
            "form_factor": "desktop",
            # Forbidden top-level PII fields (must be ignored/stripped, never persisted)
            "user_id": "u_secret_alice",
            "email": "alice@secret.test",
            "device_id": "dev_secret_macbook",
            "hostname": "alice-mbp.local",
            "ip": "203.0.113.42",
            "events": [
                {
                    "name": "connector.active",
                    "count": 1,
                    "dims": {
                        "mode": "encrypted",
                        "lan_enabled": "true",
                        "prompt": "super secret prompt",
                        "cwd": "/Users/alice/secret",
                    },
                },
                {
                    "name": "agent.installed",
                    "count": 1,
                    "dims": {"agent_id": "CODEX", "token": "sk-secret-123"},
                },
                {
                    "name": "agent.installed",
                    "count": 1,
                    "dims": {"agent_id": "private-internal-bot"},
                },
                {
                    "name": "not.a.real.event",
                    "count": 5,
                    "dims": {"message": "should be dropped"},
                },
            ],
        },
    )
    assert resp1.status_code == 200
    body1 = resp1.json()
    assert body1["ok"] is True
    assert body1["accepted"] == 3
    assert body1["dropped"] == 1
    assert len(body1["bucket_date"]) == 10

    # Repeat batch from SAME anon_id on same day: event_count increments, unique_devices stays 1!
    resp2 = await http_client.post(
        "/telemetry/batch",
        json={
            "schema_version": 1,
            "anon_id": anon_1,
            "channel": "release",
            "platform": "macos",
            "app_version": "3.0.1-beta.11",
            "os_version": "macOS 15.3",
            "form_factor": "desktop",
            "events": [
                {"name": "connector.active", "count": 2, "dims": {"mode": "encrypted", "lan_enabled": "true"}},
                {"name": "agent.installed", "count": 1, "dims": {"agent_id": "codex"}},
            ],
        },
    )
    assert resp2.status_code == 200
    assert resp2.json()["accepted"] == 2
    assert resp2.json()["dropped"] == 0

    # Batch from SECOND distinct anon_id on same day: unique_devices increments to 2!
    resp3 = await http_client.post(
        "/telemetry/batch",
        json={
            "schema_version": 1,
            "anon_id": anon_2,
            "channel": "release",
            "platform": "macos",
            "app_version": "3.0.1-beta.11",
            "os_version": "macOS 15.3",
            "form_factor": "desktop",
            "events": [
                {"name": "agent.installed", "count": 1, "dims": {"agent_id": "codex"}},
            ],
        },
    )
    assert resp3.status_code == 200

    # Inspect raw database tables directly to verify ZERO PII & exact dedup counts.
    async with db_engine.connect() as conn:
        metric_rows = (await conn.execute(select(schema.telemetry_daily_metrics))).mappings().all()
        seen_rows = (await conn.execute(select(schema.telemetry_daily_anon_seen))).mappings().all()

    serialized_db = json.dumps([dict(r) for r in metric_rows] + [dict(r) for r in seen_rows])
    for forbidden_leak in (
        anon_1,
        anon_2,
        "u_secret_alice",
        "alice@secret.test",
        "dev_secret_macbook",
        "alice-mbp.local",
        "203.0.113.42",
        "super secret prompt",
        "/Users/alice/secret",
        "sk-secret-123",
        "private-internal-bot",
        "not.a.real.event",
    ):
        assert forbidden_leak not in serialized_db

    # Every anon_hash stored must be exactly 16 lowercase hex chars (never raw 32-char anon_id).
    assert len(seen_rows) > 0
    for row in seen_rows:
        assert len(row["anon_hash"]) == 16
        assert len(row["metric_hash"]) == 32

    by_key = {(r["event_name"], r["dim_key"]): r for r in metric_rows}
    conn_row = by_key[("connector.active", "lan_enabled=true&mode=encrypted")]
    assert conn_row["event_count"] == 3
    assert conn_row["unique_devices"] == 1

    codex_row = by_key[("agent.installed", "agent_id=codex")]
    assert codex_row["event_count"] == 3
    assert codex_row["unique_devices"] == 2

    custom_row = by_key[("agent.installed", "agent_id=custom")]
    assert custom_row["event_count"] == 1
    assert custom_row["unique_devices"] == 1


async def test_telemetry_batch_validation_limits_and_rate_limit(
    app,
    http_client: httpx.AsyncClient,
) -> None:
    valid_anon = "0123456789abcdef0123456789abcdef"

    # Invalid anon_id rejected with 422.
    bad_anon = await http_client.post(
        "/telemetry/batch",
        json={
            "anon_id": "not-a-valid-32-hex-id",
            "channel": "release",
            "platform": "web",
            "app_version": "3.0.1",
            "events": [{"name": "client.active", "count": 1, "dims": {}}],
        },
    )
    assert bad_anon.status_code == 422

    # > 50 events rejected with 422.
    too_many = await http_client.post(
        "/telemetry/batch",
        json={
            "anon_id": valid_anon,
            "channel": "release",
            "platform": "web",
            "app_version": "3.0.1",
            "events": [{"name": "client.active", "count": 1, "dims": {}} for _ in range(51)],
        },
    )
    assert too_many.status_code == 422

    # count > 10000 or count < 1 rejected with 422.
    bad_count_hi = await http_client.post(
        "/telemetry/batch",
        json={
            "anon_id": valid_anon,
            "channel": "release",
            "platform": "web",
            "app_version": "3.0.1",
            "events": [{"name": "client.active", "count": 10001, "dims": {}}],
        },
    )
    assert bad_count_hi.status_code == 422

    bad_count_lo = await http_client.post(
        "/telemetry/batch",
        json={
            "anon_id": valid_anon,
            "channel": "release",
            "platform": "web",
            "app_version": "3.0.1",
            "events": [{"name": "client.active", "count": 0, "dims": {}}],
        },
    )
    assert bad_count_lo.status_code == 422

    # Exactly 50 events succeeds; unsafe app_version/os_version sanitize to "unknown" cleanly.
    exact_50 = await http_client.post(
        "/telemetry/batch",
        json={
            "anon_id": valid_anon,
            "channel": "release",
            "platform": "web",
            "app_version": "bad/version/with/path",
            "os_version": "x" * 50,
            "events": [{"name": "client.active", "count": 1, "dims": {}} for _ in range(50)],
        },
    )
    assert exact_50.status_code == 200
    assert exact_50.json()["accepted"] == 50

    # Rate limit: 60 req/min per IP (1 already used above from HTTP test client IP -> 59 more pass, 61st gets 429).
    for _ in range(59):
        ok_resp = await http_client.post(
            "/telemetry/batch",
            json={
                "anon_id": valid_anon,
                "channel": "release",
                "platform": "web",
                "app_version": "3.0.1",
                "events": [{"name": "client.active", "count": 1, "dims": {}}],
            },
        )
        assert ok_resp.status_code == 200

    limited = await http_client.post(
        "/telemetry/batch",
        json={
            "anon_id": valid_anon,
            "channel": "release",
            "platform": "web",
            "app_version": "3.0.1",
            "events": [{"name": "client.active", "count": 1, "dims": {}}],
        },
    )
    assert limited.status_code == 429
    assert limited.json()["code"] == "telemetry_rate_limited"

    # A distinct IP rate_key is not affected by the exhausted IP bucket.
    req_obj = TelemetryBatchRequest(
        anon_id=valid_anon,
        channel="release",
        platform="web",
        app_version="3.0.1",
        events=[TelemetryEventItem(name="client.active", count=1, dims={})],
    )
    other_ip_res = await app.state.telemetry_service.ingest_batch(req_obj, rate_key="198.51.100.7")
    assert other_ip_res.accepted == 1

    # Service-level rate limit check raises RateLimitError on exhausted bucket.
    with pytest.raises(RateLimitError):
        await app.state.telemetry_service.ingest_batch(req_obj, rate_key="127.0.0.1")


async def test_telemetry_concurrent_ingestion_and_90_day_prune(app, db_engine) -> None:
    svc = app.state.telemetry_service
    anon_same = "c" * 32
    now_dt = datetime(2026, 12, 19, 12, 0, tzinfo=UTC)

    req = TelemetryBatchRequest(
        anon_id=anon_same,
        channel="release",
        platform="linux",
        app_version="3.0.2",
        os_version="Ubuntu 24.04",
        form_factor="server",
        events=[
            TelemetryEventItem(name="feature.used", count=2, dims={"feature": "terminal"}),
        ],
    )

    # 5 concurrent batches from the same anon_id -> event_count=10, unique_devices=1 (never > 1).
    await asyncio.gather(*(svc.ingest_batch(req, now=now_dt) for _ in range(5)))

    insights = await svc.get_admin_telemetry_insights(days=7, now=now_dt)
    assert insights.total_events == 10
    assert insights.active_anon_devices == 1
    assert len(insights.features) == 1
    assert insights.features[0].key == "terminal"
    assert insights.features[0].events == 10
    assert insights.features[0].devices == 1

    # Ingest a historical batch 95 days ago and another 30 days ago; pruning removes only >90d anon_seen.
    old_dt = now_dt - timedelta(days=95)
    recent_dt = now_dt - timedelta(days=30)
    await svc.ingest_batch(req, now=old_dt)
    await svc.ingest_batch(req, now=recent_dt)

    pruned = await svc.prune_stale_anon_seen(now=now_dt)
    assert pruned > 0

    async with db_engine.connect() as conn:
        dates = {
            str(r[0])
            for r in (
                await conn.execute(select(schema.telemetry_daily_anon_seen.c.bucket_date))
            ).all()
        }
    assert old_dt.date().isoformat() not in dates
    assert recent_dt.date().isoformat() in dates
    assert now_dt.date().isoformat() in dates


# ---------------------------------------------------------------------------
# 3. Admin Analytics Telemetry Endpoint Auth & Full Aggregations
# ---------------------------------------------------------------------------


async def test_admin_analytics_telemetry_auth_and_aggregations(
    app,
    http_client: httpx.AsyncClient,
) -> None:
    admin = await _register(http_client, "admin@example.test")
    member = await _register(http_client, "member@example.test")
    admin_hdr = {"Authorization": f"Bearer {admin['access_token']}"}
    member_hdr = {"Authorization": f"Bearer {member['access_token']}"}

    # Unauthenticated -> 401; non-admin member -> 403.
    assert (await http_client.get("/admin/analytics/telemetry")).status_code == 401
    assert (await http_client.get("/admin/analytics/telemetry", headers=member_hdr)).status_code == 403

    # Empty state returns valid zeroed baseline with exact daily_series length.
    empty_resp = await http_client.get("/admin/analytics/telemetry?days=7", headers=admin_hdr)
    assert empty_resp.status_code == 200
    empty_data = empty_resp.json()
    assert empty_data["days"] == 7
    assert empty_data["channel"] is None
    assert empty_data["total_events"] == 0
    assert empty_data["active_anon_devices"] == 0
    assert len(empty_data["daily_series"]) == 7

    # Ingest rich multi-platform, multi-channel telemetry batches via public endpoint.
    # Device 1: Android phone on release, WebView M139
    r1 = await http_client.post(
        "/telemetry/batch",
        json={
            "schema_version": 1,
            "anon_id": "1" * 32,
            "channel": "release",
            "platform": "android",
            "app_version": "3.0.1",
            "os_version": "Android 15",
            "webview_major": 139,
            "form_factor": "phone",
            "events": [
                {"name": "client.active", "count": 1, "dims": {}},
                {"name": "agent.installed", "count": 1, "dims": {"agent_id": "claude"}},
                {
                    "name": "agent.session_created",
                    "count": 2,
                    "dims": {"agent_id": "claude", "transport": "native", "connection": "cloud"},
                },
                {
                    "name": "agent.turn_sent",
                    "count": 5,
                    "dims": {"agent_id": "claude", "connection": "cloud", "turn_bucket": "2-5"},
                },
                {
                    "name": "agent.turn_sent",
                    "count": 3,
                    "dims": {"agent_id": "claude", "connection": "lan", "turn_bucket": "6-20"},
                },
                {"name": "feature.used", "count": 4, "dims": {"feature": "terminal"}},
                {"name": "feature.used", "count": 2, "dims": {"feature": "mentions"}},
                {
                    "name": "connection.result",
                    "count": 3,
                    "dims": {"connection": "cloud", "outcome": "ok", "latency_bucket": "<300ms"},
                },
                {
                    "name": "connection.result",
                    "count": 1,
                    "dims": {
                        "connection": "cloud",
                        "outcome": "error",
                        "latency_bucket": ">3s",
                        "error_code": "timeout",
                    },
                },
                {
                    "name": "agent.lifecycle",
                    "count": 2,
                    "dims": {"agent_id": "claude", "op": "launch", "outcome": "ok"},
                },
                {
                    "name": "agent.lifecycle",
                    "count": 1,
                    "dims": {
                        "agent_id": "claude",
                        "op": "launch",
                        "outcome": "error",
                        "error_code": "already_running",
                    },
                },
                {
                    "name": "client.error",
                    "count": 2,
                    "dims": {"module": "webview", "error_code": "webview_crash"},
                },
            ],
        },
    )
    assert r1.status_code == 200

    # Device 2: Android foldable on beta, WebView M144
    r2 = await http_client.post(
        "/telemetry/batch",
        json={
            "schema_version": 1,
            "anon_id": "2" * 32,
            "channel": "beta",
            "platform": "android",
            "app_version": "3.0.2-beta.1",
            "os_version": "Android 16",
            "webview_major": 144,
            "form_factor": "foldable",
            "events": [
                {"name": "client.active", "count": 1, "dims": {}},
                {"name": "agent.installed", "count": 1, "dims": {"agent_id": "claude"}},
                {"name": "agent.installed", "count": 1, "dims": {"agent_id": "my-custom-agent"}},
                {
                    "name": "agent.session_created",
                    "count": 1,
                    "dims": {"agent_id": "claude", "transport": "acp", "connection": "lan"},
                },
                {"name": "feature.used", "count": 3, "dims": {"feature": "terminal"}},
                {
                    "name": "connection.result",
                    "count": 2,
                    "dims": {"connection": "lan", "outcome": "ok", "latency_bucket": "300ms-1s"},
                },
                {
                    "name": "client.error",
                    "count": 1,
                    "dims": {
                        "module": "webview",
                        "error_code": "/Users/alice/secret crash",
                    },
                },
            ],
        },
    )
    assert r2.status_code == 200

    # Device 3: macOS desktop on alpha, WebView None
    r3 = await http_client.post(
        "/telemetry/batch",
        json={
            "schema_version": 1,
            "anon_id": "3" * 32,
            "channel": "alpha",
            "platform": "macos",
            "app_version": "3.0.3-alpha.1",
            "os_version": "macOS 15.3",
            "webview_major": None,
            "form_factor": "desktop",
            "events": [
                {
                    "name": "connector.active",
                    "count": 1,
                    "dims": {"mode": "encrypted", "lan_enabled": "true"},
                },
                {
                    "name": "agent.lifecycle",
                    "count": 2,
                    "dims": {
                        "agent_id": "codex",
                        "op": "install",
                        "outcome": "error",
                        "error_code": "npm_failed",
                    },
                },
            ],
        },
    )
    assert r3.status_code == 200

    # Fetch unfiltered insights across all channels.
    all_resp = await http_client.get("/admin/analytics/telemetry?days=7", headers=admin_hdr)
    assert all_resp.status_code == 200
    data = all_resp.json()

    # Device 1 events = 1+1+2+5+3+4+2+3+1+2+1+2 = 27
    # Device 2 events = 1+1+1+1+3+2+1 = 10
    # Device 3 events = 1+2 = 3
    assert data["total_events"] == 40
    assert data["active_anon_devices"] == 3
    assert data["channel"] is None

    channels_map = {c["key"]: c["count"] for c in data["by_channel"]}
    assert channels_map == {"release": 1, "beta": 1, "alpha": 1}

    app_ver_map = {(a["platform"], a["key"]): (a["events"], a["devices"]) for a in data["app_versions"]}
    assert app_ver_map[("android", "3.0.1")] == (27, 1)
    assert app_ver_map[("android", "3.0.2-beta.1")] == (10, 1)
    assert app_ver_map[("macos", "3.0.3-alpha.1")] == (3, 1)

    os_ver_map = {(o["platform"], o["key"]): o["devices"] for o in data["os_versions"]}
    assert os_ver_map == {
        ("android", "Android 15"): 1,
        ("android", "Android 16"): 1,
        ("macos", "macOS 15.3"): 1,
    }

    wv_map = {w["key"]: (w["platform"], w["events"], w["devices"]) for w in data["android_webviews"]}
    assert wv_map == {
        "M139": ("android", 27, 1),
        "M144": ("android", 10, 1),
    }

    ff_map = {f["key"]: f["devices"] for f in data["form_factors"]}
    assert ff_map == {"phone": 1, "foldable": 1, "desktop": 1}

    installed_map = {a["key"]: (a["events"], a["devices"]) for a in data["agents_installed"]}
    assert installed_map == {"claude": (2, 2), "custom": (1, 1)}

    # Device 1 sent 2 sessions + 8 turns across 2 connections/turn_buckets for claude -> still only 1 device!
    # Device 2 sent 1 session for claude -> total 3 sessions, 8 turns, 2 devices.
    active_map = {a["agent_id"]: a for a in data["agents_active"]}
    assert active_map["claude"] == {"agent_id": "claude", "sessions": 3, "turns": 8, "devices": 2}

    feat_map = {f["key"]: (f["events"], f["devices"]) for f in data["features"]}
    assert feat_map == {"terminal": (7, 2), "mentions": (2, 1)}

    conn_map = {c["connection"]: c for c in data["connections"]}
    assert conn_map["cloud"] == {
        "connection": "cloud",
        "ok_count": 3,
        "error_count": 1,
        "latency_buckets": {"<300ms": 3, "300ms-1s": 0, "1-3s": 0, ">3s": 1},
        "devices": 1,
    }
    assert conn_map["lan"] == {
        "connection": "lan",
        "ok_count": 2,
        "error_count": 0,
        "latency_buckets": {"<300ms": 0, "300ms-1s": 2, "1-3s": 0, ">3s": 0},
        "devices": 1,
    }

    lc_map = {(item["agent_id"], item["op"]): item for item in data["agent_lifecycle"]}
    assert lc_map[("claude", "launch")] == {
        "agent_id": "claude",
        "op": "launch",
        "ok_count": 2,
        "error_count": 1,
        "top_errors": [{"key": "already_running", "count": 1}],
    }
    assert lc_map[("codex", "install")] == {
        "agent_id": "codex",
        "op": "install",
        "ok_count": 0,
        "error_count": 2,
        "top_errors": [{"key": "npm_failed", "count": 2}],
    }

    err_map = {(e["module"], e["error_code"]): (e["events"], e["devices"]) for e in data["client_errors"]}
    assert err_map == {
        ("webview", "webview_crash"): (2, 1),
        ("webview", "unknown"): (1, 1),
    }

    # Today's point in daily_series matches totals.
    today_point = data["daily_series"][-1]
    assert today_point["events"] == 40
    assert today_point["active_devices"] == 3
    assert today_point["sessions"] == 3
    assert today_point["turns"] == 8

    # Filter by channel=release: only Device 1 data returned.
    rel_resp = await http_client.get(
        "/admin/analytics/telemetry?days=7&channel=release",
        headers=admin_hdr,
    )
    assert rel_resp.status_code == 200
    rel = rel_resp.json()
    assert rel["channel"] == "release"
    assert rel["total_events"] == 27
    assert rel["active_anon_devices"] == 1
    assert rel["by_channel"] == [{"key": "release", "count": 1}]
    assert [w["key"] for w in rel["android_webviews"]] == ["M139"]
    assert rel["daily_series"][-1]["active_devices"] == 1

    # Filter by channel=alpha: only Device 3 data returned.
    alpha_resp = await http_client.get(
        "/admin/analytics/telemetry?days=7&channel=alpha",
        headers=admin_hdr,
    )
    assert alpha_resp.status_code == 200
    alpha_data = alpha_resp.json()
    assert alpha_data["channel"] == "alpha"
    assert alpha_data["total_events"] == 3
    assert alpha_data["active_anon_devices"] == 1
    assert alpha_data["android_webviews"] == []
    assert alpha_data["by_channel"] == [{"key": "alpha", "count": 1}]

    # Invalid channel query param -> 422.
    bad_ch = await http_client.get(
        "/admin/analytics/telemetry?days=7&channel=nightly",
        headers=admin_hdr,
    )
    assert bad_ch.status_code == 422
