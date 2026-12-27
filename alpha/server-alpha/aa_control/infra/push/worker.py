from __future__ import annotations

import asyncio
import secrets
import time
from collections.abc import Callable
from typing import Any

from loguru import logger

from aa_control.core.push import sanitize_encrypted_push_job
from aa_control.infra.push.base import (
    PushDeliveryEnvelope,
    PushPermanentError,
    PushProvider,
    PushRetryableError,
    PushTokenInvalidError,
    PushTokenStore,
)
from aa_control.infra.redis_store import RedisControlStore

MAX_RETRY_AFTER_SECONDS = 3600.0


class PushRetryWorker:
    """Drains Redis push queue and retries failed deliveries with exponential backoff.

    Outcome handling:
    - success: done;
    - :class:`PushTokenInvalidError`: the client's push token is removed, no retry;
    - :class:`PushPermanentError`: moved to the dead-letter queue, no retry;
    - :class:`PushRetryableError` or any other exception: retried with exponential
      backoff (honouring ``Retry-After`` when given) until ``max_attempts``.
    """

    def __init__(
        self,
        redis_store: RedisControlStore,
        provider: PushProvider,
        *,
        token_store: PushTokenStore | None = None,
        max_attempts: int = 5,
        base_backoff_seconds: float = 5.0,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._redis = redis_store
        self._provider = provider
        self._token_store = token_store
        self._max_attempts = max_attempts
        self._base_backoff = base_backoff_seconds
        self._clock = clock

    async def process_once(
        self,
        *,
        now_unix: float | None = None,
        promote_due: bool = True,
        promote_v1: bool = True,
        promote_v2: bool = True,
        pop_timeout: float = 0.0,
    ) -> bool:
        """Promote due retries (optional) and process a single ready job. Returns True if a job was processed."""
        promote_now = now_unix if now_unix is not None else self._clock()
        if promote_due:
            if promote_v1 and promote_v2:
                await self._redis.promote_due_push_retries(now_unix=promote_now)
            elif promote_v1 or promote_v2:
                await self._redis.promote_due_push_retries(
                    now_unix=promote_now,
                    include_v1=promote_v1,
                    include_v2=promote_v2,
                )
        job = await self._redis.pop_push_job(timeout=pop_timeout)
        if job is None:
            return False
        await self._deliver_job(job, fixed_now_unix=now_unix)
        return True

    async def _deliver_job(self, job: dict[str, Any], *, fixed_now_unix: float | None) -> None:
        job = sanitize_encrypted_push_job(job)

        # Recovery path for a Step 2 delayed `end` whose `ZADD` previously failed after Step 1 succeeded.
        if bool(job.get("schedule_end_only")) and isinstance(job.get("end_job"), dict):
            end_job = sanitize_encrypted_push_job(job["end_job"])
            deliver_at = float(job.get("deliver_at_unix") or (fixed_now_unix if fixed_now_unix is not None else self._clock()))
            try:
                await self._redis.schedule_push_retry_once(
                    end_job,
                    deliver_at_unix=deliver_at,
                    dedup_id=str(end_job.get("job_id") or ""),
                )
            except asyncio.CancelledError:
                await asyncio.shield(self._requeue_interrupted_job(job))
                raise
            except Exception:  # noqa: BLE001
                await self._requeue_interrupted_job(job)
                raise
            return

        # Recovery path for a retryable (e.g. 429) `ZADD` that failed or lost its response:
        # idempotently re-applies the delayed ZSET entry without bypassing `Retry-After` or duplicating delivery.
        if bool(job.get("schedule_retry_only")) and isinstance(job.get("retry_job"), dict):
            retry_job = sanitize_encrypted_push_job(job["retry_job"])
            deliver_at = float(job.get("deliver_at_unix") or (fixed_now_unix if fixed_now_unix is not None else self._clock()))
            retry_dedup_id = str(
                job.get("retry_dedup_id")
                or f"{retry_job.get('job_id') or ''}:attempt:{int(retry_job.get('attempt', 0))}"
            )
            try:
                await self._redis.schedule_push_retry_once(
                    retry_job,
                    deliver_at_unix=deliver_at,
                    dedup_id=retry_dedup_id,
                )
            except asyncio.CancelledError:
                await asyncio.shield(self._requeue_interrupted_job(job))
                raise
            except Exception:  # noqa: BLE001
                await self._requeue_interrupted_job(job)
                raise
            return

        # Recovery path for a fallback alert whose previous enqueue was interrupted or hit a Redis error.
        if bool(job.get("fallback_only")):
            now = fixed_now_unix if fixed_now_unix is not None else self._clock()
            try:
                await self._enqueue_fallback_alert_once(job, now_unix=now)
            except asyncio.CancelledError:
                await asyncio.shield(self._requeue_interrupted_job(job))
                raise
            return

        attempt = int(job.get("attempt", 0)) + 1
        la = job.get("live_activity") if isinstance(job.get("live_activity"), dict) else None
        raw_user_id = job.get("user_id")
        envelope_user_id = raw_user_id.strip() if isinstance(raw_user_id, str) and raw_user_id.strip() else None
        raw_token_ver = job.get("push_token_version")
        envelope_token_ver = (
            raw_token_ver.strip() if isinstance(raw_token_ver, str) and raw_token_ver.strip() else None
        )
        raw_room_id = job.get("room_id")
        envelope_room_id = raw_room_id.strip() if isinstance(raw_room_id, str) and raw_room_id.strip() else None
        raw_deep_link = job.get("deep_link")
        envelope_deep_link = raw_deep_link.strip() if isinstance(raw_deep_link, str) and raw_deep_link.strip() else None
        envelope = PushDeliveryEnvelope(
            job_id=str(job["job_id"]),
            client_id=str(job["client_id"]),
            platform=str(job["platform"]),
            push_token=str(job["push_token"]),
            device_id=str(job.get("device_id") or ""),
            event_type=str(job["event_type"]),
            encrypted_device=bool(job["encrypted_device"]),
            title=str(job["title"]),
            body=job.get("body"),
            session_id=job.get("session_id"),
            attempt=attempt,
            live_activity=la,
            agent_id=job.get("agent_id"),
            device_color=job.get("device_color"),
            event_id=job.get("event_id"),
            interaction_id=job.get("interaction_id"),
            interaction_role=job.get("interaction_role"),
            blocking=job.get("blocking"),
            silent=job.get("silent"),
            apns_environment=job.get("apns_environment"),
            todo_done=job.get("todo_done"),
            todo_total=job.get("todo_total"),
            detail=job.get("detail"),
            user_id=envelope_user_id,
            push_token_version=envelope_token_ver,
            room_id=envelope_room_id,
            deep_link=envelope_deep_link,
        )

        # Wrap the entire pre-send check + delivery in cancellation recovery so shutdown never drops a popped job.
        expected_version = ""
        la_user_id = ""
        la_activity_id = ""
        try:
            if envelope.platform == "ios_live_activity" and la is not None and bool(la.get("push_to_start")):
                pts_user_id = str(la.get("user_id") or job.get("user_id") or "").strip()
                has_pts_reg_id = "registration_id" in la and isinstance(la.get("registration_id"), str)
                if not pts_user_id or not envelope.client_id or not has_pts_reg_id:
                    logger.info(
                        "dropping unverifiable push-to-start job={} client={} reason=missing_pts_metadata",
                        envelope.job_id,
                        envelope.client_id,
                    )
                    return
                expected_pts_reg_id = str(la.get("registration_id") or "")
                current_pts = await self._redis.get_live_activity_start_token(
                    user_id=pts_user_id,
                    client_id=envelope.client_id,
                )
                if (
                    current_pts is None
                    or not bool(current_pts.get("enabled", True))
                    or str(current_pts.get("push_to_start_token") or "") != envelope.push_token
                    or str(current_pts.get("registration_id") or "") != expected_pts_reg_id
                ):
                    reason = (
                        "pts_unregistered"
                        if current_pts is None
                        else (
                            "pts_disabled"
                            if not bool(current_pts.get("enabled", True))
                            else (
                                "pts_token_mismatch"
                                if str(current_pts.get("push_to_start_token") or "") != envelope.push_token
                                else "pts_version_mismatch"
                            )
                        )
                    )
                    logger.info(
                        "dropping stale push-to-start job={} client={} reason={}",
                        envelope.job_id,
                        envelope.client_id,
                        reason,
                    )
                    return
                verify_owner = getattr(self._token_store, "verify_client_push_owner", None)
                if verify_owner is not None:
                    owner_ok, owner_reason = await verify_owner(
                        client_id=envelope.client_id,
                        user_id=pts_user_id,
                    )
                    if not owner_ok:
                        logger.info(
                            "dropping stale push-to-start job={} client={} reason={}",
                            envelope.job_id,
                            envelope.client_id,
                            owner_reason,
                        )
                        return
            elif envelope.platform == "ios_live_activity" and la is not None and not bool(la.get("push_to_start")):
                raw_expected = la.get("expected_activity_version")
                expected_version = raw_expected if isinstance(raw_expected, str) else ""
                la_user_id = str(la.get("user_id") or "")
                la_activity_id = str(la.get("activity_id") or "")
                require_absent = bool(la.get("require_absent"))

                if require_absent and la_user_id and la_activity_id:
                    current = await self._redis.get_live_activity(
                        user_id=la_user_id,
                        activity_id=la_activity_id,
                    )
                    if current is not None:
                        logger.debug(
                            "skipping stale interrupted live activity job={} activity={}",
                            envelope.job_id,
                            la_activity_id,
                        )
                        return
                elif expected_version and la_user_id and la_activity_id:
                    current = await self._redis.get_live_activity(
                        user_id=la_user_id,
                        activity_id=la_activity_id,
                    )
                    if (
                        current is None
                        or str(current.get("activity_version") or "") != expected_version
                        or str(current.get("push_token") or "") != envelope.push_token
                    ):
                        logger.debug(
                            "skipping stale live activity job={} activity={} expected_version={}",
                            envelope.job_id,
                            la_activity_id,
                            expected_version,
                        )
                        # If an alert-bearing job (`approval` / `question` / Step 1 `activity`/`error`) was superseded
                        # before delivery (e.g. token refresh or interleaved progress), trigger the suppressed
                        # normal alert fallback once so the user never misses the notification.
                        if (
                            envelope.event_type in ("approval", "question", "activity", "error")
                            and la.get("apns_event_override") != "end"
                        ):
                            now = fixed_now_unix if fixed_now_unix is not None else self._clock()
                            await self._enqueue_fallback_alert_once(job, now_unix=now)
                        return
            elif envelope.platform != "ios_live_activity":
                verify_reg = getattr(self._token_store, "verify_client_push_registration", None)
                if verify_reg is not None:
                    has_reg_version = "push_token_version" in job and isinstance(job.get("push_token_version"), str)
                    if not envelope_user_id or not has_reg_version:
                        logger.info(
                            "dropping unverifiable legacy push job={} platform={} client={} reason=missing_registration_metadata",
                            envelope.job_id,
                            envelope.platform,
                            envelope.client_id,
                        )
                        return
                    reg_ok, reg_reason = await verify_reg(
                        client_id=envelope.client_id,
                        push_token=envelope.push_token,
                        user_id=envelope_user_id,
                        push_token_version=str(job.get("push_token_version") or ""),
                        check_version=True,
                    )
                    if not reg_ok:
                        logger.info(
                            "dropping stale push job={} platform={} client={} reason={}",
                            envelope.job_id,
                            envelope.platform,
                            envelope.client_id,
                            reg_reason,
                        )
                        return

            await self._provider.send(envelope)
        except asyncio.CancelledError:
            # Best-effort recovery so graceful shutdown does not drop an in-flight popped job.
            await asyncio.shield(self._requeue_interrupted_job(job))
            raise
        except PushTokenInvalidError as exc:
            # Never let a dead-token cleanup cancellation or transient Redis error drop the fallback alert!
            try:
                await self._remove_dead_token(envelope, exc)
            except asyncio.CancelledError:
                job["fallback_only"] = True
                if isinstance(job.get("fallback_alert_job"), dict):
                    await asyncio.shield(self._requeue_interrupted_job(job))
                raise
            except Exception as cleanup_exc:  # noqa: BLE001
                logger.warning(
                    "dead push token cleanup failed; proceeding with fallback job={} err={}",
                    envelope.job_id,
                    cleanup_exc,
                )
            now = fixed_now_unix if fixed_now_unix is not None else self._clock()
            await self._enqueue_fallback_with_cancel_recovery(job, now_unix=now)
        except PushPermanentError as exc:
            now = fixed_now_unix if fixed_now_unix is not None else self._clock()
            await self._enqueue_fallback_with_cancel_recovery(job, now_unix=now)
            job["attempt"] = attempt
            job["last_error"] = str(exc)
            logger.warning(
                "push delivery failed permanently job={} platform={} client={} err={}",
                envelope.job_id,
                envelope.platform,
                envelope.client_id,
                exc,
            )
            await self._redis.record_dead_push_job(job)
        except Exception as exc:  # noqa: BLE001
            retry_now = fixed_now_unix if fixed_now_unix is not None else self._clock()
            await self._handle_retryable(job, envelope, exc, now_unix=retry_now)
        else:
            if envelope.platform == "ios_live_activity" and la is not None:
                # Re-sample the clock AFTER `provider.send()` finishes so a slow APNs round-trip
                # never eats into the 5-second expanded Dynamic Island display window.
                post_send_now = fixed_now_unix if fixed_now_unix is not None else self._clock()
                await asyncio.shield(
                    self._after_live_activity_success(
                        job=job,
                        envelope=envelope,
                        la=la,
                        la_user_id=la_user_id,
                        la_activity_id=la_activity_id,
                        expected_version=expected_version,
                        post_send_now=post_send_now,
                    )
                )

    async def _after_live_activity_success(
        self,
        *,
        job: dict[str, Any],
        envelope: PushDeliveryEnvelope,
        la: dict[str, Any],
        la_user_id: str,
        la_activity_id: str,
        expected_version: str,
        post_send_now: float,
    ) -> None:
        delayed_end = la.get("delayed_end_after_seconds")
        if (
            isinstance(delayed_end, (int, float))
            and delayed_end > 0
            and la.get("apns_event_override") == "update"
        ):
            # Step 1 (`update` + alert) succeeded: now schedule Step 2 (`end`, no alert) so `end` can
            # never race ahead of a retried Step 1 `update`.
            end_la = {
                k: v
                for k, v in la.items()
                if k not in ("alert", "delayed_end_after_seconds")
            }
            end_la["apns_event_override"] = "end"
            end_la["delete_on_success"] = True
            end_job: dict[str, Any] = {
                "schema_version": 2,
                "job_id": f"push_la_end_{secrets.token_hex(10)}",
                "user_id": envelope.user_id or la_user_id,
                "client_id": envelope.client_id,
                "platform": envelope.platform,
                "push_token": envelope.push_token,
                "device_id": envelope.device_id,
                "event_type": envelope.event_type,
                "encrypted_device": envelope.encrypted_device,
                "title": envelope.title,
                "body": envelope.body,
                "session_id": envelope.session_id,
                "live_activity": end_la,
                "attempt": 0,
                "created_at": job.get("created_at"),
            }
            sanitized_end_job = sanitize_encrypted_push_job(end_job)
            deliver_at = post_send_now + float(delayed_end)
            recovery_job: dict[str, Any] = {
                "schema_version": 2,
                "schedule_end_only": True,
                "deliver_at_unix": deliver_at,
                "end_job": sanitized_end_job,
                "job_id": sanitized_end_job["job_id"],
                "user_id": envelope.user_id or la_user_id,
                "client_id": envelope.client_id,
                "platform": envelope.platform,
                "push_token": envelope.push_token,
                "device_id": envelope.device_id,
                "event_type": envelope.event_type,
                "encrypted_device": envelope.encrypted_device,
                "title": envelope.title,
                "body": envelope.body,
                "session_id": envelope.session_id,
            }
            for attempt_idx in range(2):
                try:
                    await self._redis.schedule_push_retry_once(
                        sanitized_end_job,
                        deliver_at_unix=deliver_at,
                        dedup_id=sanitized_end_job["job_id"],
                    )
                    return
                except asyncio.CancelledError:
                    await asyncio.shield(self._requeue_interrupted_job(sanitize_encrypted_push_job(recovery_job)))
                    raise
                except Exception as exc:  # noqa: BLE001
                    if attempt_idx == 0:
                        await asyncio.sleep(0.05)
                    else:
                        logger.warning(
                            "failed to schedule delayed live activity end after step1 success; persisting recovery job={} activity={} err={}",
                            envelope.job_id,
                            la_activity_id,
                            exc,
                        )
            # Persist a recovery wrapper onto the ready queue (or dead-letter) so Step 2 `end` is never silently
            # dropped without ever re-sending Step 1 `aps.alert`.
            try:
                await self._redis.requeue_push_job_front(sanitize_encrypted_push_job(recovery_job))
            except Exception:  # noqa: BLE001
                try:
                    await self._redis.record_dead_push_job(sanitized_end_job)
                except Exception:  # noqa: BLE001
                    pass
            return

        if bool(la.get("delete_on_success")) and la_user_id and la_activity_id:
            await self._redis.delete_live_activity_if_match(
                user_id=la_user_id,
                activity_id=la_activity_id,
                expected_push_token=envelope.push_token,
                expected_version=expected_version or None,
            )

    async def _requeue_interrupted_job(self, job: dict[str, Any]) -> None:
        try:
            await self._redis.requeue_push_job_front(job)
        except Exception:  # noqa: BLE001
            logger.debug("failed to requeue interrupted push job={}", job.get("job_id"))

    async def _enqueue_fallback_with_cancel_recovery(self, job: dict[str, Any], *, now_unix: float) -> None:
        if not isinstance(job.get("fallback_alert_job"), dict):
            return
        job["fallback_only"] = True
        try:
            await self._enqueue_fallback_alert_once(job, now_unix=now_unix)
        except asyncio.CancelledError:
            await asyncio.shield(self._requeue_interrupted_job(job))
            raise

    async def _enqueue_fallback_alert_once(self, job: dict[str, Any], *, now_unix: float) -> None:
        fallback = job.get("fallback_alert_job")
        if not isinstance(fallback, dict):
            return
        sanitized_fb = sanitize_encrypted_push_job(fallback)
        try:
            # Atomic idempotent enqueue keyed by stable `job_id`: even if Redis committed RPUSH before
            # a connection drop or cancellation, recovery will not enqueue a duplicate banner.
            await self._redis.enqueue_push_job_once(sanitized_fb)
            job.pop("fallback_alert_job", None)
            return
        except asyncio.CancelledError:
            job["fallback_only"] = True
            raise
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "fallback alert enqueue failed; persisting fallback recovery job={} err={}",
                sanitized_fb.get("job_id"),
                exc,
            )
            job["fallback_only"] = True
            try:
                await self._redis.schedule_push_retry(job, deliver_at_unix=now_unix + 1.0)
                return
            except Exception:  # noqa: BLE001
                await self._requeue_interrupted_job(job)
                raise

    async def _remove_dead_token(self, envelope: PushDeliveryEnvelope, exc: PushTokenInvalidError) -> None:
        removed = False
        if envelope.platform == "ios_live_activity":
            la = envelope.live_activity or {}
            if bool(la.get("push_to_start")):
                user_id = str(la.get("user_id") or "")
                if user_id and envelope.client_id:
                    removed = await self._redis.delete_live_activity_start_token_if_match(
                        user_id=user_id,
                        client_id=envelope.client_id,
                        expected_token=envelope.push_token,
                    )
            else:
                # `interrupted` jobs already atomically deleted their target record before enqueuing;
                # anything currently in Redis for this `activity_id` is a newer registration and must not be deleted.
                if bool(la.get("require_absent")):
                    logger.info(
                        "push token rejected for pre-deleted interrupted live activity; skipping Redis cleanup job={} err={}",
                        envelope.job_id,
                        exc,
                    )
                    return
                user_id = str(la.get("user_id") or "")
                activity_id = str(la.get("activity_id") or "")
                raw_expected = la.get("expected_activity_version")
                expected_version = raw_expected if isinstance(raw_expected, str) else ""
                if user_id and activity_id:
                    # Always match the exact rejected push token (and version when present) so a stale 410
                    # can never wipe a freshly re-registered Live Activity with a new token.
                    removed = await self._redis.delete_live_activity_if_match(
                        user_id=user_id,
                        activity_id=activity_id,
                        expected_push_token=envelope.push_token,
                        expected_version=expected_version or None,
                    )
        elif self._token_store is not None:
            removed = await self._token_store.clear_client_push_token(
                client_id=envelope.client_id,
                push_token=envelope.push_token,
            )
        logger.info(
            "push token rejected by platform; removed={} job={} platform={} client={} err={}",
            removed,
            envelope.job_id,
            envelope.platform,
            envelope.client_id,
            exc,
        )

    async def _handle_retryable(
        self,
        job: dict[str, Any],
        envelope: PushDeliveryEnvelope,
        exc: Exception,
        *,
        now_unix: float,
    ) -> None:
        attempt = envelope.attempt
        job["attempt"] = attempt
        job["last_error"] = str(exc)
        if (
            envelope.platform == "ios_live_activity"
            and isinstance(envelope.live_activity, dict)
            and bool(envelope.live_activity.get("push_to_start"))
            and "429" in str(exc)
        ):
            pts_user_id = str(envelope.live_activity.get("user_id") or "")
            if pts_user_id and envelope.client_id:
                try:
                    await self._redis.set_live_activity_pts_rate_limited(
                        user_id=pts_user_id,
                        client_id=envelope.client_id,
                    )
                except Exception:  # noqa: BLE001
                    pass
            # Explicit Push-to-Start rate-limit failure: fall back to normal alert push immediately when attached.
            await self._enqueue_fallback_with_cancel_recovery(job, now_unix=now_unix)
            await self._redis.record_dead_push_job(job)
            return
        if attempt >= self._max_attempts:
            await self._enqueue_fallback_with_cancel_recovery(job, now_unix=now_unix)
            logger.warning(
                "push delivery exhausted retries job={} attempts={} err={}",
                envelope.job_id,
                attempt,
                exc,
            )
            await self._redis.record_dead_push_job(job)
            return
        delay = self._base_backoff * (2 ** (attempt - 1))
        if isinstance(exc, PushRetryableError) and exc.retry_after_seconds is not None:
            delay = max(delay, min(exc.retry_after_seconds, MAX_RETRY_AFTER_SECONDS))
        logger.warning(
            "push delivery failed; scheduling retry job={} attempt={} delay={}s err={}",
            envelope.job_id,
            attempt,
            delay,
            exc,
        )
        deliver_at = now_unix + delay
        retry_dedup_id = f"{envelope.job_id}:attempt:{attempt}"
        # Outer `schedule_retry_only` wrapper ALWAYS uses `schema_version = 2` so older v1 workers during
        # rolling upgrades never pop it and call `provider.send()` early (bypassing Retry-After); the inner
        # `retry_job` preserves its original schema_version.
        retry_recovery_job: dict[str, Any] = {
            "schema_version": 2,
            "schedule_retry_only": True,
            "deliver_at_unix": deliver_at,
            "retry_dedup_id": retry_dedup_id,
            "retry_job": sanitize_encrypted_push_job(job),
            "job_id": envelope.job_id,
            "user_id": envelope.user_id,
            "client_id": envelope.client_id,
            "platform": envelope.platform,
            "push_token": envelope.push_token,
            "push_token_version": str(job.get("push_token_version") or "") if "push_token_version" in job else None,
            "device_id": envelope.device_id,
            "room_id": envelope.room_id,
            "deep_link": envelope.deep_link,
            "event_type": envelope.event_type,
            "encrypted_device": envelope.encrypted_device,
            "title": envelope.title,
            "body": envelope.body,
            "session_id": envelope.session_id,
        }
        try:
            await self._redis.schedule_push_retry_once(
                job,
                deliver_at_unix=deliver_at,
                dedup_id=retry_dedup_id,
            )
        except asyncio.CancelledError:
            await asyncio.shield(self._requeue_interrupted_job(sanitize_encrypted_push_job(retry_recovery_job)))
            raise
        except Exception:  # noqa: BLE001
            await self._requeue_interrupted_job(sanitize_encrypted_push_job(retry_recovery_job))
            raise

    async def run_forever(
        self,
        *,
        poll_interval: float = 1.0,
        max_idle_interval: float = 2.0,
        max_error_backoff: float = 30.0,
    ) -> None:
        del max_idle_interval  # Retained for signature compatibility; idle waits now use blocking Redis BLPOP.
        consecutive_errors = 0
        block_timeout = max(0.05, min(1.0, poll_interval))
        while True:
            try:
                started = time.monotonic()
                # Coordinate delayed-ZSET promotion across multi-worker / multi-node fleets via short
                # independent Redis leases for v1 and v2 so an older worker holding `push_retry_promote`
                # during a rolling upgrade can never starve due v2 Live Activity jobs.
                promote_v1 = (await self._redis.acquire_lock("push_retry_promote", ttl_seconds=1)) is not None
                promote_v2 = (await self._redis.acquire_lock("push_retry_promote_v2", ttl_seconds=1)) is not None
                processed = await self.process_once(
                    promote_due=promote_v1 or promote_v2,
                    promote_v1=promote_v1,
                    promote_v2=promote_v2,
                    pop_timeout=block_timeout,
                )
                consecutive_errors = 0
                if not processed and (time.monotonic() - started) < 0.02:
                    # Guard against busy-spinning if a test double returns immediately without blocking.
                    await asyncio.sleep(min(block_timeout, 0.05))
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                consecutive_errors += 1
                backoff = min(
                    max(poll_interval, 1.0) * (2 ** min(consecutive_errors - 1, 6)),
                    max(max_error_backoff, poll_interval),
                )
                logger.exception(
                    "push retry worker loop error (consecutive={} backoff={}s)",
                    consecutive_errors,
                    round(backoff, 2),
                )
                await asyncio.sleep(backoff)
