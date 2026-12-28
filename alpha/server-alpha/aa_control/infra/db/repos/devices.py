"""Devices, device credentials, and client installation / push token repository."""

from __future__ import annotations

import secrets
from typing import Any

from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.exc import IntegrityError

from aa_control.core.errors import ConflictError
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import ClientRow, DeviceRow, RepositoryBase


def _to_device(row: Any) -> DeviceRow:
    return DeviceRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        name=str(row["name"]),
        platform=str(row["platform"]),
        connector_version=str(row["connector_version"]),
        orches_cli_installed=row["orches_cli_installed"],
        mode_hint=str(row["mode_hint"]),
        e2e_public_key_hint=row["e2e_public_key_hint"],
        created_at=str(row["created_at"]),
        last_seen_at=str(row["last_seen_at"]),
        color=row.get("color"),
    )


def _to_client(row: Any) -> ClientRow:
    return ClientRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        platform=str(row["platform"]),
        label=str(row["label"]),
        push_token=row["push_token"],
        created_at=str(row["created_at"]),
        last_seen_at=str(row["last_seen_at"]),
        push_token_version=row["push_token_version"] if "push_token_version" in row else None,
    )


class DevicesRepoMixin(RepositoryBase):
    """Persistence methods for Connector devices, credentials, and client push registrations."""

    # ------------------------------------------------------------------
    # Devices & credentials
    # ------------------------------------------------------------------

    async def create_device(
        self,
        *,
        user_id: str,
        name: str,
        platform: str,
        connector_version: str,
        mode_hint: str,
        e2e_public_key_hint: str | None,
        secret_hash: str,
        device_id: str | None = None,
        color: str | None = None,
    ) -> DeviceRow:
        now = utc_now_iso()
        resolved_id = (device_id or "").strip() or f"dev_{secrets.token_hex(12)}"
        try:
            async with self._engine.begin() as conn:
                existing = (
                    await conn.execute(select(schema.devices.c.id).where(schema.devices.c.id == resolved_id))
                ).scalar_one_or_none()
                if existing is not None:
                    raise ConflictError(
                        f"device_id {resolved_id} is already registered",
                        code="device_id_conflict",
                    )
                await conn.execute(
                    insert(schema.devices).values(
                        id=resolved_id,
                        user_id=user_id,
                        name=name,
                        color=color,
                        platform=platform,
                        connector_version=connector_version,
                        mode_hint=mode_hint,
                        e2e_public_key_hint=e2e_public_key_hint,
                        created_at=now,
                        last_seen_at=now,
                    )
                )
                await conn.execute(
                    insert(schema.device_credentials).values(
                        device_id=resolved_id,
                        secret_hash=secret_hash,
                        rotated_at=now,
                        revoked_at=None,
                    )
                )
        except IntegrityError as exc:
            raise ConflictError(
                f"device_id {resolved_id} is already registered",
                code="device_id_conflict",
            ) from exc
        return DeviceRow(
            id=resolved_id,
            user_id=user_id,
            name=name,
            platform=platform,
            connector_version=connector_version,
            mode_hint=mode_hint,
            e2e_public_key_hint=e2e_public_key_hint,
            created_at=now,
            last_seen_at=now,
            color=color,
        )

    async def update_device(
        self,
        *,
        device_id: str,
        name: str | None = None,
        color: str | None = None,
        clear_color: bool = False,
        mode_hint: str | None = None,
        connector_version: str | None = None,
        e2e_public_key_hint: str | None = None,
        clear_e2e_key_hint: bool = False,
    ) -> DeviceRow | None:
        values: dict[str, Any] = {}
        if name is not None:
            values["name"] = name
        if clear_color:
            values["color"] = None
        elif color is not None:
            values["color"] = color
        if mode_hint is not None:
            values["mode_hint"] = mode_hint
        if connector_version is not None:
            values["connector_version"] = connector_version
        if clear_e2e_key_hint:
            values["e2e_public_key_hint"] = None
        elif e2e_public_key_hint is not None:
            values["e2e_public_key_hint"] = e2e_public_key_hint
        async with self._engine.begin() as conn:
            if values:
                await conn.execute(update(schema.devices).where(schema.devices.c.id == device_id).values(**values))
            row = (await conn.execute(select(schema.devices).where(schema.devices.c.id == device_id))).mappings().first()
            return _to_device(row) if row else None

    async def list_devices_for_user(self, user_id: str) -> list[DeviceRow]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.devices)
                    .where(schema.devices.c.user_id == user_id)
                    .order_by(schema.devices.c.created_at.asc())
                )
            ).mappings().all()
            return [_to_device(r) for r in rows]

    async def count_devices_for_user(self, user_id: str) -> int:
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(func.count()).select_from(schema.devices).where(schema.devices.c.user_id == user_id)
            )
            return int(res.scalar_one())

    async def get_device(self, device_id: str) -> DeviceRow | None:
        async with self._engine.connect() as conn:
            row = (await conn.execute(select(schema.devices).where(schema.devices.c.id == device_id))).mappings().first()
            return _to_device(row) if row else None

    async def get_device_secret_hash(self, device_id: str) -> str | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.device_credentials).where(
                        schema.device_credentials.c.device_id == device_id,
                        schema.device_credentials.c.revoked_at.is_(None),
                    )
                )
            ).mappings().first()
            return str(row["secret_hash"]) if row else None

    async def update_device_heartbeat_meta(
        self,
        *,
        device_id: str,
        platform: str,
        connector_version: str,
        mode_hint: str,
        e2e_public_key_hint: str | None,
        last_seen_at: str,
        color: str | None = None,
        clear_color: bool = False,
        orches_cli_installed: bool | None = None,
    ) -> DeviceRow | None:
        async with self._engine.begin() as conn:
            values: dict[str, Any] = {
                "platform": platform,
                "connector_version": connector_version,
                "orches_cli_installed": orches_cli_installed,
                "mode_hint": mode_hint,
                "last_seen_at": last_seen_at,
            }
            if clear_color:
                values["color"] = None
            elif color is not None:
                values["color"] = color
            if mode_hint == "encrypted" and e2e_public_key_hint is not None:
                values["e2e_public_key_hint"] = e2e_public_key_hint
            elif mode_hint == "normal":
                values["e2e_public_key_hint"] = None
            await conn.execute(update(schema.devices).where(schema.devices.c.id == device_id).values(**values))
            row = (await conn.execute(select(schema.devices).where(schema.devices.c.id == device_id))).mappings().first()
            return _to_device(row) if row else None

    async def rename_device(self, *, device_id: str, name: str) -> DeviceRow | None:
        async with self._engine.begin() as conn:
            await conn.execute(update(schema.devices).where(schema.devices.c.id == device_id).values(name=name))
            row = (await conn.execute(select(schema.devices).where(schema.devices.c.id == device_id))).mappings().first()
            return _to_device(row) if row else None

    async def delete_device(self, device_id: str) -> bool:
        async with self._engine.begin() as conn:
            await conn.execute(delete(schema.device_credentials).where(schema.device_credentials.c.device_id == device_id))
            res = await conn.execute(delete(schema.devices).where(schema.devices.c.id == device_id))
            return res.rowcount > 0

    # ------------------------------------------------------------------
    # Clients (installations + push tokens)
    # ------------------------------------------------------------------

    async def get_client(self, client_id: str) -> ClientRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(schema.clients).where(schema.clients.c.id == client_id))
            ).mappings().first()
            return _to_client(row) if row else None

    async def upsert_client(
        self,
        *,
        client_id: str,
        user_id: str,
        platform: str,
        label: str = "",
        push_token: str | None = None,
        update_push_token: bool = False,
    ) -> ClientRow:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            existing = (
                await conn.execute(select(schema.clients).where(schema.clients.c.id == client_id))
            ).mappings().first()
            if existing is None:
                effective_token = push_token if update_push_token else None
                effective_version = secrets.token_hex(8) if effective_token else None
                await conn.execute(
                    insert(schema.clients).values(
                        id=client_id,
                        user_id=user_id,
                        platform=platform,
                        label=label,
                        push_token=effective_token,
                        push_token_version=effective_version,
                        created_at=now,
                        last_seen_at=now,
                    )
                )
            else:
                values: dict[str, Any] = {
                    "user_id": user_id,
                    "platform": platform,
                    "last_seen_at": now,
                }
                if label:
                    values["label"] = label
                if update_push_token:
                    values["push_token"] = push_token
                    if not push_token:
                        values["push_token_version"] = None
                    elif (
                        str(existing["user_id"]) == user_id
                        and existing["push_token"] == push_token
                        and existing["push_token_version"]
                    ):
                        # Idempotent re-sync of the exact same token for the same account preserves version.
                        values["push_token_version"] = existing["push_token_version"]
                    else:
                        values["push_token_version"] = secrets.token_hex(8)
                elif existing["user_id"] != user_id:
                    # Never let a different account inherit a previous user's push subscription.
                    values["push_token"] = None
                    values["push_token_version"] = None
                await conn.execute(update(schema.clients).where(schema.clients.c.id == client_id).values(**values))
            row = (await conn.execute(select(schema.clients).where(schema.clients.c.id == client_id))).mappings().one()
            return _to_client(row)

    async def list_push_clients_for_user(self, user_id: str) -> list[ClientRow]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.clients).where(
                        schema.clients.c.user_id == user_id,
                        schema.clients.c.push_token.is_not(None),
                    )
                )
            ).mappings().all()
            return [_to_client(r) for r in rows if r["push_token"]]

    async def list_client_ids_for_user(self, user_id: str) -> list[str]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.clients.c.id).where(schema.clients.c.user_id == user_id)
                )
            ).all()
            return [str(r[0]) for r in rows]

    async def clear_client_push_token(self, *, client_id: str, push_token: str) -> bool:
        """Drop a push token the platform reported dead, unless the client re-registered meanwhile."""
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.clients)
                .where(
                    schema.clients.c.id == client_id,
                    schema.clients.c.push_token == push_token,
                )
                .values(push_token=None, push_token_version=None)
            )
            return res.rowcount > 0

    async def clear_client_push_token_for_user(
        self,
        *,
        user_id: str,
        client_id: str,
        expected_version: str | None = None,
    ) -> bool:
        """Clear a client's push subscription when requested by the owning user (optionally version-guarded)."""
        conditions = [
            schema.clients.c.id == client_id,
            schema.clients.c.user_id == user_id,
            schema.clients.c.push_token.is_not(None),
        ]
        if expected_version is not None:
            conditions.append(schema.clients.c.push_token_version == expected_version)
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.clients)
                .where(*conditions)
                .values(push_token=None, push_token_version=None)
            )
            return res.rowcount > 0

    async def clear_all_push_tokens_for_user(self, user_id: str) -> list[str]:
        """Clear every push token / Web Push subscription belonging to `user_id` and return its client IDs."""
        async with self._engine.begin() as conn:
            rows = (
                await conn.execute(
                    select(schema.clients.c.id).where(schema.clients.c.user_id == user_id)
                )
            ).all()
            client_ids = [str(r[0]) for r in rows]
            await conn.execute(
                update(schema.clients)
                .where(
                    schema.clients.c.user_id == user_id,
                    schema.clients.c.push_token.is_not(None),
                )
                .values(push_token=None, push_token_version=None)
            )
            return client_ids

    async def verify_client_push_registration(
        self,
        *,
        client_id: str,
        push_token: str,
        user_id: str,
        push_token_version: str | None = None,
        check_version: bool = True,
    ) -> tuple[bool, str]:
        """Re-verify right before push delivery that `(user_id, client_id, push_token, version)` is still active."""
        c = schema.clients
        u = schema.users
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(
                        c.c.user_id,
                        c.c.push_token,
                        c.c.push_token_version,
                        u.c.disabled,
                    )
                    .select_from(c.join(u, c.c.user_id == u.c.id))
                    .where(c.c.id == client_id)
                )
            ).mappings().first()
        if row is None:
            return False, "client_not_found"
        if bool(row["disabled"]):
            return False, "user_disabled"
        if str(row["user_id"]) != user_id:
            return False, "user_mismatch"
        current_token = row["push_token"]
        if not current_token:
            return False, "token_unregistered"
        if str(current_token) != push_token:
            return False, "token_mismatch"
        if check_version:
            current_ver = str(row["push_token_version"] or "")
            expected_ver = str(push_token_version or "")
            if current_ver != expected_ver:
                return False, "version_mismatch"
        return True, "ok"

    async def verify_client_push_owner(
        self,
        *,
        client_id: str,
        user_id: str,
    ) -> tuple[bool, str]:
        """Verify that `user_id` is active and `client_id` has not been reassigned to another user."""
        u = schema.users
        c = schema.clients
        async with self._engine.connect() as conn:
            user_row = (
                await conn.execute(select(u.c.disabled).where(u.c.id == user_id))
            ).mappings().first()
            if user_row is None:
                return False, "user_not_found"
            if bool(user_row["disabled"]):
                return False, "user_disabled"
            client_row = (
                await conn.execute(select(c.c.user_id).where(c.c.id == client_id))
            ).mappings().first()
        if client_row is not None and str(client_row["user_id"]) != user_id:
            return False, "user_mismatch"
        return True, "ok"
