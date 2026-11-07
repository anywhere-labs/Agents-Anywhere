"""Anonymous-endpoint abuse limits.

Three endpoints accept unauthenticated traffic and have no cheaper guard:
``/auth/login`` (credential guessing amplified by PBKDF2 CPU cost),
``/auth/password-salt`` (account enumeration), and ``/pairing/start``
(row flooding). Limits are enforced with fixed-window counters in Redis
when coordination is available, and in-process otherwise (single-worker
deployments, tests).

Failure semantics: if Redis errors, counting degrades to the in-process
window; if even that is impossible the request is allowed — availability
of login beats rate-limit purity, and the operator's reverse proxy is the
real outer boundary.
"""

from __future__ import annotations

import time
from collections import defaultdict, deque

from agent_server.infra.redis_coordinator import RedisCoordinator

LOGIN_LIMIT = 30
LOGIN_WINDOW_SECONDS = 300
SALT_LIMIT = 30
SALT_WINDOW_SECONDS = 300
PAIRING_LIMIT = 10
PAIRING_WINDOW_SECONDS = 3600


class _LocalWindows:
    MAX_KEYS = 100_000

    def __init__(self) -> None:
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def count(self, key: str, window: float) -> int:
        now = time.monotonic()
        if len(self._hits) > self.MAX_KEYS:
            # Evict stale keys only: a blanket clear() would reset every
            # client's window and hand an attacker a rate-limit reset DoS.
            stale = [
                k for k, hits in self._hits.items()
                if not hits or now - hits[0] >= window
            ]
            for k in stale:
                del self._hits[k]
            if len(self._hits) > self.MAX_KEYS:
                # Sustained unique-key flood: drop the oldest half instead of
                # resetting live windows wholesale.
                ordered = sorted(self._hits.items(), key=lambda item: item[1][0] if item[1] else 0)
                for k, _ in ordered[: len(ordered) // 2]:
                    del self._hits[k]
        hits = self._hits[key]
        while hits and now - hits[0] >= window:
            hits.popleft()
        hits.append(now)
        return len(hits)


class RateLimitService:
    def __init__(self, coordinator: RedisCoordinator | None) -> None:
        self._coordinator = coordinator
        self._local = _LocalWindows()

    async def hit(self, scope: str, identity: str, *, limit: int, window_seconds: int) -> bool:
        """Record one attempt; return True when the caller stays under the limit."""
        key = f"rate:{scope}:{identity}"
        if self._coordinator is not None and self._coordinator.distributed:
            try:
                window = max(1, window_seconds)
                count = await self._coordinator.client.incr(key)
                if count == 1:
                    await self._coordinator.client.expire(key, window)
                return int(count) <= limit
            except Exception:  # noqa: BLE001 - degrade to local counting
                pass
        return self._local.count(f"{scope}:{identity}", window_seconds) <= limit


def client_identity(
    request_host: str | None,
    x_forwarded_for: str | None,
    *,
    trusted_proxy: bool = False,
) -> str:
    """Best-effort client identity for rate limiting.

    The peer address is the default: ``X-Forwarded-For`` is attacker-controlled
    on any direct exposure, so trusting it by default let a caller rotate a
    fresh identity per request and bypass the limit entirely. XFF is honored
    only when the deployment declares a reverse proxy via
    ``AGENT_SERVER_TRUSTED_PROXY=1`` — behind one, the peer address is the
    proxy itself and the header carries the real client.
    """
    if trusted_proxy and x_forwarded_for:
        first = x_forwarded_for.split(",")[0].strip()
        if first:
            return first
    return request_host or "unknown"


def identity_from_request(request) -> str:
    """Read the rate-limit identity from a Starlette/FastAPI request."""
    import os

    trusted = os.environ.get("AGENT_SERVER_TRUSTED_PROXY", "").strip().lower() in {"1", "true", "yes"}
    return client_identity(
        request.client.host if request.client else None,
        request.headers.get("x-forwarded-for"),
        trusted_proxy=trusted,
    )
