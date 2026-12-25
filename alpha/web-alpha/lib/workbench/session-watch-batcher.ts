/**
 * Per-device session watch micro-batcher + debounced offline cache writer.
 *
 * Prevents two startup/burst main-thread stalls:
 * 1. Coalesces rapid bursts of `session_upsert` / `session_deleted` events into a single immutable
 *    projection update per short trailing window (`batchMs`, default 32ms), while committing
 *    `sessions_snapshot` immediately with zero added latency.
 * 2. Skips IndexedDB `session_cache` persistence completely for local devices (`isLocal: true`)
 *    and coalesces non-local device cache writes with a trailing debounce (`cacheDebounceMs`,
 *    default 750ms) so bursts never saturate the main thread with redundant full-list IDB puts.
 */

import type { SessionsWatchEvent } from "@/lib/aap/web-client"
import type { SessionListPayload } from "@/lib/types/v3"

export interface SessionWatchBatcherOptions {
  readonly isLocal: boolean
  readonly batchMs?: number
  readonly cacheDebounceMs?: number
  readonly onFlushEvents: (events: readonly SessionsWatchEvent[]) => {
    readonly accountId: string
    readonly cachePayload: SessionListPayload | null
  } | null
  readonly onPersistCache: (accountId: string, payload: SessionListPayload) => void
}

export interface SessionWatchBatcher {
  push(event: SessionsWatchEvent): void
  flushEvents(): void
  dispose(): void
}

export function createSessionWatchBatcher(
  options: SessionWatchBatcherOptions,
): SessionWatchBatcher {
  const batchMs = options.batchMs ?? 32
  const cacheDebounceMs = options.cacheDebounceMs ?? 750

  let disposed = false
  let pendingEvents: SessionsWatchEvent[] = []
  let batchTimer: ReturnType<typeof setTimeout> | null = null
  let cacheTimer: ReturnType<typeof setTimeout> | null = null
  let pendingCache: { readonly accountId: string; readonly payload: SessionListPayload } | null = null

  const clearBatchTimer = () => {
    if (batchTimer !== null) {
      clearTimeout(batchTimer)
      batchTimer = null
    }
  }

  const clearCacheTimer = () => {
    if (cacheTimer !== null) {
      clearTimeout(cacheTimer)
      cacheTimer = null
    }
  }

  const scheduleCachePersist = (accountId: string, payload: SessionListPayload) => {
    if (disposed || options.isLocal) return
    pendingCache = { accountId, payload }
    if (cacheTimer !== null) return
    cacheTimer = setTimeout(() => {
      cacheTimer = null
      if (disposed || !pendingCache) return
      const next = pendingCache
      pendingCache = null
      options.onPersistCache(next.accountId, next.payload)
    }, cacheDebounceMs)
  }

  const flushEvents = () => {
    clearBatchTimer()
    if (disposed || pendingEvents.length === 0) return
    const batch = pendingEvents
    pendingEvents = []
    const result = options.onFlushEvents(batch)
    if (!disposed && result?.cachePayload && !options.isLocal) {
      scheduleCachePersist(result.accountId, result.cachePayload)
    }
  }

  const push = (event: SessionsWatchEvent) => {
    if (disposed) return
    if (event.type === "sessions_snapshot") {
      // Snapshot replaces the full device slice — supersede any queued deltas and commit immediately.
      pendingEvents = [event]
      flushEvents()
      return
    }
    pendingEvents.push(event)
    if (batchTimer === null) {
      batchTimer = setTimeout(flushEvents, batchMs)
    }
  }

  const dispose = () => {
    disposed = true
    clearBatchTimer()
    clearCacheTimer()
    pendingEvents = []
    pendingCache = null
  }

  return { push, flushEvents, dispose }
}
