from __future__ import annotations

import base64
import hashlib
import json
import os
from dataclasses import dataclass
from typing import Literal

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from loguru import logger
from redis.asyncio import Redis

from aa_control.core.models import RouterTokenEntry

RouterTokenKind = Literal["client", "device"]

ROUTER_TOKEN_CACHE_PREFIX = "aa:v3:rtok:v1:"
ROUTER_TOKEN_INDEX_PREFIX = "aa:v3:rtok:idx:"
_CIPHERTEXT_PREFIX = "v1:"
_HKDF_SALT = b"aa-v3:router-token-cache:salt:v1"
_HKDF_INFO = b"aa-v3:router-token-cache:aesgcm:v1"
_NONCE_BYTES = 12


@dataclass(frozen=True)
class CachedRouterToken:
    router_id: str
    router_url: str
    token: str
    token_id: str
    expires_at: str

    def to_entry(
        self,
        *,
        router_id: str | None = None,
        router_url: str | None = None,
        expires_at: str | None = None,
    ) -> RouterTokenEntry:
        return RouterTokenEntry(
            router_id=router_id or self.router_id,
            router_url=router_url or self.router_url,
            token=self.token,
            token_id=self.token_id,
            expires_at=expires_at or self.expires_at,
        )


def _short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:24]


def _entry_key(kind: RouterTokenKind, principal: str, group_key: str, scopes_digest: str) -> str:
    return (
        f"{ROUTER_TOKEN_CACHE_PREFIX}{kind}:"
        f"{_short_hash(principal)}:{_short_hash(group_key)}:{scopes_digest[:24]}"
    )


def _index_key(principal: str) -> str:
    return f"{ROUTER_TOKEN_INDEX_PREFIX}{_short_hash(principal)}"


def _index_member(token_id: str, entry_key: str) -> str:
    return f"{token_id}\t{entry_key}"


def _decode_str(raw: bytes | str | None) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, bytes):
        return raw.decode("utf-8", errors="replace")
    return str(raw)


class RouterTokenCache:
    """Encrypted Redis cache for reusable MeshCall Router temporary tokens.

    Stores issued ``mt_`` secrets encrypted with AES-256-GCM derived from
    ``AA_CONTROL_SECRET`` and bound via AAD to the cache key. Also tracks a
    per-principal index of active ``token_id``s so device deletion / revocation
    can immediately revoke tokens on the Router.
    """

    def __init__(self, redis_client: Redis, *, secret_key: str) -> None:
        self._redis = redis_client
        key = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=_HKDF_SALT,
            info=_HKDF_INFO,
        ).derive(secret_key.encode("utf-8"))
        self._aead = AESGCM(key)

    def _encrypt(self, entry: CachedRouterToken, *, aad: bytes) -> str:
        plaintext = json.dumps(
            {
                "router_id": entry.router_id,
                "router_url": entry.router_url,
                "token": entry.token,
                "token_id": entry.token_id,
                "expires_at": entry.expires_at,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        nonce = os.urandom(_NONCE_BYTES)
        ciphertext = self._aead.encrypt(nonce, plaintext, aad)
        return _CIPHERTEXT_PREFIX + base64.urlsafe_b64encode(nonce + ciphertext).decode("ascii")

    def _decrypt(self, raw: str, *, aad: bytes) -> CachedRouterToken | None:
        if not raw.startswith(_CIPHERTEXT_PREFIX):
            return None
        try:
            blob = base64.urlsafe_b64decode(raw[len(_CIPHERTEXT_PREFIX) :].encode("ascii"))
            if len(blob) <= _NONCE_BYTES:
                return None
            nonce, ciphertext = blob[:_NONCE_BYTES], blob[_NONCE_BYTES:]
            plaintext = self._aead.decrypt(nonce, ciphertext, aad)
            data = json.loads(plaintext.decode("utf-8"))
            if not isinstance(data, dict):
                return None
            router_id = str(data.get("router_id") or "")
            router_url = str(data.get("router_url") or "")
            token = str(data.get("token") or "")
            token_id = str(data.get("token_id") or "")
            expires_at = str(data.get("expires_at") or "")
            if not (router_id and router_url and token and token_id and expires_at):
                return None
            return CachedRouterToken(
                router_id=router_id,
                router_url=router_url,
                token=token,
                token_id=token_id,
                expires_at=expires_at,
            )
        except Exception:  # noqa: BLE001
            return None

    async def get(
        self,
        *,
        kind: RouterTokenKind,
        principal: str,
        group_key: str,
        scopes_digest: str,
    ) -> CachedRouterToken | None:
        key = _entry_key(kind, principal, group_key, scopes_digest)
        try:
            raw = _decode_str(await self._redis.get(key))
        except Exception as exc:  # noqa: BLE001
            logger.warning("router token cache get failed key={}: {}", key, exc)
            return None
        if not raw:
            return None
        cached = self._decrypt(raw, aad=key.encode("utf-8"))
        if cached is None:
            logger.debug("router token cache entry unreadable/corrupt; discarding key={}", key)
            try:
                await self._redis.delete(key)
            except Exception:  # noqa: BLE001
                pass
        return cached

    async def put(
        self,
        *,
        kind: RouterTokenKind,
        principal: str,
        group_key: str,
        scopes_digest: str,
        entry: RouterTokenEntry,
        ttl_seconds: int,
    ) -> None:
        key = _entry_key(kind, principal, group_key, scopes_digest)
        idx_key = _index_key(principal)
        effective_ttl = max(1, int(ttl_seconds))
        cached = CachedRouterToken(
            router_id=entry.router_id,
            router_url=entry.router_url,
            token=entry.token,
            token_id=entry.token_id,
            expires_at=entry.expires_at,
        )
        encoded = self._encrypt(cached, aad=key.encode("utf-8"))
        member = _index_member(entry.token_id, key)
        try:
            cur_idx_ttl = await self._redis.ttl(idx_key)
            idx_ttl = max(cur_idx_ttl if isinstance(cur_idx_ttl, int) and cur_idx_ttl > 0 else 0, effective_ttl + 60)
            pipe = self._redis.pipeline()
            pipe.set(key, encoded, ex=effective_ttl)
            pipe.sadd(idx_key, member)
            pipe.expire(idx_key, idx_ttl)
            await pipe.execute()
        except Exception as exc:  # noqa: BLE001
            logger.warning("router token cache put failed key={}: {}", key, exc)

    async def delete(
        self,
        *,
        kind: RouterTokenKind,
        principal: str,
        group_key: str,
        scopes_digest: str,
        token_id: str | None = None,
    ) -> None:
        key = _entry_key(kind, principal, group_key, scopes_digest)
        idx_key = _index_key(principal)
        try:
            pipe = self._redis.pipeline()
            pipe.delete(key)
            if token_id:
                pipe.srem(idx_key, _index_member(token_id, key))
            await pipe.execute()
        except Exception as exc:  # noqa: BLE001
            logger.warning("router token cache delete failed key={}: {}", key, exc)

    async def pop_principal_tokens(self, principal: str) -> list[str]:
        """Remove all cached entries for ``principal`` and return their ``token_id``s."""
        idx_key = _index_key(principal)
        try:
            raw_members = await self._redis.smembers(idx_key)
        except Exception as exc:  # noqa: BLE001
            logger.warning("router token cache index read failed principal={}: {}", principal, exc)
            return []
        token_ids: list[str] = []
        seen_ids: set[str] = set()
        keys_to_delete: list[str] = [idx_key]
        for raw_member in raw_members or ():
            member = _decode_str(raw_member)
            if not member:
                continue
            token_id, sep, entry_key = member.partition("\t")
            if token_id and token_id not in seen_ids:
                seen_ids.add(token_id)
                token_ids.append(token_id)
            if sep and entry_key:
                keys_to_delete.append(entry_key)
        try:
            await self._redis.delete(*keys_to_delete)
        except Exception as exc:  # noqa: BLE001
            logger.warning("router token cache purge failed principal={}: {}", principal, exc)
        return token_ids
