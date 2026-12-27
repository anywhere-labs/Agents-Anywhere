"""`@service("aa.chat.v1.Chat")` MeshCall RPC adapter for multi-party human + AI collaboration.

Invariants:
- All 22 client methods require `user:<uid>/client:<cid>` principal; the 2 device methods
  require `device:<did>` principal.
- Domain error codes (`aa.chat.v1.*`) are preserved verbatim as `MeshCallError` (with
  `aa.chat.v1.device_offline` marked `retryable=True` and NEVER mapped to `unavailable`).
- `_stream_on_app_loop_resync` NEVER silently `drop-oldest`: if a cross-loop queue overflows,
  it cancels and restarts the stream so the consumer immediately receives a fresh `snapshot`.
- Zero `MESHCALL_STRICT=1` warnings; every polymorphic type is a Tagged Envelope `BaseModel`.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import AsyncIterator, Callable, Coroutine
from typing import Any, TypeVar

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
from aa_control.core.chat_models import (
    CHAT_SERVICE_NAME,
    ERR_DEVICE_OFFLINE,
    AgentSessionRef,
    BusyDeliveryPolicy,
    ChatOkResponse,
    CreateRoomInviteResponse,
    DeliveryResponse,
    EventResponse,
    ListEventsResponse,
    ListRoomInvitesResponse,
    ListRoomsResponse,
    MessagePart,
    ParticipantResponse,
    PrivateChatActorRole,
    ReadCursorResponse,
    RoomDetailResponse,
    RoomInvitePreviewResponse,
    RoomKind,
    RoomResponse,
    RoomsWatchFrame,
    RoomWatchFrame,
    SendMessageResponse,
    TrackedSessionsResponse,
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
from aa_control.services.chat_service import ChatService

_T = TypeVar("_T")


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


def _translate_chat_error(exc: ControlError) -> Exception:
    details = {"source": "server", "reason": exc.code}
    # Preserve namespaced `aa.chat.v1.*` domain error codes verbatim (never tripping circuit breakers).
    if exc.code.startswith("aa.chat.v1."):
        return MeshCallError(
            exc.code,
            exc.message,
            retryable=(exc.code == ERR_DEVICE_OFFLINE),
            details=details,
        )
    if isinstance(exc, DeviceOfflineError):
        return MeshCallError(
            ERR_DEVICE_OFFLINE,
            exc.message,
            retryable=True,
            details={"source": "server", "reason": ERR_DEVICE_OFFLINE},
        )
    if isinstance(exc, UnauthenticatedError):
        return MeshUnauthenticatedError(exc.message, details=details)
    if isinstance(exc, ForbiddenError):
        return MeshPermissionDeniedError(exc.message, details=details)
    if isinstance(exc, ValidationError):
        return MeshInvalidArgumentError(exc.message, details=details)
    if isinstance(exc, RateLimitError):
        return MeshResourceExhaustedError(exc.message, details=details)
    if isinstance(exc, UpstreamUnavailableError):
        return MeshUnavailableError(exc.message, retryable=True, details=details)
    if isinstance(exc, NotFoundError):
        return MeshInvalidArgumentError(exc.message, details=details)
    return MeshCallError(exc.code, exc.message, details=details)


@service(CHAT_SERVICE_NAME)
class ChatRpcService:
    """Anywhere Chat Protocol v1 (`aa.chat.v1.Chat`) pure MeshCall RPC service."""

    def __init__(self, *, chat_service: ChatService) -> None:
        self._chat = chat_service
        self._app_loop: asyncio.AbstractEventLoop | None = None
        self._shutting_down = False

    def mark_shutting_down(self) -> None:
        """Signal graceful worker shutdown to active chat streams."""
        self._shutting_down = True

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        """Bind the FastAPI app event loop owning DB, Redis, and RouterPool clients."""
        self._app_loop = loop

    async def _on_app_loop(self, coro: Coroutine[Any, Any, _T]) -> _T:
        target = self._app_loop
        if target is None or target is asyncio.get_running_loop():
            return await coro
        return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(coro, target))

    async def _stream_on_app_loop_resync(
        self,
        gen_factory: Callable[[], AsyncIterator[_T]],
    ) -> AsyncIterator[_T]:
        """Bridge an app-loop async generator to the MeshCall serving loop without silent drops.

        If the bounded bridge queue fills up, the stale pump is cancelled and restarted cleanly so
        the consumer immediately receives a fresh authoritative ``snapshot`` frame.
        """
        target = self._app_loop
        caller_loop = asyncio.get_running_loop()
        if target is None or target is caller_loop:
            async with contextlib.aclosing(gen_factory()) as stream_iter:
                async for item in stream_iter:
                    if self._shutting_down:
                        return
                    yield item
            return

        while not self._shutting_down:
            queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue(maxsize=256)
            overflowed = False

            def _deliver(
                entry: tuple[str, Any],
                *,
                q: asyncio.Queue[tuple[str, Any]] = queue,
            ) -> None:
                nonlocal overflowed
                if overflowed:
                    return
                if entry[0] == "item" and q.full():
                    overflowed = True
                    while not q.empty():
                        with contextlib.suppress(asyncio.QueueEmpty):
                            q.get_nowait()
                    with contextlib.suppress(asyncio.QueueFull):
                        q.put_nowait(("resync", None))
                    return
                if q.full():
                    with contextlib.suppress(asyncio.QueueEmpty):
                        q.get_nowait()
                with contextlib.suppress(asyncio.QueueFull):
                    q.put_nowait(entry)

            def _enqueue(
                entry: tuple[str, Any],
                *,
                deliver: Callable[[tuple[str, Any]], None] = _deliver,
            ) -> None:
                if caller_loop.is_closed():
                    return
                with contextlib.suppress(RuntimeError):
                    caller_loop.call_soon_threadsafe(deliver, entry)

            async def _pump(
                *,
                enqueue: Callable[[tuple[str, Any]], None] = _enqueue,
            ) -> None:
                try:
                    async with contextlib.aclosing(gen_factory()) as stream_iter:
                        async for item in stream_iter:
                            enqueue(("item", item))
                except asyncio.CancelledError:
                    raise
                except BaseException as exc:  # noqa: BLE001
                    enqueue(("error", exc))
                else:
                    enqueue(("done", None))

            pump_future = asyncio.run_coroutine_threadsafe(_pump(), target)
            restart_stream = False
            try:
                while True:
                    kind, payload = await queue.get()
                    if kind == "item":
                        yield payload
                    elif kind == "resync":
                        restart_stream = True
                        break
                    elif kind == "done":
                        return
                    else:
                        raise payload
            finally:
                if not pump_future.done():
                    pump_future.cancel()
            if not restart_stream:
                return

    # ------------------------------------------------------------------
    # Client methods (principal: user:<uid>/client:<cid>)
    # ------------------------------------------------------------------

    @query
    async def list_rooms(
        self,
        ctx: RpcContext,
        include_archived: bool = False,
    ) -> ListRoomsResponse:
        """List all collaboration rooms the authenticated user belongs to with unread and activity summaries."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.list_rooms(user_id=client.user_id, include_archived=include_archived)
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @query
    async def get_room(self, room_id: str, ctx: RpcContext) -> RoomDetailResponse:
        """Fetch full metadata, active participants, read cursor, and viewer capabilities for one room."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.get_room(user_id=client.user_id, room_id=room_id)
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @query
    async def list_events(
        self,
        room_id: str,
        ctx: RpcContext,
        before_seq: int | None = None,
        limit: int = 50,
    ) -> ListEventsResponse:
        """Paginate bounded room events in ascending seq order together with their delivery receipts."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.list_events(
                    user_id=client.user_id,
                    room_id=room_id,
                    before_seq=before_seq,
                    limit=limit,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=False)
    async def create_room(
        self,
        title: str,
        ctx: RpcContext,
        kind: RoomKind = "group",
        busy_delivery_policy: BusyDeliveryPolicy = "queue",
        initial_agent_sessions: list[AgentSessionRef] | None = None,
    ) -> RoomDetailResponse:
        """Create a cloud group room after validating all initial Agent sessions are non-E2EE and unbound."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.create_room(
                    user_id=client.user_id,
                    title=title,
                    kind=kind,
                    busy_delivery_policy=busy_delivery_policy,
                    initial_agent_sessions=initial_agent_sessions or [],
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def update_room(
        self,
        room_id: str,
        ctx: RpcContext,
        title: str | None = None,
        archived: bool | None = None,
    ) -> RoomResponse:
        """Idempotently update room title or archive state (owner only)."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.update_room(
                    user_id=client.user_id,
                    room_id=room_id,
                    title=title,
                    archived=archived,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def update_orchestration(
        self,
        room_id: str,
        ctx: RpcContext,
        leader_participant_id: str | None = None,
        clear_leader: bool = False,
        busy_delivery_policy: BusyDeliveryPolicy | None = None,
        paused: bool | None = None,
        max_auto_hops: int | None = None,
        reset_auto_hops: bool = False,
    ) -> RoomResponse:
        """Update group orchestration settings (leader, clear_leader, busy policy, pause/resume, auto hops)."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.update_orchestration(
                    user_id=client.user_id,
                    room_id=room_id,
                    leader_participant_id=leader_participant_id,
                    clear_leader=clear_leader,
                    busy_delivery_policy=busy_delivery_policy,
                    paused=paused,
                    max_auto_hops=max_auto_hops,
                    reset_auto_hops=reset_auto_hops,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(destructive=True)
    async def delete_room(self, room_id: str, ctx: RpcContext) -> ChatOkResponse:
        """Dissolve a room, cancel pending deliveries, and release single-room session locks (owner only)."""
        client = _require_client(ctx)
        try:
            deleted = await self._on_app_loop(
                self._chat.delete_room(user_id=client.user_id, room_id=room_id)
            )
            return ChatOkResponse(ok=deleted)
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=False)
    async def add_agent_participant(
        self,
        room_id: str,
        device_id: str,
        session_id: str,
        ctx: RpcContext,
        handle: str | None = None,
        display_name: str | None = None,
    ) -> ParticipantResponse:
        """Bind an authorized non-E2EE Agent session into a room and increment roster_version."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.add_agent_participant(
                    user_id=client.user_id,
                    room_id=room_id,
                    device_id=device_id,
                    session_id=session_id,
                    handle=handle,
                    display_name=display_name,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(destructive=True)
    async def remove_participant(
        self,
        room_id: str,
        participant_id: str,
        ctx: RpcContext,
    ) -> ChatOkResponse:
        """Remove a human or Agent participant, cascading owned Agent unbinds and cancelling pending deliveries."""
        client = _require_client(ctx)
        try:
            ok = await self._on_app_loop(
                self._chat.remove_participant(
                    user_id=client.user_id,
                    room_id=room_id,
                    participant_id=participant_id,
                )
            )
            return ChatOkResponse(ok=ok)
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(destructive=True)
    async def leave_room(self, room_id: str, ctx: RpcContext) -> ChatOkResponse:
        """Leave a room voluntarily, unbinding exclusively brought-in Agent sessions and cleaning wake states."""
        client = _require_client(ctx)
        try:
            ok = await self._on_app_loop(
                self._chat.leave_room(user_id=client.user_id, room_id=room_id)
            )
            return ChatOkResponse(ok=ok)
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def send_message(
        self,
        room_id: str,
        parts: list[MessagePart],
        client_msg_id: str,
        ctx: RpcContext,
        busy_policy_override: BusyDeliveryPolicy | None = None,
        reply_to_seq: int | None = None,
    ) -> SendMessageResponse:
        """Send an idempotent structured message to a room, reset auto hops, and dispatch Agent routing."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.send_message(
                    user_id=client.user_id,
                    room_id=room_id,
                    parts=parts,
                    client_msg_id=client_msg_id,
                    busy_policy_override=busy_policy_override,
                    reply_to_seq=reply_to_seq,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def retry_delivery(
        self,
        room_id: str,
        delivery_id: str,
        ctx: RpcContext,
        busy_policy_override: BusyDeliveryPolicy | None = None,
    ) -> DeliveryResponse:
        """Retry a failed, offline_queued, deferred, or expired delivery (with optional human interrupt override)."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.retry_delivery(
                    user_id=client.user_id,
                    room_id=room_id,
                    delivery_id=delivery_id,
                    busy_policy_override=busy_policy_override,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def cancel_delivery(
        self,
        room_id: str,
        delivery_id: str,
        ctx: RpcContext,
    ) -> DeliveryResponse:
        """Cancel a pending, offline_queued, or deferred delivery before execution."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.cancel_delivery(
                    user_id=client.user_id,
                    room_id=room_id,
                    delivery_id=delivery_id,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def answer_interaction(
        self,
        room_id: str,
        event_id: str,
        option_id: str,
        ctx: RpcContext,
        reason: str | None = None,
    ) -> EventResponse:
        """Answer an inline button interaction card after re-verifying caller device ownership or share access."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.answer_interaction(
                    user_id=client.user_id,
                    room_id=room_id,
                    event_id=event_id,
                    option_id=option_id,
                    reason=reason,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def set_read_cursor(
        self,
        room_id: str,
        last_read_seq: int,
        ctx: RpcContext,
    ) -> ReadCursorResponse:
        """Monotonically advance the authenticated user's read cursor for a room."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.set_read_cursor(
                    user_id=client.user_id,
                    room_id=room_id,
                    last_read_seq=last_read_seq,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=False)
    async def create_invite(
        self,
        room_id: str,
        ctx: RpcContext,
        invitee_email: str | None = None,
        expires_in_hours: int = 72,
    ) -> CreateRoomInviteResponse:
        """Create a signed room invitation link (owner only)."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.create_invite(
                    user_id=client.user_id,
                    room_id=room_id,
                    invitee_email=invitee_email,
                    expires_in_hours=expires_in_hours,
                )
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @query
    async def list_invites(self, room_id: str, ctx: RpcContext) -> ListRoomInvitesResponse:
        """List active invitations for a room (owner only)."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.list_invites(user_id=client.user_id, room_id=room_id)
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(destructive=True)
    async def revoke_invite(
        self,
        room_id: str,
        invite_id: str,
        ctx: RpcContext,
    ) -> ChatOkResponse:
        """Revoke an outstanding room invitation (owner only)."""
        client = _require_client(ctx)
        try:
            ok = await self._on_app_loop(
                self._chat.revoke_invite(
                    user_id=client.user_id,
                    room_id=room_id,
                    invite_id=invite_id,
                )
            )
            return ChatOkResponse(ok=ok)
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @query
    async def preview_invite(self, token: str, ctx: RpcContext) -> RoomInvitePreviewResponse:
        """Preview a room invitation (title, owner, member count, cloud encryption notice) after login."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.preview_invite(user_id=client.user_id, token=token)
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def accept_invite(self, token: str, ctx: RpcContext) -> RoomDetailResponse:
        """Accept a room invitation and join as a human member (idempotent if already joined)."""
        client = _require_client(ctx)
        try:
            return await self._on_app_loop(
                self._chat.accept_invite(user_id=client.user_id, token=token)
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @stream(read_only=True)
    async def watch_rooms(
        self,
        ctx: RpcContext,
        include_archived: bool = False,
    ) -> AsyncIterator[RoomsWatchFrame]:
        """Stream an initial room-list snapshot followed by live summary, removal, and cursor frames."""
        client = _require_client(ctx)
        try:
            async with contextlib.aclosing(
                self._stream_on_app_loop_resync(
                    lambda: self._chat.watch_rooms(
                        user_id=client.user_id,
                        include_archived=include_archived,
                    )
                )
            ) as frames:
                async for frame in frames:
                    yield frame
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @stream(read_only=True)
    async def watch_room(
        self,
        room_id: str,
        ctx: RpcContext,
        max_events: int = 50,
    ) -> AsyncIterator[RoomWatchFrame]:
        """Stream a full initial room snapshot followed by live entity upserts and viewer capability updates."""
        client = _require_client(ctx)
        try:
            async with contextlib.aclosing(
                self._stream_on_app_loop_resync(
                    lambda: self._chat.watch_room(
                        user_id=client.user_id,
                        room_id=room_id,
                        max_events=max_events,
                    )
                )
            ) as frames:
                async for frame in frames:
                    yield frame
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    # ------------------------------------------------------------------
    # Device methods (principal: device:<did>)
    # ------------------------------------------------------------------

    @query
    async def list_tracked_sessions(self, ctx: RpcContext) -> TrackedSessionsResponse:
        """Return all active room-bound session IDs on the authenticated device."""
        device = _require_device(ctx)
        try:
            return await self._on_app_loop(
                self._chat.list_tracked_sessions(device_id=device.device_id)
            )
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @mutates(idempotent=True)
    async def report_private_chat_activity(
        self,
        session_id: str,
        client_msg_id: str,
        occurred_at: str,
        ctx: RpcContext,
        actor_user_id: str | None = None,
        actor_role: PrivateChatActorRole | None = None,
    ) -> ChatOkResponse:
        """Record a content-free human 1v1 private-chat notice for a room-bound session (idempotent)."""
        device = _require_device(ctx)
        try:
            ok = await self._on_app_loop(
                self._chat.report_private_chat_activity(
                    device_id=device.device_id,
                    session_id=session_id,
                    client_msg_id=client_msg_id,
                    occurred_at=occurred_at,
                    actor_user_id=actor_user_id,
                    actor_role=actor_role,
                )
            )
            return ChatOkResponse(ok=ok)
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc
