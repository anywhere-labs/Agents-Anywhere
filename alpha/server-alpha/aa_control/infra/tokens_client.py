from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Protocol
from urllib.parse import quote

import httpx

from aa_control.core.config import TokensAnywhereConfig

DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"


@dataclass(frozen=True)
class TokensRefreshResult:
    status: Literal["refreshed", "invalid_grant", "transient_error"]
    refresh_token: str | None = None
    access_token: str | None = None


@dataclass(frozen=True)
class TokensBalanceResult:
    status: Literal["ok", "unauthorized", "transient_error"]
    balance: str | None = None
    held: str | None = None
    available: str | None = None
    bonus: str | None = None


@dataclass(frozen=True)
class TokensDeviceStartResult:
    status: Literal["ok", "unauthorized_client", "invalid_request", "transient_error"]
    device_code: str | None = None
    user_code: str | None = None
    verification_uri: str | None = None
    verification_uri_complete: str | None = None
    expires_in: int = 600
    interval: int = 3
    error_description: str | None = None


@dataclass(frozen=True)
class TokensDevicePollResult:
    status: Literal[
        "pending",
        "slow_down",
        "approved",
        "denied",
        "expired",
        "unauthorized_client",
        "transient_error",
    ]
    access_token: str | None = None
    refresh_token: str | None = None
    expires_in: int | None = None
    error_description: str | None = None


@dataclass(frozen=True)
class TokensManagedKeyResult:
    status: Literal["ok", "unauthorized", "key_limit_reached", "transient_error"]
    secret: str | None = None
    error_description: str | None = None


class TokensAnywhereClientPort(Protocol):
    async def refresh_token(
        self,
        *,
        refresh_token: str,
        base_url: str | None = None,
        client_id: str | None = None,
    ) -> TokensRefreshResult: ...

    async def get_balance(
        self,
        *,
        access_token: str,
        base_url: str | None = None,
    ) -> TokensBalanceResult: ...

    async def revoke_token(
        self,
        *,
        token: str,
        base_url: str | None = None,
        client_id: str | None = None,
    ) -> bool: ...

    async def start_device_authorization(
        self,
        *,
        base_url: str | None = None,
        client_id: str | None = None,
    ) -> TokensDeviceStartResult: ...

    async def poll_device_token(
        self,
        *,
        device_code: str,
        base_url: str | None = None,
        client_id: str | None = None,
    ) -> TokensDevicePollResult: ...

    async def create_managed_key(
        self,
        *,
        access_token: str,
        app: str,
        base_url: str | None = None,
    ) -> TokensManagedKeyResult: ...

    async def close(self) -> None: ...


class HttpTokensAnywhereClient:
    """Async HTTP client for Tokens Anywhere OAuth device flow, refresh, balance & revocation."""

    def __init__(
        self,
        config: TokensAnywhereConfig,
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._cfg = config
        self._own_client = http_client is None
        self._http = http_client or httpx.AsyncClient(timeout=config.request_timeout_seconds)

    async def close(self) -> None:
        if self._own_client:
            await self._http.aclose()

    def _base_form(self, client_id: str | None = None) -> dict[str, str]:
        effective_client = (client_id or self._cfg.client_id).strip() or self._cfg.client_id
        form: dict[str, str] = {"client_id": effective_client}
        # Only attach client_secret for the configured confidential web client, never public device clients.
        if effective_client == self._cfg.client_id and self._cfg.client_secret:
            form["client_secret"] = self._cfg.client_secret
        return form

    async def refresh_token(
        self,
        *,
        refresh_token: str,
        base_url: str | None = None,
        client_id: str | None = None,
    ) -> TokensRefreshResult:
        target = (base_url or self._cfg.base_url).strip().rstrip("/")
        form = {
            **self._base_form(client_id=client_id),
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
        }
        try:
            resp = await self._http.post(
                f"{target}/api/v1/oauth/token",
                data=form,
                headers={"Accept": "application/json"},
            )
        except httpx.HTTPError:
            return TokensRefreshResult(status="transient_error")

        if resp.status_code == 200:
            try:
                data = resp.json()
            except ValueError:
                return TokensRefreshResult(status="transient_error")
            new_refresh = data.get("refresh_token") if isinstance(data, dict) else None
            new_access = data.get("access_token") if isinstance(data, dict) else None
            if isinstance(new_refresh, str) and new_refresh.strip():
                return TokensRefreshResult(
                    status="refreshed",
                    refresh_token=new_refresh.strip(),
                    access_token=new_access.strip() if isinstance(new_access, str) and new_access.strip() else None,
                )
            return TokensRefreshResult(status="transient_error")

        if resp.status_code == 400:
            # invalid_grant: the authorization grant is gone or expired.
            return TokensRefreshResult(status="invalid_grant")

        return TokensRefreshResult(status="transient_error")

    async def get_balance(
        self,
        *,
        access_token: str,
        base_url: str | None = None,
    ) -> TokensBalanceResult:
        """Query the signed-in Tokens Anywhere account balance using an OAuth Bearer access token."""
        target = (base_url or self._cfg.base_url).strip().rstrip("/")
        try:
            resp = await self._http.get(
                f"{target}/api/v1/balance",
                headers={
                    "Accept": "application/json",
                    "Authorization": f"Bearer {access_token}",
                },
            )
        except httpx.HTTPError:
            return TokensBalanceResult(status="transient_error")

        if resp.status_code == 200:
            try:
                data = resp.json()
            except ValueError:
                return TokensBalanceResult(status="transient_error")
            if not isinstance(data, dict):
                return TokensBalanceResult(status="transient_error")

            def _as_str(val: object) -> str | None:
                if isinstance(val, str) and val.strip():
                    return val.strip()
                if isinstance(val, (int, float)):
                    return str(val)
                return None

            return TokensBalanceResult(
                status="ok",
                balance=_as_str(data.get("balance")),
                held=_as_str(data.get("held")),
                available=_as_str(data.get("available")),
                bonus=_as_str(data.get("bonus")),
            )

        if resp.status_code in (401, 403):
            return TokensBalanceResult(status="unauthorized")

        return TokensBalanceResult(status="transient_error")

    async def revoke_token(
        self,
        *,
        token: str,
        base_url: str | None = None,
        client_id: str | None = None,
    ) -> bool:
        """Best-effort RFC 7009 revocation; withdrawing the grant deletes its managed Key on Tokens."""
        target = (base_url or self._cfg.base_url).strip().rstrip("/")
        form = {
            **self._base_form(client_id=client_id),
            "token": token,
        }
        try:
            resp = await self._http.post(
                f"{target}/api/v1/oauth/revoke",
                data=form,
                headers={"Accept": "application/json"},
            )
            return 200 <= resp.status_code < 300
        except httpx.HTTPError:
            return False

    async def start_device_authorization(
        self,
        *,
        base_url: str | None = None,
        client_id: str | None = None,
    ) -> TokensDeviceStartResult:
        """Start an RFC 8628 Device Authorization Grant (`POST /api/v1/oauth/device`)."""
        target = (base_url or self._cfg.base_url).strip().rstrip("/")
        effective_client = (client_id or self._cfg.device_client_id).strip() or self._cfg.device_client_id
        try:
            resp = await self._http.post(
                f"{target}/api/v1/oauth/device",
                data={"client_id": effective_client, "scope": "user"},
                headers={"Accept": "application/json"},
            )
        except httpx.HTTPError:
            return TokensDeviceStartResult(status="transient_error")

        try:
            data = resp.json()
        except ValueError:
            data = {}
        if not isinstance(data, dict):
            data = {}

        if resp.status_code == 200:
            device_code = data.get("device_code")
            user_code = data.get("user_code")
            verification_uri = data.get("verification_uri")
            if (
                isinstance(device_code, str)
                and device_code.strip()
                and isinstance(user_code, str)
                and user_code.strip()
                and isinstance(verification_uri, str)
                and verification_uri.strip()
            ):
                raw_complete = data.get("verification_uri_complete")
                complete_uri = (
                    raw_complete.strip()
                    if isinstance(raw_complete, str) and raw_complete.strip()
                    else f"{verification_uri.strip()}?user_code={quote(user_code.strip(), safe='')}"
                )
                raw_expires = data.get("expires_in")
                expires_in = int(raw_expires) if isinstance(raw_expires, (int, float)) and raw_expires > 0 else 600
                raw_interval = data.get("interval")
                interval = int(raw_interval) if isinstance(raw_interval, (int, float)) and raw_interval >= 1 else 3
                return TokensDeviceStartResult(
                    status="ok",
                    device_code=device_code.strip(),
                    user_code=user_code.strip(),
                    verification_uri=verification_uri.strip(),
                    verification_uri_complete=complete_uri,
                    expires_in=expires_in,
                    interval=interval,
                )
            return TokensDeviceStartResult(status="transient_error")

        err_code = data.get("error") if isinstance(data.get("error"), str) else ""
        err_desc = data.get("error_description") if isinstance(data.get("error_description"), str) else None
        if err_code in ("unauthorized_client", "invalid_client") or resp.status_code == 401:
            return TokensDeviceStartResult(status="unauthorized_client", error_description=err_desc)
        if err_code in ("invalid_request", "invalid_scope"):
            return TokensDeviceStartResult(status="invalid_request", error_description=err_desc)
        return TokensDeviceStartResult(status="transient_error", error_description=err_desc)

    async def poll_device_token(
        self,
        *,
        device_code: str,
        base_url: str | None = None,
        client_id: str | None = None,
    ) -> TokensDevicePollResult:
        """Perform one RFC 8628 device token poll (`POST /api/v1/oauth/token`)."""
        target = (base_url or self._cfg.base_url).strip().rstrip("/")
        effective_client = (client_id or self._cfg.device_client_id).strip() or self._cfg.device_client_id
        try:
            resp = await self._http.post(
                f"{target}/api/v1/oauth/token",
                data={
                    "grant_type": DEVICE_CODE_GRANT_TYPE,
                    "client_id": effective_client,
                    "device_code": device_code,
                },
                headers={"Accept": "application/json"},
            )
        except httpx.HTTPError:
            return TokensDevicePollResult(status="transient_error")

        try:
            data = resp.json()
        except ValueError:
            data = {}
        if not isinstance(data, dict):
            data = {}

        if resp.status_code == 200:
            access_token = data.get("access_token")
            refresh_token = data.get("refresh_token")
            expires_in = data.get("expires_in")
            if isinstance(access_token, str) and access_token.strip():
                return TokensDevicePollResult(
                    status="approved",
                    access_token=access_token.strip(),
                    refresh_token=refresh_token.strip()
                    if isinstance(refresh_token, str) and refresh_token.strip()
                    else None,
                    expires_in=int(expires_in) if isinstance(expires_in, (int, float)) and expires_in > 0 else 3600,
                )
            return TokensDevicePollResult(status="transient_error")

        err_code = data.get("error") if isinstance(data.get("error"), str) else ""
        err_desc = data.get("error_description") if isinstance(data.get("error_description"), str) else None
        if err_code == "authorization_pending":
            return TokensDevicePollResult(status="pending", error_description=err_desc)
        if err_code == "slow_down":
            return TokensDevicePollResult(status="slow_down", error_description=err_desc)
        if err_code == "access_denied":
            return TokensDevicePollResult(status="denied", error_description=err_desc)
        if err_code in ("expired_token", "invalid_grant"):
            return TokensDevicePollResult(status="expired", error_description=err_desc)
        if err_code in ("unauthorized_client", "invalid_client") or resp.status_code == 401:
            return TokensDevicePollResult(status="unauthorized_client", error_description=err_desc)
        return TokensDevicePollResult(status="transient_error", error_description=err_desc)

    async def create_managed_key(
        self,
        *,
        access_token: str,
        app: str,
        base_url: str | None = None,
    ) -> TokensManagedKeyResult:
        """Idempotently fetch/create the OAuth grant's managed API key (`POST /api/v1/keys/managed`)."""
        target = (base_url or self._cfg.base_url).strip().rstrip("/")
        try:
            resp = await self._http.post(
                f"{target}/api/v1/keys/managed",
                json={"app": app},
                headers={
                    "Accept": "application/json",
                    "Authorization": f"Bearer {access_token}",
                },
            )
        except httpx.HTTPError:
            return TokensManagedKeyResult(status="transient_error")

        try:
            data = resp.json()
        except ValueError:
            data = {}
        if not isinstance(data, dict):
            data = {}

        if resp.status_code in (200, 201):
            secret = data.get("secret")
            if isinstance(secret, str) and secret.strip():
                return TokensManagedKeyResult(status="ok", secret=secret.strip())
            return TokensManagedKeyResult(status="transient_error")

        desc = (
            data.get("message")
            if isinstance(data.get("message"), str)
            else data.get("error")
            if isinstance(data.get("error"), str)
            else None
        )
        if resp.status_code in (401, 403):
            return TokensManagedKeyResult(status="unauthorized", error_description=desc)
        if resp.status_code == 409:
            return TokensManagedKeyResult(status="key_limit_reached", error_description=desc)
        return TokensManagedKeyResult(status="transient_error", error_description=desc)
