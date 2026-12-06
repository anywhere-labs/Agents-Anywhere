"use client"

// A panel on the right that slides in and out whole (Effi's assistant dock). Docked, it sits beside the content and
// pushes it over: the outer box animates its width and clips, the panel inside keeps its width and hugs the left
// edge. As an overlay (when there is not room beside the content) it slides over the content from the right edge.
// Both keep the same element tree, so switching between them does not remount what is inside. The width is dragged
// by the left edge and kept in this browser. What is inside mounts on the first open and, unless `keepMounted`,
// unmounts once the panel has slid away.
import { useEffect, useState, type CSSProperties, type ReactNode } from "react"

import { ResizeHandle } from "@/components/workbench/resize-handle"
import { clampWidth, usePanelWidth, type PanelWidthSpec } from "@/hooks/use-panel-width"
import { cn } from "@/lib/utils"

/** The slide: quick out of the gate, settling softly (Effi, iOS sheets). */
export const DOCK_EASE = "duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none"
/** How long a slide lasts, with room to finish. */
const SLIDE_MS = 350

export function Dock({
  open,
  spec,
  cap,
  fallbackWidth,
  onWidthCommit,
  onWidthReset,
  overlay = false,
  keepMounted = false,
  resizeLabel,
  resizeTitle,
  className,
  children,
}: {
  open: boolean
  spec: PanelWidthSpec
  /** The room there is now: the panel is never wider. */
  cap?: number
  /** Fallback width (e.g. saved with a session on the device) when no local override exists yet. */
  fallbackWidth?: number | null
  onWidthCommit?: (width: number) => void
  onWidthReset?: () => void
  overlay?: boolean
  keepMounted?: boolean
  resizeLabel: string
  resizeTitle: string
  className?: string
  children: ReactNode
}) {
  const { width, preview, commit, reset } = usePanelWidth(spec, {
    fallbackWidth,
    onCommit: onWidthCommit,
    onReset: onWidthReset,
  })
  const [resizing, setResizing] = useState(false)
  const shown = clampWidth(spec, width, cap)

  const [lastKey, setLastKey] = useState(spec.key)
  const keyChanged = spec.key !== lastKey

  const [mounted, setMounted] = useState(open)
  if (keyChanged) {
    setLastKey(spec.key)
    setMounted(open || keepMounted)
  } else if (open && !mounted) {
    setMounted(true)
  }
  useEffect(() => {
    if (open || keepMounted || !mounted) return
    const timer = window.setTimeout(() => setMounted(false), SLIDE_MS)
    return () => window.clearTimeout(timer)
  }, [open, keepMounted, mounted])

  // Only opening and closing within the same conversation animate. Switching conversations (`spec.key` changes)
  // snaps cleanly to the target conversation's remembered open state and width without a ghost slide.
  const [wasOpen, setWasOpen] = useState(open)
  const [sliding, setSliding] = useState(false)
  if (keyChanged) {
    if (open !== wasOpen) setWasOpen(open)
    if (sliding) setSliding(false)
  } else if (open !== wasOpen) {
    setWasOpen(open)
    setSliding(true)
  }
  useEffect(() => {
    if (!sliding) return
    const timer = window.setTimeout(() => setSliding(false), SLIDE_MS)
    return () => window.clearTimeout(timer)
  }, [sliding, open])

  const ease = sliding && !resizing && DOCK_EASE
  return (
    <div
      inert={!open}
      style={{ "--dock-w": `${shown}px` } as CSSProperties}
      className={cn(
        overlay
          ? cn("absolute inset-y-0 right-0 z-30 w-(--dock-w)", !open && "pointer-events-none")
          : cn("relative h-full shrink-0 overflow-hidden", open ? "w-(--dock-w)" : "w-0", ease && `transition-[width] ${ease}`)
      )}
    >
      <div
        className={cn(
          "absolute inset-y-0 left-0 flex w-(--dock-w) flex-col border-l border-border bg-background",
          overlay && (open ? "translate-x-0 shadow-xl" : "translate-x-full shadow-none"),
          overlay && ease && `transition-[translate,box-shadow] ${ease}`,
          className
        )}
      >
        {mounted && children}
      </div>
      {open && (
        <ResizeHandle
          edge="left"
          inside
          width={shown}
          min={spec.min}
          max={clampWidth(spec, Infinity, cap)}
          label={resizeLabel}
          title={resizeTitle}
          onPreview={preview}
          onCommit={commit}
          onReset={reset}
          onResizing={setResizing}
        />
      )}
    </div>
  )
}
