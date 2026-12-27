/**
 * Pure, framework-free state reducers for `aa.chat.v1.Chat`.
 *
 * Verified against cross-client golden vectors in `alpha/contracts/aa-chat-v1/reducer-vectors.json`.
 */

import type {
  ChatEvent,
  Delivery,
  ListEventsResponse,
  Participant,
  ReadCursor,
  Room,
  RoomSummary,
  RoomWatchFrame,
  RoomsWatchFrame,
  ViewerRoomCapabilities,
} from "./chat-types"

export interface RoomState {
  room: Room | null
  participants: Participant[]
  events: ChatEvent[]
  deliveries: Delivery[]
  read_cursor: ReadCursor | null
  viewer_capabilities: ViewerRoomCapabilities | null
  has_more_before: boolean
}

export interface RoomsListState {
  rooms: RoomSummary[]
  hydrated: boolean
}

export function createEmptyRoomState(): RoomState {
  return {
    room: null,
    participants: [],
    events: [],
    deliveries: [],
    read_cursor: null,
    viewer_capabilities: null,
    has_more_before: false,
  }
}

export function createEmptyRoomsListState(): RoomsListState {
  return {
    rooms: [],
    hydrated: false,
  }
}

function sortEventsAscending(events: readonly ChatEvent[]): ChatEvent[] {
  const byId = new Map<string, ChatEvent>()
  for (const ev of events) {
    byId.set(ev.id, ev)
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

function upsertById<T extends { id: string }>(list: readonly T[], item: T): T[] {
  const idx = list.findIndex((existing) => existing.id === item.id)
  if (idx < 0) return [...list, item]
  const next = list.slice()
  next[idx] = item
  return next
}

function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const byId = new Map<string, T>()
  for (const item of items) {
    byId.set(item.id, item)
  }
  return Array.from(byId.values())
}

function sortRoomSummaries(rooms: readonly RoomSummary[]): RoomSummary[] {
  return [...rooms].sort((a, b) => {
    const aTime = a.last_event_at ?? a.room.updated_at ?? a.room.created_at
    const bTime = b.last_event_at ?? b.room.updated_at ?? b.room.created_at
    if (aTime !== bTime) return bTime.localeCompare(aTime)
    return a.room.id < b.room.id ? -1 : a.room.id > b.room.id ? 1 : 0
  })
}

/**
 * Pure reducer for `aa.chat.v1.Chat/watch_room` stream frames.
 * - `snapshot`: replaces all prior room state and sorts events strictly by ascending `seq`.
 * - `*_upsert`: idempotent full-entity replacement by primary ID.
 * - `viewer_capabilities_upsert`: immediately updates viewer permissions across members & cards.
 * - `heartbeat`: returns the previous state reference unchanged.
 */
export function reduceRoomState(state: RoomState, frame: RoomWatchFrame): RoomState {
  switch (frame.type) {
    case "snapshot": {
      const snap = frame.snapshot
      if (!snap) return state
      const activeParticipants = dedupeById(
        (snap.participants ?? []).filter((p) => p.removed_at == null)
      )
      return {
        room: snap.room,
        participants: activeParticipants,
        events: sortEventsAscending(snap.events ?? []),
        deliveries: dedupeById(snap.deliveries ?? []),
        read_cursor: snap.read_cursor ?? null,
        viewer_capabilities: snap.viewer_capabilities ?? null,
        has_more_before: Boolean(snap.has_more_before),
      }
    }

    case "room_upsert": {
      if (!frame.room) return state
      return { ...state, room: frame.room }
    }

    case "participant_upsert": {
      const p = frame.participant
      if (!p) return state
      if (p.removed_at != null) {
        const filtered = state.participants.filter((existing) => existing.id !== p.id)
        return filtered.length === state.participants.length
          ? state
          : { ...state, participants: filtered }
      }
      return {
        ...state,
        participants: upsertById(state.participants, p),
      }
    }

    case "participant_removed": {
      const pid = frame.participant_id
      if (!pid) return state
      const filtered = state.participants.filter((existing) => existing.id !== pid)
      if (filtered.length === state.participants.length) return state
      return { ...state, participants: filtered }
    }

    case "event_upsert": {
      const ev = frame.event
      if (!ev) return state
      const existingIdx = state.events.findIndex((item) => item.id === ev.id)
      let nextEvents: ChatEvent[]
      if (existingIdx >= 0 && state.events[existingIdx]!.seq === ev.seq) {
        nextEvents = state.events.slice()
        nextEvents[existingIdx] = ev
      } else {
        nextEvents = sortEventsAscending([...state.events, ev])
      }
      return { ...state, events: nextEvents }
    }

    case "delivery_upsert": {
      const dlv = frame.delivery
      if (!dlv) return state
      return {
        ...state,
        deliveries: upsertById(state.deliveries, dlv),
      }
    }

    case "cursor_upsert": {
      const cursor = frame.read_cursor
      if (!cursor) return state
      if (
        state.read_cursor &&
        state.read_cursor.room_id === cursor.room_id &&
        state.read_cursor.user_id === cursor.user_id &&
        cursor.last_read_seq < state.read_cursor.last_read_seq
      ) {
        return state
      }
      return { ...state, read_cursor: cursor }
    }

    case "viewer_capabilities_upsert": {
      if (!frame.viewer_capabilities) return state
      return { ...state, viewer_capabilities: frame.viewer_capabilities }
    }

    case "heartbeat":
      return state
  }
}

/** Merge a backward-paginated `listEvents(before_seq)` response into the room window. */
export function prependOlderEvents(state: RoomState, page: ListEventsResponse): RoomState {
  const mergedEvents = sortEventsAscending([...(page.events ?? []), ...state.events])
  const dlvMap = new Map<string, Delivery>()
  for (const d of page.deliveries ?? []) dlvMap.set(d.id, d)
  // Keep newer in-memory delivery updates over older page snapshots.
  for (const d of state.deliveries) dlvMap.set(d.id, d)
  return {
    ...state,
    events: mergedEvents,
    deliveries: Array.from(dlvMap.values()),
    has_more_before: Boolean(page.has_more),
  }
}

/**
 * Pure reducer for `aa.chat.v1.Chat/watch_rooms` sidebar summary frames.
 */
export function reduceRoomsList(state: RoomsListState, frame: RoomsWatchFrame): RoomsListState {
  switch (frame.type) {
    case "snapshot": {
      const rooms = frame.snapshot?.rooms ?? []
      return {
        rooms: sortRoomSummaries(rooms),
        hydrated: true,
      }
    }

    case "room_summary_upsert": {
      const summary = frame.room_summary
      if (!summary) return state
      const filtered = state.rooms.filter((item) => item.room.id !== summary.room.id)
      return {
        rooms: sortRoomSummaries([summary, ...filtered]),
        hydrated: true,
      }
    }

    case "room_removed": {
      const roomId = frame.room_id
      if (!roomId) return state
      const filtered = state.rooms.filter((item) => item.room.id !== roomId)
      if (filtered.length === state.rooms.length) return state
      return { ...state, rooms: filtered }
    }

    case "cursor_upsert": {
      const cursor = frame.read_cursor
      if (!cursor) return state
      let changed = false
      const next = state.rooms.map((summary) => {
        if (summary.room.id !== cursor.room_id) return summary
        const nextSeq = Math.max(summary.read_cursor.last_read_seq, cursor.last_read_seq)
        const nextUnread = Math.max(0, summary.last_event_seq - nextSeq)
        if (nextSeq === summary.read_cursor.last_read_seq && nextUnread === summary.unread_count) {
          return summary
        }
        changed = true
        return {
          ...summary,
          unread_count: nextUnread,
          read_cursor: {
            ...cursor,
            last_read_seq: nextSeq,
          },
        }
      })
      return changed ? { ...state, rooms: next } : state
    }

    case "heartbeat":
      return state
  }
}

// ---------------------------------------------------------------------------
// Viewer-derived capability projections (zero hardcoded role flags)
// ---------------------------------------------------------------------------

/** True when the current viewer owns or has collaborator share access to an Agent's device. */
export function canViewerOpenNativeSession(state: RoomState, participant: Participant): boolean {
  if (participant.subject.type !== "aap_session" || !participant.subject.aap_session) {
    return false
  }
  const accessible = state.viewer_capabilities?.accessible_device_ids
  if (!accessible || accessible.length === 0) return false
  return accessible.includes(participant.subject.aap_session.device_id)
}

/** True when the viewer can answer an interaction event inline via button clicks in the room. */
export function canViewerAnswerInteractionInline(state: RoomState, event: ChatEvent): boolean {
  if (event.kind !== "interaction" || !event.interaction) return false
  const ix = event.interaction
  if (ix.status !== "pending" || !ix.can_answer_inline) return false
  const accessible = state.viewer_capabilities?.accessible_device_ids
  if (!accessible || accessible.length === 0) return false
  return accessible.includes(ix.device_id)
}

/** True when the viewer can jump to the native 1v1 session backing an interaction card. */
export function canViewerOpenInteractionNative(state: RoomState, event: ChatEvent): boolean {
  if (event.kind !== "interaction" || !event.interaction) return false
  const accessible = state.viewer_capabilities?.accessible_device_ids
  if (!accessible || accessible.length === 0) return false
  return accessible.includes(event.interaction.device_id)
}
