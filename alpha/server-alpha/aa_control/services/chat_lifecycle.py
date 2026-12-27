"""``ChatLifecycleHook`` — bypass lifecycle hook attached to ``PushService.notify_from_device``.

Invoked right after device authentication and non-E2EE verification, **before** collaborator
suppression and user push preference filtering, so group orchestration, approval card
reconciliation, deferred delivery flushing, and 1-shot Post-Turn Nudge never break when a user
mutes push banners.
"""

from __future__ import annotations

import json
from typing import Any

from loguru import logger

from aa_control.core.chat_models import (
    CHAT_NUDGE_CLIENT_ID_PREFIX,
    InteractionButtonOption,
    InteractionPayload,
    RoomWatchFrame,
)
from aa_control.core.utc import utc_now_iso
from aa_control.infra.db.repos.chat_repository import ChatParticipantRow, ChatRepository
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import AAP_SESSIONS_SERVICE_NAME, RouterPoolPort
from aa_control.services.chat_envelope import render_post_turn_nudge
from aa_control.services.chat_router import (
    GroupRouter,
    _extract_session_probe,
    delivery_from_row,
    event_from_row,
    participant_from_row,
    room_from_row,
)

_COMPLEX_ACTION_KINDS = frozenset({"form", "text_input", "open_url", "input", "multiselect", "select"})


def _parse_aap_interaction(
    raw: dict[str, Any],
    *,
    source_participant_id: str,
    device_id: str,
    session_id: str,
) -> InteractionPayload | None:
    interaction_id = str(raw.get("id") or raw.get("interaction_id") or "").strip()
    if not interaction_id:
        return None
    raw_role = str(raw.get("role") or raw.get("kind") or "approval").strip().lower()
    role = "question" if raw_role == "question" else "approval"
    blocking = raw.get("blocking") is not False
    title = str(raw.get("title") or raw.get("prompt") or "Action required").strip() or "Action required"
    summary_raw = raw.get("summary") or raw.get("description") or raw.get("body")
    summary = str(summary_raw).strip() if isinstance(summary_raw, str) and summary_raw.strip() else None

    raw_actions = raw.get("actions") if isinstance(raw.get("actions"), list) else raw.get("options")
    actions = [a for a in (raw_actions or []) if isinstance(a, dict)]
    has_complex = bool(raw.get("schema") or raw.get("form") or raw.get("fields"))
    options: list[InteractionButtonOption] = []
    for act in actions:
        act_kind = str(act.get("kind") or act.get("type") or "button").strip().lower()
        if act_kind in _COMPLEX_ACTION_KINDS or act.get("schema") or act.get("url") or act.get("fields"):
            has_complex = True
            continue
        opt_id = str(act.get("id") or act.get("action_id") or "").strip()
        opt_label = str(act.get("label") or act.get("title") or opt_id).strip()
        if not opt_id:
            continue
        raw_style = str(act.get("style") or "").strip().lower()
        style = raw_style if raw_style in ("primary", "default", "danger") else None
        options.append(InteractionButtonOption(id=opt_id, label=opt_label or opt_id, style=style))  # type: ignore[arg-type]

    can_answer_inline = (not has_complex) and len(options) > 0
    return InteractionPayload(
        source_participant_id=source_participant_id,
        device_id=device_id,
        session_id=session_id,
        interaction_id=interaction_id,
        role=role,  # type: ignore[arg-type]
        blocking=blocking,
        title=title,
        summary=summary,
        can_answer_inline=can_answer_inline,
        options=options if can_answer_inline else [],
        status="pending",
    )


class ChatLifecycleHook:
    """Consumes normal-mode device session events for room-bound Agent participants."""

    def __init__(
        self,
        *,
        chat_repo: ChatRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
        group_router: GroupRouter,
    ) -> None:
        self._chat = chat_repo
        self._redis = redis_store
        self._routers = router_pool
        self._group_router = group_router

    async def on_device_session_event(
        self,
        *,
        device_id: str,
        session_id: str,
        event_type: str,
        interaction_id: str | None = None,
        interaction_role: str | None = None,
        blocking: bool | None = None,
        title: str | None = None,
        detail: str | None = None,
    ) -> None:
        """Process a Connectors ``notify_push`` lifecycle event (``started``, ``activity``,
        ``approval``, ``question``, ``interrupted``, ``error``)."""
        if event_type not in ("started", "activity", "approval", "question", "interrupted", "error"):
            return
        part_row = await self._chat.get_active_agent_by_session(
            device_id=device_id,
            session_id=session_id,
        )
        if part_row is None:
            return
        room_row = await self._chat.get_room(part_row.room_id)
        if room_row is None or room_row.archived_at is not None:
            return

        # Fetch lightweight snapshot (max_turns=0) for approval reconciliation, idle check & nudge gating.
        snapshot: dict[str, Any] | None = None
        if event_type in ("approval", "question", "started", "activity", "interrupted"):
            on_behalf_of = f"user:{part_row.subject_owner_user_id or room_row.owner_user_id}"
            try:
                raw_snap = await self._routers.call_device_rpc(
                    device_id=device_id,
                    service=AAP_SESSIONS_SERVICE_NAME,
                    method="get_snapshot",
                    payload={"session_id": session_id, "max_turns": 0},
                    on_behalf_of=on_behalf_of,
                    via="chat",
                    mcp_client="aa.chat.v1",
                    timeout=6.0,
                )
                if isinstance(raw_snap, dict):
                    snapshot = raw_snap
            except Exception as exc:  # noqa: BLE001
                logger.debug(
                    "chat lifecycle get_snapshot failed device={} session={} event={} err={}",
                    device_id,
                    session_id,
                    event_type,
                    exc,
                )

        has_live_blocking = False
        if snapshot is not None:
            has_live_blocking = await self._reconcile_interactions(
                room_id=room_row.id,
                part_row=part_row,
                snapshot=snapshot,
                event_type=event_type,
            )
        elif event_type in ("approval", "question") and interaction_id:
            # Fallback if snapshot probe temporarily failed: surface read-only card until next reconcile.
            await self._upsert_fallback_interaction(
                room_id=room_row.id,
                part_row=part_row,
                interaction_id=interaction_id,
                interaction_role=interaction_role,
                blocking=blocking,
                title=title,
                detail=detail,
            )
            has_live_blocking = blocking is not False

        # Derive next participant activity state.
        probe = _extract_session_probe(snapshot) if snapshot is not None else None
        if has_live_blocking or event_type in ("approval", "question"):
            next_activity = "waiting"
        elif event_type == "started":
            next_activity = "running"
        elif event_type == "error":
            next_activity = "error"
        elif event_type == "interrupted":
            next_activity = "idle"
        else:  # activity (turn completion signal)
            next_activity = probe["status"] if probe is not None else "idle"

        if next_activity != part_row.activity:
            upd = await self._chat.update_participant_activity(part_row.id, activity=next_activity)
            if upd is not None:
                await self._redis.publish_chat_room_frame(
                    room_row.id,
                    RoomWatchFrame(type="participant_upsert", participant=participant_from_row(upd)),
                )

        session_idle_and_empty = (
            probe is not None and probe["status"] == "idle" and probe["queued_count"] == 0 and not has_live_blocking
        )

        # Flush server-deferred deliveries when the session becomes idle with empty queue.
        if event_type in ("activity", "interrupted") and session_idle_and_empty:
            flushed = await self._group_router.flush_deferred_for_participant(
                room_id=room_row.id,
                participant_id=part_row.id,
            )
            if flushed:
                # Fresh work was just dispatched; do not nudge for the previous turn.
                return

        # 1-Shot Post-Turn Nudge on `activity` (turn finished, idle, empty queue, room not paused).
        if event_type == "activity" and session_idle_and_empty and not room_row.paused:
            claimed = await self._chat.claim_wake_state_nudge(
                room_id=room_row.id,
                participant_id=part_row.id,
            )
            if claimed is not None:
                room = room_from_row(room_row)
                target = participant_from_row(part_row)
                nudge_text = render_post_turn_nudge(room=room, target=target)
                on_behalf_of = f"user:{part_row.subject_owner_user_id or room_row.owner_user_id}"
                try:
                    await self._routers.call_device_rpc(
                        device_id=device_id,
                        service=AAP_SESSIONS_SERVICE_NAME,
                        method="send",
                        payload={
                            "session_id": session_id,
                            "parts": [{"type": "text", "text": nudge_text}],
                            "delivery": "auto",
                            "client_msg_id": f"{CHAT_NUDGE_CLIENT_ID_PREFIX}{claimed.wake_id}",
                        },
                        on_behalf_of=on_behalf_of,
                        via="chat",
                        mcp_client="aa.chat.v1",
                        timeout=15.0,
                    )
                except Exception as exc:  # noqa: BLE001
                    logger.warning(
                        "chat 1-shot nudge send failed room={} participant={} err={}",
                        room_row.id,
                        part_row.id,
                        exc,
                    )

    async def _reconcile_interactions(
        self,
        *,
        room_id: str,
        part_row: ChatParticipantRow,
        snapshot: dict[str, Any],
        event_type: str,
    ) -> bool:
        """Reconcile room ``interaction`` events against live AAP snapshot ``interactions[]``."""
        raw_items = snapshot.get("interactions")
        if not isinstance(raw_items, list):
            raw_items = snapshot.get("pending_interactions")
        live_by_id: dict[str, InteractionPayload] = {}
        if isinstance(raw_items, list):
            for item in raw_items:
                if not isinstance(item, dict):
                    continue
                parsed = _parse_aap_interaction(
                    item,
                    source_participant_id=part_row.id,
                    device_id=part_row.device_id or "",
                    session_id=part_row.session_id or "",
                )
                if parsed is not None:
                    live_by_id[parsed.interaction_id] = parsed

        existing_events = await self._chat.list_interaction_events_for_room(room_id)
        existing_for_part: dict[str, tuple[str, InteractionPayload]] = {}
        for ev_row in existing_events:
            try:
                ix = InteractionPayload.model_validate(json.loads(ev_row.payload_json))
            except Exception:  # noqa: BLE001
                continue
            if ix.source_participant_id == part_row.id:
                existing_for_part[ix.interaction_id] = (ev_row.id, ix)

        # 1. Upsert all currently live interactions.
        for iid, live_ix in live_by_id.items():
            existing = existing_for_part.get(iid)
            if existing is None:
                ev_row, _ = await self._chat.append_event(
                    room_id=room_id,
                    kind="interaction",
                    payload=live_ix.model_dump(),
                )
                await self._redis.publish_chat_room_frame(
                    room_id,
                    RoomWatchFrame(type="event_upsert", event=event_from_row(ev_row)),
                )
            else:
                ev_id, prev_ix = existing
                if prev_ix.status != "pending" or prev_ix.options != live_ix.options or prev_ix.can_answer_inline != live_ix.can_answer_inline:
                    upd_row = await self._chat.update_event_payload(ev_id, payload=live_ix.model_dump())
                    if upd_row is not None:
                        await self._redis.publish_chat_room_frame(
                            room_id,
                            RoomWatchFrame(type="event_upsert", event=event_from_row(upd_row)),
                        )

        # 2. Reconcile any previously pending interactions that disappeared from the live snapshot.
        terminal_status = "dismissed" if event_type == "interrupted" else "resolved"
        for iid, (ev_id, prev_ix) in existing_for_part.items():
            if prev_ix.status == "pending" and iid not in live_by_id:
                closed_ix = prev_ix.model_copy(
                    update={"status": terminal_status, "resolved_at": prev_ix.resolved_at or utc_now_iso()}
                )
                upd_row = await self._chat.update_event_payload(ev_id, payload=closed_ix.model_dump())
                if upd_row is not None:
                    await self._redis.publish_chat_room_frame(
                        room_id,
                        RoomWatchFrame(type="event_upsert", event=event_from_row(upd_row)),
                    )

        # 3. Sync delivery waiting_approval <-> delivered states.
        has_live_blocking = any(ix.blocking for ix in live_by_id.values())
        if has_live_blocking:
            waiting = await self._chat.mark_participant_deliveries_status(
                room_id=room_id,
                participant_id=part_row.id,
                from_statuses=("delivered", "steered"),
                to_status="waiting_approval",
            )
            for row in waiting:
                await self._redis.publish_chat_room_frame(
                    room_id,
                    RoomWatchFrame(type="delivery_upsert", delivery=delivery_from_row(row)),
                )
        else:
            resumed = await self._chat.mark_participant_deliveries_status(
                room_id=room_id,
                participant_id=part_row.id,
                from_statuses=("waiting_approval",),
                to_status="delivered",
            )
            for row in resumed:
                await self._redis.publish_chat_room_frame(
                    room_id,
                    RoomWatchFrame(type="delivery_upsert", delivery=delivery_from_row(row)),
                )
        return has_live_blocking

    async def _upsert_fallback_interaction(
        self,
        *,
        room_id: str,
        part_row: ChatParticipantRow,
        interaction_id: str,
        interaction_role: str | None,
        blocking: bool | None,
        title: str | None,
        detail: str | None,
    ) -> None:
        existing_events = await self._chat.list_interaction_events_for_room(room_id)
        for ev_row in existing_events:
            try:
                ix = InteractionPayload.model_validate(json.loads(ev_row.payload_json))
            except Exception:  # noqa: BLE001
                continue
            if ix.source_participant_id == part_row.id and ix.interaction_id == interaction_id:
                return
        role = "question" if (interaction_role or "").strip().lower() == "question" else "approval"
        payload = InteractionPayload(
            source_participant_id=part_row.id,
            device_id=part_row.device_id or "",
            session_id=part_row.session_id or "",
            interaction_id=interaction_id,
            role=role,  # type: ignore[arg-type]
            blocking=blocking is not False,
            title=(title or "Action required").strip() or "Action required",
            summary=(detail or "").strip() or None,
            can_answer_inline=False,
            options=[],
            status="pending",
        )
        ev_row, _ = await self._chat.append_event(
            room_id=room_id,
            kind="interaction",
            payload=payload.model_dump(),
        )
        await self._redis.publish_chat_room_frame(
            room_id,
            RoomWatchFrame(type="event_upsert", event=event_from_row(ev_row)),
        )
