"""End-to-end tests for v3 Device Sharing control plane (invites, ACL tunnels, E2EE SAS & revocation, previews)."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import time
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
from meshcall import LocalRouter, Mesh, MeshCallError, Router, mutates, query, service
from pydantic import BaseModel

from aa_control.app import create_app
from aa_control.core.auth import create_access_token
from aa_control.core.config import ControlSettings, RouterEndpoint
from aa_control.core.errors import ForbiddenError, RateLimitError
from aa_control.core.models import (
    EmptyRequest,
    ListSessionsRequest,
    NormalDeviceSummary,
    OpenTunnelRequest,
    OpenTunnelResponse,
    PairingRevealRequest,
    PairingStartRequest,
    PairingStatusRequest,
    PresenceAck,
    PresenceProjectDigest,
    PresenceReport,
    PresenceSessionDigest,
    UpdateDeviceRequest,
)
from aa_control.core.sharing import COLLABORATOR_TUNNEL_SERVICE_METHODS
from aa_control.core.utc import utc_now_iso
from aa_control.infra.router_pool import MeshCallRouterPool

VALID_E2E_KEY = "E" * 43


class _AclOkOut(BaseModel):
    ok: bool = True


class _AclProjectsOut(BaseModel):
    projects: list[dict]


@service("aa.v3.Device", targeted=True)
class _FakeAclDev:
    """Fake device service for collaborator router ACL tests."""

    @query
    async def list_projects(self) -> _AclProjectsOut:
        """Allowed for collaborators."""
        return _AclProjectsOut(projects=[{"id": "p1", "cwd": "/repo", "name": "repo"}])

    @mutates
    async def update_settings(self) -> _AclOkOut:
        """Owner-only setting mutation."""
        return _AclOkOut(ok=True)


@service("aap.v1.Sessions", targeted=True)
class _FakeAclSessions:
    """Fake sessions service using the real `aap.v1.Sessions` wire method names for collaborator router ACL tests."""

    @query
    async def get_sessions(self) -> _AclOkOut:
        """Allowed for collaborators."""
        return _AclOkOut(ok=True)

    @query
    async def watch(self) -> _AclOkOut:
        """Allowed for collaborators (actual wire method for watching a single session)."""
        return _AclOkOut(ok=True)

    @mutates
    async def create(self) -> _AclOkOut:
        """Allowed for collaborators (actual wire method for creating a session)."""
        return _AclOkOut(ok=True)

    @mutates
    async def rename(self) -> _AclOkOut:
        """Allowed for collaborators (actual wire method for renaming a session)."""
        return _AclOkOut(ok=True)

    @mutates
    async def set_selections(self) -> _AclOkOut:
        """Allowed for collaborators (model / effort / permission mode selection)."""
        return _AclOkOut(ok=True)

    @mutates(destructive=True)
    async def delete(self) -> _AclOkOut:
        """Owner-only hard delete (actual wire method `aap.v1.Sessions/delete`)."""
        return _AclOkOut(ok=True)


@service("aa.v3.Logs", targeted=True)
class _FakeAclLogs:
    """Fake logs service for collaborator router ACL tests."""

    @query
    async def list(self) -> _AclOkOut:
        """Owner-only device logs."""
        return _AclOkOut(ok=True)


async def _register_user(client: httpx.AsyncClient, email: str, display_name: str) -> dict:
    resp = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": display_name},
    )
    assert resp.status_code == 200
    return resp.json()


async def _register_device(
    client: httpx.AsyncClient,
    token: str,
    *,
    name: str,
    mode_hint: str = "normal",
    platform: str = "macos",
    e2e_public_key_hint: str | None = None,
) -> dict:
    body: dict = {"name": name, "platform": platform, "mode_hint": mode_hint}
    if e2e_public_key_hint is not None:
        body["e2e_public_key_hint"] = e2e_public_key_hint
    resp = await client.post(
        "/devices/register",
        json=body,
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200
    return resp.json()


async def test_share_invite_lifecycle_access_control_and_validation(app, http_client: httpx.AsyncClient) -> None:
    owner = await _register_user(http_client, "alice@example.test", "Alice")
    guest = await _register_user(http_client, "bob@example.test", "Bob")
    other = await _register_user(http_client, "carol@example.test", "Carol")

    owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
    guest_hdr = {"Authorization": f"Bearer {guest['access_token']}"}
    other_hdr = {"Authorization": f"Bearer {other['access_token']}"}

    reg = await _register_device(http_client, owner["access_token"], name="Alice Mac")
    dev_id = reg["device"]["id"]

    # Device-tier tokens MUST be forbidden from managing or accepting shares.
    device_tier_token = create_access_token(
        secret_key=app.state.settings.secret_key,
        user_id=owner["user"]["id"],
        expires_in=3600,
        access_level="device",
        extra={"cid": "cli_dev"},
    )
    dev_tier_hdr = {"Authorization": f"Bearer {device_tier_token}"}
    assert (await http_client.get(f"/devices/{dev_id}/shares", headers=dev_tier_hdr)).status_code == 403
    assert (
        await http_client.post(f"/devices/{dev_id}/shares/invites", json={}, headers=dev_tier_hdr)
    ).status_code == 403

    # Non-owner cannot list or create invites.
    assert (await http_client.get(f"/devices/{dev_id}/shares", headers=guest_hdr)).status_code == 403
    assert (
        await http_client.post(f"/devices/{dev_id}/shares/invites", json={}, headers=guest_hdr)
    ).status_code == 403

    # Self-invite by email rejected.
    self_inv = await http_client.post(
        f"/devices/{dev_id}/shares/invites",
        json={"invitee_email": "ALICE@example.test"},
        headers=owner_hdr,
    )
    assert self_inv.status_code == 422
    assert self_inv.json()["code"] == "cannot_share_self"

    # Targeted email invite forces max_uses=1 and blocks mismatched accounts.
    targeted = await http_client.post(
        f"/devices/{dev_id}/shares/invites",
        json={"invitee_email": "Bob@Example.Test", "expires_in_hours": 12, "max_uses": 5},
        headers=owner_hdr,
    )
    assert targeted.status_code == 201
    t_body = targeted.json()
    assert t_body["invite"]["invitee_email"] == "bob@example.test"
    assert t_body["invite"]["max_uses"] == 1
    assert t_body["token"].startswith("aashi_")
    assert f"/share/accept?token={t_body['token']}" in t_body["share_url"]

    # Owner cannot preview/accept their own invite.
    own_prev = await http_client.get(f"/shares/invites/{t_body['token']}", headers=owner_hdr)
    assert own_prev.status_code == 422
    assert own_prev.json()["code"] == "cannot_share_self"

    # Wrong email cannot preview or accept targeted invite.
    wrong_prev = await http_client.get(f"/shares/invites/{t_body['token']}", headers=other_hdr)
    assert wrong_prev.status_code == 403
    assert wrong_prev.json()["code"] == "invite_email_mismatch"
    assert (await http_client.post(f"/shares/invites/{t_body['token']}/accept", headers=other_hdr)).status_code == 403

    # Matching guest previews and accepts invite.
    prev = await http_client.get(f"/shares/invites/{t_body['token']}", headers=guest_hdr)
    assert prev.status_code == 200
    p_data = prev.json()
    assert p_data["device_id"] == dev_id
    assert p_data["device_name"] == "Alice Mac"
    assert p_data["owner_display_name"] == "Alice"
    assert p_data["requires_host_pairing"] is False
    assert p_data["already_accepted"] is False

    acc = await http_client.post(f"/shares/invites/{t_body['token']}/accept", headers=guest_hdr)
    assert acc.status_code == 200
    acc_data = acc.json()
    assert acc_data["device"]["id"] == dev_id
    assert acc_data["device"]["ownership"] == "shared"
    assert acc_data["device"]["share_role"] == "collaborator"
    assert acc_data["device"]["owner_user_id"] == owner["user"]["id"]
    assert acc_data["device"]["owner_display_name"] == "Alice"
    share_id = acc_data["share"]["share_id"]

    # Re-accepting by same guest is idempotent even though max_uses=1 is now exhausted.
    re_prev = await http_client.get(f"/shares/invites/{t_body['token']}", headers=guest_hdr)
    assert re_prev.status_code == 200
    assert re_prev.json()["already_accepted"] is True
    re_acc = await http_client.post(f"/shares/invites/{t_body['token']}/accept", headers=guest_hdr)
    assert re_acc.status_code == 200
    assert re_acc.json()["share"]["share_id"] == share_id

    # Owner lists shares & sees Bob; exhausted invite is no longer in active invites list.
    listed = (await http_client.get(f"/devices/{dev_id}/shares", headers=owner_hdr)).json()
    assert len(listed["shares"]) == 1
    assert listed["shares"][0]["guest_user_id"] == guest["user"]["id"]
    assert listed["shares"][0]["guest_email"] == "bob@example.test"
    assert listed["invites"] == []

    # Open link invite: create, verify Carol can't use after owner revokes it.
    open_inv = (
        await http_client.post(
            f"/devices/{dev_id}/shares/invites",
            json={"expires_in_hours": 24, "max_uses": 2},
            headers=owner_hdr,
        )
    ).json()
    rev_inv = await http_client.delete(
        f"/devices/{dev_id}/shares/invites/{open_inv['invite']['invite_id']}",
        headers=owner_hdr,
    )
    assert rev_inv.status_code == 200
    rev_check = await http_client.post(f"/shares/invites/{open_inv['token']}/accept", headers=other_hdr)
    assert rev_check.status_code == 409
    assert rev_check.json()["code"] == "share_invite_revoked"

    # Expired invite check.
    exp_inv = await app.state.repo.create_share_invite(
        device_id=dev_id,
        owner_user_id=owner["user"]["id"],
        token_hash="dummy",
        invitee_email=None,
        role="collaborator",
        max_uses=1,
        expires_at=int(time.time()) - 10,
    )
    assert exp_inv.id.startswith("dsi_")


async def test_shared_device_visibility_watch_fanout_and_restricted_tunnels(
    app,
    http_client: httpx.AsyncClient,
    router_pool,
) -> None:
    owner = await _register_user(http_client, "owner2@example.test", "Owner Two")
    guest = await _register_user(http_client, "guest2@example.test", "Guest Two")
    owner_id = owner["user"]["id"]
    guest_id = guest["user"]["id"]
    owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
    guest_hdr = {"Authorization": f"Bearer {guest['access_token']}"}

    reg = await _register_device(http_client, owner["access_token"], name="Shared Box", mode_hint="normal")
    dev_id = reg["device"]["id"]

    # Create and accept share.
    inv = (await http_client.post(f"/devices/{dev_id}/shares/invites", json={}, headers=owner_hdr)).json()
    accepted = (await http_client.post(f"/shares/invites/{inv['token']}/accept", headers=guest_hdr)).json()
    share_id = accepted["share"]["share_id"]

    # Owner and guest both list the device with accurate ownership fields.
    owner_devs = await app.state.device_service.list_devices(owner_id)
    assert len(owner_devs) == 1
    assert owner_devs[0].ownership == "owned"
    assert owner_devs[0].share_id is None

    guest_devs = await app.state.device_service.list_devices(guest_id)
    assert len(guest_devs) == 1
    assert guest_devs[0].id == dev_id
    assert guest_devs[0].ownership == "shared"
    assert guest_devs[0].share_id == share_id
    assert guest_devs[0].owner_display_name == "Owner Two"

    # Guest can GET /devices/{id}, CANNOT PATCH or DELETE /devices/{id} or rename/set_color.
    get_resp = await http_client.get(f"/devices/{dev_id}", headers=guest_hdr)
    assert get_resp.status_code == 200
    assert get_resp.json()["device"]["ownership"] == "shared"
    assert (await http_client.patch(f"/devices/{dev_id}", json={"name": "Hijacked"}, headers=guest_hdr)).status_code == 403
    assert (await http_client.delete(f"/devices/{dev_id}", headers=guest_hdr)).status_code == 403
    with pytest.raises(ForbiddenError):
        await app.state.device_service.rename_device(user_id=guest_id, device_id=dev_id, name="Nope", actor="u")
    with pytest.raises(ForbiddenError):
        await app.state.device_service.set_device_color(user_id=guest_id, device_id=dev_id, color="blue", actor="u")

    # Watch stream on guest receives rename + presence upserts + remove on revoke.
    guest_events: list = []
    ready = asyncio.Event()

    async def _watch_guest() -> None:
        async with contextlib.aclosing(app.state.device_service.watch_devices(guest_id)) as stream:
            async for ev in stream:
                guest_events.append(ev)
                if ev.type == "snapshot":
                    ready.set()
                if ev.type == "remove":
                    break

    watch_task = asyncio.create_task(_watch_guest())
    await asyncio.wait_for(ready.wait(), timeout=2.0)

    # Device reports normal presence with digest.
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev_id,
        report=PresenceReport(
            orches_cli_installed=True,
            device_id=dev_id,
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
            summary=NormalDeviceSummary(runtimes=["codex"], active_sessions=1, pending_approvals=0),
            projects=[PresenceProjectDigest(id="p1", cwd="/repo/app", name="app")],
            sessions=[
                PresenceSessionDigest(
                    id="codex:s1",
                    agent_id="codex",
                    cwd="/repo/app",
                    title="Pair Session",
                    state="idle",
                )
            ],
        ),
    )
    await app.state.device_service.rename_device(user_id=owner_id, device_id=dev_id, name="Team Mac", actor="owner")

    assert (await app.state.device_service.list_devices(guest_id))[0].orches_cli_installed is True
    shared = await http_client.get(f"/devices/{dev_id}", headers=guest_hdr)
    assert shared.json()["device"]["orches_cli_installed"] is True

    # Guest can ping online shared device.
    pong = await app.state.device_service.ping_device(user_id=guest_id, device_id=dev_id)
    assert pong.ok is True

    # Guest opens tunnel -> scoped principal + exact method allowlist (no Logs, no delete, no update_settings).
    guest_tunnel = await app.state.tunnel_service.open_tunnel(
        user_id=guest_id,
        client_id="web_guest",
        req=OpenTunnelRequest(device_id=dev_id),
    )
    owner_tunnel = await app.state.tunnel_service.open_tunnel(
        user_id=owner_id,
        client_id="web_owner",
        req=OpenTunnelRequest(device_id=dev_id),
    )
    assert len(router_pool.opened_tunnels) == 2
    guest_open_rec = router_pool.opened_tunnels[0]
    owner_open_rec = router_pool.opened_tunnels[1]
    assert guest_open_rec["principal"] == f"share:{share_id}/user:{guest_id}/client:web_guest"
    assert guest_open_rec["service_methods"] == COLLABORATOR_TUNNEL_SERVICE_METHODS
    assert "aa.v3.Logs" not in guest_open_rec["service_methods"]
    sessions_methods = guest_open_rec["service_methods"]["aap.v1.Sessions"]
    for required in ("watch", "create", "rename", "fork", "rewind", "run_action", "set_selections"):
        assert required in sessions_methods
    for stale in ("watch_session", "create_session", "rename_session", "archive_session", "fork_session", "rewind_session", "run_session_action", "delete"):
        assert stale not in sessions_methods
    assert "authenticate" not in guest_open_rec["service_methods"]["aap.v1.Agents"]
    assert "update_settings" not in guest_open_rec["service_methods"]["aa.v3.Device"]
    assert owner_open_rec["service_methods"] is None

    # Guest CANNOT revoke owner's tunnel.
    with pytest.raises(ForbiddenError):
        await app.state.tunnel_service.revoke_tunnel(
            user_id=guest_id,
            device_id=dev_id,
            tunnel_id=owner_tunnel.tunnel_id,
            actor=f"user:{guest_id}",
        )

    # Normal-mode fanout: client fanout includes shared device; cloud MCP fanout EXCLUDES shared device!
    router_pool.rpc_handlers[dev_id] = lambda svc, method, payload, meta: (
        {"projects": [{"cwd": "/repo/app"}]}
        if svc == "aa.v3.Device"
        else {
            "sessions": [
                {
                    "id": "codex:s1",
                    "title": "Pair Session",
                    "agent": "codex",
                    "cwd": "/repo/app",
                    "state": "idle",
                }
            ]
        }
    )
    client_fanout = await app.state.fanout_service.list_sessions_once(
        user_id=guest_id,
        req=ListSessionsRequest(),
        via="client",
    )
    assert [r.device_id for r in client_fanout.results] == [dev_id]
    assert client_fanout.results[0].status == "ok"

    mcp_fanout = await app.state.fanout_service.list_sessions_once(
        user_id=guest_id,
        req=ListSessionsRequest(),
        via="mcp",
    )
    assert mcp_fanout.results == []

    # Offline shared device serves device-scoped cached digest to guest; switching to encrypted purges for all!
    await app.state.device_service.mark_device_offline(dev_id)
    offline_fanout = await app.state.fanout_service.list_sessions_once(
        user_id=guest_id,
        req=ListSessionsRequest(),
        via="client",
    )
    assert offline_fanout.results[0].status == "offline"
    assert offline_fanout.results[0].value is not None
    assert offline_fanout.results[0].value.sessions[0].title == "Pair Session"

    await app.state.device_service.update_device(
        user_id=owner_id,
        device_id=dev_id,
        req=UpdateDeviceRequest(mode_hint="encrypted", e2e_public_key_hint=VALID_E2E_KEY),
        actor=f"user:{owner_id}",
    )
    assert await app.state.redis_store.get_normal_device_digest(user_id=guest_id, device_id=dev_id) is None
    assert await app.state.redis_store.get_normal_device_digest(user_id=owner_id, device_id=dev_id) is None

    # Bring device back online before owner revokes share -> verifies instant tunnel revocation + host notification.
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev_id,
        report=PresenceReport(
            device_id=dev_id,
            platform="macos",
            connector_version="3.0.0",
            mode_hint="encrypted",
            e2e_public_key_hint=VALID_E2E_KEY,
            sent_at=utc_now_iso(),
        ),
    )

    revoke_resp = await http_client.delete(f"/devices/{dev_id}/shares/{share_id}", headers=owner_hdr)
    assert revoke_resp.status_code == 200
    r_data = revoke_resp.json()
    assert r_data["ok"] is True
    assert r_data["revoked_tunnels"] == 1
    assert r_data["device_notified"] is True
    assert guest_tunnel.tunnel_id in router_pool.revoked_tunnels

    admin_methods = [(c.method, c.payload) for c in router_pool.calls if c.service == "aa.v3.DeviceAdmin"]
    assert any(
        m == "revoke_collaborator_clients" and p["share_id"] == share_id and p["user_id"] == guest_id
        for m, p in admin_methods
    )
    assert any(
        m == "close_tunnel_sessions" and p.get("tunnel_id") == guest_tunnel.tunnel_id
        for m, p in admin_methods
    )

    await asyncio.wait_for(watch_task, timeout=2.0)
    event_types = [e.type for e in guest_events]
    assert "snapshot" in event_types
    assert "upsert" in event_types
    assert any(e.device and e.device.orches_cli_installed is True for e in guest_events)
    assert event_types[-1] == "remove"
    assert guest_events[-1].device_id == dev_id
    assert any(e.type == "upsert" and e.device is not None and e.device.name == "Team Mac" for e in guest_events)

    # Guest can no longer open tunnels or view the device.
    with pytest.raises(ForbiddenError):
        await app.state.tunnel_service.open_tunnel(
            user_id=guest_id,
            client_id="web_guest",
            req=OpenTunnelRequest(device_id=dev_id),
        )
    assert await app.state.device_service.list_devices(guest_id) == []


async def test_e2ee_collaborator_sas_pairing_and_offline_revocation_replay(
    app,
    http_client: httpx.AsyncClient,
    router_pool,
) -> None:
    owner = await _register_user(http_client, "e2eowner@example.test", "E2E Owner")
    guest = await _register_user(http_client, "e2eguest@example.test", "E2E Guest")
    owner_id = owner["user"]["id"]
    guest_id = guest["user"]["id"]
    owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
    guest_hdr = {"Authorization": f"Bearer {guest['access_token']}"}

    reg = await _register_device(
        http_client,
        owner["access_token"],
        name="Encrypted Mac",
        mode_hint="encrypted",
        e2e_public_key_hint=VALID_E2E_KEY,
    )
    dev_id = reg["device"]["id"]

    inv = (await http_client.post(f"/devices/{dev_id}/shares/invites", json={}, headers=owner_hdr)).json()
    prev = (await http_client.get(f"/shares/invites/{inv['token']}", headers=guest_hdr)).json()
    assert prev["requires_host_pairing"] is True
    acc = (await http_client.post(f"/shares/invites/{inv['token']}/accept", headers=guest_hdr)).json()
    assert acc["requires_host_pairing"] is True
    share_id = acc["share"]["share_id"]

    # Bring encrypted device online.
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev_id,
        report=PresenceReport(
            device_id=dev_id,
            platform="macos",
            connector_version="3.0.0",
            mode_hint="encrypted",
            e2e_public_key_hint=VALID_E2E_KEY,
            sent_at=utc_now_iso(),
        ),
    )

    # Collaborator pairing_start authoritatively injects collaborator metadata.
    await app.state.device_service.pairing_start(
        user_id=guest_id,
        device_id=dev_id,
        req=PairingStartRequest(
            pairing_id="pair_collab_1",
            c_pub="C" * 43,
            client_label="Guest Safari",
            commit="H" * 43,
            platform="web",
        ),
        actor=f"user:{guest_id}",
    )
    start_calls = [c for c in router_pool.calls if c.method == "pairing_start"]
    assert len(start_calls) == 1
    assert start_calls[0].payload["role"] == "collaborator"
    assert start_calls[0].payload["share_id"] == share_id
    assert start_calls[0].payload["requester_user_id"] == guest_id
    assert start_calls[0].payload["requester_display_name"] == "E2E Guest"
    assert start_calls[0].payload["requester_email"] == "e2eguest@example.test"

    # Owner pairing_start omits collaborator metadata (backward-compatible).
    await app.state.device_service.pairing_start(
        user_id=owner_id,
        device_id=dev_id,
        req=PairingStartRequest(
            pairing_id="pair_owner_1",
            c_pub="O" * 43,
            client_label="Owner iPhone",
            commit="K" * 43,
            platform="ios",
        ),
        actor=f"user:{owner_id}",
    )
    owner_start = [c for c in router_pool.calls if c.method == "pairing_start"][-1]
    assert "role" not in owner_start.payload
    assert "share_id" not in owner_start.payload

    # Collaborator pairing_reveal & pairing_status allowed.
    rev_res = await app.state.device_service.pairing_reveal(
        user_id=guest_id,
        device_id=dev_id,
        req=PairingRevealRequest(pairing_id="pair_collab_1", nonce_c="N" * 43),
    )
    assert rev_res.status == "awaiting_approval"
    stat_res = await app.state.device_service.pairing_status(
        user_id=guest_id,
        device_id=dev_id,
        req=PairingStatusRequest(pairing_id="pair_collab_1"),
    )
    assert stat_res.pairing_id == "pair_collab_1"

    # Collaborator pairing_start rate limit (5/min) prevents flooding host approval queue.
    for i in range(4):
        await app.state.device_service.pairing_start(
            user_id=guest_id,
            device_id=dev_id,
            req=PairingStartRequest(
                pairing_id=f"pair_collab_rl_{i}",
                c_pub="C" * 43,
                client_label="Guest Safari",
                commit="H" * 43,
            ),
            actor=f"user:{guest_id}",
        )
    with pytest.raises(RateLimitError):
        await app.state.device_service.pairing_start(
            user_id=guest_id,
            device_id=dev_id,
            req=PairingStartRequest(
                pairing_id="pair_collab_rl_blocked",
                c_pub="C" * 43,
                client_label="Guest Safari",
                commit="H" * 43,
            ),
            actor=f"user:{guest_id}",
        )

    # Device goes OFFLINE; guest leaves shared device -> device_notified=False, pending replay stored!
    await app.state.device_service.mark_device_offline(dev_id)
    router_pool.calls.clear()

    leave_resp = await http_client.delete(f"/devices/{dev_id}/shares/me", headers=guest_hdr)
    assert leave_resp.status_code == 200
    assert leave_resp.json()["device_notified"] is False
    pending = await app.state.repo.list_pending_device_share_revocations(dev_id)
    assert [p.id for p in pending] == [share_id]

    # When host reconnects, pending collaborator revocation replays automatically & marks device_revoked_at.
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev_id,
        report=PresenceReport(
            device_id=dev_id,
            platform="macos",
            connector_version="3.0.0",
            mode_hint="encrypted",
            e2e_public_key_hint=VALID_E2E_KEY,
            sent_at=utc_now_iso(),
        ),
    )
    replayed = [c for c in router_pool.calls if c.method == "revoke_collaborator_clients"]
    assert len(replayed) == 1
    assert replayed[0].payload["share_id"] == share_id
    assert replayed[0].payload["user_id"] == guest_id
    assert await app.state.repo.list_pending_device_share_revocations(dev_id) == []

    # Subsequent heartbeat does NOT replay again.
    router_pool.calls.clear()
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev_id,
        report=PresenceReport(
            device_id=dev_id,
            platform="macos",
            connector_version="3.0.0",
            mode_hint="encrypted",
            e2e_public_key_hint=VALID_E2E_KEY,
            sent_at=utc_now_iso(),
        ),
    )
    assert not any(c.method == "revoke_collaborator_clients" for c in router_pool.calls)


async def test_shared_device_private_preview_access_and_instant_cookie_revocation(
    app,
    http_client: httpx.AsyncClient,
) -> None:
    owner = await _register_user(http_client, "prevowner@example.test", "Prev Owner")
    guest = await _register_user(http_client, "prevguest@example.test", "Prev Guest")
    owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
    guest_hdr = {"Authorization": f"Bearer {guest['access_token']}"}
    internal_hdr = {"X-AA-Frps-Secret": app.state.settings.previews.frp_plugin_secret}

    reg = await _register_device(http_client, owner["access_token"], name="Preview Box")
    dev_id = reg["device"]["id"]

    # Share device with guest.
    inv = (await http_client.post(f"/devices/{dev_id}/shares/invites", json={}, headers=owner_hdr)).json()
    acc = (await http_client.post(f"/shares/invites/{inv['token']}/accept", headers=guest_hdr)).json()
    share_id = acc["share"]["share_id"]

    # Owner's connector opens a private preview slot on the device.
    slot = (
        await http_client.post(
            "/previews",
            json={"local_host": "127.0.0.1", "local_port": 3000, "visibility": "private"},
            headers={**owner_hdr, "X-AA-Device-Id": dev_id},
        )
    ).json()
    preview_id = slot["preview_id"]
    subdomain = slot["subdomain"]
    host = f"{subdomain}.{app.state.settings.previews.domain}"

    # Guest requests one-time preview auth-code & exchanges it for a cookie scoped to guest.id.
    code_resp = await http_client.post(f"/previews/{preview_id}/auth-code", json={}, headers=guest_hdr)
    assert code_resp.status_code == 200
    code = code_resp.json()["code"]

    verified = await http_client.post(
        "/internal/previews/verify-code",
        json={"code": code, "subdomain": subdomain},
        headers=internal_hdr,
    )
    assert verified.status_code == 200
    v_data = verified.json()
    assert v_data["user_id"] == guest["user"]["id"]
    cookie_name = v_data["cookie_name"]
    cookie_value = v_data["cookie_value"]

    # Gateway check succeeds while share is active.
    ok_check = await http_client.get(
        "/internal/previews/check",
        headers={**internal_hdr, "X-Forwarded-Host": host, "Cookie": f"{cookie_name}={cookie_value}"},
    )
    assert ok_check.status_code == 200

    # Owner revokes share -> exact same collaborator cookie is immediately rejected!
    rev = await http_client.delete(f"/devices/{dev_id}/shares/{share_id}", headers=owner_hdr)
    assert rev.status_code == 200

    denied_check = await http_client.get(
        "/internal/previews/check",
        headers={**internal_hdr, "X-Forwarded-Host": host, "Cookie": f"{cookie_name}={cookie_value}"},
    )
    assert denied_check.status_code == 401
    assert denied_check.json()["code"] == "invalid_cookie"


async def test_delete_device_notifies_and_revokes_collaborators(
    app,
    http_client: httpx.AsyncClient,
    router_pool,
) -> None:
    owner = await _register_user(http_client, "delowner@example.test", "Del Owner")
    guest = await _register_user(http_client, "delguest@example.test", "Del Guest")
    guest_id = guest["user"]["id"]
    owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
    guest_hdr = {"Authorization": f"Bearer {guest['access_token']}"}

    reg = await _register_device(http_client, owner["access_token"], name="Temp Box")
    dev_id = reg["device"]["id"]

    inv = (await http_client.post(f"/devices/{dev_id}/shares/invites", json={}, headers=owner_hdr)).json()
    await http_client.post(f"/shares/invites/{inv['token']}/accept", headers=guest_hdr)

    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev_id,
        report=PresenceReport(
            device_id=dev_id,
            platform="linux",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )
    guest_tun = await app.state.tunnel_service.open_tunnel(
        user_id=guest_id,
        client_id="web_del",
        req=OpenTunnelRequest(device_id=dev_id),
    )

    guest_events: list = []
    ready = asyncio.Event()

    async def _watch() -> None:
        async with contextlib.aclosing(app.state.device_service.watch_devices(guest_id)) as stream:
            async for ev in stream:
                guest_events.append(ev)
                if ev.type == "snapshot":
                    ready.set()
                if ev.type == "remove":
                    break

    task = asyncio.create_task(_watch())
    await asyncio.wait_for(ready.wait(), timeout=2.0)

    del_resp = await http_client.delete(f"/devices/{dev_id}", headers=owner_hdr)
    assert del_resp.status_code == 200
    await asyncio.wait_for(task, timeout=2.0)

    assert guest_tun.tunnel_id in router_pool.revoked_tunnels
    assert guest_events[-1].type == "remove"
    assert guest_events[-1].device_id == dev_id
    assert await app.state.device_service.list_devices(guest_id) == []


async def test_real_meshcall_router_enforces_collaborator_method_allowlist(
    tmp_path,
    db_engine,
    redis_client,
) -> None:
    """Verify MeshCall Router natively enforces collaborator `TunnelScope(service, methods)` allowlists."""
    salt = os.urandom(16)
    pw = "collab-router-test-pw"
    pw_hash = (
        f"pbkdf2-sha256$600000${salt.hex()}$"
        f"{hashlib.pbkdf2_hmac('sha256', pw.encode(), salt, 600_000, dklen=32).hex()}"
    )
    auth_file = tmp_path / "router-auth.json"
    auth_file.write_text(
        json.dumps(
            {
                "users": [
                    {
                        "username": "control",
                        "password_hash": pw_hash,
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
            secret_key="collab-e2e-secret",
            public_origin="https://api.v3.example.test",
            web_origin="https://v3.example.test",
            password_iterations=1_000,
            routers=(
                RouterEndpoint(
                    id="local-collab",
                    url=router_url,
                    public_url=router_url,
                    username="control",
                    password=pw,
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
                owner = await _register_user(http, "ro@example.test", "Router Owner")
                guest = await _register_user(http, "rg@example.test", "Router Guest")
                owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
                guest_hdr = {"Authorization": f"Bearer {guest['access_token']}"}

                reg = await _register_device(http, owner["access_token"], name="ACL Box")
                dev_id = reg["device"]["id"]
                dev_secret = reg["device_secret"]

                inv = (await http.post(f"/devices/{dev_id}/shares/invites", json={}, headers=owner_hdr)).json()
                await http.post(f"/shares/invites/{inv['token']}/accept", headers=guest_hdr)

                dev_token = (
                    await http.post("/devices/router-token", json={"device_id": dev_id, "device_secret": dev_secret})
                ).json()["tokens"][0]["token"]
                guest_token = (
                    await http.post(
                        "/auth/router-token",
                        json={"client_id": "web-guest", "platform": "web"},
                        headers=guest_hdr,
                    )
                ).json()["tokens"][0]["token"]

                dev_mesh = Mesh(Router(router_url), token=dev_token)
                dev_mesh.mount(
                    _FakeAclDev(),
                    _FakeAclSessions(),
                    _FakeAclLogs(),
                    instance_id=dev_id,
                    accept_tunnels=True,
                    strict=True,
                )
                stop = asyncio.Event()

                async def _reports() -> AsyncIterator[PresenceReport]:
                    yield PresenceReport(
                        device_id=dev_id,
                        platform="macos",
                        connector_version="3.0.0",
                        mode_hint="normal",
                        sent_at=utc_now_iso(),
                    )
                    await stop.wait()

                async with dev_mesh.serve(access_log=False):
                    async with Mesh(Router(router_url), token=dev_token) as p_mesh:
                        p_task = asyncio.create_task(
                            p_mesh.call_client_stream(
                                "aa.v3.Control", "presence", EmptyRequest(), _reports(), PresenceReport, PresenceAck
                            )
                        )
                        try:
                            for _ in range(40):
                                if await app.state.redis_store.get_presence(dev_id) is not None:
                                    break
                                await asyncio.sleep(0.05)

                            class _OpenReq(BaseModel):
                                device_id: str

                            async with Mesh(Router(router_url), token=guest_token) as guest_ctrl:
                                opened = await guest_ctrl.call_unary(
                                    "aa.v3.Control",
                                    "open_tunnel",
                                    _OpenReq(device_id=dev_id),
                                    OpenTunnelResponse,
                                )

                            async with Mesh(Router(router_url), tunnel=opened.credential) as tun_mesh:
                                # Allowed methods succeed.
                                projs = await tun_mesh.call_unary(
                                    "aa.v3.Device", "list_projects", EmptyRequest(), _AclProjectsOut, instance=dev_id
                                )
                                assert len(projs.projects) == 1
                                sess = await tun_mesh.call_unary(
                                    "aap.v1.Sessions", "get_sessions", EmptyRequest(), _AclOkOut, instance=dev_id
                                )
                                assert sess.ok is True
                                for allowed_method in ("watch", "create", "rename", "set_selections"):
                                    res = await tun_mesh.call_unary(
                                        "aap.v1.Sessions", allowed_method, EmptyRequest(), _AclOkOut, instance=dev_id
                                    )
                                    assert res.ok is True, allowed_method

                                # Denied methods & denied services MUST be rejected by MeshCall Router!
                                with pytest.raises(MeshCallError):
                                    await tun_mesh.call_unary(
                                        "aa.v3.Device", "update_settings", EmptyRequest(), _AclOkOut, instance=dev_id
                                    )
                                with pytest.raises(MeshCallError):
                                    await tun_mesh.call_unary(
                                        "aap.v1.Sessions", "delete", EmptyRequest(), _AclOkOut, instance=dev_id
                                    )
                                with pytest.raises(MeshCallError):
                                    await tun_mesh.call_unary(
                                        "aa.v3.Logs", "list", EmptyRequest(), _AclOkOut, instance=dev_id
                                    )
                        finally:
                            stop.set()
                            await asyncio.wait_for(p_task, timeout=5.0)
        finally:
            await pool.stop()


def test_collaborator_acl_matches_shared_contract() -> None:
    contract_path = Path(__file__).resolve().parents[2] / "contracts" / "aa-v3" / "collaborator-acl.json"
    contract = json.loads(contract_path.read_text(encoding="utf-8"))
    assert contract["schema_version"] == 1
    assert contract["contract"] == "aa-v3/collaborator-acl"

    expected_services = contract["service_methods"]
    assert sorted(COLLABORATOR_TUNNEL_SERVICE_METHODS.keys()) == sorted(expected_services.keys())
    for svc_name, expected_methods in expected_services.items():
        assert sorted(COLLABORATOR_TUNNEL_SERVICE_METHODS[svc_name]) == sorted(expected_methods), svc_name

    for forbidden_svc in contract["forbidden_services"]:
        assert forbidden_svc not in COLLABORATOR_TUNNEL_SERVICE_METHODS

    for svc_name, forbidden_methods in contract["forbidden_methods"].items():
        allowed = set(COLLABORATOR_TUNNEL_SERVICE_METHODS.get(svc_name, ()))
        for method in forbidden_methods:
            assert method not in allowed, f"{svc_name}/{method}"


async def test_list_shares_reports_live_collaborator_connection_status(
    app,
    http_client: httpx.AsyncClient,
    router_pool,
) -> None:
    from aa_control.core.sharing import format_share_principal, parse_share_principal
    from aa_control.infra.router_pool import ActiveRouterTunnel

    assert parse_share_principal(format_share_principal("sh_1", "u_1", "c_1")) == ("sh_1", "u_1", "c_1")
    assert parse_share_principal("user:u_1/client:c_1") is None

    owner = await _register_user(http_client, "status-owner@example.test", "Owner")
    guest_a = await _register_user(http_client, "status-a@example.test", "Guest A")
    guest_b = await _register_user(http_client, "status-b@example.test", "Guest B")
    owner_hdr = {"Authorization": f"Bearer {owner['access_token']}"}
    guest_a_hdr = {"Authorization": f"Bearer {guest_a['access_token']}"}
    guest_b_hdr = {"Authorization": f"Bearer {guest_b['access_token']}"}

    reg = await _register_device(http_client, owner["access_token"], name="Office Mac")
    dev_id = reg["device"]["id"]

    inv = (await http_client.post(f"/devices/{dev_id}/shares/invites", json={"max_uses": 5}, headers=owner_hdr)).json()
    acc_a = (await http_client.post(f"/shares/invites/{inv['token']}/accept", headers=guest_a_hdr)).json()
    acc_b = (await http_client.post(f"/shares/invites/{inv['token']}/accept", headers=guest_b_hdr)).json()
    share_a = acc_a["share"]["share_id"]
    share_b = acc_b["share"]["share_id"]

    # Device offline -> all collaborators show disconnected even if stale tunnel entries exist.
    router_pool.active_tunnels.append(
        ActiveRouterTunnel(
            tunnel_id="tun_a1",
            instance_id=dev_id,
            principal=format_share_principal(share_a, guest_a["user"]["id"], "web_1"),
            connections=2,
            online=True,
        )
    )
    offline_list = (await http_client.get(f"/devices/{dev_id}/shares", headers=owner_hdr)).json()
    by_share = {m["share_id"]: m for m in offline_list["shares"]}
    assert by_share[share_a]["connected"] is False
    assert by_share[share_a]["active_connections"] == 0
    assert by_share[share_b]["connected"] is False

    # Bring device online -> Guest A has 2 active connections across tunnels, Guest B has 0 connections.
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev_id,
        report=PresenceReport(
            device_id=dev_id,
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )
    router_pool.active_tunnels.extend(
        [
            ActiveRouterTunnel(
                tunnel_id="tun_a2",
                instance_id=dev_id,
                principal=format_share_principal(share_a, guest_a["user"]["id"], "ios_1"),
                connections=1,
                online=True,
            ),
            # Tunnel open on router but 0 live client connections -> not connected.
            ActiveRouterTunnel(
                tunnel_id="tun_b_idle",
                instance_id=dev_id,
                principal=format_share_principal(share_b, guest_b["user"]["id"], "web_2"),
                connections=0,
                online=True,
            ),
            # Different device -> must not leak into this device's collaborator status.
            ActiveRouterTunnel(
                tunnel_id="tun_other_dev",
                instance_id="dev_other",
                principal=format_share_principal(share_b, guest_b["user"]["id"], "web_3"),
                connections=3,
                online=True,
            ),
        ]
    )

    online_list = (await http_client.get(f"/devices/{dev_id}/shares", headers=owner_hdr)).json()
    by_share_on = {m["share_id"]: m for m in online_list["shares"]}
    assert by_share_on[share_a]["connected"] is True
    assert by_share_on[share_a]["active_connections"] == 3
    assert by_share_on[share_b]["connected"] is False
    assert by_share_on[share_b]["active_connections"] == 0
