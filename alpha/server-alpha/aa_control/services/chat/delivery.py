"""Durable room-ordered work and device-correlated execution reports."""

from __future__ import annotations

import asyncio
import secrets
import time
from datetime import datetime

from loguru import logger

from aa_control.core import chat_models as m
from aa_control.core.chat_rules import DeviceError, expired, fingerprint, member_by_id
from aa_control.core.errors import ControlError, ForbiddenError, ValidationError
from aa_control.core.utc import utc_now, utc_now_iso

from .envelope import envelope
from .ports import Context
from .rooms import system


def policy(info, d):
    if info.status == "idle":
        if not info.send:
            raise DeviceError("unsupported_capability")
        return "auto"
    if d.requested_policy == "interrupt" and d.status == "pending" and d.role == "primary":
        if not info.interrupt:
            raise DeviceError("unsupported_capability")
        return "interrupt"
    if d.requested_policy != "defer":
        if info.steer:
            return "steer"
        if info.queue:
            return "queue"
    raise DeviceError("busy")


def reason(code):
    return code if code.startswith("aa.chat.v1.") else "aa.chat.v1." + code


async def activity(tx, ch, p, state, detail=None):
    await tx.change_member(
        p.id,
        activity=state,
        activity_revision=(p.activity_revision or 0) + 1,
        activity_updated_at=utc_now_iso(),
        activity_detail=detail.model_dump_json() if detail else None,
    )
    ch.members.append(p.id)


class DeliveryWorker:
    def __init__(self, ctx: Context):
        self.ctx = ctx
        self.signal = asyncio.Event()
        self.task = None
        self.limit = asyncio.Semaphore(8)

    def start(self):
        self.task = asyncio.create_task(self._run(), name="chat-delivery")

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)

    def wake(self):
        self.signal.set()

    async def _run(self):
        while True:
            self.signal.clear()
            try:
                await self.run_once()
            except Exception:
                logger.exception("Chat sweep failed")
            try:
                await asyncio.wait_for(self.signal.wait(), timeout=3)
            except TimeoutError:
                pass

    async def run_once(self):
        async with self.ctx.db.transaction() as tx:
            jobs = await tx.deliveries.ready()

        async def process(rid, pid):
            async with self.limit:
                try:
                    await self.dispatch(rid, pid)
                except Exception:
                    logger.exception("Chat dispatch failed for {}", pid)

        await asyncio.gather(*(process(*job) for job in jobs))

    async def dispatch(self, rid, pid):
        now = int(time.time())
        lease = secrets.token_hex(12)
        async with self.ctx.write(rid) as (tx, ch):
            scheduled = await tx.deliveries.list(rid, pid=pid, scheduled=True, limit=2)
            if not scheduled:
                return
            d = scheduled[0]
            if d.next_attempt_at > now or (d.lease_until or 0) > now:
                return
            room = await tx.room(rid)
            if room.orchestration.paused or room.archived_at:
                return
            if d.last_revision or d.reply_event_id:
                # An activity frame or post survived a crashed send. Release without replay.
                await tx.deliveries.update(
                    [d.id], lease_token=None, lease_until=None, next_attempt_at=None
                )
                ch.deliveries.append(d.id)
                self.wake()
                return
            if d.dispatched_at or expired(d.expires_at, utc_now()):
                # Crash after recording send intent: wait for positive evidence, never replay blindly.
                await tx.deliveries.update(
                    [d.id],
                    status="failed" if d.dispatched_at else "expired",
                    execution_status="unknown" if d.dispatched_at else "error",
                    error_code=reason("unconfirmed" if d.dispatched_at else "expired"),
                    lease_token=None,
                    lease_until=None,
                    next_attempt_at=None,
                )
                ch.deliveries.append(d.id)
                self.wake()
                return
            p = member_by_id(await tx.members(rid), pid)
            await tx.deliveries.update([d.id], lease_token=lease, lease_until=now + 60)
        sent = False
        ack = None
        try:
            async with self.ctx.db.transaction(rid) as tx:
                await self.ctx.require_device(tx, p, require_cli=True)
            if not await self.ctx.online(p.device_id):
                raise DeviceError("offline")
            target = (p.device_id, p.added_by_user_id, p.session_id)
            info = await self.ctx.device.probe(*target)
            mode = policy(info, d)
            async with self.ctx.db.transaction(rid, lock=True) as tx:
                active = await tx.deliveries.list(rid, ids=[d.id])
                if not active or active[0].lease_token != lease:
                    return
                room = await tx.room(rid)
                if room.orchestration.paused or room.archived_at:
                    await tx.deliveries.update([d.id], lease_token=None, lease_until=None)
                    return
                p = member_by_id(await tx.members(rid), pid)
                await self.ctx.require_device(tx, p, require_cli=True)
                await tx.member(rid, d.initiator_id)
                if mode == "interrupt":
                    await tx.admission(d.initiator_id, p.device_id)
                roster_sent = d.role == "primary" and p.last_roster_version != room.roster_version
                sent_epoch = p.aap_epoch
                text = await envelope(tx, self.ctx.command, p, d, room)
                await tx.deliveries.update([d.id], dispatched_at=utc_now_iso())
            if mode == "interrupt":
                await self.ctx.device.interrupt(p.device_id, d.initiator_id, p.session_id)
                mode = "auto"
            sent = True
            ack = await self.ctx.device.send(*target, d.aap_client_msg_id, text, mode)
            changes = dict(
                status={"started": "delivered", "steered": "steered", "queued": "queued"}[
                    ack.outcome
                ],
                execution_status="queued" if ack.outcome == "queued" else "running",
                aap_turn_id=ack.turn_id,
                aap_item_id=ack.item_id,
                aap_queue_id=ack.queue_id,
                error_code=None,
                next_attempt_at=None,
            )
        except (DeviceError, ControlError) as exc:
            code = exc.code
            unknown = sent and code == "unknown"
            status = {
                "offline": "offline_queued",
                "busy": "deferred",
                m.ERR_DEVICE_E2EE_UNSUPPORTED: "paused_e2ee",
            }.get(code, "failed")
            changes = dict(
                status=status,
                error_code=reason(code),
                next_attempt_at=None
                if status in ("failed", "paused_e2ee")
                else int(time.time()) + (10 if status == "deferred" else 60),
                execution_status="unknown"
                if unknown
                else "error"
                if status == "failed"
                else "pending",
            )
            if not unknown:
                changes["dispatched_at"] = None
        async with self.ctx.write(rid) as (tx, ch):
            rows = await tx.deliveries.list(rid, ids=[d.id])
            if not rows or rows[0].lease_token != lease:
                return
            current = rows[0]
            if not sent:
                room = await tx.room(rid)
                if room.orchestration.paused or room.archived_at:
                    await tx.deliveries.update(
                        [d.id], lease_token=None, lease_until=None, dispatched_at=None
                    )
                    return
            # Local watch can race ahead of send(). Merge transport metadata without
            # overwriting a newer execution revision, approval or terminal result.
            if current.last_revision:
                changes = dict(next_attempt_at=None, error_code=None)
                if ack:
                    changes.update(aap_item_id=ack.item_id, aap_queue_id=ack.queue_id)
                    if ack.outcome == "steered":
                        changes["status"] = "steered"
            if current.reply_event_id:
                changes.update(
                    status="replied",
                    next_attempt_at=None,
                    error_code=None,
                    dispatched_at=current.dispatched_at,
                )
            if ack:
                p = member_by_id(await tx.members(rid), pid)
                # A queued notification also carries the roster. Never acknowledge messages
                # here or overwrite a newer catchup/epoch change that beat the send ack.
                if roster_sent and (not sent_epoch or sent_epoch == p.aap_epoch):
                    await tx.change_member(
                        pid, last_roster_version=max(p.last_roster_version, room.roster_version)
                    )
                if not current.last_revision and ack.outcome != "queued":
                    await activity(tx, ch, p, "running")
            await tx.deliveries.update([d.id], lease_until=None, lease_token=None, **changes)
            ch.deliveries.append(d.id)
        if len(scheduled) > 1 and not changes["next_attempt_at"]:
            self.wake()
        if ack and current.finished_at:
            await self._nudge(p, current)

    async def on_device_online(self, did, *, mode_hint, cli_changed=False):
        await self._presence(did, "idle" if mode_hint == "normal" else "paused_e2ee", cli_changed)

    async def on_device_mode_changed(self, did, *, mode_hint):
        await self.on_device_online(did, mode_hint=mode_hint)

    async def on_device_offline(self, did):
        await self._presence(did, "offline")

    async def _presence(self, did, state, cli_changed=False):
        members = await self.ctx.device_members(did)
        if not members:
            return
        for p in members:
            if p.activity == state or (
                state == "idle" and p.activity not in ("offline", "paused_e2ee")
            ):
                continue
            async with self.ctx.write(p.room_id) as (tx, ch):
                current = member_by_id(await tx.members(p.room_id), p.id)
                await activity(tx, ch, current, state)
                if state == "paused_e2ee":
                    await system(tx, ch, "member_paused_e2ee", "设备已开启端到端加密，成员已暂停")
                ch.acl = True
        if state == "idle":
            async with self.ctx.db.transaction() as tx:
                await tx.deliveries.awaken(did, cli_changed=cli_changed)
            self.wake()

    async def list_tracked_sessions(self, device_id):
        ids = []
        async with self.ctx.db.transaction() as tx:
            for p in await tx.agents(device_id):
                try:
                    await self.ctx.require_device(tx, p)
                except ForbiddenError:
                    continue
                ids.append(p.session_id)
        return m.TrackedSessionsResponse(device_id=device_id, tracked_session_ids=ids)

    async def report_private_chat_activity(
        self, device_id, session_id, client_msg_id, occurred_at, actor_user_id=None, actor_role=None
    ):
        if not client_msg_id or client_msg_id.startswith(("chat_msg_", "chat_nudge_")):
            return False
        for p in await self.ctx.device_members(device_id, session_id):
            async with self.ctx.write(p.room_id) as (tx, ch):
                members = await tx.members(p.room_id)
                member_by_id(members, p.id)
                await self.ctx.require_device(tx, p)
                key = "private:" + fingerprint(p.id, client_msg_id)
                if await tx.events.get(p.room_id, key=key):
                    return True
                actor = next(
                    (a for a in members if actor_user_id and a.user_id == actor_user_id), None
                )
                notice = m.NoticePayload(
                    actor_user_id=actor.user_id if actor else "",
                    actor_display_name=actor.display_name if actor else "有人",
                    actor_participant_id=actor.id if actor else None,
                    target_participant_id=p.id,
                    target_handle=p.handle,
                    target_display_name=p.display_name,
                )
                ev = await tx.events.append(p.room_id, "notice", notice, key=key)
                ch.events.append(ev.id)
        return True

    async def report_agent_activity(
        self,
        device_id,
        session_id,
        client_msg_id,
        turn_id,
        epoch,
        revision,
        phase,
        activity_detail=None,
        has_final_reply=None,
        interactions=None,
        resolved_interaction_ids=None,
    ):
        if not session_id or not client_msg_id or not turn_id or not epoch or revision < 1:
            raise ValidationError("invalid correlation")
        for p in await self.ctx.device_members(device_id, session_id):
            rid = p.room_id
            async with self.ctx.write(rid) as (tx, ch):
                p = member_by_id(await tx.members(rid), p.id)
                await self.ctx.require_device(tx, p)
                rows = await tx.deliveries.list(rid, pid=p.id, source=client_msg_id)
                if not rows:
                    return False
                d = rows[0]
                if (
                    not d.dispatched_at
                    or (d.aap_turn_id and d.aap_turn_id != turn_id)
                    or (d.aap_epoch and d.aap_epoch != epoch)
                ):
                    return False
                if d.finished_at or (d.last_revision or 0) >= revision:
                    return True
                now = utc_now_iso()
                finished = phase in ("completed", "interrupted", "error")
                waiting = phase == "waiting_approval"
                if not finished:
                    detail = activity_detail or m.ActivityDetail(phase=phase)
                    detail.started_at = d.dispatched_at
                    detail.updated_at = now
                state = (
                    "waiting"
                    if waiting
                    else "error"
                    if phase == "error"
                    else "idle"
                    if finished
                    else "running"
                )
                if await tx.deliveries.active(d):
                    await activity(tx, ch, p, state, None if finished else detail)
                    # AAP get_session has no epoch. A changed live turn epoch invalidates
                    # the roster for the next pull or primary doorbell, never the read cursor.
                    if p.aap_epoch != epoch:
                        await tx.change_member(
                            p.id,
                            aap_epoch=epoch,
                            last_roster_version=0 if p.aap_epoch else p.last_roster_version,
                        )
                status = (
                    "replied"
                    if d.reply_event_id
                    else "steered"
                    if d.status == "steered"
                    else "waiting_approval"
                    if waiting
                    else "delivered"
                )
                await tx.deliveries.update(
                    [d.id],
                    last_revision=revision,
                    execution_status=phase,
                    status=status,
                    aap_turn_id=turn_id,
                    aap_epoch=epoch,
                    has_final_reply=has_final_reply if finished else None,
                    finished_at=now if finished else None,
                    # The dispatcher owns its lease until the send result is merged.
                    next_attempt_at=d.next_attempt_at if d.lease_token else None,
                    error_code=None,
                )
                ch.deliveries.append(d.id)
                d.aap_turn_id = turn_id
                await self._interactions(
                    tx,
                    ch,
                    p,
                    d,
                    (interactions or []) if waiting else [],
                    set(resolved_interaction_ids or ()),
                )
            if (
                phase == "completed"
                and not d.lease_token
                and has_final_reply
                and not d.reply_event_id
                and d.role == "primary"
            ):
                await self._nudge(p, d)
            return True
        return False

    async def _interactions(self, tx, ch, p, d, items, resolved):
        incoming = {ix.interaction_id: ix for ix in items if ix.interaction_id not in resolved}
        for ev in await tx.events.pending(p.id):
            ix = ev.interaction
            if ix.delivery_id != d.id:
                continue
            if incoming.pop(ix.interaction_id, None) is not None:
                continue
            if ix.interaction_id in resolved:
                # Native AAP proves completion only. It never tells us which option was chosen.
                ix.status = ix.result_code = "resolved"
                ix.resolved_at = utc_now_iso()
            else:
                ix.status = "expired" if expired(ix.expires_at, utc_now()) else "dismissed"
            await tx.events.interaction(ev, ix.status)
            ch.events.append(ev.id)
        for item in incoming.values():
            key = "approval:" + fingerprint(p.id, d.aap_turn_id or d.id, item.interaction_id)
            if await tx.events.get(p.room_id, key=key):
                continue
            if item.expires_at:
                try:
                    dt = datetime.fromisoformat(item.expires_at)
                    if not dt.tzinfo:
                        raise ValueError()
                    if dt <= utc_now():
                        continue
                except ValueError as exc:
                    raise ValidationError("invalid expiry") from exc
            ix = m.InteractionPayload(
                # Old devices may still send arbitrary titles, summaries and button text.
                # Store only the safe allowlist, never a dump of the device payload.
                interaction_id=item.interaction_id,
                role=item.role,
                title=f"pending_{item.role}",
                expires_at=dt.isoformat() if item.expires_at else None,
                source_participant_id=p.id,
                delivery_id=d.id,
                device_id=p.device_id,
                session_id=p.session_id,
            )
            ev = await tx.events.append(p.room_id, "interaction", ix, key=key)
            ch.events.append(ev.id)

    async def _nudge(self, p, d):
        async with self.ctx.db.transaction(p.room_id, lock=True) as tx:
            room = await tx.room(p.room_id)
            if (
                room.orchestration.nudge_policy != "once"
                or room.orchestration.paused
                or room.archived_at
                or room.has_external_humans
            ):
                return
            current = (await tx.deliveries.list(p.room_id, ids=[d.id]))[0]
            if (
                current.reply_event_id
                or current.nudged_at
                or current.status != "delivered"
                or current.lease_token
                or not (current.aap_item_id or current.aap_queue_id)
                or current.execution_status != "completed"
                or not current.has_final_reply
                or current.role != "primary"
                or not await tx.deliveries.active(current)
            ):
                return
            p = member_by_id(await tx.members(p.room_id), p.id)
            try:
                await self.ctx.require_device(tx, p, require_cli=True)
            except ForbiddenError:
                return
            text = await envelope(tx, self.ctx.command, p, d, room, nudge=True)
            await tx.deliveries.update([d.id], nudged_at=utc_now_iso())
        try:
            await self.ctx.device.send(
                p.device_id,
                p.added_by_user_id,
                p.session_id,
                "chat_nudge_" + d.id,
                text,
                "auto",
            )
        except DeviceError:
            logger.warning("Group nudge could not be confirmed for {}", d.id)
