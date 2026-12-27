"""Dedicated async SQLAlchemy repository for ``aa.chat.v1`` (`chat_*` tables).

Composes ``ChatEventsRepositoryMixin`` for events & deliveries, while owning rooms,
participants, read cursors, invites, and atomic 1-shot post-turn wake states.
"""

from __future__ import annotations

import secrets
from collections.abc import Sequence
from typing import Any

from sqlalchemy import and_, case, delete, desc, func, insert, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.chat_events_repository import ChatEventsRepositoryMixin
from aa_control.infra.db.repos.chat_rows import (
    ChatDeliveryRow,
    ChatEventRow,
    ChatInviteRow,
    ChatParticipantRow,
    ChatReadCursorRow,
    ChatRoomRow,
    ChatWakeStateRow,
    classify_participant_integrity_error,
    to_cursor,
    to_delivery,
    to_invite,
    to_participant,
    to_room,
    to_wake,
)

__all__ = [
    "ChatDeliveryRow",
    "ChatEventRow",
    "ChatInviteRow",
    "ChatParticipantRow",
    "ChatReadCursorRow",
    "ChatRepository",
    "ChatRoomRow",
    "ChatWakeStateRow",
]


class ChatRepository(ChatEventsRepositoryMixin):
    """Async PostgreSQL & SQLite 3.35+ compatible repository for ``aa.chat.v1``."""

    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine

    # ------------------------------------------------------------------
    # Rooms
    # ------------------------------------------------------------------

    async def create_room(
        self,
        *,
        title: str,
        owner_user_id: str,
        kind: str = "group",
        busy_delivery_policy: str = "queue",
        max_auto_hops: int = 20,
    ) -> ChatRoomRow:
        room_id = f"rm_{secrets.token_hex(12)}"
        now = utc_now_iso()
        tbl = schema.chat_rooms
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(tbl).values(
                    id=room_id,
                    kind=kind,
                    title=title,
                    encryption="none",
                    owner_user_id=owner_user_id,
                    has_external_humans=False,
                    epoch=1,
                    roster_version=1,
                    next_seq=1,
                    leader_participant_id=None,
                    busy_delivery_policy=busy_delivery_policy,
                    paused=False,
                    pause_reason=None,
                    max_auto_hops=max_auto_hops,
                    current_auto_hops=0,
                    ext_json=None,
                    created_at=now,
                    updated_at=now,
                    archived_at=None,
                )
            )
            res = await conn.execute(select(tbl).where(tbl.c.id == room_id))
            return to_room(res.mappings().one())

    async def get_room(self, room_id: str) -> ChatRoomRow | None:
        tbl = schema.chat_rooms
        async with self._engine.connect() as conn:
            res = await conn.execute(select(tbl).where(tbl.c.id == room_id))
            row = res.mappings().first()
            return to_room(row) if row is not None else None

    async def list_rooms_for_user(
        self,
        user_id: str,
        *,
        include_archived: bool = False,
    ) -> list[ChatRoomRow]:
        rooms = schema.chat_rooms
        parts = schema.chat_participants
        stmt = (
            select(rooms)
            .join(parts, parts.c.room_id == rooms.c.id)
            .where(
                parts.c.kind == "human",
                parts.c.user_id == user_id,
                parts.c.removed_at.is_(None),
            )
            .order_by(desc(rooms.c.updated_at))
        )
        if not include_archived:
            stmt = stmt.where(rooms.c.archived_at.is_(None))
        async with self._engine.connect() as conn:
            res = await conn.execute(stmt)
            return [to_room(r) for r in res.mappings().all()]

    async def update_room(
        self,
        room_id: str,
        *,
        title: str | None = None,
        archived: bool | None = None,
        leader_participant_id: str | None = None,
        clear_leader: bool = False,
        busy_delivery_policy: str | None = None,
        paused: bool | None = None,
        pause_reason: str | None = None,
        clear_pause_reason: bool = False,
        max_auto_hops: int | None = None,
        current_auto_hops: int | None = None,
        increment_roster_version: bool = False,
        has_external_humans: bool | None = None,
    ) -> ChatRoomRow | None:
        tbl = schema.chat_rooms
        now = utc_now_iso()
        values: dict[str, Any] = {"updated_at": now}
        if title is not None:
            values["title"] = title
        if archived is True:
            values["archived_at"] = now
        elif archived is False:
            values["archived_at"] = None
        if clear_leader:
            values["leader_participant_id"] = None
        elif leader_participant_id is not None:
            values["leader_participant_id"] = leader_participant_id
        if busy_delivery_policy is not None:
            values["busy_delivery_policy"] = busy_delivery_policy
        if paused is not None:
            values["paused"] = paused
        if clear_pause_reason:
            values["pause_reason"] = None
        elif pause_reason is not None:
            values["pause_reason"] = pause_reason
        if max_auto_hops is not None:
            values["max_auto_hops"] = max_auto_hops
        if current_auto_hops is not None:
            values["current_auto_hops"] = current_auto_hops
        if increment_roster_version:
            values["roster_version"] = tbl.c.roster_version + 1
        if has_external_humans is not None:
            values["has_external_humans"] = has_external_humans
        async with self._engine.begin() as conn:
            res = await conn.execute(update(tbl).where(tbl.c.id == room_id).values(**values))
            if res.rowcount == 0:
                return None
            out = await conn.execute(select(tbl).where(tbl.c.id == room_id))
            row = out.mappings().first()
            return to_room(row) if row is not None else None

    async def delete_room(self, room_id: str) -> bool:
        tbl = schema.chat_rooms
        async with self._engine.begin() as conn:
            res = await conn.execute(delete(tbl).where(tbl.c.id == room_id))
            return bool(res.rowcount and res.rowcount > 0)

    # ------------------------------------------------------------------
    # Participants
    # ------------------------------------------------------------------

    async def add_human_participant(
        self,
        *,
        room_id: str,
        user_id: str,
        handle: str,
        display_name: str,
        role: str,
        email: str | None = None,
        avatar_url: str | None = None,
        bump_roster: bool = False,
    ) -> ChatParticipantRow:
        pid = f"pt_{secrets.token_hex(12)}"
        now = utc_now_iso()
        parts = schema.chat_participants
        rooms = schema.chat_rooms
        try:
            async with self._engine.begin() as conn:
                await conn.execute(
                    insert(parts).values(
                        id=pid,
                        room_id=room_id,
                        kind="human",
                        handle=handle,
                        display_name=display_name,
                        role=role,
                        user_id=user_id,
                        email=email,
                        avatar_url=avatar_url,
                        activity="idle",
                        activity_updated_at=now,
                        joined_at=now,
                        removed_at=None,
                    )
                )
                human_count_res = await conn.execute(
                    select(func.count())
                    .select_from(parts)
                    .where(
                        parts.c.room_id == room_id,
                        parts.c.kind == "human",
                        parts.c.removed_at.is_(None),
                    )
                )
                human_count = int(human_count_res.scalar() or 0)
                room_vals: dict[str, Any] = {
                    "has_external_humans": human_count > 1,
                    "updated_at": now,
                }
                if bump_roster:
                    room_vals["roster_version"] = rooms.c.roster_version + 1
                await conn.execute(update(rooms).where(rooms.c.id == room_id).values(**room_vals))
                res = await conn.execute(select(parts).where(parts.c.id == pid))
                return to_participant(res.mappings().one())
        except IntegrityError as exc:
            raise classify_participant_integrity_error(exc) from exc

    async def add_agent_participant(
        self,
        *,
        room_id: str,
        handle: str,
        display_name: str,
        device_id: str,
        device_name: str,
        device_color: str | None,
        session_id: str,
        agent_id: str,
        agent_name: str,
        cwd: str | None,
        subject_owner_user_id: str,
        added_by_user_id: str,
        activity: str = "idle",
        bump_roster: bool = True,
    ) -> ChatParticipantRow:
        pid = f"pt_{secrets.token_hex(12)}"
        now = utc_now_iso()
        parts = schema.chat_participants
        rooms = schema.chat_rooms
        try:
            async with self._engine.begin() as conn:
                await conn.execute(
                    insert(parts).values(
                        id=pid,
                        room_id=room_id,
                        kind="agent",
                        handle=handle,
                        display_name=display_name,
                        role="member",
                        device_id=device_id,
                        device_name=device_name,
                        device_color=device_color,
                        session_id=session_id,
                        agent_id=agent_id,
                        agent_name=agent_name,
                        cwd=cwd,
                        subject_owner_user_id=subject_owner_user_id,
                        added_by_user_id=added_by_user_id,
                        activity=activity,
                        activity_updated_at=now,
                        last_delivered_seq=0,
                        last_roster_version=0,
                        last_session_epoch=0,
                        joined_at=now,
                        removed_at=None,
                    )
                )
                room_vals: dict[str, Any] = {"updated_at": now}
                if bump_roster:
                    room_vals["roster_version"] = rooms.c.roster_version + 1
                await conn.execute(update(rooms).where(rooms.c.id == room_id).values(**room_vals))
                res = await conn.execute(select(parts).where(parts.c.id == pid))
                return to_participant(res.mappings().one())
        except IntegrityError as exc:
            raise classify_participant_integrity_error(exc) from exc

    async def list_active_participants(self, room_id: str) -> list[ChatParticipantRow]:
        tbl = schema.chat_participants
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl)
                .where(tbl.c.room_id == room_id, tbl.c.removed_at.is_(None))
                .order_by(tbl.c.joined_at.asc(), tbl.c.id.asc())
            )
            return [to_participant(r) for r in res.mappings().all()]

    async def get_participant(self, participant_id: str) -> ChatParticipantRow | None:
        tbl = schema.chat_participants
        async with self._engine.connect() as conn:
            res = await conn.execute(select(tbl).where(tbl.c.id == participant_id))
            row = res.mappings().first()
            return to_participant(row) if row is not None else None

    async def get_active_human_participant(self, room_id: str, user_id: str) -> ChatParticipantRow | None:
        tbl = schema.chat_participants
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl).where(
                    tbl.c.room_id == room_id,
                    tbl.c.kind == "human",
                    tbl.c.user_id == user_id,
                    tbl.c.removed_at.is_(None),
                )
            )
            row = res.mappings().first()
            return to_participant(row) if row is not None else None

    async def get_active_agent_by_session(
        self,
        *,
        device_id: str,
        session_id: str,
    ) -> ChatParticipantRow | None:
        tbl = schema.chat_participants
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl).where(
                    tbl.c.kind == "agent",
                    tbl.c.device_id == device_id,
                    tbl.c.session_id == session_id,
                    tbl.c.removed_at.is_(None),
                )
            )
            row = res.mappings().first()
            return to_participant(row) if row is not None else None

    async def list_active_agents_for_device(self, device_id: str) -> list[ChatParticipantRow]:
        tbl = schema.chat_participants
        rooms = schema.chat_rooms
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl)
                .join(rooms, rooms.c.id == tbl.c.room_id)
                .where(
                    tbl.c.kind == "agent",
                    tbl.c.device_id == device_id,
                    tbl.c.removed_at.is_(None),
                    rooms.c.archived_at.is_(None),
                )
            )
            return [to_participant(r) for r in res.mappings().all()]

    async def list_active_room_ids_for_device(self, device_id: str) -> list[str]:
        tbl = schema.chat_participants
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl.c.room_id)
                .distinct()
                .where(
                    tbl.c.kind == "agent",
                    tbl.c.device_id == device_id,
                    tbl.c.removed_at.is_(None),
                )
            )
            return [str(r[0]) for r in res.all()]

    async def list_active_human_user_ids(self, room_id: str) -> list[str]:
        tbl = schema.chat_participants
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl.c.user_id).where(
                    tbl.c.room_id == room_id,
                    tbl.c.kind == "human",
                    tbl.c.user_id.is_not(None),
                    tbl.c.removed_at.is_(None),
                )
            )
            return [str(r[0]) for r in res.all() if r[0]]

    async def remove_participants_cascade(
        self,
        *,
        room_id: str,
        participant_ids: Sequence[str],
    ) -> tuple[list[ChatParticipantRow], list[ChatDeliveryRow], ChatRoomRow | None]:
        """Soft-remove one or more participants, cancel their unfinished deliveries, delete wake states,
        clear leader if removed, recompute ``has_external_humans``, and bump ``roster_version``."""
        pids = list(dict.fromkeys(p for p in participant_ids if p))
        if not pids:
            return [], [], await self.get_room(room_id)
        now = utc_now_iso()
        parts = schema.chat_participants
        rooms = schema.chat_rooms
        dlvs = schema.chat_deliveries
        wakes = schema.chat_wake_states
        unfinished = ("pending", "deferred", "offline_queued")
        async with self._engine.begin() as conn:
            existing_res = await conn.execute(
                select(parts).where(
                    parts.c.room_id == room_id,
                    parts.c.id.in_(pids),
                    parts.c.removed_at.is_(None),
                )
            )
            removed_rows = [to_participant(r) for r in existing_res.mappings().all()]
            removed_ids = [r.id for r in removed_rows]
            if not removed_ids:
                room_res = await conn.execute(select(rooms).where(rooms.c.id == room_id))
                rm = room_res.mappings().first()
                return [], [], (to_room(rm) if rm is not None else None)

            await conn.execute(
                update(parts)
                .where(parts.c.room_id == room_id, parts.c.id.in_(removed_ids))
                .values(removed_at=now)
            )
            dlv_select = await conn.execute(
                select(dlvs).where(
                    dlvs.c.room_id == room_id,
                    dlvs.c.target_participant_id.in_(removed_ids),
                    dlvs.c.status.in_(unfinished),
                )
            )
            to_cancel_ids = [str(r["id"]) for r in dlv_select.mappings().all()]
            cancelled_dlvs: list[ChatDeliveryRow] = []
            if to_cancel_ids:
                await conn.execute(
                    update(dlvs)
                    .where(dlvs.c.id.in_(to_cancel_ids))
                    .values(status="cancelled", updated_at=now)
                )
                c_res = await conn.execute(select(dlvs).where(dlvs.c.id.in_(to_cancel_ids)))
                cancelled_dlvs = [to_delivery(r) for r in c_res.mappings().all()]

            await conn.execute(
                delete(wakes).where(
                    wakes.c.room_id == room_id,
                    wakes.c.participant_id.in_(removed_ids),
                )
            )

            human_count_res = await conn.execute(
                select(func.count())
                .select_from(parts)
                .where(
                    parts.c.room_id == room_id,
                    parts.c.kind == "human",
                    parts.c.removed_at.is_(None),
                )
            )
            human_count = int(human_count_res.scalar() or 0)
            room_res = await conn.execute(select(rooms).where(rooms.c.id == room_id))
            cur_room = room_res.mappings().first()
            room_vals: dict[str, Any] = {
                "has_external_humans": human_count > 1,
                "roster_version": rooms.c.roster_version + 1,
                "updated_at": now,
            }
            if cur_room is not None and cur_room["leader_participant_id"] in removed_ids:
                room_vals["leader_participant_id"] = None
            await conn.execute(update(rooms).where(rooms.c.id == room_id).values(**room_vals))
            updated_room_res = await conn.execute(select(rooms).where(rooms.c.id == room_id))
            updated_room_map = updated_room_res.mappings().first()
            return (
                removed_rows,
                cancelled_dlvs,
                to_room(updated_room_map) if updated_room_map is not None else None,
            )

    async def update_participant_activity(
        self,
        participant_id: str,
        *,
        activity: str,
    ) -> ChatParticipantRow | None:
        tbl = schema.chat_participants
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.id == participant_id, tbl.c.removed_at.is_(None))
                .values(activity=activity, activity_updated_at=now)
            )
            if res.rowcount == 0:
                return None
            out = await conn.execute(select(tbl).where(tbl.c.id == participant_id))
            row = out.mappings().first()
            return to_participant(row) if row is not None else None

    async def update_participant_delivery_cursors(
        self,
        participant_id: str,
        *,
        last_delivered_seq: int,
        last_roster_version: int,
        last_session_epoch: int,
    ) -> ChatParticipantRow | None:
        tbl = schema.chat_participants
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.id == participant_id)
                .values(
                    last_delivered_seq=case(
                        (tbl.c.last_delivered_seq < last_delivered_seq, last_delivered_seq),
                        else_=tbl.c.last_delivered_seq,
                    ),
                    last_roster_version=last_roster_version,
                    last_session_epoch=last_session_epoch,
                )
            )
            if res.rowcount == 0:
                return None
            out = await conn.execute(select(tbl).where(tbl.c.id == participant_id))
            row = out.mappings().first()
            return to_participant(row) if row is not None else None

    # ------------------------------------------------------------------
    # Read Cursors
    # ------------------------------------------------------------------

    async def get_read_cursor(self, room_id: str, user_id: str) -> ChatReadCursorRow:
        tbl = schema.chat_read_cursors
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl).where(and_(tbl.c.room_id == room_id, tbl.c.user_id == user_id))
            )
            row = res.mappings().first()
            if row is not None:
                return to_cursor(row)
        return ChatReadCursorRow(room_id=room_id, user_id=user_id, last_read_seq=0, updated_at=utc_now_iso())

    async def set_read_cursor_monotonic(
        self,
        *,
        room_id: str,
        user_id: str,
        last_read_seq: int,
    ) -> ChatReadCursorRow:
        tbl = schema.chat_read_cursors
        now = utc_now_iso()
        target_seq = max(0, int(last_read_seq))
        async with self._engine.begin() as conn:
            existing_res = await conn.execute(
                select(tbl).where(and_(tbl.c.room_id == room_id, tbl.c.user_id == user_id))
            )
            existing = existing_res.mappings().first()
            if existing is None:
                await conn.execute(
                    insert(tbl).values(
                        room_id=room_id,
                        user_id=user_id,
                        last_read_seq=target_seq,
                        updated_at=now,
                    )
                )
                return ChatReadCursorRow(
                    room_id=room_id,
                    user_id=user_id,
                    last_read_seq=target_seq,
                    updated_at=now,
                )
            next_val = max(int(existing["last_read_seq"]), target_seq)
            if next_val != int(existing["last_read_seq"]):
                await conn.execute(
                    update(tbl)
                    .where(and_(tbl.c.room_id == room_id, tbl.c.user_id == user_id))
                    .values(last_read_seq=next_val, updated_at=now)
                )
                return ChatReadCursorRow(
                    room_id=room_id,
                    user_id=user_id,
                    last_read_seq=next_val,
                    updated_at=now,
                )
            return to_cursor(existing)

    # ------------------------------------------------------------------
    # Invites
    # ------------------------------------------------------------------

    async def create_invite(
        self,
        *,
        room_id: str,
        created_by_user_id: str,
        token_hash: str,
        invitee_email: str | None,
        expires_at: int,
    ) -> ChatInviteRow:
        invite_id = f"cinv_{secrets.token_hex(12)}"
        now = utc_now_iso()
        tbl = schema.chat_invites
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(tbl).values(
                    id=invite_id,
                    room_id=room_id,
                    created_by_user_id=created_by_user_id,
                    token_hash=token_hash,
                    invitee_email=invitee_email,
                    expires_at=expires_at,
                    accepted_by_user_id=None,
                    accepted_at=None,
                    revoked_at=None,
                    created_at=now,
                )
            )
            return ChatInviteRow(
                id=invite_id,
                room_id=room_id,
                created_by_user_id=created_by_user_id,
                token_hash=token_hash,
                invitee_email=invitee_email,
                expires_at=expires_at,
                accepted_by_user_id=None,
                accepted_at=None,
                revoked_at=None,
                created_at=now,
            )

    async def list_invites(self, room_id: str) -> list[ChatInviteRow]:
        tbl = schema.chat_invites
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl)
                .where(tbl.c.room_id == room_id, tbl.c.revoked_at.is_(None))
                .order_by(tbl.c.created_at.desc())
            )
            return [to_invite(r) for r in res.mappings().all()]

    async def get_invite_by_token_hash(self, token_hash: str) -> ChatInviteRow | None:
        tbl = schema.chat_invites
        async with self._engine.connect() as conn:
            res = await conn.execute(select(tbl).where(tbl.c.token_hash == token_hash))
            row = res.mappings().first()
            return to_invite(row) if row is not None else None

    async def revoke_invite(self, *, room_id: str, invite_id: str) -> bool:
        tbl = schema.chat_invites
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.id == invite_id, tbl.c.room_id == room_id, tbl.c.revoked_at.is_(None))
                .values(revoked_at=now)
            )
            return bool(res.rowcount and res.rowcount > 0)

    async def mark_invite_accepted(self, *, invite_id: str, user_id: str) -> None:
        tbl = schema.chat_invites
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                update(tbl)
                .where(tbl.c.id == invite_id, tbl.c.accepted_at.is_(None))
                .values(accepted_by_user_id=user_id, accepted_at=now)
            )

    # ------------------------------------------------------------------
    # Wake States (atomic multi-worker 1-shot Post-Turn Nudge)
    # ------------------------------------------------------------------

    async def upsert_wake_state(
        self,
        *,
        room_id: str,
        participant_id: str,
        active_event_id: str,
        active_event_seq: int,
        role: str,
    ) -> ChatWakeStateRow:
        tbl = schema.chat_wake_states
        wake_id = f"wk_{secrets.token_hex(10)}"
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                delete(tbl).where(
                    and_(tbl.c.room_id == room_id, tbl.c.participant_id == participant_id)
                )
            )
            await conn.execute(
                insert(tbl).values(
                    room_id=room_id,
                    participant_id=participant_id,
                    wake_id=wake_id,
                    active_event_id=active_event_id,
                    active_event_seq=active_event_seq,
                    role=role,
                    posted_since_wake=False,
                    nudged=False,
                    updated_at=now,
                )
            )
            return ChatWakeStateRow(
                room_id=room_id,
                participant_id=participant_id,
                wake_id=wake_id,
                active_event_id=active_event_id,
                active_event_seq=active_event_seq,
                role=role,
                posted_since_wake=False,
                nudged=False,
                updated_at=now,
            )

    async def mark_wake_state_posted(self, *, room_id: str, participant_id: str) -> None:
        tbl = schema.chat_wake_states
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                update(tbl)
                .where(and_(tbl.c.room_id == room_id, tbl.c.participant_id == participant_id))
                .values(posted_since_wake=True, updated_at=now)
            )

    async def claim_wake_state_nudge(
        self,
        *,
        room_id: str,
        participant_id: str,
    ) -> ChatWakeStateRow | None:
        """Atomically claim the single post-turn nudge slot across concurrent workers."""
        tbl = schema.chat_wake_states
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(
                    tbl.c.room_id == room_id,
                    tbl.c.participant_id == participant_id,
                    tbl.c.role == "primary",
                    tbl.c.posted_since_wake.is_(False),
                    tbl.c.nudged.is_(False),
                )
                .values(nudged=True, updated_at=now)
                .returning(*tbl.c)
            )
            row = res.mappings().first()
            return to_wake(row) if row is not None else None

    async def get_wake_state(self, *, room_id: str, participant_id: str) -> ChatWakeStateRow | None:
        tbl = schema.chat_wake_states
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl).where(
                    and_(tbl.c.room_id == room_id, tbl.c.participant_id == participant_id)
                )
            )
            row = res.mappings().first()
            return to_wake(row) if row is not None else None

    async def delete_wake_state(self, *, room_id: str, participant_id: str) -> None:
        tbl = schema.chat_wake_states
        async with self._engine.begin() as conn:
            await conn.execute(
                delete(tbl).where(
                    and_(tbl.c.room_id == room_id, tbl.c.participant_id == participant_id)
                )
            )
