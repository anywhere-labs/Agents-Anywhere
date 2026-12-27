"""One composition point for the chat application."""

from aa_control.core.chat_rules import Change

from .artifacts import Artifacts
from .delivery import DeliveryWorker
from .messages import Messages
from .ports import Context
from .rooms import Rooms
from .views import Views


class ChatService:
    def __init__(self, ctx: Context):
        self.ctx = ctx
        self.views = Views(ctx)
        self.artifacts = Artifacts(ctx)
        self.rooms = Rooms(ctx, self.views)
        self.delivery = DeliveryWorker(ctx)
        self.messages = Messages(ctx, self.delivery)

    async def notify_device_access_changed(self, user_id, device_id):
        for rid in {p.room_id for p in await self.ctx.device_members(device_id)}:
            await self.ctx.notify([user_id], Change(room_id=rid, acl=True))

    async def notify_pin_changed(self, user_id):
        rooms = {}
        async with self.ctx.db.transaction() as tx:
            for rid, uid in await tx.pin_audience(user_id):
                rooms.setdefault(rid, set()).add(uid)
        for rid, audience in rooms.items():
            await self.ctx.notify(audience, Change(room_id=rid, acl=True))
