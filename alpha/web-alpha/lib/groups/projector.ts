import type { ChatEvent } from "@/lib/generated/chat"

type NoticeRow = {
  kind: "collapsed_private_chat_notice"
  event_ids: string[]
  first_seq: number
  last_seq: number
  count: number
  actor_groups: {
    actor_user_id: string
    actor_label: string
    is_self: boolean
    targets: { participant_id: string; handle: string; display_name: string }[]
  }[]
}
type Row =
  | NoticeRow
  | {
      kind: ChatEvent["kind"]
      event_id: string
      seq: number
      group_position?: "first" | "middle" | "last" | "single"
    }

export function projectHumanTimeline(
  events: ChatEvent[],
  viewerUserId?: string,
  selfLabel = "你",
  anonymousLabel = "有人"
) {
  const rows: Row[] = []
  for (const [index, event] of events.entries()) {
    const { kind, message, seq, notice } = event
    if (kind === "notice" && notice?.notice_type === "private_chat") {
      const prev = rows.at(-1)
      const row: NoticeRow =
        prev?.kind === "collapsed_private_chat_notice"
          ? prev
          : {
              kind: "collapsed_private_chat_notice",
              first_seq: seq,
              last_seq: seq,
              event_ids: [],
              count: 0,
              actor_groups: [],
            }
      if (row !== prev) rows.push(row)
      row.last_seq = seq
      row.event_ids.push(event.id)
      row.count++
      let actor = row.actor_groups.find((a) => a.actor_user_id === notice.actor_user_id)
      if (!actor) {
        const is_self = !!notice.actor_user_id && notice.actor_user_id === viewerUserId
        actor = {
          actor_user_id: notice.actor_user_id,
          is_self,
          actor_label: is_self ? selfLabel : notice.actor_user_id ? notice.actor_display_name : anonymousLabel,
          targets: [],
        }
        row.actor_groups.push(actor)
      }
      if (
        notice.target_display_name.trim() &&
        !actor.targets.some((t) => t.participant_id === notice.target_participant_id)
      ) {
        actor.targets.push({
          participant_id: notice.target_participant_id,
          handle: notice.target_handle,
          display_name: notice.target_display_name,
        })
      }
      continue
    }
    const row: Row = { kind, event_id: event.id, seq }
    if (kind === "message" && message) {
      const same = (other?: ChatEvent) =>
        other?.kind === "message" && other.message?.sender_participant_id === message.sender_participant_id
      const before = same(events[index - 1])
      const after = same(events[index + 1])
      row.group_position = before ? (after ? "middle" : "last") : after ? "first" : "single"
    }
    rows.push(row)
  }
  return rows
}
