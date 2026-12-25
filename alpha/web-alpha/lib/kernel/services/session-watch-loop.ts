/**
 * React-free `watchSession` stream loop, reconnect backoff, summary-sync fallback timer, and
 * locked-session polling controller for a per-session Cordis child Fiber.
 * Owns `TimelineStore` batching (`applyBatched` / `flush` / `cancelBatch`) and terminal vs
 * transient error classification.
 */

import { LOCKED_SESSION_POLL_INTERVAL_MS } from "@/lib/aap/session-lock"
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { ObservableStore } from "@/lib/kernel/store"
import { PairingError } from "@/lib/mesh/pairing"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import type { TimelineStore } from "@/lib/timeline/store"
import type {
  SessionConnectError,
  SessionPollLockedResult,
  SessionRuntimePorts,
  SessionRuntimeSnapshot,
  SessionSummarySyncInput,
  SessionWatchTarget,
} from "./session-runtime-types"

const DEFAULT_HEALTHY_WATCH_RESET_MS = 10_000
const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 25_000
const DEFAULT_SUMMARY_FALLBACK_MS = 600
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function classifySessionWatchError(err: unknown): SessionConnectError {
  if (err instanceof PairingError && err.code !== "e2e_handshake_failed") {
    return { code: err.code, message: err.message, terminal: true }
  }
  const rpcInfo = inspectRpcError(err)
  if (
    err instanceof SessionExpiredError ||
    (err instanceof ControlApiError && (err.status === 401 || err.status === 403 || err.status === 404)) ||
    rpcInfo.code === "not_found" ||
    rpcInfo.code === "permission_denied"
  ) {
    return { code: rpcInfo.code ?? "watch_error", message: errorText(err), terminal: true }
  }
  return err instanceof PairingError
    ? { code: err.code, message: err.message, terminal: false }
    : { code: "watch_error", message: errorText(err), terminal: false }
}

export interface SessionWatchController {
  syncWatch(target: SessionWatchTarget): void
  retryWatch(): void
  dispose(): void
}

export function createSessionWatchController(opts: {
  readonly timeline: TimelineStore
  readonly store: ObservableStore<SessionRuntimeSnapshot>
  readonly ports: SessionRuntimePorts
  readonly isDisposed: () => boolean
}): SessionWatchController {
  const { timeline, store, ports, isDisposed } = opts
  const healthyResetMs = ports.timings?.healthyWatchResetMs ?? DEFAULT_HEALTHY_WATCH_RESET_MS
  const firstEventTimeoutMs = ports.timings?.firstEventTimeoutMs ?? DEFAULT_FIRST_EVENT_TIMEOUT_MS
  const backoffFn =
    ports.timings?.watchBackoffMs ?? ((n: number) => jitteredBackoffMs(n, 1000, 30_000))

  let watchAbort: AbortController | null = null
  let lastWatchSig: string | null = null
  let lastWatchTarget: SessionWatchTarget | null = null
  let retryNonce = 0

  const startWatchLoop = (target: SessionWatchTarget) => {
    watchAbort?.abort()
    timeline.cancelBatch()
    const abort = new AbortController()
    watchAbort = abort

    void (async () => {
      await Promise.resolve()
      if (abort.signal.aborted || isDisposed()) return
      store.patch({ connectError: null, reconnecting: false, reconnectAttempt: 0 })
      if (!target.transportReady) {
        store.patch({ connecting: true })
        return
      }
      if (target.offline) {
        store.patch({ connecting: false })
        return
      }
      store.patch({ connecting: true })
      let attempt = 0
      let everConnected = false
      while (!abort.signal.aborted && !isDisposed()) {
        const streamStartedAt = Date.now()
        const attemptAbort = new AbortController()
        const onOuterAbort = () => attemptAbort.abort()
        abort.signal.addEventListener("abort", onOuterAbort, { once: true })
        let timedOutWaitingFirstEvent = false
        let firstEventTimer: ReturnType<typeof setTimeout> | null = null
        const clearFirstEventTimer = () => {
          if (firstEventTimer !== null) {
            clearTimeout(firstEventTimer)
            firstEventTimer = null
          }
        }
        if (Number.isFinite(firstEventTimeoutMs) && firstEventTimeoutMs > 0) {
          const deadline = Date.now() + firstEventTimeoutMs
          const arm = (delayMs: number) => {
            firstEventTimer = setTimeout(() => {
              const remaining = deadline - Date.now()
              if (remaining > 0) {
                arm(remaining)
                return
              }
              firstEventTimer = null
              if (!attemptAbort.signal.aborted && !abort.signal.aborted && !isDisposed()) {
                timedOutWaitingFirstEvent = true
                attemptAbort.abort()
              }
            }, delayMs)
          }
          arm(firstEventTimeoutMs)
        }
        try {
          if (attempt > 0 || everConnected) store.patch({ reconnecting: true })
          let connected = false
          for await (const ev of ports.watchSession(attemptAbort.signal)) {
            if (abort.signal.aborted || isDisposed()) break
            everConnected = true
            if (Date.now() - streamStartedAt >= healthyResetMs) attempt = 0
            if (!connected) {
              connected = true
              clearFirstEventTimer()
              store.patch({
                connecting: false,
                reconnecting: false,
                reconnectAttempt: 0,
                connectError: null,
              })
            }
            timeline.applyBatched(ev)
          }
          clearFirstEventTimer()
          timeline.flush()
          if (timedOutWaitingFirstEvent && !abort.signal.aborted && !isDisposed()) {
            store.patch({
              connecting: false,
              connectError: {
                code: "watch_timeout",
                message: `Timed out waiting for session snapshot after ${firstEventTimeoutMs}ms`,
                terminal: false,
              },
            })
          }
        } catch (err) {
          clearFirstEventTimer()
          timeline.flush()
          if (abort.signal.aborted || isDisposed()) return
          if (timedOutWaitingFirstEvent) {
            store.patch({
              connecting: false,
              connectError: {
                code: "watch_timeout",
                message: `Timed out waiting for session snapshot after ${firstEventTimeoutMs}ms`,
                terminal: false,
              },
            })
          } else {
            const classified = classifySessionWatchError(err)
            if (classified.terminal) {
              store.patch({
                connecting: false,
                reconnecting: false,
                reconnectAttempt: 0,
                connectError: classified,
              })
              return
            }
            store.patch({ connecting: false, connectError: classified })
          }
        } finally {
          clearFirstEventTimer()
          abort.signal.removeEventListener("abort", onOuterAbort)
        }
        if (abort.signal.aborted || isDisposed()) return
        if (Date.now() - streamStartedAt >= healthyResetMs) attempt = 0
        attempt += 1
        store.patch({ reconnecting: true, reconnectAttempt: attempt })
        const outcome = await sleepAbortableWithWake(backoffFn(attempt), abort.signal)
        if (outcome === "aborted" || isDisposed()) return
        if (outcome === "woken") {
          attempt = 0
          store.patch({ reconnectAttempt: 0 })
        }
      }
    })()
  }

  const syncWatch = (target: SessionWatchTarget) => {
    if (isDisposed()) return
    lastWatchTarget = target
    const sig = `${target.transportReady}:${target.offline}:${target.paired}:${target.deviceKey}:${retryNonce}`
    if (sig === lastWatchSig) return
    lastWatchSig = sig
    startWatchLoop(target)
  }

  return {
    syncWatch,
    retryWatch() {
      if (isDisposed()) return
      retryNonce += 1
      if (lastWatchTarget) {
        lastWatchSig = null
        syncWatch(lastWatchTarget)
      }
    },
    dispose() {
      watchAbort?.abort()
      watchAbort = null
      timeline.cancelBatch()
    },
  }
}

export interface SessionBackgroundSyncController {
  syncSummaryFallback(input: SessionSummarySyncInput): void
  syncLockedPolling(enabled: boolean): void
  dispose(): void
}

export function createSessionBackgroundSync(opts: {
  readonly ports: SessionRuntimePorts
  readonly isDisposed: () => boolean
  readonly pollLockedSession: (manual: boolean) => Promise<SessionPollLockedResult>
}): SessionBackgroundSyncController {
  const { ports, isDisposed, pollLockedSession } = opts
  const summaryDelayMs = ports.timings?.summaryFallbackMs ?? DEFAULT_SUMMARY_FALLBACK_MS
  const lockedIntervalMs = ports.timings?.lockedPollMs ?? LOCKED_SESSION_POLL_INTERVAL_MS

  let summaryTimer: ReturnType<typeof setTimeout> | null = null
  let latestSummary: { state?: string; title?: string; hasSummary: boolean } = { hasSummary: false }
  let lockedPollingActive = false
  let lockedPollTimer: ReturnType<typeof setTimeout> | null = null
  let lockedVisListener: (() => void) | null = null

  const clearSummaryTimer = () => {
    if (summaryTimer !== null) {
      clearTimeout(summaryTimer)
      summaryTimer = null
    }
  }

  const clearLockedPolling = () => {
    lockedPollingActive = false
    if (lockedPollTimer !== null) {
      clearTimeout(lockedPollTimer)
      lockedPollTimer = null
    }
    if (lockedVisListener && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", lockedVisListener)
      lockedVisListener = null
    }
  }

  return {
    syncSummaryFallback(input) {
      latestSummary = {
        state: input.summaryState,
        title: input.summaryTitle,
        hasSummary: input.hasSummary,
      }
      clearSummaryTimer()
      if (isDisposed() || !input.liveState) return
      const effectiveLiveState = input.liveBlockingCount > 0 ? "waiting" : input.liveState
      if (
        input.hasSummary &&
        effectiveLiveState === input.summaryState &&
        (!input.liveTitle || input.resolvedTitle === input.summaryTitle)
      ) {
        return
      }
      summaryTimer = setTimeout(() => {
        summaryTimer = null
        if (isDisposed()) return
        if (
          latestSummary.hasSummary &&
          effectiveLiveState === latestSummary.state &&
          (!input.liveTitle || input.resolvedTitle === latestSummary.title)
        ) {
          return
        }
        void ports.refreshSessions()
      }, summaryDelayMs)
    },

    syncLockedPolling(enabled) {
      if (isDisposed() || !enabled) {
        clearLockedPolling()
        return
      }
      if (lockedPollingActive) return
      lockedPollingActive = true
      const isVisible = () =>
        typeof document === "undefined" || document.visibilityState === "visible"
      const schedule = () => {
        if (lockedPollTimer !== null) {
          clearTimeout(lockedPollTimer)
          lockedPollTimer = null
        }
        if (!lockedPollingActive || isDisposed() || !isVisible()) return
        lockedPollTimer = setTimeout(() => {
          lockedPollTimer = null
          if (!lockedPollingActive || isDisposed() || !isVisible()) return
          void pollLockedSession(false).finally(() => {
            if (lockedPollingActive && !isDisposed()) schedule()
          })
        }, lockedIntervalMs)
      }
      const onVisibilityChange = () => {
        if (!lockedPollingActive || isDisposed()) return
        if (isVisible()) {
          if (lockedPollTimer !== null) {
            clearTimeout(lockedPollTimer)
            lockedPollTimer = null
          }
          void pollLockedSession(false).finally(() => {
            if (lockedPollingActive && !isDisposed()) schedule()
          })
        } else if (lockedPollTimer !== null) {
          clearTimeout(lockedPollTimer)
          lockedPollTimer = null
        }
      }
      schedule()
      if (typeof document !== "undefined") {
        lockedVisListener = onVisibilityChange
        document.addEventListener("visibilitychange", onVisibilityChange)
      }
    },

    dispose() {
      clearSummaryTimer()
      clearLockedPolling()
    },
  }
}
