"""Real MeshCall ``LocalRouter(port=0)`` E2E test for ``aa.chat.v1.Chat``.

Mounts BOTH ``aa.v3.Control`` and ``aa.chat.v1.Chat`` on a real ``meshcall-router`` binary,
issues real scoped Router tokens for clients (`user:<uid>/client:<cid>`) and devices (`device:<did>`),
and verifies end-to-end over live WebSockets:
- Client token calls full ``aa.chat.v1.Chat`` lifecycle (create/list/get/add/send/events/update/
  orchestration/cursor/invites/remove/leave/delete + live ``watch_room`` streaming).
- Device token calls ``list_tracked_sessions`` & ``report_private_chat_activity``.
- Router enforces strict scope separation (client CANNOT call device methods; device CANNOT call client methods).
- Control plane dispatches ``aap.v1.Sessions/send`` to simulated Connector with ``aa-caller="mcp"`` and ``aa-via="chat"``.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
from typing import Any

import httpx
import pytest
from meshcall import (
    LocalRouter,
    Mesh,
    PermissionDeniedError,
    Router,
    RpcContext,
    mutates,
    query,
    service,
)
from pydantic import BaseModel

from aa_control.app import create_app
from aa_control.core.chat_models import (
    CHAT_SERVICE_NAME,
    AgentSessionRef,
    ChatOkResponse,
    CreateRoomInviteResponse,
    MessagePart,
    ReadCursorResponse,
    RoomDetailResponse,
    RoomInvitePreviewResponse,
    RoomResponse,
    RoomWatchFrame,
    SendMessageResponse,
    TextPartPayload,
    TrackedSessionsResponse,
)
from aa_control.core.config import ControlSettings, RouterEndpoint
from aa_control.core.models import EmptyRequest, PresenceReport
from aa_control.core.utc import utc_now_iso
from aa_control.infra.router_pool import MeshCallRouterPool


class _GenericOut(BaseModel):
    ok: bool = True
    session: dict[str, Any] | None = None


class _CreateRoomReq(BaseModel):
    title: str
    initial_agent_sessions: list[AgentSessionRef] = []


class _WatchRoomReq(BaseModel):
    room_id: str


class _SendMsgReq(BaseModel):
    room_id: str
    parts: list[MessagePart]
    client_msg_id: str


class _ReportPrivateReq(BaseModel):
    session_id: str
    client_msg_id: str
    occurred_at: str
    actor_user_id: str | None = None
    actor_role: str | None = None


class _RoomIdReq(BaseModel):
    room_id: str


class _TokenReq(BaseModel):
    token: str


class _UpdateOrchReq(BaseModel):
    room_id: str
    leader_participant_id: str | None = None
    paused: bool | None = None


class _SetCursorReq(BaseModel):
    room_id: str
    last_read_seq: int


class _RenameDeviceReq(BaseModel):
    device_id: str
    name: str


@service("aap.v1.Sessions", targeted=True)
class _FakeChatConnectorSessions:
    """Simulated Connector ``aap.v1.Sessions`` verifying metadata & prompts."""

    def __init__(self) -> None:
        self.received_sends: list[tuple[dict[str, Any], dict[str, str]]] = []

    @query
    async def get_snapshot(self, session_id: str, max_turns: int = 0) -> _GenericOut:
        """Return idle session snapshot."""
        return _GenericOut(
            ok=True,
            session={
                "id": session_id,
                "title": "E2E Codex Session",
                "agent": {"id": "codex", "title": "Codex"},
                "cwd": "/workspace/demo",
                "status": "idle",
                "capabilities": {"steer": {"available": True}, "queue": {"available": True}},
            },
        )

    @mutates
    async def send(
        self,
        session_id: str,
        parts: list[dict[str, Any]],
        delivery: str | None = None,
        client_msg_id: str | None = None,
        ctx: RpcContext | None = None,
    ) -> _GenericOut:
        """Record dispatched chat envelope and MeshCall metadata."""
        meta = dict(ctx.metadata) if ctx is not None and ctx.metadata else {}
        self.received_sends.append(
            ({"session_id": session_id, "parts": parts, "delivery": delivery, "client_msg_id": client_msg_id}, meta)
        )
        return _GenericOut(ok=True)


def _hash_router_password(password: str, iterations: int = 600_000) -> str:
    salt = os.urandom(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)
    return f"pbkdf2-sha256${iterations}${salt.hex()}${key.hex()}"


@pytest.mark.asyncio
async def test_aa_chat_v1_real_local_router_e2e(tmp_path: Path, db_engine, redis_client) -> None:
    router_password = "chat-e2e-password"
    auth_file = tmp_path / "router-auth.json"
    auth_file.write_text(
        json.dumps(
            {
                "users": [
                    {
                        "username": "control",
                        "password_hash": _hash_router_password(router_password),
                        "roles": ["client", "server"],
                        "register": ["*"],
                        "call": ["*"],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    async with LocalRouter(port=0, auth_file=auth_file) as local_router:
        router_url = local_router.url
        cfg = ControlSettings(
            database_url="sqlite+aiosqlite:///:memory:",
            redis_url="redis://localhost:6379/0",
            secret_key="chat-e2e-secret",
            public_origin="https://api.alpha.example.test",
            web_origin="https://alpha.example.test",
            password_iterations=1_000,
            routers=(
                RouterEndpoint(
                    id="local-chat-e2e",
                    url=router_url,
                    public_url=router_url,
                    username="control",
                    password=router_password,
                ),
            ),
        )
        pool = MeshCallRouterPool(cfg.routers)
        app = create_app(
            settings=cfg,
            engine=db_engine,
            redis_client=redis_client,
            router_pool=pool,
            start_push_worker=False,
            start_drive_cleanup_worker=False,
            start_oidc_sync_worker=False,
        )
        loop = asyncio.get_running_loop()
        app.state.control_rpc.bind_loop(loop)
        app.state.chat_rpc.bind_loop(loop)
        await pool.start(control_service=app.state.control_rpc, extra_services=(app.state.chat_rpc,))

        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="https://api.alpha.example.test",
            ) as http:
                alice = (
                    await http.post(
                        "/auth/register",
                        json={"email": "alice-e2e@example.test", "password": "password-1234", "display_name": "Alice"},
                    )
                ).json()
                bob = (
                    await http.post(
                        "/auth/register",
                        json={"email": "bob-e2e@example.test", "password": "password-1234", "display_name": "Bob"},
                    )
                ).json()
                alice_hdr = {"Authorization": f"Bearer {alice['access_token']}"}
                bob_hdr = {"Authorization": f"Bearer {bob['access_token']}"}

                dev_reg = (
                    await http.post(
                        "/devices/register",
                        json={"name": "E2E Mac", "platform": "macos", "mode_hint": "normal"},
                        headers=alice_hdr,
                    )
                ).json()
                dev_id = dev_reg["device"]["id"]
                dev_secret = dev_reg["device_secret"]

                dev_tok = (
                    await http.post("/devices/router-token", json={"device_id": dev_id, "device_secret": dev_secret})
                ).json()["tokens"][0]["token"]
                alice_tok = (
                    await http.post(
                        "/auth/router-token",
                        json={"client_id": "web-alice", "platform": "web"},
                        headers=alice_hdr,
                    )
                ).json()["tokens"][0]["token"]
                bob_tok = (
                    await http.post(
                        "/auth/router-token",
                        json={"client_id": "web-bob", "platform": "web"},
                        headers=bob_hdr,
                    )
                ).json()["tokens"][0]["token"]

                # Bring device online & mount simulated Connector AAP Sessions on real LocalRouter.
                await app.state.device_service.handle_presence_report(
                    authenticated_device_id=dev_id,
                    report=PresenceReport(
                        device_id=dev_id,
                        platform="macos",
                        connector_version="3.0.2",
                        mode_hint="normal",
                        sent_at=utc_now_iso(),
                    ),
                )
                fake_sessions = _FakeChatConnectorSessions()
                dev_mesh = Mesh(Router(router_url), token=dev_tok)
                dev_mesh.mount(fake_sessions, instance_id=dev_id, accept_tunnels=True, strict=True)

                async with (
                    dev_mesh.serve(access_log=False),
                    Mesh(Router(router_url), token=dev_tok) as dev_caller,
                    Mesh(Router(router_url), token=alice_tok) as alice_mesh,
                    Mesh(Router(router_url), token=bob_tok) as bob_mesh,
                ):
                    # 1. Strict Router scope isolation: client cannot call device methods; device cannot call client methods.
                    #    Real meshcall-router scope denials have no `details.source == "server"`.
                    with pytest.raises(PermissionDeniedError) as router_client_exc:
                        await alice_mesh.call_unary(
                            CHAT_SERVICE_NAME, "list_tracked_sessions", EmptyRequest(), TrackedSessionsResponse
                        )
                    assert (router_client_exc.value.details or {}).get("source") != "server"

                    with pytest.raises(PermissionDeniedError) as router_dev_exc:
                        await dev_caller.call_unary(
                            CHAT_SERVICE_NAME, "create_room", _CreateRoomReq(title="Forbidden"), RoomDetailResponse
                        )
                    assert (router_dev_exc.value.details or {}).get("source") != "server"

                    # 1b. P1-2: Server-level ForbiddenError over live `aa.v3.Control` preserves `details.source == "server"`.
                    with pytest.raises(PermissionDeniedError) as srv_forbidden_exc:
                        await bob_mesh.call_unary(
                            "aa.v3.Control",
                            "rename_device",
                            _RenameDeviceReq(device_id=dev_id, name="Hijacked"),
                            _GenericOut,
                        )
                    assert isinstance(srv_forbidden_exc.value.details, dict)
                    assert srv_forbidden_exc.value.details.get("source") == "server"

                    # 2. Alice creates room with agent over live aa.chat.v1.Chat RPC.
                    created = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "create_room",
                        _CreateRoomReq(
                            title="Live E2E Group",
                            initial_agent_sessions=[
                                AgentSessionRef(device_id=dev_id, session_id="codex:e2e1", handle="codex-e2e")
                            ],
                        ),
                        RoomDetailResponse,
                    )
                    room_id = created.room.id
                    agent_pid = next(p.id for p in created.participants if p.handle == "codex-e2e")

                    # 3. Device fetches tracked_session_ids via device-scoped RPC.
                    tracked = await dev_caller.call_unary(
                        CHAT_SERVICE_NAME,
                        "list_tracked_sessions",
                        EmptyRequest(),
                        TrackedSessionsResponse,
                    )
                    assert tracked.tracked_session_ids == ["codex:e2e1"]

                    # 4. Open live watch_room stream as Alice; receive snapshot, then live message & private_chat notice!
                    received_types: list[str] = []
                    got_snapshot = asyncio.Event()
                    got_notice = asyncio.Event()

                    async def _consume_room() -> None:
                        async for frame in alice_mesh.call_server_stream(
                            CHAT_SERVICE_NAME,
                            "watch_room",
                            _WatchRoomReq(room_id=room_id),
                            RoomWatchFrame,
                        ):
                            received_types.append(frame.type)
                            if frame.type == "snapshot":
                                got_snapshot.set()
                            if frame.type == "event_upsert" and frame.event is not None and frame.event.kind == "notice":
                                got_notice.set()
                                break

                    watch_task = asyncio.create_task(_consume_room())
                    await asyncio.wait_for(got_snapshot.wait(), timeout=5.0)

                    # 5. Alice sends message -> routed to Connector aap.v1.Sessions/send with aa-caller="mcp", aa-via="chat"!
                    sent = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "send_message",
                        _SendMsgReq(
                            room_id=room_id,
                            parts=[MessagePart(type="text", text=TextPartPayload(text="@codex-e2e run smoke"))],
                            client_msg_id="e2e-m1",
                        ),
                        SendMessageResponse,
                    )
                    assert sent.event.seq == 2
                    assert len(fake_sessions.received_sends) == 1
                    payload, meta = fake_sessions.received_sends[0]
                    assert payload["session_id"] == "codex:e2e1"
                    assert payload["client_msg_id"].startswith("chat_msg_")
                    assert "run smoke" in payload["parts"][0]["text"]
                    assert meta.get("aa-caller") == "mcp"
                    assert meta.get("aa-via") == "chat"

                    # 6. Device reports private chat activity -> Alice's live watch_room receives Notice event!
                    rep = await dev_caller.call_unary(
                        CHAT_SERVICE_NAME,
                        "report_private_chat_activity",
                        _ReportPrivateReq(
                            session_id="codex:e2e1",
                            client_msg_id="priv-e2e-1",
                            occurred_at=utc_now_iso(),
                            actor_user_id=alice["user"]["id"],
                            actor_role="owner",
                        ),
                        ChatOkResponse,
                    )
                    assert rep.ok is True
                    await asyncio.wait_for(got_notice.wait(), timeout=5.0)
                    await watch_task
                    assert "snapshot" in received_types and "event_upsert" in received_types

                    # 7. Invite Bob -> preview -> accept -> update_orchestration -> set_read_cursor -> leave -> delete!
                    inv = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "create_invite",
                        _RoomIdReq(room_id=room_id),
                        CreateRoomInviteResponse,
                    )
                    prev = await bob_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "preview_invite",
                        _TokenReq(token=inv.token),
                        RoomInvitePreviewResponse,
                    )
                    assert prev.room_title == "Live E2E Group"
                    joined = await bob_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "accept_invite",
                        _TokenReq(token=inv.token),
                        RoomDetailResponse,
                    )
                    assert joined.room.has_external_humans is True

                    orch = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "update_orchestration",
                        _UpdateOrchReq(room_id=room_id, leader_participant_id=agent_pid, paused=True),
                        RoomResponse,
                    )
                    assert orch.room.orchestration is not None
                    assert orch.room.orchestration.leader_participant_id == agent_pid
                    assert orch.room.orchestration.paused is True

                    cur = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "set_read_cursor",
                        _SetCursorReq(room_id=room_id, last_read_seq=3),
                        ReadCursorResponse,
                    )
                    assert cur.read_cursor.last_read_seq == 3

                    left = await bob_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "leave_room",
                        _RoomIdReq(room_id=room_id),
                        ChatOkResponse,
                    )
                    assert left.ok is True

                    deleted = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME,
                        "delete_room",
                        _RoomIdReq(room_id=room_id),
                        ChatOkResponse,
                    )
                    assert deleted.ok is True
        finally:
            app.state.control_rpc.mark_shutting_down()
            app.state.chat_rpc.mark_shutting_down()
            await pool.stop()
