"""Participant addition, session validation, and cascading removal mixin for ``ChatService``."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from meshcall import MeshCallError, PermissionDeniedError

from aa_control.core.chat_models import (
    ERR_DEVICE_E2EE_UNSUPPORTED,
    ERR_DEVICE_PERMISSION_REQUIRED,
    ERR_HANDLE_TAKEN,
    ERR_PARTICIPANT_NOT_FOUND,
    ERR_SESSION_ALREADY_IN_ROOM,
    ParticipantResponse,
    RoomsWatchFrame,
    RoomWatchFrame,
    SystemPayload,
)
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError, ValidationError
from aa_control.infra.db.repos.chat_repository import (
    ChatParticipantRow,
    ChatRepository,
    ChatRoomRow,
)
from aa_control.infra.db.repositories import ControlRepository, DeviceRow
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import AAP_SESSIONS_SERVICE_NAME, RouterPoolPort
from aa_control.services.chat_envelope import generate_unique_handle, normalize_handle
from aa_control.services.chat_router import (
    delivery_from_row,
    event_from_row,
    participant_from_row,
    room_from_row,
)


class ChatMembershipMixin:
    """Participant validation, join, leave, and cascading unbind operations."""

    _chat: ChatRepository
    _control: ControlRepository
    _redis: RedisControlStore
    _routers: RouterPoolPort

    if TYPE_CHECKING:
        async def _require_room_member(
            self,
            *,
            room_id: str,
            user_id: str,
        ) -> tuple[ChatRoomRow, ChatParticipantRow]: ...

        async def _require_device_access(
            self,
            *,
            user_id: str,
            device_id: str,
        ) -> tuple[DeviceRow, str]: ...

        async def _broadcast_room_summary_to_members(self, room_id: str) -> None: ...

    async def _validate_agent_session_addition(
        self,
        *,
        user_id: str,
        device_id: str,
        session_id: str,
        explicit_handle: str | None,
        existing_handles: set[str],
        seen_sessions: set[tuple[str, str]],
    ) -> dict[str, Any]:
        cleaned_dev = device_id.strip()
        cleaned_sess = session_id.strip()
        if not cleaned_dev or not cleaned_sess:
            raise ValidationError("device_id and session_id are required")
        if (cleaned_dev, cleaned_sess) in seen_sessions:
            raise ConflictError(
                "duplicate session in room addition request",
                code=ERR_SESSION_ALREADY_IN_ROOM,
            )
        seen_sessions.add((cleaned_dev, cleaned_sess))

        device, _role = await self._require_device_access(user_id=user_id, device_id=cleaned_dev)
        presence = await self._redis.get_presence(device.id)
        effective_mode = presence.mode_hint if presence is not None else device.mode_hint
        if effective_mode == "encrypted":
            raise ForbiddenError(
                f"device {device.id} uses end-to-end encryption and cannot join cloud groups",
                code=ERR_DEVICE_E2EE_UNSUPPORTED,
            )

        existing_binding = await self._chat.get_active_agent_by_session(
            device_id=device.id,
            session_id=cleaned_sess,
        )
        if existing_binding is not None:
            raise ConflictError(
                f"session {cleaned_sess} on device {device.id} is already in room {existing_binding.room_id}",
                code=ERR_SESSION_ALREADY_IN_ROOM,
            )

        agent_id = cleaned_sess.split(":", 1)[0] if ":" in cleaned_sess else "agent"
        agent_name = agent_id
        session_title = cleaned_sess
        cwd: str | None = None
        activity = "idle" if presence is not None else "offline"

        digest = await self._redis.get_normal_device_digest(user_id=device.user_id, device_id=device.id)
        if digest is not None:
            for item in digest.payload.sessions:
                if item.id == cleaned_sess:
                    agent_id = item.agent or agent_id
                    agent_name = agent_id
                    session_title = item.title or session_title
                    cwd = item.cwd or None
                    if presence is not None and item.state in ("idle", "running", "waiting", "error"):
                        activity = item.state
                    break

        if presence is not None:
            try:
                snap = await self._routers.call_device_rpc(
                    device_id=device.id,
                    service=AAP_SESSIONS_SERVICE_NAME,
                    method="get_snapshot",
                    payload={"session_id": cleaned_sess, "max_turns": 0},
                    on_behalf_of=f"user:{user_id}",
                    via="chat",
                    mcp_client="aa.chat.v1",
                    timeout=5.0,
                )
                sess_obj = (
                    snap.get("session")
                    if isinstance(snap, dict) and isinstance(snap.get("session"), dict)
                    else None
                )
                if sess_obj is not None:
                    raw_agent = sess_obj.get("agent")
                    if isinstance(raw_agent, dict):
                        agent_id = str(raw_agent.get("id") or agent_id)
                        agent_name = str(raw_agent.get("title") or raw_agent.get("name") or agent_id)
                    elif isinstance(raw_agent, str) and raw_agent.strip():
                        agent_id = raw_agent.strip()
                        agent_name = agent_id
                    if isinstance(sess_obj.get("title"), str) and sess_obj["title"].strip():
                        session_title = sess_obj["title"].strip()
                    if isinstance(sess_obj.get("cwd"), str) and sess_obj["cwd"].strip():
                        cwd = sess_obj["cwd"].strip()
            except PermissionDeniedError as exc:
                raise ForbiddenError(
                    f"device {device.id} denied cloud access ({exc}); enable Cloud/MCP access on this device first",
                    code=ERR_DEVICE_PERMISSION_REQUIRED,
                ) from exc
            except MeshCallError as exc:
                details = exc.details if isinstance(exc.details, dict) else {}
                reason = str(details.get("reason") or getattr(exc, "code", "") or "").lower()
                if reason in ("mcp_disabled", "permission_denied") or "mcp_disabled" in str(exc).lower():
                    raise ForbiddenError(
                        f"device {device.id} denied cloud access ({reason or exc}); enable Cloud/MCP access on this device first",
                        code=ERR_DEVICE_PERMISSION_REQUIRED,
                    ) from exc
            except Exception:  # noqa: BLE001
                pass

        if explicit_handle is not None and explicit_handle.strip():
            norm = normalize_handle(explicit_handle)
            if norm is None:
                raise ValidationError(
                    "handle must match ^[a-z0-9][a-z0-9_-]{0,31}$",
                    code="invalid_argument",
                )
            if norm in existing_handles:
                raise ConflictError(f"handle @{norm} is already taken in this room", code=ERR_HANDLE_TAKEN)
            handle = norm
        else:
            handle = generate_unique_handle(
                f"{agent_id}-{session_title}" if session_title != cleaned_sess else agent_id,
                existing_handles,
                fallback="agent",
            )
        existing_handles.add(handle)

        return {
            "device": device,
            "session_id": cleaned_sess,
            "handle": handle,
            "display_name": session_title,
            "agent_id": agent_id,
            "agent_name": agent_name,
            "cwd": cwd,
            "activity": activity,
        }

    async def add_agent_participant(
        self,
        *,
        user_id: str,
        room_id: str,
        device_id: str,
        session_id: str,
        handle: str | None = None,
        display_name: str | None = None,
    ) -> ParticipantResponse:
        room_row, member = await self._require_room_member(room_id=room_id, user_id=user_id)
        active = await self._chat.list_active_participants(room_id)
        existing_handles = {p.handle.lower() for p in active}
        spec = await self._validate_agent_session_addition(
            user_id=user_id,
            device_id=device_id,
            session_id=session_id,
            explicit_handle=handle,
            existing_handles=existing_handles,
            seen_sessions=set(),
        )
        if display_name and display_name.strip():
            spec["display_name"] = display_name.strip()

        dev: DeviceRow = spec["device"]
        part_row = await self._chat.add_agent_participant(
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
            bump_roster=True,
        )
        updated_room = await self._chat.get_room(room_id)
        assert updated_room is not None
        part_model = participant_from_row(part_row)
        room_model = room_from_row(updated_room)

        ev_row, _ = await self._chat.append_event(
            room_id=room_id,
            kind="system",
            payload=SystemPayload(
                system_type="participant_joined",
                text=f"{member.display_name} 将 @{part_model.handle} ({part_model.display_name}) 加入群组",
                meta={"participant_id": part_model.id},
            ).model_dump(),
        )
        await self._redis.publish_chat_room_frame(room_id, RoomWatchFrame(type="room_upsert", room=room_model))
        await self._redis.publish_chat_room_frame(
            room_id,
            RoomWatchFrame(type="participant_upsert", participant=part_model),
        )
        await self._redis.publish_chat_room_frame(
            room_id,
            RoomWatchFrame(type="event_upsert", event=event_from_row(ev_row)),
        )
        for uid in await self._chat.list_active_human_user_ids(room_id):
            await self._redis.publish_chat_user_event(
                uid,
                {"type": "viewer_capabilities_invalidated", "room_id": room_id, "device_id": dev.id},
            )
        await self._broadcast_room_summary_to_members(room_id)
        return ParticipantResponse(participant=part_model, room=room_model)

    async def remove_participant(
        self,
        *,
        user_id: str,
        room_id: str,
        participant_id: str,
    ) -> bool:
        room_row, actor_member = await self._require_room_member(room_id=room_id, user_id=user_id)
        target = await self._chat.get_participant(participant_id)
        if target is None or target.room_id != room_id or target.removed_at is not None:
            raise NotFoundError(
                f"participant {participant_id} not found in room {room_id}",
                code=ERR_PARTICIPANT_NOT_FOUND,
            )
        is_owner = room_row.owner_user_id == user_id
        if target.kind == "human":
            if target.user_id == room_row.owner_user_id:
                raise ForbiddenError("room owner cannot be removed; delete the room instead")
            if not is_owner:
                raise ForbiddenError("only the room owner may remove human participants")
        else:
            if not is_owner and target.added_by_user_id != user_id:
                raise ForbiddenError("you may only remove agent participants that you added")

        await self._execute_participant_removal(
            room_row=room_row,
            target=target,
            actor_name=actor_member.display_name,
            left_voluntarily=False,
        )
        return True

    async def leave_room(self, *, user_id: str, room_id: str) -> bool:
        room_row, member = await self._require_room_member(room_id=room_id, user_id=user_id)
        if room_row.owner_user_id == user_id:
            raise ForbiddenError("room owner cannot leave; delete the room instead")
        await self._execute_participant_removal(
            room_row=room_row,
            target=member,
            actor_name=member.display_name,
            left_voluntarily=True,
        )
        return True

    async def _execute_participant_removal(
        self,
        *,
        room_row: ChatRoomRow,
        target: ChatParticipantRow,
        actor_name: str,
        left_voluntarily: bool,
    ) -> None:
        active = await self._chat.list_active_participants(room_row.id)
        ids_to_remove = [target.id]
        if target.kind == "human" and target.user_id:
            remaining_humans = {
                p.user_id
                for p in active
                if p.kind == "human" and p.id != target.id and p.user_id
            }
            for p in active:
                if p.kind == "agent" and p.added_by_user_id == target.user_id:
                    if p.subject_owner_user_id == target.user_id or p.subject_owner_user_id not in remaining_humans:
                        ids_to_remove.append(p.id)

        removed_rows, cancelled_dlvs, updated_room = await self._chat.remove_participants_cascade(
            room_id=room_row.id,
            participant_ids=ids_to_remove,
        )
        if updated_room is not None:
            await self._redis.publish_chat_room_frame(
                room_row.id,
                RoomWatchFrame(type="room_upsert", room=room_from_row(updated_room)),
            )
        for dlv_row in cancelled_dlvs:
            await self._redis.publish_chat_room_frame(
                room_row.id,
                RoomWatchFrame(type="delivery_upsert", delivery=delivery_from_row(dlv_row)),
            )
        for rem in removed_rows:
            await self._redis.publish_chat_room_frame(
                room_row.id,
                RoomWatchFrame(type="participant_removed", participant_id=rem.id),
            )
        if target.kind == "human" and target.user_id:
            await self._redis.publish_chat_user_event(
                target.user_id,
                RoomsWatchFrame(type="room_removed", room_id=room_row.id).model_dump(),
            )
        text = (
            f"{target.display_name} 退出了群组"
            if left_voluntarily
            else f"{actor_name} 将 @{target.handle} ({target.display_name}) 移出群组"
        )
        ev_row, _ = await self._chat.append_event(
            room_id=room_row.id,
            kind="system",
            payload=SystemPayload(
                system_type="participant_left",
                text=text,
                meta={"participant_id": target.id, "removed_count": str(len(removed_rows))},
            ).model_dump(),
        )
        await self._redis.publish_chat_room_frame(
            room_row.id,
            RoomWatchFrame(type="event_upsert", event=event_from_row(ev_row)),
        )
        for uid in await self._chat.list_active_human_user_ids(room_row.id):
            await self._redis.publish_chat_user_event(
                uid,
                {"type": "viewer_capabilities_invalidated", "room_id": room_row.id},
            )
        await self._broadcast_room_summary_to_members(room_row.id)
