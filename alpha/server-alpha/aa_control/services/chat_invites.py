"""Invite lifecycle mixin for ``ChatService`` (post-login RPCs, zero standalone HTTP endpoints)."""

from __future__ import annotations

import time
from urllib.parse import urlencode

from aa_control.core.auth import generate_opaque_token, hash_secret_digest
from aa_control.core.chat_models import (
    ERR_INVITE_INVALID,
    CreateRoomInviteResponse,
    ListRoomInvitesResponse,
    RoomDetailResponse,
    RoomInvitePreviewResponse,
    RoomInviteView,
    RoomWatchFrame,
    SystemPayload,
)
from aa_control.core.config import ControlSettings
from aa_control.core.errors import ConflictError, ForbiddenError, NotFoundError, ValidationError
from aa_control.core.utc import unix_ms_to_iso
from aa_control.infra.db.repos.chat_repository import (
    ChatInviteRow,
    ChatParticipantRow,
    ChatRepository,
    ChatRoomRow,
)
from aa_control.infra.db.repositories import ControlRepository, UserRow
from aa_control.infra.redis_store import RedisControlStore
from aa_control.services.chat_envelope import generate_unique_handle
from aa_control.services.chat_router import event_from_row, participant_from_row, room_from_row


def to_invite_view(row: ChatInviteRow) -> RoomInviteView:
    return RoomInviteView(
        invite_id=row.id,
        room_id=row.room_id,
        invitee_email=row.invitee_email,
        expires_at=unix_ms_to_iso(row.expires_at * 1000),
        created_at=row.created_at,
        accepted_at=row.accepted_at,
        revoked_at=row.revoked_at,
    )


def user_display_name(user: UserRow | None, fallback_user_id: str) -> str:
    if user is None:
        return fallback_user_id
    return (user.display_name or "").strip() or (user.email or "").strip() or user.id


class ChatInvitesMixin:
    """Room invitation create / list / revoke / preview / accept operations."""

    _settings: ControlSettings
    _chat: ChatRepository
    _control: ControlRepository
    _redis: RedisControlStore

    async def _require_room_owner(
        self,
        *,
        room_id: str,
        user_id: str,
    ) -> tuple[ChatRoomRow, ChatParticipantRow]: ...

    async def _broadcast_room_summary_to_members(self, room_id: str) -> None: ...

    async def get_room(self, *, user_id: str, room_id: str) -> RoomDetailResponse: ...

    async def create_invite(
        self,
        *,
        user_id: str,
        room_id: str,
        invitee_email: str | None = None,
        expires_in_hours: int = 72,
    ) -> CreateRoomInviteResponse:
        await self._require_room_owner(room_id=room_id, user_id=user_id)
        if expires_in_hours < 1 or expires_in_hours > 24 * 30:
            raise ValidationError("expires_in_hours must be between 1 and 720")
        cleaned_email: str | None = None
        if invitee_email is not None and invitee_email.strip():
            candidate = invitee_email.strip().lower()
            if "@" not in candidate or " " in candidate:
                raise ValidationError("invalid invitee_email")
            cleaned_email = candidate

        raw_token = generate_opaque_token("aaginv_", 24)
        expires_at = int(time.time()) + expires_in_hours * 3600
        row = await self._chat.create_invite(
            room_id=room_id,
            created_by_user_id=user_id,
            token_hash=hash_secret_digest(raw_token),
            invitee_email=cleaned_email,
            expires_at=expires_at,
        )
        base = (self._settings.web_origin or self._settings.public_origin or "").rstrip("/")
        invite_url = f"{base}/groups/accept?{urlencode({'token': raw_token})}"
        return CreateRoomInviteResponse(invite=to_invite_view(row), token=raw_token, invite_url=invite_url)

    async def list_invites(self, *, user_id: str, room_id: str) -> ListRoomInvitesResponse:
        await self._require_room_owner(room_id=room_id, user_id=user_id)
        rows = await self._chat.list_invites(room_id)
        return ListRoomInvitesResponse(invites=[to_invite_view(r) for r in rows])

    async def revoke_invite(self, *, user_id: str, room_id: str, invite_id: str) -> bool:
        await self._require_room_owner(room_id=room_id, user_id=user_id)
        revoked = await self._chat.revoke_invite(room_id=room_id, invite_id=invite_id)
        if not revoked:
            raise NotFoundError(f"invite {invite_id} not found", code=ERR_INVITE_INVALID)
        return True

    async def _resolve_invite(
        self,
        *,
        user_id: str,
        token: str,
    ) -> tuple[ChatInviteRow, ChatRoomRow, UserRow, bool]:
        cleaned = token.strip()
        if not cleaned:
            raise NotFoundError("invite token is invalid", code=ERR_INVITE_INVALID)
        invite = await self._chat.get_invite_by_token_hash(hash_secret_digest(cleaned))
        if invite is None:
            raise NotFoundError("invite not found or invalid", code=ERR_INVITE_INVALID)
        room = await self._chat.get_room(invite.room_id)
        if room is None or room.archived_at is not None:
            raise NotFoundError("invited room no longer exists", code=ERR_INVITE_INVALID)
        user = await self._control.get_user_by_id(user_id)
        if user is None or user.disabled:
            raise ForbiddenError("user account is unavailable")
        existing = await self._chat.get_active_human_participant(room.id, user.id)
        already_member = existing is not None
        if not already_member:
            if invite.revoked_at is not None:
                raise ConflictError("invite has been revoked", code=ERR_INVITE_INVALID)
            if invite.expires_at <= int(time.time()):
                raise ConflictError("invite has expired", code=ERR_INVITE_INVALID)
            if invite.accepted_at is not None and invite.accepted_by_user_id != user.id:
                raise ConflictError("invite has already been used", code=ERR_INVITE_INVALID)
            if invite.invitee_email is not None:
                caller_email = (user.email or "").strip().lower()
                if not caller_email or caller_email != invite.invitee_email.strip().lower():
                    raise ForbiddenError("invite is bound to a different email address", code=ERR_INVITE_INVALID)
        return invite, room, user, already_member

    async def preview_invite(self, *, user_id: str, token: str) -> RoomInvitePreviewResponse:
        invite, room, _user, already_member = await self._resolve_invite(user_id=user_id, token=token)
        owner = await self._control.get_user_by_id(room.owner_user_id)
        parts = await self._chat.list_active_participants(room.id)
        return RoomInvitePreviewResponse(
            invite_id=invite.id,
            room_id=room.id,
            room_title=room.title,
            owner_display_name=user_display_name(owner, room.owner_user_id),
            participant_count=len(parts),
            encryption="none",
            invitee_email=invite.invitee_email,
            expires_at=unix_ms_to_iso(invite.expires_at * 1000),
            already_member=already_member,
        )

    async def accept_invite(self, *, user_id: str, token: str) -> RoomDetailResponse:
        invite, room, user, already_member = await self._resolve_invite(user_id=user_id, token=token)
        if not already_member:
            active = await self._chat.list_active_participants(room.id)
            handle = generate_unique_handle(
                user.display_name or (user.email or user.id),
                {p.handle for p in active},
                fallback="member",
            )
            display_name = user_display_name(user, user.id)
            part_row = await self._chat.add_human_participant(
                room_id=room.id,
                user_id=user.id,
                handle=handle,
                display_name=display_name,
                role="member",
                email=user.email,
                avatar_url=user.avatar,
                bump_roster=True,
            )
            await self._chat.mark_invite_accepted(invite_id=invite.id, user_id=user.id)
            updated_room = await self._chat.get_room(room.id)
            assert updated_room is not None
            ev_row, _ = await self._chat.append_event(
                room_id=room.id,
                kind="system",
                payload=SystemPayload(
                    system_type="participant_joined",
                    text=f"{display_name} (@{handle}) 加入了群组",
                    meta={"participant_id": part_row.id, "user_id": user.id},
                ).model_dump(),
            )
            await self._redis.publish_chat_room_frame(
                room.id,
                RoomWatchFrame(type="room_upsert", room=room_from_row(updated_room)),
            )
            await self._redis.publish_chat_room_frame(
                room.id,
                RoomWatchFrame(type="participant_upsert", participant=participant_from_row(part_row)),
            )
            await self._redis.publish_chat_room_frame(
                room.id,
                RoomWatchFrame(type="event_upsert", event=event_from_row(ev_row)),
            )
            await self._broadcast_room_summary_to_members(room.id)
        return await self.get_room(user_id=user.id, room_id=room.id)
