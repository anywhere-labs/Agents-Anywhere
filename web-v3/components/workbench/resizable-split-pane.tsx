"use client"

// Unified two-pane split container (`rounded-card bg-card`) with a draggable, persisted vertical
// divider powered by AA's `usePanelWidth` and `ResizeHandle`. Stacks cleanly below `lg` and uses
// a CSS custom property (`--split-left`) so narrow viewports stay full-width without inline-style fights.
import { useEffect, useMemo, useRef, useState } from "react"
import type * as React from "react"

import { useI18n } from "@/components/i18n-provider"
import { ResizeHandle } from "@/components/workbench/resize-handle"
import { usePanelWidth } from "@/hooks/use-panel-width"
import { cn } from "@/lib/utils"

export function ResizableSplitPane({
  storageKey,
  initialWidth,
  minWidth = 200,
  maxWidth = 480,
  minRightWidth = 320,
  left,
  right,
  leftClassName,
  rightClassName,
  className,
  hideLeftOnMobile = false,
  hideRightOnMobile = false,
  resizeLabel,
  resizeTitle,
}: {
  storageKey: string
  initialWidth: number
  minWidth?: number
  maxWidth?: number
  /** Minimum width preserved for the right pane when clamping drag range against container width. */
  minRightWidth?: number
  left: React.ReactNode
  right: React.ReactNode
  leftClassName?: string
  rightClassName?: string
  className?: string
  hideLeftOnMobile?: boolean
  hideRightOnMobile?: boolean
  resizeLabel?: string
  resizeTitle?: string
}) {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const [containerWidth, setContainerWidth] = useState(0)

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const update = () => {
      const next = Math.round(el.getBoundingClientRect().width)
      setContainerWidth((prev) => (prev === next ? prev : next))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const dynamicMax = useMemo(() => {
    if (containerWidth <= 0) return maxWidth
    return Math.max(minWidth, Math.min(maxWidth, containerWidth - minRightWidth))
  }, [containerWidth, maxWidth, minRightWidth, minWidth])

  const spec = useMemo(
    () => ({
      key: storageKey,
      initial: initialWidth,
      min: minWidth,
      max: () => dynamicMax,
    }),
    [dynamicMax, initialWidth, minWidth, storageKey]
  )

  const panel = usePanelWidth(spec)
  const clampedWidth = Math.min(dynamicMax, Math.max(minWidth, panel.width))

  return (
    <div
      ref={containerRef}
      data-slot="resizable-split-pane"
      style={{ "--split-left": `${clampedWidth}px` } as React.CSSProperties}
      className={cn(
        "flex min-h-0 min-w-0 max-w-full flex-col overflow-hidden rounded-card bg-card lg:flex-row",
        className
      )}
    >
      <div
        data-slot="resizable-split-left"
        className={cn(
          "relative flex min-h-64 min-w-0 flex-col lg:min-h-0 lg:w-[var(--split-left)] lg:shrink-0 lg:border-r lg:border-border",
          hideLeftOnMobile && "max-lg:hidden",
          leftClassName
        )}
      >
        {left}
        <ResizeHandle
          edge="right"
          width={clampedWidth}
          min={minWidth}
          max={dynamicMax}
          label={resizeLabel ?? t("shell.resizePanel")}
          title={resizeTitle ?? t("shell.resizeHint")}
          onPreview={panel.preview}
          onCommit={panel.commit}
          onReset={panel.reset}
          className="md:hidden lg:block"
        />
      </div>
      <div
        data-slot="resizable-split-right"
        className={cn(
          "flex min-h-64 min-w-0 flex-1 flex-col lg:min-h-0",
          hideRightOnMobile && "max-lg:hidden",
          rightClassName
        )}
      >
        {right}
      </div>
    </div>
  )
}
