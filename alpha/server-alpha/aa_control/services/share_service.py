from __future__ import annotations

import time
from collections.abc import Awaitable, Callable
from urllib.parse import urlencode

from loguru import logger

from aa_control.core.auth import generate_opaque_token, hash_secret_digest
from aa_control.core.config import ControlSettings
from aa_control.core.errors import (
    ConflictError,
    ForbiddenError,
    NotFoundError,
    RateLimitError,
    ValidationError,
)
from aa_control.core.models import (
    AcceptShareInviteResponse,
    CreateShareInviteRequest,
    CreateShareInviteResponse,
    DeviceRecord,
    DeviceShareInviteView,
    DeviceShareMemberView,
    DeviceSharesListResponse,
    RevokeShareResponse,
    ShareInvitePreviewResponse,
    UserView,
    WatchDevicesEvent,
)
from aa_control.core.sharing import parse_share_principal
from aa_control.core.utc import unix_ms_to_iso
from aa_control.infra.db.repositories import (
    ControlRepository,
    DeviceRow,
    DeviceShareInviteRow,
    DeviceShareMemberRow,
    DeviceShareRow,
    SharedDeviceRow,
)
from aa_control.infra.redis_store import PresenceSnapshot, RedisControlStore
from aa_control.infra.router_pool import RouterPoolPort
from aa_control.services.device_service import merge_shared_device

MAX_ACTIVE_SHARES_PER_DEVICE = 20
MAX_ACTIVE_INVITES_PER_DEVICE = 20


def _to_member_view(
    row: DeviceShareMemberRow,
    *,
    active_connections: int = 0,
) -> DeviceShareMemberView:
    count = max(0, int(active_connections))
    return DeviceShareMemberView(
        share_id=row.share.id,
        device_id=row.share.device_id,
        guest_user_id=row.share.guest_user_id,
        guest_email=row.guest_email,
        guest_display_name=row.guest_display_name,
        guest_avatar=row.guest_avatar,
        role=row.share.role,  # type: ignore[arg-type]
        status=row.share.status,  # type: ignore[arg-type]
        created_at=row.share.created_at,
        connected=count > 0,
        active_connections=count,
    )


def _to_invite_view(row: DeviceShareInviteRow) -> DeviceShareInviteView:
    return DeviceShareInviteView(
        invite_id=row.id,
        device_id=row.device_id,
        invitee_email=row.invitee_email,
        role=row.role,  # type: ignore[arg-type]
        max_uses=row.max_uses,
        use_count=row.use_count,
        expires_at=unix_ms_to_iso(row.expires_at * 1000),
        created_at=row.created_at,
    )


class ShareService:
    """Device sharing lifecycle: invites, acceptance, revocation, and offline E2EE revocation replay."""

    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
        on_device_access_changed: Callable[[str, str], Awaitable[None]] | None = None,
    ) -> None:
        self._settings = settings
        self._repo = repo
        self._redis = redis_store
        self._routers = router_pool
        self._on_device_access_changed = on_device_access_changed

    def set_on_device_access_changed(
        self,
        callback: Callable[[str, str], Awaitable[None]] | None,
    ) -> None:
        self._on_device_access_changed = callback

    async def list_shares(
        self,
        *,
        user_id: str,
        device_id: str,
    ) -> DeviceSharesListResponse:
        device = await self._require_owned_device(user_id=user_id, device_id=device_id)
        shares = await self._repo.list_active_shares_for_device(device.id)
        invites = await self._repo.list_active_share_invites_for_device(device.id)
        connections_by_share: dict[str, int] = {}
        connections_by_guest: dict[str, int] = {}
        if shares and await self._redis.get_presence(device.id) is not None:
            try:
                tunnels = await self._routers.list_tunnels(device_id=device.id)
            except Exception as exc:  # noqa: BLE001
                logger.debug("list_tunnels failed while listing shares for device={}: {}", device.id, exc)
                tunnels = []
            for tunnel in tunnels:
                if tunnel.instance_id != device.id or not tunnel.online or tunnel.connections <= 0:
                    continue
                parsed = parse_share_principal(tunnel.principal)
                if parsed is None:
                    continue
                share_id, guest_user_id, _client_id = parsed
                connections_by_share[share_id] = connections_by_share.get(share_id, 0) + tunnel.connections
                connections_by_guest[guest_user_id] = connections_by_guest.get(guest_user_id, 0) + tunnel.connections
        return DeviceSharesListResponse(
            device_id=device.id,
            shares=[
                _to_member_view(
                    s,
                    active_connections=connections_by_share.get(
                        s.share.id,
                        connections_by_guest.get(s.share.guest_user_id, 0),
                    ),
                )
                for s in shares
            ],
            invites=[_to_invite_view(i) for i in invites],
        )

    async def create_invite(
        self,
        *,
        owner: UserView,
        device_id: str,
        req: CreateShareInviteRequest,
        origin_fallback: str,
        actor: str,
    ) -> CreateShareInviteResponse:
        allowed = await self._redis.check_rate_limit(
            bucket=f"share-invite-create:{owner.id}",
            limit=30,
            window_seconds=60,
        )
        if not allowed:
            raise RateLimitError("too many share invite requests; please try again shortly")

        device = await self._require_owned_device(user_id=owner.id, device_id=device_id)

        cleaned_email: str | None = None
        if req.invitee_email is not None:
            candidate = req.invitee_email.strip().lower()
            if candidate:
                if "@" not in candidate or candidate.startswith("@") or candidate.endswith("@") or " " in candidate:
                    raise ValidationError("invalid invitee email address", code="invalid_email")
                if owner.email and candidate == owner.email.strip().lower():
                    raise ValidationError("cannot share a device with yourself", code="cannot_share_self")
                cleaned_email = candidate

        active_invites = await self._repo.list_active_share_invites_for_device(device.id)
        if len(active_invites) >= MAX_ACTIVE_INVITES_PER_DEVICE:
            raise ForbiddenError(
                f"maximum {MAX_ACTIVE_INVITES_PER_DEVICE} active share invites allowed per device",
                code="share_invite_limit_reached",
            )

        effective_max_uses = 1 if cleaned_email is not None else req.max_uses
        raw_token = generate_opaque_token("aashi_", 24)
        expires_at_unix = int(time.time()) + req.expires_in_hours * 3600
        invite = await self._repo.create_share_invite(
            device_id=device.id,
            owner_user_id=owner.id,
            token_hash=hash_secret_digest(raw_token),
            invitee_email=cleaned_email,
            role="collaborator",
            max_uses=effective_max_uses,
            expires_at=expires_at_unix,
        )

        share_base = (self._settings.web_origin or self._settings.public_origin or origin_fallback).rstrip("/")
        share_url = f"{share_base}/share/accept?{urlencode({'token': raw_token})}"

        await self._repo.record_audit(
            user_id=owner.id,
            actor=actor,
            action="device.share.invite_create",
            device_id=device.id,
            metadata={
                "invite_id": invite.id,
                "targeted": cleaned_email is not None,
                "max_uses": effective_max_uses,
                "expires_in_hours": req.expires_in_hours,
            },
        )
        return CreateShareInviteResponse(
            invite=_to_invite_view(invite),
            token=raw_token,
            share_url=share_url,
        )

    async def revoke_invite(
        self,
        *,
        user_id: str,
        device_id: str,
        invite_id: str,
        actor: str,
    ) -> bool:
        device = await self._require_owned_device(user_id=user_id, device_id=device_id)
        revoked = await self._repo.revoke_share_invite(invite_id=invite_id, device_id=device.id)
        if not revoked:
            raise NotFoundError(f"share invite {invite_id} not found", code="share_invite_not_found")
        await self._repo.record_audit(
            user_id=user_id,
            actor=actor,
            action="device.share.invite_revoke",
            device_id=device.id,
            metadata={"invite_id": invite_id},
        )
        return True

    async def preview_invite(
        self,
        *,
        user: UserView,
        token: str,
    ) -> ShareInvitePreviewResponse:
        allowed = await self._redis.check_rate_limit(
            bucket=f"share-invite-preview:{user.id}",
            limit=60,
            window_seconds=60,
        )
        if not allowed:
            raise RateLimitError("too many share invite preview requests; please try again shortly")

        invite, device, owner_display, presence, existing_share = await self._resolve_valid_invite(
            user=user,
            token=token,
        )
        effective_mode = presence.mode_hint if presence is not None else device.mode_hint
        effective_platform = presence.platform if presence is not None else device.platform
        return ShareInvitePreviewResponse(
            invite_id=invite.id,
            device_id=device.id,
            device_name=device.name,
            device_platform=effective_platform,  # type: ignore[arg-type]
            device_mode_hint=effective_mode,  # type: ignore[arg-type]
            device_presence="online" if presence is not None else "offline",
            owner_display_name=owner_display,
            invitee_email=invite.invitee_email,
            role=invite.role,  # type: ignore[arg-type]
            expires_at=unix_ms_to_iso(invite.expires_at * 1000),
            requires_host_pairing=effective_mode == "encrypted",
            already_accepted=existing_share is not None,
        )

    async def accept_invite(
        self,
        *,
        user: UserView,
        token: str,
        actor: str,
    ) -> AcceptShareInviteResponse:
        allowed = await self._redis.check_rate_limit(
            bucket=f"share-invite-accept:{user.id}",
            limit=30,
            window_seconds=60,
        )
        if not allowed:
            raise RateLimitError("too many share invite accept requests; please try again shortly")

        invite, device, owner_display, presence, existing_share = await self._resolve_valid_invite(
            user=user,
            token=token,
        )

        if existing_share is None:
            active_shares = await self._repo.list_active_shares_for_device(device.id)
            if len(active_shares) >= MAX_ACTIVE_SHARES_PER_DEVICE:
                raise ForbiddenError(
                    f"device has reached its collaborator limit ({MAX_ACTIVE_SHARES_PER_DEVICE})",
                    code="share_limit_reached",
                )
            share, created = await self._repo.accept_share_invite(
                invite_id=invite.id,
                device_id=device.id,
                owner_user_id=device.user_id,
                guest_user_id=user.id,
                role=invite.role,
            )
        else:
            share, created = existing_share, False

        shared_row = SharedDeviceRow(
            device=device,
            share=share,
            owner_display_name=owner_display,
        )
        record: DeviceRecord = merge_shared_device(shared_row, presence)

        if created:
            await self._redis.publish_device_event(
                user.id,
                WatchDevicesEvent(type="upsert", device=record),
            )
            if self._on_device_access_changed is not None:
                try:
                    await self._on_device_access_changed(user.id, device.id)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("chat capability notify failed on share accept user={} err={}", user.id, exc)
            await self._repo.record_audit(
                user_id=device.user_id,
                actor=actor,
                action="device.share.accept",
                device_id=device.id,
                metadata={
                    "share_id": share.id,
                    "invite_id": invite.id,
                    "guest_user_id": user.id,
                },
            )

        member = DeviceShareMemberView(
            share_id=share.id,
            device_id=device.id,
            guest_user_id=user.id,
            guest_email=user.email,
            guest_display_name=user.display_name or "",
            guest_avatar=user.avatar,
            role=share.role,  # type: ignore[arg-type]
            status=share.status,  # type: ignore[arg-type]
            created_at=share.created_at,
        )
        return AcceptShareInviteResponse(
            share=member,
            device=record,
            requires_host_pairing=record.mode_hint == "encrypted",
        )

    async def revoke_share_by_owner(
        self,
        *,
        user_id: str,
        device_id: str,
        share_id: str,
        actor: str,
    ) -> RevokeShareResponse:
        device = await self._require_owned_device(user_id=user_id, device_id=device_id)
        share = await self._repo.get_share_by_id(share_id)
        if share is None or share.device_id != device.id or share.owner_user_id != user_id:
            raise NotFoundError(f"share {share_id} not found", code="share_not_found")
        if share.status != "active":
            return RevokeShareResponse(
                ok=True,
                revoked_tunnels=0,
                device_notified=share.device_revoked_at is not None,
            )
        return await self._execute_revoke_share(
            share=share,
            revoked_by=actor,
            audit_action="device.share.revoke",
        )

    async def leave_shared_device(
        self,
        *,
        user_id: str,
        device_id: str,
        actor: str,
    ) -> RevokeShareResponse:
        share = await self._repo.get_active_share(device_id=device_id, guest_user_id=user_id)
        if share is None:
            raise NotFoundError(f"no active share for device {device_id}", code="share_not_found")
        return await self._execute_revoke_share(
            share=share,
            revoked_by=actor,
            audit_action="device.share.leave",
        )

    async def _execute_revoke_share(
        self,
        *,
        share: DeviceShareRow,
        revoked_by: str,
        audit_action: str,
    ) -> RevokeShareResponse:
        revoked = await self._repo.revoke_share(
            share_id=share.id,
            revoked_by=revoked_by,
            mark_device_revoked=False,
        )
        if revoked is None:
            return RevokeShareResponse(ok=True, revoked_tunnels=0, device_notified=False)

        tunnel_ids = await self._redis.pop_share_tunnels(
            device_id=share.device_id,
            guest_user_id=share.guest_user_id,
        )
        for tid in tunnel_ids:
            try:
                await self._routers.revoke_tunnel(tid)
            except Exception as exc:  # noqa: BLE001
                logger.warning("revoke_tunnel failed for share={} tunnel={} err={}", share.id, tid, exc)

        device_notified = False
        presence = await self._redis.get_presence(share.device_id)
        if presence is not None:
            for tid in tunnel_ids:
                try:
                    await self._routers.call_device_admin(
                        device_id=share.device_id,
                        method="close_tunnel_sessions",
                        payload={"tunnel_id": tid},
                        timeout=3.0,
                    )
                except Exception as exc:  # noqa: BLE001
                    logger.warning(
                        "DeviceAdmin/close_tunnel_sessions failed device={} tunnel={} err={}",
                        share.device_id,
                        tid,
                        exc,
                    )
            try:
                await self._routers.call_device_admin(
                    device_id=share.device_id,
                    method="revoke_collaborator_clients",
                    payload={
                        "share_id": share.id,
                        "user_id": share.guest_user_id,
                        "tunnel_ids": tunnel_ids,
                    },
                    timeout=4.0,
                )
                await self._repo.mark_share_device_revoked(share.id)
                device_notified = True
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "DeviceAdmin/revoke_collaborator_clients deferred device={} share={} err={}",
                    share.device_id,
                    share.id,
                    exc,
                )

        await self._redis.publish_device_event(
            share.guest_user_id,
            WatchDevicesEvent(type="remove", device_id=share.device_id),
        )
        if self._on_device_access_changed is not None:
            try:
                await self._on_device_access_changed(share.guest_user_id, share.device_id)
            except Exception as exc:  # noqa: BLE001
                logger.warning("chat capability notify failed on share revoke user={} err={}", share.guest_user_id, exc)
        await self._repo.record_audit(
            user_id=share.owner_user_id,
            actor=revoked_by,
            action=audit_action,
            device_id=share.device_id,
            metadata={
                "share_id": share.id,
                "guest_user_id": share.guest_user_id,
                "revoked_tunnels": len(tunnel_ids),
                "device_notified": device_notified,
            },
        )
        return RevokeShareResponse(
            ok=True,
            revoked_tunnels=len(tunnel_ids),
            device_notified=device_notified,
        )

    async def _require_owned_device(self, *, user_id: str, device_id: str) -> DeviceRow:
        row = await self._repo.get_device(device_id)
        if row is None:
            raise NotFoundError(f"device {device_id} not found")
        if row.user_id != user_id:
            raise ForbiddenError("device belongs to another account")
        return row

    async def _resolve_valid_invite(
        self,
        *,
        user: UserView,
        token: str,
    ) -> tuple[DeviceShareInviteRow, DeviceRow, str, PresenceSnapshot | None, DeviceShareRow | None]:
        cleaned_token = token.strip()
        if not cleaned_token:
            raise NotFoundError("share invite not found", code="share_invite_not_found")

        invite = await self._repo.get_share_invite_by_token_hash(hash_secret_digest(cleaned_token))
        if invite is None:
            raise NotFoundError("share invite not found or invalid", code="share_invite_not_found")
        if invite.owner_user_id == user.id:
            raise ValidationError("you already own this device", code="cannot_share_self")

        device = await self._repo.get_device(invite.device_id)
        if device is None or device.user_id != invite.owner_user_id:
            raise NotFoundError("shared device no longer exists", code="share_invite_not_found")

        owner = await self._repo.get_user_by_id(device.user_id)
        if owner is None or owner.disabled:
            raise NotFoundError("shared device owner is unavailable", code="share_invite_not_found")

        if invite.invitee_email is not None:
            caller_email = (user.email or "").strip().lower()
            if not caller_email or caller_email != invite.invitee_email.strip().lower():
                raise ForbiddenError(
                    "this share invite was issued for a different email address",
                    code="invite_email_mismatch",
                )

        existing_share = await self._repo.get_active_share(device_id=device.id, guest_user_id=user.id)
        now_ts = int(time.time())
        if existing_share is None:
            if invite.revoked_at is not None:
                raise ConflictError("this share invite has been revoked", code="share_invite_revoked")
            if invite.expires_at <= now_ts:
                raise ConflictError("this share invite has expired", code="share_invite_expired")
            if invite.use_count >= invite.max_uses:
                raise ConflictError("this share invite has reached its usage limit", code="share_invite_exhausted")

        presence = await self._redis.get_presence(device.id)
        owner_display = owner.display_name or owner.email or ""
        return invite, device, owner_display, presence, existing_share
