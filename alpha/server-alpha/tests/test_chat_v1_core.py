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
    ERR_SESSION_ALREADY_IN_ROOM,
    AgentSessionRef,
    MentionPartPayload,
    MessagePart,
    RoomWatchFrame,
    TextPartPayload,
)
from aa_control.core.config import RouterEndpoint
from aa_control.core.errors import ConflictError, ForbiddenError, ValidationError
from aa_control.core.models import (
    PresenceReport,
    PushNotificationRequest,
    PutMobilePushTokenRequest,
    PutPushPreferencesRequest,
    UpdateDeviceRequest,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.engine import create_engine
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

    h_reset = await chat.send_message(
        user_id=alice_id,
        room_id=room_id,
        parts=[_text_part("@lead human override")],
        client_msg_id="h-reset",
    )
    assert len(h_reset.deliveries) == 1
    r_after_human = await chat.get_room(user_id=alice_id, room_id=room_id)
    assert r_after_human.room.orchestration is not None
    assert r_after_human.room.orchestration.current_auto_hops == 0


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

    # 5c. Concurrent 1-shot Post-Turn Nudge race: ix_form vanishes + session returns idle;
    #     fire 5 concurrent activity notifications -> AT MOST ONE chat_nudge_* sent!
    pending_ix.clear()
    session_state["state"] = "idle"
    send_calls.clear()
    await asyncio.gather(
        *[
            push.notify_from_device(
                authenticated_device_id=dev["id"],
                req=PushNotificationRequest(
                    device_id=dev["id"],
                    device_secret=dev_secret,
                    event_type="activity",
                    session_id="codex:life1",
                    session_state="idle",
                ),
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
