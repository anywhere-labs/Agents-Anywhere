"""``aa.chat.v1`` model mappers and ``GroupRouter`` orchestration / delivery engine.

Invariants:
- All AAP session RPC calls use ``via="chat"`` so Connector ``DeviceGate`` authorizes active
  routing calls and wakes idle-sleeping Agents (never silent read-only ``control_plane``).
- Routed messages always carry ``client_msg_id = "chat_msg_<dlv_id>"`` (and nudges
  ``"chat_nudge_<wake_id>"``) so Connector never echoes them as human private-chat notices.
- ``interrupt`` policy is strictly human-only; Agent-originated messages requesting interrupt
  fail with ``aa.chat.v1.interrupt_human_only``.
- ``chat_wake_states`` is activated ONLY when ``role == "primary"`` AND ``accepted_delivery``
  is ``direct`` or ``steer``.
- Offline queued deliveries older than 24h expire (``expired``); remaining offline deliveries
  for the same ``(room_id, participant_id)`` merge into a single incremental envelope on reconnect.
"""

from __future__ import annotations

import json
import time
from collections.abc import Sequence
from datetime import datetime
from typing import Any

from loguru import logger
from meshcall import MeshCallError

from aa_control.core.chat_models import (
    CHAT_MSG_CLIENT_ID_PREFIX,
    ERR_DEVICE_E2EE_UNSUPPORTED,
    ERR_DEVICE_OFFLINE,
    ERR_INTERRUPT_HUMAN_ONLY,
    AapSessionSubject,
    BusyDeliveryPolicy,
    ChatEvent,
    Delivery,
    DeliveryRole,
    HumanSubject,
    InteractionPayload,
    MessagePayload,
    NoticePayload,
    OrchestrationConfig,
    Participant,
    ParticipantSubject,
    ReadCursor,
    Room,
    RoomWatchFrame,
    SystemPayload,
)
from aa_control.core.errors import DeviceOfflineError
from aa_control.infra.db.repos.chat_repository import (
    ChatDeliveryRow,
    ChatEventRow,
    ChatParticipantRow,
    ChatReadCursorRow,
    ChatRepository,
    ChatRoomRow,
)
from aa_control.infra.db.repositories import ControlRepository
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import AAP_SESSIONS_SERVICE_NAME, RouterPoolPort
from aa_control.services.chat_envelope import (
    extract_mentioned_participant_ids,
    render_group_envelope,
)

OFFLINE_DELIVERY_TTL_SECONDS = 24 * 3600


# ---------------------------------------------------------------------------
# Row -> Protocol Model Mappers (shared across ChatService / GroupRouter / Lifecycle)
# ---------------------------------------------------------------------------


def room_from_row(row: ChatRoomRow) -> Room:
    ext: dict[str, str] | None = None
    if row.ext_json:
        try:
            parsed = json.loads(row.ext_json)
            if isinstance(parsed, dict):
                ext = {str(k): str(v) for k, v in parsed.items()}
        except ValueError:
            ext = None
    return Room(
        id=row.id,
        kind=row.kind,  # type: ignore[arg-type]
        title=row.title,
        encryption="none",
        owner_user_id=row.owner_user_id,
        has_external_humans=row.has_external_humans,
        epoch=row.epoch,
        roster_version=row.roster_version,
        next_seq=row.next_seq,
        created_at=row.created_at,
        updated_at=row.updated_at,
        archived_at=row.archived_at,
        orchestration=OrchestrationConfig(
            leader_participant_id=row.leader_participant_id,
            busy_delivery_policy=row.busy_delivery_policy,  # type: ignore[arg-type]
            paused=row.paused,
            pause_reason=row.pause_reason,  # type: ignore[arg-type]
            max_auto_hops=row.max_auto_hops,
            current_auto_hops=row.current_auto_hops,
        ),
        ext=ext,
    )


def participant_from_row(row: ChatParticipantRow) -> Participant:
    if row.kind == "human":
        subject = ParticipantSubject(
            type="user",
            user=HumanSubject(
                user_id=row.user_id or "",
                email=row.email,
                avatar_url=row.avatar_url,
            ),
        )
    elif row.kind == "agent":
        subject = ParticipantSubject(
            type="aap_session",
            aap_session=AapSessionSubject(
                device_id=row.device_id or "",
                device_name=row.device_name or (row.device_id or ""),
                device_color=row.device_color,
                session_id=row.session_id or "",
                agent_id=row.agent_id or "agent",
                agent_name=row.agent_name or (row.agent_id or "Agent"),
                cwd=row.cwd,
                owner_user_id=row.subject_owner_user_id or "",
            ),
        )
    else:
        subject = ParticipantSubject(type="system")
    return Participant(
        id=row.id,
        room_id=row.room_id,
        kind=row.kind,  # type: ignore[arg-type]
        handle=row.handle,
        display_name=row.display_name,
        role=row.role,  # type: ignore[arg-type]
        subject=subject,
        activity=row.activity,  # type: ignore[arg-type]
        activity_updated_at=row.activity_updated_at,
        joined_at=row.joined_at,
        removed_at=row.removed_at,
    )


def event_from_row(row: ChatEventRow) -> ChatEvent:
    raw = json.loads(row.payload_json)
    if row.kind == "message":
        return ChatEvent(
            id=row.id,
            room_id=row.room_id,
            epoch=row.epoch,
            seq=row.seq,
            kind="message",
            created_at=row.created_at,
            client_msg_id=row.client_msg_id,
            message=MessagePayload.model_validate(raw),
        )
    if row.kind == "notice":
        return ChatEvent(
            id=row.id,
            room_id=row.room_id,
            epoch=row.epoch,
            seq=row.seq,
            kind="notice",
            created_at=row.created_at,
            client_msg_id=row.client_msg_id,
            notice=NoticePayload.model_validate(raw),
        )
    if row.kind == "interaction":
        return ChatEvent(
            id=row.id,
            room_id=row.room_id,
            epoch=row.epoch,
            seq=row.seq,
            kind="interaction",
            created_at=row.created_at,
            client_msg_id=row.client_msg_id,
            interaction=InteractionPayload.model_validate(raw),
        )
    return ChatEvent(
        id=row.id,
        room_id=row.room_id,
        epoch=row.epoch,
        seq=row.seq,
        kind="system",
        created_at=row.created_at,
        client_msg_id=row.client_msg_id,
        system=SystemPayload.model_validate(raw),
    )


def delivery_from_row(row: ChatDeliveryRow) -> Delivery:
    return Delivery(
        id=row.id,
        room_id=row.room_id,
        event_id=row.event_id,
        event_seq=row.event_seq,
        target_participant_id=row.target_participant_id,
        role=row.role,  # type: ignore[arg-type]
        requested_policy=row.requested_policy,  # type: ignore[arg-type]
        status=row.status,  # type: ignore[arg-type]
        error_code=row.error_code,
        error_message=row.error_message,
        updated_at=row.updated_at,
    )


def cursor_from_row(row: ChatReadCursorRow) -> ReadCursor:
    return ReadCursor(
        room_id=row.room_id,
        user_id=row.user_id,
        last_read_seq=row.last_read_seq,
        updated_at=row.updated_at,
    )


# ---------------------------------------------------------------------------
# AAP Snapshot Helpers
# ---------------------------------------------------------------------------


def _parse_iso_unix(iso_ts: str) -> float:
    try:
        cleaned = iso_ts.replace("Z", "+00:00")
        return datetime.fromisoformat(cleaned).timestamp()
    except ValueError:
        return time.time()


def _extract_session_probe(snapshot: dict[str, Any]) -> dict[str, Any]:
    session = snapshot.get("session") if isinstance(snapshot.get("session"), dict) else {}
    raw_status = str(session.get("status") or session.get("state") or "idle").strip().lower()
    if raw_status in ("running", "active", "streaming", "busy"):
        status = "running"
    elif raw_status in ("waiting", "waiting_interaction", "waiting_approval", "paused"):
        status = "waiting"
    elif raw_status in ("error", "failed"):
        status = "error"
    else:
        status = "idle"
    caps = session.get("capabilities") if isinstance(session.get("capabilities"), dict) else {}
    send_cap = caps.get("send") if isinstance(caps.get("send"), dict) else {}
    steer_cap = caps.get("steer") if isinstance(caps.get("steer"), dict) else {}
    queue_cap = caps.get("queue") if isinstance(caps.get("queue"), dict) else {}
    interrupt_cap = caps.get("interrupt") if isinstance(caps.get("interrupt"), dict) else {}
    steer_avail = steer_cap.get("available") is True or caps.get("steer") is True
    queue_avail = queue_cap.get("available") is True or caps.get("queue") is True
    interrupt_avail = interrupt_cap.get("available") is not False and caps.get("interrupt") is not False
    send_reason = str(send_cap.get("reason") or "").strip() or None
    read_only = (
        send_cap.get("available") is False
        and send_reason != "turn_running"
        and not steer_avail
        and not queue_avail
    )
    epoch_raw = session.get("epoch")
    session_epoch = int(epoch_raw) if isinstance(epoch_raw, int) and not isinstance(epoch_raw, bool) else 0
    queued = snapshot.get("queued_messages")
    queued_count = len(queued) if isinstance(queued, list) else 0
    return {
        "status": status,
        "read_only": read_only,
        "read_only_reason": send_reason if read_only else None,
        "steer_available": steer_avail,
        "queue_available": queue_avail,
        "interrupt_available": interrupt_avail,
        "session_epoch": session_epoch,
        "queued_count": queued_count,
    }


def _extract_accepted_delivery(send_res: dict[str, Any], default: str) -> str:
    raw = str(send_res.get("accepted_delivery") or "").strip().lower()
    if raw in ("direct", "steer", "queue", "queued"):
        return "queue" if raw == "queued" else raw
    return default


def _is_offline_exc(exc: BaseException) -> bool:
    if isinstance(exc, DeviceOfflineError):
        return True
    if isinstance(exc, MeshCallError):
        details = exc.details if isinstance(exc.details, dict) else {}
        reason = str(details.get("reason") or "")
        if reason in ("instance_unknown", "instance_offline", "instance_draining", "instance_lost"):
            return True
        if exc.code in ("unavailable", "deadline_exceeded", "device_offline"):
            return True
    return isinstance(exc, TimeoutError)


# ---------------------------------------------------------------------------
# GroupRouter
# ---------------------------------------------------------------------------


class GroupRouter:
    """Routes group messages to Agent participants, enforces hop limits, E2EE/offline states,
    busy delivery policies, two-tier prompt envelopes, and ``@human`` pushes."""

    def __init__(
        self,
        *,
        chat_repo: ChatRepository,
        control_repo: ControlRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
        push_service: Any | None = None,
    ) -> None:
        self._chat = chat_repo
        self._control = control_repo
        self._redis = redis_store
        self._routers = router_pool
        self._push = push_service

    async def dispatch_message(
        self,
        *,
        room: Room,
        event: ChatEvent,
        sender: Participant,
        participants: Sequence[Participant],
        busy_policy_override: BusyDeliveryPolicy | None = None,
        triggered_by_human: bool,
    ) -> list[Delivery]:
        """Compute routing targets per §6.1 matrix, persist deliveries, and execute them."""
        assert event.message is not None
        active = [p for p in participants if p.removed_at is None]
        by_id = {p.id: p for p in active}
        mentioned_ids = extract_mentioned_participant_ids(event.message.parts, active)

        # Notify mentioned humans via PushService (both human and agent mentions; exclude self).
        if self._push is not None:
            for pid in mentioned_ids:
                p = by_id.get(pid)
                if p is None or p.kind != "human" or p.id == sender.id:
                    continue
                target_uid = p.subject.user.user_id if p.subject.user else None
                if target_uid:
                    try:
                        await self._push.notify_chat_mention(
                            user_id=target_uid,
                            room_id=room.id,
                            room_title=room.title,
                            sender_display_name=sender.display_name,
                            preview_text=event.message.preview_text,
                            event_id=event.id,
                        )
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("chat @human push failed room={} user={} err={}", room.id, target_uid, exc)

        mentioned_agents = [
            by_id[pid]
            for pid in mentioned_ids
            if pid in by_id and by_id[pid].kind == "agent" and pid != sender.id
        ]
        orch = room.orchestration
        leader_id = orch.leader_participant_id if orch else None
        leader = by_id.get(leader_id) if leader_id else None
        if leader is not None and (leader.kind != "agent" or leader.id == sender.id):
            leader = None

        targets: list[tuple[Participant, DeliveryRole]] = []
        if triggered_by_human:
            if mentioned_agents:
                for agent in mentioned_agents:
                    targets.append((agent, "primary"))
                if leader is not None and all(a.id != leader.id for a in mentioned_agents):
                    targets.append((leader, "leader_cc"))
            elif leader is not None:
                targets.append((leader, "primary"))
        else:
            # Agent sender: ONLY explicit @mentioned Agents (never auto-CC leader).
            for agent in mentioned_agents:
                targets.append((agent, "primary"))

        if not targets:
            return []

        if orch is not None and orch.paused:
            return []

        # Atomic soft auto-hop breaker for Agent -> Agent chains.
        if not triggered_by_human and orch is not None:
            bumped_row = await self._chat.increment_auto_hops_if_below_limit(room.id)
            if bumped_row is None:
                paused_row = await self._chat.pause_room_for_auto_hop_limit(room.id)
                if paused_row is not None:
                    sys_row, _ = await self._chat.append_event(
                        room_id=room.id,
                        kind="system",
                        payload=SystemPayload(
                            system_type="auto_hop_limit_reached",
                            text=f"AI 已连续协作 {orch.max_auto_hops} 轮，已自动暂停下一跳，请点击继续。",
                            meta={"max_auto_hops": str(orch.max_auto_hops)},
                        ).model_dump(),
                    )
                    await self._redis.publish_chat_room_frame(
                        room.id,
                        RoomWatchFrame(type="room_upsert", room=room_from_row(paused_row)),
                    )
                    await self._redis.publish_chat_room_frame(
                        room.id,
                        RoomWatchFrame(type="event_upsert", event=event_from_row(sys_row)),
                    )
                return []
            await self._redis.publish_chat_room_frame(
                room.id,
                RoomWatchFrame(type="room_upsert", room=room_from_row(bumped_row)),
            )

        default_policy: BusyDeliveryPolicy = orch.busy_delivery_policy if orch else "queue"
        effective_policy: BusyDeliveryPolicy = busy_policy_override or default_policy

        created_rows: list[ChatDeliveryRow] = []
        for target_p, dlv_role in targets:
            row = await self._chat.create_delivery(
                room_id=room.id,
                event_id=event.id,
                event_seq=event.seq,
                target_participant_id=target_p.id,
                role=dlv_role,
                requested_policy=effective_policy,
                status="pending",
            )
            created_rows.append(row)

        results: list[Delivery] = []
        for row in created_rows:
            dlv = await self.execute_delivery(
                row.id,
                triggered_by_human=triggered_by_human,
                busy_policy_override=busy_policy_override,
            )
            results.append(dlv)
        return results

    async def execute_delivery(
        self,
        delivery_id: str,
        *,
        triggered_by_human: bool,
        busy_policy_override: BusyDeliveryPolicy | None = None,
    ) -> Delivery:
        """Attempt to deliver one persisted ``ChatDeliveryRow`` to its target AAP session."""
        dlv_row = await self._chat.get_delivery(delivery_id)
        if dlv_row is None:
            raise ValueError(f"delivery {delivery_id} not found")
        return (
            await self._deliver_batch(
                room_id=dlv_row.room_id,
                participant_id=dlv_row.target_participant_id,
                delivery_rows=[dlv_row],
                triggered_by_human=triggered_by_human,
                busy_policy_override=busy_policy_override,
            )
        )[0]

    async def _deliver_batch(
        self,
        *,
        room_id: str,
        participant_id: str,
        delivery_rows: Sequence[ChatDeliveryRow],
        triggered_by_human: bool,
        busy_policy_override: BusyDeliveryPolicy | None = None,
        downgrade_stale_interrupt: bool = False,
    ) -> list[Delivery]:
        """Deliver one or more (merged offline) deliveries to ``(room_id, participant_id)`` in a single send."""
        room_row = await self._chat.get_room(room_id)
        part_row = await self._chat.get_participant(participant_id)
        if room_row is None or part_row is None or part_row.removed_at is not None or part_row.kind != "agent":
            return await self._update_batch_status(delivery_rows, status="cancelled")

        room = room_from_row(room_row)
        target = participant_from_row(part_row)
        device_id = part_row.device_id or ""
        session_id = part_row.session_id or ""

        policy: BusyDeliveryPolicy = (
            busy_policy_override
            or delivery_rows[-1].requested_policy  # type: ignore[assignment]
            or (room.orchestration.busy_delivery_policy if room.orchestration else "queue")
        )
        if downgrade_stale_interrupt and policy == "interrupt":
            policy = "queue"
        if policy == "interrupt" and not triggered_by_human:
            return await self._update_batch_status(
                delivery_rows,
                status="failed",
                error_code=ERR_INTERRUPT_HUMAN_ONLY,
                error_message="interrupt delivery policy is restricted to human-triggered messages",
            )

        device = await self._control.get_device(device_id)
        if device is None:
            return await self._update_batch_status(
                delivery_rows,
                status="failed",
                error_code="device_not_found",
                error_message=f"device {device_id} no longer exists",
            )

        presence = await self._redis.get_presence(device.id)
        effective_mode = presence.mode_hint if presence is not None else device.mode_hint
        if effective_mode == "encrypted":
            await self._pause_participant_e2ee(room_row, part_row)
            return await self._update_batch_status(
                delivery_rows,
                status="paused_e2ee",
                error_code=ERR_DEVICE_E2EE_UNSUPPORTED,
                error_message="device switched to end-to-end encryption; group routing paused",
            )

        if presence is None:
            if part_row.activity != "offline":
                upd_p = await self._chat.update_participant_activity(part_row.id, activity="offline")
                if upd_p is not None:
                    await self._redis.publish_chat_room_frame(
                        room.id,
                        RoomWatchFrame(type="participant_upsert", participant=participant_from_row(upd_p)),
                    )
            return await self._update_batch_status(
                delivery_rows,
                status="offline_queued",
                error_code=ERR_DEVICE_OFFLINE,
                error_message="target device is offline; will deliver upon reconnect",
            )

        # Probe session state & AAP capabilities via active routing (`via="chat"`).
        on_behalf_of = f"user:{part_row.subject_owner_user_id or room.owner_user_id}"
        try:
            snap = await self._routers.call_device_rpc(
                device_id=device.id,
                service=AAP_SESSIONS_SERVICE_NAME,
                method="get_snapshot",
                payload={"session_id": session_id, "max_turns": 0},
                on_behalf_of=on_behalf_of,
                via="chat",
                mcp_client="aa.chat.v1",
                timeout=8.0,
            )
        except Exception as exc:  # noqa: BLE001
            if _is_offline_exc(exc):
                return await self._update_batch_status(
                    delivery_rows,
                    status="offline_queued",
                    error_code=ERR_DEVICE_OFFLINE,
                    error_message=str(exc),
                )
            return await self._update_batch_status(
                delivery_rows,
                status="failed",
                error_code=getattr(exc, "code", "probe_failed"),
                error_message=str(exc),
            )

        probe = _extract_session_probe(snap if isinstance(snap, dict) else {})
        if probe["read_only"]:
            return await self._update_batch_status(
                delivery_rows,
                status="failed",
                error_code=probe["read_only_reason"] or "session_read_only",
                error_message="target session is read-only",
            )

        # Decide AAP delivery mode (idle -> auto; running -> steer > policy fallback).
        session_busy = probe["status"] in ("running", "waiting")
        aap_delivery = "auto"
        expected_status = "delivered"
        should_interrupt = False

        if session_busy:
            if policy == "interrupt":
                if not triggered_by_human:
                    return await self._update_batch_status(
                        delivery_rows,
                        status="failed",
                        error_code=ERR_INTERRUPT_HUMAN_ONLY,
                        error_message="interrupt delivery policy is restricted to human-triggered messages",
                    )
                should_interrupt = True
                aap_delivery = "auto"
                expected_status = "delivered"
            elif policy == "defer":
                return await self._update_batch_status(delivery_rows, status="deferred", clear_error=True)
            elif probe["steer_available"]:
                aap_delivery = "steer"
                expected_status = "steered"
            elif policy == "queue":
                if probe["queue_available"]:
                    aap_delivery = "queue"
                    expected_status = "queued"
                else:
                    return await self._update_batch_status(delivery_rows, status="deferred", clear_error=True)

        # Render Full vs Delta prompt envelope covering all unseen events since last_delivered_seq.
        all_part_rows = await self._chat.list_active_participants(room.id)
        all_participants = [participant_from_row(p) for p in all_part_rows]
        max_event_seq = max(d.event_seq for d in delivery_rows)
        unseen_rows = await self._chat.list_events_since(
            room.id,
            after_seq=min(part_row.last_delivered_seq, max_event_seq - 1),
            limit=100,
        )
        envelope_events = [event_from_row(e) for e in unseen_rows if e.seq <= max_event_seq]
        if not envelope_events:
            # Always include at least the triggering event(s) on manual retry.
            fetched = [await self._chat.get_event(d.event_id) for d in delivery_rows]
            envelope_events = [event_from_row(e) for e in fetched if e is not None]

        need_full = (
            part_row.last_delivered_seq == 0
            or part_row.last_roster_version != room.roster_version
            or part_row.last_session_epoch != probe["session_epoch"]
        )
        effective_role: DeliveryRole = (
            "primary" if any(d.role == "primary" for d in delivery_rows) else "leader_cc"
        )
        prompt_text = render_group_envelope(
            room=room,
            target=target,
            participants=all_participants,
            events=envelope_events,
            role=effective_role,
            full=need_full,
        )

        if should_interrupt:
            try:
                await self._routers.call_device_rpc(
                    device_id=device.id,
                    service=AAP_SESSIONS_SERVICE_NAME,
                    method="interrupt",
                    payload={"session_id": session_id},
                    on_behalf_of=on_behalf_of,
                    via="chat",
                    mcp_client="aa.chat.v1",
                    timeout=10.0,
                )
            except Exception as exc:  # noqa: BLE001
                if _is_offline_exc(exc):
                    return await self._update_batch_status(
                        delivery_rows,
                        status="offline_queued",
                        error_code=ERR_DEVICE_OFFLINE,
                        error_message=str(exc),
                    )
                return await self._update_batch_status(
                    delivery_rows,
                    status="failed",
                    error_code=getattr(exc, "code", "interrupt_failed"),
                    error_message=str(exc),
                )

        lead_dlv = delivery_rows[-1]
        client_msg_id = f"{CHAT_MSG_CLIENT_ID_PREFIX}{lead_dlv.id}"
        try:
            send_res = await self._routers.call_device_rpc(
                device_id=device.id,
                service=AAP_SESSIONS_SERVICE_NAME,
                method="send",
                payload={
                    "session_id": session_id,
                    "parts": [{"type": "text", "text": prompt_text}],
                    "delivery": aap_delivery,
                    "client_msg_id": client_msg_id,
                },
                on_behalf_of=on_behalf_of,
                via="chat",
                mcp_client="aa.chat.v1",
                timeout=15.0,
            )
        except Exception as exc:  # noqa: BLE001
            if _is_offline_exc(exc):
                return await self._update_batch_status(
                    delivery_rows,
                    status="offline_queued",
                    error_code=ERR_DEVICE_OFFLINE,
                    error_message=str(exc),
                )
            return await self._update_batch_status(
                delivery_rows,
                status="failed",
                error_code=getattr(exc, "code", "send_failed"),
                error_message=str(exc),
            )

        accepted = _extract_accepted_delivery(
            send_res if isinstance(send_res, dict) else {},
            default="steer" if expected_status == "steered" else ("queue" if expected_status == "queued" else "direct"),
        )
        if accepted == "steer":
            final_status = "steered"
        elif accepted == "queue":
            final_status = "queued"
        else:
            final_status = "delivered"

        await self._chat.update_participant_delivery_cursors(
            part_row.id,
            last_delivered_seq=max_event_seq,
            last_roster_version=room.roster_version,
            last_session_epoch=probe["session_epoch"],
        )

        # Activate 1-shot post-turn nudge state ONLY for primary direct/steer wakes.
        if effective_role == "primary" and accepted in ("direct", "steer"):
            await self._chat.upsert_wake_state(
                room_id=room.id,
                participant_id=part_row.id,
                active_event_id=lead_dlv.event_id,
                active_event_seq=lead_dlv.event_seq,
                role="primary",
            )

        upd_part = await self._chat.update_participant_activity(part_row.id, activity="running")
        if upd_part is not None:
            await self._redis.publish_chat_room_frame(
                room.id,
                RoomWatchFrame(type="participant_upsert", participant=participant_from_row(upd_part)),
            )

        return await self._update_batch_status(
            delivery_rows,
            status=final_status,
            clear_error=True,
            requested_policy=policy if busy_policy_override else None,
        )

    async def _pause_participant_e2ee(
        self,
        room_row: ChatRoomRow,
        part_row: ChatParticipantRow,
    ) -> None:
        if part_row.activity == "paused_e2ee":
            return
        upd = await self._chat.update_participant_activity(part_row.id, activity="paused_e2ee")
        sys_row, _ = await self._chat.append_event(
            room_id=room_row.id,
            kind="system",
            payload=SystemPayload(
                system_type="member_paused_e2ee",
                text=f"@{part_row.handle} ({part_row.display_name}) 所在设备已切换为端到端加密，已自动暂停群组路由。",
                meta={"participant_id": part_row.id, "device_id": part_row.device_id or ""},
            ).model_dump(),
        )
        if upd is not None:
            await self._redis.publish_chat_room_frame(
                room_row.id,
                RoomWatchFrame(type="participant_upsert", participant=participant_from_row(upd)),
            )
        await self._redis.publish_chat_room_frame(
            room_row.id,
            RoomWatchFrame(type="event_upsert", event=event_from_row(sys_row)),
        )

    async def _update_batch_status(
        self,
        delivery_rows: Sequence[ChatDeliveryRow],
        *,
        status: str,
        error_code: str | None = None,
        error_message: str | None = None,
        clear_error: bool = False,
        requested_policy: str | None = None,
    ) -> list[Delivery]:
        out: list[Delivery] = []
        for row in delivery_rows:
            updated = await self._chat.update_delivery_status(
                row.id,
                status=status,
                error_code=error_code,
                error_message=error_message,
                clear_error=clear_error,
                requested_policy=requested_policy,
            )
            if updated is not None:
                dlv = delivery_from_row(updated)
                await self._redis.publish_chat_room_frame(
                    dlv.room_id,
                    RoomWatchFrame(type="delivery_upsert", delivery=dlv),
                )
                out.append(dlv)
        return out

    async def _batch_has_human_trigger(self, delivery_rows: Sequence[ChatDeliveryRow]) -> bool:
        for dlv in delivery_rows:
            ev_row = await self._chat.get_event(dlv.event_id)
            if ev_row is None or ev_row.kind != "message":
                continue
            try:
                if json.loads(ev_row.payload_json).get("sender_kind") == "human":
                    return True
            except ValueError:
                continue
        return False

    # ------------------------------------------------------------------
    # Device Presence / Mode Change Hooks
    # ------------------------------------------------------------------

    async def on_device_online(self, device_id: str, *, mode_hint: str) -> None:
        """Handle device reconnect: pause E2EE members or merge & flush non-expired offline deliveries."""
        if mode_hint == "encrypted":
            await self.on_device_mode_changed(device_id, mode_hint="encrypted")
            return
        agents = await self._chat.list_active_agents_for_device(device_id)
        if not agents:
            return
        now_unix = time.time()
        for agent in agents:
            if agent.activity in ("offline", "paused_e2ee"):
                upd = await self._chat.update_participant_activity(agent.id, activity="idle")
                if upd is not None:
                    await self._redis.publish_chat_room_frame(
                        agent.room_id,
                        RoomWatchFrame(type="participant_upsert", participant=participant_from_row(upd)),
                    )
            queued = await self._chat.list_deliveries_for_participant(
                agent.id,
                statuses=("offline_queued",),
            )
            if not queued:
                continue
            expired: list[ChatDeliveryRow] = []
            live: list[ChatDeliveryRow] = []
            for dlv in queued:
                if now_unix - _parse_iso_unix(dlv.created_at) > OFFLINE_DELIVERY_TTL_SECONDS:
                    expired.append(dlv)
                else:
                    live.append(dlv)
            if expired:
                await self._update_batch_status(
                    expired,
                    status="expired",
                    error_code="offline_ttl_expired",
                    error_message="offline delivery exceeded 24h TTL",
                )
            if live:
                room_row = await self._chat.get_room(agent.room_id)
                if room_row is not None and not room_row.paused:
                    from_human = await self._batch_has_human_trigger(live)
                    await self._deliver_batch(
                        room_id=agent.room_id,
                        participant_id=agent.id,
                        delivery_rows=live,
                        triggered_by_human=from_human,
                        downgrade_stale_interrupt=True,
                    )

    async def on_device_offline(self, device_id: str) -> None:
        agents = await self._chat.list_active_agents_for_device(device_id)
        for agent in agents:
            if agent.activity != "offline":
                upd = await self._chat.update_participant_activity(agent.id, activity="offline")
                if upd is not None:
                    await self._redis.publish_chat_room_frame(
                        agent.room_id,
                        RoomWatchFrame(type="participant_upsert", participant=participant_from_row(upd)),
                    )

    async def on_device_mode_changed(self, device_id: str, *, mode_hint: str) -> None:
        if mode_hint != "encrypted":
            return
        agents = await self._chat.list_active_agents_for_device(device_id)
        for agent in agents:
            room_row = await self._chat.get_room(agent.room_id)
            if room_row is None:
                continue
            await self._pause_participant_e2ee(room_row, agent)
            pending = await self._chat.list_deliveries_for_participant(
                agent.id,
                statuses=("pending", "offline_queued", "deferred"),
            )
            if pending:
                await self._update_batch_status(
                    pending,
                    status="paused_e2ee",
                    error_code=ERR_DEVICE_E2EE_UNSUPPORTED,
                    error_message="device switched to end-to-end encryption; group routing paused",
                )

    async def flush_deferred_for_participant(self, *, room_id: str, participant_id: str) -> list[Delivery]:
        """Deliver any server-deferred messages once the participant's session becomes idle."""
        room_row = await self._chat.get_room(room_id)
        if room_row is None or room_row.paused:
            return []
        deferred = await self._chat.list_deliveries_for_participant(
            participant_id,
            statuses=("deferred",),
        )
        if not deferred:
            return []
        from_human = await self._batch_has_human_trigger(deferred)
        return await self._deliver_batch(
            room_id=room_id,
            participant_id=participant_id,
            delivery_rows=deferred,
            triggered_by_human=from_human,
            downgrade_stale_interrupt=True,
        )
