from __future__ import annotations

import httpx
import pytest
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.app import create_app
from aa_control.core.config import ControlSettings, PreviewConfig
from tests.conftest import FakeRouterPool


def _clear_security_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (
        "AA_CONTROL_SECRET",
        "AGENT_SERVER_SECRET",
        "AA_CONTROL_CORS_ORIGINS",
        "AA_CONTROL_PUBLIC_ORIGIN",
        "AA_CONTROL_WEB_ORIGIN",
        "AA_CONTROL_ALLOW_INSECURE_DEFAULTS",
    ):
        monkeypatch.delenv(key, raising=False)


def test_from_env_rejects_missing_placeholder_or_short_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_security_env(monkeypatch)

    # Missing secret fails fast at startup
    with pytest.raises(ValueError, match="AA_CONTROL_SECRET"):
        ControlSettings.from_env()

    # Placeholder and dev default secrets fail fast
    for bad in (
        "aa-control-dev-secret",
        "change-me",
        "change-me-jwt-signing-secret-at-least-32-bytes",
        "too-short-123",
    ):
        monkeypatch.setenv("AA_CONTROL_SECRET", bad)
        with pytest.raises(ValueError, match="AA_CONTROL_SECRET"):
            ControlSettings.from_env()

    # Explicit dev override ONLY works for loopback public_origin
    monkeypatch.delenv("AA_CONTROL_SECRET", raising=False)
    monkeypatch.setenv("AA_CONTROL_ALLOW_INSECURE_DEFAULTS", "1")
    monkeypatch.setenv("AA_CONTROL_PUBLIC_ORIGIN", "https://v3.example.com")
    with pytest.raises(ValueError, match="AA_CONTROL_SECRET"):
        ControlSettings.from_env()

    monkeypatch.setenv("AA_CONTROL_PUBLIC_ORIGIN", "http://127.0.0.1:8080")
    dev_cfg = ControlSettings.from_env()
    assert dev_cfg.secret_key == "aa-control-dev-secret"
    assert dev_cfg.allow_insecure_defaults is True


def test_from_env_derives_explicit_cors_and_rejects_wildcard(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_security_env(monkeypatch)
    monkeypatch.setenv("AA_CONTROL_SECRET", "prod-secret-value-at-least-32-bytes-long")
    monkeypatch.setenv("AA_CONTROL_PUBLIC_ORIGIN", "https://api.example.com")
    monkeypatch.setenv("AA_CONTROL_WEB_ORIGIN", "https://web.example.com/")

    # Default derives explicit origins, never "*"
    cfg = ControlSettings.from_env()
    assert cfg.cors_origins == ("https://web.example.com", "https://api.example.com")
    assert "*" not in cfg.cors_origins

    # Wildcard "*" fails fast unless allow_insecure_defaults=1
    monkeypatch.setenv("AA_CONTROL_CORS_ORIGINS", "*")
    with pytest.raises(ValueError, match="AA_CONTROL_CORS_ORIGINS"):
        ControlSettings.from_env()

    monkeypatch.setenv("AA_CONTROL_CORS_ORIGINS", "https://web.example.com, *")
    with pytest.raises(ValueError, match="AA_CONTROL_CORS_ORIGINS"):
        ControlSettings.from_env()

    # Direct constructor also rejects "*" by default
    with pytest.raises(ValueError, match="AA_CONTROL_CORS_ORIGINS"):
        ControlSettings(
            database_url="sqlite+aiosqlite:///:memory:",
            redis_url="redis://localhost:6379/0",
            secret_key="prod-secret-value-at-least-32-bytes-long",
            cors_origins=("*",),
        )


@pytest.mark.asyncio
async def test_preview_tls_ask_fails_closed_when_secret_unset(
    db_engine: AsyncEngine,
    redis_client: Redis,
    router_pool: FakeRouterPool,
) -> None:
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="tls-ask-fail-closed-test-secret",
        previews=PreviewConfig(
            enabled=True,
            domain="aa-preview.test",
            frp_server_addr="frp.aa-preview.test:7000",
            frp_plugin_secret="frps-secret",
            tls_ask_secret=None,
        ),
    )
    app = create_app(
        settings=cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_preview_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://api.v3.example.test",
    ) as client:
        res = await client.get("/internal/previews/tls-ask?domain=p-1.aa-preview.test")
        assert res.status_code == 403
        assert res.json()["code"] == "tls_ask_secret_unconfigured"

        # Passing an arbitrary secret still fails closed when unconfigured
        res_with_secret = await client.get("/internal/previews/tls-ask?domain=p-1.aa-preview.test&secret=anything")
        assert res_with_secret.status_code == 403
        assert res_with_secret.json()["code"] == "tls_ask_secret_unconfigured"
