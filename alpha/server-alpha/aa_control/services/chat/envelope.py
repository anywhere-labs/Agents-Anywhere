"""Content-free, channel-aware notifications. Group content is pulled explicitly."""

from xml.sax.saxutils import escape


def _attribute(value):
    return escape(str(value), {'"': "&quot;", "'": "&apos;"})


async def envelope(tx, command, p, d, room, *, nudge=False):
    role = "nudge" if nudge else d.role
    unread = await tx.events.unread_count(p)
    attrs = {
        "room": room.id,
        "title": room.title,
        "as": f"@{p.handle}",
        "role": role,
        "delivery": d.id,
        "seq": d.event_seq,
        "unread": unread,
        "after-seq": p.last_delivered_seq,
    }
    if room.has_external_humans:
        attrs["external"] = "true"
    header = " ".join(f'{k}="{_attribute(v)}"' for k, v in attrs.items())
    identity = f"你是群聊「{room.title}」的 @{p.handle}"
    identity += "。" if nudge and not unread else f"，有 {unread} 条新动态。"
    catchup = f"{command} group catchup {room.id} --as {p.handle}"
    reply = f"{command} group reply {d.id} -"
    if role == "leader_cc":
        lines = [identity + "作为组长收到抄送，无需回复。", f"如需了解进展，运行 {catchup}"]
    elif nudge:
        lines = [
            identity + "你刚在私聊完成了回复，但尚未发到群里。",
            f"请用 {reply} 从标准输入回复群组。帮助见 {command} group --help",
        ]
    else:
        lines = [
            identity + f"请用 {catchup} 查看消息、成员变更和交付物，关注第 {d.event_seq} 条请求。",
            f"完成后用 {reply} 从标准输入回复群组。帮助见 {command} group --help",
        ]
        if d.event_seq <= p.last_delivered_seq:
            lines.append(
                f"该消息已读，可用 {command} group read {room.id} --after-seq {d.event_seq - 1} -n 1 回看。"
            )
        if p.last_roster_version != room.roster_version:

            def label(q):
                if q.id == room.orchestration.leader_participant_id:
                    return f"@{q.handle} (leader)"
                return f"@{q.handle} (human)" if q.kind == "human" else f"@{q.handle}"

            lines.append("成员：" + ", ".join(label(q) for q in await tx.members(room.id)))
    if room.has_external_humans:
        lines[-1] += " 群内有外部成员，请勿透露私聊内容、命令、路径或审批详情。"
    body = escape("\n".join(lines))
    return f"<aa-group {header}>\n{body}\n</aa-group>"
