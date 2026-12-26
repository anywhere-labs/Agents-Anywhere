/**
 * Typed adapter around `createStreamCoalescer` for per-device `aap.v1.Sessions/watch` streams.
 *
 * Commits `sessions_snapshot` synchronously, micro-batches incremental deltas (`batchMs`, default
 * 32ms), skips IndexedDB persistence for local devices (`isLocal: true`), and throttles remote
 * cache writes (`cacheDebounceMs`, default 750ms).
 */

import type { SessionsWatchEvent } from "@/lib/aap/web-client"
import { createStreamCoalescer } from "@/lib/kernel"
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
  const coalescer = createStreamCoalescer<
    SessionsWatchEvent,
    { readonly accountId: string; readonly payload: SessionListPayload }
  >({
    batchMs: options.batchMs,
    persistDebounceMs: options.cacheDebounceMs,
    skipPersist: options.isLocal,
    isSnapshot: (event) => event.type === "sessions_snapshot",
    onFlush: (batch) => {
      const result = options.onFlushEvents(batch)
      return result?.cachePayload
        ? { accountId: result.accountId, payload: result.cachePayload }
        : null
    },
    onPersist: (next) => options.onPersistCache(next.accountId, next.payload),
  })

  return {
    push: coalescer.push,
    flushEvents: coalescer.flush,
    dispose: coalescer.dispose,
  }
}
