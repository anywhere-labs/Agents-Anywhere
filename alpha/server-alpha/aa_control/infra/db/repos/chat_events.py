"""Room-locked append, paged reads, and conditional interaction transitions."""

from __future__ import annotations

import json
import secrets

from sqlalchemy import JSON, cast, func, insert, select, update
from sqlalchemy.ext.asyncio import AsyncConnection

from aa_control.core import chat_models as m
from aa_control.core.chat_rules import check_request
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.schema import chat_events as E
from aa_control.infra.db.schema import chat_participants as P
from aa_control.infra.db.schema import chat_read_cursors as C
from aa_control.infra.db.schema import chat_rooms as R


def decode(row):
    return m.ChatEvent(
        id=row.id,
        room_id=row.room_id,
        kind=row.kind,
        epoch=row.epoch,
        seq=row.seq,
        created_at=row.created_at,
        client_msg_id=row.original_client_id or row.client_msg_id,
        **{row.kind: json.loads(row.payload_json)},
    )


class Events:
    def __init__(self, c: AsyncConnection):
        self.c = c

    async def get(self, rid, eid=None, *, seq=None, key=None, digest=None):
        cond = E.c.id == eid
        if key is not None:
            cond = E.c.client_msg_id == key
        elif seq is not None:
            cond = E.c.seq == seq
        row = (await self.c.execute(select(E).where(E.c.room_id == rid, cond))).first()
        if row:
            if digest:
                check_request(row.request_hash, digest)
            return decode(row)

    async def append(self, rid, kind, payload, *, key=None, client_id=None, digest=None, at=None):
        now = utc_now_iso()
        epoch, seq = (
            await self.c.execute(
                update(R)
                .where(R.c.id == rid)
                .values(next_seq=R.c.next_seq + 1, updated_at=now)
                .returning(R.c.epoch, R.c.next_seq - 1)
            )
        ).one()
        row = (
            await self.c.execute(
                insert(E)
                .values(
                    id="ev_" + secrets.token_hex(12),
                    room_id=rid,
                    kind=kind,
                    epoch=epoch,
                    seq=seq,
                    created_at=at or now,
                    payload_json=payload.model_dump_json(),
                    client_msg_id=key,
                    original_client_id=client_id,
                    request_hash=digest,
                    interaction_state=payload.status if kind == "interaction" else None,
                    source_participant_id=payload.source_participant_id
                    if kind == "interaction"
                    else None,
                )
                .returning(*E.c)
            )
        ).one()
        return decode(row)

    async def page(self, rid, limit, *, before=None, after=None):
        q = select(E).where(E.c.room_id == rid)
        if after is not None:
            q = q.where(E.c.seq > after).order_by(E.c.seq)
        else:
            if before is not None:
                q = q.where(E.c.seq < before)
            q = q.order_by(E.c.seq.desc())
        rows = (await self.c.execute(q.limit(limit + 1))).all()
        items = [decode(r) for r in rows[:limit]]
        return (items if after is not None else items[::-1], len(rows) > limit)

    def _unread(self, p):
        # Filter before COUNT and LIMIT, including old notices without indexed participant IDs.
        local = select(P.c.id).where(
            P.c.room_id == p.room_id,
            P.c.removed_at.is_(None),
            P.c.device_id == p.device_id,
            P.c.subject_owner_user_id == p.subject_owner_user_id,
        )
        target = (
            func.json_extract(E.c.payload_json, "$.target_participant_id")
            if self.c.dialect.name == "sqlite"
            else cast(E.c.payload_json, JSON)["target_participant_id"].as_string()
        )
        return (
            (E.c.room_id == p.room_id)
            & (E.c.seq > p.last_delivered_seq)
            & ((E.c.kind == "message") | ((E.c.kind == "notice") & target.in_(local)))
        )

    async def unread_count(self, p):
        return await self.c.scalar(select(func.count()).select_from(E).where(self._unread(p)))

    async def unread_page(self, p, limit):
        q = select(E).where(self._unread(p)).order_by(E.c.seq).limit(limit + 1)
        rows = (await self.c.execute(q)).all()
        return [decode(row) for row in rows[:limit]], len(rows) > limit

    async def pending(self, pid):
        q = select(E).where(E.c.source_participant_id == pid, E.c.interaction_state == "pending")
        return [decode(r) for r in (await self.c.execute(q))]

    async def summary_data(self, rooms, uid):
        # A bounded number of queries regardless of the number of rooms.
        ids = [room.id for room in rooms]
        counts = (
            select(
                P.c.room_id,
                func.count(),
                func.count().filter(P.c.kind == "agent", P.c.activity.in_(["running", "waiting"])),
            )
            .where(P.c.room_id.in_(ids), P.c.removed_at.is_(None))
            .group_by(P.c.room_id)
        )
        members = {rid: (total, active) for rid, total, active in await self.c.execute(counts)}
        pending = (
            select(E.c.room_id, func.count())
            .where(E.c.room_id.in_(ids), E.c.interaction_state == "pending")
            .group_by(E.c.room_id)
        )
        approvals = dict((await self.c.execute(pending)).all())
        latest = (
            select(E, R.c.id.label("rid"), C.c.last_read_seq, C.c.updated_at)
            .select_from(R)
            .outerjoin(E, (E.c.room_id == R.c.id) & (E.c.seq == R.c.next_seq - 1))
            .outerjoin(C, (C.c.room_id == R.c.id) & (C.c.user_id == uid))
            .where(R.c.id.in_(ids))
        )
        rows = {row.rid: row for row in await self.c.execute(latest)}
        for room in rooms:
            if (row := rows.get(room.id)) is None or room.id not in members:
                continue
            cursor = m.ReadCursor(
                room_id=room.id,
                user_id=uid,
                last_read_seq=row.last_read_seq or 0,
                updated_at=row.updated_at or utc_now_iso(),
            )
            yield (
                room,
                cursor,
                decode(row) if row.id else None,
                *members[room.id],
                approvals.get(room.id, 0),
            )

    async def interaction(self, event, state):
        ix = event.interaction
        if state != "pending":
            ix.can_answer_inline = False
            ix.strip_details()
        ix.version += 1
        await self.c.execute(
            update(E)
            .where(E.c.id == event.id)
            .values(payload_json=ix.model_dump_json(), interaction_state=state)
        )

    async def cursor(self, rid, uid, seq=None):
        cond = (C.c.room_id == rid) & (C.c.user_id == uid)
        row = (await self.c.execute(select(C).where(cond))).first()
        if seq is not None and (not row or seq > row.last_read_seq):
            stmt = update(C).where(cond) if row else insert(C).values(room_id=rid, user_id=uid)
            row = (
                await self.c.execute(
                    stmt.values(last_read_seq=seq, updated_at=utc_now_iso()).returning(*C.c)
                )
            ).one()
        return (
            m.ReadCursor.model_validate(row, from_attributes=True)
            if row
            else m.ReadCursor(room_id=rid, user_id=uid, updated_at=utc_now_iso())
        )
