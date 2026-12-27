"""Cross-platform golden vector tests for ``alpha/contracts/aa-chat-v1/``.

Validates:
1. Every fixture in ``reducer-vectors.json`` and ``projector-vectors.json`` conforms to the
   canonical Pydantic Tagged Envelope models in ``aa_control.core.chat_models``.
2. Reference implementations of ``reduce_room_state`` and ``project_human_timeline`` match
   100% of deterministic expected outputs across all vectors.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from aa_control.core.chat_models import (
    ChatEvent,
    Delivery,
    Participant,
    ReadCursor,
    Room,
    RoomSnapshotPayload,
    RoomWatchFrame,
    ViewerRoomCapabilities,
)

CONTRACTS_DIR = Path(__file__).resolve().parents[2] / "contracts" / "aa-chat-v1"


def _load_json(filename: str) -> dict[str, Any]:
    path = CONTRACTS_DIR / filename
    assert path.exists(), f"missing contract vector file: {path}"
    return json.loads(path.read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# Reference Pure Room Reducer: reduce_room_state(state, frame)
# ---------------------------------------------------------------------------


class RoomState:
    def __init__(
        self,
        *,
        room: Room,
        participants: list[Participant],
        events: list[ChatEvent],
        deliveries: list[Delivery],
        read_cursor: ReadCursor | None,
        viewer_capabilities: ViewerRoomCapabilities | None,
        has_more_before: bool,
    ) -> None:
        self.room: Room = room
        self.participants: dict[str, Participant] = {p.id: p for p in participants}
        self.events: dict[str, ChatEvent] = {e.id: e for e in events}
        self.deliveries: dict[str, Delivery] = {d.id: d for d in deliveries}
        self.read_cursor: ReadCursor | None = read_cursor
        self.viewer_capabilities: ViewerRoomCapabilities | None = viewer_capabilities
        self.has_more_before: bool = has_more_before

    @classmethod
    def from_snapshot(cls, snapshot: RoomSnapshotPayload) -> RoomState:
        return cls(
            room=snapshot.room,
            participants=snapshot.participants,
            events=snapshot.events,
            deliveries=snapshot.deliveries,
            read_cursor=snapshot.read_cursor,
            viewer_capabilities=snapshot.viewer_capabilities,
            has_more_before=snapshot.has_more_before,
        )

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> RoomState:
        return cls(
            room=Room.model_validate(raw["room"]),
            participants=[Participant.model_validate(p) for p in raw.get("participants", [])],
            events=[ChatEvent.model_validate(e) for e in raw.get("events", [])],
            deliveries=[Delivery.model_validate(d) for d in raw.get("deliveries", [])],
            read_cursor=ReadCursor.model_validate(raw["read_cursor"]) if raw.get("read_cursor") else None,
            viewer_capabilities=(
                ViewerRoomCapabilities.model_validate(raw["viewer_capabilities"])
                if raw.get("viewer_capabilities")
                else None
            ),
            has_more_before=bool(raw.get("has_more_before", False)),
        )

    def sorted_events(self) -> list[ChatEvent]:
        return sorted(self.events.values(), key=lambda e: (e.seq, e.id))

    def viewer_can_answer_inline(self, event_id: str) -> bool:
        ev = self.events.get(event_id)
        if ev is None or ev.interaction is None:
            return False
        ix = ev.interaction
        if ix.status != "pending" or not ix.can_answer_inline:
            return False
        if self.viewer_capabilities is None:
            return False
        return ix.device_id in self.viewer_capabilities.accessible_device_ids

    def viewer_can_open_native(self, participant_id: str) -> bool:
        part = self.participants.get(participant_id)
        if part is None or part.subject.aap_session is None or self.viewer_capabilities is None:
            return False
        return part.subject.aap_session.device_id in self.viewer_capabilities.accessible_device_ids


def reduce_room_state(state: RoomState, frame: RoomWatchFrame) -> RoomState:
    if frame.type == "snapshot":
        assert frame.snapshot is not None
        return RoomState.from_snapshot(frame.snapshot)
    if frame.type == "room_upsert" and frame.room is not None:
        state.room = frame.room
    elif frame.type == "participant_upsert" and frame.participant is not None:
        prev=state.participants.get(frame.participant.id)
        if not prev or frame.participant.activity_revision>=prev.activity_revision:
            state.participants[frame.participant.id] = frame.participant
    elif frame.type == "participant_removed" and frame.participant_id is not None:
        state.participants.pop(frame.participant_id, None)
    elif frame.type == "event_upsert" and frame.event is not None:
        old = state.events.get(frame.event.id)
        if state.has_more_before and old is None and state.events:
            if frame.event.seq < min(e.seq for e in state.events.values()):
                return state  # Only list_events may extend a partial window backwards.
        if old and old.interaction and frame.event.interaction and old.interaction.version > frame.event.interaction.version:
            return state
        if old and old.message and old.message.artifact and old.message.artifact.archived_at:
            return state  # Archiving is terminal, including on a delayed older page.
        state.events[frame.event.id] = frame.event
    elif frame.type == "delivery_upsert" and frame.delivery is not None:
        prev_delivery=state.deliveries.get(frame.delivery.id)
        if not prev_delivery or frame.delivery.version>=prev_delivery.version:
            state.deliveries[frame.delivery.id] = frame.delivery
    elif frame.type == "cursor_upsert" and frame.read_cursor is not None:
        state.read_cursor = frame.read_cursor
    elif frame.type == "viewer_capabilities_upsert" and frame.viewer_capabilities is not None:
        state.viewer_capabilities = frame.viewer_capabilities
        # Revoke cached card access immediately, even before the replacement snapshot.
        for ev in state.events.values():
            ix = ev.interaction
            if ix and ix.device_id not in frame.viewer_capabilities.accessible_device_ids:
                ix.can_open_interaction = False
                ix.device_id = ix.session_id = ix.interaction_id = ""
    elif frame.type == "heartbeat":
        pass
    return state


# ---------------------------------------------------------------------------
# Reference Pure Timeline Projector: project_human_timeline(events, viewer_user_id)
# ---------------------------------------------------------------------------


def _flush_notice_run(run: list[ChatEvent], viewer_user_id: str) -> dict[str, Any]:
    actor_order: list[str] = []
    actor_groups_map: dict[str, dict[str, Any]] = {}
    for ev in run:
        assert ev.notice is not None
        n = ev.notice
        if n.actor_user_id not in actor_groups_map:
            actor_order.append(n.actor_user_id)
            is_self = n.actor_user_id == viewer_user_id
            actor_groups_map[n.actor_user_id] = {
                "actor_user_id": n.actor_user_id,
                "actor_label": "你" if is_self else n.actor_display_name,
                "is_self": is_self,
                "_seen_targets": set(),
                "targets": [],
            }
        grp = actor_groups_map[n.actor_user_id]
        if n.target_participant_id not in grp["_seen_targets"]:
            grp["_seen_targets"].add(n.target_participant_id)
            grp["targets"].append(
                {
                    "participant_id": n.target_participant_id,
                    "handle": n.target_handle,
                    "display_name": n.target_display_name,
                }
            )
    actor_groups = [
        {k: v for k, v in actor_groups_map[uid].items() if k != "_seen_targets"}
        for uid in actor_order
    ]
    return {
        "kind": "collapsed_private_chat_notice",
        "event_ids": [ev.id for ev in run],
        "first_seq": run[0].seq,
        "last_seq": run[-1].seq,
        "count": len(run),
        "actor_groups": actor_groups,
    }


def project_human_timeline(events: list[ChatEvent], viewer_user_id: str) -> list[dict[str, Any]]:
    ordered = sorted(events, key=lambda e: (e.seq, e.id))
    rows: list[dict[str, Any]] = []
    notice_run: list[ChatEvent] = []

    def _flush() -> None:
        if notice_run:
            rows.append(_flush_notice_run(notice_run, viewer_user_id))
            notice_run.clear()

    for ev in ordered:
        if ev.kind == "notice" and ev.notice is not None and ev.notice.notice_type == "private_chat":
            notice_run.append(ev)
            continue
        _flush()
        if ev.kind == "message":
            assert ev.message is not None
            rows.append(
                {
                    "kind": "message",
                    "event_id": ev.id,
                    "seq": ev.seq,
                    "_sender": ev.message.sender_participant_id,
                }
            )
        elif ev.kind == "interaction":
            rows.append({"kind": "interaction", "event_id": ev.id, "seq": ev.seq})
        elif ev.kind == "system":
            rows.append({"kind": "system", "event_id": ev.id, "seq": ev.seq})
        else:
            rows.append({"kind": ev.kind, "event_id": ev.id, "seq": ev.seq})
    _flush()

    # Compute IM message bubble group_position (`single | first | middle | last`).
    for idx, row in enumerate(rows):
        if row["kind"] != "message":
            continue
        sender = row["_sender"]
        same_prev = idx > 0 and rows[idx - 1]["kind"] == "message" and rows[idx - 1]["_sender"] == sender
        same_next = idx + 1 < len(rows) and rows[idx + 1]["kind"] == "message" and rows[idx + 1]["_sender"] == sender
        if same_prev and same_next:
            pos = "middle"
        elif same_prev:
            pos = "last"
        elif same_next:
            pos = "first"
        else:
            pos = "single"
        row["group_position"] = pos

    for row in rows:
        row.pop("_sender", None)
    return rows


# ---------------------------------------------------------------------------
# Parametrized Vector Assertions
# ---------------------------------------------------------------------------

REDUCER_DOC = _load_json("reducer-vectors.json")
PROJECTOR_DOC = _load_json("projector-vectors.json")


@pytest.mark.parametrize("vector", REDUCER_DOC["vectors"], ids=lambda v: v["id"])
def test_reducer_golden_vector(vector: dict[str, Any]) -> None:
    state = RoomState.from_dict(vector["initial_state"])
    for raw_frame in vector["frames"]:
        frame = RoomWatchFrame.model_validate(raw_frame)
        state = reduce_room_state(state, frame)

    exp = vector["expected"]
    if "room_id" in exp:
        assert state.room.id == exp["room_id"]
    if "participant_ids" in exp:
        assert list(state.participants.keys()) == exp["participant_ids"]
    if "participant_activities" in exp:
        for pid, act in exp["participant_activities"].items():
            assert state.participants[pid].activity == act
    if "event_seqs" in exp:
        assert [e.seq for e in state.sorted_events()] == exp["event_seqs"]
    if "event_ids" in exp:
        assert [e.id for e in state.sorted_events()] == exp["event_ids"]
    for eid, archived_at in exp.get("artifact_archived_at", {}).items():
        assert state.events[eid].message.artifact.archived_at == archived_at
    if "interaction_statuses" in exp:
        for eid, st in exp["interaction_statuses"].items():
            assert state.events[eid].interaction is not None
            assert state.events[eid].interaction.status == st
    for eid, code in exp.get("interaction_result_codes", {}).items():
        assert state.events[eid].interaction.result_code == code
    for eid, allowed in exp.get("can_open_interaction", {}).items():
        assert state.events[eid].interaction.can_open_interaction is allowed
    if "delivery_statuses" in exp:
        for did, st in exp["delivery_statuses"].items():
            assert state.deliveries[did].status == st
    for did,publication in exp.get("publication",{}).items():
        assert state.deliveries[did].completion.publication==publication
    if "read_cursor_seq" in exp:
        assert state.read_cursor is not None
        assert state.read_cursor.last_read_seq == exp["read_cursor_seq"]
    if "accessible_device_ids" in exp:
        assert state.viewer_capabilities is not None
        assert state.viewer_capabilities.accessible_device_ids == exp["accessible_device_ids"]
    if "has_more_before" in exp:
        assert state.has_more_before is exp["has_more_before"]
    if "derived_viewer_can_answer_inline" in exp:
        for eid, can_ans in exp["derived_viewer_can_answer_inline"].items():
            assert state.viewer_can_answer_inline(eid) is can_ans
    if "derived_viewer_can_open_native" in exp:
        for pid, can_open in exp["derived_viewer_can_open_native"].items():
            assert state.viewer_can_open_native(pid) is can_open


@pytest.mark.parametrize("vector", PROJECTOR_DOC["vectors"], ids=lambda v: v["id"])
def test_projector_golden_vector(vector: dict[str, Any]) -> None:
    events = [ChatEvent.model_validate(raw) for raw in vector["events"]]
    projected = project_human_timeline(events, viewer_user_id=vector["viewer_user_id"])
    assert projected == vector["expected_rows"]
