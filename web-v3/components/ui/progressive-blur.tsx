"use client"

// Dual-scale soft-edge progressive blur + S-curve sRGB scrim, calibrated to iOS 27.2
// `scrollEdgeEffectStyle(.soft)` optical measurements.
//
// Optical & GPU architecture:
// 1. Geometry follows `H_edge = H_safe + H_bar + 40px` (`92px` top for a 52px bar, `96px` bottom
//    for the floating composer dock), staying flat across the safe-area inset and smoothly easing
//    over `u = clamp((y - H_safe) / (H_bar + 40), 0, 1)` with `C(u) = cos²(π·u / 2)` so first
//    derivatives are 0 at both endpoints (no crease at the safe-area edge, no Mach band at the tail).
// 2. Top blur uses ONLY TWO constant-radius `backdrop-filter` layers instead of 10 serial layers
//    (cutting compositor frame-buffer readback barriers by 5×):
//    - Layer 1 (`core`, `blur(2.5px)`): softly rounds high-frequency glyph edges right behind the
//      bar (`m_core(u) = clamp(1.05 * C(u)^0.90, 0, 1)`), leaving text crisp in the skirt (`u > 0.55`).
//    - Layer 2 (`halo`, `blur(30px)`): engages SkiaRenderer / CoreAnimation downsampled blur pyramid
//      fast paths for wide ambient color bloom (`w_halo(u) = w_max * C(u)^1.15`, Light 0.66 / Dark 0.52).
// 3. Top scrim blends `var(--background)` in standard sRGB with zero chroma shift:
//    - Blur on: translucent S-curve peak (`45%, γ=0.86` Light; `56%, γ=0.90` Dark) preserving ambient
//      pastel color bleed instead of an opaque fog shelf.
//    - Blur off (preference disabled or unfocused Desktop window): higher-legibility S-curve
//      (`88%, γ=1.10` Light; `92%, γ=1.10` Dark) so header controls stay readable over sharp scrolled text.
// 4. Bottom dock keeps zero `backdrop-filter` layers (avoiding per-frame readback invalidation during
//    live streaming output) and uses the same zero-slope S-curve sRGB scrim (`88%` Light / `92%` Dark).
import type * as React from "react"

import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { cn } from "@/lib/utils"

export type ProgressiveBlurDirection = "top" | "bottom"
export type SoftEdgeLayerRole = "core" | "halo"

export type SoftEdgeLayerStyle = React.CSSProperties & {
  WebkitBackdropFilter?: string
  WebkitMaskImage?: string
  [customProp: `--${string}`]: string | undefined
}

export interface ProgressiveBlurLayer {
  key: string
  role: SoftEdgeLayerRole
  style: SoftEdgeLayerStyle
}

export const SOFT_EDGE_SKIRT_PX = 40
export const DEFAULT_TOP_BAR_HEIGHT_PX = 52
export const DEFAULT_BOTTOM_BAR_HEIGHT_PX = 56
export const TOP_SOFT_EDGE_FADE_PX = DEFAULT_TOP_BAR_HEIGHT_PX + SOFT_EDGE_SKIRT_PX
export const BOTTOM_SOFT_EDGE_FADE_PX = DEFAULT_BOTTOM_BAR_HEIGHT_PX + SOFT_EDGE_SKIRT_PX

export const SOFT_EDGE_CORE_BLUR_PX = 2.5
export const SOFT_EDGE_HALO_BLUR_PX = 30
export const SOFT_EDGE_HALO_MAX_WEIGHT = {
  light: 0.66,
  dark: 0.52,
} as const

export const SOFT_EDGE_TOP_SCRIM_BLUR_ON = {
  light: { maxOpacityPct: 45, gamma: 0.86 },
  dark: { maxOpacityPct: 56, gamma: 0.9 },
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
 * S-curve cosine basis `C(u) = cos²(π·u / 2)` with zero first derivative at u = 0 and u = 1.
 */
export function softEdgeCosine(u: number): number {
  if (u <= 0) return 1
  if (u >= 1) return 0
  const c = Math.cos((Math.PI * u) / 2)
  return c * c
}

/** Core stroke-softening mask `clamp(1.05 * C(u)^0.90, 0, 1)` for the 2.5px blur layer. */
export function softEdgeCoreMaskAlpha(u: number): number {
  const c = softEdgeCosine(u)
  if (c <= 0) return 0
  return Math.min(1, Math.max(0, 1.05 * Math.pow(c, 0.9)))
}

/** Ambient color-bloom mask `w_max * C(u)^1.15` for the 30px downsampled-pyramid blur layer. */
export function softEdgeHaloMaskAlpha(u: number, maxWeight: number): number {
  const c = softEdgeCosine(u)
  if (c <= 0) return 0
  return Math.min(1, Math.max(0, maxWeight * Math.pow(c, 1.15)))
}

/** S-curve sRGB scrim opacity percentage `maxOpacityPct * C(u)^gamma`. */
export function softEdgeScrimOpacityPct(u: number, maxOpacityPct: number, gamma: number): number {
  const c = softEdgeCosine(u)
  if (c <= 0) return 0
  return Math.min(100, Math.max(0, maxOpacityPct * Math.pow(c, gamma)))
}

function formatStopPosition(
  u: number,
  fadeHeightPx?: number,
  safeAreaInset?: string,
): string {
  if (u >= 1) return "100%"
  if (safeAreaInset && fadeHeightPx !== undefined) {
    if (u <= 0) return safeAreaInset
    return `calc(${safeAreaInset} + ${(u * fadeHeightPx).toFixed(1)}px)`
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
 */
export function buildSoftEdgeMaskGradient({
  direction,
  alphaAt,
  fadeHeightPx,
  safeAreaInset,
  steps = DEFAULT_GRADIENT_STEPS,
}: {
  direction: ProgressiveBlurDirection
  alphaAt: (u: number) => number
  fadeHeightPx?: number
  safeAreaInset?: string
  steps?: number
}): string {
  const safeSteps = Math.max(2, Math.round(steps))
  const gradientDir = direction === "top" ? "to bottom" : "to top"
  const stops: string[] = []

  if (safeAreaInset && fadeHeightPx !== undefined) {
    stops.push(`${formatMaskColor(alphaAt(0))} 0px`)
  }

  for (let i = 0; i <= safeSteps; i += 1) {
    const u = i / safeSteps
    const color = i === safeSteps ? "transparent" : formatMaskColor(alphaAt(u))
    const pos = formatStopPosition(u, fadeHeightPx, safeAreaInset)
    stops.push(`${color} ${pos}`)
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
  safeAreaInset,
  steps = DEFAULT_GRADIENT_STEPS,
}: {
  direction: ProgressiveBlurDirection
  maxOpacityPct: number
  gamma: number
  fadeHeightPx?: number
  safeAreaInset?: string
  steps?: number
}): string {
  const safeSteps = Math.max(2, Math.round(steps))
  const gradientDir = direction === "top" ? "to bottom" : "to top"
  const stops: string[] = []

  if (safeAreaInset && fadeHeightPx !== undefined) {
    stops.push(`${formatScrimColor(softEdgeScrimOpacityPct(0, maxOpacityPct, gamma))} 0px`)
  }

  for (let i = 0; i <= safeSteps; i += 1) {
    const u = i / safeSteps
    const color =
      i === safeSteps
        ? "transparent"
        : formatScrimColor(softEdgeScrimOpacityPct(u, maxOpacityPct, gamma))
    const pos = formatStopPosition(u, fadeHeightPx, safeAreaInset)
    stops.push(`${color} ${pos}`)
  }

  return `linear-gradient(${gradientDir}, ${stops.join(", ")})`
}

/**
 * Builds the 2-layer dual-scale soft-edge backdrop blur stack:
 * 1. `core` (`blur(2.5px)`): stroke softening with `clamp(1.05 * C(u)^0.90, 0, 1)`.
 * 2. `halo` (`blur(30px)`): wide ambient glow with `w_max * C(u)^1.15` (Light 0.66 / Dark 0.52).
 */
export function buildSoftEdgeBlurLayers({
  direction = "top",
  fadeHeightPx = direction === "top" ? TOP_SOFT_EDGE_FADE_PX : BOTTOM_SOFT_EDGE_FADE_PX,
  safeAreaInset = direction === "top" ? TOP_SAFE_AREA_INSET : BOTTOM_SAFE_AREA_INSET,
  coreBlurPx = SOFT_EDGE_CORE_BLUR_PX,
  haloBlurPx = SOFT_EDGE_HALO_BLUR_PX,
  haloMaxWeight = SOFT_EDGE_HALO_MAX_WEIGHT,
}: {
  direction?: ProgressiveBlurDirection
  fadeHeightPx?: number
  safeAreaInset?: string
  coreBlurPx?: number
  haloBlurPx?: number
  haloMaxWeight?: { light: number; dark: number }
} = {}): ProgressiveBlurLayer[] {
  const coreBlur = `blur(${coreBlurPx}px)`
  const haloBlur = `blur(${haloBlurPx}px)`

  const coreMask = buildSoftEdgeMaskGradient({
    direction,
    alphaAt: softEdgeCoreMaskAlpha,
    fadeHeightPx,
    safeAreaInset,
  })

  const haloMaskLight = buildSoftEdgeMaskGradient({
    direction,
    alphaAt: (u) => softEdgeHaloMaskAlpha(u, haloMaxWeight.light),
    fadeHeightPx,
    safeAreaInset,
  })

  const haloMaskDark = buildSoftEdgeMaskGradient({
    direction,
    alphaAt: (u) => softEdgeHaloMaskAlpha(u, haloMaxWeight.dark),
    fadeHeightPx,
    safeAreaInset,
  })

  return [
    {
      key: `${direction}-core-${fadeHeightPx}`,
      role: "core",
      style: {
        backdropFilter: coreBlur,
        WebkitBackdropFilter: coreBlur,
        maskImage: coreMask,
        WebkitMaskImage: coreMask,
      },
    },
    {
      key: `${direction}-halo-${fadeHeightPx}`,
      role: "halo",
      style: {
        backdropFilter: haloBlur,
        WebkitBackdropFilter: haloBlur,
        "--soft-edge-halo-mask-light": haloMaskLight,
        "--soft-edge-halo-mask-dark": haloMaskDark,
        maskImage: "var(--soft-edge-halo-mask, var(--soft-edge-halo-mask-light))",
        WebkitMaskImage: "var(--soft-edge-halo-mask, var(--soft-edge-halo-mask-light))",
      },
    },
  ]
}

function buildThemedScrimStyle({
  direction,
  fadeHeightPx,
  safeAreaInset,
  light,
  dark,
}: {
  direction: ProgressiveBlurDirection
  fadeHeightPx: number
  safeAreaInset: string
  light: { maxOpacityPct: number; gamma: number }
  dark: { maxOpacityPct: number; gamma: number }
}): SoftEdgeLayerStyle {
  const lightScrim = buildSoftEdgeScrimGradient({
    direction,
    maxOpacityPct: light.maxOpacityPct,
    gamma: light.gamma,
    fadeHeightPx,
    safeAreaInset,
  })
  const darkScrim = buildSoftEdgeScrimGradient({
    direction,
    maxOpacityPct: dark.maxOpacityPct,
    gamma: dark.gamma,
    fadeHeightPx,
    safeAreaInset,
  })

  return {
    "--soft-edge-scrim-light": lightScrim,
    "--soft-edge-scrim-dark": darkScrim,
    background: "var(--soft-edge-scrim, var(--soft-edge-scrim-light))",
  }
}

const TOP_HEADER_LAYERS = buildSoftEdgeBlurLayers({
  direction: "top",
  fadeHeightPx: TOP_SOFT_EDGE_FADE_PX,
  safeAreaInset: TOP_SAFE_AREA_INSET,
})

const TOP_SCRIM_STYLE = buildThemedScrimStyle({
  direction: "top",
  fadeHeightPx: TOP_SOFT_EDGE_FADE_PX,
  safeAreaInset: TOP_SAFE_AREA_INSET,
  light: SOFT_EDGE_TOP_SCRIM_BLUR_ON.light,
  dark: SOFT_EDGE_TOP_SCRIM_BLUR_ON.dark,
})

const TOP_SCRIM_ONLY_STYLE = buildThemedScrimStyle({
  direction: "top",
  fadeHeightPx: TOP_SOFT_EDGE_FADE_PX,
  safeAreaInset: TOP_SAFE_AREA_INSET,
  light: SOFT_EDGE_TOP_SCRIM_BLUR_OFF.light,
  dark: SOFT_EDGE_TOP_SCRIM_BLUR_OFF.dark,
})

// Bottom dock deliberately renders zero GPU backdrop-filter layers to avoid per-frame readbacks
// over live streaming conversation output, using the same zero-slope S-curve sRGB scrim instead.
const BOTTOM_SCRIM_STYLE = buildThemedScrimStyle({
  direction: "bottom",
  fadeHeightPx: BOTTOM_SOFT_EDGE_FADE_PX,
  safeAreaInset: BOTTOM_SAFE_AREA_INSET,
  light: SOFT_EDGE_BOTTOM_SCRIM.light,
  dark: SOFT_EDGE_BOTTOM_SCRIM.dark,
})

/**
 * Dual-scale iOS 27.2 `.soft` progressive blur + S-curve sRGB scrim behind an overlay header
 * (`direction="top"`), or a zero-blur S-curve scrim behind a floating bottom composer dock
 * (`direction="bottom"`).
 * When the top-bar blur preference is disabled (or `blur={false}`), `direction="top"` renders
 * a higher-opacity S-curve scrim only so header controls stay readable over scrolled content.
 */
export function ProgressiveBlur({
  direction = "top",
  blur,
  className,
}: {
  direction?: ProgressiveBlurDirection
  /** Optional explicit override for top blur layers; omitted follows the user's Settings › General preference. */
  blur?: boolean
  className?: string
}) {
  const { headerBlur } = useWorkbenchUi()
  const showBlur = direction === "top" && (blur ?? headerBlur)
  const layers = showBlur ? TOP_HEADER_LAYERS : null
  const scrimStyle =
    direction === "top"
      ? showBlur
        ? TOP_SCRIM_STYLE
        : TOP_SCRIM_ONLY_STYLE
      : BOTTOM_SCRIM_STYLE
  const heightClass =
    direction === "top"
      ? "h-[calc(env(safe-area-inset-top,0px)+92px)]"
      : "h-[calc(env(safe-area-inset-bottom,0px)+96px)]"

  return (
    <div
      aria-hidden="true"
      data-slot="progressive-blur"
      data-direction={direction}
      data-blur={showBlur ? "on" : "off"}
      className={cn(
        "pointer-events-none absolute inset-x-0 overflow-hidden select-none",
        heightClass,
        direction === "top" ? "top-0" : "bottom-0",
        className
      )}
    >
      {layers?.map((layer) => (
        <div
          key={layer.key}
          data-soft-edge-layer={layer.role}
          className="absolute inset-0"
          style={layer.style}
        />
      ))}
      <div data-soft-edge-layer="scrim" className="absolute inset-0" style={scrimStyle} />
    </div>
  )
}
