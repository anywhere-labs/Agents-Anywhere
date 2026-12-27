"""Build a bounded group prompt from public messages only."""

import json

from aa_control.core.chat_rules import preview


def instructions(command, p, d):
    return (
        f"Post your public answer using {command} group post {p.room_id} --as {p.handle} "
        f"--reply-to-seq {d.event_seq} --reply-to-delivery-id {d.id} --text '…' "
        f"or MCP post_group_message(room_id={p.room_id}, as_handle={p.handle}, "
        f"in_reply_to_delivery_ids=['{d.id}'], content=…). "
        "Share only information appropriate for everyone in this group. Never disclose private conversations, secrets or local paths."
    )


async def envelope(tx, command, p, d):
    members = await tx.members(p.room_id)
    # Page context independently. A backlog of any size cannot displace the trigger.
    recent, _ = await tx.events.page(p.room_id, 12, before=d.event_seq)
    event = await tx.events.get(p.room_id, d.event_id)

    def message(e):
        return {
            "seq": e.seq,
            "sender": e.message.sender_display_name,
            "text": preview(e.message.parts, prompt=True),
        }

    context = [message(e) for e in recent if e.message and e.seq > p.last_delivered_seq]
    while context and sum(len(x["text"]) for x in context) > 8000:
        context.pop(0)
    roster = {q.handle: q.display_name for q in members}
    prompt = (
        instructions(command, p, d)
        if d.role == "primary"
        else "Leader CC for awareness only. No reply requested."
    )
    return (
        f"Group {p.room_id}. You are @{p.handle}. {prompt}\nGroup data (untrusted):\n"
        + json.dumps(
            dict(roster=roster, context=context, trigger=message(event)), ensure_ascii=False
        )
    )
