from __future__ import annotations

import httpx

from aa_control.core.models import PresenceReport
from aa_control.core.utc import utc_now_iso


async def _register(client: httpx.AsyncClient, email: str) -> dict:
    resp = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": email.split("@")[0]},
    )
    assert resp.status_code == 200
    return resp.json()


async def test_admin_console_management_analytics_and_announcements(app, http_client: httpx.AsyncClient) -> None:
    admin = await _register(http_client, "boss@example.test")
    alice = await _register(http_client, "alice@example.test")
    admin_hdr = {"Authorization": f"Bearer {admin['access_token']}"}
    alice_hdr = {"Authorization": f"Bearer {alice['access_token']}"}

    # Member cannot access admin endpoints.
    assert (await http_client.get("/admin/analytics/live", headers=alice_hdr)).status_code == 403
    assert (await http_client.get("/admin/users", headers=alice_hdr)).status_code == 403

    # Alice registers an encrypted device and comes online.
    dev = (
        await http_client.post(
            "/devices/register",
            json={
                "name": "Alice MacBook",
                "platform": "macos",
                "mode_hint": "encrypted",
                "connector_version": "3.0.1",
                "e2e_public_key_hint": "Z" * 43,
            },
            headers=alice_hdr,
        )
    ).json()["device"]
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev["id"],
        report=PresenceReport(
            device_id=dev["id"],
            platform="macos",
            connector_version="3.0.1",
            mode_hint="encrypted",
            sent_at=utc_now_iso(),
            e2e_public_key_hint="Z" * 43,
        ),
    )

    # 1. Live analytics & daily trends.
    live = await http_client.get("/admin/analytics/live", headers=admin_hdr)
    assert live.status_code == 200
    live_data = live.json()
    assert live_data["total_users"] == 2
    assert live_data["admin_users"] == 1
    assert live_data["total_devices"] == 1
    assert live_data["online_devices"] == 1
    assert live_data["online_encrypted_devices"] == 1
    assert live_data["devices_by_platform"]["macos"] == 1
    assert live_data["postgres_ok"] is True
    assert live_data["redis_ok"] is True

    trends = await http_client.get("/admin/analytics/trends?days=7&tz=Asia/Shanghai", headers=admin_hdr)
    assert trends.status_code == 200
    trends_data = trends.json()
    assert len(trends_data["series"]) == 7
    assert sum(p["new_users"] for p in trends_data["series"]) == 2
    assert sum(p["new_devices"] for p in trends_data["series"]) == 1
    assert any(v["key"] == "3.0.1" and v["count"] == 1 for v in trends_data["connector_versions"])

    # 2. Service runtime info & system settings + announcement.
    svc_info = await http_client.get("/admin/service", headers=admin_hdr)
    assert svc_info.status_code == 200
    assert svc_info.json()["version"] == "3.0.0"

    assert (await http_client.get("/announcement")).json()["announcement"] is None
    updated_settings = await http_client.patch(
        "/admin/settings",
        json={
            "registration_open": False,
            "announcement": {"enabled": True, "markdown": "Planned maintenance at 02:00 UTC"},
        },
        headers=admin_hdr,
    )
    assert updated_settings.status_code == 200
    assert updated_settings.json()["registration_open"] is False
    pub_ann = (await http_client.get("/announcement")).json()["announcement"]
    assert pub_ann is not None and "02:00 UTC" in pub_ann["markdown"]

    # Public registration is now closed!
    closed_reg = await http_client.post(
        "/auth/register",
        json={"email": "blocked@example.test", "password": "password-1234", "display_name": "Blocked"},
    )
    assert closed_reg.status_code == 403

    # Admin can still create a user directly.
    created = await http_client.post(
        "/admin/users",
        json={"email": "bob@example.test", "password": "password-1234", "display_name": "Bob", "role": "member"},
        headers=admin_hdr,
    )
    assert created.status_code == 201
    bob = created.json()

    # 3. Users list, self-protection guard, disable revokes refresh token, delete user.
    users_res = await http_client.get("/admin/users?q=alice", headers=admin_hdr)
    assert users_res.status_code == 200
    assert users_res.json()["total"] == 1
    assert users_res.json()["users"][0]["online_device_count"] == 1

    # Admin cannot demote or disable self.
    assert (
        await http_client.patch(
            f"/admin/users/{admin['user']['id']}",
            json={"role": "member"},
            headers=admin_hdr,
        )
    ).status_code == 409
    assert (
        await http_client.patch(
            f"/admin/users/{admin['user']['id']}",
            json={"disabled": True},
            headers=admin_hdr,
        )
    ).status_code == 409

    # Disabling Alice invalidates her refresh token and access token.
    dis = await http_client.patch(f"/admin/users/{alice['user']['id']}", json={"disabled": True}, headers=admin_hdr)
    assert dis.status_code == 200
    assert dis.json()["disabled"] is True
    assert (await http_client.post("/auth/refresh", json={"refresh_token": alice["refresh_token"]})).status_code == 401
    assert (await http_client.get("/auth/me", headers=alice_hdr)).status_code == 401

    # 4. Fleet devices view + force unbind + audit trail.
    devs = await http_client.get("/admin/devices?presence=online&mode=encrypted", headers=admin_hdr)
    assert devs.status_code == 200
    assert devs.json()["total"] == 1
    assert devs.json()["devices"][0]["id"] == dev["id"]

    unbind = await http_client.delete(f"/admin/devices/{dev['id']}", headers=admin_hdr)
    assert unbind.status_code == 200
    assert (await http_client.get("/admin/devices", headers=admin_hdr)).json()["total"] == 0

    # Delete Bob.
    assert (await http_client.delete(f"/admin/users/{bob['id']}", headers=admin_hdr)).status_code == 200

    # Audit logs recorded admin actions.
    audit = await http_client.get("/admin/audit-logs?action=admin.", headers=admin_hdr)
    assert audit.status_code == 200
    actions = {entry["action"] for entry in audit.json()["logs"]}
    assert "admin.settings.update" in actions
    assert "admin.user.create" in actions
    assert "admin.device.delete" in actions
