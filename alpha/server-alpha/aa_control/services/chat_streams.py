"""Capability computation, device-side RPCs, snapshots, and lossless-resync watch streams for ``ChatService``."""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import AsyncIterator, Sequence
from typing import TYPE_CHECKING, Any

from loguru import logger

from aa_control.core.chat_models import (
    CHAT_MSG_CLIENT_ID_PREFIX,
    CHAT_NUDGE_CLIENT_ID_PREFIX,
    ListRoomsResponse,
    NoticePayload,
    PrivateChatActorRole,
    ReadCursor,
    RoomSnapshotPayload,
    RoomsSnapshotPayload,
    RoomSummary,
    RoomsWatchFrame,
    RoomWatchFrame,
    TrackedSessionsResponse,
    ViewerRoomCapabilities,
)
from aa_control.core.errors import ValidationError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.repos.chat_repository import (
    ChatParticipantRow,
    ChatRepository,
    ChatRoomRow,
)
from aa_control.infra.db.repositories import ControlRepository
from aa_control.infra.redis_store import RedisControlStore
from aa_control.services.chat_invites import user_display_name
from aa_control.services.chat_router import (
    cursor_from_row,
    delivery_from_row,
    event_from_row,
    participant_from_row,
    room_from_row,
)

MAX_EVENTS_PAGE_LIMIT = 200
DEFAULT_EVENTS_PAGE_LIMIT = 50
WATCH_HEARTBEAT_SECONDS = 15.0


class ChatStreamsMixin:
    """Snapshots, summaries, viewer capability invalidation, device RPCs, and watch streams."""

    _chat: ChatRepository
    _control: ControlRepository
    _redis: RedisControlStore

    if TYPE_CHECKING:
        async def _require_room_member(
            self,
            *,
            room_id: str,
            user_id: str,
        ) -> tuple[ChatRoomRow, ChatParticipantRow]: ...

        async def _has_device_access(self, *, user_id: str, device_id: str) -> bool: ...

        async def list_rooms(self, *, user_id: str, include_archived: bool = False) -> ListRoomsResponse: ...

    async def compute_viewer_capabilities(
        self,
        *,
        room: ChatRoomRow,
        participants: Sequence[ChatParticipantRow],
        user_id: str,
    ) -> ViewerRoomCapabilities:
        """Compute viewer-specific permissions (never broadcast on shared room channels)."""
        device_ids = sorted({p.device_id for p in participants if p.kind == "agent" and p.device_id})
        accessible: list[str] = []
        for did in device_ids:
            if await self._has_device_access(user_id=user_id, device_id=did):
                accessible.append(did)

        is_owner = room.owner_user_id == user_id
        removable: list[str] = []
        for p in participants:
            if p.removed_at is not None:
                continue
            if is_owner:
                if not (p.kind == "human" and p.user_id == user_id):
                    removable.append(p.id)
            elif p.kind == "agent" and p.added_by_user_id == user_id:
                removable.append(p.id)

        return ViewerRoomCapabilities(
            room_id=room.id,
            user_id=user_id,
            can_manage_room=is_owner,
            can_toggle_pause=True,
            accessible_device_ids=accessible,
            removable_participant_ids=removable,
        )

    async def _build_room_summary(self, room: ChatRoomRow, user_id: str) -> RoomSummary:
        parts = await self._chat.list_active_participants(room.id)
        cursor_row = await self._chat.get_read_cursor(room.id, user_id)
        latest = await self._chat.get_latest_event(room.id)
        interactions = await self._chat.list_interaction_events_for_room(room.id)
        pending_ix = 0
        for ev_row in interactions:
            try:
                if json.loads(ev_row.payload_json).get("status") == "pending":
                    pending_ix += 1
            except ValueError:
                pass
        last_seq = latest.seq if latest is not None else 0
        last_preview: str | None = None
        last_at: str | None = latest.created_at if latest is not None else None
        if latest is not None:
            ev = event_from_row(latest)
            if ev.message is not None:
                last_preview = ev.message.preview_text
            elif ev.system is not None:
                last_preview = ev.system.text
            elif ev.interaction is not None:
                last_preview = ev.interaction.title
            elif ev.notice is not None:
                last_preview = f"{ev.notice.actor_display_name} -> @{ev.notice.target_handle}"
        active_agents = sum(1 for p in parts if p.kind == "agent" and p.activity in ("running", "waiting"))
        return RoomSummary(
            room=room_from_row(room),
            unread_count=max(0, last_seq - cursor_row.last_read_seq),
            last_event_seq=last_seq,
            last_event_preview=last_preview,
            last_event_at=last_at,
            participant_count=len(parts),
            active_agent_count=active_agents,
            pending_interaction_count=pending_ix,
            read_cursor=cursor_from_row(cursor_row),
        )

    async def broadcast_room_summary_to_members(self, room_id: str) -> None:
        await self._broadcast_room_summary_to_members(room_id)

    async def _broadcast_room_summary_to_members(self, room_id: str) -> None:
        room = await self._chat.get_room(room_id)
        if room is None:
            return
        user_ids = await self._chat.list_active_human_user_ids(room_id)
        for uid in user_ids:
            summary = await self._build_room_summary(room, uid)
            await self._redis.publish_chat_user_event(
                uid,
                RoomsWatchFrame(type="room_summary_upsert", room_summary=summary).model_dump(),
            )

    async def _build_room_snapshot(
        self,
        *,
        room_id: str,
        user_id: str,
        max_events: int = DEFAULT_EVENTS_PAGE_LIMIT,
    ) -> RoomSnapshotPayload:
        room, _member = await self._require_room_member(room_id=room_id, user_id=user_id)
        part_rows = await self._chat.list_active_participants(room_id)
        event_rows, has_more = await self._chat.list_events_page(
            room_id,
            limit=max(1, min(max_events, MAX_EVENTS_PAGE_LIMIT)),
        )
        dlv_rows = await self._chat.list_deliveries_for_events(room_id, [e.id for e in event_rows])
        cursor_row = await self._chat.get_read_cursor(room_id, user_id)
        caps = await self.compute_viewer_capabilities(room=room, participants=part_rows, user_id=user_id)
        return RoomSnapshotPayload(
            room=room_from_row(room),
            participants=[participant_from_row(p) for p in part_rows],
            events=[event_from_row(e) for e in event_rows],
            deliveries=[delivery_from_row(d) for d in dlv_rows],
            read_cursor=cursor_from_row(cursor_row),
            viewer_capabilities=caps,
            has_more_before=has_more,
        )

    # ------------------------------------------------------------------
    # Device-Side RPC Operations (principal: device:<did>)
    # ------------------------------------------------------------------

    async def list_tracked_sessions(self, *, device_id: str) -> TrackedSessionsResponse:
        agents = await self._chat.list_active_agents_for_device(device_id)
        session_ids = sorted({a.session_id for a in agents if a.session_id})
        return TrackedSessionsResponse(device_id=device_id, tracked_session_ids=session_ids)

    async def report_private_chat_activity(
        self,
        *,
        device_id: str,
        session_id: str,
        client_msg_id: str,
        occurred_at: str,
        actor_user_id: str | None = None,
        actor_role: PrivateChatActorRole | None = None,
    ) -> bool:
        cleaned_cmid = client_msg_id.strip()
        if not cleaned_cmid:
            raise ValidationError("client_msg_id is required")
        if cleaned_cmid.startswith(CHAT_MSG_CLIENT_ID_PREFIX) or cleaned_cmid.startswith(CHAT_NUDGE_CLIENT_ID_PREFIX):
            return True

        agent = await self._chat.get_active_agent_by_session(device_id=device_id, session_id=session_id)
        if agent is None:
            return True
        room = await self._chat.get_room(agent.room_id)
        if room is None or room.archived_at is not None:
            return True

        resolved_uid = (actor_user_id or "").strip() or (agent.subject_owner_user_id or room.owner_user_id)
        actor_user = await self._control.get_user_by_id(resolved_uid)
        actor_member = await self._chat.get_active_human_participant(room.id, resolved_uid)
        actor_display = (
            actor_member.display_name
            if actor_member is not None
            else user_display_name(actor_user, resolved_uid)
        )
        notice = NoticePayload(
            notice_type="private_chat",
            actor_user_id=resolved_uid,
            actor_display_name=actor_display,
            actor_participant_id=actor_member.id if actor_member is not None else None,
            target_participant_id=agent.id,
            target_handle=agent.handle,
            target_display_name=agent.display_name,
        )
        ev_row, created = await self._chat.append_event(
            room_id=room.id,
            kind="notice",
            payload=notice.model_dump(),
            client_msg_id=cleaned_cmid,
            created_at=occurred_at.strip() or None,
        )
        if created:
            await self._redis.publish_chat_room_frame(
                room.id,
                RoomWatchFrame(type="event_upsert", event=event_from_row(ev_row)),
            )
            await self._broadcast_room_summary_to_members(room.id)
        return True

    # ------------------------------------------------------------------
    # ShareService Hot Capability Invalidation Hook
    # ------------------------------------------------------------------

    async def notify_device_access_changed(self, *, user_id: str, device_id: str) -> None:
        """Called by ``ShareService`` when a share is granted, revoked, or left.
        Immediately notifies the affected user's active ``watch_room`` streams to emit a fresh
        ``viewer_capabilities_upsert`` frame."""
        room_ids = await self._chat.list_active_room_ids_for_device(device_id)
        for rid in room_ids:
            if await self._chat.get_active_human_participant(rid, user_id) is not None:
                await self._redis.publish_chat_user_event(
                    user_id,
                    {
                        "type": "viewer_capabilities_invalidated",
                        "room_id": rid,
                        "device_id": device_id,
                    },
                )

    # ------------------------------------------------------------------
    # Real-Time Streaming (Lossless Resync: Full Snapshot First + On Resync)
    # ------------------------------------------------------------------

    async def watch_rooms(
        self,
        *,
        user_id: str,
        include_archived: bool = False,
        heartbeat_seconds: float = WATCH_HEARTBEAT_SECONDS,
    ) -> AsyncIterator[RoomsWatchFrame]:
        async with self._redis.open_chat_user_events(user_id) as user_sub:
            initial = await self.list_rooms(user_id=user_id, include_archived=include_archived)
            yield RoomsWatchFrame(type="snapshot", snapshot=RoomsSnapshotPayload(rooms=initial.rooms))
            while not user_sub.closed:
                kind, payload = await user_sub.next_message(timeout=heartbeat_seconds)
                if kind == "closed":
                    break
                if kind == "timeout":
                    yield RoomsWatchFrame(type="heartbeat", server_time=utc_now_iso())
                    continue
                if kind == "resync":
                    fresh = await self.list_rooms(user_id=user_id, include_archived=include_archived)
                    yield RoomsWatchFrame(type="snapshot", snapshot=RoomsSnapshotPayload(rooms=fresh.rooms))
                    continue
                if payload is None:
                    continue
                ev_type = payload.get("type")
                if ev_type not in ("room_summary_upsert", "room_removed", "cursor_upsert"):
                    continue
                try:
                    frame = RoomsWatchFrame.model_validate(payload)
                except Exception:  # noqa: BLE001
                    continue
                if (
                    not include_archived
                    and frame.type == "room_summary_upsert"
                    and frame.room_summary is not None
                    and frame.room_summary.room.archived_at is not None
                ):
                    yield RoomsWatchFrame(type="room_removed", room_id=frame.room_summary.room.id)
                    continue
                yield frame

    async def watch_room(
        self,
        *,
        user_id: str,
        room_id: str,
        max_events: int = DEFAULT_EVENTS_PAGE_LIMIT,
        heartbeat_seconds: float = WATCH_HEARTBEAT_SECONDS,
    ) -> AsyncIterator[RoomWatchFrame]:
        _room, my_member = await self._require_room_member(room_id=room_id, user_id=user_id)
        async with (
            self._redis.open_chat_room_events(room_id) as room_sub,
            self._redis.open_chat_user_events(user_id) as user_sub,
        ):
            snap = await self._build_room_snapshot(room_id=room_id, user_id=user_id, max_events=max_events)
            yield RoomWatchFrame(type="snapshot", snapshot=snap)

            room_task: asyncio.Task[Any] | None = None
            user_task: asyncio.Task[Any] | None = None
            try:
                while not room_sub.closed and not user_sub.closed:
                    if room_task is None:
                        room_task = asyncio.create_task(room_sub.next_message(timeout=heartbeat_seconds))
                    if user_task is None:
                        user_task = asyncio.create_task(user_sub.next_message(timeout=None))
                    done, _pending = await asyncio.wait(
                        {room_task, user_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    emitted_heartbeat = False
                    should_stop = False

                    if room_task in done:
                        r_kind, r_payload = room_task.result()
                        room_task = None
                        if r_kind == "closed":
                            should_stop = True
                        elif r_kind == "resync":
                            fresh_snap = await self._build_room_snapshot(
                                room_id=room_id,
                                user_id=user_id,
                                max_events=max_events,
                            )
                            yield RoomWatchFrame(type="snapshot", snapshot=fresh_snap)
                        elif r_kind == "item" and r_payload is not None:
                            try:
                                frame = RoomWatchFrame.model_validate(r_payload)
                            except Exception:  # noqa: BLE001
                                logger.debug("ignoring malformed room frame room={}", room_id)
                            else:
                                if frame.type != "viewer_capabilities_upsert":
                                    yield frame
                                if frame.type == "participant_removed" and frame.participant_id == my_member.id:
                                    should_stop = True
                        elif r_kind == "timeout":
                            emitted_heartbeat = True

                    if not should_stop and user_task in done:
                        u_kind, u_payload = user_task.result()
                        user_task = None
                        if u_kind == "closed":
                            should_stop = True
                        elif u_kind == "resync":
                            fresh_snap = await self._build_room_snapshot(
                                room_id=room_id,
                                user_id=user_id,
                                max_events=max_events,
                            )
                            yield RoomWatchFrame(type="snapshot", snapshot=fresh_snap)
                        elif u_kind == "item" and u_payload is not None:
                            u_type = u_payload.get("type")
                            target_rid = u_payload.get("room_id")
                            if u_type == "viewer_capabilities_invalidated" and target_rid in (None, room_id):
                                fresh_room = await self._chat.get_room(room_id)
                                if fresh_room is not None:
                                    parts = await self._chat.list_active_participants(room_id)
                                    caps = await self.compute_viewer_capabilities(
                                        room=fresh_room,
                                        participants=parts,
                                        user_id=user_id,
                                    )
                                    yield RoomWatchFrame(
                                        type="viewer_capabilities_upsert",
                                        viewer_capabilities=caps,
                                    )
                            elif u_type == "cursor_upsert" and target_rid == room_id and u_payload.get("read_cursor"):
                                try:
                                    rc = ReadCursor.model_validate(u_payload["read_cursor"])
                                    yield RoomWatchFrame(type="cursor_upsert", read_cursor=rc)
                                except Exception:  # noqa: BLE001
                                    pass
                            elif u_type == "room_removed" and target_rid == room_id:
                                should_stop = True
                        elif u_kind == "timeout":
                            emitted_heartbeat = True

                    if should_stop:
                        break
                    if emitted_heartbeat:
                        yield RoomWatchFrame(type="heartbeat", server_time=utc_now_iso())
            finally:
                for task in (room_task, user_task):
                    if task is not None and not task.done():
                        task.cancel()
                        with contextlib.suppress(asyncio.CancelledError, Exception):
                            await task
