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
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from meshcall import MeshCallError, PermissionDeniedError
from sqlalchemy import text, update

from aa_control.app import create_app
from aa_control.core.chat_models import (
    CHAT_SERVICE_NAME,
    CLIENT_CHAT_METHODS,
    DEVICE_CHAT_METHODS,
    ERR_DEVICE_E2EE_UNSUPPORTED,
    ERR_DEVICE_PERMISSION_REQUIRED,
    ERR_INTERACTION_CLOSED,
    ERR_INTERACTION_NOT_INLINE,
    ERR_INTERRUPT_HUMAN_ONLY,
    ERR_INVITE_INVALID,
    ERR_ROOM_NOT_FOUND,
    ERR_SESSION_ALREADY_IN_ROOM,
    AgentSessionRef,
    MentionPartPayload,
    MessagePart,
    RoomWatchFrame,
    TextPartPayload,
)
from aa_control.core.config import RouterEndpoint
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError, ValidationError
from aa_control.core.models import (
    PresenceReport,
    PushNotificationRequest,
    PutMobilePushTokenRequest,
    PutPushPreferencesRequest,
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
    return user_id, hdr, device, device_secret


# ---------------------------------------------------------------------------
# 1. Concurrency: Monotonic next_seq & Idempotency
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_concurrent_send_message_monotonic_seq_and_idempotency(multi_conn_app_and_client) -> None:
    app, http_client = multi_conn_app_and_client
    alice_id, _hdr, _dev, _sec = await _register_user_and_device(
        app, http_client, email="seq@example.test", display_name="Alice"
    )
    chat = app.state.chat_service
    detail = await chat.create_room(user_id=alice_id, title="Seq Room")
    room_id = detail.room.id

    # Fire 12 concurrent sends with distinct client_msg_ids.
    results = await asyncio.gather(
        *[
            chat.send_message(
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
    dup = await chat.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("msg-0-retry")],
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
        await chat.create_room(
            user_id=alice_id,
            title="Blocked E2EE",
            initial_agent_sessions=[AgentSessionRef(device_id=enc_dev["id"], session_id="codex:enc1")],
        )
    assert exc_e2ee.value.code == ERR_DEVICE_E2EE_UNSUPPORTED

    # Create room with normal session.
    room_a = await chat.create_room(
        user_id=alice_id,
        title="Room A",
        initial_agent_sessions=[
            AgentSessionRef(device_id=norm_dev["id"], session_id="codex:s1", handle="codex-a")
        ],
    )
    # Same (device_id, session_id) cannot join a second active room.
    with pytest.raises(ConflictError) as exc_dup:
        await chat.create_room(
            user_id=alice_id,
            title="Room B",
            initial_agent_sessions=[AgentSessionRef(device_id=norm_dev["id"], session_id="codex:s1")],
        )
    assert exc_dup.value.code == ERR_SESSION_ALREADY_IN_ROOM

    # Switching normal device to encrypted mid-room pauses agent & appends member_paused_e2ee.
    await app.state.device_service.update_device(
        user_id=alice_id,
        device_id=norm_dev["id"],
        req=UpdateDeviceRequest(mode_hint="encrypted", e2e_public_key_hint="X" * 43),
        actor=f"user:{alice_id}",
    )
    refreshed = await chat.get_room(user_id=alice_id, room_id=room_a.room.id)
    agent = next(p for p in refreshed.participants if p.kind == "agent")
    assert agent.activity == "paused_e2ee"
    evs = await chat.list_events(user_id=alice_id, room_id=room_a.room.id)
    assert any(e.system is not None and e.system.system_type == "member_paused_e2ee" for e in evs.events)


# ---------------------------------------------------------------------------
# 3. Routing Matrix, Busy Policies, Auto-Hop Cap, Leader CC, External Human Warning
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_routing_matrix_busy_policies_auto_hops_and_envelope_tiers(
    app, http_client, router_pool
) -> None:
    alice_id, _hdr, dev, _sec = await _register_user_and_device(
        app, http_client, email="route@example.test", display_name="Alice"
    )
    bob_id, _bhdr, _bdev, _bsec = await _register_user_and_device(
        app, http_client, email="bob@example.test", display_name="Bob"
    )
    chat = app.state.chat_service

    # Configure fake device RPC behavior per session.
    session_states: dict[str, dict[str, Any]] = {
        "codex:lead": {"state": "idle", "capabilities": {"steer": True, "queue": True}},
        "claude:worker": {"state": "running", "capabilities": {"steer": True, "queue": False}},
        "agy:busyq": {"state": "running", "capabilities": {"steer": False, "queue": True}},
        "agy:defer": {"state": "running", "capabilities": {"steer": False, "queue": False}},
    }
    sent_rpcs: list[tuple[str, dict[str, Any], dict[str, str]]] = []

    def _rpc(service: str, method: str, payload: dict[str, Any], meta: dict[str, str]) -> dict[str, Any]:
        sent_rpcs.append((f"{service}/{method}", dict(payload), dict(meta)))
        if service == "aap.v1.Sessions" and method == "get_snapshot":
            sid = payload["session_id"]
            st = session_states.get(sid, {"state": "idle", "capabilities": {}})
            return {
                "session": {
                    "id": sid,
                    "state": st["state"],
                    "capabilities": st["capabilities"],
                    "pending_interactions": [],
                }
            }
        return {"ok": True}

    router_pool.rpc_handlers[dev["id"]] = _rpc

    detail = await chat.create_room(
        user_id=alice_id,
        title="Orchestration Room",
        initial_agent_sessions=[
            AgentSessionRef(device_id=dev["id"], session_id="codex:lead", handle="lead"),
            AgentSessionRef(device_id=dev["id"], session_id="claude:worker", handle="worker"),
            AgentSessionRef(device_id=dev["id"], session_id="agy:busyq", handle="busyq"),
            AgentSessionRef(device_id=dev["id"], session_id="agy:defer", handle="defer"),
        ],
    )
    room_id = detail.room.id
    by_handle = {p.handle: p for p in detail.participants}

    # Invite Bob so has_external_humans becomes True (mandatory Tier-1 security warning).
    inv = await chat.create_invite(user_id=alice_id, room_id=room_id)
    await chat.accept_invite(user_id=bob_id, token=inv.token)

    # Set leader = @lead and max_auto_hops = 2.
    await chat.update_orchestration(
        user_id=alice_id,
        room_id=room_id,
        leader_participant_id=by_handle["lead"].id,
        max_auto_hops=2,
    )

    # 3a. Human sends message with NO @mention -> routes to leader only (Tier-1 Full Envelope w/ external warning).
    sent_rpcs.clear()
    res1 = await chat.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("Please plan the release")],
        client_msg_id="h-1",
    )
    assert len(res1.deliveries) == 1
    assert res1.deliveries[0].target_participant_id == by_handle["lead"].id
    assert res1.deliveries[0].status == "delivered"
    send_call = next(c for c in sent_rpcs if c[0] == "aap.v1.Sessions/send")
    assert send_call[2]["aa-caller"] == "mcp"
    assert send_call[2]["aa-via"] == "chat"
    assert send_call[1]["client_msg_id"].startswith("chat_msg_")
    assert "本群包含非本机所有者的人类成员" in send_call[1]["parts"][0]["text"]

    # 3b. Running + steer capability -> steered; running + queue capability -> queued;
    #     running + no steer/queue -> deferred (no send call yet).
    sent_rpcs.clear()
    res2 = await chat.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("@worker @busyq @defer status update")],
        client_msg_id="h-2",
    )
    dlv_by_pid = {d.target_participant_id: d for d in res2.deliveries}
    assert dlv_by_pid[by_handle["worker"].id].status == "steered"
    assert dlv_by_pid[by_handle["busyq"].id].status == "queued"
    assert dlv_by_pid[by_handle["defer"].id].status == "deferred"
    # Leader also received leader_cc (and must NOT overwrite/create primary wake_state for cc).
    assert dlv_by_pid[by_handle["lead"].id].role == "leader_cc"

    # 3c. Human interrupt succeeds (calls interrupt + send); Agent interrupt rejected!
    sent_rpcs.clear()
    res_int = await chat.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("@defer stop and pivot now")],
        client_msg_id="h-int",
        busy_policy_override="interrupt",
    )
    assert any(c[0] == "aap.v1.Sessions/interrupt" for c in sent_rpcs)
    assert any(d.target_participant_id == by_handle["defer"].id and d.status == "delivered" for d in res_int.deliveries)

    with pytest.raises(ForbiddenError) as exc_int:
        await chat.post_message_as_agent(
            user_id=alice_id,
            room_id=room_id,
            as_handle="lead",
            parts=[_text_part("@worker abort")],
            client_msg_id="a-int",
            busy_policy_override="interrupt",
        )
    assert exc_int.value.code == ERR_INTERRUPT_HUMAN_ONLY

    # 3d. Auto-hop counter: max_auto_hops=2 permits 2 agent->agent hops and pauses on the 3rd hop;
    #     human message still dispatches while paused & resets current_auto_hops back to 0.
    session_states["claude:worker"]["state"] = "idle"
    await chat.post_message_as_agent(
        user_id=alice_id,
        room_id=room_id,
        as_handle="lead",
        parts=[_text_part("@worker hop 1")],
        client_msg_id="hop-1",
    )
    r_mid = await chat.get_room(user_id=alice_id, room_id=room_id)
    assert r_mid.room.orchestration is not None
    assert r_mid.room.orchestration.current_auto_hops == 1
    assert r_mid.room.orchestration.paused is False

    hop2 = await chat.post_message_as_agent(
        user_id=alice_id,
        room_id=room_id,
        as_handle="worker",
        parts=[_text_part("@lead hop 2")],
        client_msg_id="hop-2",
    )
    assert len(hop2.deliveries) == 1
    r_two = await chat.get_room(user_id=alice_id, room_id=room_id)
    assert r_two.room.orchestration is not None
    assert r_two.room.orchestration.current_auto_hops == 2

    # 3rd hop hits max_auto_hops=2 -> pauses room with auto_hop_limit & emits auto_hop_limit_reached!
    hop3 = await chat.post_message_as_agent(
        user_id=alice_id,
        room_id=room_id,
        as_handle="lead",
        parts=[_text_part("@worker hop 3 triggers breaker")],
        client_msg_id="hop-3",
    )
    assert hop3.deliveries == []
    r_paused = await chat.get_room(user_id=alice_id, room_id=room_id)
    assert r_paused.room.orchestration is not None
    assert r_paused.room.orchestration.paused is True
    assert r_paused.room.orchestration.pause_reason == "auto_hop_limit"
    evs_after_break = (await chat.list_events(user_id=alice_id, room_id=room_id)).events
    assert any(
        e.system is not None and e.system.system_type == "auto_hop_limit_reached"
        for e in evs_after_break
    )

    # While paused (P1-1), even human messages are persisted without waking agents,
    # and current_auto_hops resets to 0; after resuming, human messages dispatch normally.
    h_while_paused = await chat.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("@lead human note while paused")],
        client_msg_id="h-reset",
    )
    assert h_while_paused.deliveries == []
    r_after_human = await chat.get_room(user_id=alice_id, room_id=room_id)
    assert r_after_human.room.orchestration is not None
    assert r_after_human.room.orchestration.current_auto_hops == 0
    assert r_after_human.room.orchestration.paused is True

    await chat.update_orchestration(user_id=alice_id, room_id=room_id, paused=False)
    h_resumed = await chat.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("@lead resumed now")],
        client_msg_id="h-resumed",
    )
    assert len(h_resumed.deliveries) == 1


# ---------------------------------------------------------------------------
# 4. Offline Queue + 24h Expiry + Single-Envelope Reconnect Merge
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_offline_queue_24h_expiry_and_reconnect_single_envelope(
    app, http_client, router_pool, db_engine
) -> None:
    alice_id, _hdr, dev, _sec = await _register_user_and_device(
        app, http_client, email="off@example.test", display_name="Alice", online=False
    )
    chat = app.state.chat_service
    detail = await chat.create_room(
        user_id=alice_id,
        title="Offline Room",
        initial_agent_sessions=[AgentSessionRef(device_id=dev["id"], session_id="codex:off1", handle="bot")],
    )
    room_id = detail.room.id

    r1 = await chat.send_message(
        user_id=alice_id, room_id=room_id, parts=[_text_part("@bot old msg")], client_msg_id="off-1"
    )
    r2 = await chat.send_message(
        user_id=alice_id, room_id=room_id, parts=[_text_part("@bot fresh msg 1")], client_msg_id="off-2"
    )
    r3 = await chat.send_message(
        user_id=alice_id, room_id=room_id, parts=[_text_part("@bot fresh msg 2")], client_msg_id="off-3"
    )
    assert r1.deliveries[0].status == "offline_queued"
    assert r2.deliveries[0].status == "offline_queued"
    assert r3.deliveries[0].status == "offline_queued"

    # Backdate r1 delivery > 24h so it expires upon reconnect.
    old_ts = (datetime.now(UTC) - timedelta(hours=25)).isoformat().replace("+00:00", "Z")
    async with db_engine.begin() as conn:
        await conn.execute(
            update(schema.chat_deliveries)
            .where(schema.chat_deliveries.c.id == r1.deliveries[0].id)
            .values(created_at=old_ts)
        )

    send_calls: list[dict[str, Any]] = []

    def _rpc(service: str, method: str, payload: dict[str, Any], _meta: dict[str, str]) -> dict[str, Any]:
        if service == "aap.v1.Sessions" and method == "get_snapshot":
            return {"session": {"id": payload["session_id"], "state": "idle", "capabilities": {}}}
        if service == "aap.v1.Sessions" and method == "send":
            send_calls.append(dict(payload))
        return {"ok": True}

    router_pool.rpc_handlers[dev["id"]] = _rpc

    # Bring device online -> flushes offline_queued into ONE single merged envelope, expiring r1!
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev["id"],
        report=PresenceReport(
            device_id=dev["id"],
            platform="macos",
            connector_version="3.0.2",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )
    assert len(send_calls) == 1, f"expected 1 merged envelope on reconnect, got {len(send_calls)}"
    merged_text = send_calls[0]["parts"][0]["text"]
    assert "fresh msg 1" in merged_text
    assert "fresh msg 2" in merged_text

    d1 = await app.state.chat_repo.get_delivery(r1.deliveries[0].id)
    d2 = await app.state.chat_repo.get_delivery(r2.deliveries[0].id)
    d3 = await app.state.chat_repo.get_delivery(r3.deliveries[0].id)
    assert d1 is not None and d1.status == "expired"
    assert d2 is not None and d2.status == "delivered"
    assert d3 is not None and d3.status == "delivered"


# ---------------------------------------------------------------------------
# 5. Lifecycle Hook (Collaborator + Prefs Bypass), Interaction Reconciliation,
#    Inline Approval AuthZ, Deferred Flush, & Concurrent 1-Shot Nudge Race
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_lifecycle_hook_reconciliation_inline_approval_and_atomic_1shot_nudge(
    multi_conn_app_and_client, router_pool
) -> None:
    app, http_client = multi_conn_app_and_client
    alice_id, alice_hdr, dev, dev_secret = await _register_user_and_device(
        app, http_client, email="life@example.test", display_name="Alice"
    )
    bob_id, _bhdr, _bdev, _bsec = await _register_user_and_device(
        app, http_client, email="bob-life@example.test", display_name="Bob"
    )
    chat = app.state.chat_service
    push = app.state.push_service

    # Disable ALL owner push categories AND notify_shared_activity=False!
    # ChatLifecycleHook MUST STILL FIRE unconditionally.
    await push.set_preferences(
        user_id=alice_id,
        req=PutPushPreferencesRequest(
            notify_shared_activity=False,
            notify_on_approval=False,
            notify_on_question=False,
            notify_on_complete=False,
            notify_on_error=False,
        ),
    )

    pending_ix: list[dict[str, Any]] = []
    session_state = {"state": "idle", "capabilities": {"steer": False, "queue": False}}
    send_calls: list[dict[str, Any]] = []
    interact_calls: list[dict[str, Any]] = []

    def _rpc(service: str, method: str, payload: dict[str, Any], _meta: dict[str, str]) -> dict[str, Any]:
        if service == "aap.v1.Sessions" and method == "get_snapshot":
            return {
                "session": {
                    "id": payload["session_id"],
                    "status": session_state["state"],
                    "capabilities": session_state["capabilities"],
                },
                "interactions": list(pending_ix),
                "queued_messages": [],
            }
        if service == "aap.v1.Sessions" and method == "send":
            send_calls.append(dict(payload))
        if service == "aap.v1.Sessions" and method == "interact":
            interact_calls.append(dict(payload))
        return {"ok": True}

    router_pool.rpc_handlers[dev["id"]] = _rpc

    detail = await chat.create_room(
        user_id=alice_id,
        title="Lifecycle Room",
        initial_agent_sessions=[AgentSessionRef(device_id=dev["id"], session_id="codex:life1", handle="bot")],
    )
    room_id = detail.room.id
    bot = next(p for p in detail.participants if p.handle == "bot")
    inv = await chat.create_invite(user_id=alice_id, room_id=room_id)
    await chat.accept_invite(user_id=bob_id, token=inv.token)

    # 5a. Send message -> activates primary wake state.
    await chat.send_message(
        user_id=alice_id, room_id=room_id, parts=[_text_part("@bot check deploy")], client_msg_id="m-life-1"
    )
    assert len(send_calls) == 1

    # 5b. Device reports approval via notify_from_device with actor_role="collaborator"
    #     (would be suppressed for owner push, MUST STILL invoke ChatLifecycleHook).
    pending_ix[:] = [
        {
            "interaction_id": "ix_btn",
            "role": "approval",
            "blocking": True,
            "title": "Run pytest",
            "summary": "pytest -q",
            "actions": [
                {"id": "allow", "label": "Allow", "kind": "button", "style": "primary"},
                {"id": "deny", "label": "Deny", "kind": "button", "style": "danger"},
            ],
        },
        {
            "interaction_id": "ix_form",
            "role": "question",
            "blocking": True,
            "title": "Enter API key",
            "actions": [
                {"id": "submit", "label": "Submit", "kind": "text_input"},
            ],
        },
    ]
    session_state["state"] = "waiting"
    await push.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            device_secret=dev_secret,
            event_type="approval",
            session_id="codex:life1",
            actor_role="collaborator",
            title="Approval needed",
            body="Run pytest",
        ),
    )
    await app.state.chat_lifecycle_hook.drain()

    evs = (await chat.list_events(user_id=alice_id, room_id=room_id)).events
    ix_btn = next(e for e in evs if e.interaction and e.interaction.interaction_id == "ix_btn")
    ix_form = next(e for e in evs if e.interaction and e.interaction.interaction_id == "ix_form")
    assert ix_btn.interaction is not None and ix_btn.interaction.can_answer_inline is True
    assert ix_form.interaction is not None and ix_form.interaction.can_answer_inline is False

    # Bob has NO device permission -> rejected with device_permission_required.
    with pytest.raises(ForbiddenError) as exc_perm:
        await chat.answer_interaction(
            user_id=bob_id, room_id=room_id, event_id=ix_btn.id, option_id="allow"
        )
    assert exc_perm.value.code == ERR_DEVICE_PERMISSION_REQUIRED

    # Complex non-inline interaction rejected even for Alice.
    with pytest.raises(ValidationError) as exc_noninline:
        await chat.answer_interaction(
            user_id=alice_id, room_id=room_id, event_id=ix_form.id, option_id="submit"
        )
    assert exc_noninline.value.code == ERR_INTERACTION_NOT_INLINE

    # Alice answers inline button interaction -> succeeds & calls aap.v1.Sessions/interact.
    ans = await chat.answer_interaction(
        user_id=alice_id, room_id=room_id, event_id=ix_btn.id, option_id="allow", reason="LGTM"
    )
    assert ans.event.interaction is not None
    assert ans.event.interaction.status == "resolved"
    assert ans.event.interaction.resolved_option_label == "Allow"
    assert len(interact_calls) == 1 and interact_calls[0]["action_id"] == "allow"

    # Double answer rejected with interaction_closed.
    with pytest.raises(ConflictError) as exc_closed:
        await chat.answer_interaction(
            user_id=alice_id, room_id=room_id, event_id=ix_btn.id, option_id="allow"
        )
    assert exc_closed.value.code == ERR_INTERACTION_CLOSED

    # 5c. Concurrent 1-shot Post-Turn Nudge race across 5 concurrent workers:
    #     ix_form vanishes + session returns idle -> AT MOST ONE chat_nudge_* sent!
    pending_ix.clear()
    session_state["state"] = "idle"
    send_calls.clear()
    await asyncio.gather(
        *[
            app.state.chat_lifecycle_hook.on_device_session_event(
                device_id=dev["id"],
                session_id="codex:life1",
                event_type="activity",
            )
            for _ in range(5)
        ]
    )
    nudges = [c for c in send_calls if str(c.get("client_msg_id", "")).startswith("chat_nudge_")]
    assert len(nudges) == 1, f"expected strictly 1 atomic post-turn nudge, got {len(nudges)}"
    # Vanished complex card was reconciled to resolved on idle activity!
    reconciled_form = await app.state.chat_repo.get_event(ix_form.id)
    assert reconciled_form is not None
    assert '"status": "resolved"' in reconciled_form.payload_json

    # 5d. If agent HAS posted since wake, idle produces ZERO nudges; deferred messages flush when idle!
    session_state["state"] = "running"
    deferred_res = await chat.send_message(
        user_id=alice_id, room_id=room_id, parts=[_text_part("@bot deferred task")], client_msg_id="m-def-1"
    )
    assert deferred_res.deliveries[0].status == "deferred"
    send_calls.clear()
    session_state["state"] = "idle"
    await push.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            device_secret=dev_secret,
            event_type="activity",
            session_id="codex:life1",
            session_state="idle",
        ),
    )
    await app.state.chat_lifecycle_hook.drain()
    assert any("deferred task" in c["parts"][0]["text"] for c in send_calls)
    assert not any(str(c.get("client_msg_id", "")).startswith("chat_nudge_") for c in send_calls)

    # Now agent posts to room -> marks wake posted_since_wake=True -> next idle sends ZERO nudges.
    await chat.post_message_as_agent(
        user_id=alice_id,
        room_id=room_id,
        as_handle="bot",
        parts=[_text_part("All done!")],
        client_msg_id="a-done-1",
    )
    send_calls.clear()
    await push.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            device_secret=dev_secret,
            event_type="activity",
            session_id="codex:life1",
            session_state="idle",
        ),
    )
    await app.state.chat_lifecycle_hook.drain()
    assert send_calls == []
    assert bot.id is not None


# ---------------------------------------------------------------------------
# 6. ShareService Hot viewer_capabilities_upsert, Cascade Removal, Lossless Resync,
#    Private Chat Notices, @human Mention Push
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_share_hot_capability_update_private_chat_cascade_resync_and_mention_push(
    app, http_client, router_pool, push_provider
) -> None:
    alice_id, alice_hdr, alice_dev, _asec = await _register_user_and_device(
        app, http_client, email="cap-alice@example.test", display_name="Alice", device_name="AliceMac"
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
    room = await chat.create_room(
        user_id=alice_id,
        title="Collab Room",
        initial_agent_sessions=[AgentSessionRef(device_id=alice_dev["id"], session_id="codex:a1", handle="alice-bot")],
    )
    room_id = room.room.id
    rinv = await chat.create_invite(user_id=alice_id, room_id=room_id)
    await chat.accept_invite(user_id=bob_id, token=rinv.token)
    bob_agent = await chat.add_agent_participant(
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
        async for frame in chat.watch_room(user_id=bob_id, room_id=room_id, heartbeat_seconds=5.0):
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
    rev = await http_client.delete(f"/devices/{alice_dev['id']}/shares/{share_id}", headers=alice_hdr)
    assert rev.status_code == 200
    await asyncio.wait_for(watch_task, timeout=3.0)
    cap_frame = next(f for f in frames if f.type == "viewer_capabilities_upsert")
    assert cap_frame.viewer_capabilities is not None
    assert alice_dev["id"] not in cap_frame.viewer_capabilities.accessible_device_ids
    assert bob_dev["id"] in cap_frame.viewer_capabilities.accessible_device_ids

    # 6b. Private chat activity reporting: ignores chat_msg_/chat_nudge_, deduplicates cmid, appends Notice.
    await chat.report_private_chat_activity(
        device_id=alice_dev["id"],
        session_id="codex:a1",
        client_msg_id="chat_msg_ignored",
        occurred_at=utc_now_iso(),
    )
    await chat.report_private_chat_activity(
        device_id=alice_dev["id"],
        session_id="codex:a1",
        client_msg_id="chat_nudge_ignored",
        occurred_at=utc_now_iso(),
    )
    await chat.report_private_chat_activity(
        device_id=alice_dev["id"],
        session_id="codex:a1",
        client_msg_id="priv-1",
        occurred_at=utc_now_iso(),
        actor_user_id=alice_id,
    )
    await chat.report_private_chat_activity(
        device_id=alice_dev["id"],
        session_id="codex:a1",
        client_msg_id="priv-1",
        occurred_at=utc_now_iso(),
        actor_user_id=alice_id,
    )
    notices = [e for e in (await chat.list_events(user_id=alice_id, room_id=room_id)).events if e.kind == "notice"]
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
        for p in (await chat.get_room(user_id=alice_id, room_id=room_id)).participants
        if p.subject.user is not None and p.subject.user.user_id == bob_id
    )
    await chat.send_message(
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
        async for frame in chat.watch_room(user_id=alice_id, room_id=room_id, heartbeat_seconds=5.0):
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
    for i in range(180):
        await app.state.redis_store.publish_chat_room_frame(
            room_id, RoomWatchFrame(type="heartbeat", server_time=f"t-{i}")
        )
    await asyncio.sleep(0.05)
    resume_consumer.set()
    await asyncio.wait_for(got_second_snapshot.wait(), timeout=5.0)
    await resync_task
    assert sum(1 for f in resync_frames if f.type == "snapshot") == 2

    # 6e. Bob leaves room -> cascades unbinding of Bob's exclusively brought-in agent (@bob-bot)!
    await chat.leave_room(user_id=bob_id, room_id=room_id)
    after_leave = await chat.get_room(user_id=alice_id, room_id=room_id)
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

    chat = app.state.chat_service
    room = await chat.create_room(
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
            json={"client_name": "OrchesGroup", "redirect_uris": ["https://agents-anywhere.local/cb"]},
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
            "/mcp", headers=mcp_hdr, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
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
        {"room_id": room_id, "content": "Report from bot-d1", "as_handle": "bot-d1", "client_msg_id": "mcp-1"},
    )
    assert not p1.get("isError")
    assert p1["structuredContent"]["event"]["message"]["sender_kind"] == "agent"

    # 4. post_group_message as bot-d2 (on UN-authorized dev2) MUST FAIL!
    p2_raw = await _call_tool_raw(
        "post_group_message",
        {"room_id": room_id, "content": "Spoof attempt", "as_handle": "bot-d2", "client_msg_id": "mcp-2"},
    )
    assert "error" in p2_raw or p2_raw.get("result", {}).get("isError") is True

    # 5. read_group_messages returns uncollapsed atomic stream including private_chat notices.
    await chat.report_private_chat_activity(
        device_id=dev1["id"],
        session_id="codex:d1",
        client_msg_id="priv-mcp-1",
        occurred_at=utc_now_iso(),
        actor_user_id=alice_id,
    )
    await chat.report_private_chat_activity(
        device_id=dev1["id"],
        session_id="codex:d1",
        client_msg_id="priv-mcp-2",
        occurred_at=utc_now_iso(),
        actor_user_id=alice_id,
    )
    rm = await _call_tool("read_group_messages", {"room_id": room_id})
    notice_events = [e for e in rm["structuredContent"]["events"] if e["kind"] == "notice"]
    assert len(notice_events) == 2, "Agent-facing read_group_messages must NOT collapse private_chat notices"


# ---------------------------------------------------------------------------
# 8. Router Token Scopes: Explicit Methods (Never "*") & Strict Principal Separation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_router_pool_token_scopes_explicit_chat_methods() -> None:
    ep = RouterEndpoint(id="r1", url="ws://127.0.0.1:1", public_url="wss://r1.test", username="u", password="p")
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

    detail = await chat.create_room(user_id=alice_id, title="Release Squad")
    room_id = detail.room.id
    inv = await chat.create_invite(user_id=alice_id, room_id=room_id)
    await chat.accept_invite(user_id=bob_id, token=inv.token)
    bob_part = next(
        p
        for p in (await chat.get_room(user_id=alice_id, room_id=room_id)).participants
        if p.subject.user is not None and p.subject.user.user_id == bob_id
    )

    await chat.send_message(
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
    assert "device_id" not in web_payload


@pytest.mark.asyncio
async def test_regression_answer_interaction_input_field_and_interaction_closed_protection(
    multi_conn_app_and_client, router_pool
) -> None:
    """P0-1: reason maps to AAP `input`, Connector interaction_closed / resolved=False maps to
    ERR_INTERACTION_CLOSED without overwriting DB, and concurrent approvals allow strictly one winner."""
    app, http_client = multi_conn_app_and_client
    alice_id, _ahdr, dev, dev_sec = await _register_user_and_device(
        app, http_client, email="p01-alice@example.test", display_name="Alice"
    )
    chat = app.state.chat_service

    interact_calls: list[dict[str, Any]] = []
    mode = {"behavior": "closed_error"}

    def _rpc(service: str, method: str, payload: dict[str, Any], _meta: dict[str, str]) -> dict[str, Any]:
        if service == "aap.v1.Sessions" and method == "get_snapshot":
            return {
                "session": {"id": payload["session_id"], "status": "waiting", "capabilities": {}},
                "interactions": [
                    {
                        "interaction_id": "ix_p01",
                        "role": "approval",
                        "blocking": True,
                        "title": "Deploy prod",
                        "actions": [{"id": "allow", "label": "Allow", "kind": "button", "style": "primary"}],
                    }
                ],
                "queued_messages": [],
            }
        if service == "aap.v1.Sessions" and method == "interact":
            interact_calls.append(dict(payload))
            if mode["behavior"] == "closed_error":
                raise MeshCallError("interaction_closed", "interaction already closed")
            if mode["behavior"] == "resolved_false":
                return {"resolved": False}
            return {"resolved": True}
        return {"ok": True}

    router_pool.rpc_handlers[dev["id"]] = _rpc
    detail = await chat.create_room(
        user_id=alice_id,
        title="Approval Room",
        initial_agent_sessions=[AgentSessionRef(device_id=dev["id"], session_id="codex:p01", handle="bot")],
    )
    room_id = detail.room.id

    await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            device_secret=dev_sec,
            event_type="approval",
            session_id="codex:p01",
            title="Deploy prod",
        ),
    )
    await app.state.chat_lifecycle_hook.drain()
    evs = (await chat.list_events(user_id=alice_id, room_id=room_id)).events
    ix_ev = next(e for e in evs if e.interaction and e.interaction.interaction_id == "ix_p01")

    # 1. Connector throws MeshCallError(code="interaction_closed") -> ERR_INTERACTION_CLOSED & DB still pending!
    with pytest.raises(ConflictError) as exc1:
        await chat.answer_interaction(
            user_id=alice_id, room_id=room_id, event_id=ix_ev.id, option_id="allow", reason="Approved by Alice"
        )
    assert exc1.value.code == ERR_INTERACTION_CLOSED
    assert interact_calls[-1]["input"] == "Approved by Alice"
    assert "reason" not in interact_calls[-1]
    row_after_err = await app.state.chat_repo.get_event(ix_ev.id)
    assert row_after_err is not None and '"status": "pending"' in row_after_err.payload_json

    # 2. Connector returns resolved=False -> ERR_INTERACTION_CLOSED & DB still pending!
    mode["behavior"] = "resolved_false"
    with pytest.raises(ConflictError) as exc2:
        await chat.answer_interaction(
            user_id=alice_id, room_id=room_id, event_id=ix_ev.id, option_id="allow", reason="Retry"
        )
    assert exc2.value.code == ERR_INTERACTION_CLOSED
    row_after_false = await app.state.chat_repo.get_event(ix_ev.id)
    assert row_after_false is not None and '"status": "pending"' in row_after_false.payload_json

    # 3. Two concurrent answer_interaction calls -> strictly 1 succeeds, 1 gets ERR_INTERACTION_CLOSED!
    mode["behavior"] = "ok"
    r_a, r_b = await asyncio.gather(
        chat.answer_interaction(
            user_id=alice_id, room_id=room_id, event_id=ix_ev.id, option_id="allow", reason="Winner"
        ),
        chat.answer_interaction(
            user_id=alice_id, room_id=room_id, event_id=ix_ev.id, option_id="allow", reason="Loser"
        ),
        return_exceptions=True,
    )
    ok_res = [r for r in (r_a, r_b) if not isinstance(r, BaseException)]
    err_res = [r for r in (r_a, r_b) if isinstance(r, BaseException)]
    assert len(ok_res) == 1
    assert len(err_res) == 1
    assert isinstance(err_res[0], ConflictError) and err_res[0].code == ERR_INTERACTION_CLOSED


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

    room = await chat.create_room(user_id=alice_id, title="Invite Race Room")
    inv = await chat.create_invite(user_id=alice_id, room_id=room.room.id, invitee_email=None)

    r_bob, r_carol = await asyncio.gather(
        chat.accept_invite(user_id=bob_id, token=inv.token),
        chat.accept_invite(user_id=carol_id, token=inv.token),
        return_exceptions=True,
    )
    winners = [r for r in (r_bob, r_carol) if not isinstance(r, BaseException)]
    losers = [r for r in (r_bob, r_carol) if isinstance(r, BaseException)]
    assert len(winners) == 1
    assert len(losers) == 1
    assert isinstance(losers[0], ConflictError) and losers[0].code == ERR_INVITE_INVALID

    final_room = await chat.get_room(user_id=alice_id, room_id=room.room.id)
    human_uids = {p.subject.user.user_id for p in final_room.participants if p.kind == "human" and p.subject.user}
    assert len(human_uids) == 2  # Alice + strictly 1 winner


@pytest.mark.asyncio
async def test_regression_queued_delivery_promoted_on_started_triggers_nudge_and_not_false_replied(
    app, http_client, router_pool
) -> None:
    """P1-2: Turn 1 post_message_as_agent must NOT mark Turn 2 `queued` delivery as `replied`;
    Turn 2 `started` promotes `queued` -> `delivered` + activates wake state -> Turn 2 `activity`
    triggers 1-shot Nudge."""
    alice_id, _ahdr, dev, dev_sec = await _register_user_and_device(
        app, http_client, email="p12@example.test", display_name="Alice"
    )
    chat = app.state.chat_service
    push = app.state.push_service

    session_state = {"status": "idle", "queued": 0}
    send_calls: list[dict[str, Any]] = []

    def _rpc(service: str, method: str, payload: dict[str, Any], _meta: dict[str, str]) -> dict[str, Any]:
        if service == "aap.v1.Sessions" and method == "get_snapshot":
            return {
                "session": {
                    "id": payload["session_id"],
                    "status": session_state["status"],
                    "capabilities": {"steer": {"available": False}, "queue": {"available": True}},
                },
                "interactions": [],
                "queued_messages": [{"id": f"q{i}"} for i in range(session_state["queued"])],
            }
        if service == "aap.v1.Sessions" and method == "send":
            send_calls.append(dict(payload))
            return {"ok": True, "accepted_delivery": payload.get("delivery", "direct")}
        return {"ok": True}

    router_pool.rpc_handlers[dev["id"]] = _rpc

    room = await chat.create_room(
        user_id=alice_id,
        title="Queued Nudge Room",
        initial_agent_sessions=[AgentSessionRef(device_id=dev["id"], session_id="codex:q1", handle="bot")],
    )
    room_id = room.room.id

    # Turn 1 delivered while idle.
    t1 = await chat.send_message(
        user_id=alice_id, room_id=room_id, parts=[_text_part("@bot turn 1")], client_msg_id="q-t1"
    )
    dlv1_id = t1.deliveries[0].id
    assert t1.deliveries[0].status == "delivered"

    # Session is now busy running Turn 1; human sends Turn 2 -> queued!
    session_state["status"] = "running"
    session_state["queued"] = 1
    t2 = await chat.send_message(
        user_id=alice_id, room_id=room_id, parts=[_text_part("@bot turn 2")], client_msg_id="q-t2"
    )
    dlv2_id = t2.deliveries[0].id
    assert t2.deliveries[0].status == "queued"

    # Bot replies to Turn 1 -> dlv1 becomes `replied`, dlv2 MUST remain `queued`!
    await chat.post_message_as_agent(
        user_id=alice_id,
        room_id=room_id,
        as_handle="bot",
        parts=[_text_part("Turn 1 answer")],
        client_msg_id="q-a1",
    )
    d1_after = await app.state.chat_repo.get_delivery(dlv1_id)
    d2_after = await app.state.chat_repo.get_delivery(dlv2_id)
    assert d1_after is not None and d1_after.status == "replied"
    assert d2_after is not None and d2_after.status == "queued"

    # Turn 2 begins (`started`) -> promotes dlv2 from `queued` to `delivered` and activates wake state!
    session_state["status"] = "running"
    session_state["queued"] = 0
    await push.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            device_secret=dev_sec,
            event_type="started",
            session_id="codex:q1",
        ),
    )
    await app.state.chat_lifecycle_hook.drain()
    d2_started = await app.state.chat_repo.get_delivery(dlv2_id)
    assert d2_started is not None and d2_started.status == "delivered"

    # Turn 2 completes silently (`activity` idle + empty queue) -> fires 1-shot Nudge!
    send_calls.clear()
    session_state["status"] = "idle"
    await push.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            device_secret=dev_sec,
            event_type="activity",
            session_id="codex:q1",
            session_state="idle",
        ),
    )
    await app.state.chat_lifecycle_hook.drain()
    nudges = [c for c in send_calls if str(c.get("client_msg_id", "")).startswith("chat_nudge_")]
    assert len(nudges) == 1


@pytest.mark.asyncio
async def test_regression_human_offline_interrupt_replays_cleanly_on_reconnect(
    app, http_client, router_pool
) -> None:
    """P1-1: Human message sent with busy_policy_override='interrupt' while device is offline
    must NOT fail with interrupt_human_only on reconnect and must downgrade stale interrupt to queue."""
    alice_id, _ahdr, dev, _asec = await _register_user_and_device(
        app, http_client, email="p11-off@example.test", display_name="Alice", online=False
    )
    chat = app.state.chat_service

    detail = await chat.create_room(
        user_id=alice_id,
        title="Offline Interrupt Room",
        initial_agent_sessions=[AgentSessionRef(device_id=dev["id"], session_id="codex:oi1", handle="bot")],
    )
    room_id = detail.room.id

    res = await chat.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("@bot urgent offline message")],
        client_msg_id="oi-1",
        busy_policy_override="interrupt",
    )
    dlv_id = res.deliveries[0].id
    assert res.deliveries[0].status == "offline_queued"
    assert res.deliveries[0].requested_policy == "interrupt"

    rpc_methods: list[str] = []

    def _rpc(service: str, method: str, payload: dict[str, Any], _meta: dict[str, str]) -> dict[str, Any]:
        rpc_methods.append(f"{service}/{method}")
        if service == "aap.v1.Sessions" and method == "get_snapshot":
            return {
                "session": {
                    "id": payload["session_id"],
                    "status": "running",
                    "capabilities": {"steer": {"available": False}, "queue": {"available": True}},
                },
                "interactions": [],
                "queued_messages": [],
            }
        return {"ok": True, "accepted_delivery": payload.get("delivery", "queue")}

    router_pool.rpc_handlers[dev["id"]] = _rpc

    # Device comes back online while session is running -> downgraded to queue, zero interrupt RPC, zero failure!
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev["id"],
        report=PresenceReport(
            device_id=dev["id"],
            platform="macos",
            connector_version="3.0.2",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )
    dlv_after = await app.state.chat_repo.get_delivery(dlv_id)
    assert dlv_after is not None
    assert dlv_after.status == "queued"
    assert dlv_after.error_code is None
    assert "aap.v1.Sessions/interrupt" not in rpc_methods


@pytest.mark.asyncio
async def test_regression_mcp_disabled_anti_enumeration_interrupt_acl_and_nonblocking_hook(
    app, http_client, router_pool
) -> None:
    """P1-3 + P1-4 + P2-1 + P2-2: mcp_disabled surfaces ForbiddenError, non-member gets room_not_found,
    non-owner without device access cannot interrupt, and notify_from_device does not block on slow snapshot."""
    alice_id, _ahdr, dev, dev_sec = await _register_user_and_device(
        app, http_client, email="p2-alice@example.test", display_name="Alice"
    )
    bob_id, _bhdr, _bdev, _bsec = await _register_user_and_device(
        app, http_client, email="p2-bob@example.test", display_name="Bob"
    )
    carol_id, _chdr, _cdev, _csec = await _register_user_and_device(
        app, http_client, email="p2-carol@example.test", display_name="Carol"
    )
    chat = app.state.chat_service

    # P1-4: mcp_disabled raised by Connector during add_agent_participant is NOT swallowed.
    def _deny_mcp(service: str, method: str, _payload: dict[str, Any], _meta: dict[str, str]) -> dict[str, Any]:
        if service == "aap.v1.Sessions" and method == "get_snapshot":
            raise PermissionDeniedError("mcp_disabled")
        return {"ok": True}

    router_pool.rpc_handlers[dev["id"]] = _deny_mcp
    room = await chat.create_room(user_id=alice_id, title="ACL Room")
    room_id = room.room.id
    with pytest.raises(ForbiddenError) as exc_mcp:
        await chat.add_agent_participant(
            user_id=alice_id, room_id=room_id, device_id=dev["id"], session_id="codex:denied"
        )
    assert exc_mcp.value.code == ERR_DEVICE_PERMISSION_REQUIRED

    # P2-1: Non-member Carol receives uniform ERR_ROOM_NOT_FOUND (no enumeration oracle).
    with pytest.raises(NotFoundError) as exc_enum:
        await chat.get_room(user_id=carol_id, room_id=room_id)
    assert exc_enum.value.code == ERR_ROOM_NOT_FOUND

    # Allow normal snapshot & add Alice's agent + invite Bob (who has NO device access to Alice's device).
    slow_event = asyncio.Event()

    async def _slow_rpc(service: str, method: str, payload: dict[str, Any], _meta: dict[str, str]) -> dict[str, Any]:
        if service == "aap.v1.Sessions" and method == "get_snapshot" and slow_event.is_set():
            await asyncio.sleep(0.25)
            return {
                "session": {"id": payload["session_id"], "status": "waiting", "capabilities": {}},
                "interactions": [
                    {
                        "interaction_id": "ix_slow",
                        "role": "approval",
                        "blocking": True,
                        "title": "Slow Approval",
                        "actions": [{"id": "ok", "label": "OK", "kind": "button"}],
                    }
                ],
                "queued_messages": [],
            }
        return {"session": {"id": payload.get("session_id", ""), "status": "idle", "capabilities": {}}}

    router_pool.rpc_handlers[dev["id"]] = _slow_rpc
    await chat.add_agent_participant(
        user_id=alice_id, room_id=room_id, device_id=dev["id"], session_id="codex:acl1", handle="bot"
    )
    inv = await chat.create_invite(user_id=alice_id, room_id=room_id)
    await chat.accept_invite(user_id=bob_id, token=inv.token)

    # P2-2: Non-owner Bob WITHOUT device access is blocked from sending busy_policy_override="interrupt".
    with pytest.raises(ForbiddenError) as exc_bob_int:
        await chat.send_message(
            user_id=bob_id,
            room_id=room_id,
            parts=[_text_part("@bot kill your task")],
            client_msg_id="bob-int-1",
            busy_policy_override="interrupt",
        )
    assert exc_bob_int.value.code == ERR_DEVICE_PERMISSION_REQUIRED

    # P1-3: notify_from_device returns immediately (< 0.1s) even with a 0.25s slow get_snapshot,
    # and draining publishes sidebar RoomSummary with updated pending_interaction_count=1!
    summaries: list[Any] = []
    sub_ready = asyncio.Event()
    got_pending_summary = asyncio.Event()

    async def _watch_sidebar() -> None:
        async for frame in chat.watch_rooms(user_id=alice_id, heartbeat_seconds=5.0):
            summaries.append(frame)
            if frame.type == "snapshot":
                sub_ready.set()
            if (
                frame.type == "room_summary_upsert"
                and frame.room_summary is not None
                and frame.room_summary.pending_interaction_count == 1
            ):
                got_pending_summary.set()
                break

    sidebar_task = asyncio.create_task(_watch_sidebar())
    await asyncio.wait_for(sub_ready.wait(), timeout=3.0)

    slow_event.set()
    t0 = time.monotonic()
    await app.state.push_service.notify_from_device(
        authenticated_device_id=dev["id"],
        req=PushNotificationRequest(
            device_id=dev["id"],
            device_secret=dev_sec,
            event_type="approval",
            session_id="codex:acl1",
            title="Slow Approval",
        ),
    )
    elapsed = time.monotonic() - t0
    assert elapsed < 0.15, f"notify_from_device blocked hot path for {elapsed:.3f}s"

    await app.state.chat_lifecycle_hook.drain()
    await asyncio.wait_for(got_pending_summary.wait(), timeout=3.0)
    await sidebar_task

    # P2-3: watch_room must emit at most 1 heartbeat per interval (user_sub does not emit redundant heartbeats).
    hb_times: list[float] = []

    async def _watch_hb() -> None:
        async for frame in chat.watch_room(user_id=alice_id, room_id=room_id, heartbeat_seconds=0.12):
            if frame.type == "heartbeat":
                hb_times.append(time.monotonic())
                if len(hb_times) >= 2:
                    break

    await asyncio.wait_for(_watch_hb(), timeout=2.0)
    assert len(hb_times) == 2
    assert (hb_times[1] - hb_times[0]) >= 0.08, f"duplicate rapid heartbeats observed: {hb_times}"
