from __future__ import annotations

import httpx


async def _register(client: httpx.AsyncClient, email: str) -> dict:
    resp = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": email.split("@")[0]},
    )
    assert resp.status_code == 200
    return resp.json()


async def test_previews_policy_frps_plugin_and_host_only_gateway_auth(http_client: httpx.AsyncClient) -> None:
    admin = await _register(http_client, "admin@example.test")
    member = await _register(http_client, "member@example.test")
    admin_hdr = {"Authorization": f"Bearer {admin['access_token']}"}
    member_hdr = {"Authorization": f"Bearer {member['access_token']}"}

    # Member obtains a `device`-tier token (as Connector does) and registers a device.
    started = (await http_client.post("/auth/device/start", json={"access_level": "device"})).json()
    assert (
        await http_client.post("/auth/device/claim", json={"user_code": started["user_code"]}, headers=member_hdr)
    ).status_code == 200
    dev_tok = (await http_client.post("/auth/device/poll", json={"device_code": started["device_code"]})).json()
    dev_hdr = {"Authorization": f"Bearer {dev_tok['access_token']}"}

    device = (
        await http_client.post(
            "/devices/register",
            json={"name": "Dev Laptop", "platform": "macos", "mode_hint": "normal"},
            headers=dev_hdr,
        )
    ).json()["device"]

    # 1. Default policy allows `private` previews, forbids `public` previews.
    pub_denied = await http_client.post(
        "/previews",
        json={"local_port": 3000, "local_host": "127.0.0.1", "visibility": "public"},
        headers={**dev_hdr, "X-AA-Device-Id": device["id"]},
    )
    assert pub_denied.status_code == 403
    assert pub_denied.json()["code"] == "preview_public_forbidden"

    priv_res = await http_client.post(
        "/previews",
        json={"local_port": 3000, "local_host": "127.0.0.1", "visibility": "private", "title": "Next.js"},
        headers={**dev_hdr, "X-AA-Device-Id": device["id"]},
    )
    assert priv_res.status_code == 201, priv_res.text
    grant = priv_res.json()
    assert grant["subdomain"].startswith("p-")
    assert grant["url"] == f"https://{grant['subdomain']}.aa-preview.test"
    assert grant["frp_server_addr"] == "frp.aa-preview.test:7000"
    assert grant["preview_ticket"].startswith("aaprv_")

    # 2. frps HTTP plugin verification (requires X-AA-Frps-Secret).
    frps_hdr = {"X-AA-Frps-Secret": "frps-test-secret"}
    no_secret = await http_client.post("/internal/frps/handler", json={"op": "Login", "content": {}})
    assert no_secret.status_code == 403

    bad_ticket = await http_client.post(
        "/internal/frps/handler",
        json={"op": "Login", "content": {"metas": {"preview_id": grant["preview_id"], "preview_ticket": "wrong"}}},
        headers=frps_hdr,
    )
    assert bad_ticket.status_code == 200
    assert bad_ticket.json()["reject"] is True

    good_login = await http_client.post(
        "/internal/frps/handler",
        json={
            "op": "Login",
            "content": {"metas": {"preview_id": grant["preview_id"], "preview_ticket": grant["preview_ticket"]}},
        },
        headers=frps_hdr,
    )
    assert good_login.json() == {"reject": False, "unchange": True}

    # Path-secret variant used by frps 0.61 `[[httpPlugins]]` (no custom header support).
    bad_path_secret = await http_client.post(
        "/internal/frps/handler/wrong-secret",
        json={"op": "Login", "content": {}},
    )
    assert bad_path_secret.status_code == 403
    good_path_secret = await http_client.post(
        "/internal/frps/handler/frps-test-secret",
        json={
            "op": "Login",
            "content": {"metas": {"preview_id": grant["preview_id"], "preview_ticket": grant["preview_ticket"]}},
        },
    )
    assert good_path_secret.status_code == 200
    assert good_path_secret.json() == {"reject": False, "unchange": True}

    # NewProxy rejects non-http or mismatched subdomain, accepts exact match.
    bad_sub = await http_client.post(
        "/internal/frps/handler",
        json={
            "op": "NewProxy",
            "content": {
                "proxy_type": "http",
                "subdomain": "hijacked-sub",
                "user": {"metas": {"preview_id": grant["preview_id"]}},
            },
        },
        headers=frps_hdr,
    )
    assert bad_sub.json()["reject"] is True

    bad_type = await http_client.post(
        "/internal/frps/handler",
        json={
            "op": "NewProxy",
            "content": {
                "proxy_type": "tcp",
                "subdomain": grant["subdomain"],
                "user": {"metas": {"preview_id": grant["preview_id"]}},
            },
        },
        headers=frps_hdr,
    )
    assert bad_type.json()["reject"] is True

    good_proxy = await http_client.post(
        "/internal/frps/handler",
        json={
            "op": "NewProxy",
            "content": {
                "proxy_type": "http",
                "subdomain": grant["subdomain"],
                "user": {"metas": {"preview_id": grant["preview_id"]}},
            },
        },
        headers=frps_hdr,
    )
    assert good_proxy.json() == {"reject": False, "unchange": True}

    # 3. Private preview `__Host-aa_preview` gateway auth exchange.
    host_header = f"{grant['subdomain']}.aa-preview.test"
    unauth_check = await http_client.get(
        "/internal/previews/check",
        headers={**frps_hdr, "X-Forwarded-Host": host_header},
    )
    assert unauth_check.status_code == 401

    # Member issues single-use 60s code (requires `full` session!).
    code_res = await http_client.post(
        f"/previews/{grant['preview_id']}/auth-code",
        json={"next_path": "/dashboard"},
        headers=member_hdr,
    )
    assert code_res.status_code == 200
    code = code_res.json()["code"]

    # Gateway verifies code once and obtains signed host-only cookie value.
    exchanged = await http_client.post(
        "/internal/previews/verify-code",
        json={"code": code, "subdomain": grant["subdomain"]},
        headers=frps_hdr,
    )
    assert exchanged.status_code == 200
    cookie_val = exchanged.json()["cookie_value"]
    assert exchanged.json()["cookie_name"] == "__Host-aa_preview"

    # Reusing the same 60s code MUST fail!
    replay = await http_client.post(
        "/internal/previews/verify-code",
        json={"code": code, "subdomain": grant["subdomain"]},
        headers=frps_hdr,
    )
    assert replay.status_code == 401

    # Valid cookie grants access to THIS preview subdomain.
    ok_check = await http_client.get(
        "/internal/previews/check",
        headers={
            **frps_hdr,
            "X-Forwarded-Host": host_header,
            "Cookie": f"__Host-aa_preview={cookie_val}",
        },
    )
    assert ok_check.status_code == 200
    assert ok_check.headers["X-AA-Preview-Id"] == grant["preview_id"]

    # 3b. Caddy gateway `/__aa/auth` callback exchanges code, sets `__Host-aa_preview` cookie, and 302 redirects.
    cb_code_res = await http_client.post(
        f"/previews/{grant['preview_id']}/auth-code",
        json={"next_path": "/app/settings"},
        headers=member_hdr,
    )
    assert cb_code_res.status_code == 200
    cb_code = cb_code_res.json()["code"]
    cb_res = await http_client.get(
        f"/__aa/auth?code={cb_code}",
        headers={**frps_hdr, "X-Forwarded-Host": host_header},
        follow_redirects=False,
    )
    assert cb_res.status_code == 302
    assert cb_res.headers["location"] == "/app/settings"
    set_cookie = cb_res.headers.get("set-cookie", "")
    assert "__Host-aa_preview=" in set_cookie
    assert "HttpOnly" in set_cookie
    assert "Secure" in set_cookie
    assert "samesite=none" in set_cookie.lower()
    assert "Path=/" in set_cookie
    assert "Domain=" not in set_cookie

    # 3c. Caddy on-demand TLS ask endpoint allows active preview hosts and rejects unknown hosts.
    tls_ok = await http_client.get(f"/internal/previews/tls-ask?domain={host_header}&secret=tls-ask-test-secret")
    assert tls_ok.status_code == 200
    tls_bad = await http_client.get("/internal/previews/tls-ask?domain=unknown.aa-preview.test&secret=tls-ask-test-secret")
    assert tls_bad.status_code == 404
    tls_root = await http_client.get("/internal/previews/tls-ask?domain=aa-preview.test&secret=tls-ask-test-secret")
    assert tls_root.status_code == 404

    # 4. Admin grants member `allow_public = True`, member switches preview to public -> gateway adds X-Robots-Tag!
    pol = await http_client.put(
        f"/admin/previews/policies/{member['user']['id']}",
        json={"allow_private": True, "allow_public": True, "max_active": 3, "max_ttl_minutes": 120},
        headers=admin_hdr,
    )
    assert pol.status_code == 200
    assert pol.json()["allow_public"] is True

    switched = await http_client.patch(
        f"/previews/{grant['preview_id']}",
        json={"visibility": "public", "title": "Public Demo"},
        headers=dev_hdr,
    )
    assert switched.status_code == 200
    assert switched.json()["visibility"] == "public"

    pub_check = await http_client.get(
        "/internal/previews/check",
        headers={**frps_hdr, "X-Forwarded-Host": host_header},
    )
    assert pub_check.status_code == 200
    assert pub_check.headers["X-Robots-Tag"] == "noindex, nofollow"

    # 5. Admin lists active previews and force-revokes it -> subsequent checks & frps reject!
    admin_list = await http_client.get("/admin/previews", headers=admin_hdr)
    assert admin_list.status_code == 200
    assert len(admin_list.json()["previews"]) == 1

    revoked = await http_client.delete(f"/admin/previews/{grant['preview_id']}", headers=admin_hdr)
    assert revoked.status_code == 200
    after_revoke = await http_client.get(
        "/internal/previews/check",
        headers={**frps_hdr, "X-Forwarded-Host": host_header},
    )
    assert after_revoke.status_code == 404
    tls_revoked = await http_client.get(f"/internal/previews/tls-ask?domain={host_header}&secret=tls-ask-test-secret")
    assert tls_revoked.status_code == 404


async def test_gateway_check_caches_active_preview_and_invalidates_immediately(
    app,
    http_client,
) -> None:
    """Burst static-asset checks hit the short-TTL in-process cache without repeating Postgres reads,
    while visibility changes and close/revoke evict immediately."""
    from pathlib import Path

    # Verify all v3 Caddyfiles strip Upgrade/Connection on forward_auth so Uvicorn never hijacks WS handshakes,
    # and exclude long-lived SSE streams from zstd/gzip encoding (each open zstd encoder retains ~3-4 MiB RAM).
    repo_root = next(
        (p for p in Path(__file__).resolve().parents if (p / "docker" / "v3" / "Caddyfile").is_file()),
        Path(__file__).resolve().parents[2],
    )
    caddyfiles = [repo_root / "docker" / "v3" / name for name in ("Caddyfile", "Caddyfile.cluster", "Caddyfile.preview-wildcard")]
    alpha_docker = repo_root / "alpha" / "docker"
    if (alpha_docker / "Caddyfile").is_file():
        caddyfiles.extend(
            alpha_docker / name
            for name in ("Caddyfile", "Caddyfile.preview-wildcard")
            if (alpha_docker / name).is_file()
        )
    for caddy_path in caddyfiles:
        name = str(caddy_path.relative_to(repo_root))
        content = caddy_path.read_text(encoding="utf-8")
        assert "uri /internal/previews/check" in content, f"{name} missing preview forward_auth"
        assert "header_up -Upgrade" in content, f"{name} must strip Upgrade on forward_auth"
        assert "header_up -Connection" in content, f"{name} must strip Connection on forward_auth"
        assert "not header Accept *text/event-stream*" in content, f"{name} must exclude SSE from encode"
        assert "encode @control_compressible zstd gzip" in content, f"{name} must guard control encode with @control_compressible"
        assert "header Content-Type application/json*" in content, f"{name} must whitelist compressible response types"

    admin = await _register(http_client, "cache-admin@example.test")
    admin_hdr = {"Authorization": f"Bearer {admin['access_token']}"}
    frps_hdr = {"X-AA-Frps-Secret": "frps-test-secret"}

    device = (
        await http_client.post(
            "/devices/register",
            json={"name": "Cache Test Laptop", "platform": "macos", "mode_hint": "normal"},
            headers=admin_hdr,
        )
    ).json()["device"]

    # Grant allow_public=True via policy and create a public preview.
    await http_client.put(
        f"/admin/previews/policies/{admin['user']['id']}",
        json={"allow_private": True, "allow_public": True, "max_active": 5, "max_ttl_minutes": 120},
        headers=admin_hdr,
    )
    created = await http_client.post(
        "/previews",
        json={"local_port": 5173, "visibility": "public", "ttl_minutes": 30},
        headers={**admin_hdr, "X-AA-Device-Id": device["id"]},
    )
    assert created.status_code == 201
    grant = created.json()
    host_header = f"{grant['subdomain']}.aa-preview.test"

    preview_svc = app.state.preview_service
    repo = preview_svc._repo
    orig_get_by_sub = repo.get_preview_by_subdomain
    orig_get_user = repo.get_user_by_id
    db_calls = {"preview": 0, "user": 0}

    async def counted_get_by_sub(sub: str):
        db_calls["preview"] += 1
        return await orig_get_by_sub(sub)

    async def counted_get_user(uid: str):
        db_calls["user"] += 1
        return await orig_get_user(uid)

    repo.get_preview_by_subdomain = counted_get_by_sub
    repo.get_user_by_id = counted_get_user
    try:
        # 5 consecutive checks (simulating parallel dev-server asset loads) should only hit DB once.
        for _ in range(5):
            r = await http_client.get(
                "/internal/previews/check",
                headers={**frps_hdr, "X-Forwarded-Host": host_header},
            )
            assert r.status_code == 200
        assert db_calls == {"preview": 1, "user": 1}

        # Switching visibility public -> private must invalidate cache immediately (next check without cookie -> 401).
        patched = await http_client.patch(
            f"/previews/{grant['preview_id']}",
            json={"visibility": "private"},
            headers=admin_hdr,
        )
        assert patched.status_code == 200
        denied = await http_client.get(
            "/internal/previews/check",
            headers={**frps_hdr, "X-Forwarded-Host": host_header},
        )
        assert denied.status_code == 401
        assert db_calls["preview"] == 2

        # Closing slot must invalidate cache immediately (-> 404).
        closed = await http_client.delete(f"/previews/{grant['preview_id']}", headers=admin_hdr)
        assert closed.status_code == 200
        gone = await http_client.get(
            "/internal/previews/check",
            headers={**frps_hdr, "X-Forwarded-Host": host_header},
        )
        assert gone.status_code == 404
    finally:
        repo.get_preview_by_subdomain = orig_get_by_sub
        repo.get_user_by_id = orig_get_user
