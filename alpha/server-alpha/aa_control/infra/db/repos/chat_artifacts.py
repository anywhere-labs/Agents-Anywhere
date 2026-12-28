"""Room-scoped artifact rows and references to immutable Drive uploads."""

import json

from sqlalchemy import insert, or_, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncConnection

from aa_control.core.chat_models import (
    ERR_ARTIFACT_FILE_UNAVAILABLE,
    ERR_ARTIFACT_NOT_FOUND,
    ERR_PIN,
    Artifact,
)
from aa_control.core.errors import ForbiddenError, NotFoundError, ValidationError
from aa_control.core.utc import utc_now
from aa_control.infra.db.schema import assistant_key_envelopes as K
from aa_control.infra.db.schema import chat_artifacts as A
from aa_control.infra.db.schema import chat_events as E
from aa_control.infra.db.schema import chat_participants as P
from aa_control.infra.db.schema import drive_files as F
from aa_control.infra.db.schema import users

_COLUMNS = {
    "artifact_id",
    "room_id",
    "producer_participant_id",
    "kind",
    "title",
    "summary",
    "drive_file_id",
    "source_event_seq",
    "created_at",
    "archived_at",
}


class Artifacts:
    def __init__(self, c: AsyncConnection):
        self.c = c

    @staticmethod
    def decode(row):
        return Artifact(**{key: row[key] for key in _COLUMNS}, **json.loads(row.payload_json))

    async def replay(self, rid, uid, pid, cid):
        query = select(A).where(
            A.c.room_id == rid,
            A.c.published_by_user_id == uid,
            A.c.producer_participant_id == pid,
            A.c.client_artifact_id == cid,
        )
        return (await self.c.execute(query)).mappings().first()

    async def get(self, rid, aid):
        query = select(A).where(A.c.room_id == rid, A.c.artifact_id == aid)
        row = (await self.c.execute(query)).mappings().first()
        if not row:
            raise NotFoundError("artifact not found", code=ERR_ARTIFACT_NOT_FOUND)
        return row

    async def add(self, item, uid, cid, digest):
        await self.c.execute(
            insert(A).values(
                **item.model_dump(include=_COLUMNS),
                published_by_user_id=uid,
                client_artifact_id=cid,
                request_hash=digest,
                payload_json=item.model_dump_json(exclude=_COLUMNS, exclude_none=True),
            )
        )

    async def page(self, rid, kind, cursor, limit):
        query = select(A).where(A.c.room_id == rid, A.c.archived_at.is_(None))
        if kind:
            query = query.where(A.c.kind == kind)
        if cursor is not None:
            anchor = await self.get(rid, cursor)
            if kind and anchor.kind != kind:
                raise ValidationError("cursor kind mismatch")
            query = query.where(
                tuple_(A.c.created_at, A.c.artifact_id) < (anchor.created_at, cursor)
            )
        query = query.order_by(A.c.created_at.desc(), A.c.artifact_id.desc()).limit(limit + 1)
        return (await self.c.execute(query)).mappings().all()

    async def sidebar_since(self, rid, cursor, limit):
        # No-message publications have no event seq. Archived rows remain valid anchors.
        q = select(A).where(
            A.c.room_id == rid, A.c.archived_at.is_(None), A.c.source_event_seq.is_(None)
        )
        if cursor:
            anchor = await self.get(rid, cursor)
            q = q.where(tuple_(A.c.created_at, A.c.artifact_id) > (anchor.created_at, cursor))
        q = q.order_by(A.c.created_at, A.c.artifact_id).limit(limit + 1)
        rows = (await self.c.execute(q)).mappings().all()
        return [self.decode(row) for row in rows[:limit]], len(rows) > limit

    async def archive(self, item, event):
        await self.c.execute(
            update(A)
            .where(
                A.c.room_id == item.room_id,
                A.c.artifact_id == item.artifact_id,
            )
            .values(archived_at=item.archived_at)
        )
        if event:
            await self.c.execute(
                update(E)
                .where(
                    E.c.room_id == item.room_id,
                    E.c.id == event.id,
                )
                .values(payload_json=event.message.model_dump_json())
            )

    @staticmethod
    def _available_files():
        return (
            select(F)
            .join(users, users.c.id == F.c.user_id)
            .where(
                users.c.disabled == 0,
                F.c.purpose == "transfer",
                F.c.status == "ready",
                F.c.encryption_mode == "none",
                F.c.expires_at > int(utc_now().timestamp()),
            )
        )

    async def owned_file(self, uid, fid):
        query = self._available_files().where(F.c.id == fid, F.c.user_id == uid)
        row = (await self.c.execute(query.with_for_update(read=True, of=F))).first()
        if not row:
            raise NotFoundError("Drive file unavailable", code=ERR_ARTIFACT_FILE_UNAVAILABLE)
        return row

    async def downloadable_file(self, uid, rid, aid):
        """One consistent authorization snapshot per check, including live Drive ownership."""
        members = (
            select(P.c.user_id)
            .join(users, users.c.id == P.c.user_id)
            .where(
                P.c.room_id == rid,
                P.c.kind == "human",
                P.c.removed_at.is_(None),
                users.c.disabled == 0,
            )
            .correlate(None)
        )
        pin = (
            select(K.c.user_id)
            .where(or_(K.c.user_id == uid, K.c.user_id == A.c.published_by_user_id))
            .exists()
        )
        query = (
            self._available_files()
            .join(A, A.c.drive_file_id == F.c.id)
            .where(
                A.c.room_id == rid,
                A.c.artifact_id == aid,
                A.c.kind == "drive_file",
                A.c.archived_at.is_(None),
                A.c.published_by_user_id == F.c.user_id,
                members.where(P.c.user_id == uid).exists(),
                A.c.published_by_user_id.in_(members),
            )
            .with_only_columns(F.c.object_key, F.c.size_bytes, F.c.etag, pin.label("pin"))
        )
        row = (await self.c.execute(query)).first()
        if not row:
            raise NotFoundError("artifact unavailable", code=ERR_ARTIFACT_NOT_FOUND)
        if row.pin:
            raise ForbiddenError("Sync PIN is enabled", code=ERR_PIN)
        return row
