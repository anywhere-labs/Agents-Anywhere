"""Atomic append and recipient planning. No device calls inside a transaction."""

from __future__ import annotations

from datetime import timedelta

from loguru import logger

from aa_control.core import chat_models as m
from aa_control.core.chat_rules import (
    DeviceError,
    clean,
    expired,
    fingerprint,
    member_by_id,
    normalize_parts,
    preview,
    routes,
)
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError, ValidationError
from aa_control.core.utc import utc_now, utc_now_iso

from .ports import Context
from .rooms import system
from .views import viewer


class Messages:
    def __init__(self, ctx: Context, worker):
        self.ctx = ctx
        self.worker = worker

    async def catchup_group(self, user_id, room_id, as_handle, limit=50, *, grant=None):
        if not as_handle or not as_handle.strip() or not 1 <= limit <= 200:
            raise ValidationError("agent handle and limit 1..200 required")
        # Serialize with append, reply and other readers for this room. No watch invalidation:
        # these cursors belong to the Agent, not a human account or shared timeline.
        async with self.ctx.db.transaction(room_id, lock=True) as tx:
            v = await viewer(tx, room_id, user_id, grant)
            p = await v.sender(tx, as_handle)
            room = v.room
            members = None
            if p.last_artifact_id is None or p.last_roster_version != room.roster_version:
                members = [
                    m.CatchupMember(
                        handle=q.handle,
                        display_name=q.display_name,
                        kind=q.kind,
                        leader=q.id == room.orchestration.leader_participant_id,
                    )
                    for q in v.members.values()
                ]
            page, more = await tx.events.unread_page(p, limit)
            read_seq = page[-1].seq if more else room.next_seq - 1
            sidebar, more_artifacts = await tx.artifacts.sidebar_since(
                room_id, p.last_artifact_id, limit
            )
            artifact_cursor = sidebar[-1].artifact_id if sidebar else p.last_artifact_id or ""
            events = []
            artifacts = []
            for raw in page:
                e = v.event(raw)
                if msg := e.message:
                    sender = v.members.get(msg.sender_participant_id)
                    if msg.artifact and not msg.artifact.archived_at:
                        artifacts.append(msg.artifact)
                    events.append(
                        m.CatchupEvent(
                            seq=e.seq,
                            kind="message",
                            handle=sender.handle if sender else None,
                            display_name=msg.sender_display_name
                            or (sender.display_name if sender else "已离群成员"),
                            text=preview(msg.parts, prompt=True),
                            reply_to_seq=msg.reply_to_seq,
                            artifact_id=msg.artifact.artifact_id if msg.artifact else None,
                        )
                    )
                elif notice := e.notice:
                    events.append(
                        m.CatchupEvent(
                            seq=e.seq,
                            kind="notice",
                            display_name=notice.actor_display_name,
                            target_handle=notice.target_handle,
                        )
                    )
            pending = await tx.deliveries.pending_replies(room_id, p.id)
            result = m.CatchupResponse(
                room_id=room_id,
                title=room.title,
                as_handle=p.handle,
                after_seq=p.last_delivered_seq,
                read_seq=read_seq,
                has_more=more or more_artifacts,
                events=events,
                artifacts=artifacts + sidebar,
                members=members,
                pending_deliveries=[
                    m.PendingReply(delivery_id=did, event_seq=seq) for did, seq in pending
                ],
            )
            await tx.change_member(
                p.id,
                last_delivered_seq=read_seq,
                last_artifact_id=artifact_cursor,
                last_roster_version=room.roster_version,
            )
            return result

    async def reply_room(self, uid, delivery_id):
        async with self.ctx.db.transaction() as tx:
            rid = await tx.deliveries.room_for_reply(uid, delivery_id)
            if not rid:
                raise NotFoundError("delivery unavailable")
            return rid

    async def send_message(
        self,
        user_id,
        room_id,
        parts,
        client_msg_id,
        busy_policy_override=None,
        reply_to_seq=None,
        source_delivery_id=None,
        *,
        as_handle=None,
        grant=None,
        in_reply_to_delivery_ids=None,
        parse_handles=False,
    ):
        cid = clean(client_msg_id, 128)
        if source_delivery_id is not None:
            source_delivery_id = clean(source_delivery_id, 128)
        async with self.ctx.write(room_id) as (tx, ch):
            v = await viewer(tx, room_id, user_id, grant)
            if v.room.archived_at:
                raise ConflictError("room archived")
            members = list(v.members.values())
            # Infer the sender from the live delivery target under the room lock.
            # Explicit legacy arguments still go through the same source and grant checks.
            if in_reply_to_delivery_ids and (not as_handle or reply_to_seq is None):
                related = await tx.deliveries.list(room_id, ids=[in_reply_to_delivery_ids[0]])
                if not related:
                    raise NotFoundError("delivery unavailable")
                if not as_handle:
                    as_handle = member_by_id(members, related[0].target_participant_id).handle
                if reply_to_seq is None:
                    reply_to_seq = related[0].event_seq
            sender = await v.sender(tx, as_handle)
            if as_handle and (busy_policy_override == "interrupt" or source_delivery_id):
                raise ForbiddenError("human only", code=m.ERR_INTERRUPT_HUMAN_ONLY)
            key = "msg:" + fingerprint(sender.id, cid)
            digest = fingerprint(
                [p.model_dump() for p in parts],
                busy_policy_override,
                reply_to_seq,
                source_delivery_id,
                in_reply_to_delivery_ids,
            )

            async def response(e, duplicate):
                ds = await tx.deliveries.list(room_id, events=[e.id])
                return m.SendMessageResponse(
                    event=v.event(e), deliveries=[v.delivery(d) for d in ds], deduplicated=duplicate
                )

            if e := await tx.events.get(room_id, key=key, digest=digest):
                return await response(e, True)
            if (
                (legacy := await tx.events.get(room_id, key=cid))
                and legacy.message
                and legacy.message.sender_participant_id == sender.id
                and legacy.client_msg_id == cid
            ):
                return await response(legacy, True)
            reply = None
            if reply_to_seq is not None:
                reply = await tx.events.get(room_id, seq=reply_to_seq)
                if not reply:
                    raise ValidationError("reply target missing")
            parts, mentions = normalize_parts(
                parts, members, parse_handles=parse_handles and not source_delivery_id
            )
            sources = []
            forwarded = None
            ids = set(in_reply_to_delivery_ids or [])
            if source_delivery_id:
                if ids:
                    raise ValidationError("ambiguous reply sources")
                ids = {source_delivery_id}
            if ids:
                sources = await tx.deliveries.list(room_id, ids=ids)
                if len(sources) != len(ids):
                    raise ValidationError("invalid source")
            elif as_handle and reply:
                # A thread reference is not a publication key. Follow-ups must always append.
                related = await tx.deliveries.list(room_id, pid=sender.id, events=[reply.id])
                sources = [
                    d
                    for d in related
                    if d.dispatched_at
                    and not d.reply_event_id
                    and d.status not in ("cancelled", "expired")
                ]
            if source_delivery_id:
                d = sources[0]
                p = member_by_id(members, d.target_participant_id)
                if p.id not in v.access:
                    raise ForbiddenError(
                        "device access required", code=m.ERR_DEVICE_PERMISSION_REQUIRED
                    )
                await tx.admission(user_id, p.device_id)
                if any(not part.text for part in parts):
                    raise ValidationError("a confirmed forward must be plain text")
                if not d.reply_event_id and "forward" not in v.delivery(d).allowed_actions:
                    raise ConflictError("reply not available")
                forwarded = m.ForwardedFrom(
                    source_delivery_id=d.id, participant_id=p.id, display_name=p.display_name
                )
                reply_to_seq = d.event_seq
            elif sources and (
                not as_handle or any(d.target_participant_id != sender.id for d in sources)
            ):
                raise ForbiddenError("invalid reply source")
            if ids:
                if any(
                    not d.dispatched_at or d.status in ("cancelled", "expired") for d in sources
                ):
                    raise ConflictError("delivery not accepted")
                unpublished = [d for d in sources if not d.reply_event_id]
                if not unpublished:
                    return await response(
                        await tx.events.get(room_id, sources[0].reply_event_id), True
                    )
                sources = unpublished
            if as_handle and sources:
                read_seq = max(d.event_seq for d in sources)
                if read_seq > sender.last_delivered_seq:
                    await tx.change_member(sender.id, last_delivered_seq=read_seq)
            targets = [] if forwarded else routes(v.room, sender, members, mentions)
            orch = v.room.orchestration
            if busy_policy_override == "interrupt":
                if any(p.id not in v.access for p, role in targets if role == "primary"):
                    raise ForbiddenError(
                        "device permission required", code=m.ERR_DEVICE_PERMISSION_REQUIRED
                    )
            for p, _ in targets:
                if grant is not None and p.device_id not in grant:
                    raise ForbiddenError(
                        "target outside grant", code=m.ERR_DEVICE_PERMISSION_REQUIRED
                    )
            # Device eligibility is revalidated per receipt by the worker.
            payload = m.MessagePayload(
                sender_participant_id=sender.id,
                sender_kind=sender.kind,
                sender_display_name=sender.display_name,
                parts=parts,
                preview_text=preview(parts)[:240],
                reply_to_seq=reply_to_seq,
                source_delivery_id=source_delivery_id,
                forwarded_from=forwarded,
                in_reply_to_delivery_ids=[d.id for d in sources] or None,
            )
            event = await tx.events.append(
                room_id, "message", payload, key=key, client_id=cid, digest=digest
            )
            ch.events.append(event.id)
            if sources:
                replied = [d.id for d in sources]
                await tx.deliveries.update(replied, status="replied", reply_event_id=event.id)
                ch.deliveries.extend(replied)
            if not as_handle:
                await tx.events.cursor(room_id, user_id, event.seq)
                if orch.current_auto_hops:
                    await tx.change(room_id, current_auto_hops=0)
                    ch.room = True
            elif targets:
                ch.room = True
                if orch.max_auto_hops and orch.current_auto_hops >= orch.max_auto_hops:
                    await tx.change(room_id, paused=True, pause_reason="auto_hop_limit")
                    await system(
                        tx, ch, "auto_hop_limit_reached", "已达到连续协作次数上限，自动协作已暂停"
                    )
                    targets = []
                else:
                    await tx.change(room_id, current_auto_hops=orch.current_auto_hops + 1)
            for p, role in targets:
                policy = busy_policy_override or orch.busy_delivery_policy
                if policy == "interrupt" and (
                    role != "primary" or busy_policy_override != "interrupt"
                ):
                    policy = "queue"
                ch.deliveries.append(await tx.deliveries.add(event, p.id, role, policy, user_id))
            result = await response(event, False)
        self.worker.wake()
        for p in mentions:
            if p.user_id and p.id != sender.id:
                try:
                    await self.ctx.allowed(p.user_id)
                    await self.ctx.push.notify_chat_mention(
                        user_id=p.user_id,
                        room_id=room_id,
                        room_title=v.room.title,
                        sender_display_name=sender.display_name,
                        preview_text=payload.preview_text,
                        event_id=event.id,
                    )
                except ForbiddenError:
                    continue
                except Exception:
                    logger.warning("Failed to enqueue group mention")
        return result

    async def retry_delivery(
        self, user_id, room_id, delivery_id, busy_policy_override=None, expected_version=None
    ):
        return await self._change(
            user_id, room_id, delivery_id, "retry", expected_version, busy_policy_override
        )

    async def cancel_delivery(self, user_id, room_id, delivery_id, expected_version=None):
        return await self._change(user_id, room_id, delivery_id, "cancel", expected_version)

    async def _change(self, uid, rid, did, action, version, policy=None):
        async with self.ctx.write(rid) as (tx, ch):
            v = await viewer(tx, rid, uid)
            ds = await tx.deliveries.list(rid, ids=[did])
            if not ds:
                raise NotFoundError("delivery unavailable")
            d = v.delivery(ds[0])
            if (version is not None and version != d.version) or action not in d.allowed_actions:
                return m.DeliveryResponse(delivery=d)
            if action == "retry":
                p = member_by_id(v.members.values(), d.target_participant_id)
                await self.ctx.require_device(tx, p, require_cli=True)
                # An offline device can still queue a retry. A live heartbeat must agree.
                await self.ctx.online(p.device_id)
                if policy == "interrupt" and (p.id not in v.access or d.role != "primary"):
                    raise ForbiddenError("cannot interrupt")
                await tx.deliveries.update(
                    [did],
                    status="pending",
                    requested_policy=policy or "queue",
                    error_code=None,
                    next_attempt_at=0,
                    execution_status="pending",
                    expires_at=(utc_now() + timedelta(hours=24)).isoformat(),
                    initiator_id=uid,
                )
            else:
                await tx.deliveries.update(
                    [did], status="cancelled", next_attempt_at=None, error_code=None
                )
            ch.deliveries.append(did)
            result = v.delivery((await tx.deliveries.list(rid, ids=[did]))[0])
        self.worker.wake()
        return m.DeliveryResponse(delivery=result)

    async def answer_interaction(
        self, user_id, room_id, event_id, option_id, reason=None, expected_version=None
    ):
        async with self.ctx.write(room_id) as (tx, ch):
            v = await viewer(tx, room_id, user_id)
            ev = await tx.events.get(room_id, event_id)
            if not ev or not ev.interaction:
                raise NotFoundError("approval unavailable")
            ix = ev.interaction
            if ix.source_participant_id not in v.access:
                raise ForbiddenError(
                    "device permission required", code=m.ERR_DEVICE_PERMISSION_REQUIRED
                )
            await tx.admission(user_id, ix.device_id)
            if expected_version is not None and ix.version != expected_version:
                return m.EventResponse(event=v.event(ev))
            if ix.status != "pending" or expired(ix.expires_at, utc_now()):
                return m.EventResponse(event=v.event(ev))
            if not v.event(ev).interaction.can_answer:
                raise ValidationError("open session", code=m.ERR_INTERACTION_NOT_INLINE)
            option = next((o for o in ix.options if o.id == option_id), None)
            if not option:
                raise ValidationError("unknown action")
            actor = next(p for p in v.members.values() if p.user_id == user_id)
            ix.can_answer_inline = False
            await tx.events.interaction(ev, "pending")
            ch.events.append(ev.id)
        failure = "interrupted"
        try:
            await self.ctx.device.interact(
                ix.device_id, user_id, ix.session_id, ix.interaction_id, option_id, reason
            )
            failure = None
        except DeviceError as exc:
            failure = exc.code
        finally:
            # A cancelled RPC must release its reservation, even if the caller lost access.
            async with self.ctx.write(room_id) as (tx, ch):
                current = await tx.events.get(room_id, ev.id)
                if (
                    current
                    and current.interaction.status == "pending"
                    and current.interaction.version == ix.version
                ):
                    if not failure:
                        ix.status = "resolved"
                        ix.resolved_at = utc_now_iso()
                        ix.resolved_by_user_id = user_id
                        ix.resolved_by_display_name = actor.display_name
                        ix.result_code = "resolved"
                    elif failure == "interaction_closed":
                        ix.status = "dismissed"
                    elif failure != "unknown":
                        ix.can_answer_inline = True
                    await tx.events.interaction(ev, ix.status)
                    ch.events.append(ev.id)
        if failure == "offline":
            raise ConflictError("device offline", code=m.ERR_DEVICE_OFFLINE)
        if failure in ("permission_denied", "mcp_disabled"):
            raise ForbiddenError("device access required", code=m.ERR_DEVICE_PERMISSION_REQUIRED)
        if failure and failure != "interaction_closed":
            raise ConflictError("confirmation pending", code="aa.chat.v1.interaction_unconfirmed")
        async with self.ctx.db.transaction(room_id) as tx:
            v = await viewer(tx, room_id, user_id)
            return m.EventResponse(event=v.event(await tx.events.get(room_id, ev.id)))
