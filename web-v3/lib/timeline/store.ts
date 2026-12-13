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
  /** Message IDs already present in the first snapshot when entering a running session with bulk output (skip first-screen fade-in). */
  initialMessageIds?: ReadonlySet<string>
  /** True while the first snapshot for this session was an empty `load.state === "loading"` placeholder awaiting hydration. */
  initialLoadPending?: boolean
  /** Upper seq boundary of the most recently prepended older-history batch so seam-adjacent turns mount eagerly on frame 0. */
  recentPrependedBeforeSeq?: number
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

export const TIMELINE_WINDOW = { normal: 600, warning: 240, critical: 100 }
export const TIMELINE_MIN_TURNS = { normal: 6, warning: 3, critical: 1 }
export const TIMELINE_HARD_CAP = { normal: 1800, warning: 700, critical: 240 }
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

export function headCut(
  list: Message[],
  limit: number,
  protectedSeq = Infinity,
  minTurns = 1,
  hardCap?: number
): number {
  if (list.length <= limit) return 0
  let cut = list.length - limit
  const last = list.length - 1
  let stop = list.findIndex((m) => m.seq >= protectedSeq)
  if (stop < 0) stop = last

  // Walk back `minTurns` turn boundaries from the tail so tool-heavy coding turns
  // (which routinely emit 80–200 items in a single turn) never collapse the store to 1 turn
  // and trigger immediate scroll-up flashes. Still respect `hardCap` to bound peak memory.
  const targetTurns = Math.max(1, Math.floor(minTurns))
  let turnStart = last
  let turnsKept = 0
  while (turnStart > 0) {
    if (startsTurn(list, turnStart)) {
      turnsKept++
      if (turnsKept >= targetTurns) break
    }
    turnStart--
  }
  const effectiveHardCap = hardCap ?? Math.max(limit, limit * 3)
  let hardFloor = list.length > effectiveHardCap ? list.length - effectiveHardCap : 0
  while (hardFloor > 0 && !startsTurn(list, hardFloor)) hardFloor--

  const minTurnBound = Math.max(turnStart, hardFloor)
  cut = Math.min(cut, stop, minTurnBound)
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

/**
 * Minimum pre-existing character count for an in-progress (`!done`) message already present in a
 * running session's initial snapshot to skip Streamdown's first-screen fade-in animation.
 * Live streaming messages (including newly created conversations, previously idle conversations,
 * and fresh thinking/reply blocks emitted after entering a session) always keep smooth fade-in.
 */
export const SNAPSHOT_RUNNING_SUPPRESS_MIN_CHARS = 240

function messageTextLength(m: Message): number {
  if (m.role !== "assistant") return 0
  let total = 0
  for (const part of m.parts) {
    if (part.type === "text" || part.type === "thinking") {
      total += part.text.length
    }
  }
  return total
}

function collectInitialRunningBulkIds(
  messages: readonly Message[],
  control: Control | null
): ReadonlySet<string> | undefined {
  if (control?.state !== "running") return undefined
  let ids: Set<string> | undefined
  for (const m of messages) {
    if (m.role === "assistant" && !m.done && messageTextLength(m) >= SNAPSHOT_RUNNING_SUPPRESS_MIN_CHARS) {
      ids ??= new Set()
      ids.add(m.id)
    }
  }
  return ids
}

export function applyWatchEvent(s: TimelineState, e: WatchEvent): TimelineState {
  switch (e.type) {
    case "snapshot": {
      let messages = [...e.messages].sort((a, b) => a.seq - b.seq)
      const cut = headCut(
        messages,
        TIMELINE_WINDOW.normal,
        Infinity,
        TIMELINE_MIN_TURNS.normal,
        TIMELINE_HARD_CAP.normal
      )
      if (cut > 0) messages = messages.slice(cut)
      const ids = new Set(
        messages.flatMap((m) => (m.role === "user" && m.client_msg_id ? [m.client_msg_id] : []))
      )
      const sameSession = s.session?.id === e.session.id
      const isInitialHydration = !sameSession || Boolean(s.initialLoadPending)
      const awaitingHydration =
        isInitialHydration && e.control?.load?.state === "loading" && messages.length === 0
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
        initialMessageIds: isInitialHydration
          ? awaitingHydration
            ? undefined
            : collectInitialRunningBulkIds(messages, e.control)
          : s.initialMessageIds,
        initialLoadPending: awaitingHydration || undefined,
      }
    }
    case "message":
    case "item": {
      if (s.floorSeq !== undefined && e.message.seq < s.floorSeq) return s
      return {
        ...s,
        messages: upsert(s.messages, e.message),
        outgoing: dropOutgoing(s.outgoing, e.message),
        initialLoadPending: undefined,
      }
    }
    case "control": {
      const queuedIds = new Set(e.control.queued.map((q) => q.client_msg_id))
      return {
        ...s,
        control: e.control,
        outgoing: s.outgoing.filter((o) => !queuedIds.has(o.client_msg_id!)),
        requests: rememberRequests(s.requests, e.control),
        ...(e.control.load?.state && e.control.load.state !== "loading" ? { initialLoadPending: undefined } : {}),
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
  const prevFirstSeq = s.messages[0]?.seq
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
    ...(prevFirstSeq !== undefined ? { recentPrependedBeforeSeq: prevFirstSeq } : {}),
  }
}

export function trimTimelineHead(
  s: TimelineState,
  limit = TIMELINE_WINDOW.normal,
  protectedSeq = Infinity,
  minTurns = TIMELINE_MIN_TURNS.normal,
  hardCap?: number
): TimelineState {
  const cut = headCut(s.messages, limit, protectedSeq, minTurns, hardCap)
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

  trim(
    limit = TIMELINE_WINDOW.normal,
    protectedSeq = Infinity,
    minTurns = TIMELINE_MIN_TURNS.normal,
    hardCap?: number
  ) {
    this.commit(trimTimelineHead(this.state, limit, protectedSeq, minTurns, hardCap))
  }

  trimHead(
    limit = TIMELINE_WINDOW.normal,
    protectedSeq = Infinity,
    minTurns = TIMELINE_MIN_TURNS.normal,
    hardCap?: number
  ) {
    this.trim(limit, protectedSeq, minTurns, hardCap)
  }

  reset() {
    this.commit({ ...EMPTY_TIMELINE, epoch: this.state.epoch + 1 })
  }
}
