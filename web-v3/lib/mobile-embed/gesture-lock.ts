// Tracks whether an active touch gesture in mobile WebView started inside a horizontally
// scrolled container (e.g. a wide Markdown table or fenced code block with `scrollLeft > 0`),
// and notifies the native shell via `chrome.gesture_lock` so left-edge drawer swipes yield to
// scrolling back to column 1 instead of stealing the drag.

import type { MobileBridge } from "./bridge"

/**
 * Returns `true` when `target` is inside an ancestor horizontal scroll container that is
 * currently scrolled right (`scrollLeft > 1`) and therefore able to scroll back toward the
 * left edge on a right-swipe gesture.
 */
export function hasScrollableLeftAncestor(target: EventTarget | null): boolean {
  if (!target || typeof Element === "undefined") return false
  let el: Element | null =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null

  while (el && el !== document.body && el !== document.documentElement) {
    // Fast check before touching getComputedStyle so normal taps incur zero style recalc.
    if (el.scrollLeft > 1 && el.scrollWidth > el.clientWidth + 1) {
      if (el instanceof HTMLElement && el.dataset.aaHscroll === "true") {
        return true
      }
      if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const overflowX = window.getComputedStyle(el).overflowX
        if (overflowX === "auto" || overflowX === "scroll") {
          return true
        }
      }
    }
    el = el.parentElement
  }

  return false
}

/**
 * Installs passive capture touch listeners on `doc` that mirror horizontal-scroll gesture lock
 * state to the native shell via `bridge.setHorizontalGestureLock(...)`.
 */
export function installHorizontalScrollGestureLock(
  bridge: Pick<MobileBridge, "setHorizontalGestureLock">,
  doc: Document | null = typeof document !== "undefined" ? document : null,
  win: Window | null = typeof window !== "undefined" ? window : null
): () => void {
  if (!doc) return () => {}

  const onTouchStart = (event: TouchEvent) => {
    const target = event.touches?.[0]?.target ?? event.target
    bridge.setHorizontalGestureLock(hasScrollableLeftAncestor(target))
  }

  const release = () => {
    bridge.setHorizontalGestureLock(false)
  }

  const onTouchEnd = (event: TouchEvent) => {
    if (!event.touches || event.touches.length === 0) {
      release()
    }
  }

  doc.addEventListener("touchstart", onTouchStart, { capture: true, passive: true })
  doc.addEventListener("touchend", onTouchEnd, { capture: true, passive: true })
  doc.addEventListener("touchcancel", release, { capture: true, passive: true })
  win?.addEventListener("blur", release)

  return () => {
    doc.removeEventListener("touchstart", onTouchStart, { capture: true })
    doc.removeEventListener("touchend", onTouchEnd, { capture: true })
    doc.removeEventListener("touchcancel", release, { capture: true })
    win?.removeEventListener("blur", release)
    bridge.setHorizontalGestureLock(false)
  }
}
