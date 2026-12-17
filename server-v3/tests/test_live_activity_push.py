from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fakeredis.aioredis import FakeRedis

from aa_control.core.config import ApnsConfig
from aa_control.core.models import PushNotificationRequest, PutLiveActivityTokenRequest
from aa_control.infra.push import (
    ApnsSender,
    PlatformPushProvider,
    PushDeliveryEnvelope,
    PushPermanentError,
    PushRetryWorker,
    PushTokenInvalidError,
)
from aa_control.infra.push.payload import (
    LIVE_ACTIVITY_DISMISS_AFTER_SECONDS,
    build_apns_live_activity_payload,
)
from aa_control.infra.redis_store import RedisControlStore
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
