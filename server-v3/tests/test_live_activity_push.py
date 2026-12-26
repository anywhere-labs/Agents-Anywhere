from __future__ import annotations

import asyncio
import time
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
from tests.fakes import (
    FakePushClient as _FakeClient,
)
from tests.fakes import (
    FakePushDevice as _FakeDevice,
)
from tests.fakes import (
    FakePushRepo as _FakeRepo,
)


def _generate_p8_pem() -> str:
    key = ec.generate_private_key(ec.SECP256R1())
    return key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")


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
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _FakeRepo(
        {
            "dev_norm": _FakeDevice(id="dev_norm", user_id="u1", name="Mac Studio", mode_hint="normal"),
            "dev_enc": _FakeDevice(id="dev_enc", user_id="u1", name="Secret Mac", mode_hint="encrypted"),
        },
        clients=[
            _FakeClient(id="ios_alert_1", platform="ios", push_token="ios_alert_tok"),
            _FakeClient(id="android_1", platform="android", push_token="jpush_reg_1"),
            _FakeClient(id="web_1", platform="web", push_token='{"endpoint":"https://example.test"}'),
        ],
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
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _FakeRepo(
        {"dev_norm": _FakeDevice(id="dev_norm", user_id="u1", name="Mac Studio", mode_hint="normal")},
        clients=[
            _FakeClient(id="ios-island", platform="ios", push_token="ios_alert_island"),
            _FakeClient(id="ios-legacy", platform="ios", push_token="ios_alert_legacy"),
            _FakeClient(id="ipad-1", platform="ios", push_token="ipad_alert_tok"),
            _FakeClient(id="android-1", platform="android", push_token="android_tok"),
            _FakeClient(id="web-1", platform="web", push_token='{"endpoint":"https://example.test"}'),
        ],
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
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _FakeRepo(
        {"dev_1": _FakeDevice(id="dev_1", user_id="u1", name="MacBook", mode_hint="normal")},
        clients=[_FakeClient(id="ios-1", platform="ios", push_token="ios_normal_tok")],
    )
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

