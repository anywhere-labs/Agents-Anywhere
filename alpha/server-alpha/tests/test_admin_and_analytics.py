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
    empty_ann = await http_client.patch(
        "/admin/settings",
        json={"announcement": {"enabled": True, "markdown": "   "}},
        headers=admin_hdr,
    )
    assert empty_ann.status_code == 422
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
    first_published_at = pub_ann["published_at"]

    # Saving unchanged announcement preserves published_at; changing content bumps published_at.
    same_ann = await http_client.patch(
        "/admin/settings",
        json={"announcement": {"enabled": True, "markdown": "Planned maintenance at 02:00 UTC"}},
        headers=admin_hdr,
    )
    assert same_ann.status_code == 200
    assert same_ann.json()["announcement"]["published_at"] == first_published_at

    edited_ann = await http_client.patch(
        "/admin/settings",
        json={"announcement": {"enabled": True, "markdown": "Maintenance moved to 03:00 UTC"}},
        headers=admin_hdr,
    )
    assert edited_ann.status_code == 200
    second_published_at = edited_ann.json()["announcement"]["published_at"]
    assert second_published_at > first_published_at
    assert (await http_client.get("/announcement")).json()["announcement"]["published_at"] == second_published_at

    # Cross-device read sync: unauthenticated & invalid-token requests still succeed with read_at=None,
    # authenticated POST /announcement/read persists read_at monotonically and surfaces on GET /announcement.
    bad_tok_ann = await http_client.get("/announcement", headers={"Authorization": "Bearer expired-bad-token"})
    assert bad_tok_ann.status_code == 200
    assert bad_tok_ann.json()["announcement"]["published_at"] == second_published_at
    assert bad_tok_ann.json()["read_at"] is None

    ack = await http_client.post(
        "/announcement/read",
        json={"published_at": second_published_at},
        headers=admin_hdr,
    )
    assert ack.status_code == 200
    assert ack.json()["read_at"] == second_published_at

    # Older timestamp never regresses read_at.
    stale_ack = await http_client.post(
        "/announcement/read",
        json={"published_at": first_published_at},
        headers=admin_hdr,
    )
    assert stale_ack.status_code == 200
    assert stale_ack.json()["read_at"] == second_published_at

    authed_ann = await http_client.get("/announcement", headers=admin_hdr)
    assert authed_ann.status_code == 200
    assert authed_ann.json()["read_at"] == second_published_at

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


async def test_admin_search_detail_pagination_rollups_and_prewarm(app, http_client: httpx.AsyncClient) -> None:
    from datetime import UTC, datetime, timedelta

    from sqlalchemy import insert

    from aa_control.infra.db import schema

    admin = await _register(http_client, "ops-lead@example.test")
    alice = await _register(http_client, "alice.chen@example.test")
    bob = await _register(http_client, "bob.lin@example.test")
    admin_hdr = {"Authorization": f"Bearer {admin['access_token']}"}
    alice_hdr = {"Authorization": f"Bearer {alice['access_token']}"}
    bob_hdr = {"Authorization": f"Bearer {bob['access_token']}"}

    # Link an OAuth email alias for Bob and register clients/devices/policies.
    now_dt = datetime.now(UTC)
    now_iso = utc_now_iso()
    async with app.state.engine.begin() as conn:
        await conn.execute(
            insert(schema.oauth_accounts).values(
                provider="github",
                subject="gh_bob_99",
                user_id=bob["user"]["id"],
                email="bob-sso@corp.example",
                display_name="Bob Corp",
                created_at=now_iso,
                updated_at=now_iso,
            )
        )
        await conn.execute(
            insert(schema.clients).values(
                id="cli_alice_web",
                user_id=alice["user"]["id"],
                platform="web",
                label="Chrome",
                created_at=now_iso,
                last_seen_at=now_iso,
            )
        )
        await conn.execute(
            insert(schema.clients).values(
                id="cli_bob_desktop",
                user_id=bob["user"]["id"],
                platform="desktop",
                label="macOS App",
                created_at=now_iso,
                last_seen_at=now_iso,
            )
        )
        # Seed a backdated cohort user (10 days ago) with return activity 2 days later for retention verification.
        cohort_ts = (now_dt - timedelta(days=10)).isoformat().replace("+00:00", "Z")
        return_ts = (now_dt - timedelta(days=6)).isoformat().replace("+00:00", "Z")
        await conn.execute(
            insert(schema.users).values(
                id="usr_cohort_seed",
                password_hash="!",
                role="member",
                disabled=0,
                email="cohort@example.test",
                display_name="Cohort Member",
                created_at=cohort_ts,
                updated_at=cohort_ts,
            )
        )
        await conn.execute(
            insert(schema.audit_logs).values(
                id="aud_cohort_ret",
                user_id="usr_cohort_seed",
                actor="user:usr_cohort_seed",
                action="tunnel.open",
                metadata_json="{}",
                created_at=return_ts,
            )
        )

    # Alice registers 2 devices (1 online, 1 offline); Bob registers 1 offline device.
    dev_a1 = (
        await http_client.post(
            "/devices/register",
            json={
                "name": "Alice Pro",
                "platform": "macos",
                "mode_hint": "encrypted",
                "connector_version": "3.0.2",
                "e2e_public_key_hint": "A" * 43,
            },
            headers=alice_hdr,
        )
    ).json()["device"]
    await http_client.post(
        "/devices/register",
        json={"name": "Alice Linux", "platform": "linux", "mode_hint": "normal", "connector_version": "3.0.2"},
        headers=alice_hdr,
    )
    await http_client.post(
        "/devices/register",
        json={"name": "Bob Box", "platform": "windows", "mode_hint": "normal", "connector_version": "3.0.1"},
        headers=bob_hdr,
    )
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev_a1["id"],
        report=PresenceReport(
            device_id=dev_a1["id"],
            platform="macos",
            connector_version="3.0.2",
            mode_hint="encrypted",
            sent_at=utc_now_iso(),
        ),
    )

    # Set a preview policy for Alice.
    prv_pol = await http_client.put(
        f"/admin/previews/policies/{alice['user']['id']}",
        json={"allow_public": True, "max_active": 8},
        headers=admin_hdr,
    )
    assert prv_pol.status_code == 200

    # 1. Lightweight search: exact ID, email prefix, and linked OAuth email!
    by_id = await http_client.get(f"/admin/users/search?q={alice['user']['id']}", headers=admin_hdr)
    assert by_id.status_code == 200
    assert by_id.json()["users"][0]["id"] == alice["user"]["id"]
    assert by_id.json()["users"][0]["matched_via"] == "id"

    by_oauth = await http_client.get("/admin/users/search?q=bob-sso@corp", headers=admin_hdr)
    assert by_oauth.status_code == 200
    assert len(by_oauth.json()["users"]) == 1
    assert by_oauth.json()["users"][0]["id"] == bob["user"]["id"]
    assert by_oauth.json()["users"][0]["matched_via"] == "oauth_email"

    # 2. User sorting (`devices_desc`) and detail bundle inspector.
    sorted_devs = await http_client.get("/admin/users?sort=devices_desc", headers=admin_hdr)
    assert sorted_devs.status_code == 200
    assert sorted_devs.json()["users"][0]["id"] == alice["user"]["id"]
    assert sorted_devs.json()["users"][0]["device_count"] == 2

    detail = await http_client.get(f"/admin/users/{bob['user']['id']}", headers=admin_hdr)
    assert detail.status_code == 200
    detail_data = detail.json()
    assert detail_data["user"]["id"] == bob["user"]["id"]
    assert detail_data["oauth_accounts"][0]["email"] == "bob-sso@corp.example"
    assert detail_data["client_platforms"]["desktop"] == 1
    assert len(detail_data["recent_devices"]) == 1

    # 3. Cross-page filters: devices by user_id + presence pagination, audit logs by email query, previews policy by user_id.
    alice_devs = await http_client.get(
        f"/admin/devices?user_id={alice['user']['id']}&presence=offline",
        headers=admin_hdr,
    )
    assert alice_devs.status_code == 200
    assert alice_devs.json()["total"] == 1
    assert alice_devs.json()["online_total"] == 1
    assert alice_devs.json()["devices"][0]["name"] == "Alice Linux"

    audit_by_email = await http_client.get("/admin/audit-logs?q=alice.chen", headers=admin_hdr)
    assert audit_by_email.status_code == 200
    assert audit_by_email.json()["total"] >= 1

    pol_filtered = await http_client.get(
        f"/admin/previews/policies?user_id={alice['user']['id']}",
        headers=admin_hdr,
    )
    assert pol_filtered.status_code == 200
    assert len(pol_filtered.json()["policies"]) == 1
    assert pol_filtered.json()["policies"][0]["user_id"] == alice["user"]["id"]

    # 4. Analytics live cache hit + fresh bypass + live Redis online overlay + client platform distribution.
    live1 = (await http_client.get("/admin/analytics/live", headers=admin_hdr)).json()
    assert live1["cache_hit"] is False
    assert live1["total_users"] == 4
    assert live1["users_with_devices"] == 2
    assert live1["online_devices"] == 1
    assert live1["online_encrypted_devices"] == 1
    assert live1["clients_by_platform"]["web"] == 4
    assert live1["clients_by_platform"]["desktop"] == 1

    live2 = (await http_client.get("/admin/analytics/live", headers=admin_hdr)).json()
    assert live2["cache_hit"] is True
    assert live2["cached_at"] == live1["cached_at"]

    live_fresh = (await http_client.get("/admin/analytics/live?fresh=true", headers=admin_hdr)).json()
    assert live_fresh["cache_hit"] is False
    assert live_fresh["cache_source"] == "live"

    # 5. Analytics trends: daily rollups populated -> cached -> fresh reuses closed historical rollups!
    t1 = (await http_client.get("/admin/analytics/trends?days=14&tz=Asia/Shanghai", headers=admin_hdr)).json()
    assert t1["cache_hit"] is False
    assert len(t1["series"]) == 14
    assert t1["series"][-1]["cumulative_users"] == 4
    assert t1["series"][-1]["cumulative_devices"] == 3
    assert len(t1["hourly_activity"]) == 24
    assert len(t1["retention"]) == 6
    assert t1["rollup_days_computed"] == 28
    assert t1["rollup_days_reused"] == 0

    t2 = (await http_client.get("/admin/analytics/trends?days=14&tz=Asia/Shanghai", headers=admin_hdr)).json()
    assert t2["cache_hit"] is True

    t_fresh = (
        await http_client.get("/admin/analytics/trends?days=14&tz=Asia/Shanghai&fresh=true", headers=admin_hdr)
    ).json()
    assert t_fresh["cache_hit"] is False
    # 27 closed historical days reused from analytics_daily_rollups; only today recomputed!
    assert t_fresh["rollup_days_reused"] == 27
    assert t_fresh["rollup_days_computed"] == 1

    # 6. Prewarm worker populates Redis with cache_source == "prewarm" and records last_prewarm_at.
    prewarmer = app.state.analytics_prewarm_worker
    assert await prewarmer.prewarm_live_once() is True
    warmed_slices = await prewarmer.prewarm_trends_once()
    assert warmed_slices >= 4

    live_prewarmed = (await http_client.get("/admin/analytics/live", headers=admin_hdr)).json()
    assert live_prewarmed["cache_hit"] is True
    assert live_prewarmed["cache_source"] == "prewarm"
    assert live_prewarmed["last_prewarm_at"] is not None

    trends_prewarmed = (
        await http_client.get("/admin/analytics/trends?days=14&tz=Asia/Shanghai", headers=admin_hdr)
    ).json()
    assert trends_prewarmed["cache_hit"] is True
    assert trends_prewarmed["cache_source"] == "prewarm"
