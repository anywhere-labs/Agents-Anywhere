"""Group deliverables. Never issue Drive share links or storage credentials to room members."""

import base64
import secrets

from aa_control.core import chat_models as m
from aa_control.core.chat_artifacts import normalize_artifact
from aa_control.core.chat_rules import check_request, clean, fingerprint
from aa_control.core.drive import safe_drive_name
from aa_control.core.errors import (
    ConflictError,
    ForbiddenError,
    UpstreamUnavailableError,
    ValidationError,
)
from aa_control.core.utc import utc_now_iso

from .ports import Context
from .views import viewer


def _message(item, sender):
    # Preserve the v1 text part for older readers. No mentions or agent dispatch.
    text = item.title
    if item.summary:
        text += "\n" + item.summary
    return m.MessagePayload(
        sender_participant_id=sender.id,
        sender_kind=sender.kind,
        sender_display_name=sender.display_name,
        artifact=item,
        parts=[m.MessagePart(type="text", text=m.TextPartPayload(text=text))],
        preview_text=text[:240],
    )


async def _source(tx, item):
    if item.source_event_seq is not None:
        return await tx.events.get(item.room_id, seq=item.source_event_seq)


class Artifacts:
    def __init__(self, ctx: Context):
        self.ctx = ctx

    async def publish(
        self,
        uid,
        rid,
        artifact,
        client_artifact_id,
        post_message=True,
        as_handle=None,
        *,
        grant=None,
    ):
        cid = clean(client_artifact_id, 128)
        data = normalize_artifact(artifact)
        digest = fingerprint(data.model_dump(), post_message)
        async with self.ctx.write(rid) as (tx, ch):
            v = await viewer(tx, rid, uid, grant)
            if v.room.archived_at:
                raise ConflictError("room archived")
            sender = await v.sender(tx, as_handle)
            if prior := await tx.artifacts.replay(rid, uid, sender.id, cid):
                check_request(prior.request_hash, digest)
                item = tx.artifacts.decode(prior)
                return m.ArtifactResponse(
                    artifact=item, event=await _source(tx, item), deduplicated=True
                )
            item = m.Artifact(
                **data.model_dump(),
                artifact_id="art_" + secrets.token_hex(12),
                room_id=rid,
                producer_participant_id=sender.id,
                producer_display_name=sender.display_name,
                created_at=utc_now_iso(),
                source_event_seq=v.room.next_seq if post_message else None,
            )
            if item.kind == "drive_file":
                # Device collaboration never grants access to the device owner's personal Drive.
                file = await tx.artifacts.owned_file(uid, item.drive_file_id)
                # The file lock can wait. Recheck the publisher even for a human without a device.
                await tx.pin(uid)
                item.filename = safe_drive_name(file.filename or file.path, "file")
                item.size_bytes, item.mime_type = file.size_bytes, file.mime_type
                item.title = item.title or item.filename
            await tx.artifacts.add(item, uid, cid, digest)
            event = None
            if post_message:
                event = await tx.events.append(
                    rid, "message", _message(item, sender), at=item.created_at
                )
                if event.seq != item.source_event_seq:
                    raise ConflictError("room sequence changed")
                ch.events.append(event.id)
                if sender.kind == "human":
                    await tx.events.cursor(rid, uid, event.seq)
            ch.artifacts = True
            return m.ArtifactResponse(artifact=item, event=event)

    async def list_artifacts(self, uid, rid, kind=None, cursor=None, limit=50):
        if not 1 <= limit <= 100:
            raise ValidationError("limit must be 1..100")
        async with self.ctx.db.transaction(rid) as tx:
            member = await tx.member(rid, uid)
            rows = await tx.artifacts.page(rid, kind, cursor, limit)
            page = rows[:limit]
            return m.ListArtifactsResponse(
                artifacts=[tx.artifacts.decode(r) for r in page],
                next_cursor=page[-1].artifact_id if len(rows) > limit else None,
                archivable_artifact_ids=[
                    r.artifact_id
                    for r in page
                    if member.role == "owner" or r.published_by_user_id == uid
                ],
            )

    async def archive(self, uid, rid, aid):
        async with self.ctx.write(rid) as (tx, ch):
            member = await tx.member(rid, uid)
            row = await tx.artifacts.get(rid, aid)
            if member.role != "owner" and row.published_by_user_id != uid:
                raise ForbiddenError("only the publisher or room owner may archive")
            item = tx.artifacts.decode(row)
            event = await _source(tx, item)
            if item.archived_at:
                return m.ArtifactResponse(artifact=item, event=event, deduplicated=True)
            item.archived_at = utc_now_iso()
            if event:
                event.message.artifact = item
                ch.events.append(event.id)
            await tx.artifacts.archive(item, event)
            ch.artifacts = True
            return m.ArtifactResponse(artifact=item, event=event)

    async def _file(self, uid, rid, aid):
        async with self.ctx.db.transaction(rid) as tx:
            return await tx.artifacts.downloadable_file(uid, rid, aid)

    async def read_chunk(self, uid, rid, aid, offset=0, limit=524288):
        if offset < 0 or not 1 <= limit <= 1048576:
            raise ValidationError("invalid byte range")
        file = await self._file(uid, rid, aid)
        if offset > file.size_bytes:
            raise ValidationError("offset exceeds file size")
        length = min(limit, file.size_bytes - offset)
        data = b""
        if length:
            if not self.ctx.files:
                raise UpstreamUnavailableError("Drive not configured")
            # Do not hold a DB connection over storage IO. Recheck revocations before returning bytes.
            data = await self.ctx.files.read_range(
                file.object_key, offset, length, file.size_bytes, file.etag
            )
            current = await self._file(uid, rid, aid)
            if current != file or len(data) != length:
                raise ConflictError("Drive file changed")
        end = offset + length
        return m.ArtifactChunk(
            offset=offset,
            size_bytes=file.size_bytes,
            data_base64=base64.b64encode(data).decode("ascii"),
            next_offset=end if end < file.size_bytes else None,
        )
