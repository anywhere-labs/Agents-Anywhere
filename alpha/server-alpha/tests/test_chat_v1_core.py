"""Comprehensive unit & integration tests for ``aa.chat.v1`` domain, router, lifecycle,
security boundaries, concurrency, lossless resync, ShareService hot invalidation,
Cloud MCP group tools, and Router token scopes.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from meshcall import MeshCallError
from sqlalchemy import text

from aa_control.app import create_app
from aa_control.core import chat_models as m
from aa_control.core.chat_models import (
    CHAT_SERVICE_NAME,
    CLIENT_CHAT_METHODS,
    DEVICE_CHAT_METHODS,
    ERR_DEVICE_E2EE_UNSUPPORTED,
    ERR_INVITE_INVALID,
    ERR_SESSION_ALREADY_IN_ROOM,
    AgentSessionRef,
    MentionPartPayload,
    MessagePart,
    TextPartPayload,
)
from aa_control.core.chat_rules import Change
from aa_control.core.config import RouterEndpoint
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError, ValidationError
from aa_control.core.models import (
    PresenceReport,
    PutMobilePushTokenRequest,
    PutWebPushSubscriptionRequest,
    UpdateDeviceRequest,
    WebPushSubscriptionKeys,
    WebPushSubscriptionPayload,
)
from aa_control.core.push import LIVE_ACTIVITY_SILENT_SOUND
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.engine import create_engine
from aa_control.infra.push.payload import (
    build_apns_payload,
    build_jpush_payload,
    build_notice,
    build_web_push_payload,
)
from aa_control.infra.push.worker import PushRetryWorker
from aa_control.infra.router_pool import MeshCallRouterPool
from aa_control.services.chat.delivery import DeliveryWorker


@pytest.fixture
async def multi_conn_app_and_client(
    tmp_path: Path, settings, db_engine, redis_client, router_pool, push_provider
):
    """App backed by a real multi-connection engine (PostgreSQL when AA_CONTROL_TEST_DB_URL is set,
    otherwise a file-based SQLite WAL database instead of single-connection :memory: StaticPool)."""
    if os.environ.get("AA_CONTROL_TEST_DB_URL"):
        eng = db_engine
        owns = False
    else:
        db_file = tmp_path / "chat_concurrent.sqlite"
        eng = create_engine(f"sqlite+aiosqlite:///{db_file}")
        async with eng.begin() as conn:
            await conn.execute(text("PRAGMA journal_mode=WAL"))
            await conn.execute(text("PRAGMA busy_timeout=5000"))
            await conn.run_sync(schema.metadata.create_all)
        owns = True

    test_app = create_app(
        settings=settings,
        engine=eng,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
    )
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="https://api.v3.example.test",
        ) as client:
            yield test_app, client
    finally:
        if owns:
            await eng.dispose()


def _text_part(text: str) -> MessagePart:
    return MessagePart(type="text", text=TextPartPayload(text=text))


async def _register_user_and_device(
    app,
    http_client,
    *,
    email: str,
    display_name: str,
    device_name: str = "MacBox",
    mode_hint: str = "normal",
    online: bool = True,
) -> tuple[str, dict[str, str], dict[str, Any], str]:
    reg = (
        await http_client.post(
            "/auth/register",
            json={"email": email, "password": "password-1234", "display_name": display_name},
        )
    ).json()
    user_id = reg["user"]["id"]
    hdr = {"Authorization": f"Bearer {reg['access_token']}"}
    body: dict[str, Any] = {"name": device_name, "platform": "macos", "mode_hint": mode_hint}
    if mode_hint == "encrypted":
        body["e2e_public_key_hint"] = "K" * 43
    dev_res = (await http_client.post("/devices/register", json=body, headers=hdr)).json()
    device = dev_res["device"]
    device_secret = dev_res["device_secret"]
    if online:
        await app.state.device_service.handle_presence_report(
            authenticated_device_id=device["id"],
            report=PresenceReport(
                device_id=device["id"],
                platform="macos",
                connector_version="3.0.2",
                mode_hint=mode_hint,
                sent_at=utc_now_iso(),
            ),
        )
    app.state.router_pool.rpc_handlers[device["id"]] = device_rpc
    return user_id, hdr, device, device_secret


def device_rpc(service, method, payload, meta):
    if method == "get_session":
        caps = {
            k: dict(supported=True, available=True) for k in ("send", "queue", "steer", "interrupt")
        }
        return {
            "session": dict(
                id=payload["session_id"],
                title="前端",
                agent={"id": "codex"},
                cwd="/secret/path",
                status="idle",
                capabilities=caps,
            )
        }
    if method == "send":
        return dict(outcome="started", turn_id="turn-one", item_id="item-one")
    if method == "interact":
        return {"resolved": True}
    if method == "interrupt":
        return {"ok": True}
    raise AssertionError(method)


# ---------------------------------------------------------------------------
# 1. Concurrency: Monotonic next_seq & Idempotency
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_concurrent_send_message_monotonic_seq_and_idempotency(
    multi_conn_app_and_client,
) -> None:
    app, http_client = multi_conn_app_and_client
    alice_id, _hdr, _dev, _sec = await _register_user_and_device(
        app, http_client, email="seq@example.test", display_name="Alice"
    )
    chat = app.state.chat_service
    detail = await chat.rooms.create_room(user_id=alice_id, title="Seq Room")
    room_id = detail.room.id

    # Fire 12 concurrent sends with distinct client_msg_ids.
    results = await asyncio.gather(
        *[
            chat.messages.send_message(
                user_id=alice_id,
                room_id=room_id,
                parts=[_text_part(f"msg-{i}")],
                client_msg_id=f"cmid-{i}",
            )
            for i in range(12)
        ]
    )
    seqs = sorted(r.event.seq for r in results)
    assert seqs == list(range(2, 14)), f"expected gap-free monotonic seqs 2..13, got {seqs}"
    assert all(not r.deduplicated for r in results)

    # Duplicate client_msg_id returns original event idempotently without bumping seq.
    dup = await chat.messages.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("msg-0")],
        client_msg_id="cmid-0",
    )
    assert dup.deduplicated is True
    orig = next(r for r in results if r.event.client_msg_id == "cmid-0")
    assert dup.event.id == orig.event.id
    assert dup.event.seq == orig.event.seq


# ---------------------------------------------------------------------------
# 2. Security: E2EE Rejection, Mid-Room E2EE Pause, Single-Room Uniqueness
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_e2ee_rejection_midroom_switch_and_single_room_uniqueness(app, http_client) -> None:
    alice_id, _hdr, norm_dev, _sec = await _register_user_and_device(
        app, http_client, email="sec@example.test", display_name="Alice", device_name="Normal"
    )
    enc_res = (
        await http_client.post(
            "/devices/register",
            json={
                "name": "Vault",
                "platform": "macos",
                "mode_hint": "encrypted",
                "e2e_public_key_hint": "E" * 43,
            },
            headers=_hdr,
        )
    ).json()
    enc_dev = enc_res["device"]
    chat = app.state.chat_service

    # Cannot create room with encrypted device session.
    with pytest.raises(ForbiddenError) as exc_e2ee:
        await chat.rooms.create_room(
            user_id=alice_id,
            title="Blocked E2EE",
            initial_agent_sessions=[
                AgentSessionRef(device_id=enc_dev["id"], session_id="codex:enc1")
            ],
        )
    assert exc_e2ee.value.code == ERR_DEVICE_E2EE_UNSUPPORTED

    # Create room with normal session.
    room_a = await chat.rooms.create_room(
        user_id=alice_id,
        title="Room A",
        initial_agent_sessions=[
            AgentSessionRef(device_id=norm_dev["id"], session_id="codex:s1", handle="codex-a")
        ],
    )
    # Same (device_id, session_id) cannot join a second active room.
    with pytest.raises(ConflictError) as exc_dup:
        await chat.rooms.create_room(
            user_id=alice_id,
            title="Room B",
            initial_agent_sessions=[
                AgentSessionRef(device_id=norm_dev["id"], session_id="codex:s1")
            ],
        )
    assert exc_dup.value.code == ERR_SESSION_ALREADY_IN_ROOM

    # Switching normal device to encrypted mid-room pauses agent & appends member_paused_e2ee.
    await app.state.device_service.update_device(
        user_id=alice_id,
        device_id=norm_dev["id"],
        req=UpdateDeviceRequest(mode_hint="encrypted", e2e_public_key_hint="X" * 43),
        actor=f"user:{alice_id}",
    )
    refreshed = await chat.views.get_room(user_id=alice_id, room_id=room_a.room.id)
    agent = next(p for p in refreshed.participants if p.kind == "agent")
    assert agent.activity == "paused_e2ee"
    evs = await chat.views.list_events(user_id=alice_id, room_id=room_a.room.id)
    assert any(
        e.system is not None and e.system.system_type == "member_paused_e2ee" for e in evs.events
    )


@pytest.mark.asyncio
async def test_share_hot_capability_update_private_chat_cascade_resync_and_mention_push(
    app, http_client, router_pool, push_provider
) -> None:
    alice_id, alice_hdr, alice_dev, _asec = await _register_user_and_device(
        app,
        http_client,
        email="cap-alice@example.test",
        display_name="Alice",
        device_name="AliceMac",
    )
    bob_id, bob_hdr, bob_dev, _bsec = await _register_user_and_device(
        app, http_client, email="cap-bob@example.test", display_name="Bob", device_name="BobBox"
    )
    chat = app.state.chat_service

    # Share Alice's device with Bob first.
    share_inv = (
        await http_client.post(
            f"/devices/{alice_dev['id']}/shares/invites",
            json={"invitee_email": "cap-bob@example.test"},
            headers=alice_hdr,
        )
    ).json()
    accepted_resp = await http_client.post(
        f"/shares/invites/{share_inv['token']}/accept",
        headers=bob_hdr,
    )
    assert accepted_resp.status_code == 200
    shares_list = (
        await http_client.get(f"/devices/{alice_dev['id']}/shares", headers=alice_hdr)
    ).json()
    share_id = shares_list["shares"][0]["share_id"]

    # Create room with Alice's agent, invite Bob, Bob adds his own agent.
    room = await chat.rooms.create_room(
        user_id=alice_id,
        title="Collab Room",
        initial_agent_sessions=[
            AgentSessionRef(device_id=alice_dev["id"], session_id="codex:a1", handle="alice-bot")
        ],
    )
    room_id = room.room.id
    rinv = await chat.rooms.create_invite(user_id=alice_id, room_id=room_id)
    await chat.rooms.accept_invite(user_id=bob_id, token=rinv.token)
    bob_agent = await chat.rooms.add_agent_participant(
        user_id=bob_id,
        room_id=room_id,
        device_id=bob_dev["id"],
        session_id="claude:b1",
        handle="bob-bot",
    )

    # 6a. Watch room as Bob -> initial snapshot includes alice_dev & bob_dev;
    #     revoking Alice's share IMMEDIATELY pushes viewer_capabilities_upsert without alice_dev!
    frames: list[Any] = []
    ready = asyncio.Event()

    async def _watch_bob() -> None:
        async for frame in chat.views.watch_room(
            user_id=bob_id, room_id=room_id, heartbeat_seconds=5.0
        ):
            frames.append(frame)
            if frame.type == "snapshot":
                ready.set()
            if frame.type == "viewer_capabilities_upsert":
                break

    watch_task = asyncio.create_task(_watch_bob())
    await asyncio.wait_for(ready.wait(), timeout=3.0)
    assert frames[0].snapshot is not None
    assert alice_dev["id"] in frames[0].snapshot.viewer_capabilities.accessible_device_ids

    # Revoke device share -> triggers ShareService hook -> watch_room emits viewer_capabilities_upsert.
    rev = await http_client.delete(
        f"/devices/{alice_dev['id']}/shares/{share_id}", headers=alice_hdr
    )
    assert rev.status_code == 200
    await asyncio.wait_for(watch_task, timeout=3.0)
    cap_frame = next(f for f in frames if f.type == "viewer_capabilities_upsert")
    assert cap_frame.viewer_capabilities is not None
    assert alice_dev["id"] not in cap_frame.viewer_capabilities.accessible_device_ids
    assert bob_dev["id"] in cap_frame.viewer_capabilities.accessible_device_ids

    # 6b. Private chat activity reporting: ignores chat_msg_/chat_nudge_, deduplicates cmid, appends Notice.
    await chat.delivery.report_private_chat_activity(
        device_id=alice_dev["id"],
        session_id="codex:a1",
        client_msg_id="chat_msg_ignored",
        occurred_at=utc_now_iso(),
    )
    await chat.delivery.report_private_chat_activity(
        device_id=alice_dev["id"],
        session_id="codex:a1",
        client_msg_id="chat_nudge_ignored",
        occurred_at=utc_now_iso(),
    )
    await chat.delivery.report_private_chat_activity(
        device_id=alice_dev["id"],
        session_id="codex:a1",
        client_msg_id="priv-1",
        occurred_at=utc_now_iso(),
        actor_user_id=alice_id,
    )
    await chat.delivery.report_private_chat_activity(
        device_id=alice_dev["id"],
        session_id="codex:a1",
        client_msg_id="priv-1",
        occurred_at=utc_now_iso(),
        actor_user_id=alice_id,
    )
    notices = [
        e
        for e in (await chat.views.list_events(user_id=alice_id, room_id=room_id)).events
        if e.kind == "notice"
    ]
    assert len(notices) == 1
    assert notices[0].notice is not None and notices[0].notice.target_handle == "alice-bot"

    # 6c. @human mention triggers PushService.notify_chat_mention (enqueues mobile push for Bob).
    await app.state.push_service.register_mobile_push_token(
        user_id=bob_id,
        req=PutMobilePushTokenRequest(
            client_id="bob-iphone-1",
            platform="ios",
            label="Bob iPhone",
            push_token="a" * 64,
        ),
    )
    bob_part = next(
        p
        for p in (await chat.views.get_room(user_id=alice_id, room_id=room_id)).participants
        if p.subject.user is not None and p.subject.user.user_id == bob_id
    )
    await chat.messages.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[
            MessagePart(
                type="mention",
                mention=MentionPartPayload(
                    participant_id=bob_part.id,
                    handle=bob_part.handle,
                    display_name=bob_part.display_name,
                    kind="human",
                ),
            ),
            _text_part(" please review"),
        ],
        client_msg_id="m-ping-bob",
    )
    queued_push = await app.state.redis_store.pop_push_job(timeout=1.0)
    assert queued_push is not None
    assert queued_push["user_id"] == bob_id
    assert "Alice" in queued_push["title"]

    # 6d. Lossless resync: saturating the bounded room pubsub queue triggers a fresh `snapshot` frame.
    resync_frames: list[Any] = []
    resync_ready = asyncio.Event()
    resume_consumer = asyncio.Event()
    got_second_snapshot = asyncio.Event()

    async def _watch_resync() -> None:
        snap_count = 0
        async for frame in chat.views.watch_room(
            user_id=alice_id, room_id=room_id, heartbeat_seconds=5.0
        ):
            resync_frames.append(frame)
            if frame.type == "snapshot":
                snap_count += 1
                if snap_count == 1:
                    resync_ready.set()
                    await resume_consumer.wait()
                else:
                    got_second_snapshot.set()
                    break

    resync_task = asyncio.create_task(_watch_resync())
    await asyncio.wait_for(resync_ready.wait(), timeout=3.0)
    # Overflow the subscriber's bounded queue (> 128 items) while consumer is slow/stalled.
    for _ in range(180):
        await chat.ctx.bus.publish([alice_id], Change(room_id=room_id, room=True))
    await asyncio.sleep(0.05)
    resume_consumer.set()
    await asyncio.wait_for(got_second_snapshot.wait(), timeout=5.0)
    await resync_task
    assert sum(1 for f in resync_frames if f.type == "snapshot") == 2

    # 6e. Bob leaves room -> cascades unbinding of Bob's exclusively brought-in agent (@bob-bot)!
    await chat.rooms.leave_room(user_id=bob_id, room_id=room_id)
    after_leave = await chat.views.get_room(user_id=alice_id, room_id=room_id)
    remaining_ids = {p.id for p in after_leave.participants}
    assert bob_part.id not in remaining_ids
    assert bob_agent.participant.id not in remaining_ids


# ---------------------------------------------------------------------------
# 7. Cloud MCP 5 Group Tools + grant.device_ids Allowlist Enforcement
# ---------------------------------------------------------------------------


def _pkce_pair() -> tuple[str, str]:
    verifier = "verifier-" + "y" * 40
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
        .decode("ascii")
        .rstrip("=")
    )
    return verifier, challenge


@pytest.mark.asyncio
async def test_mcp_five_group_tools_and_grant_device_allowlist(app, http_client) -> None:
    alice_id, alice_hdr, dev1, _sec1 = await _register_user_and_device(
        app, http_client, email="mcp-grp@example.test", display_name="Alice", device_name="Dev1"
    )
    dev2 = (
        await http_client.post(
            "/devices/register",
            json={"name": "Dev2", "platform": "linux", "mode_hint": "normal"},
            headers=alice_hdr,
        )
    ).json()["device"]
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev2["id"],
        report=PresenceReport(
            device_id=dev2["id"],
            platform="linux",
            connector_version="3.0.2",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )

    app.state.router_pool.rpc_handlers[dev2["id"]] = device_rpc
    chat = app.state.chat_service
    room = await chat.rooms.create_room(
        user_id=alice_id,
        title="MCP Group",
        initial_agent_sessions=[
            AgentSessionRef(device_id=dev1["id"], session_id="codex:d1", handle="bot-d1"),
            AgentSessionRef(device_id=dev2["id"], session_id="claude:d2", handle="bot-d2"),
        ],
    )
    room_id = room.room.id

    # Mint OAuth MCP grant restricted ONLY to dev1!
    reg = (
        await http_client.post(
            "/oauth/register",
            json={
                "client_name": "OrchesGroup",
                "redirect_uris": ["https://agents-anywhere.local/cb"],
            },
        )
    ).json()
    verifier, challenge = _pkce_pair()
    approved = (
        await http_client.post(
            "/oauth/authorize",
            json={
                "client_id": reg["client_id"],
                "redirect_uri": "https://agents-anywhere.local/cb",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "scopes": ["devices:read", "sessions:read", "sessions:write"],
                "device_ids": [dev1["id"]],
            },
            headers=alice_hdr,
        )
    ).json()
    tok = (
        await http_client.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": approved["code"],
                "client_id": reg["client_id"],
                "redirect_uri": "https://agents-anywhere.local/cb",
                "code_verifier": verifier,
            },
        )
    ).json()
    mcp_hdr = {
        "Authorization": f"Bearer {tok['access_token']}",
        "MCP-Protocol-Version": "2025-06-18",
    }

    async def _call_tool_raw(name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        resp = await http_client.post(
            "/mcp",
            headers=mcp_hdr,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": name, "arguments": arguments},
            },
        )
        assert resp.status_code == 200
        return resp.json()

    async def _call_tool(name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        return (await _call_tool_raw(name, arguments))["result"]

    # 1. tools/list exposes all 5 group tools.
    tl = (
        await http_client.post(
            "/mcp",
            headers=mcp_hdr,
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
        )
    ).json()
    names = {t["name"] for t in tl["result"]["tools"]}
    assert {
        "list_groups",
        "get_group_status",
        "read_group_messages",
        "list_group_members",
        "post_group_message",
    } <= names

    # 2. list_groups / get_group_status / list_group_members
    lg = await _call_tool("list_groups", {})
    assert not lg.get("isError")
    assert lg["structuredContent"]["rooms"][0]["room"]["id"] == room_id

    st = await _call_tool("get_group_status", {"room_id": room_id})
    assert st["structuredContent"]["room"]["title"] == "MCP Group"

    mem = await _call_tool("list_group_members", {"room_id": room_id})
    assert {m["handle"] for m in mem["structuredContent"]["members"]} >= {"bot-d1", "bot-d2"}

    # 3. post_group_message as bot-d1 (on authorized dev1) succeeds & updates wake/delivery!
    p1 = await _call_tool(
        "post_group_message",
        {
            "room_id": room_id,
            "content": "Report from bot-d1",
            "as_handle": "bot-d1",
            "client_msg_id": "mcp-1",
        },
    )
    assert not p1.get("isError")
    assert p1["structuredContent"]["event"]["message"]["sender_kind"] == "agent"

    # 4. post_group_message as bot-d2 (on UN-authorized dev2) MUST FAIL!
    p2_raw = await _call_tool_raw(
        "post_group_message",
        {
            "room_id": room_id,
            "content": "Spoof attempt",
            "as_handle": "bot-d2",
            "client_msg_id": "mcp-2",
        },
    )
    assert "error" in p2_raw or p2_raw.get("result", {}).get("isError") is True

    # 5. read_group_messages returns uncollapsed atomic stream including private_chat notices.
    await chat.delivery.report_private_chat_activity(
        device_id=dev1["id"],
        session_id="codex:d1",
        client_msg_id="priv-mcp-1",
        occurred_at=utc_now_iso(),
        actor_user_id=alice_id,
    )
    await chat.delivery.report_private_chat_activity(
        device_id=dev1["id"],
        session_id="codex:d1",
        client_msg_id="priv-mcp-2",
        occurred_at=utc_now_iso(),
        actor_user_id=alice_id,
    )
    rm = await _call_tool("read_group_messages", {"room_id": room_id})
    notice_events = [e for e in rm["structuredContent"]["events"] if e["kind"] == "notice"]
    assert len(notice_events) == 2, (
        "Agent-facing read_group_messages must NOT collapse private_chat notices"
    )


# ---------------------------------------------------------------------------
# 8. Router Token Scopes: Explicit Methods (Never "*") & Strict Principal Separation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_router_pool_token_scopes_explicit_chat_methods() -> None:
    ep = RouterEndpoint(
        id="r1", url="ws://127.0.0.1:1", public_url="wss://r1.test", username="u", password="p"
    )
    pool = MeshCallRouterPool((ep,))
    issued: list[dict[str, Any]] = []

    class _FakeAuth:
        async def issue_token(self, **kwargs: Any) -> Any:
            issued.append(kwargs)
            return SimpleNamespace(
                token="mt_test",
                token_id="tok_1",
                expires_at_unix_ms=int((time.time() + 3600) * 1000),
            )

    pool._meshes["r1"] = SimpleNamespace(auth=_FakeAuth())  # type: ignore[assignment]

    await pool.issue_client_tokens(principal="user:u1/client:c1", ttl_seconds=3600)
    await pool.issue_device_tokens(device_id="dev1", principal="device:dev1", ttl_seconds=3600)

    client_scopes = issued[0]["scopes"]
    device_scopes = issued[1]["scopes"]

    client_chat_scope = next(s for s in client_scopes if s.service == CHAT_SERVICE_NAME)
    assert client_chat_scope.register_service is False
    assert "*" not in client_chat_scope.methods
    assert tuple(client_chat_scope.methods) == CLIENT_CHAT_METHODS
    for dev_only in DEVICE_CHAT_METHODS:
        assert dev_only not in client_chat_scope.methods

    device_chat_scope = next(s for s in device_scopes if s.service == CHAT_SERVICE_NAME)
    assert device_chat_scope.register_service is False
    assert "*" not in device_chat_scope.methods
    assert tuple(device_chat_scope.methods) == DEVICE_CHAT_METHODS
    assert "send_message" not in device_chat_scope.methods
    assert "create_room" not in device_chat_scope.methods


# ---------------------------------------------------------------------------
# 9. Cross-Review Regression Suite (P0-1..P0-3, P1-1..P1-4, P2-1..P2-3)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_regression_notify_chat_mention_worker_and_platform_payloads(
    app, http_client, push_provider
) -> None:
    """P0-2: notify_chat_mention -> PushRetryWorker -> APNs/JPush/WebPush payloads preserve
    room_id, deep_link, thread_id, silent/disabled prefs, push_token_version, and apns_environment."""
    alice_id, _ahdr, _adev, _asec = await _register_user_and_device(
        app, http_client, email="p02-alice@example.test", display_name="Alice"
    )
    bob_id, _bhdr, _bdev, _bsec = await _register_user_and_device(
        app, http_client, email="p02-bob@example.test", display_name="Bob"
    )
    chat = app.state.chat_service
    push = app.state.push_service

    # Register 3 clients for Bob:
    # 1) iOS Sandbox with notify_sound=False (silent!)
    await push.register_mobile_push_token(
        user_id=bob_id,
        req=PutMobilePushTokenRequest(
            client_id="bob-ios-sandbox",
            platform="ios",
            label="Bob iPhone Dev",
            push_token="b" * 64,
            notify_sound=False,
            apns_environment="sandbox",
        ),
    )
    # 2) Android with notifications_enabled=False (MUST NOT be queued!)
    await push.register_mobile_push_token(
        user_id=bob_id,
        req=PutMobilePushTokenRequest(
            client_id="bob-android-muted",
            platform="android",
            label="Bob Android Muted",
            push_token="jpush_reg_id_1234567890",
            notifications_enabled=False,
        ),
    )
    # 3) Android active client (for JPush payload check)
    await push.register_mobile_push_token(
        user_id=bob_id,
        req=PutMobilePushTokenRequest(
            client_id="bob-android-ok",
            platform="android",
            label="Bob Pixel",
            push_token="jpush_reg_id_9876543210",
            notifications_enabled=True,
        ),
    )
    # 4) Web Push active client (for /groups/<room_id> URL check)
    pub_bytes = (
        ec.generate_private_key(ec.SECP256R1())
        .public_key()
        .public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    )
    valid_p256dh = base64.urlsafe_b64encode(pub_bytes).rstrip(b"=").decode("ascii")
    valid_auth = base64.urlsafe_b64encode(b"\x22" * 16).rstrip(b"=").decode("ascii")
    await push.register_web_push_subscription(
        user_id=bob_id,
        req=PutWebPushSubscriptionRequest(
            client_id="bob-web-1",
            label="Bob Chrome",
            subscription=WebPushSubscriptionPayload(
                endpoint="https://push.example.test/sub/bob-1",
                keys=WebPushSubscriptionKeys(p256dh=valid_p256dh, auth=valid_auth),
            ),
        ),
    )

    detail = await chat.rooms.create_room(user_id=alice_id, title="Release Squad")
    room_id = detail.room.id
    inv = await chat.rooms.create_invite(user_id=alice_id, room_id=room_id)
    await chat.rooms.accept_invite(user_id=bob_id, token=inv.token)
    bob_part = next(
        p
        for p in (await chat.views.get_room(user_id=alice_id, room_id=room_id)).participants
        if p.subject.user is not None and p.subject.user.user_id == bob_id
    )

    await chat.messages.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[
            MessagePart(
                type="mention",
                mention=MentionPartPayload(
                    participant_id=bob_part.id,
                    handle=bob_part.handle,
                    display_name=bob_part.display_name,
                    kind="human",
                ),
            ),
            _text_part(" ready to ship?"),
        ],
        client_msg_id="p02-m1",
    )

    worker = PushRetryWorker(
        app.state.redis_store,
        push_provider,
        token_store=app.state.repo,
    )
    processed = 0
    while await worker.process_once(promote_due=False):
        processed += 1

    # 3 active clients delivered, muted Android skipped, ZERO dropped by verify_client_push_registration!
    assert processed == 3
    assert len(push_provider.sent) == 3
    by_cid = {env.client_id: env for env in push_provider.sent}
    assert "bob-android-muted" not in by_cid

    # iOS sandbox envelope + APNs payload
    ios_env = by_cid["bob-ios-sandbox"]
    assert ios_env.apns_environment == "sandbox"
    assert ios_env.silent is True
    assert ios_env.room_id == room_id
    assert ios_env.deep_link == f"aa://groups/{room_id}"
    assert ios_env.device_id == ""
    ios_notice = build_notice(ios_env)
    apns_payload = build_apns_payload(ios_notice)
    assert apns_payload["aps"]["thread-id"] == f"room:{room_id}"
    assert apns_payload["aps"]["sound"] == LIVE_ACTIVITY_SILENT_SOUND
    assert apns_payload["aa"]["room_id"] == room_id
    assert apns_payload["aa"]["deep_link"] == f"aa://groups/{room_id}"
    assert "device_id" not in apns_payload["aa"]

    # Android JPush payload
    and_env = by_cid["bob-android-ok"]
    jpush_payload = build_jpush_payload(
        build_notice(and_env),
        platform="android",
        registration_id=and_env.push_token,
        job_id=and_env.job_id,
    )
    extras = jpush_payload["notification"]["android"]["extras"]
    assert extras["aa_room_id"] == room_id
    assert extras["aa_deep_link"] == f"aa://groups/{room_id}"
    assert "aa_device_id" not in extras

    # Web Push payload -> /groups/<room_id> (NOT /devices/rm_xxx!)
    web_env = by_cid["bob-web-1"]
    web_payload = build_web_push_payload(build_notice(web_env))
    assert web_payload["url"] == f"/groups/{room_id}"
    assert web_payload["room_id"] == room_id
    assert web_payload["deep_link"] == f"aa://groups/{room_id}"


@pytest.mark.asyncio
async def test_regression_accept_invite_concurrent_race_single_winner(
    multi_conn_app_and_client,
) -> None:
    """P0-3: Two users racing to accept the same single-use unbound invite yield strictly 1 winner
    and 1 ERR_INVITE_INVALID."""
    app, http_client = multi_conn_app_and_client
    alice_id, _ahdr, _adev, _asec = await _register_user_and_device(
        app, http_client, email="inv-alice@example.test", display_name="Alice"
    )
    bob_id, _bhdr, _bdev, _bsec = await _register_user_and_device(
        app, http_client, email="inv-bob@example.test", display_name="Bob"
    )
    carol_id, _chdr, _cdev, _csec = await _register_user_and_device(
        app, http_client, email="inv-carol@example.test", display_name="Carol"
    )
    chat = app.state.chat_service

    room = await chat.rooms.create_room(user_id=alice_id, title="Invite Race Room")
    inv = await chat.rooms.create_invite(user_id=alice_id, room_id=room.room.id, invitee_email=None)

    r_bob, r_carol = await asyncio.gather(
        chat.rooms.accept_invite(user_id=bob_id, token=inv.token),
        chat.rooms.accept_invite(user_id=carol_id, token=inv.token),
        return_exceptions=True,
    )
    winners = [r for r in (r_bob, r_carol) if not isinstance(r, BaseException)]
    losers = [r for r in (r_bob, r_carol) if isinstance(r, BaseException)]
    assert len(winners) == 1
    assert len(losers) == 1
    assert isinstance(losers[0], ConflictError) and losers[0].code == ERR_INVITE_INVALID

    final_room = await chat.views.get_room(user_id=alice_id, room_id=room.room.id)
    human_uids = {
        p.subject.user.user_id
        for p in final_room.participants
        if p.kind == "human" and p.subject.user
    }
    assert len(human_uids) == 2  # Alice + strictly 1 winner


def mention(p, **data):
    return MessagePart(type="mention", mention=MentionPartPayload(participant_id=p.id, **data))


@pytest.fixture
async def group(app, http_client):
    uid, _, device, _ = await _register_user_and_device(
        app, http_client, email="room@example.test", display_name="Alice"
    )
    did = device["id"]
    chat = app.state.chat_service
    initial = [AgentSessionRef(device_id=did, session_id="s1")]
    room = await chat.rooms.create_room(
        uid, "团队", initial_agent_sessions=initial, client_request_id="room-key"
    )
    agent = next(p for p in room.participants if p.kind == "agent")
    return SimpleNamespace(
        chat=chat,
        uid=uid,
        did=did,
        rid=room.room.id,
        p=agent,
        pool=app.state.router_pool,
        initial=initial,
    )


async def deliver(g, *, key="one", policy=None):
    return await g.chat.messages.send_message(
        g.uid, g.rid, [mention(g.p), _text_part(" 触发本轮")], key, policy
    )


async def report(g, d, phase="completed", revision=1, **kwargs):
    return await g.chat.delivery.report_agent_activity(
        g.did, "s1", "chat_msg_" + d.id, "turn-one", "opaque:epoch", revision, phase, **kwargs
    )


async def receipt(g):
    return (await g.chat.views.list_events(g.uid, g.rid)).deliveries[-1]


async def test_atomic_membership_names_and_only_structured_ids(group):
    g = group
    chat = g.chat
    assert g.p.handle == "a1" and g.p.display_name == "前端"
    assert (
        await chat.rooms.create_room(
            g.uid, "团队", initial_agent_sessions=g.initial, client_request_id="room-key"
        )
    ).room.id == g.rid
    with pytest.raises(ConflictError):
        await chat.rooms.create_room(g.uid, "changed", client_request_id="room-key")

    async def add():
        return await chat.rooms.add_agent_participant(
            g.uid, g.rid, g.did, "s2", display_name="前端", client_request_id="add-key"
        )

    a, b = await asyncio.gather(add(), add())
    assert a.participant == b.participant and a.participant.handle == "a2"
    with pytest.raises(NotFoundError):
        await chat.messages.send_message(
            g.uid, g.rid, [mention(SimpleNamespace(id="gone"), handle="a1")], "bad"
        )
    assert not (
        await chat.messages.send_message(g.uid, g.rid, [_text_part("@a1")], "literal")
    ).deliveries
    sent = await chat.messages.send_message(
        g.uid, g.rid, [mention(g.p, handle="a2", display_name="wrong"), mention(g.p)], "original"
    )
    assert len(sent.deliveries) == 1 and sent.deliveries[0].target_participant_id == g.p.id
    update = await chat.rooms.update_participant(
        g.uid, g.rid, g.p.id, "评审 👩‍💻", expected_roster_version=a.room.roster_version
    )
    assert update.participant.handle == "a1" and update.participant.display_name == "评审 👩‍💻"
    with pytest.raises(ConflictError):
        await chat.rooms.update_participant(
            g.uid, g.rid, g.p.id, "旧", expected_roster_version=a.room.roster_version
        )
    with pytest.raises(ValidationError):
        await chat.rooms.update_participant(g.uid, g.rid, g.p.id, "名" * 33)
    assert (await chat.views.list_events(g.uid, g.rid)).events[-1].message.parts[
        0
    ].mention.display_name == "前端"
    assert {x.method for x in g.pool.calls} == {"get_session"}
    assert (await chat.rooms.get_eligibility(g.uid, g.did, "s2")).existing_room_id == g.rid

    def broken(service, method, payload, meta):
        if payload["session_id"] == "bad":
            raise MeshCallError("invalid_argument", "SECRET", details={"aap_code": "not_found"})
        return device_rpc(service, method, payload, meta)

    g.pool.rpc_handlers[g.did] = broken
    with pytest.raises(ValidationError) as error:
        await chat.rooms.create_room(
            g.uid,
            "atomic",
            initial_agent_sessions=[
                AgentSessionRef(device_id=g.did, session_id=x) for x in ("valid", "bad")
            ],
        )
    assert error.value.code == "aa.chat.v1.probe_not_found"
    assert (await chat.rooms.get_eligibility(g.uid, g.did, "valid")).allowed
    assert len((await chat.views.list_rooms(g.uid)).rooms) == 1


async def test_crash_recovery_late_ack_no_replay_and_trigger_after_long_history(group):
    g = group
    async with g.chat.ctx.db.transaction(g.rid) as tx:
        for i in range(120):
            await tx.events.append(
                g.rid, "system", m.SystemPayload(system_type="room_created", text=str(i))
            )
    d = (await deliver(g)).deliveries[0]
    # Simulate a dead worker after claim but before sending. Two independent workers compete.
    async with g.chat.ctx.db.transaction(g.rid) as tx:
        await tx.deliveries.update([d.id], lease_token="dead", lease_until=1)
    await asyncio.gather(*(DeliveryWorker(g.chat.ctx).run_once() for _ in range(2)))
    calls = [x for x in g.pool.calls if x.method == "send"]
    assert len(calls) == 1 and d.event_seq == 122
    prompt = calls[0].payload["parts"][0]["text"]
    assert "触发本轮" in prompt and "orches-alpha group post" in prompt and d.id in prompt
    assert (await receipt(g)).execution_status == "running"
    d2 = (await deliver(g, key="two")).deliveries[0]
    async with g.chat.ctx.db.transaction(g.rid) as tx:
        await tx.deliveries.update(
            [d2.id], lease_token="dead", lease_until=1, dispatched_at=utc_now_iso()
        )
    await g.chat.delivery.run_once()
    uncertain = await receipt(g)
    assert uncertain.execution_status == "unknown" and not uncertain.allowed_actions
    assert await report(g, d2, has_final_reply=True)
    assert (await receipt(g)).completion.publication == "unpublished"
    assert len([x for x in g.pool.calls if x.method == "send"]) == 1


async def test_permission_projection_all_history_live_and_confirmed_forward(
    group, app, http_client
):
    g = group
    chat = g.chat
    d = (await deliver(g)).deliveries[0]
    await chat.delivery.run_once()
    card = m.ActivityInteraction(
        interaction_id="ix-private",
        title="rm /secret",
        role="approval",
        options=[m.InteractionButtonOption(id="yes", label="Secret option", tone="accent")],
    )
    assert await report(g, d, "waiting_approval", interactions=[card])
    uid, _, _, _ = await _register_user_and_device(
        app, http_client, email="reader@example.test", display_name="Bob"
    )
    invite = await chat.rooms.create_invite(g.uid, g.rid)
    assert (await chat.rooms.preview_invite(uid, invite.token)).full_history
    joined = await chat.rooms.accept_invite(uid, invite.token)
    p = next(p for p in joined.participants if p.id == g.p.id)
    assert not (p.can_preview or p.can_forward or p.can_open_session or p.subject.aap_session)
    assert p.id not in joined.viewer_capabilities.interruptible_participant_ids
    stream = chat.views.watch_room(uid, g.rid)
    snap = (await anext(stream)).snapshot
    page = await chat.views.list_events(uid, g.rid, before_seq=4)
    assert [e.seq for e in page.events] == [1, 2, 3] and page.events[
        1
    ].message.preview_text == "@前端 触发本轮"

    def safe(model):
        for private in [
            "ix-private",
            "/secret",
            "Secret option",
            "turn-one",
            "opaque:epoch",
            g.did,
        ]:
            assert private not in model.model_dump_json()

    for model in (snap, page, joined):
        safe(model)
    ix = page.events[-1]
    assert (
        ix.interaction.title == "waiting_approval"
        and not ix.interaction.can_answer
        and not ix.interaction.options
    )
    with pytest.raises(ForbiddenError):
        await chat.messages.answer_interaction(uid, g.rid, ix.id, "yes")
    with pytest.raises(ForbiddenError):
        await chat.messages.send_message(uid, g.rid, [mention(g.p)], "intr", "interrupt")
    assert await report(
        g,
        d,
        "running",
        2,
        activity_detail=m.ActivityDetail(phase="tool", tool_kind="read", started_at="/secret"),
    )
    frame = await asyncio.wait_for(anext(stream), 3)
    safe(frame)
    assert frame.participant.activity_detail.tool_kind == "read"
    await stream.aclose()
    assert await report(g, d, revision=3, has_final_reply=True)
    assert await report(g, d, "running", 4)
    assert (await receipt(g)).completion.publication == "unpublished"
    external = await chat.views.list_events(uid, g.rid)
    safe(external)
    assert "forward" not in external.deliveries[0].allowed_actions
    with pytest.raises(ForbiddenError):
        await chat.messages.send_message(
            uid, g.rid, [_text_part("copy")], "no", source_delivery_id=d.id
        )
    await chat.rooms.update_orchestration(g.uid, g.rid, leader_participant_id=g.p.id)
    confirmed = await chat.messages.send_message(
        g.uid, g.rid, [_text_part("selected @a1")], "ok", source_delivery_id=d.id
    )
    assert (
        not confirmed.deliveries and confirmed.event.message.forwarded_from.display_name == "前端"
    )
    assert confirmed.event.message.sender_kind == "human"
    late = await chat.messages.send_message(
        g.uid, g.rid, [_text_part("late")], "agent", as_handle="a1", in_reply_to_delivery_ids=[d.id]
    )
    assert late.deduplicated and late.event.id == confirmed.event.id
    assert (await receipt(g)).completion.publication == "posted"
    assert [x.method for x in g.pool.calls] == ["get_session", "get_session", "send"]


async def test_approval_first_winner_and_real_input(group):
    g = group
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    card = m.ActivityInteraction(
        interaction_id="ix",
        title="confirm",
        role="approval",
        options=[m.InteractionButtonOption(id="yes", label="Allow", tone="accent")],
    )
    await report(g, d, "waiting_approval", interactions=[card])
    ev = (await g.chat.views.list_events(g.uid, g.rid)).events[-1]
    assert ev.interaction.can_answer

    async def decide():
        return await g.chat.messages.answer_interaction(
            g.uid, g.rid, ev.id, "yes", "because", ev.interaction.version
        )

    await asyncio.gather(decide(), decide())
    assert [x.payload for x in g.pool.calls if x.method == "interact"] == [
        dict(session_id="s1", interaction_id="ix", action_id="yes", input="because")
    ]
    assert (await decide()).event.interaction.status == "resolved"


async def test_pin_blocks_existing_sessions_invites_and_recovery(group, app):
    g = group
    await deliver(g)
    await app.state.repo.create_assistant_key_envelope_if_absent(
        user_id=g.uid,
        kdf="test",
        kdf_params={},
        salt="test",
        wrap_alg="test",
        wrap_nonce=None,
        wrapped_dek="test",
    )
    assert (await g.chat.rooms.get_eligibility(g.uid)).reason == m.ERR_PIN
    for action in (
        lambda: g.chat.views.list_rooms(g.uid),
        lambda: g.chat.views.snapshot(g.uid, g.rid, 10),
        lambda: g.chat.rooms.create_invite(g.uid, g.rid),
        lambda: deliver(g, key="pin"),
    ):
        with pytest.raises(ForbiddenError) as exc:
            await action()
        assert exc.value.code == m.ERR_PIN
    await g.chat.delivery.run_once()
    assert not any(x.method == "send" for x in g.pool.calls)
    assert not (await g.chat.delivery.list_tracked_sessions(g.did)).tracked_session_ids


@pytest.mark.parametrize("outcome", ["steered", "queued"])
async def test_busy_strategy_and_correlated_once_only_nudge(group, outcome):
    g = group

    def busy(service, method, payload, meta):
        if method == "send":
            if outcome == "queued":
                return dict(outcome="queued", queue_id="q")
            return dict(outcome="steered", turn_id="turn-one", item_id="i")
        res = device_rpc(service, method, payload, meta)
        res["session"]["status"] = "running"
        res["session"]["capabilities"]["steer"]["available"] = outcome == "steered"
        return res

    g.pool.rpc_handlers[g.did] = busy
    await g.chat.rooms.update_orchestration(g.uid, g.rid, nudge_policy="once")
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    assert (await receipt(g)).status == outcome
    assert g.pool.calls[-1].payload["delivery"] == ("steer" if outcome == "steered" else "queue")
    assert not await g.chat.delivery.report_agent_activity(
        g.did, "s1", "unrelated", "turn-one", "epoch", 2, "completed"
    )
    await asyncio.gather(*(report(g, d, has_final_reply=True) for _ in range(2)))
    assert len([c for c in g.pool.calls if c.method == "send"]) == (
        1 if outcome == "steered" else 2
    )
    assert (await receipt(g)).aap_turn_id == "turn-one"


async def test_offline_cancel_and_reconnect_no_stale_interrupt(group):
    g = group
    presence = await g.chat.ctx.presence.get_presence(g.did)
    await g.chat.ctx.presence.clear_presence(g.did)
    d = (await deliver(g, policy="interrupt")).deliveries[0]
    await g.chat.delivery.run_once()
    offline = await receipt(g)
    assert offline.retry_after and set(offline.allowed_actions) == {"cancel", "retry"}
    assert (
        await g.chat.messages.cancel_delivery(g.uid, g.rid, d.id, d.version)
    ).delivery.status == "offline_queued"
    await g.chat.messages.cancel_delivery(g.uid, g.rid, d.id, offline.version)
    assert (await receipt(g)).status == "cancelled"
    await deliver(g, policy="interrupt", key="again")
    await g.chat.delivery.run_once()
    await g.chat.ctx.presence.set_presence(presence)
    await g.chat.delivery.on_device_online(g.did, mode_hint="normal")
    await g.chat.delivery.run_once()
    assert (await receipt(g)).status == "delivered"
    assert not any(x.method == "interrupt" for x in g.pool.calls)


async def test_cold_agent_wakes_and_racing_publishers_share_one_result(group):
    g = group

    def cold(service, method, payload, meta):
        response = device_rpc(service, method, payload, meta)
        if method == "get_session":
            response["session"]["capabilities"]["send"].update(
                available=False, reason="agent_not_running"
            )
        return response

    g.pool.rpc_handlers[g.did] = cold
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    assert (await receipt(g)).execution_status == "running"
    await report(g, d, has_final_reply=True)
    a, b = await asyncio.gather(
        g.chat.messages.send_message(
            g.uid, g.rid, [_text_part("forward")], "human", source_delivery_id=d.id
        ),
        g.chat.messages.send_message(
            g.uid,
            g.rid,
            [_text_part("public")],
            "agent",
            as_handle="a1",
            in_reply_to_delivery_ids=[d.id],
        ),
    )
    assert a.deduplicated != b.deduplicated
    assert a.event.id == b.event.id == (await receipt(g)).reply_event_id
    assert len((await g.chat.views.list_events(g.uid, g.rid)).events) == 3


async def test_transaction_rollback_hop_limit_leader_and_interrupt(group, monkeypatch):
    from aa_control.infra.db.repos.chat_deliveries import Deliveries

    g = group
    bot = (
        await g.chat.rooms.add_agent_participant(g.uid, g.rid, g.did, "s2", handle="reviewer")
    ).participant
    await g.chat.rooms.update_orchestration(
        g.uid, g.rid, leader_participant_id=bot.id, max_auto_hops=1
    )
    original = Deliveries.add

    async def fail_second(self, event, pid, role, policy, initiator):
        if role == "leader_cc":
            raise RuntimeError("injected rollback")
        return await original(self, event, pid, role, policy, initiator)

    with monkeypatch.context() as patch:
        patch.setattr(Deliveries, "add", fail_second)
        with pytest.raises(RuntimeError, match="injected rollback"):
            await deliver(g)
    page = await g.chat.views.list_events(g.uid, g.rid)
    assert not page.deliveries and not any(e.message for e in page.events)

    def busy(service, method, payload, meta):
        response = device_rpc(service, method, payload, meta)
        if method == "get_session":
            response["session"]["status"] = "running"
        return response

    g.pool.rpc_handlers[g.did] = busy
    sent = await deliver(g, policy="interrupt")
    assert {r.role: r.requested_policy for r in sent.deliveries} == {
        "primary": "interrupt",
        "leader_cc": "queue",
    }
    await g.chat.delivery.run_once()
    assert [c.payload["session_id"] for c in g.pool.calls if c.method == "interrupt"] == ["s1"]

    async def agent(key, policy=None):
        return await g.chat.messages.send_message(
            g.uid, g.rid, [mention(bot)], key, policy, as_handle=g.p.handle
        )

    with pytest.raises(ForbiddenError):
        await agent("forbidden", "interrupt")
    assert len((await agent("first")).deliveries) == 1
    assert not (await agent("second")).deliveries
    room = await g.chat.views.get_room(g.uid, g.rid)
    assert room.room.orchestration.pause_reason == "auto_hop_limit"


async def test_expiry_retry_and_deferred_only_until_idle(group):
    g = group
    d = (await deliver(g)).deliveries[0]
    async with g.chat.ctx.db.transaction(g.rid) as tx:
        await tx.deliveries.update([d.id], expires_at="2000-01-01T00:00:00Z")
    await g.chat.delivery.run_once()
    expired = await receipt(g)
    assert expired.status == "expired" and expired.allowed_actions == ["retry"]
    await g.chat.messages.retry_delivery(g.uid, g.rid, d.id, "defer", expired.version)

    def busy(service, method, payload, meta):
        response = device_rpc(service, method, payload, meta)
        response["session"]["status"] = "running"
        return response

    g.pool.rpc_handlers[g.did] = busy
    await g.chat.delivery.run_once()
    assert (await receipt(g)).status == "deferred"
    assert not [c for c in g.pool.calls if c.method == "send"]
    g.pool.rpc_handlers[g.did] = device_rpc
    async with g.chat.ctx.db.transaction(g.rid) as tx:
        await tx.deliveries.update([d.id], next_attempt_at=1)
    await g.chat.delivery.run_once()
    assert (await receipt(g)).status == "delivered"
