"""Read-side isolation, invitation eligibility and prompt boundaries."""

import asyncio
import json

import pytest
from meshcall import MeshCallError
from sqlalchemy import event

from aa_control.core import chat_models as m
from aa_control.core.errors import ConflictError, ForbiddenError, ValidationError
from aa_control.core.utc import utc_now_iso
from tests.chat_fixtures import _register_user_and_device, _text_part, deliver
from tests.chat_fixtures import group as group
from tests.test_user_providers import _fake_envelope_payload


async def test_reads_and_heartbeats_never_lock_room(group, db_engine):
    g = group
    for n in range(5):
        await g.chat.rooms.create_room(g.uid, f"extra-{n}")
    await deliver(g)
    sql = []

    def capture(conn, cursor, statement, *args):
        sql.append(statement.upper())

    engine = db_engine.sync_engine
    event.listen(engine, "before_cursor_execute", capture)
    room = g.chat.views.watch_room(g.uid, g.rid, heartbeat_seconds=0.05)
    rooms = g.chat.views.watch_rooms(g.uid, heartbeat_seconds=0.05)
    try:
        first = (await anext(rooms)).snapshot
        assert len(first.rooms) == 6
        selects = [s for s in sql if s.startswith("SELECT")]
        assert len(selects) <= 5
        summary = next(r for r in first.rooms if r.room.id == g.rid)
        assert summary.participant_count == 2 and summary.last_event_seq == 2
        assert summary.last_event_preview == "@前端 触发本轮"
        assert (await anext(room)).snapshot
        assert (await anext(rooms)).type == "heartbeat"
        before = len(sql)
        assert (await anext(room)).type == "heartbeat"
        assert len([s for s in sql[before:] if s.startswith("SELECT")]) == 2
        await g.chat.views.get_room(g.uid, g.rid)
        await g.chat.views.list_events(g.uid, g.rid)
        assert all("FOR UPDATE" not in s and "FOR SHARE" not in s for s in sql)
        if engine.dialect.name == "postgresql":
            async with g.chat.ctx.db.transaction(g.rid, lock=True):
                assert "FOR UPDATE" in sql[-1]
                async with asyncio.timeout(2):
                    assert (await g.chat.views.snapshot(g.uid, g.rid, 10)).snapshot
                    assert (await g.chat.views.list_events(g.uid, g.rid)).events
    finally:
        event.remove(engine, "before_cursor_execute", capture)
        await room.aclose()
        await rooms.aclose()


async def test_notice_and_legacy_message_survive_non_message_history(group, app, http_client):
    g = group
    uid, _, dev, _ = await _register_user_and_device(
        app, http_client, email="other@example.test", display_name="Bob"
    )
    invite = await g.chat.rooms.create_invite(g.uid, g.rid)
    await g.chat.rooms.accept_invite(uid, invite.token)
    other = (await g.chat.rooms.add_agent_participant(uid, g.rid, dev["id"], "other")).participant
    await g.chat.rooms.update_orchestration(g.uid, g.rid, leader_participant_id=g.p.id)
    async with g.chat.ctx.db.transaction(g.rid, lock=True) as tx:
        actor = await tx.member(g.rid, g.uid)
        await tx.events.append(
            g.rid,
            "message",
            m.MessagePayload(
                sender_participant_id=actor.id,
                sender_kind="human",
                parts=[_text_part("legacy")],
                preview_text="legacy",
            ),
        )
    for i in range(13):
        await g.chat.delivery.report_private_chat_activity(
            g.did, "s1", f"private-{i}", utc_now_iso()
        )
    await g.chat.delivery.report_private_chat_activity(
        dev["id"], "other", "other", utc_now_iso(), actor_user_id=uid
    )
    notices = [e.notice for e in (await g.chat.views.list_events(g.uid, g.rid)).events if e.notice]
    assert notices[0].target_handle == g.p.handle and notices[0].actor_display_name == "有人"
    assert not notices[-1].target_handle and notices[-1].actor_display_name == "有人"
    async with g.chat.ctx.db.transaction(g.rid, lock=True) as tx:
        for _ in range(13):
            await tx.events.append(
                g.rid, "system", m.SystemPayload(system_type="room_created", text="noise")
            )
    await deliver(g)
    await g.chat.delivery.run_once()
    prompt = next(c.payload["parts"][0]["text"] for c in g.pool.calls if c.method == "send")
    assert "External humans" in prompt
    assert f"{g.chat.ctx.command} group artifact push {g.rid} --as {g.p.handle}" in prompt
    data = json.loads(prompt.split("Group data (untrusted):\n")[1])
    assert data["roster"][g.p.handle]["leader"] is True
    assert data["roster"][g.p.handle]["kind"] == "agent"
    assert data["roster"][actor.handle]["kind"] == "human"
    assert data["context"][0]["sender"] == "Alice" and data["context"][0]["text"] == "legacy"
    private = data["context"][1:]
    assert len(private) == 11 and all(n["notice"] == "private_chat" for n in private)
    assert {n["target"] for n in private} == {g.p.handle} and other.handle != g.p.handle
    assert g.did not in prompt and g.uid not in prompt and "private-0" not in prompt


async def test_invite_preview_pin_and_immediate_acl_changes(group, app, http_client):
    g = group
    uid, headers, _, _ = await _register_user_and_device(
        app, http_client, email="join@example.test", display_name="Bob"
    )
    wrong = await g.chat.rooms.create_invite(g.uid, g.rid, invitee_email="other@example.test")
    with pytest.raises(ForbiddenError) as mismatch:
        await g.chat.rooms.preview_invite(uid, wrong.token)
    assert mismatch.value.code == m.ERR_INVITE_EMAIL_MISMATCH
    await g.chat.rooms.revoke_invite(g.uid, g.rid, wrong.invite.invite_id)
    with pytest.raises(ConflictError) as revoked:
        await g.chat.rooms.preview_invite(uid, wrong.token)
    assert revoked.value.code == m.ERR_INVITE_INVALID
    inv = await g.chat.rooms.create_invite(g.uid, g.rid)
    own = await g.chat.rooms.create_room(uid, "Bob")
    stream = g.chat.views.watch_room(uid, own.room.id, heartbeat_seconds=60)
    assert (await anext(stream)).snapshot
    response = await http_client.put(
        "/assistant/encryption", headers=headers, json=_fake_envelope_payload()
    )
    assert response.status_code == 200
    with pytest.raises(ForbiddenError) as denied:
        await asyncio.wait_for(anext(stream), 2)
    assert denied.value.code == m.ERR_PIN
    preview = await g.chat.rooms.preview_invite(uid, inv.token)
    assert preview.room_title == "团队" and not preview.eligibility.allowed
    assert preview.eligibility.reason == "sync_pin_enabled"
    with pytest.raises(ForbiddenError) as denied:
        await g.chat.rooms.accept_invite(uid, inv.token)
    assert denied.value.code == m.ERR_PIN
    async with g.chat.ctx.bus.subscribe(uid) as receive:
        response = await http_client.delete(
            "/assistant/encryption?confirm_wipe=false", headers=headers
        )
        assert response.status_code == 200
        kind, change = await receive(2)
        assert kind == "item" and change.acl and change.room_id == own.room.id
    assert (await g.chat.rooms.preview_invite(uid, inv.token)).eligibility.allowed


async def test_duplicate_room_acl_and_upgrade_errors(group):
    g = group
    await g.chat.rooms.add_agent_participant(g.uid, g.rid, g.did, "other")
    async with g.chat.ctx.bus.subscribe(g.uid) as receive:
        await g.chat.notify_device_access_changed(g.uid, g.did)
        kind, change = await receive(2)
        assert kind == "item" and change.acl and change.room_id == g.rid
        assert (await receive(0.05))[1] is None
    before = len(g.pool.calls)
    with pytest.raises(ConflictError) as conflict:
        await g.chat.rooms.create_room(g.uid, "dup", initial_agent_sessions=g.initial)
    assert conflict.value.code == m.ERR_SESSION_ALREADY_IN_ROOM and len(g.pool.calls) == before
    for error in [
        MeshCallError("method_not_found", "legacy"),
        MeshCallError("permission_denied", "legacy", details={"reason": "mcp_forbidden"}),
    ]:

        def missing(*args, exc=error):
            raise exc

        g.pool.rpc_handlers[g.did] = missing
        with pytest.raises(ValidationError) as old:
            await g.chat.rooms.add_agent_participant(g.uid, g.rid, g.did, "new")
        assert old.value.code == m.ERR_CONNECTOR_UPGRADE_REQUIRED and "Connector" in str(old.value)
