from __future__ import annotations

import base64
import hashlib

from aa_control.core.models import (
    PresenceReport,
    PushNotificationRequest,
    RegisterClientPushRequest,
)
from aa_control.core.push import ENCRYPTED_PUSH_TITLE, GENERIC_ENCRYPTED_ALERTS
from aa_control.core.utc import utc_now_iso


def _pkce_pair() -> tuple[str, str]:
    verifier = "verifier-" + "x" * 40
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode("ascii").rstrip("=")
    return verifier, challenge


async def test_mcp_oauth_uses_aap_v1_sessions_with_mcp_caller_metadata(app, http_client, router_pool) -> None:
    u = (
        await http_client.post(
            "/auth/register",
            json={"email": "mcp@example.test", "password": "password-1234", "display_name": "MCP"},
        )
    ).json()
    hdr = {"Authorization": f"Bearer {u['access_token']}"}

    norm = (
        await http_client.post(
            "/devices/register",
            json={"name": "Normal Box", "platform": "linux", "mode_hint": "normal"},
            headers=hdr,
        )
    ).json()["device"]
    enc = (
        await http_client.post(
            "/devices/register",
            json={
                "name": "Encrypted Box",
                "platform": "macos",
                "mode_hint": "encrypted",
                "e2e_public_key_hint": "K" * 43,
            },
            headers=hdr,
        )
    ).json()["device"]

    await app.state.device_service.handle_presence_report(
        authenticated_device_id=norm["id"],
        report=PresenceReport(
            device_id=norm["id"],
            platform="linux",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )

    router_pool.rpc_handlers[norm["id"]] = lambda svc, method, payload, meta: (
        {"sessions": [{"id": "codex:1", "title": "Hello", "cwd": "/work", "state": "idle", "updated_at": utc_now_iso()}]}
        if svc == "aap.v1.Sessions" and method == "get_sessions"
        else {"session_id": "codex:1", "turns": []}
    )

    # Dynamic client registration + consent preview (encrypted device excluded, approvals unchecked).
    reg = (
        await http_client.post(
            "/oauth/register",
            json={"client_name": "Orches", "redirect_uris": ["https://agents-anywhere.local/cb"]},
        )
    ).json()
    preview = (
        await http_client.get(
            f"/oauth/authorize?client_id={reg['client_id']}&redirect_uri=https://agents-anywhere.local/cb&scope=devices:read+sessions:read+approvals:answer",
            headers=hdr,
        )
    ).json()
    assert [d["id"] for d in preview["eligible_devices"]] == [norm["id"]]
    approvals_scope = next(s for s in preview["scopes"] if s["scope"] == "approvals:answer")
    assert approvals_scope["default_checked"] is False

    # Approving an encrypted device is forbidden.
    verifier, challenge = _pkce_pair()
    enc_deny = await http_client.post(
        "/oauth/authorize",
        json={
            "client_id": reg["client_id"],
            "redirect_uri": "https://agents-anywhere.local/cb",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "scopes": ["devices:read", "sessions:read"],
            "device_ids": [enc["id"]],
        },
        headers=hdr,
    )
    assert enc_deny.status_code == 403

    # Approve normal device & exchange PKCE code.
    approved = (
        await http_client.post(
            "/oauth/authorize",
            json={
                "client_id": reg["client_id"],
                "redirect_uri": "https://agents-anywhere.local/cb",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "scopes": ["devices:read", "sessions:read", "sessions:write"],
                "device_ids": [norm["id"]],
            },
            headers=hdr,
        )
    ).json()
    tok = (
        await http_client.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "client_id": reg["client_id"],
                "code": approved["code"],
                "redirect_uri": "https://agents-anywhere.local/cb",
                "code_verifier": verifier,
            },
        )
    ).json()
    mcp_hdr = {"Authorization": f"Bearer {tok['access_token']}"}

    # Call MCP `read_session` -> verifies it calls `aap.v1.Sessions/get_snapshot` with `aa-caller: mcp`!
    res = await http_client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "read_session", "arguments": {"device_id": norm["id"], "session_id": "codex:1"}},
        },
        headers=mcp_hdr,
    )
    assert res.status_code == 200
    assert res.json()["result"]["isError"] is False
    aap_calls = [c for c in router_pool.calls if c.service == "aap.v1.Sessions" and c.method == "get_snapshot"]
    assert len(aap_calls) == 1
    assert aap_calls[0].metadata["aa-caller"] == "mcp"
    assert aap_calls[0].metadata["aa-via"] == "mcp"
    assert aap_calls[0].payload["max_turns"] == 6

    # Verify list_sessions filtering & pagination, plus read_session context-budget truncation & before_turn_seq pagination.
    router_pool.rpc_handlers[norm["id"]] = lambda svc, method, payload, meta: (
        {
            "sessions": [
                {"id": "claude:1", "title": "Fix login bug", "agent": "claude", "cwd": "/repo/app", "state": "idle", "updated_at": "2026-12-07T03:00:00Z"},
                {"id": "codex:2", "title": "Refactor API", "agent": "codex", "cwd": "/repo/api", "state": "running", "updated_at": "2026-12-07T02:00:00Z"},
                {"id": "claude:3", "title": "Docs update", "agent": "claude", "cwd": "/repo/docs", "state": "idle", "updated_at": "2026-12-07T01:00:00Z"},
            ]
        }
        if svc == "aap.v1.Sessions" and method == "get_sessions"
        else {
            "session": {"id": "claude:1", "title": "Fix login bug", "agent": {"id": "claude"}, "cwd": "/repo/app", "status": "idle"},
            "turns": [
                {
                    "seq": 10,
                    "id": "t10",
                    "status": "completed",
                    "items": [
                        {"type": "user", "parts": [{"type": "text", "text": "older " + ("A" * 1800)}]},
                        {"type": "thinking", "text": "secret reasoning"},
                        {"type": "tool", "title": "shell", "kind": "execute", "status": "completed", "input": {"command": "ls"}, "output": "X" * 3000},
                        {"type": "message", "parts": [{"type": "text", "text": "done 10"}]},
                    ],
                },
                {
                    "seq": 11,
                    "id": "t11",
                    "status": "completed",
                    "items": [
                        {"type": "user", "parts": [{"type": "text", "text": "latest " + ("B" * 1800)}]},
                        {"type": "message", "parts": [{"type": "text", "text": "done 11"}]},
                    ],
                },
            ],
            "has_more": True,
        }
        if svc == "aap.v1.Sessions" and method == "get_snapshot"
        else {"turns": [{"seq": 9, "id": "t9", "status": "completed", "items": [{"type": "user", "parts": [{"type": "text", "text": "turn 9"}]}]}], "has_more": False}
    )

    page_res = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "list_sessions", "arguments": {"agent": "claude", "limit": 1, "offset": 0}},
            },
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert page_res["total"] == 2
    assert len(page_res["sessions"]) == 1
    assert page_res["sessions"][0]["id"] == "claude:1"
    assert page_res["has_more"] is True
    assert page_res["next_offset"] == 1

    budget_res = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "read_session",
                    "arguments": {"device_id": norm["id"], "session_id": "claude:1", "max_chars": 2200},
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert budget_res["truncated"] is True
    assert budget_res["has_more"] is True
    assert budget_res["returned_turns"] == 1
    assert budget_res["turns"][0]["seq"] == 11
    assert budget_res["next_before_turn_seq"] == 11
    assert budget_res["char_count"] <= 2200

    # Paginate older turns via before_turn_seq -> calls get_timeline.
    older_res = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "read_session",
                    "arguments": {"device_id": norm["id"], "session_id": "claude:1", "before_turn_seq": 11, "max_turns": 2},
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert older_res["turns"][0]["seq"] == 9
    assert older_res["has_more"] is False
    timeline_calls = [c for c in router_pool.calls if c.service == "aap.v1.Sessions" and c.method == "get_timeline"]
    assert len(timeline_calls) == 1
    assert timeline_calls[0].payload["before_turn_seq"] == 11


async def test_assistant_sync_tokens_no_store_and_encrypted_push_redline(app, http_client, push_provider) -> None:
    u = (
        await http_client.post(
            "/auth/register",
            json={"email": "orches@example.test", "password": "password-1234", "display_name": "Orches"},
        )
    ).json()
    uid = u["user"]["id"]
    hdr = {"Authorization": f"Bearer {u['access_token']}"}

    # Put + list Orches conversation.
    put_res = await http_client.put(
        "/assistant/conversations/conv_1",
        json={
            "encrypted": False,
            "updated_at": 1700000000000,
            "hash": "abc123",
            "device": "web-1",
            "title": "Plan launch",
            "messages": [{"role": "user", "content": "hi"}],
        },
        headers=hdr,
    )
    assert put_res.status_code == 200
    listed = (await http_client.get("/assistant/conversations", headers=hdr)).json()
    assert len(listed["conversations"]) == 1

    # Tokens endpoint always returns Cache-Control: no-store.
    tok_res = await http_client.get("/assistant/tokens", headers=hdr)
    assert tok_res.status_code == 200
    assert "no-store" in tok_res.headers.get("cache-control", "")

    # Encrypted device push notification strictly strips title/body/session_id!
    enc = (
        await http_client.post(
            "/devices/register",
            json={
                "name": "Enc Phone",
                "platform": "macos",
                "mode_hint": "encrypted",
                "e2e_public_key_hint": "M" * 43,
            },
            headers=hdr,
        )
    ).json()["device"]
    await app.state.device_service.register_client_push_token(
        user_id=uid,
        req=RegisterClientPushRequest(client_id="ios-1", platform="ios", push_token="apns-tok-1"),
    )
    ack = await app.state.push_service.notify_from_device(
        authenticated_device_id=enc["id"],
        req=PushNotificationRequest(
            device_id=enc["id"],
            event_type="approval",
            session_id="secret-session-42",
            title="Secret Command",
            body="rm -rf /secret",
        ),
    )
    assert ack.queued == 1
    assert ack.content_stripped is True

    # Drain one job from PushRetryWorker and assert zero secret text leaked!
    processed = await app.state.push_worker.process_once()
    assert processed is True
    assert len(push_provider.sent) == 1
    sent = push_provider.sent[0]
    assert sent.title == ENCRYPTED_PUSH_TITLE
    assert sent.body == GENERIC_ENCRYPTED_ALERTS["approval"]
    assert sent.session_id is None


async def test_s3_ensure_bucket_creates_missing_bucket() -> None:
    import httpx

    from aa_control.core.config import S3ObjectStoreConfig
    from aa_control.infra.object_store import S3ObjectStore

    seen: list[tuple[str, str, str]] = []
    bucket_exists = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal bucket_exists
        seen.append((request.method, request.url.path, request.headers.get("authorization", "")))
        if request.method == "HEAD":
            return httpx.Response(200 if bucket_exists else 404)
        if request.method == "PUT":
            bucket_exists = True
            return httpx.Response(200)
        return httpx.Response(405)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    store = S3ObjectStore(
        S3ObjectStoreConfig(
            endpoint="http://s3:9000",
            bucket="aa-drive",
            access_key_id="ak-test",
            secret_access_key="sk-test",
            path_style=True,
        ),
        http_client=client,
    )
    try:
        assert await store.ensure_bucket() is True
        assert [m for m, _, _ in seen] == ["HEAD", "PUT"]
        assert seen[0][1] == "/aa-drive"
        assert seen[1][1] == "/aa-drive"
        assert seen[0][2].startswith("AWS4-HMAC-SHA256 ")
        assert seen[1][2].startswith("AWS4-HMAC-SHA256 ")

        # Second call sees existing bucket and skips PUT.
        assert await store.ensure_bucket() is True
        assert [m for m, _, _ in seen] == ["HEAD", "PUT", "HEAD"]
    finally:
        await client.aclose()
