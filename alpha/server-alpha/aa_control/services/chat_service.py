"""Core domain service for ``aa.chat.v1.Chat`` rooms, orchestration, messaging, deliveries,
inline approvals, and read cursors.

Composes ``ChatMembershipMixin``, ``ChatInvitesMixin``, and ``ChatStreamsMixin`` so every
module stays focused and under the architecture ratchet ceiling.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any

from meshcall import MeshCallError

from aa_control.core.chat_models import (
    ERR_DEVICE_PERMISSION_REQUIRED,
    ERR_INTERACTION_CLOSED,
    ERR_INTERACTION_NOT_INLINE,
    ERR_INTERRUPT_HUMAN_ONLY,
    ERR_PARTICIPANT_NOT_FOUND,
    ERR_ROOM_NOT_FOUND,
    AgentSessionRef,
    BusyDeliveryPolicy,
    DeliveryResponse,
    EventResponse,
    InteractionPayload,
    ListEventsResponse,
    ListRoomsResponse,
    MessagePart,
    MessagePayload,
    ReadCursorResponse,
    RoomDetailResponse,
    RoomKind,
    RoomResponse,
    RoomsWatchFrame,
    RoomWatchFrame,
    SendMessageResponse,
    SystemPayload,
)
from aa_control.core.config import ControlSettings
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError, ValidationError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.repos.chat_repository import (
    ChatParticipantRow,
    ChatRepository,
    ChatRoomRow,
)
from aa_control.infra.db.repositories import ControlRepository, DeviceRow
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import AAP_SESSIONS_SERVICE_NAME, RouterPoolPort
from aa_control.services.chat_envelope import (
    derive_preview_text,
    extract_mentioned_participant_ids,
    generate_unique_handle,
    normalize_handle,
)
from aa_control.services.chat_invites import ChatInvitesMixin, user_display_name
from aa_control.services.chat_membership import ChatMembershipMixin
from aa_control.services.chat_router import (
    GroupRouter,
    cursor_from_row,
    delivery_from_row,
    event_from_row,
    participant_from_row,
    room_from_row,
)
from aa_control.services.chat_streams import (
    DEFAULT_EVENTS_PAGE_LIMIT,
    MAX_EVENTS_PAGE_LIMIT,
    WATCH_HEARTBEAT_SECONDS,
    ChatStreamsMixin,
)

__all__ = [
    "ChatService",
    "DEFAULT_EVENTS_PAGE_LIMIT",
    "MAX_EVENTS_PAGE_LIMIT",
    "WATCH_HEARTBEAT_SECONDS",
]


class ChatService(ChatMembershipMixin, ChatInvitesMixin, ChatStreamsMixin):
    """Authoritative domain layer backing both ``@service("aa.chat.v1.Chat")`` and ``McpService``."""

    def __init__(
        self,
        *,
        settings: ControlSettings,
        chat_repo: ChatRepository,
        control_repo: ControlRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
        group_router: GroupRouter,
    ) -> None:
        self._settings = settings
        self._chat = chat_repo
        self._control = control_repo
        self._redis = redis_store
        self._routers = router_pool
        self._router = group_router

    # ------------------------------------------------------------------
    # Authorization Helpers
    # ------------------------------------------------------------------

    async def _require_room_member(
        self,
        *,
        room_id: str,
        user_id: str,
    ) -> tuple[ChatRoomRow, ChatParticipantRow]:
        room = await self._chat.get_room(room_id)
        if room is None:
            raise NotFoundError(f"room {room_id} not found", code=ERR_ROOM_NOT_FOUND)
        member = await self._chat.get_active_human_participant(room_id, user_id)
        if member is None:
            # Uniform room_not_found prevents room ID enumeration (§4.5).
            raise NotFoundError(f"room {room_id} not found", code=ERR_ROOM_NOT_FOUND)
        return room, member

    async def _require_room_owner(
        self,
        *,
        room_id: str,
        user_id: str,
    ) -> tuple[ChatRoomRow, ChatParticipantRow]:
        room, member = await self._require_room_member(room_id=room_id, user_id=user_id)
        if room.owner_user_id != user_id:
            raise ForbiddenError("only the room owner may perform this action", code="permission_denied")
        return room, member

    async def _require_device_access(
        self,
        *,
        user_id: str,
        device_id: str,
    ) -> tuple[DeviceRow, str]:
        device = await self._control.get_device(device_id)
        if device is None:
            raise ForbiddenError(
                f"device {device_id} is not accessible to this user",
                code=ERR_DEVICE_PERMISSION_REQUIRED,
            )
        if device.user_id == user_id:
            return device, "owner"
        share = await self._control.get_active_share(device_id=device.id, guest_user_id=user_id)
        if share is not None:
            return device, "collaborator"
        raise ForbiddenError(
            f"owner or collaborator permission required for device {device_id}",
            code=ERR_DEVICE_PERMISSION_REQUIRED,
        )

    async def _has_device_access(self, *, user_id: str, device_id: str) -> bool:
        try:
            await self._require_device_access(user_id=user_id, device_id=device_id)
            return True
        except ForbiddenError:
            return False

    # ------------------------------------------------------------------
    # Rooms & Orchestration
    # ------------------------------------------------------------------

    async def list_rooms(self, *, user_id: str, include_archived: bool = False) -> ListRoomsResponse:
        rooms = await self._chat.list_rooms_for_user(user_id, include_archived=include_archived)
        summaries = [await self._build_room_summary(r, user_id) for r in rooms]
        return ListRoomsResponse(rooms=summaries)

    async def get_room(self, *, user_id: str, room_id: str) -> RoomDetailResponse:
        room, _member = await self._require_room_member(room_id=room_id, user_id=user_id)
        part_rows = await self._chat.list_active_participants(room_id)
        cursor_row = await self._chat.get_read_cursor(room_id, user_id)
        caps = await self.compute_viewer_capabilities(room=room, participants=part_rows, user_id=user_id)
        return RoomDetailResponse(
            room=room_from_row(room),
            participants=[participant_from_row(p) for p in part_rows],
            read_cursor=cursor_from_row(cursor_row),
            viewer_capabilities=caps,
        )

    async def list_events(
        self,
        *,
        user_id: str,
        room_id: str,
        before_seq: int | None = None,
        after_seq: int | None = None,
        limit: int = DEFAULT_EVENTS_PAGE_LIMIT,
    ) -> ListEventsResponse:
        await self._require_room_member(room_id=room_id, user_id=user_id)
        if limit < 1 or limit > MAX_EVENTS_PAGE_LIMIT:
            raise ValidationError(f"limit must be between 1 and {MAX_EVENTS_PAGE_LIMIT}")
        event_rows, has_more = await self._chat.list_events_page(
            room_id,
            before_seq=before_seq,
            after_seq=after_seq,
            limit=limit,
        )
        dlv_rows = await self._chat.list_deliveries_for_events(room_id, [e.id for e in event_rows])
        return ListEventsResponse(
            events=[event_from_row(e) for e in event_rows],
            deliveries=[delivery_from_row(d) for d in dlv_rows],
            has_more=has_more,
        )

    async def create_room(
        self,
        *,
        user_id: str,
        title: str,
        kind: RoomKind = "group",
        busy_delivery_policy: BusyDeliveryPolicy = "queue",
        initial_agent_sessions: Sequence[AgentSessionRef] = (),
    ) -> RoomDetailResponse:
        cleaned_title = title.strip()
        if not cleaned_title or len(cleaned_title) > 120:
            raise ValidationError("room title must be 1..120 characters")
        owner = await self._control.get_user_by_id(user_id)
        owner_name = user_display_name(owner, user_id)
        owner_handle = generate_unique_handle(
            owner.display_name or (owner.email or user_id) if owner else user_id,
            set(),
            fallback="owner",
        )
        existing_handles = {owner_handle}
        seen_sessions: set[tuple[str, str]] = set()

        validated_agents: list[dict[str, Any]] = []
        for ref in initial_agent_sessions:
            spec = await self._validate_agent_session_addition(
                user_id=user_id,
                device_id=ref.device_id,
                session_id=ref.session_id,
                explicit_handle=ref.handle,
                existing_handles=existing_handles,
                seen_sessions=seen_sessions,
            )
            if ref.display_name and ref.display_name.strip():
                spec["display_name"] = ref.display_name.strip()
            validated_agents.append(spec)

        room_row = await self._chat.create_room(
            title=cleaned_title,
            owner_user_id=user_id,
            kind=kind,
            busy_delivery_policy=busy_delivery_policy,
        )
        await self._chat.add_human_participant(
            room_id=room_row.id,
            user_id=user_id,
            handle=owner_handle,
            display_name=owner_name,
            role="owner",
            email=owner.email if owner else None,
            avatar_url=owner.avatar if owner else None,
            bump_roster=False,
        )
        for spec in validated_agents:
            dev: DeviceRow = spec["device"]
            await self._chat.add_agent_participant(
                room_id=room_row.id,
                handle=spec["handle"],
                display_name=spec["display_name"],
                device_id=dev.id,
                device_name=dev.name,
                device_color=dev.color,
                session_id=spec["session_id"],
                agent_id=spec["agent_id"],
                agent_name=spec["agent_name"],
                cwd=spec["cwd"],
                subject_owner_user_id=dev.user_id,
                added_by_user_id=user_id,
                activity=spec["activity"],
                bump_roster=False,
            )

        await self._chat.append_event(
            room_id=room_row.id,
            kind="system",
            payload=SystemPayload(
                system_type="room_created",
                text=f"{owner_name} 创建了群组「{cleaned_title}」",
                meta={"owner_user_id": user_id},
            ).model_dump(),
        )
        await self._chat.set_read_cursor_monotonic(room_id=room_row.id, user_id=user_id, last_read_seq=1)
        await self._broadcast_room_summary_to_members(room_row.id)
        return await self.get_room(user_id=user_id, room_id=room_row.id)

    async def update_room(
        self,
        *,
        user_id: str,
        room_id: str,
        title: str | None = None,
        archived: bool | None = None,
    ) -> RoomResponse:
        await self._require_room_owner(room_id=room_id, user_id=user_id)
        cleaned_title: str | None = None
        if title is not None:
            cleaned_title = title.strip()
            if not cleaned_title or len(cleaned_title) > 120:
                raise ValidationError("room title must be 1..120 characters")
        updated = await self._chat.update_room(room_id, title=cleaned_title, archived=archived)
        if updated is None:
            raise NotFoundError(f"room {room_id} not found", code=ERR_ROOM_NOT_FOUND)
        room = room_from_row(updated)
        await self._redis.publish_chat_room_frame(room_id, RoomWatchFrame(type="room_upsert", room=room))
        await self._broadcast_room_summary_to_members(room_id)
        return RoomResponse(room=room)

    async def update_orchestration(
        self,
        *,
        user_id: str,
        room_id: str,
        leader_participant_id: str | None = None,
        clear_leader: bool = False,
        busy_delivery_policy: BusyDeliveryPolicy | None = None,
        paused: bool | None = None,
        max_auto_hops: int | None = None,
        reset_auto_hops: bool = False,
    ) -> RoomResponse:
        room_row, member = await self._require_room_member(room_id=room_id, user_id=user_id)
        owner_only_requested = (
            leader_participant_id is not None
            or clear_leader
            or busy_delivery_policy is not None
            or max_auto_hops is not None
        )
        if owner_only_requested and room_row.owner_user_id != user_id:
            raise ForbiddenError("only the room owner may update leader, policy, or max_auto_hops")
        if max_auto_hops is not None and (max_auto_hops < 0 or max_auto_hops > 1000):
            raise ValidationError("max_auto_hops must be between 0 and 1000")

        leader_changed = False
        new_leader_label = ""
        if clear_leader:
            leader_changed = room_row.leader_participant_id is not None
        elif leader_participant_id is not None:
            target = await self._chat.get_participant(leader_participant_id)
            if target is None or target.room_id != room_id or target.removed_at is not None or target.kind != "agent":
                raise NotFoundError(
                    f"active agent participant {leader_participant_id} not found in room {room_id}",
                    code=ERR_PARTICIPANT_NOT_FOUND,
                )
            leader_changed = room_row.leader_participant_id != target.id
            new_leader_label = f"@{target.handle} ({target.display_name})"

        pause_reason: str | None = None
        clear_pause_reason = False
        if paused is True:
            pause_reason = "manual"
        elif paused is False:
            clear_pause_reason = True

        updated = await self._chat.update_room(
            room_id,
            leader_participant_id=None if clear_leader else leader_participant_id,
            clear_leader=clear_leader,
            busy_delivery_policy=busy_delivery_policy,
            paused=paused,
            pause_reason=pause_reason,
            clear_pause_reason=clear_pause_reason,
            max_auto_hops=max_auto_hops,
            current_auto_hops=0 if (reset_auto_hops or paused is False) else None,
            increment_roster_version=leader_changed,
        )
        assert updated is not None
        room = room_from_row(updated)
        await self._redis.publish_chat_room_frame(room_id, RoomWatchFrame(type="room_upsert", room=room))

        if leader_changed:
            text = (
                f"{member.display_name} 取消了群组长"
                if clear_leader
                else f"{member.display_name} 将 {new_leader_label} 设为群组长"
            )
            ev_row, _ = await self._chat.append_event(
                room_id=room_id,
                kind="system",
                payload=SystemPayload(system_type="leader_changed", text=text).model_dump(),
            )
            await self._redis.publish_chat_room_frame(
                room_id,
                RoomWatchFrame(type="event_upsert", event=event_from_row(ev_row)),
            )

        if paused is not None and paused != room_row.paused:
            sys_type = "orchestration_paused" if paused else "orchestration_resumed"
            text = (
                f"{member.display_name} 暂停了群组自动流转"
                if paused
                else f"{member.display_name} 恢复了群组自动流转"
            )
            ev_row, _ = await self._chat.append_event(
                room_id=room_id,
                kind="system",
                payload=SystemPayload(system_type=sys_type, text=text).model_dump(),
            )
            await self._redis.publish_chat_room_frame(
                room_id,
                RoomWatchFrame(type="event_upsert", event=event_from_row(ev_row)),
            )

        await self._broadcast_room_summary_to_members(room_id)
        return RoomResponse(room=room)

    async def delete_room(self, *, user_id: str, room_id: str) -> bool:
        await self._require_room_owner(room_id=room_id, user_id=user_id)
        human_ids = await self._chat.list_active_human_user_ids(room_id)
        deleted = await self._chat.delete_room(room_id)
        if deleted:
            for uid in human_ids:
                await self._redis.publish_chat_user_event(
                    uid,
                    RoomsWatchFrame(type="room_removed", room_id=room_id).model_dump(),
                )
        return deleted

    # ------------------------------------------------------------------
    # Messages, Deliveries, Inline Approvals, Read Cursors
    # ------------------------------------------------------------------

    async def send_message(
        self,
        *,
        user_id: str,
        room_id: str,
        parts: Sequence[MessagePart],
        client_msg_id: str,
        busy_policy_override: BusyDeliveryPolicy | None = None,
        reply_to_seq: int | None = None,
    ) -> SendMessageResponse:
        room_row, sender_row = await self._require_room_member(room_id=room_id, user_id=user_id)
        if busy_policy_override == "interrupt" and room_row.owner_user_id != user_id:
            active_rows = await self._chat.list_active_participants(room_id)
            active_models = [participant_from_row(p) for p in active_rows]
            mentioned_ids = set(extract_mentioned_participant_ids(parts, active_models))
            target_agents = [p for p in active_rows if p.kind == "agent" and p.id in mentioned_ids]
            if not target_agents and room_row.leader_participant_id:
                leader = next(
                    (p for p in active_rows if p.kind == "agent" and p.id == room_row.leader_participant_id),
                    None,
                )
                if leader is not None:
                    target_agents = [leader]
            for target_agent in target_agents:
                if target_agent.device_id:
                    await self._require_device_access(user_id=user_id, device_id=target_agent.device_id)
        return await self._send_message_internal(
            room_row=room_row,
            sender_row=sender_row,
            parts=parts,
            client_msg_id=client_msg_id,
            busy_policy_override=busy_policy_override,
            reply_to_seq=reply_to_seq,
            triggered_by_human=True,
        )

    async def post_message_as_agent(
        self,
        *,
        user_id: str,
        room_id: str,
        as_handle: str,
        parts: Sequence[MessagePart],
        client_msg_id: str,
        allowed_device_ids: set[str] | None = None,
        busy_policy_override: BusyDeliveryPolicy | None = None,
        reply_to_seq: int | None = None,
    ) -> SendMessageResponse:
        """Post a message on behalf of an Agent participant (for Cloud MCP / ``orches group post --as``).
        Enforces BOTH device owner/collaborator permission AND ``grant.device_ids`` allowlist."""
        room_row, _human = await self._require_room_member(room_id=room_id, user_id=user_id)
        norm = normalize_handle(as_handle)
        if norm is None:
            raise ValidationError(f"invalid agent handle: {as_handle}")
        active = await self._chat.list_active_participants(room_id)
        agent_row = next((p for p in active if p.kind == "agent" and p.handle.lower() == norm), None)
        if agent_row is None or not agent_row.device_id:
            raise NotFoundError(
                f"agent participant @{norm} not found in room {room_id}",
                code=ERR_PARTICIPANT_NOT_FOUND,
            )

        await self._require_device_access(user_id=user_id, device_id=agent_row.device_id)
        if allowed_device_ids is not None and agent_row.device_id not in allowed_device_ids:
            raise ForbiddenError(
                f"MCP grant does not authorize device {agent_row.device_id} for @{norm}",
                code=ERR_DEVICE_PERMISSION_REQUIRED,
            )
        if busy_policy_override == "interrupt":
            raise ForbiddenError(
                "interrupt delivery policy is restricted to human-triggered messages",
                code=ERR_INTERRUPT_HUMAN_ONLY,
            )

        resp = await self._send_message_internal(
            room_row=room_row,
            sender_row=agent_row,
            parts=parts,
            client_msg_id=client_msg_id,
            busy_policy_override=busy_policy_override,
            reply_to_seq=reply_to_seq,
            triggered_by_human=False,
        )
        await self._chat.mark_wake_state_posted(room_id=room_id, participant_id=agent_row.id)
        replied_rows = await self._chat.mark_participant_deliveries_status(
            room_id=room_id,
            participant_id=agent_row.id,
            from_statuses=("delivered", "steered", "waiting_approval"),
            to_status="replied",
            max_event_seq=resp.event.seq,
        )
        for dlv_row in replied_rows:
            await self._redis.publish_chat_room_frame(
                room_id,
                RoomWatchFrame(type="delivery_upsert", delivery=delivery_from_row(dlv_row)),
            )
        return resp

    async def _send_message_internal(
        self,
        *,
        room_row: ChatRoomRow,
        sender_row: ChatParticipantRow,
        parts: Sequence[MessagePart],
        client_msg_id: str,
        busy_policy_override: BusyDeliveryPolicy | None,
        reply_to_seq: int | None,
        triggered_by_human: bool,
    ) -> SendMessageResponse:
        if not parts:
            raise ValidationError("message parts must be non-empty")
        cleaned_cmid = client_msg_id.strip()
        if not cleaned_cmid or len(cleaned_cmid) > 128:
            raise ValidationError("client_msg_id must be 1..128 characters")
        preview = derive_preview_text(parts)
        payload = MessagePayload(
            sender_participant_id=sender_row.id,
            sender_kind="human" if triggered_by_human else "agent",
            parts=list(parts),
            preview_text=preview,
            reply_to_seq=reply_to_seq,
        )
        ev_row, created = await self._chat.append_event(
            room_id=room_row.id,
            kind="message",
            payload=payload.model_dump(),
            client_msg_id=cleaned_cmid,
            reset_auto_hops=triggered_by_human,
        )
        event = event_from_row(ev_row)
        if not created:
            existing_dlvs = await self._chat.list_deliveries_for_events(room_row.id, [ev_row.id])
            return SendMessageResponse(
                event=event,
                deliveries=[delivery_from_row(d) for d in existing_dlvs],
                deduplicated=True,
            )

        await self._redis.publish_chat_room_frame(
            room_row.id,
            RoomWatchFrame(type="event_upsert", event=event),
        )
        fresh_room_row = await self._chat.get_room(room_row.id) or room_row
        fresh_room = room_from_row(fresh_room_row)
        if triggered_by_human and room_row.current_auto_hops != 0:
            await self._redis.publish_chat_room_frame(
                room_row.id,
                RoomWatchFrame(type="room_upsert", room=fresh_room),
            )
        active_parts = [participant_from_row(p) for p in await self._chat.list_active_participants(room_row.id)]
        deliveries = await self._router.dispatch_message(
            room=fresh_room,
            event=event,
            sender=participant_from_row(sender_row),
            participants=active_parts,
            busy_policy_override=busy_policy_override,
            triggered_by_human=triggered_by_human,
        )
        if triggered_by_human and sender_row.user_id:
            await self._chat.set_read_cursor_monotonic(
                room_id=room_row.id,
                user_id=sender_row.user_id,
                last_read_seq=event.seq,
            )
        await self._broadcast_room_summary_to_members(room_row.id)
        return SendMessageResponse(event=event, deliveries=deliveries, deduplicated=False)

    async def retry_delivery(
        self,
        *,
        user_id: str,
        room_id: str,
        delivery_id: str,
        busy_policy_override: BusyDeliveryPolicy | None = None,
    ) -> DeliveryResponse:
        room_row, _member = await self._require_room_member(room_id=room_id, user_id=user_id)
        dlv = await self._chat.get_delivery(delivery_id)
        if dlv is None or dlv.room_id != room_id:
            raise NotFoundError(f"delivery {delivery_id} not found", code="not_found")
        if dlv.status not in ("failed", "offline_queued", "deferred", "expired"):
            raise ConflictError(f"delivery {delivery_id} in status '{dlv.status}' cannot be retried")
        if busy_policy_override == "interrupt" and room_row.owner_user_id != user_id:
            target = await self._chat.get_participant(dlv.target_participant_id)
            if target is not None and target.device_id:
                await self._require_device_access(user_id=user_id, device_id=target.device_id)
        updated = await self._router.execute_delivery(
            delivery_id,
            triggered_by_human=True,
            busy_policy_override=busy_policy_override,
        )
        return DeliveryResponse(delivery=updated)

    async def cancel_delivery(
        self,
        *,
        user_id: str,
        room_id: str,
        delivery_id: str,
    ) -> DeliveryResponse:
        await self._require_room_member(room_id=room_id, user_id=user_id)
        dlv = await self._chat.get_delivery(delivery_id)
        if dlv is None or dlv.room_id != room_id:
            raise NotFoundError(f"delivery {delivery_id} not found", code="not_found")
        if dlv.status not in ("pending", "offline_queued", "deferred"):
            raise ConflictError(f"delivery {delivery_id} in status '{dlv.status}' cannot be cancelled")
        updated = await self._chat.update_delivery_status(delivery_id, status="cancelled", clear_error=True)
        assert updated is not None
        model = delivery_from_row(updated)
        await self._redis.publish_chat_room_frame(
            room_id,
            RoomWatchFrame(type="delivery_upsert", delivery=model),
        )
        return DeliveryResponse(delivery=model)

    async def answer_interaction(
        self,
        *,
        user_id: str,
        room_id: str,
        event_id: str,
        option_id: str,
        reason: str | None = None,
    ) -> EventResponse:
        _room, member = await self._require_room_member(room_id=room_id, user_id=user_id)
        ev_row = await self._chat.get_event(event_id)
        if ev_row is None or ev_row.room_id != room_id or ev_row.kind != "interaction":
            raise NotFoundError(f"interaction event {event_id} not found", code="not_found")

        ix = InteractionPayload.model_validate(json.loads(ev_row.payload_json))
        await self._require_device_access(user_id=user_id, device_id=ix.device_id)
        if ix.status != "pending":
            raise ConflictError(
                f"interaction {ix.interaction_id} is already {ix.status}",
                code=ERR_INTERACTION_CLOSED,
            )
        if not ix.can_answer_inline:
            raise ValidationError(
                "this interaction requires native 1v1 session UI and cannot be answered inline",
                code=ERR_INTERACTION_NOT_INLINE,
            )
        matched_opt = next((o for o in ix.options if o.id == option_id), None)
        if matched_opt is None:
            raise ValidationError(f"invalid option_id '{option_id}' for interaction {ix.interaction_id}")

        interact_payload: dict[str, Any] = {
            "session_id": ix.session_id,
            "interaction_id": ix.interaction_id,
            "action_id": option_id,
        }
        if reason is not None and reason.strip():
            interact_payload["input"] = reason.strip()

        try:
            interact_res = await self._routers.call_device_rpc(
                device_id=ix.device_id,
                service=AAP_SESSIONS_SERVICE_NAME,
                method="interact",
                payload=interact_payload,
                on_behalf_of=f"user:{user_id}",
                via="chat",
                mcp_client="aa.chat.v1",
                timeout=15.0,
            )
        except MeshCallError as exc:
            details = exc.details if isinstance(exc.details, dict) else {}
            err_code = str(getattr(exc, "code", "") or "").lower()
            err_reason = str(details.get("reason") or "").lower()
            if (
                err_code == "interaction_closed"
                or err_reason == "interaction_closed"
                or "interaction_closed" in str(exc).lower()
            ):
                raise ConflictError(
                    f"interaction {ix.interaction_id} is already closed",
                    code=ERR_INTERACTION_CLOSED,
                ) from exc
            raise

        if isinstance(interact_res, dict) and interact_res.get("resolved") is False:
            raise ConflictError(
                f"interaction {ix.interaction_id} is already closed",
                code=ERR_INTERACTION_CLOSED,
            )

        resolved_ix = ix.model_copy(
            update={
                "status": "resolved",
                "resolved_by_user_id": user_id,
                "resolved_by_display_name": member.display_name,
                "resolved_option_label": matched_opt.label,
                "resolved_at": utc_now_iso(),
            }
        )
        upd_row = await self._chat.update_interaction_event_if_pending(
            ev_row.id,
            payload=resolved_ix.model_dump(),
        )
        if upd_row is None:
            raise ConflictError(
                f"interaction {ix.interaction_id} is already closed",
                code=ERR_INTERACTION_CLOSED,
            )
        event_model = event_from_row(upd_row)
        await self._redis.publish_chat_room_frame(
            room_id,
            RoomWatchFrame(type="event_upsert", event=event_model),
        )
        resumed = await self._chat.mark_participant_deliveries_status(
            room_id=room_id,
            participant_id=ix.source_participant_id,
            from_statuses=("waiting_approval",),
            to_status="delivered",
        )
        for dlv_row in resumed:
            await self._redis.publish_chat_room_frame(
                room_id,
                RoomWatchFrame(type="delivery_upsert", delivery=delivery_from_row(dlv_row)),
            )
        await self._broadcast_room_summary_to_members(room_id)
        return EventResponse(event=event_model)

    async def set_read_cursor(
        self,
        *,
        user_id: str,
        room_id: str,
        last_read_seq: int,
    ) -> ReadCursorResponse:
        await self._require_room_member(room_id=room_id, user_id=user_id)
        if last_read_seq < 0:
            raise ValidationError("last_read_seq must be >= 0")
        row = await self._chat.set_read_cursor_monotonic(
            room_id=room_id,
            user_id=user_id,
            last_read_seq=last_read_seq,
        )
        cursor = cursor_from_row(row)
        await self._redis.publish_chat_user_event(
            user_id,
            RoomsWatchFrame(type="cursor_upsert", room_id=room_id, read_cursor=cursor).model_dump(),
        )
        return ReadCursorResponse(read_cursor=cursor)
