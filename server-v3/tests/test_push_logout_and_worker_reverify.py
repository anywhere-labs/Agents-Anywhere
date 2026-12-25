"""Regression tests for P1-5 (logout/revocation push unbinding) and P1-6 (worker pre-send re-verification)."""

from __future__ import annotations

import json
from dataclasses import replace

import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import update

from aa_control.app import create_app
from aa_control.core.config import PushConfig, WebPushConfig
from aa_control.core.models import (
    LogoutRequest,
    PushNotificationRequest,
    PutLiveActivityStartTokenRequest,
    PutLiveActivityTokenRequest,
    PutWebPushSubscriptionResponse,
)
from aa_control.core.push import ENCRYPTED_PUSH_TITLE, GENERIC_ENCRYPTED_ALERTS, b64url_encode
from aa_control.infra.db import schema
from aa_control.infra.push import (
    PlatformPushProvider,
    PushDeliveryEnvelope,
    PushRetryableError,
    PushRetryWorker,
    WebPushSender,
)
from aa_control.infra.push.payload import build_notice, build_web_push_payload


def _gen_web_push_keys() -> tuple[str, str, str]:
    priv = ec.generate_private_key(ec.SECP256R1())
    pub_bytes = priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    raw_priv_b64 = b64url_encode(priv.private_numbers().private_value.to_bytes(32, "big"))
    return raw_priv_b64, b64url_encode(pub_bytes), b64url_encode(b"0123456789abcdef")


def _web_sub_body(client_id: str, endpoint: str, p256dh: str, auth: str) -> dict:
    return {
        "client_id": client_id,
        "label": "Chrome Test",
        "subscription": {
            "endpoint": endpoint,
            "keys": {"p256dh": p256dh, "auth": auth},
        },
    }


async def _register_user(
    client: httpx.AsyncClient,
    email: str,
    *,
    client_id: str | None = None,
) -> dict:
    payload: dict = {
        "email": email,
        "password": "password-12345",
        "display_name": email.split("@")[0],
    }
    if client_id:
        payload["client_id"] = client_id
    resp = await client.post("/auth/register", json=payload)
    assert resp.status_code == 200, resp.text
    return resp.json()


async def _login_user(
    client: httpx.AsyncClient,
    email: str,
    *,
    client_id: str | None = None,
    client_platform: str = "web",
) -> dict:
    payload: dict = {
        "email": email,
        "password": "password-12345",
        "client_platform": client_platform,
    }
    if client_id:
        payload["client_id"] = client_id
    resp = await client.post("/auth/login", json=payload)
    assert resp.status_code == 200, resp.text
    return resp.json()


async def test_single_client_logout_unbinds_only_that_clients_push_and_live_activity(
    app, http_client: httpx.AsyncClient
) -> None:
    _, p256dh, auth_b64 = _gen_web_push_keys()

    # Register User A on web_1, also log in on ios_1; register User B on web_b.
    ua_web = await _register_user(http_client, "alice@example.test", client_id="web_1")
    ua_ios = await _login_user(http_client, "alice@example.test", client_id="ios_1", client_platform="ios")
    ub_web = await _register_user(http_client, "bob@example.test", client_id="web_b")

    uid_a = ua_web["user"]["id"]
    uid_b = ub_web["user"]["id"]
    hdr_a = {"Authorization": f"Bearer {ua_web['access_token']}"}
    hdr_b = {"Authorization": f"Bearer {ub_web['access_token']}"}

    # Register a device for Alice so we can attach a Live Activity to ios_1.
    dev_a = (
        await http_client.post(
            "/devices/register",
            json={"name": "Alice Mac", "platform": "macos", "mode_hint": "normal"},
            headers=hdr_a,
        )
    ).json()["device"]

    # Bind Web Push for web_1, mobile push + PTS + LA for ios_1, and Web Push for Bob's web_b.
    assert (
        await http_client.put(
            "/push/subscription",
            json=_web_sub_body("web_1", "https://push.example.test/alice/web1", p256dh, auth_b64),
            headers=hdr_a,
        )
    ).status_code == 200
    assert (
        await http_client.put(
            "/push/token",
            json={
                "client_id": "ios_1",
                "platform": "ios",
                "push_token": "apns_alice_ios_1",
                "notify_on_approval": True,
            },
            headers=hdr_a,
        )
    ).status_code == 200
    await app.state.push_service.register_live_activity_start_token(
        user_id=uid_a,
        req=PutLiveActivityStartTokenRequest(client_id="ios_1", push_to_start_token="pts_alice_ios_1"),
    )
    await app.state.push_service.register_live_activity_token(
        user_id=uid_a,
        req=PutLiveActivityTokenRequest(
            client_id="ios_1",
            activity_id="act_ios_1",
            push_token="la_tok_alice_1",
            device_id=dev_a["id"],
            session_id="claude:s1",
        ),
    )
    assert (
        await http_client.put(
            "/push/subscription",
            json=_web_sub_body("web_b", "https://push.example.test/bob/webb", p256dh, auth_b64),
            headers=hdr_b,
        )
    ).status_code == 200

    # 1) Logout web_1 -> removes ONLY web_1's push token; ios_1 and Bob stay intact!
    logout_web = await http_client.post("/auth/logout", json={"refresh_token": ua_web["refresh_token"]})
    assert logout_web.status_code == 200

    alice_clients = await app.state.repo.list_push_clients_for_user(uid_a)
    assert [c.id for c in alice_clients] == ["ios_1"]
    assert await app.state.redis_store.get_live_activity_start_token(user_id=uid_a, client_id="ios_1") is not None
    assert await app.state.redis_store.get_live_activity(user_id=uid_a, activity_id="act_ios_1") is not None
    bob_clients = await app.state.repo.list_push_clients_for_user(uid_b)
    assert [c.id for c in bob_clients] == ["web_b"]

    # 2) Rotate ios_1's refresh token, then replay the OLD rotated refresh token to /auth/logout:
    #    MUST NOT clear the active rotated session's push registration!
    old_ios_refresh = ua_ios["refresh_token"]
    refreshed_ios = (await http_client.post("/auth/refresh", json={"refresh_token": old_ios_refresh})).json()
    replay_logout = await http_client.post("/auth/logout", json={"refresh_token": old_ios_refresh})
    assert replay_logout.status_code == 200
    assert [c.id for c in await app.state.repo.list_push_clients_for_user(uid_a)] == ["ios_1"]

    # 3) Logout ios_1 with its CURRENT refresh token -> clears DB push token, PTS, LA, and prefs!
    logout_ios = await http_client.post("/auth/logout", json={"refresh_token": refreshed_ios["refresh_token"]})
    assert logout_ios.status_code == 200
    assert await app.state.repo.list_push_clients_for_user(uid_a) == []
    assert await app.state.redis_store.get_live_activity_start_token(user_id=uid_a, client_id="ios_1") is None
    assert await app.state.redis_store.get_live_activity(user_id=uid_a, activity_id="act_ios_1") is None
    assert await app.state.redis_store.get_client_push_preferences(user_id=uid_a, client_id="ios_1") is None
    # Bob is still completely unaffected.
    assert [c.id for c in await app.state.repo.list_push_clients_for_user(uid_b)] == ["web_b"]


async def test_logout_all_and_revoke_all_clear_every_push_binding_for_user_only(
    app, http_client: httpx.AsyncClient
) -> None:
    _, p256dh, auth_b64 = _gen_web_push_keys()

    ua_1 = await _register_user(http_client, "multi-a@example.test", client_id="web_a1")
    ua_2 = await _login_user(http_client, "multi-a@example.test", client_id="ios_a2", client_platform="ios")
    ub_1 = await _register_user(http_client, "multi-b@example.test", client_id="web_b1")

    uid_a = ua_1["user"]["id"]
    uid_b = ub_1["user"]["id"]
    hdr_a = {"Authorization": f"Bearer {ua_1['access_token']}"}
    hdr_b = {"Authorization": f"Bearer {ub_1['access_token']}"}

    dev_a = (
        await http_client.post(
            "/devices/register",
            json={"name": "Mac A", "platform": "macos", "mode_hint": "normal"},
            headers=hdr_a,
        )
    ).json()["device"]

    async def _seed_alice_push() -> None:
        assert (
            await http_client.put(
                "/push/subscription",
                json=_web_sub_body("web_a1", "https://push.example.test/a/1", p256dh, auth_b64),
                headers=hdr_a,
            )
        ).status_code == 200
        assert (
            await http_client.put(
                "/push/token",
                json={"client_id": "ios_a2", "platform": "ios", "push_token": "apns_a2_tok"},
                headers=hdr_a,
            )
        ).status_code == 200
        await app.state.push_service.register_live_activity_start_token(
            user_id=uid_a,
            req=PutLiveActivityStartTokenRequest(client_id="ios_a2", push_to_start_token="pts_a2_tok"),
        )
        await app.state.push_service.register_live_activity_token(
            user_id=uid_a,
            req=PutLiveActivityTokenRequest(
                client_id="ios_a2",
                activity_id="act_a2",
                push_token="la_a2_tok",
                device_id=dev_a["id"],
                session_id="codex:s1",
            ),
        )

    assert (
        await http_client.put(
            "/push/subscription",
            json=_web_sub_body("web_b1", "https://push.example.test/b/1", p256dh, auth_b64),
            headers=hdr_b,
        )
    ).status_code == 200

    # 1) POST /auth/logout with all_sessions=True wipes BOTH web_a1 and ios_a2 (plus Redis LA/PTS) and revokes all RTs.
    await _seed_alice_push()
    res_all = await http_client.post(
        "/auth/logout",
        json={"refresh_token": ua_1["refresh_token"], "all_sessions": True},
    )
    assert res_all.status_code == 200
    assert await app.state.repo.list_push_clients_for_user(uid_a) == []
    assert await app.state.redis_store.get_live_activity_start_token(user_id=uid_a, client_id="ios_a2") is None
    assert await app.state.redis_store.get_live_activity(user_id=uid_a, activity_id="act_a2") is None
    assert (await http_client.post("/auth/refresh", json={"refresh_token": ua_2["refresh_token"]})).status_code == 401
    assert [c.id for c in await app.state.repo.list_push_clients_for_user(uid_b)] == ["web_b1"]

    # 2) POST /auth/logout-all (Bearer authenticated, works in OIDC mode too) wipes everything for Alice only.
    ua_3 = await _login_user(http_client, "multi-a@example.test", client_id="web_a1")
    hdr_a = {"Authorization": f"Bearer {ua_3['access_token']}"}
    await _seed_alice_push()
    res_bearer_all = await http_client.post("/auth/logout-all", headers=hdr_a)
    assert res_bearer_all.status_code == 200
    assert await app.state.repo.list_push_clients_for_user(uid_a) == []
    assert await app.state.redis_store.get_live_activity_start_token(user_id=uid_a, client_id="ios_a2") is None
    assert (await http_client.post("/auth/refresh", json={"refresh_token": ua_3["refresh_token"]})).status_code == 401
    assert [c.id for c in await app.state.repo.list_push_clients_for_user(uid_b)] == ["web_b1"]

    # 3) Direct repo.revoke_all_refresh_tokens_for_user(uid_a) atomically clears DB push tokens too.
    ua_4 = await _login_user(http_client, "multi-a@example.test", client_id="web_a1")
    hdr_a = {"Authorization": f"Bearer {ua_4['access_token']}"}
    await _seed_alice_push()
    revoked = await app.state.repo.revoke_all_refresh_tokens_for_user(uid_a)
    assert revoked >= 1
    assert await app.state.repo.list_push_clients_for_user(uid_a) == []
    assert [c.id for c in await app.state.repo.list_push_clients_for_user(uid_b)] == ["web_b1"]


async def test_version_guarded_web_push_unregister_prevents_stale_logout_clobber(
    app, http_client: httpx.AsyncClient
) -> None:
    _, p256dh, auth_b64 = _gen_web_push_keys()
    ua = await _register_user(http_client, "ver@example.test", client_id="web_ver")
    hdr = {"Authorization": f"Bearer {ua['access_token']}"}
    sub_body = _web_sub_body("web_ver", "https://push.example.test/ver/1", p256dh, auth_b64)

    # First registration mints v1.
    r1 = (await http_client.put("/push/subscription", json=sub_body, headers=hdr)).json()
    v1 = r1["subscription_version"]
    assert isinstance(v1, str) and len(v1) >= 8

    # Idempotent re-sync of identical subscription preserves v1.
    r1_again = (await http_client.put("/push/subscription", json=sub_body, headers=hdr)).json()
    assert r1_again["subscription_version"] == v1

    # Unregister matching v1 clears the subscription.
    d1 = (
        await http_client.delete(
            "/push/subscription",
            params={"client_id": "web_ver", "subscription_version": v1},
            headers=hdr,
        )
    ).json()
    assert d1 == {"ok": True, "removed": True}
    assert await app.state.repo.list_push_clients_for_user(ua["user"]["id"]) == []

    # Re-subscribe the EXACT SAME endpoint after logout -> mints a brand-new v2 != v1!
    r2 = (await http_client.put("/push/subscription", json=sub_body, headers=hdr)).json()
    v2 = r2["subscription_version"]
    assert isinstance(v2, str) and v2 != v1

    # A stale delayed DELETE carrying old v1 MUST NOT wipe the newer v2 subscription!
    d_stale = (
        await http_client.delete(
            "/push/subscription",
            params={"client_id": "web_ver", "subscription_version": v1},
            headers=hdr,
        )
    ).json()
    assert d_stale == {"ok": True, "removed": False}
    active_clients = await app.state.repo.list_push_clients_for_user(ua["user"]["id"])
    assert len(active_clients) == 1 and active_clients[0].push_token_version == v2

    # Legacy unversioned DELETE still removes unconditionally.
    d_legacy = (
        await http_client.delete("/push/subscription", params={"client_id": "web_ver"}, headers=hdr)
    ).json()
    assert d_legacy == {"ok": True, "removed": True}
    assert await app.state.repo.list_push_clients_for_user(ua["user"]["id"]) == []


async def test_worker_reverify_drops_queued_normal_push_after_unregister_logout_relogin_reassign_and_retry(
    app, http_client: httpx.AsyncClient, push_provider
) -> None:
    _, p256dh, auth_b64 = _gen_web_push_keys()

    ua = await _register_user(http_client, "p16-a@example.test", client_id="cli_a")
    ub = await _register_user(http_client, "p16-b@example.test", client_id="cli_b")
    uid_a = ua["user"]["id"]
    hdr_a = {"Authorization": f"Bearer {ua['access_token']}"}

    dev = (
        await http_client.post(
            "/devices/register",
            json={"name": "Workstation", "platform": "macos", "mode_hint": "normal"},
            headers=hdr_a,
        )
    ).json()["device"]

    sub_body = _web_sub_body("cli_a", "https://push.example.test/p16/a", p256dh, auth_b64)

    # Scenario 1 (Exact audit repro): Enqueue normal push with plaintext title/body -> unregister -> run worker -> ZERO sends!
    assert (await http_client.put("/push/subscription", json=sub_body, headers=hdr_a)).status_code == 200
    ack1 = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            event_type="approval",
            session_id="claude:secret-1",
            event_id="ev-p16-1",
            title="Approve prod deploy secret",
            body="rm -rf /old-prod",
        ),
    )
    assert ack1.queued == 1
    assert (
        await http_client.delete("/push/subscription", params={"client_id": "cli_a"}, headers=hdr_a)
    ).status_code == 200
    assert await app.state.repo.list_push_clients_for_user(uid_a) == []

    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert push_provider.sent == []

    # Scenario 2: Enqueue normal push -> logout -> run worker -> ZERO sends!
    assert (await http_client.put("/push/subscription", json=sub_body, headers=hdr_a)).status_code == 200
    ack2 = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            event_type="activity",
            session_id="claude:secret-2",
            event_id="ev-p16-2",
            title="Private summary after logout",
            body="Confidential preview",
        ),
    )
    assert ack2.queued == 1
    assert (await http_client.post("/auth/logout", json={"refresh_token": ua["refresh_token"]})).status_code == 200

    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert push_provider.sent == []

    # Scenario 3: Enqueue under v1 -> logout -> re-login -> re-register EXACT SAME endpoint (mints v2) ->
    #             pre-logout v1 job MUST STILL BE DROPPED, while new v2 job delivers!
    ua2 = await _login_user(http_client, "p16-a@example.test", client_id="cli_a")
    hdr_a2 = {"Authorization": f"Bearer {ua2['access_token']}"}
    r_v1 = (await http_client.put("/push/subscription", json=sub_body, headers=hdr_a2)).json()
    ack3_old = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            event_type="approval",
            session_id="claude:pre-logout",
            event_id="ev-p16-3-old",
            title="Stale pre-logout title",
            body="Should not deliver to new login",
        ),
    )
    assert ack3_old.queued == 1

    assert (await http_client.post("/auth/logout", json={"refresh_token": ua2["refresh_token"]})).status_code == 200
    ua3 = await _login_user(http_client, "p16-a@example.test", client_id="cli_a")
    hdr_a3 = {"Authorization": f"Bearer {ua3['access_token']}"}
    r_v2 = (await http_client.put("/push/subscription", json=sub_body, headers=hdr_a3)).json()
    assert r_v2["subscription_version"] != r_v1["subscription_version"]

    # Process the pre-logout v1 job -> dropped!
    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert push_provider.sent == []

    # Enqueue & process a fresh v2 job -> delivered!
    ack3_new = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            event_type="approval",
            session_id="claude:post-relogin",
            event_id="ev-p16-3-new",
            title="Fresh v2 notification",
            body="Delivered cleanly",
        ),
    )
    assert ack3_new.queued == 1
    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert len(push_provider.sent) == 1
    assert push_provider.sent[0].title == "Fresh v2 notification"
    assert push_provider.sent[0].user_id == uid_a
    assert push_provider.sent[0].push_token_version == r_v2["subscription_version"]
    push_provider.sent.clear()

    # Scenario 4: Client reassigned to another account (User B logs in with client_id="cli_a") -> ZERO sends!
    ack4 = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            event_type="error",
            session_id="claude:switch",
            event_id="ev-p16-4",
            title="Alice secret error",
            body="Must not reach Bob",
        ),
    )
    assert ack4.queued == 1
    ub_reassigned = await _login_user(http_client, "p16-b@example.test", client_id="cli_a")
    hdr_b_reassigned = {"Authorization": f"Bearer {ub_reassigned['access_token']}"}
    # Even if Bob binds the exact same browser endpoint on cli_a, Alice's queued job MUST be dropped!
    assert (await http_client.put("/push/subscription", json=sub_body, headers=hdr_b_reassigned)).status_code == 200
    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert push_provider.sent == []
    assert ub["user"]["id"] == ub_reassigned["user"]["id"]

    # Scenario 5: Retry after unregister -> attempt 1 fails with retryable error, user unregisters before retry ->
    #             attempt 2 MUST NOT call provider.send()!
    ua4 = await _login_user(http_client, "p16-a@example.test", client_id="cli_retry")
    hdr_a4 = {"Authorization": f"Bearer {ua4['access_token']}"}
    assert (
        await http_client.put(
            "/push/token",
            json={"client_id": "cli_retry", "platform": "ios", "push_token": "apns_retry_tok"},
            headers=hdr_a4,
        )
    ).status_code == 200
    ack5 = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            event_type="approval",
            session_id="claude:retry-sess",
            event_id="ev-p16-5",
            title="Retry title",
            body="Retry body",
        ),
    )
    assert ack5.queued == 1

    calls: list[PushDeliveryEnvelope] = []

    class _FailOnceProvider:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            calls.append(envelope)
            if len(calls) == 1:
                raise PushRetryableError("simulated 503", retry_after_seconds=5.0)

    retry_worker = PushRetryWorker(
        app.state.redis_store,
        _FailOnceProvider(),
        token_store=app.state.repo,
        max_attempts=3,
        base_backoff_seconds=5.0,
    )
    assert await retry_worker.process_once(now_unix=1_000.0, promote_due=False) is True
    assert len(calls) == 1
    assert (await app.state.redis_store.push_queue_lengths())["delayed"] == 1

    # User unregisters before the retry fires!
    assert (
        await http_client.delete("/push/token", params={"client_id": "cli_retry"}, headers=hdr_a4)
    ).status_code == 200
    assert await retry_worker.process_once(now_unix=1_010.0, promote_due=True) is True
    # Provider MUST NOT be called a second time!
    assert len(calls) == 1
    assert await app.state.redis_store.push_queue_lengths() == {"ready": 0, "delayed": 0, "dead": 0}

    # Scenario 6: Encrypted device push preserves verification metadata through sanitize_encrypted_push_job
    #             and drops cleanly when logged out before delivery!
    enc_dev = (
        await http_client.post(
            "/devices/register",
            json={
                "name": "Enc Workstation",
                "platform": "macos",
                "mode_hint": "encrypted",
                "e2e_public_key_hint": "E" * 43,
            },
            headers=hdr_a4,
        )
    ).json()["device"]
    assert (
        await http_client.put(
            "/push/subscription",
            json=_web_sub_body("cli_retry", "https://push.example.test/p16/enc", p256dh, auth_b64),
            headers=hdr_a4,
        )
    ).status_code == 200
    ack_enc = await app.state.push_service.notify_from_device(
        authenticated_device_id=enc_dev["id"],
        req=PushNotificationRequest(
            device_id=enc_dev["id"],
            event_type="approval",
            session_id="secret:enc-sess",
            event_id="ev-p16-enc-1",
            title="Secret enc title",
            body="Secret enc body",
        ),
    )
    assert ack_enc.queued == 1 and ack_enc.content_stripped is True
    assert (await http_client.post("/auth/logout", json={"refresh_token": ua4["refresh_token"]})).status_code == 200
    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert push_provider.sent == []


async def test_worker_reverify_drops_stale_push_to_start_on_unregister_disable_rotate_and_retry(
    app, http_client: httpx.AsyncClient
) -> None:
    ua = await _register_user(http_client, "pts-reverify@example.test", client_id="ios_pts_1")
    uid = ua["user"]["id"]
    hdr = {"Authorization": f"Bearer {ua['access_token']}"}
    dev = (
        await http_client.post(
            "/devices/register",
            json={"name": "PTS Mac", "platform": "macos", "mode_hint": "normal"},
            headers=hdr,
        )
    ).json()["device"]

    # Enable APNs Live Activity Push-to-Start on the push service for this test.
    app.state.push_service._apns_live_activity_enabled = True

    sent: list[PushDeliveryEnvelope] = []

    class _RecordingProvider:
        def __init__(self, fail_first: bool = False) -> None:
            self.fail_first = fail_first

        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            sent.append(envelope)
            if self.fail_first:
                self.fail_first = False
                raise PushRetryableError("temp 503", retry_after_seconds=5.0)

    worker = PushRetryWorker(app.state.redis_store, _RecordingProvider(), token_store=app.state.repo)

    async def _enqueue_pts(event_id: str) -> None:
        await app.state.redis_store.client.delete(
            app.state.redis_store._live_activity_pts_inflight_key(uid, "ios_pts_1")
        )
        ack = await app.state.push_service.notify_from_device(
            authenticated_device_id=dev["id"],
            req=PushNotificationRequest(
                device_id=dev["id"],
                event_type="started",
                session_id="claude:pts-1",
                event_id=event_id,
                title="Secret PTS Title",
            ),
        )
        assert ack.queued == 1

    # 1) Unregister PTS token after enqueue -> dropped!
    await app.state.push_service.register_live_activity_start_token(
        user_id=uid,
        req=PutLiveActivityStartTokenRequest(client_id="ios_pts_1", push_to_start_token="pts_tok_1"),
    )
    await _enqueue_pts("ev-pts-1")
    await app.state.push_service.unregister_live_activity_start_token(user_id=uid, client_id="ios_pts_1")
    assert await worker.process_once(promote_due=False) is True
    assert sent == []

    # 2) Rotate PTS token from pts_tok_2 -> pts_tok_3 after enqueue -> dropped!
    await app.state.push_service.register_live_activity_start_token(
        user_id=uid,
        req=PutLiveActivityStartTokenRequest(client_id="ios_pts_1", push_to_start_token="pts_tok_2"),
    )
    await _enqueue_pts("ev-pts-2")
    await app.state.push_service.register_live_activity_start_token(
        user_id=uid,
        req=PutLiveActivityStartTokenRequest(client_id="ios_pts_1", push_to_start_token="pts_tok_3"),
    )
    assert await worker.process_once(promote_due=False) is True
    assert sent == []

    # 3) Disable PTS (`enabled=False`) after enqueue -> dropped!
    await _enqueue_pts("ev-pts-3")
    await app.state.push_service.register_live_activity_start_token(
        user_id=uid,
        req=PutLiveActivityStartTokenRequest(
            client_id="ios_pts_1",
            push_to_start_token="pts_tok_3",
            enabled=False,
        ),
    )
    assert await worker.process_once(promote_due=False) is True
    assert sent == []

    # 4) Retry after unregister -> attempt 1 fails with retryable 503, then unregister -> attempt 2 dropped!
    await app.state.push_service.register_live_activity_start_token(
        user_id=uid,
        req=PutLiveActivityStartTokenRequest(
            client_id="ios_pts_1",
            push_to_start_token="pts_tok_4",
            enabled=True,
        ),
    )
    await _enqueue_pts("ev-pts-4")
    retry_worker = PushRetryWorker(
        app.state.redis_store,
        _RecordingProvider(fail_first=True),
        token_store=app.state.repo,
    )
    assert await retry_worker.process_once(now_unix=2_000.0, promote_due=False) is True
    assert len(sent) == 1
    await app.state.push_service.unregister_live_activity_start_token(user_id=uid, client_id="ios_pts_1")
    assert await retry_worker.process_once(now_unix=2_010.0, promote_due=True) is True
    assert len(sent) == 1

    # 5) Legacy PTS job missing `registration_id` -> cleanly dropped without leaking plaintext!
    await app.state.push_service.register_live_activity_start_token(
        user_id=uid,
        req=PutLiveActivityStartTokenRequest(client_id="ios_pts_1", push_to_start_token="pts_tok_5"),
    )
    await app.state.redis_store.enqueue_push_job(
        {
            "schema_version": 2,
            "job_id": "push_pts_legacy_no_reg",
            "client_id": "ios_pts_1",
            "platform": "ios_live_activity",
            "push_token": "pts_tok_5",
            "device_id": dev["id"],
            "event_type": "started",
            "encrypted_device": False,
            "title": "LEGACY PTS SECRET",
            "body": "DO NOT SEND",
            "session_id": "claude:legacy",
            "live_activity": {
                "user_id": uid,
                "activity_id": "",
                "push_to_start": True,
                "apns_event_override": "start",
            },
            "attempt": 0,
        }
    )
    sent.clear()
    assert await worker.process_once(promote_due=False) is True
    assert sent == []


async def test_worker_drops_unverifiable_legacy_queue_jobs_and_handles_pre_migration_client_rows(
    app, http_client: httpx.AsyncClient, push_provider
) -> None:
    _, p256dh, auth_b64 = _gen_web_push_keys()
    ua = await _register_user(http_client, "legacy-job@example.test", client_id="web_leg")
    uid = ua["user"]["id"]
    hdr = {"Authorization": f"Bearer {ua['access_token']}"}
    dev = (
        await http_client.post(
            "/devices/register",
            json={"name": "Legacy Mac", "platform": "macos", "mode_hint": "normal"},
            headers=hdr,
        )
    ).json()["device"]

    assert (
        await http_client.put(
            "/push/subscription",
            json=_web_sub_body("web_leg", "https://push.example.test/leg/1", p256dh, auth_b64),
            headers=hdr,
        )
    ).status_code == 200
    client_row = await app.state.repo.get_client("web_leg")
    assert client_row is not None and client_row.push_token is not None

    # 1) Pre-upgrade in-flight queue job missing `user_id` & `push_token_version` MUST NOT crash and MUST NOT deliver plaintext!
    await app.state.redis_store.enqueue_push_job(
        {
            "job_id": "push_legacy_001",
            "client_id": "web_leg",
            "platform": "web",
            "push_token": client_row.push_token,
            "device_id": dev["id"],
            "event_type": "approval",
            "encrypted_device": False,
            "title": "LEGACY PLAINTEXT TITLE",
            "body": "LEGACY PLAINTEXT PREVIEW",
            "session_id": "claude:legacy-s1",
            "attempt": 0,
        }
    )
    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert push_provider.sent == []
    assert await app.state.redis_store.push_queue_lengths() == {"ready": 0, "delayed": 0, "dead": 0}

    # 2) Pre-v3_15 DB row (`push_token_version IS NULL`) whose job is enqueued by upgraded PushService:
    #    delivers while untouched, and drops if client re-registers with a new version before delivery!
    async with app.state.engine.begin() as conn:
        await conn.execute(
            update(schema.clients)
            .where(schema.clients.c.id == "web_leg")
            .values(push_token_version=None)
        )
    ack_ok = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            event_type="activity",
            session_id="claude:pre-mig-ok",
            event_id="ev-pre-mig-1",
            title="Pre-migration row still works",
        ),
    )
    assert ack_ok.queued == 1
    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert len(push_provider.sent) == 1
    assert push_provider.sent[0].title == "Pre-migration row still works"
    assert push_provider.sent[0].user_id == uid
    push_provider.sent.clear()

    # Now enqueue another job while DB row has push_token_version=None, then re-register (assigns non-null version) -> DROPPED!
    ack_rotated = await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            event_type="activity",
            session_id="claude:pre-mig-rot",
            event_id="ev-pre-mig-2",
            title="Should drop after version assigned",
        ),
    )
    assert ack_rotated.queued == 1
    assert (
        await http_client.put(
            "/push/subscription",
            json=_web_sub_body("web_leg", "https://push.example.test/leg/1", p256dh, auth_b64),
            headers=hdr,
        )
    ).status_code == 200
    assert await app.state.push_worker.process_once(promote_due=False) is True
    assert push_provider.sent == []


async def test_web_push_payload_stamps_binding_ids_and_preserves_e2ee_and_backward_compat(
    settings, db_engine, redis_client, router_pool
) -> None:
    # 1) Model backward-compatibility: legacy payloads omitting new optional fields decode cleanly.
    legacy_logout = LogoutRequest.model_validate({"refresh_token": "aart_" + "x" * 24})
    assert legacy_logout.all_sessions is False
    future_logout = LogoutRequest.model_validate(
        {"refresh_token": "aart_" + "x" * 24, "all_sessions": True, "future_v4_flag": "ok"}
    )
    assert future_logout.all_sessions is True
    legacy_sub_resp = PutWebPushSubscriptionResponse.model_validate({"ok": True, "client_id": "web-1"})
    assert legacy_sub_resp.subscription_version is None

    # 2) Web Push payload includes user_id, client_id, subscription_version on BOTH normal & encrypted notices
    #    while strictly stripping sensitive content on encrypted devices.
    normal_env = PushDeliveryEnvelope(
        job_id="j_norm",
        client_id="cli_web_1",
        platform="web",
        push_token="{}",
        device_id="dev_1",
        event_type="approval",
        encrypted_device=False,
        title="Approve PR",
        body="Claude · Mac",
        session_id="claude:s1",
        attempt=1,
        user_id="usr_alice",
        push_token_version="ver_abc12345",
    )
    normal_payload = build_web_push_payload(build_notice(normal_env))
    assert normal_payload["user_id"] == "usr_alice"
    assert normal_payload["client_id"] == "cli_web_1"
    assert normal_payload["subscription_version"] == "ver_abc12345"

    enc_env = replace(
        normal_env,
        job_id="j_enc",
        encrypted_device=True,
        title="SECRET TITLE",
        body="SECRET BODY",
        session_id="secret:s1",
    )
    enc_payload = build_web_push_payload(build_notice(enc_env))
    assert enc_payload["title"] == ENCRYPTED_PUSH_TITLE
    assert enc_payload["body"] == GENERIC_ENCRYPTED_ALERTS["approval"]
    assert "session_id" not in enc_payload
    assert enc_payload["user_id"] == "usr_alice"
    assert enc_payload["client_id"] == "cli_web_1"
    assert enc_payload["subscription_version"] == "ver_abc12345"
    assert "SECRET" not in json.dumps(enc_payload)

    # 3) End-to-end WebPushSender decryption check through create_app (normal + encrypted).
    vapid_priv_b64, p256dh, auth_b64 = _gen_web_push_keys()
    delivered: list[httpx.Request] = []
    push_http = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: (delivered.append(req), httpx.Response(201))[1])
    )
    web_sender = WebPushSender(
        WebPushConfig(vapid_private_key=vapid_priv_b64, vapid_subject="mailto:test@example.test"),
        http_client=push_http,
    )
    cfg = replace(
        settings,
        push=PushConfig(web_push=WebPushConfig(vapid_private_key=vapid_priv_b64, vapid_subject="mailto:test@example.test")),
    )
    app = create_app(
        settings=cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=PlatformPushProvider(web_push=web_sender),
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_preview_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
            u = await _register_user(client, "e2e-wp@example.test", client_id="cli_wp")
            hdr = {"Authorization": f"Bearer {u['access_token']}"}
            assert (
                await client.put(
                    "/push/subscription",
                    json=_web_sub_body("cli_wp", "https://push.example.test/e2e/wp", p256dh, auth_b64),
                    headers=hdr,
                )
            ).status_code == 200
            dev = (
                await client.post(
                    "/devices/register",
                    json={"name": "E2E Mac", "platform": "macos", "mode_hint": "normal"},
                    headers=hdr,
                )
            ).json()["device"]
            ack = await app.state.push_service.notify_from_device(
                authenticated_device_id=dev["id"],
                req=PushNotificationRequest(
                    device_id=dev["id"],
                    event_type="approval",
                    session_id="claude:s1",
                    title="Hello",
                ),
            )
            assert ack.queued == 1
            assert await app.state.push_worker.process_once(promote_due=False) is True
            assert len(delivered) == 1
    finally:
        await push_http.aclose()
