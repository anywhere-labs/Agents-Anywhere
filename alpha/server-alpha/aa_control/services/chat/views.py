"""Personal projection is the last step of every read, mutation response and notification."""

from __future__ import annotations

from aa_control.core import chat_models as m
from aa_control.core.chat_rules import Change, Member, Receipt, expired, preview
from aa_control.core.errors import ForbiddenError, NotFoundError, ValidationError
from aa_control.core.utc import unix_ms_to_iso, utc_now, utc_now_iso

from .ports import Context


class Viewer:
    def __init__(self, room: m.Room, uid: str, members: list[Member], devices: set[str]):
        self.room = room
        self.uid = uid
        self.members = {p.id: p for p in members}
        self.owner = room.owner_user_id == uid
        self.devices = devices
        self.access = {
            p.id for p in members if p.device_id in devices and p.activity != "paused_e2ee"
        }

    async def sender(self, tx, as_handle):
        if not as_handle:
            return await tx.member(self.room.id, self.uid)
        handle = as_handle.strip().lstrip("@").lower()
        agent = next(
            (p for p in self.members.values() if p.kind == "agent" and p.handle == handle), None
        )
        if not agent or agent.id not in self.access:
            raise ForbiddenError("device access required", code=m.ERR_DEVICE_PERMISSION_REQUIRED)
        owner = await tx.admission(self.uid, agent.device_id)
        if owner.user_id != agent.subject_owner_user_id:
            raise ForbiddenError("device ownership changed")
        return agent

    def manage(self, p):
        return self.owner or (
            p.kind == "agent" and p.added_by_user_id == self.uid and p.id in self.access
        )

    def caps(self):
        members = self.members.values()
        return m.ViewerRoomCapabilities(
            room_id=self.room.id,
            user_id=self.uid,
            can_manage_room=self.owner,
            can_toggle_pause=True,
            accessible_device_ids=sorted(self.devices),
            interruptible_participant_ids=sorted(self.access),
            editable_participant_ids=[
                p.id
                for p in members
                if p.user_id == self.uid or (p.kind == "agent" and self.manage(p))
            ],
            removable_participant_ids=[
                p.id for p in members if p.role != "owner" and self.manage(p)
            ],
        )

    def participant(self, p):
        allowed = p.id in self.access
        if p.kind == "human":
            subject = m.ParticipantSubject(
                type="user", user=m.HumanSubject(user_id=p.user_id, avatar_url=p.avatar_url)
            )
        else:
            subject = m.ParticipantSubject(type="aap_session")
            if allowed:
                subject.aap_session = m.AapSessionSubject(
                    device_id=p.device_id,
                    device_name=p.device_name or "",
                    device_color=p.device_color,
                    session_id=p.session_id,
                    agent_id=p.agent_id or "",
                    agent_name=p.agent_name or "",
                    owner_user_id=p.subject_owner_user_id or "",
                    cwd=p.cwd,
                )
        return m.Participant(
            **p.model_dump(
                include={
                    "id",
                    "room_id",
                    "kind",
                    "handle",
                    "display_name",
                    "role",
                    "joined_at",
                    "activity",
                    "activity_updated_at",
                }
            ),
            activity_detail=m.ActivityDetail.model_validate_json(p.activity_detail)
            if p.activity_detail
            else None,
            activity_revision=p.activity_revision or 0,
            can_open_session=allowed,
            can_preview=allowed and p.activity != "offline",
            can_forward=allowed,
            agent_label=p.agent_name if allowed else None,
            subject=subject,
        )

    def delivery(self, d: Receipt):
        allowed = d.target_participant_id in self.access
        actions = []
        if (
            d.execution_status is not None
            and (allowed or self.owner or d.initiator_id == self.uid)
            and not d.lease_token
            and not d.dispatched_at
            and d.execution_status != "unknown"
            and d.target_participant_id in self.members
        ):
            if d.status in ("pending", "offline_queued", "deferred", "paused_e2ee"):
                actions.append("cancel")
            if d.status in ("failed", "expired", "offline_queued", "deferred"):
                actions.append("retry")
        completion = None
        if d.finished_at:
            publication = "unknown"
            if d.reply_event_id:
                publication = "posted"
            elif d.role != "primary" or d.execution_status != "completed":
                publication = "not_required"
            elif allowed and d.has_final_reply is not None:
                publication = "unpublished" if d.has_final_reply else "no_reply"
                if d.has_final_reply and d.aap_turn_id:
                    if self.members[d.target_participant_id].activity != "offline":
                        actions.append("preview")
                    actions.append("forward")
            completion = m.Completion(
                result=d.execution_status,
                turn_id=d.aap_turn_id if allowed else None,
                finished_at=d.finished_at,
                publication=publication,
                posted_event_id=d.reply_event_id,
                version=d.version,
            )
        result = m.Delivery.model_validate(
            d.model_dump(
                include=set(m.Delivery.model_fields),
                exclude={"error_code", "error_message", "aap_turn_id", "aap_epoch"},
            )
        )
        if allowed:
            result.aap_turn_id = d.aap_turn_id
            result.aap_epoch = d.aap_epoch
        result.reason_code = (
            d.error_code
            if d.error_code and d.error_code.startswith("aa.chat.v1.") and d.execution_status
            else None
        )
        result.error_code = result.reason_code
        result.allowed_actions = actions
        result.completion = completion
        if d.next_attempt_at and d.status in ("offline_queued", "deferred"):
            result.retry_after = unix_ms_to_iso(d.next_attempt_at * 1000)
        return result

    def event(self, ev: m.ChatEvent):
        e = ev.model_copy(deep=True)
        if ix := e.interaction:
            e.client_msg_id = None
            if (
                ix.source_participant_id not in self.access
                or ix.device_id not in self.devices
                or self.members[ix.source_participant_id].device_id != ix.device_id
                or self.members[ix.source_participant_id].session_id != ix.session_id
            ):
                e.interaction = m.InteractionPayload(
                    source_participant_id=ix.source_participant_id,
                    title="waiting_approval" if ix.status == "pending" else ix.status,
                    role=ix.role,
                    status=ix.status,
                    result_code="resolved" if ix.status == "resolved" else None,
                    version=ix.version,
                    delivery_id=ix.delivery_id,
                )
            else:
                pending = ix.status == "pending" and not expired(ix.expires_at, utc_now())
                ix.can_open_interaction = bool(pending and ix.interaction_id)
                ix.can_answer = bool(pending and ix.can_answer_inline and ix.delivery_id)
                ix.strip_details()
        if msg := e.message:
            for part in msg.parts:
                if (ref := part.resource_ref) and ref.device_id not in self.devices:
                    part.resource_ref = m.ResourceRefPartPayload(
                        ref_kind=ref.ref_kind, key="", device_id="", device_name="", label="引用"
                    )
                if att := part.attachment:
                    part.attachment = m.AttachmentPartPayload(
                        name=att.name.replace(chr(92), "/").split("/")[-1]
                    )
            msg.preview_text = preview(msg.parts)[:240]
        if n := e.notice:
            e.client_msg_id = None
            if n.target_participant_id not in self.access:
                n.target_participant_id = n.target_handle = n.target_display_name = ""
            if not n.target_participant_id or n.actor_participant_id not in self.members:
                n.actor_user_id = ""
                n.actor_participant_id = None
                n.actor_display_name = "有人"
        if e.system:
            e.system.meta = None
        return e


async def viewer(tx, rid, uid, grant=None):
    await tx.member(rid, uid)
    members = await tx.members(rid)
    access = await tx.access(uid, members)
    return Viewer(await tx.room(rid), uid, members, access if grant is None else access & grant)


class Views:
    def __init__(self, ctx: Context):
        self.ctx = ctx

    async def get_room(self, user_id, room_id, grant=None):
        async with self.ctx.db.transaction(room_id) as tx:
            v = await viewer(tx, room_id, user_id, grant)
            return m.RoomDetailResponse(
                room=v.room,
                participants=[v.participant(p) for p in v.members.values()],
                read_cursor=await tx.events.cursor(room_id, user_id),
                viewer_capabilities=v.caps(),
            )

    async def list_events(
        self, user_id, room_id, before_seq=None, limit=50, after_seq=None, grant=None
    ):
        if not 1 <= limit <= 200 or (before_seq is not None and after_seq is not None):
            raise ValidationError("invalid pagination")
        async with self.ctx.db.transaction(room_id) as tx:
            v = await viewer(tx, room_id, user_id, grant)
            events, more = await tx.events.page(room_id, limit, before=before_seq, after=after_seq)
            ds = await tx.deliveries.list(room_id, events=[e.id for e in events])
            return m.ListEventsResponse(
                events=[v.event(e) for e in events],
                deliveries=[v.delivery(d) for d in ds],
                has_more=more,
            )

    @staticmethod
    def summary(room, cursor, last, total, active, pending):
        seq = last.seq if last else 0
        label = None
        if last:
            if last.message:
                label = preview(last.message.parts)[:240]
            elif last.system:
                label = last.system.text
            elif last.interaction:
                label = "审批"
            else:
                label = "私聊"
        return m.RoomSummary(
            room=room,
            participant_count=total,
            read_cursor=cursor,
            unread_count=max(0, seq - cursor.last_read_seq),
            last_event_seq=seq,
            last_event_preview=label,
            last_event_at=last.created_at if last else None,
            active_agent_count=active,
            pending_interaction_count=pending,
        )

    async def list_rooms(self, user_id, include_archived=False):
        await self.ctx.allowed(user_id)
        async with self.ctx.db.transaction() as tx:
            rooms = await tx.list(user_id, include_archived)
            return m.ListRoomsResponse(
                rooms=[self.summary(*data) async for data in tx.events.summary_data(rooms, user_id)]
                if rooms
                else []
            )

    async def set_read_cursor(self, user_id, room_id, last_read_seq):
        async with self.ctx.db.transaction(room_id, lock=True) as tx:
            await tx.member(room_id, user_id)
            if last_read_seq < 0:
                raise ValidationError("invalid cursor")
            cursor = await tx.events.cursor(
                room_id, user_id, min(last_read_seq, (await tx.room(room_id)).next_seq - 1)
            )
        await self.ctx.notify([user_id], Change(room_id=room_id, cursor=True))
        return m.ReadCursorResponse(read_cursor=cursor)

    async def snapshot(self, uid, rid, limit):
        async with self.ctx.db.transaction(rid) as tx:
            v = await viewer(tx, rid, uid)
            events, more = await tx.events.page(rid, max(1, min(limit, 200)))
            ds = await tx.deliveries.list(rid, events=[e.id for e in events])
            return m.RoomWatchFrame(
                type="snapshot",
                snapshot=m.RoomSnapshotPayload(
                    room=v.room,
                    participants=[v.participant(p) for p in v.members.values()],
                    read_cursor=await tx.events.cursor(rid, uid),
                    viewer_capabilities=v.caps(),
                    events=[v.event(e) for e in events],
                    deliveries=[v.delivery(d) for d in ds],
                    has_more_before=more,
                ),
            )

    async def watch_rooms(self, user_id, include_archived=False, heartbeat_seconds=15):
        async with self.ctx.bus.subscribe(user_id) as receive:
            kind = "resync"
            change = None
            while kind != "closed":
                if kind == "resync":
                    rooms = await self.list_rooms(user_id, include_archived)
                    yield m.RoomsWatchFrame(
                        type="snapshot", snapshot=m.RoomsSnapshotPayload(rooms=rooms.rooms)
                    )
                elif change:
                    rid = change.room_id
                    async with self.ctx.db.transaction(rid) as tx:
                        try:
                            await tx.member(rid, user_id)
                            r = await tx.room(rid)
                            summary = None
                            if include_archived or not r.archived_at:
                                async for data in tx.events.summary_data([r], user_id):
                                    summary = self.summary(*data)
                        except NotFoundError:
                            summary = None
                    if summary:
                        if change.cursor:
                            yield m.RoomsWatchFrame(
                                type="cursor_upsert", room_id=rid, read_cursor=summary.read_cursor
                            )
                        yield m.RoomsWatchFrame(type="room_summary_upsert", room_summary=summary)
                    else:
                        yield m.RoomsWatchFrame(type="room_removed", room_id=rid)
                else:
                    await self.ctx.allowed(user_id)
                    yield m.RoomsWatchFrame(type="heartbeat", server_time=utc_now_iso())
                kind, change = await receive(heartbeat_seconds)

    async def watch_room(self, user_id, room_id, max_events=50, heartbeat_seconds=15):
        async def window():
            frame = await self.snapshot(user_id, room_id, max_events)
            # Each replacement snapshot establishes a new contiguous history window.
            events = frame.snapshot.events
            return frame, events[0].seq if events else 0

        async with self.ctx.bus.subscribe(user_id) as receive:
            frame, floor_seq = await window()
            yield frame
            while True:
                kind, ch = await receive(heartbeat_seconds)
                if kind == "closed":
                    return
                if kind == "resync":
                    frame, floor_seq = await window()
                    yield frame
                    continue
                if ch and ch.room_id != room_id:
                    continue
                frames = []
                async with self.ctx.db.transaction(room_id) as tx:
                    if not ch:
                        await tx.member(room_id, user_id)
                        frames.append(m.RoomWatchFrame(type="heartbeat", server_time=utc_now_iso()))
                    else:
                        v = await viewer(tx, room_id, user_id)
                        if ch.roster or ch.acl:
                            frames.append(
                                m.RoomWatchFrame(
                                    type="viewer_capabilities_upsert", viewer_capabilities=v.caps()
                                )
                            )
                        if ch.room or ch.roster or ch.artifacts:
                            frames.append(
                                m.RoomWatchFrame(
                                    type="room_upsert", room=v.room, artifacts_changed=ch.artifacts
                                )
                            )
                        for pid in ch.members:
                            if p := v.members.get(pid):
                                frames.append(
                                    m.RoomWatchFrame(
                                        type="participant_upsert", participant=v.participant(p)
                                    )
                                )
                            else:
                                frames.append(
                                    m.RoomWatchFrame(type="participant_removed", participant_id=pid)
                                )
                        for eid in ch.events:
                            if e := await tx.events.get(room_id, eid):
                                if e.seq < floor_seq:
                                    continue  # Older edits arrive via list_events, never as a gap.
                                frames.append(
                                    m.RoomWatchFrame(type="event_upsert", event=v.event(e))
                                )
                        if ch.deliveries:
                            for d in await tx.deliveries.list(room_id, ids=ch.deliveries):
                                frames.append(
                                    m.RoomWatchFrame(type="delivery_upsert", delivery=v.delivery(d))
                                )
                        if ch.cursor:
                            frames.append(
                                m.RoomWatchFrame(
                                    type="cursor_upsert",
                                    read_cursor=await tx.events.cursor(room_id, user_id),
                                )
                            )
                for frame in frames:
                    yield frame
                if ch and ch.acl:
                    frame, floor_seq = await window()
                    yield frame
