"""Durable schedule. A null next_attempt_at never starts a send, including all v3_17 rows."""

from __future__ import annotations

import secrets
import time
from datetime import timedelta

from sqlalchemy import func, insert, or_, select, update
from sqlalchemy.ext.asyncio import AsyncConnection

from aa_control.core.chat_rules import Receipt
from aa_control.core.utc import utc_now, utc_now_iso
from aa_control.infra.db.schema import chat_deliveries as D
from aa_control.infra.db.schema import chat_participants as P
from aa_control.infra.db.schema import chat_rooms as R


def receipt(row):
    return Receipt.model_validate({k: v for k, v in row._mapping.items() if v is not None})


class Deliveries:
    def __init__(self, c: AsyncConnection):
        self.c = c

    async def add(self, event, pid, role, policy, initiator):
        now = utc_now_iso()
        did = "dlv_" + secrets.token_hex(12)
        await self.c.execute(
            insert(D).values(
                id=did,
                room_id=event.room_id,
                event_id=event.id,
                event_seq=event.seq,
                target_participant_id=pid,
                role=role,
                requested_policy=policy,
                initiator_id=initiator,
                version=1,
                status="pending",
                execution_status="pending",
                aap_client_msg_id="chat_msg_" + did,
                next_attempt_at=int(time.time()),
                created_at=now,
                updated_at=now,
                expires_at=(utc_now() + timedelta(hours=24)).isoformat(),
            )
        )
        return did

    async def list(
        self,
        rid,
        *,
        events=None,
        ids=None,
        pid=None,
        source=None,
        scheduled=False,
        cancellable=False,
        limit=None,
    ):
        q = select(D).where(D.c.room_id == rid)
        if events is not None:
            q = q.where(D.c.event_id.in_(events))
        if ids is not None:
            q = q.where(D.c.id.in_(ids))
        if pid:
            q = q.where(D.c.target_participant_id == pid)
        if source:
            q = q.where(D.c.aap_client_msg_id == source)
        if scheduled:
            q = q.where(D.c.next_attempt_at.is_not(None))
        if cancellable:
            q = q.where(
                D.c.dispatched_at.is_(None),
                D.c.execution_status == "pending",
                D.c.status.in_(["pending", "deferred", "offline_queued", "paused_e2ee"]),
            )
        if limit is not None:
            q = q.limit(limit)
        return [
            receipt(row)
            for row in (await self.c.execute(q.order_by(D.c.event_seq, D.c.created_at)))
        ]

    async def room_for_reply(self, uid, did):
        return await self.c.scalar(
            select(D.c.room_id)
            .join(P, P.c.room_id == D.c.room_id)
            .where(D.c.id == did, P.c.user_id == uid, P.c.removed_at.is_(None))
        )

    async def pending_replies(self, rid, pid):
        recent = (
            select(D.c.id, D.c.event_seq)
            .where(
                D.c.room_id == rid,
                D.c.target_participant_id == pid,
                D.c.role == "primary",
                D.c.dispatched_at.is_not(None),
                D.c.reply_event_id.is_(None),
                D.c.expires_at > utc_now_iso(),
                or_(D.c.finished_at.is_(None), D.c.has_final_reply.is_not(False)),
                D.c.status.not_in(("cancelled", "expired", "failed")),
                D.c.execution_status.not_in(("interrupted", "error")),
            )
            .order_by(D.c.event_seq.desc())
            .limit(20)
        )
        return (await self.c.execute(recent)).all()[::-1]

    async def active(self, d):
        # A retry of an older group message can be the newest actual execution.
        # Consider only correlated turns, never queued or unconfirmed sends.
        later = (
            select(D.c.id)
            .where(
                D.c.target_participant_id == d.target_participant_id,
                D.c.id != d.id,
                D.c.aap_turn_id.is_not(None),
                D.c.dispatched_at > d.dispatched_at,
            )
            .limit(1)
        )
        return await self.c.scalar(later) is None

    async def update(self, ids, **changes):
        if ids:
            await self.c.execute(
                update(D)
                .where(D.c.id.in_(ids))
                .values(
                    **changes, version=func.coalesce(D.c.version, 0) + 1, updated_at=utc_now_iso()
                )
            )

    async def ready(self):
        # Consider only the head of each participant queue. A later ready item behind
        # a deferred send must not occupy a sweep slot or starve unrelated sessions.
        heads = (
            select(func.min(D.c.event_seq).label("seq"), D.c.target_participant_id.label("pid"))
            .where(D.c.next_attempt_at.is_not(None))
            .group_by(D.c.target_participant_id)
            .subquery()
        )
        q = (
            select(D.c.room_id, D.c.target_participant_id)
            .join(R, R.c.id == D.c.room_id)
            .join(
                heads, (heads.c.pid == D.c.target_participant_id) & (heads.c.seq == D.c.event_seq)
            )
            .where(
                D.c.next_attempt_at <= int(time.time()),
                R.c.paused.is_(False),
                R.c.archived_at.is_(None),
                or_(D.c.lease_until.is_(None), D.c.lease_until <= int(time.time())),
            )
            .order_by(D.c.next_attempt_at)
            .limit(64)
        )
        return (await self.c.execute(q)).all()

    async def awaken(self, device_id, *, cli_changed=False):
        members = select(P.c.id).where(P.c.device_id == device_id, P.c.removed_at.is_(None))
        statuses = ["offline_queued", "paused_e2ee"]
        if cli_changed:
            statuses.append("deferred")
        await self.c.execute(
            update(D)
            .where(
                D.c.target_participant_id.in_(members),
                D.c.status.in_(statuses),
                D.c.execution_status == "pending",
                D.c.dispatched_at.is_(None),
            )
            .values(next_attempt_at=int(time.time()))
        )
