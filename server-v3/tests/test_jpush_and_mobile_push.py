from __future__ import annotations

import base64
import json
from dataclasses import replace
from pathlib import Path

import httpx
import pytest

from aa_control.app import create_app
from aa_control.core.config import (
    ApnsConfig,
    JPushConfig,
    PushConfig,
    _parse_jpush_env,
)
from aa_control.core.models import PushNotificationRequest
from aa_control.core.push import (
    DEFAULT_DEVICE_COLOR_COUNT,
    DEVICE_COLOR_PALETTE,
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    resolve_device_color_id,
    validate_mobile_push_token,
)
from aa_control.infra.push import (
    ApnsSender,
    JPushSender,
    PlatformPushProvider,
    PushDeliveryEnvelope,
    PushPermanentError,
    PushRetryableError,
    PushTokenInvalidError,
)
from aa_control.infra.push.payload import build_apns_payload, build_jpush_payload, build_notice


def _sample_envelope(
    *,
    platform: str = "android",
    event_type: str = "approval",
    encrypted: bool = False,
    token: str = "reg_160a3797c8012345678",
    title: str = "Run npm test?",
    body: str | None = "Claude Code · MacBook Pro",
    session_id: str | None = "claude:sess_42",
) -> PushDeliveryEnvelope:
    return PushDeliveryEnvelope(
        job_id="push_job_001",
        client_id=f"client_{platform}_1",
        platform=platform,
        push_token=token,
        device_id="dev_abc",
        event_type=event_type,
        encrypted_device=encrypted,
        title=title,
        body=body,
        session_id=session_id,
        attempt=1,
    )


def test_jpush_config_and_env_parsing(monkeypatch, tmp_path) -> None:
    for key in (
        "AA_CONTROL_JPUSH_APP_KEY",
        "AA_CONTROL_JPUSH_MASTER_SECRET",
        "AA_CONTROL_JPUSH_MASTER_SECRET_PATH",
        "AA_CONTROL_JPUSH_ENDPOINT",
        "AA_CONTROL_JPUSH_APNS_PRODUCTION",
        "AA_CONTROL_JPUSH_ANDROID_CHANNEL_HIGH",
        "AA_CONTROL_JPUSH_ANDROID_CHANNEL_DEFAULT",
        "AA_CONTROL_JPUSH_THIRD_PARTY_CHANNEL_JSON",
        "AA_CONTROL_JPUSH_CLASSIFICATION",
        "AA_CONTROL_JPUSH_TIMEOUT",
    ):
        monkeypatch.delenv(key, raising=False)

    assert _parse_jpush_env() is None

    # Partial config fails fast.
    monkeypatch.setenv("AA_CONTROL_JPUSH_APP_KEY", "app_key_123")
    with pytest.raises(ValueError, match="partially configured"):
        _parse_jpush_env()

    # Secret read from file + OEM third_party_channel + classification.
    secret_file = tmp_path / "jpush.secret"
    secret_file.write_text("master_secret_xyz\n", encoding="utf-8")
    monkeypatch.setenv("AA_CONTROL_JPUSH_MASTER_SECRET_PATH", str(secret_file))
    monkeypatch.setenv("AA_CONTROL_JPUSH_APNS_PRODUCTION", "false")
    monkeypatch.setenv(
        "AA_CONTROL_JPUSH_THIRD_PARTY_CHANNEL_JSON",
        json.dumps({"xiaomi": {"channel_id": "mi_high"}, "huawei": {"importance": "NORMAL"}}),
    )
    monkeypatch.setenv("AA_CONTROL_JPUSH_CLASSIFICATION", "1")
    cfg = _parse_jpush_env()
    assert cfg is not None
    assert cfg.app_key == "app_key_123"
    assert cfg.master_secret == "master_secret_xyz"
    assert cfg.apns_production is False
    assert cfg.classification == 1
    assert cfg.third_party_channel == {
        "xiaomi": {"channel_id": "mi_high"},
        "huawei": {"importance": "NORMAL"},
    }
    assert "master_secret_xyz" not in repr(cfg)

    # Invalid classification or non-object JSON rejected.
    monkeypatch.setenv("AA_CONTROL_JPUSH_CLASSIFICATION", "9")
    with pytest.raises(ValueError, match="classification"):
        _parse_jpush_env()
    monkeypatch.setenv("AA_CONTROL_JPUSH_CLASSIFICATION", "0")
    monkeypatch.setenv("AA_CONTROL_JPUSH_THIRD_PARTY_CHANNEL_JSON", '["not-an-object"]')
    with pytest.raises(ValueError, match="JSON object"):
        _parse_jpush_env()


def test_build_jpush_payload_android_and_ios_including_encrypted_redline() -> None:
    # 1) Normal Android approval (high priority + OEM channels + extras).
    android_env = _sample_envelope(platform="android", event_type="approval", encrypted=False)
    android_payload = build_jpush_payload(
        build_notice(android_env),
        platform="android",
        registration_id=android_env.push_token,
        job_id=android_env.job_id,
        android_channel_high="aa_alerts",
        android_channel_default="aa_activity",
        third_party_channel={"xiaomi": {"channel_id": "mi_alerts"}},
        classification=1,
    )
    assert android_payload["platform"] == ["android"]
    assert android_payload["audience"] == {"registration_id": [android_env.push_token]}
    android_notif = android_payload["notification"]["android"]
    assert android_notif["title"] == "Run npm test?"
    assert android_notif["alert"] == "Claude Code · MacBook Pro"
    assert android_notif["channel_id"] == "aa_alerts"
    assert android_notif["priority"] == 1
    assert android_notif["extras"] == {
        "aa_v": 1,
        "aa_event_type": "approval",
        "aa_device_id": "dev_abc",
        "aa_encrypted": False,
        "aa_session_id": "claude:sess_42",
    }
    assert android_payload["options"]["time_to_live"] == 86400
    assert android_payload["options"]["classification"] == 1
    assert android_payload["options"]["third_party_channel"] == {"xiaomi": {"channel_id": "mi_alerts"}}

    # 1b) Agent ID + device color propagate into Android/iOS JPush extras, APNs payload, and Web Push,
    #     and enable iOS mutable-content so UNNotificationServiceExtension can render the Agent+color icon.
    rich_env = PushDeliveryEnvelope(
        job_id="push_job_rich",
        client_id="client_ios_rich",
        platform="ios",
        push_token="jpush_reg_rich",
        device_id="dev_abc",
        event_type="activity",
        encrypted_device=False,
        title="回复已完成",
        body="Antigravity · mac",
        session_id="antigravity:s1",
        attempt=1,
        agent_id="antigravity",
        device_color="crimson",
    )
    rich_notice = build_notice(rich_env)
    jpush_ios = build_jpush_payload(
        rich_notice,
        platform="ios",
        registration_id=rich_env.push_token,
        job_id=rich_env.job_id,
    )
    assert jpush_ios["notification"]["ios"]["mutable-content"] is True
    assert jpush_ios["notification"]["ios"]["extras"]["aa_agent_id"] == "antigravity"
    assert jpush_ios["notification"]["ios"]["extras"]["aa_device_color"] == "crimson"

    jpush_android = build_jpush_payload(
        rich_notice,
        platform="android",
        registration_id="jpush_reg_android_rich",
        job_id=rich_env.job_id,
    )
    assert jpush_android["notification"]["android"]["extras"]["aa_agent_id"] == "antigravity"
    assert jpush_android["notification"]["android"]["extras"]["aa_device_color"] == "crimson"

    apns_rich = build_apns_payload(rich_notice)
    assert apns_rich["aps"]["mutable-content"] == 1
    assert apns_rich["aa"]["agent_id"] == "antigravity"
    assert apns_rich["aa"]["device_color"] == "crimson"

    # Encrypted devices MUST strip agent_id even if present on envelope, while retaining non-sensitive device_color.
    enc_rich_env = PushDeliveryEnvelope(
        job_id="push_job_enc_rich",
        client_id="client_ios_enc",
        platform="ios",
        push_token="jpush_reg_enc",
        device_id="dev_enc",
        event_type="approval",
        encrypted_device=True,
        title="SECRET",
        body="SECRET",
        session_id="secret:1",
        attempt=1,
        agent_id="antigravity",
        device_color="rose",
    )
    enc_rich_notice = build_notice(enc_rich_env)
    assert enc_rich_notice.agent_id is None
    assert enc_rich_notice.device_color == "rose"
    enc_apns = build_apns_payload(enc_rich_notice)
    assert "agent_id" not in enc_apns["aa"]
    assert enc_apns["aa"]["device_color"] == "rose"
    assert enc_apns["aps"]["mutable-content"] == 1
    assert resolve_device_color_id("dev_abc", "crimson") == "crimson"
    assert resolve_device_color_id("dev_abc", "teal") == "teal"
    assert resolve_device_color_id("dev_abc", "yellow") == "yellow"
    assert resolve_device_color_id("dev_abc", None) in {
        "emerald", "blue", "violet", "amber", "rose", "orange", "green", "crimson"
    }

    # 2) Normal Android activity uses default channel and lower TTL.
    activity_env = _sample_envelope(platform="android", event_type="activity", encrypted=False)
    activity_payload = build_jpush_payload(
        build_notice(activity_env),
        platform="android",
        registration_id=activity_env.push_token,
        job_id=activity_env.job_id,
    )
    assert activity_payload["notification"]["android"]["channel_id"] == "aa_activity"
    assert activity_payload["notification"]["android"]["priority"] == 0
    assert activity_payload["options"]["time_to_live"] == 3600

    # 3) Encrypted Android device strictly strips title, body, and session_id.
    enc_android = _sample_envelope(
        platform="android",
        event_type="approval",
        encrypted=True,
        title="TOP SECRET PROMPT",
        body="Secret body",
        session_id="secret_sess",
    )
    enc_payload = build_jpush_payload(
        build_notice(enc_android),
        platform="android",
        registration_id=enc_android.push_token,
        job_id=enc_android.job_id,
    )
    serialized = json.dumps(enc_payload, ensure_ascii=False)
    assert "TOP SECRET PROMPT" not in serialized
    assert "Secret body" not in serialized
    assert "secret_sess" not in serialized
    assert enc_payload["notification"]["android"]["title"] == ENCRYPTED_PUSH_TITLE
    assert enc_payload["notification"]["android"]["alert"] == GENERIC_ENCRYPTED_ALERTS["approval"]
    assert enc_payload["notification"]["android"]["extras"]["aa_encrypted"] is True
    assert "aa_session_id" not in enc_payload["notification"]["android"]["extras"]

    # 4) iOS via JPush includes APNs alert dict, badge, sound, thread-id, interruption-level, and apns_production.
    ios_env = _sample_envelope(platform="ios", event_type="approval", encrypted=False, token="reg_ios_999")
    ios_payload = build_jpush_payload(
        build_notice(ios_env),
        platform="ios",
        registration_id=ios_env.push_token,
        job_id=ios_env.job_id,
        apns_production=False,
    )
    assert ios_payload["platform"] == ["ios"]
    assert ios_payload["audience"] == {"registration_id": ["reg_ios_999"]}
    ios_notif = ios_payload["notification"]["ios"]
    assert ios_notif["alert"] == {"title": "Run npm test?", "body": "Claude Code · MacBook Pro"}
    assert ios_notif["sound"] == "default"
    assert ios_notif["badge"] == "+1"
    assert ios_notif["thread-id"] == "session:claude:sess_42"
    assert ios_notif["interruption-level"] == "time-sensitive"
    assert ios_payload["options"]["apns_production"] is False


@pytest.mark.asyncio
async def test_jpush_sender_auth_and_error_classification() -> None:
    captured: list[tuple[str, dict[str, str], dict[str, object]]] = []
    responses: list[httpx.Response] = [
        httpx.Response(200, json={"sendno": "1", "msg_id": "181001"}),
        httpx.Response(400, json={"error": {"code": 1011, "message": "cannot find user by this audience"}}),
        httpx.Response(
            429,
            headers={"X-Rate-Limit-Reset": "42"},
            json={"error": {"code": 2002, "message": "rate limit exceeded"}},
        ),
        httpx.Response(503, json={"error": {"code": 1000, "message": "server error"}}),
        httpx.Response(401, json={"error": {"code": 1004, "message": "authen failed"}}),
        httpx.Response(400, json={"error": {"code": 1003, "message": "invalid parameter"}}),
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append((str(request.url), dict(request.headers), json.loads(request.content.decode("utf-8"))))
        return responses.pop(0)

    cfg = JPushConfig(app_key="my_app_key", master_secret="my_master_secret")
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        sender = JPushSender(cfg, http_client=client)

        # 200 OK + exact Basic Auth header
        await sender.send(_sample_envelope(platform="android"))
        url, headers, body = captured[0]
        assert url == "https://api.jpush.cn/v3/push"
        expected_auth = "Basic " + base64.b64encode(b"my_app_key:my_master_secret").decode("ascii")
        assert headers["authorization"] == expected_auth
        assert body["platform"] == ["android"]

        # 1011 -> PushTokenInvalidError (triggers dead token cleanup)
        with pytest.raises(PushTokenInvalidError, match="1011"):
            await sender.send(_sample_envelope(platform="android"))

        # 429 / 2002 -> PushRetryableError honoring X-Rate-Limit-Reset
        with pytest.raises(PushRetryableError) as retry_exc:
            await sender.send(_sample_envelope(platform="ios"))
        assert retry_exc.value.retry_after_seconds == 42.0

        # 503 -> PushRetryableError
        with pytest.raises(PushRetryableError):
            await sender.send(_sample_envelope(platform="android"))

        # 401 / 1004 -> PushPermanentError (never leaks master_secret)
        with pytest.raises(PushPermanentError) as auth_exc:
            await sender.send(_sample_envelope(platform="android"))
        assert "my_master_secret" not in str(auth_exc.value)

        # 400 / 1003 -> PushPermanentError
        with pytest.raises(PushPermanentError):
            await sender.send(_sample_envelope(platform="android"))


@pytest.mark.asyncio
async def test_platform_push_provider_routes_android_and_ios_to_jpush_and_reports_status() -> None:
    sent_platforms: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        sent_platforms.extend(body["platform"])
        return httpx.Response(200, json={"sendno": "1", "msg_id": "1"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        jpush = JPushSender(JPushConfig(app_key="k", master_secret="s"), http_client=client)
        provider = PlatformPushProvider(jpush=jpush)
        assert provider.jpush_enabled is True
        assert provider.status() == {
            "jpush": "configured",
            "apns": "disabled",
            "web_push": "disabled",
            "ios_route": "jpush",
        }

        await provider.send(_sample_envelope(platform="android"))
        await provider.send(_sample_envelope(platform="ios"))
        assert sent_platforms == ["android", "ios"]

        # When BOTH JPush and direct APNs are configured:
        # - ios_provider="auto" routes Android -> JPush and iOS -> direct APNs
        # - ios_provider="jpush" routes both Android & iOS -> JPush
        apns_calls: list[str] = []

        class DummyApns(ApnsSender):
            def __init__(self) -> None:
                pass

            async def send(self, envelope: PushDeliveryEnvelope) -> None:
                apns_calls.append(envelope.push_token)

            async def close(self) -> None:
                pass

        sent_platforms.clear()
        auto_dual = PlatformPushProvider(jpush=jpush, apns=DummyApns(), ios_provider="auto")
        assert auto_dual.ios_route == "apns"
        await auto_dual.send(_sample_envelope(platform="android"))
        await auto_dual.send(_sample_envelope(platform="ios", token="apns_hex_token"))
        assert sent_platforms == ["android"]
        assert apns_calls == ["apns_hex_token"]

        sent_platforms.clear()
        apns_calls.clear()
        jpush_forced = PlatformPushProvider(jpush=jpush, apns=DummyApns(), ios_provider="jpush")
        assert jpush_forced.ios_route == "jpush"
        await jpush_forced.send(_sample_envelope(platform="ios", token="jpush_ios_reg"))
        assert sent_platforms == ["ios"]
        assert apns_calls == []
    assert isinstance(ApnsConfig, type)


def test_validate_mobile_push_token() -> None:
    assert validate_mobile_push_token("  160a3797c8012345678  ") == "160a3797c8012345678"
    with pytest.raises(ValueError):
        validate_mobile_push_token("   ")
    with pytest.raises(ValueError):
        validate_mobile_push_token("bad token with space")
    with pytest.raises(ValueError):
        validate_mobile_push_token("a" * 513)


@pytest.mark.asyncio
async def test_mobile_push_token_http_api_and_end_to_end_jpush_delivery(
    settings,
    db_engine,
    redis_client,
    router_pool,
) -> None:
    captured_payloads: list[dict[str, object]] = []
    next_status = {"code": 200, "body": {"sendno": "1", "msg_id": "999"}}

    def jpush_handler(request: httpx.Request) -> httpx.Response:
        captured_payloads.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(next_status["code"], json=next_status["body"])

    async with httpx.AsyncClient(transport=httpx.MockTransport(jpush_handler)) as jpush_http:
        jpush_sender = JPushSender(
            JPushConfig(app_key="app_key_e2e", master_secret="secret_e2e", apns_production=True),
            http_client=jpush_http,
        )
        provider = PlatformPushProvider(jpush=jpush_sender)
        cfg = replace(
            settings,
            push=PushConfig(jpush=JPushConfig(app_key="app_key_e2e", master_secret="secret_e2e")),
        )
        app = create_app(
            settings=cfg,
            engine=db_engine,
            redis_client=redis_client,
            router_pool=router_pool,
            push_provider=provider,
            start_push_worker=False,
            start_drive_cleanup_worker=False,
            start_preview_cleanup_worker=False,
            start_oidc_sync_worker=False,
            start_analytics_prewarm_worker=False,
        )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # /readyz reports jpush configured and no fcm key
            readyz = await client.get("/readyz")
            assert readyz.status_code == 200
            push_status = readyz.json()["push"]
            assert push_status["jpush"] == "configured"
            assert "fcm" not in push_status

            # Register two users
            u1 = (
                await client.post(
                    "/auth/register",
                    json={"email": "u1@example.test", "password": "password1234", "display_name": "U1"},
                )
            ).json()
            u2 = (
                await client.post(
                    "/auth/register",
                    json={"email": "u2@example.test", "password": "password1234", "display_name": "U2"},
                )
            ).json()
            h1 = {"Authorization": f"Bearer {u1['access_token']}"}
            h2 = {"Authorization": f"Bearer {u2['access_token']}"}

            # Invalid token rejected with 422
            bad_res = await client.put(
                "/push/token",
                headers=h1,
                json={"client_id": "cli_and_1", "platform": "android", "push_token": "has space"},
            )
            assert bad_res.status_code == 422

            # Register Android & iOS JPush registration_ids for u1
            r_and = await client.put(
                "/push/token",
                headers=h1,
                json={
                    "client_id": "cli_and_1",
                    "platform": "android",
                    "push_token": "jpush_reg_android_001",
                    "label": "Pixel 9",
                },
            )
            assert r_and.status_code == 200
            assert r_and.json() == {"ok": True, "client_id": "cli_and_1", "platform": "android"}

            r_ios = await client.put(
                "/push/token",
                headers=h1,
                json={
                    "client_id": "cli_ios_1",
                    "platform": "ios",
                    "push_token": "jpush_reg_ios_001",
                    "label": "iPhone 16",
                },
            )
            assert r_ios.status_code == 200
            assert r_ios.json() == {"ok": True, "client_id": "cli_ios_1", "platform": "ios"}

            # Cross-account hijack rejected with 403
            hijack = await client.put(
                "/push/token",
                headers=h2,
                json={"client_id": "cli_and_1", "platform": "android", "push_token": "jpush_reg_evil"},
            )
            assert hijack.status_code == 403

            # Register a normal device and trigger push notification -> both Android & iOS receive JPush payloads!
            enroll_res = await client.post(
                "/devices/register",
                headers=h1,
                json={"name": "Studio Mac", "platform": "macos", "mode_hint": "normal"},
            )
            assert enroll_res.status_code == 200
            dev_id = enroll_res.json()["device"]["id"]

            ack = await app.state.push_service.notify_from_device(
                authenticated_device_id=dev_id,
                req=PushNotificationRequest(
                    device_id=dev_id,
                    event_type="approval",
                    session_id="claude:s1",
                    title="确认执行命令",
                    body="Claude Code · Studio Mac",
                ),
            )
            assert ack.queued == 2
            assert ack.content_stripped is False

            while await app.state.push_worker.process_once(promote_due=False):
                pass

            assert len(captured_payloads) == 2
            by_plat = {p["platform"][0]: p for p in captured_payloads}
            assert by_plat["android"]["audience"] == {"registration_id": ["jpush_reg_android_001"]}
            assert by_plat["android"]["notification"]["android"]["title"] == "确认执行命令"
            assert by_plat["ios"]["audience"] == {"registration_id": ["jpush_reg_ios_001"]}
            assert by_plat["ios"]["notification"]["ios"]["alert"]["title"] == "确认执行命令"

            # Simulate JPush 1011 invalid registration_id -> worker auto-clears dead tokens!
            next_status["code"] = 400
            next_status["body"] = {"error": {"code": 1011, "message": "cannot find user by this audience"}}
            captured_payloads.clear()
            ack2 = await app.state.push_service.notify_from_device(
                authenticated_device_id=dev_id,
                req=PushNotificationRequest(
                    device_id=dev_id,
                    event_type="error",
                    session_id="claude:s2",
                    title="运行出错",
                ),
            )
            assert ack2.queued == 2
            while await app.state.push_worker.process_once(promote_due=False):
                pass

            remaining = await app.state.repo.list_push_clients_for_user(u1["user"]["id"])
            assert remaining == []

            # Re-register and test DELETE /push/token
            await client.put(
                "/push/token",
                headers=h1,
                json={"client_id": "cli_ios_1", "platform": "ios", "push_token": "jpush_reg_ios_002"},
            )
            del_other = await client.delete("/push/token", headers=h2, params={"client_id": "cli_ios_1"})
            assert del_other.status_code == 403
            del_ok = await client.delete("/push/token", headers=h1, params={"client_id": "cli_ios_1"})
            assert del_ok.status_code == 200
            assert del_ok.json() == {"ok": True, "removed": True}
            del_again = await client.delete("/push/token", headers=h1, params={"client_id": "cli_ios_1"})
            assert del_again.status_code == 200
            assert del_again.json() == {"ok": True, "removed": False}

            # GET /push/config exposes active ios_route / android_route so mobile clients register the matching token.
            cfg_res = await client.get("/push/config")
            assert cfg_res.status_code == 200
            assert cfg_res.json() == {
                "ios_route": "jpush",
                "android_route": "jpush",
                "web_push_enabled": False,
                "vapid_public_key": None,
                "apns_live_activity_enabled": False,
                "apns_live_activity_push_to_start_enabled": False,
            }


def test_device_palette_matches_shared_contract() -> None:
    contract_path = Path(__file__).resolve().parents[2] / "contracts" / "aa-v3" / "device-palette.json"
    contract = json.loads(contract_path.read_text(encoding="utf-8"))
    assert contract["schema_version"] == 1
    assert contract["contract"] == "aa-v3/device-palette"
    assert DEFAULT_DEVICE_COLOR_COUNT == contract["default_fallback_count"]
    assert list(DEVICE_COLOR_PALETTE) == [s["id"] for s in contract["swatches"]]
    for vec in contract["hash_vectors"]:
        assert resolve_device_color_id(vec["device_id"], None) == vec["expected_id"]
