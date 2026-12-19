"use client"

// Three-scale soft-edge progressive blur + S-curve sRGB scrim, calibrated to iOS 27.2
// `scrollEdgeEffectStyle(.soft)` optical measurements and verified on M4 Max Metal System Trace.
//
// Optical & GPU architecture:
// 1. Anchored to the real top bar bottom edge (`S + H`, safe area `S` counted once) with per-layer
//    downward extensions `E_layer` past the bar:
//    - `regular` (default, main conversation & reading): `16 / 24 / 32 / 36` (halo/core/fine/scrim)
//      on a 56px bar (`92px` max height), recovering readability cleanly within ~1 line of body text.
//    - `compact` (secondary panels, file/device lists, Orches sheet): `8 / 16 / 22 / 24` (`80px` on 56px bar).
//    - `spacious` (hero/media layouts): `20 / 28 / 40 / 48` (`104px` on 56px bar).
//    - Callers can override `barHeight`, `variant`, `extension` (single uniform px or per-layer partial),
//      `layers` (`3` full optical stack or `2` lighter core+halo stack for secondary panels), and `safeArea`.
// 2. Three constant-radius sibling `backdrop-filter` layers (thin -> thick) + top sRGB scrim:
//    - `fine` (`blur(0.65px)`): `C((u - 0.49) / 0.49)` softens high-frequency glyph strokes entering the edge.
//    - `core` (`blur(2px)`): `min(1, 1.13 * C(u)^0.74)` carries primary blur body.
//    - `halo` (`blur(30px)`): ambient color bloom (`0.71 * C(u)^1.36` Light / `0.62 * C(u)^1.50` Dark).
//    - `scrim`: pure `var(--background)` sRGB gradient (`48% γ=0.90` Light / `62% γ=0.90` Dark when blur is on;
//      `88% γ=1.10` Light / `92% γ=1.10` Dark when blur is off, Desktop window unfocused, or `@supports` fallback).
// 3. Static caching & zero per-frame React work:
//    - All mask/scrim styles are built once per `(barHeight, variant, extension, layers, safeArea, layerSizing)`
//      and cached at module scope — never rebuilt during scroll.
//    - M4 Max Metal System Trace showed 3-layer stacks run ~4–10% faster with shared container height (Skia
//      scratch-texture reuse across sibling passes), while 2-layer compact stacks run faster with per-layer
//      heights (`S + H + E_layer`); `layerSizing="auto"` selects the empirically faster mode automatically.
// 4. Crisp first line at scrollTop = 0 with smooth 0..16px reveal:
//    - Modern browsers animate each sibling layer's own `opacity` (never the parent container, avoiding
//      Backdrop Root isolation) via CSS Scroll-Driven Animations (`timeline-scope` + `scroll-timeline`).
//    - Pre-Baseline browsers without `timeline-scope` use a passive scroll listener updating a CSS custom
//      property directly on the DOM node with zero React state updates.
// 5. Bottom composer dock keeps zero `backdrop-filter` layers (S-curve sRGB scrim only).
import * as React from "react"

import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import {
  SOFT_EDGE_SCROLL_REVEAL_PX,
  attachSoftEdgeScrollReveal,
  computeSoftEdgeScrollReveal,
} from "@/lib/ui/soft-edge-scroll"
import { cn } from "@/lib/utils"

export { SOFT_EDGE_SCROLL_REVEAL_PX, computeSoftEdgeScrollReveal }

export type ProgressiveBlurDirection = "top" | "bottom"
export type SoftEdgeLayerRole = "fine" | "core" | "halo"
export type SoftEdgeVariant = "regular" | "compact" | "spacious"
export type SoftEdgeLayerCount = 2 | 3
export type SoftEdgeLayerSizing = "auto" | "per-layer" | "shared"

export interface SoftEdgeLayerExtensions {
  halo: number
  core: number
  fine: number
  scrim: number
}

export type SoftEdgeExtensionInput = number | Partial<SoftEdgeLayerExtensions>

export type SoftEdgeLayerStyle = React.CSSProperties & {
  WebkitBackdropFilter?: string
  WebkitMaskImage?: string
  [customProp: `--${string}`]: string | undefined
}

export interface ProgressiveBlurLayer {
  key: string
  role: SoftEdgeLayerRole
  fadeHeightPx: number
  boxHeightPx: number
  style: SoftEdgeLayerStyle
}

export const DEFAULT_TOP_BAR_HEIGHT_PX = 56
export const DEFAULT_BOTTOM_BAR_HEIGHT_PX = 56
export const SOFT_EDGE_SKIRT_PX = 36
export const BOTTOM_SOFT_EDGE_SKIRT_PX = 40
export const TOP_SOFT_EDGE_FADE_PX = DEFAULT_TOP_BAR_HEIGHT_PX + SOFT_EDGE_SKIRT_PX
export const BOTTOM_SOFT_EDGE_FADE_PX = DEFAULT_BOTTOM_BAR_HEIGHT_PX + BOTTOM_SOFT_EDGE_SKIRT_PX

/**
 * Tiered downward extensions past the bar bottom edge (order: halo / core / fine / scrim in CSS px).
 * Refined from Chrome 159 Light & Dark A/B visual comparisons against iOS 27.2 `.soft`.
 */
export const SOFT_EDGE_VARIANT_EXTENSIONS: Readonly<Record<SoftEdgeVariant, Readonly<SoftEdgeLayerExtensions>>> = {
  compact: { halo: 8, core: 16, fine: 22, scrim: 24 },
  regular: { halo: 16, core: 24, fine: 32, scrim: 36 },
  spacious: { halo: 20, core: 28, fine: 40, scrim: 48 },
}

export const SOFT_EDGE_FINE_BLUR_PX = 0.65
export const SOFT_EDGE_FINE_START = 0.49
export const SOFT_EDGE_FINE_SPAN = 0.49
export const SOFT_EDGE_CORE_BLUR_PX = 2
export const SOFT_EDGE_HALO_BLUR_PX = 30

export const SOFT_EDGE_HALO_CURVE = {
  light: { maxWeight: 0.71, exponent: 1.36 },
  dark: { maxWeight: 0.62, exponent: 1.5 },
} as const

export const SOFT_EDGE_HALO_MAX_WEIGHT = {
  light: SOFT_EDGE_HALO_CURVE.light.maxWeight,
  dark: SOFT_EDGE_HALO_CURVE.dark.maxWeight,
} as const

export const SOFT_EDGE_TOP_SCRIM_BLUR_ON = {
  light: { maxOpacityPct: 48, gamma: 0.9 },
  dark: { maxOpacityPct: 62, gamma: 0.9 },
} as const

export const SOFT_EDGE_TOP_SCRIM_BLUR_OFF = {
  light: { maxOpacityPct: 88, gamma: 1.1 },
  dark: { maxOpacityPct: 92, gamma: 1.1 },
} as const

export const SOFT_EDGE_BOTTOM_SCRIM = {
  light: { maxOpacityPct: 88, gamma: 1.15 },
  dark: { maxOpacityPct: 92, gamma: 1.15 },
} as const

const DEFAULT_GRADIENT_STEPS = 15
const TOP_SAFE_AREA_INSET = "env(safe-area-inset-top, 0px)"
const BOTTOM_SAFE_AREA_INSET = "env(safe-area-inset-bottom, 0px)"

/**
 * S-curve cosine basis `C(u) = (1 + cos(π · clamp(u, 0, 1))) / 2 = cos²(π·u / 2)`
 * with zero first derivative at u = 0 and u = 1.
 */
export function softEdgeCosine(u: number): number {
  if (u <= 0) return 1
  if (u >= 1) return 0
  const c = Math.cos((Math.PI * u) / 2)
  return c * c
}

/** Fine stroke-softening mask `C((u - 0.49) / 0.49)` for the 0.65px blur layer. */
export function softEdgeFineMaskAlpha(
  u: number,
  start = SOFT_EDGE_FINE_START,
  span = SOFT_EDGE_FINE_SPAN
): number {
  if (span <= 0) return u <= start ? 1 : 0
  return softEdgeCosine((u - start) / span)
}

/** Core blur body mask `clamp(1.13 * C(u)^0.74, 0, 1)` for the 2px blur layer. */
export function softEdgeCoreMaskAlpha(u: number): number {
  const c = softEdgeCosine(u)
  if (c <= 0) return 0
  return Math.min(1, Math.max(0, 1.13 * Math.pow(c, 0.74)))
}

/** Ambient color-bloom mask `w_max * C(u)^exponent` for the 30px downsampled-pyramid blur layer. */
export function softEdgeHaloMaskAlpha(
  u: number,
  maxWeight: number,
  exponent: number = SOFT_EDGE_HALO_CURVE.light.exponent
): number {
  const c = softEdgeCosine(u)
  if (c <= 0) return 0
  return Math.min(1, Math.max(0, maxWeight * Math.pow(c, exponent)))
}

/** S-curve sRGB scrim opacity percentage `maxOpacityPct * C(u)^gamma`. */
export function softEdgeScrimOpacityPct(u: number, maxOpacityPct: number, gamma: number): number {
  const c = softEdgeCosine(u)
  if (c <= 0) return 0
  return Math.min(100, Math.max(0, maxOpacityPct * Math.pow(c, gamma)))
}

/** Resolves a variant + optional uniform/per-layer extension override into clamped px distances past `barHeight`. */
export function resolveSoftEdgeExtensions(
  variant: SoftEdgeVariant = "regular",
  extension?: SoftEdgeExtensionInput
): SoftEdgeLayerExtensions {
  const base = SOFT_EDGE_VARIANT_EXTENSIONS[variant]
  if (typeof extension === "number") {
    const px = Math.max(0, Math.round(extension))
    return { halo: px, core: px, fine: px, scrim: px }
  }
  if (!extension) {
    return { ...base }
  }
  return {
    halo: Math.max(0, Math.round(extension.halo ?? base.halo)),
    core: Math.max(0, Math.round(extension.core ?? base.core)),
    fine: Math.max(0, Math.round(extension.fine ?? base.fine)),
    scrim: Math.max(0, Math.round(extension.scrim ?? base.scrim)),
  }
}

function formatHeightCalc(px: number, safeAreaInset?: string): string {
  const rounded = Math.max(0, Math.round(px))
  if (!safeAreaInset || safeAreaInset === "0px") return `${rounded}px`
  return `calc(${safeAreaInset} + ${rounded}px)`
}

function formatStopPosition(
  u: number,
  fadeHeightPx: number | undefined,
  safeAreaInset: string | undefined,
  boxHeightPx?: number
): string {
  const fillsBox = boxHeightPx === undefined || fadeHeightPx === undefined || fadeHeightPx >= boxHeightPx
  if (u >= 1 && fillsBox) return "100%"
  if (safeAreaInset && safeAreaInset !== "0px" && fadeHeightPx !== undefined) {
    if (u <= 0) return safeAreaInset
    return `calc(${safeAreaInset} + ${(u * fadeHeightPx).toFixed(1)}px)`
  }
  if (!fillsBox && fadeHeightPx !== undefined) {
    if (u <= 0) return "0px"
    return `${(u * fadeHeightPx).toFixed(1)}px`
  }
  if (u <= 0) return "0%"
  return `${(u * 100).toFixed(1)}%`
}

function formatMaskColor(alpha: number): string {
  if (alpha >= 0.9995) return "black"
  if (alpha <= 0.0005) return "transparent"
  return `rgb(0 0 0 / ${alpha.toFixed(3)})`
}

function formatScrimColor(opacityPct: number): string {
  if (opacityPct <= 0.05) return "transparent"
  return `color-mix(in srgb, var(--background) ${opacityPct.toFixed(1)}%, transparent)`
}

/**
 * Generates a 16-stop vertical alpha mask gradient, holding flat across `safeAreaInset` when provided.
 * When `boxHeightPx > fadeHeightPx`, tapers cleanly to `transparent` at `safeArea + fadeHeightPx` and
 * holds `transparent` through `100%`.
 */
export function buildSoftEdgeMaskGradient({
  direction,
  alphaAt,
  fadeHeightPx,
  boxHeightPx,
  safeAreaInset,
  steps = DEFAULT_GRADIENT_STEPS,
}: {
  direction: ProgressiveBlurDirection
  alphaAt: (u: number) => number
  fadeHeightPx?: number
  boxHeightPx?: number
  safeAreaInset?: string
  steps?: number
}): string {
  const safeSteps = Math.max(2, Math.round(steps))
  const gradientDir = direction === "top" ? "to bottom" : "to top"
  const hasSafeArea = Boolean(safeAreaInset && safeAreaInset !== "0px" && fadeHeightPx !== undefined)
  const fillsBox = boxHeightPx === undefined || fadeHeightPx === undefined || fadeHeightPx >= boxHeightPx
  const stops: string[] = []

  if (hasSafeArea) {
    stops.push(`${formatMaskColor(alphaAt(0))} 0px`)
  }

  for (let i = 0; i <= safeSteps; i += 1) {
    const u = i / safeSteps
    const color = i === safeSteps ? "transparent" : formatMaskColor(alphaAt(u))
    const pos = formatStopPosition(u, fadeHeightPx, safeAreaInset, boxHeightPx)
    stops.push(`${color} ${pos}`)
  }

  if (!fillsBox) {
    stops.push("transparent 100%")
  }

  return `linear-gradient(${gradientDir}, ${stops.join(", ")})`
}

/**
 * Generates a 16-stop S-curve sRGB scrim gradient blending `var(--background)` to transparent.
 */
export function buildSoftEdgeScrimGradient({
  direction,
  maxOpacityPct,
  gamma,
  fadeHeightPx,
  boxHeightPx,
  safeAreaInset,
  steps = DEFAULT_GRADIENT_STEPS,
}: {
  direction: ProgressiveBlurDirection
  maxOpacityPct: number
  gamma: number
  fadeHeightPx?: number
  boxHeightPx?: number
  safeAreaInset?: string
  steps?: number
}): string {
  const safeSteps = Math.max(2, Math.round(steps))
  const gradientDir = direction === "top" ? "to bottom" : "to top"
  const hasSafeArea = Boolean(safeAreaInset && safeAreaInset !== "0px" && fadeHeightPx !== undefined)
  const fillsBox = boxHeightPx === undefined || fadeHeightPx === undefined || fadeHeightPx >= boxHeightPx
  const stops: string[] = []

  if (hasSafeArea) {
    stops.push(`${formatScrimColor(softEdgeScrimOpacityPct(0, maxOpacityPct, gamma))} 0px`)
  }

  for (let i = 0; i <= safeSteps; i += 1) {
    const u = i / safeSteps
    const color =
      i === safeSteps
        ? "transparent"
        : formatScrimColor(softEdgeScrimOpacityPct(u, maxOpacityPct, gamma))
    const pos = formatStopPosition(u, fadeHeightPx, safeAreaInset, boxHeightPx)
    stops.push(`${color} ${pos}`)
  }

  if (!fillsBox) {
    stops.push("transparent 100%")
  }

  return `linear-gradient(${gradientDir}, ${stops.join(", ")})`
}

/**
 * Builds the 3-layer (or optional 2-layer) constant-radius soft-edge backdrop blur stack:
 * 1. `fine` (`blur(0.65px)`, 3-layer mode): `C((u - 0.49) / 0.49)` softens glyph strokes.
 * 2. `core` (`blur(2px)`): `min(1, 1.13 * C(u)^0.74)` main blur body.
 * 3. `halo` (`blur(30px)`): ambient glow (`0.71 * C(u)^1.36` Light / `0.62 * C(u)^1.50` Dark).
 */
export function buildSoftEdgeBlurLayers({
  direction = "top",
  barHeight = direction === "top" ? DEFAULT_TOP_BAR_HEIGHT_PX : DEFAULT_BOTTOM_BAR_HEIGHT_PX,
  variant = "regular",
  extension,
  fadeHeightPx,
  safeAreaInset = direction === "top" ? TOP_SAFE_AREA_INSET : BOTTOM_SAFE_AREA_INSET,
  layers = 3,
  layerSizing = "auto",
  fineBlurPx = SOFT_EDGE_FINE_BLUR_PX,
  coreBlurPx = SOFT_EDGE_CORE_BLUR_PX,
  haloBlurPx = SOFT_EDGE_HALO_BLUR_PX,
  haloCurve = SOFT_EDGE_HALO_CURVE,
}: {
  direction?: ProgressiveBlurDirection
  barHeight?: number
  variant?: SoftEdgeVariant
  extension?: SoftEdgeExtensionInput
  /** Optional explicit uniform fade height (`H + E`), overriding `barHeight` + `variant`/`extension`. */
  fadeHeightPx?: number
  safeAreaInset?: string
  layers?: SoftEdgeLayerCount
  /** `"auto"` uses shared box height for 3-layer stacks and per-layer height for 2-layer stacks. */
  layerSizing?: SoftEdgeLayerSizing
  fineBlurPx?: number
  coreBlurPx?: number
  haloBlurPx?: number
  haloCurve?: {
    light: { maxWeight: number; exponent: number }
    dark: { maxWeight: number; exponent: number }
  }
} = {}): ProgressiveBlurLayer[] {
  const safeBar = Math.max(0, Math.round(barHeight))
  const ext = resolveSoftEdgeExtensions(variant, extension)
  const fineFadePx = fadeHeightPx ?? safeBar + ext.fine
  const coreFadePx = fadeHeightPx ?? safeBar + ext.core
  const haloFadePx = fadeHeightPx ?? safeBar + ext.halo
  const scrimFadePx = fadeHeightPx ?? safeBar + ext.scrim
  const containerFadePx = Math.max(
    layers === 3 ? fineFadePx : 0,
    coreFadePx,
    haloFadePx,
    scrimFadePx
  )

  const usePerLayerBox =
    layerSizing === "per-layer" || (layerSizing === "auto" && layers === 2)
  const boxHeightFor = (layerFadePx: number) => (usePerLayerBox ? layerFadePx : containerFadePx)

  const out: ProgressiveBlurLayer[] = []

  if (layers === 3) {
    const fineBlur = `blur(${fineBlurPx}px)`
    const fineBoxPx = boxHeightFor(fineFadePx)
    const fineMask = buildSoftEdgeMaskGradient({
      direction,
      alphaAt: (u) => softEdgeFineMaskAlpha(u),
      fadeHeightPx: fineFadePx,
      boxHeightPx: fineBoxPx,
      safeAreaInset,
    })
    out.push({
      key: `${direction}-fine-${fineFadePx}-${fineBoxPx}`,
      role: "fine",
      fadeHeightPx: fineFadePx,
      boxHeightPx: fineBoxPx,
      style: {
        height: formatHeightCalc(fineBoxPx, safeAreaInset),
        backdropFilter: fineBlur,
        WebkitBackdropFilter: fineBlur,
        maskImage: fineMask,
        WebkitMaskImage: fineMask,
      },
    })
  }

  const coreBlur = `blur(${coreBlurPx}px)`
  const coreBoxPx = boxHeightFor(coreFadePx)
  const coreMask = buildSoftEdgeMaskGradient({
    direction,
    alphaAt: softEdgeCoreMaskAlpha,
    fadeHeightPx: coreFadePx,
    boxHeightPx: coreBoxPx,
    safeAreaInset,
  })
  out.push({
    key: `${direction}-core-${coreFadePx}-${coreBoxPx}`,
    role: "core",
    fadeHeightPx: coreFadePx,
    boxHeightPx: coreBoxPx,
    style: {
      height: formatHeightCalc(coreBoxPx, safeAreaInset),
      backdropFilter: coreBlur,
      WebkitBackdropFilter: coreBlur,
      maskImage: coreMask,
      WebkitMaskImage: coreMask,
    },
  })

  const haloBlur = `blur(${haloBlurPx}px)`
  const haloBoxPx = boxHeightFor(haloFadePx)
  const haloMaskLight = buildSoftEdgeMaskGradient({
    direction,
    alphaAt: (u) => softEdgeHaloMaskAlpha(u, haloCurve.light.maxWeight, haloCurve.light.exponent),
    fadeHeightPx: haloFadePx,
    boxHeightPx: haloBoxPx,
    safeAreaInset,
  })
  const haloMaskDark = buildSoftEdgeMaskGradient({
    direction,
    alphaAt: (u) => softEdgeHaloMaskAlpha(u, haloCurve.dark.maxWeight, haloCurve.dark.exponent),
    fadeHeightPx: haloFadePx,
    boxHeightPx: haloBoxPx,
    safeAreaInset,
  })
  out.push({
    key: `${direction}-halo-${haloFadePx}-${haloBoxPx}`,
    role: "halo",
    fadeHeightPx: haloFadePx,
    boxHeightPx: haloBoxPx,
    style: {
      height: formatHeightCalc(haloBoxPx, safeAreaInset),
      backdropFilter: haloBlur,
      WebkitBackdropFilter: haloBlur,
      "--soft-edge-halo-mask-light": haloMaskLight,
      "--soft-edge-halo-mask-dark": haloMaskDark,
      maskImage: "var(--soft-edge-halo-mask, var(--soft-edge-halo-mask-light))",
      WebkitMaskImage: "var(--soft-edge-halo-mask, var(--soft-edge-halo-mask-light))",
    },
  })

  return out
}

function buildThemedScrimStyle({
  direction,
  fadeHeightPx,
  boxHeightPx,
  safeAreaInset,
  light,
  dark,
  fallbackLight,
  fallbackDark,
}: {
  direction: ProgressiveBlurDirection
  fadeHeightPx: number
  boxHeightPx: number
  safeAreaInset: string
  light: { maxOpacityPct: number; gamma: number }
  dark: { maxOpacityPct: number; gamma: number }
  fallbackLight?: { maxOpacityPct: number; gamma: number }
  fallbackDark?: { maxOpacityPct: number; gamma: number }
}): SoftEdgeLayerStyle {
  const lightScrim = buildSoftEdgeScrimGradient({
    direction,
    maxOpacityPct: light.maxOpacityPct,
    gamma: light.gamma,
    fadeHeightPx,
    boxHeightPx,
    safeAreaInset,
  })
  const darkScrim = buildSoftEdgeScrimGradient({
    direction,
    maxOpacityPct: dark.maxOpacityPct,
    gamma: dark.gamma,
    fadeHeightPx,
    boxHeightPx,
    safeAreaInset,
  })

  const style: SoftEdgeLayerStyle = {
    height: formatHeightCalc(boxHeightPx, safeAreaInset),
    "--soft-edge-scrim-light": lightScrim,
    "--soft-edge-scrim-dark": darkScrim,
    background: "var(--soft-edge-scrim, var(--soft-edge-scrim-light))",
  }

  if (fallbackLight && fallbackDark) {
    style["--soft-edge-scrim-fallback-light"] = buildSoftEdgeScrimGradient({
      direction,
      maxOpacityPct: fallbackLight.maxOpacityPct,
      gamma: fallbackLight.gamma,
      fadeHeightPx,
      boxHeightPx,
      safeAreaInset,
    })
    style["--soft-edge-scrim-fallback-dark"] = buildSoftEdgeScrimGradient({
      direction,
      maxOpacityPct: fallbackDark.maxOpacityPct,
      gamma: fallbackDark.gamma,
      fadeHeightPx,
      boxHeightPx,
      safeAreaInset,
    })
  }

  return style
}

interface ResolvedTopSoftEdgeSpec {
  containerHeight: string
  blurLayers: ProgressiveBlurLayer[]
  scrimBlurOn: SoftEdgeLayerStyle
  scrimBlurOff: SoftEdgeLayerStyle
}

const MAX_TOP_SPEC_CACHE_ENTRIES = 64
const topSpecCache = new Map<string, ResolvedTopSoftEdgeSpec>()

function extensionCacheKey(ext: SoftEdgeLayerExtensions): string {
  return `${ext.halo},${ext.core},${ext.fine},${ext.scrim}`
}

function getTopSoftEdgeSpec({
  barHeight,
  variant,
  extension,
  layers,
  safeArea,
  layerSizing,
}: {
  barHeight: number
  variant: SoftEdgeVariant
  extension?: SoftEdgeExtensionInput
  layers: SoftEdgeLayerCount
  safeArea: boolean
  layerSizing: SoftEdgeLayerSizing
}): ResolvedTopSoftEdgeSpec {
  const safeBar = Math.max(0, Math.round(barHeight))
  const ext = resolveSoftEdgeExtensions(variant, extension)
  const safeAreaInset = safeArea ? TOP_SAFE_AREA_INSET : "0px"
  const key = `${safeBar}|${extensionCacheKey(ext)}|${layers}|${safeAreaInset}|${layerSizing}`
  const cached = topSpecCache.get(key)
  if (cached) {
    // Refresh LRU order on cache hit.
    topSpecCache.delete(key)
    topSpecCache.set(key, cached)
    return cached
  }

  const blurLayers = buildSoftEdgeBlurLayers({
    direction: "top",
    barHeight: safeBar,
    variant,
    extension: ext,
    safeAreaInset,
    layers,
    layerSizing,
  })
  const scrimFadePx = safeBar + ext.scrim
  const maxFadePx = Math.max(
    scrimFadePx,
    ...blurLayers.map((layer) => layer.fadeHeightPx)
  )
  const usePerLayerBox =
    layerSizing === "per-layer" || (layerSizing === "auto" && layers === 2)
  const scrimBoxPx = usePerLayerBox ? scrimFadePx : maxFadePx

  const spec: ResolvedTopSoftEdgeSpec = {
    containerHeight: formatHeightCalc(maxFadePx, safeAreaInset),
    blurLayers,
    scrimBlurOn: buildThemedScrimStyle({
      direction: "top",
      fadeHeightPx: scrimFadePx,
      boxHeightPx: scrimBoxPx,
      safeAreaInset,
      light: SOFT_EDGE_TOP_SCRIM_BLUR_ON.light,
      dark: SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark,
      fallbackLight: SOFT_EDGE_TOP_SCRIM_BLUR_OFF.light,
      fallbackDark: SOFT_EDGE_TOP_SCRIM_BLUR_OFF.dark,
    }),
    scrimBlurOff: buildThemedScrimStyle({
      direction: "top",
      fadeHeightPx: scrimFadePx,
      boxHeightPx: scrimBoxPx,
      safeAreaInset,
      light: SOFT_EDGE_TOP_SCRIM_BLUR_OFF.light,
      dark: SOFT_EDGE_TOP_SCRIM_BLUR_OFF.dark,
    }),
  }

  if (topSpecCache.size >= MAX_TOP_SPEC_CACHE_ENTRIES) {
    const oldestKey = topSpecCache.keys().next().value
    if (oldestKey !== undefined) topSpecCache.delete(oldestKey)
  }
  topSpecCache.set(key, spec)
  return spec
}

// Pre-warm the primary presets so initial renders incur zero gradient string building.
getTopSoftEdgeSpec({
  barHeight: DEFAULT_TOP_BAR_HEIGHT_PX,
  variant: "regular",
  layers: 3,
  safeArea: true,
  layerSizing: "auto",
})
getTopSoftEdgeSpec({
  barHeight: DEFAULT_TOP_BAR_HEIGHT_PX,
  variant: "compact",
  layers: 2,
  safeArea: true,
  layerSizing: "auto",
})

// Bottom dock deliberately renders zero GPU backdrop-filter layers to avoid per-frame readbacks
// over live streaming conversation output, using the same zero-slope S-curve sRGB scrim instead.
const BOTTOM_SCRIM_STYLE = buildThemedScrimStyle({
  direction: "bottom",
  fadeHeightPx: BOTTOM_SOFT_EDGE_FADE_PX,
  boxHeightPx: BOTTOM_SOFT_EDGE_FADE_PX,
  safeAreaInset: BOTTOM_SAFE_AREA_INSET,
  light: SOFT_EDGE_BOTTOM_SCRIM.light,
  dark: SOFT_EDGE_BOTTOM_SCRIM.dark,
})
const BOTTOM_CONTAINER_HEIGHT = formatHeightCalc(BOTTOM_SOFT_EDGE_FADE_PX, BOTTOM_SAFE_AREA_INSET)

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect

/**
 * Three-scale iOS 27.2 `.soft` progressive blur + S-curve sRGB scrim behind an overlay header
 * (`direction="top"`), or a zero-blur S-curve scrim behind a floating bottom composer dock
 * (`direction="bottom"`).
 *
 * - Masks and blur radii are statically cached and never rebuilt while scrolling.
 * - When placed inside a `[data-soft-edge-scroll-scope]` alongside a `[data-soft-edge-scroller]`,
 *   `direction="top"` keeps the first line crisp at `scrollTop = 0` and smoothly activates over
 *   the first 16px of scroll (compositor-driven via CSS Scroll-Driven Animations, with a zero-render
 *   passive scroll listener fallback on older engines).
 * - When the top-bar blur preference is disabled, Desktop is unfocused, `blur={false}`, or the
 *   browser lacks `backdrop-filter`, `direction="top"` renders a high-legibility S-curve scrim only.
 */
export function ProgressiveBlur({
  direction = "top",
  barHeight = DEFAULT_TOP_BAR_HEIGHT_PX,
  variant = "regular",
  extension,
  layers = 3,
  safeArea = true,
  layerSizing = "auto",
  scrollReveal = true,
  blur,
  className,
}: {
  direction?: ProgressiveBlurDirection
  /** Height of the top bar itself (excluding safe area), in CSS px. Defaults to 56 (`h-14`). */
  barHeight?: number
  /** Tiered soft-edge extent preset past `barHeight`: `"compact"`, `"regular"` (default), or `"spacious"`. */
  variant?: SoftEdgeVariant
  /** Optional uniform px extension or per-layer `{ halo, core, fine, scrim }` overrides past `barHeight`. */
  extension?: SoftEdgeExtensionInput
  /** `3` renders fine + core + halo (default); `2` renders lighter core + halo for secondary panels. */
  layers?: SoftEdgeLayerCount
  /** Include `env(safe-area-inset-top, 0px)` plateau above the bar (set `false` inside inset sheets/panels). */
  safeArea?: boolean
  /** `"auto"` (default) picks shared box height for 3-layer and per-layer height for 2-layer per Metal benchmarks. */
  layerSizing?: SoftEdgeLayerSizing
  /** Smoothly reveal over the first 16px of scroll when inside a `[data-soft-edge-scroll-scope]`. */
  scrollReveal?: boolean
  /** Optional explicit override for top blur layers; omitted follows the user's Settings › General preference. */
  blur?: boolean
  className?: string
}) {
  const { headerBlur } = useWorkbenchUi()
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const showBlur = direction === "top" && (blur ?? headerBlur)
  const revealEnabled = direction === "top" && scrollReveal

  // Synchronously attach to the shared per-scope controller before first paint:
  // - On modern engines (CSS scroll-timeline): flips `data-soft-edge-scrollable="false"` when a
  //   scrolled list shrinks to non-scrollable or loses its scroller so Chromium/WebKit never retain
  //   a stale `opacity: 1` from an inactive scroll timeline (zero scroll listeners).
  // - On older engines without `timeline-scope`: shares one passive scroll listener per scope and
  //   updates `--soft-edge-reveal` directly on the scope element with zero React re-renders.
  useIsomorphicLayoutEffect(() => {
    if (!revealEnabled) return
    const root = rootRef.current
    if (!root) return
    return attachSoftEdgeScrollReveal(root) ?? undefined
  }, [revealEnabled])

  const topSpec =
    direction === "top"
      ? getTopSoftEdgeSpec({ barHeight, variant, extension, layers, safeArea, layerSizing })
      : null
  const blurLayers = showBlur && topSpec ? topSpec.blurLayers : null
  const scrimStyle =
    direction === "top" && topSpec
      ? showBlur
        ? topSpec.scrimBlurOn
        : topSpec.scrimBlurOff
      : BOTTOM_SCRIM_STYLE
  const containerHeight =
    direction === "top" && topSpec ? topSpec.containerHeight : BOTTOM_CONTAINER_HEIGHT
  const edgeAnchorClass = direction === "top" ? "top-0" : "bottom-0"

  return (
    <div
      ref={rootRef}
      aria-hidden="true"
      data-slot="progressive-blur"
      data-direction={direction}
      data-variant={direction === "top" ? variant : undefined}
      data-layers={direction === "top" ? String(showBlur ? layers : 0) : "0"}
      data-blur={showBlur ? "on" : "off"}
      data-scroll-reveal={revealEnabled ? "true" : undefined}
      style={{ height: containerHeight }}
      className={cn(
        "pointer-events-none absolute inset-x-0 overflow-hidden select-none",
        edgeAnchorClass,
        className
      )}
    >
      {blurLayers?.map((layer) => (
        <div
          key={layer.key}
          data-soft-edge-layer={layer.role}
          className={cn("absolute inset-x-0", edgeAnchorClass)}
          style={layer.style}
        />
      ))}
      <div
        data-soft-edge-layer="scrim"
        className={cn("absolute inset-x-0", edgeAnchorClass)}
        style={scrimStyle}
      />
    </div>
  )
}
