from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import fakeredis.aioredis
import pytest
from meshcall import DeadlineExceededError, UnavailableError

from aa_control.core.config import AnalyticsConfig, RouterEndpoint
from aa_control.core.errors import DeviceOfflineError, UpstreamUnavailableError
from aa_control.core.models import ListSessionsRequest
from aa_control.infra.redis_store import PUSH_DEAD_KEY, RedisControlStore, RedisPubSubHub
from aa_control.infra.router_pool import (
    MeshCallRouterPool,
    _is_device_offline_rpc_error,
    _is_device_timeout_rpc_error,
)
from aa_control.services.analytics_prewarmer import AnalyticsPrewarmWorker
from aa_control.services.fanout_service import FanoutService


def test_router_pool_error_classifiers_handle_real_meshcall_errors() -> None:
    # Real meshcall-router message for `instance_unknown` does NOT contain the word "unavailable".
    err_unregistered = UnavailableError(
        "Instance dev-1 is not registered",
        details={"source": "router", "reason": "instance_unknown", "instance_id": "dev-1"},
    )
    assert _is_device_offline_rpc_error(err_unregistered) is True

    err_plain_msg = UnavailableError("Instance dev-1 is not registered")
    assert _is_device_offline_rpc_error(err_plain_msg) is True

    err_router_down = UnavailableError("Router unavailable", details={"source": "client"})
    assert _is_device_offline_rpc_error(err_router_down) is False

    err_deadline = DeadlineExceededError("Call deadline exceeded", details={"source": "router"})
    assert _is_device_timeout_rpc_error(err_deadline) is True
    assert _is_device_timeout_rpc_error(TimeoutError()) is True


@pytest.mark.asyncio
async def test_router_pool_open_tunnel_and_device_admin_translate_offline_and_timeout() -> None:
    ep = RouterEndpoint(id="r1", url="ws://127.0.0.1:1", public_url="wss://r1.test", username="u", password="p")
    pool = MeshCallRouterPool((ep,))

    class FakeTunnels:
        def __init__(self, exc: Exception) -> None:
            self._exc = exc

        async def open(self, **_kwargs: Any) -> Any:
            raise self._exc

    class FakeRegistry:
        async def list(self) -> list[Any]:
            return [SimpleNamespace(name="aa.v3.Device", instances=[SimpleNamespace(id="dev-1")])]

    class FakeMesh:
        def __init__(self, exc: Exception) -> None:
            self.registry = FakeRegistry()
            self.tunnels = FakeTunnels(exc)
            self._exc = exc

        def with_options(self, **_kwargs: Any) -> FakeMesh:
            return self

        async def call_unary(self, *_args: Any, **_kwargs: Any) -> Any:
            raise self._exc

    # 1. instance_unknown -> DeviceOfflineError (never UpstreamUnavailableError)
    pool._meshes["r1"] = FakeMesh(  # type: ignore[assignment]
        UnavailableError(
            "Instance dev-1 is not registered",
            details={"source": "router", "reason": "instance_unknown"},
        )
    )
    with pytest.raises(DeviceOfflineError):
        await pool.open_tunnel(device_id="dev-1", principal="user:u1", ttl_seconds=60)
    with pytest.raises(DeviceOfflineError):
        await pool.call_device_admin(device_id="dev-1", method="ping", payload={})

    # 2. DeadlineExceededError -> DeviceOfflineError (never trips aa.v3.Control circuit breaker)
    pool._meshes["r1"] = FakeMesh(  # type: ignore[assignment]
        DeadlineExceededError("Call deadline exceeded", details={"source": "router"})
    )
    with pytest.raises(DeviceOfflineError):
        await pool.open_tunnel(device_id="dev-1", principal="user:u1", ttl_seconds=60)
    with pytest.raises(DeviceOfflineError):
        await pool.call_device_admin(device_id="dev-1", method="ping", payload={})

    # 3. Registry failure -> UpstreamUnavailableError (never unhandled 500)
    class FailingRegistryMesh(FakeMesh):
        class _BadReg:
            async def list(self) -> list[Any]:
                raise RuntimeError("router down")

        def __init__(self) -> None:
            super().__init__(RuntimeError("unused"))
            self.registry = self._BadReg()  # type: ignore[assignment]

    pool._meshes["r1"] = FailingRegistryMesh()  # type: ignore[assignment]
    with pytest.raises(UpstreamUnavailableError):
        await pool.open_tunnel(device_id="dev-1", principal="user:u1", ttl_seconds=60)


@pytest.mark.asyncio
async def test_fanout_classifies_meshcall_deadline_exceeded_as_timeout() -> None:
    class StubRouters:
        async def call_device_rpc(self, **_kwargs: Any) -> dict[str, Any]:
            raise DeadlineExceededError("Call deadline exceeded", details={"source": "router"})

    class StubRedis:
        async def set_normal_device_digest(self, **_kwargs: Any) -> None:
            return None

    svc = FanoutService(
        settings=SimpleNamespace(fanout_timeout_seconds=1.0),  # type: ignore[arg-type]
        repo=SimpleNamespace(),  # type: ignore[arg-type]
        redis_store=StubRedis(),  # type: ignore[arg-type]
        router_pool=StubRouters(),  # type: ignore[arg-type]
    )
    result = await svc._fetch_one(
        device_id="dev-timeout",
        user_id="u1",
        payload={},
        limit_per_device=None,
        via="client",
        mcp_client=None,
        cached=None,
    )
    assert result.status == "timeout"
    assert result.error is not None
    assert result.error.code == "timeout"
    # Sanity check list_sessions_once with empty req still imports cleanly.
    assert ListSessionsRequest().limit_per_device is None


@pytest.mark.asyncio
async def test_analytics_prewarmer_survives_redis_lock_error() -> None:
    calls = 0

    class FlakyRedis:
        async def acquire_lock(self, _name: str, *, ttl_seconds: int = 30) -> str | None:
            nonlocal calls
            calls += 1
            if calls == 1:
                raise ConnectionError("redis blip")
            return "tok"

        async def release_lock(self, _name: str, _token: str) -> None:
            return None

    class StubAdmin:
        prewarmed = 0

        async def prewarm_live(self, *, drive_enabled: bool) -> None:
            self.prewarmed += 1

        async def prewarm_trends(self) -> int:
            return 1

    admin = StubAdmin()
    worker = AnalyticsPrewarmWorker(
        admin_service=admin,  # type: ignore[arg-type]
        redis_store=FlakyRedis(),  # type: ignore[arg-type]
        config=AnalyticsConfig(live_prewarm_interval_seconds=60, trends_prewarm_interval_seconds=600),
        drive_enabled=False,
        initial_delay_seconds=0.0,
    )
    assert await worker.prewarm_live_once() is False
    assert await worker.prewarm_live_once() is True
    assert admin.prewarmed == 1


@pytest.mark.asyncio
async def test_redis_pubsub_hub_serialized_and_dead_push_list_bounded() -> None:
    fake = fakeredis.aioredis.FakeRedis()
    store = RedisControlStore(fake)
    try:
        # 1. PubSub hub subscribe, receive, and clean idle reset.
        hub = RedisPubSubHub(fake)
        sub = await hub.subscribe("aa:test:ch")
        await fake.publish("aa:test:ch", '{"ok":true}')
        msg = await sub.next_raw(timeout=2.0)
        assert msg == '{"ok":true}'
        await sub.close()
        await asyncio.sleep(0.15)
        assert hub.subscriber_count() == 0
        assert hub._pubsub is None
        await hub.close()

        # 2. Dead push list capped at 1000 items.
        for i in range(1025):
            await store.record_dead_push_job({"id": i})
        assert await fake.llen(PUSH_DEAD_KEY) == 1000

        # 3. Rate limit sets TTL atomically.
        assert await store.check_rate_limit(bucket="test:rl", limit=2, window_seconds=60) is True
        assert await store.check_rate_limit(bucket="test:rl", limit=2, window_seconds=60) is True
        assert await store.check_rate_limit(bucket="test:rl", limit=2, window_seconds=60) is False
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_router_pool_three_node_cluster_partial_health_token_and_failover() -> None:
    eps = tuple(
        RouterEndpoint(
            id=f"r{i}",
            url=f"ws://127.0.0.1:{9000 + i}",
            public_url=f"wss://r{i}.test",
            username="u",
            password="p",
        )
        for i in (1, 2, 3)
    )
    pool = MeshCallRouterPool(eps)

    class DownMesh:
        class _Auth:
            async def whoami(self) -> Any:
                raise ConnectionError("r1 down")

            async def issue_token(self, **_kwargs: Any) -> Any:
                raise ConnectionError("r1 down")

        class _Reg:
            async def list(self) -> list[Any]:
                raise ConnectionError("r1 down")

        auth = _Auth()
        registry = _Reg()

        async def call_unary(self, *_args: Any, **_kwargs: Any) -> Any:
            raise UnavailableError("router down", details={"source": "client"})

    class HealthyMesh:
        def __init__(self, rid: str) -> None:
            self.rid = rid
            self.auth = self._Auth(rid)
            self.registry = self._Reg()
            self.tunnels = self._Tunnels(rid)

        class _Auth:
            def __init__(self, rid: str) -> None:
                self.rid = rid

            async def whoami(self) -> Any:
                return SimpleNamespace(principal="admin")

            async def issue_token(self, **_kwargs: Any) -> Any:
                return SimpleNamespace(
                    token=f"tok-{self.rid}",
                    token_id=f"tid-{self.rid}",
                    expires_at_unix_ms=2_000_000_000_000,
                )

        class _Reg:
            async def list(self) -> list[Any]:
                return [SimpleNamespace(name="aa.v3.Device", instances=[SimpleNamespace(id="dev-1")])]

        class _Tunnels:
            def __init__(self, rid: str) -> None:
                self.rid = rid

            async def open(self, **_kwargs: Any) -> Any:
                return SimpleNamespace(
                    tunnel_id=f"tun-{self.rid}",
                    credential=f"mtun.{self.rid}",
                    expires_at_unix_ms=2_000_000_000_000,
                )

        def with_options(self, **_kwargs: Any) -> HealthyMesh:
            return self

        async def call_unary(self, *_args: Any, **_kwargs: Any) -> Any:
            from aa_control.infra.router_pool import DeviceAdminPingResponse

            return DeviceAdminPingResponse(ok=True, server_time="2026-12-08T00:00:00Z")

    pool._meshes["r1"] = DownMesh()  # type: ignore[assignment]
    pool._meshes["r2"] = HealthyMesh("r2")  # type: ignore[assignment]
    pool._meshes["r3"] = HealthyMesh("r3")  # type: ignore[assignment]

    # 1. Cluster remains healthy with 2/3 routers up.
    assert await pool.health() is True

    # 2. Client/device token issuance succeeds across the 2 healthy routers instead of failing all.
    client_tokens = await pool.issue_client_tokens(principal="user:u1", ttl_seconds=60)
    assert [t.router_id for t in client_tokens] == ["r2", "r3"]

    # 3. open_tunnel fails over from down r1 to healthy r2.
    pool._rr_index = 0
    opened = await pool.open_tunnel(device_id="dev-1", principal="user:u1", ttl_seconds=60)
    assert opened.router_id == "r2"

    # 4. call_device_admin fails over from down r1 to healthy r2.
    pool._rr_index = 0
    ping = await pool.call_device_admin(device_id="dev-1", method="ping", payload={})
    assert ping["ok"] is True
