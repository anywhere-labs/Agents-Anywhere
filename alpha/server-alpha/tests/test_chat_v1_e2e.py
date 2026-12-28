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
import subprocess
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from meshcall import (
    LocalRouter,
    Mesh,
    MeshCallError,
    PermissionDeniedError,
    Router,
)
from pydantic import BaseModel

from aa_control.app import create_app
from aa_control.core.chat_models import (
    CHAT_SERVICE_NAME,
    AgentSessionRef,
    ArtifactChunk,
    ArtifactInput,
    ArtifactResponse,
    CatchupResponse,
    ChatOkResponse,
    CreateRoomInviteResponse,
    ListArtifactsResponse,
    MentionPartPayload,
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
from aa_control.core.chat_rules import DeviceError
from aa_control.core.config import ControlSettings, RouterEndpoint
from aa_control.core.models import EmptyRequest, OpenTunnelResponse, PresenceReport
from aa_control.core.utc import utc_now_iso
from aa_control.infra.router_pool import MeshCallRouterPool
from tests.fakes import FakeObjectStore
from tests.test_drive_share_links import _upload_file


class _GenericOut(BaseModel):
    ok: bool = True
    session: dict[str, Any] | None = None


class _CreateRoomReq(BaseModel):
    title: str
    initial_agent_sessions: list[AgentSessionRef] = []


class _WatchRoomReq(BaseModel):
    room_id: str


class _CatchupReq(BaseModel):
    room_id: str
    as_handle: str


class _SendMsgReq(BaseModel):
    room_id: str
    parts: list[MessagePart]
    client_msg_id: str


class _OpenReq(BaseModel):
    device_id: str


class _InteractReq(BaseModel):
    session_id: str
    interaction_id: str
    action_id: str
    input: str


class _InteractOut(BaseModel):
    resolved: bool


class _ReportPrivateReq(BaseModel):
    session_id: str
    client_msg_id: str
    occurred_at: str
    actor_user_id: str | None = None
    actor_role: str | None = None


class _RoomIdReq(BaseModel):
    room_id: str


class _PublishReq(_RoomIdReq):
    artifact: ArtifactInput
    client_artifact_id: str


class _ArtifactReq(_RoomIdReq):
    artifact_id: str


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


@pytest.fixture(scope="module")
def connector_build():
    root = Path(__file__).resolve().parents[3]
    connector = root / "alpha/connector-alpha"
    peer = connector / "dist/tests/chat-device-peer.js"
    node = "node"
    if not peer.exists():
        # The standalone server job has no submodule or pinned Node toolchain.
        if os.environ.get("GITHUB_ACTIONS") == "true":
            subprocess.run(
                ["git", "submodule", "update", "--init", "--depth", "1", "alpha/vendor/aap"],
                cwd=root,
                check=True,
            )
            node = subprocess.check_output(
                [
                    "npx",
                    "--yes",
                    "--package=node@24",
                    "--package=corepack@0.34.6",
                    "-c",
                    "node -p process.execPath",
                ],
                cwd=root,
                text=True,
            ).strip()
            env = {
                **os.environ,
                "PATH": str(Path(node).parent) + os.pathsep + os.environ["PATH"],
                "YARN_ENABLE_IMMUTABLE_INSTALLS": "false",
            }
            # Use the same Node version for building and running the peer (node:sqlite).
            subprocess.run(
                [
                    "npx",
                    "--yes",
                    "--package=node@24",
                    "--package=corepack@0.34.6",
                    "-c",
                    "node scripts/build-aap.mjs alpha && cd alpha/connector-alpha && corepack yarn install && corepack yarn build",
                ],
                cwd=root,
                check=True,
                env=env,
            )
        else:
            pytest.fail(
                "Build alpha/connector-alpha with corepack yarn build before the live Chat E2E test"
            )
    return node, peer


@asynccontextmanager
async def connector_peer(build, tmp_path, url, device_id, token, user_id):
    node, peer = build
    proc = await asyncio.create_subprocess_exec(
        node,
        str(peer),
        cwd=peer.parents[2],
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        proc.stdin.write(
            (
                json.dumps(
                    dict(
                        url=url, deviceId=device_id, token=token, userId=user_id, dir=str(tmp_path)
                    )
                )
                + "\n"
            ).encode()
        )
        await proc.stdin.drain()
        assert (await asyncio.wait_for(proc.stdout.readline(), 12)).strip() == b"ready"
        yield proc.stdout
    finally:
        proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except TimeoutError:
            proc.kill()
            await proc.wait()


def _hash_router_password(password: str, iterations: int = 600_000) -> str:
    salt = os.urandom(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)
    return f"pbkdf2-sha256${iterations}${salt.hex()}${key.hex()}"


@pytest.mark.asyncio
async def test_aa_chat_v1_real_local_router_e2e(
    tmp_path: Path, db_engine, redis_client, connector_build
) -> None:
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
        files = FakeObjectStore()
        app = create_app(
            object_store=files,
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
        await pool.start(
            control_service=app.state.control_rpc, extra_services=(app.state.chat_rpc,)
        )

        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="https://api.alpha.example.test",
            ) as http:
                alice = (
                    await http.post(
                        "/auth/register",
                        json={
                            "email": "alice-e2e@example.test",
                            "password": "password-1234",
                            "display_name": "Alice",
                        },
                    )
                ).json()
                bob = (
                    await http.post(
                        "/auth/register",
                        json={
                            "email": "bob-e2e@example.test",
                            "password": "password-1234",
                            "display_name": "Bob",
                        },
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
                    await http.post(
                        "/devices/router-token",
                        json={"device_id": dev_id, "device_secret": dev_secret},
                    )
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
                        orches_cli_installed=True,
                        device_id=dev_id,
                        platform="macos",
                        connector_version="3.0.2",
                        mode_hint="normal",
                        sent_at=utc_now_iso(),
                    ),
                )
                uid = alice["user"]["id"]
                async with (
                    connector_peer(
                        connector_build, tmp_path, router_url, dev_id, dev_tok, uid
                    ) as peer,
                    Mesh(Router(router_url), token=dev_tok) as dev_caller,
                    Mesh(Router(router_url), token=alice_tok) as alice_mesh,
                    Mesh(Router(router_url), token=bob_tok) as bob_mesh,
                ):
                    # 1. Strict Router scope isolation: client cannot call device methods; device cannot call client methods.
                    #    Real meshcall-router scope denials have no `details.source == "server"`.
                    with pytest.raises(PermissionDeniedError) as router_client_exc:
                        await alice_mesh.call_unary(
                            CHAT_SERVICE_NAME,
                            "list_tracked_sessions",
                            EmptyRequest(),
                            TrackedSessionsResponse,
                        )
                    assert (router_client_exc.value.details or {}).get("source") != "server"

                    with pytest.raises(PermissionDeniedError) as router_dev_exc:
                        await dev_caller.call_unary(
                            CHAT_SERVICE_NAME,
                            "create_room",
                            _CreateRoomReq(title="Forbidden"),
                            RoomDetailResponse,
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
                                AgentSessionRef(
                                    device_id=dev_id, session_id="codex:e2e1", handle="codex-e2e"
                                )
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
                            if (
                                frame.type == "event_upsert"
                                and frame.event is not None
                                and frame.event.kind == "notice"
                            ):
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
                            parts=[
                                MessagePart(
                                    type="mention",
                                    mention=MentionPartPayload(participant_id=agent_pid),
                                ),
                                MessagePart(type="text", text=TextPartPayload(text=" run smoke")),
                            ],
                            client_msg_id="e2e-m1",
                        ),
                        SendMessageResponse,
                    )
                    assert sent.event.seq == 2
                    chat = app.state.chat_service
                    await chat.delivery.run_once()
                    page = await chat.views.list_events(uid, room_id)
                    async with asyncio.timeout(5):
                        while not any(e.interaction for e in page.events):
                            await asyncio.sleep(0.02)
                            page = await chat.views.list_events(uid, room_id)
                    card = next(e for e in page.events if e.interaction)
                    assert (
                        card.interaction.can_open_interaction
                        and not card.interaction.can_answer_inline
                    )
                    assert not card.interaction.options and not card.interaction.summary
                    assert card.interaction.title == "pending_approval"
                    opened = await alice_mesh.call_unary(
                        "aa.v3.Control",
                        "open_tunnel",
                        _OpenReq(device_id=dev_id),
                        OpenTunnelResponse,
                    )
                    # The native client sends input only through the device tunnel.
                    async with Mesh(Router(opened.router_url), tunnel=opened.credential) as native:
                        answer = await native.call_unary(
                            "aap.v1.Sessions",
                            "interact",
                            _InteractReq(
                                session_id=card.interaction.session_id,
                                interaction_id=card.interaction.interaction_id,
                                action_id="yes",
                                input="PRIVATE feedback",
                            ),
                            _InteractOut,
                            instance=card.interaction.device_id,
                        )
                        assert answer.resolved
                    async with asyncio.timeout(5):
                        while not page.deliveries[0].completion:
                            await asyncio.sleep(0.02)
                            page = await chat.views.list_events(uid, room_id)
                    approval = next(e.interaction for e in page.events if e.interaction)
                    assert [e.id for e in page.events if e.interaction] == [card.id]
                    assert approval.role == "approval" and not approval.options
                    assert approval.status == approval.result_code == "resolved"
                    assert (
                        not approval.can_open_interaction
                        and approval.version > card.interaction.version
                    )
                    assert not approval.resolved_option_label
                    for secret in ("PRIVATE", "/secret/checkout", "Approve"):
                        assert secret not in page.model_dump_json()
                    assert page.deliveries[0].completion.publication == "unpublished"
                    assert page.deliveries[0].aap_epoch == "ep-77"
                    assert "PRIVATE ANSWER" not in page.model_dump_json()
                    assert page.deliveries[0].aap_turn_id == "t1", page.deliveries
                    payload = json.loads(await asyncio.wait_for(peer.readline(), 3))
                    assert payload["session_id"] == "codex:e2e1"
                    assert payload["client_msg_id"] == "chat_msg_" + sent.deliveries[0].id
                    prompt = payload["parts"][0]["text"]
                    assert "run smoke" not in prompt
                    assert f"orches-alpha group catchup {room_id} --as codex-e2e" in prompt
                    assert f"orches-alpha group reply {sent.deliveries[0].id} -" in prompt
                    pulled = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME, "catchup_group",
                        _CatchupReq(room_id=room_id, as_handle="codex-e2e"), CatchupResponse,
                    )
                    assert "run smoke" in pulled.events[0].text
                    assert pulled.pending_deliveries[0].delivery_id == sent.deliveries[0].id
                    # All production outbound methods use the real targeted service through DeviceGate.
                    adapter = chat.ctx.device
                    target = (dev_id, uid, "codex:e2e1")
                    for mode, expected in (("steer", "steered"), ("queue", "queued")):
                        ack = await adapter.send(*target, "chat_msg_" + mode, "test", mode)
                        assert ack.outcome == expected
                    await adapter.interrupt(*target)
                    await adapter.interact(*target, "approval", "yes", None)
                    with pytest.raises(DeviceError) as closed:
                        await adapter.interact(*target, "closed", "yes", "confirmed")
                    assert closed.value.code == "interaction_closed"
                    with pytest.raises(DeviceError) as missing:
                        await adapter.probe(dev_id, uid, "missing")
                    assert missing.value.code == "not_found"

                    # Exercise the rolling-upgrade exception through the real gate and Zod.
                    # This is an old-server probe, not a production ChatAAP method.
                    async def legacy_snapshot(limit):
                        return await pool.call_device_rpc(
                            device_id=dev_id,
                            service="aap.v1.Sessions",
                            method="get_snapshot",
                            payload={"session_id": "codex:e2e1", "max_turns": limit},
                            on_behalf_of=f"user:{uid}",
                            via="chat",
                            mcp_client="aa.chat.v1",
                        )

                    snap = await legacy_snapshot(1)
                    assert snap["epoch"] == "ep-77" and snap["queued"][0]["id"] == "q1"
                    with pytest.raises(MeshCallError) as invalid:
                        await legacy_snapshot(0)
                    assert invalid.value.code == "invalid_argument"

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
                        _UpdateOrchReq(
                            room_id=room_id, leader_participant_id=agent_pid, paused=True
                        ),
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

                    # A group transfer goes through the client-scoped Mesh, even for a guest.
                    file = await _upload_file(http, files, alice_hdr, content=b"hello")
                    publish = _PublishReq(
                        room_id=room_id, client_artifact_id="e2e",
                        artifact=ArtifactInput(kind="drive_file", drive_file_id=file["id"]),
                    )
                    created = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME, "publish_artifact", publish, ArtifactResponse
                    )
                    page = await bob_mesh.call_unary(
                        CHAT_SERVICE_NAME, "list_artifacts", _RoomIdReq(room_id=room_id), ListArtifactsResponse
                    )
                    assert page.artifacts == [created.event.message.artifact]
                    ref = _ArtifactReq(room_id=room_id, artifact_id=created.artifact.artifact_id)
                    chunk = await bob_mesh.call_unary(
                        CHAT_SERVICE_NAME, "read_artifact_chunk", ref, ArtifactChunk
                    )
                    assert chunk.data_base64 == "aGVsbG8=" and chunk.next_offset is None
                    with pytest.raises(PermissionDeniedError):
                        await dev_caller.call_unary(CHAT_SERVICE_NAME, "read_artifact_chunk", ref, ArtifactChunk)
                    result = await alice_mesh.call_unary(
                        CHAT_SERVICE_NAME, "archive_artifact", ref, ArtifactResponse
                    )
                    assert result.artifact.archived_at and result.event.id == created.event.id
                    with pytest.raises(MeshCallError) as rejected:
                        await bob_mesh.call_unary(CHAT_SERVICE_NAME, "read_artifact_chunk", ref, ArtifactChunk)
                    assert rejected.value.code == "aa.chat.v1.artifact_not_found"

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
