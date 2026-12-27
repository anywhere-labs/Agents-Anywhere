"""Send identifiers only. No viewer data, room entities or raw device payloads on Pub/Sub."""

import json
from contextlib import asynccontextmanager

from aa_control.core.chat_rules import Change


class ChatBus:
    def __init__(self, redis, hub):
        self.redis = redis
        self.hub = hub

    async def publish(self, user_ids, change: Change):
        payload = change.model_dump_json()
        async with self.redis.pipeline(transaction=False) as pipe:
            for uid in set(user_ids):
                pipe.publish(f"aa:chat:v1:changes:{uid}", payload)
            await pipe.execute()

    @asynccontextmanager
    async def subscribe(self, uid):
        sub = await self.hub.subscribe(f"aa:chat:v1:changes:{uid}", on_overflow="resync")

        async def receive(timeout):
            kind, raw = await sub.next_event(timeout=timeout)
            if kind == "item":
                try:
                    return kind, Change.model_validate(json.loads(raw))
                except (ValueError, TypeError):
                    return "resync", None
            return kind, None

        try:
            yield receive
        finally:
            await sub.close()
