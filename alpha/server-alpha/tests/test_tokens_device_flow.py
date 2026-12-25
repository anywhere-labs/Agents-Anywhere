from __future__ import annotations

import asyncio
from dataclasses import replace
from urllib.parse import parse_qs

import httpx
import pytest
from sqlalchemy import update

from aa_control.app import create_app
from aa_control.core.config import ControlSettings, TokensAnywhereConfig
from aa_control.infra.db import schema
from aa_control.infra.redis_store import TOKENS_ACCESS_CACHE_PREFIX
from aa_control.infra.tokens_client import (
    DEVICE_CODE_GRANT_TYPE,
    HttpTokensAnywhereClient,
    TokensBalanceResult,
    TokensDevicePollResult,
    TokensDeviceStartResult,
    TokensManagedKeyResult,
    TokensRefreshResult,
)


def test_http_tokens_client_device_flow_and_secret_isolation() -> None:
    async def run() -> None:
        seen_forms: list[tuple[str, dict[str, list[str]]]] = []
        poll_step = {"count": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            if path == "/api/v1/oauth/device":
                form = parse_qs(request.content.decode("utf-8"))
                seen_forms.append(("device", form))
                assert form == {"client_id": ["aa-desktop"], "scope": ["user"]}
                return httpx.Response(
                    200,
                    json={
                        "device_code": "dc_live_1234567890",
                        "user_code": "ABCD-EFGH",
                        "verification_uri": "https://tokens-anywhere.cn/oauth/device/",
                        "verification_uri_complete": "https://tokens-anywhere.cn/oauth/device/?user_code=ABCD-EFGH",
                        "expires_in": 600,
                        "interval": 3,
                    },
                )
            if path == "/api/v1/oauth/token":
                form = parse_qs(request.content.decode("utf-8"))
                seen_forms.append(("token", form))
                grant_type = form.get("grant_type", [""])[0]
                if grant_type == DEVICE_CODE_GRANT_TYPE:
                    poll_step["count"] += 1
                    assert form["client_id"] == ["aa-desktop"]
                    assert "client_secret" not in form
                    if poll_step["count"] == 1:
                        return httpx.Response(400, json={"error": "authorization_pending"})
                    if poll_step["count"] == 2:
                        return httpx.Response(400, json={"error": "slow_down"})
                    if poll_step["count"] == 3:
                        return httpx.Response(400, json={"error": "access_denied"})
                    if poll_step["count"] == 4:
                        return httpx.Response(400, json={"error": "expired_token"})
                    return httpx.Response(
                        200,
                        json={
                            "access_token": "ta_at_dev_1",
                            "refresh_token": "ta_rt_dev_1",
                            "expires_in": 3600,
                        },
                    )
                if grant_type == "refresh_token":
                    return httpx.Response(
                        200,
                        json={
                            "access_token": "ta_at_ref_1",
                            "refresh_token": "ta_rt_ref_1",
                        },
                    )
            if path == "/api/v1/keys/managed":
                assert request.headers["Authorization"] == "Bearer ta_at_dev_1"
                return httpx.Response(201, json={"secret": "sk-ta-managed-1234567890"})
            if path == "/api/v1/oauth/revoke":
                form = parse_qs(request.content.decode("utf-8"))
                seen_forms.append(("revoke", form))
                return httpx.Response(200, json={})
            return httpx.Response(404)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            client = HttpTokensAnywhereClient(
                TokensAnywhereConfig(
                    base_url="https://tokens-anywhere.com",
                    allowed_urls=("https://tokens-anywhere.com", "https://tokens-anywhere.cn"),
                    client_id="aa-web",
                    device_client_id="aa-desktop",
                    client_secret="super-secret-web-only",
                ),
                http_client=http,
            )

            started = await client.start_device_authorization(base_url="https://tokens-anywhere.cn")
            assert started.status == "ok"
            assert started.device_code == "dc_live_1234567890"
            assert started.user_code == "ABCD-EFGH"
            assert started.verification_uri_complete == "https://tokens-anywhere.cn/oauth/device/?user_code=ABCD-EFGH"

            assert (
                await client.poll_device_token(device_code="dc_live_1234567890", base_url="https://tokens-anywhere.cn")
            ).status == "pending"
            assert (
                await client.poll_device_token(device_code="dc_live_1234567890", base_url="https://tokens-anywhere.cn")
            ).status == "slow_down"
            assert (
                await client.poll_device_token(device_code="dc_live_1234567890", base_url="https://tokens-anywhere.cn")
            ).status == "denied"
            assert (
                await client.poll_device_token(device_code="dc_live_1234567890", base_url="https://tokens-anywhere.cn")
            ).status == "expired"

            approved = await client.poll_device_token(
                device_code="dc_live_1234567890",
                base_url="https://tokens-anywhere.cn",
            )
            assert approved.status == "approved"
            assert approved.access_token == "ta_at_dev_1"
            assert approved.refresh_token == "ta_rt_dev_1"

            key = await client.create_managed_key(
                access_token="ta_at_dev_1",
                app="aa-desktop",
                base_url="https://tokens-anywhere.cn",
            )
            assert key.status == "ok"
            assert key.secret == "sk-ta-managed-1234567890"

            # Refresh for aa-desktop MUST NOT leak confidential aa-web client_secret.
            ref_dev = await client.refresh_token(
                refresh_token="ta_rt_dev_1",
                base_url="https://tokens-anywhere.cn",
                client_id="aa-desktop",
            )
            assert ref_dev.status == "refreshed"
            assert seen_forms[-1][1]["client_id"] == ["aa-desktop"]
            assert "client_secret" not in seen_forms[-1][1]

            # Refresh for aa-web MUST continue attaching client_secret.
            ref_web = await client.refresh_token(
                refresh_token="ta_rt_web_1",
                base_url="https://tokens-anywhere.cn",
                client_id="aa-web",
            )
            assert ref_web.status == "refreshed"
            assert seen_forms[-1][1]["client_id"] == ["aa-web"]
            assert seen_forms[-1][1]["client_secret"] == ["super-secret-web-only"]

            # Revoke for aa-desktop sends client_id=aa-desktop without web secret.
            assert await client.revoke_token(
                token="ta_rt_dev_1",
                base_url="https://tokens-anywhere.cn",
                client_id="aa-desktop",
            )
            assert seen_forms[-1] == (
                "revoke",
                {"client_id": ["aa-desktop"], "token": ["ta_rt_dev_1"]},
            )

    asyncio.run(run())


class _DeviceFlowStubTokensClient:
    def __init__(self) -> None:
        self.start_calls: list[tuple[str | None, str | None]] = []
        self.poll_calls: list[tuple[str, str | None, str | None]] = []
        self.managed_key_calls: list[tuple[str, str, str | None]] = []
        self.refresh_calls: list[tuple[str | None, str | None]] = []
        self.revoke_calls: list[tuple[str, str | None, str | None]] = []
        self.balance_calls: list[tuple[str, str | None]] = []
        self.poll_queue: list[TokensDevicePollResult] = []
        self.managed_key_result = TokensManagedKeyResult(status="ok", secret="sk-mobile-device-1234567890")

    async def start_device_authorization(
        self, *, base_url: str | None = None, client_id: str | None = None
    ) -> TokensDeviceStartResult:
        self.start_calls.append((base_url, client_id))
        target = (base_url or "https://tokens-anywhere.com").rstrip("/")
        return TokensDeviceStartResult(
            status="ok",
            device_code="dc_server_stub_0001",
            user_code="WXYZ-1234",
            verification_uri=f"{target}/oauth/device/",
            verification_uri_complete=f"{target}/oauth/device/?user_code=WXYZ-1234",
            expires_in=600,
            interval=3,
        )

    async def poll_device_token(
        self, *, device_code: str, base_url: str | None = None, client_id: str | None = None
    ) -> TokensDevicePollResult:
        self.poll_calls.append((device_code, base_url, client_id))
        if self.poll_queue:
            return self.poll_queue.pop(0)
        return TokensDevicePollResult(status="pending")

    async def create_managed_key(
        self, *, access_token: str, app: str, base_url: str | None = None
    ) -> TokensManagedKeyResult:
        self.managed_key_calls.append((access_token, app, base_url))
        return self.managed_key_result

    async def refresh_token(
        self, *, refresh_token: str, base_url: str | None = None, client_id: str | None = None
    ) -> TokensRefreshResult:
        del refresh_token
        self.refresh_calls.append((base_url, client_id))
        return TokensRefreshResult(
            status="refreshed",
            refresh_token="ta_rt_rotated_1",
            access_token="ta_at_rotated_1",
        )

    async def get_balance(
        self, *, access_token: str, base_url: str | None = None
    ) -> TokensBalanceResult:
        self.balance_calls.append((access_token, base_url))
        return TokensBalanceResult(
            status="ok",
            balance="12.500000",
            held="0.000000",
            available="12.500000",
            bonus="1.000000",
        )

    async def revoke_token(
        self, *, token: str, base_url: str | None = None, client_id: str | None = None
    ) -> bool:
        self.revoke_calls.append((token, base_url, client_id))
        return True

    async def close(self) -> None:
        return None


@pytest.mark.asyncio
async def test_tokens_device_flow_api_e2e_client_id_refresh_and_revoke(
    settings: ControlSettings,
    db_engine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    stub = _DeviceFlowStubTokensClient()
    cfg = replace(
        settings,
        assistant=replace(
            settings.assistant,
            tokens=TokensAnywhereConfig(
                base_url="https://tokens-anywhere.com",
                allowed_urls=("https://tokens-anywhere.com", "https://tokens-anywhere.cn"),
                client_id="aa-web",
                device_client_id="aa-desktop",
            ),
        ),
    )
    app = create_app(
        settings=cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        tokens_client=stub,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # Unauthenticated calls are rejected.
        unauth = await client.post("/assistant/tokens/device/start", json={})
        assert unauth.status_code == 401

        reg = (
            await client.post(
                "/auth/register",
                json={"email": "mobile-dev@example.com", "password": "password-1234", "display_name": "Mobile"},
            )
        ).json()
        user_id = reg["user"]["id"]
        hdr = {"Authorization": f"Bearer {reg['access_token']}"}

        # SSRF guard rejects unlisted tokens_url on both start and poll.
        bad_start = await client.post(
            "/assistant/tokens/device/start",
            json={"tokens_url": "https://evil.example.com"},
            headers=hdr,
        )
        assert bad_start.status_code == 422

        bad_poll = await client.post(
            "/assistant/tokens/device/poll",
            json={"tokens_url": "https://evil.example.com", "device_code": "dc_server_stub_0001"},
            headers=hdr,
        )
        assert bad_poll.status_code == 422

        # Start device flow against allowlisted .cn site (with forward-compat unknown field ignored).
        started = await client.post(
            "/assistant/tokens/device/start",
            json={"tokens_url": "https://tokens-anywhere.cn/", "future_opt": True},
            headers=hdr,
        )
        assert started.status_code == 200
        assert started.headers.get("cache-control") == "no-store"
        start_body = started.json()
        assert start_body["tokens_url"] == "https://tokens-anywhere.cn"
        assert start_body["client_id"] == "aa-desktop"
        assert start_body["user_code"] == "WXYZ-1234"
        assert start_body["device_code"] == "dc_server_stub_0001"
        assert stub.start_calls == [("https://tokens-anywhere.cn", "aa-desktop")]

        # Poll pending -> slow_down -> denied -> expired -> approved.
        stub.poll_queue = [
            TokensDevicePollResult(status="pending"),
            TokensDevicePollResult(status="slow_down"),
            TokensDevicePollResult(status="denied"),
            TokensDevicePollResult(status="expired"),
            TokensDevicePollResult(
                status="approved",
                access_token="ta_at_mobile_live",
                refresh_token="ta_rt_mobile_live",
                expires_in=3600,
            ),
        ]

        p1 = await client.post(
            "/assistant/tokens/device/poll",
            json={"tokens_url": "https://tokens-anywhere.cn", "device_code": "dc_server_stub_0001", "interval": 3},
            headers=hdr,
        )
        assert p1.status_code == 200
        assert p1.json() == {"status": "pending", "interval": 3, "tokens": None}

        p2 = await client.post(
            "/assistant/tokens/device/poll",
            json={"tokens_url": "https://tokens-anywhere.cn", "device_code": "dc_server_stub_0001", "interval": 3},
            headers=hdr,
        )
        assert p2.status_code == 200
        assert p2.json() == {"status": "pending", "interval": 8, "tokens": None}

        p_denied = await client.post(
            "/assistant/tokens/device/poll",
            json={"tokens_url": "https://tokens-anywhere.cn", "device_code": "dc_server_stub_0001", "interval": 8},
            headers=hdr,
        )
        assert p_denied.status_code == 200
        assert p_denied.json() == {"status": "denied", "interval": None, "tokens": None}

        p_expired = await client.post(
            "/assistant/tokens/device/poll",
            json={"tokens_url": "https://tokens-anywhere.cn", "device_code": "dc_server_stub_0001", "interval": 8},
            headers=hdr,
        )
        assert p_expired.status_code == 200
        assert p_expired.json() == {"status": "expired", "interval": None, "tokens": None}

        p3 = await client.post(
            "/assistant/tokens/device/poll",
            json={"tokens_url": "https://tokens-anywhere.cn", "device_code": "dc_server_stub_0001", "interval": 8},
            headers=hdr,
        )
        assert p3.status_code == 200
        p3_body = p3.json()
        assert p3_body["status"] == "approved"
        assert p3_body["tokens"]["connected"] is True
        assert p3_body["tokens"]["key"] == "sk-mobile-device-1234567890"
        assert p3_body["tokens"]["tokens_url"] == "https://tokens-anywhere.cn"
        assert p3_body["tokens"]["kept"] is False
        assert stub.managed_key_calls == [("ta_at_mobile_live", "aa-desktop", "https://tokens-anywhere.cn")]

        # Access token was cached in Redis immediately: first balance call does NOT need a refresh!
        bal1 = await client.get("/assistant/tokens/balance", headers=hdr)
        assert bal1.status_code == 200
        assert bal1.json()["available"] == "12.500000"
        assert stub.refresh_calls == []
        assert stub.balance_calls == [("ta_at_mobile_live", "https://tokens-anywhere.cn")]

        # Evict cached access token: next balance call refreshes using persisted client_id="aa-desktop"!
        await redis_client.delete(f"{TOKENS_ACCESS_CACHE_PREFIX}{user_id}")
        bal2 = await client.get("/assistant/tokens/balance", headers=hdr)
        assert bal2.status_code == 200
        assert stub.refresh_calls == [("https://tokens-anywhere.cn", "aa-desktop")]

        # Disconnect revokes using persisted client_id="aa-desktop"!
        deleted = await client.delete("/assistant/tokens", headers=hdr)
        assert deleted.status_code == 200
        assert deleted.json() == {"connected": False, "removed": True}
        assert stub.revoke_calls[-1] == ("ta_rt_rotated_1", "https://tokens-anywhere.cn", "aa-desktop")


@pytest.mark.asyncio
async def test_tokens_device_flow_race_kept_and_key_limit_revoke_and_legacy_row_compat(
    settings: ControlSettings,
    db_engine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    stub = _DeviceFlowStubTokensClient()
    cfg = replace(
        settings,
        assistant=replace(
            settings.assistant,
            tokens=TokensAnywhereConfig(
                base_url="https://tokens-anywhere.com",
                allowed_urls=("https://tokens-anywhere.com", "https://tokens-anywhere.cn"),
                client_id="aa-web",
                device_client_id="aa-desktop",
            ),
        ),
    )
    app = create_app(
        settings=cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        tokens_client=stub,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        reg = (
            await client.post(
                "/auth/register",
                json={"email": "race@example.com", "password": "password-1234", "display_name": "Race"},
            )
        ).json()
        user_id = reg["user"]["id"]
        hdr = {"Authorization": f"Bearer {reg['access_token']}"}

        # 1. Key limit error (409) revokes newly issued mobile refresh token cleanly.
        stub.managed_key_result = TokensManagedKeyResult(status="key_limit_reached", error_description="limit 50")
        stub.poll_queue = [
            TokensDevicePollResult(status="approved", access_token="ta_at_fail", refresh_token="ta_rt_fail")
        ]
        limit_resp = await client.post(
            "/assistant/tokens/device/poll",
            json={"tokens_url": "https://tokens-anywhere.com", "device_code": "dc_limit_00001"},
            headers=hdr,
        )
        assert limit_resp.status_code == 409
        assert stub.revoke_calls[-1] == ("ta_rt_fail", "https://tokens-anywhere.com", "aa-desktop")

        # 2. Another browser connected first via Web PKCE (legacy client_id=None compatibility).
        put_res = await client.put(
            "/assistant/tokens",
            json={
                "key": "sk-web-winner-1234567890",
                "refresh": "ta_rt_web_winner",
                "tokens_url": "https://tokens-anywhere.com",
            },
            headers=hdr,
        )
        assert put_res.status_code == 200
        # Simulate pre-v3_16 legacy row with NULL client_id.
        async with db_engine.begin() as conn:
            await conn.execute(
                update(schema.assistant_tokens_connections)
                .where(schema.assistant_tokens_connections.c.user_id == user_id)
                .values(client_id=None)
            )

        # Mobile finishes device flow after Web won: returns kept=True & revokes redundant aa-desktop grant.
        stub.managed_key_result = TokensManagedKeyResult(status="ok", secret="sk-mobile-late-1234567890")
        stub.poll_queue = [
            TokensDevicePollResult(status="approved", access_token="ta_at_late", refresh_token="ta_rt_late")
        ]
        race_resp = await client.post(
            "/assistant/tokens/device/poll",
            json={"tokens_url": "https://tokens-anywhere.com", "device_code": "dc_race_000001"},
            headers=hdr,
        )
        assert race_resp.status_code == 200
        race_body = race_resp.json()
        assert race_body["status"] == "approved"
        assert race_body["tokens"]["kept"] is True
        assert race_body["tokens"]["key"] == "sk-web-winner-1234567890"
        assert stub.revoke_calls[-1] == ("ta_rt_late", "https://tokens-anywhere.com", "aa-desktop")

        # Legacy NULL client_id row still refreshes & revokes using default web client_id ("aa-web").
        bal = await client.get("/assistant/tokens/balance", headers=hdr)
        assert bal.status_code == 200
        assert stub.refresh_calls[-1] == ("https://tokens-anywhere.com", "aa-web")

        deleted = await client.delete("/assistant/tokens", headers=hdr)
        assert deleted.status_code == 200
        assert stub.revoke_calls[-1] == ("ta_rt_rotated_1", "https://tokens-anywhere.com", "aa-web")
