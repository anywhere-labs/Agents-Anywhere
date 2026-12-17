from __future__ import annotations

import base64
import binascii
import json
import secrets
import time
from dataclasses import dataclass
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from meshcall import RouterScope

JWT_ALGORITHM = "EdDSA"
JWT_TYPE = "JWT"
JWT_TOKEN_ID_PREFIX = "jwt_"


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64_decode_flexible(raw: str) -> bytes:
    cleaned = "".join(raw.split())
    pad = "=" * (-len(cleaned) % 4)
    # Try URL-safe base64 first, then standard base64.
    for decoder in (base64.urlsafe_b64decode, base64.b64decode):
        try:
            return decoder(cleaned + pad)
        except (binascii.Error, ValueError):
            continue
    raise ValueError("invalid base64 encoding for Ed25519 private key")


def load_ed25519_private_key(raw: str) -> Ed25519PrivateKey:
    """Parse an Ed25519 private key from PKCS#8 PEM, hex, or base64/base64url (32-byte seed or 64-byte Go key)."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("Ed25519 private key must be non-empty")

    # Allow single-line escaped newlines from `.env` files.
    normalized_pem = text.replace("\\n", "\n")
    if "-----BEGIN " in normalized_pem:
        loaded = serialization.load_pem_private_key(normalized_pem.encode("utf-8"), password=None)
        if not isinstance(loaded, Ed25519PrivateKey):
            raise ValueError("PEM private key must be an Ed25519 key")
        return loaded

    # Hex-encoded 32-byte seed (64 hex chars) or 64-byte Go ed25519.PrivateKey (128 hex chars).
    compact = "".join(text.split())
    if len(compact) in (64, 128):
        try:
            raw_bytes = bytes.fromhex(compact)
            return Ed25519PrivateKey.from_private_bytes(raw_bytes[:32])
        except ValueError:
            pass

    raw_bytes = _b64_decode_flexible(compact)
    if len(raw_bytes) == 32:
        return Ed25519PrivateKey.from_private_bytes(raw_bytes)
    if len(raw_bytes) == 64:
        # Go's ed25519.PrivateKey is 64 bytes: 32-byte seed || 32-byte public key.
        seed, pub = raw_bytes[:32], raw_bytes[32:]
        key = Ed25519PrivateKey.from_private_bytes(seed)
        derived_pub = key.public_key().public_bytes(
            encoding=serialization.Encoding.Raw,
            format=serialization.PublicFormat.Raw,
        )
        if derived_pub != pub:
            raise ValueError("64-byte Ed25519 private key has mismatched public key suffix")
        return key
    raise ValueError(
        f"unsupported Ed25519 private key length ({len(raw_bytes)} bytes); "
        "expected 32-byte seed, 64-byte Go key, or PKCS#8 PEM"
    )


def generate_ed25519_keypair() -> tuple[str, str]:
    """Generate a fresh Ed25519 keypair as ``(private_seed_b64url, public_key_b64url)``."""
    priv = Ed25519PrivateKey.generate()
    priv_raw = priv.private_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PrivateFormat.Raw,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pub_raw = priv.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return _b64url_encode(priv_raw), _b64url_encode(pub_raw)


@dataclass(frozen=True)
class SignedRouterJwt:
    token: str
    token_id: str
    expires_at_unix_ms: int


def _serialize_scope(scope: RouterScope) -> dict[str, Any]:
    out: dict[str, Any] = {"service": scope.service}
    if scope.methods:
        out["methods"] = list(scope.methods)
    if getattr(scope, "register_service", False):
        out["register"] = True
    if scope.instance_ids is not None:
        out["instance_ids"] = list(scope.instance_ids)
    return out


class RouterJwtSigner:
    """Offline EdDSA (Ed25519) JWT signer for stateless MeshCall Router authentication.

    Produces RFC 7519 / RFC 8037 JWTs verified locally by ``meshcall-router`` via
    ``jwt_issuers`` without consuming Router ``--max-tokens`` slots, Redis cache,
    or per-issue Router RPC round-trips.
    """

    def __init__(
        self,
        *,
        private_key: str,
        issuer: str = "aa-control",
        kid: str = "k1",
        audience: str | None = "meshcall",
    ) -> None:
        cleaned_issuer = (issuer or "").strip()
        cleaned_kid = (kid or "").strip()
        if not cleaned_issuer or any(ch in cleaned_issuer for ch in ":\r\n"):
            raise ValueError("router JWT issuer must be non-empty and free of ':' or newlines")
        if not cleaned_kid:
            raise ValueError("router JWT kid must be non-empty")
        self._key = load_ed25519_private_key(private_key)
        self._issuer = cleaned_issuer
        self._kid = cleaned_kid
        self._audience = (audience or "").strip() or None
        self._header_b64 = _b64url_encode(
            json.dumps(
                {"alg": JWT_ALGORITHM, "typ": JWT_TYPE, "kid": self._kid},
                separators=(",", ":"),
            ).encode("utf-8")
        )

    @property
    def issuer(self) -> str:
        return self._issuer

    @property
    def kid(self) -> str:
        return self._kid

    @property
    def audience(self) -> str | None:
        return self._audience

    def public_key_b64url(self) -> str:
        pub_raw = self._key.public_key().public_bytes(
            encoding=serialization.Encoding.Raw,
            format=serialization.PublicFormat.Raw,
        )
        return _b64url_encode(pub_raw)

    def sign_token(
        self,
        *,
        scopes: list[RouterScope],
        ttl_seconds: int,
        principal: str,
        now_unix: int | None = None,
    ) -> SignedRouterJwt:
        if ttl_seconds < 1:
            raise ValueError("ttl_seconds must be at least 1")
        if not scopes:
            raise ValueError("scopes must be non-empty")
        iat = int(time.time()) if now_unix is None else int(now_unix)
        exp = iat + int(ttl_seconds)
        jti = f"{JWT_TOKEN_ID_PREFIX}{secrets.token_hex(12)}"
        claims: dict[str, Any] = {
            "iss": self._issuer,
            "sub": principal,
            "jti": jti,
            "iat": iat,
            "exp": exp,
            "scopes": [_serialize_scope(scope) for scope in scopes],
        }
        if self._audience is not None:
            claims["aud"] = self._audience
        payload_b64 = _b64url_encode(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
        signing_input = f"{self._header_b64}.{payload_b64}".encode("ascii")
        signature_b64 = _b64url_encode(self._key.sign(signing_input))
        return SignedRouterJwt(
            token=f"{self._header_b64}.{payload_b64}.{signature_b64}",
            token_id=jti,
            expires_at_unix_ms=exp * 1000,
        )
