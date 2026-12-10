import * as React from "react"

import { isDesktopApp } from "@/lib/platform/desktop"

const MOBILE_BREAKPOINT = 768
const MOBILE_WIDTH_QUERY = `(max-width: ${MOBILE_BREAKPOINT - 1}px)`
const COARSE_POINTER_QUERY = "(pointer: coarse)"
const STANDALONE_DISPLAY_QUERY = "(display-mode: standalone)"

function subscribeMobileWidth(onChange: () => void) {
  const mql = window.matchMedia(MOBILE_WIDTH_QUERY)
  mql.addEventListener("change", onChange)
  return () => mql.removeEventListener("change", onChange)
}

export function useIsMobile() {
  return React.useSyncExternalStore(
    subscribeMobileWidth,
    () => window.matchMedia(MOBILE_WIDTH_QUERY).matches,
    // Prerendered HTML is the desktop layout.
    () => false
  )
}

function isStandaloneNavigator(): boolean {
  if (typeof navigator === "undefined") return false
  return Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
}

/** True on iOS / iPadOS WebKit (including iPadOS desktop mode where `platform` is `MacIntel` with multi-touch). */
export function isIosDevice(nav?: Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">): boolean {
  const target = nav ?? (typeof navigator !== "undefined" ? navigator : undefined)
  if (!target) return false
  const ua = target.userAgent || ""
  if (/\b(iPhone|iPod|iPad)\b/i.test(ua)) return true
  return target.platform === "MacIntel" && (target.maxTouchPoints ?? 0) > 1
}

function getIsMobileWebSnapshot(): boolean {
  if (typeof window === "undefined" || isDesktopApp()) return false
  return (
    window.matchMedia(MOBILE_WIDTH_QUERY).matches ||
    window.matchMedia(COARSE_POINTER_QUERY).matches ||
    window.matchMedia(STANDALONE_DISPLAY_QUERY).matches ||
    isStandaloneNavigator() ||
    isIosDevice()
  )
}

function subscribeMobileWeb(onChange: () => void) {
  const queries = [
    window.matchMedia(MOBILE_WIDTH_QUERY),
    window.matchMedia(COARSE_POINTER_QUERY),
    window.matchMedia(STANDALONE_DISPLAY_QUERY),
  ]
  for (const mql of queries) mql.addEventListener("change", onChange)
  return () => {
    for (const mql of queries) mql.removeEventListener("change", onChange)
  }
}

/**
 * True on mobile web viewports, coarse-pointer touch devices (phones/tablets), or installed PWAs,
 * and always false inside the Desktop Electron app.
 */
export function useIsMobileWeb() {
  return React.useSyncExternalStore(
    subscribeMobileWeb,
    getIsMobileWebSnapshot,
    () => false
  )
}
