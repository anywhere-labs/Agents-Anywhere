"""Redis Pub/Sub mixin for ``aa.chat.v1`` rooms and per-user capability/sidebar streams.

Invariants:
- Room channel ``aa:chat:v1:room:<room_id>`` carries ONLY viewer-independent canonical frames.
- User channel ``aa:chat:v1:user:<user_id>`` carries sidebar summaries, room removals, read
  cursors, and ``viewer_capabilities_invalidated`` triggers (for real-time share grant/revoke).
- Subscriptions MUST use ``on_overflow="resync"`` so neither queue pressure nor Redis Pub/Sub
  reconnects silently drop frames — callers immediately re-emit a full ``snapshot`` frame.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any, Literal

from redis.asyncio import Redis

from aa_control.core.chat_models import RoomWatchFrame

CHAT_ROOM_CHANNEL_PREFIX = "aa:chat:v1:room:"
CHAT_USER_CHANNEL_PREFIX = "aa:chat:v1:user:"


class ChatChannelSubscription:
    """Lossless-resync subscription wrapper over :class:`RedisPubSubHub`."""

    def __init__(self, sub: Any) -> None:
        self._sub = sub

    @property
    def closed(self) -> bool:
        return bool(self._sub.closed)

    async def next_message(
        self,
        *,
        timeout: float | None = 15.0,
    ) -> tuple[Literal["item", "resync", "closed", "timeout"], dict[str, Any] | None]:
        kind, raw = await self._sub.next_event(timeout=timeout)
        if kind != "item" or raw is None:
            return kind, None
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError):
            return "timeout", None
        if not isinstance(parsed, dict):
            return "timeout", None
        return "item", parsed

    async def close(self) -> None:
        await self._sub.close()


class RedisChatStoreMixin:
    """``aa.chat.v1`` Redis Pub/Sub helpers mixed into :class:`RedisControlStore`."""

    _redis: Redis
    _pubsub_hub: Any

    @staticmethod
    def chat_room_channel(room_id: str) -> str:
        return f"{CHAT_ROOM_CHANNEL_PREFIX}{room_id}"

    @staticmethod
    def chat_user_channel(user_id: str) -> str:
        return f"{CHAT_USER_CHANNEL_PREFIX}{user_id}"

    async def publish_chat_room_frame(self, room_id: str, frame: RoomWatchFrame) -> None:
        """Broadcast a viewer-independent frame on ``aa:chat:v1:room:<room_id>``."""
        if frame.type == "viewer_capabilities_upsert":
            raise ValueError("viewer_capabilities_upsert must never be broadcast on shared room channels")
        await self._redis.publish(
            self.chat_room_channel(room_id),
            json.dumps(frame.model_dump(), ensure_ascii=False),
        )

    async def publish_chat_user_event(self, user_id: str, payload: dict[str, Any]) -> None:
        """Broadcast a per-user chat notification on ``aa:chat:v1:user:<user_id>``."""
        await self._redis.publish(
            self.chat_user_channel(user_id),
            json.dumps(payload, ensure_ascii=False),
        )

    @asynccontextmanager
    async def open_chat_room_events(
        self,
        room_id: str,
    ) -> AsyncIterator[ChatChannelSubscription]:
        hub_sub = await self._pubsub_hub.subscribe(
            self.chat_room_channel(room_id),
            on_overflow="resync",
        )
        sub = ChatChannelSubscription(hub_sub)
        try:
            yield sub
        finally:
            await sub.close()

    @asynccontextmanager
    async def open_chat_user_events(
        self,
        user_id: str,
    ) -> AsyncIterator[ChatChannelSubscription]:
        hub_sub = await self._pubsub_hub.subscribe(
            self.chat_user_channel(user_id),
            on_overflow="resync",
        )
        sub = ChatChannelSubscription(hub_sub)
        try:
            yield sub
        finally:
            await sub.close()
