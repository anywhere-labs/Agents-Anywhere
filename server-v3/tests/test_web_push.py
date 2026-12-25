from __future__ import annotations

import json
import struct
from dataclasses import replace

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from aa_control.app import create_app
from aa_control.core.config import PushConfig, WebPushConfig, _parse_web_push_env
from aa_control.core.models import PushNotificationRequest
from aa_control.core.push import (
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    b64url_encode,
)
from aa_control.infra.push import (
    PlatformPushProvider,
    PushDeliveryEnvelope,
    PushPermanentError,
    PushRetryableError,
    PushTokenInvalidError,
    WebPushSender,
)
from aa_control.infra.push.webpush import (
    derive_vapid_public_key_b64url,
    encrypt_aes128gcm,
    load_vapid_private_key,
)


def _generate_p256_pair() -> tuple[ec.EllipticCurvePrivateKey, bytes, str, str]:
    priv = ec.generate_private_key(ec.SECP256R1())
    pub_bytes = priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    priv_pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    raw_priv_int = priv.private_numbers().private_value
    raw_priv_b64 = b64url_encode(raw_priv_int.to_bytes(32, "big"))
    return priv, pub_bytes, priv_pem, raw_priv_b64


def _decrypt_aes128gcm(
    ciphertext_body: bytes,
    *,
    ua_private_key: ec.EllipticCurvePrivateKey,
    auth_secret: bytes,
) -> bytes:
    """Independent receiver-side RFC 8291 / RFC 8188 decryptor for testing."""
    salt = ciphertext_body[:16]
    rs, key_id_len = struct.unpack(">IB", ciphertext_body[16:21])
    assert rs >= 18
    assert key_id_len == 65
    as_pub_bytes = ciphertext_body[21 : 21 + key_id_len]
    encrypted_record = ciphertext_body[21 + key_id_len :]

    ua_pub_bytes = ua_private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    as_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_pub_bytes)
    ecdh_secret = ua_private_key.exchange(ec.ECDH(), as_pub)
    key_info = b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes
    ikm = HKDF(algorithm=hashes.SHA256(), length=32, salt=auth_secret, info=key_info).derive(ecdh_secret)
    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)
    padded = AESGCM(cek).decrypt(nonce, encrypted_record, None)
    # Strip trailing 0x00 padding bytes and verify final-record delimiter 0x02.
    trimmed = padded.rstrip(b"\x00")
    assert trimmed.endswith(b"\x02")
    return trimmed[:-1]


def test_vapid_key_loading_and_env_parsing(monkeypatch) -> None:
    priv, pub_bytes, priv_pem, raw_priv_b64 = _generate_p256_pair()
    expected_pub = b64url_encode(pub_bytes)

    from_pem = load_vapid_private_key(priv_pem)
    from_raw = load_vapid_private_key(raw_priv_b64)
    assert derive_vapid_public_key_b64url(from_pem) == expected_pub
    assert derive_vapid_public_key_b64url(from_raw) == expected_pub
    assert derive_vapid_public_key_b64url(priv) == expected_pub

    # Mismatched public key is rejected immediately at sender construction.
    _, other_pub_bytes, _, _ = _generate_p256_pair()
    with pytest.raises(ValueError, match="does not match"):
        WebPushSender(
            WebPushConfig(
                vapid_private_key=raw_priv_b64,
                vapid_public_key=b64url_encode(other_pub_bytes),
                vapid_subject="mailto:ops@example.test",
            )
        )

    # Invalid subject is rejected.
    with pytest.raises(ValueError, match="vapid_subject"):
        WebPushConfig(vapid_private_key=raw_priv_b64, vapid_subject="http://insecure.example.test")

    # Env parsing works for raw key + optional derived public key.
    monkeypatch.setenv("AA_CONTROL_WEB_PUSH_VAPID_PRIVATE_KEY", raw_priv_b64)
    monkeypatch.setenv("AA_CONTROL_WEB_PUSH_VAPID_SUBJECT", "mailto:ops@example.test")
    monkeypatch.delenv("AA_CONTROL_WEB_PUSH_VAPID_PRIVATE_KEY_PATH", raising=False)
    monkeypatch.delenv("AA_CONTROL_WEB_PUSH_VAPID_PUBLIC_KEY", raising=False)
    parsed = _parse_web_push_env()
    assert parsed is not None
    assert parsed.vapid_subject == "mailto:ops@example.test"


def test_aes128gcm_roundtrip_encryption() -> None:
    ua_priv, ua_pub_bytes, _, _ = _generate_p256_pair()
    auth_secret = b"0123456789abcdef"
    plaintext = json.dumps({"title": "等待审批", "body": "请确认命令执行"}).encode("utf-8")

    encrypted = encrypt_aes128gcm(plaintext, p256dh=ua_pub_bytes, auth_secret=auth_secret)
    decrypted = _decrypt_aes128gcm(encrypted, ua_private_key=ua_priv, auth_secret=auth_secret)
    assert decrypted == plaintext


async def test_web_push_sender_encrypts_signs_and_classifies_responses() -> None:
    vapid_priv, _, _, raw_priv_b64 = _generate_p256_pair()
    ua_priv, ua_pub_bytes, _, _ = _generate_p256_pair()
    auth_secret = b"fedcba9876543210"
    subscription_json = json.dumps(
        {
            "endpoint": "https://push.example.test/v2/sub-abc",
            "keys": {
                "p256dh": b64url_encode(ua_pub_bytes),
                "auth": b64url_encode(auth_secret),
            },
        }
    )

    captured: list[httpx.Request] = []
    next_response = {"status": 201, "headers": {}}

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(next_response["status"], headers=next_response["headers"])

    http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    sender = WebPushSender(
        WebPushConfig(
            vapid_private_key=raw_priv_b64,
            vapid_subject="mailto:alerts@example.test",
        ),
        http_client=http_client,
        clock=lambda: 1_700_000_000.0,
    )
    try:
        # 1) Normal device approval notification
        normal_env = PushDeliveryEnvelope(
            job_id="job_1",
            client_id="web-1",
            platform="web",
            push_token=subscription_json,
            device_id="dev_1",
            event_type="approval",
            encrypted_device=False,
            title="等待审批 · Fix bug",
            body="Claude Code · MacBook",
            session_id="claude:sess-9",
            attempt=1,
        )
        await sender.send(normal_env)
        assert len(captured) == 1
        req = captured[0]
        assert str(req.url) == "https://push.example.test/v2/sub-abc"
        assert req.headers["content-encoding"] == "aes128gcm"
        assert req.headers["urgency"] == "high"
        assert req.headers["ttl"] == "86400"

        # Verify VAPID JWT signature & claims.
        auth_header = req.headers["authorization"]
        assert auth_header.startswith("vapid t=")
        token_part, key_part = auth_header.removeprefix("vapid ").split(", ")
        assert key_part == f"k={sender.public_key}"
        claims = jwt.decode(
            token_part.removeprefix("t="),
            vapid_priv.public_key(),
            algorithms=["ES256"],
            audience="https://push.example.test",
            options={"verify_exp": False},
        )
        assert claims["sub"] == "mailto:alerts@example.test"
        assert claims["exp"] == 1_700_000_000 + 12 * 3600

        # Decrypt body and check payload + deep-link URL.
        payload = json.loads(_decrypt_aes128gcm(req.content, ua_private_key=ua_priv, auth_secret=auth_secret))
        assert payload["title"] == "等待审批 · Fix bug"
        assert payload["body"] == "Claude Code · MacBook"
        assert payload["device_id"] == "dev_1"
        assert payload["session_id"] == "claude:sess-9"
        assert payload["url"] == "/sessions/dev_1/claude%3Asess-9"
        assert payload["encrypted"] is False

        # 2) Encrypted device strips all sensitive content even if envelope carried it.
        enc_env = PushDeliveryEnvelope(
            job_id="job_2",
            client_id="web-1",
            platform="web",
            push_token=subscription_json,
            device_id="dev_enc",
            event_type="approval",
            encrypted_device=True,
            title="LEAKED TITLE",
            body="LEAKED BODY",
            session_id="secret:session",
            attempt=1,
        )
        await sender.send(enc_env)
        enc_payload = json.loads(
            _decrypt_aes128gcm(captured[1].content, ua_private_key=ua_priv, auth_secret=auth_secret)
        )
        assert enc_payload["title"] == ENCRYPTED_PUSH_TITLE
        assert enc_payload["body"] == GENERIC_ENCRYPTED_ALERTS["approval"]
        assert "session_id" not in enc_payload
        assert enc_payload["url"] == "/devices/dev_enc"
        assert enc_payload["encrypted"] is True

        # 3) Response error classifications
        next_response.update({"status": 410, "headers": {}})
        with pytest.raises(PushTokenInvalidError):
            await sender.send(normal_env)

        next_response.update({"status": 404, "headers": {}})
        with pytest.raises(PushTokenInvalidError):
            await sender.send(normal_env)

        next_response.update({"status": 429, "headers": {"Retry-After": "12"}})
        with pytest.raises(PushRetryableError) as exc_info:
            await sender.send(normal_env)
        assert exc_info.value.retry_after_seconds == 12.0

        next_response.update({"status": 403, "headers": {}})
        with pytest.raises(PushPermanentError):
            await sender.send(normal_env)

        # 4) Malformed stored token triggers auto-cleanup via PushTokenInvalidError
        bad_env = replace(normal_env, push_token="not-json")
        with pytest.raises(PushTokenInvalidError):
            await sender.send(bad_env)
    finally:
        await http_client.aclose()


async def test_web_push_http_endpoints_dedup_ownership_and_410_autoclean(
    settings, db_engine, redis_client, router_pool
) -> None:
    _, _, _, raw_priv_b64 = _generate_p256_pair()
    ua_priv, ua_pub_bytes, _, _ = _generate_p256_pair()
    auth_secret = b"abcdef0123456789"

    push_status_code = {"status": 201}
    delivered_bodies: list[bytes] = []

    def push_handler(request: httpx.Request) -> httpx.Response:
        delivered_bodies.append(request.content)
        return httpx.Response(push_status_code["status"])

    push_http = httpx.AsyncClient(transport=httpx.MockTransport(push_handler))
    web_sender = WebPushSender(
        WebPushConfig(
            vapid_private_key=raw_priv_b64,
            vapid_subject="mailto:push@example.test",
        ),
        http_client=push_http,
    )
    provider = PlatformPushProvider(web_push=web_sender)
    cfg = replace(
        settings,
        push=PushConfig(web_push=WebPushConfig(vapid_private_key=raw_priv_b64, vapid_subject="mailto:push@example.test")),
        push_dedup_window_seconds=10,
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
    try:
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1) Public VAPID key + readyz status
            vapid_res = await client.get("/push/vapid-public-key")
            assert vapid_res.status_code == 200
            assert vapid_res.json() == {"enabled": True, "public_key": web_sender.public_key}

            ready = (await client.get("/readyz")).json()
            assert ready["push"]["web_push"] == "configured"

            # 2) Register two users
            u1 = (
                await client.post(
                    "/auth/register",
                    json={"email": "u1@example.test", "password": "password-1234", "display_name": "U1"},
                )
            ).json()
            u2 = (
                await client.post(
                    "/auth/register",
                    json={"email": "u2@example.test", "password": "password-1234", "display_name": "U2"},
                )
            ).json()
            hdr1 = {"Authorization": f"Bearer {u1['access_token']}"}
            hdr2 = {"Authorization": f"Bearer {u2['access_token']}"}

            # Reject insecure http:// endpoint
            bad_sub = await client.put(
                "/push/subscription",
                json={
                    "client_id": "web-u1",
                    "subscription": {
                        "endpoint": "http://insecure.example.test/push",
                        "keys": {
                            "p256dh": b64url_encode(ua_pub_bytes),
                            "auth": b64url_encode(auth_secret),
                        },
                    },
                },
                headers=hdr1,
            )
            assert bad_sub.status_code == 422

            # Valid subscription for u1
            ok_sub = await client.put(
                "/push/subscription",
                json={
                    "client_id": "web-u1",
                    "label": "Chrome macOS",
                    "subscription": {
                        "endpoint": "https://push.example.test/sub/u1",
                        "keys": {
                            "p256dh": b64url_encode(ua_pub_bytes),
                            "auth": b64url_encode(auth_secret),
                        },
                    },
                },
                headers=hdr1,
            )
            assert ok_sub.status_code == 200
            ok_sub_body = ok_sub.json()
            assert ok_sub_body["ok"] is True
            assert ok_sub_body["client_id"] == "web-u1"
            assert isinstance(ok_sub_body["subscription_version"], str) and len(ok_sub_body["subscription_version"]) >= 8

            # User 2 cannot hijack or delete User 1's client_id
            hijack = await client.put(
                "/push/subscription",
                json={
                    "client_id": "web-u1",
                    "subscription": {
                        "endpoint": "https://push.example.test/sub/evil",
                        "keys": {
                            "p256dh": b64url_encode(ua_pub_bytes),
                            "auth": b64url_encode(auth_secret),
                        },
                    },
                },
                headers=hdr2,
            )
            assert hijack.status_code == 403

            steal_del = await client.delete("/push/subscription", params={"client_id": "web-u1"}, headers=hdr2)
            assert steal_del.status_code == 403

            # 3) Register device for u1, fire notify_from_device + verify dedup + worker delivery
            dev = (
                await client.post(
                    "/devices/register",
                    json={"name": "Dev Mac", "platform": "macos", "mode_hint": "normal"},
                    headers=hdr1,
                )
            ).json()["device"]

            req = PushNotificationRequest(
                device_id=dev["id"],
                event_type="activity",
                session_id="codex:s-1",
                title="会话已完成 · Refactor",
                body="Codex · Dev Mac",
            )
            ack1 = await app.state.push_service.notify_from_device(authenticated_device_id=dev["id"], req=req)
            assert ack1.queued == 1
            # Immediate duplicate within dedup window is suppressed
            ack_dup = await app.state.push_service.notify_from_device(authenticated_device_id=dev["id"], req=req)
            assert ack_dup.queued == 0

            assert await app.state.push_worker.process_once() is True
            assert len(delivered_bodies) == 1
            decoded = json.loads(
                _decrypt_aes128gcm(delivered_bodies[0], ua_private_key=ua_priv, auth_secret=auth_secret)
            )
            assert decoded["title"] == "会话已完成 · Refactor"
            assert decoded["url"] == f"/sessions/{dev['id']}/codex%3As-1"

            # 4) HTTP 410 Gone from push service auto-clears the stored subscription!
            push_status_code["status"] = 410
            ack2 = await app.state.push_service.notify_from_device(
                authenticated_device_id=dev["id"],
                req=PushNotificationRequest(
                    device_id=dev["id"],
                    event_type="error",
                    session_id="codex:s-1",
                    title="运行出错",
                ),
            )
            assert ack2.queued == 1
            assert await app.state.push_worker.process_once() is True
            remaining = await app.state.repo.list_push_clients_for_user(u1["user"]["id"])
            assert remaining == []

            # 5) Re-subscribe and explicitly DELETE /push/subscription
            await client.put(
                "/push/subscription",
                json={
                    "client_id": "web-u1",
                    "subscription": {
                        "endpoint": "https://push.example.test/sub/u1-new",
                        "keys": {
                            "p256dh": b64url_encode(ua_pub_bytes),
                            "auth": b64url_encode(auth_secret),
                        },
                    },
                },
                headers=hdr1,
            )
            del_res = await client.delete("/push/subscription", params={"client_id": "web-u1"}, headers=hdr1)
            assert del_res.status_code == 200
            assert del_res.json() == {"ok": True, "removed": True}
            assert await app.state.repo.list_push_clients_for_user(u1["user"]["id"]) == []
    finally:
        await push_http.aclose()


async def test_rpc_register_client_push_token_enforces_authenticated_client_id(app, http_client) -> None:
    import asyncio
    from types import SimpleNamespace

    from meshcall import PermissionDeniedError

    reg = (
        await http_client.post(
            "/auth/register",
            json={"email": "rpc-push@example.test", "password": "password-1234", "display_name": "RPC Push"},
        )
    ).json()
    uid = reg["user"]["id"]

    app.state.control_rpc.bind_loop(asyncio.get_running_loop())
    ctx = SimpleNamespace(token_principal=f"user:{uid}/client:client_self")

    # Mismatched client_id is rejected before touching DB.
    with pytest.raises(PermissionDeniedError):
        await app.state.control_rpc.register_client_push_token(
            client_id="client_other",
            platform="ios",
            ctx=ctx,
            push_token="apns-token-1",
        )

    # Matching client_id succeeds.
    res = await app.state.control_rpc.register_client_push_token(
        client_id="client_self",
        platform="ios",
        ctx=ctx,
        push_token="apns-token-1",
    )
    assert res.ok is True
    stored = await app.state.repo.get_client("client_self")
    assert stored is not None
    assert stored.user_id == uid
    assert stored.push_token == "apns-token-1"


async def test_push_preferences_and_collaborator_push_filtering(app, http_client) -> None:
    from aa_control.core.models import PushNotificationRequest

    reg = (
        await http_client.post(
            "/auth/register",
            json={"email": "push-pref@example.test", "password": "password-1234", "display_name": "Push Owner"},
        )
    ).json()
    hdr = {"Authorization": f"Bearer {reg['access_token']}"}

    # Register a mobile push token so notifications would queue when allowed.
    put_tok = await http_client.put(
        "/push/token",
        headers=hdr,
        json={"client_id": "ios_owner_1", "platform": "ios", "push_token": "apns-tok-owner-1234"},
    )
    assert put_tok.status_code == 200

    # Register owned device.
    dev_res = (
        await http_client.post(
            "/devices/register",
            headers=hdr,
            json={"name": "Owner Mac", "platform": "macos", "connector_version": "3.0.0", "mode_hint": "normal"},
        )
    ).json()
    dev_id = dev_res["device"]["id"]

    # Default preferences: notify_shared_activity is False; category & sound defaults are True.
    pref_get = await http_client.get("/push/preferences", headers=hdr)
    assert pref_get.status_code == 200
    assert pref_get.json() == {
        "notify_shared_activity": False,
        "notify_on_approval": True,
        "notify_on_question": True,
        "notify_on_complete": True,
        "notify_on_error": True,
        "notify_sound": True,
    }

    # Collaborator-triggered push is suppressed while notify_shared_activity is False.
    ack_suppressed = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev_id,
        req=PushNotificationRequest(
            device_id=dev_id,
            event_type="activity",
            session_id="claude:s1",
            title="Done",
            body="Claude · Owner Mac",
            actor_role="collaborator",
        ),
    )
    assert ack_suppressed.queued == 0

    # Backward compatibility: older Connector omitting actor_role (and owner actor_role) still delivers!
    ack_legacy = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev_id,
        req=PushNotificationRequest(
            device_id=dev_id,
            event_type="activity",
            session_id="claude:s2",
            title="Legacy Done",
            body="Claude · Owner Mac",
        ),
    )
    assert ack_legacy.queued == 1

    # Forward compatibility: PushNotificationRequest ignores unknown future fields.
    req_future = PushNotificationRequest.model_validate(
        {
            "device_id": dev_id,
            "event_type": "approval",
            "actor_role": "owner",
            "future_v4_flag": True,
        }
    )
    assert req_future.actor_role == "owner"

    # Opt-in to shared/collaborator notifications -> collaborator pushes now queue without resetting other prefs!
    pref_put = await http_client.put(
        "/push/preferences",
        headers=hdr,
        json={"notify_shared_activity": True, "unknown_future_pref": 123},
    )
    assert pref_put.status_code == 200
    assert pref_put.json() == {
        "notify_shared_activity": True,
        "notify_on_approval": True,
        "notify_on_question": True,
        "notify_on_complete": True,
        "notify_on_error": True,
        "notify_sound": True,
    }

    ack_allowed = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev_id,
        req=PushNotificationRequest(
            device_id=dev_id,
            event_type="approval",
            session_id="claude:s3",
            title="Approve",
            body="Claude · Owner Mac",
            actor_role="collaborator",
        ),
    )
    assert ack_allowed.queued == 1
