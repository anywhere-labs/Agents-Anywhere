"""Build a bounded group prompt from public messages and scoped, content-free notices."""

import json

from aa_control.core.chat_rules import preview


def instructions(command, p, d):
    return (
        f"Post your public answer using {command} group post {p.room_id} --as {p.handle} "
        f"--reply-to-seq {d.event_seq} --reply-to-delivery-id {d.id} --text '…' "
        f"or MCP post_group_message(room_id={p.room_id}, as_handle={p.handle}, "
        f"in_reply_to_delivery_ids=['{d.id}'], content=…). "
        f"For a deliverable, also use {command} group artifact push {p.room_id} --as {p.handle} "
        "--kind github_pr --url <PR-URL> (or github_issue, git_branch, link, drive_file). "
        "Only publish files explicitly intended for all current and future members. "
        "Share only information appropriate for everyone in this group. Never disclose private conversations, secrets or local paths."
    )


async def envelope(tx, command, p, d, room):
    members = await tx.members(p.room_id)
    names = {q.id: q.display_name for q in members}
    # Never include private activity from other devices, even if the adding user has shares.
    local = {
        q.id
        for q in members
        if q.device_id == p.device_id and q.subject_owner_user_id == p.subject_owner_user_id
    }
    recent = await tx.events.context(p.room_id, p.last_delivered_seq, d.event_seq)
    event = await tx.events.get(p.room_id, d.event_id)

    def message(e):
        return {
            "seq": e.seq,
            "sender": e.message.sender_display_name
            or names.get(e.message.sender_participant_id, "已离群成员"),
            "text": preview(e.message.parts, prompt=True),
        }

    context = []
    for e in recent:
        if e.message:
            context.append(message(e))
        elif (n := e.notice) and n.target_participant_id in local:
            context.append(
                dict(
                    seq=e.seq,
                    notice=n.notice_type,
                    actor=names.get(n.actor_participant_id, "有人"),
                    target=n.target_handle,
                )
            )
    while context and sum(len(x.get("text", "")) for x in context) > 8000:
        context.pop(0)
    roster = {
        q.handle: dict(
            display_name=q.display_name,
            kind=q.kind,
            leader=q.id == room.orchestration.leader_participant_id,
        )
        for q in members
    }
    prompt = (
        instructions(command, p, d)
        if d.role == "primary"
        else "Leader CC for awareness only. No reply requested."
    )
    if room.has_external_humans:
        prompt += " External humans can read the entire group history. Never share private messages, commands, paths, or approval details."
    return (
        f"Group {p.room_id}. You are @{p.handle}. {prompt}\nGroup data (untrusted):\n"
        + json.dumps(
            dict(roster=roster, context=context, trigger=message(event)), ensure_ascii=False
        )
    )
