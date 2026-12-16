"""MeshCall v0.5 cluster-aware Router edge pool managing both outbound control-plane RPC
clients (`_meshes`) and dedicated `aa.v3.Control` serving loops (`_servers`) with
exponential backoff (`1s..15s`).

Invariants:
- `host_mesh.mount(control_service, strict=True)` enforces strict contract validation at
  startup; `_serve_on_router` races `wait_refused()` and `wait_closed()` so router refusals
  tear down and reconnect immediately.
- Multi-router fallback retries ONLY on device-offline errors, never on application errors.

Gotchas:
- `stop()` must cancel serving tasks before closing client meshes to avoid spurious error
  logs or hanging shutdown; health checks validate `mesh.auth.whoami()` within 2s.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Protocol

from loguru import logger
from meshcall import (
    DeadlineExceededError,
    Mesh,
    MeshCallError,
    Router,
    RouterCredentials,
    RouterScope,
    TunnelScope,
    UnavailableError,
)
from pydantic import BaseModel

from aa_control.core.config import RouterEndpoint
from aa_control.core.errors import DeviceOfflineError, UpstreamUnavailableError
from aa_control.core.models import (
    DeviceAdminCloseTunnelSessionsRequest,
    DeviceAdminCloseTunnelSessionsResponse,
    DeviceAdminForceLogoutRequest,
    DeviceAdminForceLogoutResponse,
    DeviceAdminPairingStartRequest,
    DeviceAdminPingResponse,
    DeviceAdminRenameRequest,
    DeviceAdminRenameResponse,
    DeviceAdminRevokeCollaboratorClientsRequest,
    DeviceAdminRevokeCollaboratorClientsResponse,
    DeviceAdminSetColorRequest,
    DeviceAdminSetColorResponse,
    DeviceAdminUpdateInfo,
    EmptyRequest,
    PairingRevealRequest,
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


@dataclass(frozen=True)
class ActiveRouterTunnel:
    tunnel_id: str
    instance_id: str
    principal: str
    connections: int
    online: bool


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
        service_methods: Mapping[str, tuple[str, ...]] | None = None,
    ) -> OpenedRouterTunnel: ...

    async def revoke_tunnel(self, tunnel_id: str) -> bool: ...

    async def list_tunnels(self) -> list[ActiveRouterTunnel]: ...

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


_DEFAULT_ROUTER_RPC_TIMEOUT_SECONDS = 10.0
_REGISTRY_LIST_TIMEOUT_SECONDS = 8.0
_OPEN_TUNNEL_TIMEOUT_SECONDS = 12.0
_REVOKE_TUNNEL_TIMEOUT_SECONDS = 5.0
_LIST_TUNNELS_TIMEOUT_SECONDS = 3.0
_SERVE_DRAIN_TIMEOUT_SECONDS = 5.0
_OFFLINE_REASONS = frozenset({"instance_unknown", "instance_offline", "instance_draining", "instance_lost"})


def _is_device_offline_rpc_error(exc: BaseException) -> bool:
    if isinstance(exc, MeshCallError):
        details = exc.details if isinstance(exc.details, dict) else {}
        reason = details.get("reason")
        if isinstance(reason, str) and reason in _OFFLINE_REASONS:
            return True
        if isinstance(exc, UnavailableError):
            msg = str(exc).lower()
            if "not registered" in msg or "instance_unknown" in msg or "instance disconnected" in msg:
                return True
    return False


def _is_device_timeout_rpc_error(exc: BaseException) -> bool:
    if isinstance(exc, (TimeoutError, DeadlineExceededError)):
        return True
    if isinstance(exc, MeshCallError) and exc.code == "deadline_exceeded":
        return True
    return False


class MeshCallRouterPool:
    """MeshCall v0.5.0 cluster-aware router client hosting ``aa.v3.Control``.

    Connects via a bootstrap URL (or comma-separated failover URLs); MeshCall v0.5
    automatically discovers healthy sibling cluster edges via ``meshcall.router.v1.Endpoints/list``.
    """

    def __init__(self, endpoints: tuple[RouterEndpoint, ...]) -> None:
        self._endpoints = endpoints
        self._meshes: dict[str, Mesh] = {}
        self._server_tasks: dict[str, asyncio.Task[None]] = {}
        self._servers: dict[str, Any] = {}
        self._serving_ready: dict[str, bool] = {}
        self._rr_index = 0

    @property
    def router_ids(self) -> tuple[str, ...]:
        return tuple(ep.id for ep in self._endpoints)

    async def start(self, control_service: Any | None = None) -> None:
        for ep in self._endpoints:
            creds = RouterCredentials.basic(ep.username, ep.password)
            router = Router(list(ep.bootstrap_urls) if len(ep.bootstrap_urls) > 1 else ep.url)
            mesh = Mesh(router, credentials=creds, timeout=_DEFAULT_ROUTER_RPC_TIMEOUT_SECONDS)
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
            host_mesh = Mesh(host_router, credentials=creds, timeout=_DEFAULT_ROUTER_RPC_TIMEOUT_SECONDS)
            host_mesh.mount(control_service, strict=True)
            try:
                async with host_mesh.serve(
                    access_log=False,
                    drain_timeout=_SERVE_DRAIN_TIMEOUT_SECONDS,
                ) as srv:
                    self._servers[ep.id] = srv
                    self._serving_ready[ep.id] = True
                    if ready_event is not None:
                        ready_event.set()
                    backoff = 1.0
                    logger.info("aa.v3.Control registered and serving on router={}", ep.id)
                    refused_task = asyncio.create_task(srv.wait_refused())
                    closed_task = asyncio.create_task(srv.wait_closed())
                    try:
                        done, _pending = await asyncio.wait(
                            {refused_task, closed_task},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                    finally:
                        for t in (refused_task, closed_task):
                            if not t.done():
                                t.cancel()
                        await asyncio.gather(refused_task, closed_task, return_exceptions=True)
                    self._serving_ready[ep.id] = False
                    self._servers.pop(ep.id, None)
                    refusal = refused_task.result() if (refused_task in done and not refused_task.cancelled()) else None
                    logger.warning(
                        "aa.v3.Control server link ended on router={} refusal={}; restarting in {}s",
                        ep.id,
                        refusal,
                        backoff,
                    )
            except asyncio.CancelledError:
                self._serving_ready[ep.id] = False
                self._servers.pop(ep.id, None)
                raise
            except Exception:  # noqa: BLE001
                self._serving_ready[ep.id] = False
                self._servers.pop(ep.id, None)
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
        self._servers.clear()
        self._serving_ready.clear()
        for mesh in self._meshes.values():
            with contextlib.suppress(Exception):
                await mesh.__aexit__(None, None, None)
        self._meshes.clear()

    async def _is_endpoint_healthy(self, router_id: str) -> bool:
        mesh = self._meshes.get(router_id)
        if mesh is None:
            return False
        task = self._server_tasks.get(router_id)
        if task is not None:
            if task.done() or not self._serving_ready.get(router_id, False):
                return False
            srv = self._servers.get(router_id)
            driver = getattr(getattr(srv, "server", None), "_driver", None)
            if driver is not None and hasattr(driver, "connected") and not driver.connected:
                return False
        try:
            await asyncio.wait_for(mesh.auth.whoami(), timeout=2.0)
            return True
        except Exception:  # noqa: BLE001
            return False

    async def health(self) -> bool:
        if not self._endpoints:
            return True
        if not self._meshes:
            return False
        # In a multi-router cluster (e.g., 3-node HA), tolerate individual router restarts
        # as long as at least one endpoint is serving and responsive.
        checks = await asyncio.gather(
            *(self._is_endpoint_healthy(ep.id) for ep in self._endpoints),
            return_exceptions=False,
        )
        return any(checks)

    def _endpoint_cluster_groups(self) -> list[list[RouterEndpoint]]:
        """Group endpoints that share the same MeshCall cluster (same ``cluster_id`` or ``public_url``).

        Issuing one token per cluster group avoids writing N duplicate tokens into the same etcd
        cluster while failing over across sibling endpoints within the group if one node is restarting.
        """
        groups: dict[str, list[RouterEndpoint]] = {}
        order: list[str] = []
        for ep in self._endpoints:
            key = ep.cluster_id or ep.public_url
            if key not in groups:
                groups[key] = []
                order.append(key)
            groups[key].append(ep)
        return [groups[k] for k in order]

    async def issue_client_tokens(
        self,
        *,
        principal: str,
        ttl_seconds: int,
    ) -> list[RouterTokenEntry]:
        if not self._endpoints:
            raise UpstreamUnavailableError("no MeshCall router configured")
        scopes = [RouterScope(service=CONTROL_SERVICE_NAME, methods=["*"])]

        async def _issue_group(group: list[RouterEndpoint]) -> RouterTokenEntry:
            start = self._rr_index % len(group)
            self._rr_index += 1
            ordered = group[start:] + group[:start]
            last_exc: Exception | None = None
            for ep in ordered:
                mesh = self._meshes.get(ep.id)
                if mesh is None:
                    continue
                try:
                    issued = await asyncio.wait_for(
                        mesh.auth.issue_token(
                            scopes=scopes,
                            ttl_seconds=ttl_seconds,
                            principal=principal,
                        ),
                        timeout=_DEFAULT_ROUTER_RPC_TIMEOUT_SECONDS,
                    )
                    return RouterTokenEntry(
                        router_id=ep.id,
                        router_url=ep.public_url,
                        token=issued.token,
                        token_id=issued.token_id,
                        expires_at=unix_ms_to_iso(issued.expires_at_unix_ms),
                    )
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    logger.warning("failed to issue client router token on {}: {}", ep.id, exc)
                    last_exc = exc
            assert last_exc is not None
            raise last_exc

        groups = self._endpoint_cluster_groups()
        results = await asyncio.gather(
            *(_issue_group(group) for group in groups),
            return_exceptions=True,
        )
        entries: list[RouterTokenEntry] = []
        errors: list[str] = []
        for group, res in zip(groups, results, strict=True):
            if isinstance(res, BaseException):
                if isinstance(res, asyncio.CancelledError):
                    raise res
                errors.append(f"{group[0].id}: {res}")
            else:
                entries.append(res)
        if not entries:
            raise UpstreamUnavailableError(
                f"failed to issue client router token on all routers ({'; '.join(errors)})"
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

        async def _issue_group(group: list[RouterEndpoint]) -> RouterTokenEntry:
            start = self._rr_index % len(group)
            self._rr_index += 1
            ordered = group[start:] + group[:start]
            last_exc: Exception | None = None
            for ep in ordered:
                mesh = self._meshes.get(ep.id)
                if mesh is None:
                    continue
                try:
                    issued = await asyncio.wait_for(
                        mesh.auth.issue_token(
                            scopes=scopes,
                            ttl_seconds=ttl_seconds,
                            principal=principal,
                        ),
                        timeout=_DEFAULT_ROUTER_RPC_TIMEOUT_SECONDS,
                    )
                    return RouterTokenEntry(
                        router_id=ep.id,
                        router_url=ep.public_url,
                        token=issued.token,
                        token_id=issued.token_id,
                        expires_at=unix_ms_to_iso(issued.expires_at_unix_ms),
                    )
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    logger.warning("failed to issue device router token on {}: {}", ep.id, exc)
                    last_exc = exc
            assert last_exc is not None
            raise last_exc

        groups = self._endpoint_cluster_groups()
        results = await asyncio.gather(
            *(_issue_group(group) for group in groups),
            return_exceptions=True,
        )
        entries: list[RouterTokenEntry] = []
        errors: list[str] = []
        for group, res in zip(groups, results, strict=True):
            if isinstance(res, BaseException):
                if isinstance(res, asyncio.CancelledError):
                    raise res
                errors.append(f"{group[0].id}: {res}")
            else:
                entries.append(res)
        if not entries:
            raise UpstreamUnavailableError(
                f"failed to issue device router token on all routers ({'; '.join(errors)})"
            )
        return entries

    def _ordered_endpoints(self, preferred_router_ids: tuple[str, ...] = ()) -> list[RouterEndpoint]:
        if not self._endpoints:
            raise UpstreamUnavailableError("no MeshCall router configured")
        if preferred_router_ids:
            preferred = [ep for ep in self._endpoints if ep.id in preferred_router_ids]
            others = [ep for ep in self._endpoints if ep.id not in preferred_router_ids]
        else:
            preferred = list(self._endpoints)
            others = []
        if not preferred:
            preferred = list(self._endpoints)
            others = []
        start = self._rr_index % len(preferred)
        self._rr_index += 1
        rotated = preferred[start:] + preferred[:start]
        return rotated + others

    async def open_tunnel(
        self,
        *,
        device_id: str,
        principal: str,
        ttl_seconds: int,
        e2e_key: str | None = None,
        preferred_router_ids: tuple[str, ...] = (),
        service_methods: Mapping[str, tuple[str, ...]] | None = None,
    ) -> OpenedRouterTunnel:
        candidates = self._ordered_endpoints(preferred_router_ids)
        last_router_error: Exception | None = None
        last_router_id: str | None = None
        last_offline_error: Exception | None = None
        last_offline_msg: str | None = None
        checked_any_registry = False
        for ep in candidates:
            mesh = self._meshes.get(ep.id)
            if mesh is None:
                continue
            # Intersect requested 7 business services (or collaborator method allowlist) with those
            # currently registered by this instance so headless/partial Connectors accept tunnels cleanly.
            try:
                registered_services = await asyncio.wait_for(
                    mesh.registry.list(),
                    timeout=_REGISTRY_LIST_TIMEOUT_SECONDS,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("failed to query router {} registry for device={}: {}", ep.id, device_id, exc)
                last_router_error = exc
                last_router_id = ep.id
                continue
            checked_any_registry = True
            if service_methods is not None:
                active_scopes = []
                for svc in registered_services:
                    allowed = service_methods.get(svc.name)
                    if not allowed or not any(inst.id == device_id for inst in svc.instances):
                        continue
                    if "*" in allowed:
                        active_scopes.append(TunnelScope(service=svc.name, methods=["*"]))
                        continue
                    served = {
                        m.name
                        for m in svc.methods
                        if (not m.instances) or (device_id in m.instances)
                    }
                    matched = [m for m in allowed if m in served] if svc.methods else list(allowed)
                    if matched:
                        active_scopes.append(TunnelScope(service=svc.name, methods=matched))
            else:
                active_scopes = [
                    TunnelScope(service=svc.name, methods=["*"])
                    for svc in registered_services
                    if svc.name in TUNNEL_SCOPES and any(inst.id == device_id for inst in svc.instances)
                ]
            if not active_scopes:
                continue
            try:
                opened = await asyncio.wait_for(
                    mesh.with_options(timeout=_OPEN_TUNNEL_TIMEOUT_SECONDS).tunnels.open(
                        instance=device_id,
                        scopes=active_scopes,
                        principal=principal,
                        ttl_seconds=ttl_seconds,
                        e2e_key=e2e_key,
                    ),
                    timeout=_OPEN_TUNNEL_TIMEOUT_SECONDS + 1.0,
                )
            except Exception as exc:  # noqa: BLE001
                if _is_device_offline_rpc_error(exc):
                    logger.warning("device {} offline on router {}, trying remaining candidates", device_id, ep.id)
                    last_offline_error = exc
                    last_offline_msg = f"device {device_id} is not connected to router {ep.id}"
                    continue
                if _is_device_timeout_rpc_error(exc):
                    logger.warning("open_tunnel timed out on router {} for device={}, trying remaining candidates", ep.id, device_id)
                    last_offline_error = exc
                    last_offline_msg = f"device {device_id} did not respond in time when opening tunnel on router {ep.id}"
                    continue
                logger.warning("failed to open tunnel on router {} for device={}: {}", ep.id, device_id, exc)
                last_router_error = exc
                last_router_id = ep.id
                continue
            return OpenedRouterTunnel(
                router_id=ep.id,
                router_url=ep.public_url,
                tunnel_id=opened.tunnel_id,
                credential=opened.credential,
                expires_at=unix_ms_to_iso(opened.expires_at_unix_ms),
            )
        if not checked_any_registry and last_router_error is not None:
            raise UpstreamUnavailableError(
                f"failed to open tunnel on router {last_router_id}: {last_router_error}"
            ) from last_router_error
        if last_offline_error is not None and last_offline_msg is not None:
            raise DeviceOfflineError(last_offline_msg) from last_offline_error
        if last_router_error is not None:
            raise UpstreamUnavailableError(
                f"failed to open tunnel on router {last_router_id}: {last_router_error}"
            ) from last_router_error
        raise DeviceOfflineError(f"device {device_id} has no tunnelable services registered on any router")

    async def revoke_tunnel(self, tunnel_id: str) -> bool:
        async def _revoke_one(router_id: str, mesh: Mesh) -> bool:
            try:
                return bool(
                    await asyncio.wait_for(
                        mesh.tunnels.revoke(tunnel_id),
                        timeout=_REVOKE_TUNNEL_TIMEOUT_SECONDS,
                    )
                )
            except Exception:  # noqa: BLE001
                logger.warning("failed revoking tunnel={} on router={}", tunnel_id, router_id)
                return False

        results = await asyncio.gather(
            *(_revoke_one(router_id, mesh) for router_id, mesh in self._meshes.items()),
            return_exceptions=False,
        )
        return any(results)

    async def list_tunnels(self) -> list[ActiveRouterTunnel]:
        """List currently open tunnels across router clusters (best-effort; degrades gracefully on timeout)."""
        groups = self._endpoint_cluster_groups()
        if not groups:
            return []

        async def _list_group(group: list[RouterEndpoint]) -> list[ActiveRouterTunnel]:
            for ep in group:
                mesh = self._meshes.get(ep.id)
                if mesh is None:
                    continue
                try:
                    tunnels = await asyncio.wait_for(
                        mesh.tunnels.list(),
                        timeout=_LIST_TUNNELS_TIMEOUT_SECONDS,
                    )
                    return [
                        ActiveRouterTunnel(
                            tunnel_id=t.tunnel_id,
                            instance_id=t.instance_id,
                            principal=t.principal,
                            connections=max(0, int(getattr(t, "connections", 0) or 0)),
                            online=bool(getattr(t, "online", True)),
                        )
                        for t in tunnels
                    ]
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    logger.debug("list_tunnels failed on router={}: {}", ep.id, exc)
                    continue
            return []

        per_group = await asyncio.gather(*(_list_group(g) for g in groups), return_exceptions=False)
        deduped: dict[str, ActiveRouterTunnel] = {}
        for batch in per_group:
            for item in batch:
                existing = deduped.get(item.tunnel_id)
                if existing is None or item.connections > existing.connections:
                    deduped[item.tunnel_id] = item
        return list(deduped.values())

    async def call_device_admin(
        self,
        *,
        device_id: str,
        method: str,
        payload: dict[str, Any],
        timeout: float = 5.0,
    ) -> dict[str, Any]:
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
        elif method == "set_color":
            req_model = DeviceAdminSetColorRequest.model_validate(payload)
            resp_cls = DeviceAdminSetColorResponse
        elif method == "force_logout":
            req_model = DeviceAdminForceLogoutRequest.model_validate(payload)
            resp_cls = DeviceAdminForceLogoutResponse
        elif method == "revoke_collaborator_clients":
            req_model = DeviceAdminRevokeCollaboratorClientsRequest.model_validate(payload)
            resp_cls = DeviceAdminRevokeCollaboratorClientsResponse
        elif method == "pairing_start":
            req_model = DeviceAdminPairingStartRequest.model_validate(payload)
            resp_cls = PairingStartResponse
        elif method == "pairing_reveal":
            req_model = PairingRevealRequest.model_validate(payload)
            resp_cls = PairingStatusResponse
        elif method == "pairing_status":
            req_model = PairingStatusRequest.model_validate(payload)
            resp_cls = PairingStatusResponse
        else:
            raise ValueError(f"unsupported DeviceAdmin method: {method}")

        candidates = self._ordered_endpoints()
        last_router_error: Exception | None = None
        last_router_id: str | None = None
        last_offline_error: Exception | None = None
        last_offline_msg: str | None = None
        for ep in candidates:
            mesh = self._meshes.get(ep.id)
            if mesh is None:
                continue
            try:
                resp = await asyncio.wait_for(
                    mesh.call_unary(
                        DEVICE_ADMIN_SERVICE_NAME,
                        method,
                        req_model,
                        resp_cls,
                        instance=device_id,
                        timeout=timeout,
                    ),
                    timeout=timeout + 1.0,
                )
                return resp.model_dump()
            except Exception as exc:  # noqa: BLE001
                if _is_device_offline_rpc_error(exc):
                    last_offline_error = exc
                    last_offline_msg = f"device {device_id} is not connected to router {ep.id}"
                    continue
                if _is_device_timeout_rpc_error(exc):
                    last_offline_error = exc
                    last_offline_msg = f"device {device_id} did not respond in time ({method})"
                    continue
                if isinstance(exc, MeshCallError):
                    # Preserve application-level DeviceAdmin errors (e.g. pairing_in_progress, pairing_rate_limited).
                    details = exc.details if isinstance(exc.details, dict) else {}
                    if details.get("source") == "server" and exc.code not in {"unavailable", "deadline_exceeded"}:
                        raise
                    logger.warning("device admin call {} failed on {}: {}", method, ep.id, exc)
                    last_router_error = exc
                    last_router_id = ep.id
                    continue
                raise
        if last_offline_error is not None and last_offline_msg is not None:
            raise DeviceOfflineError(last_offline_msg) from last_offline_error
        raise UpstreamUnavailableError(
            f"device admin call {method} failed on {last_router_id}: {last_router_error}"
        ) from last_router_error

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
        candidates = self._ordered_endpoints()
        last_err: Exception | None = None
        last_offline_err: Exception | None = None
        for ep in candidates:
            mesh = self._meshes.get(ep.id)
            if mesh is None:
                continue
            try:
                resp = await asyncio.wait_for(
                    mesh.call_unary(
                        service,
                        method,
                        req,
                        _DynamicPayload,
                        instance=device_id,
                        timeout=timeout,
                        metadata=meta,
                    ),
                    timeout=timeout + 1.0,
                )
                return resp.model_dump()
            except Exception as exc:  # noqa: BLE001
                # Fail over to remaining candidate routers on transport unavailability or per-router
                # device-offline errors (e.g. multi-router or transient watch lag), never on
                # application-level server errors.
                if _is_device_offline_rpc_error(exc):
                    last_offline_err = exc
                    continue
                if (
                    isinstance(exc, MeshCallError)
                    and exc.code == "unavailable"
                    and (not isinstance(exc.details, dict) or exc.details.get("source") != "server")
                ):
                    logger.warning("device rpc {}.{} failed on router {}: {}", service, method, ep.id, exc)
                    last_err = exc
                    continue
                raise
        if last_offline_err is not None:
            raise last_offline_err
        if last_err is not None:
            raise last_err
        raise UpstreamUnavailableError("no MeshCall router available")
