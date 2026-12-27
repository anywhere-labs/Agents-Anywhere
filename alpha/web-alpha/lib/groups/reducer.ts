import { collectArtifacts } from "./artifacts"
import type {
  ChatEvent,
  Delivery,
  ListEventsResponse,
  Participant,
  RoomSnapshotPayload,
  RoomSummary,
  RoomsWatchFrame,
  RoomWatchFrame,
  ViewerRoomCapabilities,
} from "@/lib/generated/chat"

export type RoomState = RoomSnapshotPayload & {
  participants: Participant[]
  deliveries: Delivery[]
  events: ChatEvent[]
}

function replace<T extends { id: string }>(items: T[], item: T, version: (value: T) => number) {
  const index = items.findIndex((entry) => entry.id === item.id)
  if (index < 0) return [...items, item]
  if (version(items[index]) > version(item)) return items
  return items.with(index, item)
}

function protect(state: RoomState, caps: ViewerRoomCapabilities | undefined): RoomState {
  const allowed = new Set(caps?.accessible_device_ids)
  const participants = state.participants.map((p) => {
    const subject = p.subject.aap_session
    if (!subject || allowed.has(subject.device_id)) return p
    return {
      ...p,
      subject: { type: p.subject.type },
      can_open_session: false,
      can_preview: false,
      can_forward: false,
    }
  })
  const events = state.events.map((e) => {
    const ix = e.interaction
    if (!ix) return e
    const member = participants.find((p) => p.id === ix.source_participant_id)?.subject.aap_session
    if (
      ix.status === "pending" &&
      ix.can_open_interaction &&
      member &&
      ix.device_id === member.device_id &&
      ix.session_id === member.session_id &&
      ix.interaction_id
    )
      return e
    return {
      ...e,
      interaction: {
        ...ix,
        device_id: undefined,
        session_id: undefined,
        interaction_id: undefined,
        can_open_interaction: false,
        can_answer_inline: false,
        can_answer: false,
        options: [],
      },
    }
  })
  const authorized = new Set(participants.filter((p) => p.subject.aap_session).map((p) => p.id))
  const deliveries = state.deliveries.map((d) => {
    if (authorized.has(d.target_participant_id)) return d
    return {
      ...d,
      aap_turn_id: undefined,
      aap_epoch: undefined,
      allowed_actions: d.allowed_actions?.filter((a) => a !== "forward" && a !== "preview"),
      completion: d.completion ? { ...d.completion, turn_id: undefined } : d.completion,
    }
  })
  return { ...state, participants, events, deliveries }
}

const eventVersion = (e: ChatEvent) =>
  e.interaction?.version ?? (collectArtifacts(e).some((a) => a.archived) ? 1 : 0)
const deliveryVersion = (d: Delivery) => d.version ?? 0
const activityRevision = (p: Participant) => p.activity_revision ?? 0
const bySeq = (a: ChatEvent, b: ChatEvent) => a.seq - b.seq

export function mergeHistory(state: RoomState, page: ListEventsResponse): RoomState {
  // Live changes win ties with an older page, including permission reductions.
  const events = new Map(state.events.map((e) => [e.id, e]))
  const deliveries = new Map(state.deliveries.map((d) => [d.id, d]))
  for (const e of page.events ?? []) {
    const current = events.get(e.id)
    if (e.room_id === state.room.id && (!current || eventVersion(current) < eventVersion(e)))
      events.set(e.id, e)
  }
  for (const d of page.deliveries ?? []) {
    const current = deliveries.get(d.id)
    if (d.room_id === state.room.id && (!current || deliveryVersion(current) < deliveryVersion(d)))
      deliveries.set(d.id, d)
  }
  return protect(
    {
      ...state,
      events: [...events.values()].sort(bySeq),
      deliveries: [...deliveries.values()],
      has_more_before: page.has_more,
    },
    state.viewer_capabilities
  )
}

export function reduceRoomState(state: RoomState | null, frame: RoomWatchFrame): RoomState | null {
  const { snapshot, room, participant, event, delivery, read_cursor, viewer_capabilities } = frame
  if (frame.type === "snapshot" && snapshot) {
    return protect(
      {
        ...snapshot,
        participants: snapshot.participants ?? [],
        deliveries: snapshot.deliveries ?? [],
        events: [...(snapshot.events ?? [])].sort(bySeq),
      },
      snapshot.viewer_capabilities
    )
  }
  if (!state) return null
  const id = state.room.id
  switch (frame.type) {
    case "room_upsert":
      if (room?.id === id) return { ...state, room }
      break
    case "participant_removed":
      return protect(
        { ...state, participants: state.participants.filter((p) => p.id !== frame.participant_id) },
        state.viewer_capabilities
      )
    case "participant_upsert":
      if (participant?.room_id === id)
        return protect(
          { ...state, participants: replace(state.participants, participant, activityRevision) },
          state.viewer_capabilities
        )
      break
    case "event_upsert":
      // Only explicit pagination may extend a truncated window backwards.
      // Otherwise archiving an old file can skip whole pages on the next read.
      if (
        event &&
        state.has_more_before &&
        state.events.length &&
        event.seq < state.events[0].seq &&
        !state.events.some((row) => row.id === event.id)
      )
        return state
      if (event?.room_id === id)
        return protect(
          { ...state, events: [...replace(state.events, event, eventVersion)].sort(bySeq) },
          state.viewer_capabilities
        )
      break
    case "delivery_upsert":
      if (delivery?.room_id === id)
        return protect(
          { ...state, deliveries: replace(state.deliveries, delivery, deliveryVersion) },
          state.viewer_capabilities
        )
      break
    case "cursor_upsert":
      if (
        read_cursor?.room_id === id &&
        (read_cursor.last_read_seq ?? 0) >= (state.read_cursor?.last_read_seq ?? 0)
      )
        return { ...state, read_cursor }
      break
    case "viewer_capabilities_upsert":
      if (viewer_capabilities?.room_id === id)
        return protect({ ...state, viewer_capabilities }, viewer_capabilities)
  }
  return state
}

export function reduceRooms(rooms: RoomSummary[], frame: RoomsWatchFrame) {
  const { room_summary, read_cursor } = frame
  if (frame.type === "snapshot") return frame.snapshot?.rooms ?? []
  if (frame.type === "room_removed") return rooms.filter((r) => r.room.id !== frame.room_id)
  if (frame.type === "room_summary_upsert" && room_summary)
    return [room_summary, ...rooms.filter((r) => r.room.id !== room_summary.room.id)]
  if (frame.type === "cursor_upsert" && read_cursor)
    return rooms.map((r) =>
      r.room.id !== read_cursor.room_id
        ? r
        : {
            ...r,
            read_cursor,
            unread_count: Math.max(0, (r.last_event_seq ?? 0) - (read_cursor.last_read_seq ?? 0)),
          }
    )
  return rooms
}
