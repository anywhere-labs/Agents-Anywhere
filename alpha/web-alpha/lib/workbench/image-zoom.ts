// Pure zoom, pinch, and focal-point scroll anchoring math for `ImageFileViewer`.
// Keeps gesture behavior continuous and anchored across macOS/Windows trackpads,
// Safari gesture events, mouse Ctrl/Cmd+wheel, and mobile two-finger touch pinch.

export const IMAGE_ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8] as const

export interface ImageRectLike {
  left: number
  top: number
  width: number
  height: number
}

export interface FocalPointAnchor {
  /** Normalized horizontal position within the image (`0` = left edge, `1` = right edge). */
  u: number
  /** Normalized vertical position within the image (`0` = top edge, `1` = bottom edge). */
  v: number
  /** Target viewport client X coordinate where `(u, v)` should land after layout. */
  targetX: number
  /** Target viewport client Y coordinate where `(u, v)` should land after layout. */
  targetY: number
}

export interface TouchPointLike {
  clientX: number
  clientY: number
}

export function computeZoomBounds(fitScale: number): { min: number; max: number } {
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1
  const min = Math.max(0.05, Math.min(0.25, safeFit * 0.5))
  const max = Math.min(16, Math.max(8, safeFit * 8))
  return { min, max }
}

export function clampImageZoom(scale: number, fitScale: number): number {
  const { min, max } = computeZoomBounds(fitScale)
  if (!Number.isFinite(scale) || scale <= 0) return Math.min(Math.max(fitScale || 1, min), max)
  return Math.min(max, Math.max(min, scale))
}

export function stepImageZoom(currentScale: number, direction: "in" | "out", fitScale: number): number {
  const safeCurrent = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1
  const { min, max } = computeZoomBounds(fitScale)
  const tolerance = Math.max(0.01, safeCurrent * 0.02)
  if (direction === "in") {
    const next = IMAGE_ZOOM_STEPS.find((step) => step > safeCurrent + tolerance)
    return clampImageZoom(next ?? safeCurrent * 1.25, fitScale)
  }
  const prev = [...IMAGE_ZOOM_STEPS].reverse().find((step) => step < safeCurrent - tolerance)
  if (prev !== undefined && prev >= min) return clampImageZoom(prev, fitScale)
  return Math.max(min, Math.min(max, safeCurrent / 1.25))
}

/**
 * Converts a pinch/Ctrl+wheel `deltaY` into a multiplicative scale factor.
 * - Small continuous deltas (`|dy| < 50`, typical of macOS/Windows trackpad pinch) scale
 *   exponentially (`exp(-dy * 0.01)`) so zooming tracks fingers smoothly at 60–120fps.
 * - Large discrete deltas (`|dy| >= 50`, typical of mouse wheel notches) normalize to a
 *   predictable ~25% zoom step per notch.
 */
export function wheelDeltaToScaleFactor(deltaY: number, deltaMode = 0): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 1
  const pixelDelta = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 100 : deltaY
  if (Math.abs(pixelDelta) >= 50) {
    return Math.exp(-Math.sign(pixelDelta) * 0.22)
  }
  return Math.exp(-pixelDelta * 0.01)
}

export function measureTouchPair(
  a: TouchPointLike,
  b: TouchPointLike,
): { distance: number; midX: number; midY: number } {
  const dx = b.clientX - a.clientX
  const dy = b.clientY - a.clientY
  return {
    distance: Math.hypot(dx, dy),
    midX: (a.clientX + b.clientX) / 2,
    midY: (a.clientY + b.clientY) / 2,
  }
}

export function computeFocalRatio(
  clientX: number,
  clientY: number,
  imgRect: ImageRectLike,
): { u: number; v: number } | null {
  if (!(imgRect.width > 0) || !(imgRect.height > 0)) return null
  return {
    u: (clientX - imgRect.left) / imgRect.width,
    v: (clientY - imgRect.top) / imgRect.height,
  }
}

export function computeScrollCorrection(
  anchor: FocalPointAnchor,
  newImgRect: ImageRectLike,
): { dx: number; dy: number } {
  if (!(newImgRect.width > 0) || !(newImgRect.height > 0)) return { dx: 0, dy: 0 }
  const currentPointX = newImgRect.left + anchor.u * newImgRect.width
  const currentPointY = newImgRect.top + anchor.v * newImgRect.height
  return {
    dx: currentPointX - anchor.targetX,
    dy: currentPointY - anchor.targetY,
  }
}
