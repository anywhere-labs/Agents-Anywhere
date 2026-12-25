"""Web Push sender (RFC 8291 ``aes128gcm`` encryption + RFC 8292 VAPID ES256 auth)."""

from __future__ import annotations

import json
import re
import secrets
import struct
import time
from collections.abc import Callable
from urllib.parse import urlparse

import httpx
import jwt
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from loguru import logger

from aa_control.core.config import WebPushConfig
from aa_control.core.push import (
    b64url_decode,
    b64url_encode,
    parse_web_push_subscription_json,
)
from aa_control.infra.push.base import (
    PushDeliveryEnvelope,
    PushPermanentError,
    PushRetryableError,
    PushTokenInvalidError,
)
from aa_control.infra.push.payload import build_notice, build_web_push_payload

# RFC 8292 caps VAPID JWT validity at 24h; 12h is conservative across push services.
VAPID_JWT_LIFETIME_SECONDS = 12 * 3600
DEFAULT_RECORD_SIZE = 4096
# RFC 8030 §5.4: Topic must be <= 32 URL-safe base64 characters.
_TOPIC_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")


def load_vapid_private_key(raw: str) -> ec.EllipticCurvePrivateKey:
    """Load a P-256 VAPID private key from PEM or raw 32-byte base64url. Never echoes key bytes."""
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError("Web Push VAPID private key must be non-empty")
    if "-----BEGIN " in cleaned:
        try:
            key = serialization.load_pem_private_key(cleaned.encode("utf-8"), password=None)
        except (ValueError, TypeError):
            raise ValueError("Web Push VAPID private key is not a valid unencrypted PEM key") from None
        if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
            raise ValueError("Web Push VAPID private key must be an EC P-256 key")
        return key

    try:
        key_bytes = b64url_decode(cleaned, field_name="vapid_private_key")
    except ValueError:
        raise ValueError("Web Push VAPID private key must be PEM or 32-byte base64url") from None
    if len(key_bytes) != 32:
        raise ValueError("Web Push VAPID raw private key must decode to 32 bytes")
    private_value = int.from_bytes(key_bytes, "big")
    if private_value <= 0:
        raise ValueError("Web Push VAPID raw private key is out of range")
    try:
        return ec.derive_private_key(private_value, ec.SECP256R1())
    except ValueError:
        raise ValueError("Web Push VAPID raw private key is invalid for P-256") from None


def derive_vapid_public_key_b64url(private_key: ec.EllipticCurvePrivateKey) -> str:
    """Return the uncompressed 65-byte P-256 VAPID applicationServerKey as unpadded base64url."""
    raw_pub = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    return b64url_encode(raw_pub)


def encrypt_aes128gcm(
    plaintext: bytes,
    *,
    p256dh: bytes,
    auth_secret: bytes,
    salt: bytes | None = None,
    ephemeral_private_key: ec.EllipticCurvePrivateKey | None = None,
    record_size: int = DEFAULT_RECORD_SIZE,
) -> bytes:
    """Encrypt a Web Push message using RFC 8291 (``aes128gcm``, RFC 8188 single-record framing)."""
    ua_public_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh)
    as_private_key = ephemeral_private_key or ec.generate_private_key(ec.SECP256R1())
    as_public_bytes = as_private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )

    ecdh_secret = as_private_key.exchange(ec.ECDH(), ua_public_key)
    key_info = b"WebPush: info\x00" + p256dh + as_public_bytes
    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_secret,
        info=key_info,
    ).derive(ecdh_secret)

    nonce_salt = salt if salt is not None else secrets.token_bytes(16)
    if len(nonce_salt) != 16:
        raise ValueError("aes128gcm salt must be 16 bytes")

    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=nonce_salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=nonce_salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)

    # RFC 8188 final-record delimiter (0x02) + AES-128-GCM tag (16 bytes).
    padded_record = plaintext + b"\x02"
    min_record_size = len(padded_record) + 16
    effective_rs = max(record_size, min_record_size + 1)
    ciphertext = AESGCM(cek).encrypt(nonce, padded_record, None)
    header = nonce_salt + struct.pack(">IB", effective_rs, len(as_public_bytes)) + as_public_bytes
    return header + ciphertext


def build_vapid_authorization(
    *,
    endpoint: str,
    private_key: ec.EllipticCurvePrivateKey,
    public_key_b64url: str,
    subject: str,
    now_unix: float,
    lifetime_seconds: int = VAPID_JWT_LIFETIME_SECONDS,
) -> str:
    """Build the RFC 8292 ``Authorization: vapid t=..., k=...`` header value."""
    parsed = urlparse(endpoint)
    audience = f"{parsed.scheme}://{parsed.netloc}"
    token = jwt.encode(
        {
            "aud": audience,
            "exp": int(now_unix) + lifetime_seconds,
            "sub": subject,
        },
        private_key,
        algorithm="ES256",
        headers={"typ": "JWT"},
    )
    return f"vapid t={token}, k={public_key_b64url}"


def _retry_after(resp: httpx.Response) -> float | None:
    raw = resp.headers.get("retry-after")
    if raw is None:
        return None
    try:
        return max(0.0, float(raw))
    except ValueError:
        return None


class WebPushSender:
    """Sends encrypted Web Push alerts to browser / PWA Service Workers."""

    def __init__(
        self,
        config: WebPushConfig,
        *,
        http_client: httpx.AsyncClient | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._cfg = config
        self._clock = clock
        self._private_key = load_vapid_private_key(config.vapid_private_key)
        derived_pub = derive_vapid_public_key_b64url(self._private_key)
        if config.vapid_public_key is not None:
            try:
                configured_pub_bytes = b64url_decode(config.vapid_public_key, field_name="vapid_public_key")
            except ValueError as exc:
                raise ValueError(f"Web Push VAPID public key is invalid: {exc}") from None
            if b64url_encode(configured_pub_bytes) != derived_pub:
                raise ValueError("Web Push VAPID public key does not match the configured private key")
        self._public_key_b64url = derived_pub
        self._own_client = http_client is None
        self._http = http_client or httpx.AsyncClient(timeout=config.request_timeout_seconds)

    @property
    def public_key(self) -> str:
        return self._public_key_b64url

    async def close(self) -> None:
        if self._own_client:
            await self._http.aclose()

    def build_request(
        self,
        envelope: PushDeliveryEnvelope,
    ) -> tuple[str, dict[str, str], bytes]:
        try:
            subscription = parse_web_push_subscription_json(envelope.push_token)
        except ValueError as exc:
            raise PushTokenInvalidError(f"web_push invalid subscription: {exc}") from None

        notice = build_notice(envelope)
        plaintext = json.dumps(
            build_web_push_payload(notice),
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        body = encrypt_aes128gcm(
            plaintext,
            p256dh=subscription.p256dh,
            auth_secret=subscription.auth,
        )
        headers: dict[str, str] = {
            "Authorization": build_vapid_authorization(
                endpoint=subscription.endpoint,
                private_key=self._private_key,
                public_key_b64url=self._public_key_b64url,
                subject=self._cfg.vapid_subject,
                now_unix=self._clock(),
            ),
            "Content-Type": "application/octet-stream",
            "Content-Encoding": "aes128gcm",
            "TTL": str(notice.ttl_seconds),
            "Urgency": "high" if notice.high_priority else "normal",
        }
        if notice.collapse_key and _TOPIC_RE.match(notice.collapse_key):
            headers["Topic"] = notice.collapse_key
        return subscription.endpoint, headers, body

    async def send(self, envelope: PushDeliveryEnvelope) -> None:
        endpoint, headers, body = self.build_request(envelope)
        try:
            resp = await self._http.post(endpoint, headers=headers, content=body)
        except httpx.HTTPError as exc:
            # Never include the exception text: it may embed the push subscription endpoint URL.
            raise PushRetryableError(f"web_push transport error: {type(exc).__name__}") from None
        self._classify(resp)

    def _classify(self, resp: httpx.Response) -> None:
        status = resp.status_code
        if 200 <= status < 300:
            return
        detail = f"web_push {status}"
        if status in (404, 410):
            raise PushTokenInvalidError(detail)
        if status in (401, 403):
            logger.error(
                "Web Push service rejected VAPID credentials (HTTP {}); check AA_CONTROL_WEB_PUSH_VAPID_*",
                status,
            )
            raise PushPermanentError(detail)
        if status == 429 or status >= 500:
            raise PushRetryableError(detail, retry_after_seconds=_retry_after(resp))
        raise PushPermanentError(detail)
