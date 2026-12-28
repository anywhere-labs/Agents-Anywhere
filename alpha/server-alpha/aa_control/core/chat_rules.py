"""Pure chat domain rules. No I/O and no transport-specific models."""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from typing import Literal

from pydantic import BaseModel

from aa_control.core import chat_models as m
from aa_control.core.errors import ConflictError, NotFoundError, ValidationError


class Member(BaseModel):
    id: str
    room_id: str
    kind: m.ParticipantKind
    handle: str
    display_name: str
    role: m.ParticipantRole
    joined_at: str
    user_id: str | None = None
    avatar_url: str | None = None
    device_id: str | None = None
    device_name: str | None = None
    device_color: str | None = None
    session_id: str | None = None
    agent_id: str | None = None
    agent_name: str | None = None
    cwd: str | None = None
    subject_owner_user_id: str | None = None
    added_by_user_id: str | None = None
    activity: m.ParticipantActivity
    activity_updated_at: str | None = None
    activity_revision: int | None = None
    activity_detail: str | None = None
    last_artifact_id: str | None = None
    last_delivered_seq: int = 0
    last_roster_version: int = 0
    aap_epoch: str | None = None
    request_hash: str | None = None


class Receipt(m.Delivery):
    """Internal only. Always project to Delivery before crossing a transport boundary."""

    aap_client_msg_id: str | None = None
    aap_queue_id: str | None = None
    aap_item_id: str | None = None
    lease_token: str | None = None
    lease_until: int | None = None
    dispatched_at: str | None = None
    finished_at: str | None = None
    has_final_reply: bool | None = None
    initiator_id: str | None = None
    last_revision: int | None = None
    nudged_at: str | None = None
    next_attempt_at: int | None = None
    created_at: str


class SessionInfo(BaseModel):
    id: str
    agent_id: str
    agent_name: str
    title: str
    cwd: str | None = None
    status: Literal["idle", "running", "waiting_interaction", "error"]
    send: bool
    steer: bool
    queue: bool
    interrupt: bool


class Acceptance(BaseModel):
    outcome: Literal["started", "steered", "queued"]
    turn_id: str | None = None
    item_id: str | None = None
    queue_id: str | None = None


class DeviceError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def fingerprint(*items) -> str:
    return hashlib.sha256(
        json.dumps(items, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()


def check_request(original, actual):
    if original and original != actual:
        raise ConflictError("request key already used", code="aa.chat.v1.request_conflict")


def clean(value: str, length: int = 32) -> str:
    result = value.strip()
    if not result or len(result) > length or any(ord(ch) < 32 for ch in result):
        raise ValidationError(f"expected 1..{length} printable characters")
    return result


def handle_for(name: str, taken: set[str], explicit: str | None = None, prefix="a") -> str:
    if explicit is not None:
        h = explicit.strip().removeprefix("@").lower()
        if not m.HANDLE_RE.fullmatch(h) or h in ("human", "self"):
            raise ValidationError("invalid group handle")
        if h in taken:
            raise ConflictError("handle in use", code=m.ERR_HANDLE_TAKEN)
        return h
    word = next(
        (
            w.lower()
            for w in name.split()
            if re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]{0,9}", w) and w.lower() not in ("human", "self")
        ),
        None,
    )
    if word and word not in taken:
        return word
    return next(f"{prefix}{i}" for i in range(1, len(taken) + 2) if f"{prefix}{i}" not in taken)


def member_by_id(members, pid):
    for p in members:
        if p.id == pid:
            return p
    raise NotFoundError("participant is not in this room", code=m.ERR_PARTICIPANT_NOT_FOUND)


def normalize_parts(parts: list[m.MessagePart], members: list[Member], *, parse_handles=False):
    if not parts or len(parts) > 256 or sum(len(p.model_dump_json()) for p in parts) > 65536:
        raise ValidationError("invalid message size")
    out = []
    targets = {}
    by_handle = {p.handle: p for p in members}

    def mention(p):
        targets[p.id] = p
        out.append(
            m.MessagePart(
                type="mention",
                mention=m.MentionPartPayload(
                    participant_id=p.id, handle=p.handle, display_name=p.display_name, kind=p.kind
                ),
            )
        )

    def text(t):
        if t:
            out.append(m.MessagePart(type="text", text=m.TextPartPayload(text=t)))

    for part in parts:
        if part.mention:
            mention(member_by_id(members, part.mention.participant_id))
        elif part.text and parse_handles:
            raw = part.text.text
            start = 0
            for match in re.finditer(
                r"(?<![\w@.-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})(?![a-zA-Z0-9_-])", raw
            ):
                if p := by_handle.get(match[1].lower()):
                    text(raw[start : match.start()])
                    mention(p)
                    start = match.end()
            text(raw[start:])
        else:
            out.append(part)
    if not any(not p.text or p.text.text.strip() for p in out):
        raise ValidationError("empty message")
    return out, list(targets.values())


def preview(parts, *, prompt=False):
    return "".join(
        p.text.text
        if p.text
        else "@" + (p.mention.handle if prompt else p.mention.display_name)
        if p.mention
        else "[附件]"
        if p.attachment
        else "[引用]"
        for p in parts
    ).strip()


def routes(room, sender, members, mentions):
    orch = room.orchestration
    if orch.paused:
        return []
    targets = [(p, "primary") for p in mentions if p.kind == "agent" and p.id != sender.id]
    if sender.kind == "human" and orch.leader_participant_id:
        leader = member_by_id(members, orch.leader_participant_id)
        if leader not in mentions:
            targets.append((leader, "leader_cc" if targets else "primary"))
    return targets


def expired(timestamp: str | None, now: datetime) -> bool:
    return bool(timestamp and datetime.fromisoformat(timestamp) <= now)


class Change(BaseModel):
    room_id: str
    room: bool = False
    artifacts: bool = False
    roster: bool = False
    acl: bool = False
    cursor: bool = False
    members: list[str] = []
    events: list[str] = []
    deliveries: list[str] = []

    @property
    def dirty(self):
        return (
            self.room
            or self.artifacts
            or self.roster
            or self.acl
            or self.cursor
            or self.members
            or self.events
            or self.deliveries
        )
