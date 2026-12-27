from __future__ import annotations

import asyncio
import os
import secrets
import time
from dataclasses import dataclass, field
from typing import Any

import fakeredis.aioredis
import httpx
import pytest
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.app import create_app
from aa_control.core.config import ControlSettings, PreviewConfig
from aa_control.core.errors import DeviceOfflineError
from aa_control.core.models import RouterTokenEntry
from aa_control.core.utc import unix_ms_to_iso, utc_now_iso
from aa_control.infra.db.engine import create_engine
from aa_control.infra.db.schema import metadata
from aa_control.infra.push import PushDeliveryEnvelope
from aa_control.infra.router_pool import ActiveRouterTunnel, OpenedRouterTunnel


@dataclass
class RecordedCall:
    device_id: str
    service: str
    method: str
    payload: dict[str, Any]
    metadata: dict[str, str] = field(default_factory=dict)


class FakeRouterPool:
    """In-memory RouterPoolPort for deterministic unit & integration tests."""

    def __init__(self, router_ids: tuple[str, ...] = ("router-1",)) -> None:
        self._router_ids = router_ids
        self.calls: list[RecordedCall] = []
        self.opened_tunnels: list[dict[str, Any]] = []
        self.revoked_tunnels: list[str] = []
        self.revoked_principals: list[str] = []
        self.active_tunnels: list[ActiveRouterTunnel] = []
        self.rpc_handlers: dict[str, Any] = {}
        self.admin_handlers: dict[str, Any] = {}
        self.offline_devices: set[str] = set()

    @property
    def router_ids(self) -> tuple[str, ...]:
        return self._router_ids

    async def health(self) -> bool:
        return True

    async def issue_client_tokens(
        self,
        *,
        principal: str,
        ttl_seconds: int,
    ) -> list[RouterTokenEntry]:
        exp = unix_ms_to_iso(int((time.time() + ttl_seconds) * 1000))
        return [
            RouterTokenEntry(
                router_id=rid,
                router_url=f"wss://{rid}.example.test",
                token=f"mt_client_{rid}_{secrets.token_hex(8)}",
                token_id=f"tok_{secrets.token_hex(6)}",
                expires_at=exp,
            )
            for rid in self._router_ids
        ]

    async def issue_device_tokens(
        self,
        *,
        device_id: str,
        principal: str,
        ttl_seconds: int,
    ) -> list[RouterTokenEntry]:
        exp = unix_ms_to_iso(int((time.time() + ttl_seconds) * 1000))
        return [
            RouterTokenEntry(
                router_id=rid,
                router_url=f"wss://{rid}.example.test",
                token=f"mt_dev_{rid}_{device_id}_{secrets.token_hex(6)}",
                token_id=f"dtok_{secrets.token_hex(6)}",
                expires_at=exp,
            )
            for rid in self._router_ids
        ]

    async def revoke_principal_tokens(self, principal: str) -> int:
        self.revoked_principals.append(principal)
        return 1

    async def open_tunnel(
        self,
        *,
        device_id: str,
        principal: str,
        ttl_seconds: int,
        e2e_key: str | None = None,
        preferred_router_ids: tuple[str, ...] = (),
        service_methods: dict[str, tuple[str, ...]] | None = None,
    ) -> OpenedRouterTunnel:
        if device_id in self.offline_devices:
            raise DeviceOfflineError(f"device {device_id} offline on router")
        rid = (preferred_router_ids or self._router_ids)[0]
        tid = f"tun_{secrets.token_hex(8)}"
        prefix = "mtun_e2e." if e2e_key else "mtun_"
        cred = f"{prefix}{secrets.token_urlsafe(18)}"
        exp = unix_ms_to_iso(int((time.time() + ttl_seconds) * 1000))
        self.opened_tunnels.append(
            {
                "router_id": rid,
                "device_id": device_id,
                "principal": principal,
                "e2e_key": e2e_key,
                "tunnel_id": tid,
                "service_methods": dict(service_methods) if service_methods is not None else None,
            }
        )
        return OpenedRouterTunnel(
            router_id=rid,
            router_url=f"wss://{rid}.example.test",
            tunnel_id=tid,
            credential=cred,
            expires_at=exp,
        )

    async def revoke_tunnel(self, tunnel_id: str) -> bool:
        self.revoked_tunnels.append(tunnel_id)
        self.active_tunnels = [t for t in self.active_tunnels if t.tunnel_id != tunnel_id]
        return True

    async def list_tunnels(
        self,
        *,
        device_id: str | None = None,
        principal: str | None = None,
    ) -> list[ActiveRouterTunnel]:
        tunnels = list(self.active_tunnels)
        if device_id is not None:
            tunnels = [t for t in tunnels if t.instance_id == device_id]
        if principal is not None:
            tunnels = [t for t in tunnels if t.principal == principal]
        return tunnels

    async def call_device_admin(
        self,
        *,
        device_id: str,
        method: str,
        payload: dict[str, Any],
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        self.calls.append(
            RecordedCall(device_id=device_id, service="aa.v3.DeviceAdmin", method=method, payload=dict(payload))
        )
        handler = self.admin_handlers.get(device_id)
        if handler is not None:
            res = handler(method, payload)
            return await res if asyncio.iscoroutine(res) else res
        if method == "ping":
            return {"ok": True, "device_id": device_id, "server_time": utc_now_iso(), "uptime_seconds": 10}
        if method == "close_tunnel_sessions":
            return {"closed": 1}
        if method == "revoke_collaborator_clients":
            return {"revoked_clients": 1, "closed_sessions": 1}
        if method == "rename":
            return {"device_name": payload.get("device_name", "")}
        if method == "check_update":
            return {"current_version": "3.0.0", "latest_version": None, "update_available": False}
        if method == "pairing_start":
            return {"device_id": device_id, "status": "awaiting_allow", "expires_at": utc_now_iso()}
        if method in ("pairing_reveal", "pairing_status"):
            return {
                "pairing_id": payload.get("pairing_id", ""),
                "device_id": device_id,
                "status": "awaiting_approval" if method == "pairing_reveal" else "pending_reveal",
                "expires_at": utc_now_iso(),
                "d_pub": "A" * 43,
                "nonce_d": "B" * 43,
            }
        return {"ok": True}

    async def call_device_rpc(
        self,
        *,
        device_id: str,
        service: str,
        method: str,
        payload: dict[str, Any],
        on_behalf_of: str,
        via: str,
        mcp_client: str | None = None,
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        meta = {"aa-on-behalf-of": on_behalf_of, "aa-via": via}
        if via in ("mcp", "chat"):
            meta["aa-caller"] = "mcp"
        if mcp_client:
            meta["aa-mcp-client"] = mcp_client
        self.calls.append(
            RecordedCall(
                device_id=device_id,
                service=service,
                method=method,
                payload=dict(payload),
                metadata=meta,
            )
        )
        handler = self.rpc_handlers.get(device_id)
        if handler is not None:
            res = handler(service, method, payload, meta)
            return await res if asyncio.iscoroutine(res) else res
        if service == "aa.v3.Device" and method == "list_projects":
            return {"projects": []}
        return {"sessions": [], "projects": []}


class RecordingPushProvider:
    def __init__(self, *, fail_times: int = 0) -> None:
        self.sent: list[PushDeliveryEnvelope] = []
        self._fail_remaining = fail_times

    async def send(self, envelope: PushDeliveryEnvelope) -> None:
        if self._fail_remaining > 0:
            self._fail_remaining -= 1
            raise RuntimeError("simulated JPush/APNs transient failure")
        self.sent.append(envelope)


@pytest.fixture
async def db_engine() -> AsyncEngine:
    test_db_url = os.environ.get("AA_CONTROL_TEST_DB_URL")
    if test_db_url:
        assert "test" in test_db_url.lower(), "AA_CONTROL_TEST_DB_URL must point to a disposable test database"
        engine = create_engine(test_db_url)
        async with engine.begin() as conn:
            await conn.run_sync(metadata.drop_all)
            await conn.run_sync(metadata.create_all)
        try:
            yield engine
        finally:
            await engine.dispose()
    else:
        engine = create_engine("sqlite+aiosqlite:///:memory:")
        async with engine.begin() as conn:
            await conn.run_sync(metadata.create_all)
        try:
            yield engine
        finally:
            await engine.dispose()


@pytest.fixture
async def redis_client() -> Redis:
    test_redis_url = os.environ.get("AA_CONTROL_TEST_REDIS_URL")
    if test_redis_url:
        client = Redis.from_url(test_redis_url, decode_responses=False)
        await client.flushdb()
        try:
            yield client
        finally:
            await client.flushdb()
            await client.aclose()
    else:
        server = fakeredis.FakeServer()
        client = fakeredis.aioredis.FakeRedis(server=server)
        try:
            yield client
        finally:
            await client.aclose()


@pytest.fixture
def router_pool() -> FakeRouterPool:
    return FakeRouterPool()


@pytest.fixture
def push_provider() -> RecordingPushProvider:
    return RecordingPushProvider()


@pytest.fixture
def settings() -> ControlSettings:
    return ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="test-control-secret-key",
        public_origin="https://api.v3.example.test",
        web_origin="https://v3.example.test",
        password_iterations=1_000,
        fanout_timeout_seconds=0.5,
        device_flow_min_poll_interval_seconds=0,
        push_max_attempts=3,
        push_base_backoff_seconds=1.0,
        previews=PreviewConfig(
            enabled=True,
            public_enabled=True,
            domain="aa-preview.test",
            frp_server_addr="frp.aa-preview.test:7000",
            frp_plugin_secret="frps-test-secret",
            tls_ask_secret="tls-ask-test-secret",
            default_allow_private=True,
            default_allow_public=False,
            default_max_active=2,
            default_ttl_minutes=60,
            default_max_ttl_minutes=180,
        ),
    )


@pytest.fixture
def app(
    settings: ControlSettings,
    db_engine: AsyncEngine,
    redis_client: Redis,
    router_pool: FakeRouterPool,
    push_provider: RecordingPushProvider,
):
    return create_app(
        settings=settings,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )


@pytest.fixture
async def http_client(app):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        yield client


def pytest_terminal_summary(terminalreporter, exitstatus: int, config) -> None:  # type: ignore[no-untyped-def]
    """Emit compact [AI-FIX-HINT] guidance ONLY when one or more tests failed/errored."""
    if exitstatus == 0:
        return
    from tests.ai_failure_hints import FailedPytestCase, format_pytest_ai_hints

    reports = [
        *terminalreporter.stats.get("failed", []),
        *terminalreporter.stats.get("error", []),
    ]
    failures = [
        FailedPytestCase(nodeid=rep.nodeid, message=str(getattr(rep, "longreprtext", "")))
        for rep in reports
    ]
    hint_block = format_pytest_ai_hints(failures)
    if hint_block:
        terminalreporter.write_line("")
        for line in hint_block.splitlines():
            terminalreporter.write_line(line)
