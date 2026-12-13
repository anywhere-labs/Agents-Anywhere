from __future__ import annotations

import uuid

import httpx
import pytest

from aa_control.core.errors import UnauthenticatedError
from aa_control.core.models import (
    ListSessionsRequest,
    NormalDeviceSummary,
    OpenTunnelRequest,
    PairingRevealRequest,
    PairingStartRequest,
    PairingStatusRequest,
    PresenceProjectDigest,
    PresenceReport,
    PresenceSessionDigest,
)
from aa_control.core.utc import utc_now_iso

VALID_E2E_KEY = "A" * 43


async def _register_user(client: httpx.AsyncClient, email: str) -> dict:
    resp = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": "Tester"},
    )
    assert resp.status_code == 200
    return resp.json()


async def test_device_registration_constraints_and_uuid_conflict(http_client: httpx.AsyncClient) -> None:
    u = await _register_user(http_client, "devowner@example.test")
    hdr = {"Authorization": f"Bearer {u['access_token']}"}

    # Missing mode_hint MUST be rejected (no default!).
    no_mode = await http_client.post(
        "/devices/register",
        json={"name": "No Mode", "platform": "macos"},
        headers=hdr,
    )
    assert no_mode.status_code == 422

    # Encrypted mode without e2e_public_key_hint MUST be rejected.
    no_key = await http_client.post(
        "/devices/register",
        json={"name": "Enc Missing Key", "platform": "macos", "mode_hint": "encrypted"},
        headers=hdr,
    )
    assert no_key.status_code == 422

    # Client-generated UUID accepted; duplicate UUID returns 409 device_id_conflict.
    dev_uuid = str(uuid.uuid4())
    ok = await http_client.post(
        "/devices/register",
        json={
            "device_id": dev_uuid,
            "name": "Mac Studio",
            "platform": "macos",
            "mode_hint": "encrypted",
            "e2e_public_key_hint": VALID_E2E_KEY,
        },
        headers=hdr,
    )
    assert ok.status_code == 200
    assert ok.json()["device"]["id"] == dev_uuid

    conflict = await http_client.post(
        "/devices/register",
        json={
            "device_id": dev_uuid,
            "name": "Duplicate",
            "platform": "linux",
            "mode_hint": "normal",
        },
        headers=hdr,
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "device_id_conflict"


async def test_encrypted_privacy_redline_and_normal_redis_digest_cache(app, http_client, router_pool) -> None:
    u = await _register_user(http_client, "cache@example.test")
    uid = u["user"]["id"]
    hdr = {"Authorization": f"Bearer {u['access_token']}"}

    # Register one normal device and one encrypted device.
    norm = (
        await http_client.post(
            "/devices/register",
            json={"name": "Normal Mac", "platform": "macos", "mode_hint": "normal"},
            headers=hdr,
        )
    ).json()["device"]
    enc = (
        await http_client.post(
            "/devices/register",
            json={
                "name": "Encrypted Mac",
                "platform": "macos",
                "mode_hint": "encrypted",
                "e2e_public_key_hint": VALID_E2E_KEY,
            },
            headers=hdr,
        )
    ).json()["device"]

    device_svc = app.state.device_service
    fanout_svc = app.state.fanout_service
    redis_store = app.state.redis_store

    # Send presence for normal device WITH summary, projects, sessions.
    await device_svc.handle_presence_report(
        authenticated_device_id=norm["id"],
        report=PresenceReport(
            device_id=norm["id"],
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
            summary=NormalDeviceSummary(runtimes=["codex"], active_sessions=1, pending_approvals=0),
            projects=[PresenceProjectDigest(id="p1", cwd="/repo/aa", name="aa")],
            sessions=[PresenceSessionDigest(id="codex:s1", agent_id="codex", cwd="/repo/aa", title="Fix bug")],
        ),
    )

    # Even if a buggy encrypted device sends summary/projects/sessions, server MUST strip and NEVER cache them!
    enc_rec = await device_svc.handle_presence_report(
        authenticated_device_id=enc["id"],
        report=PresenceReport(
            device_id=enc["id"],
            platform="macos",
            connector_version="3.0.0",
            mode_hint="encrypted",
            sent_at=utc_now_iso(),
            e2e_public_key_hint=VALID_E2E_KEY,
            summary=NormalDeviceSummary(runtimes=["claude"], active_sessions=3, pending_approvals=1),
            projects=[PresenceProjectDigest(id="p2", cwd="/secret", name="secret")],
            sessions=[PresenceSessionDigest(id="claude:secret", title="Top Secret")],
        ),
    )
    assert enc_rec.summary is None
    assert await redis_store.get_normal_device_digest(user_id=uid, device_id=enc["id"]) is None
    assert await redis_store.get_normal_device_digest(user_id=uid, device_id=norm["id"]) is not None

    # Normal device goes briefly offline -> list_sessions_once serves cached Redis digest with status="offline",
    # encrypted device returns status="encrypted" with value=None!
    await device_svc.mark_device_offline(norm["id"])
    res = await fanout_svc.list_sessions_once(user_id=uid, req=ListSessionsRequest(), via="client")
    by_id = {r.device_id: r for r in res.results}
    assert by_id[enc["id"]].status == "encrypted"
    assert by_id[enc["id"]].value is None
    assert by_id[norm["id"]].status == "offline"
    assert by_id[norm["id"]].value is not None
    assert by_id[norm["id"]].value.sessions[0].title == "Fix bug"
    assert by_id[norm["id"]].value.projects == ["/repo/aa"]

    # Switching normal device to encrypted via PATCH immediately purges its Redis digest cache!
    patch_res = await http_client.patch(
        f"/devices/{norm['id']}",
        json={"mode_hint": "encrypted", "e2e_public_key_hint": VALID_E2E_KEY},
        headers=hdr,
    )
    assert patch_res.status_code == 200
    assert patch_res.json()["device"]["mode_hint"] == "encrypted"
    assert await redis_store.get_normal_device_digest(user_id=uid, device_id=norm["id"]) is None


async def test_tunnels_and_sas_pairing_relay(app, http_client, router_pool) -> None:
    u = await _register_user(http_client, "sas@example.test")
    uid = u["user"]["id"]
    hdr = {"Authorization": f"Bearer {u['access_token']}"}

    enc = (
        await http_client.post(
            "/devices/register",
            json={
                "name": "Secure Box",
                "platform": "linux",
                "mode_hint": "encrypted",
                "e2e_public_key_hint": VALID_E2E_KEY,
            },
            headers=hdr,
        )
    ).json()["device"]

    device_svc = app.state.device_service
    tunnel_svc = app.state.tunnel_service

    await device_svc.handle_presence_report(
        authenticated_device_id=enc["id"],
        report=PresenceReport(
            device_id=enc["id"],
            platform="linux",
            connector_version="3.0.0",
            mode_hint="encrypted",
            sent_at=utc_now_iso(),
            e2e_public_key_hint=VALID_E2E_KEY,
        ),
    )

    # SAS pairing relay forwards to DeviceAdmin and never invents a sas_code.
    started = await device_svc.pairing_start(
        user_id=uid,
        device_id=enc["id"],
        req=PairingStartRequest(
            pairing_id="pair_1",
            c_pub="C" * 43,
            client_label="My Browser",
            commit="D" * 43,
            platform="web",
        ),
        actor=f"user:{uid}/client:c1",
    )
    assert started.status == "awaiting_allow"

    revealed = await device_svc.pairing_reveal(
        user_id=uid,
        device_id=enc["id"],
        req=PairingRevealRequest(pairing_id="pair_1", nonce_c="E" * 43),
    )
    assert revealed.status == "awaiting_approval"
    assert revealed.d_pub == "A" * 43

    polled = await device_svc.pairing_status(
        user_id=uid,
        device_id=enc["id"],
        req=PairingStatusRequest(pairing_id="pair_1"),
    )
    assert polled.pairing_id == "pair_1"

    # Open & revoke tunnel.
    opened = await tunnel_svc.open_tunnel(
        user_id=uid,
        client_id="c1",
        req=OpenTunnelRequest(device_id=enc["id"]),
    )
    assert opened.mode == "encrypted"
    assert opened.credential.startswith("mtun_e2e.")

    revoked = await tunnel_svc.revoke_tunnel(
        user_id=uid,
        device_id=enc["id"],
        tunnel_id=opened.tunnel_id,
        actor=f"user:{uid}/client:c1",
    )
    assert revoked.ok is True
    assert revoked.revoked is True
    assert revoked.device_notified is True


async def test_device_color_persists_across_register_patch_presence_and_control_rpc(app, http_client) -> None:
    u = await _register_user(http_client, "devcolor@example.test")
    uid = u["user"]["id"]
    hdr = {"Authorization": f"Bearer {u['access_token']}"}

    # Register with explicit color
    reg = await http_client.post(
        "/devices/register",
        json={"name": "Color Mac", "color": "violet", "platform": "macos", "mode_hint": "normal"},
        headers=hdr,
    )
    assert reg.status_code == 200
    dev = reg.json()["device"]
    assert dev["color"] == "violet"

    device_svc = app.state.device_service

    # Presence report with color=None MUST NOT clobber persisted server color
    after_null_presence = await device_svc.handle_presence_report(
        authenticated_device_id=dev["id"],
        report=PresenceReport(
            device_id=dev["id"],
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )
    assert after_null_presence.color == "violet"

    # Presence report with explicit new color updates persisted server color
    after_amber_presence = await device_svc.handle_presence_report(
        authenticated_device_id=dev["id"],
        report=PresenceReport(
            device_id=dev["id"],
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
            color="amber",
        ),
    )
    assert after_amber_presence.color == "amber"

    # PATCH /devices/{id} updates color and supports clear_color
    patched = await http_client.patch(f"/devices/{dev['id']}", json={"color": "rose"}, headers=hdr)
    assert patched.status_code == 200
    assert patched.json()["device"]["color"] == "rose"

    # Control service set_device_color persists and accepts None to clear
    updated_rpc = await device_svc.set_device_color(
        user_id=uid,
        device_id=dev["id"],
        color="blue",
        actor=f"user:{uid}/client:c1",
    )
    assert updated_rpc.color == "blue"

    listed = await device_svc.list_devices(uid)
    assert listed[0].color == "blue"

    cleared = await device_svc.set_device_color(
        user_id=uid,
        device_id=dev["id"],
        color=None,
        actor=f"user:{uid}/client:c1",
    )
    assert cleared.color is None

    # Presence report with clear_color=True clears persisted color
    await device_svc.set_device_color(
        user_id=uid,
        device_id=dev["id"],
        color="emerald",
        actor=f"user:{uid}/client:c1",
    )
    cleared_via_presence = await device_svc.handle_presence_report(
        authenticated_device_id=dev["id"],
        report=PresenceReport(
            device_id=dev["id"],
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
            clear_color=True,
        ),
    )
    assert cleared_via_presence.color is None

    # GET /devices/{id} and POST /devices/router-token both return authoritative name & color after rename
    await device_svc.rename_device(
        user_id=uid,
        device_id=dev["id"],
        name="Renamed Studio Mac",
        actor=f"user:{uid}/client:c1",
    )
    await device_svc.set_device_color(
        user_id=uid,
        device_id=dev["id"],
        color="violet",
        actor=f"user:{uid}/client:c1",
    )
    fetched = await http_client.get(f"/devices/{dev['id']}", headers=hdr)
    assert fetched.status_code == 200
    assert fetched.json()["device"]["name"] == "Renamed Studio Mac"
    assert fetched.json()["device"]["color"] == "violet"

    rtok = await http_client.post(
        "/devices/router-token",
        json={"device_id": dev["id"], "device_secret": reg.json()["device_secret"]},
    )
    assert rtok.status_code == 200
    assert rtok.json()["device_name"] == "Renamed Studio Mac"
    assert rtok.json()["device_color"] == "violet"


async def test_delete_device_pushes_force_logout_and_revokes_presence(app, http_client, router_pool) -> None:
    u = await _register_user(http_client, "forcelogout@example.test")
    uid = u["user"]["id"]
    hdr = {"Authorization": f"Bearer {u['access_token']}"}

    reg = await http_client.post(
        "/devices/register",
        json={"name": "Workstation", "platform": "macos", "mode_hint": "normal"},
        headers=hdr,
    )
    assert reg.status_code == 200
    dev_id = reg.json()["device"]["id"]

    device_svc = app.state.device_service
    await device_svc.handle_presence_report(
        authenticated_device_id=dev_id,
        report=PresenceReport(
            device_id=dev_id,
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )

    router_pool.calls.clear()
    deleted = await http_client.delete(f"/devices/{dev_id}", headers=hdr)
    assert deleted.status_code == 200
    assert deleted.json() == {"ok": True}

    force_calls = [
        c
        for c in router_pool.calls
        if c.device_id == dev_id and c.service == "aa.v3.DeviceAdmin" and c.method == "force_logout"
    ]
    assert len(force_calls) == 1
    assert force_calls[0].payload == {"reason": "remote_logout"}

    # Subsequent presence heartbeat from the deleted device must fail with UnauthenticatedError.
    with pytest.raises(UnauthenticatedError):
        await device_svc.handle_presence_report(
            authenticated_device_id=dev_id,
            report=PresenceReport(
                device_id=dev_id,
                platform="macos",
                connector_version="3.0.0",
                mode_hint="normal",
                sent_at=utc_now_iso(),
            ),
        )

    # Admin force_delete_device must also push force_logout and succeed even when the push fails.
    reg2 = await http_client.post(
        "/devices/register",
        json={"name": "Admin-Target", "platform": "linux", "mode_hint": "normal"},
        headers=hdr,
    )
    assert reg2.status_code == 200
    dev2_id = reg2.json()["device"]["id"]
    await device_svc.handle_presence_report(
        authenticated_device_id=dev2_id,
        report=PresenceReport(
            device_id=dev2_id,
            platform="linux",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )

    def _boom(method: str, _payload: dict) -> dict:
        raise RuntimeError(f"simulated {method} error")

    router_pool.admin_handlers[dev2_id] = _boom
    router_pool.calls.clear()
    ok = await app.state.admin_service.force_delete_device(device_id=dev2_id, admin_user_id="adm_1")
    assert ok is True
    admin_force_calls = [
        c
        for c in router_pool.calls
        if c.device_id == dev2_id and c.service == "aa.v3.DeviceAdmin" and c.method == "force_logout"
    ]
    assert len(admin_force_calls) == 1
    assert admin_force_calls[0].payload == {"reason": "admin_remote_logout"}
    assert await device_svc.list_devices(uid) == []


def test_fanout_and_presence_preserve_archived_and_hidden_session_flags() -> None:
    from aa_control.core.models import PresenceSessionDigest
    from aa_control.services.device_service import _presence_to_digest
    from aa_control.services.fanout_service import _normalize_aap_sessions

    normalized = _normalize_aap_sessions(
        device_id="dev_1",
        raw_sessions={
            "sessions": [
                {
                    "id": "codex:s1",
                    "title": "Hidden by user",
                    "agent": {"id": "codex"},
                    "cwd": "/work/alpha",
                    "status": "idle",
                    "updated_at": "2026-12-12T00:00:00Z",
                    "ext": {"aa/archived": True, "aa/pinned": False},
                },
                {
                    "id": "codex:s2",
                    "title": "System hidden",
                    "agent": {"id": "codex"},
                    "cwd": "/work/beta",
                    "status": "idle",
                    "updated_at": "2026-12-12T00:00:00Z",
                    "ext": {"aa/hidden": True},
                },
            ]
        },
        raw_projects=None,
    )
    assert normalized.sessions[0].archived is True
    assert normalized.sessions[0].hidden is False
    assert normalized.sessions[1].hidden is True
    assert normalized.projects == []

    digest = _presence_to_digest(
        "dev_1",
        PresenceReport(
            device_id="dev_1",
            platform="macos",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at="2026-12-12T00:00:00Z",
            sessions=[
                PresenceSessionDigest(
                    id="codex:s1",
                    agent_id="codex",
                    cwd="/work/alpha",
                    title="Hidden by user",
                    archived=True,
                    pinned=False,
                    updated_at="2026-12-12T00:00:00Z",
                )
            ],
        ),
    )
    assert digest is not None
    assert digest.sessions[0].archived is True

