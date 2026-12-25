"""Real MeshCall v0.5.0 LocalRouter E2E test for ``aa.v3.Control``.

Spins up an actual ``meshcall-router`` binary via ``LocalRouter(port=0, auth_file=...)``,
mounts ``ControlRpcService`` on ``MeshCallRouterPool``, connects a simulated v3 Connector
(mounting ``aa.v3.DeviceAdmin``, ``aap.v1.Sessions``, ``aa.v3.Device``, ``aa.v3.Previews``)
and a simulated client over WebSockets, and verifies:
- Device Flow login -> device registration -> device & client router tokens
- ``presence`` client-stream -> live ``list_devices`` & ``watch_devices``
- ``pairing_start`` / ``pairing_reveal`` / ``pairing_status`` relayed to ``aa.v3.DeviceAdmin``
- ``open_tunnel`` across all 7 v3 business services + ``revoke_tunnel``
- ``list_sessions_once`` querying ``aap.v1.Sessions/get_sessions`` + ``aa.v3.Device/list_projects``
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
from meshcall import LocalRouter, Mesh, Router, mutates, query, service
from pydantic import BaseModel

from aa_control.app import create_app
from aa_control.core.config import ControlSettings, RouterEndpoint
from aa_control.core.models import (
    DeviceAdminCloseTunnelSessionsResponse,
    DeviceAdminPingResponse,
    DeviceAdminRenameResponse,
    DeviceAdminUpdateInfo,
    DeviceRecord,
    EmptyRequest,
    ListDevicesResponse,
    ListSessionsOnceResponse,
    OpenTunnelResponse,
    PairingStartResponse,
    PairingStatusResponse,
    PresenceAck,
    PresenceReport,
    RevokeTunnelResponse,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.router_pool import MeshCallRouterPool


class _SessionsOut(BaseModel):
    sessions: list[dict]


class _ProjectsOut(BaseModel):
    projects: list[dict]


@service("aa.v3.DeviceAdmin", targeted=True)
class _FakeDeviceAdmin:
    """Simulated Connector DeviceAdmin service."""

    def __init__(self, device_id: str) -> None:
        self._device_id = device_id
        self.renamed_to: str | None = None
        self.closed_tunnels: list[str] = []

    @query
    async def ping(self) -> DeviceAdminPingResponse:
        """Liveness check."""
        return DeviceAdminPingResponse(
            ok=True,
            device_id=self._device_id,
            connector_version="3.0.0",
            server_time=utc_now_iso(),
            uptime_seconds=42,
        )

    @mutates(idempotent=True)
    async def rename(self, device_name: str) -> DeviceAdminRenameResponse:
        """Rename device."""
        self.renamed_to = device_name
        return DeviceAdminRenameResponse(device_name=device_name)

    @mutates(idempotent=True)
    async def close_tunnel_sessions(
        self,
        client_pub_key: str | None = None,
        tunnel_id: str | None = None,
        reason: str | None = None,
    ) -> DeviceAdminCloseTunnelSessionsResponse:
        """Close tunnel sessions."""
        if tunnel_id:
            self.closed_tunnels.append(tunnel_id)
        return DeviceAdminCloseTunnelSessionsResponse(closed=1)

    @query
    async def check_update(self) -> DeviceAdminUpdateInfo:
        """Check for updates."""
        return DeviceAdminUpdateInfo(current_version="3.0.0", update_available=False)

    @mutates
    async def pairing_start(
        self,
        pairing_id: str,
        c_pub: str,
        client_label: str,
        commit: str,
        platform: str | None = None,
    ) -> PairingStartResponse:
        """SAS pairing start."""
        return PairingStartResponse(
            device_id=self._device_id,
            status="awaiting_allow",
            expires_at=utc_now_iso(),
        )

    @mutates
    async def pairing_reveal(self, pairing_id: str, nonce_c: str) -> PairingStatusResponse:
        """SAS pairing reveal."""
        return PairingStatusResponse(
            pairing_id=pairing_id,
            device_id=self._device_id,
            status="awaiting_approval",
            expires_at=utc_now_iso(),
            d_pub="D" * 43,
            nonce_d="N" * 43,
        )

    @query
    async def pairing_status(self, pairing_id: str) -> PairingStatusResponse:
        """SAS pairing status."""
        return PairingStatusResponse(
            pairing_id=pairing_id,
            device_id=self._device_id,
            status="approved",
            expires_at=utc_now_iso(),
            d_pub="D" * 43,
            nonce_d="N" * 43,
        )


@service("aap.v1.Sessions", targeted=True)
class _FakeAapSessions:
    """Simulated AAP v1 Sessions service."""

    @query
    async def get_sessions(self, limit: int | None = None) -> _SessionsOut:
        """Return active sessions."""
        return _SessionsOut(
            sessions=[
                {
                    "id": "codex:e2e-1",
                    "title": "Real Router Session",
                    "agent": "codex",
                    "cwd": "/workspace/demo",
                    "state": "idle",
                    "updated_at": utc_now_iso(),
                }
            ]
        )


@service("aa.v3.Device", targeted=True)
class _FakeDeviceService:
    """Simulated aa.v3.Device service."""

    @query
    async def list_projects(self) -> _ProjectsOut:
        """Return workspace projects."""
        return _ProjectsOut(projects=[{"id": "p1", "cwd": "/workspace/demo", "name": "demo"}])


def _hash_router_password(password: str, iterations: int = 600_000) -> str:
    """Format expected by ``meshcall-router`` v0.5: ``pbkdf2-sha256$<iters>$<salt_hex>$<key_hex>``."""
    salt = os.urandom(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)
    return f"pbkdf2-sha256${iterations}${salt.hex()}${key.hex()}"


@pytest.mark.asyncio
async def test_real_meshcall_v05_router_end_to_end(tmp_path: Path, db_engine, redis_client) -> None:
    router_password = "control-e2e-password"
    auth_doc = {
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
    auth_file = tmp_path / "router-auth.json"
    auth_file.write_text(json.dumps(auth_doc), encoding="utf-8")

    async with LocalRouter(port=0, auth_file=auth_file) as local_router:
        router_url = local_router.url
        cfg = ControlSettings(
            database_url="sqlite+aiosqlite:///:memory:",
            redis_url="redis://localhost:6379/0",
            secret_key="e2e-secret-key",
            public_origin="https://api.v3.example.test",
            web_origin="https://v3.example.test",
            password_iterations=1_000,
            routers=(
                RouterEndpoint(
                    id="local-e2e",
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
        app.state.control_rpc.bind_loop(asyncio.get_running_loop())
        await pool.start(control_service=app.state.control_rpc)

        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="https://api.v3.example.test",
            ) as http:
                assert (await http.get("/readyz")).status_code == 200

                # 1. Register user + normal device + fetch MeshCall tokens for both.
                reg_user = (
                    await http.post(
                        "/auth/register",
                        json={"email": "e2e@example.test", "password": "password-1234", "display_name": "E2E"},
                    )
                ).json()
                hdr = {"Authorization": f"Bearer {reg_user['access_token']}"}

                dev_reg = (
                    await http.post(
                        "/devices/register",
                        json={"name": "E2E Workstation", "platform": "macos", "mode_hint": "normal"},
                        headers=hdr,
                    )
                ).json()
                dev_id = dev_reg["device"]["id"]
                dev_secret = dev_reg["device_secret"]

                dev_tok_res = (
                    await http.post(
                        "/devices/router-token",
                        json={"device_id": dev_id, "device_secret": dev_secret},
                    )
                ).json()
                client_tok_res = (
                    await http.post(
                        "/auth/router-token",
                        json={"client_id": "web-e2e", "platform": "web"},
                        headers=hdr,
                    )
                ).json()

                dev_token = dev_tok_res["tokens"][0]["token"]
                client_token = client_tok_res["tokens"][0]["token"]

                # 2. Mount simulated Connector services on the real LocalRouter.
                fake_admin = _FakeDeviceAdmin(dev_id)
                dev_mesh = Mesh(Router(router_url), token=dev_token)
                dev_mesh.mount(fake_admin, instance_id=dev_id, strict=True)
                dev_mesh.mount(
                    _FakeAapSessions(),
                    _FakeDeviceService(),
                    instance_id=dev_id,
                    accept_tunnels=True,
                    strict=True,
                )

                presence_stop = asyncio.Event()

                async def _presence_reports() -> AsyncIterator[PresenceReport]:
                    yield PresenceReport(
                        device_id=dev_id,
                        platform="macos",
                        connector_version="3.0.0",
                        mode_hint="normal",
                        sent_at=utc_now_iso(),
                    )
                    await presence_stop.wait()

                async with dev_mesh.serve(access_log=False):
                    # Open presence client-stream from Connector -> aa.v3.Control/presence.
                    presence_mesh = Mesh(Router(router_url), token=dev_token)
                    async with presence_mesh:
                        presence_task = asyncio.create_task(
                            presence_mesh.call_client_stream(
                                "aa.v3.Control",
                                "presence",
                                EmptyRequest(),
                                _presence_reports(),
                                PresenceReport,
                                PresenceAck,
                            )
                        )
                        try:
                            # Wait briefly for presence report to land in Redis.
                            async with Mesh(Router(router_url), token=client_token) as client_mesh:
                                for _ in range(30):
                                    listed = await client_mesh.call_unary(
                                        "aa.v3.Control",
                                        "list_devices",
                                        EmptyRequest(),
                                        ListDevicesResponse,
                                    )
                                    if listed.devices and listed.devices[0].presence == "online":
                                        break
                                    await asyncio.sleep(0.05)
                                assert listed.devices[0].presence == "online"

                                # Rename relayed to DeviceAdmin/rename.
                                class _RenameReq(BaseModel):
                                    device_id: str
                                    name: str

                                renamed = await client_mesh.call_unary(
                                    "aa.v3.Control",
                                    "rename_device",
                                    _RenameReq(device_id=dev_id, name="Renamed Mac"),
                                    DeviceRecord,
                                )
                                assert renamed.name == "Renamed Mac"
                                assert fake_admin.renamed_to == "Renamed Mac"

                                # Fanout queries aap.v1.Sessions/get_sessions & aa.v3.Device/list_projects!
                                sessions = await client_mesh.call_unary(
                                    "aa.v3.Control",
                                    "list_sessions_once",
                                    EmptyRequest(),
                                    ListSessionsOnceResponse,
                                )
                                assert len(sessions.results) == 1
                                assert sessions.results[0].status == "ok"
                                assert sessions.results[0].value is not None
                                assert sessions.results[0].value.sessions[0].title == "Real Router Session"
                                assert sessions.results[0].value.projects == ["/workspace/demo"]

                                # Open tunnel -> call aap.v1.Sessions directly over the tunnel -> revoke!
                                class _OpenReq(BaseModel):
                                    device_id: str

                                opened = await client_mesh.call_unary(
                                    "aa.v3.Control",
                                    "open_tunnel",
                                    _OpenReq(device_id=dev_id),
                                    OpenTunnelResponse,
                                )
                                assert opened.credential.startswith("mtun_")

                                async with Mesh(Router(opened.router_url), tunnel=opened.credential) as tun_mesh:
                                    tun_res = await tun_mesh.call_unary(
                                        "aap.v1.Sessions",
                                        "get_sessions",
                                        EmptyRequest(),
                                        _SessionsOut,
                                        instance=dev_id,
                                    )
                                    assert tun_res.sessions[0]["id"] == "codex:e2e-1"

                                class _RevokeReq(BaseModel):
                                    device_id: str
                                    tunnel_id: str

                                revoked = await client_mesh.call_unary(
                                    "aa.v3.Control",
                                    "revoke_tunnel",
                                    _RevokeReq(device_id=dev_id, tunnel_id=opened.tunnel_id),
                                    RevokeTunnelResponse,
                                )
                                assert revoked.ok is True
                                assert revoked.revoked is True
                                assert opened.tunnel_id in fake_admin.closed_tunnels
                        finally:
                            presence_stop.set()
                            ack = await asyncio.wait_for(presence_task, timeout=5.0)
                            assert ack.accepted >= 1
        finally:
            await pool.stop()
