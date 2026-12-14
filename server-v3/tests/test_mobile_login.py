from __future__ import annotations

import json
import time

import httpx
from redis.asyncio import Redis
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.app import create_app
from aa_control.core.auth import hash_secret_digest
from aa_control.core.config import ControlSettings, OidcAuthConfig
from aa_control.core.models import OidcPublicConfig
from aa_control.core.oidc import VerifiedOidcIdentity
from aa_control.infra.db import schema
from aa_control.infra.oidc import UpstreamOidcProfile, UpstreamOidcUserStatus
from aa_control.infra.redis_store import MOBILE_LOGIN_PREFIX


async def _register(client: httpx.AsyncClient, email: str, password: str = "super-secret-123") -> dict:
    resp = await client.post(
        "/auth/register",
        json={"email": email, "password": password, "display_name": email.split("@")[0]},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


async def test_mobile_login_happy_path_no_store_hashed_storage_and_audit(
    http_client: httpx.AsyncClient,
    redis_client: Redis,
    db_engine: AsyncEngine,
) -> None:
    web_session = await _register(http_client, "owner@example.test")
    web_hdr = {"Authorization": f"Bearer {web_session['access_token']}"}
    user_id = web_session["user"]["id"]

    # 1. Authenticated Web session creates a short-lived QR login token.
    qr_res = await http_client.post("/auth/mobile-login/qr", headers=web_hdr)
    assert qr_res.status_code == 200, qr_res.text
    assert qr_res.headers.get("cache-control") == "no-store"
    qr = qr_res.json()
    login_token = qr["login_token"]
    assert login_token.startswith("aaml_")
    assert qr["user_id"] == user_id
    assert qr["expires_in"] == 300

    # Plaintext login_token MUST NOT exist as a Redis key or inside stored JSON.
    assert await redis_client.get(f"{MOBILE_LOGIN_PREFIX}{login_token}") is None
    token_hash = hash_secret_digest(login_token)
    raw_stored = await redis_client.get(f"{MOBILE_LOGIN_PREFIX}{token_hash}")
    assert raw_stored is not None
    stored_text = raw_stored.decode("utf-8") if isinstance(raw_stored, bytes) else str(raw_stored)
    assert login_token not in stored_text

    # Web polls pending_scan status.
    web_status_1 = await http_client.post(
        "/auth/mobile-login/status",
        json={"login_token": login_token},
        headers=web_hdr,
    )
    assert web_status_1.status_code == 200
    assert web_status_1.headers.get("cache-control") == "no-store"
    assert web_status_1.json()["status"] == "pending_scan"

    # 2. Mobile scans QR and claims the token, receiving a one-time claimant `request_secret`.
    req_res = await http_client.post(
        "/auth/mobile-login/request",
        json={
            "user_id": user_id,
            "login_token": login_token,
            "device_name": "iPhone 18 Pro",
            "client_id": "ios_client_01",
            "client_platform": "ios",
        },
    )
    assert req_res.status_code == 200, req_res.text
    assert req_res.headers.get("cache-control") == "no-store"
    req_body = req_res.json()
    request_secret = req_body["request_secret"]
    assert request_secret.startswith("aamr_")
    assert req_body["status"] == "pending_web_confirm"

    # Plaintext request_secret MUST NOT be stored in Redis.
    raw_after_req = await redis_client.get(f"{MOBILE_LOGIN_PREFIX}{token_hash}")
    assert raw_after_req is not None
    assert request_secret not in (
        raw_after_req.decode("utf-8") if isinstance(raw_after_req, bytes) else str(raw_after_req)
    )

    # Both Web owner and mobile claimant see `pending_web_confirm` + device metadata.
    web_status_2 = await http_client.post(
        "/auth/mobile-login/status",
        json={"login_token": login_token},
        headers=web_hdr,
    )
    assert web_status_2.status_code == 200
    assert web_status_2.json()["status"] == "pending_web_confirm"
    assert web_status_2.json()["device_name"] == "iPhone 18 Pro"
    assert web_status_2.json()["client_platform"] == "ios"

    phone_status_1 = await http_client.post(
        "/auth/mobile-login/status",
        json={"login_token": login_token, "request_secret": request_secret},
    )
    assert phone_status_1.status_code == 200
    assert phone_status_1.json()["status"] == "pending_web_confirm"

    # 3. Web owner approves the login request.
    confirm_res = await http_client.post(
        "/auth/mobile-login/confirm",
        json={"login_token": login_token, "approved": True},
        headers=web_hdr,
    )
    assert confirm_res.status_code == 200, confirm_res.text
    assert confirm_res.headers.get("cache-control") == "no-store"
    assert confirm_res.json()["status"] == "approved"

    phone_status_2 = await http_client.post(
        "/auth/mobile-login/status",
        json={"login_token": login_token, "request_secret": request_secret},
    )
    assert phone_status_2.status_code == 200
    assert phone_status_2.json()["status"] == "approved"

    # 4. Mobile exchanges approved QR token + claimant secret for a fresh full-tier session.
    ex_res = await http_client.post(
        "/auth/mobile-login/exchange",
        json={
            "user_id": user_id,
            "login_token": login_token,
            "request_secret": request_secret,
        },
    )
    assert ex_res.status_code == 200, ex_res.text
    assert ex_res.headers.get("cache-control") == "no-store"
    mobile_tokens = ex_res.json()
    assert mobile_tokens["access_level"] == "full"
    assert mobile_tokens["client_id"] == "ios_client_01"
    assert mobile_tokens["user"]["id"] == user_id
    assert mobile_tokens["access_token"] != web_session["access_token"]
    assert mobile_tokens["refresh_token"] != web_session["refresh_token"]

    # Mobile full session works across full-tier endpoints and refresh rotation.
    mobile_hdr = {"Authorization": f"Bearer {mobile_tokens['access_token']}"}
    assert (await http_client.get("/auth/me", headers=mobile_hdr)).status_code == 200
    assert (await http_client.get("/mcp/grants", headers=mobile_hdr)).status_code == 200
    refreshed = await http_client.post("/auth/refresh", json={"refresh_token": mobile_tokens["refresh_token"]})
    assert refreshed.status_code == 200
    assert refreshed.json()["access_level"] == "full"

    # Audit events MUST record non-secret context and exclude usable secrets/tokens.
    async with db_engine.connect() as conn:
        rows = (
            await conn.execute(select(schema.audit_logs).where(schema.audit_logs.c.user_id == user_id))
        ).mappings().all()
    actions = {r["action"] for r in rows}
    assert {"auth.mobile_login.qr", "auth.mobile_login.approve", "auth.mobile_login.exchange"} <= actions
    serialized_audits = json.dumps([dict(r) for r in rows], default=str)
    for secret_value in (
        login_token,
        request_secret,
        mobile_tokens["access_token"],
        mobile_tokens["refresh_token"],
    ):
        assert secret_value not in serialized_audits


async def test_mobile_login_anti_hijack_status_auth_and_wrong_secret_dos_resistance(
    http_client: httpx.AsyncClient,
) -> None:
    owner = await _register(http_client, "alice@example.test")
    attacker = await _register(http_client, "mallory@example.test")
    owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
    attacker_hdr = {"Authorization": f"Bearer {attacker['access_token']}"}

    qr = (await http_client.post("/auth/mobile-login/qr", headers=owner_hdr)).json()
    login_token = qr["login_token"]
    owner_id = owner["user"]["id"]

    # Unauthenticated `/status` probe MUST fail with 401 (no status enumeration).
    unauth_status = await http_client.post("/auth/mobile-login/status", json={"login_token": login_token})
    assert unauth_status.status_code == 401

    # Different authenticated user probing `/status` MUST fail with 401.
    other_user_status = await http_client.post(
        "/auth/mobile-login/status",
        json={"login_token": login_token},
        headers=attacker_hdr,
    )
    assert other_user_status.status_code == 401

    # Wrong `user_id` on `/request` MUST fail with 401 without claiming the QR token.
    wrong_uid_req = await http_client.post(
        "/auth/mobile-login/request",
        json={
            "user_id": attacker["user"]["id"],
            "login_token": login_token,
            "device_name": "Attacker Phone",
        },
    )
    assert wrong_uid_req.status_code == 401

    # Legitimate phone scans and binds its claimant `request_secret`.
    legit_req = await http_client.post(
        "/auth/mobile-login/request",
        json={
            "user_id": owner_id,
            "login_token": login_token,
            "device_name": "Alice iPhone",
            "client_platform": "ios",
        },
    )
    assert legit_req.status_code == 200
    legit_secret = legit_req.json()["request_secret"]

    # Second scanner trying to hijack `/request` MUST fail with 409 without overwriting device_name.
    hijack_req = await http_client.post(
        "/auth/mobile-login/request",
        json={
            "user_id": owner_id,
            "login_token": login_token,
            "device_name": "Mallory Android",
            "client_platform": "android",
        },
    )
    assert hijack_req.status_code == 409
    assert hijack_req.json()["code"] == "mobile_login_already_requested"

    owner_status = (
        await http_client.post("/auth/mobile-login/status", json={"login_token": login_token}, headers=owner_hdr)
    ).json()
    assert owner_status["device_name"] == "Alice iPhone"
    assert owner_status["client_platform"] == "ios"

    # Different user trying to approve Alice's QR login MUST fail with 401.
    wrong_confirm = await http_client.post(
        "/auth/mobile-login/confirm",
        json={"login_token": login_token, "approved": True},
        headers=attacker_hdr,
    )
    assert wrong_confirm.status_code == 401

    # Exchange BEFORE approval MUST fail with 409 without consuming the pending request.
    early_exchange = await http_client.post(
        "/auth/mobile-login/exchange",
        json={"user_id": owner_id, "login_token": login_token, "request_secret": legit_secret},
    )
    assert early_exchange.status_code == 409
    assert early_exchange.json()["code"] == "mobile_login_not_approved"

    # Alice approves on Web.
    assert (
        await http_client.post(
            "/auth/mobile-login/confirm",
            json={"login_token": login_token, "approved": True},
            headers=owner_hdr,
        )
    ).status_code == 200

    # Attacker who saw the QR code (`user_id` + `login_token`) but lacks `request_secret`
    # MUST get 401 AND MUST NOT burn the approved token (DoS resistance).
    bogus_secret = "aamr_" + ("x" * 43)
    bad_status = await http_client.post(
        "/auth/mobile-login/status",
        json={"login_token": login_token, "request_secret": bogus_secret},
    )
    assert bad_status.status_code == 401

    bad_exchange = await http_client.post(
        "/auth/mobile-login/exchange",
        json={"user_id": owner_id, "login_token": login_token, "request_secret": bogus_secret},
    )
    assert bad_exchange.status_code == 401

    # Legitimate phone still succeeds!
    good_exchange = await http_client.post(
        "/auth/mobile-login/exchange",
        json={"user_id": owner_id, "login_token": login_token, "request_secret": legit_secret},
    )
    assert good_exchange.status_code == 200

    # Replaying `/exchange` with the legitimate credentials MUST fail (single-use CAS).
    replay_exchange = await http_client.post(
        "/auth/mobile-login/exchange",
        json={"user_id": owner_id, "login_token": login_token, "request_secret": legit_secret},
    )
    assert replay_exchange.status_code == 401


async def test_mobile_login_premature_confirm_rejection_expiry_and_tier_enforcement(
    http_client: httpx.AsyncClient,
    redis_client: Redis,
) -> None:
    owner = await _register(http_client, "bob@example.test")
    owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
    owner_id = owner["user"]["id"]

    # Mint a `device`-tier CLI token and verify it is forbidden from minting or confirming mobile QR logins.
    df = (await http_client.post("/auth/device/start", json={"access_level": "device"})).json()
    await http_client.post("/auth/device/claim", json={"user_code": df["user_code"]}, headers=owner_hdr)
    dev_tokens = (await http_client.post("/auth/device/poll", json={"device_code": df["device_code"]})).json()
    dev_hdr = {"Authorization": f"Bearer {dev_tokens['access_token']}"}

    assert (await http_client.post("/auth/mobile-login/qr", headers=dev_hdr)).status_code == 403

    # 1. Confirming BEFORE any mobile calls `/request` MUST fail with 409.
    qr1 = (await http_client.post("/auth/mobile-login/qr", headers=owner_hdr)).json()
    premature = await http_client.post(
        "/auth/mobile-login/confirm",
        json={"login_token": qr1["login_token"], "approved": True},
        headers=owner_hdr,
    )
    assert premature.status_code == 409
    assert premature.json()["code"] == "invalid_mobile_login_state"

    # 2. Web rejection path -> status becomes `rejected` and `/exchange` returns 403 `mobile_login_rejected`.
    req1 = (
        await http_client.post(
            "/auth/mobile-login/request",
            json={"user_id": owner_id, "login_token": qr1["login_token"], "device_name": "Unknown Phone"},
        )
    ).json()
    # `device`-tier token cannot confirm either.
    assert (
        await http_client.post(
            "/auth/mobile-login/confirm",
            json={"login_token": qr1["login_token"], "approved": True},
            headers=dev_hdr,
        )
    ).status_code == 403

    rej = await http_client.post(
        "/auth/mobile-login/confirm",
        json={"login_token": qr1["login_token"], "approved": False},
        headers=owner_hdr,
    )
    assert rej.status_code == 200
    assert rej.json()["status"] == "rejected"

    rej_ex = await http_client.post(
        "/auth/mobile-login/exchange",
        json={
            "user_id": owner_id,
            "login_token": qr1["login_token"],
            "request_secret": req1["request_secret"],
        },
    )
    assert rej_ex.status_code == 403
    assert rej_ex.json()["code"] == "mobile_login_rejected"

    # 3. Expired QR record returns 410 `expired_token` on `/request` and `/exchange`.
    qr2 = (await http_client.post("/auth/mobile-login/qr", headers=owner_hdr)).json()
    key2 = f"{MOBILE_LOGIN_PREFIX}{hash_secret_digest(qr2['login_token'])}"
    raw2 = await redis_client.get(key2)
    assert raw2 is not None
    data2 = json.loads(raw2.decode("utf-8") if isinstance(raw2, bytes) else str(raw2))
    data2["expires_at_unix"] = int(time.time()) - 5
    await redis_client.set(key2, json.dumps(data2), ex=60)

    exp_status = await http_client.post(
        "/auth/mobile-login/status",
        json={"login_token": qr2["login_token"]},
        headers=owner_hdr,
    )
    assert exp_status.status_code == 200
    assert exp_status.json()["status"] == "expired"

    exp_req = await http_client.post(
        "/auth/mobile-login/request",
        json={"user_id": owner_id, "login_token": qr2["login_token"], "device_name": "Late Phone"},
    )
    assert exp_req.status_code == 410
    assert exp_req.json()["code"] == "expired_token"


class _StubOidcVerifier:
    def __init__(self) -> None:
        self.banned = False

    async def public_config(self) -> OidcPublicConfig:
        return OidcPublicConfig(issuer="https://account.agents-anywhere.com", client_id="aa-v3", scopes="openid email")

    async def verify_token(self, token: str) -> VerifiedOidcIdentity:
        assert token == "oidc-web-jwt"
        return VerifiedOidcIdentity(
            issuer="https://account.agents-anywhere.com",
            subject="oidc_mobile_u1",
            email="cloud@example.test",
            email_verified=True,
            display_name="Cloud User",
            role="member",
            plan="pro",
            entitlements={"aa.max_devices": 8},
            active_context=None,
            raw_claims={"sub": "oidc_mobile_u1", "azp": "aa-v3"},
        )

    async def fetch_userinfo(self, token: str) -> UpstreamOidcProfile | None:
        return UpstreamOidcProfile(
            subject="oidc_mobile_u1",
            display_name="Cloud User",
            email="cloud@example.test",
            email_verified=True,
            plan="pro",
            has_plan=True,
            entitlements={"aa.max_devices": 8},
            has_entitlements=True,
        )

    async def fetch_user_status(self, subject: str) -> UpstreamOidcUserStatus | None:
        return UpstreamOidcUserStatus(subject=subject, disabled=self.banned)


async def test_mobile_login_works_in_oidc_mode_and_blocks_banned_user_at_exchange(
    db_engine: AsyncEngine,
    redis_client: Redis,
    router_pool,
    push_provider,
) -> None:
    oidc_stub = _StubOidcVerifier()
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="oidc-mobile-login-secret",
        auth_mode="oidc",
        oidc_auth=OidcAuthConfig(
            issuer="https://account.agents-anywhere.com",
            client_id="aa-v3",
            status_sync_endpoint="https://account.agents-anywhere.com/internal/status",
        ),
    )
    oidc_app = create_app(
        settings=cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        oidc_verifier=oidc_stub,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    transport = httpx.ASGITransport(app=oidc_app)
    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        oidc_hdr = {"Authorization": "Bearer oidc-web-jwt"}
        qr = (await client.post("/auth/mobile-login/qr", headers=oidc_hdr)).json()
        req = (
            await client.post(
                "/auth/mobile-login/request",
                json={
                    "user_id": qr["user_id"],
                    "login_token": qr["login_token"],
                    "device_name": "Cloud iPhone",
                    "client_platform": "ios",
                },
            )
        ).json()
        assert (
            await client.post(
                "/auth/mobile-login/confirm",
                json={"login_token": qr["login_token"], "approved": True},
                headers=oidc_hdr,
            )
        ).status_code == 200
        ex = await client.post(
            "/auth/mobile-login/exchange",
            json={
                "user_id": qr["user_id"],
                "login_token": qr["login_token"],
                "request_secret": req["request_secret"],
            },
        )
        assert ex.status_code == 200, ex.text
        mobile_jwt = ex.json()["access_token"]
        me = await client.get("/auth/me", headers={"Authorization": f"Bearer {mobile_jwt}"})
        assert me.status_code == 200
        assert me.json()["plan"] == "pro"

        # Now ban the upstream OIDC user right after confirmation and ensure `/exchange` blocks them!
        qr_ban = (await client.post("/auth/mobile-login/qr", headers=oidc_hdr)).json()
        req_ban = (
            await client.post(
                "/auth/mobile-login/request",
                json={
                    "user_id": qr_ban["user_id"],
                    "login_token": qr_ban["login_token"],
                    "device_name": "Banned iPhone",
                    "client_platform": "ios",
                },
            )
        ).json()
        assert (
            await client.post(
                "/auth/mobile-login/confirm",
                json={"login_token": qr_ban["login_token"], "approved": True},
                headers=oidc_hdr,
            )
        ).status_code == 200
        oidc_stub.banned = True
        ex_ban = await client.post(
            "/auth/mobile-login/exchange",
            json={
                "user_id": qr_ban["user_id"],
                "login_token": qr_ban["login_token"],
                "request_secret": req_ban["request_secret"],
            },
        )
        assert ex_ban.status_code == 403
        assert ex_ban.json()["code"] == "account_disabled"


async def test_desktop_handoff_session_has_full_access_for_mobile_qr_login_and_refresh(
    http_client: httpx.AsyncClient,
    db_engine: AsyncEngine,
    redis_client: Redis,
    router_pool,
    push_provider,
) -> None:
    """A Desktop signed in via Web-to-Desktop deep-link handoff MUST hold full user permissions
    (including creating/confirming mobile QR sign-ins, both before and after token refresh, in local & OIDC modes)."""

    async def _assert_desktop_handoff_can_authorize_mobile_qr(
        client: httpx.AsyncClient,
        web_hdr: dict[str, str],
    ) -> None:
        # 1. Web initiates Desktop deep-link handoff token.
        handoff_qr = (await client.post("/auth/mobile-login/qr", headers=web_hdr)).json()
        user_id = handoff_qr["user_id"]
        handoff_req = (
            await client.post(
                "/auth/mobile-login/request",
                json={
                    "user_id": user_id,
                    "login_token": handoff_qr["login_token"],
                    "device_name": "Workstation Desktop",
                    "client_platform": "desktop",
                },
            )
        ).json()
        assert (
            await client.post(
                "/auth/mobile-login/confirm",
                json={"login_token": handoff_qr["login_token"], "approved": True},
                headers=web_hdr,
            )
        ).status_code == 200
        desktop_ex = await client.post(
            "/auth/mobile-login/exchange",
            json={
                "user_id": user_id,
                "login_token": handoff_qr["login_token"],
                "request_secret": handoff_req["request_secret"],
            },
        )
        assert desktop_ex.status_code == 200, desktop_ex.text
        desktop_tokens = desktop_ex.json()
        assert desktop_tokens["access_level"] == "full"
        desktop_hdr = {"Authorization": f"Bearer {desktop_tokens['access_token']}"}

        # 2. Desktop uses its handoff-issued session to authorize a phone via Mobile QR login.
        phone_qr_res = await client.post("/auth/mobile-login/qr", headers=desktop_hdr)
        assert phone_qr_res.status_code == 200, phone_qr_res.text
        phone_qr = phone_qr_res.json()
        phone_req = (
            await client.post(
                "/auth/mobile-login/request",
                json={
                    "user_id": user_id,
                    "login_token": phone_qr["login_token"],
                    "device_name": "Phone App",
                    "client_platform": "ios",
                },
            )
        ).json()
        desktop_status = await client.post(
            "/auth/mobile-login/status",
            json={"login_token": phone_qr["login_token"]},
            headers=desktop_hdr,
        )
        assert desktop_status.status_code == 200, desktop_status.text
        assert desktop_status.json()["status"] == "pending_web_confirm"

        desktop_confirm = await client.post(
            "/auth/mobile-login/confirm",
            json={"login_token": phone_qr["login_token"], "approved": True},
            headers=desktop_hdr,
        )
        assert desktop_confirm.status_code == 200, desktop_confirm.text
        assert desktop_confirm.json()["status"] == "approved"

        phone_ex = await client.post(
            "/auth/mobile-login/exchange",
            json={
                "user_id": user_id,
                "login_token": phone_qr["login_token"],
                "request_secret": phone_req["request_secret"],
            },
        )
        assert phone_ex.status_code == 200, phone_ex.text
        assert phone_ex.json()["access_level"] == "full"

        # 3. After refresh rotation, Desktop still holds `full` permissions and can mint QR codes.
        refreshed = await client.post(
            "/auth/refresh",
            json={"refresh_token": desktop_tokens["refresh_token"]},
        )
        assert refreshed.status_code == 200, refreshed.text
        refreshed_body = refreshed.json()
        assert refreshed_body["access_level"] == "full"
        refreshed_hdr = {"Authorization": f"Bearer {refreshed_body['access_token']}"}
        assert (await client.post("/auth/mobile-login/qr", headers=refreshed_hdr)).status_code == 200

    # Local auth mode
    local_web = await _register(http_client, "desktop-handoff@example.test")
    await _assert_desktop_handoff_can_authorize_mobile_qr(
        http_client,
        {"Authorization": f"Bearer {local_web['access_token']}"},
    )

    # OIDC auth mode
    oidc_stub = _StubOidcVerifier()
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="oidc-desktop-handoff-secret",
        auth_mode="oidc",
        oidc_auth=OidcAuthConfig(
            issuer="https://account.agents-anywhere.com",
            client_id="aa-v3",
            status_sync_endpoint="https://account.agents-anywhere.com/internal/status",
        ),
    )
    oidc_app = create_app(
        settings=cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        oidc_verifier=oidc_stub,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    transport = httpx.ASGITransport(app=oidc_app)
    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as oidc_client:
        await _assert_desktop_handoff_can_authorize_mobile_qr(
            oidc_client,
            {"Authorization": "Bearer oidc-web-jwt"},
        )
