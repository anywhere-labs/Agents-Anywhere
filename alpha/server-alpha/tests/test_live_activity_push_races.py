"""Focused concurrency, CAS, E2EE redline, and retry-recovery invariant tests
for Live Activity push delivery (split out from the legacy Round-2..Round-5 mega-tests).
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

from aa_control.core.models import PushNotificationRequest, PutLiveActivityTokenRequest
from aa_control.infra.push import (
    PushDeliveryEnvelope,
    PushRetryableError,
    PushRetryWorker,
    PushTokenInvalidError,
)
from aa_control.infra.redis_store import (
    PUSH_DELAYED_KEY,
    PUSH_READY_KEY,
    PUSH_V2_DELAYED_KEY,
    PUSH_V2_READY_KEY,
)
from tests.fakes import (
    FakePushClient,
    FakePushDevice,
    RecordingPushProvider,
    make_live_activity_push_env,
)


@pytest.mark.asyncio
async def test_stale_live_activity_token_refresh_triggers_fallback_normal_alert() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-refresh",
                push_token="tok_A",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="sess-1",
                title="审批",
                body="允许部署",
            ),
        )
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-refresh",
                push_token="tok_B",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        rec = RecordingPushProvider()
        w = PushRetryWorker(redis_store, rec)
        assert await w.process_once(promote_due=False) is True  # stale LA skipped & enqueues fallback
        assert rec.delivered == []
        assert await w.process_once(promote_due=False) is True  # fallback normal alert delivered!
        assert len(rec.delivered) == 1
        assert rec.delivered[0].platform == "ios"
        assert rec.delivered[0].client_id == "ios-1"
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_stale_smembers_index_for_rebound_activity_is_ignored_and_pruned() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-rebound",
                push_token="tok_B",
                device_id="dev_1",
                session_id="sess-B",
                expand_on_alerts=True,
            ),
        )
        await fake_redis.sadd(redis_store._live_activity_index_key("u1", "dev_1", "sess-A"), "act-rebound")
        matched_a = await redis_store.list_live_activities(user_id="u1", device_id="dev_1", session_id="sess-A")
        assert matched_a == []
        assert await fake_redis.sismember(redis_store._live_activity_index_key("u1", "dev_1", "sess-A"), "act-rebound") == 0
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_stale_interrupted_does_not_end_reregistered_live_activity() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-int-race",
                push_token="tok_same",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="interrupted", session_id="sess-1"),
        )
        assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
        assert await fake_redis.llen(PUSH_READY_KEY) == 0

        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-int-race",
                push_token="tok_same",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1", event_type="progress", session_id="sess-1", todo_done=1, todo_total=2, detail="Go"
            ),
        )
        rec = RecordingPushProvider()
        w = PushRetryWorker(redis_store, rec)
        while await w.process_once(promote_due=False):
            pass
        assert [e.event_type for e in rec.delivered] == ["progress"]
        assert await redis_store.get_live_activity(user_id="u1", activity_id="act-int-race") is not None
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_normal_device_with_encrypted_live_activity_scrubs_fallback_before_redis() -> None:
    fake_redis, _, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-enc-mode-mismatch",
                push_token="tok_enc",
                device_id="dev_1",
                encrypted=True,
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="SECRET-SESS",
                title="SECRET-TITLE",
                body="SECRET-BODY",
                agent_id="SECRET-AGENT",
            ),
        )
        raw_v2 = await fake_redis.lrange(PUSH_V2_READY_KEY, 0, -1)
        assert len(raw_v2) == 1
        assert b"SECRET-" not in raw_v2[0]
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_expand_on_complete_false_updates_last_event_type_for_rapid_next_turn_progress() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-cat-off",
                push_token="tok_cat",
                device_id="dev_1",
                session_id="sess-cat",
                expand_on_alerts=True,
                expand_on_complete=False,
            ),
        )
        assert (
            await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(
                    device_id="dev_1", event_type="progress", session_id="sess-cat", todo_done=1, todo_total=4, detail="A"
                ),
            )
        ).queued == 1
        assert (
            await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-cat", title="Done"),
            )
        ).queued == 2
        rec_after_act = await redis_store.get_live_activity(user_id="u1", activity_id="act-cat-off")
        assert rec_after_act is not None and rec_after_act["last_event_type"] == "activity"
        assert (
            await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(
                    device_id="dev_1", event_type="progress", session_id="sess-cat", todo_done=1, todo_total=4, detail="A"
                ),
            )
        ).queued == 1
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_slow_apns_send_measures_delayed_end_after_send_independent_v2_lock_and_cancel_requeue() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        clock_now = [2_000_000_000.0]

        class _SlowProvider:
            async def send(self, envelope: PushDeliveryEnvelope) -> None:
                clock_now[0] += 4.5

        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-slow",
                push_token="tok_slow",
                device_id="dev_1",
                session_id="sess-slow",
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-slow", title="Done"),
        )
        w_slow = PushRetryWorker(redis_store, _SlowProvider(), clock=lambda: clock_now[0])
        assert await w_slow.process_once(promote_due=False) is True
        scored = await fake_redis.zrange(PUSH_V2_DELAYED_KEY, 0, -1, withscores=True)
        assert len(scored) == 1
        assert scored[0][1] == pytest.approx(2_000_000_009.5, abs=0.01)

        # Old v1 lock must not block independent v2 promote lock.
        assert await redis_store.acquire_lock("push_retry_promote", ttl_seconds=5) is not None
        promote_v1 = (await redis_store.acquire_lock("push_retry_promote", ttl_seconds=1)) is not None
        promote_v2 = (await redis_store.acquire_lock("push_retry_promote_v2", ttl_seconds=1)) is not None
        assert promote_v1 is False
        assert promote_v2 is True
        moved = await redis_store.promote_due_push_retries(
            now_unix=2_000_000_010.0,
            include_v1=promote_v1,
            include_v2=promote_v2,
        )
        assert moved == 1
        assert await fake_redis.zcard(PUSH_V2_DELAYED_KEY) == 0
        assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1

        # CancelledError during pre-send `get_live_activity()` re-queues the popped job.
        orig_get_la = redis_store.get_live_activity

        async def _cancel_on_get_la(*, user_id: str, activity_id: str) -> dict[str, Any] | None:
            raise asyncio.CancelledError

        redis_store.get_live_activity = _cancel_on_get_la  # type: ignore[method-assign]
        try:
            with pytest.raises(asyncio.CancelledError):
                await w_slow.process_once(promote_due=False)
        finally:
            redis_store.get_live_activity = orig_get_la  # type: ignore[method-assign]
        assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_terminal_interrupted_abandons_on_cas_conflict_without_deleting_rebound_turn() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-term-race",
                push_token="tok_old",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        orig_del_if = redis_store.delete_live_activity_if_match_status

        async def _rebind_before_interrupted(*args: Any, **kwargs: Any) -> int:
            await service.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-1",
                    activity_id="act-term-race",
                    push_token="tok_fresh",
                    device_id="dev_1",
                    session_id="sess-1",
                    expand_on_alerts=True,
                ),
            )
            return await orig_del_if(*args, **kwargs)

        redis_store.delete_live_activity_if_match_status = _rebind_before_interrupted  # type: ignore[method-assign]
        try:
            ack_int = await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(device_id="dev_1", event_type="interrupted", session_id="sess-1"),
            )
        finally:
            redis_store.delete_live_activity_if_match_status = orig_del_if  # type: ignore[method-assign]
        assert ack_int.queued == 0
        fresh_rec = await redis_store.get_live_activity(user_id="u1", activity_id="act-term-race")
        assert fresh_rec is not None and fresh_rec["push_token"] == "tok_fresh"
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_vanished_encrypted_live_activity_scrubs_leftover_normal_alert() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-enc-vanish",
                push_token="tok_enc",
                device_id="dev_1",
                encrypted=True,
                expand_on_alerts=True,
            ),
        )
        orig_cas = redis_store.cas_update_live_activity_status

        async def _delete_before_cas(*args: Any, **kwargs: Any) -> int:
            await redis_store.delete_live_activity(user_id="u1", activity_id="act-enc-vanish")
            return await orig_cas(*args, **kwargs)

        redis_store.cas_update_live_activity_status = _delete_before_cas  # type: ignore[method-assign]
        try:
            ack_vanish = await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(
                    device_id="dev_1",
                    event_type="approval",
                    session_id="SECRET-S",
                    title="SECRET-T",
                    body="SECRET-B",
                    agent_id="SECRET-A",
                ),
            )
        finally:
            redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
        assert ack_vanish.queued == 1
        raw_v1 = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
        assert len(raw_v1) == 1
        assert b"SECRET-" not in raw_v1[0]
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_legacy_unversioned_record_cas_rejects_after_rebind_to_other_device() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env(
        devices={
            "dev_1": FakePushDevice(id="dev_1", user_id="u1", name="Mac Studio", mode_hint="normal"),
            "dev_2": FakePushDevice(id="dev_2", user_id="u1", name="Other Mac", mode_hint="normal"),
        }
    )
    try:
        await redis_store.upsert_live_activity(
            user_id="u1",
            activity_id="act-legacy-noversion",
            record={
                "user_id": "u1",
                "client_id": "ios-1",
                "activity_id": "act-legacy-noversion",
                "push_token": "tok_same",
                "device_id": "dev_1",
                "session_id": "sess-1",
                "encrypted": False,
            },
        )
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-legacy-noversion",
                push_token="tok_same",
                device_id="dev_2",
                session_id="sess-2",
            ),
        )
        assert (
            await redis_store.cas_update_live_activity(
                user_id="u1",
                activity_id="act-legacy-noversion",
                expected_push_token="tok_same",
                expected_version="",
                expected_device_id="dev_1",
                expected_session_id="sess-1",
                check_session_id=True,
                new_record={"device_id": "dev_1"},
            )
            is False
        )
        assert (
            await redis_store.delete_live_activity_if_match(
                user_id="u1",
                activity_id="act-legacy-noversion",
                expected_push_token="tok_same",
                expected_version="",
                expected_device_id="dev_1",
            )
            is False
        )
        cur_dev2 = await redis_store.get_live_activity(user_id="u1", activity_id="act-legacy-noversion")
        assert cur_dev2 is not None and cur_dev2["device_id"] == "dev_2"
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_fallback_cancel_requeues_and_require_absent_410_never_wipes_new_record() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-fb-cancel",
                push_token="tok_a",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="approval", session_id="sess-1", title="Approve"),
        )
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-fb-cancel",
                push_token="tok_b",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        orig_enqueue = redis_store.enqueue_push_job_once
        cancel_once = {"flag": True}

        async def _cancel_fallback_once(job: dict[str, Any], **kwargs: Any) -> bool:
            if cancel_once["flag"]:
                cancel_once["flag"] = False
                raise asyncio.CancelledError
            return await orig_enqueue(job, **kwargs)

        rec = RecordingPushProvider()
        w = PushRetryWorker(redis_store, rec)
        redis_store.enqueue_push_job_once = _cancel_fallback_once  # type: ignore[method-assign]
        try:
            with pytest.raises(asyncio.CancelledError):
                await w.process_once(promote_due=False)
        finally:
            redis_store.enqueue_push_job_once = orig_enqueue  # type: ignore[method-assign]
        assert await w.process_once(promote_due=False) is True
        assert await w.process_once(promote_due=False) is True
        assert len(rec.delivered) == 1 and rec.delivered[0].platform == "ios"

        # 410 on `require_absent` interrupted job must never delete a newly registered same-token record.
        class _410Provider:
            async def send(self, envelope: PushDeliveryEnvelope) -> None:
                await service.register_live_activity_token(
                    user_id="u1",
                    req=PutLiveActivityTokenRequest(
                        client_id="ios-1",
                        activity_id="act-int-410",
                        push_token="tok_reused",
                        device_id="dev_1",
                        session_id="sess-new",
                    ),
                )
                raise PushTokenInvalidError("apns 410 Unregistered")

        await redis_store.enqueue_push_job(
            {
                "schema_version": 2,
                "job_id": "job_int_410",
                "client_id": "ios-1",
                "platform": "ios_live_activity",
                "push_token": "tok_reused",
                "device_id": "dev_1",
                "event_type": "interrupted",
                "encrypted_device": False,
                "title": "Stopped",
                "body": None,
                "session_id": "sess-old",
                "live_activity": {
                    "user_id": "u1",
                    "activity_id": "act-int-410",
                    "device_name": "Mac",
                    "require_absent": True,
                },
                "attempt": 0,
            }
        )
        w_410 = PushRetryWorker(redis_store, _410Provider())
        assert await w_410.process_once(promote_due=False) is True
        survived = await redis_store.get_live_activity(user_id="u1", activity_id="act-int-410")
        assert survived is not None and survived["session_id"] == "sess-new"
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_rapid_turn2_activity_attaches_fallback_alert_job() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-fast2",
                push_token="tok_1",
                device_id="dev_1",
                session_id="sess-fast",
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-fast", title="Done"),
        )
        assert await redis_store.pop_push_job() is not None
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1", event_type="progress", session_id="sess-fast", todo_done=1, todo_total=2, detail="Go"
            ),
        )
        assert await redis_store.pop_push_job() is not None
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-fast", title="Done"),
        )
        turn2_job = await redis_store.pop_push_job()
        assert turn2_job is not None
        assert isinstance(turn2_job.get("fallback_alert_job"), dict)
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_stale_progress_losing_cas_to_activity_never_overwrites_completed_state() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-stale-prog",
                push_token="tok_1",
                device_id="dev_1",
                session_id="sess-1",
                expand_on_alerts=True,
            ),
        )
        orig_cas = redis_store.cas_update_live_activity_status
        in_hook = {"done": False}

        async def _interleave_activity_before_progress(*args: Any, **kwargs: Any) -> int:
            if not in_hook["done"]:
                in_hook["done"] = True
                redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
                await service.notify_from_device(
                    authenticated_device_id="dev_1",
                    req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-1", title="Done"),
                )
            return await orig_cas(*args, **kwargs)

        redis_store.cas_update_live_activity_status = _interleave_activity_before_progress  # type: ignore[method-assign]
        try:
            ack_stale = await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(
                    device_id="dev_1", event_type="progress", session_id="sess-1", todo_done=1, todo_total=4, detail="Old"
                ),
            )
        finally:
            redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
        assert ack_stale.queued == 0
        rec = await redis_store.get_live_activity(user_id="u1", activity_id="act-stale-prog")
        assert rec is not None and rec["last_event_type"] == "activity"
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_concurrent_duplicate_terminal_activity_never_double_rings() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-dup-act",
                push_token="tok_dup",
                device_id="dev_1",
                session_id="sess-dup",
                expand_on_alerts=True,
            ),
        )
        orig_cas = redis_store.cas_update_live_activity_status
        fired_winner = {"done": False}

        async def _race_second_activity(*args: Any, **kwargs: Any) -> int:
            if not fired_winner["done"]:
                fired_winner["done"] = True
                redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
                await service.notify_from_device(
                    authenticated_device_id="dev_1",
                    req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-dup", title="Done"),
                )
            return await orig_cas(*args, **kwargs)

        redis_store.cas_update_live_activity_status = _race_second_activity  # type: ignore[method-assign]
        try:
            ack_loser = await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-dup", title="Done"),
            )
        finally:
            redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
        assert ack_loser.queued == 0
        assert await fake_redis.llen(PUSH_READY_KEY) == 0
        assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_410_cleanup_error_still_delivers_idempotent_fallback_and_429_cancel_preserves_retry_after() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-410-err",
                push_token="tok_410",
                device_id="dev_1",
                session_id="sess-410",
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="approval", session_id="sess-410", title="Approve"),
        )

        class _Always410:
            async def send(self, envelope: PushDeliveryEnvelope) -> None:
                raise PushTokenInvalidError("apns 410 Unregistered")

        w_410 = PushRetryWorker(redis_store, _Always410())
        orig_del = redis_store.delete_live_activity_if_match

        async def _broken_del(*args: Any, **kwargs: Any) -> bool:
            raise RuntimeError("transient redis error on 410 cleanup")

        redis_store.delete_live_activity_if_match = _broken_del  # type: ignore[method-assign]
        try:
            assert await w_410.process_once(promote_due=False) is True
        finally:
            redis_store.delete_live_activity_if_match = orig_del  # type: ignore[method-assign]
        assert await fake_redis.llen(PUSH_READY_KEY) == 1
        fb_job = await redis_store.pop_push_job()
        assert fb_job is not None
        assert await redis_store.enqueue_push_job_once(fb_job) is False

        # 429 retry scheduling CancelledError re-queues a `schedule_retry_only` recovery wrapper.
        class _Always429:
            async def send(self, envelope: PushDeliveryEnvelope) -> None:
                raise PushRetryableError("apns 429", retry_after_seconds=5.0)

        await redis_store.enqueue_push_job(
            {
                "schema_version": 2,
                "job_id": "job_429_cancel",
                "client_id": "ios-1",
                "platform": "ios_live_activity",
                "push_token": "tok_429",
                "device_id": "dev_1",
                "event_type": "approval",
                "encrypted_device": False,
                "title": "Approve",
                "body": None,
                "session_id": "s1",
                "live_activity": {"user_id": "u1", "activity_id": "a1", "device_name": "Mac"},
                "attempt": 0,
            }
        )
        w_429 = PushRetryWorker(redis_store, _Always429())
        orig_sched = redis_store.schedule_push_retry_once

        async def _cancel_sched(*args: Any, **kwargs: Any) -> bool:
            raise asyncio.CancelledError

        redis_store.schedule_push_retry_once = _cancel_sched  # type: ignore[method-assign]
        try:
            with pytest.raises(asyncio.CancelledError):
                await w_429.process_once(promote_due=False)
        finally:
            redis_store.schedule_push_retry_once = orig_sched  # type: ignore[method-assign]
        assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
        recovery_raw = await fake_redis.lindex(PUSH_V2_READY_KEY, 0)
        assert recovery_raw is not None
        assert json.loads(recovery_raw).get("schedule_retry_only") is True
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_encrypted_la_with_expand_on_complete_false_still_scrubs_normal_banner() -> None:
    fake_redis, _, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-enc-cat-off",
                push_token="tok_enc_off",
                device_id="dev_1",
                encrypted=True,
                expand_on_alerts=True,
                expand_on_complete=False,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="activity",
                session_id="SECRET-SESS",
                title="SECRET-TITLE",
                body="SECRET-BODY",
            ),
        )
        raw_normal = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
        assert len(raw_normal) == 1
        assert b"SECRET-" not in raw_normal[0]
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_turn2_versioned_dedup_does_not_swallow_fallback_alert_on_token_refresh_cas_fail() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-t2",
                push_token="tok_t1",
                device_id="dev_1",
                session_id="sess-t2",
                expand_on_alerts=True,
            ),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-t2", title="Same Title", body="Same Body"),
        )
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="progress", session_id="sess-t2", todo_done=1, todo_total=2, detail="Step"),
        )
        await fake_redis.delete(PUSH_V2_READY_KEY, PUSH_READY_KEY)
        orig_cas = redis_store.cas_update_live_activity_status

        async def _refresh_token_before_turn2_cas(*args: Any, **kwargs: Any) -> int:
            redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
            await service.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-1",
                    activity_id="act-t2",
                    push_token="tok_t2_refreshed",
                    device_id="dev_1",
                    session_id="sess-t2",
                    expand_on_alerts=True,
                ),
            )
            return await orig_cas(*args, **kwargs)

        redis_store.cas_update_live_activity_status = _refresh_token_before_turn2_cas  # type: ignore[method-assign]
        try:
            await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-t2", title="Same Title", body="Same Body"),
            )
        finally:
            redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
        assert await fake_redis.llen(PUSH_READY_KEY) == 1
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_concurrent_multi_live_activity_arbitration_rings_client_strictly_once() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        for aid, tok in (("act-A", "tok_A"), ("act-B", "tok_B")):
            await service.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-1",
                    activity_id=aid,
                    push_token=tok,
                    device_id="dev_1",
                    session_id="sess-multi",
                    expand_on_alerts=True,
                ),
            )
        orig_list_las = redis_store.list_live_activities
        orig_cas = redis_store.cas_update_live_activity_status
        list_calls = {"n": 0}
        both_listed = asyncio.Event()
        req1_committed_a = asyncio.Event()
        req2_committed_b = asyncio.Event()
        observed_statuses: list[tuple[str, int]] = []

        async def _barrier_list(*args: Any, **kwargs: Any) -> list[dict[str, Any]]:
            rows = await orig_list_las(*args, **kwargs)
            list_calls["n"] += 1
            call_idx = list_calls["n"]
            if list_calls["n"] >= 2:
                both_listed.set()
            await both_listed.wait()
            out: list[dict[str, Any]] = []
            for row in rows:
                copy_row = dict(row)
                aid = str(copy_row.get("activity_id") or "")
                if call_idx == 1:
                    copy_row["updated_at"] = "2026-12-19T00:00:02Z" if aid == "act-A" else "2026-12-19T00:00:01Z"
                else:
                    copy_row["updated_at"] = "2026-12-19T00:00:02Z" if aid == "act-B" else "2026-12-19T00:00:01Z"
                out.append(copy_row)
            return out

        async def _ordered_cas(*args: Any, **kwargs: Any) -> int:
            aid = str(kwargs.get("activity_id") or "")
            if aid == "act-B" and not req1_committed_a.is_set():
                await asyncio.wait_for(req1_committed_a.wait(), timeout=2.0)
            status = await orig_cas(*args, **kwargs)
            observed_statuses.append((aid, status))
            if aid == "act-A" and status == 1:
                req1_committed_a.set()
                await asyncio.wait_for(req2_committed_b.wait(), timeout=2.0)
            elif aid == "act-B" and status > 0:
                req2_committed_b.set()
            return status

        redis_store.list_live_activities = _barrier_list  # type: ignore[method-assign]
        redis_store.cas_update_live_activity_status = _ordered_cas  # type: ignore[method-assign]
        try:
            await asyncio.gather(
                service.notify_from_device(
                    authenticated_device_id="dev_1",
                    req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-multi", title="All Done"),
                ),
                service.notify_from_device(
                    authenticated_device_id="dev_1",
                    req=PushNotificationRequest(device_id="dev_1", event_type="activity", session_id="sess-multi", title="All Done"),
                ),
            )
        finally:
            redis_store.list_live_activities = orig_list_las  # type: ignore[method-assign]
            redis_store.cas_update_live_activity_status = orig_cas  # type: ignore[method-assign]
        assert ("act-A", 1) in observed_statuses
        assert ("act-B", 2) in observed_statuses
        v2_jobs = [json.loads(raw) for raw in await fake_redis.lrange(PUSH_V2_READY_KEY, 0, -1)]
        assert len(v2_jobs) == 2
        alerting_jobs = [j for j in v2_jobs if (j.get("live_activity") or {}).get("alert")]
        assert len(alerting_jobs) == 1
        assert await fake_redis.llen(PUSH_READY_KEY) == 0
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_mixed_e2ee_registration_scrubs_without_permanently_tainting_normal_activity() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-enc-A",
                push_token="tok_enc_A",
                device_id="dev_1",
                encrypted=True,
                expand_on_alerts=True,
            ),
        )
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-2",
                activity_id="act-plain-B",
                push_token="tok_plain_B",
                device_id="dev_1",
                session_id="sess-mix",
                title="REG-SECRET-MIX",
                encrypted=False,
                expand_on_alerts=True,
            ),
        )
        raw_b_item = await fake_redis.get(redis_store._live_activity_item_key("u1", "act-plain-B"))
        assert raw_b_item is not None
        assert b"REG-SECRET-MIX" not in raw_b_item
        assert b"sess-mix" not in raw_b_item
        b_reg = json.loads(raw_b_item)
        assert b_reg["encrypted"] is False
        assert b_reg["session_id"] is None
        assert isinstance(b_reg["session_id_hash"], str) and len(b_reg["session_id_hash"]) == 24

        ack_mix = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="sess-mix",
                title="TOP-SECRET-MIX",
                body="BODY-SECRET-MIX",
                agent_id="claude",
            ),
        )
        assert ack_mix.content_stripped is True
        all_raw = await fake_redis.lrange(PUSH_V2_READY_KEY, 0, -1) + await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
        assert len(all_raw) == 2
        for raw in all_raw:
            assert b"SECRET-MIX" not in raw
            assert b"sess-mix" not in raw

        # Unregister encrypted A -> normal mode resumes and B still matches sess-mix via session_id_hash.
        await service.unregister_live_activity_token(user_id="u1", activity_id="act-enc-A")
        await fake_redis.delete(PUSH_V2_READY_KEY, PUSH_READY_KEY)
        await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(device_id="dev_1", event_type="interrupted", session_id="sess-other"),
        )
        assert await redis_store.get_live_activity(user_id="u1", activity_id="act-plain-B") is not None
        ack_other = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="sess-other",
                title="PLAIN-OTHER-OK",
            ),
        )
        assert ack_other.content_stripped is False
        normal_other = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
        assert len(normal_other) == 1 and b"PLAIN-OTHER-OK" in normal_other[0]
        await fake_redis.delete(PUSH_V2_READY_KEY, PUSH_READY_KEY)
        ack_s1 = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="sess-mix",
                title="S1-RESUMED",
            ),
        )
        assert ack_s1.content_stripped is False
        assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_v1_429_dropped_ack_recovery_lands_on_v2_queue_and_respects_retry_after() -> None:
    fake_redis, redis_store, _ = make_live_activity_push_env()
    try:
        sends: list[str] = []

        class _429OnceThenOk:
            async def send(self, envelope: PushDeliveryEnvelope) -> None:
                sends.append(envelope.job_id)
                if len(sends) == 1:
                    raise PushRetryableError("apns 429", retry_after_seconds=30.0)

        await redis_store.enqueue_push_job(
            {
                "job_id": "job_v1_429_dropped_ack",
                "client_id": "ios-1",
                "platform": "ios",
                "push_token": "ios_normal_tok",
                "device_id": "dev_1",
                "event_type": "approval",
                "encrypted_device": False,
                "title": "Approve",
                "body": "Body",
                "session_id": "s1",
                "attempt": 0,
            }
        )
        w_drop = PushRetryWorker(redis_store, _429OnceThenOk(), clock=lambda: 1000.0)
        orig_sched_once = redis_store.schedule_push_retry_once

        async def _commit_then_drop_reply(*args: Any, **kwargs: Any) -> bool:
            await orig_sched_once(*args, **kwargs)
            raise ConnectionError("lost reply after Redis committed ZADD")

        redis_store.schedule_push_retry_once = _commit_then_drop_reply  # type: ignore[method-assign]
        try:
            with pytest.raises(ConnectionError):
                await w_drop.process_once(promote_due=False, now_unix=1000.0)
        finally:
            redis_store.schedule_push_retry_once = orig_sched_once  # type: ignore[method-assign]

        assert await fake_redis.llen(PUSH_READY_KEY) == 0
        assert await fake_redis.llen(PUSH_V2_READY_KEY) == 1
        assert await fake_redis.zcard(PUSH_DELAYED_KEY) == 1
        assert await w_drop.process_once(promote_due=False, now_unix=1000.5) is True
        assert len(sends) == 1
        assert await fake_redis.zcard(PUSH_DELAYED_KEY) == 1
        assert await w_drop.process_once(promote_due=True, now_unix=1031.0) is True
        assert len(sends) == 2
        assert await fake_redis.zcard(PUSH_DELAYED_KEY) == 0
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_concurrent_registration_race_with_encrypted_activity_commits_scrubbed_and_delete_preserves_rebind() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        orig_upsert = redis_store.upsert_live_activity
        raced_a = {"done": False}

        async def _interleave_enc_a_before_b_commit(*args: Any, **kwargs: Any) -> int:
            if not raced_a["done"] and kwargs.get("activity_id") == "act-race-B":
                raced_a["done"] = True
                redis_store.upsert_live_activity = orig_upsert  # type: ignore[method-assign]
                await service.register_live_activity_token(
                    user_id="u1",
                    req=PutLiveActivityTokenRequest(
                        client_id="ios-1",
                        activity_id="act-race-A",
                        push_token="tok_race_A",
                        device_id="dev_1",
                        encrypted=True,
                    ),
                )
            return await orig_upsert(*args, **kwargs)

        redis_store.upsert_live_activity = _interleave_enc_a_before_b_commit  # type: ignore[method-assign]
        try:
            await service.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-2",
                    activity_id="act-race-B",
                    push_token="tok_race_B",
                    device_id="dev_1",
                    session_id="CONCURRENT-SECRET-SESS",
                    title="CONCURRENT-SECRET-TITLE",
                    encrypted=False,
                ),
            )
        finally:
            redis_store.upsert_live_activity = orig_upsert  # type: ignore[method-assign]
        raw_race_b = await fake_redis.get(redis_store._live_activity_item_key("u1", "act-race-B"))
        assert raw_race_b is not None
        assert b"CONCURRENT-SECRET" not in raw_race_b
        parsed_race_b = json.loads(raw_race_b)
        assert parsed_race_b["encrypted"] is False
        assert parsed_race_b["session_id"] is None
        assert isinstance(parsed_race_b["session_id_hash"], str) and len(parsed_race_b["session_id_hash"]) == 24

        # Concurrent re-registration during `delete_live_activity` must not wipe the fresh record.
        orig_get = fake_redis.get
        rebind_done = {"done": False}

        async def _rebind_during_delete(key: Any, *args: Any, **kwargs: Any) -> Any:
            val = await orig_get(key, *args, **kwargs)
            if not rebind_done["done"] and str(key).endswith(":act-race-A"):
                rebind_done["done"] = True
                fake_redis.get = orig_get  # type: ignore[method-assign]
                await service.register_live_activity_token(
                    user_id="u1",
                    req=PutLiveActivityTokenRequest(
                        client_id="ios-1",
                        activity_id="act-race-A",
                        push_token="tok_race_A_fresh",
                        device_id="dev_1",
                        encrypted=True,
                    ),
                )
            return val

        fake_redis.get = _rebind_during_delete  # type: ignore[method-assign]
        try:
            deleted = await redis_store.delete_live_activity(user_id="u1", activity_id="act-race-A")
        finally:
            fake_redis.get = orig_get  # type: ignore[method-assign]
        assert deleted is False
        survived = await redis_store.get_live_activity(user_id="u1", activity_id="act-race-A")
        assert survived is not None and survived["push_token"] == "tok_race_A_fresh"
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_mid_notify_encrypted_registration_escalates_all_commits_and_delete_tolerates_in_turn_progress() -> None:
    fake_redis, redis_store, service = make_live_activity_push_env()
    try:
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-2",
                activity_id="act-mid-B",
                push_token="tok_mid_B",
                device_id="dev_1",
                session_id="sess-mid",
                title="Mid B",
                encrypted=False,
                expand_on_alerts=True,
            ),
        )
        orig_list_r8 = redis_store.list_live_activities

        async def _inject_enc_after_list(*args: Any, **kwargs: Any) -> list[dict[str, Any]]:
            rows = await orig_list_r8(*args, **kwargs)
            redis_store.list_live_activities = orig_list_r8  # type: ignore[method-assign]
            await service.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id="ios-1",
                    activity_id="act-mid-A",
                    push_token="tok_mid_A",
                    device_id="dev_1",
                    encrypted=True,
                    expand_on_alerts=True,
                ),
            )
            return rows

        redis_store.list_live_activities = _inject_enc_after_list  # type: ignore[method-assign]
        try:
            ack_r8 = await service.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(
                    device_id="dev_1",
                    event_type="approval",
                    session_id="sess-mid",
                    title="R8-SECRET-TITLE",
                    body="R8-SECRET-BODY",
                    agent_id="claude",
                ),
            )
        finally:
            redis_store.list_live_activities = orig_list_r8  # type: ignore[method-assign]
        assert ack_r8.content_stripped is True
        queued_r8 = await fake_redis.lrange(PUSH_READY_KEY, 0, -1) + await fake_redis.lrange(PUSH_V2_READY_KEY, 0, -1)
        assert len(queued_r8) == 2
        for raw in queued_r8:
            assert b"R8-SECRET" not in raw
            assert b"sess-mid" not in raw

        # Explicit `delete_live_activity` succeeds across concurrent in-turn progress updates.
        await service.register_live_activity_token(
            user_id="u1",
            req=PutLiveActivityTokenRequest(
                client_id="ios-1",
                activity_id="act-del-prog",
                push_token="tok_dp",
                device_id="dev_1",
                session_id="sess-dp",
            ),
        )
        orig_get_dp = fake_redis.get
        prog_done = {"done": False}

        async def _progress_during_delete(key: Any, *args: Any, **kwargs: Any) -> Any:
            val = await orig_get_dp(key, *args, **kwargs)
            if not prog_done["done"] and str(key).endswith(":act-del-prog"):
                prog_done["done"] = True
                fake_redis.get = orig_get_dp  # type: ignore[method-assign]
                await service.notify_from_device(
                    authenticated_device_id="dev_1",
                    req=PushNotificationRequest(
                        device_id="dev_1",
                        event_type="progress",
                        session_id="sess-dp",
                        todo_done=2,
                        todo_total=5,
                        detail="Working",
                    ),
                )
            return val

        fake_redis.get = _progress_during_delete  # type: ignore[method-assign]
        try:
            deleted_across_progress = await redis_store.delete_live_activity(user_id="u1", activity_id="act-del-prog")
        finally:
            fake_redis.get = orig_get_dp  # type: ignore[method-assign]
        assert deleted_across_progress is True
        assert await redis_store.get_live_activity(user_id="u1", activity_id="act-del-prog") is None
    finally:
        await fake_redis.aclose()


@pytest.mark.asyncio
async def test_multi_client_leftover_normal_alerts_all_scrub_when_encrypted_la_registers_mid_cas() -> None:
    fake_redis, redis_store, service_two = make_live_activity_push_env(
        clients=[
            FakePushClient(id="ios-1", platform="ios", push_token="ios_tok_1"),
            FakePushClient(id="ios-2", platform="ios", push_token="ios_tok_2"),
        ]
    )
    try:
        for cid, aid, tok in [("ios-1", "act-lo-1", "tok_lo_1"), ("ios-2", "act-lo-2", "tok_lo_2")]:
            await service_two.register_live_activity_token(
                user_id="u1",
                req=PutLiveActivityTokenRequest(
                    client_id=cid,
                    activity_id=aid,
                    push_token=tok,
                    device_id="dev_1",
                    session_id="sess-lo",
                    expand_on_alerts=True,
                ),
            )
        orig_cas_two = redis_store.cas_update_live_activity_status
        deleted_both = {"done": False}

        async def _vanish_both_and_register_enc(*args: Any, **kwargs: Any) -> int:
            if not deleted_both["done"]:
                deleted_both["done"] = True
                await redis_store.delete_live_activity(user_id="u1", activity_id="act-lo-1")
                await redis_store.delete_live_activity(user_id="u1", activity_id="act-lo-2")
                await service_two.register_live_activity_token(
                    user_id="u1",
                    req=PutLiveActivityTokenRequest(
                        client_id="ios-3",
                        activity_id="act-lo-enc",
                        push_token="tok_lo_enc",
                        device_id="dev_1",
                        encrypted=True,
                    ),
                )
            return await orig_cas_two(*args, **kwargs)

        redis_store.cas_update_live_activity_status = _vanish_both_and_register_enc  # type: ignore[method-assign]
        try:
            ack_lo2 = await service_two.notify_from_device(
                authenticated_device_id="dev_1",
                req=PushNotificationRequest(
                    device_id="dev_1",
                    event_type="approval",
                    session_id="sess-lo",
                    title="R9-LEFTOVER-SECRET",
                    body="R9-BODY-SECRET",
                ),
            )
        finally:
            redis_store.cas_update_live_activity_status = orig_cas_two  # type: ignore[method-assign]
        assert ack_lo2.queued == 2
        assert ack_lo2.content_stripped is True
        raw_lo2 = await fake_redis.lrange(PUSH_READY_KEY, 0, -1)
        assert len(raw_lo2) == 2
        for raw in raw_lo2:
            assert b"R9-" not in raw
            assert b"sess-lo" not in raw
    finally:
        await fake_redis.aclose()
