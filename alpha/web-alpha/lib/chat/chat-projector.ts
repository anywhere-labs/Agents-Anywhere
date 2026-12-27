/**
 * Pure human-facing timeline projector for `aa.chat.v1.Chat`.
 *
 * Verified against cross-client golden vectors in `alpha/contracts/aa-chat-v1/projector-vectors.json`:
 * - Unbounded consecutive `private_chat` notice collapsing (no time-window cutoff; splits only on
 *   non-`private_chat` events), grouped by first-seen `actor_user_id` with deduplicated targets.
 * - Consecutive same-sender IM message bubble grouping (`single` | `first` | `middle` | `last`).
 */

import type { ChatEvent } from "./chat-types"

export type MessageGroupPosition = "single" | "first" | "middle" | "last"

export interface CollapsedNoticeTarget {
  participant_id: string
  handle: string
  display_name: string
}

export interface CollapsedNoticeActorGroup {
  actor_user_id: string
  actor_label: string
  is_self: boolean
  targets: CollapsedNoticeTarget[]
}

export interface ProjectedCollapsedNoticeRow {
  kind: "collapsed_private_chat_notice"
  event_ids: string[]
  events: ChatEvent[]
  first_seq: number
  last_seq: number
  count: number
  actor_groups: CollapsedNoticeActorGroup[]
}

export interface ProjectedMessageRow {
  kind: "message"
  event_id: string
  seq: number
  group_position: MessageGroupPosition
  event: ChatEvent
}

export interface ProjectedInteractionRow {
  kind: "interaction"
  event_id: string
  seq: number
  event: ChatEvent
}

export interface ProjectedSystemRow {
  kind: "system"
  event_id: string
  seq: number
  event: ChatEvent
}

export interface ProjectedNoticeRow {
  kind: "notice"
  event_id: string
  seq: number
  event: ChatEvent
}

export type ProjectedTimelineRow =
  | ProjectedCollapsedNoticeRow
  | ProjectedMessageRow
  | ProjectedInteractionRow
  | ProjectedSystemRow
  | ProjectedNoticeRow

function isPrivateChatNotice(ev: ChatEvent): boolean {
  return ev.kind === "notice" && ev.notice?.notice_type === "private_chat"
}

function buildCollapsedNoticeRow(
  run: readonly ChatEvent[],
  viewerUserId: string | null | undefined
): ProjectedCollapsedNoticeRow {
  const actorOrder: string[] = []
  const actorGroups = new Map<
    string,
    {
      actor_user_id: string
      actor_label: string
      is_self: boolean
      targetIds: Set<string>
      targets: CollapsedNoticeTarget[]
    }
  >()

  for (const ev of run) {
    const notice = ev.notice
    if (!notice) continue
    let group = actorGroups.get(notice.actor_user_id)
    if (!group) {
      const isSelf = Boolean(viewerUserId && notice.actor_user_id === viewerUserId)
      group = {
        actor_user_id: notice.actor_user_id,
        actor_label: isSelf ? "你" : notice.actor_display_name,
        is_self: isSelf,
        targetIds: new Set<string>(),
        targets: [],
      }
      actorGroups.set(notice.actor_user_id, group)
      actorOrder.push(notice.actor_user_id)
    }
    if (!group.targetIds.has(notice.target_participant_id)) {
      group.targetIds.add(notice.target_participant_id)
      group.targets.push({
        participant_id: notice.target_participant_id,
        handle: notice.target_handle,
        display_name: notice.target_display_name,
      })
    }
  }

  return {
    kind: "collapsed_private_chat_notice",
    event_ids: run.map((e) => e.id),
    events: [...run],
    first_seq: run[0]!.seq,
    last_seq: run[run.length - 1]!.seq,
    count: run.length,
    actor_groups: actorOrder.map((uid) => {
      const g = actorGroups.get(uid)!
      return {
        actor_user_id: g.actor_user_id,
        actor_label: g.actor_label,
        is_self: g.is_self,
        targets: g.targets,
      }
    }),
  }
}

/**
 * Project canonical monotonic room events into human-facing IM rows.
 */
export function projectHumanTimeline(
  events: readonly ChatEvent[],
  viewerUserId?: string | null
): ProjectedTimelineRow[] {
  const rows: ProjectedTimelineRow[] = []
  let i = 0

  while (i < events.length) {
    const ev = events[i]!

    // 1. Unbounded consecutive `private_chat` notice run -> single collapsible row.
    if (isPrivateChatNotice(ev)) {
      const run: ChatEvent[] = [ev]
      let j = i + 1
      while (j < events.length && isPrivateChatNotice(events[j]!)) {
        run.push(events[j]!)
        j += 1
      }
      rows.push(buildCollapsedNoticeRow(run, viewerUserId))
      i = j
      continue
    }

    // 2. Consecutive messages from the same sender -> annotate IM bubble group position.
    if (ev.kind === "message" && ev.message) {
      const senderId = ev.message.sender_participant_id
      let j = i + 1
      while (
        j < events.length &&
        events[j]!.kind === "message" &&
        events[j]!.message?.sender_participant_id === senderId
      ) {
        j += 1
      }
      const runLen = j - i
      for (let k = i; k < j; k += 1) {
        const cur = events[k]!
        let group_position: MessageGroupPosition
        if (runLen === 1) group_position = "single"
        else if (k === i) group_position = "first"
        else if (k === j - 1) group_position = "last"
        else group_position = "middle"
        rows.push({
          kind: "message",
          event_id: cur.id,
          seq: cur.seq,
          group_position,
          event: cur,
        })
      }
      i = j
      continue
    }

    // 3. Interaction / system / other notices pass through individually.
    if (ev.kind === "interaction") {
      rows.push({ kind: "interaction", event_id: ev.id, seq: ev.seq, event: ev })
    } else if (ev.kind === "system") {
      rows.push({ kind: "system", event_id: ev.id, seq: ev.seq, event: ev })
    } else {
      rows.push({ kind: "notice", event_id: ev.id, seq: ev.seq, event: ev })
    }
    i += 1
  }

  return rows
}
