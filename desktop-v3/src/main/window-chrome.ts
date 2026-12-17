/**
 * Pure OS window chrome & backdrop material resolver and live `BrowserWindow` applier for
 * light/dark canvas colors, Windows transparent `titleBarOverlay` (`56px`), macOS `under-window`
 * vibrancy, and Windows 11 Mica/Acrylic backdrops.
 *
 * Invariants:
 * - When native translucency is `active`, `backgroundColor` MUST be `#00000000` so Chromium does
 *   not paint an opaque layer over vibrancy/Mica.
 * - Windows translucency requires Windows 11 22H2+ (`build >= 22621`); `applyWindowBackdrop`
 *   falls back from `acrylic` to `mica` if DWM/GPU rejects Acrylic.
 *
 * Gotchas:
 * - Kept Electron-import-free so unit tests run directly in Node; Windows `titleBarOverlay.color`
 *   uses transparent RGBA so scrolling content and top blur stay visible behind window buttons.
 */
import type { DesktopSidebarTranslucencyMaterial } from "../shared/bridge.js"

export interface WindowChromeColors {
  isDark: boolean
  /** Opaque canvas background color passed to `BrowserWindow({ backgroundColor })` and `win.setBackgroundColor`. */
  bg: string
  /** High-contrast caption glyph color (`— □ ×`) for Windows `titleBarOverlay`. */
  symbolColor: string
  /**
   * Windows `titleBarOverlay` config: fully transparent RGBA matching the active theme's RGB
   * so scrolling thread content and the progressive-blur header remain visible behind `— □ ×`
   * instead of being blocked by a solid rectangle.
   */
  titleBarOverlay: {
    color: string
    symbolColor: string
    height: number
  }
}

export const WINDOWS_TITLEBAR_OVERLAY_HEIGHT = 56
/** Windows 11 22H2 (build 22621) is the minimum build supporting `DWMWA_SYSTEMBACKDROP_TYPE` / Electron `backgroundMaterial`. */
export const WINDOWS_MICA_MIN_BUILD = 22621

export function resolveWindowChromeColors(isDark: boolean): WindowChromeColors {
  const bg = isDark ? "#000000" : "#ffffff"
  const symbolColor = isDark ? "#fafafa" : "#09090b"
  const overlayColor = isDark ? "#00000000" : "#ffffff00"
  return {
    isDark,
    bg,
    symbolColor,
    titleBarOverlay: {
      color: overlayColor,
      symbolColor,
      height: WINDOWS_TITLEBAR_OVERLAY_HEIGHT,
    },
  }
}

/**
 * Determine whether this host OS natively supports Electron's window backdrop material
 * (macOS `NSVisualEffectView` vibrancy, or Windows 11 22H2+ DWM Mica / Acrylic).
 */
export function supportsNativeSidebarTranslucency(
  platform: NodeJS.Platform,
  osRelease: string
): boolean {
  if (platform === "darwin") return true
  if (platform === "win32") {
    const parts = osRelease.split(".").map((n) => Number.parseInt(n, 10))
    const major = parts[0] ?? 0
    const build = parts[2] ?? 0
    if (!Number.isFinite(major) || !Number.isFinite(build)) return false
    return major > 10 || (major === 10 && build >= WINDOWS_MICA_MIN_BUILD)
  }
  return false
}

export interface WindowBackdropConfig {
  supported: boolean
  /** True when native vibrancy (macOS) or Mica / Acrylic (Windows 11) is active on the BrowserWindow. */
  active: boolean
  /**
   * Must be `#00000000` when `active` is true so Chromium does not paint an opaque surface over
   * macOS vibrancy or Windows 11 Mica / Acrylic; falls back to opaque `#000000` / `#ffffff` when disabled or unsupported.
   */
  backgroundColor: string
  /** macOS `BrowserWindow` vibrancy material (`under-window` for universal native blur). */
  macVibrancy: "under-window" | null
  macVisualEffectState: "followWindow" | undefined
  /** Windows 11 `BrowserWindow` system backdrop material (`mica` default, optional `acrylic`, or `none` when inactive). */
  winBackgroundMaterial: DesktopSidebarTranslucencyMaterial | "none"
  titleBarOverlay: WindowChromeColors["titleBarOverlay"]
}

export function resolveWindowBackdrop(options: {
  platform: NodeJS.Platform
  osRelease: string
  isDark: boolean
  sidebarTranslucency: boolean
  sidebarTranslucencyMaterial?: DesktopSidebarTranslucencyMaterial
}): WindowBackdropConfig {
  const chrome = resolveWindowChromeColors(options.isDark)
  const supported = supportsNativeSidebarTranslucency(options.platform, options.osRelease)
  const active = supported && options.sidebarTranslucency
  const winMaterial: DesktopSidebarTranslucencyMaterial =
    options.sidebarTranslucencyMaterial === "acrylic" ? "acrylic" : "mica"
  return {
    supported,
    active,
    backgroundColor: active ? "#00000000" : chrome.bg,
    macVibrancy: options.platform === "darwin" && active ? "under-window" : null,
    macVisualEffectState: options.platform === "darwin" && active ? "followWindow" : undefined,
    winBackgroundMaterial: options.platform === "win32" && active ? winMaterial : "none",
    titleBarOverlay: chrome.titleBarOverlay,
  }
}

export interface WindowBackdropTarget {
  setBackgroundColor: (color: string) => void
  setVibrancy?: (type: "under-window" | null) => void
  setBackgroundMaterial?: (material: DesktopSidebarTranslucencyMaterial | "none") => void
  setTitleBarOverlay?: (overlay: WindowChromeColors["titleBarOverlay"]) => void
}

/** Apply native backdrop & theme chrome live to an existing BrowserWindow without restarting. */
export function applyWindowBackdrop(
  win: WindowBackdropTarget,
  platform: NodeJS.Platform,
  backdrop: WindowBackdropConfig
): void {
  win.setBackgroundColor(backdrop.backgroundColor)
  if (platform === "darwin") {
    try {
      win.setVibrancy?.(backdrop.macVibrancy)
    } catch {
      // Ignore if unsupported by host macOS build
    }
  } else if (platform === "win32") {
    if (backdrop.supported) {
      try {
        win.setBackgroundMaterial?.(backdrop.winBackgroundMaterial)
      } catch {
        // Acrylic can fail on incompatible GPUs/drivers; fall back gracefully to Mica.
        if (backdrop.winBackgroundMaterial === "acrylic") {
          try {
            win.setBackgroundMaterial?.("mica")
          } catch {
            // Ignore on Windows builds that reject DWMWA_SYSTEMBACKDROP_TYPE
          }
        }
      }
    }
    try {
      win.setTitleBarOverlay?.(backdrop.titleBarOverlay)
    } catch {
      // Not supported on older Windows builds
    }
  }
}
