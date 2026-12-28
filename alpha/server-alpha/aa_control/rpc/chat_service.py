"""`@service("aa.chat.v1.Chat")` MeshCall RPC adapter for multi-party human + AI collaboration.

Invariants:
- All client methods require `user:<uid>/client:<cid>` principal; the device methods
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
    ActivityDetail,
    ActivityInteraction,
    ActivityPhase,
    AgentSessionRef,
    ArtifactChunk,
    ArtifactInput,
    ArtifactKind,
    ArtifactResponse,
    BusyDeliveryPolicy,
    CatchupResponse,
    ChatOkResponse,
    CreateRoomInviteResponse,
    DeliveryResponse,
    Eligibility,
    EventResponse,
    ListArtifactsResponse,
    ListEventsResponse,
    ListRoomInvitesResponse,
    ListRoomsResponse,
    MessagePart,
    NudgePolicy,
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
from aa_control.services.chat import ChatService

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

    async def _call(self, operation: Coroutine[Any, Any, _T]) -> _T:
        try:
            return await self._on_app_loop(operation)
        except ControlError as exc:
            raise _translate_chat_error(exc) from exc

    @query
    async def get_eligibility(
        self,
        ctx: RpcContext,
        device_id: str | None = None,
        session_id: str | None = None,
        local_only: bool = False,
    ) -> Eligibility:
        """Check cloud account and optional session eligibility."""
        return await self._call(
            self._chat.rooms.get_eligibility(
                _require_client(ctx).user_id, device_id, session_id, local_only
            )
        )

    @mutates(idempotent=True)
    async def update_participant(
        self,
        room_id: str,
        participant_id: str,
        ctx: RpcContext,
        display_name: str | None = None,
        handle: str | None = None,
        expected_roster_version: int | None = None,
    ) -> ParticipantResponse:
        """Rename a room member without changing the device session."""
        return await self._call(
            self._chat.rooms.update_participant(
                _require_client(ctx).user_id,
                room_id,
                participant_id,
                display_name,
                handle,
                expected_roster_version,
            )
        )

    @mutates(idempotent=True)
    async def report_agent_activity(
        self,
        session_id: str,
        client_msg_id: str,
        turn_id: str,
        epoch: str,
        revision: int,
        phase: ActivityPhase,
        ctx: RpcContext,
        activity_detail: ActivityDetail | None = None,
        has_final_reply: bool | None = None,
        interactions: list[ActivityInteraction] | None = None,
        resolved_interaction_ids: list[str] | None = None,
    ) -> ChatOkResponse:
        """Report coarse progress, pending card identifiers and confirmed native resolutions for a group turn."""
        ok = await self._call(
            self._chat.delivery.report_agent_activity(
                _require_device(ctx).device_id,
                session_id,
                client_msg_id,
                turn_id,
                epoch,
                revision,
                phase,
                activity_detail,
                has_final_reply,
                interactions,
                resolved_interaction_ids,
            )
        )
        return ChatOkResponse(ok=ok)

    @query
    async def list_rooms(
        self, ctx: RpcContext, include_archived: bool = False
    ) -> ListRoomsResponse:
        """List all collaboration rooms the authenticated user belongs to with unread and activity summaries."""
        return await self._call(
            self._chat.views.list_rooms(
                _require_client(ctx).user_id, include_archived=include_archived
            )
        )

    @query
    async def get_room(self, room_id: str, ctx: RpcContext) -> RoomDetailResponse:
        """Fetch full metadata, active participants, read cursor, and viewer capabilities for one room."""
        return await self._call(
            self._chat.views.get_room(_require_client(ctx).user_id, room_id=room_id)
        )

    @query
    async def list_events(
        self,
        room_id: str,
        ctx: RpcContext,
        before_seq: int | None = None,
        limit: int = 50,
        after_seq: int | None = None,
    ) -> ListEventsResponse:
        """Paginate bounded room events in ascending seq order together with their delivery receipts."""
        return await self._call(
            self._chat.views.list_events(
                _require_client(ctx).user_id,
                room_id=room_id,
                before_seq=before_seq,
                limit=limit,
                after_seq=after_seq,
            )
        )

    @mutates(idempotent=False)
    async def catchup_group(
        self, room_id: str, as_handle: str, ctx: RpcContext, limit: int = 50
    ) -> CatchupResponse:
        """Pull an authorized Agent's next page and acknowledge its read and roster cursors."""
        return await self._call(
            self._chat.messages.catchup_group(_require_client(ctx).user_id, room_id, as_handle, limit)
        )

    @mutates(idempotent=False)
    async def create_room(
        self,
        title: str,
        ctx: RpcContext,
        kind: RoomKind = "group",
        busy_delivery_policy: BusyDeliveryPolicy = "queue",
        initial_agent_sessions: list[AgentSessionRef] | None = None,
        client_request_id: str | None = None,
    ) -> RoomDetailResponse:
        """Create a cloud group room after validating all initial Agent sessions are non-E2EE and unbound."""
        return await self._call(
            self._chat.rooms.create_room(
                _require_client(ctx).user_id,
                title=title,
                kind=kind,
                busy_delivery_policy=busy_delivery_policy,
                initial_agent_sessions=initial_agent_sessions,
                client_request_id=client_request_id,
            )
        )

    @mutates(idempotent=True)
    async def update_room(
        self, room_id: str, ctx: RpcContext, title: str | None = None, archived: bool | None = None
    ) -> RoomResponse:
        """Idempotently update room title or archive state (owner only)."""
        return await self._call(
            self._chat.rooms.update_room(
                _require_client(ctx).user_id, room_id=room_id, title=title, archived=archived
            )
        )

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
        nudge_policy: NudgePolicy | None = None,
    ) -> RoomResponse:
        """Update group orchestration settings (leader, clear_leader, busy policy, pause/resume, auto hops)."""
        return await self._call(
            self._chat.rooms.update_orchestration(
                _require_client(ctx).user_id,
                room_id=room_id,
                leader_participant_id=leader_participant_id,
                clear_leader=clear_leader,
                busy_delivery_policy=busy_delivery_policy,
                paused=paused,
                max_auto_hops=max_auto_hops,
                reset_auto_hops=reset_auto_hops,
                nudge_policy=nudge_policy,
            )
        )

    @mutates(destructive=True)
    async def delete_room(self, room_id: str, ctx: RpcContext) -> ChatOkResponse:
        """Dissolve a room, cancel pending deliveries, and release single-room session locks (owner only)."""
        return ChatOkResponse(
            ok=await self._call(
                self._chat.rooms.delete_room(_require_client(ctx).user_id, room_id=room_id)
            )
        )

    @mutates(idempotent=False)
    async def add_agent_participant(
        self,
        room_id: str,
        device_id: str,
        session_id: str,
        ctx: RpcContext,
        handle: str | None = None,
        display_name: str | None = None,
        client_request_id: str | None = None,
    ) -> ParticipantResponse:
        """Bind an authorized non-E2EE Agent session into a room and increment roster_version."""
        return await self._call(
            self._chat.rooms.add_agent_participant(
                _require_client(ctx).user_id,
                room_id=room_id,
                device_id=device_id,
                session_id=session_id,
                handle=handle,
                display_name=display_name,
                client_request_id=client_request_id,
            )
        )

    @mutates(destructive=True)
    async def remove_participant(
        self, room_id: str, participant_id: str, ctx: RpcContext
    ) -> ChatOkResponse:
        """Remove a human or Agent participant, cascading owned Agent unbinds and cancelling pending deliveries."""
        return ChatOkResponse(
            ok=await self._call(
                self._chat.rooms.remove_participant(
                    _require_client(ctx).user_id, room_id=room_id, participant_id=participant_id
                )
            )
        )

    @mutates(destructive=True)
    async def leave_room(self, room_id: str, ctx: RpcContext) -> ChatOkResponse:
        """Leave a room voluntarily, unbinding exclusively brought-in Agent sessions and cleaning wake states."""
        return ChatOkResponse(
            ok=await self._call(
                self._chat.rooms.leave_room(_require_client(ctx).user_id, room_id=room_id)
            )
        )

    @mutates(idempotent=True)
    async def publish_artifact(
        self,
        room_id: str,
        artifact: ArtifactInput,
        client_artifact_id: str,
        ctx: RpcContext,
        post_message: bool = True,
        as_handle: str | None = None,
    ) -> ArtifactResponse:
        """Publish a room deliverable, optionally appending its message in the same transaction."""
        return await self._call(
            self._chat.artifacts.publish(
                _require_client(ctx).user_id,
                room_id,
                artifact,
                client_artifact_id,
                post_message,
                as_handle,
            )
        )

    @query
    async def list_artifacts(
        self,
        room_id: str,
        ctx: RpcContext,
        kind: ArtifactKind | None = None,
        cursor: str | None = None,
        limit: int = 50,
    ) -> ListArtifactsResponse:
        """Page active deliverables newest first. Pass next_cursor unchanged with the same filter."""
        return await self._call(
            self._chat.artifacts.list_artifacts(
                _require_client(ctx).user_id, room_id, kind, cursor, limit
            )
        )

    @mutates(idempotent=True)
    async def archive_artifact(
        self, room_id: str, artifact_id: str, ctx: RpcContext
    ) -> ArtifactResponse:
        """Archive as the publisher or room owner and revoke group file reads."""
        return await self._call(
            self._chat.artifacts.archive(_require_client(ctx).user_id, room_id, artifact_id)
        )

    @query
    async def read_artifact_chunk(
        self,
        room_id: str,
        artifact_id: str,
        ctx: RpcContext,
        offset: int = 0,
        limit: int = 524288,
    ) -> ArtifactChunk:
        """Read up to 1 MiB of a published Drive file with live membership checks. Null next_offset means EOF."""
        return await self._call(
            self._chat.artifacts.read_chunk(
                _require_client(ctx).user_id, room_id, artifact_id, offset, limit
            )
        )

    @mutates(idempotent=True)
    async def send_message(
        self,
        room_id: str,
        parts: list[MessagePart],
        client_msg_id: str,
        ctx: RpcContext,
        busy_policy_override: BusyDeliveryPolicy | None = None,
        reply_to_seq: int | None = None,
        source_delivery_id: str | None = None,
    ) -> SendMessageResponse:
        """Send an idempotent structured message to a room, reset auto hops, and dispatch Agent routing."""
        return await self._call(
            self._chat.messages.send_message(
                _require_client(ctx).user_id,
                room_id=room_id,
                parts=parts,
                client_msg_id=client_msg_id,
                busy_policy_override=busy_policy_override,
                reply_to_seq=reply_to_seq,
                source_delivery_id=source_delivery_id,
            )
        )

    @mutates(idempotent=True)
    async def retry_delivery(
        self,
        room_id: str,
        delivery_id: str,
        ctx: RpcContext,
        busy_policy_override: BusyDeliveryPolicy | None = None,
        expected_version: int | None = None,
    ) -> DeliveryResponse:
        """Retry a failed, offline_queued, deferred, or expired delivery (with optional human interrupt override)."""
        return await self._call(
            self._chat.messages.retry_delivery(
                _require_client(ctx).user_id,
                room_id=room_id,
                delivery_id=delivery_id,
                busy_policy_override=busy_policy_override,
                expected_version=expected_version,
            )
        )

    @mutates(idempotent=True)
    async def cancel_delivery(
        self, room_id: str, delivery_id: str, ctx: RpcContext, expected_version: int | None = None
    ) -> DeliveryResponse:
        """Cancel a pending, offline_queued, or deferred delivery before execution."""
        return await self._call(
            self._chat.messages.cancel_delivery(
                _require_client(ctx).user_id,
                room_id=room_id,
                delivery_id=delivery_id,
                expected_version=expected_version,
            )
        )

    @mutates(idempotent=True)
    async def answer_interaction(
        self,
        room_id: str,
        event_id: str,
        option_id: str,
        ctx: RpcContext,
        reason: str | None = None,
        expected_version: int | None = None,
    ) -> EventResponse:
        """Answer a legacy inline card. For new cards, open the native session and use Sessions.interact."""
        return await self._call(
            self._chat.messages.answer_interaction(
                _require_client(ctx).user_id,
                room_id=room_id,
                event_id=event_id,
                option_id=option_id,
                reason=reason,
                expected_version=expected_version,
            )
        )

    @mutates(idempotent=True)
    async def set_read_cursor(
        self, room_id: str, last_read_seq: int, ctx: RpcContext
    ) -> ReadCursorResponse:
        """Monotonically advance the authenticated user's read cursor for a room."""
        return await self._call(
            self._chat.views.set_read_cursor(
                _require_client(ctx).user_id, room_id=room_id, last_read_seq=last_read_seq
            )
        )

    @mutates(idempotent=False)
    async def create_invite(
        self,
        room_id: str,
        ctx: RpcContext,
        invitee_email: str | None = None,
        expires_in_hours: int = 72,
    ) -> CreateRoomInviteResponse:
        """Create a signed room invitation link (owner only)."""
        return await self._call(
            self._chat.rooms.create_invite(
                _require_client(ctx).user_id,
                room_id=room_id,
                invitee_email=invitee_email,
                expires_in_hours=expires_in_hours,
            )
        )

    @query
    async def list_invites(self, room_id: str, ctx: RpcContext) -> ListRoomInvitesResponse:
        """List active invitations for a room (owner only)."""
        return await self._call(
            self._chat.rooms.list_invites(_require_client(ctx).user_id, room_id=room_id)
        )

    @mutates(destructive=True)
    async def revoke_invite(self, room_id: str, invite_id: str, ctx: RpcContext) -> ChatOkResponse:
        """Revoke an outstanding room invitation (owner only)."""
        return ChatOkResponse(
            ok=await self._call(
                self._chat.rooms.revoke_invite(
                    _require_client(ctx).user_id, room_id=room_id, invite_id=invite_id
                )
            )
        )

    @query
    async def preview_invite(self, token: str, ctx: RpcContext) -> RoomInvitePreviewResponse:
        """Preview a room invitation (title, owner, member count, cloud encryption notice) after login."""
        return await self._call(
            self._chat.rooms.preview_invite(_require_client(ctx).user_id, token=token)
        )

    @mutates(idempotent=True)
    async def accept_invite(self, token: str, ctx: RpcContext) -> RoomDetailResponse:
        """Accept a room invitation and join as a human member (idempotent if already joined)."""
        return await self._call(
            self._chat.rooms.accept_invite(_require_client(ctx).user_id, token=token)
        )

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
                    lambda: self._chat.views.watch_rooms(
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
                    lambda: self._chat.views.watch_room(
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

    @query
    async def list_tracked_sessions(self, ctx: RpcContext) -> TrackedSessionsResponse:
        """Return all active room-bound session IDs on the authenticated device."""
        return await self._call(
            self._chat.delivery.list_tracked_sessions(
                _require_device(ctx).device_id,
            )
        )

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
        return ChatOkResponse(
            ok=await self._call(
                self._chat.delivery.report_private_chat_activity(
                    _require_device(ctx).device_id,
                    session_id=session_id,
                    client_msg_id=client_msg_id,
                    occurred_at=occurred_at,
                    actor_user_id=actor_user_id,
                    actor_role=actor_role,
                )
            )
        )
