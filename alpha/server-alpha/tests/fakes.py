"""Shared test fakes and factories for Server Alpha tests.

Consolidates duplicated in-memory object store, push device/client/repo stubs,
and Live Activity push test harnesses previously copy-pasted across test files.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from fakeredis.aioredis import FakeRedis

from aa_control.core.models import PresignedHttpTarget
from aa_control.infra.db.repositories import UserPushPreferencesRow
from aa_control.infra.object_store import StoredObjectMeta
from aa_control.infra.push import PushDeliveryEnvelope
from aa_control.infra.redis_store import RedisControlStore
from aa_control.services.push_service import PushService


class FakeObjectStore:
    """In-memory object store stub compatible with Drive transfer, share-link, and MCP tests."""

    def __init__(self, *, etag: str = "etag-test", include_sig_query: bool = False) -> None:
        self.objects: dict[str, bytes] = {}
        self.url_to_key: dict[str, str] = {}
        self.presign_download_calls: list[dict[str, object]] = []
        self._etag = etag
        self._include_sig_query = include_sig_query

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
        self.presign_download_calls.append(
            {
                "object_key": object_key,
                "filename": filename,
                "content_type": content_type,
                "expires_seconds": expires_seconds,
            }
        )
        exp = (datetime.now(UTC) + timedelta(seconds=expires_seconds)).isoformat().replace("+00:00", "Z")
        suffix = f"?sig=fresh&exp={expires_seconds}" if self._include_sig_query else ""
        return PresignedHttpTarget(
            method="GET",
            url=f"https://s3.test/{object_key}{suffix}",
            headers={},
            expires_at=exp,
        )

    async def read_range(self, object_key, offset, length, total, etag):
        raw = self.objects[object_key]
        assert len(raw) == total and etag == self._etag
        return raw[offset:offset + length]

    async def head_object(self, object_key: str) -> StoredObjectMeta | None:
        raw = self.objects.get(object_key)
        if raw is None:
            return None
        return StoredObjectMeta(size_bytes=len(raw), etag=self._etag)

    async def delete_object(self, object_key: str) -> bool:
        self.objects.pop(object_key, None)
        return True

    async def close(self) -> None:
        return None


@dataclass
class FakePushDevice:
    id: str
    user_id: str
    name: str
    mode_hint: str = "normal"
    color: str | None = "blue"


@dataclass
class FakePushClient:
    id: str
    platform: str
    push_token: str | None
    user_id: str = "u1"


class FakePushRepo:
    """In-memory repository stub for PushService / Live Activity unit tests."""

    def __init__(
        self,
        devices: dict[str, FakePushDevice],
        clients: list[FakePushClient] | None = None,
        prefs: UserPushPreferencesRow | None = None,
    ) -> None:
        self._devices = devices
        self._clients = list(clients or [])
        self._prefs = prefs or UserPushPreferencesRow()

    async def get_device(self, device_id: str) -> FakePushDevice | None:
        return self._devices.get(device_id)

    async def get_client(self, client_id: str) -> FakePushClient | None:
        for client in self._clients:
            if client.id == client_id:
                return client
        return None

    async def list_push_clients_for_user(self, user_id: str) -> list[FakePushClient]:
        return [client for client in self._clients if client.user_id == user_id]

    async def get_user_push_preferences(self, user_id: str) -> UserPushPreferencesRow:
        del user_id
        return self._prefs

    async def set_user_push_preferences(self, user_id: str, **kwargs: Any) -> UserPushPreferencesRow:
        del user_id
        data = {
            "notify_shared_activity": self._prefs.notify_shared_activity,
            "notify_on_approval": self._prefs.notify_on_approval,
            "notify_on_question": self._prefs.notify_on_question,
            "notify_on_complete": self._prefs.notify_on_complete,
            "notify_on_error": self._prefs.notify_on_error,
            "notify_sound": self._prefs.notify_sound,
        }
        for key, value in kwargs.items():
            if value is not None and key in data:
                data[key] = bool(value)
        self._prefs = UserPushPreferencesRow(**data)
        return self._prefs


class RecordingPushProvider:
    """Simple PushRetryWorker provider that records every delivered envelope."""

    def __init__(self) -> None:
        self.delivered: list[PushDeliveryEnvelope] = []

    async def send(self, envelope: PushDeliveryEnvelope) -> None:
        self.delivered.append(envelope)


def make_live_activity_push_env(
    *,
    devices: dict[str, FakePushDevice] | None = None,
    clients: list[FakePushClient] | None = None,
    apns_live_activity_enabled: bool = True,
    dedup_window_seconds: int = 5,
) -> tuple[FakeRedis, RedisControlStore, PushService]:
    """Build a fresh isolated `(fake_redis, redis_store, push_service)` triple."""
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = FakePushRepo(
        devices
        if devices is not None
        else {"dev_1": FakePushDevice(id="dev_1", user_id="u1", name="Mac Studio", mode_hint="normal")},
        clients
        if clients is not None
        else [FakePushClient(id="ios-1", platform="ios", push_token="ios_normal_tok")],
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=apns_live_activity_enabled,
        dedup_window_seconds=dedup_window_seconds,
    )
    return fake_redis, redis_store, service
