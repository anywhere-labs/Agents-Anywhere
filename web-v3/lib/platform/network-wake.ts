// Shared wake signal & abortable backoff sleep for reconnect loops (`watch_devices`,
// `watchDeviceSessions`, `/assistant/events` SSE). Wakes immediately on browser `online`
// events or explicit `emitNetworkWake()` (visibility return, Electron `powerMonitor.resume`).

export const NETWORK_WAKE_EVENT = "aa-v3:network-wake"

export function emitNetworkWake(): void {
  if (typeof window === "undefined") return
  try {
    window.dispatchEvent(new Event(NETWORK_WAKE_EVENT))
  } catch {
    // Ignore non-DOM test runtimes.
  }
}

export type SleepOutcome = "elapsed" | "aborted" | "woken"

/**
 * Wait `ms` milliseconds unless `signal` aborts or a network/system wake fires.
 * Always detaches timers and event listeners before resolving.
 */
export function sleepAbortableWithWake(
  ms: number,
  signal?: AbortSignal
): Promise<SleepOutcome> {
  if (signal?.aborted) return Promise.resolve("aborted")
  const delay = Math.max(0, ms)
  return new Promise<SleepOutcome>((resolve) => {
    let settled = false
    const finish = (outcome: SleepOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onWake)
        window.removeEventListener(NETWORK_WAKE_EVENT, onWake)
      }
      resolve(outcome)
    }
    const onAbort = () => finish("aborted")
    const onWake = () => finish("woken")
    const timer = setTimeout(() => finish("elapsed"), delay)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (typeof window !== "undefined") {
      window.addEventListener("online", onWake, { once: true })
      window.addEventListener(NETWORK_WAKE_EVENT, onWake, { once: true })
    }
  })
}

/**
 * Exponential backoff with 50%–100% jitter (`baseMs * 2^(attempt-1)`, capped at `maxMs`).
 */
export function jitteredBackoffMs(
  attempt: number,
  baseMs = 1000,
  maxMs = 30_000,
  random: () => number = Math.random
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(0, attempt - 1), 5))
  return Math.round(ceiling * (0.5 + random() * 0.5))
}
