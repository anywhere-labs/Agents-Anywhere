from __future__ import annotations

import httpx
import pytest

from aa_control.app import create_app
from aa_control.core.config import (
    ControlSettings,
    OAuthProviderConfig,
    OidcAuthConfig,
    PreviewConfig,
)
from aa_control.core.models import OidcPublicConfig
from aa_control.core.oidc import VerifiedOidcIdentity, sanitize_avatar_url
from aa_control.infra.oidc import OidcJwksVerifier, UpstreamOidcProfile, UpstreamOidcUserStatus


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
    assert started["interval"] == 1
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
        self.userinfo_calls: int = 0
        self.status_calls: int = 0
        self.userinfo_name: str = "OIDC User"
        self.userinfo_picture: str | None = "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=1111"
        self.userinfo_fail: bool = False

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

    async def fetch_userinfo(self, token: str) -> UpstreamOidcProfile | None:
        assert token == "oidc-valid-jwt"
        self.userinfo_calls += 1
        if self.userinfo_fail:
            return None
        return UpstreamOidcProfile(
            subject="oidc_u1",
            display_name=self.userinfo_name,
            email="oidc@example.test",
            email_verified=True,
            avatar=self.userinfo_picture,
            has_avatar=True,
        )

    async def fetch_user_status(self, subject: str) -> UpstreamOidcUserStatus | None:
        self.status_calls += 1
        if self.userinfo_fail:
            return None
        return UpstreamOidcUserStatus(
            subject=subject,
            disabled=subject in self.banned_subjects,
            entitlements=self.entitlements.get(subject),
            display_name=self.userinfo_name,
            email="oidc@example.test",
            email_verified=True,
            avatar=self.userinfo_picture,
            has_avatar=True,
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


def test_sanitize_avatar_url_rules() -> None:
    assert (
        sanitize_avatar_url("https://account.agents-anywhere.com/api/v1/avatars/usr_1?v=abc")
        == "https://account.agents-anywhere.com/api/v1/avatars/usr_1?v=abc"
    )
    assert sanitize_avatar_url("  http://localhost:8000/a.png  ") == "http://localhost:8000/a.png"
    assert sanitize_avatar_url("javascript:alert(1)") is None
    assert sanitize_avatar_url("data:image/png;base64,AAAA") is None
    assert sanitize_avatar_url("/relative/path.png") is None
    assert sanitize_avatar_url("https://example.com/" + "a" * 2048) is None
    assert sanitize_avatar_url("") is None
    assert sanitize_avatar_url(None) is None


@pytest.mark.asyncio
async def test_oidc_avatar_and_profile_sync_throttling_clearing_and_desktop_inheritance(
    db_engine, redis_client, router_pool
) -> None:
    verifier = _FakeOidcVerifier()
    now = [100.0]
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="oidc-avatar-sync-secret",
        public_origin="https://api.v3.example.test",
        web_origin="https://v3.example.test",
        auth_mode="oidc",
        oidc_auth=OidcAuthConfig(
            issuer="https://account.agents-anywhere.com",
            client_id="aa-v3",
            status_sync_endpoint="https://account.agents-anywhere.com/api/v1/oidc/users/{sub}",
            profile_sync_interval_seconds=5,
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
    app.state.auth_service._clock = lambda: now[0]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://api.v3.example.test") as client:
        oidc_hdr = {"Authorization": "Bearer oidc-valid-jwt"}

        # 1. Initial Web /auth/me pulls picture + display_name from /oauth/userinfo.
        first = (await client.get("/auth/me", headers=oidc_hdr)).json()
        assert first["avatar"] == "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=1111"
        assert first["display_name"] == "OIDC User"
        assert verifier.userinfo_calls == 1

        # 2. Mutate upstream profile; within 5s interval, /auth/me serves cached profile without hitting IdP.
        verifier.userinfo_name = "Updated Name"
        verifier.userinfo_picture = "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=2222"
        cached = (await client.get("/auth/me", headers=oidc_hdr)).json()
        assert cached["avatar"] == "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=1111"
        assert verifier.userinfo_calls == 1

        # 3. Advance clock past interval -> /auth/me syncs new name & avatar URL; subsequent cached call keeps it.
        now[0] += 6.0
        synced = (await client.get("/auth/me", headers=oidc_hdr)).json()
        assert synced["display_name"] == "Updated Name"
        assert synced["avatar"] == "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=2222"
        assert verifier.userinfo_calls == 2

        # Old JWT still carries stale display_name, yet cached call must not revert synced display_name!
        still_fresh = (await client.get("/auth/me", headers=oidc_hdr)).json()
        assert still_fresh["display_name"] == "Updated Name"
        assert still_fresh["avatar"] == "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=2222"

        # 4. Desktop Device Flow inherits synced avatar immediately on poll AND refreshes via status_sync_endpoint.
        started = (await client.post("/auth/device/start", json={"access_level": "full"})).json()
        assert (await client.post("/auth/device/claim", json={"user_code": started["user_code"]}, headers=oidc_hdr)).status_code == 200
        polled = (await client.post("/auth/device/poll", json={"device_code": started["device_code"]})).json()
        assert polled["user"]["avatar"] == "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=2222"
        assert polled["user"]["display_name"] == "Updated Name"

        desktop_hdr = {"Authorization": f"Bearer {polled['access_token']}"}
        verifier.userinfo_picture = "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=3333"
        now[0] += 6.0
        desktop_me = (await client.get("/auth/me", headers=desktop_hdr)).json()
        assert desktop_me["avatar"] == "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=3333"
        assert verifier.status_calls == 1

        # 5. Upstream failure fails open with cached avatar.
        verifier.userinfo_fail = True
        now[0] += 6.0
        fail_open = (await client.get("/auth/me", headers=oidc_hdr)).json()
        assert fail_open["avatar"] == "https://account.agents-anywhere.com/api/v1/avatars/oidc_u1?v=3333"

        # 6. Clearing picture upstream clears avatar in DB and API response.
        verifier.userinfo_fail = False
        verifier.userinfo_picture = None
        now[0] += 6.0
        cleared = (await client.get("/auth/me", headers=oidc_hdr)).json()
        assert cleared["avatar"] is None


@pytest.mark.asyncio
async def test_oidc_jwks_verifier_userinfo_and_basic_auth_status_sync() -> None:
    seen_headers: list[tuple[str, str | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append((str(request.url), request.headers.get("authorization")))
        if request.url.path == "/.well-known/openid-configuration":
            return httpx.Response(
                200,
                json={
                    "issuer": "https://account.example.test",
                    "userinfo_endpoint": "https://account.example.test/oauth/userinfo",
                },
            )
        if request.url.path == "/oauth/userinfo":
            return httpx.Response(
                200,
                json={
                    "sub": "usr_123",
                    "name": "Alice",
                    "email": "Alice@Example.Test",
                    "email_verified": True,
                    "picture": "https://account.example.test/api/v1/avatars/usr_123?v=abc",
                    "role": "admin",
                    "plan": "pro",
                    "entitlements": {"aa.max_devices": 8, "aa.drive_quota_mb": 4096},
                    "active_context": {"type": "organization", "org_id": "org_1", "org_slug": "acme"},
                },
            )
        if request.url.path == "/api/v1/oidc/users/usr_123":
            return httpx.Response(
                200,
                json={
                    "sub": "usr_123",
                    "active": True,
                    "name": "Alice Pull",
                    "email": "alice@example.test",
                    "email_verified": True,
                    "picture": None,
                    "plan": None,
                    "entitlements": {},
                },
            )
        return httpx.Response(404)

    http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    verifier = OidcJwksVerifier(
        config=OidcAuthConfig(
            issuer="https://account.example.test",
            client_id="aa-v3",
            status_sync_endpoint="https://account.example.test/api/v1/oidc/users/{sub}",
            status_sync_client_id="aa-v3-server",
            status_sync_client_secret="s3cr3t",
        ),
        default_entitlements={"aa.drive_ttl_days": 14},
        http_client=http_client,
    )
    try:
        profile = await verifier.fetch_userinfo("tok-abc")
        assert profile is not None
        assert profile.subject == "usr_123"
        assert profile.display_name == "Alice"
        assert profile.email == "alice@example.test"
        assert profile.has_avatar is True
        assert profile.avatar == "https://account.example.test/api/v1/avatars/usr_123?v=abc"
        assert profile.role == "admin"
        assert profile.has_plan is True
        assert profile.plan == "pro"
        assert profile.has_entitlements is True
        # Raw OAuth entitlements are kept separate from server defaults so defaults never pollute persisted rows.
        assert profile.entitlements == {"aa.max_devices": 8, "aa.drive_quota_mb": 4096}
        assert profile.has_active_context is True
        assert profile.active_context == {"type": "organization", "org_id": "org_1", "org_slug": "acme"}

        status = await verifier.fetch_user_status("usr_123")
        assert status is not None
        assert status.disabled is False
        assert status.display_name == "Alice Pull"
        assert status.has_avatar is True
        assert status.avatar is None
        assert status.has_plan is True
        assert status.plan is None
        assert status.has_entitlements is True
        assert status.entitlements == {}
        # Basic auth header sent for confidential pull-sync client
        assert any(
            url.endswith("/api/v1/oidc/users/usr_123") and (auth or "").startswith("Basic ")
            for url, auth in seen_headers
        )
    finally:
        await http_client.aclose()


class _EntitlementLifecycleVerifier:
    """Controllable OIDC verifier simulating stale JWTs vs live OAuth /userinfo & status-sync updates."""

    def __init__(self) -> None:
        self.jwt_tokens: dict[str, dict] = {
            "jwt-login-1": {
                "iat": 1_700_000_000,
                "plan": "pro",
                "entitlements": {"aa.max_devices": 10, "aa.drive_quota_mb": 10240},
            },
            "jwt-login-2": {
                "iat": 4_102_444_800,  # Far-future iat -> always newer than prior synced_at
                "plan": "free",
                "entitlements": {"aa.max_devices": 1, "aa.drive_quota_mb": 512},
            },
        }
        self.live_plan: str | None = "pro"
        self.live_entitlements: dict[str, object] = {
            "aa.max_devices": 5,
            "aa.drive_quota_mb": 4096,
            "aa.preview_allow_public": True,
        }
        self.userinfo_calls = 0
        self.status_calls = 0

    async def public_config(self) -> OidcPublicConfig:
        return OidcPublicConfig(
            issuer="https://account.agents-anywhere.com",
            client_id="aa-v3",
            scopes="openid profile email offline_access entitlements",
        )

    async def verify_token(self, token: str) -> VerifiedOidcIdentity:
        spec = self.jwt_tokens[token]
        return VerifiedOidcIdentity(
            issuer="https://account.agents-anywhere.com",
            subject="oidc_ent_u1",
            email="ent@example.test",
            email_verified=True,
            display_name="Ent User",
            role="member",
            plan=spec["plan"],
            entitlements=dict(spec["entitlements"]),
            active_context={"type": "personal"},
            raw_claims={"sub": "oidc_ent_u1", "azp": "aa-v3", "iat": spec["iat"]},
            has_plan_claim=True,
            has_entitlements_claim=True,
            raw_entitlements=dict(spec["entitlements"]),
        )

    async def fetch_userinfo(self, token: str) -> UpstreamOidcProfile | None:
        assert token in self.jwt_tokens
        self.userinfo_calls += 1
        return UpstreamOidcProfile(
            subject="oidc_ent_u1",
            display_name="Ent User",
            email="ent@example.test",
            email_verified=True,
            role="member",
            plan=self.live_plan,
            has_plan=True,
            entitlements=dict(self.live_entitlements),
            has_entitlements=True,
            active_context={"type": "personal"},
            has_active_context=True,
        )

    async def fetch_user_status(self, subject: str) -> UpstreamOidcUserStatus | None:
        self.status_calls += 1
        return UpstreamOidcUserStatus(
            subject=subject,
            disabled=False,
            role="member",
            plan=self.live_plan,
            has_plan=True,
            entitlements=dict(self.live_entitlements),
            has_entitlements=True,
            display_name="Ent User",
            email="ent@example.test",
            email_verified=True,
        )

    async def close(self) -> None:
        return None


@pytest.mark.asyncio
async def test_oidc_entitlements_lifecycle_across_login_downgrade_clear_and_device_flow(
    db_engine, redis_client, router_pool
) -> None:
    verifier = _EntitlementLifecycleVerifier()
    now = [100.0]
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="oidc-entitlements-lifecycle-secret",
        public_origin="https://api.v3.example.test",
        web_origin="https://v3.example.test",
        auth_mode="oidc",
        oidc_auth=OidcAuthConfig(
            issuer="https://account.agents-anywhere.com",
            client_id="aa-v3",
            status_sync_endpoint="https://account.agents-anywhere.com/api/v1/oidc/users/{sub}",
            profile_sync_interval_seconds=60,
        ),
        previews=PreviewConfig(
            enabled=True,
            public_enabled=True,
            domain="preview.example.test",
            frp_server_addr="127.0.0.1:7000",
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
    app.state.auth_service._clock = lambda: now[0]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://api.v3.example.test") as client:
        hdr_v1 = {"Authorization": "Bearer jwt-login-1"}

        # 1. Initial login pulls live OAuth userinfo (5 devices / 4096 MiB), overriding stale JWT claims (10 / 10240).
        me1_res = await client.get("/auth/me", headers=hdr_v1)
        assert me1_res.status_code == 200
        assert me1_res.headers.get("cache-control") == "no-store"
        me1 = me1_res.json()
        assert me1["plan"] == "pro"
        assert me1["entitlements"] == {
            "aa.max_devices": 5,
            "aa.drive_quota_mb": 4096,
            "aa.preview_allow_public": True,
        }
        assert verifier.userinfo_calls == 1

        # 2. Upstream downgrades plan & entitlements; a newer login JWT automatically pulls & overwrites DB.
        verifier.live_plan = "free"
        verifier.live_entitlements = {"aa.max_devices": 1, "aa.drive_quota_mb": 512}
        hdr_v2 = {"Authorization": "Bearer jwt-login-2"}
        me2 = (await client.get("/auth/me", headers=hdr_v2)).json()
        assert me2["plan"] == "free"
        assert me2["entitlements"] == {"aa.max_devices": 1, "aa.drive_quota_mb": 512}
        assert verifier.userinfo_calls == 2

        # 3. A subsequent request using the OLD stale JWT (claiming pro / 10 devices) MUST NOT revert DB or bypass caps!
        stale_me = (await client.get("/auth/me", headers=hdr_v1)).json()
        assert stale_me["plan"] == "free"
        assert stale_me["entitlements"] == {"aa.max_devices": 1, "aa.drive_quota_mb": 512}

        quota_res = await client.get("/drive/quota", headers=hdr_v1)
        assert quota_res.status_code == 200
        assert quota_res.headers.get("cache-control") == "no-store"
        assert quota_res.json()["quota_bytes"] == 512 * 1024 * 1024

        reg1 = await client.post(
            "/devices/register",
            headers=hdr_v1,
            json={
                "device_id": "dev-ent-1",
                "name": "Dev 1",
                "platform": "macos",
                "connector_version": "3.0.0-beta.1",
                "mode_hint": "normal",
            },
        )
        assert reg1.status_code == 200
        dev1_secret = reg1.json()["device_secret"]

        reg2_blocked = await client.post(
            "/devices/register",
            headers=hdr_v1,
            json={
                "device_id": "dev-ent-2",
                "name": "Dev 2",
                "platform": "linux",
                "connector_version": "3.0.0-beta.1",
                "mode_hint": "normal",
            },
        )
        assert reg2_blocked.status_code == 403
        assert reg2_blocked.json()["code"] == "device_limit_reached"

        # 4. Upstream clears entitlements completely to {} and plan=None -> forced /auth/me clears persisted DB values!
        verifier.live_plan = None
        verifier.live_entitlements = {}
        cleared_me = (await client.get("/auth/me?force=1", headers=hdr_v1)).json()
        assert cleared_me["plan"] is None
        assert cleared_me["entitlements"] == {}

        # Drive quota (both user token and Connector device credentials) falls back cleanly to server default (2048 MiB).
        dev_quota = await client.get(
            "/drive/quota",
            headers={"X-AA-Device-Id": "dev-ent-1", "X-AA-Device-Secret": dev1_secret},
        )
        assert dev_quota.status_code == 200
        assert dev_quota.json()["quota_bytes"] == 2048 * 1024 * 1024
        assert dev_quota.json()["policy_source"] == "default"

        # Device limit is now cleared too -> registering 2nd device succeeds.
        reg2_ok = await client.post(
            "/devices/register",
            headers=hdr_v1,
            json={
                "device_id": "dev-ent-2",
                "name": "Dev 2",
                "platform": "linux",
                "connector_version": "3.0.0-beta.1",
                "mode_hint": "normal",
            },
        )
        assert reg2_ok.status_code == 200

        # 5. Desktop Device Flow claim forces OAuth pull; poll & post-Redis-flush calls read persisted DB entitlements!
        verifier.live_plan = "team"
        verifier.live_entitlements = {
            "aa.max_devices": 20,
            "aa.drive_quota_mb": 8192,
            "aa.preview_allow_public": True,
        }
        started = (await client.post("/auth/device/start", json={"access_level": "full"})).json()
        assert (
            await client.post("/auth/device/claim", json={"user_code": started["user_code"]}, headers=hdr_v1)
        ).status_code == 200
        polled = (await client.post("/auth/device/poll", json={"device_code": started["device_code"]})).json()
        assert polled["user"]["plan"] == "team"
        assert polled["user"]["entitlements"]["aa.drive_quota_mb"] == 8192

        # Flush Redis completely: Desktop, Connector, and PreviewService must still see persisted DB entitlements.
        await redis_client.flushall()
        desktop_hdr = {"Authorization": f"Bearer {polled['access_token']}"}
        desktop_me = (await client.get("/auth/me", headers=desktop_hdr)).json()
        assert desktop_me["plan"] == "team"
        assert desktop_me["entitlements"]["aa.max_devices"] == 20

        dev_quota_after_flush = (
            await client.get(
                "/drive/quota",
                headers={"X-AA-Device-Id": "dev-ent-1", "X-AA-Device-Secret": dev1_secret},
            )
        ).json()
        assert dev_quota_after_flush["quota_bytes"] == 8192 * 1024 * 1024
        assert dev_quota_after_flush["policy_source"] == "entitlements"

        preview_policy = await app.state.preview_service.effective_policy(user_id="oidc_ent_u1", entitlements=None)
        assert preview_policy.allow_public is True
        assert preview_policy.source == "entitlement"

        # 6. Desktop /auth/refresh syncs latest plan & entitlements via status_sync_endpoint.
        verifier.live_plan = "starter"
        verifier.live_entitlements = {"aa.max_devices": 2}
        refreshed = (await client.post("/auth/refresh", json={"refresh_token": polled["refresh_token"]})).json()
        assert refreshed["user"]["plan"] == "starter"
        assert refreshed["user"]["entitlements"] == {"aa.max_devices": 2}
        assert verifier.status_calls == 1


@pytest.mark.asyncio
async def test_local_mode_oauth_login_persists_and_clears_entitlements(
    db_engine, redis_client, router_pool
) -> None:
    upstream_state: dict[str, object] = {
        "plan": "pro",
        "entitlements": {"aa.max_devices": 4, "aa.drive_quota_mb": 1024},
    }

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/oauth/token":
            return httpx.Response(200, json={"access_token": "ext-tok"})
        if request.url.path == "/oauth/userinfo":
            return httpx.Response(
                200,
                json={
                    "sub": "oauth_sub_1",
                    "email": "local-oauth@example.test",
                    "name": "Local OAuth",
                    "plan": upstream_state["plan"],
                    "entitlements": upstream_state["entitlements"],
                },
            )
        return httpx.Response(404)

    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="local-oauth-entitlements-secret",
        public_origin="https://api.v3.example.test",
        web_origin="https://v3.example.test",
        auth_mode="local",
        oauth_provider=OAuthProviderConfig(
            name="custom-idp",
            label="Custom IdP",
            client_id="cid",
            client_secret="csec",
            authorize_url="https://idp.example.test/oauth/authorize",
            token_url="https://idp.example.test/oauth/token",
            userinfo_url="https://idp.example.test/oauth/userinfo",
        ),
    )
    app = create_app(
        settings=cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
    )
    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        first = await app.state.auth_service.oauth_complete_login(
            code="code-1",
            redirect_uri="https://v3.example.test/callback",
            http_client=mock_http,
        )
        assert first.user.plan == "pro"
        assert first.user.entitlements == {"aa.max_devices": 4, "aa.drive_quota_mb": 1024}

        # Next OAuth login sees downgraded/cleared entitlements and overwrites DB immediately.
        upstream_state["plan"] = None
        upstream_state["entitlements"] = {}
        second = await app.state.auth_service.oauth_complete_login(
            code="code-2",
            redirect_uri="https://v3.example.test/callback",
            http_client=mock_http,
        )
        assert second.user.plan is None
        assert second.user.entitlements == {}
    finally:
        await mock_http.aclose()
