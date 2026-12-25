"""Account-level synced user model providers repository."""

from __future__ import annotations

from typing import Any

from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.exc import IntegrityError

from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import RepositoryBase, UserModelProviderRow


def _to_user_model_provider(row: Any) -> UserModelProviderRow:
    return UserModelProviderRow(
        user_id=str(row["user_id"]),
        provider_id=str(row["provider_id"]),
        schema_version=int(row["schema_version"]) if row["schema_version"] is not None else 1,
        encrypted=bool(row["encrypted"]),
        deleted=bool(row["deleted"]),
        updated_at=int(row["updated_at"]),
        content_hash=str(row["content_hash"]),
        device=str(row["device"]),
        name=row["name"],
        base_url=row["base_url"],
        api_format=row["api_format"],
        api_key_enc=row["api_key_enc"],
        model=row["model"],
        models_json=row["models_json"],
        model_mode=row["model_mode"],
        endpoints_json=row["endpoints_json"],
        models_meta_json=row["models_meta_json"],
        models_fetched_at=int(row["models_fetched_at"]) if row["models_fetched_at"] is not None else None,
        key_version=int(row["key_version"]) if row["key_version"] is not None else None,
        dek_epoch=int(row["dek_epoch"]) if row["dek_epoch"] is not None else None,
        nonce=row["nonce"],
        ciphertext=row["ciphertext"],
        server_updated_at=str(row["server_updated_at"]),
    )


class ProvidersRepoMixin(RepositoryBase):
    """Persistence methods for account-level synced model providers."""

    async def list_user_providers(self, user_id: str) -> list[UserModelProviderRow]:
        tbl = schema.user_model_providers
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(tbl)
                    .where(tbl.c.user_id == user_id)
                    .order_by(tbl.c.updated_at.desc(), tbl.c.provider_id.asc())
                )
            ).mappings().all()
            return [_to_user_model_provider(r) for r in rows]

    async def get_user_provider(
        self,
        *,
        user_id: str,
        provider_id: str,
    ) -> UserModelProviderRow | None:
        tbl = schema.user_model_providers
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id == provider_id,
                    )
                )
            ).mappings().first()
            return _to_user_model_provider(row) if row else None

    async def count_encrypted_user_providers(self, user_id: str) -> int:
        tbl = schema.user_model_providers
        async with self._engine.connect() as conn:
            res = await conn.execute(
                select(func.count())
                .select_from(tbl)
                .where(
                    tbl.c.user_id == user_id,
                    tbl.c.encrypted == 1,
                    tbl.c.deleted == 0,
                )
            )
            return int(res.scalar_one())

    async def upsert_user_provider(
        self,
        *,
        user_id: str,
        provider_id: str,
        schema_version: int = 1,
        encrypted: bool,
        updated_at: int,
        content_hash: str,
        device: str,
        name: str | None,
        base_url: str | None,
        api_format: str | None,
        api_key_enc: str | None,
        model: str | None,
        models_json: str | None,
        model_mode: str | None = None,
        endpoints_json: str | None = None,
        models_meta_json: str | None = None,
        models_fetched_at: int | None = None,
        key_version: int | None,
        dek_epoch: int | None,
        nonce: str | None,
        ciphertext: str | None,
        max_providers: int,
    ) -> UserModelProviderRow | None:
        """Upsert an active user provider. Returns None if creating a new row would exceed max_providers."""
        tbl = schema.user_model_providers
        now = utc_now_iso()
        values = {
            "schema_version": schema_version,
            "encrypted": 1 if encrypted else 0,
            "deleted": 0,
            "updated_at": updated_at,
            "content_hash": content_hash,
            "device": device,
            "name": name,
            "base_url": base_url,
            "api_format": api_format,
            "api_key_enc": api_key_enc,
            "model": model,
            "models_json": models_json,
            "model_mode": model_mode,
            "endpoints_json": endpoints_json,
            "models_meta_json": models_meta_json,
            "models_fetched_at": models_fetched_at,
            "key_version": key_version,
            "dek_epoch": dek_epoch,
            "nonce": nonce,
            "ciphertext": ciphertext,
            "server_updated_at": now,
        }
        async with self._engine.begin() as conn:
            existing = (
                await conn.execute(
                    select(tbl.c.provider_id, tbl.c.deleted).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id == provider_id,
                    )
                )
            ).mappings().first()
            if existing is None or int(existing["deleted"]) == 1:
                active_count = int(
                    (
                        await conn.execute(
                            select(func.count())
                            .select_from(tbl)
                            .where(tbl.c.user_id == user_id, tbl.c.deleted == 0)
                        )
                    ).scalar_one()
                )
                if active_count >= max_providers:
                    return None
            if existing is not None:
                await conn.execute(
                    update(tbl)
                    .where(tbl.c.user_id == user_id, tbl.c.provider_id == provider_id)
                    .values(**values)
                )
            else:
                try:
                    async with conn.begin_nested():
                        await conn.execute(
                            insert(tbl).values(
                                user_id=user_id,
                                provider_id=provider_id,
                                **values,
                            )
                        )
                except IntegrityError:
                    await conn.execute(
                        update(tbl)
                        .where(tbl.c.user_id == user_id, tbl.c.provider_id == provider_id)
                        .values(**values)
                    )
            row = (
                await conn.execute(
                    select(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id == provider_id,
                    )
                )
            ).mappings().one()
            return _to_user_model_provider(row)

    async def tombstone_user_provider(
        self,
        *,
        user_id: str,
        provider_id: str,
        updated_at: int,
        device: str,
        max_tombstones: int = 200,
    ) -> UserModelProviderRow:
        """Mark a provider deleted (tombstone) and wipe all secret/plaintext/ciphertext columns."""
        tbl = schema.user_model_providers
        now = utc_now_iso()
        values = {
            "schema_version": 1,
            "encrypted": 0,
            "deleted": 1,
            "updated_at": updated_at,
            "content_hash": "deleted",
            "device": device,
            "name": None,
            "base_url": None,
            "api_format": None,
            "api_key_enc": None,
            "model": None,
            "models_json": None,
            "model_mode": None,
            "endpoints_json": None,
            "models_meta_json": None,
            "models_fetched_at": None,
            "key_version": None,
            "dek_epoch": None,
            "nonce": None,
            "ciphertext": None,
            "server_updated_at": now,
        }
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(tbl)
                .where(tbl.c.user_id == user_id, tbl.c.provider_id == provider_id)
                .values(**values)
            )
            if res.rowcount == 0:
                try:
                    async with conn.begin_nested():
                        await conn.execute(
                            insert(tbl).values(
                                user_id=user_id,
                                provider_id=provider_id,
                                **values,
                            )
                        )
                except IntegrityError:
                    await conn.execute(
                        update(tbl)
                        .where(tbl.c.user_id == user_id, tbl.c.provider_id == provider_id)
                        .values(**values)
                    )
            stale_tombstones = list(
                (
                    await conn.execute(
                        select(tbl.c.provider_id)
                        .where(tbl.c.user_id == user_id, tbl.c.deleted == 1)
                        .order_by(tbl.c.updated_at.desc(), tbl.c.provider_id.desc())
                        .offset(max_tombstones)
                    )
                ).scalars().all()
            )
            if stale_tombstones:
                await conn.execute(
                    delete(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id.in_(stale_tombstones),
                    )
                )
            row = (
                await conn.execute(
                    select(tbl).where(
                        tbl.c.user_id == user_id,
                        tbl.c.provider_id == provider_id,
                    )
                )
            ).mappings().one()
            return _to_user_model_provider(row)
