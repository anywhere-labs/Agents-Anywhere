/**
 * Scroll-rest & top-overscroll monitor for Web / Desktop conversation scrollers.
 *
 * Mirrors iOS `WebViewPool.shouldDeferOlderPrepend` using modern web primitives:
 *   - Uses the native `scrollend` event (Chrome 114+ / Electron / Firefox 109+ / Safari 26.2+)
 *     so we know the exact moment inertial momentum and rubber-band overscroll reach velocity 0.
 *   - Falls back cleanly to a 120ms `scroll` idle debounce on older Safari builds without `scrollend`.
 *   - Tracks active touch/pointer drag and negative top overscroll (`el.scrollTop < 0`) so prepending
 *     older turns never fights an in-progress gesture or macOS/iOS rubber-band bounce.
 */

export interface ScrollRestState {
  /** True while the user is actively touching/dragging, coasting with momentum, or overscrolling above top. */
  movingOrHeld: boolean
  /** True specifically when pulled into negative top overscroll (`scrollTop < 0`) or holding near the top edge. */
  holdingTop: boolean
  /** True while a touch or pointer gesture is actively held down on the scroller (even if stationary). */
  pointerHeld: boolean
}

export interface ScrollRestMonitor {
  /** True when velocity is 0, no pointer/touch is active, and `scrollTop >= 0`. */
  isAtRest: () => boolean
  /** Snapshot of current movement / overscroll state for subtle UI hints ("松手加载更多"). */
  getState: () => ScrollRestState
  /**
   * Resolves immediately when already at rest; otherwise waits until `scrollend` (or fallback idle),
   * pointer release, and `scrollTop >= 0` before allowing a DOM prepend.
   */
  waitUntilRest: (signal?: AbortSignal) => Promise<void>
  dispose: () => void
}

const DEFAULT_FALLBACK_IDLE_MS = 120
const OVERSCROLL_RECOVER_QUIET_MS = 60
const SAFETY_MAX_WAIT_MS = 3500

export function createScrollRestMonitor(
  el: HTMLElement,
  options?: {
    fallbackIdleMs?: number
    overscrollQuietMs?: number
    maxWaitMs?: number
    supportsScrollEnd?: boolean
    onStateChange?: (state: ScrollRestState) => void
  }
): ScrollRestMonitor {
  const fallbackIdleMs = options?.fallbackIdleMs ?? DEFAULT_FALLBACK_IDLE_MS
  const overscrollQuietMs = options?.overscrollQuietMs ?? OVERSCROLL_RECOVER_QUIET_MS
  const maxWaitMs = options?.maxWaitMs ?? SAFETY_MAX_WAIT_MS
  const nativeScrollEnd =
    options?.supportsScrollEnd ?? (typeof window !== "undefined" && "onscrollend" in window)

  let disposed = false
  let touchActive = false
  let pointerActive = false
  let moving = false
  let sawTopOverscroll = el.scrollTop < 0
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null
  let quietTimer: ReturnType<typeof setTimeout> | null = null
  let lastState: ScrollRestState = {
    movingOrHeld: el.scrollTop < 0,
    holdingTop: el.scrollTop < 0,
    pointerHeld: false,
  }

  const waiters = new Set<() => void>()

  const isHeld = () => touchActive || pointerActive
  const isAtRest = () => !isHeld() && !moving && el.scrollTop >= 0

  const computeState = (): ScrollRestState => {
    const held = isHeld()
    const overscrollTop = el.scrollTop < 0
    const movingOrHeld = held || moving || overscrollTop
    const holdingTop = overscrollTop || (held && el.scrollTop <= 36)
    return { movingOrHeld, holdingTop, pointerHeld: held }
  }

  const emitStateIfChanged = () => {
    const next = computeState()
    if (
      next.movingOrHeld !== lastState.movingOrHeld ||
      next.holdingTop !== lastState.holdingTop ||
      next.pointerHeld !== lastState.pointerHeld
    ) {
      lastState = next
      options?.onStateChange?.(next)
    }
  }

  const clearQuietTimer = () => {
    if (quietTimer !== null) {
      clearTimeout(quietTimer)
      quietTimer = null
    }
  }

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
  }

  const flushWaiters = () => {
    if (waiters.size === 0) return
    const list = [...waiters]
    waiters.clear()
    for (const resolve of list) resolve()
  }

  const trySettle = () => {
    emitStateIfChanged()
    if (!isAtRest()) {
      clearQuietTimer()
      return
    }
    if (waiters.size === 0) {
      sawTopOverscroll = false
      return
    }
    if (sawTopOverscroll && overscrollQuietMs > 0) {
      if (quietTimer !== null) return
      quietTimer = setTimeout(() => {
        quietTimer = null
        if (disposed || !isAtRest()) return
        sawTopOverscroll = false
        emitStateIfChanged()
        flushWaiters()
      }, overscrollQuietMs)
      return
    }
    sawTopOverscroll = false
    flushWaiters()
  }

  const markScrollEnded = () => {
    clearFallbackTimer()
    if (el.scrollTop < 0) {
      // Still rubber-banding above 0: re-check briefly until bounce returns to >= 0.
      moving = true
      sawTopOverscroll = true
      emitStateIfChanged()
      fallbackTimer = setTimeout(markScrollEnded, Math.max(40, Math.min(80, fallbackIdleMs)))
      return
    }
    moving = false
    trySettle()
  }

  const onScroll = () => {
    if (disposed) return
    moving = true
    if (el.scrollTop < 0) {
      sawTopOverscroll = true
    }
    clearQuietTimer()
    emitStateIfChanged()
    clearFallbackTimer()
    // Even with native `scrollend`, keep a generous fallback timer (320ms) as a safety net for
    // edge cases where a browser swallows `scrollend` (e.g. compositor handoff or tiny 1px clamp).
    const idleDelay = nativeScrollEnd ? Math.max(260, fallbackIdleMs * 2) : fallbackIdleMs
    fallbackTimer = setTimeout(markScrollEnded, idleDelay)
  }

  const onScrollEnd = () => {
    if (disposed) return
    markScrollEnded()
  }

  const onTouchStart = () => {
    if (disposed) return
    touchActive = true
    clearQuietTimer()
    emitStateIfChanged()
  }

  const onTouchEnd = (ev?: Event) => {
    if (disposed) return
    if (!touchActive) return
    const touches = (ev as TouchEvent | undefined)?.touches
    if (ev?.type === "touchend" && touches && touches.length > 0) return
    touchActive = false
    trySettle()
  }

  const onPointerDown = () => {
    if (disposed) return
    pointerActive = true
    clearQuietTimer()
    emitStateIfChanged()
  }

  const onPointerUp = () => {
    if (disposed) return
    if (!pointerActive) return
    pointerActive = false
    trySettle()
  }

  el.addEventListener("scroll", onScroll, { passive: true })
  if (nativeScrollEnd) {
    el.addEventListener("scrollend", onScrollEnd, { passive: true })
  }
  el.addEventListener("touchstart", onTouchStart, { passive: true })
  el.addEventListener("pointerdown", onPointerDown, { passive: true })
  if (typeof window !== "undefined") {
    window.addEventListener("touchend", onTouchEnd, { passive: true })
    window.addEventListener("touchcancel", onTouchEnd, { passive: true })
    window.addEventListener("pointerup", onPointerUp, { passive: true })
    window.addEventListener("pointercancel", onPointerUp, { passive: true })
  }

  const waitUntilRest = (signal?: AbortSignal): Promise<void> => {
    if (disposed || signal?.aborted || isAtRest()) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      let done = false
      let safetyTimer: ReturnType<typeof setTimeout> | null = null
      const finish = () => {
        if (done) return
        done = true
        waiters.delete(finish)
        if (safetyTimer !== null) {
          clearTimeout(safetyTimer)
          safetyTimer = null
        }
        signal?.removeEventListener("abort", finish)
        resolve()
      }
      waiters.add(finish)
      signal?.addEventListener("abort", finish, { once: true })
      if (maxWaitMs > 0) {
        safetyTimer = setTimeout(finish, maxWaitMs)
      }
      trySettle()
    })
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    clearFallbackTimer()
    clearQuietTimer()
    el.removeEventListener("scroll", onScroll)
    if (nativeScrollEnd) {
      el.removeEventListener("scrollend", onScrollEnd)
    }
    el.removeEventListener("touchstart", onTouchStart)
    el.removeEventListener("pointerdown", onPointerDown)
    if (typeof window !== "undefined") {
      window.removeEventListener("touchend", onTouchEnd)
      window.removeEventListener("touchcancel", onTouchEnd)
      window.removeEventListener("pointerup", onPointerUp)
      window.removeEventListener("pointercancel", onPointerUp)
    }
    flushWaiters()
  }

  return {
    isAtRest,
    getState: () => lastState,
    waitUntilRest,
    dispose,
  }
}
