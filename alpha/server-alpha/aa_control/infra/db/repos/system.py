"""Metadata-only audit log and runtime instance key-value settings repository."""

from __future__ import annotations

import json
import secrets
from typing import Any

from sqlalchemy import insert, select, update

from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import RepositoryBase


class SystemRepoMixin(RepositoryBase):
    """Persistence methods for metadata-only audit logs and runtime instance settings."""

    # ------------------------------------------------------------------
    # Metadata-only audit log
    # ------------------------------------------------------------------

    async def record_audit(
        self,
        *,
        user_id: str,
        actor: str,
        action: str,
        device_id: str | None = None,
        session_id: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.audit_logs).values(
                    id=f"aud_{secrets.token_hex(12)}",
                    user_id=user_id,
                    actor=actor,
                    action=action,
                    device_id=device_id,
                    session_id=session_id,
                    metadata_json=json.dumps(metadata or {}),
                    created_at=utc_now_iso(),
                )
            )

    async def list_audit_logs(self, user_id: str, limit: int = 50) -> list[dict[str, Any]]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(schema.audit_logs)
                    .where(schema.audit_logs.c.user_id == user_id)
                    .order_by(schema.audit_logs.c.created_at.desc())
                    .limit(limit)
                )
            ).mappings().all()
            return [
                {
                    "id": str(r["id"]),
                    "user_id": str(r["user_id"]),
                    "actor": str(r["actor"]),
                    "action": str(r["action"]),
                    "device_id": r["device_id"],
                    "session_id": r["session_id"],
                    "metadata": json.loads(r["metadata_json"]),
                    "created_at": str(r["created_at"]),
                }
                for r in rows
            ]

    # ------------------------------------------------------------------
    # Runtime instance settings (key-value overrides in PG)
    # ------------------------------------------------------------------

    async def get_system_setting(self, key: str) -> Any | None:
        tbl = schema.system_settings
        async with self._engine.connect() as conn:
            raw = (await conn.execute(select(tbl.c.value_json).where(tbl.c.key == key))).scalar_one_or_none()
            if raw is None:
                return None
            return json.loads(str(raw))

    async def get_all_system_settings(self) -> dict[str, Any]:
        tbl = schema.system_settings
        async with self._engine.connect() as conn:
            rows = (await conn.execute(select(tbl.c.key, tbl.c.value_json))).all()
            return {str(k): json.loads(str(v)) for k, v in rows}

    async def set_system_setting(self, *, key: str, value: Any, updated_by: str) -> None:
        now = utc_now_iso()
        encoded = json.dumps(value, ensure_ascii=False)
        tbl = schema.system_settings
        async with self._engine.begin() as conn:
            existing = (await conn.execute(select(tbl.c.key).where(tbl.c.key == key))).scalar_one_or_none()
            if existing is None:
                await conn.execute(
                    insert(tbl).values(key=key, value_json=encoded, updated_by=updated_by, updated_at=now)
                )
            else:
                await conn.execute(
                    update(tbl).where(tbl.c.key == key).values(value_json=encoded, updated_by=updated_by, updated_at=now)
                )
