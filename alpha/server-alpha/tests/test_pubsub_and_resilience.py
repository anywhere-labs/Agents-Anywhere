from __future__ import annotations

import asyncio
from typing import Any

import fakeredis.aioredis
import pytest
from meshcall import PermissionDeniedError as MeshPermissionDeniedError

from aa_control.core.errors import DeviceOfflineError, ForbiddenError, UpstreamUnavailableError
from aa_control.core.models import AssistantStreamEvent, PresenceReport
from aa_control.infra.db.engine import create_engine
from aa_control.infra.db.repositories import ControlRepository
from aa_control.infra.db.schema import metadata
from aa_control.infra.push.worker import PushRetryWorker
from aa_control.infra.redis_store import RedisControlStore
from aa_control.rpc.chat_service import _translate_chat_error
from aa_control.rpc.control_service import _translate_error
from aa_control.services.device_service import DeviceService
from tests.conftest import FakeRouterPool


class _CountingPubSubProxy:
    """Wraps a FakeRedis client to count how many raw ``pubsub()`` connections are opened."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.pubsub_calls = 0

    def pubsub(self, *args: Any, **kwargs: Any) -> Any:
        self.pubsub_calls += 1
        return self._inner.pubsub(*args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


@pytest.mark.asyncio
async def test_pubsub_hub_multiplexes_many_subscribers_over_single_redis_connection() -> None:
    raw = fakeredis.aioredis.FakeRedis()
    proxy = _CountingPubSubProxy(raw)
    store = RedisControlStore(
        proxy,  # type: ignore[arg-type]
        max_assistant_sse_per_user=20,
        max_watch_streams_per_user=20,
    )
    try:
        # Open 24 concurrent assistant SSE subscriptions across 2 users (12 each).
        cms = [
            store.open_assistant_events("usr_a" if i < 12 else "usr_b")
            for i in range(24)
        ]
        subs = [await cm.__aenter__() for cm in cms]
        try:
            assert proxy.pubsub_calls == 1
            assert store.pubsub_hub.subscriber_count() == 24

            ev_a = AssistantStreamEvent(event="assistant", payload={"id": "c1", "device": "tab-x"})
            ev_b = AssistantStreamEvent(event="assistant_tokens", payload={"updated": True})
            await store.publish_assistant_event("usr_a", ev_a)
            await store.publish_assistant_event("usr_b", ev_b)

            results = await asyncio.gather(*(sub.next_event(timeout=1.5) for sub in subs))
            for i, got in enumerate(results):
                assert got is not None
                if i < 12:
                    assert got.event == "assistant"
                    assert got.payload["id"] == "c1"
                else:
                    assert got.event == "assistant_tokens"
        finally:
            for cm in cms:
                await cm.__aexit__(None, None, None)

        assert store.pubsub_hub.subscriber_count() == 0
        assert proxy.pubsub_calls == 1
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_pubsub_hub_evicts_oldest_sse_when_per_user_cap_exceeded() -> None:
    raw = fakeredis.aioredis.FakeRedis()
    store = RedisControlStore(raw, max_assistant_sse_per_user=2)
    try:
        cm1 = store.open_assistant_events("usr_cap")
        cm2 = store.open_assistant_events("usr_cap")
        cm3 = store.open_assistant_events("usr_cap")
        s1 = await cm1.__aenter__()
        s2 = await cm2.__aenter__()
        # Opening the 3rd stream evicts s1 (the oldest) immediately.
        s3 = await cm3.__aenter__()
        try:
            assert await s1.next_event(timeout=0.5) is None
            assert s1.closed is True
            assert s2.closed is False
            assert s3.closed is False
            assert store.pubsub_hub.subscriber_count("aa:v3:user:usr_cap:assistant") == 2

            await store.publish_assistant_event(
                "usr_cap",
                AssistantStreamEvent(event="assistant", payload={"id": "live"}),
            )
            r2, r3 = await asyncio.gather(s2.next_event(timeout=1.0), s3.next_event(timeout=1.0))
            assert r2 is not None and r2.payload["id"] == "live"
            assert r3 is not None and r3.payload["id"] == "live"
        finally:
            await cm1.__aexit__(None, None, None)
            await cm2.__aexit__(None, None, None)
            await cm3.__aexit__(None, None, None)
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_stale_presence_disconnect_does_not_overwrite_newer_stream() -> None:
    engine = create_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(metadata.create_all)
    repo = ControlRepository(engine)
    raw = fakeredis.aioredis.FakeRedis()
    store = RedisControlStore(raw)
    routers = FakeRouterPool()
    svc = DeviceService(repo=repo, redis_store=store, router_pool=routers)
    try:
        user = await repo.create_user(
            email="race@example.test",
            password_hash="not-used",
            display_name="Race",
        )
        await repo.create_device(
            device_id="dev_race",
            user_id=user.id,
            name="Laptop",
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            e2e_public_key_hint=None,
            secret_hash="hash-placeholder",
        )
        report = PresenceReport(
            device_id="dev_race",
            mode_hint="normal",
            platform="macos",
            connector_version="3.0.0",
            sent_at="2026-12-08T07:00:00Z",
        )
        # Stream 1 brings device online.
        await svc.handle_presence_report(
            authenticated_device_id="dev_race",
            report=report,
            stream_id="stream_old",
        )
        # Stream 2 reconnects and replaces presence before Stream 1 closes.
        await svc.handle_presence_report(
            authenticated_device_id="dev_race",
            report=report,
            stream_id="stream_new",
        )
        # Stream 1's finally runs late — must NOT mark the device offline!
        await svc.mark_device_offline("dev_race", stream_id="stream_old")
        snap = await store.get_presence("dev_race")
        assert snap is not None
        assert snap.stream_id == "stream_new"

        # Stream 2 disconnects cleanly — now the device goes offline.
        await svc.mark_device_offline("dev_race", stream_id="stream_new")
        assert await store.get_presence("dev_race") is None
    finally:
        await store.close()
        await engine.dispose()


def test_device_offline_error_uses_application_code_not_breaker_tripping_unavailable() -> None:
    offline_rpc = _translate_error(DeviceOfflineError("device dev-1 is offline"))
    assert getattr(offline_rpc, "code", None) == "device_offline"
    assert getattr(offline_rpc, "retryable", None) is True

    upstream_rpc = _translate_error(UpstreamUnavailableError("router unreachable"))
    assert getattr(upstream_rpc, "code", None) == "unavailable"


def test_forbidden_error_rpc_translation_tags_server_source_details() -> None:
    """P1-2: server-side ForbiddenError MUST tag `details['source'] == 'server'` so clients
    never mistake application-level 403s for missing Router token scopes and tear down live WS."""
    control_err = _translate_error(ForbiddenError("device belongs to another account"))
    assert isinstance(control_err, MeshPermissionDeniedError)
    assert isinstance(control_err.details, dict)
    assert control_err.details.get("source") == "server"
    assert control_err.details.get("reason") == "permission_denied"

    chat_err = _translate_chat_error(ForbiddenError("forbidden room action"))
    assert isinstance(chat_err, MeshPermissionDeniedError)
    assert isinstance(chat_err.details, dict)
    assert chat_err.details.get("source") == "server"
    assert chat_err.details.get("reason") == "permission_denied"


@pytest.mark.asyncio
async def test_push_worker_backs_off_on_consecutive_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    class _BrokenRedis:
        async def promote_due_push_retries(self, *, now_unix: float | None = None) -> int:
            raise RuntimeError("redis temporarily unavailable")

    class _DummyProvider:
        async def send(self, envelope: Any) -> None:
            return None

    worker = PushRetryWorker(_BrokenRedis(), _DummyProvider())  # type: ignore[arg-type]
    sleeps: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        sleeps.append(delay)
        if len(sleeps) >= 4:
            raise asyncio.CancelledError

    monkeypatch.setattr(asyncio, "sleep", _fake_sleep)
    with pytest.raises(asyncio.CancelledError):
        await worker.run_forever(poll_interval=0.5, max_error_backoff=10.0)

    assert sleeps == [1.0, 2.0, 4.0, 8.0]
