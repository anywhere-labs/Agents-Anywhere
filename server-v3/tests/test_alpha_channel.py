from __future__ import annotations

import dataclasses

import httpx
import pytest

from aa_control.app import create_app
from aa_control.core.channel import DEFAULT_SERVER_CHANNEL, resolve_server_channel
from aa_control.core.config import ControlSettings, OidcAuthConfig
from aa_control.core.errors import ValidationError
from aa_control.core.models import AuthConfigResponse
from aa_control.core.oauth_redirect import (
    ALLOWED_NATIVE_MCP_REDIRECT_SCHEMES,
    validate_mcp_redirect_uri,
)


def test_resolve_server_channel_defaults_and_normalizes() -> None:
    assert DEFAULT_SERVER_CHANNEL in ("release", "alpha")
    assert resolve_server_channel(None) == DEFAULT_SERVER_CHANNEL
    assert resolve_server_channel("") == DEFAULT_SERVER_CHANNEL
    assert resolve_server_channel("   ") == DEFAULT_SERVER_CHANNEL
    assert resolve_server_channel("release") == "release"
    assert resolve_server_channel("RELEASE") == "release"
    assert resolve_server_channel("alpha") == "alpha"
    assert resolve_server_channel("  ALPHA  ") == "alpha"

    with pytest.raises(ValueError, match="AA_CONTROL_CHANNEL"):
        resolve_server_channel("canary")


def test_control_settings_from_env_parses_channel(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AA_CONTROL_SECRET", "alpha-channel-test-secret-value-12345")
    monkeypatch.delenv("AA_CONTROL_CHANNEL", raising=False)
    default_cfg = ControlSettings.from_env()
    assert default_cfg.channel == DEFAULT_SERVER_CHANNEL

    monkeypatch.setenv("AA_CONTROL_CHANNEL", "release")
    release_cfg = ControlSettings.from_env()
    assert release_cfg.channel == "release"

    monkeypatch.setenv("AA_CONTROL_CHANNEL", "alpha")
    alpha_cfg = ControlSettings.from_env()
    assert alpha_cfg.channel == "alpha"

    monkeypatch.setenv("AA_CONTROL_CHANNEL", "invalid-channel")
    with pytest.raises(ValueError, match="AA_CONTROL_CHANNEL"):
        ControlSettings.from_env()


async def test_healthz_and_auth_config_default_to_release(http_client: httpx.AsyncClient) -> None:
    health = (await http_client.get("/healthz")).json()
    assert health["ok"] is True
    assert health["channel"] == DEFAULT_SERVER_CHANNEL

    auth_cfg = (await http_client.get("/auth/config")).json()
    assert auth_cfg["channel"] == DEFAULT_SERVER_CHANNEL


async def test_alpha_channel_reflected_in_healthz_and_auth_config(
    settings: ControlSettings,
    db_engine,
    redis_client,
    router_pool,
    push_provider,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("AA_CONTROL_SECRET", "alpha-channel-test-secret-value-12345")
    monkeypatch.setenv("AA_CONTROL_CHANNEL", "alpha")
    env_cfg = ControlSettings.from_env()
    assert env_cfg.channel == "alpha"

    alpha_settings = dataclasses.replace(settings, channel=env_cfg.channel)
    alpha_app = create_app(
        settings=alpha_settings,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    transport = httpx.ASGITransport(app=alpha_app)
    async with httpx.AsyncClient(transport=transport, base_url="https://alpha.agents-anywhere.com") as client:
        health = (await client.get("/healthz")).json()
        assert health["channel"] == "alpha"

        auth_cfg = (await client.get("/auth/config")).json()
        assert auth_cfg["auth_mode"] == "local"
        assert auth_cfg["channel"] == "alpha"


async def test_alpha_channel_reflected_in_oidc_auth_config(
    settings: ControlSettings,
    db_engine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    oidc_alpha_settings = dataclasses.replace(
        settings,
        channel="alpha",
        auth_mode="oidc",
        oidc_auth=OidcAuthConfig(
            issuer="https://account.agents-anywhere.com",
            client_id="aa-alpha-web",
            authorization_endpoint="https://account.agents-anywhere.com/oauth/authorize",
            token_endpoint="https://account.agents-anywhere.com/oauth/token",
            userinfo_endpoint="https://account.agents-anywhere.com/oauth/userinfo",
            jwks_uri="https://account.agents-anywhere.com/.well-known/jwks.json",
        ),
    )
    alpha_app = create_app(
        settings=oidc_alpha_settings,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    transport = httpx.ASGITransport(app=alpha_app)
    async with httpx.AsyncClient(transport=transport, base_url="https://alpha.agents-anywhere.com") as client:
        auth_cfg = (await client.get("/auth/config")).json()
        assert auth_cfg["auth_mode"] == "oidc"
        assert auth_cfg["channel"] == "alpha"


def test_auth_config_response_backward_compatible_without_channel() -> None:
    parsed = AuthConfigResponse.model_validate(
        {
            "auth_mode": "local",
            "needs_bootstrap": False,
            "registration_open": True,
            "oauth_enabled": False,
            "server_time": "2026-12-19T16:00:00Z",
        }
    )
    assert parsed.channel == "release"


@pytest.mark.parametrize(
    "uri",
    [
        "dev.agentsanywhere.desktop.v3://auth/oidc/callback",
        "dev.agentsanywhere.desktop.v3.alpha://auth/oidc/callback",
        "dev.agentsanywhere.desktop.v3.alpha://oauth/tokens/callback",
        "agents-anywhere://auth/callback",
        "agents-anywhere-alpha://auth/callback",
        "https://alpha.agents-anywhere.com/auth/oidc/callback",
    ],
)
def test_validate_mcp_redirect_uri_accepts_alpha_and_native_schemes(uri: str) -> None:
    assert "agents-anywhere" in ALLOWED_NATIVE_MCP_REDIRECT_SCHEMES
    assert "agents-anywhere-alpha" in ALLOWED_NATIVE_MCP_REDIRECT_SCHEMES
    assert validate_mcp_redirect_uri(uri) == uri


@pytest.mark.parametrize(
    "uri",
    [
        "http://alpha.agents-anywhere.com/auth/oidc/callback",
        "javascript:alert(1)",
        "javascript://alpha.agents-anywhere.com/%0aalert(1)",
        "agents-anywhere-alpha:callback",
        "agents-anywhere-alpha://",
        "dev.agentsanywhere.desktop.v3.alpha:callback",
    ],
)
def test_validate_mcp_redirect_uri_still_rejects_unsafe_alpha_uris(uri: str) -> None:
    with pytest.raises(ValidationError) as exc_info:
        validate_mcp_redirect_uri(uri)
    assert exc_info.value.http_status == 400
    assert exc_info.value.code == "invalid_redirect_uri"
