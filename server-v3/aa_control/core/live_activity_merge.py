"""Pure multi-session Live Activity merging, priority ordering, alert focus, and channel policy helpers.

Aligned 1:1 with `contracts/aa-v3/notifications-and-live-activity.json` so `server-v3`, `connector-v3`,
`web-v3`, `ios-v3`, and `android-v3` agree on every deterministic edge case.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from aa_control.core.push import (
    DEFAULT_NORMAL_TITLES,
    ENCRYPTED_LIVE_ACTIVITY_TITLE,
    LIVE_ACTIVITY_ONLY_EVENTS,
)

MAX_VISIBLE_LIVE_ACTIVITY_SESSIONS = 3
MAX_TRACKED_LIVE_ACTIVITY_SESSIONS = 12
LIVE_ACTIVITY_PRIORITY_TIERS: tuple[str, ...] = (
    "pinned",
    "waiting_approval",
    "waiting_question",
    "last_opened",
    "running",
)
VALID_LIVE_ACTIVITY_PHASES: frozenset[str] = frozenset(
    {"running", "waiting_approval", "waiting_question", "completed", "error"}
)
TERMINAL_LIVE_ACTIVITY_PHASES: frozenset[str] = frozenset({"completed", "error"})


def _truncate_text(raw: str, limit: int) -> str:
    cleaned = " ".join(raw.replace("\r\n", "\n").splitlines()).strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: max(1, limit - 1)] + "…"


def live_activity_session_key(
    device_id: str,
    session_id: str | None,
    *,
    encrypted: bool = False,
) -> str:
    """Stable identifier for one tracked session row inside a multi-session Live Activity."""
    if encrypted or not session_id:
        return f"{device_id}:encrypted"
    return f"{device_id}:{session_id}"


def normalize_phase(raw: str | None) -> str:
    cleaned = (raw or "").strip()
    if cleaned in VALID_LIVE_ACTIVITY_PHASES:
        return cleaned
    return "running"


def event_type_to_phase(event_type: str) -> str:
    if event_type == "approval":
        return "waiting_approval"
    if event_type == "question":
        return "waiting_question"
    if event_type == "error":
        return "error"
    if event_type in ("activity", "interrupted"):
        return "completed"
    return "running"


def sanitize_tracked_session(
    raw: Mapping[str, Any],
    *,
    force_encrypted: bool = False,
) -> dict[str, Any]:
    """Normalize and strictly enforce the E2EE redline on one tracked session dict."""
    device_id = str(raw.get("device_id") or "").strip()
    device_name = _truncate_text(str(raw.get("device_name") or "").strip() or "工作设备", 40)
    raw_color = raw.get("device_color")
    device_color = str(raw_color).strip() if isinstance(raw_color, str) and raw_color.strip() else None
    encrypted = force_encrypted or bool(raw.get("encrypted"))
    phase = normalize_phase(str(raw.get("phase") or "running"))
    started_at = float(raw.get("started_at_epoch") or 0.0)
    updated_at = float(raw.get("updated_at_epoch") or started_at or 0.0)
    raw_last_opened = raw.get("last_opened_at_epoch")
    last_opened = float(raw_last_opened) if isinstance(raw_last_opened, (int, float)) else None

    if encrypted:
        return {
            "device_id": device_id,
            "device_name": device_name,
            "device_color": device_color,
            "session_id": None,
            "agent_id": None,
            "agent_name": None,
            "title": ENCRYPTED_LIVE_ACTIVITY_TITLE,
            "detail": None,
            "phase": phase,
            "todo_done": 0,
            "todo_total": 0,
            "started_at_epoch": started_at,
            "updated_at_epoch": updated_at,
            "last_opened_at_epoch": last_opened,
            "encrypted": True,
        }

    raw_sess = raw.get("session_id")
    session_id = str(raw_sess).strip() if isinstance(raw_sess, str) and raw_sess.strip() else None
    raw_agent_id = raw.get("agent_id")
    agent_id = str(raw_agent_id).strip() if isinstance(raw_agent_id, str) and raw_agent_id.strip() else None
    raw_agent_name = raw.get("agent_name")
    agent_name = (
        _truncate_text(str(raw_agent_name).strip(), 32)
        if isinstance(raw_agent_name, str) and raw_agent_name.strip()
        else None
    )
    raw_title = str(raw.get("title") or "").strip()
    title = _truncate_text(raw_title or "正在处理对话", 80)
    raw_detail = raw.get("detail")
    detail = (
        _truncate_text(str(raw_detail).strip(), 100)
        if isinstance(raw_detail, str) and raw_detail.strip()
        else None
    )
    todo_total = max(0, int(raw.get("todo_total") or 0))
    raw_done = max(0, int(raw.get("todo_done") or 0))
    todo_done = min(raw_done, todo_total) if todo_total > 0 else 0

    return {
        "device_id": device_id,
        "device_name": device_name,
        "device_color": device_color,
        "session_id": session_id,
        "agent_id": agent_id,
        "agent_name": agent_name,
        "title": title,
        "detail": detail,
        "phase": phase,
        "todo_done": todo_done,
        "todo_total": todo_total,
        "started_at_epoch": started_at,
        "updated_at_epoch": updated_at,
        "last_opened_at_epoch": last_opened,
        "encrypted": False,
    }


def _priority_sort_key(
    item: dict[str, Any],
    *,
    pinned_key: str | None,
) -> tuple[int, float, float, str]:
    """5-tier deterministic sort key (lower tuple sorts first):
    0: pinned
    1: waiting_approval
    2: waiting_question
    3: last_opened_at_epoch present (descending)
    4: other running (updated_at_epoch descending)
    """
    key = live_activity_session_key(
        item["device_id"],
        item.get("session_id"),
        encrypted=bool(item.get("encrypted")),
    )
    phase = str(item.get("phase") or "running")
    updated_at = float(item.get("updated_at_epoch") or 0.0)
    last_opened = item.get("last_opened_at_epoch")
    last_opened_val = float(last_opened) if isinstance(last_opened, (int, float)) else None

    if pinned_key is not None and key == pinned_key:
        tier = 0
        primary_ts = -updated_at
    elif phase == "waiting_approval":
        tier = 1
        primary_ts = -updated_at
    elif phase == "waiting_question":
        tier = 2
        primary_ts = -updated_at
    elif last_opened_val is not None:
        tier = 3
        primary_ts = -last_opened_val
    else:
        tier = 4
        primary_ts = -updated_at
    return (tier, primary_ts, -updated_at, key)


def _deduplicate_sessions(
    sessions: Sequence[dict[str, Any]],
    *,
    pinned_key: str | None,
) -> list[dict[str, Any]]:
    """Deduplicate by canonical session key (collapsing encrypted sessions per device to highest priority)."""
    best_by_key: dict[str, dict[str, Any]] = {}
    for item in sessions:
        if not item.get("device_id"):
            continue
        key = live_activity_session_key(
            item["device_id"],
            item.get("session_id"),
            encrypted=bool(item.get("encrypted")),
        )
        existing = best_by_key.get(key)
        if existing is None or _priority_sort_key(item, pinned_key=pinned_key) < _priority_sort_key(
            existing, pinned_key=pinned_key
        ):
            best_by_key[key] = item
    return list(best_by_key.values())


def to_apns_session_item(
    item: Mapping[str, Any],
    *,
    compact: bool = False,
) -> dict[str, Any]:
    """Project one tracked session into the lean APNs `SessionActivityState.sessions[]` wire format."""
    encrypted = bool(item.get("encrypted"))
    phase = normalize_phase(str(item.get("phase") or "running"))
    if encrypted:
        return {
            "device_id": str(item.get("device_id") or ""),
            "device_name": str(item.get("device_name") or ""),
            "device_color": item.get("device_color"),
            "session_id": None,
            "agent_id": None,
            "agent_name": None,
            "title": ENCRYPTED_LIVE_ACTIVITY_TITLE,
            "detail": None,
            "phase": phase,
            "todo_done": 0,
            "todo_total": 0,
            "started_at_epoch": float(item.get("started_at_epoch") or 0.0),
            "encrypted": True,
        }
    title = str(item.get("title") or "").strip() or "正在处理对话"
    if compact:
        title = _truncate_text(title, 48)
    todo_total = max(0, int(item.get("todo_total") or 0))
    todo_done = max(0, min(int(item.get("todo_done") or 0), todo_total)) if todo_total > 0 else 0
    return {
        "device_id": str(item.get("device_id") or ""),
        "device_name": str(item.get("device_name") or ""),
        "device_color": item.get("device_color"),
        "session_id": item.get("session_id"),
        "agent_id": item.get("agent_id"),
        "agent_name": item.get("agent_name"),
        "title": title,
        "detail": None if compact else item.get("detail"),
        "phase": phase,
        "todo_done": todo_done,
        "todo_total": todo_total,
        "started_at_epoch": float(item.get("started_at_epoch") or 0.0),
        "encrypted": False,
    }


def build_alert_focus(session: Mapping[str, Any]) -> dict[str, Any]:
    """Build the transient `alert_focus` payload targeting a waiting non-primary session."""
    encrypted = bool(session.get("encrypted"))
    phase = normalize_phase(str(session.get("phase") or "running"))
    event_type = "approval" if phase == "waiting_approval" else "question"
    if encrypted:
        return {
            "device_id": str(session.get("device_id") or ""),
            "session_id": None,
            "event_type": event_type,
            "title": ENCRYPTED_LIVE_ACTIVITY_TITLE,
            "detail": None,
            "encrypted": True,
        }
    return {
        "device_id": str(session.get("device_id") or ""),
        "session_id": session.get("session_id"),
        "event_type": event_type,
        "title": _truncate_text(str(session.get("title") or "").strip() or DEFAULT_NORMAL_TITLES[event_type], 80),
        "detail": (
            _truncate_text(str(session.get("detail") or "").strip(), 100)
            if isinstance(session.get("detail"), str) and str(session.get("detail")).strip()
            else None
        ),
        "encrypted": False,
    }


@dataclass(frozen=True, slots=True)
class LiveActivityOrderedView:
    visible_sessions: list[dict[str, Any]]
    ordered_tracked: list[dict[str, Any]]
    total_active_count: int
    overflow_count: int
    alert_focus: dict[str, Any] | None


def order_live_activity_sessions(
    sessions: Sequence[Mapping[str, Any]],
    *,
    pinned_device_id: str | None = None,
    pinned_session_id: str | None = None,
    force_encrypted: bool = False,
    max_visible: int = MAX_VISIBLE_LIVE_ACTIVITY_SESSIONS,
) -> LiveActivityOrderedView:
    """Order active sessions into the canonical 5-tier priority list and compute `alert_focus`."""
    pinned_key: str | None = None
    if pinned_device_id:
        pinned_key = live_activity_session_key(
            pinned_device_id,
            pinned_session_id,
            encrypted=force_encrypted or not bool(pinned_session_id),
        )

    sanitized = [
        sanitize_tracked_session(s, force_encrypted=force_encrypted)
        for s in sessions
        if isinstance(s, Mapping) and str(s.get("device_id") or "").strip()
    ]
    # Keep non-terminal active sessions (plus pinned if still tracked).
    eligible = [
        s
        for s in sanitized
        if s["phase"] not in TERMINAL_LIVE_ACTIVITY_PHASES
        or (
            pinned_key is not None
            and live_activity_session_key(s["device_id"], s.get("session_id"), encrypted=bool(s["encrypted"]))
            == pinned_key
        )
    ]
    deduped = _deduplicate_sessions(eligible, pinned_key=pinned_key)
    ordered = sorted(deduped, key=lambda item: _priority_sort_key(item, pinned_key=pinned_key))
    capped_tracked = ordered[:MAX_TRACKED_LIVE_ACTIVITY_SESSIONS]
    total_active = len(deduped)
    visible_raw = capped_tracked[: max(0, max_visible)]
    is_multi = len(visible_raw) > 1
    visible_apns = [to_apns_session_item(s, compact=is_multi) for s in visible_raw]
    overflow = max(0, total_active - len(visible_apns))

    alert_focus: dict[str, Any] | None = None
    if pinned_key is not None and visible_raw:
        primary_key = live_activity_session_key(
            visible_raw[0]["device_id"],
            visible_raw[0].get("session_id"),
            encrypted=bool(visible_raw[0]["encrypted"]),
        )
        if primary_key == pinned_key:
            for candidate in capped_tracked[1:]:
                if candidate["phase"] in ("waiting_approval", "waiting_question"):
                    alert_focus = build_alert_focus(candidate)
                    break

    return LiveActivityOrderedView(
        visible_sessions=visible_apns,
        ordered_tracked=capped_tracked,
        total_active_count=total_active,
        overflow_count=overflow,
        alert_focus=alert_focus,
    )


@dataclass(frozen=True, slots=True)
class LiveActivityMergeResult:
    tracked_sessions: list[dict[str, Any]]
    visible_sessions: list[dict[str, Any]]
    total_active_count: int
    overflow_count: int
    alert_focus: dict[str, Any] | None
    apns_event: str
    is_terminal_empty: bool
    primary: dict[str, Any] | None


def merge_live_activity_sessions(
    la_record: Mapping[str, Any],
    *,
    device_id: str,
    device_name: str,
    device_color: str | None,
    session_id: str | None,
    event_type: str,
    title: str | None,
    detail: str | None,
    agent_id: str | None,
    agent_name: str | None,
    todo_done: int | None,
    todo_total: int | None,
    encrypted: bool,
    now_epoch: float,
) -> LiveActivityMergeResult:
    """Merge an incoming device/session event into a multi-session Live Activity record.

    - Active events (`started`, `progress`, `approval`, `question`): upsert target session with updated phase/metadata.
    - Terminal events (`activity`, `error`, `interrupted`): remove target session; emit `"update"` if other active
      sessions remain, or `"end"` only when the last active session exits (`remaining == 0`).
    """
    la_encrypted = bool(la_record.get("encrypted"))
    effective_event_encrypted = la_encrypted or encrypted
    pinned_device_id = (
        str(la_record["pinned_device_id"]).strip()
        if isinstance(la_record.get("pinned_device_id"), str) and str(la_record["pinned_device_id"]).strip()
        else None
    )
    pinned_session_id = (
        None
        if la_encrypted
        else (
            str(la_record["pinned_session_id"]).strip()
            if isinstance(la_record.get("pinned_session_id"), str) and str(la_record["pinned_session_id"]).strip()
            else None
        )
    )

    existing_raw = la_record.get("tracked_sessions")
    if not isinstance(existing_raw, list):
        existing_raw = la_record.get("sessions") if isinstance(la_record.get("sessions"), list) else []

    by_key: dict[str, dict[str, Any]] = {}
    for row in existing_raw:
        if not isinstance(row, Mapping) or not str(row.get("device_id") or "").strip():
            continue
        clean = sanitize_tracked_session(row, force_encrypted=la_encrypted)
        row_key = live_activity_session_key(
            clean["device_id"],
            clean.get("session_id"),
            encrypted=bool(clean["encrypted"]),
        )
        by_key[row_key] = clean

    target_key = live_activity_session_key(
        device_id,
        None if effective_event_encrypted else session_id,
        encrypted=effective_event_encrypted,
    )

    if event_type in ("activity", "error", "interrupted"):
        by_key.pop(target_key, None)
        # If pinned session itself just finished/interrupted, drop it from active sessions too
        # (pinned_key no longer pins a finished session in the remaining active set).
        remaining_pinned_dev = pinned_device_id
        remaining_pinned_sess = pinned_session_id
        if pinned_device_id is not None:
            p_key = live_activity_session_key(
                pinned_device_id,
                pinned_session_id,
                encrypted=la_encrypted or not bool(pinned_session_id),
            )
            if p_key == target_key:
                remaining_pinned_dev = None
                remaining_pinned_sess = None

        ordered = order_live_activity_sessions(
            list(by_key.values()),
            pinned_device_id=remaining_pinned_dev,
            pinned_session_id=remaining_pinned_sess,
            force_encrypted=la_encrypted,
        )
        is_empty = ordered.total_active_count == 0
        return LiveActivityMergeResult(
            tracked_sessions=ordered.ordered_tracked,
            visible_sessions=ordered.visible_sessions,
            total_active_count=ordered.total_active_count,
            overflow_count=ordered.overflow_count,
            alert_focus=ordered.alert_focus,
            apns_event="end" if is_empty else "update",
            is_terminal_empty=is_empty,
            primary=ordered.visible_sessions[0] if ordered.visible_sessions else None,
        )

    prev = by_key.get(target_key)
    new_phase = event_type_to_phase(event_type)
    prev_started = float(prev.get("started_at_epoch") or 0.0) if prev else 0.0
    prev_done = int(prev.get("todo_done") or 0) if prev else 0
    prev_total = int(prev.get("todo_total") or 0) if prev else 0

    if effective_event_encrypted:
        merged_done = 0
        merged_total = 0
        merged_title: str | None = ENCRYPTED_LIVE_ACTIVITY_TITLE
        merged_detail: str | None = None
        merged_agent_id: str | None = None
        merged_agent_name: str | None = None
    else:
        if event_type == "started":
            merged_done = 0
            merged_total = 0
        elif todo_total is not None:
            merged_total = max(0, todo_total)
            raw_done = todo_done if todo_done is not None else prev_done
            merged_done = max(0, min(raw_done, merged_total)) if merged_total > 0 else 0
        elif todo_done is not None:
            merged_done = max(0, todo_done)
            merged_total = max(prev_total, merged_done)
        else:
            merged_done = prev_done
            merged_total = prev_total

        merged_title = (title or "").strip() or (str(prev.get("title") or "").strip() if prev else "") or None
        merged_detail = (detail or "").strip() or (str(prev.get("detail") or "").strip() if prev and event_type != "started" else "") or None
        merged_agent_id = (agent_id or "").strip() or (prev.get("agent_id") if prev else None)
        merged_agent_name = (agent_name or "").strip() or (prev.get("agent_name") if prev else None)

    updated_entry = sanitize_tracked_session(
        {
            "device_id": device_id,
            "device_name": device_name or (prev.get("device_name") if prev else "") or "工作设备",
            "device_color": device_color or (prev.get("device_color") if prev else None),
            "session_id": None if effective_event_encrypted else session_id,
            "agent_id": merged_agent_id,
            "agent_name": merged_agent_name,
            "title": merged_title,
            "detail": merged_detail,
            "phase": new_phase,
            "todo_done": merged_done,
            "todo_total": merged_total,
            "started_at_epoch": prev_started if prev_started > 0 else now_epoch,
            "updated_at_epoch": now_epoch,
            "last_opened_at_epoch": prev.get("last_opened_at_epoch") if prev else None,
            "encrypted": effective_event_encrypted,
        },
        force_encrypted=la_encrypted,
    )
    by_key[target_key] = updated_entry

    ordered = order_live_activity_sessions(
        list(by_key.values()),
        pinned_device_id=pinned_device_id,
        pinned_session_id=pinned_session_id,
        force_encrypted=la_encrypted,
    )
    return LiveActivityMergeResult(
        tracked_sessions=ordered.ordered_tracked,
        visible_sessions=ordered.visible_sessions,
        total_active_count=ordered.total_active_count,
        overflow_count=ordered.overflow_count,
        alert_focus=ordered.alert_focus,
        apns_event="update",
        is_terminal_empty=False,
        primary=ordered.visible_sessions[0] if ordered.visible_sessions else None,
    )


def is_category_enabled(prefs: Mapping[str, Any], event_type: str) -> bool:
    """Check whether alert notifications are enabled for the given canonical event_type."""
    if event_type in LIVE_ACTIVITY_ONLY_EVENTS:
        return False
    if prefs.get("notifications_enabled") is False:
        return False
    if event_type == "approval":
        return bool(prefs.get("notify_on_approval", True))
    if event_type == "question":
        return bool(prefs.get("notify_on_question", True))
    if event_type == "activity":
        return bool(prefs.get("notify_on_complete", True))
    if event_type == "error":
        return bool(prefs.get("notify_on_error", True))
    return False


def evaluate_channel_policy(
    *,
    event_type: str,
    app_in_foreground: bool,
    viewing_target_session: bool,
    only_when_background: bool,
    notifications_enabled: bool,
    category_enabled: bool,
    sound_enabled: bool,
    question_sound_enabled: bool = False,
    has_active_live_activity: bool = False,
    live_activity_expand_enabled: bool = False,
) -> dict[str, bool]:
    """Pure channel & foreground/background routing decision matching the SSOT contract."""
    if event_type in LIVE_ACTIVITY_ONLY_EVENTS:
        return {
            "show_banner": False,
            "play_sound": False,
            "expand_live_activity": False,
            "allow_silent_status_update": True,
            "fallback_normal_push": False,
        }

    if not notifications_enabled or not category_enabled:
        return {
            "show_banner": False,
            "play_sound": False,
            "expand_live_activity": False,
            "allow_silent_status_update": True,
            "fallback_normal_push": False,
        }

    if app_in_foreground and viewing_target_session:
        return {
            "show_banner": False,
            "play_sound": False,
            "expand_live_activity": False,
            "allow_silent_status_update": True,
            "fallback_normal_push": False,
        }

    if app_in_foreground and only_when_background:
        return {
            "show_banner": False,
            "play_sound": False,
            "expand_live_activity": False,
            "allow_silent_status_update": True,
            "fallback_normal_push": False,
        }

    want_sound = (question_sound_enabled and sound_enabled) if event_type == "question" else sound_enabled
    if has_active_live_activity and live_activity_expand_enabled:
        return {
            "show_banner": False,
            "play_sound": want_sound,
            "expand_live_activity": True,
            "allow_silent_status_update": True,
            "fallback_normal_push": True,
        }

    return {
        "show_banner": True,
        "play_sound": want_sound,
        "expand_live_activity": False,
        "allow_silent_status_update": True,
        "fallback_normal_push": False,
    }
