from __future__ import annotations

import asyncio
import contextlib
from dataclasses import dataclass
from typing import Any, Protocol

from loguru import logger
from meshcall import (
    Mesh,
    Router,
    RouterCredentials,
    RouterScope,
    TunnelScope,
)
from pydantic import BaseModel

from aa_control.core.config import RouterEndpoint
from aa_control.core.errors import DeviceOfflineError, UpstreamUnavailableError
from aa_control.core.models import (
    DeviceAdminCloseTunnelSessionsRequest,
    DeviceAdminCloseTunnelSessionsResponse,
    DeviceAdminPingResponse,
    DeviceAdminRenameRequest,
    DeviceAdminRenameResponse,
    DeviceAdminUpdateInfo,
    EmptyRequest,
    PairingRevealRequest,
    PairingStartRequest,
    PairingStartResponse,
    PairingStatusRequest,
    PairingStatusResponse,
    RouterTokenEntry,
)
from aa_control.core.utc import unix_ms_to_iso

CONTROL_SERVICE_NAME = "aa.v3.Control"
DEVICE_ADMIN_SERVICE_NAME = "aa.v3.DeviceAdmin"
AAP_AGENTS_SERVICE_NAME = "aap.v1.Agents"
AAP_SESSIONS_SERVICE_NAME = "aap.v1.Sessions"
AGENTS_SERVICE_NAME = "aa.v3.Agents"
TERMINALS_SERVICE_NAME = "aa.v3.Terminals"
DEVICE_SERVICE_NAME = "aa.v3.Device"
LOGS_SERVICE_NAME = "aa.v3.Logs"
PREVIEWS_SERVICE_NAME = "aa.v3.Previews"

# Spec §3: All 7 business services unified across client tunnels and Connector registration tokens.
TUNNEL_SCOPES: tuple[str, ...] = (
    AAP_AGENTS_SERVICE_NAME,
    AAP_SESSIONS_SERVICE_NAME,
    AGENTS_SERVICE_NAME,
    TERMINALS_SERVICE_NAME,
    DEVICE_SERVICE_NAME,
    LOGS_SERVICE_NAME,
    PREVIEWS_SERVICE_NAME,
)


@dataclass(frozen=True)
class OpenedRouterTunnel:
    router_id: str
    router_url: str
    tunnel_id: str
    credential: str
    expires_at: str


class _DynamicPayload(BaseModel):
    model_config = {"extra": "allow"}


class RouterPoolPort(Protocol):
    """Port used by services to interact with the MeshCall Router network."""

    @property
    def router_ids(self) -> tuple[str, ...]: ...

    async def health(self) -> bool: ...

    async def issue_client_tokens(
        self,
        *,
        principal: str,
        ttl_seconds: int,
    ) -> list[RouterTokenEntry]: ...

    async def issue_device_tokens(
        self,
        *,
        device_id: str,
        principal: str,
        ttl_seconds: int,
    ) -> list[RouterTokenEntry]: ...

    async def open_tunnel(
        self,
        *,
        device_id: str,
        principal: str,
        ttl_seconds: int,
        e2e_key: str | None = None,
        preferred_router_ids: tuple[str, ...] = (),
    ) -> OpenedRouterTunnel: ...

    async def revoke_tunnel(self, tunnel_id: str) -> bool: ...

    async def call_device_admin(
        self,
        *,
        device_id: str,
        method: str,
        payload: dict[str, Any],
        timeout: float = 5.0,
    ) -> dict[str, Any]: ...

    async def call_device_rpc(
        self,
        *,
        device_id: str,
        service: str,
        method: str,
        payload: dict[str, Any],
        on_behalf_of: str,
        via: str,
        mcp_client: str | None = None,
        timeout: float = 5.0,
    ) -> dict[str, Any]: ...


class MeshCallRouterPool:
    """MeshCall v0.5.0 cluster-aware router client hosting ``aa.v3.Control``.

    Connects via a bootstrap URL (or comma-separated failover URLs); MeshCall v0.5
    automatically discovers healthy sibling cluster edges via ``meshcall.router.v1.Endpoints/list``.
    """

    def __init__(self, endpoints: tuple[RouterEndpoint, ...]) -> None:
        self._endpoints = endpoints
        self._meshes: dict[str, Mesh] = {}
        self._server_tasks: dict[str, asyncio.Task[None]] = {}
        self._serving_ready: dict[str, bool] = {}
        self._rr_index = 0

    @property
    def router_ids(self) -> tuple[str, ...]:
        return tuple(ep.id for ep in self._endpoints)

    async def start(self, control_service: Any | None = None) -> None:
        for ep in self._endpoints:
            creds = RouterCredentials.basic(ep.username, ep.password)
            router = Router(list(ep.bootstrap_urls) if len(ep.bootstrap_urls) > 1 else ep.url)
            mesh = Mesh(router, credentials=creds)
            await mesh.__aenter__()
            self._meshes[ep.id] = mesh
            if control_service is not None:
                self._serving_ready[ep.id] = False
                ready_event = asyncio.Event()
                task = asyncio.create_task(
                    self._serve_on_router(ep, creds, control_service, ready_event),
                    name=f"aa-control-serve-{ep.id}",
                )
                self._server_tasks[ep.id] = task
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(ready_event.wait(), timeout=5.0)
            logger.info("connected to meshcall router id={} bootstrap={}", ep.id, ep.bootstrap_urls)

    async def _serve_on_router(
        self,
        ep: RouterEndpoint,
        creds: RouterCredentials,
        control_service: Any,
        ready_event: asyncio.Event | None = None,
    ) -> None:
        backoff = 1.0
        while True:
            host_router = Router(list(ep.bootstrap_urls) if len(ep.bootstrap_urls) > 1 else ep.url)
            host_mesh = Mesh(host_router, credentials=creds)
            host_mesh.mount(control_service, strict=True)
            try:
                async with host_mesh.serve(access_log=False):
                    self._serving_ready[ep.id] = True
                    if ready_event is not None:
                        ready_event.set()
                    backoff = 1.0
                    logger.info("aa.v3.Control registered and serving on router={}", ep.id)
                    await asyncio.Future()
            except asyncio.CancelledError:
                self._serving_ready[ep.id] = False
                raise
            except Exception:  # noqa: BLE001
                self._serving_ready[ep.id] = False
                logger.exception(
                    "aa.v3.Control serving loop exited unexpectedly on router={}; restarting in {}s",
                    ep.id,
                    backoff,
                )
                await asyncio.sleep(backoff)
                backoff = min(15.0, backoff * 2)

    async def stop(self) -> None:
        for task in self._server_tasks.values():
            task.cancel()
        for task in self._server_tasks.values():
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._server_tasks.clear()
        self._serving_ready.clear()
        for mesh in self._meshes.values():
            with contextlib.suppress(Exception):
                await mesh.__aexit__(None, None, None)
        self._meshes.clear()

    async def health(self) -> bool:
        if not self._endpoints:
            return True
        if not self._meshes:
            return False
        for router_id, task in self._server_tasks.items():
            if task.done() or not self._serving_ready.get(router_id, False):
                return False
        for mesh in self._meshes.values():
            try:
                await asyncio.wait_for(mesh.auth.whoami(), timeout=2.0)
            except Exception:  # noqa: BLE001
                return False
        return True

    async def issue_client_tokens(
        self,
        *,
        principal: str,
        ttl_seconds: int,
    ) -> list[RouterTokenEntry]:
        if not self._endpoints:
            raise UpstreamUnavailableError("no MeshCall router configured")
        scopes = [RouterScope(service=CONTROL_SERVICE_NAME, methods=["*"])]
        entries: list[RouterTokenEntry] = []
        for ep in self._endpoints:
            mesh = self._meshes[ep.id]
            issued = await mesh.auth.issue_token(
                scopes=scopes,
                ttl_seconds=ttl_seconds,
                principal=principal,
            )
            entries.append(
                RouterTokenEntry(
                    router_id=ep.id,
                    router_url=ep.public_url,
                    token=issued.token,
                    token_id=issued.token_id,
                    expires_at=unix_ms_to_iso(issued.expires_at_unix_ms),
                )
            )
        return entries

    async def issue_device_tokens(
        self,
        *,
        device_id: str,
        principal: str,
        ttl_seconds: int,
    ) -> list[RouterTokenEntry]:
        if not self._endpoints:
            raise UpstreamUnavailableError("no MeshCall router configured")
        scopes = [
            *(
                RouterScope(service=svc, register=True, instance_ids=[device_id])
                for svc in TUNNEL_SCOPES
            ),
            RouterScope(service=DEVICE_ADMIN_SERVICE_NAME, register=True, instance_ids=[device_id]),
            RouterScope(service=CONTROL_SERVICE_NAME, methods=["presence", "notify_push"]),
        ]
        entries: list[RouterTokenEntry] = []
        for ep in self._endpoints:
            mesh = self._meshes[ep.id]
            issued = await mesh.auth.issue_token(
                scopes=scopes,
                ttl_seconds=ttl_seconds,
                principal=principal,
            )
            entries.append(
                RouterTokenEntry(
                    router_id=ep.id,
                    router_url=ep.public_url,
                    token=issued.token,
                    token_id=issued.token_id,
                    expires_at=unix_ms_to_iso(issued.expires_at_unix_ms),
                )
            )
        return entries

    def _pick_endpoint(self, preferred_router_ids: tuple[str, ...] = ()) -> RouterEndpoint:
        if not self._endpoints:
            raise UpstreamUnavailableError("no MeshCall router configured")
        candidates = [ep for ep in self._endpoints if ep.id in preferred_router_ids] if preferred_router_ids else []
        pool = candidates or list(self._endpoints)
        ep = pool[self._rr_index % len(pool)]
        self._rr_index += 1
        return ep

    async def open_tunnel(
        self,
        *,
        device_id: str,
        principal: str,
        ttl_seconds: int,
        e2e_key: str | None = None,
        preferred_router_ids: tuple[str, ...] = (),
    ) -> OpenedRouterTunnel:
        ep = self._pick_endpoint(preferred_router_ids)
        mesh = self._meshes[ep.id]
        # Intersect requested 7 business services with those currently registered by this instance
        # so headless/partial Connectors can still accept tunnels cleanly.
        registered_services = await mesh.registry.list()
        active_scopes = [
            TunnelScope(service=svc.name, methods=["*"])
            for svc in registered_services
            if svc.name in TUNNEL_SCOPES and any(inst.id == device_id for inst in svc.instances)
        ]
        if not active_scopes:
            raise DeviceOfflineError(f"device {device_id} has no tunnelable services registered on router {ep.id}")
        try:
            opened = await mesh.tunnels.open(
                instance=device_id,
                scopes=active_scopes,
                principal=principal,
                ttl_seconds=ttl_seconds,
                e2e_key=e2e_key,
            )
        except Exception as exc:  # noqa: BLE001
            msg = str(exc)
            if "instance_unknown" in msg or "unavailable" in msg.lower():
                raise DeviceOfflineError(f"device {device_id} is not connected to router {ep.id}") from exc
            raise UpstreamUnavailableError(f"failed to open tunnel on router {ep.id}: {msg}") from exc
        return OpenedRouterTunnel(
            router_id=ep.id,
            router_url=ep.public_url,
            tunnel_id=opened.tunnel_id,
            credential=opened.credential,
            expires_at=unix_ms_to_iso(opened.expires_at_unix_ms),
        )

    async def revoke_tunnel(self, tunnel_id: str) -> bool:
        revoked_any = False
        for mesh in self._meshes.values():
            try:
                if await mesh.tunnels.revoke(tunnel_id):
                    revoked_any = True
            except Exception:  # noqa: BLE001
                logger.warning("failed revoking tunnel={} on one router", tunnel_id)
        return revoked_any

    async def call_device_admin(
        self,
        *,
        device_id: str,
        method: str,
        payload: dict[str, Any],
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        ep = self._pick_endpoint()
        mesh = self._meshes[ep.id]
        req_model: BaseModel
        resp_cls: type[BaseModel]
        if method == "ping":
            req_model = EmptyRequest()
            resp_cls = DeviceAdminPingResponse
        elif method == "close_tunnel_sessions":
            req_model = DeviceAdminCloseTunnelSessionsRequest.model_validate(payload)
            resp_cls = DeviceAdminCloseTunnelSessionsResponse
        elif method == "check_update":
            req_model = EmptyRequest()
            resp_cls = DeviceAdminUpdateInfo
        elif method == "rename":
            req_model = DeviceAdminRenameRequest.model_validate(payload)
            resp_cls = DeviceAdminRenameResponse
        elif method == "pairing_start":
            req_model = PairingStartRequest.model_validate(payload)
            resp_cls = PairingStartResponse
        elif method == "pairing_reveal":
            req_model = PairingRevealRequest.model_validate(payload)
            resp_cls = PairingStatusResponse
        elif method == "pairing_status":
            req_model = PairingStatusRequest.model_validate(payload)
            resp_cls = PairingStatusResponse
        else:
            raise ValueError(f"unsupported DeviceAdmin method: {method}")
        resp = await mesh.call_unary(
            DEVICE_ADMIN_SERVICE_NAME,
            method,
            req_model,
            resp_cls,
            instance=device_id,
            timeout=timeout,
        )
        return resp.model_dump()

    async def call_device_rpc(
        self,
        *,
        device_id: str,
        service: str,
        method: str,
        payload: dict[str, Any],
        on_behalf_of: str,
        via: str,
        mcp_client: str | None = None,
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        ep = self._pick_endpoint()
        mesh = self._meshes[ep.id]
        meta = {
            "aa-on-behalf-of": on_behalf_of,
            "aa-via": via,
        }
        if via == "mcp":
            # connector-v3 DeviceGate checks `metadata["aa-caller"] === "mcp"` to enforce `allowMcp`.
            meta["aa-caller"] = "mcp"
        if mcp_client:
            meta["aa-mcp-client"] = mcp_client
        req = _DynamicPayload.model_validate(payload)
        resp = await mesh.call_unary(
            service,
            method,
            req,
            _DynamicPayload,
            instance=device_id,
            timeout=timeout,
            metadata=meta,
        )
        return resp.model_dump()
