"""Row dataclasses and row-mapping helpers for ``aa.chat.v1`` (`chat_*` tables)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from sqlalchemy.exc import IntegrityError

from aa_control.core.chat_models import (
    ERR_HANDLE_TAKEN,
    ERR_SESSION_ALREADY_IN_ROOM,
)
from aa_control.core.errors import ConflictError


@dataclass(frozen=True)
class ChatRoomRow:
    id: str
    kind: str
    title: str
    encryption: str
    owner_user_id: str
    has_external_humans: bool
    epoch: int
    roster_version: int
    next_seq: int
    leader_participant_id: str | None
    busy_delivery_policy: str
    paused: bool
    pause_reason: str | None
    max_auto_hops: int
    current_auto_hops: int
    ext_json: str | None
    created_at: str
    updated_at: str
    archived_at: str | None


@dataclass(frozen=True)
class ChatParticipantRow:
    id: str
    room_id: str
    kind: str
    handle: str
    display_name: str
    role: str
    user_id: str | None
    email: str | None
    avatar_url: str | None
    device_id: str | None
    device_name: str | None
    device_color: str | None
    session_id: str | None
    agent_id: str | None
    agent_name: str | None
    cwd: str | None
    subject_owner_user_id: str | None
    added_by_user_id: str | None
    activity: str
    activity_updated_at: str | None
    last_delivered_seq: int
    last_roster_version: int
    last_session_epoch: int
    joined_at: str
    removed_at: str | None


@dataclass(frozen=True)
class ChatEventRow:
    id: str
    room_id: str
    epoch: int
    seq: int
    kind: str
    payload_json: str
    client_msg_id: str | None
    created_at: str


@dataclass(frozen=True)
class ChatDeliveryRow:
    id: str
    room_id: str
    event_id: str
    event_seq: int
    target_participant_id: str
    role: str
    requested_policy: str
    status: str
    error_code: str | None
    error_message: str | None
    created_at: str
    updated_at: str


@dataclass(frozen=True)
class ChatReadCursorRow:
    room_id: str
    user_id: str
    last_read_seq: int
    updated_at: str


@dataclass(frozen=True)
class ChatInviteRow:
    id: str
    room_id: str
    created_by_user_id: str
    token_hash: str
    invitee_email: str | None
    expires_at: int
    accepted_by_user_id: str | None
    accepted_at: str | None
    revoked_at: str | None
    created_at: str


@dataclass(frozen=True)
class ChatWakeStateRow:
    room_id: str
    participant_id: str
    wake_id: str
    active_event_id: str
    active_event_seq: int
    role: str
    posted_since_wake: bool
    nudged: bool
    updated_at: str


def to_room(row: Any) -> ChatRoomRow:
    return ChatRoomRow(
        id=str(row["id"]),
        kind=str(row["kind"]),
        title=str(row["title"]),
        encryption=str(row["encryption"]),
        owner_user_id=str(row["owner_user_id"]),
        has_external_humans=bool(row["has_external_humans"]),
        epoch=int(row["epoch"]),
        roster_version=int(row["roster_version"]),
        next_seq=int(row["next_seq"]),
        leader_participant_id=row["leader_participant_id"],
        busy_delivery_policy=str(row["busy_delivery_policy"]),
        paused=bool(row["paused"]),
        pause_reason=row["pause_reason"],
        max_auto_hops=int(row["max_auto_hops"]),
        current_auto_hops=int(row["current_auto_hops"]),
        ext_json=row["ext_json"],
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
        archived_at=row["archived_at"],
    )


def to_participant(row: Any) -> ChatParticipantRow:
    return ChatParticipantRow(
        id=str(row["id"]),
        room_id=str(row["room_id"]),
        kind=str(row["kind"]),
        handle=str(row["handle"]),
        display_name=str(row["display_name"]),
        role=str(row["role"]),
        user_id=row["user_id"],
        email=row["email"],
        avatar_url=row["avatar_url"],
        device_id=row["device_id"],
        device_name=row["device_name"],
        device_color=row["device_color"],
        session_id=row["session_id"],
        agent_id=row["agent_id"],
        agent_name=row["agent_name"],
        cwd=row["cwd"],
        subject_owner_user_id=row["subject_owner_user_id"],
        added_by_user_id=row["added_by_user_id"],
        activity=str(row["activity"]),
        activity_updated_at=row["activity_updated_at"],
        last_delivered_seq=int(row["last_delivered_seq"]),
        last_roster_version=int(row["last_roster_version"]),
        last_session_epoch=int(row["last_session_epoch"]),
        joined_at=str(row["joined_at"]),
        removed_at=row["removed_at"],
    )


def to_event(row: Any) -> ChatEventRow:
    return ChatEventRow(
        id=str(row["id"]),
        room_id=str(row["room_id"]),
        epoch=int(row["epoch"]),
        seq=int(row["seq"]),
        kind=str(row["kind"]),
        payload_json=str(row["payload_json"]),
        client_msg_id=row["client_msg_id"],
        created_at=str(row["created_at"]),
    )


def to_delivery(row: Any) -> ChatDeliveryRow:
    return ChatDeliveryRow(
        id=str(row["id"]),
        room_id=str(row["room_id"]),
        event_id=str(row["event_id"]),
        event_seq=int(row["event_seq"]),
        target_participant_id=str(row["target_participant_id"]),
        role=str(row["role"]),
        requested_policy=str(row["requested_policy"]),
        status=str(row["status"]),
        error_code=row["error_code"],
        error_message=row["error_message"],
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def to_cursor(row: Any) -> ChatReadCursorRow:
    return ChatReadCursorRow(
        room_id=str(row["room_id"]),
        user_id=str(row["user_id"]),
        last_read_seq=int(row["last_read_seq"]),
        updated_at=str(row["updated_at"]),
    )


def to_invite(row: Any) -> ChatInviteRow:
    return ChatInviteRow(
        id=str(row["id"]),
        room_id=str(row["room_id"]),
        created_by_user_id=str(row["created_by_user_id"]),
        token_hash=str(row["token_hash"]),
        invitee_email=row["invitee_email"],
        expires_at=int(row["expires_at"]),
        accepted_by_user_id=row["accepted_by_user_id"],
        accepted_at=row["accepted_at"],
        revoked_at=row["revoked_at"],
        created_at=str(row["created_at"]),
    )


def to_wake(row: Any) -> ChatWakeStateRow:
    return ChatWakeStateRow(
        room_id=str(row["room_id"]),
        participant_id=str(row["participant_id"]),
        wake_id=str(row["wake_id"]),
        active_event_id=str(row["active_event_id"]),
        active_event_seq=int(row["active_event_seq"]),
        role=str(row["role"]),
        posted_since_wake=bool(row["posted_since_wake"]),
        nudged=bool(row["nudged"]),
        updated_at=str(row["updated_at"]),
    )


def classify_participant_integrity_error(exc: IntegrityError) -> ConflictError:
    msg = str(exc.orig or exc).lower()
    if "agent_session" in msg or ("device_id" in msg and "session_id" in msg):
        return ConflictError(
            "session is already a member of another active room",
            code=ERR_SESSION_ALREADY_IN_ROOM,
        )
    if "handle" in msg:
        return ConflictError("participant handle is already taken in this room", code=ERR_HANDLE_TAKEN)
    return ConflictError("participant already exists in this room", code="conflict")
