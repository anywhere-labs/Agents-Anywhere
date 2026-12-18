"use client"

// Single-thumb pill-in-pill slider matching EffortSlider geometry (h-5 track,
// white capsule fill from the left edge, concentric 24×16 right thumb inset 2px,
// stop dots, smooth pointer-capture scrubbing & full keyboard support).
import { useRef, useState } from "react"
import { cn } from "@/lib/utils"

const TRACK_H = 20
const THUMB_H = 16
const THUMB_W = 24
const INSET = (TRACK_H - THUMB_H) / 2
const EDGE = THUMB_W / 2 + INSET

export function buildSliderDotRatios(totalTurns: number): number[] {
  if (totalTurns < 2) return []
  const last = totalTurns - 1
  if (totalTurns <= 16) {
    return Array.from({ length: totalTurns }, (_, i) => i / last)
  }
  // Keep tracks with many turns clean: 11 evenly spaced visual ticks (0..1) while snapping to every integer turn.
  const tickCount = 11
  return Array.from({ length: tickCount }, (_, i) => i / (tickCount - 1))
}

export function TurnRangeSlider({
  totalTurns,
  value,
  onChange,
  ariaLabel,
  formatValue,
  disabled = false,
}: {
  totalTurns: number
  /** Number of most recent turns to export (`1..totalTurns`). */
  value: number
  onChange: (nextCount: number) => void
  ariaLabel: string
  formatValue: (count: number) => string
  disabled?: boolean
}) {
  const trackRef = useRef<HTMLDivElement>(null)
  const draggingRef = useRef(false)
  const [dragging, setDragging] = useState(false)

  const interactive = !disabled && totalTurns >= 2
  const last = Math.max(1, totalTurns - 1)
  const clamped = totalTurns <= 0 ? 0 : Math.max(1, Math.min(totalTurns, value))
  const ratio = interactive ? (clamped - 1) / last : 1
  const dots = buildSliderDotRatios(totalTurns)

  const turnFromClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= EDGE * 2) return 1
    const r = Math.min(1, Math.max(0, (clientX - rect.left - EDGE) / (rect.width - EDGE * 2)))
    return Math.min(totalTurns, Math.max(1, Math.round(1 + r * last)))
  }

  const commit = (next: number) => {
    const bounded = Math.min(totalTurns, Math.max(1, next))
    if (bounded !== clamped) onChange(bounded)
  }

  const beginDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!interactive) return
    e.preventDefault()
    draggingRef.current = true
    setDragging(true)
    trackRef.current?.setPointerCapture(e.pointerId)
    commit(turnFromClientX(e.clientX))
  }

  const moveDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !interactive) return
    commit(turnFromClientX(e.clientX))
  }

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return
    draggingRef.current = false
    setDragging(false)
    if (trackRef.current?.hasPointerCapture(e.pointerId)) {
      trackRef.current.releasePointerCapture(e.pointerId)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!interactive) return
    const bigStep = Math.max(2, Math.round(totalTurns / 10))
    let next = clamped
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next += 1
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next -= 1
    else if (e.key === "PageUp") next += bigStep
    else if (e.key === "PageDown") next -= bigStep
    else if (e.key === "Home") next = 1
    else if (e.key === "End") next = totalTurns
    else return
    e.preventDefault()
    commit(next)
  }

  const thumbCenter = `calc(${EDGE}px + ${ratio} * (100% - ${EDGE * 2}px))`
  const fillWidth = `calc(${EDGE * 2}px + ${ratio} * (100% - ${EDGE * 2}px))`
  const motionClass = dragging
    ? "transition-none"
    : "transition-[left,width] duration-150 motion-reduce:transition-none"

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={interactive ? 0 : -1}
      data-slot="turn-range-slider"
      aria-label={ariaLabel}
      aria-valuemin={1}
      aria-valuemax={Math.max(1, totalTurns)}
      aria-valuenow={Math.max(1, clamped)}
      aria-valuetext={formatValue(Math.max(1, clamped))}
      aria-disabled={!interactive || undefined}
      onPointerDown={beginDrag}
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={handleKeyDown}
      className={cn(
        "relative h-5 w-full touch-none select-none rounded-full bg-secondary outline-none focus-visible:ring-[3px] focus-visible:ring-ring/30",
        interactive ? "cursor-pointer" : "opacity-50"
      )}
    >
      {/* Active pill capsule fill from left edge to the right thumb */}
      <div
        aria-hidden="true"
        className={cn("pointer-events-none absolute inset-y-0 left-0 rounded-full bg-foreground", motionClass)}
        style={{ width: fillWidth }}
      />

      {/* Stop dots matching EffortSlider */}
      {dots.map((dotRatio, idx) => (
        <span
          key={idx}
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full",
            dotRatio <= ratio + 1e-6 ? "bg-secondary" : "bg-foreground/25"
          )}
          style={{ left: `calc(${EDGE}px + ${dotRatio} * (100% - ${EDGE * 2}px))` }}
        />
      ))}

      {/* Single concentric right-side thumb pill */}
      <span
        aria-hidden="true"
        data-slot="turn-range-thumb"
        className={cn(
          "pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-background shadow-sm dark:bg-secondary",
          motionClass
        )}
        style={{ left: thumbCenter, width: THUMB_W, height: THUMB_H }}
      />
    </div>
  )
}
