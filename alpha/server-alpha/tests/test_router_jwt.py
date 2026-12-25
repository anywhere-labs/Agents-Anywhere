from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import fakeredis.aioredis
import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from meshcall import LocalRouter, Mesh, MeshCallError, Router, RouterScope, UnauthenticatedError

from aa_control.app import create_app
from aa_control.core.config import ControlSettings, RouterEndpoint, RouterJwtConfig
from aa_control.core.models import RouterTokenEntry
from aa_control.core.utc import unix_ms_to_iso
from aa_control.infra.router_jwt import (
    RouterJwtSigner,
    generate_ed25519_keypair,
    load_ed25519_private_key,
)
from aa_control.infra.router_pool import MeshCallRouterPool
from aa_control.infra.router_token_cache import RouterTokenCache


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + pad)


def _hash_router_password(password: str, iterations: int = 600_000) -> str:
    salt = os.urandom(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)
    return f"pbkdf2-sha256${iterations}${salt.hex()}${key.hex()}"


def _find_jwt_capable_router_binary() -> Path | None:
    """Locate a local ``meshcall-router`` binary that supports ``jwt_issuers`` / ``new-jwt-key``."""
    candidates: list[Path] = []
    env_bin = os.environ.get("MESHCALL_ROUTER_JWT_BIN", "").strip()
    if env_bin:
        candidates.append(Path(env_bin))
    # Sibling meshcall source checkout (handles both root `server-v3` and `alpha/server-alpha` depths).
    here = Path(__file__).resolve()
    for ancestor in (here.parents[2], here.parents[3]):
        candidates.append(ancestor.parent / "meshcall" / "meshcall-router" / "bin" / "meshcall-router")
    # Installed meshcall package binary (will match automatically once upgraded to JWT-capable release).
    try:
        from meshcall.router_install import find_router_binary

        found = find_router_binary()
        if found:
            candidates.append(Path(found))
    except Exception:  # noqa: BLE001
        pass

    for candidate in candidates:
        if not candidate.is_file() or not os.access(candidate, os.X_OK):
            continue
        try:
            probe = subprocess.run(
                [str(candidate), "new-jwt-key"],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            output = (probe.stdout or "") + (probe.stderr or "")
            if probe.returncode == 0 and ("public_key" in output or "jwt_issuers" in output):
                return candidate
        except Exception:  # noqa: BLE001
            continue
    return None


def test_router_jwt_key_formats_and_signature_verification() -> None:
    seed_b64url, pub_b64url = generate_ed25519_keypair()
    seed_bytes = _b64url_decode(seed_b64url)
    pub_bytes = _b64url_decode(pub_b64url)
    assert len(seed_bytes) == 32
    assert len(pub_bytes) == 32

    # 1. Raw 32-byte base64url seed
    k1 = load_ed25519_private_key(seed_b64url)
    # 2. 64-byte Go ed25519.PrivateKey (seed || pub) in standard base64
    go_64_b64 = base64.b64encode(seed_bytes + pub_bytes).decode("ascii")
    k2 = load_ed25519_private_key(go_64_b64)
    # 3. Hex seed & PKCS#8 PEM (single-line escaped newlines as in .env)
    k3 = load_ed25519_private_key(seed_bytes.hex())
    pem = k1.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    k4 = load_ed25519_private_key(pem.replace("\n", "\\n"))

    for key in (k1, k2, k3, k4):
        assert (
            key.public_key().public_bytes(
                encoding=serialization.Encoding.Raw,
                format=serialization.PublicFormat.Raw,
            )
            == pub_bytes
        )

    # Mismatched 64-byte suffix must be rejected.
    bad_64 = base64.urlsafe_b64encode(seed_bytes + (b"\x00" * 32)).decode("ascii")
    with pytest.raises(ValueError, match="mismatched public key"):
        load_ed25519_private_key(bad_64)

    # Verify EdDSA JWT structure & cryptographic signature.
    signer = RouterJwtSigner(private_key=seed_b64url, issuer="aa-control", kid="k2026", audience="meshcall")
    assert signer.public_key_b64url() == pub_b64url

    scopes = [
        RouterScope(service="aa.v3.Control", methods=["presence", "notify_push"]),
        RouterScope(service="aa.v3.Device", register=True, instance_ids=["dev-99"]),
    ]
    signed = signer.sign_token(scopes=scopes, ttl_seconds=900, principal="device:dev-99", now_unix=1_760_000_000)
    parts = signed.token.split(".")
    assert len(parts) == 3
    header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
    claims = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
    sig = _b64url_decode(parts[2])

    assert header == {"alg": "EdDSA", "typ": "JWT", "kid": "k2026"}
    assert claims["iss"] == "aa-control"
    assert claims["sub"] == "device:dev-99"
    assert claims["aud"] == "meshcall"
    assert claims["jti"] == signed.token_id
    assert claims["iat"] == 1_760_000_000
    assert claims["exp"] == 1_760_000_900
    assert signed.expires_at_unix_ms == 1_760_000_900_000
    assert claims["scopes"] == [
        {"service": "aa.v3.Control", "methods": ["presence", "notify_push"]},
        {"service": "aa.v3.Device", "register": True, "instance_ids": ["dev-99"]},
    ]
    Ed25519PublicKey.from_public_bytes(pub_bytes).verify(sig, f"{parts[0]}.{parts[1]}".encode("ascii"))


@pytest.mark.asyncio
async def test_router_pool_offline_jwt_signing_and_revoke_principal() -> None:
    redis = fakeredis.aioredis.FakeRedis(decode_responses=False)
    try:
        seed_b64url, _pub = generate_ed25519_keypair()
        signer = RouterJwtSigner(private_key=seed_b64url, issuer="aa-control", kid="k1", audience="meshcall")
        cache = RouterTokenCache(redis, secret_key="jwt-pool-secret-at-least-16-chars")
        eps = (
            RouterEndpoint(id="r1", url="ws://r1:8765", public_url="wss://aa.test/mesh", username="c", password="p"),
            RouterEndpoint(id="r2", url="ws://r2:8765", public_url="wss://aa.test/mesh", username="c", password="p"),
        )
        pool = MeshCallRouterPool(eps, token_cache=cache, jwt_signer=signer, jwt_revoke_ttl_seconds=1800)

        rpc_calls: list[tuple[str, str, str, Any]] = []
        legacy_revoked: list[str] = []

        class _FakeMesh:
            def __init__(self, rid: str, *, fail_revoke: str | None = None) -> None:
                self._rid = rid
                self._fail_revoke = fail_revoke
                self.auth = SimpleNamespace(
                    issue_token=self._fail_issue,
                    renew_token=self._fail_issue,
                    revoke_token=self._revoke_legacy,
                )

            async def _fail_issue(self, *args: Any, **kwargs: Any) -> Any:
                raise AssertionError("offline JWT mode must never call Router issue_token/renew_token")

            async def _revoke_legacy(self, token_id: str) -> bool:
                legacy_revoked.append(token_id)
                return True

            async def call_unary(self, service: str, method: str, req: Any, resp_cls: Any, **kwargs: Any) -> Any:
                rpc_calls.append((self._rid, service, method, req.model_dump()))
                if self._fail_revoke == "method_not_found":
                    raise MeshCallError("method_not_found", "unknown method")
                return resp_cls(revoked=True, disconnected=1, expires_at_unix_ms=int((time.time() + 1800) * 1000))

        pool._meshes = {
            "r1": _FakeMesh("r1"),  # type: ignore[dict-item]
            "r2": _FakeMesh("r2"),  # type: ignore[dict-item]
        }

        # 1. Signing 10 device & client JWTs makes ZERO Router RPCs and ZERO Redis writes.
        for _ in range(10):
            dev_entries = await pool.issue_device_tokens(
                device_id="dev-1",
                principal="device:dev-1",
                ttl_seconds=900,
            )
            cli_entries = await pool.issue_client_tokens(
                principal="user:u1/client:c1",
                ttl_seconds=900,
            )
            assert len(dev_entries) == 1
            assert len(cli_entries) == 1
            assert dev_entries[0].token.count(".") == 2
            assert cli_entries[0].token.count(".") == 2

        assert rpc_calls == []
        assert await redis.keys("*") == []

        # 2. Seed a legacy cached mt_ token to ensure rolling-upgrade revocation cleans BOTH legacy + JWT.
        await cache.put(
            kind="device",
            principal="device:dev-1",
            group_key="wss://aa.test/mesh",
            scopes_digest="legacy-scopes",
            entry=RouterTokenEntry(
                router_id="r1",
                router_url="wss://aa.test/mesh",
                token="mt_legacy_1",
                token_id="tok_legacy_1",
                expires_at=unix_ms_to_iso(int((time.time() + 600) * 1000)),
            ),
            ttl_seconds=600,
        )

        revoked = await pool.revoke_principal_tokens("device:dev-1")
        assert revoked == 2
        assert legacy_revoked == ["tok_legacy_1"]
        assert len(rpc_calls) == 1
        assert rpc_calls[0][1] == "meshcall.router.v1.AuthService"
        assert rpc_calls[0][2] == "revoke_principal"
        assert rpc_calls[0][3] == {
            "principal": "device:dev-1",
            "ttl_seconds": 1800,
            "issuer": "aa-control",
        }

        # 3. Older router returning method_not_found degrades gracefully without raising.
        pool._meshes = {"r1": _FakeMesh("r1", fail_revoke="method_not_found")}  # type: ignore[dict-item]
        assert await pool.revoke_principal_tokens("device:dev-old") == 0
    finally:
        await redis.aclose()


@pytest.mark.asyncio
async def test_real_jwt_enabled_meshcall_router_e2e(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    db_engine,
    redis_client,
) -> None:
    """Real JWT-capable meshcall-router E2E: zero --max-tokens consumption + live revoke_principal kick."""
    router_bin = _find_jwt_capable_router_binary()
    if router_bin is None:
        pytest.skip("JWT-capable meshcall-router binary not installed in this environment")

    seed_b64url, pub_b64url = generate_ed25519_keypair()
    router_password = "control-jwt-e2e-password"
    auth_doc = {
        "users": [
            {
                "username": "control",
                "password_hash": _hash_router_password(router_password),
                "roles": ["client", "server"],
                "register": ["*"],
                "call": ["*"],
            }
        ],
        "jwt_issuers": [
            {
                "issuer": "aa-control",
                "audience": "meshcall",
                "max_ttl_seconds": 3600,
                "roles": ["client", "server"],
                "register": ["*"],
                "call": ["*"],
                "keys": [{"kid": "k1", "public_key": pub_b64url}],
            }
        ],
    }
    auth_file = tmp_path / "router-jwt-auth.json"
    auth_file.write_text(json.dumps(auth_doc), encoding="utf-8")

    # Even with --max-tokens 1, unlimited stateless JWTs succeed because they consume 0 slots!
    monkeypatch.setenv("MESHCALL_ROUTER_MAX_TOKENS", "1")

    async with LocalRouter(port=0, auth_file=auth_file, binary_path=router_bin) as local_router:
        router_url = local_router.url
        cfg = ControlSettings(
            database_url="sqlite+aiosqlite:///:memory:",
            redis_url="redis://localhost:6379/0",
            secret_key="e2e-jwt-secret-key-at-least-16-chars",
            public_origin="https://api.v3.example.test",
            web_origin="https://v3.example.test",
            password_iterations=1_000,
            routers=(
                RouterEndpoint(
                    id="local-jwt",
                    url=router_url,
                    public_url=router_url,
                    username="control",
                    password=router_password,
                ),
            ),
            router_jwt=RouterJwtConfig(
                private_key=seed_b64url,
                issuer="aa-control",
                kid="k1",
                audience="meshcall",
            ),
        )
        app = create_app(
            settings=cfg,
            engine=db_engine,
            redis_client=redis_client,
            start_push_worker=False,
            start_drive_cleanup_worker=False,
            start_oidc_sync_worker=False,
        )
        pool: MeshCallRouterPool = app.state.router_pool
        app.state.control_rpc.bind_loop(asyncio.get_running_loop())
        await pool.start(control_service=app.state.control_rpc)

        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="https://api.v3.example.test",
            ) as http:
                reg = (
                    await http.post(
                        "/auth/register",
                        json={"email": "jwt@example.test", "password": "password-1234", "display_name": "JWT"},
                    )
                ).json()
                hdr = {"Authorization": f"Bearer {reg['access_token']}"}

                dev = (
                    await http.post(
                        "/devices/register",
                        json={"name": "JWT Mac", "platform": "macos", "mode_hint": "normal"},
                        headers=hdr,
                    )
                ).json()
                dev_id = dev["device"]["id"]
                dev_secret = dev["device_secret"]

                # Sign 20 client & device JWTs under --max-tokens 1 -> 0 slots occupied on Router!
                dev_jwt = ""
                client_jwt = ""
                for idx in range(10):
                    d_res = await http.post(
                        "/devices/router-token",
                        json={"device_id": dev_id, "device_secret": dev_secret},
                    )
                    assert d_res.status_code == 200, d_res.text
                    dev_jwt = d_res.json()["tokens"][0]["token"]
                    assert dev_jwt.count(".") == 2

                    c_res = await http.post(
                        "/auth/router-token",
                        json={"client_id": f"web-{idx}", "platform": "web"},
                        headers=hdr,
                    )
                    assert c_res.status_code == 200, c_res.text
                    client_jwt = c_res.json()["tokens"][0]["token"]
                    assert client_jwt.count(".") == 2

                control_mesh = pool._meshes["local-jwt"]
                assert await control_mesh.auth.list_tokens() == []

                # Connect real Mesh clients authenticated purely with our Ed25519 JWTs.
                async with Mesh(Router(router_url), token=client_jwt) as client_mesh:
                    who_client = await client_mesh.auth.whoami()
                    assert who_client.username == "jwt:aa-control"
                    assert who_client.principal.startswith("user:")
                    assert "client" in who_client.roles

                    # Verify real RPC call against aa.v3.Control works via the stateless client JWT.
                    from aa_control.core.models import EmptyRequest, ListDevicesResponse

                    dev_list = await client_mesh.call_unary(
                        "aa.v3.Control",
                        "list_devices",
                        EmptyRequest(),
                        ListDevicesResponse,
                        timeout=5.0,
                    )
                    assert any(d.id == dev_id for d in dev_list.devices)

                async with Mesh(Router(router_url), token=dev_jwt) as dev_mesh:
                    who_dev = await dev_mesh.auth.whoami()
                    assert who_dev.username == "jwt:aa-control"
                    assert who_dev.principal == f"device:{dev_id}"
                    assert dev_id in who_dev.instance_ids

                    # Deleting the device calls AuthService/revoke_principal and kicks the live WS + blocks redial!
                    del_res = await http.delete(f"/devices/{dev_id}", headers=hdr)
                    assert del_res.status_code == 200, del_res.text

                    # Existing live connection must be terminated/rejected on next RPC.
                    with pytest.raises((UnauthenticatedError, MeshCallError)):
                        await asyncio.wait_for(dev_mesh.auth.whoami(), timeout=3.0)

                    # Fresh dial with the revoked JWT must also fail authentication.
                    with pytest.raises((UnauthenticatedError, MeshCallError)):
                        async with Mesh(Router(router_url), token=dev_jwt) as revoked_mesh:
                            await revoked_mesh.auth.whoami()
        finally:
            await pool.stop()
