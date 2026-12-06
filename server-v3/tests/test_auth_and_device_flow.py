from __future__ import annotations

import httpx
import pytest

from aa_control.app import create_app
from aa_control.core.config import ControlSettings, OidcAuthConfig
from aa_control.core.models import OidcPublicConfig
from aa_control.core.oidc import VerifiedOidcIdentity
from aa_control.infra.oidc import UpstreamOidcUserStatus


async def _register(client: httpx.AsyncClient, email: str, password: str = "super-secret-123") -> dict:
    resp = await client.post(
        "/auth/register",
        json={"email": email, "password": password, "display_name": email.split("@")[0]},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


async def test_unified_device_flow_two_tier_privilege_boundaries(http_client: httpx.AsyncClient) -> None:
    # First registered user is admin with a full session.
    admin = await _register(http_client, "admin@example.test")
    admin_hdr = {"Authorization": f"Bearer {admin['access_token']}"}
    assert admin["user"]["role"] == "admin"
    assert admin["access_level"] == "full"

    # 1. Start a `device`-tier Device Flow (CLI / automation default).
    start_res = await http_client.post(
        "/auth/device/start",
        json={"access_level": "device", "client_name": "Workstation CLI", "platform": "linux"},
    )
    assert start_res.status_code == 200
    started = start_res.json()
    assert started["access_level"] == "device"
    assert started["verification_uri"] == "https://v3.example.test/claim"
    assert len(started["user_code"]) == 9 and started["user_code"][4] == "-"

    # Pending poll returns 202 authorization_pending.
    poll_pending = await http_client.post("/auth/device/poll", json={"device_code": started["device_code"]})
    assert poll_pending.status_code == 202
    assert poll_pending.json()["status"] == "pending"

    # Preview accepts Crockford Base32 case/dash/O->0/I->1 tolerance.
    sloppy_code = started["user_code"].replace("-", " ").lower().replace("0", "o").replace("1", "i")
    preview = await http_client.get(f"/auth/device/preview?user_code={sloppy_code}", headers=admin_hdr)
    assert preview.status_code == 200
    assert preview.json()["status"] == "pending"
    assert preview.json()["access_level"] == "device"
    assert preview.json()["client_label"] == "Workstation CLI"

    # Claim with full user token.
    claim = await http_client.post("/auth/device/claim", json={"user_code": sloppy_code}, headers=admin_hdr)
    assert claim.status_code == 200
    assert claim.json() == {"ok": True, "access_level": "device"}

    # Poll consumes one-time credentials atomically.
    poll_ok = await http_client.post("/auth/device/poll", json={"device_code": started["device_code"]})
    assert poll_ok.status_code == 200
    dev_tokens = poll_ok.json()
    assert dev_tokens["access_level"] == "device"
    assert dev_tokens["user"]["id"] == admin["user"]["id"]

    # Second poll on same device_code MUST fail (already consumed -> 410 expired).
    poll_again = await http_client.post("/auth/device/poll", json={"device_code": started["device_code"]})
    assert poll_again.status_code == 410

    dev_hdr = {"Authorization": f"Bearer {dev_tokens['access_token']}"}

    # ALLOWED business endpoints for `device`-tier token (spec §3):
    assert (await http_client.get("/auth/me", headers=dev_hdr)).status_code == 200
    assert (
        await http_client.post("/auth/router-token", json={"client_id": "cli-1", "platform": "web"}, headers=dev_hdr)
    ).status_code == 200
    assert (
        await http_client.post(
            "/devices/register",
            json={"name": "Linux Box", "platform": "linux", "mode_hint": "normal"},
            headers=dev_hdr,
        )
    ).status_code == 200
    assert (await http_client.get("/assistant/conversations", headers=dev_hdr)).status_code == 200
    assert (await http_client.get("/previews", headers=dev_hdr)).status_code == 200

    # Refresh preserves `device` tier (cannot escalate to `full`!).
    refreshed = await http_client.post("/auth/refresh", json={"refresh_token": dev_tokens["refresh_token"]})
    assert refreshed.status_code == 200
    assert refreshed.json()["access_level"] == "device"
    dev_hdr = {"Authorization": f"Bearer {refreshed.json()['access_token']}"}

    # EXPLICITLY FORBIDDEN endpoints for `device`-tier token (spec §3):
    for method, path, body in (
        ("GET", f"/auth/device/preview?user_code={started['user_code']}", None),
        ("POST", "/auth/device/claim", {"user_code": started["user_code"]}),
        ("GET", "/mcp/grants", None),
        ("POST", "/oauth/authorize", {"client_id": "x", "redirect_uri": "https://x", "code_challenge": "a" * 43, "scopes": ["devices:read"]}),
        ("GET", "/assistant/encryption", None),
        ("GET", "/assistant/tokens", None),
        ("GET", "/admin/analytics/live", None),
        ("GET", "/admin/users", None),
        ("GET", "/admin/previews", None),
    ):
        resp = await http_client.request(method, path, json=body, headers=dev_hdr)
        assert resp.status_code == 403, f"{method} {path} should reject device-tier token, got {resp.status_code}"
        assert resp.json()["code"] == "full_access_required"

    # 2. `full`-tier Device Flow (Desktop SSO) grants complete access including admin & encryption.
    full_start = (
        await http_client.post("/auth/device/start", json={"access_level": "full", "client_name": "Desktop"})
    ).json()
    assert (
        await http_client.post("/auth/device/claim", json={"user_code": full_start["user_code"]}, headers=admin_hdr)
    ).status_code == 200
    full_tokens = (
        await http_client.post("/auth/device/poll", json={"device_code": full_start["device_code"]})
    ).json()
    assert full_tokens["access_level"] == "full"
    full_hdr = {"Authorization": f"Bearer {full_tokens['access_token']}"}
    assert (await http_client.get("/assistant/encryption", headers=full_hdr)).status_code == 200
    assert (await http_client.get("/assistant/tokens", headers=full_hdr)).status_code == 200
    assert (await http_client.get("/mcp/grants", headers=full_hdr)).status_code == 200
    assert (await http_client.get("/admin/analytics/live", headers=full_hdr)).status_code == 200


class _FakeOidcVerifier:
    def __init__(self) -> None:
        self.banned_subjects: set[str] = set()
        self.entitlements: dict[str, dict] = {"oidc_u1": {"aa.max_devices": 5}}

    async def public_config(self) -> OidcPublicConfig:
        return OidcPublicConfig(issuer="https://account.agents-anywhere.com", client_id="aa-v3", scopes="openid email")

    async def verify_token(self, token: str) -> VerifiedOidcIdentity:
        assert token == "oidc-valid-jwt"
        return VerifiedOidcIdentity(
            issuer="https://account.agents-anywhere.com",
            subject="oidc_u1",
            email="oidc@example.test",
            email_verified=True,
            display_name="OIDC User",
            role="member",
            plan="pro",
            entitlements=self.entitlements.get("oidc_u1", {}),
            active_context={"type": "personal"},
            raw_claims={"sub": "oidc_u1", "azp": "aa-v3"},
        )

    async def fetch_user_status(self, subject: str) -> UpstreamOidcUserStatus | None:
        return UpstreamOidcUserStatus(
            subject=subject,
            disabled=subject in self.banned_subjects,
            entitlements=self.entitlements.get(subject),
        )

    async def close(self) -> None:
        return None


@pytest.mark.asyncio
async def test_oidc_mode_device_flow_refresh_and_upstream_ban_sync(db_engine, redis_client, router_pool) -> None:
    verifier = _FakeOidcVerifier()
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="oidc-mode-self-sign-secret",
        public_origin="https://api.v3.example.test",
        web_origin="https://v3.example.test",
        auth_mode="oidc",
        oidc_auth=OidcAuthConfig(
            issuer="https://account.agents-anywhere.com",
            client_id="aa-v3",
            status_sync_endpoint="https://account.agents-anywhere.com/internal/status",
        ),
        device_flow_min_poll_interval_seconds=0,
    )
    app = create_app(
        settings=cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        oidc_verifier=verifier,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
    )
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://api.v3.example.test") as client:
        # Web user authenticates with upstream OIDC token and approves Desktop `full` Device Flow.
        oidc_hdr = {"Authorization": "Bearer oidc-valid-jwt"}
        me = await client.get("/auth/me", headers=oidc_hdr)
        assert me.status_code == 200
        assert me.json()["id"] == "oidc_u1"

        started = (await client.post("/auth/device/start", json={"access_level": "full"})).json()
        assert (await client.post("/auth/device/claim", json={"user_code": started["user_code"]}, headers=oidc_hdr)).status_code == 200
        polled = (await client.post("/auth/device/poll", json={"device_code": started["device_code"]})).json()
        assert polled["access_level"] == "full"

        # Self-signed Desktop token AND refresh token work cleanly in OIDC mode!
        desktop_hdr = {"Authorization": f"Bearer {polled['access_token']}"}
        assert (await client.get("/auth/me", headers=desktop_hdr)).status_code == 200
        refreshed = await client.post("/auth/refresh", json={"refresh_token": polled["refresh_token"]})
        assert refreshed.status_code == 200
        next_refresh = refreshed.json()["refresh_token"]

        # Upstream OIDC bans the user -> next refresh triggers sync, disables user, revokes refresh tokens!
        verifier.banned_subjects.add("oidc_u1")
        refreshed_banned = await client.post("/auth/refresh", json={"refresh_token": next_refresh})
        assert refreshed_banned.status_code == 401
        assert (await client.get("/auth/me", headers=desktop_hdr)).status_code == 401
