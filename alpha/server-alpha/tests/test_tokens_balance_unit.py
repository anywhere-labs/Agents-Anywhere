from __future__ import annotations

import asyncio
from dataclasses import dataclass

import httpx

from aa_control.core.assistant import encrypt_tokens_secret, hash_tokens_key
from aa_control.core.config import ControlSettings, TokensAnywhereConfig
from aa_control.infra.tokens_client import (
    HttpTokensAnywhereClient,
    TokensBalanceResult,
    TokensDevicePollResult,
    TokensDeviceStartResult,
    TokensManagedKeyResult,
    TokensRefreshResult,
)
from aa_control.services.assistant_service import AssistantService


@dataclass
class _FakeTokensRow:
    user_id: str
    key_enc: str
    key_hash: str
    key_prefix: str
    refresh_enc: str | None
    refreshed_at: int
    created_at: str
    tokens_url: str | None
    client_id: str | None = None
    model_overrides_json: str | None = None


class _FakeRepo:
    def __init__(self, row: _FakeTokensRow | None) -> None:
        self.row = row

    async def get_assistant_tokens(self, user_id: str) -> _FakeTokensRow | None:
        if self.row and self.row.user_id == user_id:
            return self.row
        return None

    async def update_assistant_tokens_refresh(
        self,
        *,
        user_id: str,
        refresh_enc: str | None,
        refreshed_at: int | None = None,
    ) -> None:
        if self.row and self.row.user_id == user_id:
            self.row.refresh_enc = refresh_enc
            if refreshed_at is not None:
                self.row.refreshed_at = refreshed_at


class _FakeRedis:
    def __init__(self) -> None:
        self.cache: dict[str, str] = {}
        self.locks: set[str] = set()

    async def acquire_lock(self, name: str, *, ttl_seconds: int = 30) -> str | None:
        if name in self.locks:
            return None
        self.locks.add(name)
        return "tok"

    async def release_lock(self, name: str, token: str) -> None:
        self.locks.discard(name)

    async def get_tokens_access_cache(self, user_id: str) -> str | None:
        return self.cache.get(user_id)

    async def set_tokens_access_cache(
        self, user_id: str, encrypted_access_token: str, *, ttl_seconds: int = 3000
    ) -> None:
        self.cache[user_id] = encrypted_access_token

    async def delete_tokens_access_cache(self, user_id: str) -> None:
        self.cache.pop(user_id, None)


class _FakeTokensClient:
    def __init__(self) -> None:
        self.refresh_calls = 0
        self.balance_calls: list[str] = []
        self.reject_first_token: str | None = None

    async def refresh_token(
        self, *, refresh_token: str, base_url: str | None = None, client_id: str | None = None
    ) -> TokensRefreshResult:
        del refresh_token, base_url, client_id
        self.refresh_calls += 1
        return TokensRefreshResult(
            status="refreshed",
            refresh_token=f"ta_rt_v{self.refresh_calls}",
            access_token=f"ta_at_v{self.refresh_calls}",
        )

    async def get_balance(
        self, *, access_token: str, base_url: str | None = None
    ) -> TokensBalanceResult:
        del base_url
        self.balance_calls.append(access_token)
        if self.reject_first_token == access_token:
            self.reject_first_token = None
            return TokensBalanceResult(status="unauthorized")
        return TokensBalanceResult(
            status="ok",
            balance="42.100000",
            held="1.100000",
            available="41.000000",
            bonus="2.000000",
        )

    async def revoke_token(
        self, *, token: str, base_url: str | None = None, client_id: str | None = None
    ) -> bool:
        del token, base_url, client_id
        return True

    async def start_device_authorization(
        self, *, base_url: str | None = None, client_id: str | None = None
    ) -> TokensDeviceStartResult:
        del base_url, client_id
        return TokensDeviceStartResult(status="transient_error")

    async def poll_device_token(
        self, *, device_code: str, base_url: str | None = None, client_id: str | None = None
    ) -> TokensDevicePollResult:
        del device_code, base_url, client_id
        return TokensDevicePollResult(status="transient_error")

    async def create_managed_key(
        self, *, access_token: str, app: str, base_url: str | None = None
    ) -> TokensManagedKeyResult:
        del access_token, app, base_url
        return TokensManagedKeyResult(status="transient_error")

    async def close(self) -> None:
        return None


def test_http_tokens_client_get_balance_parses_response() -> None:
    async def run() -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            assert request.url == httpx.URL("https://tokens-anywhere.cn/api/v1/balance")
            assert request.headers["Authorization"] == "Bearer ta_at_demo"
            return httpx.Response(
                200,
                json={
                    "balance": "18.500000",
                    "held": "0.500000",
                    "available": "18.000000",
                    "bonus": "3.000000",
                },
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            client = HttpTokensAnywhereClient(
                TokensAnywhereConfig(base_url="https://tokens-anywhere.com"),
                http_client=http,
            )
            res = await client.get_balance(
                access_token="ta_at_demo",
                base_url="https://tokens-anywhere.cn/",
            )
            assert res.status == "ok"
            assert res.available == "18.000000"
            assert res.balance == "18.500000"
            assert res.held == "0.500000"
            assert res.bonus == "3.000000"

    asyncio.run(run())


def test_assistant_service_tokens_balance_caches_and_recovers_on_401() -> None:
    async def run() -> None:
        settings = ControlSettings(
            database_url="postgresql+asyncpg://localhost/test_unit",
            redis_url="redis://localhost:6379/15",
            secret_key="test-secret-key-for-tokens-balance-unit-tests",
        )
        secret = settings.secret_key
        row = _FakeTokensRow(
            user_id="user_1",
            key_enc=encrypt_tokens_secret(secret, "sk-test-1234567890"),
            key_hash=hash_tokens_key("sk-test-1234567890"),
            key_prefix="sk-test...",
            refresh_enc=encrypt_tokens_secret(secret, "ta_rt_initial"),
            refreshed_at=100,
            created_at="2026-12-15T00:00:00Z",
            tokens_url="https://tokens-anywhere.cn",
        )
        repo = _FakeRepo(row)
        redis = _FakeRedis()
        tokens = _FakeTokensClient()
        svc = AssistantService(
            settings=settings,
            repo=repo,  # type: ignore[arg-type]
            redis_store=redis,  # type: ignore[arg-type]
            tokens_client=tokens,
        )

        # First fetch refreshes once and caches access token in Redis.
        first = await svc.get_tokens_balance("user_1")
        assert first.connected is True
        assert first.available == "41.000000"
        assert first.billing_url == "https://tokens-anywhere.cn/console/settings/billing/"
        assert tokens.refresh_calls == 1
        assert tokens.balance_calls == ["ta_at_v1"]

        # Second fetch reuses cached access token without calling refresh again.
        second = await svc.get_tokens_balance("user_1")
        assert second.available == "41.000000"
        assert tokens.refresh_calls == 1
        assert tokens.balance_calls == ["ta_at_v1", "ta_at_v1"]

        # If cached access token is rejected (401), invalidate cache, refresh once, and retry.
        tokens.reject_first_token = "ta_at_v1"
        third = await svc.get_tokens_balance("user_1")
        assert third.available == "41.000000"
        assert tokens.refresh_calls == 2
        assert tokens.balance_calls[-2:] == ["ta_at_v1", "ta_at_v2"]

        # Disconnected user returns connected=False cleanly.
        not_conn = await svc.get_tokens_balance("user_other")
        assert not_conn.connected is False
        assert not_conn.reason == "not_connected"

    asyncio.run(run())
