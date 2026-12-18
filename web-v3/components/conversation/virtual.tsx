"use client"

// Bounded memory for long threads, shared by the web app and the renderer (see README › 性能):
//   - a turn far from the viewport is drawn as an empty block of its last measured height (its DOM is released), and
//     drawn again when it comes near;
//   - the store keeps a window of items (store.trimHead): far above the reader, whole turns are let go and come back as
//     older pages (`loadOlder`), as the protocol's "the snapshot is the last ~100 items" already implies;
//   - under memory pressure (host message `memoryPressure`) both get tighter.
import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import type { TimelineStore } from '@/lib/timeline/store'
import { TIMELINE_HARD_CAP, TIMELINE_MIN_TURNS, WINDOW } from '@/lib/timeline/store'
import { clearDiffMemo } from './diff'

export type PressureLevel = 'normal' | 'warning' | 'critical'

/** How far from the viewport a turn keeps its DOM, in viewport heights, by memory level. */
const NEAR = { normal: 2.0, warning: 0.75, critical: 0.2 } as const

/** Maximum number of remembered step-group / step open flags before evicting oldest entries. */
const MAX_OPENED_ENTRIES = 1000
/** Maximum number of remembered block/turn heights before evicting oldest entries. */
const MAX_HEIGHT_ENTRIES = 4000
/** Maximum number of remembered image natural dimension entries before evicting oldest entries. */
const MAX_IMAGE_DIMS_ENTRIES = 256

/** What is remembered about turns/blocks no longer drawn: their heights, and step groups/steps toggled by hand. */
export const threadMemory = {
  level: 'normal' as PressureLevel,
  activeScope: '',
  widthBucket: 0,
  heights: new Map<string, number>(),
  opened: new Map<string, boolean>(),
  userFold: new Map<string, { long: boolean; collapsedMaxPx: number }>(),
  userSingleLine: new Map<string, boolean>(),
  imageDims: new Map<string, { w: number; h: number }>(),
  listeners: new Set<() => void>(),
  /** Invalidate cached turn/block heights & user-fold measurements when container width changes meaningfully (e.g. side panel toggle or orientation change). */
  syncContainerWidth(widthPx: number) {
    if (!(widthPx > 0)) return
    const nextBucket = Math.round(widthPx / 24)
    if (this.widthBucket !== 0 && this.widthBucket !== nextBucket) {
      this.heights.clear()
      this.userFold.clear()
      this.userSingleLine.clear()
    }
    this.widthBucket = nextBucket
  },
  setHeight(key: string, value: number, scope?: string) {
    if (!(value > 0)) return
    if (scope !== undefined && this.activeScope !== '' && scope !== this.activeScope) return
    if (this.heights.has(key)) this.heights.delete(key)
    // Keep 0.01px precision so @3x subpixel blocks unmount/remount at exact height without cumulative rounding drift.
    this.heights.set(key, Math.round(value * 100) / 100)
    if (this.heights.size > MAX_HEIGHT_ENTRIES) {
      const oldest = this.heights.keys().next().value
      if (oldest !== undefined) this.heights.delete(oldest)
    }
  },
  setOpened(key: string, value: boolean) {
    if (this.opened.has(key)) this.opened.delete(key)
    this.opened.set(key, value)
    if (this.opened.size > MAX_OPENED_ENTRIES) {
      const oldest = this.opened.keys().next().value
      if (oldest !== undefined) this.opened.delete(oldest)
    }
  },
  setUserFold(key: string, value: { long: boolean; collapsedMaxPx: number }) {
    if (this.userFold.has(key)) this.userFold.delete(key)
    this.userFold.set(key, value)
    if (this.userFold.size > MAX_OPENED_ENTRIES) {
      const oldest = this.userFold.keys().next().value
      if (oldest !== undefined) this.userFold.delete(oldest)
    }
  },
  setUserSingleLine(key: string, value: boolean) {
    if (this.userSingleLine.has(key)) this.userSingleLine.delete(key)
    this.userSingleLine.set(key, value)
    if (this.userSingleLine.size > MAX_OPENED_ENTRIES) {
      const oldest = this.userSingleLine.keys().next().value
      if (oldest !== undefined) this.userSingleLine.delete(oldest)
    }
  },
  setImageDims(key: string, w: number, h: number) {
    if (!(w > 0) || !(h > 0)) return
    if (this.imageDims.has(key)) this.imageDims.delete(key)
    this.imageDims.set(key, { w: Math.round(w), h: Math.round(h) })
    if (this.imageDims.size > MAX_IMAGE_DIMS_ENTRIES) {
      const oldest = this.imageDims.keys().next().value
      if (oldest !== undefined) this.imageDims.delete(oldest)
    }
  },
  reset(nextScope = '') {
    this.activeScope = nextScope
    this.widthBucket = 0
    this.heights.clear()
    this.opened.clear()
    this.userFold.clear()
    this.userSingleLine.clear()
    this.imageDims.clear()
  },
  /** Ownership-safe scope release: clears memory ONLY if `scope` is still the active session scope. */
  releaseScope(scope: string) {
    if (!scope || this.activeScope !== scope) return
    this.reset('')
  },
  setLevel(level: PressureLevel) {
    this.level = level
    for (const fn of this.listeners) fn()
  },
}

// Single shared viewport-width epoch so mobile embed bubbles (which skip per-bubble ResizeObserver
// during scroll for 120Hz performance) still reflow single-line pill <-> multi-line cleanly on
// iPad split-view, foldable unfold, or orientation changes.
let viewportWidthEpoch = 0
let lastViewportWidthBucket = 0
const viewportWidthListeners = new Set<() => void>()
let detachViewportResize: (() => void) | null = null

function subscribeViewportWidth(listener: () => void): () => void {
  viewportWidthListeners.add(listener)
  if (typeof window !== 'undefined' && !detachViewportResize) {
    lastViewportWidthBucket = Math.round(window.innerWidth / 8)
    const onResize = () => {
      const nextBucket = Math.round(window.innerWidth / 8)
      if (nextBucket === lastViewportWidthBucket) return
      lastViewportWidthBucket = nextBucket
      threadMemory.syncContainerWidth(window.innerWidth)
      threadMemory.userSingleLine.clear()
      viewportWidthEpoch += 1
      for (const fn of viewportWidthListeners) fn()
    }
    window.addEventListener('resize', onResize, { passive: true })
    detachViewportResize = () => {
      window.removeEventListener('resize', onResize)
      detachViewportResize = null
    }
  }
  return () => {
    viewportWidthListeners.delete(listener)
    if (viewportWidthListeners.size === 0 && detachViewportResize) {
      detachViewportResize()
    }
  }
}

function getViewportWidthEpoch(): number {
  return viewportWidthEpoch
}

export function useViewportWidthEpoch(): number {
  return useSyncExternalStore(subscribeViewportWidth, getViewportWidthEpoch, getViewportWidthEpoch)
}

/** The element that scrolls the thread (the web's Message Scroller viewport); null: the document (the renderer). */
export const ScrollRootContext = createContext<() => Element | null>(() => null)

/** Active session scope propagated by Thread so unmount height snapshots from a departing session never pollute the next session. Undefined outside scoped Threads (e.g. sidebar, side panel, subagent view) so those lists keep full height caching. */
export const ThreadScopeContext = createContext<string | undefined>(undefined)

/** Safety fallback after scroll events completely cease without an explicit idle event (never fires during active scrolling). */
const DEFERRED_SCROLL_INACTIVITY_MS = 1200

function aboveViewportHydrationBuffer(viewportHeight: number): number {
  const safeVh = viewportHeight > 0 ? viewportHeight : 800
  return Math.min(96, Math.max(48, Math.round(safeVh * 0.12)))
}

interface NativeScrollActivityWindow extends Window {
  __aaNativeScrollActive?: boolean
  __aaNativeTouchHeld?: boolean
}

function isScrollActiveForRoot(root: Element | null): boolean {
  if (root instanceof HTMLElement) {
    return root.dataset.scrollActive === 'true'
  }
  if (typeof window !== 'undefined') {
    return Boolean((window as NativeScrollActivityWindow).__aaNativeScrollActive)
  }
  return false
}

function isPointerHeldForRoot(root: Element | null): boolean {
  if (root instanceof HTMLElement) {
    return root.dataset.scrollHeld === 'true'
  }
  if (typeof window !== 'undefined') {
    return Boolean((window as NativeScrollActivityWindow).__aaNativeTouchHeld)
  }
  return false
}

function viewportBoundsForRoot(root: Element | null): { top: number; height: number } {
  if (root) {
    const rect = root.getBoundingClientRect()
    return { top: rect.top, height: rect.height || root.clientHeight || 800 }
  }
  return {
    top: 0,
    height: typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800,
  }
}

/**
 * Pure policy for deciding whether to defer hydrating an off-screen virtual block above the viewport
 * until active drag / inertial deceleration reaches velocity 0:
 * - Already-measured blocks (`hasMeasuredHeight === true`) hydrate immediately with ~0px height delta.
 * - Blocks at or below the viewport never shift visible content and hydrate immediately.
 * - Unmeasured blocks strictly above the viewport (> min(96px, 12% vh) above top) defer during active
 *   scroll so WebKit/Blink UIProcess never applies an expanded layer tree while dropping JS `scrollTop`
 *   compensation.
 */
export function shouldDeferAboveViewportHydration(params: {
  isNear: boolean
  alreadyDrawn: boolean
  hasMeasuredHeight: boolean
  scrollActive: boolean
  rectBottom: number
  viewportTop: number
  viewportHeight: number
}): boolean {
  if (!params.isNear || params.alreadyDrawn || params.hasMeasuredHeight || !params.scrollActive) {
    return false
  }
  const safeBuffer = aboveViewportHydrationBuffer(params.viewportHeight)
  return params.rectBottom < params.viewportTop - safeBuffer
}

export interface DeferredHydrationController {
  readonly size: number
  defer: (el: Element, hydrate: () => void) => void
  cancel: (el: Element) => void
  flush: () => void
  dispose: () => void
}

/**
 * Coordinates deferred hydration of unmeasured above-viewport virtual blocks while scrolling is active:
 * - Flushes immediately when `aa:scroll-idle` / `aa:native-scroll-idle` signals velocity == 0.
 * - While scrolling continues (even >2.5s continuously), each `scroll` event re-arms the inactivity
 *   fallback timer so far-above blocks are NEVER force-flushed mid-scroll, while any block approaching
 *   within `min(96px, 12% vh)` of the visible top edge hydrates just-in-time to prevent blank flashes.
 * - If scroll events completely cease for `inactivityMs` without an idle event, flushes cleanly as a safety net.
 */
export function createDeferredHydrationController(options: {
  root: Element | null
  eventTarget: EventTarget | null
  idleEventName: string
  isScrollActive: () => boolean
  isPointerHeld?: () => boolean
  getViewportBounds: () => { top: number; height: number }
  inactivityMs?: number
}): DeferredHydrationController {
  const { root, eventTarget, idleEventName, isScrollActive, isPointerHeld, getViewportBounds } = options
  const inactivityMs = options.inactivityMs ?? DEFERRED_SCROLL_INACTIVITY_MS
  const deferred = new Map<Element, () => void>()
  let scrollListening = false
  let scrollCheckRaf: number | null = null
  let safetyTimer: ReturnType<typeof setTimeout> | null = null

  const stopDeferredListeners = () => {
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer)
      safetyTimer = null
    }
    if (scrollCheckRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollCheckRaf)
      scrollCheckRaf = null
    }
    if (scrollListening && eventTarget) {
      scrollListening = false
      eventTarget.removeEventListener('scroll', onScrollProximity)
    }
  }

  const flush = () => {
    if (deferred.size === 0) {
      stopDeferredListeners()
      return
    }
    const pending = [...deferred.values()]
    deferred.clear()
    stopDeferredListeners()
    for (const hydrate of pending) hydrate()
  }

  const checkProximity = () => {
    scrollCheckRaf = null
    if (deferred.size === 0) {
      stopDeferredListeners()
      return
    }
    if (!isScrollActive()) {
      flush()
      return
    }
    const vp = getViewportBounds()
    const safeBuffer = aboveViewportHydrationBuffer(vp.height)
    const ready: Array<[Element, () => void]> = []
    for (const [el, hydrate] of deferred) {
      if (!el.isConnected || el.getBoundingClientRect().bottom >= vp.top - safeBuffer) {
        ready.push([el, hydrate])
      }
    }
    for (const [el, hydrate] of ready) {
      deferred.delete(el)
      if (el.isConnected) hydrate()
    }
    if (deferred.size === 0) {
      stopDeferredListeners()
    }
  }

  const rearmInactivitySafetyTimer = () => {
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer)
      safetyTimer = null
    }
    if (deferred.size === 0) return
    safetyTimer = setTimeout(() => {
      safetyTimer = null
      // Never force-flush while the user's finger/pointer is still physically held on the screen
      // (e.g. holding stationary mid-drag >1.2s while UIKit `isTracking` or Android `touching` is active).
      if (isPointerHeld?.()) {
        rearmInactivitySafetyTimer()
        return
      }
      flush()
    }, inactivityMs)
  }

  const onScrollProximity = () => {
    if (deferred.size === 0) {
      stopDeferredListeners()
      return
    }
    rearmInactivitySafetyTimer()
    if (typeof requestAnimationFrame !== 'function') {
      checkProximity()
      return
    }
    if (scrollCheckRaf === null) {
      scrollCheckRaf = requestAnimationFrame(checkProximity)
    }
  }

  const ensureDeferredListeners = () => {
    if (!scrollListening && eventTarget) {
      scrollListening = true
      eventTarget.addEventListener('scroll', onScrollProximity, { passive: true })
    }
    rearmInactivitySafetyTimer()
  }

  const onIdleEvent = () => {
    flush()
  }

  void root
  eventTarget?.addEventListener(idleEventName, onIdleEvent)

  return {
    get size() {
      return deferred.size
    },
    defer: (el, hydrate) => {
      deferred.set(el, hydrate)
      ensureDeferredListeners()
    },
    cancel: (el) => {
      deferred.delete(el)
      if (deferred.size === 0) stopDeferredListeners()
    },
    flush,
    dispose: () => {
      deferred.clear()
      stopDeferredListeners()
      eventTarget?.removeEventListener(idleEventName, onIdleEvent)
    },
  }
}

type Watch = (near: boolean, height: number, rectBottom: number) => void

interface SharedObserver {
  key: string
  root: Element | null
  io: IntersectionObserver
  watchers: Map<Element, Watch>
  defer: (el: Element, hydrate: () => void) => void
  cancelDefer: (el: Element) => void
  cleanupDeferredInfra: () => void
}

/** One IntersectionObserver per scroll root and level, shared by every turn. */
const observers = new Map<string, SharedObserver>()
const roots = new WeakMap<Element, number>()
let rootIds = 0

/** Exposed for tests to verify observer cleanup on unmount. */
export function activeObserverCount(): number {
  return observers.size
}

function observerFor(root: Element | null, level: PressureLevel): SharedObserver {
  const rootKey = root ? (roots.get(root) ?? (roots.set(root, ++rootIds), rootIds)) : 0
  const key = `${rootKey}:${level}`
  let o = observers.get(key)
  if (!o) {
    const watchers = new Map<Element, Watch>()
    const m = `${Math.round(NEAR[level] * 100)}%`
    const controller = createDeferredHydrationController({
      root,
      eventTarget: root ?? (typeof window !== 'undefined' ? window : null),
      idleEventName: root ? 'aa:scroll-idle' : 'aa:native-scroll-idle',
      isScrollActive: () => isScrollActiveForRoot(root),
      isPointerHeld: () => isPointerHeldForRoot(root),
      getViewportBounds: () => viewportBoundsForRoot(root),
    })

    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          // Ignore synthetic non-intersecting callbacks fired while the scroll root itself is hidden (`display: none`).
          if (!e.isIntersecting && e.rootBounds && e.rootBounds.width === 0 && e.rootBounds.height === 0) {
            continue
          }
          watchers.get(e.target)?.(e.isIntersecting, e.boundingClientRect.height, e.boundingClientRect.bottom)
        }
      },
      { root, rootMargin: `${m} 0px ${m} 0px` },
    )
    o = {
      key,
      root,
      io,
      watchers,
      defer: controller.defer,
      cancelDefer: controller.cancel,
      cleanupDeferredInfra: controller.dispose,
    }
    observers.set(key, o)
  }
  return o
}

function releaseObserver(o: SharedObserver) {
  if (o.watchers.size === 0 && observers.get(o.key) === o) {
    o.cleanupDeferredInfra()
    o.io.disconnect()
    observers.delete(o.key)
  }
}

function useLevel() {
  const [level, setLevel] = useState(threadMemory.level)
  useEffect(() => {
    const fn = () => setLevel(threadMemory.level)
    threadMemory.listeners.add(fn)
    return () => void threadMemory.listeners.delete(fn)
  }, [])
  return level
}

/** Shared ResizeObserver for pinned turns (at most 1-2 live/waiting turns) so height is cached without forced reflows. */
let pinnedRo: ResizeObserver | null = null
const pinnedResizeMeta = new WeakMap<Element, { id: string; scope: string | undefined }>()
let pinnedRoCount = 0

function observePinnedHeight(el: Element, id: string, scope: string | undefined): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  if (!pinnedRo) {
    pinnedRo = new ResizeObserver((entries) => {
      for (const e of entries) {
        const meta = pinnedResizeMeta.get(e.target)
        const h = e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height
        if (meta && h > 0) threadMemory.setHeight(meta.id, h, meta.scope)
      }
    })
  }
  pinnedResizeMeta.set(el, { id, scope })
  pinnedRo.observe(el)
  pinnedRoCount++
  return () => {
    pinnedRo?.unobserve(el)
    pinnedResizeMeta.delete(el)
    pinnedRoCount = Math.max(0, pinnedRoCount - 1)
    if (pinnedRoCount === 0 && pinnedRo) {
      pinnedRo.disconnect()
      pinnedRo = null
    }
  }
}

/**
 * A turn that keeps its DOM only while it is near the viewport. `pinned` turns are always drawn (the live one, one
 * waiting for an answer). `estimate`: the height of a turn never drawn yet. The wrapper carries `data-turn-seq` for
 * the window (trimWindow) and applies CSS `contain: layout style` to isolate per-turn reflows.
 */
export const LazyTurn = memo(function LazyTurn({
  id,
  firstSeq,
  pinned,
  initiallyNear,
  estimate,
  children,
}: {
  id: string
  firstSeq: number
  pinned: boolean
  initiallyNear: boolean
  estimate: number
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const getRoot = useContext(ScrollRootContext)
  const scope = useContext(ThreadScopeContext)
  const level = useLevel()
  const [near, setNear] = useState(initiallyNear)
  const drawn = pinned || near
  const drawnRef = useRef(drawn)
  useLayoutEffect(() => {
    drawnRef.current = drawn
  }, [drawn])
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const root = getRoot()
    const o = observerFor(root, level)
    o.watchers.set(el, (isNear, height, rectBottom) => {
      // Cache real laid-out height whenever the turn is currently drawn (both entering and leaving
      // the margin) — never poison `threadMemory` with an unmeasured rough `estimate`.
      if (drawnRef.current && height > 0) threadMemory.setHeight(id, height, scope)
      if (!isNear) {
        o.cancelDefer(el)
        setNear(false)
        return
      }
      if (drawnRef.current) {
        o.cancelDefer(el)
        setNear(true)
        return
      }
      const scrollActive = isScrollActiveForRoot(root)
      if (scrollActive && !threadMemory.heights.has(id)) {
        const vp = viewportBoundsForRoot(root)
        if (
          shouldDeferAboveViewportHydration({
            isNear,
            alreadyDrawn: false,
            hasMeasuredHeight: false,
            scrollActive,
            rectBottom,
            viewportTop: vp.top,
            viewportHeight: vp.height,
          })
        ) {
          o.defer(el, () => setNear(true))
          return
        }
      }
      o.cancelDefer(el)
      setNear(true)
    })
    o.io.observe(el)
    return () => {
      if (drawnRef.current && el.isConnected) {
        const h = el.getBoundingClientRect().height
        if (h > 0) threadMemory.setHeight(id, h, scope)
      }
      o.cancelDefer(el)
      o.io.unobserve(el)
      o.watchers.delete(el)
      releaseObserver(o)
    }
  }, [id, getRoot, level, scope])
  // Track pinned turn height asynchronously post-layout (no forced synchronous offsetHeight reflow).
  useEffect(() => {
    if (!pinned || !ref.current) return
    return observePinnedHeight(ref.current, id, scope)
  }, [id, pinned, scope])
  return (
    <div
      ref={ref}
      data-turn-seq={firstSeq}
      className="[contain:layout_style]"
      style={drawn ? undefined : { height: threadMemory.heights.get(id) ?? estimate }}
    >
      {drawn ? children : null}
    </div>
  )
})

/**
 * Generic viewport-virtualized block for long turns, step chunks, sidebar sections, and diff lists.
 * Shares the exact same `IntersectionObserver` per `(scrollRoot, pressureLevel)` as `LazyTurn` so
 * dozens of virtual blocks add zero extra observers, while unmounting off-screen React subtrees and
 * holding their measured height cleanly.
 */
export const LazyBlock = memo(function LazyBlock({
  id,
  virtualize = true,
  pinned = false,
  initiallyNear = false,
  estimate,
  anchorable = true,
  as = 'div',
  className,
  children,
}: {
  id: string
  /** When false, renders children directly in the same wrapper element with zero observer overhead so crossing a virtualization threshold never remounts children. */
  virtualize?: boolean
  pinned?: boolean
  initiallyNear?: boolean
  estimate: number
  /** Emit `data-virtual-anchor` for O(log N) scroll-anchor stabilization inside MessageScroller. */
  anchorable?: boolean
  as?: 'div' | 'li'
  className?: string
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement & HTMLLIElement>(null)
  const getRoot = useContext(ScrollRootContext)
  const scope = useContext(ThreadScopeContext)
  const level = useLevel()
  // If mounted while `virtualize === false`, start `near = true` so enabling virtualization later
  // (e.g. crossing segment 6 -> 7 or step 10 -> 11 mid-stream) never collapses already-visible
  // blocks to blank placeholders before IntersectionObserver confirms visibility.
  const [near, setNear] = useState(() => !virtualize || initiallyNear)
  const drawn = !virtualize || pinned || near
  const drawnRef = useRef(drawn)
  useLayoutEffect(() => {
    drawnRef.current = drawn
  }, [drawn])

  useLayoutEffect(() => {
    if (!virtualize) return
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const root = getRoot()
    const o = observerFor(root, level)
    o.watchers.set(el, (isNear, height, rectBottom) => {
      // Cache real laid-out height whenever the block is drawn (both entering and leaving), so
      // an ancestor `LazyTurn` dehydration can never lose inner `LazyBlock` measurements.
      if (drawnRef.current && height > 0) threadMemory.setHeight(id, height, scope)
      if (!isNear) {
        o.cancelDefer(el)
        setNear(false)
        return
      }
      if (drawnRef.current) {
        o.cancelDefer(el)
        setNear(true)
        return
      }
      const scrollActive = isScrollActiveForRoot(root)
      if (scrollActive && !threadMemory.heights.has(id)) {
        const vp = viewportBoundsForRoot(root)
        if (
          shouldDeferAboveViewportHydration({
            isNear,
            alreadyDrawn: false,
            hasMeasuredHeight: false,
            scrollActive,
            rectBottom,
            viewportTop: vp.top,
            viewportHeight: vp.height,
          })
        ) {
          o.defer(el, () => setNear(true))
          return
        }
      }
      o.cancelDefer(el)
      setNear(true)
    })
    o.io.observe(el)
    return () => {
      // Snapshot exact rendered height right before React detaches this block (e.g. when an outer
      // `LazyTurn` dehydrates off-screen), ensuring 0.00px height delta upon future remount.
      if (drawnRef.current && el.isConnected) {
        const h = el.getBoundingClientRect().height
        if (h > 0) threadMemory.setHeight(id, h, scope)
      }
      o.cancelDefer(el)
      o.io.unobserve(el)
      o.watchers.delete(el)
      releaseObserver(o)
    }
  }, [id, getRoot, level, scope, virtualize])

  useEffect(() => {
    if (!virtualize || !pinned || !ref.current) return
    return observePinnedHeight(ref.current, id, scope)
  }, [id, pinned, scope, virtualize])

  const props = {
    ref,
    'data-virtual-block': id,
    'data-virtual-anchor': anchorable ? id : undefined,
    className: className ? `min-w-0 [contain:layout_style] ${className}` : 'min-w-0 [contain:layout_style]',
    style: drawn ? undefined : { height: threadMemory.heights.get(id) ?? estimate },
  }
  if (as === 'li') {
    return (
      <li {...props} role="presentation">
        {drawn ? children : null}
      </li>
    )
  }
  return <div {...props}>{drawn ? children : null}</div>
})

/** Pure helper: splits a list into stable fixed-size slices so appending items only mutates the last chunk. */
export function chunkItems<T>(items: readonly T[], chunkSize: number): Array<{ start: number; items: T[] }> {
  const size = Math.max(1, Math.floor(chunkSize))
  const out: Array<{ start: number; items: T[] }> = []
  for (let start = 0; start < items.length; start += size) {
    out.push({ start, items: items.slice(start, start + size) })
  }
  return out
}

/**
 * Chunked viewport virtualizer for arbitrarily large variable-height lists (step groups, changed files,
 * panel task logs, sidebar session/project lists). Below `threshold`, renders items directly with zero overhead.
 */
export function VirtualChunkList<T>({
  items,
  scopeKey,
  chunkSize = 12,
  threshold = 20,
  itemEstimatePx = 36,
  initialAnchor = 'top',
  anchorable = false,
  stableChunks = false,
  listElement = 'div',
  isItemPinned,
  renderChunk,
  className,
  chunkClassName,
  role,
}: {
  items: readonly T[]
  scopeKey: string
  chunkSize?: number
  threshold?: number
  itemEstimatePx?: number
  /** Which end(s) start eagerly mounted on first paint before IntersectionObserver fires. */
  initialAnchor?: 'top' | 'bottom' | 'both' | 'all'
  anchorable?: boolean
  /** Keep identical chunk wrappers below and above `threshold` (toggling only `LazyBlock.virtualize`) so live growing lists never remount existing items when crossing `threshold`. */
  stableChunks?: boolean
  /** Render semantic `<ul>` with `<li role="presentation"><ul>...</ul></li>` chunks when rows are `<li>`. */
  listElement?: 'div' | 'ul'
  isItemPinned?: (item: T, index: number) => boolean
  renderChunk: (chunk: readonly T[], startIndex: number) => React.ReactNode
  className?: string
  chunkClassName?: string
  role?: React.AriaRole
}) {
  const virtualize = items.length > threshold
  if (!virtualize && !stableChunks) {
    if (listElement === 'ul') {
      return <ul className={className}>{renderChunk(items, 0)}</ul>
    }
    return (
      <div role={role} className={className}>
        {renderChunk(items, 0)}
      </div>
    )
  }

  const chunks = chunkItems(items, chunkSize)
  const body = chunks.map((chunk, chunkIdx) => {
    const pinned = isItemPinned
      ? chunk.items.some((item, offset) => isItemPinned(item, chunk.start + offset))
      : false
    const nearTop = chunkIdx < 2
    const nearBottom = chunkIdx >= chunks.length - 2
    const initiallyNear =
      !virtualize ||
      initialAnchor === 'all' ||
      (initialAnchor === 'both'
        ? nearTop || nearBottom
        : initialAnchor === 'bottom'
          ? nearBottom
          : nearTop)
    const blockId = `${scopeKey}:c${chunkIdx}`
    if (listElement === 'ul') {
      return (
        <LazyBlock
          key={blockId}
          id={blockId}
          as="li"
          virtualize={virtualize}
          pinned={pinned}
          initiallyNear={initiallyNear}
          estimate={Math.max(itemEstimatePx, chunk.items.length * itemEstimatePx)}
          anchorable={anchorable}
        >
          <ul className={chunkClassName ?? className}>{renderChunk(chunk.items, chunk.start)}</ul>
        </LazyBlock>
      )
    }
    return (
      <LazyBlock
        key={blockId}
        id={blockId}
        virtualize={virtualize}
        pinned={pinned}
        initiallyNear={initiallyNear}
        estimate={Math.max(itemEstimatePx, chunk.items.length * itemEstimatePx)}
        anchorable={anchorable}
        className={chunkClassName}
      >
        {renderChunk(chunk.items, chunk.start)}
      </LazyBlock>
    )
  })

  if (listElement === 'ul') {
    return (
      <ul data-virtual-list={scopeKey} className={className}>
        {body}
      </ul>
    )
  }
  return (
    <div role={role} data-virtual-list={scopeKey} className={className}>
      {body}
    </div>
  )
}

/**
 * Let go of whole turns far above the reader so the store keeps about `WINDOW[level]` items. The reader's place is
 * kept: nothing at or below the first turn within one viewport height above the viewport is touched, and the views
 * hold their scroll position when content above them goes (the renderer's keepPlace, the browser's scroll anchoring).
 */
export function trimWindow(store: TimelineStore, root: Element | null) {
  const s = store.get()
  const level = threadMemory.level
  const limit = WINDOW[level]
  if (s.messages.length <= limit || s.loadingOlder) return
  const box = root ? root.getBoundingClientRect() : { top: 0, height: window.innerHeight }
  const scope = root ?? document
  let protectedSeq: number | undefined
  for (const el of scope.querySelectorAll<HTMLElement>('[data-turn-seq]')) {
    if (el.getBoundingClientRect().bottom > box.top - box.height) {
      protectedSeq = Number(el.dataset.turnSeq)
      break
    }
  }
  store.trimHead(limit, protectedSeq, TIMELINE_MIN_TURNS[level], TIMELINE_HARD_CAP[level])
}

function atEnd(root: Element | null) {
  const el = root ?? document.scrollingElement ?? document.documentElement
  if (el instanceof HTMLElement && el.dataset.stickToEnd === 'false') return false
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 8
}

/**
 * Keep the window while the thread is shown: about once a second, but only while the reader is at the end. Someone
 * reading back through history keeps every page they loaded (each would otherwise be let go again as they scroll up to
 * it); only their DOM is bounded then (LazyTurn). Memory pressure trims at once, wherever the reader is.
 */
export function useWindowTrimmer(store: TimelineStore, getRoot: () => Element | null) {
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null

    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }

    const syncTimer = () => {
      const hidden = typeof document !== 'undefined' && document.hidden
      const needsTrim = store.get().messages.length > WINDOW[threadMemory.level]
      if (!needsTrim || hidden) {
        stopTimer()
        return
      }
      if (timer === null) {
        timer = setInterval(() => {
          const root = getRoot()
          if (atEnd(root)) trimWindow(store, root)
          if (store.get().messages.length <= WINDOW[threadMemory.level]) {
            stopTimer()
          }
        }, 1000)
      }
    }

    const onLevel = () => {
      trimWindow(store, getRoot())
      syncTimer()
    }
    const onVisibility = () => syncTimer()

    const unsubscribe = store.subscribe(syncTimer)
    threadMemory.listeners.add(onLevel)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    syncTimer()

    return () => {
      stopTimer()
      unsubscribe()
      threadMemory.listeners.delete(onLevel)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [store, getRoot])
}

/** The host's `memoryPressure`: tighter from now on, and let go of what is off screen now. */
export function memoryPressure(level: 'warning' | 'critical') {
  const next = level === 'critical' || threadMemory.level === 'critical' ? 'critical' : 'warning'
  clearDiffMemo()
  if (next === 'critical') {
    threadMemory.imageDims.clear()
  }
  threadMemory.setLevel(next)
}
