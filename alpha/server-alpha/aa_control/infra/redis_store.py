"""Redis persistence and Pub/Sub hub (`RedisPubSubHub`, `RedisControlStore`) for device
presence, normal-mode session digests, RFC 8628 device flow, QR mobile login, preview auth
codes, push queues/dedup, Live Activity tokens, analytics cache, and MCP idempotency.

Invariants:
- Multi-key and read-modify-write state transitions (device-flow claim/consume, QR login
  bind/approve/consume, stream-ID-guarded presence clear, delayed-to-ready push drain,
  single-use preview auth codes) run via atomic Lua scripts compatible with Redis 6+ and
  `fakeredis`.
- Clearing presence checks `stream_id` so a closing old stream never wipes a fresh reconnect.
- Normal-mode digests live under per-device keys (`aa:v3:digest:device:`) so switching a
  device to `encrypted` atomically purges digests for owner and all collaborators.

Gotchas:
- `RedisPubSubHub` tears down idle PubSub connections completely to avoid retaining stale
  channel subscriptions across reconnects; never persist digests for `encrypted` devices.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import secrets
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

from loguru import logger
from redis.asyncio import Redis

from aa_control.core.auth import AccessLevel
from aa_control.core.models import (
    AssistantStreamEvent,
    ClientPlatform,
    DriveTransferStreamEvent,
    NormalDeviceSummary,
    SessionListPayload,
    WatchDevicesEvent,
)
from aa_control.core.push import live_activity_session_hash
from aa_control.infra.redis_push_store import RedisPushStoreMixin

PRESENCE_PREFIX = "aa:v3:presence:"
PRESENCE_ONLINE_ZSET = "aa:v3:presence:index:online"
PRESENCE_ONLINE_NORMAL_ZSET = "aa:v3:presence:index:normal"
PRESENCE_ONLINE_ENCRYPTED_ZSET = "aa:v3:presence:index:encrypted"
NORMAL_DIGEST_PREFIX = "aa:v3:digest:"
DEVICE_DIGEST_PREFIX = "aa:v3:digest:device:"
SHARE_TUNNELS_PREFIX = "aa:v3:share:tunnels:"
WATCH_CHANNEL_PREFIX = "aa:v3:user:"
RATE_LIMIT_PREFIX = "aa:v3:rl:"
LOCK_PREFIX = "aa:v3:lock:"
DEVICE_FLOW_DEV_PREFIX = "aa:v3:df:dev:"
DEVICE_FLOW_USR_PREFIX = "aa:v3:df:usr:"
MOBILE_LOGIN_PREFIX = "aa:v3:mlogin:"
OAUTH_STATE_PREFIX = "aa:v3:oauth:state:"
OIDC_PROFILE_SYNC_PREFIX = "aa:v3:oidc:synced:"
PREVIEW_AUTH_CODE_PREFIX = "aa:v3:prvcode:"
PUSH_READY_KEY = "aa:v3:push:ready"
PUSH_DELAYED_KEY = "aa:v3:push:delayed"
PUSH_V2_READY_KEY = "aa:v3:push:v2:ready"
PUSH_V2_DELAYED_KEY = "aa:v3:push:v2:delayed"
PUSH_DEAD_KEY = "aa:v3:push:dead"
PUSH_DEDUP_PREFIX = "aa:v3:push:dedup:"
PUSH_ENQUEUE_ONCE_PREFIX = "aa:v3:push:enq:"
LIVE_ACTIVITY_ITEM_PREFIX = "aa:v3:push:la:item:"
LIVE_ACTIVITY_INDEX_PREFIX = "aa:v3:push:la:idx:"
LIVE_ACTIVITY_PROGRESS_ALERT_COOLDOWN_PREFIX = "aa:v3:push:la:prog_alert:"
LIVE_ACTIVITY_DEDUP_PREFIX = "aa:v3:push:la:dedup:"
LIVE_ACTIVITY_CLIENT_ALERT_PREFIX = "aa:v3:push:la:client_alert:"
LIVE_ACTIVITY_ENCRYPTED_SET_PREFIX = "aa:v3:push:la:enc:"
LIVE_ACTIVITY_DEFAULT_TTL_SECONDS = 8 * 3600
ANALYTICS_CACHE_PREFIX = "aa:v3:analytics:cache:"
ANALYTICS_RECENT_TZ_KEY = "aa:v3:analytics:recent_tzs"
ANALYTICS_LAST_PREWARM_KEY = "aa:v3:analytics:last_prewarm"
DRIVE_TRANSFERS_PREFIX = "aa:v3:drive:transfers:"
DRIVE_TRANSFERS_ACTIVE_STATUSES = frozenset({"queued", "reading", "uploading"})
TOKENS_ACCESS_CACHE_PREFIX = "aa:v3:tokens:access:"
MCP_IDEMPOTENCY_PREFIX = "aa:v3:mcp:idem:"
MCP_IDEMPOTENCY_DEFAULT_TTL_SECONDS = 900

_RELEASE_LOCK_LUA = """
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
"""

_DELETE_LIVE_ACTIVITY_IF_EQUAL_LUA = """
if KEYS[3] ~= "" and ARGV[3] ~= "" then
    local t = redis.call("type", KEYS[3]).ok
    if t ~= "none" and t ~= "list" then
        return redis.error_reply("WRONGTYPE push ready queue")
    end
end
if redis.call("get", KEYS[1]) == ARGV[1] then
    if KEYS[5] ~= "" and ARGV[4] == "1" and redis.call("scard", KEYS[5]) > 0 then
        return -1
    end
    redis.call("del", KEYS[1])
    if KEYS[2] ~= "" then
        redis.call("srem", KEYS[2], ARGV[2])
    end
    if KEYS[5] ~= "" then
        redis.call("srem", KEYS[5], ARGV[2])
    end
    if KEYS[4] ~= "" then
        redis.call("del", KEYS[4])
    end
    if KEYS[3] ~= "" and ARGV[3] ~= "" then
        redis.call("rpush", KEYS[3], ARGV[3])
    end
    return 1
end
return 0
"""

_UPSERT_LIVE_ACTIVITY_LUA = """
local cur = redis.call("get", KEYS[1])
if ARGV[1] == "" then
    if cur ~= false then
        return 0
    end
else
    if cur ~= ARGV[1] then
        return 0
    end
end
local ttl = tonumber(ARGV[4])
local aid = ARGV[5]
local is_enc = ARGV[6] == "1"
if KEYS[6] ~= "" and KEYS[6] ~= KEYS[2] then
    redis.call("srem", KEYS[6], aid)
end
local rec_json = ARGV[2]
local target_idx = KEYS[3]
if is_enc then
    if KEYS[2] ~= "" then
        redis.call("sadd", KEYS[2], aid)
        redis.call("expire", KEYS[2], ttl)
    end
else
    if KEYS[2] ~= "" then
        redis.call("srem", KEYS[2], aid)
        if ARGV[3] ~= "" and redis.call("scard", KEYS[2]) > 0 then
            rec_json = ARGV[3]
            target_idx = KEYS[4]
        end
    end
end
redis.call("set", KEYS[1], rec_json, "EX", ttl)
if target_idx ~= "" then
    redis.call("sadd", target_idx, aid)
    redis.call("expire", target_idx, ttl)
end
if KEYS[5] ~= "" and KEYS[5] ~= target_idx then
    redis.call("srem", KEYS[5], aid)
end
for i = 7, #KEYS do
    if KEYS[i] ~= "" then
        redis.call("del", KEYS[i])
    end
end
return 1
"""

_CAS_UPDATE_LIVE_ACTIVITY_LUA = """
if KEYS[4] ~= "" and ARGV[5] ~= "" then
    local t = redis.call("type", KEYS[4]).ok
    if t ~= "none" and t ~= "list" then
        return redis.error_reply("WRONGTYPE push ready queue")
    end
end
if KEYS[6] ~= "" and ARGV[8] ~= "" and ARGV[8] ~= "__CLEAR__" then
    local ct = redis.call("type", KEYS[6]).ok
    if ct ~= "none" and ct ~= "string" then
        return redis.error_reply("WRONGTYPE client alert key")
    end
end
if redis.call("get", KEYS[1]) == ARGV[1] then
    if KEYS[7] ~= "" and ARGV[11] == "1" and redis.call("scard", KEYS[7]) > 0 then
        return -1
    end
    redis.call("set", KEYS[1], ARGV[2], "EX", tonumber(ARGV[3]))
    if KEYS[2] ~= "" and KEYS[2] ~= KEYS[3] then
        redis.call("srem", KEYS[2], ARGV[4])
    end
    if KEYS[3] ~= "" then
        redis.call("sadd", KEYS[3], ARGV[4])
        redis.call("expire", KEYS[3], tonumber(ARGV[3]))
    end
    if KEYS[7] ~= "" and ARGV[12] == "1" then
        redis.call("sadd", KEYS[7], ARGV[4])
        redis.call("expire", KEYS[7], tonumber(ARGV[3]))
    end
    local result_code = 1
    local job_to_push = ARGV[5]
    if KEYS[6] ~= "" and ARGV[8] ~= "" then
        if ARGV[8] == "__CLEAR__" then
            redis.call("del", KEYS[6])
        elseif redis.call("get", KEYS[6]) == ARGV[8] then
            result_code = 2
            if ARGV[9] ~= "" then
                job_to_push = ARGV[9]
            end
        elseif tonumber(ARGV[10]) > 0 then
            redis.call("set", KEYS[6], ARGV[8], "EX", tonumber(ARGV[10]))
        end
    end
    if KEYS[4] ~= "" and job_to_push ~= "" then
        redis.call("rpush", KEYS[4], job_to_push)
    end
    if KEYS[5] ~= "" and tonumber(ARGV[6]) > 0 then
        local dval = ARGV[7]
        if dval == "" then
            dval = "1"
        end
        redis.call("set", KEYS[5], dval, "EX", tonumber(ARGV[6]))
    end
    return result_code
end
return 0
"""

_ENQUEUE_PUSH_JOB_CHECKED_LUA = """
local t = redis.call("type", KEYS[1]).ok
if t ~= "none" and t ~= "list" then
    return redis.error_reply("WRONGTYPE push ready queue")
end
if KEYS[2] ~= "" and ARGV[2] ~= "" and redis.call("scard", KEYS[2]) > 0 then
    redis.call("rpush", KEYS[1], ARGV[2])
    return 2
end
redis.call("rpush", KEYS[1], ARGV[1])
return 1
"""

_ENQUEUE_PUSH_JOB_ONCE_LUA = """
local t = redis.call("type", KEYS[1]).ok
if t ~= "none" and t ~= "list" then
    return redis.error_reply("WRONGTYPE push ready queue")
end
if redis.call("set", KEYS[2], "1", "NX", "EX", tonumber(ARGV[2])) then
    redis.call("rpush", KEYS[1], ARGV[1])
    return 1
end
return 0
"""

_SCHEDULE_PUSH_RETRY_ONCE_LUA = """
local t = redis.call("type", KEYS[1]).ok
if t ~= "none" and t ~= "zset" then
    return redis.error_reply("WRONGTYPE push delayed queue")
end
if redis.call("set", KEYS[2], "1", "NX", "EX", tonumber(ARGV[3])) then
    redis.call("zadd", KEYS[1], tonumber(ARGV[2]), ARGV[1])
    return 1
end
return 0
"""

_SREM_IF_ITEM_ABSENT_LUA = """
if redis.call("exists", KEYS[1]) == 0 then
    return redis.call("srem", KEYS[2], ARGV[1])
end
return 0
"""

_SREM_IF_ITEM_EQUAL_LUA = """
if redis.call("get", KEYS[1]) == ARGV[2] then
    return redis.call("srem", KEYS[2], ARGV[1])
end
return 0
"""

_EXTEND_LOCK_LUA = """
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("expire", KEYS[1], math.floor(tonumber(ARGV[2])))
else
    return 0
end
"""

# Atomically transition a pending device-flow record to claimed without clobbering concurrent updates.
_CLAIM_DEVICE_FLOW_CAS_LUA = """
local raw = redis.call("get", KEYS[1])
if not raw then
    return "not_found"
end
local data = cjson.decode(raw)
if tonumber(data["expires_at_unix"] or 0) <= tonumber(ARGV[1]) then
    return "expired"
end
if data["status"] == "claimed" then
    return "already_claimed"
end
if data["status"] ~= "pending" then
    return "invalid_status"
end
local ttl = math.floor(math.max(1, tonumber(ARGV[3])))
redis.call("set", KEYS[1], ARGV[2], "EX", ttl)
if KEYS[2] and KEYS[2] ~= "" then
    redis.call("set", KEYS[2], data["device_code"], "EX", ttl)
end
return "ok"
"""

# Atomically poll a device-flow record: updates pending poll timestamp in-place (never clobbering a concurrent
# claim), or atomically consumes and deletes both keys once when status == "claimed".
_POLL_DEVICE_FLOW_ATOMIC_LUA = """
local raw = redis.call("get", KEYS[1])
if not raw then
    return {"expired", ""}
end
local data = cjson.decode(raw)
local now_unix = tonumber(ARGV[1])
local min_gap = tonumber(ARGV[2])
local expires_at = tonumber(data["expires_at_unix"] or 0)
if expires_at <= math.floor(now_unix) then
    redis.call("del", KEYS[1])
    if KEYS[2] and KEYS[2] ~= "" then
        redis.call("del", KEYS[2])
    end
    return {"expired", ""}
end
local status = data["status"]
if status == "denied" then
    return {"denied", ""}
end
if status == "claimed" then
    redis.call("del", KEYS[1])
    if KEYS[2] and KEYS[2] ~= "" then
        redis.call("del", KEYS[2])
    end
    return {"claimed", raw}
end
if status == "pending" then
    local rem = math.floor(math.max(1, expires_at - math.floor(now_unix)))
    local last_poll = tonumber(data["last_poll_at_unix"] or 0)
    local interval = math.floor(tonumber(data["interval"] or 1))
    if last_poll > 0 and (now_unix - last_poll) < min_gap then
        local bumped = math.floor(math.min(30, interval + 2))
        data["interval"] = bumped
        data["last_poll_at_unix"] = now_unix
        redis.call("set", KEYS[1], cjson.encode(data), "EX", rem)
        return {"slow_down", tostring(bumped)}
    end
    data["last_poll_at_unix"] = now_unix
    redis.call("set", KEYS[1], cjson.encode(data), "EX", rem)
    return {"pending", tostring(interval)}
end
return {"expired", ""}
"""

# Atomically move due delayed push retries from the ZSET into the ready list in one round-trip.
_PROMOTE_DUE_PUSH_LUA = """
local due = redis.call("zrangebyscore", KEYS[1], "-inf", ARGV[1], "LIMIT", 0, tonumber(ARGV[2]))
if #due == 0 then
    return 0
end
for _, item in ipairs(due) do
    redis.call("zrem", KEYS[1], item)
    redis.call("rpush", KEYS[2], item)
end
return #due
"""

# Atomically consume a claimed device-flow record once on poll, deleting both device_code and user_code keys.
_CONSUME_CLAIMED_DEVICE_FLOW_LUA = """
local raw = redis.call("get", KEYS[1])
if not raw then
    return nil
end
local data = cjson.decode(raw)
if data["status"] == "claimed" then
    redis.call("del", KEYS[1])
    if data["user_code"] then
        redis.call("del", KEYS[2])
    end
    return raw
end
return raw
"""

# Atomically fetch and delete a single-use preview auth code (compatible with Redis 6+ & fakeredis).
_POP_KEY_LUA = """
local raw = redis.call("get", KEYS[1])
if raw then
    redis.call("del", KEYS[1])
end
return raw
"""

# Atomically bind the first mobile scanner to a pending QR login token and store its claimant secret digest.
_REQUEST_MOBILE_LOGIN_LUA = """
local raw = redis.call("get", KEYS[1])
if not raw then
    return {"not_found", ""}
end
local data = cjson.decode(raw)
local now_unix = math.floor(tonumber(ARGV[1]))
local expires_at = tonumber(data["expires_at_unix"] or 0)
if expires_at <= now_unix then
    redis.call("del", KEYS[1])
    return {"expired", ""}
end
if data["user_id"] ~= ARGV[2] then
    return {"user_mismatch", ""}
end
if data["status"] ~= "pending_scan" then
    return {"invalid_status", tostring(data["status"] or "")}
end
data["status"] = "pending_web_confirm"
data["device_name"] = ARGV[3]
if ARGV[4] ~= "" then
    data["client_id"] = ARGV[4]
else
    data["client_id"] = cjson.null
end
data["client_platform"] = ARGV[5]
data["request_secret_hash"] = ARGV[6]
data["requested_at_iso"] = ARGV[7]
local rem = math.floor(math.max(1, expires_at - now_unix))
local encoded = cjson.encode(data)
redis.call("set", KEYS[1], encoded, "EX", rem)
return {"ok", encoded}
"""

# Atomically approve or reject a pending_web_confirm QR login request from the authenticated Web owner.
_CONFIRM_MOBILE_LOGIN_LUA = """
local raw = redis.call("get", KEYS[1])
if not raw then
    return {"not_found", ""}
end
local data = cjson.decode(raw)
local now_unix = math.floor(tonumber(ARGV[1]))
local expires_at = tonumber(data["expires_at_unix"] or 0)
if expires_at <= now_unix then
    redis.call("del", KEYS[1])
    return {"expired", ""}
end
if data["user_id"] ~= ARGV[2] then
    return {"user_mismatch", ""}
end
if data["status"] ~= "pending_web_confirm" then
    return {"invalid_status", tostring(data["status"] or "")}
end
if ARGV[3] == "1" then
    data["status"] = "approved"
    data["approved_at_iso"] = ARGV[4]
else
    data["status"] = "rejected"
end
local rem = math.floor(math.max(1, expires_at - now_unix))
local encoded = cjson.encode(data)
redis.call("set", KEYS[1], encoded, "EX", rem)
return {"ok", encoded}
"""

# Atomically verify claimant secret digest and transition an approved QR login to consumed (single-use CAS).
_CONSUME_MOBILE_LOGIN_LUA = """
local raw = redis.call("get", KEYS[1])
if not raw then
    return {"not_found", ""}
end
local data = cjson.decode(raw)
local now_unix = math.floor(tonumber(ARGV[1]))
local expires_at = tonumber(data["expires_at_unix"] or 0)
if expires_at <= now_unix then
    redis.call("del", KEYS[1])
    return {"expired", ""}
end
if data["user_id"] ~= ARGV[2] then
    return {"user_mismatch", ""}
end
if not data["request_secret_hash"] or data["request_secret_hash"] ~= ARGV[3] then
    return {"invalid_secret", ""}
end
if data["status"] ~= "approved" then
    return {"invalid_status", tostring(data["status"] or "")}
end
data["status"] = "consumed"
local rem = math.floor(math.max(1, expires_at - now_unix))
local encoded = cjson.encode(data)
redis.call("set", KEYS[1], encoded, "EX", rem)
return {"ok", encoded}
"""


# Atomically clear a device's presence ONLY when its stored `stream_id` matches the disconnecting stream
# (or has no `stream_id` / already expired). Prevents a stale closing stream from wiping out a newer live stream.
_CLEAR_PRESENCE_IF_STREAM_LUA = """
local raw = redis.call("get", KEYS[1])
if raw then
    local ok, data = pcall(cjson.decode, raw)
    if ok and type(data) == "table" and data["stream_id"] and data["stream_id"] ~= ARGV[1] then
        return 0
    end
    redis.call("del", KEYS[1])
end
redis.call("zrem", KEYS[2], ARGV[2])
redis.call("zrem", KEYS[3], ARGV[2])
redis.call("zrem", KEYS[4], ARGV[2])
return 1
"""

_PUBSUB_CLOSE_SENTINEL = object()
_PUBSUB_RESYNC_SENTINEL = object()
_DEFAULT_SUBSCRIBER_QUEUE_SIZE = 128


class _HubSubscription:
    """One logical subscriber queue multiplexed onto the shared :class:`RedisPubSubHub`."""

    def __init__(self, hub: RedisPubSubHub, channel: str, queue: asyncio.Queue[str | object]) -> None:
        self._hub = hub
        self._channel = channel
        self._queue = queue
        self._closed = False

    @property
    def closed(self) -> bool:
        return self._closed

    async def next_event(self, *, timeout: float | None = None) -> tuple[str, str | None]:
        if self._closed:
            return "closed", None
        try:
            item = await (self._queue.get() if timeout is None else asyncio.wait_for(self._queue.get(), timeout=max(0.0, timeout)))
        except TimeoutError:
            return "timeout", None
        if item is _PUBSUB_CLOSE_SENTINEL:
            self._closed = True
            return "closed", None
        if item is _PUBSUB_RESYNC_SENTINEL:
            return "resync", None
        return ("item", item) if isinstance(item, str) else ("timeout", None)

    async def next_raw(self, *, timeout: float | None = None) -> str | None:
        kind, payload = await self.next_event(timeout=timeout)
        return payload if kind == "item" else None

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        await self._hub._unsubscribe(self._channel, self._queue)


class RedisPubSubHub:
    """Process-wide single-connection Redis Pub/Sub multiplexer.

    All ``/assistant/events`` SSE streams and ``watch_devices`` RPC streams share ONE
    underlying Redis Pub/Sub connection (isolated from the command connection pool when
    a dedicated ``client`` is supplied), with per-channel reference counting, bounded
    per-subscriber queues, automatic reconnect + re-subscription, and optional oldest-first
    per-channel connection capping so misbehaving legacy clients cannot exhaust FDs or Redis.
    """

    def __init__(
        self,
        client: Redis,
        *,
        owns_client: bool = False,
        subscriber_queue_size: int = _DEFAULT_SUBSCRIBER_QUEUE_SIZE,
    ) -> None:
        self._client = client
        self._owns_client = owns_client
        self._queue_size = max(16, subscriber_queue_size)
        self._lock = asyncio.Lock()
        self._has_subscribers = asyncio.Event()
        self._subscribers: dict[str, list[asyncio.Queue[str | object]]] = {}
        self._resync_queues: set[asyncio.Queue[str | object]] = set()
        self._cmd_queue: asyncio.Queue[tuple[str, str, asyncio.Future[None] | None]] = asyncio.Queue()
        self._pubsub: Any | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._closed = False

    def subscriber_count(self, channel: str | None = None) -> int:
        if channel is not None:
            return len(self._subscribers.get(channel, ()))
        return sum(len(queues) for queues in self._subscribers.values())

    async def subscribe(
        self,
        channel: str,
        *,
        max_per_channel: int | None = None,
        on_overflow: str = "drop_oldest",
    ) -> _HubSubscription:
        queue: asyncio.Queue[str | object] = asyncio.Queue(maxsize=self._queue_size)
        if on_overflow == "resync":
            self._resync_queues.add(queue)
        ack: asyncio.Future[None] | None = None
        async with self._lock:
            if self._closed:
                raise RuntimeError("RedisPubSubHub is closed")
            queues = self._subscribers.get(channel)
            is_first = queues is None
            if queues is None:
                queues = []
                self._subscribers[channel] = queues
            if max_per_channel is not None and max_per_channel > 0:
                while len(queues) >= max_per_channel:
                    evicted = queues.pop(0)
                    self._signal_close(evicted)
            queues.append(queue)
            if is_first:
                ack = asyncio.get_running_loop().create_future()
                self._cmd_queue.put_nowait(("sub", channel, ack))
            self._has_subscribers.set()
            if self._reader_task is None or self._reader_task.done():
                self._reader_task = asyncio.create_task(
                    self._reader_loop(),
                    name="aa-redis-pubsub-hub",
                )
        if ack is not None:
            try:
                await asyncio.wait_for(ack, timeout=5.0)
            except Exception:
                # Roll back registration if initial subscribe timed out or failed.
                async with self._lock:
                    self._resync_queues.discard(queue)
                    queues = self._subscribers.get(channel)
                    if queues is not None:
                        with contextlib.suppress(ValueError):
                            queues.remove(queue)
                        if not queues:
                            self._subscribers.pop(channel, None)
                            self._cmd_queue.put_nowait(("unsub", channel, None))
                raise
        return _HubSubscription(self, channel, queue)

    async def _unsubscribe(self, channel: str, queue: asyncio.Queue[str | object]) -> None:
        self._signal_close(queue)
        async with self._lock:
            self._resync_queues.discard(queue)
            queues = self._subscribers.get(channel)
            if queues is not None:
                with contextlib.suppress(ValueError):
                    queues.remove(queue)
                if not queues:
                    self._subscribers.pop(channel, None)
                    self._cmd_queue.put_nowait(("unsub", channel, None))
            if not self._subscribers:
                self._has_subscribers.clear()

    @staticmethod
    def _signal_close(queue: asyncio.Queue[str | object]) -> None:
        if queue.full():
            with contextlib.suppress(asyncio.QueueEmpty):
                queue.get_nowait()
        with contextlib.suppress(asyncio.QueueFull):
            queue.put_nowait(_PUBSUB_CLOSE_SENTINEL)

    @staticmethod
    def _enqueue_drop_oldest(queue: asyncio.Queue[str | object], payload: str) -> None:
        if queue.full():
            with contextlib.suppress(asyncio.QueueEmpty):
                queue.get_nowait()
        with contextlib.suppress(asyncio.QueueFull):
            queue.put_nowait(payload)

    @staticmethod
    def _signal_resync(queue: asyncio.Queue[str | object]) -> None:
        while not queue.empty():
            with contextlib.suppress(asyncio.QueueEmpty):
                queue.get_nowait()
        with contextlib.suppress(asyncio.QueueFull):
            queue.put_nowait(_PUBSUB_RESYNC_SENTINEL)

    def _dispatch(self, channel: str, payload: str) -> None:
        queues = self._subscribers.get(channel)
        if not queues:
            return
        for q in list(queues):
            if q in self._resync_queues and q.full():
                self._signal_resync(q)
            else:
                self._enqueue_drop_oldest(q, payload)

    async def _reset_pubsub(self) -> None:
        ps = self._pubsub
        self._pubsub = None
        if ps is not None:
            with contextlib.suppress(Exception):
                await ps.aclose()

    def _fail_pending_cmds(self, exc: Exception) -> None:
        while True:
            try:
                _op, _ch, ack = self._cmd_queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            if ack is not None and not ack.done():
                ack.set_exception(exc)

    async def _drain_cmds(self, ps: Any) -> None:
        while True:
            try:
                op, channel, ack = self._cmd_queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            try:
                if op == "sub":
                    if channel in self._subscribers:
                        await asyncio.wait_for(ps.subscribe(channel), timeout=5.0)
                elif op == "unsub":
                    if channel not in self._subscribers:
                        await asyncio.wait_for(ps.unsubscribe(channel), timeout=5.0)
                if ack is not None and not ack.done():
                    ack.set_result(None)
            except Exception as exc:  # noqa: BLE001
                if ack is not None and not ack.done():
                    ack.set_exception(exc)
                raise

    async def _reader_loop(self) -> None:
        backoff = 0.5
        needs_resync_on_connect = False
        while not self._closed:
            if not self._subscribers:
                # Close idle PubSub completely so stale channels are never retained on reconnect.
                await self._reset_pubsub()
                needs_resync_on_connect = False
                while True:
                    try:
                        _op, _ch, ack = self._cmd_queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    if ack is not None and not ack.done():
                        ack.set_result(None)
                if not self._subscribers and not self._closed:
                    self._has_subscribers.clear()
                    await self._has_subscribers.wait()
                continue
            ps = self._pubsub
            if ps is None:
                try:
                    channels = list(self._subscribers.keys())
                    if not channels:
                        continue
                    ps = self._client.pubsub()
                    self._pubsub = ps
                    await asyncio.wait_for(ps.subscribe(*channels), timeout=5.0)
                    # Resolve any queued sub/unsub commands covered by this fresh subscription.
                    await self._drain_cmds(ps)
                    if needs_resync_on_connect:
                        for q in list(self._resync_queues):
                            self._signal_resync(q)
                        needs_resync_on_connect = False
                    backoff = 0.5
                except asyncio.CancelledError:
                    await self._reset_pubsub()
                    raise
                except Exception as exc:  # noqa: BLE001
                    logger.warning("RedisPubSubHub reconnect failed (retry in {}s): {}", backoff, exc)
                    needs_resync_on_connect = True
                    self._fail_pending_cmds(exc)
                    await self._reset_pubsub()
                    await asyncio.sleep(backoff)
                    backoff = min(5.0, backoff * 2)
                    continue
            try:
                await self._drain_cmds(ps)
                if not self._subscribers:
                    continue
                message = await ps.get_message(ignore_subscribe_messages=True, timeout=0.1)
                backoff = 0.5
            except asyncio.CancelledError:
                await self._reset_pubsub()
                raise
            except Exception as exc:  # noqa: BLE001
                if self._closed:
                    break
                logger.warning("RedisPubSubHub reader error (reconnecting in {}s): {}", backoff, exc)
                needs_resync_on_connect = True
                self._fail_pending_cmds(exc)
                await self._reset_pubsub()
                await asyncio.sleep(backoff)
                backoff = min(5.0, backoff * 2)
                continue
            if not message or message.get("type") != "message":
                continue
            raw_channel = message.get("channel")
            channel = raw_channel.decode("utf-8") if isinstance(raw_channel, bytes) else str(raw_channel or "")
            raw_data = message.get("data")
            if isinstance(raw_data, bytes):
                data = raw_data.decode("utf-8", errors="replace")
            elif isinstance(raw_data, str):
                data = raw_data
            else:
                continue
            if channel:
                self._dispatch(channel, data)

    async def close(self) -> None:
        self._closed = True
        self._has_subscribers.set()
        self._fail_pending_cmds(RuntimeError("RedisPubSubHub is closed"))
        task = self._reader_task
        self._reader_task = None
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        async with self._lock:
            for queues in self._subscribers.values():
                for q in queues:
                    self._signal_close(q)
            self._subscribers.clear()
            self._resync_queues.clear()
            ps = self._pubsub
            self._pubsub = None
            if ps is not None:
                try:
                    with contextlib.suppress(Exception):
                        await ps.unsubscribe()
                finally:
                    with contextlib.suppress(Exception):
                        await ps.aclose()
        if self._owns_client:
            with contextlib.suppress(Exception):
                await self._client.aclose()


class AssistantEventSubscription:
    """Subscribed handle for one user's cross-device assistant events over :class:`RedisPubSubHub`."""

    def __init__(self, sub: _HubSubscription) -> None:
        self._sub = sub

    @property
    def closed(self) -> bool:
        return self._sub.closed

    async def next_event(self, *, timeout: float = 1.0) -> AssistantStreamEvent | None:
        deadline = time.monotonic() + max(0.0, timeout)
        while not self._sub.closed:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            data = await self._sub.next_raw(timeout=remaining)
            if data is None:
                return None
            try:
                parsed = json.loads(data)
                return AssistantStreamEvent.model_validate(parsed)
            except (ValueError, TypeError):
                continue
        return None

    async def close(self) -> None:
        await self._sub.close()


class DriveTransferEventSubscription:
    """Subscribed handle for one user's real-time Cloud Drive transfer events over :class:`RedisPubSubHub`."""

    def __init__(self, sub: _HubSubscription) -> None:
        self._sub = sub

    @property
    def closed(self) -> bool:
        return self._sub.closed

    async def next_event(self, *, timeout: float = 1.0) -> DriveTransferStreamEvent | None:
        deadline = time.monotonic() + max(0.0, timeout)
        while not self._sub.closed:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            data = await self._sub.next_raw(timeout=remaining)
            if data is None:
                return None
            try:
                parsed = json.loads(data)
                return DriveTransferStreamEvent.model_validate(parsed)
            except (ValueError, TypeError):
                continue
        return None

    async def close(self) -> None:
        await self._sub.close()


@dataclass(frozen=True)
class PresenceSnapshot:
    device_id: str
    mode_hint: str
    platform: str
    connector_version: str
    last_seen_at: str
    router_ids: tuple[str, ...]
    summary: NormalDeviceSummary | None
    e2e_public_key_hint: str | None
    stream_id: str | None = None
    orches_cli_installed: bool | None = None


@dataclass(frozen=True)
class NormalDeviceDigestCache:
    device_id: str
    payload: SessionListPayload
    updated_at_unix: float


@dataclass(frozen=True)
class DeviceFlowRecord:
    device_code: str
    user_code: str
    access_level: AccessLevel
    client_label: str | None
    platform: str | None
    status: str  # "pending" | "claimed" | "denied"
    expires_at_unix: int
    expires_at_iso: str
    interval: int
    last_poll_at_unix: float
    user_id: str | None = None
    entitlements: dict[str, Any] | None = None
    email: str | None = None
    display_name: str | None = None
    role: str | None = None
    plan: str | None = None


@dataclass(frozen=True)
class PreviewAuthCodeRecord:
    preview_id: str
    user_id: str
    subdomain: str
    next_path: str
    expires_at_unix: int


@dataclass(frozen=True)
class MobileLoginRecord:
    token_hash: str
    user_id: str
    user_email: str | None
    display_name: str
    status: str  # "pending_scan" | "pending_web_confirm" | "approved" | "rejected" | "consumed"
    expires_at_unix: int
    expires_at_iso: str
    device_name: str | None = None
    client_id: str | None = None
    client_platform: ClientPlatform | None = None
    request_secret_hash: str | None = None
    requested_at_iso: str | None = None
    approved_at_iso: str | None = None


class RedisControlStore(RedisPushStoreMixin):
    """Single Redis backing store for presence TTL, normal-device digest cache, device flow, Pub/Sub, rate limiting, and push retries."""

    def __init__(
        self,
        client: Redis,
        *,
        pubsub_client: Redis | None = None,
        owns_pubsub_client: bool = False,
        presence_ttl_seconds: int = 45,
        normal_digest_cache_ttl_seconds: int = 3600,
        max_watch_streams_per_user: int = 16,
        max_assistant_sse_per_user: int = 16,
    ) -> None:
        self._redis = client
        self._pubsub_hub = RedisPubSubHub(
            pubsub_client or client,
            owns_client=owns_pubsub_client and pubsub_client is not None,
        )
        self._presence_ttl = presence_ttl_seconds
        self._digest_ttl = normal_digest_cache_ttl_seconds
        self._max_watch_streams_per_user = max(1, max_watch_streams_per_user)
        self._max_assistant_sse_per_user = max(1, max_assistant_sse_per_user)

    @property
    def client(self) -> Redis:
        return self._redis

    @property
    def pubsub_hub(self) -> RedisPubSubHub:
        return self._pubsub_hub

    async def ping(self) -> bool:
        try:
            return bool(await self._redis.ping())
        except Exception:  # noqa: BLE001
            return False

    async def close_pubsub(self) -> None:
        await self._pubsub_hub.close()

    async def close(self) -> None:
        try:
            await self._pubsub_hub.close()
        finally:
            await self._redis.aclose()

    # ------------------------------------------------------------------
    # Presence (TTL-backed online state)
    # ------------------------------------------------------------------

    async def set_presence(self, snapshot: PresenceSnapshot) -> None:
        payload = {
            "device_id": snapshot.device_id,
            "mode_hint": snapshot.mode_hint,
            "platform": snapshot.platform,
            "connector_version": snapshot.connector_version,
            "orches_cli_installed": snapshot.orches_cli_installed,
            "last_seen_at": snapshot.last_seen_at,
            "router_ids": list(snapshot.router_ids),
            "summary": (
                snapshot.summary.model_dump()
                if snapshot.mode_hint == "normal" and snapshot.summary is not None
                else None
            ),
            "e2e_public_key_hint": snapshot.e2e_public_key_hint if snapshot.mode_hint == "encrypted" else None,
            "stream_id": snapshot.stream_id,
        }
        expires_at = time.time() + self._presence_ttl
        is_encrypted = snapshot.mode_hint == "encrypted"
        pipe = self._redis.pipeline()
        pipe.set(
            f"{PRESENCE_PREFIX}{snapshot.device_id}",
            json.dumps(payload),
            ex=self._presence_ttl,
        )
        pipe.zadd(PRESENCE_ONLINE_ZSET, {snapshot.device_id: expires_at})
        if is_encrypted:
            pipe.zadd(PRESENCE_ONLINE_ENCRYPTED_ZSET, {snapshot.device_id: expires_at})
            pipe.zrem(PRESENCE_ONLINE_NORMAL_ZSET, snapshot.device_id)
        else:
            pipe.zadd(PRESENCE_ONLINE_NORMAL_ZSET, {snapshot.device_id: expires_at})
            pipe.zrem(PRESENCE_ONLINE_ENCRYPTED_ZSET, snapshot.device_id)
        await pipe.execute()

    async def clear_presence(self, device_id: str, *, stream_id: str | None = None) -> bool:
        """Clear presence for ``device_id``.

        When ``stream_id`` is provided, only clears if the active Redis presence record belongs
        to that stream (or already expired), returning ``False`` when a newer stream already owns
        the device so stale disconnects never flap an online device to offline.
        """
        if stream_id is not None:
            res = await self._redis.eval(
                _CLEAR_PRESENCE_IF_STREAM_LUA,
                4,
                f"{PRESENCE_PREFIX}{device_id}",
                PRESENCE_ONLINE_ZSET,
                PRESENCE_ONLINE_NORMAL_ZSET,
                PRESENCE_ONLINE_ENCRYPTED_ZSET,
                stream_id,
                device_id,
            )
            return bool(int(res or 0))
        pipe = self._redis.pipeline()
        pipe.delete(f"{PRESENCE_PREFIX}{device_id}")
        pipe.zrem(PRESENCE_ONLINE_ZSET, device_id)
        pipe.zrem(PRESENCE_ONLINE_NORMAL_ZSET, device_id)
        pipe.zrem(PRESENCE_ONLINE_ENCRYPTED_ZSET, device_id)
        await pipe.execute()
        return True

    async def prune_and_count_online_devices(self, *, now_unix: float | None = None) -> tuple[int, int, int]:
        """O(log N + expired) online fleet count via ZSET indexes; returns (total, normal, encrypted)."""
        now = now_unix if now_unix is not None else time.time()
        pipe = self._redis.pipeline()
        pipe.zremrangebyscore(PRESENCE_ONLINE_ZSET, "-inf", now)
        pipe.zremrangebyscore(PRESENCE_ONLINE_NORMAL_ZSET, "-inf", now)
        pipe.zremrangebyscore(PRESENCE_ONLINE_ENCRYPTED_ZSET, "-inf", now)
        pipe.zcard(PRESENCE_ONLINE_ZSET)
        pipe.zcard(PRESENCE_ONLINE_NORMAL_ZSET)
        pipe.zcard(PRESENCE_ONLINE_ENCRYPTED_ZSET)
        results = await pipe.execute()
        total = int(results[3] or 0)
        normal = int(results[4] or 0)
        encrypted = int(results[5] or 0)
        return max(total, normal + encrypted), normal, encrypted

    async def get_online_device_ids(self, *, now_unix: float | None = None) -> list[str]:
        """Return currently online device IDs (newest-heartbeat first) without scanning DB tables."""
        now = now_unix if now_unix is not None else time.time()
        pipe = self._redis.pipeline()
        pipe.zremrangebyscore(PRESENCE_ONLINE_ZSET, "-inf", now)
        pipe.zrevrange(PRESENCE_ONLINE_ZSET, 0, -1)
        results = await pipe.execute()
        raw_ids = results[1] or []
        return [item.decode("utf-8") if isinstance(item, bytes) else str(item) for item in raw_ids]

    async def get_presence(self, device_id: str) -> PresenceSnapshot | None:
        raw = await self._redis.get(f"{PRESENCE_PREFIX}{device_id}")
        if raw is None:
            return None
        return _decode_presence(raw)

    async def get_presences(self, device_ids: list[str]) -> dict[str, PresenceSnapshot]:
        if not device_ids:
            return {}
        keys = [f"{PRESENCE_PREFIX}{did}" for did in device_ids]
        values = await self._redis.mget(keys)
        result: dict[str, PresenceSnapshot] = {}
        for did, raw in zip(device_ids, values, strict=True):
            if raw is not None:
                snap = _decode_presence(raw)
                if snap is not None:
                    result[did] = snap
        return result

    # ------------------------------------------------------------------
    # Classic-mode normal-device digest cache (NEVER for encrypted devices)
    # ------------------------------------------------------------------

    @staticmethod
    def _digest_key(user_id: str, device_id: str) -> str:
        return f"{NORMAL_DIGEST_PREFIX}{user_id}:{device_id}"

    @staticmethod
    def _device_digest_key(device_id: str) -> str:
        return f"{DEVICE_DIGEST_PREFIX}{device_id}"

    async def set_normal_device_digest(
        self,
        *,
        user_id: str,
        device_id: str,
        payload: SessionListPayload,
    ) -> None:
        record = {
            "device_id": device_id,
            "payload": payload.model_dump(),
            "updated_at_unix": time.time(),
        }
        # Store by device_id so collaborators share the same normal-mode digest and switching
        # the device to encrypted atomically purges it for owner + every collaborator at once.
        await self._redis.set(
            self._device_digest_key(device_id),
            json.dumps(record, ensure_ascii=False),
            ex=max(60, self._digest_ttl),
        )

    async def get_normal_device_digest(
        self,
        *,
        user_id: str,
        device_id: str,
    ) -> NormalDeviceDigestCache | None:
        raw = await self._redis.get(self._device_digest_key(device_id))
        if raw is None:
            raw = await self._redis.get(self._digest_key(user_id, device_id))
        if raw is None:
            return None
        return _decode_digest(raw)

    async def get_normal_device_digests(
        self,
        *,
        user_id: str,
        device_ids: list[str],
    ) -> dict[str, NormalDeviceDigestCache]:
        if not device_ids:
            return {}
        dev_keys = [self._device_digest_key(did) for did in device_ids]
        values = await self._redis.mget(dev_keys)
        result: dict[str, NormalDeviceDigestCache] = {}
        missing: list[str] = []
        for did, raw in zip(device_ids, values, strict=True):
            if raw is not None:
                entry = _decode_digest(raw)
                if entry is not None:
                    result[did] = entry
                    continue
            missing.append(did)
        if missing:
            legacy_keys = [self._digest_key(user_id, did) for did in missing]
            legacy_vals = await self._redis.mget(legacy_keys)
            for did, raw in zip(missing, legacy_vals, strict=True):
                if raw is not None:
                    entry = _decode_digest(raw)
                    if entry is not None:
                        result[did] = entry
        return result

    async def clear_normal_device_digest(self, *, user_id: str, device_id: str) -> None:
        await self._redis.delete(
            self._device_digest_key(device_id),
            self._digest_key(user_id, device_id),
        )

    # ------------------------------------------------------------------
    # Active collaborator tunnel tracking (for instant share revocation)
    # ------------------------------------------------------------------

    @staticmethod
    def _share_tunnels_key(device_id: str, guest_user_id: str) -> str:
        return f"{SHARE_TUNNELS_PREFIX}{device_id}:{guest_user_id}"

    async def record_share_tunnel(
        self,
        *,
        device_id: str,
        guest_user_id: str,
        tunnel_id: str,
        ttl_seconds: int,
    ) -> None:
        key = self._share_tunnels_key(device_id, guest_user_id)
        pipe = self._redis.pipeline()
        pipe.sadd(key, tunnel_id)
        pipe.expire(key, max(60, ttl_seconds + 60))
        await pipe.execute()

    async def pop_share_tunnels(self, *, device_id: str, guest_user_id: str) -> list[str]:
        key = self._share_tunnels_key(device_id, guest_user_id)
        pipe = self._redis.pipeline()
        pipe.smembers(key)
        pipe.delete(key)
        members, _ = await pipe.execute()
        out: list[str] = []
        for item in members or ():
            text = item.decode("utf-8", errors="ignore") if isinstance(item, bytes) else str(item)
            if text:
                out.append(text)
        return out

    async def remove_share_tunnel(
        self,
        *,
        device_id: str,
        guest_user_id: str,
        tunnel_id: str,
    ) -> bool:
        key = self._share_tunnels_key(device_id, guest_user_id)
        removed = await self._redis.srem(key, tunnel_id)
        return bool(int(removed or 0))

    # ------------------------------------------------------------------
    # Unified RFC 8628 Device Flow state (atomic claim & one-time poll consume)
    # ------------------------------------------------------------------

    @staticmethod
    def _df_dev_key(device_code: str) -> str:
        return f"{DEVICE_FLOW_DEV_PREFIX}{device_code}"

    @staticmethod
    def _df_usr_key(user_code: str) -> str:
        return f"{DEVICE_FLOW_USR_PREFIX}{user_code}"

    async def create_device_flow(self, record: DeviceFlowRecord, *, ttl_seconds: int) -> bool:
        """Reserve ``user_code`` and persist the pending device-flow record; returns False on user_code collision."""
        ttl = max(30, ttl_seconds)
        usr_key = self._df_usr_key(record.user_code)
        reserved = await self._redis.set(usr_key, record.device_code, nx=True, ex=ttl)
        if not reserved:
            return False
        await self._redis.set(
            self._df_dev_key(record.device_code),
            json.dumps(_encode_device_flow(record), ensure_ascii=False),
            ex=ttl,
        )
        return True

    async def get_device_flow_by_user_code(self, user_code: str) -> DeviceFlowRecord | None:
        raw_dev_code = await self._redis.get(self._df_usr_key(user_code))
        if raw_dev_code is None:
            return None
        dev_code = raw_dev_code.decode("utf-8") if isinstance(raw_dev_code, bytes) else str(raw_dev_code)
        return await self.get_device_flow_by_device_code(dev_code)

    async def get_device_flow_by_device_code(self, device_code: str) -> DeviceFlowRecord | None:
        raw = await self._redis.get(self._df_dev_key(device_code))
        if raw is None:
            return None
        return _decode_device_flow(raw)

    async def save_device_flow(self, record: DeviceFlowRecord) -> None:
        remaining = max(1, record.expires_at_unix - int(time.time()))
        await self._redis.set(
            self._df_dev_key(record.device_code),
            json.dumps(_encode_device_flow(record), ensure_ascii=False),
            ex=remaining,
        )
        await self._redis.set(
            self._df_usr_key(record.user_code),
            record.device_code,
            ex=remaining,
        )

    async def claim_device_flow_cas(
        self,
        record: DeviceFlowRecord,
        *,
        now_unix: int | None = None,
    ) -> str:
        """Atomically transition a pending device flow to ``claimed``.

        Returns one of ``"ok"``, ``"not_found"``, ``"expired"``, ``"already_claimed"``, or ``"invalid_status"``.
        """
        now_int = int(now_unix if now_unix is not None else time.time())
        remaining = max(1, record.expires_at_unix - now_int)
        res = await self._redis.eval(
            _CLAIM_DEVICE_FLOW_CAS_LUA,
            2,
            self._df_dev_key(record.device_code),
            self._df_usr_key(record.user_code),
            str(now_int),
            json.dumps(_encode_device_flow(record), ensure_ascii=False),
            str(remaining),
        )
        return res.decode("utf-8") if isinstance(res, bytes) else str(res)

    async def poll_device_flow_atomic(
        self,
        device_code: str,
        *,
        now_unix: float | None = None,
        min_gap: float = 0.0,
    ) -> tuple[str, DeviceFlowRecord | None, int | None]:
        """Atomically poll a device-flow record without clobbering concurrent claims.

        Returns ``(status, record_or_none, interval_or_none)`` where ``status`` is one of
        ``"claimed"``, ``"pending"``, ``"slow_down"``, ``"denied"``, or ``"expired"``.
        """
        dev_key = self._df_dev_key(device_code)
        existing = await self.get_device_flow_by_device_code(device_code)
        if existing is None:
            return "expired", None, None
        usr_key = self._df_usr_key(existing.user_code)
        now = now_unix if now_unix is not None else time.time()
        res = await self._redis.eval(
            _POLL_DEVICE_FLOW_ATOMIC_LUA,
            2,
            dev_key,
            usr_key,
            str(now),
            str(max(0.0, min_gap)),
        )
        if not isinstance(res, (list, tuple)) or len(res) < 2:
            return "expired", None, None
        raw_status, raw_val = res[0], res[1]
        status = raw_status.decode("utf-8") if isinstance(raw_status, bytes) else str(raw_status)
        if status == "claimed":
            record = _decode_device_flow(raw_val)
            return ("claimed", record, None) if record is not None else ("expired", None, None)
        if status in ("pending", "slow_down"):
            val_str = raw_val.decode("utf-8") if isinstance(raw_val, bytes) else str(raw_val)
            try:
                interval = int(float(val_str))
            except ValueError:
                interval = 1
            return status, None, interval
        return status, None, None

    async def poll_device_flow(self, device_code: str) -> tuple[DeviceFlowRecord | None, bool]:
        """Return ``(record, consumed)``. If ``status == 'claimed'``, atomically deletes both keys once."""
        dev_key = self._df_dev_key(device_code)
        existing = await self.get_device_flow_by_device_code(device_code)
        if existing is None:
            return None, False
        usr_key = self._df_usr_key(existing.user_code)
        raw = await self._redis.eval(_CONSUME_CLAIMED_DEVICE_FLOW_LUA, 2, dev_key, usr_key)
        if raw is None:
            return None, False
        record = _decode_device_flow(raw)
        if record is None:
            return None, False
        return record, record.status == "claimed"

    # ------------------------------------------------------------------
    # Mobile QR Code Login state (hashed single-use token + claimant binding)
    # ------------------------------------------------------------------

    @staticmethod
    def _mobile_login_key(token_hash: str) -> str:
        return f"{MOBILE_LOGIN_PREFIX}{token_hash}"

    async def create_mobile_login(self, record: MobileLoginRecord, *, ttl_seconds: int = 300) -> None:
        await self._redis.set(
            self._mobile_login_key(record.token_hash),
            json.dumps(_encode_mobile_login(record), ensure_ascii=False),
            ex=max(30, int(ttl_seconds)),
        )

    async def get_mobile_login(self, token_hash: str) -> MobileLoginRecord | None:
        raw = await self._redis.get(self._mobile_login_key(token_hash))
        if raw is None:
            return None
        return _decode_mobile_login(raw)

    async def claim_mobile_login_request(
        self,
        *,
        token_hash: str,
        user_id: str,
        device_name: str,
        client_id: str | None,
        client_platform: ClientPlatform,
        request_secret_hash: str,
        requested_at_iso: str,
        now_unix: int | None = None,
    ) -> tuple[str, MobileLoginRecord | None, str]:
        now_int = int(now_unix if now_unix is not None else time.time())
        res = await self._redis.eval(
            _REQUEST_MOBILE_LOGIN_LUA,
            1,
            self._mobile_login_key(token_hash),
            str(now_int),
            user_id,
            device_name,
            client_id or "",
            client_platform,
            request_secret_hash,
            requested_at_iso,
        )
        return _parse_mobile_login_lua_result(res)

    async def confirm_mobile_login_cas(
        self,
        *,
        token_hash: str,
        user_id: str,
        approved: bool,
        approved_at_iso: str,
        now_unix: int | None = None,
    ) -> tuple[str, MobileLoginRecord | None, str]:
        now_int = int(now_unix if now_unix is not None else time.time())
        res = await self._redis.eval(
            _CONFIRM_MOBILE_LOGIN_LUA,
            1,
            self._mobile_login_key(token_hash),
            str(now_int),
            user_id,
            "1" if approved else "0",
            approved_at_iso,
        )
        return _parse_mobile_login_lua_result(res)

    async def consume_approved_mobile_login(
        self,
        *,
        token_hash: str,
        user_id: str,
        request_secret_hash: str,
        now_unix: int | None = None,
    ) -> tuple[str, MobileLoginRecord | None, str]:
        now_int = int(now_unix if now_unix is not None else time.time())
        res = await self._redis.eval(
            _CONSUME_MOBILE_LOGIN_LUA,
            1,
            self._mobile_login_key(token_hash),
            str(now_int),
            user_id,
            request_secret_hash,
        )
        return _parse_mobile_login_lua_result(res)

    # ------------------------------------------------------------------
    # OAuth CSRF state tokens & cross-worker OIDC profile-sync markers
    # ------------------------------------------------------------------

    async def save_oauth_state(
        self,
        state: str,
        *,
        redirect_uri: str,
        ttl_seconds: int = 600,
    ) -> None:
        await self._redis.set(
            f"{OAUTH_STATE_PREFIX}{state}",
            redirect_uri,
            ex=max(60, ttl_seconds),
        )

    async def consume_oauth_state(self, state: str) -> str | None:
        raw = await self._redis.eval(_POP_KEY_LUA, 1, f"{OAUTH_STATE_PREFIX}{state}")
        if raw is None:
            return None
        return raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)

    async def mark_oidc_profile_synced(
        self,
        user_id: str,
        *,
        synced_at_unix: float | None = None,
        ttl_seconds: int = 86400,
    ) -> None:
        ts = synced_at_unix if synced_at_unix is not None else time.time()
        await self._redis.set(
            f"{OIDC_PROFILE_SYNC_PREFIX}{user_id}",
            f"{ts:.6f}",
            ex=max(60, ttl_seconds),
        )

    async def get_oidc_profile_synced_at(self, user_id: str) -> float | None:
        raw = await self._redis.get(f"{OIDC_PROFILE_SYNC_PREFIX}{user_id}")
        if raw is None:
            return None
        try:
            text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
            return float(text)
        except ValueError:
            return None

    # ------------------------------------------------------------------
    # Preview single-use 60s auth codes
    # ------------------------------------------------------------------

    async def create_preview_auth_code(
        self,
        *,
        code: str,
        record: PreviewAuthCodeRecord,
        ttl_seconds: int,
    ) -> None:
        payload = {
            "preview_id": record.preview_id,
            "user_id": record.user_id,
            "subdomain": record.subdomain,
            "next_path": record.next_path,
            "expires_at_unix": record.expires_at_unix,
        }
        await self._redis.set(
            f"{PREVIEW_AUTH_CODE_PREFIX}{code}",
            json.dumps(payload),
            ex=max(10, ttl_seconds),
        )

    async def consume_preview_auth_code(self, code: str) -> PreviewAuthCodeRecord | None:
        raw = await self._redis.eval(_POP_KEY_LUA, 1, f"{PREVIEW_AUTH_CODE_PREFIX}{code}")
        if raw is None:
            return None
        try:
            text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
            data = json.loads(text)
            record = PreviewAuthCodeRecord(
                preview_id=str(data["preview_id"]),
                user_id=str(data["user_id"]),
                subdomain=str(data["subdomain"]),
                next_path=str(data.get("next_path") or "/"),
                expires_at_unix=int(data["expires_at_unix"]),
            )
            if record.expires_at_unix < int(time.time()):
                return None
            return record
        except (ValueError, TypeError, KeyError):
            return None

    # ------------------------------------------------------------------
    # Multi-instance watch_devices Pub/Sub
    # ------------------------------------------------------------------

    @staticmethod
    def _user_channel(user_id: str) -> str:
        return f"{WATCH_CHANNEL_PREFIX}{user_id}:devices"

    async def publish_device_event(self, user_id: str, event: WatchDevicesEvent) -> None:
        await self._redis.publish(
            self._user_channel(user_id),
            json.dumps(event.to_contract_dict()),
        )

    async def subscribe_device_events(self, user_id: str) -> AsyncIterator[WatchDevicesEvent]:
        channel = self._user_channel(user_id)
        sub = await self._pubsub_hub.subscribe(
            channel,
            max_per_channel=self._max_watch_streams_per_user,
        )
        try:
            while not sub.closed:
                data = await sub.next_raw(timeout=None)
                if data is None:
                    if sub.closed:
                        break
                    continue
                try:
                    parsed = json.loads(data)
                    yield WatchDevicesEvent.model_validate(parsed)
                except (ValueError, TypeError):
                    continue
        finally:
            await sub.close()

    # ------------------------------------------------------------------
    # Fixed-window rate limiting
    # ------------------------------------------------------------------

    async def check_rate_limit(self, *, bucket: str, limit: int, window_seconds: int = 60) -> bool:
        """Return True if within limit, False if exhausted (atomic INCR + EXPIRE)."""
        window = int(time.time()) // window_seconds
        key = f"{RATE_LIMIT_PREFIX}{bucket}:{window}"
        ttl = window_seconds + 5
        lua = (
            "local c = redis.call('INCR', KEYS[1])\n"
            "if c == 1 or redis.call('TTL', KEYS[1]) == -1 then\n"
            "  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))\n"
            "end\n"
            "return c\n"
        )
        count = int(await self._redis.eval(lua, 1, key, str(ttl)))
        return count <= limit

    # ------------------------------------------------------------------
    # Push notification queue & delayed retry ZSET
    # ------------------------------------------------------------------

    @staticmethod
    def _push_ready_key_for_job(job: dict[str, Any]) -> str:
        return PUSH_V2_READY_KEY if int(job.get("schema_version") or 1) >= 2 else PUSH_READY_KEY

    @staticmethod
    def _push_delayed_key_for_job(job: dict[str, Any]) -> str:
        return PUSH_V2_DELAYED_KEY if int(job.get("schema_version") or 1) >= 2 else PUSH_DELAYED_KEY

    async def enqueue_push_job(self, job: dict[str, Any]) -> None:
        await self._redis.rpush(self._push_ready_key_for_job(job), json.dumps(job))

    async def enqueue_push_job_checked(
        self,
        job: dict[str, Any],
        *,
        user_id: str,
        device_id: str,
        encrypted_fallback_job: dict[str, Any] | None = None,
    ) -> int:
        """Atomically enqueue `job`, switching to `encrypted_fallback_job` if an encrypted Live Activity exists on commit.

        Returns `1` if `job` was enqueued, or `2` if `encrypted_fallback_job` was substituted at commit time.
        """
        if encrypted_fallback_job is None or not user_id or not device_id:
            await self.enqueue_push_job(job)
            return 1
        await self._prune_dead_encrypted_set_members(user_id=user_id, device_id=device_id)
        ready_key = self._push_ready_key_for_job(job)
        enc_set_key = self._live_activity_encrypted_set_key(user_id, device_id)
        return int(
            await self._redis.eval(
                _ENQUEUE_PUSH_JOB_CHECKED_LUA,
                2,
                ready_key,
                enc_set_key,
                json.dumps(job),
                json.dumps(encrypted_fallback_job),
            )
            or 1
        )

    async def enqueue_push_job_once(self, job: dict[str, Any], *, ttl_seconds: int = 300) -> bool:
        """Atomically enqueue a push job at most once per `job_id` (prevents duplicate fallback on response drop)."""
        job_id = str(job.get("job_id") or "").strip()
        if not job_id:
            await self.enqueue_push_job(job)
            return True
        ready_key = self._push_ready_key_for_job(job)
        guard_key = f"{PUSH_ENQUEUE_ONCE_PREFIX}{job_id}"
        enqueued = int(
            await self._redis.eval(
                _ENQUEUE_PUSH_JOB_ONCE_LUA,
                2,
                ready_key,
                guard_key,
                json.dumps(job),
                str(max(30, int(ttl_seconds))),
            )
            or 0
        )
        return enqueued > 0

    async def requeue_push_job_front(self, job: dict[str, Any]) -> None:
        """Push an interrupted in-flight job back onto the front of its ready list for recovery."""
        await self._redis.lpush(self._push_ready_key_for_job(job), json.dumps(job))

    async def pop_push_job(self, *, timeout: float = 0.0) -> dict[str, Any] | None:
        if timeout > 0:
            res = await self._redis.blpop([PUSH_V2_READY_KEY, PUSH_READY_KEY], timeout=timeout)
            raw = res[1] if res else None
        else:
            raw = await self._redis.lpop(PUSH_V2_READY_KEY)
            if raw is None:
                raw = await self._redis.lpop(PUSH_READY_KEY)
        if raw is None:
            return None
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8")
        return json.loads(raw)

    async def schedule_push_retry(self, job: dict[str, Any], *, deliver_at_unix: float) -> None:
        await self._redis.zadd(self._push_delayed_key_for_job(job), {json.dumps(job): deliver_at_unix})

    async def schedule_push_retry_once(
        self,
        job: dict[str, Any],
        *,
        deliver_at_unix: float,
        dedup_id: str | None = None,
        ttl_seconds: int = 86_400,
    ) -> bool:
        """Atomically schedule a delayed retry/end job at most once per `dedup_id` (defaults to `job_id`).

        Prevents duplicate delayed entries or `Retry-After` bypasses if a previous `ZADD` committed on Redis
        before its response was dropped or the worker task was cancelled.
        """
        key_id = str(dedup_id or job.get("job_id") or "").strip()
        if not key_id:
            await self.schedule_push_retry(job, deliver_at_unix=deliver_at_unix)
            return True
        delayed_key = self._push_delayed_key_for_job(job)
        marker_key = f"{PUSH_ENQUEUE_ONCE_PREFIX}retry:{key_id}"
        scheduled = int(
            await self._redis.eval(
                _SCHEDULE_PUSH_RETRY_ONCE_LUA,
                2,
                delayed_key,
                marker_key,
                json.dumps(job),
                str(float(deliver_at_unix)),
                str(max(60, int(ttl_seconds))),
            )
            or 0
        )
        return scheduled > 0

    async def promote_due_push_retries(
        self,
        *,
        now_unix: float | None = None,
        batch_size: int = 200,
        include_v1: bool = True,
        include_v2: bool = True,
    ) -> int:
        now = now_unix if now_unix is not None else time.time()
        limit = max(1, batch_size)
        promoted = 0
        queues: list[tuple[str, str]] = []
        if include_v2:
            queues.append((PUSH_V2_DELAYED_KEY, PUSH_V2_READY_KEY))
        if include_v1:
            queues.append((PUSH_DELAYED_KEY, PUSH_READY_KEY))
        for delayed_key, ready_key in queues:
            while True:
                moved = int(
                    await self._redis.eval(
                        _PROMOTE_DUE_PUSH_LUA,
                        2,
                        delayed_key,
                        ready_key,
                        str(now),
                        str(limit),
                    )
                    or 0
                )
                promoted += moved
                if moved < limit:
                    break
        return promoted

    async def record_dead_push_job(self, job: dict[str, Any]) -> None:
        await self._redis.rpush(PUSH_DEAD_KEY, json.dumps(job))
        await self._redis.ltrim(PUSH_DEAD_KEY, -1000, -1)

    async def push_queue_lengths(self) -> dict[str, int]:
        return {
            "ready": int(await self._redis.llen(PUSH_READY_KEY)) + int(await self._redis.llen(PUSH_V2_READY_KEY)),
            "delayed": int(await self._redis.zcard(PUSH_DELAYED_KEY)) + int(await self._redis.zcard(PUSH_V2_DELAYED_KEY)),
            "dead": int(await self._redis.llen(PUSH_DEAD_KEY)),
        }

    async def claim_push_dedup(self, dedup_key: str, *, ttl_seconds: int) -> bool:
        """Atomically claim a short-window push deduplication key; returns False on duplicate."""
        if ttl_seconds <= 0:
            return True
        claimed = await self._redis.set(
            f"{PUSH_DEDUP_PREFIX}{dedup_key}",
            "1",
            nx=True,
            ex=ttl_seconds,
        )
        return bool(claimed)

    # ------------------------------------------------------------------
    # Ephemeral iOS Live Activity APNs update tokens (Redis 8h TTL, zero DB schema)
    # ------------------------------------------------------------------

    @staticmethod
    def _live_activity_item_key(user_id: str, activity_id: str) -> str:
        return f"{LIVE_ACTIVITY_ITEM_PREFIX}{user_id}:{activity_id}"

    @staticmethod
    def _live_activity_index_key(user_id: str, device_id: str, session_key: str) -> str:
        return f"{LIVE_ACTIVITY_INDEX_PREFIX}{user_id}:{device_id}:{session_key}"

    @staticmethod
    def _live_activity_encrypted_set_key(user_id: str, device_id: str) -> str:
        return f"{LIVE_ACTIVITY_ENCRYPTED_SET_PREFIX}{user_id}:{device_id}"

    @staticmethod
    def _live_activity_progress_alert_cooldown_key(user_id: str, activity_id: str) -> str:
        return f"{LIVE_ACTIVITY_PROGRESS_ALERT_COOLDOWN_PREFIX}{user_id}:{activity_id}"

    @staticmethod
    def _live_activity_dedup_key(dedup_key: str) -> str:
        return f"{LIVE_ACTIVITY_DEDUP_PREFIX}{dedup_key}"

    @staticmethod
    def _live_activity_client_alert_key(
        user_id: str,
        client_id: str,
        device_id: str,
        session_key: str,
    ) -> str:
        raw = f"{user_id}:{client_id}:{device_id}:{session_key}"
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
        return f"{LIVE_ACTIVITY_CLIENT_ALERT_PREFIX}{digest}"

    async def clear_live_activity_client_alert(
        self,
        *,
        user_id: str,
        client_id: str,
        device_id: str,
        session_id: str | None = None,
    ) -> None:
        """Clear short-window per-client Live Activity alert arbitration state on fresh registration."""
        keys = [self._live_activity_client_alert_key(user_id, client_id, device_id, "*")]
        if session_id:
            keys.append(self._live_activity_client_alert_key(user_id, client_id, device_id, session_id))
        await self._redis.delete(*keys)

    async def get_live_activity_dedup(self, dedup_key: str) -> dict[str, Any] | str | None:
        """Read-only lookup for a short-window per-Live-Activity deduplication record.

        Returns a parsed dict for versioned records, `"1"` for legacy markers during rolling upgrades, or `None`.
        """
        raw = await self._redis.get(self._live_activity_dedup_key(dedup_key))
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

    async def has_live_activity_dedup(self, dedup_key: str) -> bool:
        """Read-only check whether a short-window per-Live-Activity deduplication key is active."""
        return bool(await self._redis.exists(self._live_activity_dedup_key(dedup_key)))

    async def claim_live_activity_dedup(
        self,
        dedup_key: str,
        *,
        ttl_seconds: int,
        value: dict[str, Any] | str = "1",
    ) -> bool:
        """Atomically claim a short-window per-Live-Activity deduplication key."""
        if ttl_seconds <= 0:
            return True
        stored = json.dumps(value) if isinstance(value, dict) else str(value)
        claimed = await self._redis.set(
            self._live_activity_dedup_key(dedup_key),
            stored,
            nx=True,
            ex=ttl_seconds,
        )
        return bool(claimed)

    async def get_live_activity(self, *, user_id: str, activity_id: str) -> dict[str, Any] | None:
        raw = await self._redis.get(self._live_activity_item_key(user_id, activity_id))
        if raw is None:
            return None
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8")
        try:
            parsed = json.loads(raw)
        except ValueError:
            return None
        return parsed if isinstance(parsed, dict) else None

    async def claim_live_activity_progress_alert_cooldown(
        self,
        *,
        user_id: str,
        activity_id: str,
        ttl_seconds: int,
    ) -> bool:
        """Atomically claim a per-activity cooldown for silent progress alert expansions."""
        if ttl_seconds <= 0:
            return True
        claimed = await self._redis.set(
            self._live_activity_progress_alert_cooldown_key(user_id, activity_id),
            "1",
            nx=True,
            ex=ttl_seconds,
        )
        return bool(claimed)

    @staticmethod
    def _live_activity_session_index_token(record: dict[str, Any]) -> str:
        """Compute the Redis index session token (`*`, plaintext `session_id`, or irreversible `h:<digest>`)."""
        if record.get("encrypted"):
            return "*"
        sess = record.get("session_id")
        if isinstance(sess, str) and sess:
            return sess
        sess_hash = record.get("session_id_hash")
        if isinstance(sess_hash, str) and sess_hash:
            return f"h:{sess_hash}"
        return "*"

    async def _prune_dead_encrypted_set_members(self, *, user_id: str, device_id: str) -> None:
        """Atomically prune TTL-expired activity IDs from the per-device encrypted set before commit checks."""
        enc_set_key = self._live_activity_encrypted_set_key(user_id, device_id)
        members = await self._redis.smembers(enc_set_key)
        for raw_member in members or ():
            aid = raw_member.decode("utf-8") if isinstance(raw_member, bytes) else str(raw_member)
            item_key = self._live_activity_item_key(user_id, aid)
            await self._redis.eval(_SREM_IF_ITEM_ABSENT_LUA, 2, item_key, enc_set_key, aid)

    async def upsert_live_activity(
        self,
        *,
        user_id: str,
        activity_id: str,
        record: dict[str, Any],
        scrubbed_record: dict[str, Any] | None = None,
        ttl_seconds: int = LIVE_ACTIVITY_DEFAULT_TTL_SECONDS,
        clear_alert_session_id: str | None = None,
    ) -> int:
        """Atomically persist a Live Activity, update indexes, enforce sibling-encrypted scrubbing, and clear alert keys.

        When `scrubbed_record` is supplied for a normal-mode registration, the Lua transaction atomically checks
        the device's encrypted-activity set at commit time and writes `scrubbed_record` instead of `record` if an
        encrypted sibling registered concurrently (zero plaintext race window).
        """
        ttl = max(60, min(ttl_seconds, 12 * 3600))
        item_key = self._live_activity_item_key(user_id, activity_id)
        device_id = str(record["device_id"])
        enc_set_key = self._live_activity_encrypted_set_key(user_id, device_id)
        is_enc = bool(record.get("encrypted"))

        if not is_enc and scrubbed_record is not None:
            await self._prune_dead_encrypted_set_members(user_id=user_id, device_id=device_id)

        plain_sess_key = self._live_activity_session_index_token(record)
        plain_idx_key = self._live_activity_index_key(user_id, device_id, plain_sess_key)
        scrubbed_idx_key = (
            self._live_activity_index_key(
                user_id,
                device_id,
                self._live_activity_session_index_token(scrubbed_record),
            )
            if scrubbed_record is not None
            else ""
        )
        plain_json = json.dumps(record)
        scrubbed_json = json.dumps(scrubbed_record) if scrubbed_record is not None else ""

        client_id = str(record.get("client_id") or "").strip()
        base_alert_keys: set[str] = set()
        if client_id and device_id:
            base_alert_keys.add(self._live_activity_client_alert_key(user_id, client_id, device_id, "*"))
            eff_sess = clear_alert_session_id or (
                str(record["session_id"]) if isinstance(record.get("session_id"), str) and record.get("session_id") else None
            )
            if eff_sess:
                base_alert_keys.add(self._live_activity_client_alert_key(user_id, client_id, device_id, eff_sess))

        for _attempt in range(5):
            existing_raw = await self._redis.get(item_key)
            expected_raw_str = ""
            stale_idx_key = ""
            stale_enc_set_key = ""
            alert_keys_to_clear = set(base_alert_keys)

            if existing_raw is not None:
                expected_raw_str = (
                    existing_raw.decode("utf-8") if isinstance(existing_raw, bytes) else str(existing_raw)
                )
                try:
                    prev = json.loads(expected_raw_str)
                    prev_dev = str(prev.get("device_id") or "")
                    prev_sess_key = self._live_activity_session_index_token(prev)
                    if prev_dev:
                        stale_idx_key = self._live_activity_index_key(user_id, prev_dev, prev_sess_key)
                        if prev_dev != device_id:
                            stale_enc_set_key = self._live_activity_encrypted_set_key(user_id, prev_dev)
                    prev_cid = str(prev.get("client_id") or "").strip()
                    if prev_cid and prev_dev:
                        alert_keys_to_clear.add(self._live_activity_client_alert_key(user_id, prev_cid, prev_dev, "*"))
                        if isinstance(prev.get("session_id"), str) and prev["session_id"]:
                            alert_keys_to_clear.add(
                                self._live_activity_client_alert_key(user_id, prev_cid, prev_dev, str(prev["session_id"]))
                            )
                except (ValueError, TypeError):
                    pass

            keys = [
                item_key,
                enc_set_key,
                plain_idx_key,
                scrubbed_idx_key,
                stale_idx_key,
                stale_enc_set_key,
                *sorted(alert_keys_to_clear),
            ]
            committed = int(
                await self._redis.eval(
                    _UPSERT_LIVE_ACTIVITY_LUA,
                    len(keys),
                    *keys,
                    expected_raw_str,
                    plain_json,
                    scrubbed_json,
                    str(ttl),
                    activity_id,
                    "1" if is_enc else "0",
                )
                or 0
            )
            if committed > 0:
                await self._index_user_live_activity(
                    user_id=user_id,
                    activity_id=activity_id,
                    ttl_seconds=ttl,
                )
                return ttl
        raise RuntimeError(f"concurrent modification prevented upserting live activity {activity_id}")

    async def delete_live_activity(self, *, user_id: str, activity_id: str) -> bool:
        """Atomically delete a Live Activity bound to its `registration_id` (or legacy token+device).

        Survives concurrent in-turn content updates (`progress` changing `activity_version`) while never wiping
        a freshly re-registered activity with a new `registration_id`.
        """
        item_key = self._live_activity_item_key(user_id, activity_id)
        orig_reg_id: str | None = None
        orig_token: str | None = None
        orig_device: str | None = None
        for attempt in range(5):
            raw = await self._redis.get(item_key)
            if raw is None:
                return False
            raw_str = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
            idx_key = ""
            enc_set_key = ""
            try:
                rec = json.loads(raw_str)
                if isinstance(rec, dict):
                    cur_reg_id = str(rec.get("registration_id") or "")
                    cur_token = str(rec.get("push_token") or "")
                    cur_device = str(rec.get("device_id") or "")
                    if attempt == 0:
                        orig_reg_id = cur_reg_id
                        orig_token = cur_token
                        orig_device = cur_device
                    else:
                        if orig_reg_id:
                            if cur_reg_id != orig_reg_id:
                                return False
                        elif cur_reg_id or cur_token != orig_token or cur_device != orig_device:
                            return False
                    session_key = self._live_activity_session_index_token(rec)
                    if cur_device:
                        idx_key = self._live_activity_index_key(user_id, cur_device, session_key)
                        enc_set_key = self._live_activity_encrypted_set_key(user_id, cur_device)
            except (ValueError, TypeError):
                if attempt > 0:
                    return False
            deleted = int(
                await self._redis.eval(
                    _DELETE_LIVE_ACTIVITY_IF_EQUAL_LUA,
                    5,
                    item_key,
                    idx_key,
                    "",
                    "",
                    enc_set_key,
                    raw_str,
                    activity_id,
                    "",
                    "0",
                )
                or 0
            )
            if deleted > 0:
                await self._unindex_user_live_activity(user_id=user_id, activity_id=activity_id)
                return True
        return False

    async def cas_update_live_activity_status(
        self,
        *,
        user_id: str,
        activity_id: str,
        expected_push_token: str,
        expected_version: str | None = None,
        expected_device_id: str | None = None,
        expected_session_id: str | None = None,
        expected_session_id_hash: str | None = None,
        check_session_id: bool = False,
        new_record: dict[str, Any],
        enqueue_job: dict[str, Any] | None = None,
        silent_enqueue_job: dict[str, Any] | None = None,
        dedup_key: str | None = None,
        dedup_full_key: str | None = None,
        dedup_value: dict[str, Any] | str | None = None,
        dedup_ttl_seconds: int = 0,
        client_alert_scope: tuple[str, str, str] | None = None,
        client_alert_sig: str | None = None,
        client_alert_ttl_seconds: int = 0,
        require_no_encrypted_sibling: bool = False,
        ttl_seconds: int = LIVE_ACTIVITY_DEFAULT_TTL_SECONDS,
    ) -> int:
        """Atomically update a Live Activity record, enqueue its job, write versioned dedup, and arbitrate client alert.

        Returns:
          - `-1`: Aborted because `require_no_encrypted_sibling=True` and an encrypted sibling appeared concurrently.
          - `0`: CAS conflict (record vanished or changed).
          - `1`: Committed with `enqueue_job` (claimed per-client alert right if `client_alert_sig` was provided).
          - `2`: Committed with `silent_enqueue_job` (another Live Activity/request already alerted this client).
        """
        ttl = max(60, min(ttl_seconds, 12 * 3600))
        item_key = self._live_activity_item_key(user_id, activity_id)
        raw = await self._redis.get(item_key)
        if raw is None:
            return 0
        raw_str = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        try:
            cur = json.loads(raw_str)
        except ValueError:
            return 0
        if not isinstance(cur, dict):
            return 0
        if str(cur.get("push_token") or "") != expected_push_token:
            return 0
        if expected_device_id is not None and str(cur.get("device_id") or "") != expected_device_id:
            return 0
        if expected_version is not None and str(cur.get("activity_version") or "") != expected_version:
            return 0
        if check_session_id and (
            (cur.get("session_id") or None) != (expected_session_id or None)
            or (cur.get("session_id_hash") or None) != (expected_session_id_hash or None)
        ):
            return 0

        old_dev = str(cur.get("device_id") or "")
        old_sess_key = self._live_activity_session_index_token(cur)
        old_idx_key = self._live_activity_index_key(user_id, old_dev, old_sess_key) if old_dev else ""

        new_dev = str(new_record.get("device_id") or "")
        new_sess_key = self._live_activity_session_index_token(new_record)
        new_idx_key = self._live_activity_index_key(user_id, new_dev, new_sess_key) if new_dev else ""
        enc_set_key = self._live_activity_encrypted_set_key(user_id, new_dev) if new_dev else ""
        if require_no_encrypted_sibling and new_dev:
            await self._prune_dead_encrypted_set_members(user_id=user_id, device_id=new_dev)

        queue_key = self._push_ready_key_for_job(enqueue_job) if enqueue_job is not None else ""
        job_json = json.dumps(enqueue_job) if enqueue_job is not None else ""
        silent_job_json = json.dumps(silent_enqueue_job) if silent_enqueue_job is not None else ""
        redis_dedup_key = (
            dedup_full_key
            if (dedup_full_key and dedup_ttl_seconds > 0)
            else (self._live_activity_dedup_key(dedup_key) if (dedup_key and dedup_ttl_seconds > 0) else "")
        )
        dedup_val_str = (
            json.dumps(dedup_value)
            if isinstance(dedup_value, dict)
            else (str(dedup_value) if dedup_value is not None else "1")
        )
        client_alert_key = ""
        if client_alert_scope is not None and client_alert_sig:
            scope_cid, scope_dev, scope_sess = client_alert_scope
            if scope_cid and scope_dev:
                client_alert_key = self._live_activity_client_alert_key(
                    user_id,
                    scope_cid,
                    scope_dev,
                    scope_sess or "*",
                )

        return int(
            await self._redis.eval(
                _CAS_UPDATE_LIVE_ACTIVITY_LUA,
                7,
                item_key,
                old_idx_key,
                new_idx_key,
                queue_key,
                redis_dedup_key,
                client_alert_key,
                enc_set_key,
                raw_str,
                json.dumps(new_record),
                str(ttl),
                activity_id,
                job_json,
                str(max(0, int(dedup_ttl_seconds))),
                dedup_val_str,
                client_alert_sig or "",
                silent_job_json,
                str(max(0, int(client_alert_ttl_seconds))),
                "1" if require_no_encrypted_sibling else "0",
                "1" if bool(new_record.get("encrypted")) else "0",
            )
            or 0
        )

    async def cas_update_live_activity(
        self,
        *,
        user_id: str,
        activity_id: str,
        expected_push_token: str,
        expected_version: str | None = None,
        expected_device_id: str | None = None,
        expected_session_id: str | None = None,
        expected_session_id_hash: str | None = None,
        check_session_id: bool = False,
        new_record: dict[str, Any],
        enqueue_job: dict[str, Any] | None = None,
        silent_enqueue_job: dict[str, Any] | None = None,
        dedup_key: str | None = None,
        dedup_full_key: str | None = None,
        dedup_value: dict[str, Any] | str | None = None,
        dedup_ttl_seconds: int = 0,
        client_alert_scope: tuple[str, str, str] | None = None,
        client_alert_sig: str | None = None,
        client_alert_ttl_seconds: int = 0,
        ttl_seconds: int = LIVE_ACTIVITY_DEFAULT_TTL_SECONDS,
    ) -> bool:
        """Atomically update a Live Activity record (boolean wrapper over `cas_update_live_activity_status`)."""
        return (
            await self.cas_update_live_activity_status(
                user_id=user_id,
                activity_id=activity_id,
                expected_push_token=expected_push_token,
                expected_version=expected_version,
                expected_device_id=expected_device_id,
                expected_session_id=expected_session_id,
                expected_session_id_hash=expected_session_id_hash,
                check_session_id=check_session_id,
                new_record=new_record,
                enqueue_job=enqueue_job,
                silent_enqueue_job=silent_enqueue_job,
                dedup_key=dedup_key,
                dedup_value=dedup_value,
                dedup_ttl_seconds=dedup_ttl_seconds,
                client_alert_scope=client_alert_scope,
                client_alert_sig=client_alert_sig,
                client_alert_ttl_seconds=client_alert_ttl_seconds,
                ttl_seconds=ttl_seconds,
            )
            > 0
        )

    async def delete_live_activity_if_match_status(
        self,
        *,
        user_id: str,
        activity_id: str,
        expected_push_token: str | None = None,
        expected_version: str | None = None,
        expected_device_id: str | None = None,
        expected_session_id: str | None = None,
        expected_session_id_hash: str | None = None,
        check_session_id: bool = False,
        enqueue_job: dict[str, Any] | None = None,
        clear_client_alert_scope: tuple[str, str, str] | None = None,
        require_no_encrypted_sibling: bool = False,
    ) -> int:
        """Atomically delete a Live Activity record on exact match.

        Returns `-1` if `require_no_encrypted_sibling=True` and an encrypted sibling appeared concurrently,
        `0` on mismatch/absent, or `1` when deleted and enqueued.
        """
        item_key = self._live_activity_item_key(user_id, activity_id)
        raw = await self._redis.get(item_key)
        if raw is None:
            return 0
        raw_str = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        try:
            rec = json.loads(raw_str)
        except ValueError:
            return 0
        if not isinstance(rec, dict):
            return 0
        if expected_push_token is not None and str(rec.get("push_token") or "") != expected_push_token:
            return 0
        if expected_device_id is not None and str(rec.get("device_id") or "") != expected_device_id:
            return 0
        if expected_version is not None and str(rec.get("activity_version") or "") != expected_version:
            return 0
        if check_session_id and (
            (rec.get("session_id") or None) != (expected_session_id or None)
            or (rec.get("session_id_hash") or None) != (expected_session_id_hash or None)
        ):
            return 0
        device_id = str(rec.get("device_id") or "")
        session_key = self._live_activity_session_index_token(rec)
        idx_key = self._live_activity_index_key(user_id, device_id, session_key) if device_id else ""
        enc_set_key = self._live_activity_encrypted_set_key(user_id, device_id) if device_id else ""
        if require_no_encrypted_sibling and device_id:
            await self._prune_dead_encrypted_set_members(user_id=user_id, device_id=device_id)
        queue_key = self._push_ready_key_for_job(enqueue_job) if enqueue_job is not None else ""
        job_json = json.dumps(enqueue_job) if enqueue_job is not None else ""
        client_alert_key = ""
        if clear_client_alert_scope is not None:
            scope_cid, scope_dev, scope_sess = clear_client_alert_scope
            if scope_cid and scope_dev:
                client_alert_key = self._live_activity_client_alert_key(
                    user_id,
                    scope_cid,
                    scope_dev,
                    scope_sess or "*",
                )
        deleted_status = int(
            await self._redis.eval(
                _DELETE_LIVE_ACTIVITY_IF_EQUAL_LUA,
                5,
                item_key,
                idx_key,
                queue_key,
                client_alert_key,
                enc_set_key,
                raw_str,
                activity_id,
                job_json,
                "1" if require_no_encrypted_sibling else "0",
            )
            or 0
        )
        if deleted_status > 0:
            await self._unindex_user_live_activity(user_id=user_id, activity_id=activity_id)
        return deleted_status

    async def delete_live_activity_if_match(
        self,
        *,
        user_id: str,
        activity_id: str,
        expected_push_token: str | None = None,
        expected_version: str | None = None,
        expected_device_id: str | None = None,
        expected_session_id: str | None = None,
        expected_session_id_hash: str | None = None,
        check_session_id: bool = False,
        enqueue_job: dict[str, Any] | None = None,
        clear_client_alert_scope: tuple[str, str, str] | None = None,
    ) -> bool:
        """Atomically delete a Live Activity record (and optionally enqueue its push job) only on exact match.

        `expected_version=""` strictly matches legacy records with empty/missing `activity_version`.
        """
        return (
            await self.delete_live_activity_if_match_status(
                user_id=user_id,
                activity_id=activity_id,
                expected_push_token=expected_push_token,
                expected_version=expected_version,
                expected_device_id=expected_device_id,
                expected_session_id=expected_session_id,
                expected_session_id_hash=expected_session_id_hash,
                check_session_id=check_session_id,
                enqueue_job=enqueue_job,
                clear_client_alert_scope=clear_client_alert_scope,
            )
            > 0
        )

    async def delete_live_activity_if_version(
        self,
        *,
        user_id: str,
        activity_id: str,
        expected_version: str,
    ) -> bool:
        """Atomically delete a Live Activity record only if its stored `activity_version` matches."""
        return await self.delete_live_activity_if_match(
            user_id=user_id,
            activity_id=activity_id,
            expected_version=expected_version,
        )

    async def list_live_activities(
        self,
        *,
        user_id: str,
        device_id: str,
        session_id: str | None,
    ) -> list[dict[str, Any]]:
        index_keys = [self._live_activity_index_key(user_id, device_id, "*")]
        if session_id:
            index_keys.append(self._live_activity_index_key(user_id, device_id, session_id))
            index_keys.append(
                self._live_activity_index_key(
                    user_id,
                    device_id,
                    f"h:{live_activity_session_hash(device_id, session_id)}",
                )
            )

        seen_ids: set[str] = set()
        results: list[dict[str, Any]] = []
        for idx_key in index_keys:
            members = await self._redis.smembers(idx_key)
            if not members:
                continue
            for raw_member in members:
                aid = raw_member.decode("utf-8") if isinstance(raw_member, bytes) else str(raw_member)
                if aid in seen_ids:
                    continue
                item_key = self._live_activity_item_key(user_id, aid)
                raw_item = await self._redis.get(item_key)
                if raw_item is None:
                    # Atomically prune only if the item is still absent (never delete a concurrently re-created index).
                    await self._redis.eval(_SREM_IF_ITEM_ABSENT_LUA, 2, item_key, idx_key, aid)
                    continue
                raw_str = raw_item.decode("utf-8") if isinstance(raw_item, bytes) else str(raw_item)
                try:
                    parsed = json.loads(raw_str)
                    if not isinstance(parsed, dict):
                        await self._redis.eval(_SREM_IF_ITEM_EQUAL_LUA, 2, item_key, idx_key, aid, raw_str)
                        continue
                    # Strictly verify the fetched record still belongs to this (device_id, idx_key) so an
                    # `activity_id` rebound concurrently between SMEMBERS and GET is never returned under
                    # the old session's index, and atomic CAS pruning never deletes an A->B->A rebind.
                    parsed_dev = str(parsed.get("device_id") or "")
                    parsed_sess_key = self._live_activity_session_index_token(parsed)
                    if (
                        parsed_dev != device_id
                        or self._live_activity_index_key(user_id, parsed_dev, parsed_sess_key) != idx_key
                    ):
                        await self._redis.eval(_SREM_IF_ITEM_EQUAL_LUA, 2, item_key, idx_key, aid, raw_str)
                        continue
                    seen_ids.add(aid)
                    results.append(parsed)
                except ValueError:
                    await self._redis.eval(_SREM_IF_ITEM_EQUAL_LUA, 2, item_key, idx_key, aid, raw_str)
        return results

    # ------------------------------------------------------------------
    # Multi-instance assistant cross-device Pub/Sub & distributed locks
    # ------------------------------------------------------------------

    @staticmethod
    def _assistant_channel(user_id: str) -> str:
        return f"{WATCH_CHANNEL_PREFIX}{user_id}:assistant"

    async def publish_assistant_event(self, user_id: str, event: AssistantStreamEvent) -> None:
        await self._redis.publish(
            self._assistant_channel(user_id),
            json.dumps(event.model_dump(), ensure_ascii=False),
        )

    @asynccontextmanager
    async def open_assistant_events(
        self,
        user_id: str,
        *,
        max_per_user: int | None = None,
    ) -> AsyncIterator[AssistantEventSubscription]:
        channel = self._assistant_channel(user_id)
        limit = max_per_user if max_per_user is not None else self._max_assistant_sse_per_user
        hub_sub = await self._pubsub_hub.subscribe(channel, max_per_channel=limit)
        sub = AssistantEventSubscription(hub_sub)
        try:
            yield sub
        finally:
            await sub.close()

    async def subscribe_assistant_events(self, user_id: str) -> AsyncIterator[AssistantStreamEvent]:
        async with self.open_assistant_events(user_id) as sub:
            while not sub.closed:
                event = await sub.next_event(timeout=1.0)
                if event is not None:
                    yield event

    # ------------------------------------------------------------------
    # Cloud Drive unified transfer ledger & real-time Pub/Sub
    # ------------------------------------------------------------------

    @staticmethod
    def _drive_transfers_key(user_id: str) -> str:
        return f"{DRIVE_TRANSFERS_PREFIX}{user_id}"

    @staticmethod
    def _drive_transfers_channel(user_id: str) -> str:
        return f"{WATCH_CHANNEL_PREFIX}{user_id}:drive_transfers"

    async def publish_drive_transfer_event(self, user_id: str, event: DriveTransferStreamEvent) -> None:
        await self._redis.publish(
            self._drive_transfers_channel(user_id),
            json.dumps(event.model_dump(), ensure_ascii=False),
        )

    @asynccontextmanager
    async def open_drive_transfer_events(
        self,
        user_id: str,
        *,
        max_per_user: int | None = None,
    ) -> AsyncIterator[DriveTransferEventSubscription]:
        channel = self._drive_transfers_channel(user_id)
        limit = max_per_user if max_per_user is not None else self._max_assistant_sse_per_user
        hub_sub = await self._pubsub_hub.subscribe(channel, max_per_channel=limit)
        sub = DriveTransferEventSubscription(hub_sub)
        try:
            yield sub
        finally:
            await sub.close()

    async def get_drive_transfer(self, user_id: str, file_id: str) -> dict[str, Any] | None:
        raw = await self._redis.hget(self._drive_transfers_key(user_id), file_id)
        if raw is None:
            return None
        try:
            text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
            parsed = json.loads(text)
            return parsed if isinstance(parsed, dict) else None
        except (ValueError, TypeError):
            return None

    async def upsert_drive_transfer(
        self,
        user_id: str,
        record: dict[str, Any],
        *,
        max_entries: int = 100,
        ttl_seconds: int = 86_400,
    ) -> None:
        key = self._drive_transfers_key(user_id)
        file_id = str(record["file_id"])
        await self._redis.hset(key, file_id, json.dumps(record, ensure_ascii=False))
        await self._redis.expire(key, max(60, int(ttl_seconds)))

        # Keep the per-user ledger bounded without ever evicting active uploads unless over hard cap.
        count = int(await self._redis.hlen(key))
        if count > max_entries:
            raw_map = await self._redis.hgetall(key)
            finished: list[tuple[int, str]] = []
            for k, v in raw_map.items():
                fid = k.decode("utf-8") if isinstance(k, bytes) else str(k)
                try:
                    item = json.loads(v.decode("utf-8") if isinstance(v, bytes) else str(v))
                except (ValueError, TypeError):
                    finished.append((0, fid))
                    continue
                if item.get("status") not in DRIVE_TRANSFERS_ACTIVE_STATUSES:
                    finished.append((int(item.get("updated_at_ms") or 0), fid))
            finished.sort(key=lambda pair: pair[0])
            overflow = count - max_entries
            to_drop = [fid for _, fid in finished[:overflow]]
            if to_drop:
                await self._redis.hdel(key, *to_drop)

        await self.publish_drive_transfer_event(
            user_id,
            DriveTransferStreamEvent(event="upsert", payload=record),
        )

    async def list_drive_transfers(
        self,
        user_id: str,
        *,
        now_ms: int | None = None,
        finished_ttl_ms: int = 86_400_000,
        stale_active_ttl_ms: int = 3_600_000,
    ) -> list[dict[str, Any]]:
        key = self._drive_transfers_key(user_id)
        raw_map = await self._redis.hgetall(key)
        if not raw_map:
            return []
        current_ms = int(time.time() * 1000) if now_ms is None else now_ms
        expired_ids: list[str] = []
        active: list[dict[str, Any]] = []
        finished: list[dict[str, Any]] = []

        for k, v in raw_map.items():
            fid = k.decode("utf-8") if isinstance(k, bytes) else str(k)
            try:
                item = json.loads(v.decode("utf-8") if isinstance(v, bytes) else str(v))
            except (ValueError, TypeError):
                expired_ids.append(fid)
                continue
            if not isinstance(item, dict):
                expired_ids.append(fid)
                continue
            status = item.get("status")
            updated_at_ms = int(item.get("updated_at_ms") or item.get("created_at_ms") or 0)
            if status in DRIVE_TRANSFERS_ACTIVE_STATUSES:
                if current_ms - updated_at_ms > stale_active_ttl_ms:
                    expired_ids.append(fid)
                    continue
                active.append(item)
            else:
                if current_ms - updated_at_ms > finished_ttl_ms:
                    expired_ids.append(fid)
                    continue
                finished.append(item)

        if expired_ids:
            await self._redis.hdel(key, *expired_ids)

        active.sort(key=lambda r: int(r.get("created_at_ms") or 0), reverse=True)
        finished.sort(key=lambda r: int(r.get("updated_at_ms") or 0), reverse=True)
        return active + finished

    async def delete_drive_transfer(self, user_id: str, file_id: str) -> bool:
        key = self._drive_transfers_key(user_id)
        removed = int(await self._redis.hdel(key, file_id)) > 0
        if removed:
            await self.publish_drive_transfer_event(
                user_id,
                DriveTransferStreamEvent(event="remove", payload={"file_id": file_id}),
            )
        return removed

    async def clear_finished_drive_transfers(self, user_id: str) -> list[str]:
        key = self._drive_transfers_key(user_id)
        raw_map = await self._redis.hgetall(key)
        if not raw_map:
            return []
        to_remove: list[str] = []
        for k, v in raw_map.items():
            fid = k.decode("utf-8") if isinstance(k, bytes) else str(k)
            try:
                item = json.loads(v.decode("utf-8") if isinstance(v, bytes) else str(v))
                if isinstance(item, dict) and item.get("status") in DRIVE_TRANSFERS_ACTIVE_STATUSES:
                    continue
            except (ValueError, TypeError):
                pass
            to_remove.append(fid)
        if to_remove:
            await self._redis.hdel(key, *to_remove)
            await self.publish_drive_transfer_event(
                user_id,
                DriveTransferStreamEvent(event="cleared", payload={"removed_ids": to_remove}),
            )
        return to_remove

    async def acquire_lock(self, name: str, *, ttl_seconds: int = 30) -> str | None:
        token = secrets.token_urlsafe(16)
        acquired = await self._redis.set(
            f"{LOCK_PREFIX}{name}",
            token,
            nx=True,
            ex=max(1, ttl_seconds),
        )
        return token if acquired else None

    async def release_lock(self, name: str, token: str) -> None:
        await self._redis.eval(_RELEASE_LOCK_LUA, 1, f"{LOCK_PREFIX}{name}", token)

    async def extend_lock(self, name: str, token: str, *, ttl_seconds: int = 30) -> bool:
        extended = await self._redis.eval(
            _EXTEND_LOCK_LUA,
            1,
            f"{LOCK_PREFIX}{name}",
            token,
            str(max(1, ttl_seconds)),
        )
        return bool(int(extended or 0))

    async def get_tokens_access_cache(self, user_id: str) -> str | None:
        raw = await self._redis.get(f"{TOKENS_ACCESS_CACHE_PREFIX}{user_id}")
        if raw is None:
            return None
        return raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)

    async def set_tokens_access_cache(
        self,
        user_id: str,
        encrypted_access_token: str,
        *,
        ttl_seconds: int = 3000,
    ) -> None:
        await self._redis.set(
            f"{TOKENS_ACCESS_CACHE_PREFIX}{user_id}",
            encrypted_access_token,
            ex=max(30, int(ttl_seconds)),
        )

    async def delete_tokens_access_cache(self, user_id: str) -> None:
        await self._redis.delete(f"{TOKENS_ACCESS_CACHE_PREFIX}{user_id}")

    # ------------------------------------------------------------------
    # MCP write-tool idempotency cache (TTL-backed, metadata-only)
    # ------------------------------------------------------------------

    async def get_mcp_idempotency_result(self, scope_key: str) -> dict[str, Any] | None:
        raw = await self._redis.get(f"{MCP_IDEMPOTENCY_PREFIX}{scope_key}")
        if raw is None:
            return None
        try:
            text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
            parsed = json.loads(text)
            return parsed if isinstance(parsed, dict) else None
        except (ValueError, TypeError):
            return None

    async def set_mcp_idempotency_result(
        self,
        scope_key: str,
        payload: dict[str, Any],
        *,
        ttl_seconds: int = MCP_IDEMPOTENCY_DEFAULT_TTL_SECONDS,
    ) -> None:
        await self._redis.set(
            f"{MCP_IDEMPOTENCY_PREFIX}{scope_key}",
            json.dumps(payload, ensure_ascii=False),
            ex=max(30, int(ttl_seconds)),
        )

    # ------------------------------------------------------------------
    # Admin analytics snapshot cache, prewarm heartbeat & recent timezones
    # ------------------------------------------------------------------

    async def get_analytics_cache(self, cache_key: str) -> dict[str, Any] | None:
        raw = await self._redis.get(f"{ANALYTICS_CACHE_PREFIX}{cache_key}")
        if raw is None:
            return None
        try:
            text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
            parsed = json.loads(text)
            return parsed if isinstance(parsed, dict) else None
        except (ValueError, TypeError):
            return None

    async def set_analytics_cache(
        self,
        cache_key: str,
        payload: dict[str, Any],
        *,
        ttl_seconds: int,
    ) -> None:
        await self._redis.set(
            f"{ANALYTICS_CACHE_PREFIX}{cache_key}",
            json.dumps(payload, ensure_ascii=False),
            ex=max(5, int(ttl_seconds)),
        )

    async def delete_analytics_cache(self, *cache_keys: str) -> None:
        if not cache_keys:
            return
        await self._redis.delete(*(f"{ANALYTICS_CACHE_PREFIX}{k}" for k in cache_keys))

    async def record_analytics_timezone(self, tz_name: str, *, max_entries: int = 6) -> None:
        cleaned = tz_name.strip()
        if not cleaned:
            return
        pipe = self._redis.pipeline()
        pipe.zadd(ANALYTICS_RECENT_TZ_KEY, {cleaned: time.time()})
        pipe.zremrangebyrank(ANALYTICS_RECENT_TZ_KEY, 0, -(max_entries + 1))
        pipe.expire(ANALYTICS_RECENT_TZ_KEY, 7 * 86_400)
        await pipe.execute()

    async def get_recent_analytics_timezones(self) -> list[str]:
        raw_items = await self._redis.zrevrange(ANALYTICS_RECENT_TZ_KEY, 0, -1)
        return [item.decode("utf-8") if isinstance(item, bytes) else str(item) for item in (raw_items or [])]

    async def set_analytics_last_prewarm(self, iso_ts: str) -> None:
        await self._redis.set(ANALYTICS_LAST_PREWARM_KEY, iso_ts, ex=86_400)

    async def get_analytics_last_prewarm(self) -> str | None:
        raw = await self._redis.get(ANALYTICS_LAST_PREWARM_KEY)
        if raw is None:
            return None
        return raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)


def _decode_presence(raw: Any) -> PresenceSnapshot | None:
    try:
        text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        data = json.loads(text)
    except (ValueError, TypeError):
        return None
    summary_raw = data.get("summary")
    mode_hint = str(data.get("mode_hint") or "normal")
    summary = (
        NormalDeviceSummary.model_validate(summary_raw)
        if mode_hint == "normal" and isinstance(summary_raw, dict)
        else None
    )
    return PresenceSnapshot(
        device_id=str(data["device_id"]),
        mode_hint=mode_hint,
        platform=str(data["platform"]),
        connector_version=str(data["connector_version"]),
        orches_cli_installed=data.get("orches_cli_installed"),
        last_seen_at=str(data["last_seen_at"]),
        router_ids=tuple(str(r) for r in (data.get("router_ids") or [])),
        summary=summary,
        e2e_public_key_hint=data.get("e2e_public_key_hint") if mode_hint == "encrypted" else None,
        stream_id=str(data["stream_id"]) if data.get("stream_id") else None,
    )


def _decode_digest(raw: Any) -> NormalDeviceDigestCache | None:
    try:
        text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        data = json.loads(text)
        return NormalDeviceDigestCache(
            device_id=str(data["device_id"]),
            payload=SessionListPayload.model_validate(data["payload"]),
            updated_at_unix=float(data.get("updated_at_unix") or 0.0),
        )
    except (ValueError, TypeError, KeyError):
        return None


def _encode_device_flow(record: DeviceFlowRecord) -> dict[str, Any]:
    return {
        "device_code": record.device_code,
        "user_code": record.user_code,
        "access_level": record.access_level,
        "client_label": record.client_label,
        "platform": record.platform,
        "status": record.status,
        "expires_at_unix": record.expires_at_unix,
        "expires_at_iso": record.expires_at_iso,
        "interval": record.interval,
        "last_poll_at_unix": record.last_poll_at_unix,
        "user_id": record.user_id,
        "entitlements": record.entitlements,
        "email": record.email,
        "display_name": record.display_name,
        "role": record.role,
        "plan": record.plan,
    }


def _decode_device_flow(raw: Any) -> DeviceFlowRecord | None:
    try:
        text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        data = json.loads(text)
        lvl = data.get("access_level")
        access_level: AccessLevel = "full" if lvl == "full" else "device"
        return DeviceFlowRecord(
            device_code=str(data["device_code"]),
            user_code=str(data["user_code"]),
            access_level=access_level,
            client_label=str(data["client_label"]) if data.get("client_label") else None,
            platform=str(data["platform"]) if data.get("platform") else None,
            status=str(data.get("status") or "pending"),
            expires_at_unix=int(data["expires_at_unix"]),
            expires_at_iso=str(data["expires_at_iso"]),
            interval=int(data.get("interval") or 1),
            last_poll_at_unix=float(data.get("last_poll_at_unix") or 0.0),
            user_id=str(data["user_id"]) if data.get("user_id") else None,
            entitlements=data.get("entitlements") if isinstance(data.get("entitlements"), dict) else None,
            email=str(data["email"]) if data.get("email") else None,
            display_name=str(data["display_name"]) if data.get("display_name") else None,
            role=str(data["role"]) if data.get("role") else None,
            plan=str(data["plan"]) if data.get("plan") else None,
        )
    except (ValueError, TypeError, KeyError):
        return None


def _encode_mobile_login(record: MobileLoginRecord) -> dict[str, Any]:
    return {
        "token_hash": record.token_hash,
        "user_id": record.user_id,
        "user_email": record.user_email,
        "display_name": record.display_name,
        "status": record.status,
        "expires_at_unix": record.expires_at_unix,
        "expires_at_iso": record.expires_at_iso,
        "device_name": record.device_name,
        "client_id": record.client_id,
        "client_platform": record.client_platform,
        "request_secret_hash": record.request_secret_hash,
        "requested_at_iso": record.requested_at_iso,
        "approved_at_iso": record.approved_at_iso,
    }


def _decode_mobile_login(raw: Any) -> MobileLoginRecord | None:
    try:
        text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        data = json.loads(text)
        raw_plat = data.get("client_platform")
        platform: ClientPlatform | None = (
            raw_plat if raw_plat in ("ios", "android", "desktop", "web") else None
        )
        return MobileLoginRecord(
            token_hash=str(data["token_hash"]),
            user_id=str(data["user_id"]),
            user_email=str(data["user_email"]) if data.get("user_email") else None,
            display_name=str(data.get("display_name") or ""),
            status=str(data.get("status") or "pending_scan"),
            expires_at_unix=int(data["expires_at_unix"]),
            expires_at_iso=str(data["expires_at_iso"]),
            device_name=str(data["device_name"]) if data.get("device_name") else None,
            client_id=str(data["client_id"]) if data.get("client_id") else None,
            client_platform=platform,
            request_secret_hash=(
                str(data["request_secret_hash"]) if data.get("request_secret_hash") else None
            ),
            requested_at_iso=str(data["requested_at_iso"]) if data.get("requested_at_iso") else None,
            approved_at_iso=str(data["approved_at_iso"]) if data.get("approved_at_iso") else None,
        )
    except (ValueError, TypeError, KeyError):
        return None


def _parse_mobile_login_lua_result(res: Any) -> tuple[str, MobileLoginRecord | None, str]:
    if not isinstance(res, (list, tuple)) or len(res) < 2:
        return "not_found", None, ""
    raw_code, raw_payload = res[0], res[1]
    code = raw_code.decode("utf-8") if isinstance(raw_code, bytes) else str(raw_code)
    payload_str = raw_payload.decode("utf-8") if isinstance(raw_payload, bytes) else str(raw_payload)
    if code == "ok":
        decoded = _decode_mobile_login(payload_str)
        return ("ok", decoded, "") if decoded is not None else ("not_found", None, "")
    return code, None, payload_str
