"""Comprehensive #1263 tests: shared SSOT contract vectors, event_id dedup, multi-session Live Activity,
iOS 17.2+ Push-to-Start, per-category preference sync, E2EE redaction, and legacy payload compatibility.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fakeredis.aioredis import FakeRedis

from aa_control.core.config import ApnsConfig
from aa_control.core.live_activity_merge import (
    evaluate_channel_policy,
    is_category_enabled,
    live_activity_session_key,
    merge_live_activity_sessions,
    order_live_activity_sessions,
)
from aa_control.core.models import (
    LiveActivityTrackedSessionModel,
    PushNotificationRequest,
    PutLiveActivityStartTokenRequest,
    PutLiveActivityTokenRequest,
    PutMobilePushTokenRequest,
    PutPushPreferencesRequest,
)
from aa_control.core.push import (
    ENCRYPTED_LIVE_ACTIVITY_TITLE,
    ENCRYPTED_PUSH_TITLE,
    GENERIC_ENCRYPTED_ALERTS,
    LIVE_ACTIVITY_ONLY_EVENTS,
    LIVE_ACTIVITY_SILENT_SOUND,
    PUSH_TO_START_EVENTS,
    build_encrypted_event_id,
    sanitize_encrypted_event_id,
    sanitize_encrypted_push_job,
)
from aa_control.infra.db.repositories import UserPushPreferencesRow
from aa_control.infra.push import (
    ApnsSender,
    PushDeliveryEnvelope,
    PushRetryableError,
    PushRetryWorker,
    PushTokenInvalidError,
)
from aa_control.infra.push.payload import (
    build_apns_live_activity_payload,
    build_apns_payload,
    build_jpush_payload,
    build_notice,
    build_web_push_payload,
)
from aa_control.infra.redis_store import RedisControlStore
from aa_control.services.push_service import PushService

CONTRACT_PATH = Path(__file__).resolve().parents[2] / "contracts" / "aa-v3" / "notifications-and-live-activity.json"


def _load_contract() -> dict[str, Any]:
    return json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))


def _generate_p8_pem() -> str:
    key = ec.generate_private_key(ec.SECP256R1())
    return key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")


@dataclass
class _StubDevice:
    id: str
    user_id: str
    name: str
    mode_hint: str = "normal"
    color: str | None = "blue"


@dataclass
class _StubClient:
    id: str
    platform: str
    push_token: str | None
    user_id: str = "u1"


class _StubRepo:
    def __init__(
        self,
        devices: dict[str, _StubDevice],
        clients: list[_StubClient] | None = None,
        prefs: UserPushPreferencesRow | None = None,
    ) -> None:
        self._devices = devices
        self._clients = list(clients or [])
        self._prefs = prefs or UserPushPreferencesRow()

    async def get_device(self, device_id: str) -> _StubDevice | None:
        return self._devices.get(device_id)

    async def get_client(self, client_id: str) -> _StubClient | None:
        for c in self._clients:
            if c.id == client_id:
                return c
        return None

    async def list_push_clients_for_user(self, user_id: str) -> list[_StubClient]:
        return [c for c in self._clients if c.user_id == user_id]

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
        for k, v in kwargs.items():
            if v is not None and k in data:
                data[k] = bool(v)
        self._prefs = UserPushPreferencesRow(**data)
        return self._prefs


# ---------------------------------------------------------------------------
# 1. Shared SSOT contract deterministic vector verification
# ---------------------------------------------------------------------------


def test_shared_contract_event_types_and_event_id_vectors() -> None:
    contract = _load_contract()
    assert contract["schema_version"] == 1
    assert contract["contract"] == "aa-v3/notifications-and-live-activity"

    assert set(contract["event_types"]["live_activity_only"]) == set(LIVE_ACTIVITY_ONLY_EVENTS)
    assert set(contract["event_types"]["push_to_start_triggers"]) == set(PUSH_TO_START_EVENTS)
    assert set(contract["event_types"]["ordered"]) == {
        "started",
        "progress",
        "approval",
        "question",
        "activity",
        "error",
        "interrupted",
    }

    for vec in contract["event_id_rules"]["vectors"]:
        if vec["kind"] == "interaction":
            raw = f"int:{vec['device_id']}:{vec['session_id']}:{vec['interaction_id']}"
        else:
            raw = f"turn:{vec['device_id']}:{vec['session_id']}:{vec['turn_key']}:{vec['event_type']}"
        assert raw == vec["expected_normal_event_id"]
        enc = build_encrypted_event_id(vec["device_salt"], raw)
        assert enc == vec["expected_encrypted_event_id"]
        assert sanitize_encrypted_event_id(vec["device_id"], enc) == enc


def test_shared_contract_channel_policy_vectors() -> None:
    contract = _load_contract()
    for vec in contract["channel_policy_vectors"]:
        inp = vec["input"]
        exp = vec["expected"]
        if "clients" in inp:
            # Multi-client fanout scenario
            la_clients = [
                c["client_id"]
                for c in inp["clients"]
                if c["has_active_expanding_la"] and c["notifications_enabled"] and c["category_enabled"]
            ]
            normal_clients = [
                c["client_id"]
                for c in inp["clients"]
                if not c["has_active_expanding_la"] and c["notifications_enabled"] and c["category_enabled"]
            ]
            assert la_clients == exp["live_activity_alert_clients"], vec["id"]
            assert normal_clients == exp["normal_push_clients"], vec["id"]
            assert la_clients == exp["fallback_attached_for_clients"], vec["id"]
            continue
        if inp.get("la_delivery_failed"):
            allowed = bool(inp["notifications_enabled"]) and bool(inp["category_enabled"])
            assert allowed is exp["fallback_normal_push"], vec["id"]
            continue

        decision = evaluate_channel_policy(
            event_type=inp["event_type"],
            app_in_foreground=inp["app_in_foreground"],
            viewing_target_session=inp["viewing_target_session"],
            only_when_background=inp["only_when_background"],
            notifications_enabled=inp["notifications_enabled"],
            category_enabled=inp["category_enabled"],
            sound_enabled=inp["sound_enabled"],
            question_sound_enabled=bool(inp.get("question_sound_enabled", False)),
            has_active_live_activity=inp["has_active_live_activity"],
            live_activity_expand_enabled=inp["live_activity_expand_enabled"],
        )
        for key, expected_val in exp.items():
            assert decision[key] is expected_val, f"{vec['id']}.{key}"


def test_shared_contract_multi_session_live_activity_vectors() -> None:
    contract = _load_contract()
    vectors = {v["id"]: v for v in contract["live_activity"]["multi_session_vectors"]}

    # Vector 1: 5-tier priority + overflow count + alert_focus
    v1 = vectors["priority_5_tiers_and_overflow_count"]
    ordered = order_live_activity_sessions(
        v1["sessions"],
        pinned_device_id=v1["pinned_device_id"],
        pinned_session_id=v1["pinned_session_id"],
    )
    visible_keys = [
        live_activity_session_key(s["device_id"], s.get("session_id"), encrypted=bool(s["encrypted"]))
        for s in ordered.visible_sessions
    ]
    assert visible_keys == v1["expected_visible_keys"]
    assert ordered.total_active_count == v1["expected_total_active_count"]
    assert ordered.overflow_count == v1["expected_overflow_count"]
    assert ordered.alert_focus is not None
    assert (
        live_activity_session_key(
            ordered.alert_focus["device_id"],
            ordered.alert_focus.get("session_id"),
            encrypted=bool(ordered.alert_focus["encrypted"]),
        )
        == v1["expected_alert_focus_key"]
    )

    # Vector 2: Pinned A + B approval -> alert_focus=B -> B resolves -> alert_focus clears, A stays pinned with progress
    v2 = vectors["pinned_a_plus_b_approval_and_resolve"]
    la_state: dict[str, Any] = {
        "encrypted": False,
        "pinned_device_id": v2["pinned_device_id"],
        "pinned_session_id": v2["pinned_session_id"],
        "tracked_sessions": list(v2["initial_sessions"]),
    }
    for step in v2["steps"]:
        ev = step["event"]
        res = merge_live_activity_sessions(
            la_state,
            device_id=ev["device_id"],
            device_name=ev["device_name"],
            device_color=None,
            session_id=ev["session_id"],
            event_type=ev["event_type"],
            title=ev.get("title"),
            detail=ev.get("detail"),
            agent_id=None,
            agent_name=None,
            todo_done=ev.get("todo_done"),
            todo_total=ev.get("todo_total"),
            encrypted=bool(ev.get("encrypted", False)),
            now_epoch=float(ev["now_epoch"]),
        )
        assert res.apns_event == step["expected_apns_event"]
        keys = [
            live_activity_session_key(s["device_id"], s.get("session_id"), encrypted=bool(s["encrypted"]))
            for s in res.visible_sessions
        ]
        assert keys == step["expected_visible_keys"]
        assert res.visible_sessions[0]["todo_done"] == step["expected_slot0_todo_done"]
        assert res.visible_sessions[0]["todo_total"] == step["expected_slot0_todo_total"]
        if step["expected_alert_focus"] is None:
            assert res.alert_focus is None
        else:
            assert res.alert_focus is not None
            for k, expected_v in step["expected_alert_focus"].items():
                assert res.alert_focus[k] == expected_v
        la_state["tracked_sessions"] = res.tracked_sessions

    # Vector 3: Single-session finish & interrupt keep island alive until last session finishes
    v3 = vectors["single_session_finish_and_interrupt_keep_island_alive_until_last"]
    la3: dict[str, Any] = {
        "encrypted": False,
        "pinned_device_id": v3["pinned_device_id"],
        "pinned_session_id": v3["pinned_session_id"],
        "tracked_sessions": list(v3["initial_sessions"]),
    }
    for step in v3["steps"]:
        ev = step["event"]
        res = merge_live_activity_sessions(
            la3,
            device_id=ev["device_id"],
            device_name=ev["device_name"],
            device_color=None,
            session_id=ev["session_id"],
            event_type=ev["event_type"],
            title=ev.get("title"),
            detail=None,
            agent_id=None,
            agent_name=None,
            todo_done=None,
            todo_total=None,
            encrypted=bool(ev.get("encrypted", False)),
            now_epoch=float(ev["now_epoch"]),
        )
        assert res.apns_event == step["expected_apns_event"]
        assert res.total_active_count == step["expected_remaining_count"]
        keys = [
            live_activity_session_key(s["device_id"], s.get("session_id"), encrypted=bool(s["encrypted"]))
            for s in res.visible_sessions
        ]
        assert keys == step["expected_visible_keys"]
        la3["tracked_sessions"] = res.tracked_sessions


def test_shared_contract_e2ee_redaction_vectors() -> None:
    contract = _load_contract()
    assert contract["e2ee_redaction"]["push_title"] == ENCRYPTED_PUSH_TITLE
    assert contract["e2ee_redaction"]["live_activity_title"] == ENCRYPTED_LIVE_ACTIVITY_TITLE
    assert contract["e2ee_redaction"]["generic_alerts"] == GENERIC_ENCRYPTED_ALERTS

    for vec in contract["e2ee_redaction"]["vectors"]:
        if vec["id"] == "collaborator_isolation":
            for case in vec["cases"]:
                allowed = case["actor_role"] != "collaborator" or bool(case["notify_shared_activity"])
                assert allowed is case["expected_allowed"]
            continue

        inp = vec["input"]
        exp = vec["expected"]
        opaque_ev_id = build_encrypted_event_id(inp["device_salt"], inp["raw_event_id"])
        assert opaque_ev_id == exp["event_id"]

        env = PushDeliveryEnvelope(
            job_id="job_e2ee",
            client_id="c1",
            platform="ios",
            push_token="tok_1",
            device_id=inp["device_id"],
            event_type=inp["event_type"],
            encrypted_device=True,
            title=inp["title"],
            body=inp["detail"],
            session_id=inp["session_id"],
            attempt=1,
            agent_id=inp["agent_id"],
            event_id=opaque_ev_id,
            interaction_id=inp["interaction_id"],
            interaction_role=inp["interaction_role"],
            blocking=inp["blocking"],
            todo_done=inp.get("todo_done"),
            todo_total=inp.get("todo_total"),
            detail=inp["detail"],
        )
        notice = build_notice(env)
        apns = build_apns_payload(notice)
        jpush = build_jpush_payload(notice, platform="android", registration_id="r1", job_id="job_e2ee")
        web = build_web_push_payload(notice)
        la_payload = build_apns_live_activity_payload(
            PushDeliveryEnvelope(
                job_id="job_la_e2ee",
                client_id="c1",
                platform="ios_live_activity",
                push_token="la_tok",
                device_id=inp["device_id"],
                event_type=inp["event_type"],
                encrypted_device=True,
                title=inp["title"],
                body=inp["detail"],
                session_id=inp["session_id"],
                attempt=1,
                live_activity={
                    "device_name": "Encrypted Mac",
                    "encrypted": True,
                    "title": inp["title"],
                    "detail": inp["detail"],
                    "todo_done": inp.get("todo_done", 0),
                    "todo_total": inp.get("todo_total", 0),
                    "alert": {"title": inp["title"], "body": inp["detail"], "sound": "default"},
                },
            ),
            now_unix=1_800_000_000.0,
        )

        assert apns["aps"]["alert"]["title"] == exp["push_title"]
        assert apns["aps"]["alert"]["body"] == exp["push_body"]
        assert apns["aa"]["event_id"] == exp["event_id"]
        assert web["url"] == f"/devices/{inp['device_id']}"
        assert la_payload["aps"]["content-state"]["title"] == exp["live_activity_title"]

        combined = json.dumps([apns, jpush, web, la_payload], ensure_ascii=False)
        for forbidden in exp["forbidden_substrings"]:
            assert forbidden not in combined, f"E2EE leaked {forbidden!r} in {vec['id']}"


# ---------------------------------------------------------------------------
# 2. Event-ID dedup: 2 approvals 2s apart BOTH deliver; 5x retries deliver ONCE
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_event_id_dedup_two_approvals_both_deliver_and_5x_retry_delivers_once() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _StubRepo(
        devices={"dev_1": _StubDevice(id="dev_1", user_id="u1", name="Mac Studio")},
        clients=[_StubClient(id="android-1", platform="android", push_token="reg_android_1")],
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    # 1) Two independent approvals 2s apart (same title/body, distinct event_id) -> BOTH delivered!
    ack1 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="claude:s1",
            event_id="int:dev_1:claude:s1:int_101",
            interaction_id="int_101",
            interaction_role="permission",
            blocking=True,
            title="等待审批 · Deploy",
            body="Claude Code · Mac Studio",
        ),
    )
    ack2 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="claude:s1",
            event_id="int:dev_1:claude:s1:int_102",
            interaction_id="int_102",
            interaction_role="permission",
            blocking=True,
            title="等待审批 · Deploy",
            body="Claude Code · Mac Studio",
        ),
    )
    assert ack1.queued == 1
    assert ack2.queued == 1

    # 2) Retransmit int_101 4 more times (total 5x) -> all duplicates suppressed!
    for _ in range(4):
        dup = await service.notify_from_device(
            authenticated_device_id="dev_1",
            req=PushNotificationRequest(
                device_id="dev_1",
                event_type="approval",
                session_id="claude:s1",
                event_id="int:dev_1:claude:s1:int_101",
                interaction_id="int_101",
                title="等待审批 · Deploy",
                body="Claude Code · Mac Studio",
            ),
        )
        assert dup.queued == 0

    # 3) Legacy event without event_id still falls back to 5s time-window dedup!
    leg1 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="claude:s1",
            title="Legacy Approve",
            body="Claude · Mac",
        ),
    )
    leg2 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="claude:s1",
            title="Legacy Approve",
            body="Claude · Mac",
        ),
    )
    assert leg1.queued == 1
    assert leg2.queued == 0
    await fake_redis.aclose()


# ---------------------------------------------------------------------------
# 3. Multi-session Live Activity background updates, Pinned A + B approval, single-session end
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_multi_session_live_activity_pinned_a_plus_b_approval_and_single_session_finish() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _StubRepo(
        devices={
            "dev_1": _StubDevice(id="dev_1", user_id="u1", name="Mac Studio", color="emerald"),
            "dev_2": _StubDevice(id="dev_2", user_id="u1", name="Linux Server", color="amber"),
        },
        clients=[
            _StubClient(id="iphone-1", platform="ios", push_token="apns_iphone_1"),
            _StubClient(id="ipad-1", platform="ios", push_token="apns_ipad_1"),
            _StubClient(id="android-1", platform="android", push_token="jpush_android_1"),
            _StubClient(id="web-1", platform="web", push_token='{"endpoint":"https://web.test/s"}'),
        ],
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    # Register multi-session Live Activity on iPhone with Session A pinned and running (todo 2/5).
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="iphone-1",
            activity_id="act-multi-1",
            push_token="la_tok_multi",
            device_id="dev_1",
            session_id="claude:s_a",
            title="Build Pipeline",
            todo_done=2,
            todo_total=5,
            expand_on_alerts=True,
            pinned_device_id="dev_1",
            pinned_session_id="claude:s_a",
            sessions=[
                LiveActivityTrackedSessionModel(
                    device_id="dev_1",
                    session_id="claude:s_a",
                    device_name="Mac Studio",
                    title="Build Pipeline",
                    phase="running",
                    todo_done=2,
                    todo_total=5,
                    started_at_epoch=1000.0,
                    updated_at_epoch=1005.0,
                )
            ],
            total_active_count=1,
        ),
    )

    # 1) Approval arrives on Device 2 Session B -> iPhone LA expands with alert_focus=B while A stays pinned slot 0;
    #    iPhone normal push suppressed (attached as fallback), while iPad/Android/Web ALL receive normal push!
    ack_b = await service.notify_from_device(
        authenticated_device_id="dev_2",
        req=PushNotificationRequest(
            device_id="dev_2",
            event_type="approval",
            session_id="codex:s_b",
            event_id="int:dev_2:codex:s_b:int_b1",
            interaction_id="int_b1",
            interaction_role="permission",
            blocking=True,
            agent_id="codex",
            agent_name="Codex",
            session_title="Deploy DB",
            title="等待审批 · Deploy DB",
            body="Allow migration?",
            detail="Allow migration?",
        ),
    )
    # 1 LA job (iphone-1) + 3 normal push jobs (ipad-1, android-1, web-1)
    assert ack_b.queued == 4

    jobs: list[dict[str, Any]] = []
    while True:
        j = await redis_store.pop_push_job()
        if j is None:
            break
        jobs.append(j)
    la_jobs = [j for j in jobs if j["platform"] == "ios_live_activity"]
    normal_jobs = [j for j in jobs if j["platform"] != "ios_live_activity"]
    assert len(la_jobs) == 1
    assert {j["client_id"] for j in normal_jobs} == {"ipad-1", "android-1", "web-1"}
    assert la_jobs[0]["fallback_alert_job"]["client_id"] == "iphone-1"

    la_payload = build_apns_live_activity_payload(
        PushDeliveryEnvelope(
            job_id=la_jobs[0]["job_id"],
            client_id=la_jobs[0]["client_id"],
            platform="ios_live_activity",
            push_token=la_jobs[0]["push_token"],
            device_id=la_jobs[0]["device_id"],
            event_type=la_jobs[0]["event_type"],
            encrypted_device=False,
            title=la_jobs[0]["title"],
            body=la_jobs[0]["body"],
            session_id=la_jobs[0]["session_id"],
            attempt=1,
            live_activity=la_jobs[0]["live_activity"],
        ),
        now_unix=1_800_000_000.0,
    )
    cs = la_payload["aps"]["content-state"]
    assert la_payload["aps"]["event"] == "update"
    assert len(cs["sessions"]) == 2
    assert cs["sessions"][0]["session_id"] == "claude:s_a"
    assert cs["sessions"][0]["todo_done"] == 2
    assert cs["sessions"][0]["todo_total"] == 5
    assert cs["sessions"][1]["session_id"] == "codex:s_b"
    assert cs["sessions"][1]["phase"] == "waiting_approval"
    assert cs["alert_focus"]["device_id"] == "dev_2"
    assert cs["alert_focus"]["session_id"] == "codex:s_b"
    assert cs["alert_focus"]["event_type"] == "approval"
    assert "alert" in la_payload["aps"]

    # 2) Session B resumes (`progress`) -> alert_focus clears, A stays pinned with todo 2/5 intact!
    ack_prog = await service.notify_from_device(
        authenticated_device_id="dev_2",
        req=PushNotificationRequest(
            device_id="dev_2",
            event_type="progress",
            session_id="codex:s_b",
            todo_done=1,
            todo_total=3,
            detail="Running step 1",
        ),
    )
    assert ack_prog.queued == 1
    prog_job = await redis_store.pop_push_job()
    assert prog_job is not None
    assert prog_job["live_activity"].get("alert_focus") is None
    assert prog_job["live_activity"]["sessions"][0]["session_id"] == "claude:s_a"
    assert prog_job["live_activity"]["sessions"][0]["todo_done"] == 2
    assert prog_job["live_activity"]["sessions"][0]["todo_total"] == 5

    # 3) Session B finishes (`activity`) while Session A is still running -> B removed, apns event is `update` (NOT `end`!)
    ack_b_done = await service.notify_from_device(
        authenticated_device_id="dev_2",
        req=PushNotificationRequest(
            device_id="dev_2",
            event_type="activity",
            session_id="codex:s_b",
            event_id="turn:dev_2:codex:s_b:1:activity",
            session_title="Deploy DB",
            title="回复已完成 · Deploy DB",
            body="Codex · Linux Server",
        ),
    )
    assert ack_b_done.queued == 4
    done_jobs: list[dict[str, Any]] = []
    while True:
        j = await redis_store.pop_push_job()
        if j is None:
            break
        done_jobs.append(j)
    la_done_job = next(j for j in done_jobs if j["platform"] == "ios_live_activity")
    assert la_done_job["live_activity"]["apns_event_override"] == "update"
    assert "delayed_end_after_seconds" not in la_done_job["live_activity"]
    assert len(la_done_job["live_activity"]["sessions"]) == 1
    assert la_done_job["live_activity"]["sessions"][0]["session_id"] == "claude:s_a"
    assert la_done_job["live_activity"]["total_active_count"] == 1
    # Still active in Redis!
    assert await redis_store.get_live_activity(user_id="u1", activity_id="act-multi-1") is not None

    # 4) Last remaining Session A stops (`interrupted`) -> apns event is `end`, Redis LA deleted!
    ack_a_int = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="interrupted",
            session_id="claude:s_a",
            event_id="turn:dev_1:claude:s_a:1:interrupted",
        ),
    )
    assert ack_a_int.queued == 1
    int_job = await redis_store.pop_push_job()
    assert int_job is not None
    assert int_job["live_activity"]["apns_event_override"] == "end"
    assert await redis_store.get_live_activity(user_id="u1", activity_id="act-multi-1") is None
    await fake_redis.aclose()


# ---------------------------------------------------------------------------
# 4. iOS 17.2+ Push-to-Start: single-flight, dismissal suppression, 410/429 fallback, E2EE
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_push_to_start_lifecycle_single_flight_dismissal_and_failure_fallback() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _StubRepo(
        devices={
            "dev_1": _StubDevice(id="dev_1", user_id="u1", name="Work Mac", mode_hint="normal"),
            "dev_enc": _StubDevice(id="dev_enc", user_id="u1", name="Secret Mac", mode_hint="encrypted"),
        },
        clients=[_StubClient(id="iphone-pts", platform="ios", push_token="apns_normal_pts")],
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    ttl = await service.register_live_activity_start_token(
        user_id="u1",
        req=PutLiveActivityStartTokenRequest(
            client_id="iphone-pts",
            push_to_start_token="pts_token_abc",
            apns_environment="sandbox",
            enabled=True,
            expand_on_alerts=True,
        ),
    )
    assert ttl == 30 * 86_400

    # 1) `started` triggers Push-to-Start; concurrent burst within 15s is suppressed by single-flight lock!
    ack_start1 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="started",
            session_id="claude:s1",
            event_id="turn:dev_1:claude:s1:1:started",
            agent_id="claude",
            agent_name="Claude Code",
            session_title="Implement Push-to-Start",
        ),
    )
    ack_start2 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="progress",
            session_id="claude:s1",
            todo_done=1,
            todo_total=3,
        ),
    )
    assert ack_start1.queued == 1
    assert ack_start2.queued == 0  # single-flight lock prevented duplicate Push-to-Start

    pts_job = await redis_store.pop_push_job()
    assert pts_job is not None
    assert pts_job["platform"] == "ios_live_activity"
    assert pts_job["live_activity"]["push_to_start"] is True
    assert pts_job["live_activity"]["apns_event_override"] == "start"

    # Verify APNs Push-to-Start payload + priority 10!
    apns_sender = ApnsSender(
        ApnsConfig(
            key_id="KEY1234567",
            team_id="TEAM123456",
            bundle_id="dev.agentsanywhere.v3",
            private_key_pem=_generate_p8_pem(),
            environment="production",
        ),
        clock=lambda: 1_800_000_000.0,
    )
    pts_env = PushDeliveryEnvelope(
        job_id=pts_job["job_id"],
        client_id=pts_job["client_id"],
        platform="ios_live_activity",
        push_token=pts_job["push_token"],
        device_id=pts_job["device_id"],
        event_type="started",
        encrypted_device=False,
        title=pts_job["title"],
        body=pts_job["body"],
        session_id=pts_job["session_id"],
        attempt=1,
        live_activity=pts_job["live_activity"],
    )
    url, headers, apns_body = apns_sender.build_request(pts_env)
    assert url.startswith("https://api.sandbox.push.apple.com/3/device/pts_token_abc")
    assert headers["apns-priority"] == "10"
    assert apns_body["aps"]["event"] == "start"
    assert apns_body["aps"]["attributes-type"] == "SessionActivityAttributes"
    assert apns_body["aps"]["attributes"]["device_id"] == "dev_1"
    assert apns_body["aps"]["attributes"]["session_id"] == "claude:s1"
    assert apns_body["aps"]["stale-date"] == 1_800_000_000 + 14_400
    assert "alert" not in apns_body["aps"]

    # 2) Clear inflight lock and test explicit Push-to-Start 410 failure -> deletes stale PTS token & falls back to normal push!
    await fake_redis.delete(redis_store._live_activity_pts_inflight_key("u1", "iphone-pts"))
    ack_app = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="claude:s2",
            event_id="int:dev_1:claude:s2:int_pts_1",
            title="Approve command",
            body="Claude · Work Mac",
        ),
    )
    assert ack_app.queued == 1  # PTS covers iphone-pts and carries fallback_alert_job

    class _Reject410:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            if envelope.platform == "ios_live_activity":
                raise PushTokenInvalidError("apns 410 Unregistered")

    worker = PushRetryWorker(redis_store, _Reject410())
    assert await worker.process_once(promote_due=False) is True
    # Stale Push-to-Start token was pruned!
    assert await redis_store.get_live_activity_start_token(user_id="u1", client_id="iphone-pts") is None
    # Fallback normal push was enqueued!
    fb_job = await redis_store.pop_push_job()
    assert fb_job is not None
    assert fb_job["platform"] == "ios"
    assert fb_job["client_id"] == "iphone-pts"

    # 3) Re-register PTS token, test 429 rate-limit cooldown (60s) + fallback
    await service.register_live_activity_start_token(
        user_id="u1",
        req=PutLiveActivityStartTokenRequest(
            client_id="iphone-pts",
            push_to_start_token="pts_token_429",
            expand_on_alerts=True,
        ),
    )
    await fake_redis.delete(redis_store._live_activity_pts_inflight_key("u1", "iphone-pts"))
    ack_429 = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="approval",
            session_id="claude:s3",
            event_id="int:dev_1:claude:s3:int_429",
            title="Approve 429",
        ),
    )
    assert ack_429.queued == 1

    class _RateLimit429:
        async def send(self, envelope: PushDeliveryEnvelope) -> None:
            if envelope.platform == "ios_live_activity":
                raise PushRetryableError("apns 429 TooManyRequests")

    worker_429 = PushRetryWorker(redis_store, _RateLimit429())
    assert await worker_429.process_once(promote_due=False) is True
    assert await redis_store.is_live_activity_pts_rate_limited(user_id="u1", client_id="iphone-pts") is True
    fb_429 = await redis_store.pop_push_job()
    assert fb_429 is not None and fb_429["platform"] == "ios"

    # 4) Dismissal suppression (10 min): deleting an LA with dismissed=True blocks Push-to-Start for that session!
    await fake_redis.delete(redis_store._live_activity_pts_ratelimit_key("u1", "iphone-pts"))
    await fake_redis.delete(redis_store._live_activity_pts_inflight_key("u1", "iphone-pts"))
    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="iphone-pts",
            activity_id="act-dismiss",
            push_token="tok_dismiss",
            device_id="dev_1",
            session_id="claude:s_dismiss",
        ),
    )
    removed = await service.unregister_live_activity_token(
        user_id="u1",
        activity_id="act-dismiss",
        dismissed=True,
        device_id="dev_1",
        session_id="claude:s_dismiss",
    )
    assert removed is True
    ack_dismissed = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="started",
            session_id="claude:s_dismiss",
            event_id="turn:dev_1:claude:s_dismiss:2:started",
        ),
    )
    assert ack_dismissed.queued == 0

    # 5) Encrypted device Push-to-Start strictly strips ALL plaintext!
    await fake_redis.delete(redis_store._live_activity_pts_inflight_key("u1", "iphone-pts"))
    ack_enc = await service.notify_from_device(
        authenticated_device_id="dev_enc",
        req=PushNotificationRequest(
            device_id="dev_enc",
            event_type="approval",
            session_id="secret:session_x",
            event_id="int:dev_enc:secret:session_x:int_secret",
            title="SECRET TITLE",
            body="SECRET BODY",
            session_title="SECRET SESSION",
            agent_id="claude",
            agent_name="Claude Code",
        ),
    )
    assert ack_enc.queued == 1
    assert ack_enc.content_stripped is True
    enc_pts_job = await redis_store.pop_push_job()
    assert enc_pts_job is not None
    serialized = json.dumps(enc_pts_job, ensure_ascii=False)
    for leaked in ("secret:session_x", "SECRET TITLE", "SECRET BODY", "SECRET SESSION", "int_secret", "Claude"):
        assert leaked not in serialized
    assert enc_pts_job["event_id"].startswith("enc:")
    await fake_redis.aclose()


# ---------------------------------------------------------------------------
# 5. Category preference sync, silent `question`, dynamic APNs priority, HTTP API & legacy compat
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_category_disabled_updates_la_silently_without_bypass_and_syncs_on_pref_change() -> None:
    fake_redis = FakeRedis()
    redis_store = RedisControlStore(fake_redis)
    repo = _StubRepo(
        devices={"dev_1": _StubDevice(id="dev_1", user_id="u1", name="Mac")},
        clients=[_StubClient(id="iphone-1", platform="ios", push_token="apns_iphone_1")],
    )
    service = PushService(
        repo=repo,  # type: ignore[arg-type]
        redis_store=redis_store,
        apns_live_activity_enabled=True,
        dedup_window_seconds=5,
    )

    await service.register_live_activity_token(
        user_id="u1",
        req=PutLiveActivityTokenRequest(
            client_id="iphone-1",
            activity_id="act-cat-1",
            push_token="la_tok_cat",
            device_id="dev_1",
            session_id="claude:s_cat",
            expand_on_alerts=True,
        ),
    )

    # User disables `notify_on_complete` via PUT /push/preferences -> syncs active LA immediately!
    updated = await service.set_preferences(
        user_id="u1",
        req=PutPushPreferencesRequest(notify_on_complete=False),
    )
    assert updated.notify_on_complete is False
    assert updated.notify_on_approval is True  # partial update preserved other prefs!

    stored_la = await redis_store.get_live_activity(user_id="u1", activity_id="act-cat-1")
    assert stored_la is not None
    assert stored_la["user_notify_on_complete"] is False

    # Send `activity` completion -> LA updates/ends silently (NO alert, NO sound, NO expand) AND NO normal push bypass!
    ack = await service.notify_from_device(
        authenticated_device_id="dev_1",
        req=PushNotificationRequest(
            device_id="dev_1",
            event_type="activity",
            session_id="claude:s_cat",
            event_id="turn:dev_1:claude:s_cat:1:activity",
            title="Done",
        ),
    )
    assert ack.queued == 1
    job = await redis_store.pop_push_job()
    assert job is not None
    assert job["platform"] == "ios_live_activity"
    assert "alert" not in job["live_activity"]
    assert "fallback_alert_job" not in job
    assert await redis_store.pop_push_job() is None  # NO normal push bypass!
    await fake_redis.aclose()


def test_question_silent_by_default_apns_priority_jpush_webpush_and_legacy_models() -> None:
    # 1) Non-blocking `question` payloads across APNs, JPush, Web Push
    q_env = PushDeliveryEnvelope(
        job_id="job_q1",
        client_id="cli_1",
        platform="ios",
        push_token="apns_tok_q1",
        device_id="dev_1",
        event_type="question",
        encrypted_device=False,
        title="Agent 提问 · Choose env",
        body="Codex · Mac",
        session_id="codex:s1",
        attempt=1,
        event_id="int:dev_1:codex:s1:q_1",
        interaction_id="q_1",
        interaction_role="question",
        blocking=False,
        apns_environment="sandbox",
    )
    q_notice = build_notice(q_env)
    assert q_notice.silent is True

    apns_sender = ApnsSender(
        ApnsConfig(
            key_id="KEY1234567",
            team_id="TEAM123456",
            bundle_id="dev.agentsanywhere.v3",
            private_key_pem=_generate_p8_pem(),
            environment="production",
        ),
        clock=lambda: 1_800_000_000.0,
    )
    url, headers, apns_body = apns_sender.build_request(q_env)
    assert url.startswith("https://api.sandbox.push.apple.com/")
    assert headers["apns-priority"] == "5"
    assert headers["apns-collapse-id"].startswith("aa-ev-")
    assert apns_body["aps"]["interruption-level"] == "passive"
    assert apns_body["aps"]["sound"] == LIVE_ACTIVITY_SILENT_SOUND
    assert apns_body["aa"]["event_id"] == "int:dev_1:codex:s1:q_1"
    assert apns_body["aa"]["interaction_id"] == "q_1"
    assert apns_body["aa"]["blocking"] is False

    jpush_android = build_jpush_payload(q_notice, platform="android", registration_id="reg_1", job_id="job_q1")
    an = jpush_android["notification"]["android"]
    assert an["channel_id"] == "aa_activity"
    assert an["priority"] == 0
    assert an["extras"]["aa_silent"] == "1"
    assert an["extras"]["aa_event_id"] == "int:dev_1:codex:s1:q_1"
    assert an["extras"]["aa_interaction_id"] == "q_1"
    assert an["extras"]["aa_blocking"] is False

    web_payload = build_web_push_payload(q_notice)
    assert web_payload["event_id"] == "int:dev_1:codex:s1:q_1"
    assert web_payload["tag"] == "aa-ev-int:dev_1:codex:s1:q_1"
    assert web_payload["silent"] is True

    # 2) Dynamic APNs priority for Live Activity: "5" for silent progress/started, "10" for alert/start/end
    silent_prog = PushDeliveryEnvelope(
        job_id="job_la_p",
        client_id="c1",
        platform="ios_live_activity",
        push_token="la_tok_p",
        device_id="dev_1",
        event_type="progress",
        encrypted_device=False,
        title="Working",
        body=None,
        session_id="claude:s1",
        attempt=1,
        live_activity={"device_name": "Mac", "title": "Working", "todo_done": 1, "todo_total": 4},
    )
    _, prog_headers, _ = apns_sender.build_request(silent_prog)
    assert prog_headers["apns-priority"] == "5"

    alert_prog = PushDeliveryEnvelope(
        job_id="job_la_pa",
        client_id="c1",
        platform="ios_live_activity",
        push_token="la_tok_p",
        device_id="dev_1",
        event_type="progress",
        encrypted_device=False,
        title="Working",
        body=None,
        session_id="claude:s1",
        attempt=1,
        live_activity={
            "device_name": "Mac",
            "title": "Working",
            "todo_done": 2,
            "todo_total": 4,
            "alert": {"title": "2/4 · Working", "body": "Step 2", "sound": LIVE_ACTIVITY_SILENT_SOUND},
        },
    )
    _, alert_prog_headers, _ = apns_sender.build_request(alert_prog)
    assert alert_prog_headers["apns-priority"] == "10"

    # 3) Backward-compat regression: legacy payloads omitting all new fields validate cleanly!
    legacy_pref = PutPushPreferencesRequest.model_validate({"notify_shared_activity": True})
    assert legacy_pref.notify_shared_activity is True
    assert legacy_pref.notify_on_approval is None
    legacy_mob = PutMobilePushTokenRequest.model_validate(
        {"client_id": "c_old", "platform": "ios", "push_token": "tok_old", "future_field": "ignored"}
    )
    assert legacy_mob.notifications_enabled is None
    assert legacy_mob.apns_environment is None
    legacy_la = PutLiveActivityTokenRequest.model_validate(
        {
            "client_id": "c_old",
            "activity_id": "act_old",
            "push_token": "tok_la_old",
            "device_id": "dev_1",
            "future_field": "ignored",
        }
    )
    assert legacy_la.sessions is None
    assert legacy_la.question_sound_enabled is False
    assert is_category_enabled({"notifications_enabled": True}, "approval") is True
    assert is_category_enabled({"notifications_enabled": False}, "approval") is False

    # 4) sanitize_encrypted_push_job scrubs malformed nested sessions & alert_focus!
    dirty = sanitize_encrypted_push_job(
        {
            "job_id": "j_dirty",
            "client_id": "c1",
            "platform": "ios_live_activity",
            "push_token": "tok",
            "device_id": "dev_enc",
            "event_type": "approval",
            "encrypted_device": True,
            "title": "LEAK",
            "body": "LEAK",
            "session_id": "secret_sess",
            "event_id": "int:dev_enc:secret_sess:int_secret",
            "interaction_id": "int_secret",
            "live_activity": {
                "user_id": "u1",
                "activity_id": "act_1",
                "device_name": "Mac",
                "encrypted": True,
                "sessions": [
                    {"device_id": "dev_enc", "session_id": "secret_sess", "title": "LEAK", "todo_done": 3, "todo_total": 5}
                ],
                "alert_focus": {
                    "device_id": "dev_enc",
                    "session_id": "secret_sess",
                    "event_type": "approval",
                    "title": "LEAK",
                    "detail": "LEAK",
                },
            },
        }
    )
    dumped = json.dumps(dirty, ensure_ascii=False)
    assert "LEAK" not in dumped
    assert "secret_sess" not in dumped
    assert "int_secret" not in dumped
    assert dirty["event_id"].startswith("enc:")
    assert dirty["live_activity"]["sessions"][0]["title"] == ENCRYPTED_LIVE_ACTIVITY_TITLE
    assert dirty["live_activity"]["alert_focus"]["title"] == ENCRYPTED_LIVE_ACTIVITY_TITLE


@pytest.mark.asyncio
async def test_push_http_endpoints_start_token_dismissed_and_client_prefs(app, http_client) -> None:
    reg = (
        await http_client.post(
            "/auth/register",
            json={"email": "pts-http@example.test", "password": "password-1234", "display_name": "PTS User"},
        )
    ).json()
    hdr = {"Authorization": f"Bearer {reg['access_token']}"}

    # Register mobile push token with per-client prefs & sandbox apns_environment
    put_tok = await http_client.put(
        "/push/token",
        headers=hdr,
        json={
            "client_id": "ios_pts_cli",
            "platform": "ios",
            "push_token": "apns_dev_tok_1",
            "notifications_enabled": True,
            "notify_on_complete": False,
            "apns_environment": "sandbox",
        },
    )
    assert put_tok.status_code == 200

    # Register Push-to-Start token
    put_pts = await http_client.put(
        "/push/live-activity-start-token",
        headers=hdr,
        json={
            "client_id": "ios_pts_cli",
            "push_to_start_token": "pts_tok_http_1",
            "apns_environment": "sandbox",
            "enabled": True,
            "expand_on_approval": True,
            "expand_on_question": True,
            "question_sound_enabled": False,
        },
    )
    assert put_pts.status_code == 200
    assert put_pts.json()["ok"] is True
    assert put_pts.json()["ttl_seconds"] == 30 * 86_400

    # Partial preferences update preserves unspecified fields
    put_pref = await http_client.put(
        "/push/preferences",
        headers=hdr,
        json={"notify_on_question": False},
    )
    assert put_pref.status_code == 200
    assert put_pref.json() == {
        "notify_shared_activity": False,
        "notify_on_approval": True,
        "notify_on_question": False,
        "notify_on_complete": True,
        "notify_on_error": True,
        "notify_sound": True,
    }

    # Delete Push-to-Start token explicitly
    del_pts = await http_client.delete(
        "/push/live-activity-start-token",
        headers=hdr,
        params={"client_id": "ios_pts_cli"},
    )
    assert del_pts.status_code == 200
    assert del_pts.json() == {"ok": True, "removed": True}

    # Re-register PTS token, then DELETE /push/token (sign-out) must also clean up PTS token!
    await http_client.put(
        "/push/live-activity-start-token",
        headers=hdr,
        json={"client_id": "ios_pts_cli", "push_to_start_token": "pts_tok_http_2"},
    )
    del_tok = await http_client.delete("/push/token", headers=hdr, params={"client_id": "ios_pts_cli"})
    assert del_tok.status_code == 200
    assert del_tok.json() == {"ok": True, "removed": True}

    del_pts_after = await http_client.delete(
        "/push/live-activity-start-token",
        headers=hdr,
        params={"client_id": "ios_pts_cli"},
    )
    assert del_pts_after.status_code == 200
    assert del_pts_after.json() == {"ok": True, "removed": False}
