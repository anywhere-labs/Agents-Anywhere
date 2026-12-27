from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol
from urllib.parse import quote

import httpx
from loguru import logger

from aa_control.core.chat_models import ERR_ARTIFACT_NOT_FOUND
from aa_control.core.config import S3ObjectStoreConfig
from aa_control.core.drive import presign_s3_url, sign_s3_request_headers
from aa_control.core.errors import ConflictError, NotFoundError, UpstreamUnavailableError
from aa_control.core.models import PresignedHttpTarget


@dataclass(frozen=True)
class StoredObjectMeta:
    size_bytes: int
    etag: str | None = None
    content_type: str | None = None


class ObjectStorePort(Protocol):
    def build_object_key(self, *, user_id: str, purpose: str, file_id: str) -> str: ...

    async def presign_upload(
        self,
        *,
        object_key: str,
        size_bytes: int,
        content_type: str | None,
        expires_seconds: int,
    ) -> PresignedHttpTarget: ...

    async def presign_download(
        self,
        *,
        object_key: str,
        filename: str | None,
        content_type: str | None,
        expires_seconds: int,
    ) -> PresignedHttpTarget: ...

    async def head_object(self, object_key: str) -> StoredObjectMeta | None: ...

    async def read_range(self, object_key: str, offset: int, length: int, total: int, etag: str | None) -> bytes: ...

    async def delete_object(self, object_key: str) -> bool: ...

    async def close(self) -> None: ...


class S3ObjectStore:
    """Async S3-compatible object store using pure AWS SigV4 + httpx."""

    def __init__(
        self,
        config: S3ObjectStoreConfig,
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._config = config
        self._owns_client = http_client is None
        self._http = http_client or httpx.AsyncClient(timeout=15.0)

    async def close(self) -> None:
        if self._owns_client:
            await self._http.aclose()

    async def ensure_bucket(self) -> bool:
        """Idempotently verify or create the configured S3 bucket on startup (best-effort)."""
        head_url, head_headers = sign_s3_request_headers(
            method="HEAD",
            endpoint=self._config.endpoint,
            bucket=self._config.bucket,
            object_key="",
            access_key_id=self._config.access_key_id,
            secret_access_key=self._config.secret_access_key,
            region=self._config.region,
            path_style=self._config.path_style,
        )
        try:
            head_resp = await self._http.head(head_url, headers=head_headers)
        except Exception as exc:  # noqa: BLE001
            logger.warning("S3 bucket check failed for {}: {}", self._config.bucket, exc)
            return False
        if head_resp.status_code in {200, 204}:
            return True
        if head_resp.status_code != 404:
            logger.warning(
                "S3 bucket check for {} returned HTTP {}; skipping auto-create",
                self._config.bucket,
                head_resp.status_code,
            )
            return False

        put_url, put_headers = sign_s3_request_headers(
            method="PUT",
            endpoint=self._config.endpoint,
            bucket=self._config.bucket,
            object_key="",
            access_key_id=self._config.access_key_id,
            secret_access_key=self._config.secret_access_key,
            region=self._config.region,
            path_style=self._config.path_style,
        )
        try:
            put_resp = await self._http.put(put_url, headers=put_headers)
        except Exception as exc:  # noqa: BLE001
            logger.warning("S3 bucket auto-create failed for {}: {}", self._config.bucket, exc)
            return False
        if put_resp.status_code in {200, 204, 409}:
            logger.info("S3 bucket {} initialized (HTTP {})", self._config.bucket, put_resp.status_code)
            return True
        logger.warning(
            "S3 bucket auto-create for {} returned HTTP {}",
            self._config.bucket,
            put_resp.status_code,
        )
        return False

    def build_object_key(self, *, user_id: str, purpose: str, file_id: str) -> str:
        parts = [p for p in (self._config.key_prefix, "u", user_id, purpose, file_id) if p]
        return "/".join(parts)

    async def presign_upload(
        self,
        *,
        object_key: str,
        size_bytes: int,
        content_type: str | None,
        expires_seconds: int,
    ) -> PresignedHttpTarget:
        now = datetime.now(UTC)
        signed_headers: dict[str, str] = {"Content-Length": str(size_bytes)}
        if content_type:
            signed_headers["Content-Type"] = content_type
        url, headers = presign_s3_url(
            method="PUT",
            endpoint=self._config.presign_endpoint,
            bucket=self._config.bucket,
            object_key=object_key,
            access_key_id=self._config.access_key_id,
            secret_access_key=self._config.secret_access_key,
            region=self._config.region,
            expires_seconds=expires_seconds,
            path_style=self._config.path_style,
            signed_headers=signed_headers,
            now=now,
        )
        expires_at = (now + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
        return PresignedHttpTarget(method="PUT", url=url, headers=headers, expires_at=expires_at)

    async def presign_download(
        self,
        *,
        object_key: str,
        filename: str | None,
        content_type: str | None,
        expires_seconds: int,
    ) -> PresignedHttpTarget:
        now = datetime.now(UTC)
        extra_query: dict[str, str] = {}
        if filename:
            ascii_fallback = "".join(ch if 32 <= ord(ch) < 127 and ch not in {'"', "\\", ";"} else "_" for ch in filename)
            encoded = quote(filename, safe="")
            extra_query["response-content-disposition"] = (
                f'attachment; filename="{ascii_fallback or "file"}"; filename*=UTF-8\'\'{encoded}'
            )
        if content_type:
            extra_query["response-content-type"] = content_type
        url, headers = presign_s3_url(
            method="GET",
            endpoint=self._config.presign_endpoint,
            bucket=self._config.bucket,
            object_key=object_key,
            access_key_id=self._config.access_key_id,
            secret_access_key=self._config.secret_access_key,
            region=self._config.region,
            expires_seconds=expires_seconds,
            path_style=self._config.path_style,
            extra_query_params=extra_query or None,
            now=now,
        )
        expires_at = (now + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
        return PresignedHttpTarget(method="GET", url=url, headers=headers, expires_at=expires_at)

    async def head_object(self, object_key: str) -> StoredObjectMeta | None:
        url, headers = sign_s3_request_headers(
            method="HEAD",
            endpoint=self._config.endpoint,
            bucket=self._config.bucket,
            object_key=object_key,
            access_key_id=self._config.access_key_id,
            secret_access_key=self._config.secret_access_key,
            region=self._config.region,
            path_style=self._config.path_style,
        )
        try:
            resp = await self._http.head(url, headers=headers)
        except Exception as exc:  # noqa: BLE001
            raise UpstreamUnavailableError(f"object storage HEAD failed: {exc}") from exc
        if resp.status_code == 404:
            return None
        if resp.status_code >= 400:
            raise UpstreamUnavailableError(f"object storage HEAD returned HTTP {resp.status_code}")
        raw_len = resp.headers.get("content-length")
        if raw_len is None or not raw_len.isdigit():
            raise UpstreamUnavailableError("object storage HEAD missing valid Content-Length")
        etag = resp.headers.get("etag")
        if etag is not None:
            etag = etag.strip().strip('"') or None
        return StoredObjectMeta(
            size_bytes=int(raw_len),
            etag=etag,
            content_type=resp.headers.get("content-type"),
        )

    async def read_range(
        self, object_key: str, offset: int, length: int, total: int, etag: str | None
    ) -> bytes:
        """Internal signed GET. Refuse a full response when the upstream ignores Range."""
        end = offset + length - 1
        extra = {"Range": f"bytes={offset}-{end}"}
        if etag:
            clean_etag = etag.strip().removeprefix("W/").strip().strip('"')
            extra["If-Match"] = f'"{clean_etag}"'
        url, headers = sign_s3_request_headers(
            method="GET",
            endpoint=self._config.endpoint,
            bucket=self._config.bucket,
            object_key=object_key,
            access_key_id=self._config.access_key_id,
            secret_access_key=self._config.secret_access_key,
            region=self._config.region,
            path_style=self._config.path_style,
            extra_headers=extra,
        )
        # Transport negotiation stays outside the SigV4 signed headers.
        headers["Accept-Encoding"] = "identity"
        try:
            async with self._http.stream(
                "GET", url, headers=headers, follow_redirects=False
            ) as resp:
                if resp.status_code == 404:
                    raise NotFoundError("artifact unavailable", code=ERR_ARTIFACT_NOT_FOUND)
                if resp.status_code == 412:
                    raise ConflictError("Drive file changed")
                if (
                    resp.status_code != 206
                    or resp.headers.get("content-range") != f"bytes {offset}-{end}/{total}"
                    or resp.headers.get("content-length") != str(length)
                    or resp.headers.get("content-encoding", "identity") != "identity"
                ):
                    raise UpstreamUnavailableError("Drive range unavailable")
                return await resp.aread()
        except httpx.HTTPError as exc:
            raise UpstreamUnavailableError("Drive read failed") from exc

    async def delete_object(self, object_key: str) -> bool:
        url, headers = sign_s3_request_headers(
            method="DELETE",
            endpoint=self._config.endpoint,
            bucket=self._config.bucket,
            object_key=object_key,
            access_key_id=self._config.access_key_id,
            secret_access_key=self._config.secret_access_key,
            region=self._config.region,
            path_style=self._config.path_style,
        )
        try:
            resp = await self._http.delete(url, headers=headers)
        except Exception as exc:  # noqa: BLE001
            raise UpstreamUnavailableError(f"object storage DELETE failed: {exc}") from exc
        if resp.status_code in {200, 202, 204, 404}:
            return True
        raise UpstreamUnavailableError(f"object storage DELETE returned HTTP {resp.status_code}")


class DriveCleanupWorker:
    """Periodic background sweeper removing expired files and abandoned pending uploads."""

    def __init__(
        self,
        *,
        sweep_fn: Callable[[], Awaitable[int]],
        interval_seconds: float = 300.0,
        redis_store: Any | None = None,
    ) -> None:
        self._sweep_fn = sweep_fn
        self._interval = max(1.0, interval_seconds)
        self._redis = redis_store

    async def run_once(self) -> int:
        token: str | None = None
        if self._redis is not None:
            ttl = max(30, min(600, int(self._interval)))
            token = await self._redis.acquire_lock("drive_cleanup", ttl_seconds=ttl)
            if token is None:
                return 0
        try:
            removed = await self._sweep_fn()
            if removed:
                logger.info("drive cleanup worker removed {} expired/abandoned files", removed)
            return removed
        finally:
            if self._redis is not None and token is not None:
                try:
                    await self._redis.release_lock("drive_cleanup", token)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("drive cleanup lock release failed: {}", exc)

    async def run_forever(self) -> None:
        while True:
            try:
                await self.run_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("drive cleanup sweep failed: {}", exc)
            await asyncio.sleep(self._interval)
