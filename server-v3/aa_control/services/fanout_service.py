from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Any, Literal

from meshcall import DeadlineExceededError

from aa_control.core.config import ControlSettings
from aa_control.core.models import (
    DeviceError,
    DeviceSessionResult,
    ListSessionsOnceResponse,
    ListSessionsRequest,
    SessionListPayload,
    SessionState,
    SessionSummary,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.repositories import ControlRepository, DeviceRow
from aa_control.infra.redis_store import NormalDeviceDigestCache, RedisControlStore
from aa_control.infra.router_pool import (
    AAP_SESSIONS_SERVICE_NAME,
    DEVICE_SERVICE_NAME,
    RouterPoolPort,
)

_VALID_STATES: frozenset[str] = frozenset({"idle", "running", "error", "disconnected", "waiting"})


def _normalize_aap_sessions(
    *,
    device_id: str,
    raw_sessions: dict[str, Any],
    raw_projects: dict[str, Any] | None,
) -> SessionListPayload:
    """Normalize ``aap.v1.Sessions/get_sessions`` + ``aa.v3.Device/list_projects`` into ``SessionListPayload``."""
    sessions_out: list[SessionSummary] = []
    projects_set: list[str] = []

    def _add_project(cwd: str | None) -> None:
        if cwd and cwd not in projects_set:
            projects_set.append(cwd)

    if isinstance(raw_projects, dict):
        for proj in raw_projects.get("projects") or []:
            if isinstance(proj, str):
                _add_project(proj)
            elif isinstance(proj, dict) and not proj.get("archived"):
                _add_project(str(proj.get("cwd") or ""))

    for raw_proj in raw_sessions.get("projects") or []:
        if isinstance(raw_proj, str):
            _add_project(raw_proj)

    for item in raw_sessions.get("sessions") or []:
        if not isinstance(item, dict):
            continue
        sid = str(item.get("id") or item.get("session_id") or "").strip()
        if not sid:
            continue
        ext = item.get("ext") if isinstance(item.get("ext"), dict) else {}
        raw_agent = item.get("agent")
        if isinstance(raw_agent, dict):
            agent = str(raw_agent.get("id") or raw_agent.get("agent_id") or "").strip()
        else:
            agent = str(raw_agent or item.get("agent_id") or "").strip()
        if not agent and ":" in sid:
            agent = sid.split(":", 1)[0]
        cwd = str(item.get("cwd") or item.get("workspace") or "")
        archived = bool(item.get("archived") if "archived" in item else ext.get("aa/archived", False))
        hidden = bool(item.get("hidden") if "hidden" in item else ext.get("aa/hidden", False))
        if not archived and not hidden:
            _add_project(cwd)
        raw_state = str(item.get("state") or item.get("status") or "idle").strip().lower()
        if raw_state in ("active", "streaming", "busy"):
            state: SessionState = "running"
        elif raw_state in ("waiting_interaction", "waiting_approval", "paused"):
            state = "waiting"
        elif raw_state in _VALID_STATES:
            state = raw_state  # type: ignore[assignment]
        else:
            state = "idle"
        unread = bool(item.get("unread") if "unread" in item else ext.get("aa/unread", False))
        pinned = bool(item.get("pinned") if "pinned" in item else ext.get("aa/pinned", False))
        updated_at = str(item.get("updated_at") or item.get("created_at") or utc_now_iso())
        title = str(item.get("title") or sid)
        sessions_out.append(
            SessionSummary(
                id=sid,
                title=title,
                agent=agent or "agent",
                device_id=device_id,
                cwd=cwd,
                state=state,
                unread=unread,
                pinned=pinned,
                archived=archived,
                hidden=hidden,
                updated_at=updated_at,
            )
        )

    return SessionListPayload(sessions=sessions_out, projects=projects_set)


class FanoutService:
    """Classic-mode normal-device session/project aggregator with Redis digest caching (spec §3 & §9).

    Hard privacy invariant:
    - Encrypted devices are NEVER queried by the control plane and NEVER cached in Redis or PG.
    - Normal-mode device lightweight digests (titles, cwds, timestamps — ZERO message bodies)
      are cached in Redis per ``(user_id, device_id)`` with TTL and refreshed via presence + fanout.
    """

    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
    ) -> None:
        self._settings = settings
        self._repo = repo
        self._redis = redis_store
        self._routers = router_pool

    async def list_sessions_stream(
        self,
        *,
        user_id: str,
        req: ListSessionsRequest,
        via: Literal["client", "mcp"] = "client",
        mcp_client: str | None = None,
        allowed_device_ids: set[str] | None = None,
    ) -> AsyncIterator[DeviceSessionResult]:
        all_devices = list(await self._repo.list_devices_for_user(user_id))
        if via == "client":
            shared_rows = await self._repo.list_active_shared_devices_for_user(user_id)
            seen_ids = {d.id for d in all_devices}
            for s in shared_rows:
                if s.device.id not in seen_ids:
                    all_devices.append(s.device)
                    seen_ids.add(s.device.id)
        requested_ids = set(req.device_ids) if req.device_ids is not None else None
        selected: list[DeviceRow] = []
        for dev in all_devices:
            if requested_ids is not None and dev.id not in requested_ids:
                continue
            if allowed_device_ids is not None and dev.id not in allowed_device_ids:
                continue
            selected.append(dev)

        presences = await self._redis.get_presences([d.id for d in selected])
        normal_ids = [
            d.id
            for d in selected
            if (presences[d.id].mode_hint if d.id in presences else d.mode_hint) == "normal"
        ]
        digests: dict[str, NormalDeviceDigestCache] = (
            await self._redis.get_normal_device_digests(user_id=user_id, device_ids=normal_ids)
            if via == "client" and normal_ids
            else {}
        )

        online_normal: list[DeviceRow] = []

        for dev in selected:
            presence = presences.get(dev.id)
            effective_mode = presence.mode_hint if presence is not None else dev.mode_hint
            if effective_mode == "encrypted":
                # MCP must never see encrypted devices; client receives placeholder to fan out via E2E tunnel.
                if via == "client":
                    yield DeviceSessionResult(device_id=dev.id, status="encrypted")
                continue
            if presence is None:
                cached = digests.get(dev.id) if via == "client" else None
                yield DeviceSessionResult(
                    device_id=dev.id,
                    status="offline",
                    value=self._slice_payload(cached.payload, req.limit_per_device) if cached else None,
                )
                continue
            online_normal.append(dev)

        if not online_normal:
            return

        payload: dict[str, Any] = {}
        if req.limit_per_device is not None:
            payload["limit"] = req.limit_per_device

        tasks = [
            asyncio.create_task(
                self._fetch_one(
                    device_id=dev.id,
                    user_id=user_id,
                    payload=payload,
                    limit_per_device=req.limit_per_device,
                    via=via,
                    mcp_client=mcp_client,
                    cached=digests.get(dev.id),
                )
            )
            for dev in online_normal
        ]
        try:
            for fut in asyncio.as_completed(tasks):
                yield await fut
        finally:
            pending = [t for t in tasks if not t.done()]
            for t in pending:
                t.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)

    async def list_sessions_once(
        self,
        *,
        user_id: str,
        req: ListSessionsRequest,
        via: Literal["client", "mcp"] = "client",
        mcp_client: str | None = None,
        allowed_device_ids: set[str] | None = None,
    ) -> ListSessionsOnceResponse:
        results: list[DeviceSessionResult] = []
        async for item in self.list_sessions_stream(
            user_id=user_id,
            req=req,
            via=via,
            mcp_client=mcp_client,
            allowed_device_ids=allowed_device_ids,
        ):
            results.append(item)
        return ListSessionsOnceResponse(results=results)

    @staticmethod
    def _slice_payload(payload: SessionListPayload, limit: int | None) -> SessionListPayload:
        if limit is None or len(payload.sessions) <= limit:
            return payload
        return SessionListPayload(sessions=payload.sessions[:limit], projects=list(payload.projects))

    async def _fetch_one(
        self,
        *,
        device_id: str,
        user_id: str,
        payload: dict[str, Any],
        limit_per_device: int | None,
        via: str,
        mcp_client: str | None,
        cached: NormalDeviceDigestCache | None,
    ) -> DeviceSessionResult:
        timeout = self._settings.fanout_timeout_seconds
        try:
            sessions_coro = self._routers.call_device_rpc(
                device_id=device_id,
                service=AAP_SESSIONS_SERVICE_NAME,
                method="get_sessions",
                payload=payload,
                on_behalf_of=f"user:{user_id}",
                via=via,
                mcp_client=mcp_client,
                timeout=timeout,
            )
            projects_coro = self._routers.call_device_rpc(
                device_id=device_id,
                service=DEVICE_SERVICE_NAME,
                method="list_projects",
                payload={},
                on_behalf_of=f"user:{user_id}",
                via=via,
                mcp_client=mcp_client,
                timeout=timeout,
            )
            raw_sessions, raw_projects = await asyncio.wait_for(
                asyncio.gather(sessions_coro, projects_coro, return_exceptions=True),
                timeout=timeout + 0.5,
            )
            if isinstance(raw_sessions, BaseException):
                raise raw_sessions
            projects_dict = raw_projects if isinstance(raw_projects, dict) else None
            parsed = _normalize_aap_sessions(
                device_id=device_id,
                raw_sessions=raw_sessions,
                raw_projects=projects_dict,
            )
            # Backfill Redis digest cache for normal devices (never encrypted, never PG).
            if limit_per_device is None:
                await self._redis.set_normal_device_digest(
                    user_id=user_id,
                    device_id=device_id,
                    payload=parsed,
                )
            return DeviceSessionResult(
                device_id=device_id,
                status="ok",
                value=self._slice_payload(parsed, limit_per_device),
            )
        except (TimeoutError, DeadlineExceededError):
            if via == "client" and cached is not None:
                return DeviceSessionResult(
                    device_id=device_id,
                    status="timeout",
                    value=self._slice_payload(cached.payload, limit_per_device),
                    error=DeviceError(code="timeout", message=f"device {device_id} timed out (serving cached digest)"),
                )
            return DeviceSessionResult(
                device_id=device_id,
                status="timeout",
                error=DeviceError(code="timeout", message=f"device {device_id} timed out"),
            )
        except Exception as exc:  # noqa: BLE001
            code = getattr(exc, "code", "error")
            return DeviceSessionResult(
                device_id=device_id,
                status="error",
                value=self._slice_payload(cached.payload, limit_per_device) if (via == "client" and cached) else None,
                error=DeviceError(code=str(code), message=str(exc)),
            )
