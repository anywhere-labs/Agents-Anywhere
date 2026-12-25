from __future__ import annotations

import asyncio
import hashlib
import json
import os
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import fakeredis.aioredis
import httpx
import pytest
from meshcall import LocalRouter, MeshCallError, UnavailableError

from aa_control.app import create_app
from aa_control.core.config import ControlSettings, RouterEndpoint
from aa_control.core.models import RouterTokenEntry
from aa_control.core.utc import unix_ms_to_iso
from aa_control.infra.router_pool import MeshCallRouterPool
from aa_control.infra.router_token_cache import RouterTokenCache


def _hash_router_password(password: str, iterations: int = 600_000) -> str:
    salt = os.urandom(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)
    return f"pbkdf2-sha256${iterations}${salt.hex()}${key.hex()}"


def test_default_router_token_ttls_are_bounded() -> None:
    cfg = ControlSettings(
        database_url="sqlite+aiosqlite:///:memory:",
        redis_url="redis://localhost:6379/0",
        secret_key="test-secret-key-at-least-16-chars",
        allow_insecure_defaults=True,
    )
    assert cfg.client_router_token_ttl_seconds == 1800
    assert cfg.device_router_token_ttl_seconds == 1800


@pytest.mark.asyncio
async def test_router_token_cache_encrypts_at_rest_and_purges_by_principal() -> None:
    redis = fakeredis.aioredis.FakeRedis(decode_responses=False)
    try:
        cache = RouterTokenCache(redis, secret_key="cache-secret-key-at-least-16-chars")
        other_secret_cache = RouterTokenCache(redis, secret_key="different-secret-key-at-least-16-chars")
        entry = RouterTokenEntry(
            router_id="r1",
            router_url="wss://aa.test/mesh",
            token="mt_super_secret_raw_token_value",
            token_id="tok_abc123",
            expires_at=unix_ms_to_iso(int((time.time() + 1800) * 1000)),
        )
        await cache.put(
            kind="device",
            principal="device:dev-1",
            group_key="wss://aa.test/mesh",
            scopes_digest="scopes-hash-1",
            entry=entry,
            ttl_seconds=1800,
        )

        # Verify raw secret is never stored in plaintext in Redis.
        keys = await redis.keys("*")
        assert len(keys) == 2
        for k in keys:
            k_type = await redis.type(k)
            if k_type in (b"string", "string"):
                raw_val = await redis.get(k)
                assert b"mt_super_secret_raw_token_value" not in raw_val
                assert b"tok_abc123" not in raw_val

        # Round-trip read succeeds with matching secret.
        loaded = await cache.get(
            kind="device",
            principal="device:dev-1",
            group_key="wss://aa.test/mesh",
            scopes_digest="scopes-hash-1",
        )
        assert loaded is not None
        assert loaded.token == entry.token
        assert loaded.token_id == entry.token_id

        # Wrong secret fails closed (returns None instead of crashing or leaking).
        wrong = await other_secret_cache.get(
            kind="device",
            principal="device:dev-1",
            group_key="wss://aa.test/mesh",
            scopes_digest="scopes-hash-1",
        )
        assert wrong is None

        # Re-populate and verify pop_principal_tokens clears all entries and returns token_ids.
        await cache.put(
            kind="device",
            principal="device:dev-1",
            group_key="wss://aa.test/mesh",
            scopes_digest="scopes-hash-1",
            entry=entry,
            ttl_seconds=1800,
        )
        popped = await cache.pop_principal_tokens("device:dev-1")
        assert popped == ["tok_abc123"]
        assert (
            await cache.get(
                kind="device",
                principal="device:dev-1",
                group_key="wss://aa.test/mesh",
                scopes_digest="scopes-hash-1",
            )
            is None
        )
    finally:
        await redis.aclose()


@pytest.mark.asyncio
async def test_router_pool_reuses_renew_failover_singleflight_and_restart_fallback() -> None:
    redis = fakeredis.aioredis.FakeRedis(decode_responses=False)
    try:
        cache = RouterTokenCache(redis, secret_key="pool-secret-key-at-least-16-chars")
        eps = (
            RouterEndpoint(id="r1", url="ws://r1:8765", public_url="wss://aa.test/mesh", username="c", password="p"),
            RouterEndpoint(id="r2", url="ws://r2:8765", public_url="wss://aa.test/mesh", username="c", password="p"),
        )
        pool = MeshCallRouterPool(eps, token_cache=cache)

        state: dict[str, Any] = {
            "issue_calls": 0,
            "renew_calls": 0,
            "revoke_calls": [],
            "live_tokens": {},
            "r1_down": False,
        }

        class _FakeAuth:
            def __init__(self, rid: str) -> None:
                self._rid = rid

            async def issue_token(self, *, scopes: Any, ttl_seconds: int, principal: str) -> Any:
                if self._rid == "r1" and state["r1_down"]:
                    raise UnavailableError("r1 restarting")
                await asyncio.sleep(0.01)
                state["issue_calls"] += 1
                tid = f"tok_{state['issue_calls']}"
                tok = f"mt_secret_{state['issue_calls']}"
                exp_ms = int((time.time() + ttl_seconds) * 1000)
                state["live_tokens"][tid] = exp_ms
                return SimpleNamespace(token=tok, token_id=tid, expires_at_unix_ms=exp_ms)

            async def renew_token(self, token_id: str, *, ttl_seconds: int) -> Any:
                if self._rid == "r1" and state["r1_down"]:
                    raise UnavailableError("r1 restarting")
                state["renew_calls"] += 1
                if token_id not in state["live_tokens"]:
                    raise MeshCallError(
                        "invalid_argument",
                        "Token is unknown, expired or revoked",
                        details={"source": "router", "reason": "token_expired"},
                    )
                exp_ms = int((time.time() + ttl_seconds) * 1000)
                state["live_tokens"][token_id] = exp_ms
                return SimpleNamespace(token_id=token_id, expires_at_unix_ms=exp_ms)

            async def revoke_token(self, token_id: str) -> bool:
                if self._rid == "r1" and state["r1_down"]:
                    raise UnavailableError("r1 restarting")
                state["revoke_calls"].append((self._rid, token_id))
                return state["live_tokens"].pop(token_id, None) is not None

        pool._meshes = {
            "r1": SimpleNamespace(auth=_FakeAuth("r1")),  # type: ignore[dict-item]
            "r2": SimpleNamespace(auth=_FakeAuth("r2")),  # type: ignore[dict-item]
        }

        # 1. Concurrent cold requests coalesce into ONE issue_token call + renewals.
        batch = await asyncio.gather(
            *(pool.issue_device_tokens(device_id="dev-1", principal="device:dev-1", ttl_seconds=1800) for _ in range(5))
        )
        assert state["issue_calls"] == 1
        assert state["renew_calls"] == 4
        assert {entries[0].token_id for entries in batch} == {"tok_1"}
        assert {entries[0].token for entries in batch} == {"mt_secret_1"}

        # 2. Cluster failover during renew: r1 down -> seamlessly renews on r2 without issuing new token.
        state["r1_down"] = True
        renewed = await pool.issue_device_tokens(device_id="dev-1", principal="device:dev-1", ttl_seconds=1800)
        assert state["issue_calls"] == 1
        assert renewed[0].token_id == "tok_1"
        assert renewed[0].router_id == "r2"
        state["r1_down"] = False

        # 3. Simulated Router restart wipes live_tokens -> renew gets token_expired -> transparently issues tok_2.
        state["live_tokens"].clear()
        reissued = await pool.issue_device_tokens(device_id="dev-1", principal="device:dev-1", ttl_seconds=1800)
        assert state["issue_calls"] == 2
        assert reissued[0].token_id == "tok_2"
        assert reissued[0].token == "mt_secret_2"

        # 4. Revoking principal tokens purges cache and calls revoke_token on Router.
        revoked_count = await pool.revoke_principal_tokens("device:dev-1")
        assert revoked_count == 1
        assert "tok_2" not in state["live_tokens"]
        assert any(tid == "tok_2" for _rid, tid in state["revoke_calls"])
        assert len(pool._token_locks) == 0
    finally:
        await redis.aclose()


@pytest.mark.asyncio
async def test_real_meshcall_router_reuses_tokens_under_strict_max_tokens_cap(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    db_engine,
    redis_client,
) -> None:
    """Real meshcall-router E2E: with --max-tokens 2, repeated client & device requests never hit capacity."""
    router_password = "control-reuse-e2e-password"
    auth_doc = {
        "users": [
            {
                "username": "control",
                "password_hash": _hash_router_password(router_password),
                "roles": ["client", "server"],
                "register": ["*"],
                "call": ["*"],
            }
        ]
    }
    auth_file = tmp_path / "router-auth.json"
    auth_file.write_text(json.dumps(auth_doc), encoding="utf-8")

    # Enforce an ultra-tight cap of 2 tokens on the real Go meshcall-router binary.
    monkeypatch.setenv("MESHCALL_ROUTER_MAX_TOKENS", "2")

    async with LocalRouter(port=0, auth_file=auth_file) as local_router:
        router_url = local_router.url
        cfg = ControlSettings(
            database_url="sqlite+aiosqlite:///:memory:",
            redis_url="redis://localhost:6379/0",
            secret_key="e2e-reuse-secret-key-at-least-16-chars",
            public_origin="https://api.v3.example.test",
            web_origin="https://v3.example.test",
            password_iterations=1_000,
            routers=(
                RouterEndpoint(
                    id="local-cap2",
                    url=router_url,
                    public_url=router_url,
                    username="control",
                    password=router_password,
                ),
            ),
        )
        token_cache = RouterTokenCache(redis_client, secret_key=cfg.secret_key)
        pool = MeshCallRouterPool(cfg.routers, token_cache=token_cache)
        app = create_app(
            settings=cfg,
            engine=db_engine,
            redis_client=redis_client,
            router_pool=pool,
            start_push_worker=False,
            start_drive_cleanup_worker=False,
            start_oidc_sync_worker=False,
        )
        app.state.control_rpc.bind_loop(asyncio.get_running_loop())
        await pool.start(control_service=app.state.control_rpc)

        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="https://api.v3.example.test",
            ) as http:
                reg_user = (
                    await http.post(
                        "/auth/register",
                        json={"email": "reuse@example.test", "password": "password-1234", "display_name": "Reuse"},
                    )
                ).json()
                hdr = {"Authorization": f"Bearer {reg_user['access_token']}"}

                dev_reg = (
                    await http.post(
                        "/devices/register",
                        json={"name": "Reuse Workstation", "platform": "macos", "mode_hint": "normal"},
                        headers=hdr,
                    )
                ).json()
                dev_id = dev_reg["device"]["id"]
                dev_secret = dev_reg["device_secret"]

                # Issue 8 times each for the same device & client against a max-tokens=2 Router.
                dev_token_ids: set[str] = set()
                client_token_ids: set[str] = set()
                for _ in range(8):
                    d_resp = await http.post(
                        "/devices/router-token",
                        json={"device_id": dev_id, "device_secret": dev_secret},
                    )
                    assert d_resp.status_code == 200, d_resp.text
                    dev_token_ids.add(d_resp.json()["tokens"][0]["token_id"])

                    c_resp = await http.post(
                        "/auth/router-token",
                        json={"client_id": "web-reuse", "platform": "web"},
                        headers=hdr,
                    )
                    assert c_resp.status_code == 200, c_resp.text
                    client_token_ids.add(c_resp.json()["tokens"][0]["token_id"])

                assert len(dev_token_ids) == 1
                assert len(client_token_ids) == 1

                control_mesh = pool._meshes["local-cap2"]
                listed = await control_mesh.auth.list_tokens()
                assert len(listed) == 2

                # Simulate external token expiry/router wipe for the device token: next call re-issues cleanly.
                only_dev_tid = next(iter(dev_token_ids))
                assert await control_mesh.auth.revoke_token(only_dev_tid) is True
                reissued_resp = await http.post(
                    "/devices/router-token",
                    json={"device_id": dev_id, "device_secret": dev_secret},
                )
                assert reissued_resp.status_code == 200, reissued_resp.text
                new_dev_tid = reissued_resp.json()["tokens"][0]["token_id"]
                assert new_dev_tid != only_dev_tid
                assert len(await control_mesh.auth.list_tokens()) == 2

                # Deleting the device immediately revokes its Router token slot (2 -> 1).
                del_resp = await http.delete(f"/devices/{dev_id}", headers=hdr)
                assert del_resp.status_code == 200, del_resp.text
                remaining = await control_mesh.auth.list_tokens()
                assert len(remaining) == 1
                assert remaining[0].token_id == next(iter(client_token_ids))
        finally:
            await pool.stop()
