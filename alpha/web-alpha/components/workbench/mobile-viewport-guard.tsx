"use client"

// Mobile Web & PWA viewport hardening + single-entry history navigation guard:
//
// 1. `useMobileViewportLock`:
//    - Syncs `--aa-vvh` / `--aa-vvt` to `window.visualViewport` so iOS Safari and installed PWAs
//      keep the top header and bottom composer pinned cleanly above the software keyboard.
//    - Guards `touchmove` inside the fixed workbench shell so touching non-scrollable areas
//      (headers, composer chrome, empty states, or under-1-page chats where `scrollHeight <= clientHeight`)
//      or pulling past an already-pinned boundary never triggers iOS whole-page rubber-banding
//      or accidental pull-to-refresh, while preserving native 120fps scrolling on overflowing panes,
//      horizontal strips, multi-line textareas, swipeable drawers, xterm, and pinch-to-zoom.
//
// 2. `MobileSingleHistoryGuard`:
//    - Active on mobile web (including iOS/iPadOS Safari) and standalone PWAs, never in Desktop
//      Electron or normal desktop browsers.
//    - Downgrades same-origin `window.history.pushState` calls to `replaceState` while keeping the
//      real URL intact (e.g. `/sessions/...`, `/drive?...`) and preserving Next.js App Router's
//      internal history state and `usePathname` / `useSearchParams` synchronization.
//    - Because browser history depth never grows beyond the current entry, iOS WebKit's native
//      left-edge swipe-back gesture has no prior history entry to trigger against, while reloads
//      and copied/shared links continue to resolve to the real current route.

import { useEffect, useRef, type RefObject } from "react"

const EXEMPT_TOUCH_SELECTOR = [
  '[data-slot="drawer-popup"]',
  '[data-slot="drawer-viewport"]',
  '[data-slot="dialog-content"]',
  '[data-slot="image-viewer-stage"]',
  ".xterm",
  '[role="slider"]',
  'input[type="range"]',
].join(",")

const SCROLLABLE_OVERFLOW = new Set(["auto", "scroll"])

function isElement(node: EventTarget | null): node is HTMLElement {
  return Boolean(node && typeof node === "object" && "nodeType" in node && (node as Node).nodeType === 1)
}

function getOverflowStyle(el: HTMLElement): { x: string; y: string } {
  const style = window.getComputedStyle(el)
  return { x: style.overflowX, y: style.overflowY }
}

/** True when at least one ancestor between `target` and `root` currently overflows and can scroll. */
export function hasAnyScrollableAncestor(target: EventTarget | null, root: HTMLElement | null): boolean {
  let node: HTMLElement | null = isElement(target)
    ? target
    : target && typeof target === "object" && "parentElement" in target
      ? ((target as Node).parentElement as HTMLElement | null)
      : null

  while (node && node !== root) {
    const { x, y } = getOverflowStyle(node)
    if (SCROLLABLE_OVERFLOW.has(y) && node.scrollHeight > node.clientHeight + 1) return true
    if (SCROLLABLE_OVERFLOW.has(x) && node.scrollWidth > node.clientWidth + 1) return true
    node = node.parentElement
  }
  return false
}

export interface TouchScrollEvaluationInput {
  target: EventTarget | null
  root: HTMLElement | null
  dx: number
  dy: number
  isMultiTouch?: boolean
  isZoomed?: boolean
}

/**
 * Pure decision helper for the mobile touchmove guard.
 * Returns `true` when the gesture should be prevented so iOS Safari / mobile browsers
 * do not rubber-band the entire page or trigger accidental pull-to-refresh.
 */
export function shouldPreventTouchScroll({
  target,
  root,
  dx,
  dy,
  isMultiTouch = false,
  isZoomed = false,
}: TouchScrollEvaluationInput): boolean {
  if (isMultiTouch || isZoomed) return false

  const node: HTMLElement | null = isElement(target)
    ? target
    : target && typeof target === "object" && "parentElement" in target
      ? ((target as Node).parentElement as HTMLElement | null)
      : null

  if (!node) return true
  if (node.closest(EXEMPT_TOUCH_SELECTOR)) return false

  // If nothing under the finger overflows in either direction (e.g. under-1-page chat,
  // centered empty greeting, top header, or composer chrome), block immediately on pixel 0.
  if (!hasAnyScrollableAncestor(node, root)) return true

  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  if (absX === 0 && absY === 0) return false

  const horizontal = absX > absY
  let cur: HTMLElement | null = node
  while (cur && cur !== root) {
    const { x, y } = getOverflowStyle(cur)
    if (horizontal) {
      if (SCROLLABLE_OVERFLOW.has(x) && cur.scrollWidth > cur.clientWidth + 1) {
        const canScrollLeft = dx > 0 && cur.scrollLeft > 0
        const canScrollRight = dx < 0 && cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1
        if (canScrollLeft || canScrollRight) return false
      }
    } else if (SCROLLABLE_OVERFLOW.has(y) && cur.scrollHeight > cur.clientHeight + 1) {
      const canScrollUp = dy > 0 && cur.scrollTop > 0
      const canScrollDown = dy < 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 1
      if (canScrollUp || canScrollDown) return false
    }
    cur = cur.parentElement
  }

  return true
}

/**
 * Locks the mobile workbench viewport to `window.visualViewport` and prevents iOS Safari / PWA
 * whole-page rubber-band bounce on non-overflowing chats and fixed chrome.
 */
export function useMobileViewportLock(shellRef: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    if (!active || typeof window === "undefined") return
    const docEl = document.documentElement

    const syncVisualViewport = () => {
      const vv = window.visualViewport
      if (!vv) {
        docEl.style.removeProperty("--aa-vvh")
        docEl.style.removeProperty("--aa-vvt")
        return
      }
      // Do not fight intentional user pinch-zoom.
      if (vv.scale > 1.01) return

      const keyboardLikelyOpen = window.innerHeight - vv.height > 60 || vv.offsetTop > 0
      if (keyboardLikelyOpen) {
        docEl.style.setProperty("--aa-vvh", `${Math.max(240, Math.round(vv.height))}px`)
        docEl.style.setProperty("--aa-vvt", `${Math.max(0, Math.round(vv.offsetTop))}px`)
      } else {
        docEl.style.removeProperty("--aa-vvh")
        docEl.style.removeProperty("--aa-vvt")
      }
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0)
      }
    }

    let rafId = 0
    const scheduleSync = () => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        syncVisualViewport()
      })
    }

    syncVisualViewport()

    const onVisibilitySync = () => {
      if (document.visibilityState === "visible") scheduleSync()
    }
    const vv = window.visualViewport
    vv?.addEventListener("resize", scheduleSync)
    vv?.addEventListener("scroll", scheduleSync)
    window.addEventListener("resize", scheduleSync)
    window.addEventListener("orientationchange", scheduleSync)
    window.addEventListener("focusout", scheduleSync)
    window.addEventListener("pageshow", scheduleSync)
    document.addEventListener("visibilitychange", onVisibilitySync)

    const shell = shellRef.current
    let startX = 0
    let startY = 0
    let gestureAllowed = false

    const onTouchStart = (e: TouchEvent) => {
      gestureAllowed = false
      if (e.touches.length !== 1) {
        gestureAllowed = true
        return
      }
      const touch = e.touches[0]!
      startX = touch.clientX
      startY = touch.clientY
      const target = e.target
      const el = isElement(target)
        ? target
        : target && typeof target === "object" && "parentElement" in target
          ? ((target as Node).parentElement as HTMLElement | null)
          : null
      if (el?.closest(EXEMPT_TOUCH_SELECTOR)) {
        gestureAllowed = true
      }
    }

    const onTouchMove = (e: TouchEvent) => {
      if (gestureAllowed || e.defaultPrevented) return
      if (e.touches.length !== 1) {
        gestureAllowed = true
        return
      }
      const isZoomed = (window.visualViewport?.scale ?? 1) > 1.01
      if (isZoomed) {
        gestureAllowed = true
        return
      }
      const touch = e.touches[0]!
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY

      const prevent = shouldPreventTouchScroll({
        target: e.target,
        root: shell,
        dx,
        dy,
        isMultiTouch: false,
        isZoomed: false,
      })
      if (prevent) {
        if (e.cancelable) e.preventDefault()
      } else if (Math.abs(dx) > 0 || Math.abs(dy) > 0) {
        // Once an overflowing inner scroller genuinely accepts inward scroll, let the rest
        // of this single touch gesture run natively at 120fps (preserving local momentum/bounce).
        gestureAllowed = true
      }
    }

    const resetGesture = () => {
      gestureAllowed = false
    }

    shell?.addEventListener("touchstart", onTouchStart, { passive: true })
    shell?.addEventListener("touchmove", onTouchMove, { passive: false })
    shell?.addEventListener("touchend", resetGesture, { passive: true })
    shell?.addEventListener("touchcancel", resetGesture, { passive: true })

    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      vv?.removeEventListener("resize", scheduleSync)
      vv?.removeEventListener("scroll", scheduleSync)
      window.removeEventListener("resize", scheduleSync)
      window.removeEventListener("orientationchange", scheduleSync)
      window.removeEventListener("focusout", scheduleSync)
      window.removeEventListener("pageshow", scheduleSync)
      document.removeEventListener("visibilitychange", onVisibilitySync)
      shell?.removeEventListener("touchstart", onTouchStart)
      shell?.removeEventListener("touchmove", onTouchMove)
      shell?.removeEventListener("touchend", resetGesture)
      shell?.removeEventListener("touchcancel", resetGesture)
      docEl.style.removeProperty("--aa-vvh")
      docEl.style.removeProperty("--aa-vvt")
    }
  }, [active, shellRef])
}

// ── Mobile / PWA Single-Entry History Guard ───────────────────────────────────────────────────────────────────────

function isSameOriginOrEmptyHistoryUrl(url: string | URL | null | undefined): boolean {
  if (url === undefined || url === null || url === "") return true
  const raw = String(url)
  if (raw.startsWith("/") && !raw.startsWith("//")) return true
  if (raw.startsWith("?") || raw.startsWith("#")) return true
  try {
    const base =
      window.location?.href ||
      `https://aa.local${window.location?.pathname ?? "/"}${window.location?.search ?? ""}`
    const parsed = new URL(raw, base)
    const expectedOrigin = window.location?.origin || new URL(base).origin
    return parsed.origin === expectedOrigin
  } catch {
    return false
  }
}

/**
 * Intercept `window.history.pushState` while single-entry history mode is enabled and delegate
 * same-origin (or state-only) calls to `replaceState`.
 *
 * Mount-order safe with Next.js App Router's `<Router>` history patch in both orders:
 * - Mounted BEFORE Next's patch: Next captures `wrappedPushState` as its `originalPushState`.
 *   Next internal writes (`__NA` / `_N`) pass through to `wrappedPushState` → native `replaceState`;
 *   external writes still run Next's `copyNextJsInternalHistoryState` + `applyUrlFromHistoryPushReplace`
 *   before hitting `wrappedPushState` → native `replaceState`.
 * - Mounted AFTER Next's patch: `wrappedPushState` delegates to `prevReplaceState` (Next's patched
 *   `replaceState`), which runs the exact same internal pass-through / external sync logic before
 *   calling native `replaceState`.
 * - On uninstall, `active` flips to `false` so even if Next still holds a bound reference to
 *   `wrappedPushState`, calls immediately fall through to `prevPushState`.
 */
export function installSingleHistoryGuard(isEnabled: () => boolean): () => void {
  if (typeof window === "undefined") return () => {}
  const prevPushState = window.history.pushState
  const prevReplaceState = window.history.replaceState
  let active = true

  function wrappedPushState(
    this: History,
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) {
    if (!active || !isEnabled() || !isSameOriginOrEmptyHistoryUrl(url)) {
      return prevPushState.call(this, data, unused, url)
    }
    return prevReplaceState.call(this, data, unused, url)
  }

  window.history.pushState = wrappedPushState

  return () => {
    active = false
    if (window.history.pushState === wrappedPushState) {
      window.history.pushState = prevPushState
    }
  }
}

export function MobileSingleHistoryGuard({ enabled }: { enabled: boolean }) {
  const enabledRef = useRef(enabled)

  useEffect(() => {
    enabledRef.current = enabled
  }, [enabled])

  useEffect(() => {
    return installSingleHistoryGuard(() => enabledRef.current)
  }, [])

  return null
}
