from __future__ import annotations

import asyncio
import hashlib
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.app import create_app
from aa_control.core.errors import UpstreamUnavailableError
from aa_control.core.models import PresignedHttpTarget
from aa_control.infra.db.repos.drive_fs import _drive_lock_key
from aa_control.infra.object_store import StoredObjectMeta


class HookableObjectStore:
    """In-memory ObjectStorePort with deterministic hooks for head_object and delete_object races."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.url_to_key: dict[str, str] = {}
        self.head_hooks: dict[str, Callable[[str], Awaitable[None]]] = {}
        self.delete_hooks: dict[str, Callable[[str], Awaitable[None]]] = {}
        self.deleted_keys: list[str] = []
        self.fail_next_delete = False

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
        hook = self.head_hooks.get(object_key)
        if hook is not None:
            await hook(object_key)
        raw = self.objects.get(object_key)
        if raw is None:
            return None
        return StoredObjectMeta(size_bytes=len(raw), etag=f"etag-{len(raw)}")

    async def delete_object(self, object_key: str) -> bool:
        hook = self.delete_hooks.get(object_key)
        if hook is not None:
            await hook(object_key)
        if self.fail_next_delete:
            self.fail_next_delete = False
            raise UpstreamUnavailableError("simulated object store DELETE failure")
        self.deleted_keys.append(object_key)
        self.objects.pop(object_key, None)
        return True

    async def close(self) -> None:
        return None


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store: HookableObjectStore):
    return create_app(
        settings=settings,
        engine=db_engine,
        redis_client=redis_client,
        router_pool=router_pool,
        push_provider=push_provider,
        object_store=store,
        start_push_worker=False,
        start_drive_cleanup_worker=False,
        start_oidc_sync_worker=False,
        start_analytics_prewarm_worker=False,
    )


async def _register_user(client: httpx.AsyncClient, email: str) -> tuple[dict, dict[str, str]]:
    res = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": email.split("@")[0]},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    return body["user"], {"Authorization": f"Bearer {body['access_token']}"}


async def _create_and_stage_upload(
    client: httpx.AsyncClient,
    store: HookableObjectStore,
    headers: dict[str, str],
    *,
    payload: bytes,
    path: str | None = None,
    filename: str | None = None,
    on_conflict: str | None = None,
) -> tuple[str, str]:
    body: dict[str, object] = {
        "purpose": "transfer",
        "size_bytes": len(payload),
        "sha256": _sha256_hex(payload),
        "mime_type": "text/plain",
    }
    if path is not None:
        body["path"] = path
    if filename is not None:
        body["filename"] = filename
    if on_conflict is not None:
        body["on_conflict"] = on_conflict

    created = await client.post("/drive/uploads", json=body, headers=headers)
    assert created.status_code == 201, created.text
    data = created.json()
    file_id = data["file"]["id"]
    object_key = store.url_to_key[data["upload"]["url"]]
    store.objects[object_key] = payload
    return file_id, object_key


@pytest.mark.asyncio
@pytest.mark.parametrize("on_conflict", ["replace", "rename", "fail"])
async def test_drive_confirm_uses_fresh_path_after_folder_rename(
    settings,
    db_engine: AsyncEngine,
    redis_client,
    router_pool,
    push_provider,
    on_conflict: str,
) -> None:
    """P1-1: Moving /old -> /new while confirm waits on head_object must settle A at /new/f without touching B at /old/f."""
    store = HookableObjectStore()
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        _, headers = await _register_user(client, f"rename-race-{on_conflict}@example.test")

        # 1. Create /old and start pending upload A targeting /old/f.txt.
        old_folder = await client.post("/drive/folders", json={"path": "/old"}, headers=headers)
        assert old_folder.status_code == 201, old_folder.text
        old_folder_id = old_folder.json()["id"]

        payload_a = b"file-A-payload-for-new-folder"
        file_a_id, key_a = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_a,
            path="/old/f.txt",
            on_conflict=on_conflict,
        )

        # 2. Block A's confirm inside store.head_object.
        head_entered = asyncio.Event()
        release_head = asyncio.Event()

        async def _block_head_a(_key: str) -> None:
            head_entered.set()
            await release_head.wait()

        store.head_hooks[key_a] = _block_head_a
        confirm_a_task = asyncio.create_task(
            client.post(f"/drive/files/{file_a_id}/complete", json={"on_conflict": on_conflict}, headers=headers)
        )
        await asyncio.wait_for(head_entered.wait(), timeout=3.0)

        # 3. While A is waiting on object storage, move /old -> /new (updating pending A to /new/f.txt)
        #    and upload + complete an unrelated file B at /old/f.txt.
        moved = await client.patch(f"/drive/folders/{old_folder_id}", json={"path": "/new"}, headers=headers)
        assert moved.status_code == 200, moved.text
        assert moved.json()["folder"]["path"] == "/new"
        assert moved.json()["moved_files"] == 1

        payload_b = b"file-B-payload-at-old-path"
        file_b_id, key_b = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_b,
            path="/old/f.txt",
            on_conflict="replace",
        )
        confirm_b = await client.post(f"/drive/files/{file_b_id}/complete", json={}, headers=headers)
        assert confirm_b.status_code == 200, confirm_b.text
        assert confirm_b.json()["path"] == "/old/f.txt"

        # 4. Unblock A's head_object and verify A settles at /new/f.txt while B stays intact at /old/f.txt.
        release_head.set()
        confirm_a = await asyncio.wait_for(confirm_a_task, timeout=3.0)
        assert confirm_a.status_code == 200, confirm_a.text
        body_a = confirm_a.json()
        assert body_a["id"] == file_a_id
        assert body_a["status"] == "ready"
        assert body_a["path"] == "/new/f.txt"
        assert body_a["parent_path"] == "/new"
        assert body_a["ref"] == "drive:/new/f.txt"

        # Both files resolve cleanly at their respective paths and neither object was deleted/superseded.
        resolved_a = await client.get("/drive/resolve", params={"path": "/new/f.txt"}, headers=headers)
        assert resolved_a.status_code == 200, resolved_a.text
        assert resolved_a.json()["file"]["id"] == file_a_id

        resolved_b = await client.get("/drive/resolve", params={"path": "/old/f.txt"}, headers=headers)
        assert resolved_b.status_code == 200, resolved_b.text
        assert resolved_b.json()["file"]["id"] == file_b_id

        old_entries = (await client.get("/drive/entries", params={"path": "/old"}, headers=headers)).json()
        new_entries = (await client.get("/drive/entries", params={"path": "/new"}, headers=headers)).json()
        assert [(f["id"], f["path"]) for f in old_entries["files"]] == [(file_b_id, "/old/f.txt")]
        assert [(f["id"], f["path"]) for f in new_entries["files"]] == [(file_a_id, "/new/f.txt")]

        assert store.objects[key_a] == payload_a
        assert store.objects[key_b] == payload_b
        assert key_b not in store.deleted_keys

        # Transfer ledger also reflects the settled moved path (/new/f.txt).
        transfers = (await client.get("/drive/transfers", headers=headers)).json()["transfers"]
        transfer_a = next(t for t in transfers if t["file_id"] == file_a_id)
        assert transfer_a["status"] == "done"
        assert transfer_a["folder"] == "/new"
        assert transfer_a["drive_path"] == "/new/f.txt"


@pytest.mark.asyncio
async def test_drive_confirm_default_rename_dedupes_in_moved_folder(
    settings,
    db_engine: AsyncEngine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    """P1-1: Under default rename, if /old -> /new AND /new/f.txt is taken, A dedupes inside /new (not /old)."""
    store = HookableObjectStore()
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        _, headers = await _register_user(client, "rename-dedupe-in-new@example.test")

        old_folder_id = (await client.post("/drive/folders", json={"path": "/old"}, headers=headers)).json()["id"]
        payload_a = b"file-A"
        file_a_id, key_a = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_a,
            path="/old/f.txt",
        )

        head_entered = asyncio.Event()
        release_head = asyncio.Event()

        async def _block_head_a(_key: str) -> None:
            head_entered.set()
            await release_head.wait()

        store.head_hooks[key_a] = _block_head_a
        confirm_a_task = asyncio.create_task(
            client.post(f"/drive/files/{file_a_id}/complete", json={}, headers=headers)
        )
        await asyncio.wait_for(head_entered.wait(), timeout=3.0)

        # Move /old -> /new, create B at /old/f.txt, and create C at /new/f.txt.
        assert (await client.patch(f"/drive/folders/{old_folder_id}", json={"path": "/new"}, headers=headers)).status_code == 200
        payload_b = b"file-B"
        file_b_id, key_b = await _create_and_stage_upload(client, store, headers, payload=payload_b, path="/old/f.txt")
        assert (await client.post(f"/drive/files/{file_b_id}/complete", json={}, headers=headers)).status_code == 200
        payload_c = b"file-C"
        file_c_id, key_c = await _create_and_stage_upload(client, store, headers, payload=payload_c, path="/new/f.txt")
        assert (await client.post(f"/drive/files/{file_c_id}/complete", json={}, headers=headers)).status_code == 200

        release_head.set()
        confirm_a = await asyncio.wait_for(confirm_a_task, timeout=3.0)
        assert confirm_a.status_code == 200, confirm_a.text
        assert confirm_a.json()["path"] == "/new/f (1).txt"
        assert confirm_a.json()["parent_path"] == "/new"

        assert store.objects[key_a] == payload_a
        assert store.objects[key_b] == payload_b
        assert store.objects[key_c] == payload_c


@pytest.mark.asyncio
async def test_drive_expired_reservation_late_confirm_cannot_overcommit_quota(
    settings,
    db_engine: AsyncEngine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    """P1-2(a): Confirm starts before upload_expires_at, expires during head_object, B fills quota -> A fails with upload_expired."""
    store = HookableObjectStore()
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    now_box = [1_700_000_000]
    test_app.state.drive_service._now = lambda: now_box[0]
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        user, headers = await _register_user(client, "expiry-quota-race@example.test")
        await test_app.state.repo.upsert_drive_policy(
            user_id=user["id"],
            quota_bytes=100,
            max_file_bytes=100,
            default_ttl_seconds=3600,
            max_ttl_seconds=86400,
            updated_by="test",
        )

        # 1. Reserve 100-byte upload A (fills full quota while valid).
        payload_a = b"a" * 100
        file_a_id, key_a = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_a,
            filename="a.bin",
        )
        row_a = await test_app.state.repo.get_drive_file(file_a_id)
        assert row_a is not None

        # 2. Start confirm(A) 1 second before reservation expiry; block inside head_object.
        now_box[0] = row_a.upload_expires_at - 1
        head_entered = asyncio.Event()
        release_head = asyncio.Event()

        async def _block_head_a(_key: str) -> None:
            head_entered.set()
            await release_head.wait()

        store.head_hooks[key_a] = _block_head_a
        confirm_a_task = asyncio.create_task(
            client.post(f"/drive/files/{file_a_id}/complete", json={}, headers=headers)
        )
        await asyncio.wait_for(head_entered.wait(), timeout=3.0)

        # 3. Advance wall clock past A's upload_expires_at; new 100-byte upload B now claims the quota and completes.
        now_box[0] = row_a.upload_expires_at + 5
        payload_b = b"b" * 100
        file_b_id, key_b = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_b,
            filename="b.bin",
        )
        confirm_b = await client.post(f"/drive/files/{file_b_id}/complete", json={}, headers=headers)
        assert confirm_b.status_code == 200, confirm_b.text

        # 4. Unblock A's head_object: inside the account lock, A must re-check wall clock and reject as upload_expired.
        release_head.set()
        confirm_a = await asyncio.wait_for(confirm_a_task, timeout=3.0)
        assert confirm_a.status_code == 422, confirm_a.text
        assert confirm_a.json()["code"] == "upload_expired"

        # 5. Quota is strictly enforced (100/100), B survives intact, A is purged.
        quota = (await client.get("/drive/quota", headers=headers)).json()
        assert quota["used_bytes"] == 100
        assert quota["reserved_bytes"] == 0
        assert quota["remaining_bytes"] == 0
        assert quota["file_count"] == 1

        assert (await client.get(f"/drive/files/{file_b_id}", headers=headers)).status_code == 200
        assert store.objects[key_b] == payload_b
        assert key_a not in store.objects
        assert await test_app.state.repo.get_drive_file(file_a_id) is None


@pytest.mark.asyncio
async def test_drive_cleanup_does_not_delete_row_that_raced_to_ready(
    settings,
    db_engine: AsyncEngine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    """P1-2(b): Cleanup scans a pending row, confirm races to ready before cleanup claims -> ready row & object survive."""
    store = HookableObjectStore()
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    now_box = [1_700_000_000]
    test_app.state.drive_service._now = lambda: now_box[0]
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        _, headers = await _register_user(client, "cleanup-loses-to-ready@example.test")
        payload_a = b"important-ready-data"
        file_a_id, key_a = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_a,
            filename="keep-me.bin",
        )
        row_a = await test_app.state.repo.get_drive_file(file_a_id)
        assert row_a is not None

        # Pause cleanup immediately after list_expired_drive_files returns the pending snapshot.
        repo = test_app.state.repo
        orig_list_expired = repo.list_expired_drive_files
        scan_finished = asyncio.Event()
        resume_cleanup = asyncio.Event()

        async def _paused_list_expired(*, now_ts: int, limit: int = 100):
            rows = await orig_list_expired(now_ts=now_ts, limit=limit)
            scan_finished.set()
            await resume_cleanup.wait()
            return rows

        repo.list_expired_drive_files = _paused_list_expired  # type: ignore[method-assign]
        try:
            # Cleanup scans at upload_expires_at (simulating slight cross-worker skew / boundary scan).
            now_box[0] = row_a.upload_expires_at
            cleanup_task = asyncio.create_task(test_app.state.drive_service.cleanup_expired())
            await asyncio.wait_for(scan_finished.wait(), timeout=3.0)

            # Before cleanup claims the row, confirm completes while reservation is still valid (1s earlier worker clock).
            now_box[0] = row_a.upload_expires_at - 1
            confirm_res = await client.post(f"/drive/files/{file_a_id}/complete", json={}, headers=headers)
            assert confirm_res.status_code == 200, confirm_res.text
            assert confirm_res.json()["status"] == "ready"

            # Now resume cleanup at upload_expires_at: claim must see status=='ready' (not expired) and skip it!
            now_box[0] = row_a.upload_expires_at
            resume_cleanup.set()
            removed = await asyncio.wait_for(cleanup_task, timeout=3.0)
            assert removed == 0
        finally:
            repo.list_expired_drive_files = orig_list_expired  # type: ignore[method-assign]

        # Ready file and its S3 object must remain completely untouched.
        assert key_a not in store.deleted_keys
        assert store.objects[key_a] == payload_a
        fetched = await client.get(f"/drive/files/{file_a_id}", headers=headers)
        assert fetched.status_code == 200, fetched.text
        assert fetched.json()["status"] == "ready"


@pytest.mark.asyncio
async def test_drive_cleanup_claims_expired_pending_before_late_confirm(
    settings,
    db_engine: AsyncEngine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    """P1-2(c): Cleanup atomically claims expired pending row before late confirm -> confirm fails cleanly and object is deleted."""
    store = HookableObjectStore()
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    now_box = [1_700_000_000]
    test_app.state.drive_service._now = lambda: now_box[0]
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        _, headers = await _register_user(client, "cleanup-claims-first@example.test")
        payload_a = b"expired-upload-bytes"
        file_a_id, key_a = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_a,
            filename="abandoned.bin",
        )
        row_a = await test_app.state.repo.get_drive_file(file_a_id)
        assert row_a is not None

        # 1. Start confirm(A) before expiry and block in head_object.
        now_box[0] = row_a.upload_expires_at - 1
        head_entered = asyncio.Event()
        release_head = asyncio.Event()

        async def _block_head_a(_key: str) -> None:
            head_entered.set()
            await release_head.wait()

        store.head_hooks[key_a] = _block_head_a
        confirm_task = asyncio.create_task(
            client.post(f"/drive/files/{file_a_id}/complete", json={}, headers=headers)
        )
        await asyncio.wait_for(head_entered.wait(), timeout=3.0)

        # 2. Advance clock past expiry and run cleanup, blocking inside delete_object AFTER DB claim commits.
        now_box[0] = row_a.upload_expires_at + 10
        delete_entered = asyncio.Event()
        release_delete = asyncio.Event()

        async def _block_delete_a(_key: str) -> None:
            delete_entered.set()
            await release_delete.wait()

        store.delete_hooks[key_a] = _block_delete_a
        cleanup_task = asyncio.create_task(test_app.state.drive_service.cleanup_expired())
        await asyncio.wait_for(delete_entered.wait(), timeout=3.0)

        # Verify DB row is ALREADY claimed as 'deleted' BEFORE object storage deletion finishes!
        claimed_row = await test_app.state.repo.get_drive_file(file_a_id)
        assert claimed_row is not None
        assert claimed_row.status == "deleted"

        # 3. Release late confirm while cleanup is still deleting the object: confirm must fail cleanly.
        release_head.set()
        confirm_res = await asyncio.wait_for(confirm_task, timeout=3.0)
        assert confirm_res.status_code == 404, confirm_res.text

        # 4. Finish cleanup: object and DB row are both cleanly removed.
        release_delete.set()
        removed = await asyncio.wait_for(cleanup_task, timeout=3.0)
        assert removed == 1
        assert key_a not in store.objects
        assert await test_app.state.repo.get_drive_file(file_a_id) is None


@pytest.mark.asyncio
async def test_drive_cleanup_retains_deleted_row_and_retries_when_object_delete_fails(
    settings,
    db_engine: AsyncEngine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    """P1-2: If S3 DELETE fails after claiming an expired pending row, the row stays uncompletable ('deleted') and retries cleanly."""
    store = HookableObjectStore()
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    now_box = [1_700_000_000]
    test_app.state.drive_service._now = lambda: now_box[0]
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        _, headers = await _register_user(client, "cleanup-delete-retry@example.test")
        payload_a = b"retry-delete-bytes"
        file_a_id, key_a = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_a,
            filename="retry.bin",
        )
        row_a = await test_app.state.repo.get_drive_file(file_a_id)
        assert row_a is not None

        now_box[0] = row_a.upload_expires_at + 10
        store.fail_next_delete = True

        # First sweep claims the row ('deleted'), fails S3 delete, and retains the row for retry.
        removed_first = await test_app.state.drive_service.cleanup_expired()
        assert removed_first == 0
        retained = await test_app.state.repo.get_drive_file(file_a_id)
        assert retained is not None
        assert retained.status == "deleted"
        assert key_a in store.objects

        # A late confirm cannot resurrect the claimed row, and quota does not count it.
        late_confirm = await client.post(f"/drive/files/{file_a_id}/complete", json={}, headers=headers)
        assert late_confirm.status_code == 404
        quota = (await client.get("/drive/quota", headers=headers)).json()
        assert quota["used_bytes"] == 0
        assert quota["reserved_bytes"] == 0

        # Second sweep succeeds once object storage recovers, removing both object and DB row.
        removed_second = await test_app.state.drive_service.cleanup_expired()
        assert removed_second == 1
        assert key_a not in store.objects
        assert await test_app.state.repo.get_drive_file(file_a_id) is None


@pytest.mark.asyncio
async def test_drive_confirm_rereads_clock_after_acquiring_account_lock(
    settings,
    db_engine: AsyncEngine,
    redis_client,
    router_pool,
    push_provider,
) -> None:
    """P1-2: Even if head_object returns before expiry, advancing clock while waiting on the account lock rejects confirm."""
    store = HookableObjectStore()
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    now_box = [1_700_000_000]
    test_app.state.drive_service._now = lambda: now_box[0]
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        user, headers = await _register_user(client, "lock-clock-reread@example.test")
        payload_a = b"lock-wait-bytes"
        file_a_id, key_a = await _create_and_stage_upload(
            client,
            store,
            headers,
            payload=payload_a,
            filename="lock-wait.bin",
        )
        row_a = await test_app.state.repo.get_drive_file(file_a_id)
        assert row_a is not None

        now_box[0] = row_a.upload_expires_at - 1
        head_finished = asyncio.Event()

        async def _signal_after_head(_key: str) -> None:
            head_finished.set()

        store.head_hooks[key_a] = _signal_after_head

        lock_acquired = asyncio.Event()
        release_lock = asyncio.Event()

        async def _hold_account_lock() -> None:
            if db_engine.dialect.name == "postgresql":
                async with db_engine.begin() as conn:
                    await conn.execute(
                        text("SELECT pg_advisory_xact_lock(:key)"),
                        {"key": _drive_lock_key(user["id"])},
                    )
                    lock_acquired.set()
                    await release_lock.wait()
            else:
                async with test_app.state.repo._get_non_pg_drive_lock():
                    lock_acquired.set()
                    await release_lock.wait()

        holder_task = asyncio.create_task(_hold_account_lock())
        await asyncio.wait_for(lock_acquired.wait(), timeout=3.0)

        confirm_task = asyncio.create_task(
            client.post(f"/drive/files/{file_a_id}/complete", json={}, headers=headers)
        )
        await asyncio.wait_for(head_finished.wait(), timeout=3.0)
        # Give confirm_task a moment to enter place_drive_file and block on the account lock.
        await asyncio.sleep(0.05)
        assert not confirm_task.done()

        # Advance wall clock past upload_expires_at BEFORE releasing the account lock.
        now_box[0] = row_a.upload_expires_at + 1
        release_lock.set()
        await asyncio.wait_for(holder_task, timeout=3.0)

        confirm_res = await asyncio.wait_for(confirm_task, timeout=3.0)
        assert confirm_res.status_code == 422, confirm_res.text
        assert confirm_res.json()["code"] == "upload_expired"
        assert key_a not in store.objects
        assert await test_app.state.repo.get_drive_file(file_a_id) is None
