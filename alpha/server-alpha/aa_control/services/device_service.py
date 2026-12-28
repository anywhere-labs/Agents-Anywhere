"""Device fleet domain service: device registration, online presence streams, owned + shared
device merging (`merge_owned_device`, `merge_shared_device`), security mode switching,
remote rename/color propagation, and opaque SAS pairing RPC relay.

Invariants:
- Hard E2EE privacy wall: `encrypted` devices NEVER persist or expose runtime `summary`,
  project lists, or session digests; switching `normal -> encrypted` atomically purges
  `aa:v3:digest:device:<id>` across owner and all collaborators.
- SAS pairing relay forwards opaque frames to `aa.v3.DeviceAdmin` and never sees private
  keys or SAS codes.

Gotchas:
- Watch fan-out on device updates must notify both the owner and active share collaborators.
"""

from __future__ import annotations

import contextlib
import re
from collections.abc import AsyncIterator, Mapping
from typing import Any

from loguru import logger

from aa_control.core.auth import format_device_principal, generate_opaque_token, hash_secret_digest
from aa_control.core.entitlements import EntitlementSet
from aa_control.core.errors import (
    DeviceOfflineError,
    ForbiddenError,
    NotFoundError,
    RateLimitError,
    UnauthenticatedError,
    ValidationError,
)
from aa_control.core.models import (
    DeviceAdminPingResponse,
    DeviceRecord,
    PairingRevealRequest,
    PairingStartRequest,
    PairingStartResponse,
    PairingStatusRequest,
    PairingStatusResponse,
    PresenceReport,
    RegisterClientPushRequest,
    RegisterDeviceRequest,
    RegisterDeviceResponse,
    SessionListPayload,
    SessionSummary,
    UpdateDeviceRequest,
    WatchDevicesEvent,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.repositories import (
    ControlRepository,
    DeviceRow,
    DeviceShareRow,
    SharedDeviceRow,
)
from aa_control.infra.redis_store import PresenceSnapshot, RedisControlStore
from aa_control.infra.router_pool import RouterPoolPort

_DEVICE_COLOR_RE = re.compile(r"^[a-z0-9_-]{1,32}$")


def merge_owned_device(row: DeviceRow, presence: PresenceSnapshot | None) -> DeviceRecord:
    mode_hint = presence.mode_hint if presence is not None else row.mode_hint
    # Hard invariant: encrypted devices NEVER expose runtime/session summaries.
    summary = presence.summary if (presence is not None and mode_hint == "normal") else None
    e2e_hint = (
        (presence.e2e_public_key_hint if presence is not None else None) or row.e2e_public_key_hint
        if mode_hint == "encrypted"
        else None
    )
    return DeviceRecord(
        id=row.id,
        name=row.name,
        color=row.color,
        platform=(presence.platform if presence is not None else row.platform),  # type: ignore[arg-type]
        connector_version=presence.connector_version if presence is not None else row.connector_version,
        orches_cli_installed=(presence or row).orches_cli_installed,
        mode_hint=mode_hint,  # type: ignore[arg-type]
        presence="online" if presence is not None else "offline",
        created_at=row.created_at,
        last_seen_at=presence.last_seen_at if presence is not None else row.last_seen_at,
        summary=summary,
        e2e_public_key_hint=e2e_hint,
        ownership="owned",
    )


def merge_shared_device(shared: SharedDeviceRow, presence: PresenceSnapshot | None) -> DeviceRecord:
    row = shared.device
    mode_hint = presence.mode_hint if presence is not None else row.mode_hint
    summary = presence.summary if (presence is not None and mode_hint == "normal") else None
    e2e_hint = (
        (presence.e2e_public_key_hint if presence is not None else None) or row.e2e_public_key_hint
        if mode_hint == "encrypted"
        else None
    )
    return DeviceRecord(
        id=row.id,
        name=row.name,
        color=row.color,
        platform=(presence.platform if presence is not None else row.platform),  # type: ignore[arg-type]
        connector_version=presence.connector_version if presence is not None else row.connector_version,
        orches_cli_installed=(presence or row).orches_cli_installed,
        mode_hint=mode_hint,  # type: ignore[arg-type]
        presence="online" if presence is not None else "offline",
        created_at=row.created_at,
        last_seen_at=presence.last_seen_at if presence is not None else row.last_seen_at,
        summary=summary,
        e2e_public_key_hint=e2e_hint,
        ownership="shared",
        share_id=shared.share.id,
        share_role=shared.share.role,  # type: ignore[arg-type]
        shared_at=shared.share.created_at,
        owner_user_id=shared.share.owner_user_id,
        owner_display_name=shared.owner_display_name,
    )


_merge_device = merge_owned_device


def _presence_to_digest(device_id: str, report: PresenceReport) -> SessionListPayload | None:
    """Convert normal-mode PresenceReport project/session digests into cached SessionListPayload."""
    if report.mode_hint != "normal":
        return None
    if report.projects is None and report.sessions is None:
        return None
    projects = [p.cwd for p in (report.projects or []) if p.cwd]
    sessions: list[SessionSummary] = []
    for item in report.sessions or []:
        agent = (item.agent_id or "").strip()
        if not agent and ":" in item.id:
            agent = item.id.split(":", 1)[0]
        sessions.append(
            SessionSummary(
                id=item.id,
                title=item.title or item.id,
                agent=agent or "agent",
                device_id=device_id,
                cwd=item.cwd or "",
                state=item.state or "idle",
                unread=bool(item.unread),
                pinned=bool(item.pinned),
                archived=bool(item.archived),
                updated_at=item.updated_at or report.sent_at or utc_now_iso(),
            )
        )
    return SessionListPayload(sessions=sessions, projects=projects)


class DeviceService:
    def __init__(
        self,
        *,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
        chat_router: Any | None = None,
    ) -> None:
        self._repo = repo
        self._redis = redis_store
        self._routers = router_pool
        self._chat_router = chat_router

    def set_chat_router(self, chat_router: Any | None) -> None:
        self._chat_router = chat_router

    async def register_device(
        self,
        *,
        user_id: str,
        req: RegisterDeviceRequest,
        actor: str,
        entitlements: Mapping[str, Any] | None = None,
    ) -> RegisterDeviceResponse:
        if req.mode_hint == "encrypted" and not req.e2e_public_key_hint:
            raise ValidationError("e2e_public_key_hint is required for encrypted devices")

        resolved_entitlements = entitlements
        if resolved_entitlements is None:
            owner = await self._repo.get_user_by_id(user_id)
            resolved_entitlements = owner.entitlements if owner is not None else None
        max_devices = EntitlementSet.from_mapping(resolved_entitlements).max_devices()
        if max_devices is not None:
            existing_count = await self._repo.count_devices_for_user(user_id)
            if existing_count >= max_devices:
                raise ForbiddenError(
                    f"device limit reached ({max_devices} devices allowed)",
                    code="device_limit_reached",
                )
        raw_secret = generate_opaque_token("aadev_")
        row = await self._repo.create_device(
            device_id=req.device_id,
            user_id=user_id,
            name=req.name.strip(),
            color=req.color,
            platform=req.platform,
            connector_version=req.connector_version,
            mode_hint=req.mode_hint,
            e2e_public_key_hint=req.e2e_public_key_hint if req.mode_hint == "encrypted" else None,
            secret_hash=hash_secret_digest(raw_secret),
        )
        record = _merge_device(row, None)
        await self._redis.publish_device_event(user_id, WatchDevicesEvent(type="upsert", device=record))
        await self._repo.record_audit(
            user_id=user_id,
            actor=actor,
            action="device.register",
            device_id=row.id,
            metadata={"mode_hint": row.mode_hint, "platform": row.platform},
        )
        return RegisterDeviceResponse(device=record, device_secret=raw_secret)

    async def update_device(
        self,
        *,
        user_id: str,
        device_id: str,
        req: UpdateDeviceRequest,
        actor: str,
    ) -> DeviceRecord:
        row = await self._require_owned_device(user_id=user_id, device_id=device_id)
        next_mode = req.mode_hint or row.mode_hint
        next_e2e_key = req.e2e_public_key_hint if req.e2e_public_key_hint is not None else row.e2e_public_key_hint
        if next_mode == "encrypted" and not next_e2e_key:
            raise ValidationError("e2e_public_key_hint is required when switching to encrypted mode")

        cleaned_name = req.name.strip() if req.name is not None else None
        if cleaned_name is not None and not cleaned_name:
            raise ValidationError("device name must not be empty")

        updated = await self._repo.update_device(
            device_id=row.id,
            name=cleaned_name,
            color=req.color,
            clear_color=req.clear_color,
            mode_hint=req.mode_hint,
            connector_version=req.connector_version,
            e2e_public_key_hint=next_e2e_key if next_mode == "encrypted" else None,
            clear_e2e_key_hint=next_mode == "normal",
        )
        assert updated is not None

        # Hard privacy invariant: immediately purge cached digest & summary when switching to encrypted.
        if next_mode == "encrypted":
            await self._redis.clear_normal_device_digest(user_id=user_id, device_id=row.id)

        presence = await self._redis.get_presence(row.id)
        if presence is not None:
            refreshed = PresenceSnapshot(
                device_id=row.id,
                mode_hint=next_mode,
                platform=presence.platform,
                connector_version=req.connector_version or presence.connector_version,
                orches_cli_installed=presence.orches_cli_installed,
                last_seen_at=presence.last_seen_at,
                router_ids=presence.router_ids,
                summary=presence.summary if next_mode == "normal" else None,
                e2e_public_key_hint=next_e2e_key if next_mode == "encrypted" else None,
                stream_id=presence.stream_id,
            )
            await self._redis.set_presence(refreshed)
            presence = refreshed

        if self._chat_router is not None and next_mode != row.mode_hint:
            try:
                await self._chat_router.on_device_mode_changed(row.id, mode_hint=next_mode)
            except Exception as exc:  # noqa: BLE001
                logger.warning("chat device mode hook failed device={} err={}", row.id, exc)
        record = await self._publish_device_upsert_to_all(updated, presence)
        await self._repo.record_audit(
            user_id=user_id,
            actor=actor,
            action="device.update",
            device_id=row.id,
            metadata={"mode_hint": updated.mode_hint},
        )
        return record

    async def list_devices(self, user_id: str) -> list[DeviceRecord]:
        owned_rows = await self._repo.list_devices_for_user(user_id)
        shared_rows = await self._repo.list_active_shared_devices_for_user(user_id)
        all_ids = [r.id for r in owned_rows] + [s.device.id for s in shared_rows]
        presences = await self._redis.get_presences(all_ids)
        owned_records = [merge_owned_device(r, presences.get(r.id)) for r in owned_rows]
        shared_records = [merge_shared_device(s, presences.get(s.device.id)) for s in shared_rows]
        return owned_records + shared_records

    async def get_device(self, *, user_id: str, device_id: str) -> DeviceRecord:
        row = await self._repo.get_device(device_id)
        if row is None:
            raise NotFoundError(f"device {device_id} not found")
        if row.user_id == user_id:
            presence = await self._redis.get_presence(row.id)
            return merge_owned_device(row, presence)
        shared = await self._repo.get_active_shared_device_for_user(
            device_id=device_id,
            guest_user_id=user_id,
        )
        if shared is not None:
            presence = await self._redis.get_presence(shared.device.id)
            return merge_shared_device(shared, presence)
        raise ForbiddenError("device belongs to another account")

    async def handle_presence_report(
        self,
        *,
        authenticated_device_id: str,
        report: PresenceReport,
        stream_id: str | None = None,
    ) -> DeviceRecord:
        if report.device_id != authenticated_device_id:
            raise ForbiddenError("presence report device_id does not match authenticated device")
        existing = await self._repo.get_device(authenticated_device_id)
        if existing is None:
            raise UnauthenticatedError(f"device {authenticated_device_id} not found")

        # Hard privacy invariant: encrypted devices NEVER persist or expose runtime summary, projects, or sessions.
        is_normal = report.mode_hint == "normal"
        sanitized_summary = report.summary if is_normal else None
        sanitized_e2e_hint = report.e2e_public_key_hint if not is_normal else None
        last_seen = report.sent_at or utc_now_iso()

        updated_row = await self._repo.update_device_heartbeat_meta(
            device_id=authenticated_device_id,
            platform=report.platform,
            connector_version=report.connector_version,
            orches_cli_installed=report.orches_cli_installed,
            mode_hint=report.mode_hint,
            e2e_public_key_hint=sanitized_e2e_hint,
            last_seen_at=last_seen,
            color=report.color,
            clear_color=report.clear_color,
        )
        row = updated_row or existing
        await self._flush_pending_device_revocations(row.id)

        snapshot = PresenceSnapshot(
            device_id=authenticated_device_id,
            mode_hint=report.mode_hint,
            platform=report.platform,
            connector_version=report.connector_version,
            orches_cli_installed=report.orches_cli_installed,
            last_seen_at=last_seen,
            router_ids=self._routers.router_ids,
            summary=sanitized_summary,
            e2e_public_key_hint=sanitized_e2e_hint,
            stream_id=stream_id,
        )
        await self._redis.set_presence(snapshot)

        if is_normal:
            digest = _presence_to_digest(authenticated_device_id, report)
            if digest is not None:
                await self._redis.set_normal_device_digest(
                    user_id=existing.user_id,
                    device_id=authenticated_device_id,
                    payload=digest,
                )
        else:
            await self._redis.clear_normal_device_digest(
                user_id=existing.user_id,
                device_id=authenticated_device_id,
            )

        record = await self._publish_device_upsert_to_all(row, snapshot)
        if self._chat_router is not None:
            try:
                await self._chat_router.on_device_online(
                    row.id, mode_hint=report.mode_hint,
                    cli_changed=existing.orches_cli_installed != report.orches_cli_installed,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("chat online hook failed device={} err={}", row.id, exc)
        return record

    async def mark_device_offline(
        self,
        device_id: str,
        *,
        stream_id: str | None = None,
    ) -> None:
        cleared = await self._redis.clear_presence(device_id, stream_id=stream_id)
        if not cleared:
            return
        row = await self._repo.get_device(device_id)
        if row is None:
            return
        await self._publish_device_upsert_to_all(row, None)
        if self._chat_router is not None:
            try:
                await self._chat_router.on_device_offline(row.id)
            except Exception as exc:  # noqa: BLE001
                logger.warning("chat offline hook failed device={} err={}", row.id, exc)

    async def watch_devices(self, user_id: str) -> AsyncIterator[WatchDevicesEvent]:
        devices = await self.list_devices(user_id)
        yield WatchDevicesEvent(type="snapshot", devices=devices)
        async with contextlib.aclosing(self._redis.subscribe_device_events(user_id)) as stream:
            async for event in stream:
                yield event

    async def rename_device(
        self,
        *,
        user_id: str,
        device_id: str,
        name: str,
        actor: str,
    ) -> DeviceRecord:
        cleaned = name.strip()
        if not cleaned or len(cleaned) > 128:
            raise ValidationError("device name must be 1..128 characters")
        row = await self._require_owned_device(user_id=user_id, device_id=device_id)
        updated = await self._repo.rename_device(device_id=row.id, name=cleaned)
        assert updated is not None
        presence = await self._redis.get_presence(row.id)
        if presence is not None:
            try:
                await self._routers.call_device_admin(
                    device_id=row.id,
                    method="rename",
                    payload={"device_name": cleaned},
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("DeviceAdmin/rename failed for device={} err={}", row.id, exc)
        record = await self._publish_device_upsert_to_all(updated, presence)
        await self._repo.record_audit(
            user_id=user_id,
            actor=actor,
            action="device.rename",
            device_id=row.id,
        )
        return record

    async def set_device_color(
        self,
        *,
        user_id: str,
        device_id: str,
        color: str | None,
        actor: str,
    ) -> DeviceRecord:
        cleaned = color.strip().lower() if isinstance(color, str) else None
        if cleaned == "":
            cleaned = None
        if cleaned is not None and not _DEVICE_COLOR_RE.match(cleaned):
            raise ValidationError("device color must match ^[a-z0-9_-]{1,32}$")
        row = await self._require_owned_device(user_id=user_id, device_id=device_id)
        updated = await self._repo.update_device(
            device_id=row.id,
            color=cleaned,
            clear_color=cleaned is None,
        )
        assert updated is not None
        presence = await self._redis.get_presence(row.id)
        if presence is not None:
            try:
                await self._routers.call_device_admin(
                    device_id=row.id,
                    method="set_color",
                    payload={"device_color": cleaned},
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("DeviceAdmin/set_color failed for device={} err={}", row.id, exc)
        record = await self._publish_device_upsert_to_all(updated, presence)
        await self._repo.record_audit(
            user_id=user_id,
            actor=actor,
            action="device.set_color",
            device_id=row.id,
            metadata={"color": cleaned},
        )
        return record

    async def delete_device(
        self,
        *,
        user_id: str,
        device_id: str,
        actor: str,
    ) -> bool:
        row = await self._require_owned_device(user_id=user_id, device_id=device_id)
        presence = await self._redis.get_presence(row.id)
        guest_ids = await self._repo.list_active_guest_user_ids_for_device(row.id)
        for gid in guest_ids:
            tids = await self._redis.pop_share_tunnels(device_id=row.id, guest_user_id=gid)
            for tid in tids:
                try:
                    await self._routers.revoke_tunnel(tid)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("revoke_tunnel failed during delete_device device={} tunnel={} err={}", row.id, tid, exc)
        await self._redis.clear_presence(row.id)
        await self._redis.clear_normal_device_digest(user_id=user_id, device_id=row.id)
        await self._repo.close_all_previews_for_device(row.id)
        deleted = await self._repo.delete_device(row.id)
        if deleted:
            if presence is not None:
                try:
                    await self._routers.call_device_admin(
                        device_id=row.id,
                        method="force_logout",
                        payload={"reason": "remote_logout"},
                        timeout=2.5,
                    )
                except Exception as exc:  # noqa: BLE001
                    logger.warning("DeviceAdmin/force_logout failed for device={} err={}", row.id, exc)
            revoke_tokens = getattr(self._routers, "revoke_principal_tokens", None)
            if revoke_tokens is not None:
                try:
                    await revoke_tokens(format_device_principal(row.id))
                except Exception as exc:  # noqa: BLE001
                    logger.warning("revoke_principal_tokens failed for device={} err={}", row.id, exc)
            remove_event = WatchDevicesEvent(type="remove", device_id=row.id)
            await self._redis.publish_device_event(user_id, remove_event)
            for gid in guest_ids:
                await self._redis.publish_device_event(gid, remove_event)
            await self._repo.record_audit(
                user_id=user_id,
                actor=actor,
                action="device.delete",
                device_id=row.id,
            )
        return deleted

    async def ping_device(self, *, user_id: str, device_id: str) -> DeviceAdminPingResponse:
        row, _share = await self._require_accessible_device(user_id=user_id, device_id=device_id)
        if await self._redis.get_presence(row.id) is None:
            raise DeviceOfflineError(f"device {row.id} is offline")
        raw = await self._routers.call_device_admin(device_id=row.id, method="ping", payload={})
        return DeviceAdminPingResponse.model_validate(raw)

    async def check_device_update(
        self,
        *,
        user_id: str,
        device_id: str,
        channel: str | None,
        actor: str,
    ) -> bool:
        row = await self._require_owned_device(user_id=user_id, device_id=device_id)
        if await self._redis.get_presence(row.id) is None:
            raise DeviceOfflineError(f"device {row.id} is offline")
        await self._routers.call_device_admin(device_id=row.id, method="check_update", payload={})
        await self._repo.record_audit(
            user_id=user_id,
            actor=actor,
            action="device.check_update",
            device_id=row.id,
            metadata={"channel": channel},
        )
        return True

    # ------------------------------------------------------------------
    # Cross-device Commit-Reveal SAS pairing relay (spec §1.9 / §3)
    # Control plane verifies ownership and forwards public exchange messages
    # to `aa.v3.DeviceAdmin`; it NEVER touches private keys or the SAS code.
    # ------------------------------------------------------------------

    async def pairing_start(
        self,
        *,
        user_id: str,
        device_id: str,
        req: PairingStartRequest,
        actor: str,
    ) -> PairingStartResponse:
        row, presence, share = await self._require_online_accessible_device(user_id=user_id, device_id=device_id)
        mode = presence.mode_hint or row.mode_hint
        if mode != "encrypted":
            raise ValidationError(
                "SAS pairing is only used for encrypted-mode devices",
                code="pairing_not_required",
            )
        payload = req.model_dump(exclude_none=True)
        if share is not None:
            allowed = await self._redis.check_rate_limit(
                bucket=f"pairing-start:share:{user_id}:{row.id}",
                limit=5,
                window_seconds=60,
            )
            if not allowed:
                raise RateLimitError("too many collaborator pairing attempts; please wait a moment")
            requester = await self._repo.get_user_by_id(user_id)
            requester_display = (
                (requester.display_name if requester is not None else "")
                or (requester.email if requester is not None else "")
                or user_id
            )
            payload["role"] = "collaborator"
            payload["share_id"] = share.id
            payload["requester_user_id"] = user_id
            payload["requester_display_name"] = requester_display
            if requester is not None and requester.email:
                payload["requester_email"] = requester.email
        raw = await self._routers.call_device_admin(
            device_id=row.id,
            method="pairing_start",
            payload=payload,
            timeout=10.0,
        )
        await self._repo.record_audit(
            user_id=row.user_id,
            actor=actor,
            action="device.pairing_start",
            device_id=row.id,
            metadata={
                "pairing_id": req.pairing_id,
                "platform": req.platform,
                "role": "collaborator" if share is not None else "owner",
                **({"share_id": share.id, "guest_user_id": user_id} if share is not None else {}),
            },
        )
        return PairingStartResponse.model_validate(raw)

    async def pairing_reveal(
        self,
        *,
        user_id: str,
        device_id: str,
        req: PairingRevealRequest,
    ) -> PairingStatusResponse:
        row, _presence, _share = await self._require_online_accessible_device(user_id=user_id, device_id=device_id)
        raw = await self._routers.call_device_admin(
            device_id=row.id,
            method="pairing_reveal",
            payload=req.model_dump(),
            timeout=10.0,
        )
        return PairingStatusResponse.model_validate(raw)

    async def pairing_status(
        self,
        *,
        user_id: str,
        device_id: str,
        req: PairingStatusRequest,
    ) -> PairingStatusResponse:
        row, _presence, _share = await self._require_online_accessible_device(user_id=user_id, device_id=device_id)
        raw = await self._routers.call_device_admin(
            device_id=row.id,
            method="pairing_status",
            payload=req.model_dump(),
            timeout=5.0,
        )
        return PairingStatusResponse.model_validate(raw)

    async def register_client_push_token(
        self,
        *,
        user_id: str,
        req: RegisterClientPushRequest,
    ) -> None:
        existing = await self._repo.get_client(req.client_id)
        if existing is not None and existing.user_id != user_id:
            raise ForbiddenError("client_id belongs to another account")
        await self._repo.upsert_client(
            client_id=req.client_id,
            user_id=user_id,
            platform=req.platform,
            label=req.label or "",
            push_token=req.push_token,
            update_push_token=True,
        )

    async def _publish_device_upsert_to_all(
        self,
        row: DeviceRow,
        presence: PresenceSnapshot | None,
    ) -> DeviceRecord:
        owner_record = merge_owned_device(row, presence)
        await self._redis.publish_device_event(row.user_id, WatchDevicesEvent(type="upsert", device=owner_record))
        shares = await self._repo.list_active_shares_for_device(row.id)
        if shares:
            owner = await self._repo.get_user_by_id(row.user_id)
            owner_display = (
                (owner.display_name if owner is not None else "")
                or (owner.email if owner is not None else "")
                or ""
            )
            for member in shares:
                shared_record = merge_shared_device(
                    SharedDeviceRow(
                        device=row,
                        share=member.share,
                        owner_display_name=owner_display,
                    ),
                    presence,
                )
                await self._redis.publish_device_event(
                    member.share.guest_user_id,
                    WatchDevicesEvent(type="upsert", device=shared_record),
                )
        return owner_record

    async def _flush_pending_device_revocations(self, device_id: str) -> None:
        pending = await self._repo.list_pending_device_share_revocations(device_id)
        if not pending:
            return
        for share in pending:
            backoff_key = f"aa:v3:share:revoke_backoff:{share.id}"
            if await self._redis.client.get(backoff_key):
                continue
            try:
                await self._routers.call_device_admin(
                    device_id=device_id,
                    method="revoke_collaborator_clients",
                    payload={
                        "share_id": share.id,
                        "user_id": share.guest_user_id,
                        "tunnel_ids": [],
                    },
                    timeout=3.0,
                )
                await self._repo.mark_share_device_revoked(share.id)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "pending DeviceAdmin/revoke_collaborator_clients replay failed device={} share={} err={}",
                    device_id,
                    share.id,
                    exc,
                )
                await self._redis.client.set(backoff_key, "1", ex=30)

    async def _require_owned_device(self, *, user_id: str, device_id: str) -> DeviceRow:
        row = await self._repo.get_device(device_id)
        if row is None:
            raise NotFoundError(f"device {device_id} not found")
        if row.user_id != user_id:
            raise ForbiddenError("device belongs to another account")
        return row

    async def _require_accessible_device(
        self,
        *,
        user_id: str,
        device_id: str,
    ) -> tuple[DeviceRow, DeviceShareRow | None]:
        row = await self._repo.get_device(device_id)
        if row is None:
            raise NotFoundError(f"device {device_id} not found")
        if row.user_id == user_id:
            return row, None
        share = await self._repo.get_active_share(device_id=device_id, guest_user_id=user_id)
        if share is not None:
            return row, share
        raise ForbiddenError("device belongs to another account")

    async def _require_online_accessible_device(
        self,
        *,
        user_id: str,
        device_id: str,
    ) -> tuple[DeviceRow, PresenceSnapshot, DeviceShareRow | None]:
        row, share = await self._require_accessible_device(user_id=user_id, device_id=device_id)
        presence = await self._redis.get_presence(row.id)
        if presence is None:
            raise DeviceOfflineError(f"device {row.id} is offline")
        return row, presence, share
