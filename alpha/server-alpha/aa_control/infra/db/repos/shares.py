"""Device sharing invites, active shares, and pending device revocations repository."""

from __future__ import annotations

import secrets
import time
from typing import Any

from sqlalchemy import insert, select, update
from sqlalchemy.exc import IntegrityError

from aa_control.core.errors import ConflictError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import (
    DeviceRow,
    DeviceShareInviteRow,
    DeviceShareMemberRow,
    DeviceShareRow,
    RepositoryBase,
    SharedDeviceRow,
)


def _to_device_share(row: Any) -> DeviceShareRow:
    return DeviceShareRow(
        id=str(row["id"]),
        device_id=str(row["device_id"]),
        owner_user_id=str(row["owner_user_id"]),
        guest_user_id=str(row["guest_user_id"]),
        role=str(row["role"]),
        status=str(row["status"]),
        created_at=str(row["created_at"]),
        revoked_at=row["revoked_at"],
        revoked_by=row["revoked_by"],
        device_revoked_at=row["device_revoked_at"],
    )


def _to_shared_device(row: Any) -> SharedDeviceRow:
    device = DeviceRow(
        id=str(row["d_id"]),
        user_id=str(row["d_user_id"]),
        name=str(row["d_name"]),
        platform=str(row["d_platform"]),
        connector_version=str(row["d_connector_version"]),
        orches_cli_installed=row["d_orches_cli_installed"],
        mode_hint=str(row["d_mode_hint"]),
        e2e_public_key_hint=row["d_e2e_public_key_hint"],
        created_at=str(row["d_created_at"]),
        last_seen_at=str(row["d_last_seen_at"]),
        color=row["d_color"],
    )
    share = DeviceShareRow(
        id=str(row["s_id"]),
        device_id=str(row["s_device_id"]),
        owner_user_id=str(row["s_owner_user_id"]),
        guest_user_id=str(row["s_guest_user_id"]),
        role=str(row["s_role"]),
        status=str(row["s_status"]),
        created_at=str(row["s_created_at"]),
        revoked_at=row["s_revoked_at"],
        revoked_by=row["s_revoked_by"],
        device_revoked_at=row["s_device_revoked_at"],
    )
    owner_display = str(row["owner_display_name"] or row["owner_email"] or "")
    return SharedDeviceRow(
        device=device,
        share=share,
        owner_display_name=owner_display,
    )


def _to_share_invite(row: Any) -> DeviceShareInviteRow:
    return DeviceShareInviteRow(
        id=str(row["id"]),
        device_id=str(row["device_id"]),
        owner_user_id=str(row["owner_user_id"]),
        token_hash=str(row["token_hash"]),
        invitee_email=row["invitee_email"],
        role=str(row["role"]),
        max_uses=int(row["max_uses"]),
        use_count=int(row["use_count"]),
        expires_at=int(row["expires_at"]),
        revoked_at=row["revoked_at"],
        created_at=str(row["created_at"]),
    )


class SharesRepoMixin(RepositoryBase):
    """Persistence methods for ``device_shares`` and ``device_share_invites``."""

    async def create_share_invite(
        self,
        *,
        device_id: str,
        owner_user_id: str,
        token_hash: str,
        invitee_email: str | None,
        role: str,
        max_uses: int,
        expires_at: int,
    ) -> DeviceShareInviteRow:
        invite_id = f"dsi_{secrets.token_hex(12)}"
        now = utc_now_iso()
        tbl = schema.device_share_invites
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(tbl).values(
                    id=invite_id,
                    device_id=device_id,
                    owner_user_id=owner_user_id,
                    token_hash=token_hash,
                    invitee_email=invitee_email,
                    role=role,
                    max_uses=max_uses,
                    use_count=0,
                    expires_at=expires_at,
                    revoked_at=None,
                    created_at=now,
                )
            )
        return DeviceShareInviteRow(
            id=invite_id,
            device_id=device_id,
            owner_user_id=owner_user_id,
            token_hash=token_hash,
            invitee_email=invitee_email,
            role=role,
            max_uses=max_uses,
            use_count=0,
            expires_at=expires_at,
            revoked_at=None,
            created_at=now,
        )

    async def list_active_share_invites_for_device(
        self,
        device_id: str,
        *,
        now_unix: int | None = None,
    ) -> list[DeviceShareInviteRow]:
        now_ts = int(now_unix if now_unix is not None else time.time())
        tbl = schema.device_share_invites
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(tbl)
                    .where(
                        tbl.c.device_id == device_id,
                        tbl.c.revoked_at.is_(None),
                        tbl.c.expires_at > now_ts,
                        tbl.c.use_count < tbl.c.max_uses,
                    )
                    .order_by(tbl.c.created_at.desc())
                )
            ).mappings().all()
            return [_to_share_invite(r) for r in rows]

    async def get_share_invite_by_token_hash(self, token_hash: str) -> DeviceShareInviteRow | None:
        tbl = schema.device_share_invites
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(tbl).where(tbl.c.token_hash == token_hash))
            ).mappings().first()
            return _to_share_invite(row) if row is not None else None

    async def revoke_share_invite(self, *, invite_id: str, device_id: str) -> bool:
        tbl = schema.device_share_invites
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(
                    tbl.c.id == invite_id,
                    tbl.c.device_id == device_id,
                    tbl.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            return int(res.rowcount or 0) > 0

    async def accept_share_invite(
        self,
        *,
        invite_id: str,
        device_id: str,
        owner_user_id: str,
        guest_user_id: str,
        role: str,
        now_unix: int | None = None,
    ) -> tuple[DeviceShareRow, bool]:
        """Atomically consume one invite use and create an active share (or return existing active share idempotently).

        Returns ``(share_row, created_new)``. Raises ``ConflictError`` if the invite was concurrently
        exhausted, expired, or revoked.
        """
        now_ts = int(now_unix if now_unix is not None else time.time())
        now_iso = utc_now_iso()
        shares_tbl = schema.device_shares
        inv_tbl = schema.device_share_invites
        async with self._engine.begin() as conn:
            existing = (
                await conn.execute(
                    select(shares_tbl).where(
                        shares_tbl.c.device_id == device_id,
                        shares_tbl.c.guest_user_id == guest_user_id,
                        shares_tbl.c.status == "active",
                    )
                )
            ).mappings().first()
            if existing is not None:
                return _to_device_share(existing), False

            consumed = await conn.execute(
                update(inv_tbl)
                .where(
                    inv_tbl.c.id == invite_id,
                    inv_tbl.c.revoked_at.is_(None),
                    inv_tbl.c.expires_at > now_ts,
                    inv_tbl.c.use_count < inv_tbl.c.max_uses,
                )
                .values(use_count=inv_tbl.c.use_count + 1)
            )
            if int(consumed.rowcount or 0) == 0:
                raise ConflictError("share invite has expired, been revoked, or reached its use limit")

            share_id = f"dsh_{secrets.token_hex(12)}"
            try:
                await conn.execute(
                    insert(shares_tbl).values(
                        id=share_id,
                        device_id=device_id,
                        owner_user_id=owner_user_id,
                        guest_user_id=guest_user_id,
                        role=role,
                        status="active",
                        created_at=now_iso,
                        revoked_at=None,
                        revoked_by=None,
                        device_revoked_at=None,
                    )
                )
            except IntegrityError:
                existing_after = (
                    await conn.execute(
                        select(shares_tbl).where(
                            shares_tbl.c.device_id == device_id,
                            shares_tbl.c.guest_user_id == guest_user_id,
                            shares_tbl.c.status == "active",
                        )
                    )
                ).mappings().first()
                if existing_after is not None:
                    return _to_device_share(existing_after), False
                raise
            return (
                DeviceShareRow(
                    id=share_id,
                    device_id=device_id,
                    owner_user_id=owner_user_id,
                    guest_user_id=guest_user_id,
                    role=role,
                    status="active",
                    created_at=now_iso,
                ),
                True,
            )

    async def get_active_share(self, *, device_id: str, guest_user_id: str) -> DeviceShareRow | None:
        s = schema.device_shares
        u = schema.users
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(s)
                    .select_from(s.join(u, u.c.id == s.c.owner_user_id))
                    .where(
                        s.c.device_id == device_id,
                        s.c.guest_user_id == guest_user_id,
                        s.c.status == "active",
                        u.c.disabled == 0,
                    )
                )
            ).mappings().first()
            return _to_device_share(row) if row is not None else None

    async def get_active_shared_device_for_user(
        self,
        *,
        device_id: str,
        guest_user_id: str,
    ) -> SharedDeviceRow | None:
        s = schema.device_shares
        d = schema.devices
        u = schema.users
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(
                        d.c.id.label("d_id"),
                        d.c.user_id.label("d_user_id"),
                        d.c.name.label("d_name"),
                        d.c.color.label("d_color"),
                        d.c.platform.label("d_platform"),
                        d.c.connector_version.label("d_connector_version"),
                        d.c.orches_cli_installed.label("d_orches_cli_installed"),
                        d.c.mode_hint.label("d_mode_hint"),
                        d.c.e2e_public_key_hint.label("d_e2e_public_key_hint"),
                        d.c.created_at.label("d_created_at"),
                        d.c.last_seen_at.label("d_last_seen_at"),
                        s.c.id.label("s_id"),
                        s.c.device_id.label("s_device_id"),
                        s.c.owner_user_id.label("s_owner_user_id"),
                        s.c.guest_user_id.label("s_guest_user_id"),
                        s.c.role.label("s_role"),
                        s.c.status.label("s_status"),
                        s.c.created_at.label("s_created_at"),
                        s.c.revoked_at.label("s_revoked_at"),
                        s.c.revoked_by.label("s_revoked_by"),
                        s.c.device_revoked_at.label("s_device_revoked_at"),
                        u.c.display_name.label("owner_display_name"),
                        u.c.email.label("owner_email"),
                    )
                    .select_from(
                        s.join(d, d.c.id == s.c.device_id).join(u, u.c.id == s.c.owner_user_id)
                    )
                    .where(
                        s.c.device_id == device_id,
                        s.c.guest_user_id == guest_user_id,
                        s.c.status == "active",
                        u.c.disabled == 0,
                    )
                )
            ).mappings().first()
            return _to_shared_device(row) if row is not None else None

    async def list_active_shared_devices_for_user(self, guest_user_id: str) -> list[SharedDeviceRow]:
        s = schema.device_shares
        d = schema.devices
        u = schema.users
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(
                        d.c.id.label("d_id"),
                        d.c.user_id.label("d_user_id"),
                        d.c.name.label("d_name"),
                        d.c.color.label("d_color"),
                        d.c.platform.label("d_platform"),
                        d.c.connector_version.label("d_connector_version"),
                        d.c.orches_cli_installed.label("d_orches_cli_installed"),
                        d.c.mode_hint.label("d_mode_hint"),
                        d.c.e2e_public_key_hint.label("d_e2e_public_key_hint"),
                        d.c.created_at.label("d_created_at"),
                        d.c.last_seen_at.label("d_last_seen_at"),
                        s.c.id.label("s_id"),
                        s.c.device_id.label("s_device_id"),
                        s.c.owner_user_id.label("s_owner_user_id"),
                        s.c.guest_user_id.label("s_guest_user_id"),
                        s.c.role.label("s_role"),
                        s.c.status.label("s_status"),
                        s.c.created_at.label("s_created_at"),
                        s.c.revoked_at.label("s_revoked_at"),
                        s.c.revoked_by.label("s_revoked_by"),
                        s.c.device_revoked_at.label("s_device_revoked_at"),
                        u.c.display_name.label("owner_display_name"),
                        u.c.email.label("owner_email"),
                    )
                    .select_from(
                        s.join(d, d.c.id == s.c.device_id).join(u, u.c.id == s.c.owner_user_id)
                    )
                    .where(
                        s.c.guest_user_id == guest_user_id,
                        s.c.status == "active",
                        u.c.disabled == 0,
                    )
                    .order_by(s.c.created_at.desc())
                )
            ).mappings().all()
            return [_to_shared_device(r) for r in rows]

    async def list_active_shares_for_device(self, device_id: str) -> list[DeviceShareMemberRow]:
        s = schema.device_shares
        u = schema.users
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(
                        s.c.id,
                        s.c.device_id,
                        s.c.owner_user_id,
                        s.c.guest_user_id,
                        s.c.role,
                        s.c.status,
                        s.c.created_at,
                        s.c.revoked_at,
                        s.c.revoked_by,
                        s.c.device_revoked_at,
                        u.c.email.label("guest_email"),
                        u.c.display_name.label("guest_display_name"),
                        u.c.avatar.label("guest_avatar"),
                    )
                    .select_from(s.join(u, u.c.id == s.c.guest_user_id))
                    .where(s.c.device_id == device_id, s.c.status == "active")
                    .order_by(s.c.created_at.asc())
                )
            ).mappings().all()
            return [
                DeviceShareMemberRow(
                    share=_to_device_share(r),
                    guest_email=r["guest_email"],
                    guest_display_name=str(r["guest_display_name"] or ""),
                    guest_avatar=r["guest_avatar"],
                )
                for r in rows
            ]

    async def list_active_guest_user_ids_for_device(self, device_id: str) -> list[str]:
        s = schema.device_shares
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(s.c.guest_user_id).where(s.c.device_id == device_id, s.c.status == "active")
                )
            ).scalars().all()
            return [str(uid) for uid in rows]

    async def get_share_by_id(self, share_id: str) -> DeviceShareRow | None:
        s = schema.device_shares
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(s).where(s.c.id == share_id))).mappings().first()
            return _to_device_share(row) if row is not None else None

    async def revoke_share(
        self,
        *,
        share_id: str,
        revoked_by: str,
        mark_device_revoked: bool = False,
    ) -> DeviceShareRow | None:
        s = schema.device_shares
        now = utc_now_iso()
        values: dict[str, Any] = {
            "status": "revoked",
            "revoked_at": now,
            "revoked_by": revoked_by,
        }
        if mark_device_revoked:
            values["device_revoked_at"] = now
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(s).where(s.c.id == share_id, s.c.status == "active").values(**values)
            )
            if int(res.rowcount or 0) == 0:
                return None
            row = (await conn.execute(select(s).where(s.c.id == share_id))).mappings().first()
            return _to_device_share(row) if row is not None else None

    async def list_pending_device_share_revocations(self, device_id: str) -> list[DeviceShareRow]:
        s = schema.device_shares
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(s)
                    .where(
                        s.c.device_id == device_id,
                        s.c.status == "revoked",
                        s.c.device_revoked_at.is_(None),
                    )
                    .order_by(s.c.revoked_at.asc())
                )
            ).mappings().all()
            return [_to_device_share(r) for r in rows]

    async def mark_share_device_revoked(self, share_id: str) -> None:
        s = schema.device_shares
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                update(s).where(s.c.id == share_id).values(device_revoked_at=now)
            )
