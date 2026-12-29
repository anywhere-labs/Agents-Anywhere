// Desktop PWA Window Controls Overlay (WCO) geometry sync & dynamic `<meta name="theme-color">` helper.
//
// When installed as a desktop PWA in Chromium (Chrome / Edge) with `display_override: ["window-controls-overlay"]`,
// `navigator.windowControlsOverlay` exposes the exact safe titlebar rect (`x`, `y`, `width`, `height`) between
// OS/browser window controls (left traffic lights + right PWA menu on macOS; right PWA menu + `— □ ×` on Windows).
// Writing those measurements into `<html data-pwa-wco*>` and `--wco-{left,right,height}` lets the existing
// frameless desktop header, sidebar, tab-strip, and drag-region styles adapt seamlessly without guessing pixel widths.

export interface WindowControlsOverlayRect {
  x: number
  y: number
  width: number
  height: number
}

export interface NavigatorWindowControlsOverlayLike {
  readonly visible: boolean
  getTitlebarAreaRect(): WindowControlsOverlayRect
  addEventListener?(type: "geometrychange", listener: EventListenerOrEventListenerObject): void
  removeEventListener?(type: "geometrychange", listener: EventListenerOrEventListenerObject): void
}

export interface PwaWcoMetrics {
  active: boolean
  left: number
  right: number
  height: number
  hasLeft: boolean
  hasRight: boolean
}

const INACTIVE_METRICS: PwaWcoMetrics = {
  active: false,
  left: 0,
  right: 0,
  height: 0,
  hasLeft: false,
  hasRight: false,
}

/** Minimum inset in CSS px treated as an occupied window-controls edge (ignores sub-pixel noise). */
const MIN_CONTROL_INSET_PX = 16

export function getWindowControlsOverlay(
  nav: Navigator | undefined = typeof navigator !== "undefined" ? navigator : undefined
): NavigatorWindowControlsOverlayLike | null {
  if (!nav) return null
  const candidate = (nav as Navigator & { windowControlsOverlay?: NavigatorWindowControlsOverlayLike })
    .windowControlsOverlay
  if (!candidate || typeof candidate.getTitlebarAreaRect !== "function") return null
  return candidate
}

export function computePwaWcoMetrics(args: {
  visible: boolean
  rect: WindowControlsOverlayRect | null | undefined
  viewportWidth: number
  isElectron: boolean
}): PwaWcoMetrics {
  const { visible, rect, viewportWidth, isElectron } = args
  if (isElectron || !visible || !rect) return INACTIVE_METRICS
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return INACTIVE_METRICS
  if (!Number.isFinite(rect.width) || rect.width <= 0) return INACTIVE_METRICS
  if (!Number.isFinite(rect.height) || rect.height <= 0) return INACTIVE_METRICS

  const left = Math.max(0, Math.round(rect.x))
  const right = Math.max(0, Math.round(viewportWidth - (rect.x + rect.width)))
  const height = Math.max(0, Math.round(rect.height))
  const hasLeft = left >= MIN_CONTROL_INSET_PX
  const hasRight = right >= MIN_CONTROL_INSET_PX
  return {
    active: hasLeft || hasRight || height > 0,
    left,
    right,
    height,
    hasLeft,
    hasRight,
  }
}

export function applyPwaWcoToDocument(doc: Document, metrics: PwaWcoMetrics): void {
  const root = doc.documentElement
  if (!metrics.active) {
    delete root.dataset.pwaWco
    delete root.dataset.pwaWcoLeft
    delete root.dataset.pwaWcoRight
    root.style.removeProperty("--wco-left")
    root.style.removeProperty("--wco-right")
    root.style.removeProperty("--wco-height")
    return
  }
  root.dataset.pwaWco = "true"
  if (metrics.hasLeft) root.dataset.pwaWcoLeft = "true"
  else delete root.dataset.pwaWcoLeft
  if (metrics.hasRight) root.dataset.pwaWcoRight = "true"
  else delete root.dataset.pwaWcoRight
  root.style.setProperty("--wco-left", `${metrics.left}px`)
  root.style.setProperty("--wco-right", `${metrics.right}px`)
  root.style.setProperty("--wco-height", `${metrics.height}px`)
}

/**
 * Keeps `<meta name="theme-color">` aligned with the active in-app Light/Dark/Paper theme so Chromium desktop PWA
 * titlebars and Window Controls Overlay buttons match even when the user overrides OS `prefers-color-scheme`.
 */
export type PwaThemeColorName = "light" | "dark" | "paper"

const PWA_THEME_COLORS: Record<PwaThemeColorName, string> = {
  light: "#ffffff",
  dark: "#000000",
  paper: "#F8F2E4",
}

export function syncPwaThemeColorMeta(doc: Document, theme: PwaThemeColorName): void {
  const color = PWA_THEME_COLORS[theme]
  const metas = doc.head.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')
  if (metas.length === 0) {
    const meta = doc.createElement("meta")
    meta.name = "theme-color"
    meta.content = color
    doc.head.appendChild(meta)
    return
  }
  for (const meta of metas) {
    if (meta.content !== color) {
      meta.content = color
    }
  }
}
