"""Tests for MeshCall v0.5.3 native ``intersect_scopes=True`` and filtered ``list_tunnels``."""

from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from meshcall import (
    LocalRouter,
    Mesh,
    MeshCallError,
    PermissionDeniedError,
    Router,
    UnavailableError,
    query,
    service,
)
from pydantic import BaseModel

from aa_control.core.config import RouterEndpoint
from aa_control.core.errors import DeviceOfflineError, UpstreamUnavailableError
from aa_control.infra.router_pool import (
    AAP_SESSIONS_SERVICE_NAME,
    DEVICE_SERVICE_NAME,
    TUNNEL_SCOPES,
    MeshCallRouterPool,
)


@pytest.mark.asyncio
async def test_open_tunnel_uses_native_intersect_scopes_without_registry_list() -> None:
    ep = RouterEndpoint(id="r1", url="ws://127.0.0.1:1", public_url="wss://r1.test", username="u", password="p")
    pool = MeshCallRouterPool((ep,))

    registry_calls = 0
    open_calls: list[dict[str, Any]] = []

    class _FakeMesh:
        def __init__(self) -> None:
            self.registry = SimpleNamespace(list=self._list_registry)
            self.tunnels = SimpleNamespace(open=self._open_tunnel, list=self._list_tunnels)

        async def _list_registry(self) -> list[Any]:
            nonlocal registry_calls
            registry_calls += 1
            raise AssertionError("registry.list() must not be called when Router supports intersect_scopes")

        def with_options(self, **_kwargs: Any) -> _FakeMesh:
            return self

        async def _open_tunnel(self, **kwargs: Any) -> Any:
            open_calls.append(kwargs)
            return SimpleNamespace(
                tunnel_id="tun_native_1",
                credential="mtun_native_1",
                expires_at_unix_ms=int((time.time() + 3600) * 1000),
            )

        async def _list_tunnels(self, **kwargs: Any) -> list[Any]:
            return []

    pool._meshes["r1"] = _FakeMesh()  # type: ignore[assignment]

    # 1. Owner tunnel requests all 7 TUNNEL_SCOPES directly with intersect_scopes=True.
    opened = await pool.open_tunnel(
        device_id="dev-1",
        principal="user:u1/client:c1",
        ttl_seconds=3600,
    )
    assert opened.tunnel_id == "tun_native_1"
    assert registry_calls == 0
    assert len(open_calls) == 1
    assert open_calls[0]["instance"] == "dev-1"
    assert open_calls[0]["intersect_scopes"] is True
    assert [s.service for s in open_calls[0]["scopes"]] == list(TUNNEL_SCOPES)
    assert all(s.methods == ["*"] for s in open_calls[0]["scopes"])

    # 2. Collaborator tunnel sends explicit method allowlist directly with intersect_scopes=True.
    opened_collab = await pool.open_tunnel(
        device_id="dev-1",
        principal="share:sh1/user:u2/client:c2",
        ttl_seconds=1800,
        service_methods={
            AAP_SESSIONS_SERVICE_NAME: ("get_sessions", "watch"),
            DEVICE_SERVICE_NAME: ("info",),
        },
    )
    assert opened_collab.tunnel_id == "tun_native_1"
    assert registry_calls == 0
    assert len(open_calls) == 2
    assert open_calls[1]["intersect_scopes"] is True
    assert [(s.service, list(s.methods)) for s in open_calls[1]["scopes"]] == [
        (AAP_SESSIONS_SERVICE_NAME, ["get_sessions", "watch"]),
        (DEVICE_SERVICE_NAME, ["info"]),
    ]


@pytest.mark.asyncio
async def test_open_tunnel_handles_no_matching_scopes_and_permission_denied_without_fallback() -> None:
    ep = RouterEndpoint(id="r1", url="ws://127.0.0.1:1", public_url="wss://r1.test", username="u", password="p")
    pool = MeshCallRouterPool((ep,))
    registry_calls = 0

    class _ErrorMesh:
        def __init__(self, exc: Exception) -> None:
            self._exc = exc
            self.registry = SimpleNamespace(list=self._list_registry)
            self.tunnels = SimpleNamespace(open=self._open_tunnel)

        async def _list_registry(self) -> list[Any]:
            nonlocal registry_calls
            registry_calls += 1
            return []

        def with_options(self, **_kwargs: Any) -> _ErrorMesh:
            return self

        async def _open_tunnel(self, **_kwargs: Any) -> Any:
            raise self._exc

    # Empty intersection on v0.5.3 Router -> DeviceOfflineError, zero registry.list() calls.
    pool._meshes["r1"] = _ErrorMesh(  # type: ignore[assignment]
        UnavailableError(
            "Instance dev-1 registers none of the requested tunnel scopes",
            details={"source": "router", "reason": "no_matching_scopes", "instance_id": "dev-1"},
        )
    )
    with pytest.raises(DeviceOfflineError, match="has no tunnelable services registered on any router"):
        await pool.open_tunnel(device_id="dev-1", principal="user:u1", ttl_seconds=60)
    assert registry_calls == 0

    # PermissionDeniedError must never fall back to registry.list() or masquerade as DeviceOfflineError.
    pool._meshes["r1"] = _ErrorMesh(  # type: ignore[assignment]
        PermissionDeniedError("requested tunnel scope exceeds issuer permissions")
    )
    with pytest.raises(UpstreamUnavailableError):
        await pool.open_tunnel(device_id="dev-1", principal="user:u1", ttl_seconds=60)
    assert registry_calls == 0


@pytest.mark.asyncio
async def test_open_tunnel_falls_back_to_registry_list_on_legacy_v052_router() -> None:
    ep = RouterEndpoint(id="r1", url="ws://127.0.0.1:1", public_url="wss://r1.test", username="u", password="p")
    pool = MeshCallRouterPool((ep,))

    registry_calls = 0
    open_calls: list[dict[str, Any]] = []

    class _LegacyV052Mesh:
        def __init__(self) -> None:
            self.registry = SimpleNamespace(list=self._list_registry)
            self.tunnels = SimpleNamespace(open=self._open_tunnel)

        async def _list_registry(self) -> list[Any]:
            nonlocal registry_calls
            registry_calls += 1
            return [
                SimpleNamespace(
                    name=DEVICE_SERVICE_NAME,
                    instances=[SimpleNamespace(id="dev-legacy")],
                    methods=[SimpleNamespace(name="info", instances=["dev-legacy"])],
                ),
            ]

        def with_options(self, **_kwargs: Any) -> _LegacyV052Mesh:
            return self

        async def _open_tunnel(self, **kwargs: Any) -> Any:
            open_calls.append(kwargs)
            if kwargs.get("intersect_scopes"):
                raise MeshCallError(
                    "invalid_argument",
                    "scopes require unique services the instance registers, each with methods",
                )
            return SimpleNamespace(
                tunnel_id="tun_legacy_ok",
                credential="mtun_legacy_ok",
                expires_at_unix_ms=int((time.time() + 3600) * 1000),
            )

    pool._meshes["r1"] = _LegacyV052Mesh()  # type: ignore[assignment]

    opened = await pool.open_tunnel(
        device_id="dev-legacy",
        principal="share:sh1/user:u2/client:c2",
        ttl_seconds=600,
        service_methods={
            AAP_SESSIONS_SERVICE_NAME: ("get_sessions",),
            DEVICE_SERVICE_NAME: ("info", "missing_method"),
        },
    )
    assert opened.tunnel_id == "tun_legacy_ok"
    assert registry_calls == 1
    assert len(open_calls) == 2
    assert open_calls[0].get("intersect_scopes") is True
    assert open_calls[1].get("intersect_scopes") is None
    assert [(s.service, list(s.methods)) for s in open_calls[1]["scopes"]] == [
        (DEVICE_SERVICE_NAME, ["info"]),
    ]


@pytest.mark.asyncio
async def test_list_tunnels_forwards_server_side_filters() -> None:
    ep = RouterEndpoint(id="r1", url="ws://127.0.0.1:1", public_url="wss://r1.test", username="u", password="p")
    pool = MeshCallRouterPool((ep,))
    received_kwargs: list[dict[str, Any]] = []

    class _FakeMesh:
        def __init__(self) -> None:
            self.tunnels = SimpleNamespace(list=self._list_tunnels)

        async def _list_tunnels(self, **kwargs: Any) -> list[Any]:
            received_kwargs.append(kwargs)
            return [
                SimpleNamespace(
                    tunnel_id="tun_1",
                    instance_id="dev-1",
                    principal="share:sh1/user:u2/client:c2",
                    connections=2,
                    online=True,
                )
            ]

    pool._meshes["r1"] = _FakeMesh()  # type: ignore[assignment]

    unfiltered = await pool.list_tunnels()
    assert len(unfiltered) == 1
    assert received_kwargs[-1] == {}

    filtered = await pool.list_tunnels(device_id="dev-1", principal="share:sh1/user:u2/client:c2")
    assert len(filtered) == 1
    assert received_kwargs[-1] == {"instance": "dev-1", "principal": "share:sh1/user:u2/client:c2"}


class _InfoOut(BaseModel):
    ok: bool


class _EmptyReq(BaseModel):
    pass


@service(DEVICE_SERVICE_NAME, targeted=True)
class _PartialDeviceService:
    """Partial Device service for intersect_scopes E2E."""

    @query
    async def info(self) -> _InfoOut:
        """Device info."""
        return _InfoOut(ok=True)

    @query
    async def secret_admin(self) -> _InfoOut:
        """Disallowed for collaborator."""
        return _InfoOut(ok=True)


@pytest.mark.asyncio
async def test_real_meshcall_v053_router_intersect_scopes_and_filtered_list_e2e(tmp_path: Path) -> None:
    """Real meshcall-router v0.5.3 E2E proving zero Registry/list RPCs on partial Connector."""
    control_pw = "control-secret-053"
    salt = os.urandom(16)
    pw_key = hashlib.pbkdf2_hmac("sha256", control_pw.encode("utf-8"), salt, 600_000, dklen=32)
    auth_file = tmp_path / "router-auth.json"
    auth_file.write_text(
        json.dumps(
            {
                "users": [
                    {
                        "username": "control",
                        "password_hash": f"pbkdf2-sha256$600000${salt.hex()}${pw_key.hex()}",
                        "roles": ["client", "server"],
                        "register": ["*"],
                        "call": ["*"],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    async with LocalRouter(port=0, auth_file=str(auth_file)) as router:
        ep = RouterEndpoint(
            id="local",
            url=router.url,
            public_url=router.url,
            username="control",
            password=control_pw,
        )
        pool = MeshCallRouterPool((ep,))
        await pool.start()
        try:
            # Guard: fail the test immediately if pool.open_tunnel ever touches mesh.registry.list()!
            control_mesh = pool._meshes["local"]
            orig_registry_list = control_mesh.registry.list
            registry_list_calls = 0

            async def _spy_registry_list() -> Any:
                nonlocal registry_list_calls
                registry_list_calls += 1
                return await orig_registry_list()

            control_mesh.registry.list = _spy_registry_list  # type: ignore[method-assign]

            # Register a partial Connector with ONLY aa.v3.Device (missing the other 6 TUNNEL_SCOPES).
            dev_id = "dev-partial-053"
            dev_tokens = await pool.issue_device_tokens(
                device_id=dev_id,
                principal=f"device:{dev_id}",
                ttl_seconds=3600,
            )
            device_mesh = Mesh(Router(router.url), token=dev_tokens[0].token)
            device_mesh.mount(
                _PartialDeviceService(),
                instance_id=dev_id,
                accept_tunnels=True,
                strict=True,
            )
            async with device_mesh.serve(access_log=False):
                # 1. Owner tunnel requests all 7 services -> Router intersects to [aa.v3.Device] in O(1).
                owner_tun = await pool.open_tunnel(
                    device_id=dev_id,
                    principal="user:owner/client:c1",
                    ttl_seconds=600,
                )
                assert registry_list_calls == 0

                # 2. Collaborator tunnel requests unregistered service + mixed valid/unregistered methods.
                collab_tun = await pool.open_tunnel(
                    device_id=dev_id,
                    principal="share:sh1/user:guest/client:c2",
                    ttl_seconds=600,
                    service_methods={
                        AAP_SESSIONS_SERVICE_NAME: ("get_sessions",),
                        DEVICE_SERVICE_NAME: ("info", "nonexistent_method"),
                    },
                )
                assert registry_list_calls == 0

                # 3. Collaborator can call `info` but is rejected on `secret_admin`.
                async with Mesh(Router(router.url), tunnel=collab_tun.credential) as guest_mesh:
                    res = await guest_mesh.call_unary(
                        DEVICE_SERVICE_NAME,
                        "info",
                        _EmptyReq(),
                        _InfoOut,
                        instance=dev_id,
                    )
                    assert res.ok is True
                    with pytest.raises(PermissionDeniedError):
                        await guest_mesh.call_unary(
                            DEVICE_SERVICE_NAME,
                            "secret_admin",
                            _EmptyReq(),
                            _InfoOut,
                            instance=dev_id,
                        )

                # 4. Empty scope intersection returns DeviceOfflineError with zero registry.list() calls.
                with pytest.raises(DeviceOfflineError, match="has no tunnelable services registered"):
                    await pool.open_tunnel(
                        device_id=dev_id,
                        principal="share:sh1/user:guest/client:c3",
                        ttl_seconds=600,
                        service_methods={AAP_SESSIONS_SERVICE_NAME: ("get_sessions",)},
                    )
                assert registry_list_calls == 0

                # 5. Filtered list_tunnels returns only matching device/principal tunnels.
                by_device = await pool.list_tunnels(device_id=dev_id)
                assert {t.tunnel_id for t in by_device} >= {owner_tun.tunnel_id, collab_tun.tunnel_id}
                assert all(t.instance_id == dev_id for t in by_device)

                by_principal = await pool.list_tunnels(
                    device_id=dev_id,
                    principal="share:sh1/user:guest/client:c2",
                )
                assert [t.tunnel_id for t in by_principal] == [collab_tun.tunnel_id]

                empty_other = await pool.list_tunnels(device_id="dev-nonexistent")
                assert empty_other == []
        finally:
            await pool.stop()
