// Synchronizes Desktop native sidebar translucency attributes (`data-desktop-sidebar-translucent` and
// `data-desktop-sidebar-translucency`) on `<html>` and caches the latest preference in `localStorage`
// so `RootLayout`'s cold-start inline script can restore it before first paint without flicker.
import type { DesktopSidebarTranslucencyLevel } from "@/lib/platform/desktop"

export const SIDEBAR_TRANSLUCENCY_CACHE_KEY = "aa.desktop.sidebarTranslucency"
export const SIDEBAR_TRANSLUCENCY_EVENT = "aa:desktop-sidebar-translucency"

export const DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL: DesktopSidebarTranslucencyLevel = 20

export interface SidebarTranslucencyState {
  enabled: boolean
  level: DesktopSidebarTranslucencyLevel
}

export function normalizeSidebarTranslucencyLevel(value: unknown): DesktopSidebarTranslucencyLevel {
  if (value === 10 || value === 20 || value === 30) return value
  return DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL
}

export function readCachedSidebarTranslucency(): SidebarTranslucencyState | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(SIDEBAR_TRANSLUCENCY_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { enabled?: unknown; level?: unknown }
    if (typeof parsed.enabled !== "boolean") return null
    return {
      enabled: parsed.enabled,
      level: normalizeSidebarTranslucencyLevel(parsed.level),
    }
  } catch {
    return null
  }
}

export function applySidebarTranslucencyToDocument(
  doc: Document,
  state: SidebarTranslucencyState,
  options?: { persist?: boolean; notify?: boolean }
): void {
  const root = doc.documentElement
  const level = normalizeSidebarTranslucencyLevel(state.level)
  if (state.enabled) {
    root.dataset.desktopSidebarTranslucent = "true"
    root.dataset.desktopSidebarTranslucency = String(level)
  } else {
    delete root.dataset.desktopSidebarTranslucent
    delete root.dataset.desktopSidebarTranslucency
  }
  if (options?.persist !== false && typeof window !== "undefined") {
    try {
      window.localStorage.setItem(
        SIDEBAR_TRANSLUCENCY_CACHE_KEY,
        JSON.stringify({ enabled: state.enabled, level })
      )
    } catch {
      // Ignore private/unavailable storage
    }
  }
  if (options?.notify !== false && typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<SidebarTranslucencyState>(SIDEBAR_TRANSLUCENCY_EVENT, {
        detail: { enabled: state.enabled, level },
      })
    )
  }
}
