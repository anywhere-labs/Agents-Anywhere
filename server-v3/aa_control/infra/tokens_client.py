from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Protocol

import httpx

from aa_control.core.config import TokensAnywhereConfig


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


class TokensAnywhereClientPort(Protocol):
    async def refresh_token(
        self,
        *,
        refresh_token: str,
        base_url: str | None = None,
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
    ) -> bool: ...

    async def close(self) -> None: ...


class HttpTokensAnywhereClient:
    """Async HTTP client for Tokens Anywhere OAuth refresh & revocation (RFC 7009)."""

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

    def _base_form(self) -> dict[str, str]:
        form: dict[str, str] = {"client_id": self._cfg.client_id}
        if self._cfg.client_secret:
            form["client_secret"] = self._cfg.client_secret
        return form

    async def refresh_token(
        self,
        *,
        refresh_token: str,
        base_url: str | None = None,
    ) -> TokensRefreshResult:
        target = (base_url or self._cfg.base_url).strip().rstrip("/")
        form = {
            **self._base_form(),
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
    ) -> bool:
        """Best-effort RFC 7009 revocation; withdrawing the grant deletes its managed Key on Tokens."""
        target = (base_url or self._cfg.base_url).strip().rstrip("/")
        form = {
            **self._base_form(),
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
