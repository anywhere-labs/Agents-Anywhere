"""Application boundaries. Concrete implementations are composed only by app.py."""

from __future__ import annotations

from contextlib import AbstractAsyncContextManager, asynccontextmanager
from dataclasses import dataclass
from typing import Protocol

from loguru import logger

from aa_control.core import chat_models as m
from aa_control.core.chat_rules import Acceptance, Change, Member, SessionInfo
from aa_control.core.errors import ForbiddenError


class Presence(Protocol):
    async def get_presence(self, device_id: str): ...


class Push(Protocol):
    async def notify_chat_mention(
        self, *, user_id, room_id, room_title, sender_display_name, preview_text, event_id
    ): ...


class Device(Protocol):
    async def probe(self, did, uid, sid) -> SessionInfo: ...
    async def send(self, did, uid, sid, client_id, prompt, delivery) -> Acceptance: ...
    async def interrupt(self, did, uid, sid) -> None: ...
    async def interact(self, did, uid, sid, iid, option, reason) -> None: ...


class ArtifactFiles(Protocol):
    async def read_range(
        self, object_key: str, offset: int, length: int, total: int, etag: str | None
    ) -> bytes: ...


class Accounts(Protocol):
    async def get_assistant_key_envelope(self, user_id): ...
    async def get_user_by_id(self, user_id): ...


class Notifications(Protocol):
    async def publish(self, user_ids, change: Change) -> None: ...
    def subscribe(self, uid) -> AbstractAsyncContextManager: ...


class Database(Protocol):
    def transaction(self, rid=None, *, lock=False, creator=None) -> AbstractAsyncContextManager: ...


@dataclass
class Context:
    db: Database
    accounts: Accounts
    bus: Notifications
    device: Device
    presence: Presence
    push: Push
    command: str
    origin: str
    files: ArtifactFiles | None = None

    async def allowed(self, uid):
        if await self.accounts.get_assistant_key_envelope(uid) is not None:
            raise ForbiddenError("Cloud groups are unavailable with Sync PIN", code=m.ERR_PIN)

    async def online(self, did):
        p = await self.presence.get_presence(did)
        if p and p.mode_hint != "normal":
            raise ForbiddenError("Standard protection required", code=m.ERR_DEVICE_E2EE_UNSUPPORTED)
        # During a rolling upgrade a legacy worker can refresh Redis without touching
        # the new database column. Never trust a stale positive value in that case.
        if p and p.orches_cli_installed is not True:
            raise ForbiddenError(
                "Orches CLI required on PATH", code=m.ERR_DEVICE_ORCHES_CLI_REQUIRED
            )
        return p is not None

    async def notify(self, users, change):
        try:
            await self.bus.publish(users, change)
        except Exception:
            logger.warning("Chat invalidation unavailable, recovering on resync")

    @asynccontextmanager
    async def write(self, rid, *, creator=None):
        """Publish only after commit. Include departed members so streams terminate."""
        change = Change(room_id=rid)
        async with self.db.transaction(rid, lock=True, creator=creator) as tx:
            users = {p.user_id for p in await tx.members(rid) if p.user_id}
            yield tx, change
            if not change.dirty:
                return
            if change.roster:
                users.update(p.user_id for p in await tx.members(rid) if p.user_id)
        await self.notify(users, change)

    async def device_members(self, did, sid=None):
        async with self.db.transaction() as tx:
            return await tx.agents(did, sid)

    async def require_device(self, tx, p: Member, *, require_cli=False):
        owner = await tx.admission(p.added_by_user_id, p.device_id, require_cli=require_cli)
        if p.subject_owner_user_id != owner.user_id:
            raise ForbiddenError("device ownership changed")
