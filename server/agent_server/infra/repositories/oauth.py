from __future__ import annotations

from agent_server.core.oauth_clients import first_party_oauth_client
from agent_server.infra.repositories.store_support import *


class OAuthRepositoryMixin:
    async def consume_oauth_pending_nonce(self, *, jti: str, expires_at: str) -> bool:
        """Consume a pending-token nonce exactly once; sweep expired rows."""
        import hashlib

        from agent_server.core.utc import utc_now

        nonce_hash = hashlib.sha256(jti.encode("utf-8")).hexdigest()
        now = utc_now()
        async with self._engine.begin() as conn:
            await conn.execute(
                delete(oauth_pending_nonces_t).where(
                    oauth_pending_nonces_t.c.expires_at <= now
                )
            )
            result = await conn.execute(
                delete(oauth_pending_nonces_t).where(
                    oauth_pending_nonces_t.c.nonce_hash == nonce_hash
                )
            )
            return result.rowcount == 1

    async def record_oauth_pending_nonce(self, *, jti: str, expires_at: str) -> None:
        import hashlib

        from agent_server.core.utc import utc_now

        nonce_hash = hashlib.sha256(jti.encode("utf-8")).hexdigest()
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(oauth_pending_nonces_t).values(
                    nonce_hash=nonce_hash,
                    expires_at=expires_at,
                    created_at=utc_now(),
                )
            )

    async def list_oauth_clients(self) -> list[OAuthClientView]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(select(oauth_clients_t).order_by(oauth_clients_t.c.created_at.asc()))
            ).mappings().all()
        return [_oauth_client_from_row(row) for row in rows]


    async def create_oauth_client(self, *, name: str, redirect_uris: list[str]) -> OAuthClientView:
        clean_name = (name or "").strip()
        if not clean_name:
            raise ValueError("client name is required")
        clean_redirects = [_normalize_redirect_uri(uri) for uri in redirect_uris if uri.strip()]
        if not clean_redirects:
            raise ValueError("at least one redirect uri is required")
        client_id = f"client_{secrets.token_urlsafe(18)}"
        now = utc_now()
        async with self._engine.begin() as conn:
            await conn.execute(
                insert(oauth_clients_t).values(
                    id=client_id,
                    name=clean_name,
                    redirect_uris_json=_json_dumps(clean_redirects),
                    created_at=now,
                    updated_at=now,
                )
            )
        return await self.get_oauth_client(client_id)


    async def get_oauth_client(self, client_id: str) -> OAuthClientView:
        async with self._engine.connect() as conn:
            row = (
                await conn.execute(select(oauth_clients_t).where(oauth_clients_t.c.id == client_id))
            ).mappings().first()
        if row is None:
            raise KeyError(client_id)
        return _oauth_client_from_row(row)


    async def delete_oauth_client(self, client_id: str) -> None:
        async with self._engine.begin() as conn:
            result = await conn.execute(delete(oauth_clients_t).where(oauth_clients_t.c.id == client_id))
            if result.rowcount == 0:
                raise KeyError(client_id)


    async def create_oauth_authorization_code(
        self,
        *,
        client_id: str,
        user_id: str,
        redirect_uri: str,
        scope: str,
        code_challenge: str,
        code_challenge_method: str,
    ) -> str:
        redirect_uri = _normalize_redirect_uri(redirect_uri)
        first_party_client = first_party_oauth_client(client_id)
        if first_party_client is not None:
            allowed = first_party_client.allows_redirect(redirect_uri)
        else:
            client = await self.get_oauth_client(client_id)
            allowed = redirect_uri in client.redirectUris
        if not allowed:
            raise ValueError("redirect uri is not registered")
        if code_challenge_method != "S256":
            raise ValueError("code challenge method must be S256")
        if not code_challenge:
            raise ValueError("code challenge is required")
        await self.get_user(user_id)
        code = secrets.token_urlsafe(32)
        now_dt = datetime.now(UTC)
        now = now_dt.isoformat().replace("+00:00", "Z")
        expires_at = (now_dt + timedelta(minutes=5)).isoformat().replace("+00:00", "Z")
        async with self._engine.begin() as conn:
            if first_party_client is not None:
                existing_client = (
                    await conn.execute(
                        select(oauth_clients_t.c.id).where(oauth_clients_t.c.id == first_party_client.client_id)
                    )
                ).first()
                if existing_client is None:
                    await conn.execute(
                        insert(oauth_clients_t).values(
                            id=first_party_client.client_id,
                            name=first_party_client.name,
                            redirect_uris_json=_json_dumps([first_party_client.redirect_uri]),
                            created_at=now,
                            updated_at=now,
                        )
                    )
            await conn.execute(
                insert(oauth_authorization_codes_t).values(
                    code_hash=_oauth_code_hash(code),
                    client_id=client_id,
                    user_id=user_id,
                    redirect_uri=redirect_uri,
                    scope=scope or "",
                    code_challenge=code_challenge,
                    code_challenge_method=code_challenge_method,
                    expires_at=expires_at,
                    consumed_at=None,
                    created_at=now,
                )
            )
        return code


    async def consume_oauth_authorization_code(
        self,
        *,
        code: str,
        client_id: str,
        redirect_uri: str,
        code_verifier: str,
    ) -> tuple[UserView, str]:
        code_hash = _oauth_code_hash(code)
        now = utc_now()
        async with self._engine.begin() as conn:
            row = (
                await conn.execute(
                    select(oauth_authorization_codes_t).where(
                        oauth_authorization_codes_t.c.code_hash == code_hash,
                        oauth_authorization_codes_t.c.client_id == client_id,
                    )
                )
            ).mappings().first()
            if row is None or row["consumed_at"] is not None:
                raise ValueError("invalid authorization code")
            if row["redirect_uri"] != _normalize_redirect_uri(redirect_uri):
                raise ValueError("redirect uri mismatch")
            if row["expires_at"] < now:
                raise ValueError("authorization code expired")
            if row["code_challenge_method"] != "S256":
                raise ValueError("unsupported code challenge method")
            if _pkce_challenge(code_verifier) != row["code_challenge"]:
                raise ValueError("invalid code verifier")
            consumed = await conn.execute(
                update(oauth_authorization_codes_t)
                .where(
                    oauth_authorization_codes_t.c.code_hash == code_hash,
                    oauth_authorization_codes_t.c.consumed_at.is_(None),
                )
                .values(consumed_at=now)
            )
            if consumed.rowcount != 1:
                raise ValueError("invalid authorization code")
            user_id = row["user_id"]
            scope = row["scope"]
        return await self.get_user(user_id), scope


def _oauth_client_from_row(row: Any) -> OAuthClientView:
    return OAuthClientView(
        clientId=row["id"],
        name=row["name"],
        redirectUris=list(_json_loads(row["redirect_uris_json"]) or []),
        createdAt=row["created_at"],
        updatedAt=row["updated_at"],
    )


def _normalize_redirect_uri(value: str) -> str:
    uri = (value or "").strip()
    if not uri:
        raise ValueError("redirect uri is required")
    if "://" not in uri:
        raise ValueError("redirect uri must be absolute")
    return uri


def _oauth_code_hash(code: str) -> str:
    return hashlib.sha256(code.encode("utf-8")).hexdigest()


def _pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")
