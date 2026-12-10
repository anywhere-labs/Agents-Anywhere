"""JPush (极光推送) REST API v3 sender for Android and iOS via HTTP Basic auth."""

from __future__ import annotations

import base64
from typing import Any

import httpx
from loguru import logger

from aa_control.core.config import JPushConfig
from aa_control.infra.push.base import (
    PushDeliveryEnvelope,
    PushPermanentError,
    PushRetryableError,
    PushTokenInvalidError,
)
from aa_control.infra.push.payload import build_jpush_payload, build_notice

# JPush REST API v3 business error codes:
# - 1011: cannot find user by this audience (uninstalled / invalid / expired registration_id)
# - 1000: internal server error; 2002/2003/2008: rate limit / quota throttle
# - 1004/1008/3001: invalid or disabled AppKey / MasterSecret credentials
TOKEN_INVALID_CODES = frozenset({1011})
RETRYABLE_CODES = frozenset({1000, 2002, 2003, 2008})
AUTH_ERROR_CODES = frozenset({1004, 1008, 3001})


def _jpush_error_code(resp: httpx.Response) -> int | None:
    try:
        data = resp.json()
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    err = data.get("error")
    if isinstance(err, dict):
        code = err.get("code")
        if isinstance(code, int):
            return code
    return None


def _retry_after(resp: httpx.Response) -> float | None:
    for header in ("retry-after", "x-rate-limit-reset"):
        raw = resp.headers.get(header)
        if raw is None:
            continue
        try:
            return max(0.0, float(raw))
        except ValueError:
            continue
    return None


class JPushSender:
    """Sends notifications to Android and iOS clients through JPush REST API v3."""

    def __init__(
        self,
        config: JPushConfig,
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._cfg = config
        raw_auth = f"{config.app_key}:{config.master_secret}".encode()
        self._auth_header = f"Basic {base64.b64encode(raw_auth).decode('ascii')}"
        self._own_client = http_client is None
        self._http = http_client or httpx.AsyncClient(timeout=config.request_timeout_seconds)

    async def close(self) -> None:
        if self._own_client:
            await self._http.aclose()

    def build_request(self, envelope: PushDeliveryEnvelope) -> tuple[str, dict[str, str], dict[str, Any]]:
        if envelope.platform not in ("android", "ios"):
            raise PushPermanentError(f"jpush unsupported platform {envelope.platform!r}")
        token = envelope.push_token.strip()
        if not token:
            raise PushTokenInvalidError("jpush empty registration_id")
        notice = build_notice(envelope)
        payload = build_jpush_payload(
            notice,
            platform=envelope.platform,
            registration_id=token,
            job_id=envelope.job_id,
            apns_production=self._cfg.apns_production,
            android_channel_high=self._cfg.android_channel_high,
            android_channel_default=self._cfg.android_channel_default,
            third_party_channel=self._cfg.third_party_channel,
            classification=self._cfg.classification,
        )
        headers = {
            "Authorization": self._auth_header,
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        return self._cfg.endpoint, headers, payload

    async def send(self, envelope: PushDeliveryEnvelope) -> None:
        url, headers, payload = self.build_request(envelope)
        try:
            resp = await self._http.post(url, headers=headers, json=payload)
        except httpx.HTTPError as exc:
            # Never log request body/headers or exception details that might leak credentials or token.
            raise PushRetryableError(f"jpush transport error: {type(exc).__name__}") from None
        self._classify(resp)

    def _classify(self, resp: httpx.Response) -> None:
        status = resp.status_code
        if 200 <= status < 300:
            return
        code = _jpush_error_code(resp)
        detail = f"jpush {status} code={code}" if code is not None else f"jpush {status}"
        if code in TOKEN_INVALID_CODES:
            raise PushTokenInvalidError(detail)
        if code in AUTH_ERROR_CODES or status == 401:
            logger.error(
                "JPush rejected API credentials ({}); check AA_CONTROL_JPUSH_APP_KEY / AA_CONTROL_JPUSH_MASTER_SECRET",
                detail,
            )
            raise PushPermanentError(detail)
        if status == 429 or status >= 500 or code in RETRYABLE_CODES:
            raise PushRetryableError(detail, retry_after_seconds=_retry_after(resp))
        raise PushPermanentError(detail)
