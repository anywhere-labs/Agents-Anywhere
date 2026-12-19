"use client"

// Single-thumb pill-in-pill discrete stop slider matching EffortSlider geometry (h-5 track,
// white capsule fill from the left edge, concentric 24×16 right thumb inset 2px,
// 1:1 stop dots along the track, smooth pointer-capture scrubbing & full keyboard support).
import { useRef, useState } from "react"
import { cn } from "@/lib/utils"

const TRACK_H = 20
const THUMB_H = 16
const THUMB_W = 24
const INSET = (TRACK_H - THUMB_H) / 2
const EDGE = THUMB_W / 2 + INSET

export function TurnRangeSlider({
  stops,
  selectedIndex,
  onSelectIndex,
  ariaLabel,
  formatStop,
  disabled = false,
}: {
  /** Strictly increasing discrete turn-count stops (always <= 8 stops from `export-context-stops.json`). */
  stops: readonly number[]
  /** 0-based index into `stops`. */
  selectedIndex: number
  onSelectIndex: (nextIndex: number) => void
  ariaLabel: string
  formatStop: (turns: number, isAll: boolean) => string
  disabled?: boolean
}) {
  const trackRef = useRef<HTMLDivElement>(null)
  const draggingRef = useRef(false)
  const [dragging, setDragging] = useState(false)

  const count = stops.length
  const interactive = !disabled && count >= 2
  const lastIndex = Math.max(0, count - 1)
  const clampedIndex = count === 0 ? 0 : Math.max(0, Math.min(lastIndex, selectedIndex))
  const ratio = interactive ? clampedIndex / lastIndex : 1
  const currentTurns = stops[clampedIndex] ?? 0

  const indexFromClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= EDGE * 2 || lastIndex === 0) return 0
    const r = Math.min(1, Math.max(0, (clientX - rect.left - EDGE) / (rect.width - EDGE * 2)))
    return Math.min(lastIndex, Math.max(0, Math.round(r * lastIndex)))
  }

  const commit = (next: number) => {
    const bounded = Math.min(lastIndex, Math.max(0, next))
    if (bounded !== clampedIndex) onSelectIndex(bounded)
  }

  const beginDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!interactive) return
    e.preventDefault()
    draggingRef.current = true
    setDragging(true)
    trackRef.current?.setPointerCapture(e.pointerId)
    commit(indexFromClientX(e.clientX))
  }

  const moveDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !interactive) return
    commit(indexFromClientX(e.clientX))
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
    let next = clampedIndex
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next += 1
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next -= 1
    else if (e.key === "PageUp") next += 2
    else if (e.key === "PageDown") next -= 2
    else if (e.key === "Home") next = 0
    else if (e.key === "End") next = lastIndex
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
      aria-valuemin={0}
      aria-valuemax={lastIndex}
      aria-valuenow={clampedIndex}
      aria-valuetext={formatStop(currentTurns, clampedIndex === lastIndex)}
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

      {/* 1:1 discrete stop dots matching EffortSlider */}
      {count >= 2 &&
        stops.map((stopTurns, idx) => {
          const dotRatio = idx / lastIndex
          return (
            <span
              key={stopTurns}
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full",
                idx <= clampedIndex ? "bg-secondary" : "bg-foreground/25"
              )}
              style={{ left: `calc(${EDGE}px + ${dotRatio} * (100% - ${EDGE * 2}px))` }}
            />
          )
        })}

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
