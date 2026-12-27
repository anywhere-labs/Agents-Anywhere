import type { Delivery, Participant } from "@/lib/generated/chat"
import type { MessageKey, Vars } from "@/lib/i18n"
import { collectArtifacts } from "./artifacts"
import type { Member, Part, Reply, RoomView, TimelineRow } from "./model"
import { projectHumanTimeline } from "./projector"
import type { RoomState } from "./reducer"

type Translate = (key: MessageKey, vars?: Vars) => string

export function replyFor(d: Delivery, member?: Member): Reply | null {
  if (
    !member?.subject?.aap_session ||
    d.role !== "primary" ||
    d.completion?.result !== "completed" ||
    d.completion.publication !== "unpublished" ||
    d.reply_event_id ||
    !d.aap_turn_id ||
    !d.aap_epoch ||
    (d.completion.turn_id && d.completion.turn_id !== d.aap_turn_id)
  )
    return null
  const can_preview = !!member.can_preview && !!d.allowed_actions?.includes("preview")
  const can_forward = !!member.can_forward && !!d.allowed_actions?.includes("forward")
  return can_preview || can_forward
    ? { delivery_id: d.id, participant_id: member.id, can_forward, can_preview }
    : null
}

const toolLabels = {
  read: "group.toolRead",
  edit: "group.toolEdit",
  write: "group.toolWrite",
  delete: "group.toolDelete",
  execute: "group.toolExecute",
  search: "group.toolSearch",
  fetch: "group.toolFetch",
  mcp: "group.tool",
  other: "group.tool",
} as const

function activity(p: Participant, t: Translate, now: number) {
  if (p.activity !== "running" && p.activity !== "waiting") return undefined
  const detail = p.activity_detail
  const start = Date.parse(detail?.started_at ?? p.activity_updated_at ?? "")
  const seconds = Math.max(0, Math.floor((now - start) / 1000))
  const elapsed = Number.isFinite(seconds)
    ? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
    : ""
  const label =
    p.activity === "waiting" || detail?.phase === "waiting_approval"
      ? t("group.pendingMember")
      : detail?.phase === "tool"
        ? t(toolLabels[detail.tool_kind ?? "other"] ?? "group.tool")
        : detail?.step
          ? t("group.steps", { count: detail.step })
          : t("group.running")
  return { label, elapsed }
}

export function toRoomView(state: RoomState, t: Translate, locale: string, now: number): RoomView {
  const { room, participants, viewer_capabilities: capabilities, events, deliveries } = state
  const config = room.orchestration
  const self = participants.find((p) => p.subject.user?.user_id === capabilities.user_id)?.id ?? ""
  const members = participants.flatMap<Member>((p) => {
    if (p.kind === "system" || p.removed_at) return []
    const device = p.subject.aap_session
    return [
      {
        id: p.id,
        display_name: p.display_name,
        handle: p.handle,
        kind: p.kind,
        subject: p.subject,
        agent: device?.agent_id,
        avatar: p.subject.user?.avatar_url ?? undefined,
        owner: p.kind === "human" && p.role === "owner",
        agent_label: [p.agent_label ?? device?.agent_name, device?.device_name].filter(Boolean).join(" · "),
        is_leader: config?.leader_participant_id === p.id,
        activity: activity(p, t, now),
        offline: p.activity === "offline",
        can_preview: !!device && p.can_preview,
        can_open_session: !!device && p.can_open_session,
        can_forward: !!device && p.can_forward,
      },
    ]
  })
  const roster = new Map(members.map((p) => [p.id, p]))
  const byId = new Map(events.map((e) => [e.id, e]))
  const byEvent = new Map<string, Delivery[]>()
  for (const d of deliveries) {
    const ds = byEvent.get(d.event_id) ?? []
    ds.push(d)
    byEvent.set(d.event_id, ds)
  }
  const all = new Map(collectArtifacts(state).map((a) => [a.id, a]))
  const list = new Intl.ListFormat(locale, { style: "short", type: "conjunction" })
  const rows: TimelineRow[] = []
  const timeline = projectHumanTimeline(events, capabilities.user_id, t("group.me"), t("group.someone"))
  for (const row of timeline) {
    if (row.kind === "collapsed_private_chat_notice") {
      const counts = new Map<string, number>()
      for (const id of row.event_ids) {
        const actor = byId.get(id)!.notice!.actor_user_id
        counts.set(actor, (counts.get(actor) ?? 0) + 1)
      }
      const labels = row.actor_groups.map((actor) => {
        const count = counts.get(actor.actor_user_id)!
        const targets = list.format(actor.targets.map((target) => target.display_name))
        const key = targets
          ? count === 1 ? "group.noticeOne" : "group.notice"
          : count === 1 ? "group.noticeAnonymousOne" : "group.noticeAnonymous"
        return t(key, { sender: actor.actor_label, targets, count })
      })
      rows.push({
        id: row.event_ids[0],
        created_at: byId.get(row.event_ids[0])!.created_at,
        kind: "notice",
        sender: "",
        label: list.format(labels),
      })
      continue
    }
    const event = byId.get(row.event_id)!
    const { id, created_at, interaction: ix, message } = event
    if (ix) {
      rows.push({
        id,
        created_at,
        kind: "interaction",
        sender: ix.source_participant_id,
        interaction: {
          ...ix,
          status: ix.status ?? "pending",
          version: ix.version ?? 0,
        },
      })
    } else if (event.system) {
      rows.push({ id, created_at, kind: "notice", sender: "", label: event.system.text })
    } else {
      const files = collectArtifacts(event, event)
      for (const file of files)
        if (file.archived) all.delete(file.id)
        else all.set(file.id, file)
      if (!message && !files.length) continue
      const sender = message?.sender_participant_id ?? files[0].participant_id
      const parts = (files.length && message?.artifact ? [] : (message?.parts ?? [])).flatMap<Part>((p) => {
        if (p.type === "text" && p.text) return [{ type: "text", text: p.text }]
        if (p.type === "mention" && p.mention)
          return [
            {
              type: "mention",
              mention: {
                participant_id: p.mention.participant_id,
                display_name:
                  p.mention.display_name ||
                  roster.get(p.mention.participant_id)?.display_name ||
                  t("group.members"),
              },
            },
          ]
        const text = p.attachment?.name ?? p.resource_ref?.label
        return text ? [{ type: "text", text: { text } }] : []
      })
      if (!files.length && !parts.length && message?.preview_text)
        parts.push({ type: "text", text: { text: message.preview_text } })
      const receipts = byEvent.get(id) ?? []
      const replies = receipts
        .map((d) => replyFor(d, roster.get(d.target_participant_id)))
        .filter((r): r is Reply => !!r)
      rows.push({
        id,
        created_at,
        kind: "message",
        sender,
        author:
          files[0]?.by && roster.has(sender)
            ? { ...roster.get(sender)!, display_name: files[0].by }
            : (roster.get(sender) ?? {
                id: sender,
                kind: message?.sender_kind ?? "agent",
                display_name: message?.sender_display_name || t("group.members"),
              }),
        parts,
        receipts,
        files,
        replies,
        forwarded: message?.forwarded_from?.display_name,
        compact: !files.length && (row.group_position === "middle" || row.group_position === "last"),
        delivered:
          receipts.length > 0 &&
          receipts.every((d) =>
            ["replied", "delivered", "queued", "steered", "waiting_approval"].includes(d.status)
          ),
      })
    }
  }
  return {
    id: room.id,
    title: room.title,
    self,
    members,
    rows,
    capabilities,
    hasEarlier: !!state.has_more_before,
    artifacts: [...all.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)),
    orchestration: {
      leader_participant_id: config?.leader_participant_id ?? undefined,
      busy_delivery_policy: config?.busy_delivery_policy ?? "queue",
      paused: config?.paused ?? false,
      nudge_policy: config?.nudge_policy ?? "manual",
    },
  }
}
