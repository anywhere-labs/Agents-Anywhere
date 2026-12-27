"""`@service("aa.v3.Control")` MeshCall RPC adapter translating Router principals
(`user:<uid>/client:<cid>` vs `device:<did>`), marshaling calls onto the FastAPI app event
loop, and mapping `ControlError` to structured `MeshCallError` codes.

Invariants:
- `_translate_error` maps `DeviceOfflineError` to `"device_offline"` (NEVER `"unavailable"`)
  so routine calls to offline devices cannot trip `meshcall-router`'s circuit breaker on
  `aa.v3.Control`.
- `mark_shutting_down()` prevents graceful worker shutdown from flapping devices offline.
- `_stream_on_app_loop` uses a bounded 128-item drop-oldest queue and cancels the app-loop
  pump on consumer disconnect.

Gotchas:
- MeshCall's serving worker may run on a separate event loop from FastAPI/SQLAlchemy/Redis:
  every DB or Redis call MUST marshal via `_on_app_loop` / `_stream_on_app_loop`.
- Changing any RPC signature requires `MESHCALL_STRICT=1 uv run python scripts/export_contracts.py`.
"""

import asyncio
import contextlib
import secrets
from collections.abc import AsyncIterator, Coroutine
from typing import Any, Literal, TypeVar

from meshcall import (
    InvalidArgumentError as MeshInvalidArgumentError,
)
from meshcall import (
    MeshCallError,
    RpcContext,
    mutates,
    query,
    service,
    stream,
)
from meshcall import (
    PermissionDeniedError as MeshPermissionDeniedError,
)
from meshcall import (
    ResourceExhaustedError as MeshResourceExhaustedError,
)
from meshcall import (
    UnauthenticatedError as MeshUnauthenticatedError,
)
from meshcall import (
    UnavailableError as MeshUnavailableError,
)

from aa_control.core.auth import (
    ClientPrincipal,
    DevicePrincipal,
    parse_client_principal,
    parse_device_principal,
)
from aa_control.core.errors import (
    ControlError,
    DeviceOfflineError,
    ForbiddenError,
    NotFoundError,
    RateLimitError,
    UnauthenticatedError,
    UpstreamUnavailableError,
    ValidationError,
)
from aa_control.core.models import (
    ClientPlatform,
    DeviceAdminPingResponse,
    DeviceRecord,
    DeviceSessionResult,
    ListDevicesResponse,
    ListSessionsOnceResponse,
    ListSessionsRequest,
    OkResponse,
    OpenTunnelRequest,
    OpenTunnelResponse,
    PairingRevealRequest,
    PairingStartRequest,
    PairingStartResponse,
    PairingStatusRequest,
    PairingStatusResponse,
    PresenceAck,
    PresenceReport,
    PushEventType,
    PushNotificationAck,
    PushNotificationRequest,
    RegisterClientPushRequest,
    RevokeTunnelResponse,
    WatchDevicesEvent,
)
from aa_control.services.device_service import DeviceService
from aa_control.services.fanout_service import FanoutService
from aa_control.services.push_service import PushService
from aa_control.services.tunnel_service import TunnelService


def _require_client(ctx: RpcContext) -> ClientPrincipal:
    principal = parse_client_principal(ctx.token_principal)
    if principal is None:
        raise MeshUnauthenticatedError(
            "valid client meshcall-token-principal (user:<uid>/client:<cid>) is required"
        )
    return principal


def _require_device(ctx: RpcContext) -> DevicePrincipal:
    principal = parse_device_principal(ctx.token_principal)
    if principal is None:
        raise MeshUnauthenticatedError(
            "valid device meshcall-token-principal (device:<did>) is required"
        )
    return principal


def _translate_error(exc: ControlError) -> Exception:
    details = {"source": "server", "reason": exc.code}
    if isinstance(exc, UnauthenticatedError):
        return MeshUnauthenticatedError(exc.message, details=details)
    if isinstance(exc, ForbiddenError):
        return MeshPermissionDeniedError(exc.message, details=details)
    if isinstance(exc, ValidationError):
        return MeshInvalidArgumentError(exc.message, details=details)
    if isinstance(exc, RateLimitError):
        return MeshResourceExhaustedError(exc.message, details=details)
    if isinstance(exc, DeviceOfflineError):
        # Use an application-defined error code instead of `unavailable` so normal calls against
        # offline devices never trip meshcall-router's circuit breaker on `aa.v3.Control`.
        return MeshCallError(
            "device_offline",
            exc.message,
            retryable=True,
            details={"source": "server", "reason": "device_offline"},
        )
    if isinstance(exc, UpstreamUnavailableError):
        return MeshUnavailableError(exc.message, retryable=True, details=details)
    if isinstance(exc, NotFoundError):
        return MeshInvalidArgumentError(exc.message, details=details)
    return MeshCallError(exc.code, exc.message, details=details)


_T = TypeVar("_T")


@service("aa.v3.Control")
class ControlRpcService:
    """Agents Anywhere v3 control plane MeshCall service."""

    def __init__(
        self,
        *,
        device_service: DeviceService,
        tunnel_service: TunnelService,
        fanout_service: FanoutService,
        push_service: PushService,
    ) -> None:
        self._devices = device_service
        self._tunnels = tunnel_service
        self._fanout = fanout_service
        self._push = push_service
        self._app_loop: asyncio.AbstractEventLoop | None = None
        self._shutting_down = False

    def mark_shutting_down(self) -> None:
        """Signal graceful worker shutdown so in-flight presence streams don't flap devices offline."""
        self._shutting_down = True

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        """Bind the main FastAPI event loop owning DB, Redis, and MeshCall clients."""
        self._app_loop = loop

    async def _on_app_loop(self, coro: Coroutine[Any, Any, _T]) -> _T:
        target = self._app_loop
        if target is None or target is asyncio.get_running_loop():
            return await coro
        return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(coro, target))

    async def _stream_on_app_loop(self, gen_factory: Any) -> AsyncIterator[Any]:
        target = self._app_loop
        caller_loop = asyncio.get_running_loop()
        if target is None or target is caller_loop:
            async with contextlib.aclosing(gen_factory()) as stream:
                async for item in stream:
                    yield item
            return

        queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue(maxsize=128)

        def _deliver(entry: tuple[str, Any]) -> None:
            if queue.full():
                with contextlib.suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
            with contextlib.suppress(asyncio.QueueFull):
                queue.put_nowait(entry)

        def _enqueue(entry: tuple[str, Any]) -> None:
            if caller_loop.is_closed():
                return
            with contextlib.suppress(RuntimeError):
                caller_loop.call_soon_threadsafe(_deliver, entry)

        async def _pump() -> None:
            try:
                async with contextlib.aclosing(gen_factory()) as stream:
                    async for item in stream:
                        _enqueue(("item", item))
            except BaseException as exc:  # noqa: BLE001
                _enqueue(("error", exc))
            else:
                _enqueue(("done", None))

        pump_future = asyncio.run_coroutine_threadsafe(_pump(), target)
        try:
            while True:
                kind, payload = await queue.get()
                if kind == "item":
                    yield payload
                elif kind == "done":
                    break
                else:
                    raise payload
        finally:
            if not pump_future.done():
                pump_future.cancel()

    # ------------------------------------------------------------------
    # Client methods (principal: user:<uid>/client:<cid>)
    # ------------------------------------------------------------------

    @query
    async def list_devices(self, ctx: RpcContext) -> ListDevicesResponse:
        """List all devices owned by the authenticated user with live presence."""
        client = _require_client(ctx)
        try:
            devices = await self._on_app_loop(self._devices.list_devices(client.user_id))
            return ListDevicesResponse(devices=devices)
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @query
    async def get_device(self, device_id: str, ctx: RpcContext) -> DeviceRecord:
        """Get metadata and live presence for one owned device."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._devices.get_device(user_id=client.user_id, device_id=device_id)
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @mutates(idempotent=True)
    async def rename_device(self, device_id: str, name: str, ctx: RpcContext) -> DeviceRecord:
        """Rename an owned device and notify it via DeviceAdmin/rename if online."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._devices.rename_device(
                    user_id=client.user_id,
                    device_id=device_id,
                    name=name,
                    actor=client.format(),
                )
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @mutates(idempotent=True)
    async def set_device_color(
        self,
        device_id: str,
        color: str | None,
        ctx: RpcContext,
    ) -> DeviceRecord:
        """Persist a device's indicator color and notify it via DeviceAdmin/set_color if online."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._devices.set_device_color(
                    user_id=client.user_id,
                    device_id=device_id,
                    color=color,
                    actor=client.format(),
                )
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @mutates(destructive=True)
    async def delete_device(self, device_id: str, ctx: RpcContext) -> OkResponse:
        """Delete an owned device, clear cached state, and revoke its credentials."""
        client = _require_client(ctx)
        try:
            deleted = await self._on_app_loop(
                self._devices.delete_device(
                    user_id=client.user_id,
                    device_id=device_id,
                    actor=client.format(),
                )
            )
            return OkResponse(ok=deleted)
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @stream(read_only=True)
    async def watch_devices(self, ctx: RpcContext) -> AsyncIterator[WatchDevicesEvent]:
        """Stream an initial device snapshot followed by live device upsert and remove events."""
        client = _require_client(ctx)
        async with contextlib.aclosing(
            self._stream_on_app_loop(lambda: self._devices.watch_devices(client.user_id))
        ) as events:
            async for event in events:
                yield event

    @mutates(idempotent=False)
    async def open_tunnel(
        self,
        device_id: str,
        ctx: RpcContext,
        client_id: str | None = None,
        e2e_key: str | None = None,
    ) -> OpenTunnelResponse:
        """Open a MeshCall tunnel to an online owned device across the 7 business services."""
        client = _require_client(ctx)
        try:
            req = OpenTunnelRequest(device_id=device_id, client_id=client_id, e2e_key=e2e_key)
            return await self._on_app_loop(
                self._tunnels.open_tunnel(
                    user_id=client.user_id,
                    client_id=client.client_id,
                    req=req,
                )
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @mutates(idempotent=True)
    async def revoke_tunnel(
        self,
        device_id: str,
        tunnel_id: str,
        ctx: RpcContext,
    ) -> RevokeTunnelResponse:
        """Revoke a tunnel on the Router and instruct the device to drop its sessions."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._tunnels.revoke_tunnel(
                    user_id=client.user_id,
                    device_id=device_id,
                    tunnel_id=tunnel_id,
                    actor=client.format(),
                )
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @mutates(idempotent=False)
    async def pairing_start(
        self,
        device_id: str,
        pairing_id: str,
        c_pub: str,
        client_label: str,
        commit: str,
        ctx: RpcContext,
        platform: str | None = None,
    ) -> PairingStartResponse:
        """Relay SAS pairing step 1 (client commitment) to an online encrypted device."""
        client = _require_client(ctx)
        try:
            req = PairingStartRequest(
                pairing_id=pairing_id,
                c_pub=c_pub,
                client_label=client_label,
                commit=commit,
                platform=platform,
            )
            return await self._on_app_loop(
                self._devices.pairing_start(
                    user_id=client.user_id,
                    device_id=device_id,
                    req=req,
                    actor=client.format(),
                )
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @mutates(idempotent=False)
    async def pairing_reveal(
        self,
        device_id: str,
        pairing_id: str,
        nonce_c: str,
        ctx: RpcContext,
    ) -> PairingStatusResponse:
        """Relay SAS pairing step 3 (client nonce_c reveal) to an online encrypted device."""
        client = _require_client(ctx)
        try:
            req = PairingRevealRequest(pairing_id=pairing_id, nonce_c=nonce_c)
            return await self._on_app_loop(
                self._devices.pairing_reveal(
                    user_id=client.user_id,
                    device_id=device_id,
                    req=req,
                )
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @query
    async def pairing_status(
        self,
        device_id: str,
        pairing_id: str,
        ctx: RpcContext,
    ) -> PairingStatusResponse:
        """Poll advisory SAS pairing status from an online encrypted device (never exposes the SAS code)."""
        client = _require_client(ctx)
        try:
            req = PairingStatusRequest(pairing_id=pairing_id)
            return await self._on_app_loop(
                self._devices.pairing_status(
                    user_id=client.user_id,
                    device_id=device_id,
                    req=req,
                )
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @stream(read_only=True)
    async def list_sessions(
        self,
        ctx: RpcContext,
        device_ids: list[str] | None = None,
        limit_per_device: int | None = None,
    ) -> AsyncIterator[DeviceSessionResult]:
        """Stream aggregated session lists across normal devices and placeholders for encrypted or offline ones."""
        client = _require_client(ctx)
        req = ListSessionsRequest(device_ids=device_ids, limit_per_device=limit_per_device)
        async with contextlib.aclosing(
            self._stream_on_app_loop(
                lambda: self._fanout.list_sessions_stream(
                    user_id=client.user_id,
                    req=req,
                    via="client",
                )
            )
        ) as results:
            async for result in results:
                yield result

    @query
    async def list_sessions_once(
        self,
        ctx: RpcContext,
        device_ids: list[str] | None = None,
        limit_per_device: int | None = None,
    ) -> ListSessionsOnceResponse:
        """Return aggregated session lists across devices in a single unary response."""
        client = _require_client(ctx)
        req = ListSessionsRequest(device_ids=device_ids, limit_per_device=limit_per_device)
        return await self._on_app_loop(
            self._fanout.list_sessions_once(
                user_id=client.user_id,
                req=req,
                via="client",
            )
        )

    @query
    async def ping_device(self, device_id: str, ctx: RpcContext) -> DeviceAdminPingResponse:
        """Probe latency and reachability of an online owned device via DeviceAdmin/ping."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._devices.ping_device(user_id=client.user_id, device_id=device_id)
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @mutates(idempotent=True)
    async def check_device_update(
        self,
        device_id: str,
        ctx: RpcContext,
        channel: str | None = None,
    ) -> OkResponse:
        """Hint an online owned device to check for updates via DeviceAdmin/check_update."""
        client = _require_client(ctx)
        try:
            ok = await self._on_app_loop(
                self._devices.check_device_update(
                    user_id=client.user_id,
                    device_id=device_id,
                    channel=channel,
                    actor=client.format(),
                )
            )
            return OkResponse(ok=ok)
        except ControlError as exc:
            raise _translate_error(exc) from exc

    @mutates(idempotent=True)
    async def register_client_push_token(
        self,
        client_id: str,
        platform: ClientPlatform,
        ctx: RpcContext,
        push_token: str | None = None,
        label: str | None = None,
    ) -> OkResponse:
        """Register or update a mobile or desktop push notification token for this client."""
        client = _require_client(ctx)
        try:
            if client_id != client.client_id:
                raise ForbiddenError("client_id does not match authenticated client")
            req = RegisterClientPushRequest(
                client_id=client_id,
                platform=platform,
                push_token=push_token,
                label=label,
            )
            await self._on_app_loop(
                self._devices.register_client_push_token(user_id=client.user_id, req=req)
            )
            return OkResponse(ok=True)
        except ControlError as exc:
            raise _translate_error(exc) from exc

    # ------------------------------------------------------------------
    # Connector / Device methods (principal: device:<did>)
    # ------------------------------------------------------------------

    @mutates(idempotent=True)
    async def presence(
        self,
        items: AsyncIterator[PresenceReport],
        ctx: RpcContext,
    ) -> PresenceAck:
        """Long-lived client stream carrying Connector presence heartbeats and normal-mode digests."""
        device = _require_device(ctx)
        stream_id = secrets.token_hex(8)
        accepted = 0
        try:
            async for report in items:
                await self._on_app_loop(
                    self._devices.handle_presence_report(
                        authenticated_device_id=device.device_id,
                        report=report,
                        stream_id=stream_id,
                    )
                )
                accepted += 1
        except ControlError as exc:
            raise _translate_error(exc) from exc
        finally:
            if not self._shutting_down:
                await self._on_app_loop(
                    self._devices.mark_device_offline(device.device_id, stream_id=stream_id)
                )
        return PresenceAck(accepted=accepted)

    @mutates(idempotent=False)
    async def notify_push(
        self,
        device_id: str,
        event_type: PushEventType,
        ctx: RpcContext,
        session_id: str | None = None,
        agent_id: str | None = None,
        title: str | None = None,
        body: str | None = None,
        actor_role: Literal["owner", "collaborator"] | None = None,
        todo_done: int | None = None,
        todo_total: int | None = None,
        detail: str | None = None,
        event_id: str | None = None,
        interaction_id: str | None = None,
        interaction_role: str | None = None,
        blocking: bool | None = None,
        agent_name: str | None = None,
        session_title: str | None = None,
    ) -> PushNotificationAck:
        """Enqueue a push notification for the device owner (strips content for encrypted devices)."""
        device = _require_device(ctx)
        try:
            req = PushNotificationRequest(
                device_id=device_id,
                event_type=event_type,
                session_id=session_id,
                agent_id=agent_id,
                agent_name=agent_name,
                session_title=session_title,
                title=title,
                body=body,
                actor_role=actor_role,
                todo_done=todo_done,
                todo_total=todo_total,
                detail=detail,
                event_id=event_id,
                interaction_id=interaction_id,
                interaction_role=interaction_role,
                blocking=blocking,
            )
            return await self._on_app_loop(
                self._push.notify_from_device(
                    authenticated_device_id=device.device_id,
                    req=req,
                )
            )
        except ControlError as exc:
            raise _translate_error(exc) from exc
