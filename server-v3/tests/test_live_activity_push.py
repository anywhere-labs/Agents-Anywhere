from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fakeredis.aioredis import FakeRedis

from aa_control.core.config import ApnsConfig
from aa_control.core.models import PushNotificationRequest, PutLiveActivityTokenRequest
from aa_control.core.push import (
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    LIVE_ACTIVITY_DELAYED_END_SECONDS,
    LIVE_ACTIVITY_SILENT_SOUND,
)
from aa_control.infra.push import (
    ApnsSender,
    PlatformPushProvider,
    PushDeliveryEnvelope,
    PushPermanentError,
    PushRetryableError,
    PushRetryWorker,
    PushTokenInvalidError,
)
from aa_control.infra.push.payload import (
    LIVE_ACTIVITY_DISMISS_AFTER_SECONDS,
    build_apns_live_activity_payload,
)
from aa_control.infra.redis_store import (
    PUSH_DEAD_KEY,
    PUSH_DELAYED_KEY,
    PUSH_READY_KEY,
    PUSH_V2_DELAYED_KEY,
    PUSH_V2_READY_KEY,
    RedisControlStore,
)
from aa_control.services.push_service import PushService


def _generate_p8_pem() -> str:
    key = ec.generate_private_key(ec.SECP256R1())
    return key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")


@dataclass
class _FakeDevice:
    id: str
    user_id: str
    name: str
    mode_hint: str = "normal"
    color: str | None = "blue"


class _FakeRepo:
    def __init__(self, devices: dict[str, _FakeDevice]) -> None:
        self._devices = devices

    async def get_device(self, device_id: str) -> _FakeDevice | None:
        return self._devices.get(device_id)

    async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
        return []


def test_build_apns_live_activity_payload_normal_states() -> None:
    now = 1_797_030_000.0
    env_approval = PushDeliveryEnvelope(
        job_id="push_la_1",
        client_id="ios-client-1",
        platform="ios_live_activity",
        push_token="deadbeef01",
        device_id="dev_1",
        event_type="approval",
        encrypted_device=False,
        title="Fallback Title",
        body="请求执行终端命令",
        session_id="sess_1",
        attempt=1,
        live_activity={
            "user_id": "u1",
            "activity_id": "act_1",
            "device_name": "Mac Studio",
            "encrypted": False,
            "title": "修复生产数据库连接池泄漏",
            "started_at_epoch": 1_797_029_800.0,
            "todo_done": 2,
            "todo_total": 5,
            "apns_environment": "sandbox",
        },
    )
    payload = build_apns_live_activity_payload(env_approval, now_unix=now)
    aps = payload["aps"]
    assert aps["event"] == "update"
    assert aps["timestamp"] == int(now)
    assert "dismissal-date" not in aps
    cs = aps["content-state"]
    assert cs["phase"] == "waiting_approval"
    assert cs["title"] == "修复生产数据库连接池泄漏"
    assert cs["detail"] == "请求执行终端命令"
    assert cs["todo_done"] == 2
    assert cs["todo_total"] == 5
    assert cs["encrypted"] is False

    env_done = PushDeliveryEnvelope(
        job_id="push_la_2",
        client_id="ios-client-1",
        platform="ios_live_activity",
        push_token="deadbeef01",
        device_id="dev_1",
        event_type="activity",
        encrypted_device=False,
        title="Fallback",
        body=None,
        session_id="sess_1",
        attempt=1,
        live_activity=env_approval.live_activity,
    )
    done_payload = build_apns_live_activity_payload(env_done, now_unix=now)
    assert done_payload["aps"]["event"] == "end"
    assert done_payload["aps"]["dismissal-date"] == int(now) + LIVE_ACTIVITY_DISMISS_AFTER_SECONDS
    assert done_payload["aps"]["content-state"]["phase"] == "completed"
    assert done_payload["aps"]["content-state"]["todo_done"] == 5
    assert done_payload["aps"]["content-state"]["todo_total"] == 5


def test_build_apns_live_activity_payload_enforces_e2ee_redline() -> None:
    now = 1_797_030_000.0
    leaked = PushDeliveryEnvelope(
        job_id="push_la_e2ee",
        client_id="ios-client-1",
        platform="ios_live_activity",
        push_token="deadbeef02",
        device_id="dev_enc",
        event_type="approval",
        encrypted_device=True,
        title="SECRET PROMPT TITLE",
        body="SECRET COMMAND rm -rf",
        session_id="secret_sess",
        attempt=1,
        live_activity={
            "user_id": "u1",
            "activity_id": "act_enc",
            "device_name": "Mac Studio",
            "encrypted": True,
            "title": "SECRET STORED TITLE",
            "started_at_epoch": 1_797_029_000.0,
            "todo_done": 3,
            "todo_total": 7,
        },
    )
    payload = build_apns_live_activity_payload(leaked, now_unix=now)
    cs = payload["aps"]["content-state"]
    assert cs["encrypted"] is True
    assert cs["phase"] == "waiting_approval"
    assert cs["title"] == "已加密"
    assert cs["detail"] is None
    assert "SECRET" not in cs["title"]
    assert cs["todo_done"] == 0
    assert cs["todo_total"] == 0


def test_apns_sender_builds_liveactivity_headers_and_sandbox_host_override() -> None:
    cfg = ApnsConfig(
        key_id="KEY1234567",
        team_id="UM3Z9G5DNH",
        bundle_id="dev.agentsanywhere.v3",
        private_key_pem=_generate_p8_pem(),
        environment="production",
    )
    sender = ApnsSender(cfg, clock=lambda: 1_797_030_000.0)
    env = PushDeliveryEnvelope(
        job_id="job_la_99",
        client_id="c1",
        platform="ios_live_activity",
        push_token="aabbccdd" * 8,
        device_id="dev_1",
        event_type="approval",
        encrypted_device=False,
        title="Approve",
        body="Run tests",
        session_id="s1",
        attempt=1,
        live_activity={
            "device_name": "MacBook",
            "title": "Build iOS v3",
            "apns_environment": "sandbox",
        },
    )
    url, headers, body = sender.build_request(env)
    assert url.startswith("https://api.sandbox.push.apple.com/3/device/")
    assert headers["apns-push-type"] == "liveactivity"
    assert headers["apns-topic"] == "dev.agentsanywhere.v3.push-type.liveactivity"
    assert headers["apns-priority"] == "10"
    assert body["aps"]["event"] == "update"
    assert body["aps"]["content-state"]["phase"] == "waiting_approval"


@pytest.mark.asyncio
async def test_platform_push_provider_routes_live_activity_directly_to_apns_even_when_jpush_selected() -> None:
    captured: list[tuple[str, dict[str, str], dict[str, Any]]] = []

    async def _handler(request: httpx.Request) -> httpx.Response:
        captured.append((str(request.url), dict(request.headers), request.read()))
        return httpx.Response(200)

    cfg = ApnsConfig(
        key_id="KEY1234567",
        team_id="UM3Z9G5DNH",
        bundle_id="dev.agentsanywhere.v3",
        private_key_pem=_generate_p8_pem(),
        environment="sandbox",
    )
    apns = ApnsSender(cfg, http_client=httpx.AsyncClient(transport=httpx.MockTransport(_handler)))
    provider = PlatformPushProvider(apns=apns, ios_provider="jpush")

    env = PushDeliveryEnvelope(
        job_id="job_la_direct",
        client_id="c1",
        platform="ios_live_activity",
        push_token="11223344",
        device_id="dev_1",
        event_type="activity",
        encrypted_device=False,
        title="Done",
        body=None,
        session_id="s1",
        attempt=1,
        live_activity={"device_name": "Mac", "title": "Task"},
    )
    await provider.send(env)
    assert len(captured) == 1
    assert captured[0][1]["apns-push-type"] == "liveactivity"
    await provider.close()


@pytest.mark.asyncio
async def test_push_service_live_activity_register_fanout_e2ee_and_410_cleanup() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _FakeRepo(
        {
            "dev_norm": _FakeDevice(id="dev_norm", user_id="u1", name="Mac Studio", mode_hint="normal"),
            "dev_enc": _FakeDevice(id="dev_enc", user_id="u1", name="Secret Mac", mode_hint="encrypted"),
        }
    )
    service = PushService(repo=repo, redis_store=redis_store, dedup_window_seconds=0)  # type: ignore[arg-type]

    # 1. Register normal device Live Activity
    ttl = await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-norm-1",
            push_token="token_norm_1",
            device_id="dev_norm",
            session_id="sess-42",
            encrypted=False,
            device_name="Mac Studio",
            title="修复连接池",
            todo_done=3,
            todo_total=5,
            apns_environment="sandbox",
        ),
    )
    assert ttl == 8 * 3600

    # 2. Register encrypted device Live Activity (even if client mistakenly sent plaintext, server strips it)
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-enc-1",
            push_token="token_enc_1",
            device_id="dev_enc",
            session_id="should-be-stripped",
            encrypted=False,
            device_name="Secret Mac",
            title="SHOULD BE STRIPPED",
            todo_done=2,
            todo_total=4,
            apns_environment="sandbox",
        ),
    )
    stored_enc = await redis_store.list_live_activities(user_id="u1", device_id="dev_enc", session_id=None)
    assert len(stored_enc) == 1
    assert stored_enc[0]["encrypted"] is True
    assert stored_enc[0]["session_id"] is None
    assert stored_enc[0]["title"] is None
    assert stored_enc[0]["todo_total"] == 0

    # 3. Normal notify_from_device fans out to matching session Live Activity
    ack = await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="approval",
            session_id="sess-42",
            title="审批请求",
            body="执行 pytest",
        ),
    )
    assert ack.queued == 1
    job = await redis_store.pop_push_job()
    assert job is not None
    assert job["platform"] == "ios_live_activity"
    assert job["live_activity"]["activity_id"] == "act-norm-1"
    assert job["live_activity"]["todo_done"] == 3

    # 4. Worker removes dead Live Activity token from Redis on APNs 410 Unregistered
    class _RejectingProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            raise PushTokenInvalidError("apns 410 Unregistered")

    await redis_store.enqueue_push_job(job)
    worker = PushRetryWorker(redis_store, _RejectingProvider())
    assert await worker.process_once(promote_due=False) is True
    remaining = await redis_store.list_live_activities(user_id="u1", device_id="dev_norm", session_id="sess-42")
    assert remaining == []

    # 5. Encrypted notify fans out to wildcard encrypted Live Activity with stripped content
    #    and uses the latest authoritative device.name even if the device was renamed after Live Activity start.
    repo._devices["dev_enc"].name = "Renamed Encrypted Mac"
    ack_enc = await service.notify_from_device(
        authenticated_device_id="dev_enc",
        req=PushNotificationRequest(
            device_id="dev_enc",
            event_type="approval",
            session_id="ignored",
            title="ignored",
        ),
    )
    assert ack_enc.queued == 1
    assert ack_enc.content_stripped is True
    enc_job = await redis_store.pop_push_job()
    assert enc_job is not None
    assert enc_job["platform"] == "ios_live_activity"
    assert enc_job["encrypted_device"] is True
    assert enc_job["session_id"] is None
    assert enc_job["live_activity"]["device_name"] == "Renamed Encrypted Mac"

    # 6. Explicit unregister works cleanly
    assert await service.unregister_live_activity_token(user_id="u1", activity_id="act-enc-1") is True
    assert await service.unregister_live_activity_token(user_id="u1", activity_id="act-enc-1") is False
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_apns_sender_prunes_topic_mismatch_without_wiping_on_server_misconfig() -> None:
    cfg = ApnsConfig(
        key_id="KEY1234567",
        team_id="UM3Z9G5DNH",
        bundle_id="com.agentsanywhere.app",
        private_key_pem=_generate_p8_pem(),
        environment="production",
    )

    def _env(*, client_id: str, token: str, platform: str = "ios") -> PushDeliveryEnvelope:
        return PushDeliveryEnvelope(
            job_id=f"job_{client_id}",
            client_id=client_id,
            platform=platform,
            push_token=token,
            device_id="dev_1",
            event_type="approval",
            encrypted_device=False,
            title="Approve",
            body="Run tests",
            session_id="s1",
            attempt=1,
        )

    # 1. Classification check across APNs reason codes
    responses = [
        httpx.Response(400, json={"reason": "DeviceTokenNotForTopic"}),
        httpx.Response(400, json={"reason": "MissingDeviceToken"}),
        httpx.Response(400, json={"reason": "BadDeviceToken"}),
        httpx.Response(410, json={"reason": "Unregistered"}),
        httpx.Response(400, json={"reason": "TopicDisallowed"}),
    ]

    async def _classify_handler(_request: httpx.Request) -> httpx.Response:
        return responses.pop(0)

    async with httpx.AsyncClient(transport=httpx.MockTransport(_classify_handler)) as client:
        sender = ApnsSender(cfg, http_client=client)
        for expected_reason in ("DeviceTokenNotForTopic", "MissingDeviceToken", "BadDeviceToken", "Unregistered"):
            with pytest.raises(PushTokenInvalidError, match=expected_reason):
                await sender.send(_env(client_id="c_old", token="old_token"))
        # Server-level misconfig must NOT raise PushTokenInvalidError (must stay PushPermanentError).
        with pytest.raises(PushPermanentError, match="TopicDisallowed"):
            await sender.send(_env(client_id="c_valid", token="valid_token"))

    # 2. End-to-end PushRetryWorker: stale old-bundle-ID client & Live Activity tokens are pruned on
    #    DeviceTokenNotForTopic, valid new-bundle-ID client still receives 200, and TopicDisallowed keeps tokens intact.
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)

    class _FakeTokenStore:
        def __init__(self) -> None:
            self.tokens: dict[str, str] = {
                "cli_old_bundle": "tok_old_dev_v3",
                "cli_new_bundle": "tok_new_app",
                "cli_disallowed": "tok_keep_me",
            }

        async def clear_client_push_token(self, *, client_id: str, push_token: str) -> bool:
            if self.tokens.get(client_id) == push_token:
                del self.tokens[client_id]
                return True
            return False

    token_store = _FakeTokenStore()
    delivered_tokens: list[str] = []

    async def _worker_handler(request: httpx.Request) -> httpx.Response:
        tok = str(request.url).rsplit("/", 1)[-1]
        if tok in ("tok_old_dev_v3", "tok_la_old_bundle"):
            return httpx.Response(400, json={"reason": "DeviceTokenNotForTopic"})
        if tok == "tok_keep_me":
            return httpx.Response(400, json={"reason": "TopicDisallowed"})
        delivered_tokens.append(tok)
        return httpx.Response(200)

    await redis_store.upsert_live_activity(
        user_id="u1",
        activity_id="act_old_bundle",
        record={
            "user_id": "u1",
            "client_id": "cli_old_bundle",
            "activity_id": "act_old_bundle",
            "push_token": "tok_la_old_bundle",
            "device_id": "dev_1",
            "session_id": "s1",
            "encrypted": False,
            "device_name": "Mac",
            "title": "Task",
            "apns_environment": "production",
        },
    )

    for job_id, cid, plat, tok, la in (
        ("j1", "cli_old_bundle", "ios", "tok_old_dev_v3", None),
        ("j2", "cli_new_bundle", "ios", "tok_new_app", None),
        (
            "j3",
            "cli_old_bundle",
            "ios_live_activity",
            "tok_la_old_bundle",
            {"user_id": "u1", "activity_id": "act_old_bundle", "device_name": "Mac", "apns_environment": "production"},
        ),
        ("j4", "cli_disallowed", "ios", "tok_keep_me", None),
    ):
        await redis_store.enqueue_push_job(
            {
                "job_id": job_id,
                "client_id": cid,
                "platform": plat,
                "push_token": tok,
                "device_id": "dev_1",
                "event_type": "approval",
                "encrypted_device": False,
                "title": "Approve",
                "body": "Run tests",
                "session_id": "s1",
                "live_activity": la,
                "attempt": 0,
            }
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(_worker_handler)) as client:
        sender = ApnsSender(cfg, http_client=client)
        worker = PushRetryWorker(redis_store, sender, token_store=token_store)
        while await worker.process_once(promote_due=False):
            pass

    assert delivered_tokens == ["tok_new_app"]
    assert "cli_old_bundle" not in token_store.tokens
    assert token_store.tokens["cli_new_bundle"] == "tok_new_app"
    assert token_store.tokens["cli_disallowed"] == "tok_keep_me"
    assert await redis_store.list_live_activities(user_id="u1", device_id="dev_1", session_id="s1") == []
    await fake_redis.aclose()


def test_build_apns_live_activity_payload_progress_and_interrupted() -> None:
    now = 1_797_030_500.0
    base_la = {
        "user_id": "u1",
        "activity_id": "act_prog_1",
        "device_name": "Mac Studio",
        "encrypted": False,
        "title": "重构推送队列",
        "detail": "正在执行：运行单元测试",
        "started_at_epoch": 1_797_030_000.0,
        "todo_done": 2,
        "todo_total": 5,
        "apns_environment": "production",
    }

    env_progress = PushDeliveryEnvelope(
        job_id="push_la_prog",
        client_id="ios-client-1",
        platform="ios_live_activity",
        push_token="deadbeef03",
        device_id="dev_1",
        event_type="progress",
        encrypted_device=False,
        title="Fallback",
        body=None,
        session_id="sess_1",
        attempt=1,
        live_activity=base_la,
    )
    prog_payload = build_apns_live_activity_payload(env_progress, now_unix=now)
    assert prog_payload["aps"]["event"] == "update"
    assert "dismissal-date" not in prog_payload["aps"]
    prog_cs = prog_payload["aps"]["content-state"]
    assert prog_cs["phase"] == "running"
    assert prog_cs["title"] == "重构推送队列"
    assert prog_cs["detail"] == "正在执行：运行单元测试"
    assert prog_cs["todo_done"] == 2
    assert prog_cs["todo_total"] == 5
    assert prog_cs["encrypted"] is False

    env_interrupted = PushDeliveryEnvelope(
        job_id="push_la_int",
        client_id="ios-client-1",
        platform="ios_live_activity",
        push_token="deadbeef03",
        device_id="dev_1",
        event_type="interrupted",
        encrypted_device=False,
        title="Fallback",
        body="Should not appear",
        session_id="sess_1",
        attempt=1,
        live_activity=base_la,
    )
    int_payload = build_apns_live_activity_payload(env_interrupted, now_unix=now)
    assert int_payload["aps"]["event"] == "end"
    assert int_payload["aps"]["dismissal-date"] == int(now)
    int_cs = int_payload["aps"]["content-state"]
    assert int_cs["phase"] == "completed"
    assert int_cs["detail"] is None
    assert int_cs["todo_done"] == 0
    assert int_cs["todo_total"] == 0

    # Encrypted device on both progress and interrupted strictly shows only "已加密" and detail=None
    for ev_type in ("progress", "interrupted", "activity", "error"):
        enc_env = PushDeliveryEnvelope(
            job_id=f"push_la_enc_{ev_type}",
            client_id="ios-client-1",
            platform="ios_live_activity",
            push_token="deadbeef04",
            device_id="dev_enc",
            event_type=ev_type,
            encrypted_device=True,
            title="SECRET TITLE",
            body="SECRET STEP",
            session_id="secret_sess",
            attempt=1,
            live_activity={**base_la, "encrypted": True, "detail": "SECRET DETAIL"},
        )
        enc_payload = build_apns_live_activity_payload(enc_env, now_unix=now)
        enc_cs = enc_payload["aps"]["content-state"]
        assert enc_cs["title"] == "已加密"
        assert enc_cs["detail"] is None
        assert enc_cs["todo_done"] == 0
        assert enc_cs["todo_total"] == 0
        assert enc_cs["encrypted"] is True
        if ev_type == "interrupted":
            assert enc_payload["aps"]["event"] == "end"
            assert enc_payload["aps"]["dismissal-date"] == int(now)


@pytest.mark.asyncio
async def test_push_service_progress_and_interrupted_live_activity_only_no_alert_fanout() -> None:
    @dataclass
    class _FakeClient:
        id: str
        platform: str
        push_token: str

    class _RepoWithClients(_FakeRepo):
        async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
            return [
                _FakeClient(id="ios_alert_1", platform="ios", push_token="ios_alert_tok"),
                _FakeClient(id="android_1", platform="android", push_token="jpush_reg_1"),
                _FakeClient(id="web_1", platform="web", push_token='{"endpoint":"https://example.test"}'),
            ]

    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _RepoWithClients(
        {
            "dev_norm": _FakeDevice(id="dev_norm", user_id="u1", name="Mac Studio", mode_hint="normal"),
            "dev_enc": _FakeDevice(id="dev_enc", user_id="u1", name="Secret Mac", mode_hint="encrypted"),
        }
    )
    # Non-zero dedup window verifies sequential progress steps & interrupted are never swallowed.
    service = PushService(repo=repo, redis_store=redis_store, dedup_window_seconds=5)  # type: ignore[arg-type]

    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-prog-1",
            push_token="token_la_prog_1",
            device_id="dev_norm",
            session_id="sess-99",
            encrypted=False,
            device_name="Mac Studio",
            title="修复灵动岛进度",
            todo_done=0,
            todo_total=4,
            apns_environment="production",
        ),
    )

    # 1. Progress 1/4: must ONLY queue ios_live_activity (zero alert clients!) and persist todo counts to Redis.
    ack1 = await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="progress",
            session_id="sess-99",
            todo_done=1,
            todo_total=4,
            detail="分析服务端推送队列",
        ),
    )
    assert ack1.queued == 1
    job1 = await redis_store.pop_push_job()
    assert job1 is not None
    assert job1["platform"] == "ios_live_activity"
    assert job1["event_type"] == "progress"
    assert job1["live_activity"]["todo_done"] == 1
    assert job1["live_activity"]["todo_total"] == 4
    assert job1["live_activity"]["detail"] == "分析服务端推送队列"
    assert await redis_store.pop_push_job() is None

    # Redis record is refreshed so subsequent approval/completion carries updated todo_done/todo_total.
    stored = await redis_store.list_live_activities(user_id="u1", device_id="dev_norm", session_id="sess-99")
    assert len(stored) == 1
    assert stored[0]["todo_done"] == 1
    assert stored[0]["todo_total"] == 4

    # 2. Progress 2/4 immediately within 5s dedup window must NOT be swallowed because counters changed.
    ack2 = await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="progress",
            session_id="sess-99",
            todo_done=2,
            todo_total=4,
            detail="编写单元测试",
        ),
    )
    assert ack2.queued == 1
    job2 = await redis_store.pop_push_job()
    assert job2 is not None and job2["live_activity"]["todo_done"] == 2

    # 3. Duplicate progress 2/4 with identical detail within 5s IS deduplicated.
    ack_dup = await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="progress",
            session_id="sess-99",
            todo_done=2,
            todo_total=4,
            detail="编写单元测试",
        ),
    )
    assert ack_dup.queued == 0

    # 4. Cross-device manual interrupt: zero alert pushes, immediate end Live Activity push, and Redis record deleted.
    ack_int = await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="interrupted",
            session_id="sess-99",
        ),
    )
    assert ack_int.queued == 1
    job_int = await redis_store.pop_push_job()
    assert job_int is not None
    assert job_int["platform"] == "ios_live_activity"
    assert job_int["event_type"] == "interrupted"
    assert await redis_store.pop_push_job() is None
    assert await redis_store.list_live_activities(user_id="u1", device_id="dev_norm", session_id="sess-99") == []

    # 5. Encrypted device progress/interrupted strips all fields and never leaks plaintext.
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-enc-2",
            push_token="token_la_enc_2",
            device_id="dev_enc",
            encrypted=True,
            device_name="Secret Mac",
        ),
    )
    ack_enc_prog = await service.notify_from_device(
        authenticated_device_id="dev_enc",
        req=PushNotificationRequest(
            device_id="dev_enc",
            event_type="progress",
            session_id="secret-session",
            todo_done=3,
            todo_total=5,
            detail="SECRET STEP",
        ),
    )
    assert ack_enc_prog.queued == 1
    assert ack_enc_prog.content_stripped is True
    job_enc = await redis_store.pop_push_job()
    assert job_enc is not None
    assert job_enc["platform"] == "ios_live_activity"
    assert job_enc["session_id"] is None
    assert job_enc["live_activity"]["todo_done"] == 0
    assert job_enc["live_activity"]["todo_total"] == 0
    assert job_enc["live_activity"]["detail"] is None

    ack_enc_int = await service.notify_from_device(
        authenticated_device_id="dev_enc",
        req=PushNotificationRequest(device_id="dev_enc", event_type="interrupted"),
    )
    assert ack_enc_int.queued == 1
    assert await redis_store.list_live_activities(user_id="u1", device_id="dev_enc", session_id=None) == []

    # 6. Backward compatibility: legacy payload omitting todo_done/todo_total/detail/actor_role parses cleanly.
    legacy_req = PushNotificationRequest.model_validate(
        {"device_id": "dev_norm", "event_type": "activity", "session_id": "sess-old", "title": "Done"}
    )
    assert legacy_req.todo_done is None
    assert legacy_req.todo_total is None
    assert legacy_req.detail is None
    assert legacy_req.actor_role is None
    await fake_redis.aclose()


def test_put_live_activity_token_request_backward_compat_and_expansion_fields() -> None:
    legacy = PutLiveActivityTokenRequest.model_validate(
        {
            "client_id": "ios-legacy",
            "activity_id": "act-legacy",
            "push_token": "tok_legacy",
            "device_id": "dev_1",
        }
    )
    assert legacy.expand_on_progress is False
    assert legacy.expand_on_alerts is False
    assert legacy.alert_sound_enabled is True

    modern = PutLiveActivityTokenRequest.model_validate(
        {
            "client_id": "ios-new",
            "activity_id": "act-new",
            "push_token": "tok_new",
            "device_id": "dev_1",
            "expand_on_progress": True,
            "expand_on_alerts": True,
            "alert_sound_enabled": False,
        }
    )
    assert modern.expand_on_progress is True
    assert modern.expand_on_alerts is True
    assert modern.alert_sound_enabled is False


def test_build_apns_live_activity_payload_alerts_overrides_and_e2ee_redline() -> None:
    now = 1_797_031_000.0
    base_la = {
        "user_id": "u1",
        "activity_id": "act_expand",
        "device_name": "Mac Studio",
        "encrypted": False,
        "title": "优化灵动岛展开",
        "started_at_epoch": 1_797_030_800.0,
        "todo_done": 3,
        "todo_total": 3,
    }

    # Step 1 override ("update") attaches aps.alert and omits dismissal-date
    env_step1 = PushDeliveryEnvelope(
        job_id="push_la_step1",
        client_id="ios-1",
        platform="ios_live_activity",
        push_token="tok_1",
        device_id="dev_1",
        event_type="activity",
        encrypted_device=False,
        title="完成",
        body="所有测试已通过",
        session_id="sess_1",
        attempt=1,
        live_activity={
            **base_la,
            "apns_event_override": "update",
            "alert": {
                "title": "回复已完成",
                "body": "优化灵动岛展开 · Mac Studio",
                "sound": "default",
            },
        },
    )
    p1 = build_apns_live_activity_payload(env_step1, now_unix=now)
    assert p1["aps"]["event"] == "update"
    assert "dismissal-date" not in p1["aps"]
    assert p1["aps"]["content-state"]["phase"] == "completed"
    assert p1["aps"]["alert"] == {
        "title": "回复已完成",
        "body": "优化灵动岛展开 · Mac Studio",
        "sound": "default",
    }

    # Step 2 override ("end") strictly omits aps.alert even if a job erroneously included it
    env_step2 = PushDeliveryEnvelope(
        job_id="push_la_step2",
        client_id="ios-1",
        platform="ios_live_activity",
        push_token="tok_1",
        device_id="dev_1",
        event_type="activity",
        encrypted_device=False,
        title="完成",
        body="所有测试已通过",
        session_id="sess_1",
        attempt=1,
        live_activity={
            **base_la,
            "apns_event_override": "end",
            "alert": {"title": "MUST NOT APPEAR", "body": "NOPE", "sound": "default"},
        },
    )
    p2 = build_apns_live_activity_payload(env_step2, now_unix=now)
    assert p2["aps"]["event"] == "end"
    assert "alert" not in p2["aps"]
    assert p2["aps"]["dismissal-date"] == int(now) + LIVE_ACTIVITY_DISMISS_AFTER_SECONDS

    # Encrypted device rebuilds aps.alert from fixed constants (never leaks plaintext) and blocks progress alert
    env_enc_alert = PushDeliveryEnvelope(
        job_id="push_la_enc_alert",
        client_id="ios-1",
        platform="ios_live_activity",
        push_token="tok_enc",
        device_id="dev_enc",
        event_type="error",
        encrypted_device=True,
        title="LEAKED TITLE",
        body="LEAKED BODY",
        session_id="secret-session",
        attempt=1,
        live_activity={
            **base_la,
            "encrypted": True,
            "apns_event_override": "update",
            "alert": {"title": "LEAKED ALERT", "body": "SECRET ERROR", "sound": LIVE_ACTIVITY_SILENT_SOUND},
        },
    )
    p_enc = build_apns_live_activity_payload(env_enc_alert, now_unix=now)
    assert p_enc["aps"]["event"] == "update"
    assert p_enc["aps"]["content-state"]["title"] == "已加密"
    assert p_enc["aps"]["alert"] == {
        "title": ENCRYPTED_PUSH_TITLE,
        "body": GENERIC_ENCRYPTED_ALERTS["error"],
        "sound": LIVE_ACTIVITY_SILENT_SOUND,
    }

    env_enc_prog = PushDeliveryEnvelope(
        job_id="push_la_enc_prog",
        client_id="ios-1",
        platform="ios_live_activity",
        push_token="tok_enc",
        device_id="dev_enc",
        event_type="progress",
        encrypted_device=True,
        title="LEAKED",
        body="LEAKED",
        session_id="secret",
        attempt=1,
        live_activity={
            **base_la,
            "encrypted": True,
            "alert": {"title": "1/3 · SECRET", "body": "SECRET", "sound": LIVE_ACTIVITY_SILENT_SOUND},
        },
    )
    p_enc_prog = build_apns_live_activity_payload(env_enc_prog, now_unix=now)
    assert "alert" not in p_enc_prog["aps"]


@pytest.mark.asyncio
async def test_push_service_auto_expand_dedup_two_step_end_and_stale_guard() -> None:
    @dataclass
    class _FakeClient:
        id: str
        platform: str
        push_token: str

    class _RepoWithClients(_FakeRepo):
        async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
            return [
                _FakeClient(id="ios-island", platform="ios", push_token="ios_alert_island"),
                _FakeClient(id="ios-legacy", platform="ios", push_token="ios_alert_legacy"),
                _FakeClient(id="ipad-1", platform="ios", push_token="ipad_alert_tok"),
                _FakeClient(id="android-1", platform="android", push_token="android_tok"),
                _FakeClient(id="web-1", platform="web", push_token='{"endpoint":"https://example.test"}'),
            ]

    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _RepoWithClients(
        {
            "dev_norm": _FakeDevice(id="dev_norm", user_id="u1", name="Mac Studio", mode_hint="normal"),
        }
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=0,
    )

    # Register modern iOS Live Activity (expand_on_alerts=True, sound=False) and legacy iOS Live Activity (expand_on_alerts=False)
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-island",
            activity_id="act-island-1",
            push_token="la_tok_island",
            device_id="dev_norm",
            session_id="sess-1",
            device_name="Mac Studio",
            title="修复推送延迟",
            todo_done=1,
            todo_total=3,
            expand_on_alerts=True,
            alert_sound_enabled=False,
        ),
    )
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-legacy",
            activity_id="act-legacy-1",
            push_token="la_tok_legacy",
            device_id="dev_norm",
            session_id="sess-1",
            device_name="Mac Studio",
            title="修复推送延迟",
        ),
    )

    # 1. Approval: `ios-island` normal push is suppressed; other 4 clients still receive normal pushes;
    #    `act-island-1` gets silent alert (`aa-silent.caf`), while `act-legacy-1` gets no alert.
    ack_appr = await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="approval",
            session_id="sess-1",
            title="审批请求",
            body="允许运行 pytest？",
        ),
    )
    assert ack_appr.queued == 6  # 4 normal clients + 2 Live Activities
    jobs_appr: list[dict[str, Any]] = []
    while (j := await redis_store.pop_push_job()) is not None:
        jobs_appr.append(j)
    normal_ids = {j["client_id"] for j in jobs_appr if j["platform"] != "ios_live_activity"}
    assert normal_ids == {"ios-legacy", "ipad-1", "android-1", "web-1"}
    la_by_id = {j["live_activity"]["activity_id"]: j for j in jobs_appr if j["platform"] == "ios_live_activity"}
    assert la_by_id["act-island-1"]["live_activity"]["alert"] == {
        "title": "等待确认",
        "body": "允许运行 pytest？",
        "sound": LIVE_ACTIVITY_SILENT_SOUND,
    }
    assert "alert" not in la_by_id["act-legacy-1"]["live_activity"]

    # 2. Completion (`activity`): two-step flow for `act-island-1` (Step 1 `update`+alert enqueued on v2 queue;
    #    Step 2 delayed `end` is scheduled ONLY after Step 1 succeeds), legacy single-step `end` for `act-legacy-1`.
    before_ts = time.time()
    ack_done = await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="activity",
            session_id="sess-1",
            title="回复完成",
        ),
    )
    assert ack_done.queued == 6
    lengths = await redis_store.push_queue_lengths()
    assert lengths["ready"] == 6
    assert lengths["delayed"] == 0  # Step 2 `end` is not scheduled until Step 1 succeeds!
    # Rolling-upgrade isolation (P1-4/P1-6): all Live Activity jobs live on PUSH_V2_READY_KEY, invisible to old workers.
    assert await fake_redis.llen(PUSH_V2_READY_KEY) == 2
    assert await fake_redis.llen(PUSH_READY_KEY) == 4

    sent: list[tuple[PushDeliveryEnvelope, dict[str, Any]]] = []

    class _CaptureProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            if envelope.platform == "ios_live_activity":
                sent.append((envelope, build_apns_live_activity_payload(envelope, now_unix=before_ts + 6.0)))

    worker = PushRetryWorker(redis_store, _CaptureProvider())
    # Process all 6 ready jobs (including Step 1 `update` for act-island-1 and single-step `end` for act-legacy-1).
    while await worker.process_once(now_unix=before_ts, promote_due=False):
        pass
    sent_by_act = {env.live_activity["activity_id"]: (env, pl) for env, pl in sent if env.live_activity}
    assert sent_by_act["act-island-1"][0].live_activity["apns_event_override"] == "update"
    assert sent_by_act["act-island-1"][1]["aps"]["event"] == "update"
    assert sent_by_act["act-island-1"][1]["aps"]["alert"]["title"] == "回复已完成"
    assert "apns_event_override" not in sent_by_act["act-legacy-1"][0].live_activity
    assert sent_by_act["act-legacy-1"][1]["aps"]["event"] == "end"
    # Now Step 2 delayed `end` is scheduled on PUSH_V2_DELAYED_KEY!
    assert await fake_redis.zcard(PUSH_V2_DELAYED_KEY) == 1
    assert await fake_redis.zcard(PUSH_DELAYED_KEY) == 0

    sent.clear()
    assert await worker.process_once(now_unix=before_ts + 1.0, promote_due=True) is False
    assert await worker.process_once(now_unix=before_ts + LIVE_ACTIVITY_DELAYED_END_SECONDS + 1.0, promote_due=True) is True
    assert len(sent) == 1
    assert sent[0][0].live_activity is not None
    assert sent[0][0].live_activity["apns_event_override"] == "end"
    assert sent[0][1]["aps"]["event"] == "end"
    assert "alert" not in sent[0][1]["aps"]
    assert await redis_store.get_live_activity(user_id="u1", activity_id="act-island-1") is None

    # 3. Race guard: re-register `act-island-2`, emit `error` and deliver Step 1 (which schedules delayed `end`),
    #    then emit `progress` within 5s for a resumed turn -> stale delayed `end` MUST be skipped and Redis record kept!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-island",
            activity_id="act-island-2",
            push_token="la_tok_island_2",
            device_id="dev_norm",
            session_id="sess-2",
            device_name="Mac Studio",
            title="新回合竞态测试",
            expand_on_alerts=True,
        ),
    )
    err_ts = time.time()
    await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="error",
            session_id="sess-2",
            title="执行出错",
            body="网络超时",
        ),
    )
    # Deliver Step 1 so delayed `end` is scheduled
    while await worker.process_once(now_unix=err_ts, promote_due=False):
        pass
    assert (await redis_store.push_queue_lengths())["delayed"] == 1

    # New turn starts within 5s -> `progress` bumps `activity_version`
    await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="progress",
            session_id="sess-2",
            todo_done=1,
            todo_total=2,
            detail="重新执行",
        ),
    )
    while await redis_store.pop_push_job() is not None:
        pass

    sent.clear()
    # Promote delayed `end` -> worker pops it, sees version mismatch, skips sending, and keeps Redis record intact!
    assert await worker.process_once(now_unix=err_ts + LIVE_ACTIVITY_DELAYED_END_SECONDS + 1.0, promote_due=True) is True
    assert sent == []
    still_alive = await redis_store.get_live_activity(user_id="u1", activity_id="act-island-2")
    assert still_alive is not None
    assert still_alive["todo_done"] == 1

    # 4. Unrelated session on same Mac: `ios-island` is NOT suppressed because its Live Activity tracks `sess-2`.
    await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="activity",
            session_id="sess-unrelated",
            title="另一个会话完成",
        ),
    )
    unrelated_clients: set[str] = set()
    while (j := await redis_store.pop_push_job()) is not None:
        if j["platform"] != "ios_live_activity":
            unrelated_clients.add(j["client_id"])
    assert "ios-island" in unrelated_clients

    # 5. Safety fallback: when `apns_live_activity_enabled=False`, `ios-island` normal push is NOT suppressed.
    service_no_la = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=False,
        dedup_window_seconds=0,
    )
    await service_no_la.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="approval",
            session_id="sess-2",
            title="审批",
        ),
    )
    fallback_clients: set[str] = set()
    while (j := await redis_store.pop_push_job()) is not None:
        if j["platform"] != "ios_live_activity":
            fallback_clients.add(j["client_id"])
    assert "ios-island" in fallback_clients
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_push_service_progress_silent_alert_cooldown_and_e2ee() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _FakeRepo(
        {
            "dev_norm": _FakeDevice(id="dev_norm", user_id="u1", name="Mac Studio", mode_hint="normal"),
            "dev_enc": _FakeDevice(id="dev_enc", user_id="u1", name="Secret Mac", mode_hint="encrypted"),
        }
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=0,
    )

    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-prog-alert",
            push_token="tok_prog_alert",
            device_id="dev_norm",
            session_id="sess-prog",
            device_name="Mac Studio",
            title="自动部署流水线",
            todo_done=0,
            todo_total=4,
            expand_on_progress=True,
        ),
    )

    # 1. Counter changes 0/4 -> 1/4: attaches silent alert (`aa-silent.caf`)
    await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="progress",
            session_id="sess-prog",
            todo_done=1,
            todo_total=4,
            detail="构建容器镜像",
        ),
    )
    j1 = await redis_store.pop_push_job()
    assert j1 is not None
    assert j1["live_activity"]["alert"] == {
        "title": "1/4 · 自动部署流水线",
        "body": "构建容器镜像",
        "sound": LIVE_ACTIVITY_SILENT_SOUND,
    }

    # 2. Detail-only tweak (still 1/4): silent content-state update WITHOUT alert
    await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="progress",
            session_id="sess-prog",
            todo_done=1,
            todo_total=4,
            detail="推送镜像层",
        ),
    )
    j2 = await redis_store.pop_push_job()
    assert j2 is not None
    assert "alert" not in j2["live_activity"]
    assert j2["live_activity"]["detail"] == "推送镜像层"

    # 3. Counter advances 1/4 -> 2/4 within 5s cooldown: NO alert, but todo_done=2 persisted
    await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="progress",
            session_id="sess-prog",
            todo_done=2,
            todo_total=4,
            detail="运行冒烟测试",
        ),
    )
    j3 = await redis_store.pop_push_job()
    assert j3 is not None
    assert "alert" not in j3["live_activity"]
    assert j3["live_activity"]["todo_done"] == 2

    # 4. After cooldown expires, 2/4 -> 3/4 attaches silent alert again
    await fake_redis.delete(redis_store._live_activity_progress_alert_cooldown_key("u1", "act-prog-alert"))
    await service.notify_from_device(
        authenticated_device_id="dev_norm",
        req=PushNotificationRequest(
            device_id="dev_norm",
            event_type="progress",
            session_id="sess-prog",
            todo_done=3,
            todo_total=4,
            detail="切换流量",
        ),
    )
    j4 = await redis_store.pop_push_job()
    assert j4 is not None
    assert j4["live_activity"]["alert"]["title"] == "3/4 · 自动部署流水线"
    assert j4["live_activity"]["alert"]["sound"] == LIVE_ACTIVITY_SILENT_SOUND

    # 5. Encrypted device with expand_on_progress=True never attaches progress alert, yet bumps activity_version
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-enc-prog",
            push_token="tok_enc_prog",
            device_id="dev_enc",
            encrypted=True,
            expand_on_progress=True,
            expand_on_alerts=True,
        ),
    )
    before_rec = await redis_store.get_live_activity(user_id="u1", activity_id="act-enc-prog")
    assert before_rec is not None
    v0 = before_rec["activity_version"]

    await service.notify_from_device(
        authenticated_device_id="dev_enc",
        req=PushNotificationRequest(
            device_id="dev_enc",
            event_type="progress",
            session_id="secret-sess",
            todo_done=1,
            todo_total=3,
            detail="SECRET STEP",
        ),
    )
    j_enc = await redis_store.pop_push_job()
    assert j_enc is not None
    assert "alert" not in j_enc["live_activity"]
    after_rec = await redis_store.get_live_activity(user_id="u1", activity_id="act-enc-prog")
    assert after_rec is not None
    assert after_rec["activity_version"] != v0
    assert after_rec["todo_total"] == 0
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_push_worker_run_forever_blpop_wakes_immediately() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    delivered = asyncio.Event()
    delivered_at: list[float] = []

    class _FastProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            delivered_at.append(time.monotonic())
            delivered.set()

    worker = PushRetryWorker(redis_store, _FastProvider())
    task = asyncio.create_task(worker.run_forever(poll_interval=1.0))
    try:
        # Let worker enter blocking BLPOP on empty queue
        await asyncio.sleep(0.08)
        enqueued_at = time.monotonic()
        await redis_store.enqueue_push_job(
            {
                "job_id": "job_fast_1",
                "client_id": "ios-1",
                "platform": "ios_live_activity",
                "push_token": "tok_fast",
                "device_id": "dev_1",
                "event_type": "progress",
                "encrypted_device": False,
                "title": "Fast",
                "body": None,
                "session_id": "s1",
                "live_activity": {"device_name": "Mac", "todo_done": 1, "todo_total": 2},
                "attempt": 0,
            }
        )
        await asyncio.wait_for(delivered.wait(), timeout=0.5)
        latency_ms = (delivered_at[0] - enqueued_at) * 1000
        assert latency_ms < 250, f"BLPOP push worker should wake well under 250ms, got {latency_ms:.1f}ms"
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_two_step_retry_preserves_order_and_410_triggers_fallback_without_wiping_new_token() -> None:
    @dataclass
    class _FakeClient:
        id: str
        platform: str
        push_token: str

    class _RepoOneClient(_FakeRepo):
        async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
            return [_FakeClient(id="ios-1", platform="ios", push_token="ios_normal_tok")]

    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _RepoOneClient({"dev_1": _FakeDevice(id="dev_1", user_id="u1", name="MacBook", mode_hint="normal")})
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=0,
    )

    # P1-1: Step 1 receives APNs 429 Retry-After=10 -> Step 2 `end` MUST NOT fire before Step 1 succeeds!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-order",
            push_token="tok_v1",
            device_id="dev_1",
            session_id="s1",
            title="有序两步流",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="s1", title="Done"),
    )

    events_seen: list[tuple[float, str, str, int]] = []
    fail_once = {"flag": True}

    class _RetryThenSucceedProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            override = (envelope.live_activity or {}).get("apns_event_override", "default")
            if fail_once["flag"] and override == "update":
                fail_once["flag"] = False
                raise PushRetryableError("apns 429 TooManyRequests", retry_after_seconds=10.0)
            events_seen.append((0.0, envelope.platform, str(override), envelope.attempt))

    worker = PushRetryWorker(redis_store, _RetryThenSucceedProvider())
    t0 = 1_800_000_000.0
    assert await worker.process_once(now_unix=t0, promote_due=False) is True
    assert events_seen == []
    # At t0 + 6s (past the 5s delayed-end window), NOTHING is due yet because Step 1 has not succeeded!
    assert await worker.process_once(now_unix=t0 + 6.0, promote_due=True) is False
    # At t0 + 11s, Step 1 retries and succeeds -> schedules Step 2 `end` at t0 + 16s!
    assert await worker.process_once(now_unix=t0 + 11.0, promote_due=True) is True
    assert events_seen == [(0.0, "ios_live_activity", "update", 2)]
    assert await worker.process_once(now_unix=t0 + 15.0, promote_due=True) is False
    # At t0 + 17s, Step 2 `end` fires strictly AFTER Step 1 `update`!
    assert await worker.process_once(now_unix=t0 + 17.0, promote_due=True) is True
    assert [e[2] for e in events_seen] == ["update", "end"]
    assert await redis_store.get_live_activity(user_id="u1", activity_id="act-order") is None

    # P1-2 + P1-5: Approval on dead token returns 410 -> if same activity_id re-registered with `tok_new` during
    # send(), Redis keeps `tok_new` intact AND the suppressed normal alert banner is delivered as fallback!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-410",
            push_token="tok_old",
            device_id="dev_1",
            session_id="s2",
            title="审批保底测试",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="s2",
            title="审批",
            body="执行迁移",
        ),
    )

    fallback_delivered: list[PushDeliveryEnvelope] = []

    class _RebindDuring410Provider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            if envelope.platform == "ios_live_activity":
                # Simulate iOS re-registering the same activity_id with a brand-new token while APNs call is in flight
                await service.register_live_activity_token(
                    user_id="u1",
                    req=PutLiveActivityTokenRequest(
                        client_id="ios-1",
                        activity_id="act-410",
                        push_token="tok_new",
                        device_id="dev_1",
                        session_id="s2",
                        title="审批保底测试",
                        expand_on_alerts=True,
                    ),
                )
                raise PushTokenInvalidError("apns 410 Unregistered")
            fallback_delivered.append(envelope)

    worker_410 = PushRetryWorker(redis_store, _RebindDuring410Provider())
    assert await worker_410.process_once(now_unix=t0 + 20.0, promote_due=False) is True
    # New token survived 410 cleanup!
    surviving = await redis_store.get_live_activity(user_id="u1", activity_id="act-410")
    assert surviving is not None
    assert surviving["push_token"] == "tok_new"
    # Fallback normal alert was enqueued and delivers cleanly on next pop!
    assert await worker_410.process_once(now_unix=t0 + 20.0, promote_due=False) is True
    assert len(fallback_delivered) == 1
    assert fallback_delivered[0].platform == "ios"
    assert fallback_delivered[0].client_id == "ios-1"
    assert fallback_delivered[0].event_type == "approval"
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_default_5s_dedup_preserves_live_activity_turn_transitions_and_cas_protects_rebind() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _FakeRepo({"dev_1": _FakeDevice(id="dev_1", user_id="u1", name="Mac Studio", mode_hint="normal")})
    # Production default 5-second dedup window!
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-dedup",
            push_token="tok_1",
            device_id="dev_1",
            session_id="sess-1",
            title="快速多回合",
            expand_on_alerts=True,
        ),
    )

    sent: list[tuple[str, str]] = []

    class _RecordingProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            override = (envelope.live_activity or {}).get("apns_event_override", "default")
            sent.append((envelope.event_type, str(override)))

    worker = PushRetryWorker(redis_store, _RecordingProvider())
    t0 = 1_800_001_000.0

    # 1) Turn 1 progress(1/4) -> Turn 1 activity (Step 1 delivered -> schedules delayed `end`)
    ack_p1 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1", event_type="progress", session_id="sess-1", todo_done=1, todo_total=4, detail="Step A"
        ),
    )
    assert ack_p1.queued == 1
    assert await worker.process_once(now_unix=t0, promote_due=False) is True

    ack_a1 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-1", title="Done"),
    )
    assert ack_a1.queued == 1
    assert await worker.process_once(now_unix=t0 + 1.0, promote_due=False) is True
    assert (await redis_store.push_queue_lengths())["delayed"] == 1

    # 2) Turn 2 starts within 5s with IDENTICAL progress(1/4, "Step A") -> MUST NOT be swallowed by dedup!
    ack_p2 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1", event_type="progress", session_id="sess-1", todo_done=1, todo_total=4, detail="Step A"
        ),
    )
    assert ack_p2.queued == 1
    assert await worker.process_once(now_unix=t0 + 2.0, promote_due=False) is True

    # 3) Turn 2 finishes within 5s with IDENTICAL activity("Done") -> MUST NOT be swallowed either!
    ack_a2 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-1", title="Done"),
    )
    assert ack_a2.queued == 1
    assert await worker.process_once(now_unix=t0 + 3.0, promote_due=False) is True

    # 4) Back-to-back identical `activity` duplicate immediately after IS still deduplicated!
    ack_a2_dup = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-1", title="Done"),
    )
    assert ack_a2_dup.queued == 0

    # Turn 1's delayed `end` at t0+6s is stale (skipped); Turn 2's delayed `end` at t0+8s fires cleanly!
    sent.clear()
    assert await worker.process_once(now_unix=t0 + 6.5, promote_due=True) is True
    assert sent == []
    assert await worker.process_once(now_unix=t0 + 9.0, promote_due=True) is True
    assert sent == [("activity", "end")]
    assert await redis_store.get_live_activity(user_id="u1", activity_id="act-dedup") is None

    # P1-3: CAS rejects stale overwrite if activity_id was rebound to a new token/session concurrently
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-cas",
            push_token="tok_old",
            device_id="dev_1",
            session_id="sess-A",
            expand_on_alerts=True,
        ),
    )
    old_snap = await redis_store.get_live_activity(user_id="u1", activity_id="act-cas")
    assert old_snap is not None
    # Concurrent re-registration binds act-cas to sess-B / tok_new
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-cas",
            push_token="tok_new",
            device_id="dev_1",
            session_id="sess-B",
            expand_on_alerts=True,
        ),
    )
    assert (
        await redis_store.cas_update_live_activity(
            user_id="u1",
            activity_id="act-cas",
            expected_push_token="tok_old",
            expected_version=old_snap["activity_version"],
            expected_session_id="sess-A",
            check_session_id=True,
            new_record={**old_snap, "activity_version": "stale_write"},
        )
        is False
    )
    cur = await redis_store.get_live_activity(user_id="u1", activity_id="act-cas")
    assert cur is not None
    assert cur["push_token"] == "tok_new"
    assert cur["session_id"] == "sess-B"
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_e2ee_malformed_job_sanitization_cancel_requeue_single_alert_per_client_and_category_toggles() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)

    # P2-1: Malformed encrypted job carrying plaintext must be scrubbed BEFORE retry ZSET and dead-letter queue!
    malformed_enc_job = {
        "schema_version": 2,
        "job_id": "job_bad_enc",
        "client_id": "ios-1",
        "platform": "ios_live_activity",
        "push_token": "tok_enc",
        "device_id": "dev_enc",
        "event_type": "approval",
        "encrypted_device": True,
        "title": "TOP_SECRET_TITLE",
        "body": "TOP_SECRET_BODY",
        "session_id": "TOP_SECRET_SESSION",
        "agent_id": "TOP_SECRET_AGENT",
        "live_activity": {
            "user_id": "u1",
            "activity_id": "act_enc",
            "device_name": "Secret Mac",
            "encrypted": True,
            "title": "TOP_SECRET_LA_TITLE",
            "detail": "TOP_SECRET_DETAIL",
            "todo_done": 3,
            "todo_total": 5,
            "alert": {"title": "TOP_SECRET_ALERT", "body": "TOP_SECRET_ALERT_BODY", "sound": "default"},
        },
        "fallback_alert_job": {
            "job_id": "job_fb_enc",
            "client_id": "ios-1",
            "platform": "ios",
            "push_token": "ios_tok",
            "device_id": "dev_enc",
            "event_type": "approval",
            "encrypted_device": True,
            "title": "TOP_SECRET_FB_TITLE",
            "body": "TOP_SECRET_FB_BODY",
            "session_id": "TOP_SECRET_FB_SESS",
            "attempt": 0,
        },
        "attempt": 0,
    }

    class _AlwaysRetryable:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            raise PushRetryableError("temp error")

    await redis_store.enqueue_push_job(malformed_enc_job)
    w_retry = PushRetryWorker(redis_store, _AlwaysRetryable(), max_attempts=2)
    assert await w_retry.process_once(now_unix=1000.0, promote_due=False) is True
    delayed_raw = await fake_redis.zrange(PUSH_V2_DELAYED_KEY, 0, -1)
    assert len(delayed_raw) == 1
    assert b"TOP_SECRET" not in delayed_raw[0]

    # Exhaust retries -> dead-letter AND enqueued fallback must also have ZERO plaintext!
    assert await w_retry.process_once(now_unix=1010.0, promote_due=True) is True
    dead_raw = await fake_redis.lrange(PUSH_DEAD_KEY, 0, -1)
    assert len(dead_raw) == 1
    assert b"TOP_SECRET" not in dead_raw[0]
    fb_raw = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
    assert len(fb_raw) == 1
    assert b"TOP_SECRET" not in fb_raw[0]
    await fake_redis.flushdb()

    # P2-2: CancelledError during provider.send() re-queues the in-flight job so it is never lost
    class _CancellingProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            raise asyncio.CancelledError

    await redis_store.enqueue_push_job(
        {
            "schema_version": 2,
            "job_id": "job_cancel_me",
            "client_id": "ios-1",
            "platform": "ios_live_activity",
            "push_token": "tok_c",
            "device_id": "dev_1",
            "event_type": "activity",
            "encrypted_device": False,
            "title": "Done",
            "body": None,
            "session_id": "s1",
            "live_activity": {"user_id": "u1", "activity_id": "act_c", "device_name": "Mac"},
            "attempt": 0,
        }
    )
    w_cancel = PushRetryWorker(redis_store, _CancellingProvider())
    with pytest.raises(asyncio.CancelledError):
        await w_cancel.process_once(promote_due=False)
    assert (await redis_store.push_queue_lengths())["ready"] == 1
    recovered = await redis_store.pop_push_job()
    assert recovered is not None and recovered["job_id"] == "job_cancel_me"

    # P2-3 + P2-4: Same client with 2 matching Live Activities rings at most ONCE, AND per-category toggles work!
    repo = _FakeRepo({"dev_enc": _FakeDevice(id="dev_enc", user_id="u1", name="Mac", mode_hint="encrypted")})
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=0,
    )
    for aid, tok in (("act_multi_1", "tok_m1"), ("act_multi_2", "tok_m2")):
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-same",
                activity_id=aid,
                push_token=tok,
                device_id="dev_enc",
                encrypted=True,
                expand_on_alerts=True,
                expand_on_approval=True,
                expand_on_complete=False,
                expand_on_error=True,
            ),
        )
    # Approval: both activities update, ONLY ONE carries `alert`!
    await service.notify_from_device(
        authenticated_device_id="dev_enc",
        req=PushNotificationRequest(device_id="dev_enc", event_type="approval"),
    )
    appr_jobs = []
    while (j := await redis_store.pop_push_job()) is not None:
        appr_jobs.append(j)
    assert len(appr_jobs) == 2
    assert sum(1 for j in appr_jobs if "alert" in j["live_activity"]) == 1

    # Activity (`expand_on_complete=False`): neither attaches `alert` nor uses two-step `update`!
    await service.notify_from_device(
        authenticated_device_id="dev_enc",
        req=PushNotificationRequest(device_id="dev_enc", event_type="activity"),
    )
    done_jobs = []
    while (j := await redis_store.pop_push_job()) is not None:
        done_jobs.append(j)
    assert len(done_jobs) == 2
    assert all("alert" not in j["live_activity"] for j in done_jobs)
    assert all("apns_event_override" not in j["live_activity"] for j in done_jobs)
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_round2_edge_races_stale_alert_fallback_smembers_rebind_interrupted_clock_and_v2_lease() -> None:
    @dataclass
    class _FakeClient:
        id: str
        platform: str
        push_token: str

    class _RepoOne(_FakeRepo):
        async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
            return [_FakeClient(id="ios-1", platform="ios", push_token="ios_normal_tok")]

    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _RepoOne(
        {
            "dev_1": _FakeDevice(id="dev_1", user_id="u1", name="Mac Studio", mode_hint="normal"),
        }
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    # 1) P1-1: approval enqueued, then iOS refreshes token A -> B before worker consumes -> fallback normal alert fires!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-refresh",
            push_token="tok_A",
            device_id="dev_1",
            session_id="sess-1",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="sess-1",
            title="审批",
            body="允许部署",
        ),
    )
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-refresh",
            push_token="tok_B",
            device_id="dev_1",
            session_id="sess-1",
            expand_on_alerts=True,
        ),
    )
    delivered: list[PushDeliveryEnvelope] = []

    class _RecProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            delivered.append(envelope)

    w = PushRetryWorker(redis_store, _RecProvider())
    assert await w.process_once(promote_due=False) is True  # stale LA skipped & enqueues fallback
    assert delivered == []
    assert await w.process_once(promote_due=False) is True  # fallback normal alert delivered!
    assert len(delivered) == 1
    assert delivered[0].platform == "ios"
    assert delivered[0].client_id == "ios-1"
    await fake_redis.flushdb()

    # 2) P1-2: Stale SMEMBERS index pointing to an activity rebound to sess-B MUST NOT be returned for sess-A!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-rebound",
            push_token="tok_B",
            device_id="dev_1",
            session_id="sess-B",
            expand_on_alerts=True,
        ),
    )
    # Simulate stale membership left in sess-A's index set
    await fake_redis.sadd(redis_store._live_activity_index_key("u1", "dev_1", "sess-A"), "act-rebound")
    matched_a = await redis_store.list_live_activities(user_id="u1", device_id="dev_1", session_id="sess-A")
    assert matched_a == []
    assert await fake_redis.sismember(redis_store._live_activity_index_key("u1", "dev_1", "sess-A"), "act-rebound") == 0
    await fake_redis.flushdb()

    # 3) P1-3 + P1-4: interrupted -> re-register same activity_id -> progress -> stale interrupted MUST NOT send `end`!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-int-race",
            push_token="tok_same",
            device_id="dev_1",
            session_id="sess-1",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="interrupted", session_id="sess-1"),
    )
    # All Live Activity jobs (including interrupted) go strictly to v2 queue
    assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
    assert await fake_redis.llen(PUSH_READY_KEY) == 0

    # Re-register same activity_id for a new turn before worker consumes interrupted
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-int-race",
            push_token="tok_same",
            device_id="dev_1",
            session_id="sess-1",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1", event_type="progress", session_id="sess-1", todo_done=1, todo_total=2, detail="Go"
        ),
    )
    delivered.clear()
    while await w.process_once(promote_due=False):
        pass
    assert [e.event_type for e in delivered] == ["progress"]
    assert await redis_store.get_live_activity(user_id="u1", activity_id="act-int-race") is not None
    await fake_redis.flushdb()

    # 4) P1-5: Normal device + encrypted Live Activity scrubs fallback_alert_job BEFORE writing to Redis!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-enc-mode-mismatch",
            push_token="tok_enc",
            device_id="dev_1",
            encrypted=True,
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="SECRET-SESS",
            title="SECRET-TITLE",
            body="SECRET-BODY",
            agent_id="SECRET-AGENT",
        ),
    )
    raw_v2 = await fake_redis.lrange(PUSH_V2_READY_KEY, 0, -1)
    assert len(raw_v2) == 1
    assert b"SECRET-" not in raw_v2[0]
    await fake_redis.flushdb()

    # 5) P2-1: `expand_on_complete=False` still updates `last_event_type`, so rapid `progress(1/4) -> activity -> progress(1/4)` works!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-cat-off",
            push_token="tok_cat",
            device_id="dev_1",
            session_id="sess-cat",
            expand_on_alerts=True,
            expand_on_complete=False,
        ),
    )
    assert (
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1", event_type="progress", session_id="sess-cat", todo_done=1, todo_total=4, detail="A"
            ),
        )
    ).queued == 1
    assert (
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-cat", title="Done"),
        )
    ).queued == 2  # 1 normal + 1 single-step LA
    rec_after_act = await redis_store.get_live_activity(user_id="u1", activity_id="act-cat-off")
    assert rec_after_act is not None and rec_after_act["last_event_type"] == "activity"
    assert (
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1", event_type="progress", session_id="sess-cat", todo_done=1, todo_total=4, detail="A"
            ),
        )
    ).queued == 1
    await fake_redis.flushdb()

    # 6) P2-2: Slow APNs send (4.5s) measures +5s delayed `end` from AFTER send finishes!
    clock_now = [2_000_000_000.0]

    class _SlowProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            clock_now[0] += 4.5

    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-slow",
            push_token="tok_slow",
            device_id="dev_1",
            session_id="sess-slow",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-slow", title="Done"),
    )
    w_slow = PushRetryWorker(redis_store, _SlowProvider(), clock=lambda: clock_now[0])
    assert await w_slow.process_once(promote_due=False) is True
    scored = await fake_redis.zrange(PUSH_V2_DELAYED_KEY, 0, -1, withscores=True)
    assert len(scored) == 1
    # Scheduled at 2_000_000_004.5 + 5.0 = 2_000_000_009.5 (NOT 2_000_000_005.0!)
    assert scored[0][1] == pytest.approx(2_000_000_009.5, abs=0.01)

    # 7) P2-4: Old worker holding `push_retry_promote` MUST NOT block new worker's independent `push_retry_promote_v2`!
    assert await redis_store.acquire_lock("push_retry_promote", ttl_seconds=5) is not None
    promote_v1 = (await redis_store.acquire_lock("push_retry_promote", ttl_seconds=1)) is not None
    promote_v2 = (await redis_store.acquire_lock("push_retry_promote_v2", ttl_seconds=1)) is not None
    assert promote_v1 is False
    assert promote_v2 is True
    moved = await redis_store.promote_due_push_retries(
        now_unix=2_000_000_010.0,
        include_v1=promote_v1,
        include_v2=promote_v2,
    )
    assert moved == 1
    assert await fake_redis.zcard(PUSH_V2_DELAYED_KEY) == 0
    assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1

    # 8) P2-3: CancelledError during pre-send `get_live_activity()` re-queues the popped job!
    orig_get_la = redis_store.get_live_activity

    async def _cancel_on_get_la(*, user_id: str, activity_id: str) -> dict[str, Any] | None:
        raise asyncio.CancelledError

    redis_store.get_live_activity = _cancel_on_get_la  # type: ignore[method-assign]
    try:
        with pytest.raises(asyncio.CancelledError):
            await w_slow.process_once(promote_due=False)
    finally:
        redis_store.get_live_activity = orig_get_la  # type: ignore[method-assign]
    assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_round3_atomic_cas_enqueue_legacy_version_guard_leftover_e2ee_and_fallback_recovery() -> None:
    @dataclass
    class _FakeClient:
        id: str
        platform: str
        push_token: str

    class _RepoOne(_FakeRepo):
        async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
            return [_FakeClient(id="ios-1", platform="ios", push_token="ios_normal_tok")]

    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _RepoOne(
        {
            "dev_1": _FakeDevice(id="dev_1", user_id="u1", name="Mac Studio", mode_hint="normal"),
            "dev_2": _FakeDevice(id="dev_2", user_id="u1", name="Other Mac", mode_hint="normal"),
        }
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    # 1) P1-1: Terminal `interrupted` / `activity` MUST abandon on CAS conflict instead of adopting a new turn!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-term-race",
            push_token="tok_old",
            device_id="dev_1",
            session_id="sess-1",
            expand_on_alerts=True,
        ),
    )
    orig_del_if = redis_store.delete_live_activity_if_match_status

    async def _rebind_before_interrupted(*args: Any, **kwargs: Any) -> int:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-term-race",
                push_token="tok_fresh",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        return await orig_del_if(*args, **kwargs)

    redis_store.delete_live_activity_if_match_status = _rebind_before_interrupted  # type: ignore[method-assign]
    try:
        ack_int = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="interrupted", session_id="sess-1"),
        )
    finally:
        redis_store.delete_live_activity_if_match_status = orig_del_if  # type: ignore[method-assign]
    assert ack_int.queued == 0
    fresh_rec = await redis_store.get_live_activity(user_id="u1", activity_id="act-term-race")
    assert fresh_rec is not None and fresh_rec["push_token"] == "tok_fresh"
    await fake_redis.flushdb()

    # 2) P1-2: Normal device + encrypted LA vanishes before CAS -> leftover normal alert MUST be scrubbed!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-enc-vanish",
            push_token="tok_enc",
            device_id="dev_1",
            encrypted=True,
            expand_on_alerts=True,
        ),
    )
    orig_cas = redis_store.cas_update_live_activity_status

    async def _delete_before_cas(*args: Any, **kwargs: Any) -> int:
        await redis_store.delete_live_activity(user_id="u1", activity_id="act-enc-vanish")
        return await orig_cas(*args, **kwargs)

    redis_store.cas_update_live_activity_status = _delete_before_cas  # type: ignore[method-assign]
    try:
        ack_vanish = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="SECRET-S",
                title="SECRET-T",
                body="SECRET-B",
                agent_id="SECRET-A",
            ),
        )
    finally:
        redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
    assert ack_vanish.queued == 1
    raw_v1 = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
    assert len(raw_v1) == 1
    assert b"SECRET-" not in raw_v1[0]
    await fake_redis.flushdb()

    # 3) P1-3: Legacy Redis record missing `activity_version` strictly matches `""` + device_id; re-registering to
    #    dev_2 with same token causes CAS/delete to reject instead of corrupting dev_2!
    await redis_store.upsert_live_activity(
        user_id="u1",
        activity_id="act-legacy-noversion",
        record={
            "user_id": "u1",
            "client_id": "ios-1",
            "activity_id": "act-legacy-noversion",
            "push_token": "tok_same",
            "device_id": "dev_1",
            "session_id": "sess-1",
            "encrypted": False,
        },
    )
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-legacy-noversion",
            push_token="tok_same",
            device_id="dev_2",
            session_id="sess-2",
        ),
    )
    assert (
        await redis_store.cas_update_live_activity(
            user_id="u1",
            activity_id="act-legacy-noversion",
            expected_push_token="tok_same",
            expected_version="",
            expected_device_id="dev_1",
            expected_session_id="sess-1",
            check_session_id=True,
            new_record={"device_id": "dev_1"},
        )
        is False
    )
    assert (
        await redis_store.delete_live_activity_if_match(
            user_id="u1",
            activity_id="act-legacy-noversion",
            expected_push_token="tok_same",
            expected_version="",
            expected_device_id="dev_1",
        )
        is False
    )
    cur_dev2 = await redis_store.get_live_activity(user_id="u1", activity_id="act-legacy-noversion")
    assert cur_dev2 is not None and cur_dev2["device_id"] == "dev_2"
    await fake_redis.flushdb()

    # 4) P1-4 + P2-4: Fallback enqueue CancelledError preserves fallback_alert_job for recovery, AND 410 on
    #    `require_absent` interrupted job NEVER deletes a newly registered same-token activity!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-fb-cancel",
            push_token="tok_a",
            device_id="dev_1",
            session_id="sess-1",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="approval", session_id="sess-1", title="Approve"),
    )
    # Force stale skip by refreshing token
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-fb-cancel",
            push_token="tok_b",
            device_id="dev_1",
            session_id="sess-1",
            expand_on_alerts=True,
        ),
    )
    orig_enqueue = redis_store.enqueue_push_job_once
    cancel_once = {"flag": True}

    async def _cancel_fallback_once(job: dict[str, Any], **kwargs: Any) -> bool:
        if cancel_once["flag"]:
            cancel_once["flag"] = False
            raise asyncio.CancelledError
        return await orig_enqueue(job, **kwargs)

    delivered: list[PushDeliveryEnvelope] = []

    class _RecProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            delivered.append(envelope)

    w = PushRetryWorker(redis_store, _RecProvider())
    redis_store.enqueue_push_job_once = _cancel_fallback_once  # type: ignore[method-assign]
    try:
        with pytest.raises(asyncio.CancelledError):
            await w.process_once(promote_due=False)
    finally:
        redis_store.enqueue_push_job_once = orig_enqueue  # type: ignore[method-assign]
    # Re-queued fallback_only job recovers and delivers normal alert!
    assert await w.process_once(promote_due=False) is True
    assert await w.process_once(promote_due=False) is True
    assert len(delivered) == 1 and delivered[0].platform == "ios"

    # P2-4: `require_absent` interrupted job getting 410 during send does NOT delete newly registered record!
    class _410Provider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            await service.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-1",
                    activity_id="act-int-410",
                    push_token="tok_reused",
                    device_id="dev_1",
                    session_id="sess-new",
                ),
            )
            raise PushTokenInvalidError("apns 410 Unregistered")

    await redis_store.enqueue_push_job(
        {
            "schema_version": 2,
            "job_id": "job_int_410",
            "client_id": "ios-1",
            "platform": "ios_live_activity",
            "push_token": "tok_reused",
            "device_id": "dev_1",
            "event_type": "interrupted",
            "encrypted_device": False,
            "title": "Stopped",
            "body": None,
            "session_id": "sess-old",
            "live_activity": {
                "user_id": "u1",
                "activity_id": "act-int-410",
                "device_name": "Mac",
                "require_absent": True,
            },
            "attempt": 0,
        }
    )
    w_410 = PushRetryWorker(redis_store, _410Provider())
    assert await w_410.process_once(promote_due=False) is True
    survived = await redis_store.get_live_activity(user_id="u1", activity_id="act-int-410")
    assert survived is not None and survived["session_id"] == "sess-new"

    # 5) P2-3: Rapid `activity -> progress -> activity` within 5s still attaches fallback_alert_job on Turn 2!
    await fake_redis.flushdb()
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-fast2",
            push_token="tok_1",
            device_id="dev_1",
            session_id="sess-fast",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-fast", title="Done"),
    )
    assert await redis_store.pop_push_job() is not None
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1", event_type="progress", session_id="sess-fast", todo_done=1, todo_total=2, detail="Go"
        ),
    )
    assert await redis_store.pop_push_job() is not None
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-fast", title="Done"),
    )
    turn2_job = await redis_store.pop_push_job()
    assert turn2_job is not None
    assert isinstance(turn2_job.get("fallback_alert_job"), dict)
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_round4_stale_progress_conflict_dup_terminal_no_double_ring_410_429_recovery_and_mode_e2ee() -> None:
    @dataclass
    class _FakeClient:
        id: str
        platform: str
        push_token: str

    class _RepoOne(_FakeRepo):
        async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
            return [_FakeClient(id="ios-1", platform="ios", push_token="ios_normal_tok")]

    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _RepoOne({"dev_1": _FakeDevice(id="dev_1", user_id="u1", name="Mac Studio", mode_hint="normal")})
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    # 1) P1-1: Stale `progress` losing CAS to concurrent `activity` MUST NOT overwrite completed state!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-stale-prog",
            push_token="tok_1",
            device_id="dev_1",
            session_id="sess-1",
            expand_on_alerts=True,
        ),
    )
    orig_cas = redis_store.cas_update_live_activity_status
    in_hook = {"done": False}

    async def _interleave_activity_before_progress(*args: Any, **kwargs: Any) -> int:
        if not in_hook["done"]:
            in_hook["done"] = True
            redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
            await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-1", title="Done"),
            )
        return await orig_cas(*args, **kwargs)

    redis_store.cas_update_live_activity_status = _interleave_activity_before_progress  # type: ignore[method-assign]
    try:
        ack_stale = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1", event_type="progress", session_id="sess-1", todo_done=1, todo_total=4, detail="Old"
            ),
        )
    finally:
        redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
    assert ack_stale.queued == 0
    rec = await redis_store.get_live_activity(user_id="u1", activity_id="act-stale-prog")
    assert rec is not None and rec["last_event_type"] == "activity"
    await fake_redis.flushdb()

    # 2) P1-2: Two concurrent duplicate `activity` calls MUST NOT ring twice (no leftover banner after winning LA)!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-dup-act",
            push_token="tok_dup",
            device_id="dev_1",
            session_id="sess-dup",
            expand_on_alerts=True,
        ),
    )
    fired_winner = {"done": False}

    async def _race_second_activity(*args: Any, **kwargs: Any) -> int:
        if not fired_winner["done"]:
            fired_winner["done"] = True
            redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
            await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-dup", title="Done"),
            )
        return await orig_cas(*args, **kwargs)

    redis_store.cas_update_live_activity_status = _race_second_activity  # type: ignore[method-assign]
    try:
        ack_loser = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-dup", title="Done"),
        )
    finally:
        redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
    assert ack_loser.queued == 0
    assert await fake_redis.llen(PUSH_READY_KEY) == 0  # NO duplicate normal banner!
    assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1  # Exactly ONE Live Activity alert!
    await fake_redis.flushdb()

    # 3) P1-3 + P2-2: 410 cleanup transient failure still delivers fallback ONCE (idempotent via enqueue_push_job_once),
    #    and 429 retry scheduling CancelledError re-queues the job so it is never lost!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-410-err",
            push_token="tok_410",
            device_id="dev_1",
            session_id="sess-410",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="approval", session_id="sess-410", title="Approve"),
    )

    class _Always410:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            raise PushTokenInvalidError("apns 410 Unregistered")

    w_410 = PushRetryWorker(redis_store, _Always410())
    orig_del = redis_store.delete_live_activity_if_match

    async def _broken_del(*args: Any, **kwargs: Any) -> bool:
        raise RuntimeError("transient redis error on 410 cleanup")

    redis_store.delete_live_activity_if_match = _broken_del  # type: ignore[method-assign]
    try:
        assert await w_410.process_once(promote_due=False) is True
    finally:
        redis_store.delete_live_activity_if_match = orig_del  # type: ignore[method-assign]
    # Fallback alert WAS enqueued despite cleanup failure!
    assert await fake_redis.llen(PUSH_READY_KEY) == 1
    # P2-2: Calling enqueue_push_job_once a second time with same job_id is a no-op!
    fb_job = await redis_store.pop_push_job()
    assert fb_job is not None
    assert await redis_store.enqueue_push_job_once(fb_job) is False
    await fake_redis.flushdb()

    # 429 retry scheduling CancelledError re-queues job cleanly
    class _Always429:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            raise PushRetryableError("apns 429", retry_after_seconds=5.0)

    await redis_store.enqueue_push_job(
        {
            "schema_version": 2,
            "job_id": "job_429_cancel",
            "client_id": "ios-1",
            "platform": "ios_live_activity",
            "push_token": "tok_429",
            "device_id": "dev_1",
            "event_type": "approval",
            "encrypted_device": False,
            "title": "Approve",
            "body": None,
            "session_id": "s1",
            "live_activity": {"user_id": "u1", "activity_id": "a1", "device_name": "Mac"},
            "attempt": 0,
        }
    )
    w_429 = PushRetryWorker(redis_store, _Always429())
    orig_sched = redis_store.schedule_push_retry_once

    async def _cancel_sched(*args: Any, **kwargs: Any) -> bool:
        raise asyncio.CancelledError

    redis_store.schedule_push_retry_once = _cancel_sched  # type: ignore[method-assign]
    try:
        with pytest.raises(asyncio.CancelledError):
            await w_429.process_once(promote_due=False)
    finally:
        redis_store.schedule_push_retry_once = orig_sched  # type: ignore[method-assign]
    assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
    # Recovery wrapper is `schedule_retry_only` so it schedules onto delayed ZSET without bypassing Retry-After!
    recovery_raw = await fake_redis.lindex(PUSH_V2_READY_KEY, 0)
    assert recovery_raw is not None
    recovery_parsed = json.loads(recovery_raw)
    assert recovery_parsed.get("schedule_retry_only") is True
    await fake_redis.flushdb()

    # 4) P2-1: Normal device + encrypted LA with `expand_on_complete=False` (or `apns_live_activity_enabled=False`)
    #    STILL scrubs normal banners to E2EE constants!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-enc-cat-off",
            push_token="tok_enc_off",
            device_id="dev_1",
            encrypted=True,
            expand_on_alerts=True,
            expand_on_complete=False,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="activity",
            session_id="SECRET-SESS",
            title="SECRET-TITLE",
            body="SECRET-BODY",
        ),
    )
    raw_normal = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
    assert len(raw_normal) == 1
    assert b"SECRET-" not in raw_normal[0]
    await fake_redis.aclose()


@pytest.mark.asyncio
async def test_round5_versioned_dedup_multi_la_alert_arbitration_mixed_e2ee_and_429_recovery() -> None:
    @dataclass
    class _FakeClient:
        id: str
        platform: str
        push_token: str

    class _RepoOne(_FakeRepo):
        async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
            return [_FakeClient(id="ios-1", platform="ios", push_token="ios_normal_tok")]

    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _RepoOne({"dev_1": _FakeDevice(id="dev_1", user_id="u1", name="Mac Studio", mode_hint="normal")})
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    # 1) P1-1: Turn 1 `activity` -> Turn 2 `progress` -> Turn 2 `activity` (same title/body!) hits token refresh CAS fail:
    #    Turn 1's dedup key has Turn 1's `prev_version`, so Turn 2 MUST NOT cancel its fallback alert!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-t2",
            push_token="tok_t1",
            device_id="dev_1",
            session_id="sess-t2",
            expand_on_alerts=True,
        ),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-t2", title="Same Title", body="Same Body"),
    )
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="progress", session_id="sess-t2", todo_done=1, todo_total=2, detail="Step"),
    )
    # Drain Turn 1 & progress jobs
    await fake_redis.delete(PUSH_V2_READY_KEY, PUSH_READY_KEY)
    orig_cas = redis_store.cas_update_live_activity_status

    async def _refresh_token_before_turn2_cas(*args: Any, **kwargs: Any) -> int:
        redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-t2",
                push_token="tok_t2_refreshed",
                device_id="dev_1",
                session_id="sess-t2",
                expand_on_alerts=True,
            ),
        )
        return await orig_cas(*args, **kwargs)

    redis_store.cas_update_live_activity_status = _refresh_token_before_turn2_cas  # type: ignore[method-assign]
    try:
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-t2", title="Same Title", body="Same Body"),
        )
    finally:
        redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
    # Turn 2 fallback normal banner MUST be enqueued (NOT swallowed by Turn 1's dedup key)!
    assert await fake_redis.llen(PUSH_READY_KEY) == 1
    await fake_redis.flushdb()

    # 2) P1-2 + Round 6 P2-3: Two Live Activities A & B on the SAME client_id with genuinely concurrent requests
    #    where Req 1 wins A (`cas_status == 1`) and Req 2 wins B (`cas_status == 2` via atomic Redis KEYS[6]):
    #    BOTH activities update cleanly, `cas_status == 2` is genuinely exercised, and ios-1 rings STRICTLY ONCE!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-A",
            push_token="tok_A",
            device_id="dev_1",
            session_id="sess-multi",
            expand_on_alerts=True,
        ),
    )
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-B",
            push_token="tok_B",
            device_id="dev_1",
            session_id="sess-multi",
            expand_on_alerts=True,
        ),
    )
    orig_list_las = redis_store.list_live_activities
    list_calls = {"n": 0}
    both_listed = asyncio.Event()
    req1_committed_a = asyncio.Event()
    req2_committed_b = asyncio.Event()
    observed_statuses: list[tuple[str, int]] = []

    async def _barrier_list(*args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        rows = await orig_list_las(*args, **kwargs)
        list_calls["n"] += 1
        call_idx = list_calls["n"]
        if list_calls["n"] >= 2:
            both_listed.set()
        await both_listed.wait()
        # Simulate Req 1 and Req 2 observing different `updated_at` sort orders so Req 1 tries A first
        # while Req 2 tries B first (concurrent race on different activities of the same client).
        out: list[dict[str, Any]] = []
        for row in rows:
            copy_row = dict(row)
            aid = str(copy_row.get("activity_id") or "")
            if call_idx == 1:
                copy_row["updated_at"] = "2026-12-19T00:00:02Z" if aid == "act-A" else "2026-12-19T00:00:01Z"
            else:
                copy_row["updated_at"] = "2026-12-19T00:00:02Z" if aid == "act-B" else "2026-12-19T00:00:01Z"
            out.append(copy_row)
        return out

    async def _ordered_cas(*args: Any, **kwargs: Any) -> int:
        aid = str(kwargs.get("activity_id") or "")
        # Let Req 1 commit A first, then Req 2 commits B while Req 1 is still between A and B!
        if aid == "act-B" and not req1_committed_a.is_set():
            await asyncio.wait_for(req1_committed_a.wait(), timeout=2.0)
        status = await orig_cas(*args, **kwargs)
        observed_statuses.append((aid, status))
        if aid == "act-A" and status == 1:
            req1_committed_a.set()
            await asyncio.wait_for(req2_committed_b.wait(), timeout=2.0)
        elif aid == "act-B" and status > 0:
            req2_committed_b.set()
        return status

    redis_store.list_live_activities = _barrier_list  # type: ignore[method-assign]
    redis_store.cas_update_live_activity_status = _ordered_cas  # type: ignore[method-assign]
    try:
        await asyncio.gather(
            service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-multi", title="All Done"),
            ),
            service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-multi", title="All Done"),
            ),
        )
    finally:
        redis_store.list_live_activities = orig_list_las  # type: ignore[method-assign]
        redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
    assert ("act-A", 1) in observed_statuses
    assert ("act-B", 2) in observed_statuses  # Proves Lua KEYS[6] silent arbitration branch executed!
    v2_jobs = [json.loads(raw) for raw in await fake_redis.lrange(PUSH_V2_READY_KEY, 0, -1)]
    assert len(v2_jobs) == 2
    alerting_jobs = [j for j in v2_jobs if (j.get("live_activity") or {}).get("alert")]
    assert len(alerting_jobs) == 1  # Strictly ONE alert for ios-1 across A and B!
    assert await fake_redis.llen(PUSH_READY_KEY) == 0  # Zero duplicate normal banners!
    await fake_redis.flushdb()

    # 3) P1-3 + Round 6 P1-1 & P2-2: Mixed encrypted state scrubs BOTH registration AND notifications WITHOUT
    #    permanently flipping normal Activity B to `encrypted=True` or migrating it to wildcard `*`!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-enc-A",
            push_token="tok_enc_A",
            device_id="dev_1",
            encrypted=True,
            expand_on_alerts=True,
        ),
    )
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-2",
            activity_id="act-plain-B",
            push_token="tok_plain_B",
            device_id="dev_1",
            session_id="sess-mix",
            title="REG-SECRET-MIX",
            encrypted=False,
            expand_on_alerts=True,
        ),
    )
    # P2-2: Immediately after registration (BEFORE any notification), ZERO plaintext in Redis for B!
    raw_b_item = await fake_redis.get(redis_store._live_activity_item_key("u1", "act-plain-B"))
    assert raw_b_item is not None
    assert b"REG-SECRET-MIX" not in raw_b_item
    assert b"sess-mix" not in raw_b_item
    b_reg = json.loads(raw_b_item)
    assert b_reg["encrypted"] is False
    assert b_reg["session_id"] is None
    assert isinstance(b_reg["session_id_hash"], str) and len(b_reg["session_id_hash"]) == 24

    ack_mix = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="sess-mix",
            title="TOP-SECRET-MIX",
            body="BODY-SECRET-MIX",
            agent_id="claude",
        ),
    )
    assert ack_mix.content_stripped is True
    all_raw = await fake_redis.lrange(PUSH_V2_READY_KEY, 0, -1) + await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
    assert len(all_raw) == 2
    for raw in all_raw:
        assert b"SECRET-MIX" not in raw
        assert b"sess-mix" not in raw
    b_rec = await redis_store.get_live_activity(user_id="u1", activity_id="act-plain-B")
    assert b_rec is not None and b_rec["encrypted"] is False and b_rec["session_id"] is None
    assert b_rec["session_id_hash"] == b_reg["session_id_hash"]

    # P1-1: Unregister encrypted A -> device is back to pure normal mode:
    # - Unrelated `sess-other` `interrupted` MUST NOT delete B!
    # - `sess-other` `approval` is NO LONGER stuck in encrypted stripping!
    # - `sess-mix` `approval` STILL matches B via `session_id_hash`!
    await service.unregister_live_activity_token(user_id="u1", activity_id="act-enc-A")
    await fake_redis.delete(PUSH_V2_READY_KEY, PUSH_READY_KEY)
    await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(device_id="dev_1", event_type="interrupted", session_id="sess-other"),
    )
    assert await redis_store.get_live_activity(user_id="u1", activity_id="act-plain-B") is not None
    ack_other = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="sess-other",
            title="PLAIN-OTHER-OK",
        ),
    )
    assert ack_other.content_stripped is False
    normal_other = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
    assert len(normal_other) == 1 and b"PLAIN-OTHER-OK" in normal_other[0]
    await fake_redis.delete(PUSH_V2_READY_KEY, PUSH_READY_KEY)
    ack_s1 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="sess-mix",
            title="S1-RESUMED",
        ),
    )
    assert ack_s1.content_stripped is False
    assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
    await fake_redis.flushdb()

    # 4) P2-1 + Round 6 P1-2: 429 retry `ZADD` on BOTH v2 Live Activity AND v1 normal alert:
    #    - Outer `schedule_retry_only` recovery wrapper ALWAYS lands on `PUSH_V2_READY_KEY` (never v1 `PUSH_READY_KEY`
    #      so legacy v1 workers during rolling deploys cannot pop it and bypass Retry-After!).
    #    - Inner v1 `retry_job` schedules onto v1 `PUSH_DELAYED_KEY` idempotently with zero duplicates!
    sends: list[str] = []

    class _429OnceThenOk:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            sends.append(envelope.job_id)
            if len(sends) == 1:
                raise PushRetryableError("apns 429", retry_after_seconds=30.0)

    # Test with a v1 normal alert job (no `schema_version`!)
    await redis_store.enqueue_push_job(
        {
            "job_id": "job_v1_429_dropped_ack",
            "client_id": "ios-1",
            "platform": "ios",
            "push_token": "ios_normal_tok",
            "device_id": "dev_1",
            "event_type": "approval",
            "encrypted_device": False,
            "title": "Approve",
            "body": "Body",
            "session_id": "s1",
            "attempt": 0,
        }
    )
    w_drop = PushRetryWorker(redis_store, _429OnceThenOk(), clock=lambda: 1000.0)
    orig_sched_once = redis_store.schedule_push_retry_once

    async def _commit_then_drop_reply(*args: Any, **kwargs: Any) -> bool:
        await orig_sched_once(*args, **kwargs)
        raise ConnectionError("lost reply after Redis committed ZADD")

    redis_store.schedule_push_retry_once = _commit_then_drop_reply  # type: ignore[method-assign]
    try:
        with pytest.raises(ConnectionError):
            await w_drop.process_once(promote_due=False, now_unix=1000.0)
    finally:
        redis_store.schedule_push_retry_once = orig_sched_once  # type: ignore[method-assign]

    # Recovery wrapper MUST be on PUSH_V2_READY_KEY (NOT v1 PUSH_READY_KEY!)
    assert await fake_redis.llen(PUSH_READY_KEY) == 0
    assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
    assert await fake_redis.zcard(PUSH_DELAYED_KEY) == 1
    # Recovery wrapper runs -> idempotent no-op (respects Retry-After, zero early sends, zero duplicate ZSET!)
    assert await w_drop.process_once(promote_due=False, now_unix=1000.5) is True
    assert len(sends) == 1  # Still NOT sent early!
    assert await fake_redis.zcard(PUSH_DELAYED_KEY) == 1  # Still strictly ONE delayed v1 job!
    # After Retry-After (+30s), promoted and delivered cleanly once!
    assert await w_drop.process_once(promote_due=True, now_unix=1031.0) is True
    assert len(sends) == 2
    assert await fake_redis.zcard(PUSH_DELAYED_KEY) == 0
    await fake_redis.flushdb()

    # 5) Round 7 P1: Concurrent registration race — normal B checks wildcard index (empty!), THEN encrypted A
    #    commits BEFORE B's upsert Lua runs -> B MUST atomically commit scrubbed with `session_id_hash` (ZERO plaintext)!
    orig_upsert = redis_store.upsert_live_activity
    raced_a = {"done": False}

    async def _interleave_enc_a_before_b_commit(*args: Any, **kwargs: Any) -> int:
        if not raced_a["done"] and kwargs.get("activity_id") == "act-race-B":
            raced_a["done"] = True
            redis_store.upsert_live_activity = orig_upsert  # type: ignore[method-assign]
            await service.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-1",
                    activity_id="act-race-A",
                    push_token="tok_race_A",
                    device_id="dev_1",
                    encrypted=True,
                ),
            )
        return await orig_upsert(*args, **kwargs)

    redis_store.upsert_live_activity = _interleave_enc_a_before_b_commit  # type: ignore[method-assign]
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-2",
                activity_id="act-race-B",
                push_token="tok_race_B",
                device_id="dev_1",
                session_id="CONCURRENT-SECRET-SESS",
                title="CONCURRENT-SECRET-TITLE",
                encrypted=False,
            ),
        )
    finally:
        redis_store.upsert_live_activity = orig_upsert  # type: ignore[method-assign]
    raw_race_b = await fake_redis.get(redis_store._live_activity_item_key("u1", "act-race-B"))
    assert raw_race_b is not None
    assert b"CONCURRENT-SECRET" not in raw_race_b
    parsed_race_b = json.loads(raw_race_b)
    assert parsed_race_b["encrypted"] is False
    assert parsed_race_b["session_id"] is None
    assert isinstance(parsed_race_b["session_id_hash"], str) and len(parsed_race_b["session_id_hash"]) == 24

    # 6) Round 7 P2-1: Concurrent re-registration during `delete_live_activity` MUST NOT wipe the fresh record!
    orig_get = fake_redis.get
    rebind_done = {"done": False}

    async def _rebind_during_delete(key: Any, *args: Any, **kwargs: Any) -> Any:
        val = await orig_get(key, *args, **kwargs)
        if not rebind_done["done"] and str(key).endswith(":act-race-A"):
            rebind_done["done"] = True
            fake_redis.get = orig_get  # type: ignore[method-assign]
            await service.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-1",
                    activity_id="act-race-A",
                    push_token="tok_race_A_fresh",
                    device_id="dev_1",
                    encrypted=True,
                ),
            )
        return val

    fake_redis.get = _rebind_during_delete  # type: ignore[method-assign]
    try:
        deleted = await redis_store.delete_live_activity(user_id="u1", activity_id="act-race-A")
    finally:
        fake_redis.get = orig_get  # type: ignore[method-assign]
    assert deleted is False
    survived = await redis_store.get_live_activity(user_id="u1", activity_id="act-race-A")
    assert survived is not None and survived["push_token"] == "tok_race_A_fresh"
    await fake_redis.flushdb()

    # 7) Round 8 P1: Notification reads `*` BEFORE encrypted A registers, then A + hashed B register mid-request:
    #    Commit-time Lua `enc_set_key` guard MUST escalate BOTH normal alert, Live Activity CAS, and leftover alert
    #    to E2EE constants — ZERO plaintext touches Redis!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-2",
            activity_id="act-mid-B",
            push_token="tok_mid_B",
            device_id="dev_1",
            session_id="sess-mid",
            title="Mid B",
            encrypted=False,
            expand_on_alerts=True,
        ),
    )
    orig_list_r8 = redis_store.list_live_activities

    async def _inject_enc_after_list(*args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        rows = await orig_list_r8(*args, **kwargs)
        redis_store.list_live_activities = orig_list_r8  # type: ignore[method-assign]
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-mid-A",
                push_token="tok_mid_A",
                device_id="dev_1",
                encrypted=True,
                expand_on_alerts=True,
            ),
        )
        return rows

    redis_store.list_live_activities = _inject_enc_after_list  # type: ignore[method-assign]
    try:
        ack_r8 = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="sess-mid",
                title="R8-SECRET-TITLE",
                body="R8-SECRET-BODY",
                agent_id="claude",
            ),
        )
    finally:
        redis_store.list_live_activities = orig_list_r8  # type: ignore[method-assign]
    assert ack_r8.content_stripped is True
    queued_r8 = await fake_redis.lrange(PUSH_READY_KEY, 0, -1) + await fake_redis.lrange(PUSH_V2_READY_KEY, 0, -1)
    assert len(queued_r8) == 2  # 1 normal alert (ios-1) + 1 LA alert (act-mid-B), BOTH stripped!
    for raw in queued_r8:
        assert b"R8-SECRET" not in raw
        assert b"sess-mid" not in raw
    await fake_redis.flushdb()

    # 8) Round 8 P2: Explicit `delete_live_activity` succeeds across concurrent in-turn `progress` updates
    #    (same `registration_id`), while still never deleting a fresh re-registration (new `registration_id`)!
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="ios-1",
            activity_id="act-del-prog",
            push_token="tok_dp",
            device_id="dev_1",
            session_id="sess-dp",
        ),
    )
    orig_get_dp = fake_redis.get
    prog_done = {"done": False}

    async def _progress_during_delete(key: Any, *args: Any, **kwargs: Any) -> Any:
        val = await orig_get_dp(key, *args, **kwargs)
        if not prog_done["done"] and str(key).endswith(":act-del-prog"):
            prog_done["done"] = True
            fake_redis.get = orig_get_dp  # type: ignore[method-assign]
            await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(
                    device_id="dev_1",
                    event_type="progress",
                    session_id="sess-dp",
                    todo_done=2,
                    todo_total=5,
                    detail="Working",
                ),
            )
        return val

    fake_redis.get = _progress_during_delete  # type: ignore[method-assign]
    try:
        deleted_across_progress = await redis_store.delete_live_activity(user_id="u1", activity_id="act-del-prog")
    finally:
        fake_redis.get = orig_get_dp  # type: ignore[method-assign]
    assert deleted_across_progress is True
    assert await redis_store.get_live_activity(user_id="u1", activity_id="act-del-prog") is None
    await fake_redis.flushdb()

    # 9) Round 9 P1: Two clients with leftover normal alerts — encrypted LA registers right before client #1's
    #    leftover commits (`lo_status == 2`) -> BOTH client #1 AND client #2 leftovers MUST be stripped!
    class _RepoTwo(_FakeRepo):
        async def list_push_clients_for_user(self, user_id: str) -> list[Any]:
            return [
                _FakeClient(id="ios-1", platform="ios", push_token="ios_tok_1"),
                _FakeClient(id="ios-2", platform="ios", push_token="ios_tok_2"),
            ]

    repo_two = _RepoTwo({"dev_1": _FakeDevice(id="dev_1", user_id="u1", name="Mac Studio", mode_hint="normal")})
    service_two = PushService(
        repo=repo_two,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )
    for cid, aid, tok in [("ios-1", "act-lo-1", "tok_lo_1"), ("ios-2", "act-lo-2", "tok_lo_2")]:
        await service_two.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id=cid,
                activity_id=aid,
                push_token=tok,
                device_id="dev_1",
                session_id="sess-lo",
                expand_on_alerts=True,
            ),
        )
    orig_cas_two = redis_store.cas_update_live_activity_status
    deleted_both = {"done": False}

    async def _vanish_both_and_register_enc(*args: Any, **kwargs: Any) -> int:
        if not deleted_both["done"]:
            deleted_both["done"] = True
            await redis_store.delete_live_activity(user_id="u1", activity_id="act-lo-1")
            await redis_store.delete_live_activity(user_id="u1", activity_id="act-lo-2")
            await service_two.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-3",
                    activity_id="act-lo-enc",
                    push_token="tok_lo_enc",
                    device_id="dev_1",
                    encrypted=True,
                ),
            )
        return await orig_cas_two(*args, **kwargs)

    redis_store.cas_update_live_activity_status = _vanish_both_and_register_enc  # type: ignore[method-assign]
    try:
        ack_lo2 = await service_two.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="sess-lo",
                title="R9-LEFTOVER-SECRET",
                body="R9-BODY-SECRET",
            ),
        )
    finally:
        redis_store.cas_update_live_activity_status = orig_cas_two  # type: ignore[method-assign]
    assert ack_lo2.queued == 2
    assert ack_lo2.content_stripped is True
    raw_lo2 = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
    assert len(raw_lo2) == 2
    for raw in raw_lo2:
        assert b"R9-" not in raw
        assert b"sess-lo" not in raw
    await fake_redis.aclose()
