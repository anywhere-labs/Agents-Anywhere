from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from meshcall import DeadlineExceededError, MeshCallError, UnavailableError
from redis.asyncio import Redis
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.app import create_app
from aa_control.core.config import (
    ControlSettings,
    OAuthProviderConfig,
    OidcAuthConfig,
    PreviewConfig,
    RouterEndpoint,
)
from aa_control.core.errors import ConflictError, UnauthenticatedError
from aa_control.core.models import (
    CreatePreviewSlotRequest,
    DeviceAuthStartRequest,
    NormalDeviceSummary,
    PresenceReport,
    UpdateDeviceRequest,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repositories import ControlRepository
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import MeshCallRouterPool
from aa_control.services.auth_service import AuthService
from aa_control.services.preview_service import PreviewCleanupWorker
from tests.conftest import FakeRouterPool


async def _register(client: httpx.AsyncClient, email: str) -> dict[str, Any]:
    resp = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": email.split("@")[0]},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


async def test_refresh_token_concurrent_rotation_is_single_use(http_client: httpx.AsyncClient) -> None:
    reg = await _register(http_client, "cas-refresh@example.test")
    refresh_token = reg["refresh_token"]

    r1, r2 = await asyncio.gather(
        http_client.post("/auth/refresh", json={"refresh_token": refresh_token}),
        http_client.post("/auth/refresh", json={"refresh_token": refresh_token}),
    )
    statuses = sorted([r1.status_code, r2.status_code])
    assert statuses == [200, 401], (r1.status_code, r1.text, r2.status_code, r2.text)

    winner = r1 if r1.status_code == 200 else r2
    next_refresh = winner.json()["refresh_token"]
    r3 = await http_client.post("/auth/refresh", json={"refresh_token": next_refresh})
    assert r3.status_code == 200


async def test_oauth_start_and_callback_require_single_use_matching_state(
    db_engine: AsyncEngine,
    redis_client: Redis,
    router_pool: FakeRouterPool,
) -> None:
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="oauth-state-test-secret",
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
        start_preview_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    redirect_uri = "https://v3.example.test/callback"

    def _idp_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/oauth/token":
            return httpx.Response(200, json={"access_token": "idp-tok"})
        if request.url.path == "/oauth/userinfo":
            return httpx.Response(200, json={"sub": "sub-1", "email": "oauth@example.test", "name": "OAuth User"})
        return httpx.Response(404)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://api.v3.example.test",
    ) as client:
        start_res = await client.get("/auth/oauth/start", params={"redirect_uri": redirect_uri})
        assert start_res.status_code == 200
        state = start_res.json()["state"]
        assert state

        # Missing state -> rejected by schema validation (422)
        missing_state = await client.post(
            "/auth/oauth/callback",
            json={"code": "c1", "redirect_uri": redirect_uri},
        )
        assert missing_state.status_code == 422

        # Wrong state -> 401
        wrong_state = await client.post(
            "/auth/oauth/callback",
            json={"code": "c1", "redirect_uri": redirect_uri, "state": "forged-state"},
        )
        assert wrong_state.status_code == 401

    # Valid state consumed once via service with mock upstream; replay and mismatched redirect fail.
    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(_idp_handler))
    try:
        # Mismatched redirect_uri consumes state and rejects
        with pytest.raises(UnauthenticatedError):
            await app.state.auth_service.oauth_complete_login(
                code="c1",
                redirect_uri="https://evil.example.test/callback",
                state=state,
                require_state=True,
                http_client=mock_http,
            )

        # Fresh state succeeds once
        _, state2 = await app.state.auth_service.start_oauth_login(redirect_uri=redirect_uri)
        tokens = await app.state.auth_service.oauth_complete_login(
            code="c2",
            redirect_uri=redirect_uri,
            state=state2,
            require_state=True,
            http_client=mock_http,
        )
        assert tokens.user.email == "oauth@example.test"

        # Replaying state2 MUST fail
        with pytest.raises(UnauthenticatedError):
            await app.state.auth_service.oauth_complete_login(
                code="c2",
                redirect_uri=redirect_uri,
                state=state2,
                require_state=True,
                http_client=mock_http,
            )
    finally:
        await mock_http.aclose()


async def test_device_flow_cas_prevents_double_claim_and_poll_clobber(
    app: Any,
    http_client: httpx.AsyncClient,
) -> None:
    user_data = await _register(http_client, "df-cas@example.test")
    user_hdr = {"Authorization": f"Bearer {user_data['access_token']}"}
    auth_svc: AuthService = app.state.auth_service
    user_view = await auth_svc.authenticate_access_token(user_data["access_token"])

    started = await auth_svc.start_device_flow(
        req=DeviceAuthStartRequest(access_level="full"),
        origin_fallback="https://v3.example.test",
        rate_key="127.0.0.1",
    )

    # Initial poll while pending succeeds and updates last_poll_at_unix atomically
    p1 = await auth_svc.poll_device_flow(device_code=started.device_code)
    assert p1.status == "pending"

    # Concurrent claim attempts: strictly ONE succeeds, second raises ConflictError(already_claimed)
    results = await asyncio.gather(
        auth_svc.claim_device_flow(user=user_view, raw_user_code=started.user_code),
        auth_svc.claim_device_flow(user=user_view, raw_user_code=started.user_code),
        return_exceptions=True,
    )
    ok_count = sum(1 for r in results if not isinstance(r, BaseException))
    conflict_count = sum(1 for r in results if isinstance(r, ConflictError))
    assert ok_count == 1
    assert conflict_count == 1

    # Poll consumes claimed state atomically once and mints tokens
    p2 = await auth_svc.poll_device_flow(device_code=started.device_code)
    assert p2.status == "approved"
    assert p2.tokens is not None

    # Subsequent poll after consume returns expired
    p3 = await auth_svc.poll_device_flow(device_code=started.device_code)
    assert p3.status == "expired"
    assert user_hdr


async def test_auth_and_tls_ask_and_mcp_endpoints_enforce_rate_limits(
    http_client: httpx.AsyncClient,
) -> None:
    await _register(http_client, "rl@example.test")

    # Login email rate limit (15/min)
    got_429 = False
    for _ in range(18):
        res = await http_client.post(
            "/auth/login",
            json={"email": "rl@example.test", "password": "wrong-password"},
        )
        if res.status_code == 429:
            got_429 = True
            break
    assert got_429, "expected 429 rate limit on repeated login attempts"

    # MCP /oauth/register rate limit (20/min)
    got_mcp_429 = False
    for i in range(23):
        res = await http_client.post(
            "/oauth/register",
            json={"client_name": f"cli-{i}", "redirect_uris": ["http://127.0.0.1:9999/cb"]},
        )
        if res.status_code == 429:
            got_mcp_429 = True
            break
    assert got_mcp_429, "expected 429 rate limit on repeated /oauth/register calls"

    # /internal/previews/tls-ask rate limit (120/min)
    got_tls_429 = False
    for i in range(125):
        res = await http_client.get(f"/internal/previews/tls-ask?domain=p-{i}.aa-preview.test&secret=tls-ask-test-secret")
        if res.status_code == 429:
            got_tls_429 = True
            break
    assert got_tls_429, "expected 429 rate limit on repeated /internal/previews/tls-ask probes"


async def test_device_update_preserves_presence_stream_id_and_graceful_shutdown_skips_offline(
    app: Any,
    http_client: httpx.AsyncClient,
) -> None:
    user = await _register(http_client, "stream-id@example.test")
    user_hdr = {"Authorization": f"Bearer {user['access_token']}"}
    reg_dev = (
        await http_client.post(
            "/devices/register",
            json={"name": "Mac Studio", "platform": "macos", "mode_hint": "normal"},
            headers=user_hdr,
        )
    ).json()["device"]
    device_id = reg_dev["id"]

    # Connector reports presence on stream "stream-new"
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=device_id,
        report=PresenceReport(
            device_id=device_id,
            mode_hint="normal",
            platform="macos",
            connector_version="3.0.0",
            router_ids=["router-1"],
            summary=NormalDeviceSummary(active_sessions=1, pending_approvals=0),
            sent_at=utc_now_iso(),
        ),
        stream_id="stream-new",
    )

    # Renaming device via update_device MUST preserve stream_id="stream-new"
    updated = await app.state.device_service.update_device(
        user_id=user["user"]["id"],
        device_id=device_id,
        req=UpdateDeviceRequest(name="Mac Studio Pro"),
        actor=f"user:{user['user']['id']}",
    )
    assert updated.name == "Mac Studio Pro"
    assert updated.presence == "online"

    snap = await app.state.redis_store.get_presence(device_id)
    assert snap is not None
    assert snap.stream_id == "stream-new"

    # A stale disconnecting stream ("stream-old") MUST NOT mark the device offline
    await app.state.device_service.mark_device_offline(device_id, stream_id="stream-old")
    assert (await app.state.redis_store.get_presence(device_id)) is not None

    # Graceful shutdown flag skips offline broadcast when presence() stream terminates
    async def _one_report() -> Any:
        yield PresenceReport(
            device_id=device_id,
            mode_hint="normal",
            platform="macos",
            connector_version="3.0.0",
            router_ids=["router-1"],
            summary=NormalDeviceSummary(active_sessions=1, pending_approvals=0),
            sent_at=utc_now_iso(),
        )

    app.state.control_rpc.mark_shutting_down()
    ctx = SimpleNamespace(token_principal=f"device:{device_id}")
    ack = await app.state.control_rpc.presence(_one_report(), ctx)
    assert ack.accepted == 1
    # Because shutting_down is True, Redis presence MUST still be alive (letting TTL expire naturally)
    snap_after_shutdown = await app.state.redis_store.get_presence(device_id)
    assert snap_after_shutdown is not None

    # Normal matching stream disconnect marks device offline
    await app.state.device_service.mark_device_offline(device_id, stream_id=snap_after_shutdown.stream_id)
    assert (await app.state.redis_store.get_presence(device_id)) is None


async def test_preview_internal_secret_fails_closed_cleanup_and_disabled_owner(
    db_engine: AsyncEngine,
    redis_client: Redis,
    router_pool: FakeRouterPool,
) -> None:
    # 1. Fail closed when frp_plugin_secret is unset
    cfg_no_secret = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="preview-fail-closed-secret",
        previews=PreviewConfig(
            enabled=True,
            domain="aa-preview.test",
            frp_server_addr="frp.aa-preview.test:7000",
            frp_plugin_secret=None,
            tls_ask_secret="tls-secret-xyz",
        ),
    )
    app_no_secret = create_app(
        settings=cfg_no_secret,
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
        transport=httpx.ASGITransport(app=app_no_secret),
        base_url="https://api.v3.example.test",
    ) as client:
        r_frps = await client.post("/internal/frps/handler", json={"op": "Login", "content": {}})
        assert r_frps.status_code == 403
        assert r_frps.json()["code"] == "plugin_secret_unconfigured"

        r_check = await client.get("/internal/previews/check", headers={"X-Forwarded-Host": "p-1.aa-preview.test"})
        assert r_check.status_code == 403
        assert r_check.json()["code"] == "plugin_secret_unconfigured"

        # tls-ask enforces tls_ask_secret when configured
        r_tls_unauth = await client.get("/internal/previews/tls-ask?domain=p-1.aa-preview.test")
        assert r_tls_unauth.status_code == 403
        r_tls_auth = await client.get("/internal/previews/tls-ask?domain=p-1.aa-preview.test&secret=tls-secret-xyz")
        assert r_tls_auth.status_code == 404

    # 2. PreviewCleanupWorker closes expired active previews & NewProxy rejects disabled owner
    repo = ControlRepository(db_engine)
    user = await repo.create_user(email="prv-owner@example.test", password_hash="x", display_name="Owner", role="member")
    dev = await repo.create_device(
        user_id=user.id,
        name="MacBook",
        platform="macos",
        connector_version="3.0.0",
        mode_hint="normal",
        e2e_public_key_hint=None,
        secret_hash="hash",
    )
    grant_expired = await app_no_secret.state.preview_service.create_slot(
        user_id=user.id,
        device_id=dev.id,
        req=CreatePreviewSlotRequest(local_port=3000, local_host="127.0.0.1", visibility="private", ttl_minutes=5),
    )
    grant_live = await app_no_secret.state.preview_service.create_slot(
        user_id=user.id,
        device_id=dev.id,
        req=CreatePreviewSlotRequest(local_port=3001, local_host="127.0.0.1", visibility="private", ttl_minutes=60),
    )

    # Backdate grant_expired in DB so it is past expires_at
    async with db_engine.begin() as conn:
        await conn.execute(
            update(schema.previews)
            .where(schema.previews.c.id == grant_expired.preview_id)
            .values(expires_at=int(time.time()) - 10)
        )

    worker = PreviewCleanupWorker(
        sweep_fn=app_no_secret.state.preview_service.close_expired_slots,
        interval_seconds=60.0,
        redis_store=app_no_secret.state.redis_store,
    )
    closed_count = await worker.run_once()
    assert closed_count == 1

    expired_row = await repo.get_preview(grant_expired.preview_id)
    live_row = await repo.get_preview(grant_live.preview_id)
    assert expired_row is not None and expired_row.status == "closed"
    assert live_row is not None and live_row.status == "active"

    # Disabling owner rejects NewProxy and gateway access even before preview expires
    await repo.set_user_disabled(user.id, True)
    decision = await app_no_secret.state.preview_service.handle_frps_plugin(
        op="NewProxy",
        content={
            "proxy_type": "http",
            "subdomain": grant_live.subdomain,
            "user": {"metas": {"preview_id": grant_live.preview_id}},
        },
    )
    assert decision["reject"] is True
    assert "disabled" in decision["reject_reason"]

    allowed, _, _ = await app_no_secret.state.preview_service.check_gateway_access(
        host=f"{grant_live.subdomain}.aa-preview.test",
        cookie_value=None,
    )
    assert allowed is False


async def test_router_pool_cluster_token_dedup_and_offline_failover() -> None:
    # 1. Three endpoints sharing public_url (same cluster) -> issue ONE token, failing over if first fails
    eps_same_cluster = (
        RouterEndpoint(id="r1", url="ws://r1:8765", public_url="wss://aa.test/mesh", username="c", password="p"),
        RouterEndpoint(id="r2", url="ws://r2:8765", public_url="wss://aa.test/mesh", username="c", password="p"),
        RouterEndpoint(id="r3", url="ws://r3:8765", public_url="wss://aa.test/mesh", username="c", password="p"),
    )
    pool = MeshCallRouterPool(eps_same_cluster)
    issued_calls: list[str] = []

    class _FakeAuth:
        def __init__(self, rid: str, fail: bool = False) -> None:
            self._rid = rid
            self._fail = fail

        async def issue_token(self, **kwargs: Any) -> Any:
            issued_calls.append(self._rid)
            if self._fail:
                raise UnavailableError("router restarting")
            return SimpleNamespace(
                token=f"tok-{self._rid}",
                token_id=f"tid-{self._rid}",
                expires_at_unix_ms=int((time.time() + 3600) * 1000),
            )

    pool._meshes = {
        "r1": SimpleNamespace(auth=_FakeAuth("r1", fail=True)),  # type: ignore[dict-item]
        "r2": SimpleNamespace(auth=_FakeAuth("r2", fail=False)),  # type: ignore[dict-item]
        "r3": SimpleNamespace(auth=_FakeAuth("r3", fail=False)),  # type: ignore[dict-item]
    }
    tokens = await pool.issue_client_tokens(principal="user:u1/client:c1", ttl_seconds=3600)
    assert len(tokens) == 1
    assert tokens[0].router_id == "r2"
    assert issued_calls == ["r1", "r2"]

    # 2. Multi-endpoint failover on instance_offline / deadline_exceeded in open_tunnel, call_device_admin, call_device_rpc
    eps_two = (
        RouterEndpoint(id="r1", url="ws://r1:8765", public_url="wss://r1.test/mesh", username="c", password="p"),
        RouterEndpoint(id="r2", url="ws://r2:8765", public_url="wss://r2.test/mesh", username="c", password="p"),
    )
    pool2 = MeshCallRouterPool(eps_two)
    svc_entry = SimpleNamespace(name="aa.v3.Device", instances=[SimpleNamespace(id="dev-1")])

    class _FakeMesh:
        def __init__(self, *, offline: bool = False, timeout_err: bool = False) -> None:
            self._offline = offline
            self._timeout_err = timeout_err
            self.registry = SimpleNamespace(list=self._list_registry)
            self.tunnels = SimpleNamespace(open=self._open_tunnel)

        async def _list_registry(self) -> list[Any]:
            return [svc_entry]

        def with_options(self, **kwargs: Any) -> Any:
            return self

        async def _open_tunnel(self, **kwargs: Any) -> Any:
            if self._offline:
                raise MeshCallError("unavailable", "offline", details={"reason": "instance_offline"})
            if self._timeout_err:
                raise DeadlineExceededError("timed out")
            return SimpleNamespace(
                tunnel_id="tun-ok",
                credential="mtun_ok",
                expires_at_unix_ms=int((time.time() + 3600) * 1000),
            )

        async def call_unary(self, service: str, method: str, req: Any, resp_cls: Any, **kwargs: Any) -> Any:
            if self._offline:
                raise MeshCallError("unavailable", "offline", details={"reason": "instance_offline"})
            if self._timeout_err:
                raise DeadlineExceededError("timed out")
            if method == "ping":
                return resp_cls(ok=True, device_id="dev-1", server_time="2026-01-01T00:00:00Z", uptime_seconds=1)
            return resp_cls.model_validate({"ok": True})

    pool2._meshes = {
        "r1": _FakeMesh(offline=True),  # type: ignore[dict-item]
        "r2": _FakeMesh(offline=False),  # type: ignore[dict-item]
    }
    opened = await pool2.open_tunnel(
        device_id="dev-1",
        principal="user:u1/client:c1",
        ttl_seconds=3600,
        preferred_router_ids=("r1",),
    )
    assert opened.router_id == "r2"
    assert opened.tunnel_id == "tun-ok"

    pool2._rr_index = 0
    ping_res = await pool2.call_device_admin(device_id="dev-1", method="ping", payload={})
    assert ping_res["ok"] is True

    pool2._rr_index = 0
    rpc_res = await pool2.call_device_rpc(
        device_id="dev-1",
        service="aa.v3.Device",
        method="list_projects",
        payload={},
        on_behalf_of="user:u1",
        via="web",
    )
    assert rpc_res["ok"] is True


async def test_push_retry_atomic_lua_promotion_and_extend_lock(redis_client: Redis) -> None:
    store = RedisControlStore(redis_client)
    now = 1_700_000_000.0
    await store.schedule_push_retry({"job_id": "due-1"}, deliver_at_unix=now - 5)
    await store.schedule_push_retry({"job_id": "due-2"}, deliver_at_unix=now)
    await store.schedule_push_retry({"job_id": "future-1"}, deliver_at_unix=now + 60)

    moved = await store.promote_due_push_retries(now_unix=now, batch_size=1)
    assert moved == 2
    lengths = await store.push_queue_lengths()
    assert lengths == {"ready": 2, "delayed": 1, "dead": 0}

    tok = await store.acquire_lock("renew-test", ttl_seconds=10)
    assert tok is not None
    assert await store.extend_lock("renew-test", "wrong-token", ttl_seconds=60) is False
    assert await store.extend_lock("renew-test", tok, ttl_seconds=60) is True
    await store.release_lock("renew-test", tok)


async def test_multi_worker_oidc_profile_sync_marker_shared_in_redis(
    db_engine: AsyncEngine,
    redis_client: Redis,
    router_pool: FakeRouterPool,
) -> None:
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="oidc-multi-worker-secret",
        auth_mode="oidc",
        oidc_auth=OidcAuthConfig(
            issuer="https://id.example.test",
            client_id="aa-v3",
            profile_sync_interval_seconds=60,
        ),
    )
    repo = ControlRepository(db_engine)
    store = RedisControlStore(redis_client)
    dummy_oidc = SimpleNamespace()
    worker1 = AuthService(settings=cfg, repo=repo, redis_store=store, router_pool=router_pool, oidc_verifier=dummy_oidc)  # type: ignore[arg-type]
    worker2 = AuthService(settings=cfg, repo=repo, redis_store=store, router_pool=router_pool, oidc_verifier=dummy_oidc)  # type: ignore[arg-type]

    assert await worker2._has_synced_oidc_profile("usr_42") is False
    await worker1._record_oidc_profile_synced("usr_42")
    assert await worker2._has_synced_oidc_profile("usr_42") is True
    assert await worker2._is_oidc_profile_fresh("usr_42", 60) is True
