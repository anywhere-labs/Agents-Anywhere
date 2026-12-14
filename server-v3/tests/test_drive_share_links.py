from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from aa_control.app import create_app
from aa_control.core.models import PresignedHttpTarget
from aa_control.infra.object_store import StoredObjectMeta


class FakeObjectStore:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.presign_download_calls: list[dict[str, object]] = []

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
        exp = (datetime.now(UTC) + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
        return PresignedHttpTarget(
            method="PUT",
            url=f"https://s3.test/{object_key}",
            headers={"Content-Length": str(size_bytes)},
            expires_at=exp,
        )

    async def presign_download(
        self,
        *,
        object_key: str,
        filename: str | None,
        content_type: str | None,
        expires_seconds: int,
    ) -> PresignedHttpTarget:
        self.presign_download_calls.append(
            {
                "object_key": object_key,
                "filename": filename,
                "content_type": content_type,
                "expires_seconds": expires_seconds,
            }
        )
        exp = (datetime.now(UTC) + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
        return PresignedHttpTarget(
            method="GET",
            url=f"https://s3.test/{object_key}?sig=fresh&exp={expires_seconds}",
            headers={},
            expires_at=exp,
        )

    async def head_object(self, object_key: str) -> StoredObjectMeta | None:
        raw = self.objects.get(object_key)
        if raw is None:
            return None
        return StoredObjectMeta(size_bytes=len(raw), etag="etag-share-test")

    async def delete_object(self, object_key: str) -> bool:
        self.objects.pop(object_key, None)
        return True

    async def close(self) -> None:
        return None


async def _register(client: httpx.AsyncClient, email: str) -> dict[str, str]:
    res = await client.post(
        "/auth/register",
        json={"email": email, "password": "password-1234", "display_name": email.split("@")[0]},
    )
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


async def _upload_file(
    client: httpx.AsyncClient,
    store: FakeObjectStore,
    headers: dict[str, str],
    *,
    filename: str = "report.pdf",
    content: bytes = b"hello drive",
    encryption_mode: str = "none",
    ttl_seconds: int = 86400,
) -> dict:
    payload: dict[str, object] = {
        "purpose": "transfer",
        "size_bytes": len(content),
        "sha256": hashlib.sha256(content).hexdigest(),
        "mime_type": "application/pdf",
        "ttl_seconds": ttl_seconds,
        "encryption_mode": encryption_mode,
    }
    if encryption_mode != "none":
        payload["folder"] = "/"
        payload["encryption_nonce"] = "AAAAAAAAAAAAAAAA"
        payload["encryption_key_version"] = 1
        payload["encrypted_meta"] = "c2VjcmV0"
    else:
        payload["filename"] = filename
        payload["path"] = f"/{filename}"
    res = await client.post("/drive/uploads", headers=headers, json=payload)
    assert res.status_code == 201, res.text
    file_id = res.json()["file"]["id"]
    upload_url = res.json()["upload"]["url"]
    key = upload_url.removeprefix("https://s3.test/")
    store.objects[key] = content
    done = await client.post(f"/drive/files/{file_id}/complete", headers=headers, json={})
    assert done.status_code == 200, done.text
    return done.json()


@pytest.mark.asyncio
async def test_drive_short_download_link_lifecycle_redirect_and_revocation(
    settings, db_engine, redis_client, router_pool, push_provider
) -> None:
    store = FakeObjectStore()
    cfg = settings.__class__(
        **{
            **settings.__dict__,
            "web_origin": "https://aa.example.com",
            "public_origin": "https://aa.example.com/api/control",
        }
    )
    app = create_app(
        settings=cfg,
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

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        owner_headers = await _register(client, "owner@example.com")
        other_headers = await _register(client, "other@example.com")

        plain_file = await _upload_file(client, store, owner_headers, filename="design.pdf", ttl_seconds=7200)
        file_id = plain_file["id"]

        # 1. Create a short download link with custom TTL (clamped to file expiry when longer)
        created = await client.post(
            f"/drive/files/{file_id}/share-links",
            headers=owner_headers,
            json={"expires_in_seconds": 3600},
        )
        assert created.status_code == 201, created.text
        link = created.json()
        assert link["file_id"] == file_id
        assert len(link["code"]) == 12
        assert link["code"].isalnum()
        assert link["url"] == f"https://aa.example.com/d/{link['code']}"
        assert link["download_count"] == 0

        # Non-owner cannot list, create, or revoke links for another user's file
        assert (await client.get(f"/drive/files/{file_id}/share-links", headers=other_headers)).status_code == 403
        assert (
            await client.post(f"/drive/files/{file_id}/share-links", headers=other_headers, json={})
        ).status_code == 403
        assert (
            await client.delete(
                f"/drive/files/{file_id}/share-links/{link['id']}", headers=other_headers
            )
        ).status_code == 403

        # 2. List active links
        listed = await client.get(f"/drive/files/{file_id}/share-links", headers=owner_headers)
        assert listed.status_code == 200
        assert [row["id"] for row in listed.json()["links"]] == [link["id"]]

        # 3. Unauthenticated HEAD /d/{code} redirects without incrementing download_count
        head_res = await client.head(f"/d/{link['code']}", follow_redirects=False)
        assert head_res.status_code == 302
        assert head_res.headers["location"].startswith("https://s3.test/")
        assert head_res.headers["cache-control"] == "no-store"
        assert head_res.headers["referrer-policy"] == "no-referrer"
        assert "noindex" in head_res.headers["x-robots-tag"]
        after_head = await client.get(f"/drive/files/{file_id}/share-links", headers=owner_headers)
        assert after_head.json()["links"][0]["download_count"] == 0

        # 4. Unauthenticated GET /d/{code} redirects to fresh presigned URL & increments download_count
        get_res = await client.get(f"/d/{link['code']}", follow_redirects=False)
        assert get_res.status_code == 302
        assert get_res.headers["location"].startswith("https://s3.test/")
        after_get = await client.get(f"/drive/files/{file_id}/share-links", headers=owner_headers)
        assert after_get.json()["links"][0]["download_count"] == 1
        assert after_get.json()["links"][0]["last_downloaded_at"] is not None

        # 5. Revoke link -> immediately stops working (404 JSON for API, 404 HTML for browser)
        rev = await client.delete(f"/drive/files/{file_id}/share-links/{link['id']}", headers=owner_headers)
        assert rev.status_code == 200
        assert rev.json() == {"ok": True}

        revoked_api = await client.get(
            f"/d/{link['code']}",
            headers={"Accept": "application/json"},
            follow_redirects=False,
        )
        assert revoked_api.status_code == 404
        assert revoked_api.json()["code"] == "drive_share_link_invalid"

        revoked_html = await client.get(
            f"/d/{link['code']}",
            headers={"Accept": "text/html,application/xhtml+xml"},
            follow_redirects=False,
        )
        assert revoked_html.status_code == 404
        assert "text/html" in revoked_html.headers["content-type"]
        assert "此下载链接已失效" in revoked_html.text

        # Active list is now empty
        empty_list = await client.get(f"/drive/files/{file_id}/share-links", headers=owner_headers)
        assert empty_list.json()["links"] == []

        # 6. Deleting a file immediately invalidates its active short download link
        created2 = await client.post(
            f"/drive/files/{file_id}/share-links",
            headers=owner_headers,
            json={"expires_in_seconds": 86400 * 10},  # clamped to file expiry
        )
        assert created2.status_code == 201
        link2 = created2.json()
        assert link2["expires_at"] == plain_file["expires_at"]

        del_file = await client.delete(f"/drive/files/{file_id}", headers=owner_headers)
        assert del_file.status_code == 200
        after_del = await client.get(f"/d/{link2['code']}", follow_redirects=False)
        assert after_del.status_code == 404

        # 7. Encrypted files are strictly refused from creating public download links
        enc_file = await _upload_file(
            client,
            store,
            owner_headers,
            filename="secret.bin",
            encryption_mode="account_dek",
        )
        enc_res = await client.post(
            f"/drive/files/{enc_file['id']}/share-links",
            headers=owner_headers,
            json={},
        )
        assert enc_res.status_code == 422
        assert enc_res.json()["code"] == "drive_encrypted_file_no_public_link"
