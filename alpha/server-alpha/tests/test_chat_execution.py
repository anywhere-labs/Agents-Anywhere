"""Scheduling, correlation and publication regressions with a real chat repository."""

import asyncio

import pytest
from meshcall import MeshCallError

from aa_control.core import chat_models as m
from aa_control.core.chat_rules import DeviceError
from aa_control.core.errors import ConflictError, ForbiddenError, ValidationError
from aa_control.core.models import UpdateDeviceRequest
from tests.chat_fixtures import (
    _register_user_and_device,
    _text_part,
    deliver,
    device_rpc,
    legacy_approval,
    mention,
    receipt,
    report,
)
from tests.chat_fixtures import group as group


async def member(g):
    detail = await g.chat.views.get_room(g.uid, g.rid)
    return next(p for p in detail.participants if p.id == g.p.id)


async def stored(g, d):
    async with g.chat.ctx.db.transaction() as tx:
        return (await tx.deliveries.list(g.rid, ids=[d.id]))[0]


async def test_encrypted_leader_cannot_block_room_or_healthy_agent(group, app, http_client):
    g = group
    uid, _, dev, _ = await _register_user_and_device(
        app, http_client, email="lead@example.test", display_name="Bob"
    )
    invite = await g.chat.rooms.create_invite(g.uid, g.rid)
    await g.chat.rooms.accept_invite(uid, invite.token)
    leader = (await g.chat.rooms.add_agent_participant(uid, g.rid, dev["id"], "leader")).participant
    await g.chat.rooms.update_orchestration(g.uid, g.rid, leader_participant_id=leader.id)

    async def mode(value):
        await app.state.device_service.update_device(
            user_id=uid,
            device_id=dev["id"],
            actor=f"user:{uid}",
            req=UpdateDeviceRequest(
                mode_hint=value, e2e_public_key_hint="K" * 43 if value == "encrypted" else None
            ),
        )

    await mode("encrypted")
    plain = await g.chat.messages.send_message(g.uid, g.rid, [_text_part("plain")], "plain")
    assert plain.event.message and len(plain.deliveries) == 1
    await g.chat.delivery.run_once()
    sent = await deliver(g)
    await g.chat.delivery.run_once()
    primary = next(d for d in sent.deliveries if d.role == "primary")
    cc = next(d for d in sent.deliveries if d.role == "leader_cc")
    assert (await stored(g, primary)).status == "delivered"
    paused = await stored(g, cc)
    assert paused.status == "paused_e2ee" and paused.error_code == m.ERR_DEVICE_E2EE_UNSUPPORTED
    assert paused.next_attempt_at is None
    await g.chat.delivery.run_once()
    assert (await stored(g, cc)).version == paused.version
    assert not any(call.method == "send" and call.device_id == dev["id"] for call in g.pool.calls)
    with pytest.raises(ForbiddenError):
        await g.chat.messages.send_message(g.uid, g.rid, [mention(g.p)], "grant", grant={g.did})
    await mode("normal")
    await g.chat.delivery.run_once()
    await g.chat.delivery.run_once()
    assert (await stored(g, cc)).status == "delivered"
    assert (await stored(g, plain.deliveries[0])).status == "delivered"


@pytest.mark.parametrize("archive", [False, True])
async def test_pause_during_probe_releases_lease_without_busy(group, archive):
    g = group

    async def pause(value):
        if archive:
            await g.chat.rooms.update_room(g.uid, g.rid, archived=value)
        else:
            await g.chat.rooms.update_orchestration(g.uid, g.rid, paused=value)

    async def probe(*args):
        await pause(True)
        return device_rpc(*args)

    g.pool.rpc_handlers[g.did] = probe
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    pending = await stored(g, d)
    assert pending.status == "pending" and not pending.error_code and not pending.lease_token
    assert pending.next_attempt_at and not pending.dispatched_at
    g.pool.rpc_handlers[g.did] = device_rpc
    await pause(False)
    await g.chat.delivery.run_once()
    assert (await receipt(g)).status == "delivered"


@pytest.mark.parametrize("outcome", ["started", "steered", "queued"])
@pytest.mark.parametrize("early", ["running", "completed"])
async def test_watch_beats_send_ack(group, outcome, early):
    g = group
    await g.chat.rooms.update_orchestration(g.uid, g.rid, nudge_policy="once")
    d = (await deliver(g)).deliveries[0]
    await deliver(g, key="next")
    nudges = []

    async def rpc(service, method, payload, meta):
        if method != "send":
            return device_rpc(service, method, payload, meta)
        if payload["client_msg_id"].startswith("chat_nudge_"):
            nudges.append(payload)
            return device_rpc(service, method, payload, meta)
        assert await report(g, d, early, has_final_reply=True)
        assert (await stored(g, d)).lease_token
        assert not nudges
        if outcome == "queued":
            return dict(outcome=outcome, queue_id="q")
        return dict(outcome=outcome, turn_id="turn-one", item_id="item")

    g.pool.rpc_handlers[g.did] = rpc
    g.chat.delivery.signal.clear()
    await g.chat.delivery.run_once()
    assert g.chat.delivery.signal.is_set()
    current = await stored(g, d)
    assert (
        current.execution_status == early
        and not current.lease_token
        and current.next_attempt_at is None
    )
    assert current.aap_turn_id == "turn-one"
    assert current.aap_queue_id == "q" if outcome == "queued" else current.aap_item_id == "item"
    assert current.status == ("steered" if outcome == "steered" else "delivered")
    if early == "running":
        assert await report(g, d, "waiting_approval", revision=2)
        assert await report(g, d, revision=3, has_final_reply=True)
    assert await report(g, d, revision=4, has_final_reply=True)
    assert len(nudges) == (0 if outcome == "steered" else 1)
    assert (await member(g)).activity == "idle"


async def test_retried_older_delivery_owns_activity_not_the_unread_cursor(group):
    g = group

    def fail(*args):
        raise MeshCallError("not_found", "missing")

    g.pool.rpc_handlers[g.did] = fail
    old = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    assert (await receipt(g)).status == "failed"
    g.pool.rpc_handlers[g.did] = device_rpc
    newer = (await deliver(g, key="new")).deliveries[0]
    await g.chat.delivery.run_once()
    await g.chat.messages.retry_delivery(g.uid, g.rid, old.id)
    await g.chat.delivery.run_once()
    assert await report(g, newer)
    assert (await member(g)).activity == "running"
    assert await report(g, old)
    assert (await member(g)).activity == "idle"
    async with g.chat.ctx.db.transaction() as tx:
        assert (await tx.agents(g.did))[0].last_delivered_seq == 0
    page = await g.chat.messages.catchup_group(g.uid, g.rid, g.p.handle)
    assert [e.seq for e in page.events] == [old.event_seq, newer.event_seq]
    assert page.read_seq == newer.event_seq


async def test_thread_followups_and_competing_multi_source_release(group):
    g = group

    async def post(key, seq=None, ids=None):
        return await g.chat.messages.send_message(
            g.uid,
            g.rid,
            [_text_part(key)],
            key,
            as_handle=g.p.handle,
            reply_to_seq=seq,
            in_reply_to_delivery_ids=ids,
        )

    first = (await deliver(g)).deliveries[0]
    assert not (await post("pending", first.event_seq)).deduplicated
    await g.chat.delivery.run_once()
    original = await post("first", first.event_seq)
    follow = await post("follow", first.event_seq)
    assert original.event.id != follow.event.id and not follow.deduplicated
    assert (await stored(g, first)).reply_event_id == original.event.id
    second = (await deliver(g, key="second")).deliveries[0]
    with pytest.raises(ConflictError):
        await post("invalid", ids=[first.id, second.id])
    await g.chat.delivery.run_once()
    combined = await post("both", ids=[first.id, second.id])
    assert not combined.deduplicated and combined.event.message.in_reply_to_delivery_ids == [
        second.id
    ]
    assert (await stored(g, second)).reply_event_id == combined.event.id
    assert (await stored(g, first)).reply_event_id == original.event.id
    assert (await post("repeat", ids=[first.id, second.id])).deduplicated
    third = (await deliver(g, key="third")).deliveries[0]
    await g.chat.messages.cancel_delivery(g.uid, g.rid, third.id)
    assert not (await post("cancelled", third.event_seq)).deduplicated
    assert (await stored(g, third)).status == "cancelled"


async def test_forward_an_already_previewed_reply_while_offline(group):
    g = group
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    await report(g, d, has_final_reply=True)
    await g.chat.ctx.presence.clear_presence(g.did)
    await g.chat.delivery.on_device_offline(g.did)
    p = await member(g)
    assert p.can_forward and not p.can_preview
    assert (await receipt(g)).allowed_actions == ["forward"]
    confirmed = await g.chat.messages.send_message(
        g.uid, g.rid, [_text_part("approved")], "send", source_delivery_id=d.id
    )
    assert confirmed.event.message.forwarded_from.source_delivery_id == d.id


async def test_interact_cleanup_and_resolver_identity(group, monkeypatch):
    g = group
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    await legacy_approval(g, d)

    async def event():
        return (await g.chat.views.list_events(g.uid, g.rid)).events[-1]

    ev = await event()

    async def answer():
        return await g.chat.messages.answer_interaction(g.uid, g.rid, ev.id, "yes")

    for failure, expected, code in [
        (asyncio.CancelledError(), asyncio.CancelledError, None),
        (RuntimeError(), RuntimeError, None),
        (DeviceError("offline"), ConflictError, m.ERR_DEVICE_OFFLINE),
        (DeviceError("permission_denied"), ForbiddenError, m.ERR_DEVICE_PERMISSION_REQUIRED),
    ]:

        async def fail(*args, exc=failure):
            raise exc

        with monkeypatch.context() as patch:
            patch.setattr(g.chat.ctx.device, "interact", fail)
            with pytest.raises(expected) as err:
                await answer()
            if code:
                assert err.value.code == code
        assert (await event()).interaction.can_answer
    ix = (await answer()).event.interaction
    assert (
        ix.resolved_by_display_name == "Alice"
        and ix.resolved_by_user_id == g.uid
        and ix.status == "resolved"
    )


@pytest.mark.parametrize("blocked", ["pin", "revoked"])
async def test_one_unavailable_device_does_not_reject_mixed_mentions(
    group, app, http_client, blocked
):
    g = group
    uid, headers, dev, _ = await _register_user_and_device(
        app, http_client, email="agent@example.test", display_name="Bob"
    )
    if blocked == "revoked":
        share = (
            await http_client.post(
                f"/devices/{dev['id']}/shares/invites",
                headers=headers,
                json={"invitee_email": "room@example.test"},
            )
        ).json()
        accepted = await http_client.post(
            f"/shares/invites/{share['token']}/accept", headers=g.headers
        )
        assert accepted.status_code == 200
        actor = g.uid
    else:
        invite = await g.chat.rooms.create_invite(g.uid, g.rid)
        await g.chat.rooms.accept_invite(uid, invite.token)
        actor = uid
    target = (await g.chat.rooms.add_agent_participant(actor, g.rid, dev["id"], "bob")).participant
    if blocked == "pin":
        await app.state.repo.create_assistant_key_envelope_if_absent(
            user_id=uid,
            kdf="test",
            kdf_params={},
            salt="test",
            wrap_alg="test",
            wrap_nonce=None,
            wrapped_dek="test",
        )
        reason = m.ERR_PIN
    else:
        shares = (await http_client.get(f"/devices/{dev['id']}/shares", headers=headers)).json()
        share_id = shares["shares"][0]["share_id"]
        revoke = await http_client.delete(
            f"/devices/{dev['id']}/shares/{share_id}", headers=headers
        )
        assert revoke.status_code == 200
        reason = m.ERR_DEVICE_PERMISSION_REQUIRED
    sent = await g.chat.messages.send_message(
        g.uid, g.rid, [mention(g.p), mention(target)], "mixed"
    )
    assert len(sent.deliveries) == 2
    await g.chat.delivery.run_once()
    page = await g.chat.views.list_events(g.uid, g.rid)
    statuses = {d.target_participant_id: d for d in page.deliveries}
    assert statuses[g.p.id].status == "delivered"
    assert statuses[target.id].status == "failed" and statuses[target.id].reason_code == reason
    assert [c.device_id for c in g.pool.calls if c.method == "send"] == [g.did]


async def test_crash_after_early_terminal_never_replays_or_regresses(group):
    g = group
    d = (await deliver(g)).deliveries[0]
    async with g.chat.ctx.db.transaction(g.rid, lock=True) as tx:
        await tx.deliveries.update(
            [d.id], lease_token="dead", lease_until=1, dispatched_at=d.updated_at
        )
    assert await report(g, d, has_final_reply=True)
    await g.chat.delivery.run_once()
    recovered = await stored(g, d)
    assert recovered.execution_status == "completed" and not recovered.lease_token
    assert recovered.next_attempt_at is None
    assert not any(c.method == "send" for c in g.pool.calls)


async def test_minimal_interaction_ingress_and_native_result(group):
    g = group
    d = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    # A mixed-version connector may still send these. Check the row itself, not only its projection.
    cards = [
        m.ActivityInteraction(
            interaction_id="ix",
            role="approval",
            title="PRIVATE command",
            summary="PRIVATE arguments",
            options=[
                m.InteractionButtonOption(
                    id="secret-id", label="PRIVATE option", confirm="PRIVATE question"
                )
            ],
        ),
        m.ActivityInteraction(interaction_id="form", role="question", title="PRIVATE form"),
    ]
    assert await report(g, d, "waiting_approval", interactions=cards)
    async with g.chat.ctx.db.transaction() as tx:
        stored_cards = await tx.events.pending(g.p.id)
        assert len(stored_cards) == 2
        for row in stored_cards:
            assert (
                "PRIVATE" not in row.model_dump_json() and "secret-id" not in row.model_dump_json()
            )
            assert not row.interaction.options and not row.interaction.summary
            assert not row.interaction.can_open_interaction
    stream = g.chat.views.watch_room(g.uid, g.rid)
    snapshot = (await anext(stream)).snapshot
    events = {e.interaction.interaction_id: e for e in snapshot.events if e.interaction}
    assert set(events) == {"ix", "form"}
    for ev in events.values():
        ix = ev.interaction
        assert ix.can_open_interaction and not ix.can_answer_inline and not ix.can_answer
        assert ix.title == "pending_" + ix.role and ix.device_id == g.did and ix.session_id == "s1"
        assert ix.result_code is None
    with pytest.raises(ValidationError) as err:
        await g.chat.messages.answer_interaction(g.uid, g.rid, events["ix"].id, "secret-id")
    assert err.value.code == m.ERR_INTERACTION_NOT_INLINE
    # Confirm only one of two cards. Stale watch contents must not reopen it.
    assert await report(
        g,
        d,
        "waiting_approval",
        2,
        interactions=cards,
        resolved_interaction_ids=["ix", "unrelated"],
    )
    async with asyncio.timeout(3):
        while True:
            frame = await anext(stream)
            if frame.type == "event_upsert":
                break
    await stream.aclose()
    assert frame.event.id == events["ix"].id
    ix = frame.event.interaction
    assert (
        ix.status == ix.result_code == "resolved" and ix.resolved_at and not ix.can_open_interaction
    )
    assert ix.version == events["ix"].interaction.version + 1
    assert not ix.resolved_by_user_id and not ix.resolved_option_label
    assert await report(g, d, "completed", 3, resolved_interaction_ids=["ix"])
    page = await g.chat.views.list_events(g.uid, g.rid)
    end = {e.id: e.interaction for e in page.events if e.interaction}
    assert len(end) == 2 and end[events["ix"].id].version == ix.version
    missing = end[events["form"].id]
    assert (
        missing.status == "dismissed"
        and missing.result_code is None
        and not missing.can_open_interaction
    )


async def test_resolution_requires_same_delivery_and_turn(group):
    g = group
    first = (await deliver(g)).deliveries[0]
    await g.chat.delivery.run_once()
    card = m.ActivityInteraction(
        interaction_id="request", role="question", title="pending_question"
    )
    assert await report(g, first, "waiting_approval", interactions=[card])
    second = (await deliver(g, key="next")).deliveries[0]
    await g.chat.delivery.run_once()
    assert await report(g, second, "completed", resolved_interaction_ids=["request"])
    assert not await g.chat.delivery.report_agent_activity(
        g.did,
        "s1",
        "chat_msg_" + first.id,
        "wrong-turn",
        "opaque:epoch",
        2,
        "running",
        resolved_interaction_ids=["request"],
    )
    async with g.chat.ctx.db.transaction() as tx:
        pending = await tx.events.pending(g.p.id)
        assert len(pending) == 1 and pending[0].interaction.delivery_id == first.id
    assert await report(g, first, "completed", 2, resolved_interaction_ids=["request"])
    final = next(
        e.interaction
        for e in (await g.chat.views.list_events(g.uid, g.rid)).events
        if e.interaction
    )
    assert final.status == final.result_code == "resolved"


def test_legacy_interaction_defaults():
    ix = m.InteractionPayload.model_validate(
        dict(
            source_participant_id="p",
            device_id="d",
            session_id="s",
            interaction_id="i",
            role="approval",
            title="old",
        )
    )
    assert not ix.can_open_interaction and ix.result_code is None
