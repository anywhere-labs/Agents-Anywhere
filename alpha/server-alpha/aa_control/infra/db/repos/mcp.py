"""MCP OAuth 2.1 clients, PKCE authorization codes, and access grants repository."""

from __future__ import annotations

import json
import secrets
import time
from typing import Any

from sqlalchemy import insert, select, update

from aa_control.core.utc import utc_now_iso
from aa_control.infra.db import schema
from aa_control.infra.db.repos.rows import McpAuthCodeRow, McpClientRow, McpGrantRow, RepositoryBase


def _to_mcp_client(row: Any) -> McpClientRow:
    return McpClientRow(
        client_id=str(row["client_id"]),
        client_name=str(row["client_name"]),
        redirect_uris=list(json.loads(row["redirect_uris_json"])),
        client_secret_hash=row["client_secret_hash"],
        created_at=str(row["created_at"]),
    )


def _to_mcp_grant(row: Any) -> McpGrantRow:
    return McpGrantRow(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        client_id=str(row["client_id"]),
        client_name=str(row["client_name"]),
        scopes=list(json.loads(row["scopes_json"])),
        device_ids=list(json.loads(row["device_ids_json"])),
        access_token_hash=str(row["access_token_hash"]),
        expires_at=int(row["expires_at"]),
        revoked_at=row["revoked_at"],
        created_at=str(row["created_at"]),
    )


class McpRepoMixin(RepositoryBase):
    """Persistence methods for MCP OAuth 2.1 clients, codes, and grants."""

    async def create_mcp_oauth_client(
        self,
        *,
        client_name: str,
        redirect_uris: list[str],
        client_secret_hash: str | None = None,
    ) -> McpClientRow:
        now = utc_now_iso()
        client_id = f"mcpc_{secrets.token_hex(12)}"
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.mcp_oauth_clients).values(
                    client_id=client_id,
                    client_name=client_name,
                    redirect_uris_json=json.dumps(redirect_uris),
                    client_secret_hash=client_secret_hash,
                    created_at=now,
                )
            )
        return McpClientRow(
            client_id=client_id,
            client_name=client_name,
            redirect_uris=list(redirect_uris),
            client_secret_hash=client_secret_hash,
            created_at=now,
        )

    async def get_mcp_oauth_client(self, client_id: str) -> McpClientRow | None:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.mcp_oauth_clients).where(schema.mcp_oauth_clients.c.client_id == client_id)
                )
            ).mappings().first()
            return _to_mcp_client(row) if row else None

    async def find_mcp_oauth_client_by_name_and_redirects(
        self,
        *,
        client_name: str,
        redirect_uris: list[str],
    ) -> McpClientRow | None:
        redirects_json = json.dumps(redirect_uris)
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.mcp_oauth_clients)
                    .where(
                        schema.mcp_oauth_clients.c.client_name == client_name,
                        schema.mcp_oauth_clients.c.redirect_uris_json == redirects_json,
                    )
                    .order_by(schema.mcp_oauth_clients.c.created_at.asc())
                    .limit(1)
                )
            ).mappings().first()
            return _to_mcp_client(row) if row else None

    async def create_mcp_auth_code(
        self,
        *,
        code_hash: str,
        client_id: str,
        user_id: str,
        redirect_uri: str,
        code_challenge: str,
        scopes: list[str],
        device_ids: list[str],
        expires_at: int,
    ) -> None:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.mcp_auth_codes).values(
                    code_hash=code_hash,
                    client_id=client_id,
                    user_id=user_id,
                    redirect_uri=redirect_uri,
                    code_challenge=code_challenge,
                    scopes_json=json.dumps(scopes),
                    device_ids_json=json.dumps(device_ids),
                    expires_at=expires_at,
                    consumed_at=None,
                    created_at=now,
                )
            )

    async def consume_mcp_auth_code(self, code_hash: str) -> McpAuthCodeRow | None:
        now = utc_now_iso()
        now_ts = int(time.time())
        async with self._engine.begin() as conn:
            row = (
                await conn.execute(
                    select(schema.mcp_auth_codes).where(schema.mcp_auth_codes.c.code_hash == code_hash)
                )
            ).mappings().first()
            if row is None or row["consumed_at"] is not None or int(row["expires_at"]) < now_ts:
                return None
            res = await conn.execute(
                update(schema.mcp_auth_codes)
                .where(
                    schema.mcp_auth_codes.c.code_hash == code_hash,
                    schema.mcp_auth_codes.c.consumed_at.is_(None),
                )
                .values(consumed_at=now)
            )
            if res.rowcount != 1:
                return None
            return McpAuthCodeRow(
                code_hash=str(row["code_hash"]),
                client_id=str(row["client_id"]),
                user_id=str(row["user_id"]),
                redirect_uri=str(row["redirect_uri"]),
                code_challenge=str(row["code_challenge"]),
                scopes=list(json.loads(row["scopes_json"])),
                device_ids=list(json.loads(row["device_ids_json"])),
                expires_at=int(row["expires_at"]),
                consumed_at=now,
                created_at=str(row["created_at"]),
            )

    async def create_mcp_grant(
        self,
        *,
        user_id: str,
        client_id: str,
        client_name: str,
        scopes: list[str],
        device_ids: list[str],
        access_token_hash: str,
        expires_at: int,
    ) -> McpGrantRow:
        now = utc_now_iso()
        grant_id = f"mcpg_{secrets.token_hex(12)}"
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(schema.mcp_grants).values(
                    id=grant_id,
                    user_id=user_id,
                    client_id=client_id,
                    client_name=client_name,
                    scopes_json=json.dumps(scopes),
                    device_ids_json=json.dumps(device_ids),
                    access_token_hash=access_token_hash,
                    expires_at=expires_at,
                    revoked_at=None,
                    created_at=now,
                )
            )
        return McpGrantRow(
            id=grant_id,
            user_id=user_id,
            client_id=client_id,
            client_name=client_name,
            scopes=list(scopes),
            device_ids=list(device_ids),
            access_token_hash=access_token_hash,
            expires_at=expires_at,
            revoked_at=None,
            created_at=now,
        )

    async def get_active_mcp_grant_by_token_hash(self, token_hash: str) -> McpGrantRow | None:
        now_ts = int(time.time())
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(
                    select(schema.mcp_grants).where(
                        schema.mcp_grants.c.access_token_hash == token_hash,
                        schema.mcp_grants.c.revoked_at.is_(None),
                        schema.mcp_grants.c.expires_at >= now_ts,
                    )
                )
            ).mappings().first()
            return _to_mcp_grant(row) if row else None

    async def list_mcp_grants_for_user(
        self,
        user_id: str,
        *,
        include_inactive: bool = False,
    ) -> list[McpGrantRow]:
        stmt = select(schema.mcp_grants).where(schema.mcp_grants.c.user_id == user_id)
        if not include_inactive:
            now_ts = int(time.time())
            stmt = stmt.where(
                schema.mcp_grants.c.revoked_at.is_(None),
                schema.mcp_grants.c.expires_at > now_ts,
            )
        stmt = stmt.order_by(schema.mcp_grants.c.created_at.desc())
        async with self._engine.connect() as conn:
            rows = (await conn.execute(stmt)).mappings().all()
            return [_to_mcp_grant(r) for r in rows]

    async def revoke_active_mcp_grants_for_client(
        self,
        *,
        user_id: str,
        client_id: str,
        exclude_grant_id: str | None = None,
    ) -> int:
        now = utc_now_iso()
        conditions = [
            schema.mcp_grants.c.user_id == user_id,
            schema.mcp_grants.c.client_id == client_id,
            schema.mcp_grants.c.revoked_at.is_(None),
        ]
        if exclude_grant_id:
            conditions.append(schema.mcp_grants.c.id != exclude_grant_id)
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.mcp_grants).where(*conditions).values(revoked_at=now)
            )
            return int(res.rowcount or 0)

    async def revoke_mcp_grant(self, *, user_id: str, grant_id: str) -> bool:
        now = utc_now_iso()
        async with self._engine.begin() as conn:
            res = await conn.execute(
                update(schema.mcp_grants)
                .where(
                    schema.mcp_grants.c.id == grant_id,
                    schema.mcp_grants.c.user_id == user_id,
                    schema.mcp_grants.c.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            return res.rowcount > 0
