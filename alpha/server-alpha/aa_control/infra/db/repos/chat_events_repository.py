"""Events & deliveries mixin for ``ChatRepository``.

Invariants:
- Event sequence allocation runs strictly inside a single DB transaction via
  ``UPDATE chat_rooms SET next_seq = next_seq + 1 WHERE id = :id RETURNING next_seq - 1, epoch``
  (works identically on PostgreSQL row locks and SQLite 3.35+ without ``SELECT ... FOR UPDATE``).
- ``client_msg_id`` deduplication relies on the partial unique index
  ``(room_id, client_msg_id) WHERE client_msg_id IS NOT NULL``.
"""

from __future__ import annotations

import json
import secrets
from collections.abc import Sequence
from typing import Any

from sqlalchemy import insert, or_, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine

from aa_control.core.chat_models import ERR_ROOM_NOT_FOUND
from aa_control.core.errors import NotFoundError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.chat_rows import (
    ChatDeliveryRow,
    ChatEventRow,
    to_delivery,
    to_event,
)


class ChatEventsRepositoryMixin:
    """Mixin implementing ``chat_events`` and ``chat_deliveries`` queries."""

    _engine: AsyncEngine

    # ------------------------------------------------------------------
    # Events (transactional monotonic seq allocation + client_msg_id dedup)
    # ------------------------------------------------------------------

    async def append_event(
        self,
        *,
        room_id: str,
        kind: str,
        payload: dict[str, Any],
        client_msg_id: str | None = None,
        created_at: str | None = None,
        reset_auto_hops: bool = False,
        increment_auto_hops: bool = False,
    ) -> tuple[ChatEventRow, bool]:
        """Atomically allocate ``seq`` via ``UPDATE chat_rooms SET next_seq = next_seq + 1 ... RETURNING``
        and persist the event in one DB transaction. Returns ``(event_row, created)``.
        """
        events = schema.chat_events
        now = created_at or utc_now_iso()
        cleaned_cmid = client_msg_id.strip() if client_msg_id and client_msg_id.strip() else None
        payload_json = json.dumps(payload, ensure_ascii=False)
        event_id = f"ev_{secrets.token_hex(12)}"

        try:
            async with self._engine.begin() as conn:
                if cleaned_cmid is not None:
                    existing_res = await conn.execute(
                        select(events).where(
                            events.c.room_id == room_id,
                            events.c.client_msg_id == cleaned_cmid,
                        )
                    )
                    existing = existing_res.mappings().first()
                    if existing is not None:
                        return to_event(existing), False

                hop_clause = ""
                if reset_auto_hops:
                    hop_clause = ", current_auto_hops = 0"
                elif increment_auto_hops:
                    hop_clause = ", current_auto_hops = current_auto_hops + 1"

                seq_res = await conn.execute(
                    text(
                        f"UPDATE chat_rooms SET next_seq = next_seq + 1, updated_at = :now{hop_clause} "
                        "WHERE id = :id RETURNING next_seq - 1 AS allocated_seq, epoch"
                    ),
                    {"id": room_id, "now": now},
                )
                alloc = seq_res.mappings().first()
                if alloc is None:
                    raise NotFoundError(f"room {room_id} not found", code=ERR_ROOM_NOT_FOUND)
                allocated_seq = int(alloc["allocated_seq"])
                room_epoch = int(alloc["epoch"])

                await conn.execute(
                    insert(events).values(
                        id=event_id,
                        room_id=room_id,
                        epoch=room_epoch,
                        seq=allocated_seq,
                        kind=kind,
                        payload_json=payload_json,
                        client_msg_id=cleaned_cmid,
                        created_at=now,
                    )
                )
                return (
                    ChatEventRow(
                        id=event_id,
                        room_id=room_id,
                        epoch=room_epoch,
                        seq=allocated_seq,
                        kind=kind,
                        payload_json=payload_json,
                        client_msg_id=cleaned_cmid,
                        created_at=now,
                    ),
                    True,
                )
        except IntegrityError:
            if cleaned_cmid is not None:
                async with self._engine.connect() as conn:
                    existing_res = await conn.execute(
                        select(events).where(
                            events.c.room_id == room_id,
                            events.c.client_msg_id == cleaned_cmid,
                        )
                    )
                    existing = existing_res.mappings().first()
                    if existing is not None:
                        return to_event(existing), False
            raise

    async def get_event(self, event_id: str) -> ChatEventRow | None:
        tbl = schema.chat_events
        async with self._engine.connect() as conn:
            res = await conn.execute(select(tbl).where(tbl.c.id == event_id))
            row = res.mappings().first()
            return to_event(row) if row is not None else None

    async def update_event_payload(
        self,
        event_id: str,
        *,
        payload: dict[str, Any],
    ) -> ChatEventRow | None:
        tbl = schema.chat_events
        payload_json = json.dumps(payload, ensure_ascii=False)
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl).where(tbl.c.id == event_id).values(payload_json=payload_json)
            )
            if res.rowcount == 0:
                return None
            out = await conn.execute(select(tbl).where(tbl.c.id == event_id))
            row = out.mappings().first()
            return to_event(row) if row is not None else None

    async def update_interaction_event_if_pending(
        self,
        event_id: str,
        *,
        payload: dict[str, Any],
    ) -> ChatEventRow | None:
        """Atomically update an ``interaction`` event ONLY if its persisted status is still ``pending``."""
        tbl = schema.chat_events
        payload_json = json.dumps(payload, ensure_ascii=False)
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(
                    tbl.c.id == event_id,
                    tbl.c.kind == "interaction",
                    or_(
                        tbl.c.payload_json.contains('"status": "pending"'),
                        tbl.c.payload_json.contains('"status":"pending"'),
                    ),
                )
                .values(payload_json=payload_json)
                .returning(*tbl.c)
            )
            row = res.mappings().first()
            return to_event(row) if row is not None else None

    async def list_events_page(
        self,
        room_id: str,
        *,
        before_seq: int | None = None,
        after_seq: int | None = None,
        limit: int = 50,
    ) -> tuple[list[ChatEventRow], bool]:
        """Return events ordered ascending by ``seq`` plus ``has_more``."""
        tbl = schema.chat_events
        capped = max(1, min(limit, 200))
        async with self._engine.connect() as conn:
            if after_seq is not None:
                stmt = (
                    select(tbl)
                    .where(tbl.c.room_id == room_id, tbl.c.seq > after_seq)
                    .order_by(tbl.c.seq.asc())
                    .limit(capped + 1)
                )
                rows = [to_event(r) for r in (await conn.execute(stmt)).mappings().all()]
                has_more = len(rows) > capped
                return rows[:capped], has_more

            stmt = select(tbl).where(tbl.c.room_id == room_id)
            if before_seq is not None:
                stmt = stmt.where(tbl.c.seq < before_seq)
            stmt = stmt.order_by(tbl.c.seq.desc()).limit(capped + 1)
            rows = [to_event(r) for r in (await conn.execute(stmt)).mappings().all()]
            has_more = len(rows) > capped
            page = rows[:capped]
            page.reverse()
            return page, has_more

    async def list_events_since(self, room_id: str, *, after_seq: int, limit: int = 100) -> list[ChatEventRow]:
        events, _ = await self.list_events_page(room_id, after_seq=after_seq, limit=limit)
        return events

    async def get_latest_event(self, room_id: str) -> ChatEventRow | None:
        tbl = schema.chat_events
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl).where(tbl.c.room_id == room_id).order_by(tbl.c.seq.desc()).limit(1)
            )
            row = res.mappings().first()
            return to_event(row) if row is not None else None

    async def list_interaction_events_for_room(self, room_id: str) -> list[ChatEventRow]:
        tbl = schema.chat_events
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl)
                .where(tbl.c.room_id == room_id, tbl.c.kind == "interaction")
                .order_by(tbl.c.seq.asc())
            )
            return [to_event(r) for r in res.mappings().all()]

    # ------------------------------------------------------------------
    # Deliveries
    # ------------------------------------------------------------------

    async def create_delivery(
        self,
        *,
        room_id: str,
        event_id: str,
        event_seq: int,
        target_participant_id: str,
        role: str,
        requested_policy: str,
        status: str = "pending",
    ) -> ChatDeliveryRow:
        dlv_id = f"dlv_{secrets.token_hex(12)}"
        now = utc_now_iso()
        tbl = schema.chat_deliveries
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(tbl).values(
                    id=dlv_id,
                    room_id=room_id,
                    event_id=event_id,
                    event_seq=event_seq,
                    target_participant_id=target_participant_id,
                    role=role,
                    requested_policy=requested_policy,
                    status=status,
                    error_code=None,
                    error_message=None,
                    created_at=now,
                    updated_at=now,
                )
            )
            return ChatDeliveryRow(
                id=dlv_id,
                room_id=room_id,
                event_id=event_id,
                event_seq=event_seq,
                target_participant_id=target_participant_id,
                role=role,
                requested_policy=requested_policy,
                status=status,
                error_code=None,
                error_message=None,
                created_at=now,
                updated_at=now,
            )

    async def get_delivery(self, delivery_id: str) -> ChatDeliveryRow | None:
        tbl = schema.chat_deliveries
        async with self._engine.connect() as conn:
            res = await conn.execute(select(tbl).where(tbl.c.id == delivery_id))
            row = res.mappings().first()
            return to_delivery(row) if row is not None else None

    async def update_delivery_status(
        self,
        delivery_id: str,
        *,
        status: str,
        error_code: str | None = None,
        error_message: str | None = None,
        clear_error: bool = False,
        requested_policy: str | None = None,
    ) -> ChatDeliveryRow | None:
        tbl = schema.chat_deliveries
        now = utc_now_iso()
        values: dict[str, Any] = {"status": status, "updated_at": now}
        if clear_error:
            values["error_code"] = None
            values["error_message"] = None
        else:
            if error_code is not None:
                values["error_code"] = error_code
            if error_message is not None:
                values["error_message"] = error_message
        if requested_policy is not None:
            values["requested_policy"] = requested_policy
        async with self._engine.begin() as conn:
            res = await conn.execute(update(tbl).where(tbl.c.id == delivery_id).values(**values))
            if res.rowcount == 0:
                return None
            out = await conn.execute(select(tbl).where(tbl.c.id == delivery_id))
            row = out.mappings().first()
            return to_delivery(row) if row is not None else None

    async def list_deliveries_for_events(
        self,
        room_id: str,
        event_ids: Sequence[str],
    ) -> list[ChatDeliveryRow]:
        ids = list(dict.fromkeys(event_ids))
        if not ids:
            return []
        tbl = schema.chat_deliveries
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl)
                .where(tbl.c.room_id == room_id, tbl.c.event_id.in_(ids))
                .order_by(tbl.c.event_seq.asc(), tbl.c.created_at.asc())
            )
            return [to_delivery(r) for r in res.mappings().all()]

    async def list_deliveries_for_participant(
        self,
        participant_id: str,
        *,
        statuses: Sequence[str],
    ) -> list[ChatDeliveryRow]:
        tbl = schema.chat_deliveries
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(tbl)
                .where(
                    tbl.c.target_participant_id == participant_id,
                    tbl.c.status.in_(list(statuses)),
                )
                .order_by(tbl.c.event_seq.asc(), tbl.c.created_at.asc())
            )
            return [to_delivery(r) for r in res.mappings().all()]

    async def mark_participant_deliveries_status(
        self,
        *,
        room_id: str,
        participant_id: str,
        from_statuses: Sequence[str],
        to_status: str,
        max_event_seq: int | None = None,
    ) -> list[ChatDeliveryRow]:
        tbl = schema.chat_deliveries
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            stmt = select(tbl.c.id).where(
                tbl.c.room_id == room_id,
                tbl.c.target_participant_id == participant_id,
                tbl.c.status.in_(list(from_statuses)),
            )
            if max_event_seq is not None:
                stmt = stmt.where(tbl.c.event_seq <= max_event_seq)
            sel = await conn.execute(stmt)
            ids = [str(r[0]) for r in sel.all()]
            if not ids:
                return []
            await conn.execute(
                update(tbl).where(tbl.c.id.in_(ids)).values(status=to_status, updated_at=now)
            )
            out = await conn.execute(select(tbl).where(tbl.c.id.in_(ids)))
            return [to_delivery(r) for r in out.mappings().all()]

    async def promote_oldest_queued_delivery(
        self,
        *,
        room_id: str,
        participant_id: str,
    ) -> ChatDeliveryRow | None:
        """Atomically promote the oldest ``queued`` delivery for a participant to ``delivered``
        when the session starts its next turn."""
        tbl = schema.chat_deliveries
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            sel = await conn.execute(
                select(tbl.c.id)
                .where(
                    tbl.c.room_id == room_id,
                    tbl.c.target_participant_id == participant_id,
                    tbl.c.status == "queued",
                )
                .order_by(tbl.c.event_seq.asc(), tbl.c.created_at.asc())
                .limit(1)
            )
            row_id = sel.scalar()
            if not row_id:
                return None
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.id == row_id, tbl.c.status == "queued")
                .values(status="delivered", updated_at=now)
                .returning(*tbl.c)
            )
            updated = res.mappings().first()
            return to_delivery(updated) if updated is not None else None
