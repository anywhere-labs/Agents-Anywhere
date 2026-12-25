/**
 * Generic micro-batcher + throttled persistence coalescer for high-frequency event streams.
 *
 * Pure TypeScript (zero React/Next imports) so it can be mounted inside Cordis `ctx.effect`
 * scopes or browser stream watchers:
 * - Events matching `isSnapshot(event)` supersede queued incremental deltas and flush synchronously.
 * - Incremental events coalesce inside a short `batchMs` window (default 32ms) before `onFlush`.
 * - Non-nullish payloads returned by `onFlush` coalesce into throttled `onPersist` calls every
 *   `persistDebounceMs` (default 750ms) unless `skipPersist` is set.
 * - `dispose()` cancels all timers and drops pending buffers cleanly.
 */

export interface StreamCoalescerOptions<Event, PersistPayload = never> {
  readonly batchMs?: number
  readonly persistDebounceMs?: number
  readonly skipPersist?: boolean
  readonly isSnapshot?: (event: Event) => boolean
  readonly onFlush: (events: readonly Event[]) => PersistPayload | null | undefined | void
  readonly onPersist?: (payload: PersistPayload) => void
}

export interface StreamCoalescer<Event> {
  push(event: Event): void
  flush(): void
  dispose(): void
}

export function createStreamCoalescer<Event, PersistPayload = never>(
  options: StreamCoalescerOptions<Event, PersistPayload>,
): StreamCoalescer<Event> {
  const batchMs = options.batchMs ?? 32
  const persistDebounceMs = options.persistDebounceMs ?? 750

  let disposed = false
  let pendingEvents: Event[] = []
  let batchTimer: ReturnType<typeof setTimeout> | null = null
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let hasPendingPersist = false
  let pendingPersist: PersistPayload | undefined

  const clearBatchTimer = () => {
    if (batchTimer !== null) {
      clearTimeout(batchTimer)
      batchTimer = null
    }
  }

  const clearPersistTimer = () => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
  }

  const schedulePersist = (payload: PersistPayload) => {
    if (disposed || options.skipPersist || !options.onPersist) return
    pendingPersist = payload
    hasPendingPersist = true
    if (persistTimer !== null) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      if (disposed || !hasPendingPersist) return
      const next = pendingPersist as PersistPayload
      pendingPersist = undefined
      hasPendingPersist = false
      options.onPersist?.(next)
    }, persistDebounceMs)
  }

  const flush = () => {
    clearBatchTimer()
    if (disposed || pendingEvents.length === 0) return
    const batch = pendingEvents
    pendingEvents = []
    const persistPayload = options.onFlush(batch)
    if (!disposed && persistPayload != null && !options.skipPersist) {
      schedulePersist(persistPayload)
    }
  }

  const push = (event: Event) => {
    if (disposed) return
    if (options.isSnapshot?.(event)) {
      pendingEvents = [event]
      flush()
      return
    }
    pendingEvents.push(event)
    if (batchTimer === null) {
      batchTimer = setTimeout(flush, batchMs)
    }
  }

  const dispose = () => {
    disposed = true
    clearBatchTimer()
    clearPersistTimer()
    pendingEvents = []
    pendingPersist = undefined
    hasPendingPersist = false
  }

  return { push, flush, dispose }
}
