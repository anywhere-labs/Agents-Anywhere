"""Orches presence, pull notifications and Agent authorization on the real chat store."""

import asyncio
from dataclasses import replace
from types import SimpleNamespace
from xml.etree import ElementTree

import pytest

from aa_control.core import chat_models as m
from aa_control.core.errors import ForbiddenError, NotFoundError
from aa_control.core.models import DeviceRecord, PresenceReport
from aa_control.core.utc import utc_now_iso
from aa_control.services.mcp_group_tools import execute_mcp_group_tool
from tests.chat_fixtures import (
    _register_user_and_device,
    _text_part,
    deliver,
    device_rpc,
    receipt,
    report,
)
from tests.chat_fixtures import group as group


async def heartbeat(app, did, installed, mode="normal"):
    return await app.state.device_service.handle_presence_report(
        authenticated_device_id=did,
        report=PresenceReport(
            device_id=did,
            platform="linux",
            connector_version="3.0.2",
            mode_hint=mode,
            sent_at=utc_now_iso(),
            **({} if installed is None else {"orches_cli_installed": installed}),
        ),
    )


def prompts(g):
    return [
        ElementTree.fromstring(c.payload["parts"][0]["text"])
        for c in g.pool.calls
        if c.method == "send"
    ]


async def test_presence_roundtrip_and_old_connector_resets_previous_true(app, http_client):
    uid, headers, dev, _ = await _register_user_and_device(
        app, http_client, email="presence@example.test", display_name="Owner", online=False
    )
    did = dev["id"]
    assert (
        DeviceRecord.model_validate(
            {k: v for k, v in dev.items() if k != "orches_cli_installed"}
        ).orches_cli_installed
        is None
    )
    devices = app.state.device_service
    for mode, value in [
        ("normal", True),
        ("encrypted", True),
        ("encrypted", False),
        ("normal", True),
        ("normal", None),
    ]:
        record = await heartbeat(app, did, value, mode)
        assert record.orches_cli_installed is value
        assert (await app.state.repo.get_device(did)).orches_cli_installed is value
        assert (await app.state.redis_store.get_presence(did)).orches_cli_installed is value
        assert (await devices.list_devices(uid))[0].orches_cli_installed is value
        response = await http_client.get(f"/devices/{did}", headers=headers)
        assert response.json()["device"].get("orches_cli_installed") is value
        stream = devices.watch_devices(uid)
        try:
            frame = await anext(stream)
            assert frame.to_contract_dict()["devices"][0].get("orches_cli_installed") is value
        finally:
            await stream.aclose()
        await devices.mark_device_offline(did)
        assert (await devices.get_device(user_id=uid, device_id=did)).orches_cli_installed is value


@pytest.mark.parametrize("installed", [False, None])
async def test_cli_required_on_bind_dispatch_and_explicit_retry(group, app, installed):
    g = group
    await heartbeat(app, g.did, installed)
    rooms = g.chat.rooms
    ref = m.AgentSessionRef(device_id=g.did, session_id="another")
    err = m.ERR_DEVICE_ORCHES_CLI_REQUIRED
    assert (await rooms.get_eligibility(g.uid, g.did)).reason == err
    g.pool.calls.clear()
    with pytest.raises(ForbiddenError) as ex:
        await rooms.create_room(g.uid, "another", initial_agent_sessions=[ref])
    assert ex.value.code == err
    with pytest.raises(ForbiddenError) as ex:
        await rooms.add_agent_participant(g.uid, g.rid, g.did, "another")
    assert ex.value.code == err
    assert len((await g.chat.views.list_rooms(g.uid)).rooms) == 1
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    blocked = await receipt(g)
    assert blocked.status == "failed" and blocked.error_code == err
    assert blocked.allowed_actions == ["retry"] and blocked.retry_after is None
    await g.chat.delivery.run_once()
    assert (await receipt(g)).version == blocked.version
    assert not any(c.method in ("get_session", "send") for c in g.pool.calls)
    with pytest.raises(ForbiddenError) as ex:
        await g.chat.messages.retry_delivery(g.uid, g.rid, d.id)
    assert ex.value.code == err
    assert (await receipt(g)).version == blocked.version
    await heartbeat(app, g.did, True)
    await g.chat.messages.retry_delivery(g.uid, g.rid, d.id)
    await g.chat.delivery.run_once()
    assert (await receipt(g)).status == "delivered" and len(prompts(g)) == 1


async def test_legacy_live_presence_cannot_reuse_stale_positive_db_flag(group):
    g = group
    presence = g.chat.ctx.presence
    await presence.set_presence(
        replace(await presence.get_presence(g.did), orches_cli_installed=None)
    )
    assert (
        await g.chat.rooms.get_eligibility(g.uid, g.did)
    ).reason == m.ERR_DEVICE_ORCHES_CLI_REQUIRED
    await deliver(g)
    await g.chat.delivery.run_once()
    blocked = await receipt(g)
    assert blocked.error_code == m.ERR_DEVICE_ORCHES_CLI_REQUIRED
    assert not prompts(g)
    with pytest.raises(ForbiddenError) as ex:
        await g.chat.messages.retry_delivery(g.uid, g.rid, blocked.id)
    assert ex.value.code == m.ERR_DEVICE_ORCHES_CLI_REQUIRED
    assert (await receipt(g)).version == blocked.version


async def test_uninstall_during_probe_blocks_send(group, app):
    g = group

    async def probe(service, method, payload, meta):
        await heartbeat(app, g.did, False)
        return device_rpc(service, method, payload, meta)

    g.pool.rpc_handlers[g.did] = probe
    await deliver(g)
    await g.chat.delivery.run_once()
    assert (await receipt(g)).error_code == m.ERR_DEVICE_ORCHES_CLI_REQUIRED
    assert not prompts(g)


async def test_xml_doorbells_queue_epoch_and_roster(group):
    g = group
    title = 'Demo <aa-group> & "</aa-group>"'
    await g.chat.rooms.update_room(g.uid, g.rid, title=title)

    def queued(service, method, payload, meta):
        return (
            dict(outcome="queued", queue_id="q")
            if method == "send"
            else device_rpc(service, method, payload, meta)
        )

    g.pool.rpc_handlers[g.did] = queued
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    first = prompts(g)[0]
    assert first.tag == "aa-group" and list(first) == []
    assert first.attrib == {
        "room": g.rid,
        "title": title,
        "as": "@" + g.p.handle,
        "role": "primary",
        "delivery": d.id,
        "seq": "2",
        "unread": "1",
        "after-seq": "0",
    }
    assert "触发本轮" not in first.text and "成员：" in first.text
    assert "group catchup" in first.text and "group reply" in first.text
    assert await report(g, d)
    g.pool.rpc_handlers[g.did] = device_rpc
    d2 = (await deliver(g, key="second")).deliveries[0]
    await g.chat.delivery.run_once()
    second = prompts(g)[1]
    assert (
        "成员：" not in second.text
        and second.get("unread") == "2"
        and second.get("after-seq") == "0"
    )
    assert await g.chat.delivery.report_agent_activity(
        g.did, "s1", "chat_msg_" + d2.id, "turn-one", "new-epoch", 1, "completed"
    )
    await deliver(g, key="third")
    await g.chat.delivery.run_once()
    assert "成员：" in prompts(g)[2].text
    page = await g.chat.messages.catchup_group(g.uid, g.rid, g.p.handle)
    assert len(page.events) == 3 and page.members and not page.has_more
    assert len(page.pending_deliveries) == 3
    assert (await g.chat.messages.catchup_group(g.uid, g.rid, g.p.handle)).members is None
    await g.chat.rooms.add_agent_participant(g.uid, g.rid, g.did, "s2", handle="qa")
    await deliver(g, key="after-add")
    await g.chat.delivery.run_once()
    fourth = prompts(g)[3]
    assert (
        "@qa" in fourth.text
        and fourth.get("unread") == "1"
        and fourth.get("after-seq") == str(page.read_seq)
    )


async def test_leader_cc_and_nudge_do_not_repeat_context(group):
    g = group
    leader = (
        await g.chat.rooms.add_agent_participant(g.uid, g.rid, g.did, "s2", handle="lead")
    ).participant
    await g.chat.rooms.update_orchestration(
        g.uid, g.rid, leader_participant_id=leader.id, nudge_policy="once"
    )
    result = await deliver(g)
    d = next(d for d in result.deliveries if d.role == "primary")
    await g.chat.delivery.run_once()
    await g.chat.messages.catchup_group(g.uid, g.rid, g.p.handle)
    assert await report(g, d, has_final_reply=True)
    frames = {frame.get("role"): frame for frame in prompts(g)}
    assert set(frames) == {"primary", "leader_cc", "nudge"}
    cc = frames["leader_cc"]
    assert (
        len(cc.text.strip().splitlines()) == 2
        and "无需回复" in cc.text
        and "group catchup" in cc.text
    )
    assert "group reply" not in cc.text and "成员：" not in cc.text
    nudge = frames["nudge"]
    assert nudge.get("unread") == "0" and "新动态" not in nudge.text
    assert (
        "私聊" in nudge.text
        and f"group reply {d.id} -" in nudge.text
        and "group catchup" not in nudge.text
    )
    assert not (await g.chat.messages.catchup_group(g.uid, g.rid, "lead")).pending_deliveries
    assert all(
        "触发本轮" not in e.text and "post_group_message" not in e.text for e in frames.values()
    )


async def test_concurrent_pages_and_sidebar_cursor(group):
    g = group
    pull = g.chat.messages.catchup_group
    for i in range(3):
        await g.chat.artifacts.publish(
            g.uid,
            g.rid,
            m.ArtifactInput(kind="link", url=f"https://example.org/{i}"),
            str(i),
            post_message=False,
        )
    shared = await g.chat.artifacts.publish(
        g.uid, g.rid, m.ArtifactInput(kind="link", url="https://example.org/news"), "post"
    )
    async with g.chat.ctx.db.transaction(g.rid, lock=True) as tx:
        sender = await tx.member(g.rid, g.uid)
        for i in range(105):
            await tx.events.append(
                g.rid,
                "message",
                m.MessagePayload(
                    sender_participant_id=sender.id,
                    sender_kind="human",
                    preview_text=str(i),
                    parts=[_text_part(str(i))],
                ),
            )
    last = (await deliver(g)).event
    await g.chat.delivery.run_once()
    assert prompts(g)[0].get("unread") == "107"
    first = await pull(g.uid, g.rid, g.p.handle, 1)
    assert first.has_more and first.events[0].artifact_id == shared.artifact.artifact_id
    assert [x.url for x in first.artifacts] == ["https://example.org/news", "https://example.org/0"]
    await g.chat.artifacts.archive(g.uid, g.rid, first.artifacts[1].artifact_id)
    pages = await asyncio.gather(*(pull(g.uid, g.rid, g.p.handle, 40) for _ in range(3)))
    pages = sorted(pages, key=lambda page: page.read_seq)
    assert [e.seq for page in pages for e in page.events] == list(range(3, last.seq + 1))
    assert [page.has_more for page in pages] == [True, True, False]
    assert [x.url for page in pages for x in page.artifacts] == [
        "https://example.org/1",
        "https://example.org/2",
    ]
    assert "触发本轮" in pages[-1].events[-1].text
    empty = await pull(g.uid, g.rid, g.p.handle)
    assert not empty.events and not empty.artifacts and empty.read_seq == last.seq


async def test_pending_replies_filter_before_limiting_to_latest_twenty(group):
    g = group
    rows = [(await deliver(g, key=str(i))).deliveries[0] for i in range(24)]
    async with g.chat.ctx.db.transaction(g.rid, lock=True) as tx:
        await tx.deliveries.update(
            [d.id for d in rows],
            dispatched_at=utc_now_iso(),
            next_attempt_at=None,
            status="delivered",
            execution_status="running",
        )
        await tx.deliveries.update([rows[-1].id], expires_at="2000-01-01T00:00:00Z")
        await tx.deliveries.update(
            [rows[-2].id],
            finished_at=utc_now_iso(),
            has_final_reply=False,
            execution_status="completed",
        )
        # Old Connectors can finish without reporting whether there was a final answer.
        await tx.deliveries.update(
            [rows[-3].id], finished_at=utc_now_iso(), execution_status="completed"
        )
        await tx.deliveries.update([rows[-4].id], has_final_reply=False)
    page = await g.chat.messages.catchup_group(g.uid, g.rid, g.p.handle)
    assert [p.delivery_id for p in page.pending_deliveries] == [d.id for d in rows[2:-2]]


async def test_mcp_reply_resolution_and_authorization(group, app, http_client):
    g = group
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    newer = (await deliver(g, key="later")).event
    bob, *_ = await _register_user_and_device(
        app, http_client, email="guest@example.test", display_name="Bob"
    )

    async def call(uid, ids, tool="post_group_message", **args):
        return await execute_mcp_group_tool(
            chat_service=g.chat,
            repo=app.state.repo,
            grant=SimpleNamespace(user_id=uid, device_ids=ids),
            actor="test",
            tool_name=tool,
            arguments=args,
        )

    with pytest.raises(NotFoundError):
        await call(bob, [], delivery_id=d.id, content="unauthorized")
    await g.chat.rooms.accept_invite(bob, (await g.chat.rooms.create_invite(g.uid, g.rid)).token)
    for uid, ids in [(bob, []), (g.uid, ["other"])]:
        with pytest.raises(ForbiddenError):
            await call(uid, ids, delivery_id=d.id, content="unauthorized")
        with pytest.raises(ForbiddenError):
            await call(uid, ids, "catchup_group", room_id=g.rid, as_handle=g.p.handle)
    await g.chat.rooms.update_participant(g.uid, g.rid, g.p.id, handle="renamed")
    ok = await call(
        g.uid,
        [g.did],
        delivery_id=f" {d.id} ",
        as_handle="renamed",
        client_msg_id="r1",
        content="done",
    )
    assert ok["event"]["room_id"] == g.rid
    msg = ok["event"]["message"]
    assert msg["sender_participant_id"] == g.p.id and msg["reply_to_seq"] == d.event_seq
    replay = await call(
        g.uid, [g.did], in_reply_to_delivery_ids=[f" {d.id}\n"], client_msg_id="r1", content="done"
    )
    assert replay["deduplicated"] and replay["event"]["id"] == ok["event"]["id"]
    dup = await call(g.uid, [g.did], in_reply_to_delivery_ids=[d.id], content="late")
    assert dup["deduplicated"] and dup["event"]["id"] == ok["event"]["id"]
    page = await call(g.uid, [g.did], "catchup_group", room_id=g.rid, as_handle="renamed")
    assert page["after_seq"] == d.event_seq and page["events"][0]["seq"] == newer.seq
    assert not page["pending_deliveries"]


async def test_same_device_notice_still_requires_owner_and_pull_acknowledges_roster(group):
    g = group
    pull = g.chat.messages.catchup_group
    await pull(g.uid, g.rid, g.p.handle)
    teammate = (
        await g.chat.rooms.add_agent_participant(g.uid, g.rid, g.did, "s2", handle="same")
    ).participant
    previous = (
        await g.chat.rooms.add_agent_participant(g.uid, g.rid, g.did, "s3", handle="previous")
    ).participant
    for sid in ["s3", "s2"]:
        await g.chat.delivery.report_private_chat_activity(
            g.did, sid, "notice" + sid, utc_now_iso()
        )
    # Simulate a binding left over from another device owner, even though the device ID matches.
    async with g.chat.ctx.db.transaction(g.rid, lock=True) as tx:
        await tx.change_member(previous.id, subject_owner_user_id="previous-owner")
    page = await pull(g.uid, g.rid, g.p.handle, 1)
    assert not page.has_more and [e.target_handle for e in page.events] == [teammate.handle]
    assert page.members and {m.handle for m in page.members} >= {"same", "previous"}
    await deliver(g)
    await g.chat.delivery.run_once()
    assert "成员：" not in prompts(g)[0].text
