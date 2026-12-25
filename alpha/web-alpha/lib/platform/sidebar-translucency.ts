// Synchronizes Desktop native sidebar translucency attributes (`data-desktop-sidebar-translucent`,
// `data-desktop-sidebar-translucency`, and on Windows `data-desktop-sidebar-material`) on `<html>`
// and caches the latest preference in `localStorage` so `RootLayout`'s cold-start inline script
// can restore it before first paint without flicker.
import type {
  DesktopSidebarTranslucencyLevel,
  DesktopSidebarTranslucencyMaterial,
} from "@/lib/platform/desktop"

export const SIDEBAR_TRANSLUCENCY_CACHE_KEY = "aa.desktop.sidebarTranslucency"
export const SIDEBAR_TRANSLUCENCY_EVENT = "aa:desktop-sidebar-translucency"

export const DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL: DesktopSidebarTranslucencyLevel = 20
export const DEFAULT_SIDEBAR_TRANSLUCENCY_MATERIAL: DesktopSidebarTranslucencyMaterial = "mica"

export interface SidebarTranslucencyState {
  enabled: boolean
  level: DesktopSidebarTranslucencyLevel
  material?: DesktopSidebarTranslucencyMaterial
}

export function normalizeSidebarTranslucencyLevel(value: unknown): DesktopSidebarTranslucencyLevel {
  if (value === 10 || value === 20 || value === 30) return value
  return DEFAULT_SIDEBAR_TRANSLUCENCY_LEVEL
}

export function normalizeSidebarTranslucencyMaterial(value: unknown): DesktopSidebarTranslucencyMaterial {
  if (value === "mica" || value === "acrylic") return value
  return DEFAULT_SIDEBAR_TRANSLUCENCY_MATERIAL
}

export function readCachedSidebarTranslucency(): SidebarTranslucencyState | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(SIDEBAR_TRANSLUCENCY_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { enabled?: unknown; level?: unknown; material?: unknown }
    if (typeof parsed.enabled !== "boolean") return null
    return {
      enabled: parsed.enabled,
      level: normalizeSidebarTranslucencyLevel(parsed.level),
      ...(parsed.material === "mica" || parsed.material === "acrylic"
        ? { material: parsed.material }
        : {}),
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
  const material =
    state.material !== undefined ? normalizeSidebarTranslucencyMaterial(state.material) : undefined
  if (state.enabled) {
    root.dataset.desktopSidebarTranslucent = "true"
    root.dataset.desktopSidebarTranslucency = String(level)
    if (material) {
      root.dataset.desktopSidebarMaterial = material
    } else {
      delete root.dataset.desktopSidebarMaterial
    }
  } else {
    delete root.dataset.desktopSidebarTranslucent
    delete root.dataset.desktopSidebarTranslucency
    delete root.dataset.desktopSidebarMaterial
  }
  const normalizedState: SidebarTranslucencyState = {
    enabled: state.enabled,
    level,
    ...(material ? { material } : {}),
  }
  if (options?.persist !== false && typeof window !== "undefined") {
    try {
      window.localStorage.setItem(
        SIDEBAR_TRANSLUCENCY_CACHE_KEY,
        JSON.stringify(normalizedState)
      )
    } catch {
      // Ignore private/unavailable storage
    }
  }
  if (options?.notify !== false && typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<SidebarTranslucencyState>(SIDEBAR_TRANSLUCENCY_EVENT, {
        detail: normalizedState,
      })
    )
  }
}
