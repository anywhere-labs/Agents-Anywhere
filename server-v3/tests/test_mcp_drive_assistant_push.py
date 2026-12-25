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

    # Verify initialize returns instructions and tools/list exposes list_agents, list_projects, wait_session with annotations.
    init_res = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 5,
                "method": "initialize",
                "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "1.0"}},
            },
            headers=mcp_hdr,
        )
    ).json()["result"]
    assert init_res["protocolVersion"] == "2025-06-18"
    assert isinstance(init_res.get("instructions"), str) and "list_projects" in init_res["instructions"]

    tools_res = (
        await http_client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 6, "method": "tools/list", "params": {}},
            headers=mcp_hdr,
        )
    ).json()["result"]["tools"]
    tools_by_name = {t["name"]: t for t in tools_res}
    for expected_name in ("list_devices", "list_agents", "list_projects", "list_sessions", "read_session", "wait_session", "create_session", "send_message", "stop_session"):
        assert expected_name in tools_by_name
    assert tools_by_name["wait_session"]["annotations"]["readOnlyHint"] is True
    assert tools_by_name["create_session"]["annotations"]["readOnlyHint"] is False
    assert "answer_approval" not in tools_by_name  # not granted approvals:answer

    # Test list_agents, list_projects, create_session with prompt + selections, read_only surface, and wait_session.
    wait_polls = {"count": 0}

    def _extended_handler(svc, method, payload, meta):
        if svc == "aap.v1.Agents" and method == "get_agents":
            return {
                "agents": [
                    {
                        "id": "codex",
                        "title": "Codex",
                        "status": "ready",
                        "auth": {"status": "authenticated"},
                        "capabilities": {"create_session": {"supported": True, "available": True}},
                    }
                ]
            }
        if svc == "aa.v3.Device" and method == "list_projects":
            return {
                "projects": [
                    {"id": "p1", "name": "Agents-Anywhere", "cwd": "/repo/Agents-Anywhere", "pinned": True, "archived": False},
                    {"id": "p2", "name": "Archived", "cwd": "/repo/old", "pinned": False, "archived": True},
                ]
            }
        if svc == "aa.v3.Device" and method == "info":
            return {"settings": {"default_cwd": "/repo/Agents-Anywhere"}}
        if svc == "aap.v1.Sessions" and method == "create":
            assert payload["initial_send"]["parts"][0]["text"] == "Run tests"
            assert payload["selections"] == {"model": "gpt-5"}
            assert "cwd" not in payload
            return {
                "session": {
                    "id": "codex:new1",
                    "title": "Test Run",
                    "agent": {"id": "codex"},
                    "cwd": "/tmp/scratch",
                    "status": "running",
                },
                "send_result": {"outcome": "started"},
            }
        if svc == "aap.v1.Sessions" and method == "get_snapshot":
            if payload.get("session_id") == "codex:locked":
                return {
                    "session": {
                        "id": "codex:locked",
                        "title": "Locked thread",
                        "agent": {"id": "codex"},
                        "cwd": "/repo/app",
                        "status": "idle",
                        "capabilities": {
                            "send": {"supported": True, "available": False, "reason": "locked_by_other_writer"}
                        },
                    },
                    "turns": [],
                    "has_more": False,
                }
            if payload.get("session_id") == "agy:running":
                return {
                    "session": {
                        "id": "agy:running",
                        "title": "Running Antigravity thread",
                        "agent": {"id": "antigravity"},
                        "cwd": "/repo/app",
                        "status": "running",
                        "capabilities": {
                            "send": {"supported": True, "available": False, "reason": "turn_running"},
                            "queue": {"supported": True, "available": True},
                            "steer": {"supported": True, "available": True},
                        },
                    },
                    "turns": [{"seq": 1, "id": "t1", "status": "running", "items": [{"type": "user", "parts": [{"type": "text", "text": "Analyze"}]}]}],
                    "has_more": False,
                }
            wait_polls["count"] += 1
            questions = [{"id": "async", "role": "question", "blocking": False}]
            if wait_polls["count"] == 1:
                return {
                    "interactions": questions,
                    "session": {
                        "id": "codex:new1",
                        "title": "Test Run",
                        "agent": {"id": "codex"},
                        "cwd": "/tmp/scratch",
                        "status": "running",
                        "capabilities": {
                            "send": {"supported": True, "available": False, "reason": "turn_running"},
                            "queue": {"supported": True, "available": True},
                            "steer": {"supported": True, "available": True},
                        },
                    },
                    "turns": [{"seq": 1, "id": "t1", "status": "running", "items": [{"type": "user", "parts": [{"type": "text", "text": "Run tests"}]}]}],
                    "has_more": False,
                }
            return {
                "session": {"id": "codex:new1", "title": "Test Run", "agent": {"id": "codex"}, "cwd": "/tmp/scratch", "status": "idle"},
                "interactions": questions,
                "turns": [
                    {
                        "seq": 1,
                        "id": "t1",
                        "status": "completed",
                        "items": [
                            {"type": "user", "parts": [{"type": "text", "text": "Run tests"}]},
                            {"type": "message", "parts": [{"type": "text", "text": "All green"}]},
                        ],
                    }
                ],
                "has_more": False,
            }
        return {}

    router_pool.rpc_handlers[norm["id"]] = _extended_handler

    agents_res = (
        await http_client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "list_agents", "arguments": {"device_id": norm["id"]}}},
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert agents_res["agents"][0]["id"] == "codex"
    assert agents_res["agents"][0]["can_create_session"] is True

    proj_res = (
        await http_client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "list_projects", "arguments": {"device_id": norm["id"]}}},
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert proj_res["default_cwd"] == "/repo/Agents-Anywhere"
    assert [p["name"] for p in proj_res["projects"]] == ["Agents-Anywhere"]

    create_res = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {
                    "name": "create_session",
                    "arguments": {
                        "device_id": norm["id"],
                        "agent": "codex",
                        "title": "Test Run",
                        "prompt": "Run tests",
                        "selections": {"model": "gpt-5"},
                    },
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert create_res["session_id"] == "codex:new1"
    assert create_res["send_result"]["outcome"] == "started"

    wait_res = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "wait_session",
                    "arguments": {"device_id": norm["id"], "session_id": "codex:new1", "after_turn_seq": 0, "timeout_seconds": 5},
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert wait_res["settled"] is True
    assert wait_res["timed_out"] is False
    assert wait_res["status"] == "idle"
    assert wait_res["pending_interactions"][0]["blocking"] is False
    assert "waiting for user interaction" not in wait_res.get("hint", "")
    assert wait_res["latest_turn_seq"] == 1
    assert wait_polls["count"] == 2

    locked_res = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {"name": "read_session", "arguments": {"device_id": norm["id"], "session_id": "codex:locked"}},
            },
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert locked_res["session"]["read_only"] is True
    assert locked_res["session"]["read_only_reason"] == "locked_by_other_writer"
    assert "locked by another active writer" in locked_res["hint"]

    # Running Antigravity/ACP session with send.reason='turn_running' + queue/steer must NOT be marked read_only.
    running_res = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {"name": "read_session", "arguments": {"device_id": norm["id"], "session_id": "agy:running"}},
            },
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert running_res["session"].get("read_only") is None
    assert running_res["session"].get("read_only_reason") is None
    assert running_res["session"]["available_deliveries"] == ["queue", "steer"]
    assert "delivery='queue' or 'steer'" in running_res["hint"]

    # Locked session settles immediately in wait_session without polling until timeout.
    locked_wait = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {"name": "wait_session", "arguments": {"device_id": norm["id"], "session_id": "codex:locked", "timeout_seconds": 5}},
            },
            headers=mcp_hdr,
        )
    ).json()["result"]["structuredContent"]
    assert locked_wait["settled"] is True
    assert locked_wait["timed_out"] is False
    assert locked_wait["session"]["read_only"] is True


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


async def test_mcp_files_drive_shell_and_terminals(settings, db_engine, redis_client, router_pool, push_provider) -> None:
    import base64
    import hashlib
    from datetime import UTC, datetime, timedelta

    import httpx

    from aa_control.app import create_app
    from aa_control.core.models import PresignedHttpTarget
    from aa_control.infra.object_store import StoredObjectMeta

    class FakeObjectStore:
        def __init__(self) -> None:
            self.objects: dict[str, bytes] = {}
            self.url_to_key: dict[str, str] = {}

        def build_object_key(self, *, user_id: str, purpose: str, file_id: str) -> str:
            return f"u/{user_id}/{purpose}/{file_id}"

        async def presign_upload(self, *, object_key: str, size_bytes: int, content_type: str | None, expires_seconds: int) -> PresignedHttpTarget:
            url = f"https://s3.test/{object_key}"
            self.url_to_key[url] = object_key
            exp = (datetime.now(UTC) + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
            headers = {"Content-Length": str(size_bytes)}
            if content_type:
                headers["Content-Type"] = content_type
            return PresignedHttpTarget(method="PUT", url=url, headers=headers, expires_at=exp)

        async def presign_download(self, *, object_key: str, filename: str | None, content_type: str | None, expires_seconds: int) -> PresignedHttpTarget:
            exp = (datetime.now(UTC) + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
            return PresignedHttpTarget(method="GET", url=f"https://s3.test/{object_key}", headers={}, expires_at=exp)

        async def head_object(self, object_key: str) -> StoredObjectMeta | None:
            raw = self.objects.get(object_key)
            if raw is None:
                return None
            return StoredObjectMeta(size_bytes=len(raw), etag="etag-test")

        async def delete_object(self, object_key: str) -> bool:
            self.objects.pop(object_key, None)
            return True

        async def close(self) -> None:
            return None

    fake_store = FakeObjectStore()
    test_app = create_app(
        settings=settings,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        object_store=fake_store,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    transport = httpx.ASGITransport(app=test_app)
    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        u = (
            await client.post(
                "/auth/register",
                json={"email": "mcp-ext@example.test", "password": "password-1234", "display_name": "Ext"},
            )
        ).json()
        hdr = {"Authorization": f"Bearer {u['access_token']}"}
        dev = (
            await client.post(
                "/devices/register",
                json={"name": "Dev Box", "platform": "linux", "mode_hint": "normal"},
                headers=hdr,
            )
        ).json()["device"]
        await test_app.state.device_service.handle_presence_report(
            authenticated_device_id=dev["id"],
            report=PresenceReport(
                device_id=dev["id"],
                platform="linux",
                connector_version="3.0.0-beta.1",
                mode_hint="normal",
                sent_at=utc_now_iso(),
            ),
        )

        # Grant MCP token with default scopes (devices:read, sessions:read, sessions:write).
        reg = (
            await client.post(
                "/oauth/register",
                json={"client_name": "ExtClient", "redirect_uris": ["http://localhost:9999/cb"]},
            )
        ).json()
        verifier = "z" * 48
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        approve = (
            await client.post(
                "/oauth/authorize",
                json={
                    "client_id": reg["client_id"],
                    "redirect_uri": "http://localhost:9999/cb",
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                    "scopes": ["devices:read", "sessions:read", "sessions:write"],
                    "device_ids": [dev["id"]],
                },
                headers=hdr,
            )
        ).json()
        tok = (
            await client.post(
                "/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "code": approve["code"],
                    "client_id": reg["client_id"],
                    "redirect_uri": "http://localhost:9999/cb",
                    "code_verifier": verifier,
                },
            )
        ).json()["access_token"]
        mcp_hdr = {"Authorization": f"Bearer {tok}"}

        file_bytes = b"report-line-1\nreport-line-2\n"
        push_should_fail = {"fail": False}

        def _rpc_handler(svc, method, payload, meta):
            if svc == "aa.v3.Device" and method == "fs_list":
                return {"path": "/repo", "parent": "/", "entries": [{"name": "report.txt", "path": "/repo/report.txt", "kind": "file", "is_dir": False, "is_symlink": False, "size_bytes": len(file_bytes), "mtime": "2026-12-07T00:00:00Z"}], "truncated": False}
            if svc == "aa.v3.Device" and method == "fs_search":
                return {"root": "/repo", "entries": [{"name": "report.txt", "path": "/repo/report.txt", "kind": "file", "is_dir": False, "is_symlink": False, "size_bytes": len(file_bytes), "mtime": "2026-12-07T00:00:00Z"}], "truncated": False}
            if svc == "aa.v3.Device" and method == "fs_read":
                if payload["file_path"] == "/repo/bin.dat":
                    return {"path": "/repo/bin.dat", "encoding": "base64", "content": base64.b64encode(b"\x00\x01\xff").decode(), "size_bytes": 3, "offset_bytes": 0, "bytes_read": 3, "truncated": False, "eof": True, "mtime": "2026-12-07T00:00:00Z"}
                if payload.get("offset_bytes", 0) > 0:
                    tail = file_bytes[payload["offset_bytes"] :]
                    return {"path": "/repo/report.txt", "encoding": "base64", "content": base64.b64encode(tail).decode(), "size_bytes": len(file_bytes), "offset_bytes": payload["offset_bytes"], "bytes_read": len(tail), "truncated": False, "eof": True, "mtime": "2026-12-07T00:00:00Z"}
                return {"path": "/repo/report.txt", "encoding": "utf8", "content": file_bytes.decode(), "size_bytes": len(file_bytes), "offset_bytes": 0, "bytes_read": len(file_bytes), "truncated": False, "eof": True, "mtime": "2026-12-07T00:00:00Z"}
            if svc == "aa.v3.Device" and method == "fs_write":
                return {"path": payload["file_path"], "size_bytes": len(payload["content"].encode()), "mtime": "2026-12-07T00:00:00Z", "sha256": hashlib.sha256(payload["content"].encode()).hexdigest()}
            if svc == "aa.v3.Device" and method == "fs_stat":
                assert payload.get("include_sha256") is True
                return {
                    "path": "/repo/report.txt",
                    "name": "report.txt",
                    "kind": "file",
                    "is_dir": False,
                    "is_file": True,
                    "size_bytes": len(file_bytes),
                    "mtime": "2026-12-07T00:00:00Z",
                    "sha256": hashlib.sha256(file_bytes).hexdigest(),
                }
            if svc == "aa.v3.Device" and method == "push_drive_file":
                if push_should_fail["fail"]:
                    raise RuntimeError("simulated upload error")
                key = fake_store.url_to_key[payload["upload_url"]]
                fake_store.objects[key] = file_bytes
                return {"path": payload["file_path"], "size_bytes": len(file_bytes), "sha256": hashlib.sha256(file_bytes).hexdigest(), "etag": "etag-test"}
            if svc == "aa.v3.Terminals" and method == "exec_command":
                return {"command": payload["command"], "cwd": "/repo", "exit_code": 0, "signal": None, "timed_out": False, "stdout": "ok\n", "stderr": "", "truncated": False, "duration_ms": 12}
            if svc == "aa.v3.Terminals" and method == "create":
                return {"id": "term_1", "title": payload.get("title", "bash"), "cwd": "/repo", "shell": "/bin/bash", "cols": 120, "rows": 36, "created_at": "2026-12-07T00:00:00Z", "running": True, "exit_code": None, "signal": None, "exited_at": None, "pid": 1234, "mode": "pty", "owner": "user", "controller_id": None, "controller_label": None, "controller_connected": False, "generation": 0, "viewers": 0}
            if svc == "aa.v3.Terminals" and method == "list":
                return {"terminals": [{"id": "term_1", "title": "Dev", "cwd": "/repo", "running": True}]}
            if svc == "aa.v3.Terminals" and method == "write_input":
                return {"terminal_id": payload["terminal_id"], "written_bytes": len(payload["data"]), "running": True, "exit_code": None, "signal": None, "text": "$ ls\nreport.txt", "delta_text": "report.txt\n", "next_seq": 5, "truncated": False}
            if svc == "aa.v3.Terminals" and method == "read_output":
                return {"terminal_id": payload["terminal_id"], "running": True, "exit_code": None, "signal": None, "mode": payload.get("mode", "screen"), "resumed": True, "text": "$ ls\nreport.txt", "next_seq": 5, "truncated": False, "cols": 120, "rows": 36, "cursor": {"x": 0, "y": 1}, "alt_screen": False}
            if svc == "aa.v3.Terminals" and method == "close":
                return {"terminal_id": payload["terminal_id"], "closed": True}
            return {}

        router_pool.rpc_handlers[dev["id"]] = _rpc_handler

        async def call_tool(name: str, arguments: dict):
            resp = await client.post(
                "/mcp",
                json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}},
                headers=mcp_hdr,
            )
            assert resp.status_code == 200
            return resp.json()["result"]

        # Verify files: list, search, read text, read offset chunk decoded from base64, read binary guard, write.
        assert (await call_tool("list_files", {"device_id": dev["id"], "path": "/repo"}))["structuredContent"]["total"] == 1
        assert len((await call_tool("search_files", {"device_id": dev["id"], "cwd": "/repo", "query": "report"}))["structuredContent"]["entries"]) == 1
        r_txt = (await call_tool("read_file", {"device_id": dev["id"], "path": "/repo/report.txt"}))["structuredContent"]
        assert r_txt["is_binary"] is False and "report-line-1" in r_txt["content"]
        r_off = (await call_tool("read_file", {"device_id": dev["id"], "path": "/repo/report.txt", "offset_bytes": 14}))["structuredContent"]
        assert r_off["is_binary"] is False and r_off["content"] == "report-line-2\n"
        r_bin = (await call_tool("read_file", {"device_id": dev["id"], "path": "/repo/bin.dat"}))["structuredContent"]
        assert r_bin["is_binary"] is True and r_bin["content"] == ""
        w_res = (await call_tool("write_file", {"device_id": dev["id"], "path": "/repo/out.txt", "content": "hi"}))["structuredContent"]
        assert w_res["size_bytes"] == 2

        # Verify Drive transfer end-to-end (save_to_drive -> list_drive_files) + rollback on failure.
        saved = (await call_tool("save_to_drive", {"device_id": dev["id"], "file_path": "/repo/report.txt", "drive_folder": "/Exports"}))["structuredContent"]
        assert saved["file"]["ref"] == "drive:/Exports/report.txt"
        assert saved["file"]["size_bytes"] == len(file_bytes)
        listed_drive = (await call_tool("list_drive_files", {"folder": "/Exports"}))["structuredContent"]
        assert len(listed_drive["files"]) == 1
        assert listed_drive["files"][0]["ref"] == "drive:/Exports/report.txt"

        push_should_fail["fail"] = True
        failed_save = await call_tool("save_to_drive", {"device_id": dev["id"], "file_path": "/repo/report.txt", "drive_folder": "/Exports"})
        assert failed_save["isError"] is True
        push_should_fail["fail"] = False
        # Rollback deleted the pending reservation so quota reserved_bytes stays 0.
        listed_after_fail = (await call_tool("list_drive_files", {"folder": "/Exports"}))["structuredContent"]
        assert len(listed_after_fail["files"]) == 1

        # Verify one-shot shell + persistent terminal lifecycle.
        sh = (await call_tool("run_shell", {"device_id": dev["id"], "command": "echo ok", "cwd": "/repo"}))["structuredContent"]
        assert sh["exit_code"] == 0 and sh["stdout"] == "ok\n"
        opened = (await call_tool("open_terminal", {"device_id": dev["id"], "cwd": "/repo", "command": "ls", "title": "Dev"}))["structuredContent"]
        assert opened["terminal_id"] == "term_1"
        assert "report.txt" in opened["initial_output"]["text"]
        assert len((await call_tool("list_terminals", {"device_id": dev["id"]}))["structuredContent"]["terminals"]) == 1
        tw = (await call_tool("terminal_write", {"device_id": dev["id"], "terminal_id": "term_1", "data": "pwd", "press_enter": True}))["structuredContent"]
        assert tw["next_seq"] == 5
        tr = (await call_tool("terminal_read", {"device_id": dev["id"], "terminal_id": "term_1", "mode": "delta", "after_seq": 3}))["structuredContent"]
        assert tr["mode"] == "delta" and tr["resumed"] is True
        tc = (await call_tool("close_terminal", {"device_id": dev["id"], "terminal_id": "term_1"}))["structuredContent"]
        assert tc["closed"] is True


async def test_assistant_tokens_multisite_and_revoke_target(
    settings, db_engine, redis_client, router_pool, push_provider
) -> None:
    from dataclasses import replace

    import httpx

    from aa_control.app import create_app
    from aa_control.core.config import TokensAnywhereConfig
    from aa_control.infra.tokens_client import (
        TokensBalanceResult,
        TokensDevicePollResult,
        TokensDeviceStartResult,
        TokensManagedKeyResult,
        TokensRefreshResult,
    )

    calls: list[tuple[str, str | None]] = []
    balance_tokens_seen: list[str] = []

    class RecordingTokensClient:
        async def refresh_token(
            self, *, refresh_token: str, base_url: str | None = None, client_id: str | None = None
        ) -> TokensRefreshResult:
            del refresh_token, client_id
            calls.append(("refresh", base_url))
            return TokensRefreshResult(
                status="refreshed",
                refresh_token="ta_rt_new_1",
                access_token="ta_at_live_1",
            )

        async def get_balance(
            self, *, access_token: str, base_url: str | None = None
        ) -> TokensBalanceResult:
            calls.append(("balance", base_url))
            balance_tokens_seen.append(access_token)
            return TokensBalanceResult(
                status="ok",
                balance="24.500000",
                held="0.250000",
                available="24.250000",
                bonus="5.000000",
            )

        async def revoke_token(
            self, *, token: str, base_url: str | None = None, client_id: str | None = None
        ) -> bool:
            del token, client_id
            calls.append(("revoke", base_url))
            return True

        async def start_device_authorization(
            self, *, base_url: str | None = None, client_id: str | None = None
        ) -> TokensDeviceStartResult:
            del base_url, client_id
            return TokensDeviceStartResult(status="transient_error")

        async def poll_device_token(
            self, *, device_code: str, base_url: str | None = None, client_id: str | None = None
        ) -> TokensDevicePollResult:
            del device_code, base_url, client_id
            return TokensDevicePollResult(status="transient_error")

        async def create_managed_key(
            self, *, access_token: str, app: str, base_url: str | None = None
        ) -> TokensManagedKeyResult:
            del access_token, app, base_url
            return TokensManagedKeyResult(status="transient_error")

        async def close(self) -> None:
            return None

    multi_cfg = replace(
        settings,
        assistant=replace(
            settings.assistant,
            tokens=TokensAnywhereConfig(
                base_url="https://tokens-anywhere.com",
                allowed_urls=("https://tokens-anywhere.com", "https://tokens-anywhere.cn"),
                client_id="aa-web",
            ),
        ),
    )
    app = create_app(
        settings=multi_cfg,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        tokens_client=RecordingTokensClient(),
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        reg = (
            await client.post(
                "/auth/register",
                json={"email": "multi@example.com", "password": "password-1234", "display_name": "Multi"},
            )
        ).json()
        hdr = {"Authorization": f"Bearer {reg['access_token']}"}

        initial = (await client.get("/assistant/tokens", headers=hdr)).json()
        assert initial["connected"] is False
        assert initial["client_id"] == "aa-web"
        assert initial["tokens_url"] == "https://tokens-anywhere.com"
        assert initial["available_sites"] == [
            "https://tokens-anywhere.com",
            "https://tokens-anywhere.cn",
        ]

        # Reject arbitrary unlisted URLs (SSRF guard).
        bad = await client.put(
            "/assistant/tokens",
            json={"key": "sk-test-1234567890", "tokens_url": "https://evil.example.com"},
            headers=hdr,
        )
        assert bad.status_code == 422

        # Connect specifically to China site (.cn) and confirm persisted tokens_url + revoke routing.
        saved = await client.put(
            "/assistant/tokens",
            json={
                "key": "sk-cn-1234567890abcdef",
                "refresh": "ta_rt_cn_initial",
                "tokens_url": "https://tokens-anywhere.cn/",
            },
            headers=hdr,
        )
        assert saved.status_code == 200
        body = saved.json()
        assert body["connected"] is True
        assert body["tokens_url"] == "https://tokens-anywhere.cn"
        assert body["available_sites"] == [
            "https://tokens-anywhere.com",
            "https://tokens-anywhere.cn",
        ]

        fetched = (await client.get("/assistant/tokens", headers=hdr)).json()
        assert fetched["tokens_url"] == "https://tokens-anywhere.cn"

        # Balance endpoint refreshes once, caches encrypted access token in Redis, and reuses it on repeat calls.
        bal1 = await client.get("/assistant/tokens/balance", headers=hdr)
        assert bal1.status_code == 200
        bal1_json = bal1.json()
        assert bal1_json["connected"] is True
        assert bal1_json["available"] == "24.250000"
        assert bal1_json["balance"] == "24.500000"
        assert bal1_json["held"] == "0.250000"
        assert bal1_json["bonus"] == "5.000000"
        assert bal1_json["currency"] == "USD"
        assert bal1_json["billing_url"] == "https://tokens-anywhere.cn/console/settings/billing/"
        assert calls.count(("refresh", "https://tokens-anywhere.cn")) == 1
        assert balance_tokens_seen == ["ta_at_live_1"]

        bal2 = await client.get("/assistant/tokens/balance", headers=hdr)
        assert bal2.status_code == 200
        assert bal2.json()["available"] == "24.250000"
        assert calls.count(("refresh", "https://tokens-anywhere.cn")) == 1
        assert len(balance_tokens_seen) == 2

        deleted = await client.delete("/assistant/tokens", headers=hdr)
        assert deleted.status_code == 200
        assert deleted.json()["removed"] is True
        assert ("revoke", "https://tokens-anywhere.cn") in calls

        bal_after = await client.get("/assistant/tokens/balance", headers=hdr)
        assert bal_after.status_code == 200
        assert bal_after.json()["connected"] is False
        assert bal_after.json()["reason"] == "not_connected"


def test_drive_policy_default_2g_and_max_file_follows_user_quota() -> None:
    from aa_control.core.drive import (
        MIB,
        DrivePolicyDefaults,
        DrivePolicyOverride,
        resolve_drive_policy,
    )

    defaults = DrivePolicyDefaults()
    assert defaults.quota_bytes == 2048 * MIB
    assert defaults.max_file_bytes == 2048 * MIB

    # Default user: 2 GiB quota and 2 GiB max single file.
    base = resolve_drive_policy(defaults=defaults)
    assert base.quota_bytes == 2048 * MIB
    assert base.max_file_bytes == 2048 * MIB

    # User with upgraded 10 GiB quota override inherits 10 GiB max single file automatically.
    upgraded = resolve_drive_policy(
        defaults=defaults,
        override=DrivePolicyOverride(quota_bytes=10 * 1024 * MIB),
    )
    assert upgraded.quota_bytes == 10 * 1024 * MIB
    assert upgraded.max_file_bytes == 10 * 1024 * MIB

    # Explicit smaller max_file_bytes override is still respected.
    capped = resolve_drive_policy(
        defaults=defaults,
        override=DrivePolicyOverride(quota_bytes=10 * 1024 * MIB, max_file_bytes=256 * MIB),
    )
    assert capped.quota_bytes == 10 * 1024 * MIB
    assert capped.max_file_bytes == 256 * MIB


def test_fanout_normalizes_aap_agent_ref_dict() -> None:
    from aa_control.services.fanout_service import _normalize_aap_sessions

    payload = _normalize_aap_sessions(
        device_id="dev_1",
        raw_sessions={
            "sessions": [
                {
                    "id": "antigravity:sess-1",
                    "title": "AGY chat",
                    "agent": {"id": "antigravity", "title": "Antigravity", "version": "1.5.26"},
                    "cwd": "/work/repo",
                    "status": "running",
                    "updated_at": "2026-12-09T11:00:00Z",
                },
                {
                    "id": "codex:sess-2",
                    "title": "Codex chat",
                    "agent": "codex",
                    "cwd": "/work/repo",
                    "status": "idle",
                    "updated_at": "2026-12-09T10:00:00Z",
                },
            ]
        },
        raw_projects=None,
    )
    assert [s.agent for s in payload.sessions] == ["antigravity", "codex"]


async def test_mcp_grants_filters_inactive_and_dedups_orches_cli(app, http_client) -> None:
    import time as _time

    u = (
        await http_client.post(
            "/auth/register",
            json={"email": "grants-dedup@example.test", "password": "password-1234", "display_name": "Grants"},
        )
    ).json()
    hdr = {"Authorization": f"Bearer {u['access_token']}"}
    user_id = u["user"]["id"]

    async def issue_token(client_id: str, redirect_uri: str) -> dict:
        verifier, challenge = _pkce_pair()
        approved = (
            await http_client.post(
                "/oauth/authorize",
                json={
                    "client_id": client_id,
                    "redirect_uri": redirect_uri,
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                    "scopes": ["devices:read", "sessions:read"],
                    "device_ids": [],
                },
                headers=hdr,
            )
        ).json()
        return (
            await http_client.post(
                "/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "client_id": client_id,
                    "code": approved["code"],
                    "redirect_uri": redirect_uri,
                    "code_verifier": verifier,
                },
            )
        ).json()

    redirect = "https://agents-anywhere.local/orches-cli"

    # 1. Legacy bare "Orches CLI" re-registrations reuse a single canonical client_id and don't break concurrent machines.
    legacy1 = (
        await http_client.post("/oauth/register", json={"client_name": "Orches CLI", "redirect_uris": [redirect]})
    ).json()
    legacy2 = (
        await http_client.post("/oauth/register", json={"client_name": "Orches CLI", "redirect_uris": [redirect]})
    ).json()
    assert legacy1["client_id"] == legacy2["client_id"]

    # 2. Per-machine Orches CLI gets its own client_id and supersedes prior active grants on token refresh.
    mac_client = (
        await http_client.post(
            "/oauth/register",
            json={"client_name": "Orches CLI (MacBook)", "redirect_uris": [redirect]},
        )
    ).json()
    win_client = (
        await http_client.post(
            "/oauth/register",
            json={"client_name": "Orches CLI (Windows)", "redirect_uris": [redirect]},
        )
    ).json()
    assert mac_client["client_id"] != win_client["client_id"]

    mac_tok1 = await issue_token(mac_client["client_id"], redirect)
    win_tok1 = await issue_token(win_client["client_id"], redirect)
    # Refresh MacBook token -> supersedes mac_tok1, leaves win_tok1 active!
    mac_tok2 = await issue_token(mac_client["client_id"], redirect)

    # Also insert an already-expired grant directly to verify GET /mcp/grants excludes expired rows.
    await app.state.repo.create_mcp_grant(
        user_id=user_id,
        client_id=legacy1["client_id"],
        client_name="Orches CLI",
        scopes=["devices:read"],
        device_ids=[],
        access_token_hash="expired-hash-for-test",
        expires_at=int(_time.time()) - 10,
    )

    grants_before = (await http_client.get("/mcp/grants", headers=hdr)).json()["grants"]
    assert {g["id"] for g in grants_before} == {mac_tok2["grant_id"], win_tok1["grant_id"]}

    # Old MacBook token is rejected; new MacBook token & Windows token both stay valid!
    res_old = await http_client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
        headers={"Authorization": f"Bearer {mac_tok1['access_token']}"},
    )
    assert res_old.status_code == 401
    res_new_mac = await http_client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        headers={"Authorization": f"Bearer {mac_tok2['access_token']}"},
    )
    assert res_new_mac.status_code == 200
    res_win = await http_client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}},
        headers={"Authorization": f"Bearer {win_tok1['access_token']}"},
    )
    assert res_win.status_code == 200

    # 3. Revoking a grant immediately removes it from GET /mcp/grants.
    rev = await http_client.delete(f"/mcp/grants/{win_tok1['grant_id']}", headers=hdr)
    assert rev.status_code == 200 and rev.json()["ok"] is True
    grants_after = (await http_client.get("/mcp/grants", headers=hdr)).json()["grants"]
    assert [g["id"] for g in grants_after] == [mac_tok2["grant_id"]]


async def test_mcp_create_and_send_idempotency_dedup_and_backward_compat(app, http_client, router_pool) -> None:
    u = (
        await http_client.post(
            "/auth/register",
            json={"email": "mcp-idem@example.test", "password": "password-1234", "display_name": "Idem"},
        )
    ).json()
    hdr = {"Authorization": f"Bearer {u['access_token']}"}
    dev = (
        await http_client.post(
            "/devices/register",
            json={"name": "Idem Box", "platform": "linux", "mode_hint": "normal"},
            headers=hdr,
        )
    ).json()["device"]
    await app.state.device_service.handle_presence_report(
        authenticated_device_id=dev["id"],
        report=PresenceReport(
            device_id=dev["id"],
            platform="linux",
            connector_version="3.0.0",
            mode_hint="normal",
            sent_at=utc_now_iso(),
        ),
    )

    reg = (
        await http_client.post(
            "/oauth/register",
            json={"client_name": "Orches", "redirect_uris": ["https://agents-anywhere.local/cb"]},
        )
    ).json()
    verifier, challenge = _pkce_pair()
    approved = (
        await http_client.post(
            "/oauth/authorize",
            json={
                "client_id": reg["client_id"],
                "redirect_uri": "https://agents-anywhere.local/cb",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "scopes": ["devices:read", "sessions:read", "sessions:write"],
                "device_ids": [dev["id"]],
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

    fail_once = {"send": True}
    rpc_counts = {"create": 0, "send": 0}

    def _handler(svc, method, payload, meta):
        if svc == "aap.v1.Sessions" and method == "create":
            rpc_counts["create"] += 1
            return {
                "session": {
                    "id": f"codex:created-{rpc_counts['create']}",
                    "title": payload.get("title") or "Created",
                    "agent": {"id": payload["agent"]},
                    "cwd": "/repo",
                    "status": "running",
                },
                "send_result": {"outcome": "started"},
            }
        if svc == "aap.v1.Sessions" and method == "send":
            if fail_once["send"]:
                fail_once["send"] = False
                raise RuntimeError("transient device error")
            rpc_counts["send"] += 1
            return {"outcome": "started", "turn_seq": rpc_counts["send"]}
        return {"ok": True}

    router_pool.rpc_handlers[dev["id"]] = _handler

    # 1. Failed send_message MUST NOT be cached; retry with the same key executes and succeeds,
    #    then a third call with the same key hits Redis and skips the device RPC!
    s_fail = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "send_message",
                    "arguments": {
                        "device_id": dev["id"],
                        "session_id": "codex:1",
                        "text": "ship it",
                        "client_msg_id": "msg_cloud_1",
                    },
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]
    assert s_fail["isError"] is True
    assert rpc_counts["send"] == 0

    s_ok = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "send_message",
                    "arguments": {
                        "device_id": dev["id"],
                        "session_id": "codex:1",
                        "text": "ship it",
                        "client_msg_id": "msg_cloud_1",
                    },
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]
    assert s_ok["isError"] is False
    assert s_ok["structuredContent"]["client_msg_id"] == "msg_cloud_1"
    assert s_ok["structuredContent"].get("deduplicated") is None
    assert rpc_counts["send"] == 1

    s_dup = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "send_message",
                    "arguments": {
                        "device_id": dev["id"],
                        "session_id": "codex:1",
                        "text": "ship it",
                        "idempotency_key": "msg_cloud_1",
                    },
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]
    assert s_dup["isError"] is False
    assert s_dup["structuredContent"]["client_msg_id"] == "msg_cloud_1"
    assert s_dup["structuredContent"]["deduplicated"] is True
    assert rpc_counts["send"] == 1

    # 2. create_session with idempotency_key + prompt passes deterministic keys and deduplicates on retry
    c1 = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "create_session",
                    "arguments": {
                        "device_id": dev["id"],
                        "agent": "codex",
                        "title": "Idem Create",
                        "prompt": "Run tests",
                        "idempotency_key": "req_cloud_1",
                    },
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]
    assert c1["isError"] is False
    assert c1["structuredContent"]["session_id"] == "codex:created-1"
    assert c1["structuredContent"]["idempotency_key"] == "req_cloud_1"
    create_call = [c for c in router_pool.calls if c.service == "aap.v1.Sessions" and c.method == "create"][-1]
    assert create_call.payload["client_request_id"] == "req_cloud_1"
    assert create_call.payload["initial_send"]["client_msg_id"] == "req_cloud_1:init"

    c2 = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "create_session",
                    "arguments": {
                        "device_id": dev["id"],
                        "agent": "codex",
                        "title": "Idem Create",
                        "prompt": "Run tests",
                        "client_request_id": "req_cloud_1",
                    },
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]
    assert c2["isError"] is False
    assert c2["structuredContent"]["session_id"] == "codex:created-1"
    assert c2["structuredContent"]["deduplicated"] is True
    assert rpc_counts["create"] == 1

    # 3. Conflicting alias keys fail validation; legacy call without key still works
    bad = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "send_message",
                    "arguments": {
                        "device_id": dev["id"],
                        "session_id": "codex:1",
                        "text": "conflict",
                        "client_msg_id": "k1",
                        "idempotency_key": "k2",
                    },
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]
    assert bad["isError"] is True

    legacy = (
        await http_client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "send_message",
                    "arguments": {"device_id": dev["id"], "session_id": "codex:1", "text": "no key"},
                },
            },
            headers=mcp_hdr,
        )
    ).json()["result"]
    assert legacy["isError"] is False
    assert str(legacy["structuredContent"]["client_msg_id"]).startswith("mcp_")
    assert rpc_counts["send"] == 2
