"""Scheduled background prewarming worker for Admin Analytics.

Periodically populates Redis snapshots and persistent daily rollups
(``analytics_daily_rollups``) under a distributed Redis lease lock so
multi-replica deployments never stampede the database.
"""

from __future__ import annotations

import asyncio
import time

from loguru import logger

from aa_control.core.config import AnalyticsConfig
from aa_control.infra.redis_store import RedisControlStore
from aa_control.services.admin_service import AdminService


class AnalyticsPrewarmWorker:
    """Leader-elected periodic prewarmer for ``/admin/analytics/live`` and ``/admin/analytics/trends``."""

    def __init__(
        self,
        *,
        admin_service: AdminService,
        redis_store: RedisControlStore,
        config: AnalyticsConfig,
        drive_enabled: bool,
        initial_delay_seconds: float = 2.0,
    ) -> None:
        self._admin = admin_service
        self._redis = redis_store
        self._config = config
        self._drive_enabled = drive_enabled
        self._initial_delay = max(0.0, initial_delay_seconds)

    async def prewarm_live_once(self) -> bool:
        """Attempt one distributed-lock-guarded live snapshot prewarm; returns True if executed."""
        lease_ttl = max(15, int(self._config.live_prewarm_interval_seconds) - 2)
        try:
            token = await self._redis.acquire_lock("analytics:prewarm:live", ttl_seconds=lease_ttl)
        except Exception as exc:  # noqa: BLE001
            logger.warning("analytics live prewarm lock acquire failed: {}", exc)
            return False
        if token is None:
            return False
        try:
            await self._admin.prewarm_live(drive_enabled=self._drive_enabled)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning("analytics live prewarm failed: {}", exc)
            return False
        finally:
            try:
                await self._redis.release_lock("analytics:prewarm:live", token)
            except Exception:  # noqa: BLE001
                pass

    async def prewarm_trends_once(self) -> int:
        """Attempt one distributed-lock-guarded trends + rollup prewarm; returns count of warmed slices."""
        lease_ttl = max(60, int(self._config.trends_prewarm_interval_seconds) - 5)
        try:
            token = await self._redis.acquire_lock("analytics:prewarm:trends", ttl_seconds=lease_ttl)
        except Exception as exc:  # noqa: BLE001
            logger.warning("analytics trends prewarm lock acquire failed: {}", exc)
            return 0
        if token is None:
            return 0
        try:
            return await self._admin.prewarm_trends()
        except Exception as exc:  # noqa: BLE001
            logger.warning("analytics trends prewarm failed: {}", exc)
            return 0
        finally:
            try:
                await self._redis.release_lock("analytics:prewarm:trends", token)
            except Exception:  # noqa: BLE001
                pass

    async def run_forever(self) -> None:
        if self._initial_delay > 0:
            await asyncio.sleep(self._initial_delay)

        next_live_at = 0.0
        next_trends_at = 0.0
        while True:
            try:
                now_mono = time.monotonic()
                if now_mono >= next_live_at:
                    ran = await self.prewarm_live_once()
                    if ran:
                        logger.debug("analytics live snapshot prewarmed")
                    next_live_at = time.monotonic() + self._config.live_prewarm_interval_seconds

                now_mono = time.monotonic()
                if now_mono >= next_trends_at:
                    warmed = await self.prewarm_trends_once()
                    if warmed > 0:
                        logger.info("analytics trends prewarmed slices={}", warmed)
                    next_trends_at = time.monotonic() + self._config.trends_prewarm_interval_seconds
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("analytics prewarm loop unexpected error: {}", exc)
                next_live_at = max(next_live_at, time.monotonic() + 10.0)
                next_trends_at = max(next_trends_at, time.monotonic() + 10.0)

            wake_in = max(1.0, min(next_live_at, next_trends_at) - time.monotonic())
            await asyncio.sleep(wake_in)
