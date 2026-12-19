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
  /** Server/AAP timeline epoch for the current session; preserved across reconnects to detect same-epoch vs reload/rewind snapshots. */
  aapEpoch?: string
  floorSeq?: number
  /** Message IDs already present in the first snapshot when entering a running session with bulk output (skip first-screen fade-in). */
  initialMessageIds?: ReadonlySet<string>
  /** True while the first snapshot for this session was an empty `load.state === "loading"` placeholder awaiting hydration. */
  initialLoadPending?: boolean
  /** Upper seq boundary of the most recently prepended older-history batch so seam-adjacent turns mount eagerly on frame 0. */
  recentPrependedBeforeSeq?: number
}

export function sameMessageContent(a: Message, b: Message): boolean {
  if (a === b) return true
  if (a.role !== b.role || a.id !== b.id || a.seq !== b.seq) return false
  if (a.role === "user" && b.role === "user") {
    if (
      a.turn_id !== b.turn_id ||
      a.client_msg_id !== b.client_msg_id ||
      a.steered !== b.steered ||
      a.rewindable !== b.rewindable ||
      a.author !== b.author ||
      a.author_platform !== b.author_platform ||
      a.author_user_id !== b.author_user_id ||
      a.author_name !== b.author_name ||
      a.parts.length !== b.parts.length
    ) {
      return false
    }
    for (let i = 0; i < a.parts.length; i++) {
      const pa = a.parts[i]!
      const pb = b.parts[i]!
      if (pa.type !== pb.type) return false
      if (pa.type === "text" && pb.type === "text") {
        if (pa.text !== pb.text) return false
      } else if (JSON.stringify(pa) !== JSON.stringify(pb)) {
        return false
      }
    }
    return true
  }
  if (a.role === "assistant" && b.role === "assistant") {
    if (
      a.turn_id !== b.turn_id ||
      a.done !== b.done ||
      a.interrupted !== b.interrupted ||
      a.subagent_id !== b.subagent_id ||
      a.parts.length !== b.parts.length
    ) {
      return false
    }
    for (let i = 0; i < a.parts.length; i++) {
      const pa = a.parts[i]!
      const pb = b.parts[i]!
      if (pa.type !== pb.type) return false
      if ((pa.type === "text" && pb.type === "text") || (pa.type === "thinking" && pb.type === "thinking")) {
        if (pa.text !== pb.text) return false
      } else if (JSON.stringify(pa) !== JSON.stringify(pb)) {
        return false
      }
    }
    return true
  }
  return false
}

export function sameControlContent(a: Control | null, b: Control | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.state !== b.state ||
    a.error !== b.error ||
    a.steer !== b.steer ||
    a.load?.state !== b.load?.state ||
    a.load?.error !== b.load?.error ||
    a.load?.retryable !== b.load?.retryable ||
    a.capabilities?.compact !== b.capabilities?.compact ||
    a.capabilities?.compact_instructions !== b.capabilities?.compact_instructions ||
    a.usage?.used !== b.usage?.used ||
    a.usage?.size !== b.usage?.size ||
    a.pending.length !== b.pending.length ||
    a.queued.length !== b.queued.length ||
    (a.answered?.length ?? 0) !== (b.answered?.length ?? 0) ||
    (a.slots?.length ?? 0) !== (b.slots?.length ?? 0) ||
    (a.background?.length ?? 0) !== (b.background?.length ?? 0)
  ) {
    return false
  }
  if (
    a.pending.length > 0 &&
    JSON.stringify(a.pending) !== JSON.stringify(b.pending)
  ) {
    return false
  }
  if (
    a.queued.length > 0 &&
    JSON.stringify(a.queued) !== JSON.stringify(b.queued)
  ) {
    return false
  }
  if (
    (a.answered?.length ?? 0) > 0 &&
    JSON.stringify(a.answered) !== JSON.stringify(b.answered)
  ) {
    return false
  }
  if (
    (a.slots?.length ?? 0) > 0 &&
    JSON.stringify(a.slots) !== JSON.stringify(b.slots)
  ) {
    return false
  }
  if (
    (a.background?.length ?? 0) > 0 &&
    JSON.stringify(a.background) !== JSON.stringify(b.background)
  ) {
    return false
  }
  return true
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
      const sameSession = s.session?.id === e.session.id
      const sameEpochReconnect =
        sameSession &&
        s.messages.length > 0 &&
        Boolean(e.aap_epoch && s.aapEpoch && s.aapEpoch === e.aap_epoch)

      // Keep existing turns rendered if a reconnect temporarily emits an empty `load.state === "loading"`
      // placeholder snapshot for an already-loaded conversation (prevents blank-screen unmount flicker).
      if (
        sameSession &&
        e.control?.load?.state === "loading" &&
        e.messages.length === 0 &&
        s.messages.length > 0 &&
        (!e.aap_epoch || !s.aapEpoch || s.aapEpoch === e.aap_epoch)
      ) {
        const nextControl = sameControlContent(s.control, e.control) ? s.control : e.control
        return {
          ...s,
          session: e.session,
          control: nextControl,
          requests: rememberRequests(s.requests, nextControl),
          loadingOlder: false,
          epoch: s.epoch + 1,
          aapEpoch: e.aap_epoch ?? s.aapEpoch,
        }
      }

      let messages = [...e.messages].sort((a, b) => a.seq - b.seq)
      let hasMore = e.has_more

      if (sameEpochReconnect) {
        // Reuse exact previous Message object references for unchanged items so TurnCache keeps memo
        // hits across reconnects, and preserve any older turns the user already scrolled up and loaded.
        const prevById = new Map<string, Message>()
        for (const m of s.messages) prevById.set(m.id, m)
        const reusedIncoming = messages.map((m) => {
          const prev = prevById.get(m.id)
          return prev && sameMessageContent(prev, m) ? prev : m
        })
        const firstIncomingSeq = reusedIncoming[0]?.seq
        const preservedOlder =
          firstIncomingSeq !== undefined
            ? s.messages.filter((m) => m.seq < firstIncomingSeq)
            : []
        messages = preservedOlder.length > 0 ? [...preservedOlder, ...reusedIncoming] : reusedIncoming
        if (preservedOlder.length > 0) {
          hasMore = s.has_more
        }
      }

      // On same-epoch reconnects, never truncate user-loaded older history back down to the 600-item
      // initial window (only enforce the safety hard cap); viewport-aware `useWindowTrimmer` trims
      // far-above turns once the reader returns to the bottom.
      const windowLimit = sameEpochReconnect
        ? Math.min(TIMELINE_HARD_CAP.normal, Math.max(TIMELINE_WINDOW.normal, s.messages.length))
        : TIMELINE_WINDOW.normal
      const cut = headCut(
        messages,
        windowLimit,
        Infinity,
        TIMELINE_MIN_TURNS.normal,
        TIMELINE_HARD_CAP.normal
      )
      if (cut > 0) messages = messages.slice(cut)
      const ids = new Set(
        messages.flatMap((m) => (m.role === "user" && m.client_msg_id ? [m.client_msg_id] : []))
      )
      const isInitialHydration = !sameSession || Boolean(s.initialLoadPending)
      const awaitingHydration =
        isInitialHydration && e.control?.load?.state === "loading" && messages.length === 0
      const nextControl = sameSession && sameControlContent(s.control, e.control) ? s.control : e.control
      return {
        session: e.session,
        messages,
        has_more: hasMore || cut > 0,
        floorSeq: cut > 0 ? messages[0].seq : sameEpochReconnect ? s.floorSeq : undefined,
        control: nextControl,
        outgoing: sameSession ? s.outgoing.filter((o) => !ids.has(o.client_msg_id!)) : [],
        requests: rememberRequests(sameSession ? s.requests : {}, nextControl),
        loadingOlder: false,
        epoch: s.epoch + 1,
        aapEpoch: e.aap_epoch,
        initialMessageIds: isInitialHydration
          ? awaitingHydration
            ? undefined
            : collectInitialRunningBulkIds(messages, nextControl)
          : s.initialMessageIds,
        initialLoadPending: awaitingHydration || undefined,
      }
    }
    case "message":
    case "item": {
      if (s.floorSeq !== undefined && e.message.seq < s.floorSeq) return s
      const nextOutgoing = dropOutgoing(s.outgoing, e.message)
      let existingIdx = s.messages.length - 1
      while (existingIdx >= 0 && s.messages[existingIdx]!.id !== e.message.id) existingIdx--
      if (
        existingIdx >= 0 &&
        sameMessageContent(s.messages[existingIdx]!, e.message) &&
        nextOutgoing === s.outgoing &&
        !s.initialLoadPending
      ) {
        return s
      }
      return {
        ...s,
        messages: upsert(s.messages, e.message),
        outgoing: nextOutgoing,
        initialLoadPending: undefined,
      }
    }
    case "control": {
      const queuedIds = new Set(e.control.queued.map((q) => q.client_msg_id))
      const nextOutgoing =
        s.outgoing.length && queuedIds.size
          ? s.outgoing.filter((o) => !queuedIds.has(o.client_msg_id!))
          : s.outgoing
      const outgoingChanged = nextOutgoing.length !== s.outgoing.length
      const nextInitialLoadPending =
        e.control.load?.state && e.control.load.state !== "loading" ? undefined : s.initialLoadPending
      const controlUnchanged = sameControlContent(s.control, e.control)
      if (controlUnchanged && !outgoingChanged && nextInitialLoadPending === s.initialLoadPending) {
        return s
      }
      return {
        ...s,
        control: controlUnchanged ? s.control : e.control,
        outgoing: outgoingChanged ? nextOutgoing : s.outgoing,
        requests: controlUnchanged ? s.requests : rememberRequests(s.requests, e.control),
        ...(nextInitialLoadPending !== s.initialLoadPending ? { initialLoadPending: nextInitialLoadPending } : {}),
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

  async loadOlder(
    fetchPage: (beforeSeq?: number) => Promise<{ messages: Message[]; has_more: boolean } | undefined>,
    options?: {
      /** Optional gate awaited AFTER fetching and BEFORE mutating the timeline (e.g. wait for scroll velocity = 0). */
      waitBeforeCommit?: () => Promise<void>
      /** Invoked immediately before committing the fetched older slice so the scroller captures the exact resting anchor. */
      onBeforeCommit?: () => void
    }
  ) {
    const { epoch, loadingOlder, has_more, messages } = this.state
    if (loadingOlder || !has_more) return
    this.setLoadingOlder(true)
    try {
      const page = await fetchPage(messages[0]?.seq)
      if (page && this.state.epoch === epoch) {
        if (options?.waitBeforeCommit) {
          await options.waitBeforeCommit()
        }
        if (this.state.epoch === epoch) {
          options?.onBeforeCommit?.()
          this.prependOlder(page.messages, page.has_more)
        }
      }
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
