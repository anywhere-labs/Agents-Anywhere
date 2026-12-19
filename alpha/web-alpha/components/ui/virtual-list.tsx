"use client"

// Zero-dependency fixed-row window virtualizer for large flat lists in sidebars and diff viewers
// (directory trees, diff line blocks, untracked file previews). Keeps DOM node counts O(viewport)
// with rAF-throttled scroll tracking and spacer elements that preserve native horizontal scrolling,
// focus order, and smooth trackpad inertia.

import { useEffect, useState, type RefObject } from "react"

export interface FixedWindowRange {
  virtualized: boolean
  startIndex: number
  endIndex: number
  topSpacerPx: number
  bottomSpacerPx: number
  totalHeightPx: number
}

export function computeFixedWindowRange({
  scrollTop,
  viewportHeight,
  count,
  rowHeight,
  threshold = 48,
  overscan = 16,
}: {
  scrollTop: number
  viewportHeight: number
  count: number
  rowHeight: number
  threshold?: number
  overscan?: number
}): FixedWindowRange {
  const safeCount = Math.max(0, Math.floor(count))
  const safeRow = Math.max(1, rowHeight)
  const totalHeightPx = safeCount * safeRow
  if (safeCount <= threshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: safeCount,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx,
    }
  }
  const safeTop = Math.max(0, scrollTop)
  const safeHeight = Math.max(safeRow * 10, viewportHeight || 600)
  const rawStart = Math.floor(safeTop / safeRow) - overscan
  const rawEnd = Math.ceil((safeTop + safeHeight) / safeRow) + overscan
  const startIndex = Math.max(0, Math.min(safeCount, rawStart))
  const endIndex = Math.max(startIndex, Math.min(safeCount, rawEnd))
  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacerPx: startIndex * safeRow,
    bottomSpacerPx: Math.max(0, (safeCount - endIndex) * safeRow),
    totalHeightPx,
  }
}

export function useFixedWindowRange({
  containerRef,
  count,
  rowHeight,
  threshold = 48,
  overscan = 16,
}: {
  containerRef: RefObject<HTMLElement | null>
  count: number
  rowHeight: number
  threshold?: number
  overscan?: number
}): FixedWindowRange {
  const [metrics, setMetrics] = useState<{ scrollTop: number; viewportHeight: number }>({
    scrollTop: 0,
    viewportHeight: 600,
  })
  const active = count > threshold

  useEffect(() => {
    if (!active) return
    const el = containerRef.current
    if (!el) return
    let rafId = 0

    const sync = () => {
      const nextTop = el.scrollTop
      const nextHeight = el.clientHeight || 600
      setMetrics((prev) =>
        Math.abs(prev.scrollTop - nextTop) < rowHeight * 0.5 &&
        Math.abs(prev.viewportHeight - nextHeight) < rowHeight
          ? prev
          : { scrollTop: nextTop, viewportHeight: nextHeight }
      )
    }

    const scheduleSync = () => {
      if (rafId) return
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        sync()
      })
    }

    sync()
    el.addEventListener("scroll", scheduleSync, { passive: true })
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleSync)
      ro.observe(el)
    }
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      el.removeEventListener("scroll", scheduleSync)
      ro?.disconnect()
    }
  }, [active, containerRef, rowHeight])

  return computeFixedWindowRange({
    scrollTop: active ? metrics.scrollTop : 0,
    viewportHeight: active ? metrics.viewportHeight : 600,
    count,
    rowHeight,
    threshold,
    overscan,
  })
}
