"use client"

// Stepped multi-layer progressive blur backdrop adapted from AA v2's `WorkspaceHeaderBackdrop`
// (`web-next/src/components/workspace-header.tsx`). Overlapping feathered `backdrop-filter` slices
// dissolve scrolling content smoothly into the canvas without a hard horizontal clip edge.
import type * as React from "react"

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
  overlap: number
  gamma: number
  direction: ProgressiveBlurDirection
}

export function buildProgressiveBlurLayers({
  height,
  layerCount,
  maxBlur,
  minBlur = 0,
  overlap,
  gamma,
  direction,
}: ProgressiveBlurConfig): ProgressiveBlurLayer[] {
  const safeCount = Math.max(1, layerCount)
  const step = height / safeCount
  const gradientDir = direction === "top" ? "to bottom" : "to top"

  const layers: ProgressiveBlurLayer[] = []
  for (let index = 0; index < safeCount; index += 1) {
    const start = Math.max(0, Math.round(index * step - overlap * 0.5))
    const end = Math.min(height, Math.round((index + 1) * step + overlap))
    // Use `index / safeCount` so even the final feathered slice still carries a gentle tail blur.
    const progress = index / safeCount
    const blur = minBlur + (maxBlur - minBlur) * Math.pow(1 - progress, gamma)
    if (blur < 0.05) continue

    const fadeIn = index === 0 ? 0 : 26
    const fadeOut = index === safeCount - 1 ? 72 : 76
    const mask =
      index === 0
        ? `linear-gradient(${gradientDir}, black 0%, black ${fadeOut}%, transparent 100%)`
        : `linear-gradient(${gradientDir}, transparent 0%, black ${fadeIn}%, black ${fadeOut}%, transparent 100%)`
    const blurValue = `blur(${blur.toFixed(2)}px)`

    layers.push({
      key: `${direction}-${index}-${start}-${end}-${blur.toFixed(2)}`,
      style: {
        ...(direction === "top" ? { top: `${start}px` } : { bottom: `${start}px` }),
        height: `${Math.max(1, end - start)}px`,
        backdropFilter: blurValue,
        WebkitBackdropFilter: blurValue,
        maskImage: mask,
        WebkitMaskImage: mask,
      },
    })
  }
  return layers
}

const TOP_HEADER_LAYERS = buildProgressiveBlurLayers({
  height: 72,
  layerCount: 9,
  maxBlur: 12,
  minBlur: 0,
  overlap: 10,
  gamma: 1.85,
  direction: "top",
})

const BOTTOM_DOCK_LAYERS = buildProgressiveBlurLayers({
  height: 72,
  layerCount: 7,
  maxBlur: 8,
  minBlur: 0,
  overlap: 8,
  gamma: 1.85,
  direction: "bottom",
})

// Semantic `in oklab` background scrim keeps header titles legible over scrolling text/code in both Light & Dark themes.
const TOP_SCRIM_STYLE: React.CSSProperties = {
  background:
    "linear-gradient(to bottom, color-mix(in oklab, var(--background) 88%, transparent) 0%, color-mix(in oklab, var(--background) 62%, transparent) 52%, color-mix(in oklab, var(--background) 18%, transparent) 80%, transparent 100%)",
}

const BOTTOM_SCRIM_STYLE: React.CSSProperties = {
  background:
    "linear-gradient(to top, color-mix(in oklab, var(--background) 86%, transparent) 0%, color-mix(in oklab, var(--background) 44%, transparent) 54%, transparent 100%)",
}

/**
 * Feathered progressive blur + subtle semantic background fade placed behind an overlay header (`direction="top"`)
 * or behind a floating bottom composer dock (`direction="bottom"`).
 */
export function ProgressiveBlur({
  direction = "top",
  className,
}: {
  direction?: ProgressiveBlurDirection
  className?: string
}) {
  const layers = direction === "top" ? TOP_HEADER_LAYERS : BOTTOM_DOCK_LAYERS
  const scrimStyle = direction === "top" ? TOP_SCRIM_STYLE : BOTTOM_SCRIM_STYLE

  return (
    <div
      aria-hidden="true"
      data-slot="progressive-blur"
      data-direction={direction}
      className={cn(
        "pointer-events-none absolute inset-x-0 h-[72px] overflow-hidden select-none",
        direction === "top" ? "top-0" : "bottom-0",
        className
      )}
    >
      {layers.map((layer) => (
        <div key={layer.key} className="absolute inset-x-0" style={layer.style} />
      ))}
      <div className="absolute inset-0" style={scrimStyle} />
    </div>
  )
}
