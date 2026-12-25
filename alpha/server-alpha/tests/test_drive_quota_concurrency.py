from __future__ import annotations

import asyncio
import hashlib
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.app import create_app
from aa_control.core.models import PresignedHttpTarget
from aa_control.infra.db.repos.drive_fs import _drive_lock_key
from aa_control.infra.object_store import StoredObjectMeta


class SlowPresignObjectStore:
    """Fake ObjectStorePort whose presign_upload yields to maximize concurrency overlap."""

    def __init__(self, *, presign_delay_seconds: float = 0.05) -> None:
        self.presign_delay_seconds = presign_delay_seconds
        self.fail_next_presign = False
        self.presign_calls = 0
        self.on_presign_enter = None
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
        self.presign_calls += 1
        if self.on_presign_enter is not None:
            await self.on_presign_enter(object_key)
        if self.presign_delay_seconds > 0:
            await asyncio.sleep(self.presign_delay_seconds)
        if self.fail_next_presign:
            self.fail_next_presign = False
            raise RuntimeError("simulated object store presign failure")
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
        return StoredObjectMeta(size_bytes=len(raw), etag="etag-quota-test")

    async def delete_object(self, object_key: str) -> bool:
        self.objects.pop(object_key, None)
        return True

    async def close(self) -> None:
        return None


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store: SlowPresignObjectStore):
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


@pytest.mark.asyncio
async def test_concurrent_drive_uploads_enforce_quota_atomically(
    settings, db_engine: AsyncEngine, redis_client, router_pool, push_provider
) -> None:
    """Two concurrent 60-byte uploads against a 100-byte quota must allow at most one and reject the second."""
    store = SlowPresignObjectStore(presign_delay_seconds=0.05)
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        user, headers = await _register_user(client, "quota-race@example.test")
        user_id = user["id"]

        await test_app.state.repo.upsert_drive_policy(
            user_id=user_id,
            quota_bytes=100,
            max_file_bytes=100,
            default_ttl_seconds=3600,
            max_ttl_seconds=86400,
            updated_by="test",
        )

        payload_a = b"a" * 60
        payload_b = b"b" * 60
        req_a = {
            "purpose": "transfer",
            "size_bytes": len(payload_a),
            "sha256": _sha256_hex(payload_a),
            "filename": "part-a.bin",
            "mime_type": "application/octet-stream",
        }
        req_b = {
            "purpose": "transfer",
            "size_bytes": len(payload_b),
            "sha256": _sha256_hex(payload_b),
            "filename": "part-b.bin",
            "mime_type": "application/octet-stream",
        }

        res_a, res_b = await asyncio.gather(
            client.post("/drive/uploads", json=req_a, headers=headers),
            client.post("/drive/uploads", json=req_b, headers=headers),
        )
        statuses = sorted([res_a.status_code, res_b.status_code])
        assert statuses == [201, 403], f"expected [201, 403], got {statuses}: {res_a.text} | {res_b.text}"

        rejected = res_a if res_a.status_code == 403 else res_b
        assert rejected.json()["code"] == "drive_quota_exceeded"
        assert store.presign_calls == 1

        quota = (await client.get("/drive/quota", headers=headers)).json()
        assert quota["used_bytes"] == 0
        assert quota["reserved_bytes"] == 60
        assert quota["remaining_bytes"] == 40

        # Exact remaining 40 bytes still fit; also verify on PostgreSQL that the advisory lock
        # is NOT held across store.presign_upload (probed cleanly without a competing caller).
        lock_free_during_presign: list[bool] = []
        if db_engine.dialect.name == "postgresql":
            lock_key = _drive_lock_key(user_id)

            async def _probe_lock(_object_key: str) -> None:
                async with db_engine.begin() as conn:
                    acquired = (
                        await conn.execute(
                            text("SELECT pg_try_advisory_xact_lock(:key)"),
                            {"key": lock_key},
                        )
                    ).scalar_one()
                    lock_free_during_presign.append(bool(acquired))

            store.on_presign_enter = _probe_lock

        payload_c = b"c" * 40
        res_c = await client.post(
            "/drive/uploads",
            json={
                "purpose": "transfer",
                "size_bytes": len(payload_c),
                "sha256": _sha256_hex(payload_c),
                "filename": "part-c.bin",
            },
            headers=headers,
        )
        assert res_c.status_code == 201, res_c.text
        if db_engine.dialect.name == "postgresql":
            assert lock_free_during_presign == [True]
        store.on_presign_enter = None

        payload_d = b"d"
        res_d = await client.post(
            "/drive/uploads",
            json={
                "purpose": "transfer",
                "size_bytes": len(payload_d),
                "sha256": _sha256_hex(payload_d),
                "filename": "part-d.bin",
            },
            headers=headers,
        )
        assert res_d.status_code == 403
        assert res_d.json()["code"] == "drive_quota_exceeded"


@pytest.mark.asyncio
async def test_concurrent_drive_uploads_burst_and_cross_account_isolation(
    settings, db_engine: AsyncEngine, redis_client, router_pool, push_provider
) -> None:
    """Burst concurrent uploads enforce per-account quota while unrelated accounts proceed independently."""
    store = SlowPresignObjectStore(presign_delay_seconds=0.02)
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    transport = httpx.ASGITransport(app=test_app)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        user_a, hdr_a = await _register_user(client, "quota-burst-a@example.test")
        user_b, hdr_b = await _register_user(client, "quota-burst-b@example.test")

        await test_app.state.repo.upsert_drive_policy(
            user_id=user_a["id"],
            quota_bytes=100,
            max_file_bytes=100,
            default_ttl_seconds=3600,
            max_ttl_seconds=86400,
            updated_by="test",
        )
        await test_app.state.repo.upsert_drive_policy(
            user_id=user_b["id"],
            quota_bytes=150,
            max_file_bytes=100,
            default_ttl_seconds=3600,
            max_ttl_seconds=86400,
            updated_by="test",
        )

        payload = b"x" * 60
        sha = _sha256_hex(payload)

        def _post(hdr: dict[str, str], idx: int):
            return client.post(
                "/drive/uploads",
                json={
                    "purpose": "transfer",
                    "size_bytes": len(payload),
                    "sha256": sha,
                    "filename": f"file-{idx}.bin",
                },
                headers=hdr,
            )

        results = await asyncio.gather(
            *[_post(hdr_a, i) for i in range(5)],
            *[_post(hdr_b, i) for i in range(2)],
        )
        a_results = results[:5]
        b_results = results[5:]

        a_ok = [r for r in a_results if r.status_code == 201]
        a_rej = [r for r in a_results if r.status_code == 403]
        assert len(a_ok) == 1
        assert len(a_rej) == 4
        assert all(r.json()["code"] == "drive_quota_exceeded" for r in a_rej)

        assert [r.status_code for r in b_results] == [201, 201]

        quota_a = (await client.get("/drive/quota", headers=hdr_a)).json()
        quota_b = (await client.get("/drive/quota", headers=hdr_b)).json()
        assert quota_a["reserved_bytes"] == 60
        assert quota_b["reserved_bytes"] == 120


@pytest.mark.asyncio
async def test_drive_upload_presign_failure_releases_reserved_quota(
    settings, db_engine: AsyncEngine, redis_client, router_pool, push_provider
) -> None:
    """If presign_upload fails after reserving the pending row, the reservation is released cleanly."""
    store = SlowPresignObjectStore(presign_delay_seconds=0.0)
    test_app = _make_drive_app(settings, db_engine, redis_client, router_pool, push_provider, store)
    transport = httpx.ASGITransport(app=test_app, raise_app_exceptions=False)

    async with httpx.AsyncClient(transport=transport, base_url="https://api.v3.example.test") as client:
        user, headers = await _register_user(client, "quota-rollback@example.test")
        await test_app.state.repo.upsert_drive_policy(
            user_id=user["id"],
            quota_bytes=100,
            max_file_bytes=100,
            default_ttl_seconds=3600,
            max_ttl_seconds=86400,
            updated_by="test",
        )

        payload = b"z" * 60
        req_body = {
            "purpose": "transfer",
            "size_bytes": len(payload),
            "sha256": _sha256_hex(payload),
            "filename": "retry.bin",
        }

        store.fail_next_presign = True
        failed = await client.post("/drive/uploads", json=req_body, headers=headers)
        assert failed.status_code == 500

        quota_after_fail = (await client.get("/drive/quota", headers=headers)).json()
        assert quota_after_fail["reserved_bytes"] == 0
        assert quota_after_fail["remaining_bytes"] == 100

        retry = await client.post("/drive/uploads", json=req_body, headers=headers)
        assert retry.status_code == 201, retry.text
        quota_after_retry = (await client.get("/drive/quota", headers=headers)).json()
        assert quota_after_retry["reserved_bytes"] == 60
