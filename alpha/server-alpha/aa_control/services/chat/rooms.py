"""Membership, authorization, invitation and room policy commands."""

from __future__ import annotations

import secrets
import time
from urllib.parse import urlencode

from aa_control.core import chat_models as m
from aa_control.core.auth import generate_opaque_token, hash_secret_digest
from aa_control.core.chat_rules import DeviceError, clean, fingerprint, handle_for, member_by_id
from aa_control.core.errors import (
    ConflictError,
    ControlError,
    DeviceOfflineError,
    ForbiddenError,
    NotFoundError,
    ValidationError,
)
from aa_control.core.utc import unix_ms_to_iso, utc_now_iso

from .ports import Context
from .views import Views, viewer


def human_name(user):
    return (user.display_name or "成员").strip()[:32] or "成员"


def invite_view(row):
    return m.RoomInviteView(
        invite_id=row.id,
        room_id=row.room_id,
        invitee_email=row.invitee_email,
        expires_at=unix_ms_to_iso(row.expires_at * 1000),
        created_at=row.created_at,
        accepted_at=row.accepted_at,
        revoked_at=row.revoked_at,
    )


async def system(tx, ch, kind, text):
    e = await tx.events.append(ch.room_id, "system", m.SystemPayload(system_type=kind, text=text))
    ch.events.append(e.id)


class Rooms:
    def __init__(self, ctx: Context, views: Views):
        self.ctx = ctx
        self.views = views

    async def get_eligibility(self, user_id, device_id=None, session_id=None, local_only=False):
        if local_only:
            return m.Eligibility(allowed=False, reason="aa.chat.v1.cloud_only")
        try:
            await self.ctx.allowed(user_id)
            if device_id:
                async with self.ctx.db.transaction() as tx:
                    await tx.admission(user_id, device_id, require_cli=True)
                    if session_id and (agents := await tx.agents(device_id, session_id)):
                        rid = agents[0].room_id
                        try:
                            await tx.member(rid, user_id)
                        except NotFoundError:
                            rid = None
                        return m.Eligibility(
                            allowed=False,
                            reason=m.ERR_SESSION_ALREADY_IN_ROOM,
                            existing_room_id=rid,
                        )
                if not await self.ctx.online(device_id):
                    return m.Eligibility(allowed=False, reason=m.ERR_DEVICE_OFFLINE)
        except ControlError as exc:
            return m.Eligibility(allowed=False, reason=exc.code)
        return m.Eligibility(allowed=True)

    async def _probe(self, uid, ref, *, check_bound=False):
        eligibility = await self.get_eligibility(
            uid, ref.device_id, ref.session_id if check_bound else None
        )
        if eligibility.reason == m.ERR_SESSION_ALREADY_IN_ROOM:
            raise ConflictError("session already bound", code=eligibility.reason)
        if not eligibility.allowed:
            if eligibility.reason == m.ERR_DEVICE_OFFLINE:
                raise DeviceOfflineError("device offline")
            raise ForbiddenError("device unavailable", code=eligibility.reason)
        if not ref.session_id.strip():
            raise ValidationError("session_id is required")
        try:
            return await self.ctx.device.probe(ref.device_id, uid, ref.session_id)
        except DeviceError as exc:
            if exc.code == "method_not_found":
                raise ValidationError(
                    "请升级目标设备的 Connector 后重试", code=m.ERR_CONNECTOR_UPGRADE_REQUIRED
                ) from exc
            if exc.code in ("permission_denied", "mcp_disabled"):
                raise ForbiddenError(
                    "device unavailable", code=m.ERR_DEVICE_PERMISSION_REQUIRED
                ) from exc
            if exc.code == "offline":
                raise DeviceOfflineError("device offline") from exc
            raise ValidationError(
                "session probe failed", code=f"aa.chat.v1.probe_{exc.code}"
            ) from exc

    async def _bind(self, tx, rid, uid, ref, info, taken, **request):
        dev = await tx.admission(uid, ref.device_id, require_cli=True)
        label = (
            clean(ref.display_name)
            if ref.display_name is not None
            else clean((info.title.strip() or info.agent_name)[:32])
        )
        alias = handle_for(label, taken, ref.handle)
        taken.add(alias)
        return await tx.add(
            rid,
            kind="agent",
            handle=alias,
            display_name=label,
            device_id=ref.device_id,
            device_name=dev.name,
            device_color=dev.color,
            session_id=info.id,
            agent_id=info.agent_id,
            agent_name=info.agent_name,
            cwd=info.cwd,
            subject_owner_user_id=dev.user_id,
            added_by_user_id=uid,
            **request,
        )

    async def create_room(
        self,
        user_id,
        title,
        kind="group",
        busy_delivery_policy="queue",
        initial_agent_sessions=(),
        client_request_id=None,
    ):
        await self.ctx.allowed(user_id)
        title = clean(title, 120)
        refs = list(initial_agent_sessions or [])
        if len({(r.device_id, r.session_id) for r in refs}) != len(refs):
            raise ConflictError("duplicate session", code=m.ERR_SESSION_ALREADY_IN_ROOM)
        digest = fingerprint(title, kind, busy_delivery_policy, [r.model_dump() for r in refs])
        if client_request_id is not None:
            client_request_id = clean(client_request_id, 128)
            async with self.ctx.db.transaction() as tx:
                existing = await tx.replay(user_id, client_request_id, digest)
            if existing:
                return await self.views.get_room(user_id, existing)
        owner = await self.ctx.accounts.get_user_by_id(user_id)
        name = human_name(owner)
        alias = handle_for(name, set(), prefix="u")
        try:
            infos = [await self._probe(user_id, r, check_bound=True) for r in refs]
        except ConflictError:
            # A parallel request with the same key may have committed during the probes.
            async with self.ctx.db.transaction() as tx:
                existing = await tx.replay(user_id, client_request_id, digest)
            if existing:
                return await self.views.get_room(user_id, existing)
            raise
        rid = "rm_" + secrets.token_hex(12)
        async with self.ctx.write(rid, creator=user_id) as (tx, ch):
            await tx.pin(user_id)
            existing = await tx.replay(user_id, client_request_id, digest)
            if existing:
                rid = existing
            else:
                await tx.create(
                    id=rid,
                    title=title,
                    kind=kind,
                    owner_user_id=user_id,
                    busy_delivery_policy=busy_delivery_policy,
                    client_request_id=client_request_id,
                    request_hash=digest,
                )
                await tx.add(
                    rid,
                    kind="human",
                    role="owner",
                    display_name=name,
                    handle=alias,
                    user_id=user_id,
                    avatar_url=owner.avatar,
                )
                taken = {alias}
                for ref, info in zip(refs, infos, strict=True):
                    await self._bind(tx, rid, user_id, ref, info, taken)
                await system(tx, ch, "room_created", f"{name} 创建了群聊「{title}」")
                await tx.events.cursor(rid, user_id, 1)
                ch.roster = True
        return await self.views.get_room(user_id, rid)

    async def add_agent_participant(
        self,
        user_id,
        room_id,
        device_id,
        session_id,
        handle=None,
        display_name=None,
        client_request_id=None,
    ):
        ref = m.AgentSessionRef(
            device_id=clean(device_id, 256),
            session_id=clean(session_id, 1024),
            handle=handle,
            display_name=display_name,
        )
        digest = fingerprint(ref.model_dump())
        if client_request_id is not None:
            client_request_id = clean(client_request_id, 128)
        async with self.ctx.db.transaction(room_id) as tx:
            await tx.member(room_id, user_id)
            await tx.admission(user_id, device_id, require_cli=True)
            pid = await tx.replay(user_id, client_request_id, digest, room_id)
        info = await self._probe(user_id, ref) if not pid else None
        async with self.ctx.write(room_id) as (tx, ch):
            actor = await tx.member(room_id, user_id)
            pid = await tx.replay(user_id, client_request_id, digest, room_id)
            if not pid:
                taken = {p.handle for p in await tx.members(room_id)}
                pid = await self._bind(
                    tx,
                    room_id,
                    user_id,
                    ref,
                    info,
                    taken,
                    client_request_id=client_request_id,
                    request_hash=digest,
                )
                await tx.change(room_id, roster=True)
                ch.roster = True
                ch.members.append(pid)
                p = member_by_id(await tx.members(room_id), pid)
                await system(
                    tx,
                    ch,
                    "participant_joined",
                    f"{actor.display_name} 将 {p.display_name} 加入群聊",
                )
            v = await viewer(tx, room_id, user_id)
            return m.ParticipantResponse(
                room=v.room, participant=v.participant(member_by_id(v.members.values(), pid))
            )

    async def update_participant(
        self,
        user_id,
        room_id,
        participant_id,
        display_name=None,
        handle=None,
        expected_roster_version=None,
    ):
        async with self.ctx.write(room_id) as (tx, ch):
            v = await viewer(tx, room_id, user_id)
            p = member_by_id(v.members.values(), participant_id)
            if p.id not in v.caps().editable_participant_ids:
                raise ForbiddenError("cannot edit this member")
            name = clean(display_name) if display_name is not None else p.display_name
            alias = (
                handle_for(name, {q.handle for q in v.members.values() if q.id != p.id}, handle)
                if handle is not None
                else p.handle
            )
            if (name, alias) != (p.display_name, p.handle):
                if (
                    expected_roster_version is not None
                    and expected_roster_version != v.room.roster_version
                ):
                    raise ConflictError("roster changed", code="aa.chat.v1.roster_conflict")
                p.display_name, p.handle = name, alias
                await tx.change_member(p.id, display_name=name, handle=alias)
                v.room = await tx.change(room_id, roster=True)
                ch.roster = True
                ch.members.append(p.id)
            return m.ParticipantResponse(room=v.room, participant=v.participant(p))

    async def update_room(self, user_id, room_id, title=None, archived=None):
        async with self.ctx.write(room_id) as (tx, ch):
            await tx.member(room_id, user_id, owner=True)
            changes = {}
            if title is not None:
                changes["title"] = clean(title, 120)
            if archived is not None:
                changes["archived_at"] = utc_now_iso() if archived else None
            ch.room = True
            return m.RoomResponse(room=await tx.change(room_id, **changes))

    async def update_orchestration(
        self,
        user_id,
        room_id,
        leader_participant_id=None,
        clear_leader=False,
        busy_delivery_policy=None,
        paused=None,
        max_auto_hops=None,
        reset_auto_hops=False,
        nudge_policy=None,
    ):
        changes = {
            k: v
            for k, v in dict(
                leader_participant_id=leader_participant_id,
                busy_delivery_policy=busy_delivery_policy,
                max_auto_hops=max_auto_hops,
                nudge_policy=nudge_policy,
            ).items()
            if v is not None
        }
        if max_auto_hops is not None and not 0 <= max_auto_hops <= 1000:
            raise ValidationError("invalid hop count")
        async with self.ctx.write(room_id) as (tx, ch):
            actor = await tx.member(room_id, user_id, owner=bool(changes or clear_leader))
            old = (await tx.room(room_id)).orchestration
            if clear_leader:
                changes["leader_participant_id"] = None
            if (
                leader_participant_id is not None
                and member_by_id(await tx.members(room_id), leader_participant_id).kind != "agent"
            ):
                raise ValidationError("leader must be agent")
            if (
                changes.get("leader_participant_id", old.leader_participant_id)
                != old.leader_participant_id
            ):
                ch.roster = True
                await system(tx, ch, "leader_changed", f"{actor.display_name} 更新了组长")
            if paused is not None and paused != old.paused:
                changes.update(paused=paused, pause_reason="manual" if paused else None)
                await system(
                    tx,
                    ch,
                    "orchestration_paused" if paused else "orchestration_resumed",
                    actor.display_name + (" 暂停了自动协作" if paused else " 恢复了自动协作"),
                )
            if reset_auto_hops or paused is False:
                changes["current_auto_hops"] = 0
            ch.room = True
            return m.RoomResponse(room=await tx.change(room_id, roster=ch.roster, **changes))

    async def leave_room(self, user_id, room_id):
        return await self.remove_participant(user_id, room_id, None)

    async def remove_participant(self, user_id, room_id, participant_id):
        async with self.ctx.write(room_id) as (tx, ch):
            v = await viewer(tx, room_id, user_id)
            if participant_id is None:
                participant_id = (await tx.member(room_id, user_id)).id
            target = member_by_id(v.members.values(), participant_id)
            if target.role == "owner" or (target.user_id != user_id and not v.manage(target)):
                raise ForbiddenError("cannot remove member")
            for p in v.members.values():
                if p.id != participant_id and not (
                    target.user_id
                    and p.kind == "agent"
                    and target.user_id in (p.added_by_user_id, p.subject_owner_user_id)
                ):
                    continue
                await tx.change_member(p.id, removed_at=utc_now_iso())
                ch.members.append(p.id)
                for d in await tx.deliveries.list(room_id, pid=p.id, cancellable=True):
                    await tx.deliveries.update(
                        [d.id],
                        status="cancelled",
                        next_attempt_at=None,
                        lease_token=None,
                        lease_until=None,
                    )
                    ch.deliveries.append(d.id)
                for e in await tx.events.pending(p.id):
                    e.interaction.status = "dismissed"
                    await tx.events.interaction(e, "dismissed")
                    ch.events.append(e.id)
            leader = v.room.orchestration.leader_participant_id
            await tx.change(
                room_id, roster=True, leader_participant_id=None if leader in ch.members else leader
            )
            ch.roster = True
            await system(tx, ch, "participant_left", f"{target.display_name} 离开了群聊")
        return True

    async def delete_room(self, user_id, room_id):
        async with self.ctx.write(room_id) as (tx, ch):
            await tx.member(room_id, user_id, owner=True)
            await tx.delete(room_id)
            ch.room = True
        return True

    async def create_invite(self, user_id, room_id, invitee_email=None, expires_in_hours=72):
        if not 1 <= expires_in_hours <= 720:
            raise ValidationError("invalid expiry")
        email = invitee_email.strip().lower() if invitee_email else None
        if email and ("@" not in email or " " in email):
            raise ValidationError("invalid email")
        token = generate_opaque_token("aaginv_", 24)
        async with self.ctx.db.transaction(room_id, lock=True) as tx:
            await tx.member(room_id, user_id, owner=True)
            row = await tx.new_invite(
                room_id=room_id,
                created_by_user_id=user_id,
                token_hash=hash_secret_digest(token),
                invitee_email=email,
                expires_at=int(time.time()) + expires_in_hours * 3600,
            )
        return m.CreateRoomInviteResponse(
            invite=invite_view(row),
            token=token,
            invite_url=f"{self.ctx.origin}/groups/accept?{urlencode({'token': token})}",
        )

    async def list_invites(self, user_id, room_id):
        async with self.ctx.db.transaction(room_id) as tx:
            await tx.member(room_id, user_id, owner=True)
            return m.ListRoomInvitesResponse(
                invites=[invite_view(i) for i in await tx.invitations(room_id)]
            )

    async def revoke_invite(self, user_id, room_id, invite_id):
        async with self.ctx.db.transaction(room_id, lock=True) as tx:
            await tx.member(room_id, user_id, owner=True)
            await tx.claim(room_id, invite_id, revoked_at=utc_now_iso())
        return True

    async def _resolve(self, user_id, token):
        user = await self.ctx.accounts.get_user_by_id(user_id)
        if not user or user.disabled:
            raise ForbiddenError("account unavailable")
        async with self.ctx.db.transaction() as tx:
            row = await tx.invite(hash_secret_digest(token.strip()))
            if not row:
                raise NotFoundError("invalid invite", code=m.ERR_INVITE_INVALID)
            room = await tx.room(row.room_id)
            members = await tx.members(room.id)
            already = any(p.user_id == user_id for p in members)
            if room.archived_at or (
                not already and (row.revoked_at or row.accepted_at or row.expires_at <= time.time())
            ):
                raise ConflictError("invalid invite", code=m.ERR_INVITE_INVALID)
            if row.invitee_email and (user.email or "").lower() != row.invitee_email:
                raise ForbiddenError("email mismatch", code=m.ERR_INVITE_EMAIL_MISMATCH)
            return row, room, members, user, already

    async def preview_invite(self, user_id, token):
        i, r, members, user, already = await self._resolve(user_id, token)
        owner = next(p for p in members if p.role == "owner")
        blocked = await self.ctx.accounts.get_assistant_key_envelope(user_id) is not None
        if not blocked and r.owner_user_id != user_id:
            blocked = (
                await self.ctx.accounts.get_assistant_key_envelope(r.owner_user_id) is not None
            )
        return m.RoomInvitePreviewResponse(
            invite_id=i.id,
            room_id=r.id,
            room_title=r.title,
            owner_display_name=owner.display_name,
            participant_count=len(members),
            invitee_email=i.invitee_email,
            expires_at=invite_view(i).expires_at,
            already_member=already,
            eligibility=m.Eligibility(
                allowed=not blocked, reason="sync_pin_enabled" if blocked else None
            ),
        )

    async def accept_invite(self, user_id, token):
        await self.ctx.allowed(user_id)
        i, r, _, user, _ = await self._resolve(user_id, token)
        async with self.ctx.write(r.id) as (tx, ch):
            await tx.pin(user_id)
            await tx.pin(r.owner_user_id)
            members = await tx.members(r.id)
            if not any(p.user_id == user_id for p in members):
                if i.expires_at <= time.time() or (await tx.room(r.id)).archived_at:
                    raise ConflictError("invitation expired", code=m.ERR_INVITE_INVALID)
                await tx.claim(r.id, i.id, accepted_by_user_id=user_id, accepted_at=utc_now_iso())
                name = human_name(user)
                pid = await tx.add(
                    r.id,
                    kind="human",
                    user_id=user.id,
                    avatar_url=user.avatar,
                    handle=handle_for(name, {p.handle for p in members}, prefix="u"),
                    display_name=name,
                )
                ch.roster = True
                ch.members.append(pid)
                await tx.change(r.id, roster=True)
                await system(tx, ch, "participant_joined", f"{name} 加入了群聊")
        return await self.views.get_room(user_id, r.id)
