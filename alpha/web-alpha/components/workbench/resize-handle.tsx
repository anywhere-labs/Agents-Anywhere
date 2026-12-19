"use client"

// The draggable edge of a side panel (Effi's assistant dock): drag to resize, arrow keys too (Shift for bigger
// steps), double-click for the default width. `edge` is the side of the panel the handle is on: a left sidebar is
// dragged by its right edge, a right panel by its left edge. `inside` keeps the handle within the panel (for panels
// that clip); otherwise it straddles the edge.
import { useEffect, useRef, useState } from "react"

import { cn } from "@/lib/utils"

export function ResizeHandle({
  edge,
  inside = false,
  width,
  min,
  max,
  label,
  title,
  onPreview,
  onCommit,
  onReset,
  onResizing,
  className,
}: {
  edge: "left" | "right"
  inside?: boolean
  width: number
  min: number
  max: number
  /** Accessible name, e.g. 「调整侧边栏宽度」. */
  label: string
  /** Hover hint, e.g. 「拖动调整宽度，双击恢复」. */
  title: string
  onPreview: (width: number) => void
  onCommit: (width: number) => void
  onReset: () => void
  onResizing?: (resizing: boolean) => void
  className?: string
}) {
  const start = useRef<{ x: number; width: number; moved: boolean } | null>(null)
  const latest = useRef(width)
  const [dragging, setDragging] = useState(false)
  // Dragging right widens a left sidebar and narrows a right panel.
  const sign = edge === "right" ? 1 : -1

  const stateRef = useRef({ min, max, sign, onPreview, onCommit, onResizing })
  useEffect(() => {
    stateRef.current = { min, max, sign, onPreview, onCommit, onResizing }
  }, [max, min, onCommit, onPreview, onResizing, sign])

  const setResizing = (value: boolean) => {
    setDragging(value)
    stateRef.current.onResizing?.(value)
  }

  const applyMove = (clientX: number) => {
    const s = start.current
    if (!s) return
    const { min: curMin, max: curMax, sign: curSign, onPreview: curPreview } = stateRef.current
    const next = Math.min(curMax, Math.max(curMin, s.width + curSign * (clientX - s.x)))
    if (Math.abs(clientX - s.x) > 0) s.moved = true
    latest.current = next
    curPreview(next)
  }

  const finish = () => {
    const s = start.current
    if (!s) return
    start.current = null
    setResizing(false)
    if (s.moved) {
      stateRef.current.onCommit(latest.current)
    }
  }

  // Listen on `window` while dragging as a safety net alongside pointer capture so releasing outside the
  // handle or over a native view always commits the final width.
  useEffect(() => {
    if (!dragging) return
    const onMove = (e: PointerEvent) => applyMove(e.clientX)
    const onDone = () => finish()
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onDone)
    window.addEventListener("pointercancel", onDone)
    window.addEventListener("blur", onDone)
    return () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onDone)
      window.removeEventListener("pointercancel", onDone)
      window.removeEventListener("blur", onDone)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging])

  return (
    <>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        tabIndex={0}
        title={title}
        className={cn(
          "absolute inset-y-0 z-20 hidden w-2 cursor-col-resize touch-none outline-none md:block",
          edge === "right"
            ? inside
              ? "right-0"
              : "right-0 translate-x-1/2"
            : inside
              ? "left-0"
              : "left-0 -translate-x-1/2",
          // The line shows on hover, focus and while dragging, on the panel's border.
          "after:absolute after:inset-y-0 after:w-0.5 after:bg-ring after:opacity-0 after:transition-opacity hover:after:opacity-100 focus-visible:after:opacity-100",
          inside ? (edge === "right" ? "after:right-0" : "after:left-0") : "after:left-1/2 after:-translate-x-1/2",
          dragging && "after:opacity-100",
          className
        )}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.preventDefault()
          try {
            e.currentTarget.setPointerCapture(e.pointerId)
          } catch {
            // Synthetic or unsupported pointer capture: window listeners handle the drag.
          }
          start.current = { x: e.clientX, width, moved: false }
          latest.current = width
          setResizing(true)
        }}
        onPointerMove={(e) => applyMove(e.clientX)}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
        onDoubleClick={onReset}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 64 : 16
          if (e.key === "ArrowLeft") onCommit(width - sign * step)
          else if (e.key === "ArrowRight") onCommit(width + sign * step)
          else if (e.key === "Home") onReset()
          else return
          e.preventDefault()
        }}
      />
      {/* While dragging, the page under the pointer neither selects text nor reacts to hover. */}
      {dragging && <div aria-hidden className="fixed inset-0 z-50 cursor-col-resize" />}
    </>
  )
}
