"use client"

// Mobile Web & PWA viewport hardening + optional browser address-bar URL pinning:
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
// 2. `MobileAddressBarPinner`:
//    - When enabled on mobile web / PWA (default ON, never active in Desktop Electron), pins the
//      browser address bar to `/` via the unpatched `History.prototype.replaceState` so Next.js App
//      Router's internal state (`usePathname`, `useParams`, `useSearchParams`) remains untouched.
//    - Stores the real URL in `history.state.__aaRealUrl` and transparently restores it in a
//      capture-phase `popstate` listener so Back/Forward navigation and toggling the setting off
//      both work seamlessly without reloading the page.

import { Suspense, useEffect, useRef, type RefObject } from "react"
import { usePathname, useSearchParams } from "next/navigation"

export const PINNED_ADDRESS_BAR_URL = "/"
export const PINNED_REAL_URL_STATE_KEY = "__aaRealUrl"

const EXEMPT_TOUCH_SELECTOR = [
  '[data-slot="drawer-popup"]',
  '[data-slot="drawer-viewport"]',
  '[data-slot="dialog-content"]',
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

// ── Mobile / PWA Address Bar URL Pinner ───────────────────────────────────────────────────────────────────────────

type PinnedHistoryState = Record<string, unknown> & {
  [PINNED_REAL_URL_STATE_KEY]?: string
}

function nativeReplaceState(state: unknown, url: string) {
  try {
    History.prototype.replaceState.call(window.history, state, "", url)
  } catch {
    // Ignore restricted/opaque origin errors (e.g. sandboxed test environments).
  }
}

function normalizeSameOriginHistoryUrl(url: string | URL | null | undefined): string | null {
  if (url === undefined || url === null || url === "") return null
  const raw = String(url)
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    try {
      const parsed = new URL(raw, "https://aa.local")
      return `${parsed.pathname}${parsed.search}${parsed.hash}`
    } catch {
      return raw
    }
  }
  try {
    const base =
      window.location?.href ||
      `https://aa.local${window.location?.pathname ?? "/"}${window.location?.search ?? ""}`
    const parsed = new URL(raw, base)
    const expectedOrigin = window.location?.origin || new URL(base).origin
    if (parsed.origin !== expectedOrigin) return null
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return null
  }
}

function attachPinnedRealUrl(state: unknown, realUrl: string): PinnedHistoryState {
  const base: PinnedHistoryState = state && typeof state === "object" ? { ...(state as PinnedHistoryState) } : {}
  if (realUrl !== PINNED_ADDRESS_BAR_URL) {
    base[PINNED_REAL_URL_STATE_KEY] = realUrl
  } else {
    delete base[PINNED_REAL_URL_STATE_KEY]
  }
  return base
}

/**
 * Intercept `window.history.pushState` / `replaceState` while address-bar pinning is active so
 * Next.js App Router's `HistoryUpdater` (including multi-step redirects like `/drive?ref=...` →
 * `/drive?path=...&file=...`, same-route refreshes, and async `popstate` commits) never flashes
 * or leaves a non-root URL in the mobile browser address bar.
 */
export function installAddressBarPinGuard(isEnabled: () => boolean): () => void {
  if (typeof window === "undefined") return () => {}
  const prevPushState = window.history.pushState
  const prevReplaceState = window.history.replaceState

  const wrap = (prev: History["pushState"] | History["replaceState"]): History["pushState"] =>
    function wrappedHistoryMethod(
      this: History,
      data: unknown,
      unused: string,
      url?: string | URL | null
    ) {
      if (!isEnabled()) {
        return prev.call(this, data, unused, url)
      }
      const nextRealUrl = normalizeSameOriginHistoryUrl(url)
      if (nextRealUrl === null) {
        return prev.call(this, data, unused, url)
      }
      const isNextInternal = Boolean(
        data && typeof data === "object" && ("__NA" in data || "_N" in data)
      )
      if (isNextInternal) {
        const nextState = attachPinnedRealUrl(data, nextRealUrl)
        return prev.call(this, nextState, unused, PINNED_ADDRESS_BAR_URL)
      }
      // Let Next.js's own wrapper observe the real URL first so `usePathname` / `useSearchParams`
      // stay synchronized, then immediately re-pin the visible address bar to `/`.
      const result = prev.call(this, data, unused, url)
      if (nextRealUrl !== PINNED_ADDRESS_BAR_URL) {
        const pinnedState = attachPinnedRealUrl(window.history.state, nextRealUrl)
        nativeReplaceState(pinnedState, PINNED_ADDRESS_BAR_URL)
      }
      return result
    }

  const wrappedPushState = wrap(prevPushState)
  const wrappedReplaceState = wrap(prevReplaceState)
  window.history.pushState = wrappedPushState
  window.history.replaceState = wrappedReplaceState

  return () => {
    if (window.history.pushState === wrappedPushState) {
      window.history.pushState = prevPushState
    }
    if (window.history.replaceState === wrappedReplaceState) {
      window.history.replaceState = prevReplaceState
    }
  }
}

export function formatRouteUrl(pathname: string, search: string): string {
  const base = pathname || PINNED_ADDRESS_BAR_URL
  return search ? `${base}?${search}` : base
}

export function readPinnedRealUrl(state: unknown): string | null {
  if (!state || typeof state !== "object") return null
  const val = (state as PinnedHistoryState)[PINNED_REAL_URL_STATE_KEY]
  return typeof val === "string" && val.startsWith("/") ? val : null
}

/**
 * Pin the current browser address bar to `/` while preserving Next.js App Router's internal
 * history state and recording the real route URL in `history.state.__aaRealUrl`.
 */
export function pinAddressBarUrl(pathname: string, search: string): void {
  if (typeof window === "undefined") return
  const currentLocation = `${window.location.pathname}${window.location.search}${window.location.hash}`
  const routeUrl = formatRouteUrl(pathname, search)
  const existingState =
    window.history.state && typeof window.history.state === "object"
      ? (window.history.state as PinnedHistoryState)
      : {}

  const realUrl =
    currentLocation !== PINNED_ADDRESS_BAR_URL
      ? currentLocation
      : readPinnedRealUrl(existingState) ?? routeUrl

  const alreadyPinned =
    currentLocation === PINNED_ADDRESS_BAR_URL &&
    (realUrl === PINNED_ADDRESS_BAR_URL || existingState[PINNED_REAL_URL_STATE_KEY] === realUrl)
  if (alreadyPinned) return

  const nextState: PinnedHistoryState = {
    ...existingState,
    ...(realUrl !== PINNED_ADDRESS_BAR_URL ? { [PINNED_REAL_URL_STATE_KEY]: realUrl } : {}),
  }
  if (realUrl === PINNED_ADDRESS_BAR_URL) {
    delete nextState[PINNED_REAL_URL_STATE_KEY]
  }
  nativeReplaceState(nextState, PINNED_ADDRESS_BAR_URL)
}

/**
 * Restore the browser address bar from `/` back to the real route URL (called when the user
 * turns off the setting or navigates back via `popstate`).
 */
export function restoreAddressBarUrl(pathname: string, search: string): void {
  if (typeof window === "undefined") return
  const existingState =
    window.history.state && typeof window.history.state === "object"
      ? (window.history.state as PinnedHistoryState)
      : {}
  const targetUrl = readPinnedRealUrl(existingState) ?? formatRouteUrl(pathname, search)
  const currentLocation = `${window.location.pathname}${window.location.search}${window.location.hash}`
  if (currentLocation === targetUrl && !(PINNED_REAL_URL_STATE_KEY in existingState)) return

  const cleanedState: PinnedHistoryState = { ...existingState }
  delete cleanedState[PINNED_REAL_URL_STATE_KEY]
  nativeReplaceState(cleanedState, targetUrl)
}

function MobileAddressBarPinnerInner({ enabled }: { enabled: boolean }) {
  const pathname = usePathname() || PINNED_ADDRESS_BAR_URL
  const searchParams = useSearchParams()
  const search = searchParams?.toString() ?? ""
  const wasEnabledRef = useRef(false)
  const enabledRef = useRef(enabled)
  const latestRouteRef = useRef({ pathname, search })
  useEffect(() => {
    enabledRef.current = enabled
    latestRouteRef.current = { pathname, search }
  }, [enabled, pathname, search])

  // Pin after synchronous child & parent `useEffect`s finish reading `window.location.search`,
  // and immediately restore the real URL when the setting is turned off.
  useEffect(() => {
    let cancelled = false
    if (enabled) {
      wasEnabledRef.current = true
      queueMicrotask(() => {
        if (!cancelled) pinAddressBarUrl(pathname, search)
      })
    } else if (wasEnabledRef.current) {
      wasEnabledRef.current = false
      restoreAddressBarUrl(pathname, search)
    }
    return () => {
      cancelled = true
    }
  }, [enabled, pathname, search])

  // Capture-phase popstate handler + history write guard stay mounted so:
  // - Any pushState/replaceState while enabled pins directly to `/` with zero URL flash.
  // - Returning from external preview tabs (`pageshow` / `visibilitychange`) or hash changes re-pin cleanly.
  // - Even after turning the toggle OFF, pressing Back onto an earlier pinned entry still restores its real URL.
  useEffect(() => {
    if (typeof window === "undefined") return
    let rafId = 0
    const uninstallHistoryGuard = installAddressBarPinGuard(() => enabledRef.current)
    const repinCurrent = () => {
      if (!enabledRef.current) return
      const { pathname: curPath, search: curSearch } = latestRouteRef.current
      pinAddressBarUrl(curPath, curSearch)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") repinCurrent()
    }
    const onPopState = (event: PopStateEvent) => {
      const realUrl = readPinnedRealUrl(event.state)
      if (realUrl && realUrl !== PINNED_ADDRESS_BAR_URL) {
        if (enabledRef.current) {
          nativeReplaceState(event.state, realUrl)
          if (rafId) cancelAnimationFrame(rafId)
          rafId = requestAnimationFrame(() => {
            rafId = 0
            repinCurrent()
          })
        } else {
          const cleanedState: PinnedHistoryState =
            event.state && typeof event.state === "object"
              ? { ...(event.state as PinnedHistoryState) }
              : {}
          delete cleanedState[PINNED_REAL_URL_STATE_KEY]
          nativeReplaceState(cleanedState, realUrl)
        }
      }
    }
    window.addEventListener("popstate", onPopState, { capture: true })
    window.addEventListener("hashchange", repinCurrent)
    window.addEventListener("pageshow", repinCurrent)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      uninstallHistoryGuard()
      window.removeEventListener("popstate", onPopState, { capture: true })
      window.removeEventListener("hashchange", repinCurrent)
      window.removeEventListener("pageshow", repinCurrent)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [])

  return null
}

export function MobileAddressBarPinner({ enabled }: { enabled: boolean }) {
  return (
    <Suspense fallback={null}>
      <MobileAddressBarPinnerInner enabled={enabled} />
    </Suspense>
  )
}
