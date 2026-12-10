// Client-side timeline store adapted from v3poc/web/src/timeline/store.ts:
// snapshot + whole-item replacement by id, optimistic outgoing sends (`client_msg_id`),
// pending/answered permission request memory, and turn-boundary head windowing.

import type {
  Control,
  Message,
  PendingRequest,
  Session,
  UserMessage,
  WatchEvent,
} from "@/lib/types/v3"

export interface TimelineState {
  session: Session | null
  messages: Message[]
  has_more: boolean
  control: Control | null
  outgoing: UserMessage[]
  requests: Record<string, PendingRequest>
  loadingOlder: boolean
  epoch: number
  floorSeq?: number
  /** Message IDs already present in the first snapshot when entering this session (skip first-screen fade-in). */
  initialMessageIds?: ReadonlySet<string>
}

export const EMPTY_TIMELINE: TimelineState = {
  session: null,
  messages: [],
  has_more: false,
  control: null,
  outgoing: [],
  requests: {},
  loadingOlder: false,
  epoch: 0,
}

export const TIMELINE_WINDOW = { normal: 200, warning: 120, critical: 60 }
export const WINDOW = TIMELINE_WINDOW

function startsTurn(list: Message[], i: number): boolean {
  const m = list[i]
  if (m.role === "user") return !m.steered
  if (i === 0) return true
  const prev = list[i - 1]
  return prev.role === "assistant"
    ? prev.turn_id !== m.turn_id
    : (prev.turn_id ?? prev.id) !== m.turn_id
}

export function headCut(list: Message[], limit: number, protectedSeq = Infinity): number {
  if (list.length <= limit) return 0
  let cut = list.length - limit
  const last = list.length - 1
  let stop = list.findIndex((m) => m.seq >= protectedSeq)
  if (stop < 0) stop = last
  let newest = last
  while (newest > 0 && !startsTurn(list, newest)) newest--
  cut = Math.min(cut, stop, newest)
  while (cut > 0 && !startsTurn(list, cut)) cut--
  return cut
}

function upsert(list: Message[], m: Message): Message[] {
  let at = list.length - 1
  while (at >= 0 && list[at].id !== m.id) at--
  if (at >= 0) {
    if (list[at].seq === m.seq) {
      const next = list.slice()
      next[at] = m
      return next
    }
    list = list.filter((_, i) => i !== at)
  }
  let i = list.length
  while (i > 0 && list[i - 1].seq > m.seq) i--
  return [...list.slice(0, i), m, ...list.slice(i)]
}

function rememberRequests(
  requests: Record<string, PendingRequest>,
  control: Control | null
): Record<string, PendingRequest> {
  if (!control?.pending.length) return requests
  const next = { ...requests }
  for (const p of control.pending) {
    next[p.request_id] = p
    if (p.tool_call_id && p.tool_call_id !== p.request_id) {
      next[p.tool_call_id] = p
    }
  }
  return next
}

function dropOutgoing(outgoing: UserMessage[], m: Message): UserMessage[] {
  if (m.role !== "user" || !m.client_msg_id || !outgoing.length) return outgoing
  return outgoing.filter((o) => o.client_msg_id !== m.client_msg_id)
}

export function applyWatchEvent(s: TimelineState, e: WatchEvent): TimelineState {
  switch (e.type) {
    case "snapshot": {
      let messages = [...e.messages].sort((a, b) => a.seq - b.seq)
      const cut = headCut(messages, TIMELINE_WINDOW.normal)
      if (cut > 0) messages = messages.slice(cut)
      const ids = new Set(
        messages.flatMap((m) => (m.role === "user" && m.client_msg_id ? [m.client_msg_id] : []))
      )
      const sameSession = s.session?.id === e.session.id
      return {
        session: e.session,
        messages,
        has_more: e.has_more || cut > 0,
        floorSeq: cut > 0 ? messages[0].seq : undefined,
        control: e.control,
        outgoing: sameSession ? s.outgoing.filter((o) => !ids.has(o.client_msg_id!)) : [],
        requests: rememberRequests(sameSession ? s.requests : {}, e.control),
        loadingOlder: false,
        epoch: s.epoch + 1,
        initialMessageIds: sameSession ? s.initialMessageIds : new Set(messages.map((m) => m.id)),
      }
    }
    case "message":
    case "item": {
      if (s.floorSeq !== undefined && e.message.seq < s.floorSeq) return s
      return {
        ...s,
        messages: upsert(s.messages, e.message),
        outgoing: dropOutgoing(s.outgoing, e.message),
      }
    }
    case "control": {
      const queuedIds = new Set(e.control.queued.map((q) => q.client_msg_id))
      return {
        ...s,
        control: e.control,
        outgoing: s.outgoing.filter((o) => !queuedIds.has(o.client_msg_id!)),
        requests: rememberRequests(s.requests, e.control),
      }
    }
    case "session":
      return { ...s, session: e.session }
  }
}

export function prependOlderMessages(
  s: TimelineState,
  older: Message[],
  hasMore: boolean
): TimelineState {
  if (!older.length) return { ...s, has_more: hasMore, loadingOlder: false }
  const seen = new Set(s.messages.map((m) => m.id))
  const merged = [...older.filter((m) => !seen.has(m.id)), ...s.messages].sort(
    (a, b) => a.seq - b.seq
  )
  return {
    ...s,
    messages: merged,
    has_more: hasMore,
    floorSeq: merged[0]?.seq,
    loadingOlder: false,
  }
}

export function trimTimelineHead(
  s: TimelineState,
  limit = TIMELINE_WINDOW.normal,
  protectedSeq = Infinity
): TimelineState {
  const cut = headCut(s.messages, limit, protectedSeq)
  if (cut <= 0) return s
  const messages = s.messages.slice(cut)
  return {
    ...s,
    messages,
    has_more: true,
    floorSeq: messages[0]?.seq,
  }
}

export class TimelineStore {
  private state: TimelineState = EMPTY_TIMELINE
  private listeners = new Set<() => void>()
  private rafId: number | null = null
  private pendingMicrotask = false
  private dirty = false

  snapshot = (): TimelineState => this.state
  get = (): TimelineState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private cancelScheduledFlush() {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId)
    }
    this.rafId = null
    this.pendingMicrotask = false
  }

  private notify() {
    this.dirty = false
    for (const l of this.listeners) l()
  }

  private commit(next: TimelineState) {
    if (next === this.state) return
    this.cancelScheduledFlush()
    this.state = next
    this.notify()
  }

  /** Flush any pending rAF-coalesced streaming notifications immediately. */
  flush = () => {
    this.cancelScheduledFlush()
    if (!this.dirty) return
    this.notify()
  }

  /** Cancel any scheduled frame flush without notifying (e.g. on unmount/session switch). */
  cancelBatch = () => {
    this.cancelScheduledFlush()
    this.dirty = false
  }

  apply(event: WatchEvent) {
    this.commit(applyWatchEvent(this.state, event))
  }

  /**
   * Like `apply`, but coalesces high-frequency in-flight assistant streaming chunks (`!done`) into at most one
   * listener notification per animation frame. Snapshots, control/session updates, user messages, and completed
   * assistant items (`done: true`) flush synchronously with zero added latency.
   */
  applyBatched(event: WatchEvent) {
    const next = applyWatchEvent(this.state, event)
    if (next === this.state) return
    this.state = next
    const isStreamingChunk =
      (event.type === "message" || event.type === "item") &&
      event.message.role === "assistant" &&
      !event.message.done
    if (!isStreamingChunk) {
      this.cancelScheduledFlush()
      this.notify()
      return
    }
    this.dirty = true
    if (this.rafId !== null || this.pendingMicrotask) return
    if (typeof requestAnimationFrame === "function") {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null
        if (this.dirty) this.notify()
      })
    } else {
      this.pendingMicrotask = true
      queueMicrotask(() => {
        this.pendingMicrotask = false
        if (this.dirty) this.notify()
      })
    }
  }

  addOutgoing(message: UserMessage) {
    this.commit({ ...this.state, outgoing: [...this.state.outgoing, message] })
  }

  removeOutgoing(clientMsgId: string) {
    this.commit({
      ...this.state,
      outgoing: this.state.outgoing.filter((m) => m.client_msg_id !== clientMsgId),
    })
  }

  setLoadingOlder(loading: boolean) {
    this.commit({ ...this.state, loadingOlder: loading })
  }

  async loadOlder(fetchPage: (beforeSeq?: number) => Promise<{ messages: Message[]; has_more: boolean } | undefined>) {
    const { epoch, loadingOlder, has_more, messages } = this.state
    if (loadingOlder || !has_more) return
    this.setLoadingOlder(true)
    try {
      const page = await fetchPage(messages[0]?.seq)
      if (page && this.state.epoch === epoch) this.prependOlder(page.messages, page.has_more)
    } catch (err) {
      if (this.state.epoch === epoch) throw err
    } finally {
      if (this.state.epoch === epoch && this.state.loadingOlder) {
        this.setLoadingOlder(false)
      }
    }
  }

  prependOlder(messages: Message[], hasMore: boolean) {
    this.commit(prependOlderMessages(this.state, messages, hasMore))
  }

  trim(limit = TIMELINE_WINDOW.normal, protectedSeq = Infinity) {
    this.commit(trimTimelineHead(this.state, limit, protectedSeq))
  }

  trimHead(limit = TIMELINE_WINDOW.normal, protectedSeq = Infinity) {
    this.trim(limit, protectedSeq)
  }

  reset() {
    this.commit({ ...EMPTY_TIMELINE, epoch: this.state.epoch + 1 })
  }
}
