from __future__ import annotations

import base64
import hashlib
from urllib.parse import quote

import pytest

from aa_control.core.errors import ValidationError
from aa_control.core.oauth_redirect import (
    ALLOWED_NATIVE_MCP_REDIRECT_SCHEMES,
    MAX_MCP_REDIRECT_URI_LENGTH,
    MAX_MCP_REDIRECT_URIS,
    validate_mcp_redirect_uri,
)


def _pkce_pair() -> tuple[str, str]:
    verifier = "verifier-" + "y" * 40
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode("ascii").rstrip("=")
    return verifier, challenge


@pytest.mark.parametrize(
    "uri",
    [
        "https://claude.ai/api/mcp/auth_callback",
        "https://agents-anywhere.local/orches-cli",
        "https://example.com:8443/oauth/callback?client=mcp",
        "https://[::1]:8443/cb",
        "http://localhost/callback",
        "http://localhost:4321/callback",
        "http://127.0.0.1:4321/cb",
        "http://[::1]:4321/cb",
        "cursor://anysphere.cursor-mcp/oauth/callback",
        "vscode://agents-anywhere.mcp/callback",
        "vscode-insiders://agents-anywhere.mcp/callback",
        "windsurf://mcp/callback",
        "claude://oauth/callback",
        "zed://oauth/callback",
        "kiro://oauth/callback",
        "trae://oauth/callback",
        "antigravity://oauth/callback",
        "raycast://oauth/callback",
        "cherry-studio://oauth/callback",
        "dev.agentsanywhere.desktop.v3://oauth/callback",
        "com.example.my-client://auth/cb?x=1",
    ],
)
def test_validate_mcp_redirect_uri_allows_valid_oauth21_uris(uri: str) -> None:
    assert validate_mcp_redirect_uri(uri) == uri


@pytest.mark.parametrize(
    "uri",
    [
        "",
        "   ",
        "https://example.com/cb ",
        " https://example.com/cb",
        "https://example.com/cb\n",
        "https://example.com/cb\t1",
        "https://example.com/" + "a" * MAX_MCP_REDIRECT_URI_LENGTH,
        "https://example.com/cb#fragment",
        "https://example.com/cb#",
        "javascript:void(0)",
        "JAVASCRIPT:void(0)",
        "javascript://example.com/%0avoid(0)",
        "data:text/html,hello",
        "vbscript:msgbox(1)",
        "file:///etc/passwd",
        "blob:https://example.com/1234",
        "about:blank",
        "filesystem:https://example.com/temp/a",
        "view-source:https://example.com/",
        "jar:https://example.com/a.jar!/b",
        "mailto:user@example.com",
        "tel:+15551234567",
        "ftp://example.com/cb",
        "ws://localhost:4321/cb",
        "wss://example.com/cb",
        "http://example.com/cb",
        "http://192.168.1.10:4321/cb",
        "http://127.0.0.2:4321/cb",
        "http://0.0.0.0:4321/cb",
        "http://localhost.evil.test/cb",
        "https://user:pass@example.com/cb",
        "https://user@example.com/cb",
        "http://user@localhost:4321/cb",
        "http://localhost\\@evil.test/cb",
        "https://example.com:99999/cb",
        "http://localhost:abc/cb",
        "https:///missing-host",
        "cursor:anysphere/callback",
        "https:example.com/cb",
        "dev.agentsanywhere.desktop.v3:callback",
        "cursor://",
        "unknownscheme://callback",
        "com..example://callback",
        ".com.example://callback",
        "com.example.://callback",
    ],
)
def test_validate_mcp_redirect_uri_rejects_disallowed_or_malformed_uris(uri: str) -> None:
    with pytest.raises(ValidationError) as exc_info:
        validate_mcp_redirect_uri(uri)
    assert exc_info.value.http_status == 400
    assert exc_info.value.code == "invalid_redirect_uri"


def test_allowed_native_scheme_allowlist_covers_expected_clients() -> None:
    for scheme in (
        "cursor",
        "vscode",
        "vscode-insiders",
        "windsurf",
        "claude",
        "zed",
        "kiro",
        "trae",
        "antigravity",
        "raycast",
        "cherry-studio",
    ):
        assert scheme in ALLOWED_NATIVE_MCP_REDIRECT_SCHEMES


async def test_mcp_oauth_register_enforces_redirect_uri_policy_and_limit(http_client) -> None:
    # Disallowed schemes and non-loopback http fail registration with HTTP 400.
    for bad_uri in (
        "javascript:void(0)",
        "data:text/html,ok",
        "http://example.com/callback",
        "https://example.com/cb#frag",
        "unknownapp://cb",
    ):
        res = await http_client.post(
            "/oauth/register",
            json={"client_name": "BadClient", "redirect_uris": [bad_uri]},
        )
        assert res.status_code == 400, f"expected 400 for {bad_uri}, got {res.status_code}: {res.text}"
        assert res.json()["code"] == "invalid_redirect_uri"

    # Excessive redirect_uris count is rejected with HTTP 400.
    too_many = [f"https://example.com/cb/{i}" for i in range(MAX_MCP_REDIRECT_URIS + 1)]
    res_many = await http_client.post(
        "/oauth/register",
        json={"client_name": "TooMany", "redirect_uris": too_many},
    )
    assert res_many.status_code == 400
    assert res_many.json()["code"] == "invalid_redirect_uri"

    # Valid registration with https, loopback http, allowlisted native scheme, and reverse-DNS scheme succeeds.
    valid_uris = [
        "https://claude.ai/api/mcp/auth_callback",
        "http://127.0.0.1:4321/cb",
        "http://[::1]:4321/cb",
        "cursor://anysphere.cursor-mcp/oauth/callback",
        "dev.agentsanywhere.desktop.v3://oauth/cb",
    ]
    ok = await http_client.post(
        "/oauth/register",
        json={"client_name": "ValidClient", "redirect_uris": valid_uris},
    )
    assert ok.status_code == 201
    assert ok.json()["redirect_uris"] == valid_uris


async def test_mcp_oauth_blocks_preexisting_invalid_redirect_uri_rows(app, http_client) -> None:
    u = (
        await http_client.post(
            "/auth/register",
            json={"email": "legacy-oauth@example.test", "password": "password-1234", "display_name": "Legacy"},
        )
    ).json()
    hdr = {"Authorization": f"Bearer {u['access_token']}"}
    norm = (
        await http_client.post(
            "/devices/register",
            json={"name": "Box", "platform": "linux", "mode_hint": "normal"},
            headers=hdr,
        )
    ).json()["device"]

    # Simulate a pre-existing legacy DB row carrying an unvalidated redirect URI.
    dirty_uri = "javascript:void(0)"
    row = await app.state.repo.create_mcp_oauth_client(
        client_name="LegacyDirtyClient",
        redirect_uris=[dirty_uri],
    )

    # 1. Consent preview rejects it even though it matches DB membership.
    preview_res = await http_client.get(
        f"/oauth/authorize?client_id={row.client_id}&redirect_uri={quote(dirty_uri, safe='')}",
        headers=hdr,
    )
    assert preview_res.status_code == 400
    assert preview_res.json()["code"] == "invalid_redirect_uri"

    # 2. Approval rejects it.
    verifier, challenge = _pkce_pair()
    approve_res = await http_client.post(
        "/oauth/authorize",
        json={
            "client_id": row.client_id,
            "redirect_uri": dirty_uri,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "scopes": ["devices:read"],
            "device_ids": [norm["id"]],
        },
        headers=hdr,
    )
    assert approve_res.status_code == 400
    assert approve_res.json()["code"] == "invalid_redirect_uri"

    # 3. Token exchange rejects it.
    token_res = await http_client.post(
        "/oauth/token",
        data={
            "grant_type": "authorization_code",
            "client_id": row.client_id,
            "code": "aamcpc_dummy",
            "redirect_uri": dirty_uri,
            "code_verifier": verifier,
        },
    )
    assert token_res.status_code == 400
    assert token_res.json()["code"] == "invalid_redirect_uri"
