from __future__ import annotations

import asyncio
import base64
import hashlib
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from aa_control.app import create_app
from aa_control.core.models import PresenceReport, PresignedHttpTarget
from aa_control.core.utc import utc_now_iso
from aa_control.infra.object_store import StoredObjectMeta


class FakeObjectStore:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.url_to_key: dict[str, str] = {}

    def build_object_key(self, *, user_id: str, purpose: str, file_id: str) -> str:
        return f"u/{user_id}/{purpose}/{file_id}"

    async def presign_upload(
        self,
        *,
        object_key: str,
        size_bytes: int,
        content_type: str | None,
        expires_seconds: int,
    ) -> PresignedHttpTarget:
        url = f"https://s3.test/{object_key}"
        self.url_to_key[url] = object_key
        exp = (datetime.now(UTC) + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
        headers = {"Content-Length": str(size_bytes)}
        if content_type:
            headers["Content-Type"] = content_type
        return PresignedHttpTarget(method="PUT", url=url, headers=headers, expires_at=exp)

    async def presign_download(
        self,
        *,
        object_key: str,
        filename: str | None,
        content_type: str | None,
        expires_seconds: int,
    ) -> PresignedHttpTarget:
        exp = (datetime.now(UTC) + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
        return PresignedHttpTarget(method="GET", url=f"https://s3.test/{object_key}", headers={}, expires_at=exp)

    async def head_object(self, object_key: str) -> StoredObjectMeta | None:
        raw = self.objects.get(object_key)
        if raw is None:
            return None
        return StoredObjectMeta(size_bytes=len(raw), etag="etag-transfer-test")

    async def delete_object(self, object_key: str) -> bool:
        self.objects.pop(object_key, None)
        return True

    async def close(self) -> None:
        return None


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider):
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
    return test_app, fake_store


async def _register_user(client: httpx.AsyncClient, email: str) -> tuple[dict, dict[str, str]]:
    res = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": email.split("@")[0]},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    return body["user"], {"Authorization": f"Bearer {body['access_token']}"}


@pytest.mark.asyncio
async def test_drive_transfer_ledger_lifecycle_auth_and_privacy(
    settings, db_engine, redis_client, router_pool, push_provider
) -> None:
    test_app, fake_store = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider)
    transport = httpx.ASGITransport(app=test_app)
    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        _, user_hdr = await _register_user(client, "transfers-owner@example.test")
        _, other_hdr = await _register_user(client, "transfers-other@example.test")

        reg_dev = await client.post(
            "/devices/register",
            json={"name": "Mac Studio", "platform": "macos", "mode_hint": "normal"},
            headers=user_hdr,
        )
        assert reg_dev.status_code == 200, reg_dev.text
        dev_body = reg_dev.json()
        dev_id = dev_body["device"]["id"]
        dev_secret = dev_body["device_secret"]
        dev_hdr = {"X-AA-Device-Id": dev_id, "X-AA-Device-Secret": dev_secret}

        # 1. Plaintext upload seeds ledger, supports 1s progress updates (via user JWT & device credentials),
        # clamps bytes, completes to "done", and ignores post-terminal progress reports.
        payload = b"hello cloud drive transfer" * 400
        created = await client.post(
            "/drive/uploads",
            json={
                "purpose": "transfer",
                "size_bytes": len(payload),
                "sha256": _sha256_hex(payload),
                "filename": "report.pdf",
                "mime_type": "application/pdf",
                "folder": "/Docs",
                "source_kind": "device",
                "source_device_id": dev_id,
                "source_path": "/Users/me/report.pdf",
            },
            headers=user_hdr,
        )
        assert created.status_code == 201, created.text
        file_id = created.json()["file"]["id"]
        upload_url = created.json()["upload"]["url"]

        listed = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        assert len(listed) == 1
        assert listed[0]["file_id"] == file_id
        assert listed[0]["name"] == "report.pdf"
        assert listed[0]["encrypted"] is False
        assert listed[0]["status"] == "uploading"
        assert listed[0]["source_kind"] == "device"
        assert listed[0]["source_device_id"] == dev_id
        assert listed[0]["source_device_name"] == "Mac Studio"
        assert listed[0]["source_path"] == "/Users/me/report.pdf"
        assert listed[0]["transferred_bytes"] == 0

        # Foreign user cannot report progress on another user's upload.
        foreign_prog = await client.post(
            f"/drive/uploads/{file_id}/progress",
            json={"phase": "uploading", "transferred_bytes": 100},
            headers=other_hdr,
        )
        assert foreign_prog.status_code == 403

        # Connector device credentials can report progress (e.g. direct S3 stream from Device/push_drive_file).
        dev_prog = await client.post(
            f"/drive/uploads/{file_id}/progress",
            json={
                "phase": "uploading",
                "transferred_bytes": 4096,
                "total_bytes": len(payload),
                "bytes_per_second": 2048,
            },
            headers=dev_hdr,
        )
        assert dev_prog.status_code == 200, dev_prog.text
        assert dev_prog.json()["transferred_bytes"] == 4096
        assert dev_prog.json()["bytes_per_second"] == 2048
        assert dev_prog.json()["status"] == "uploading"

        # Progress clamping: transferred > total clamps to total.
        user_prog = await client.post(
            f"/drive/uploads/{file_id}/progress",
            json={
                "phase": "completing",
                "transferred_bytes": len(payload) + 9999,
                "bytes_per_second": 8192,
            },
            headers=user_hdr,
        )
        assert user_prog.status_code == 200, user_prog.text
        assert user_prog.json()["transferred_bytes"] == len(payload)
        assert user_prog.json()["status"] == "completing"

        # Complete upload transitions transfer to done.
        fake_store.objects[fake_store.url_to_key[upload_url]] = payload
        completed = await client.post(f"/drive/files/{file_id}/complete", json={}, headers=user_hdr)
        assert completed.status_code == 200, completed.text

        after_done = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        assert after_done[0]["status"] == "done"
        assert after_done[0]["transferred_bytes"] == len(payload)
        assert after_done[0]["bytes_per_second"] is None
        assert after_done[0]["completed_at_ms"] is not None

        # Post-terminal progress report is ignored and returns terminal state unchanged.
        late_prog = await client.post(
            f"/drive/uploads/{file_id}/progress",
            json={"phase": "uploading", "transferred_bytes": 100},
            headers=dev_hdr,
        )
        assert late_prog.status_code == 200
        assert late_prog.json()["status"] == "done"
        assert late_prog.json()["transferred_bytes"] == len(payload)

        # Deleting a ready file does NOT mark the finished transfer as cancelled/failed.
        del_ready = await client.delete(f"/drive/files/{file_id}", headers=user_hdr)
        assert del_ready.status_code == 200
        after_del_ready = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        assert after_del_ready[0]["status"] == "done"

        # 2. assistant_vfs uploads MUST NOT appear in drive transfers.
        vfs_bytes = b"orches vfs note"
        vfs_res = await client.post(
            "/drive/uploads",
            json={
                "purpose": "assistant_vfs",
                "size_bytes": len(vfs_bytes),
                "sha256": _sha256_hex(vfs_bytes),
                "vfs_path": "notes/todo.md",
                "filename": "todo.md",
            },
            headers=user_hdr,
        )
        assert vfs_res.status_code == 201, vfs_res.text
        vfs_file_id = vfs_res.json()["file"]["id"]
        transfers_after_vfs = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        assert all(t["file_id"] != vfs_file_id for t in transfers_after_vfs)
        vfs_prog = await client.post(
            f"/drive/uploads/{vfs_file_id}/progress",
            json={"phase": "uploading", "transferred_bytes": 5},
            headers=user_hdr,
        )
        assert vfs_prog.status_code == 422

        # 3. Encrypted ephemeral_key attachment strips plaintext metadata from transfer ledger.
        enc_bytes = b"ciphertext-blob-bytes" * 20
        nonce_b64 = base64.b64encode(b"0123456789ab").decode("ascii")
        enc_res = await client.post(
            "/drive/uploads",
            json={
                "purpose": "transfer",
                "size_bytes": len(enc_bytes),
                "sha256": _sha256_hex(enc_bytes),
                "filename": "secret-salary.xlsx",
                "folder": "/Transfers",
                "encryption_mode": "ephemeral_key",
                "encryption_nonce": nonce_b64,
                "source_kind": "attachment",
                "source_path": "/Users/me/secret-salary.xlsx",
            },
            headers=user_hdr,
        )
        assert enc_res.status_code == 201, enc_res.text
        enc_id = enc_res.json()["file"]["id"]
        transfers_with_enc = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        enc_task = next(t for t in transfers_with_enc if t["file_id"] == enc_id)
        assert enc_task["encrypted"] is True
        assert enc_task["name"] is None
        assert enc_task["drive_path"] is None
        assert enc_task["source_path"] is None
        assert enc_task["source_kind"] == "attachment"
        assert enc_task["status"] == "uploading"

        # Aborting pending upload with reason=failed records failed status + error message.
        fail_res = await client.delete(
            f"/drive/files/{enc_id}",
            params={"reason": "failed", "error": "S3 network timeout"},
            headers=user_hdr,
        )
        assert fail_res.status_code == 200
        transfers_after_fail = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        enc_after_fail = next(t for t in transfers_after_fail if t["file_id"] == enc_id)
        assert enc_after_fail["status"] == "failed"
        assert enc_after_fail["error"] == "S3 network timeout"

        # 4. Pending upload cancelled without reason defaults to cancelled, and clear_finished leaves active tasks intact.
        cancel_bytes = b"cancel-me"
        cancel_res = await client.post(
            "/drive/uploads",
            json={
                "purpose": "transfer",
                "size_bytes": len(cancel_bytes),
                "sha256": _sha256_hex(cancel_bytes),
                "filename": "cancelled.bin",
            },
            headers=user_hdr,
        )
        cancel_id = cancel_res.json()["file"]["id"]
        assert (await client.delete(f"/drive/files/{cancel_id}", headers=user_hdr)).status_code == 200

        active_bytes = b"still-running"
        active_res = await client.post(
            "/drive/uploads",
            json={
                "purpose": "transfer",
                "size_bytes": len(active_bytes),
                "sha256": _sha256_hex(active_bytes),
                "filename": "active.bin",
            },
            headers=user_hdr,
        )
        active_id = active_res.json()["file"]["id"]

        # Clear finished removes done/failed/cancelled but keeps active uploading entry.
        clear_res = await client.delete("/drive/transfers", headers=user_hdr)
        assert clear_res.status_code == 200
        remaining = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        assert [t["file_id"] for t in remaining] == [active_id]

        # Dismiss single entry removes it.
        dismiss_res = await client.delete(f"/drive/transfers/{active_id}", headers=user_hdr)
        assert dismiss_res.status_code == 200
        assert dismiss_res.json()["ok"] is True
        assert (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"] == []


@pytest.mark.asyncio
async def test_drive_transfer_events_pubsub_delivers_upsert_remove_cleared(
    settings, db_engine, redis_client, router_pool, push_provider
) -> None:
    test_app, _ = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider)
    transport = httpx.ASGITransport(app=test_app)
    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        user, user_hdr = await _register_user(client, "transfers-sse@example.test")

        events: list[tuple[str, dict]] = []

        async def _collect() -> None:
            async with test_app.state.drive_service.open_transfer_events(user["id"]) as sub:
                while len(events) < 4:
                    ev = await sub.next_event(timeout=2.0)
                    if ev is None:
                        break
                    events.append((ev.event, ev.payload))

        collector = asyncio.create_task(_collect())
        await asyncio.sleep(0.05)

        data = b"event-stream-payload"
        created = await client.post(
            "/drive/uploads",
            json={
                "purpose": "transfer",
                "size_bytes": len(data),
                "sha256": _sha256_hex(data),
                "filename": "stream.bin",
            },
            headers=user_hdr,
        )
        file_id = created.json()["file"]["id"]

        await client.post(
            f"/drive/uploads/{file_id}/progress",
            json={"phase": "uploading", "transferred_bytes": 10, "bytes_per_second": 50},
            headers=user_hdr,
        )
        await client.delete(f"/drive/files/{file_id}", params={"reason": "cancelled"}, headers=user_hdr)
        await client.delete("/drive/transfers", headers=user_hdr)

        await asyncio.wait_for(collector, timeout=3.0)
        assert [name for name, _ in events] == ["upsert", "upsert", "upsert", "cleared"]
        assert events[0][1]["status"] == "uploading"
        assert events[1][1]["transferred_bytes"] == 10
        assert events[2][1]["status"] == "cancelled"
        assert file_id in events[3][1]["removed_ids"]


@pytest.mark.asyncio
async def test_mcp_save_to_drive_tracks_transfer_passes_file_id_and_marks_failures(
    settings, db_engine, redis_client, router_pool, push_provider
) -> None:
    test_app, fake_store = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider)
    transport = httpx.ASGITransport(app=test_app)
    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        _, user_hdr = await _register_user(client, "mcp-transfer@example.test")
        dev = (
            await client.post(
                "/devices/register",
                json={"name": "Work Linux", "platform": "linux", "mode_hint": "normal"},
                headers=user_hdr,
            )
        ).json()["device"]
        await test_app.state.device_service.handle_presence_report(
            authenticated_device_id=dev["id"],
            report=PresenceReport(
                device_id=dev["id"],
                platform="linux",
                connector_version="3.0.0",
                mode_hint="normal",
                sent_at=utc_now_iso(),
            ),
        )

        # Grant MCP token.
        reg = (
            await client.post(
                "/oauth/register",
                json={"client_name": "OrchesCLI", "redirect_uris": ["http://localhost:9999/cb"]},
            )
        ).json()
        verifier = "v" * 48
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
                headers=user_hdr,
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
        ).json()
        mcp_hdr = {"Authorization": f"Bearer {tok['access_token']}"}

        # Case 1: Successful save_to_drive -> passes file_id & expected_sha256 to Device/push_drive_file
        # and leaves a done transfer entry with source_kind="mcp".
        content = b"mcp exported artifact bytes"
        sha = _sha256_hex(content)
        pushed_payloads: list[dict] = []

        def _ok_handler(svc, method, payload, meta):
            if svc == "aa.v3.Device" and method == "fs_stat":
                return {
                    "is_file": True,
                    "path": payload["file_path"],
                    "name": "artifact.tar.gz",
                    "size_bytes": len(content),
                    "sha256": sha,
                }
            if svc == "aa.v3.Device" and method == "push_drive_file":
                pushed_payloads.append(dict(payload))
                url = payload["upload_url"]
                fake_store.objects[fake_store.url_to_key[url]] = content
                return {"size_bytes": len(content), "sha256": sha, "etag": "etag-mcp"}
            raise AssertionError(f"unexpected rpc {svc}/{method}")

        router_pool.rpc_handlers[dev["id"]] = _ok_handler
        ok_res = await client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "save_to_drive",
                    "arguments": {
                        "device_id": dev["id"],
                        "file_path": "/tmp/artifact.tar.gz",
                        "drive_folder": "/Releases",
                    },
                },
            },
            headers=mcp_hdr,
        )
        assert ok_res.status_code == 200, ok_res.text
        assert ok_res.json()["result"]["isError"] is False
        assert len(pushed_payloads) == 1
        assert pushed_payloads[0]["file_id"].startswith("drv_")
        assert pushed_payloads[0]["expected_sha256"] == sha

        transfers = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        assert len(transfers) == 1
        assert transfers[0]["file_id"] == pushed_payloads[0]["file_id"]
        assert transfers[0]["status"] == "done"
        assert transfers[0]["source_kind"] == "mcp"
        assert transfers[0]["source_device_id"] == dev["id"]
        assert transfers[0]["source_device_name"] == "Work Linux"
        assert transfers[0]["source_path"] == "/tmp/artifact.tar.gz"
        assert transfers[0]["folder"] == "/Releases"

        # Case 2: Failed push_drive_file marks transfer as failed with error message.
        def _fail_handler(svc, method, payload, meta):
            if svc == "aa.v3.Device" and method == "fs_stat":
                return {
                    "is_file": True,
                    "path": payload["file_path"],
                    "name": "broken.bin",
                    "size_bytes": len(content),
                    "sha256": sha,
                }
            if svc == "aa.v3.Device" and method == "push_drive_file":
                raise RuntimeError("S3 upload connection reset")
            raise AssertionError(f"unexpected rpc {svc}/{method}")

        router_pool.rpc_handlers[dev["id"]] = _fail_handler
        fail_res = await client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "save_to_drive",
                    "arguments": {
                        "device_id": dev["id"],
                        "file_path": "/tmp/broken.bin",
                    },
                },
            },
            headers=mcp_hdr,
        )
        assert fail_res.status_code == 200
        assert fail_res.json()["result"]["isError"] is True

        transfers_after = (await client.get("/drive/transfers", headers=user_hdr)).json()["transfers"]
        broken = next(t for t in transfers_after if t["name"] == "broken.bin")
        assert broken["status"] == "failed"
        assert broken["source_kind"] == "mcp"
        assert "S3 upload connection reset" in (broken["error"] or "")
