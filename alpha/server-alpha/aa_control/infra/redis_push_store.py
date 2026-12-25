"""Redis mixin for v3 notification event-id dedup, per-client push prefs, user LA index, and iOS Push-to-Start."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from redis.asyncio import Redis

from aa_control.core.push import (
    LIVE_ACTIVITY_DISMISSAL_SUPPRESSION_SECONDS,
    LIVE_ACTIVITY_PTS_INFLIGHT_SECONDS,
    LIVE_ACTIVITY_PTS_RATE_LIMIT_SECONDS,
    PUSH_EVENT_DEDUP_TTL_SECONDS,
    live_activity_session_hash,
)

PUSH_EVENT_DEDUP_PREFIX = "aa:v3:push:ev_dedup:"
LIVE_ACTIVITY_EVENT_DEDUP_PREFIX = "aa:v3:push:la:ev_dedup:"
PUSH_CLIENT_PREFS_PREFIX = "aa:v3:push:client_prefs:"
PUSH_CLIENT_PREFS_TTL_SECONDS = 90 * 86_400

LIVE_ACTIVITY_USER_SET_PREFIX = "aa:v3:push:la:user:"
LIVE_ACTIVITY_PTS_ITEM_PREFIX = "aa:v3:push:la:pts:item:"
LIVE_ACTIVITY_PTS_USER_SET_PREFIX = "aa:v3:push:la:pts:user:"
LIVE_ACTIVITY_PTS_TTL_SECONDS = 30 * 86_400
LIVE_ACTIVITY_DISMISSED_PREFIX = "aa:v3:push:la:dismissed:"
LIVE_ACTIVITY_PTS_INFLIGHT_PREFIX = "aa:v3:push:la:pts:inflight:"
LIVE_ACTIVITY_PTS_RATELIMIT_PREFIX = "aa:v3:push:la:pts:ratelimit:"

_SREM_IF_ABSENT_LUA = """
if redis.call("exists", KEYS[1]) == 0 then
    return redis.call("srem", KEYS[2], ARGV[1])
end
return 0
"""

_DELETE_PTS_IF_TOKEN_MATCH_LUA = """
local raw = redis.call("get", KEYS[1])
if not raw then
    return 0
end
local data = cjson.decode(raw)
if tostring(data["push_to_start_token"] or "") == ARGV[1] then
    redis.call("del", KEYS[1])
    if KEYS[2] ~= "" then
        redis.call("srem", KEYS[2], ARGV[2])
    end
    return 1
end
return 0
"""


class RedisPushStoreMixin:
    """Push-domain Redis helpers mixed into :class:`RedisControlStore`."""

    _redis: Redis

    @staticmethod
    def _live_activity_item_key(user_id: str, activity_id: str) -> str:
        raise NotImplementedError

    async def delete_live_activity(self, *, user_id: str, activity_id: str) -> bool:
        raise NotImplementedError

    # ------------------------------------------------------------------
    # Stable event_id deduplication (banner + per-Live-Activity)
    # ------------------------------------------------------------------

    @staticmethod
    def push_event_dedup_key(user_id: str, event_id: str) -> str:
        digest = hashlib.sha256(f"{user_id}:{event_id}".encode()).hexdigest()[:24]
        return f"{PUSH_EVENT_DEDUP_PREFIX}{digest}"

    @staticmethod
    def live_activity_event_dedup_key(user_id: str, activity_id: str, event_id: str) -> str:
        digest = hashlib.sha256(f"{user_id}:{activity_id}:{event_id}".encode()).hexdigest()[:24]
        return f"{LIVE_ACTIVITY_EVENT_DEDUP_PREFIX}{digest}"

    async def claim_push_event_dedup(
        self,
        *,
        user_id: str,
        event_id: str,
        ttl_seconds: int = PUSH_EVENT_DEDUP_TTL_SECONDS,
    ) -> bool:
        """Atomically claim a per-(user, event_id) banner dedup key; returns False on duplicate."""
        if ttl_seconds <= 0:
            return True
        claimed = await self._redis.set(
            self.push_event_dedup_key(user_id, event_id),
            "1",
            nx=True,
            ex=ttl_seconds,
        )
        return bool(claimed)

    async def get_live_activity_event_dedup(
        self,
        *,
        user_id: str,
        activity_id: str,
        event_id: str,
    ) -> dict[str, Any] | str | None:
        raw = await self._redis.get(self.live_activity_event_dedup_key(user_id, activity_id, event_id))
        if raw is None:
            return None
        text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        if text.startswith("{"):
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict):
                    return parsed
            except ValueError:
                return None
        return text

    async def claim_live_activity_event_dedup(
        self,
        *,
        user_id: str,
        activity_id: str,
        event_id: str,
        ttl_seconds: int = PUSH_EVENT_DEDUP_TTL_SECONDS,
        value: dict[str, Any] | str = "1",
    ) -> bool:
        if ttl_seconds <= 0:
            return True
        stored = json.dumps(value) if isinstance(value, dict) else str(value)
        claimed = await self._redis.set(
            self.live_activity_event_dedup_key(user_id, activity_id, event_id),
            stored,
            nx=True,
            ex=ttl_seconds,
        )
        return bool(claimed)

    # ------------------------------------------------------------------
    # Per-client push preferences & APNs environment override (Redis 90d TTL)
    # ------------------------------------------------------------------

    @staticmethod
    def _client_push_prefs_key(user_id: str, client_id: str) -> str:
        return f"{PUSH_CLIENT_PREFS_PREFIX}{user_id}:{client_id}"

    async def set_client_push_preferences(
        self,
        *,
        user_id: str,
        client_id: str,
        prefs: dict[str, Any],
        ttl_seconds: int = PUSH_CLIENT_PREFS_TTL_SECONDS,
    ) -> None:
        cleaned = {k: v for k, v in prefs.items() if v is not None}
        if not cleaned:
            return
        key = self._client_push_prefs_key(user_id, client_id)
        existing = await self.get_client_push_preferences(user_id=user_id, client_id=client_id) or {}
        merged = {**existing, **cleaned}
        await self._redis.set(key, json.dumps(merged), ex=max(3600, int(ttl_seconds)))

    async def get_client_push_preferences(
        self,
        *,
        user_id: str,
        client_id: str,
    ) -> dict[str, Any] | None:
        raw = await self._redis.get(self._client_push_prefs_key(user_id, client_id))
        if raw is None:
            return None
        text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        try:
            parsed = json.loads(text)
        except ValueError:
            return None
        return parsed if isinstance(parsed, dict) else None

    async def delete_client_push_preferences(self, *, user_id: str, client_id: str) -> None:
        await self._redis.delete(self._client_push_prefs_key(user_id, client_id))

    # ------------------------------------------------------------------
    # Secondary per-user Live Activity index (multi-session fanout + pref sync)
    # ------------------------------------------------------------------

    @staticmethod
    def _live_activity_user_set_key(user_id: str) -> str:
        return f"{LIVE_ACTIVITY_USER_SET_PREFIX}{user_id}"

    async def _index_user_live_activity(
        self,
        *,
        user_id: str,
        activity_id: str,
        ttl_seconds: int,
    ) -> None:
        key = self._live_activity_user_set_key(user_id)
        await self._redis.sadd(key, activity_id)
        await self._redis.expire(key, max(3600, int(ttl_seconds)))

    async def _unindex_user_live_activity(self, *, user_id: str, activity_id: str) -> None:
        await self._redis.srem(self._live_activity_user_set_key(user_id), activity_id)

    async def list_user_live_activities(
        self,
        *,
        user_id: str,
        multi_session_only: bool = False,
    ) -> list[dict[str, Any]]:
        user_set_key = self._live_activity_user_set_key(user_id)
        members = await self._redis.smembers(user_set_key)
        if not members:
            return []
        results: list[dict[str, Any]] = []
        for raw_member in members:
            aid = raw_member.decode("utf-8") if isinstance(raw_member, bytes) else str(raw_member)
            item_key = self._live_activity_item_key(user_id, aid)
            raw_item = await self._redis.get(item_key)
            if raw_item is None:
                await self._redis.eval(_SREM_IF_ABSENT_LUA, 2, item_key, user_set_key, aid)
                continue
            text = raw_item.decode("utf-8") if isinstance(raw_item, bytes) else str(raw_item)
            try:
                parsed = json.loads(text)
            except ValueError:
                continue
            if not isinstance(parsed, dict):
                continue
            if multi_session_only and not bool(parsed.get("multi_session")):
                continue
            results.append(parsed)
        return results

    async def sync_user_live_activity_preferences(
        self,
        *,
        user_id: str,
        prefs_patch: dict[str, Any],
    ) -> int:
        """Propagate updated user push preferences into all active Live Activities and Push-to-Start tokens."""
        if not prefs_patch:
            return 0
        updated = 0
        activities = await self.list_user_live_activities(user_id=user_id, multi_session_only=False)
        for la in activities:
            aid = str(la.get("activity_id") or "")
            if not aid:
                continue
            item_key = self._live_activity_item_key(user_id, aid)
            ttl = await self._redis.ttl(item_key)
            if ttl is None or ttl <= 0:
                ttl = 8 * 3600
            merged = {**la, **prefs_patch}
            await self._redis.set(item_key, json.dumps(merged), ex=int(ttl))
            updated += 1

        pts_list = await self.list_live_activity_start_tokens(user_id=user_id)
        for pts in pts_list:
            cid = str(pts.get("client_id") or "")
            if not cid:
                continue
            pts_key = self._live_activity_pts_item_key(user_id, cid)
            ttl = await self._redis.ttl(pts_key)
            if ttl is None or ttl <= 0:
                ttl = LIVE_ACTIVITY_PTS_TTL_SECONDS
            merged = {**pts, **prefs_patch}
            await self._redis.set(pts_key, json.dumps(merged), ex=int(ttl))
            updated += 1
        return updated

    # ------------------------------------------------------------------
    # iOS 17.2+ Push-to-Start tokens, dismissal suppression & single-flight locks
    # ------------------------------------------------------------------

    @staticmethod
    def _live_activity_pts_item_key(user_id: str, client_id: str) -> str:
        return f"{LIVE_ACTIVITY_PTS_ITEM_PREFIX}{user_id}:{client_id}"

    @staticmethod
    def _live_activity_pts_user_set_key(user_id: str) -> str:
        return f"{LIVE_ACTIVITY_PTS_USER_SET_PREFIX}{user_id}"

    @staticmethod
    def _live_activity_dismissed_key(
        user_id: str,
        client_id: str,
        device_id: str,
        session_key: str,
    ) -> str:
        return f"{LIVE_ACTIVITY_DISMISSED_PREFIX}{user_id}:{client_id}:{device_id}:{session_key}"

    @staticmethod
    def _live_activity_pts_inflight_key(user_id: str, client_id: str) -> str:
        return f"{LIVE_ACTIVITY_PTS_INFLIGHT_PREFIX}{user_id}:{client_id}"

    @staticmethod
    def _live_activity_pts_ratelimit_key(user_id: str, client_id: str) -> str:
        return f"{LIVE_ACTIVITY_PTS_RATELIMIT_PREFIX}{user_id}:{client_id}"

    async def upsert_live_activity_start_token(
        self,
        *,
        user_id: str,
        client_id: str,
        record: dict[str, Any],
        ttl_seconds: int = LIVE_ACTIVITY_PTS_TTL_SECONDS,
    ) -> int:
        ttl = max(3600, min(int(ttl_seconds), 60 * 86_400))
        item_key = self._live_activity_pts_item_key(user_id, client_id)
        user_set_key = self._live_activity_pts_user_set_key(user_id)
        await self._redis.set(item_key, json.dumps(record), ex=ttl)
        await self._redis.sadd(user_set_key, client_id)
        await self._redis.expire(user_set_key, ttl)
        return ttl

    async def get_live_activity_start_token(
        self,
        *,
        user_id: str,
        client_id: str,
    ) -> dict[str, Any] | None:
        raw = await self._redis.get(self._live_activity_pts_item_key(user_id, client_id))
        if raw is None:
            return None
        text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        try:
            parsed = json.loads(text)
        except ValueError:
            return None
        return parsed if isinstance(parsed, dict) else None

    async def list_live_activity_start_tokens(self, *, user_id: str) -> list[dict[str, Any]]:
        user_set_key = self._live_activity_pts_user_set_key(user_id)
        members = await self._redis.smembers(user_set_key)
        if not members:
            return []
        results: list[dict[str, Any]] = []
        for raw_member in members:
            cid = raw_member.decode("utf-8") if isinstance(raw_member, bytes) else str(raw_member)
            item_key = self._live_activity_pts_item_key(user_id, cid)
            raw_item = await self._redis.get(item_key)
            if raw_item is None:
                await self._redis.eval(_SREM_IF_ABSENT_LUA, 2, item_key, user_set_key, cid)
                continue
            text = raw_item.decode("utf-8") if isinstance(raw_item, bytes) else str(raw_item)
            try:
                parsed = json.loads(text)
            except ValueError:
                continue
            if isinstance(parsed, dict):
                results.append(parsed)
        return results

    async def delete_live_activity_start_token(self, *, user_id: str, client_id: str) -> bool:
        item_key = self._live_activity_pts_item_key(user_id, client_id)
        user_set_key = self._live_activity_pts_user_set_key(user_id)
        deleted = int(await self._redis.delete(item_key) or 0)
        await self._redis.srem(user_set_key, client_id)
        return deleted > 0

    async def delete_live_activity_start_token_if_match(
        self,
        *,
        user_id: str,
        client_id: str,
        expected_token: str,
    ) -> bool:
        item_key = self._live_activity_pts_item_key(user_id, client_id)
        user_set_key = self._live_activity_pts_user_set_key(user_id)
        deleted = int(
            await self._redis.eval(
                _DELETE_PTS_IF_TOKEN_MATCH_LUA,
                2,
                item_key,
                user_set_key,
                expected_token,
                client_id,
            )
            or 0
        )
        return deleted > 0

    async def mark_live_activity_dismissed(
        self,
        *,
        user_id: str,
        client_id: str,
        device_id: str,
        session_id: str | None = None,
        ttl_seconds: int = LIVE_ACTIVITY_DISMISSAL_SUPPRESSION_SECONDS,
    ) -> None:
        if not client_id or not device_id or ttl_seconds <= 0:
            return
        sess_token = live_activity_session_hash(device_id, session_id) if session_id else "*"
        key = self._live_activity_dismissed_key(user_id, client_id, device_id, sess_token)
        await self._redis.set(key, "1", ex=int(ttl_seconds))

    async def is_live_activity_dismissed(
        self,
        *,
        user_id: str,
        client_id: str,
        device_id: str,
        session_id: str | None = None,
    ) -> bool:
        keys = [self._live_activity_dismissed_key(user_id, client_id, device_id, "*")]
        if session_id:
            keys.append(
                self._live_activity_dismissed_key(
                    user_id,
                    client_id,
                    device_id,
                    live_activity_session_hash(device_id, session_id),
                )
            )
        for key in keys:
            if await self._redis.exists(key):
                return True
        return False

    async def claim_live_activity_pts_inflight(
        self,
        *,
        user_id: str,
        client_id: str,
        ttl_seconds: int = LIVE_ACTIVITY_PTS_INFLIGHT_SECONDS,
    ) -> bool:
        if ttl_seconds <= 0:
            return True
        claimed = await self._redis.set(
            self._live_activity_pts_inflight_key(user_id, client_id),
            "1",
            nx=True,
            ex=int(ttl_seconds),
        )
        return bool(claimed)

    async def set_live_activity_pts_rate_limited(
        self,
        *,
        user_id: str,
        client_id: str,
        ttl_seconds: int = LIVE_ACTIVITY_PTS_RATE_LIMIT_SECONDS,
    ) -> None:
        if ttl_seconds <= 0:
            return
        await self._redis.set(
            self._live_activity_pts_ratelimit_key(user_id, client_id),
            "1",
            ex=int(ttl_seconds),
        )

    async def is_live_activity_pts_rate_limited(self, *, user_id: str, client_id: str) -> bool:
        return bool(await self._redis.exists(self._live_activity_pts_ratelimit_key(user_id, client_id)))

    # ------------------------------------------------------------------
    # Logout / revocation Redis push cleanup (client-scoped & user-wide)
    # ------------------------------------------------------------------

    async def clear_client_push_state(self, *, user_id: str, client_id: str) -> None:
        """Clear client push preferences, Push-to-Start token, and Live Activities for `(user_id, client_id)`."""
        await self.delete_client_push_preferences(user_id=user_id, client_id=client_id)
        await self.delete_live_activity_start_token(user_id=user_id, client_id=client_id)
        activities = await self.list_user_live_activities(user_id=user_id, multi_session_only=False)
        for la in activities:
            if str(la.get("client_id") or "") == client_id:
                aid = str(la.get("activity_id") or "")
                if aid:
                    await self.delete_live_activity(user_id=user_id, activity_id=aid)

    async def clear_all_user_push_state(
        self,
        *,
        user_id: str,
        client_ids: list[str] | tuple[str, ...] = (),
    ) -> None:
        """Clear all Redis push state (Push-to-Start tokens, Live Activities, client push prefs) for `user_id`."""
        seen_clients: set[str] = {cid for cid in client_ids if cid}
        pts_records = await self.list_live_activity_start_tokens(user_id=user_id)
        for pts in pts_records:
            cid = str(pts.get("client_id") or "")
            if cid:
                seen_clients.add(cid)
                await self.delete_live_activity_start_token(user_id=user_id, client_id=cid)
        activities = await self.list_user_live_activities(user_id=user_id, multi_session_only=False)
        for la in activities:
            cid = str(la.get("client_id") or "")
            if cid:
                seen_clients.add(cid)
            aid = str(la.get("activity_id") or "")
            if aid:
                await self.delete_live_activity(user_id=user_id, activity_id=aid)
        for cid in seen_clients:
            await self.delete_client_push_preferences(user_id=user_id, client_id=cid)
