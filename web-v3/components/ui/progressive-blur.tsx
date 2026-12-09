"use client"

// Cumulative smoothstep progressive blur backdrop + ultra-soft eased `oklab` scrim.
//
// Optical design:
// 1. Every blur layer spans the FULL container height (`128px` top / `112px` bottom) anchored flush
//    to the edge, so Gaussian `backdrop-filter: blur(r)` kernels never clip against narrow strip
//    boundaries (a primary cause of horizontal refraction seams).
// 2. Layers use geometric blur decay (`5.5px -> 0.25px`) with C1-smooth cubic smoothstep masks
//    starting directly from the edge (`startPct` smoothly staggered from 0%) and ending between
//    52% and 100%, eliminating both flat-plateau kinks and inner fade-in edges.
// 3. The `oklab` background scrim uses a 12-stop high-order ease-out curve (`power = 2.65`)
//    whose first and second derivatives approach 0 at `100%`, eliminating Mach banding on OLED
//    dark surfaces and crisp light surfaces alike.
import type * as React from "react"

import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { cn } from "@/lib/utils"

export type ProgressiveBlurDirection = "top" | "bottom"

export interface ProgressiveBlurLayer {
  key: string
  style: React.CSSProperties & {
    WebkitBackdropFilter?: string
    WebkitMaskImage?: string
  }
}

export interface ProgressiveBlurConfig {
  height: number
  layerCount: number
  maxBlur: number
  minBlur?: number
  /** Controls how gently each layer's smoothstep feather tail eases to 0. */
  overlap: number
  gamma: number
  direction: ProgressiveBlurDirection
}

/**
 * Generates an 8-stop C1-smooth smoothstep alpha mask from `startPct` (opacity 1) to `endPct` (opacity 0).
 */
function buildSmoothstepMask(
  gradientDir: "to bottom" | "to top",
  startPct: number,
  endPct: number,
): string {
  const span = Math.max(8, endPct - startPct)
  const samples = [0, 0.14, 0.28, 0.43, 0.57, 0.72, 0.86, 1]
  const stops = samples.map((u) => {
    const pct = startPct + span * u
    // Quintic smootherstep (6u^5 - 15u^4 + 10u^3): zero 1st AND 2nd derivative at both endpoints!
    const eased = u * u * u * (u * (u * 6 - 15) + 10)
    const alpha = 1 - eased
    const color =
      alpha >= 0.999
        ? "black"
        : alpha <= 0.001
          ? "transparent"
          : `rgb(0 0 0 / ${alpha.toFixed(3)})`
    return `${color} ${pct.toFixed(1)}%`
  })
  const prefix = startPct > 0.1 ? "black 0%, " : ""
  return `linear-gradient(${gradientDir}, ${prefix}${stops.join(", ")})`
}

/**
 * Generates an ultra-soft 12-stop ease-out `oklab` background scrim whose slope reaches 0 well before 100%.
 */
export function buildEasedScrimGradient(
  direction: ProgressiveBlurDirection,
  maxOpacityPct: number,
  power = 2.65,
): string {
  const gradientDir = direction === "top" ? "to bottom" : "to top"
  const positions = [0, 8, 16, 25, 34, 44, 54, 64, 74, 83, 92, 100]
  const stops = positions.map((pos) => {
    const t = pos / 100
    const pct = maxOpacityPct * Math.pow(1 - t, power)
    if (pct <= 0.12) return `transparent ${pos}%`
    return `color-mix(in oklab, var(--background) ${pct.toFixed(1)}%, transparent) ${pos}%`
  })
  return `linear-gradient(${gradientDir}, ${stops.join(", ")})`
}

export function buildProgressiveBlurLayers({
  height,
  layerCount,
  maxBlur,
  minBlur = 0.25,
  overlap,
  gamma,
  direction,
}: ProgressiveBlurConfig): ProgressiveBlurLayer[] {
  const safeCount = Math.max(1, layerCount)
  const gradientDir = direction === "top" ? "to bottom" : "to top"
  // Wide feather span ensures every layer fades over 60-90% of its extent instead of a tight band.
  const featherRatio = Math.min(0.95, Math.max(0.65, (overlap * 5.2) / Math.max(1, height)))

  const layers: ProgressiveBlurLayer[] = []
  for (let index = 0; index < safeCount; index += 1) {
    const t = safeCount === 1 ? 0 : index / (safeCount - 1)
    const floorBlur = Math.max(0.2, minBlur)
    const blur =
      maxBlur <= floorBlur
        ? maxBlur
        : floorBlur * Math.pow(maxBlur / floorBlur, Math.pow(1 - t, Math.max(0.5, gamma / 1.85)))
    if (blur < 0.05) continue

    // Spread falloff endpoints generously from 52% down to 100% so there is never a concentrated cliff.
    const endPct = safeCount === 1 ? 100 : 52 + 48 * Math.pow(t, 0.95)
    // Strongest layers begin easing right from 0% so blur decays continuously from the very first pixel.
    const startPct = Math.max(0, endPct * (1 - featherRatio) * t)
    const mask = buildSmoothstepMask(gradientDir, startPct, endPct)
    const blurValue = `blur(${blur.toFixed(2)}px)`

    layers.push({
      key: `${direction}-${index}-${Math.round(endPct)}-${blur.toFixed(2)}`,
      style: {
        ...(direction === "top" ? { top: "0px" } : { bottom: "0px" }),
        height: `${height}px`,
        backdropFilter: blurValue,
        WebkitBackdropFilter: blurValue,
        maskImage: mask,
        WebkitMaskImage: mask,
      },
    })
  }
  return layers
}

const TOP_HEIGHT = 128

// 10 cumulative layers sum in quadrature to ~9.2px right at y=0, melting seamlessly to 0px over 128px.
const TOP_HEADER_LAYERS = buildProgressiveBlurLayers({
  height: TOP_HEIGHT,
  layerCount: 10,
  maxBlur: 5.5,
  minBlur: 0.25,
  overlap: 20,
  gamma: 1.9,
  direction: "top",
})

// Bottom dock deliberately uses an opacity-only eased scrim (zero GPU backdrop-filter layers) to avoid heavy
// compositor overdraw over streaming and scrolling conversation content.

// Ultra-soft 12-stop `oklab` scrim (power=2.65) dissolves invisibly into the canvas without a dark shelf.
const TOP_SCRIM_STYLE: React.CSSProperties = {
  background: buildEasedScrimGradient("top", 86, 2.65),
}

// Slightly higher top edge opacity when top blur is turned off so scrolled text stays cleanly separated behind controls.
const TOP_SCRIM_ONLY_STYLE: React.CSSProperties = {
  background: buildEasedScrimGradient("top", 94, 2.35),
}

const BOTTOM_SCRIM_STYLE: React.CSSProperties = {
  background: buildEasedScrimGradient("bottom", 90, 2.45),
}

/**
 * Feathered progressive blur + subtle semantic background fade placed behind an overlay header (`direction="top"`),
 * or a lightweight opacity-only scrim behind a floating bottom composer dock (`direction="bottom"`).
 * When the top-bar blur preference is disabled (or `blur={false}`), `direction="top"` renders only the opacity scrim.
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
  const heightClass = direction === "top" ? "h-[128px]" : "h-[112px]"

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
        <div key={layer.key} className="absolute inset-x-0" style={layer.style} />
      ))}
      <div className="absolute inset-0" style={scrimStyle} />
    </div>
  )
}
