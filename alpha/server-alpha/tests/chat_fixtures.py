from types import SimpleNamespace
from typing import Any

import pytest

from aa_control.core.chat_models import (
    AgentSessionRef,
    InteractionButtonOption,
    InteractionPayload,
    MentionPartPayload,
    MessagePart,
    TextPartPayload,
)
from aa_control.core.models import PresenceReport
from aa_control.core.utc import utc_now_iso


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
                orches_cli_installed=True,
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


def mention(p, **data):
    return MessagePart(type="mention", mention=MentionPartPayload(participant_id=p.id, **data))


@pytest.fixture
async def group(app, http_client):
    uid, headers, device, _ = await _register_user_and_device(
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
        headers=headers,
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


async def legacy_approval(g, d):
    # Existing clients can still finish cards issued before minimal reporting.
    ix = InteractionPayload(
        source_participant_id=g.p.id,
        device_id=g.did,
        session_id="s1",
        interaction_id="ix",
        delivery_id=d.id,
        role="approval",
        title="legacy /secret/path",
        summary="legacy details",
        can_answer_inline=True,
        options=[InteractionButtonOption(id="yes", label="Allow", tone="accent")],
    )
    async with g.chat.ctx.db.transaction(g.rid, lock=True) as tx:
        await tx.events.append(g.rid, "interaction", ix)
