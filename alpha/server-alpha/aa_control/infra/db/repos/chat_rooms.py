"""One short transaction per room command. Serialize roster and seq changes on the room row."""

from __future__ import annotations

import asyncio
import json
import secrets
from contextlib import asynccontextmanager

from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from aa_control.core import chat_models as m
from aa_control.core.chat_rules import Member, check_request
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema as db

from .chat_artifacts import Artifacts
from .chat_deliveries import Deliveries
from .chat_events import Events

R = db.chat_rooms
P = db.chat_participants
Invites = db.chat_invites


def as_room(row):
    return m.Room(
        **{
            **row,
            "orchestration": m.OrchestrationConfig.model_validate(
                {k: v for k, v in row.items() if v is not None}
            ),
            "ext": json.loads(row["ext_json"] or "null"),
        }
    )


class Rooms:
    def __init__(self, c: AsyncConnection, *, lock=False):
        self.c = c
        self.lock = lock
        self.artifacts = Artifacts(c)
        self.events = Events(c)
        self.deliveries = Deliveries(c)

    async def one(self, stmt):
        return (await self.c.execute(stmt)).mappings().first()

    async def pin(self, uid):
        if await self.c.scalar(
            select(db.assistant_key_envelopes.c.user_id).where(
                db.assistant_key_envelopes.c.user_id == uid
            )
        ):
            raise ForbiddenError("Sync PIN is enabled", code=m.ERR_PIN)

    async def admission(self, uid, did, *, require_cli=False):
        d = db.devices

        async def check(stmt):
            return await self.one(stmt.with_for_update(read=True) if self.lock else stmt)

        owner = await check(
            select(d.c.user_id, d.c.mode_hint, d.c.name, d.c.color, d.c.orches_cli_installed).where(
                d.c.id == did
            )
        )
        if owner is None:
            raise ForbiddenError("device unavailable", code=m.ERR_DEVICE_PERMISSION_REQUIRED)
        if owner.user_id != uid:
            s = db.device_shares
            share = await check(
                select(s.c.id).where(
                    s.c.device_id == did,
                    s.c.guest_user_id == uid,
                    s.c.status == "active",
                    s.c.revoked_at.is_(None),
                )
            )
            if not share:
                raise ForbiddenError(
                    "device access required", code=m.ERR_DEVICE_PERMISSION_REQUIRED
                )
        await self.pin(uid)
        await self.pin(owner.user_id)
        if owner.mode_hint != "normal":
            raise ForbiddenError(
                "device requires standard protection", code=m.ERR_DEVICE_E2EE_UNSUPPORTED
            )
        if require_cli and owner.orches_cli_installed is not True:
            raise ForbiddenError(
                "Install the channel's Orches CLI on PATH", code=m.ERR_DEVICE_ORCHES_CLI_REQUIRED
            )
        return owner

    async def access(self, uid, participants):
        devs = {p.device_id for p in participants if p.device_id}
        if not devs:
            return set()
        d = db.devices
        s = db.device_shares
        shared = select(s.c.device_id).where(
            s.c.guest_user_id == uid, s.c.status == "active", s.c.revoked_at.is_(None)
        )
        return set(
            await self.c.scalars(
                select(d.c.id).where(
                    d.c.id.in_(devs),
                    d.c.mode_hint == "normal",
                    d.c.user_id.not_in(select(db.assistant_key_envelopes.c.user_id)),
                    (d.c.user_id == uid) | d.c.id.in_(shared),
                )
            )
        )

    async def list(self, uid, archived):
        q = (
            select(R)
            .join(P, P.c.room_id == R.c.id)
            .where(P.c.user_id == uid, P.c.removed_at.is_(None))
        )
        if not archived:
            q = q.where(R.c.archived_at.is_(None))
        return [
            as_room(r) for r in (await self.c.execute(q.order_by(R.c.updated_at.desc()))).mappings()
        ]

    async def room(self, rid):
        row = await self.one(select(R).where(R.c.id == rid))
        if not row:
            raise NotFoundError("room not found", code=m.ERR_ROOM_NOT_FOUND)
        return as_room(row)

    async def member(self, rid, uid, *, owner=False):
        await self.pin(uid)
        row = await self.one(
            select(P).where(P.c.room_id == rid, P.c.user_id == uid, P.c.removed_at.is_(None))
        )
        if not row:
            raise NotFoundError("room not found", code=m.ERR_ROOM_NOT_FOUND)
        if owner and row.role != "owner":
            raise ForbiddenError("requires room owner")
        return Member.model_validate(row)

    async def replay(self, uid, request_id, digest, rid=None):
        if not request_id:
            return None
        if rid:
            row = await self.one(
                select(P).where(
                    P.c.room_id == rid,
                    P.c.added_by_user_id == uid,
                    P.c.client_request_id == request_id,
                )
            )
        else:
            row = await self.one(
                select(R).where(R.c.owner_user_id == uid, R.c.client_request_id == request_id)
            )
        if row:
            check_request(row.request_hash, digest)
            return row.id

    async def create(self, **values):
        await self.c.execute(
            insert(R).values(**values, created_at=utc_now_iso(), updated_at=utc_now_iso())
        )

    async def change(self, rid, *, roster=False, **values):
        if roster:
            values["roster_version"] = R.c.roster_version + 1
            count = await self.c.scalar(
                select(func.count())
                .select_from(P)
                .where(P.c.room_id == rid, P.c.kind == "human", P.c.removed_at.is_(None))
            )
            values["has_external_humans"] = count > 1
        await self.c.execute(
            update(R).where(R.c.id == rid).values(**values, updated_at=utc_now_iso())
        )
        return await self.room(rid)

    async def delete(self, rid):
        await self.c.execute(delete(R).where(R.c.id == rid))

    async def members(self, rid):
        return [
            Member.model_validate(p)
            for p in (
                await self.c.execute(
                    select(P)
                    .where(P.c.room_id == rid, P.c.removed_at.is_(None))
                    .order_by(P.c.joined_at)
                )
            ).mappings()
        ]

    async def agents(self, did, sid=None):
        q = select(P).where(P.c.device_id == did, P.c.kind == "agent", P.c.removed_at.is_(None))
        if sid is not None:
            q = q.where(P.c.session_id == sid)
        return [Member.model_validate(p) for p in (await self.c.execute(q)).mappings()]

    async def add(self, rid, **values):
        pid = "pt_" + secrets.token_hex(12)
        await self.c.execute(
            insert(P).values(id=pid, room_id=rid, joined_at=utc_now_iso(), **values)
        )
        return pid

    async def change_member(self, pid, **values):
        await self.c.execute(
            update(P).where(P.c.id == pid, P.c.removed_at.is_(None)).values(**values)
        )

    async def pin_audience(self, uid):
        affected = select(P.c.room_id).where(
            P.c.removed_at.is_(None), (P.c.user_id == uid) | (P.c.subject_owner_user_id == uid)
        )
        return (
            await self.c.execute(
                select(P.c.room_id, P.c.user_id).where(
                    P.c.room_id.in_(affected), P.c.removed_at.is_(None), P.c.user_id.is_not(None)
                )
            )
        ).all()

    async def invite(self, token_hash):
        return await self.one(select(Invites).where(Invites.c.token_hash == token_hash))

    async def invitations(self, rid):
        return (
            (
                await self.c.execute(
                    select(Invites)
                    .where(Invites.c.room_id == rid, Invites.c.revoked_at.is_(None))
                    .order_by(Invites.c.created_at.desc())
                )
            )
            .mappings()
            .all()
        )

    async def new_invite(self, **values):
        return await self.one(
            insert(Invites)
            .values(id="cinv_" + secrets.token_hex(12), created_at=utc_now_iso(), **values)
            .returning(*Invites.c)
        )

    async def claim(self, rid, iid, **values):
        if not await self.one(
            update(Invites)
            .where(
                Invites.c.id == iid,
                Invites.c.room_id == rid,
                Invites.c.accepted_at.is_(None),
                Invites.c.revoked_at.is_(None),
            )
            .values(**values)
            .returning(Invites.c.id)
        ):
            raise ConflictError("invitation unavailable", code=m.ERR_INVITE_INVALID)


class ChatStore:
    def __init__(self, engine: AsyncEngine):
        self.engine = engine
        self.lock = asyncio.Lock()

    @asynccontextmanager
    async def transaction(self, rid=None, *, lock=False, creator=None):
        sqlite = self.engine.dialect.name == "sqlite"
        if sqlite:
            await self.lock.acquire()
        try:
            async with self.engine.begin() as c:
                if rid and lock:
                    await c.execute(select(R.c.id).where(R.c.id == rid).with_for_update())
                if creator:
                    await c.execute(
                        select(db.users.c.id).where(db.users.c.id == creator).with_for_update()
                    )
                yield Rooms(c, lock=lock)
        except IntegrityError as exc:
            error = str(exc.orig)
            if (
                "uq_chat_participants_room_handle_active" in error
                or "chat_participants.handle" in error
            ):
                raise ConflictError("handle taken", code=m.ERR_HANDLE_TAKEN) from exc
            if (
                "uq_chat_participants_agent_session_active" in error
                or "chat_participants.session_id" in error
            ):
                raise ConflictError(
                    "session already bound", code=m.ERR_SESSION_ALREADY_IN_ROOM
                ) from exc
            raise
        finally:
            if sqlite:
                self.lock.release()
