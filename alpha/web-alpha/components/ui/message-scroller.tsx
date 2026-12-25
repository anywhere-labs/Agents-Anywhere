"use client"

import * as React from "react"
import { ArrowDownIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { GLASS_PILL_SURFACE } from "@/components/ui/glass-pill"
import { cn } from "@/lib/utils"

const AT_END_UI_THRESHOLD_PX = 48
const STICK_REENGAGE_PX = 8
const SCROLLABLE_THRESHOLD_PX = 24
const SMOOTH_IDLE_FALLBACK_MS = 260
const SMOOTH_SAFETY_TIMEOUT_MS = 1800

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

/**
 * Detects when the browser automatically clamped `scrollTop` downward to the new `maxScroll`
 * because `scrollHeight` shrank (e.g. a StepGroup collapsed or a prompt folded).
 */
export function isScrollerShrinkClamp(params: {
  prevScrollHeight: number
  currentScrollHeight: number
  prevScrollTop: number
  currentScrollTop: number
  clientHeight: number
}): boolean {
  if (!(params.prevScrollHeight > 0)) return false
  if (params.currentScrollHeight >= params.prevScrollHeight - 1) return false
  if (params.currentScrollTop >= params.prevScrollTop - 0.5) return false
  const maxScroll = Math.max(0, params.currentScrollHeight - params.clientHeight)
  return Math.abs(params.currentScrollTop - maxScroll) <= 2
}

export interface MessageScrollerHandle {
  scrollToEnd: (smooth?: boolean) => void
  scrollToStart: (smooth?: boolean) => void
  captureAnchor: () => void
  beginPrepend: () => void
  endPrepend: () => void
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
}

interface ScrollerState {
  atEnd: boolean
  scrollable: boolean
}

interface ScrollerActions {
  scrollToEnd: (smooth?: boolean) => void
  scrollToStart: (smooth?: boolean) => void
  onContentMutated: () => void
  registerViewport: (node: HTMLDivElement | null) => void
  onViewportScroll: (el: HTMLDivElement) => void
  onUserScrollUpIntent: () => void
}

const MessageScrollerStateContext = React.createContext<ScrollerState | null>(null)
const MessageScrollerActionsContext = React.createContext<ScrollerActions | null>(null)

export function useMessageScroller() {
  const state = React.useContext(MessageScrollerStateContext)
  const actions = React.useContext(MessageScrollerActionsContext)
  if (!state || !actions) throw new Error("useMessageScroller must be used inside MessageScroller")
  return {
    atEnd: state.atEnd,
    scrollToEnd: actions.scrollToEnd,
    scrollToStart: actions.scrollToStart,
  }
}

export function useMessageScrollerScrollable() {
  return React.useContext(MessageScrollerStateContext)?.scrollable ?? false
}

export function useMessageScrollerVisibility() {
  const state = React.useContext(MessageScrollerStateContext)
  return { atEnd: state?.atEnd ?? true }
}

function MessageScrollerProvider({
  children,
  actionsRef,
}: {
  children: React.ReactNode
  actionsRef?: React.MutableRefObject<MessageScrollerHandle | null>
}) {
  const viewportRef = React.useRef<HTMLDivElement | null>(null)
  const viewportRoRef = React.useRef<ResizeObserver | null>(null)
  const stickToEndRef = React.useRef(true)
  const lastScrollTopRef = React.useRef(0)
  const lastScrollHeightRef = React.useRef(0)
  const smoothScrollTokenRef = React.useRef(0)
  const smoothScrollingToEndRef = React.useRef(false)
  const smoothTargetHeightRef = React.useRef(0)
  const smoothCleanupRef = React.useRef<(() => void) | null>(null)
  const postSnapRafRef = React.useRef<number | null>(null)
  const programmaticWindowRef = React.useRef<{ min: number; max: number; latest: number; at: number } | null>(null)
  const anchorRafRef = React.useRef<number | null>(null)
  const prependPendingRef = React.useRef(false)
  const [atEnd, setAtEnd] = React.useState(true)
  const [scrollable, setScrollable] = React.useState(false)
  // The first item (and optional leaf virtual block within a long turn) in view along with their
  // scroll-invariant content offsets (`scrollTop + (node.top - viewport.top)`). Storing both lets
  // `settle()` fall back cleanly to the turn wrapper if an inner virtual block dehydrated.
  const anchorRef = React.useRef<{
    key?: string
    turnContentTop: number
    blockId?: string
    blockContentTop?: number
    node: HTMLElement
  } | null>(null)

  const syncStickAttr = React.useCallback((stick: boolean) => {
    const el = viewportRef.current
    if (el) el.dataset.stickToEnd = stick ? "true" : "false"
  }, [])

  const setStickToEnd = React.useCallback(
    (stick: boolean) => {
      stickToEndRef.current = stick
      syncStickAttr(stick)
    },
    [syncStickAttr]
  )

  const cancelSmoothTracking = React.useCallback(() => {
    smoothScrollTokenRef.current += 1
    smoothScrollingToEndRef.current = false
    smoothTargetHeightRef.current = 0
    smoothCleanupRef.current?.()
    smoothCleanupRef.current = null
    if (postSnapRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(postSnapRafRef.current)
    }
    postSnapRafRef.current = null
  }, [])

  const cancelAnchorCapture = React.useCallback(() => {
    if (anchorRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(anchorRafRef.current)
    }
    anchorRafRef.current = null
  }, [])

  React.useEffect(() => {
    return () => {
      viewportRoRef.current?.disconnect()
      viewportRoRef.current = null
      cancelAnchorCapture()
      cancelSmoothTracking()
    }
  }, [cancelAnchorCapture, cancelSmoothTracking])

  const writeScrollTop = React.useCallback((el: HTMLDivElement, nextTop: number) => {
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    const target = Math.max(0, Math.min(nextTop, maxScroll))
    el.scrollTop = target
    const actual = el.scrollTop
    const now = typeof performance !== "undefined" ? performance.now() : Date.now()
    const prev = programmaticWindowRef.current
    programmaticWindowRef.current =
      prev && now - prev.at <= 140
        ? {
            min: Math.min(prev.min, actual),
            max: Math.max(prev.max, actual),
            latest: actual,
            at: now,
          }
        : { min: actual, max: actual, latest: actual, at: now }
    lastScrollTopRef.current = actual
    lastScrollHeightRef.current = el.scrollHeight
  }, [])

  /**
   * Locate the first visible item in O(log N) layout reads via binary search (items are strictly ordered vertically
   * inside the flex-col scroller content).
   */
  const captureAnchor = React.useCallback(() => {
    const el = viewportRef.current
    if (!el || stickToEndRef.current) {
      anchorRef.current = null
      return
    }
    const items = el.querySelectorAll<HTMLElement>('[data-slot="message-scroller-item"]')
    if (items.length === 0) {
      anchorRef.current = null
      return
    }
    const top = el.getBoundingClientRect().top
    const scrollTop = el.scrollTop
    let lo = 0
    let hi = items.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (items[mid]!.getBoundingClientRect().bottom <= top + 1) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    const node = items[lo]
    if (!node) {
      anchorRef.current = null
      return
    }
    const turnContentTop = scrollTop + (node.getBoundingClientRect().top - top)
    // Refine within long single-turn streams (e.g. virtualized step chunks / segments) using O(log K) binary search.
    const blocks = node.querySelectorAll<HTMLElement>("[data-virtual-anchor]")
    if (blocks.length > 0) {
      let blo = 0
      let bhi = blocks.length
      while (blo < bhi) {
        const bmid = (blo + bhi) >>> 1
        if (blocks[bmid]!.getBoundingClientRect().bottom <= top + 1) {
          blo = bmid + 1
        } else {
          bhi = bmid
        }
      }
      const block = blocks[blo]
      if (block && block.dataset.virtualAnchor) {
        anchorRef.current = {
          key: node.dataset.turnId,
          turnContentTop,
          blockId: block.dataset.virtualAnchor,
          blockContentTop: scrollTop + (block.getBoundingClientRect().top - top),
          node: block,
        }
        return
      }
    }
    anchorRef.current = {
      key: node.dataset.turnId,
      turnContentTop,
      node,
    }
  }, [])

  const scheduleAnchorCapture = React.useCallback(() => {
    if (stickToEndRef.current) {
      cancelAnchorCapture()
      anchorRef.current = null
      return
    }
    if (typeof requestAnimationFrame !== "function") {
      captureAnchor()
      return
    }
    if (anchorRafRef.current !== null) return
    anchorRafRef.current = requestAnimationFrame(() => {
      anchorRafRef.current = null
      captureAnchor()
    })
  }, [cancelAnchorCapture, captureAnchor])

  /**
   * Immediately release stick-to-end when the user initiates an upward scroll (wheel up, touch drag down,
   * PageUp/ArrowUp/Home), even if they have only moved a few pixels away from the bottom.
   */
  const onUserScrollUpIntent = React.useCallback(() => {
    const el = viewportRef.current
    if (!el || el.scrollTop <= 0) return
    programmaticWindowRef.current = null
    prependPendingRef.current = false
    if (smoothScrollingToEndRef.current) {
      cancelSmoothTracking()
    }
    if (stickToEndRef.current) {
      setStickToEnd(false)
      captureAnchor()
    }
  }, [cancelSmoothTracking, captureAnchor, setStickToEnd])

  /**
   * After the content changed size: stay at the end, or hold the reader's place. Native CSS scroll anchoring is
   * disabled on the viewport (`[overflow-anchor:none]`) so `settle` is the sole authority and `contentTop` deltas
   * reflect only true layout shifts above the anchor (never the user's own upward scroll).
   */
  const settle = React.useCallback(() => {
    const el = viewportRef.current
    if (!el) return
    const isScrollable = el.scrollHeight - el.clientHeight > SCROLLABLE_THRESHOLD_PX
    setScrollable(isScrollable)
    const distanceFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
    const shrinkClamped = isScrollerShrinkClamp({
      prevScrollHeight: lastScrollHeightRef.current,
      currentScrollHeight: el.scrollHeight,
      prevScrollTop: lastScrollTopRef.current,
      currentScrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
    })
    // If the viewport already scrolled upward before `onViewportScroll` fired (e.g. compositor scroll or
    // scrollbar drag), respect the user's upward movement instead of snapping them back to the bottom —
    // unless the decrease was only the browser auto-clamping `scrollTop` because content shrank.
    if (
      !shrinkClamped &&
      stickToEndRef.current &&
      !smoothScrollingToEndRef.current &&
      distanceFromBottom > 2 &&
      el.scrollTop < lastScrollTopRef.current - 1
    ) {
      setStickToEnd(false)
      lastScrollTopRef.current = el.scrollTop
    }
    if (stickToEndRef.current) {
      if (smoothScrollingToEndRef.current) {
        if (el.scrollHeight > smoothTargetHeightRef.current + 1) {
          smoothTargetHeightRef.current = el.scrollHeight
          el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
        }
        lastScrollHeightRef.current = el.scrollHeight
        return
      }
      if (distanceFromBottom > 0.5) {
        writeScrollTop(el, el.scrollHeight)
      } else {
        lastScrollTopRef.current = el.scrollTop
        lastScrollHeightRef.current = el.scrollHeight
      }
      setAtEnd(true)
      anchorRef.current = null
      return
    }
    const a = anchorRef.current
    const blockNode =
      a && a.blockId ? el.querySelector<HTMLElement>(`[data-virtual-anchor="${CSS.escape(a.blockId)}"]`) : null
    const turnNode = a
      ? a.key
        ? el.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(a.key)}"]`)
        : a.node.isConnected
          ? a.node
          : null
      : null
    const useBlock = Boolean(a && blockNode && a.blockContentTop !== undefined)
    const activeNode = useBlock ? blockNode : turnNode
    const savedContentTop = useBlock ? a!.blockContentTop! : a?.turnContentTop
    let didPrependAdjust = false
    if (a && activeNode && savedContentTop !== undefined) {
      const currentContentTop = el.scrollTop + (activeNode.getBoundingClientRect().top - el.getBoundingClientRect().top)
      const delta = currentContentTop - savedContentTop
      const baseScrollTop = shrinkClamped ? lastScrollTopRef.current : el.scrollTop
      if (Math.abs(delta) > 0.5) {
        writeScrollTop(el, baseScrollTop + delta)
        if (prependPendingRef.current && delta > 0.5) {
          didPrependAdjust = true
        }
      } else {
        lastScrollTopRef.current = el.scrollTop
        lastScrollHeightRef.current = el.scrollHeight
      }
    } else {
      lastScrollHeightRef.current = el.scrollHeight
    }
    setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight <= AT_END_UI_THRESHOLD_PX)
    if (didPrependAdjust && a && turnNode && turnNode.isConnected) {
      // Keep the anchor pinned to the pre-prepend seam node (refreshed in-place) so any delayed
      // layout settlement inside newly prepended turns above the seam compensates 1:1.
      const vpTop = el.getBoundingClientRect().top
      const refreshedTurnTop = el.scrollTop + (turnNode.getBoundingClientRect().top - vpTop)
      if (a.blockId && blockNode && blockNode.isConnected) {
        anchorRef.current = {
          key: a.key,
          turnContentTop: refreshedTurnTop,
          blockId: a.blockId,
          blockContentTop: el.scrollTop + (blockNode.getBoundingClientRect().top - vpTop),
          node: blockNode,
        }
      } else {
        anchorRef.current = {
          key: a.key,
          turnContentTop: refreshedTurnTop,
          node: turnNode,
        }
      }
      prependPendingRef.current = false
    } else {
      captureAnchor()
    }
  }, [captureAnchor, setStickToEnd, writeScrollTop])

  const registerViewport = React.useCallback(
    (node: HTMLDivElement | null) => {
      const prev = viewportRef.current
      viewportRef.current = node
      if (node !== prev) {
        viewportRoRef.current?.disconnect()
        viewportRoRef.current = null
        cancelAnchorCapture()
        cancelSmoothTracking()
        programmaticWindowRef.current = null
        prependPendingRef.current = false
        anchorRef.current = null
        lastScrollTopRef.current = node?.scrollTop ?? 0
        lastScrollHeightRef.current = node?.scrollHeight ?? 0
        stickToEndRef.current = true
        setAtEnd(true)
        setScrollable(false)
        if (node) {
          node.dataset.stickToEnd = "true"
          if (typeof ResizeObserver !== "undefined") {
            const ro = new ResizeObserver(() => {
              settle()
            })
            ro.observe(node)
            viewportRoRef.current = ro
          }
        }
      }
    },
    [cancelAnchorCapture, cancelSmoothTracking, settle]
  )

  const onViewportScroll = React.useCallback(
    (el: HTMLDivElement) => {
      const curTop = el.scrollTop
      const prevTop = lastScrollTopRef.current
      const distanceFromBottom = Math.max(0, el.scrollHeight - curTop - el.clientHeight)
      const nearEndUi = distanceFromBottom <= AT_END_UI_THRESHOLD_PX
      const isScrollable = el.scrollHeight - el.clientHeight > SCROLLABLE_THRESHOLD_PX

      if (
        !smoothScrollingToEndRef.current &&
        isScrollerShrinkClamp({
          prevScrollHeight: lastScrollHeightRef.current,
          currentScrollHeight: el.scrollHeight,
          prevScrollTop: prevTop,
          currentScrollTop: curTop,
          clientHeight: el.clientHeight,
        })
      ) {
        programmaticWindowRef.current = null
        if (stickToEndRef.current) {
          lastScrollTopRef.current = curTop
          lastScrollHeightRef.current = el.scrollHeight
          setAtEnd(true)
          setScrollable(isScrollable)
          return
        }
        settle()
        return
      }

      const now = typeof performance !== "undefined" ? performance.now() : Date.now()
      const prog = programmaticWindowRef.current
      const isProgrammatic =
        prog !== null &&
        now - prog.at <= 140 &&
        curTop >= prog.min - 1.5 &&
        curTop <= prog.max + 1.5
      if (prog && (Math.abs(curTop - prog.latest) <= 1.5 || now - prog.at > 140 || !isProgrammatic)) {
        programmaticWindowRef.current = null
      }

      lastScrollTopRef.current = curTop
      lastScrollHeightRef.current = el.scrollHeight
      setAtEnd(nearEndUi)
      setScrollable(isScrollable)

      if (!isProgrammatic) {
        prependPendingRef.current = false
        const scrolledUp = curTop < prevTop - 0.5
        const scrolledDown = curTop > prevTop + 0.5
        if (scrolledUp && distanceFromBottom > 1) {
          if (smoothScrollingToEndRef.current) {
            cancelSmoothTracking()
          }
          if (stickToEndRef.current) {
            setStickToEnd(false)
          }
        } else if (!isScrollable && distanceFromBottom <= 1) {
          setStickToEnd(true)
        } else if (scrolledDown && distanceFromBottom <= STICK_REENGAGE_PX) {
          setStickToEnd(true)
        }
      }

      if (stickToEndRef.current) {
        cancelAnchorCapture()
        anchorRef.current = null
      } else if (!anchorRef.current) {
        // Synchronously establish the first anchor the instant bottom-stick releases so a same-frame
        // layout change or virtual hydration never hits a 1-rAF null-anchor gap.
        cancelAnchorCapture()
        captureAnchor()
      } else {
        scheduleAnchorCapture()
      }
    },
    [cancelAnchorCapture, cancelSmoothTracking, captureAnchor, scheduleAnchorCapture, setStickToEnd, settle]
  )

  const scrollToEnd = React.useCallback(
    (smooth = true) => {
      const el = viewportRef.current
      if (!el) return
      cancelAnchorCapture()
      cancelSmoothTracking()
      prependPendingRef.current = false
      setStickToEnd(true)
      setAtEnd(true)
      anchorRef.current = null

      const initialDist = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
      const useSmooth = smooth && !prefersReducedMotion() && initialDist > 2
      if (!useSmooth) {
        writeScrollTop(el, el.scrollHeight)
        return
      }

      const token = ++smoothScrollTokenRef.current
      smoothScrollingToEndRef.current = true
      smoothTargetHeightRef.current = el.scrollHeight
      const finish = () => {
        if (smoothScrollTokenRef.current !== token) return
        smoothScrollingToEndRef.current = false
        smoothTargetHeightRef.current = 0
        smoothCleanupRef.current?.()
        smoothCleanupRef.current = null
        if (stickToEndRef.current && viewportRef.current === el) {
          if (Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) > 0.5) {
            writeScrollTop(el, el.scrollHeight)
          } else {
            lastScrollTopRef.current = el.scrollTop
            lastScrollHeightRef.current = el.scrollHeight
          }
          if (typeof requestAnimationFrame === "function") {
            if (postSnapRafRef.current !== null && typeof cancelAnimationFrame === "function") {
              cancelAnimationFrame(postSnapRafRef.current)
            }
            postSnapRafRef.current = requestAnimationFrame(() => {
              postSnapRafRef.current = null
              if (!stickToEndRef.current || smoothScrollingToEndRef.current || viewportRef.current !== el) return
              if (Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) > 0.5) {
                writeScrollTop(el, el.scrollHeight)
              }
            })
          }
        }
      }

      const result = el.scrollTo({ top: el.scrollHeight, behavior: "smooth" }) as unknown
      if (result instanceof Promise) {
        void result.then(finish)
        return
      }

      let idleTimer: ReturnType<typeof setTimeout> | null = null
      let safetyTimer: ReturnType<typeof setTimeout> | null = null
      const clearTimers = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
        if (safetyTimer !== null) {
          clearTimeout(safetyTimer)
          safetyTimer = null
        }
      }
      const onScrollIdle = () => {
        if (smoothScrollTokenRef.current !== token) return
        if (idleTimer !== null) clearTimeout(idleTimer)
        idleTimer = setTimeout(finish, SMOOTH_IDLE_FALLBACK_MS)
      }
      const cleanup = () => {
        clearTimers()
        el.removeEventListener("scrollend", finish)
        el.removeEventListener("scroll", onScrollIdle)
      }
      smoothCleanupRef.current = cleanup
      el.addEventListener("scrollend", finish, { once: true })
      el.addEventListener("scroll", onScrollIdle, { passive: true })
      idleTimer = setTimeout(finish, SMOOTH_IDLE_FALLBACK_MS)
      safetyTimer = setTimeout(finish, SMOOTH_SAFETY_TIMEOUT_MS)
    },
    [cancelAnchorCapture, cancelSmoothTracking, setStickToEnd, writeScrollTop]
  )

  const scrollToStart = React.useCallback(
    (smooth = true) => {
      const el = viewportRef.current
      if (!el) return
      cancelSmoothTracking()
      prependPendingRef.current = false
      setStickToEnd(false)
      el.scrollTo({ top: 0, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" })
    },
    [cancelSmoothTracking, setStickToEnd]
  )

  const beginPrepend = React.useCallback(() => {
    if (!stickToEndRef.current) {
      captureAnchor()
      prependPendingRef.current = true
    }
  }, [captureAnchor])

  const endPrepend = React.useCallback(() => {
    prependPendingRef.current = false
  }, [])

  React.useEffect(() => {
    if (!actionsRef) return
    actionsRef.current = {
      scrollToEnd,
      scrollToStart,
      captureAnchor,
      beginPrepend,
      endPrepend,
    }
    return () => {
      actionsRef.current = null
    }
  }, [actionsRef, beginPrepend, captureAnchor, endPrepend, scrollToEnd, scrollToStart])

  const state = React.useMemo<ScrollerState>(
    () => ({ atEnd, scrollable }),
    [atEnd, scrollable]
  )

  const actions = React.useMemo<ScrollerActions>(
    () => ({
      scrollToEnd,
      scrollToStart,
      onContentMutated: settle,
      registerViewport,
      onViewportScroll,
      onUserScrollUpIntent,
    }),
    [scrollToEnd, scrollToStart, settle, registerViewport, onViewportScroll, onUserScrollUpIntent]
  )

  return (
    <MessageScrollerActionsContext.Provider value={actions}>
      <MessageScrollerStateContext.Provider value={state}>
        {children}
      </MessageScrollerStateContext.Provider>
    </MessageScrollerActionsContext.Provider>
  )
}

function MessageScroller({
  className,
  children,
  isolated = false,
  ...props
}: React.ComponentProps<"div"> & {
  /** Force an independent scroller provider even if rendered inside an ancestor MessageScroller (e.g. side panels). */
  isolated?: boolean
}) {
  const existing = React.useContext(MessageScrollerActionsContext)
  const inner = (
    <div
      data-slot="message-scroller"
      className={cn(
        "group/message-scroller relative flex size-full min-h-0 flex-col overflow-hidden",
        className
      )}
      {...props}
    >
      {children}
    </div>
  )
  return existing && !isolated ? inner : <MessageScrollerProvider>{inner}</MessageScrollerProvider>
}

function MessageScrollerViewport({
  className,
  onScroll,
  onWheel,
  onTouchStart,
  onTouchMove,
  onKeyDown,
  ref,
  ...props
}: React.ComponentProps<"div">) {
  const actions = React.useContext(MessageScrollerActionsContext)
  const touchStartXRef = React.useRef<number | null>(null)
  const touchStartYRef = React.useRef<number | null>(null)

  const setRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      actions?.registerViewport(node)
      if (typeof ref === "function") ref(node)
      else if (ref && "current" in ref) {
        ;(ref as React.MutableRefObject<HTMLDivElement | null>).current = node
      }
    },
    [actions, ref]
  )

  const handleScroll = React.useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      actions?.onViewportScroll(e.currentTarget)
      onScroll?.(e)
    },
    [actions, onScroll]
  )

  const handleWheel = React.useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0) {
        actions?.onUserScrollUpIntent()
      }
      onWheel?.(e)
    },
    [actions, onWheel]
  )

  const handleTouchStart = React.useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      touchStartXRef.current = e.touches.length === 1 ? e.touches[0]!.clientX : null
      touchStartYRef.current = e.touches.length === 1 ? e.touches[0]!.clientY : null
      onTouchStart?.(e)
    },
    [onTouchStart]
  )

  const handleTouchMove = React.useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (touchStartYRef.current !== null && e.touches.length === 1) {
        const dy = e.touches[0]!.clientY - touchStartYRef.current
        const dx = touchStartXRef.current !== null ? e.touches[0]!.clientX - touchStartXRef.current : 0
        // Ignore horizontal swipes (e.g. wide code blocks/tables) so they never disengage bottom-stick.
        if (dy > 2 && Math.abs(dy) >= Math.abs(dx)) {
          actions?.onUserScrollUpIntent()
        }
      }
      onTouchMove?.(e)
    },
    [actions, onTouchMove]
  )

  const handleKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        !isEditableElement(e.target) &&
        (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home" || (e.key === " " && e.shiftKey))
      ) {
        actions?.onUserScrollUpIntent()
      }
      onKeyDown?.(e)
    },
    [actions, onKeyDown]
  )

  return (
    <div
      ref={setRef}
      data-slot="message-scroller-viewport"
      onScroll={handleScroll}
      onWheel={handleWheel}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onKeyDown={handleKeyDown}
      className={cn(
        "size-full min-h-0 min-w-0 overflow-y-auto overscroll-contain [overflow-anchor:none] [scrollbar-gutter:stable_both-edges]",
        className
      )}
      {...props}
    />
  )
}

function MessageScrollerContent({
  className,
  children,
  ...props
}: React.ComponentProps<"div">) {
  const actions = React.useContext(MessageScrollerActionsContext)
  const contentRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    const el = contentRef.current
    if (!el || !actions || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => {
      actions.onContentMutated()
    })
    // Observe border-box so dynamic `--composer-h` padding-bottom growth triggers `settle()` immediately.
    try {
      ro.observe(el, { box: "border-box" })
    } catch {
      ro.observe(el)
    }
    actions.onContentMutated()
    return () => ro.disconnect()
  }, [actions])

  return (
    <div
      ref={contentRef}
      data-slot="message-scroller-content"
      className={cn("flex h-max min-h-full flex-col gap-6", className)}
      {...props}
    >
      {children}
    </div>
  )
}

function MessageScrollerItem({
  className,
  scrollAnchor = false,
  ...props
}: React.ComponentProps<"div"> & { scrollAnchor?: boolean }) {
  return (
    <div
      data-slot="message-scroller-item"
      data-scroll-anchor={scrollAnchor ? "true" : undefined}
      className={cn("min-w-0 shrink-0", className)}
      {...props}
    />
  )
}

function MessageScrollerButton({
  direction = "end",
  inline = false,
  className,
  children,
  variant = "secondary",
  size = "icon-sm",
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "children"> & {
  direction?: "start" | "end"
  /** Render as a compact inline pill inside a shared floating action bar instead of self-positioning. */
  inline?: boolean
  children?: React.ReactNode
}) {
  const state = React.useContext(MessageScrollerStateContext)
  const actions = React.useContext(MessageScrollerActionsContext)
  const { t } = useI18n()
  const active = direction === "end" ? Boolean(state && state.scrollable && !state.atEnd) : false

  if (inline && !active) return null

  return (
    <Button
      type="button"
      data-slot="message-scroller-button"
      data-direction={direction}
      data-active={active ? "true" : "false"}
      inert={!active || undefined}
      tabIndex={active ? 0 : -1}
      aria-hidden={!active || undefined}
      variant={variant}
      size={size}
      className={cn(
        inline
          ? "aa-composer-action-in pointer-events-auto relative shrink-0 rounded-full transition-[background-color,border-color,transform] duration-150 hover:bg-popover/92 active:scale-[0.96] dark:hover:bg-popover/85 motion-reduce:transition-none"
          : "absolute left-1/2 z-20 -translate-x-1/2 rounded-full transition-all duration-200 hover:bg-popover/92 dark:hover:bg-popover/85 motion-reduce:transition-none",
        GLASS_PILL_SURFACE,
        !inline && (direction === "end" ? "bottom-4" : "top-4 [&_svg]:rotate-180"),
        !inline &&
          (active
            ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
            : "pointer-events-none translate-y-2 scale-95 opacity-0"),
        className
      )}
      onClick={(e) => {
        if (direction === "end") actions?.scrollToEnd(true)
        else actions?.scrollToStart(true)
        onClick?.(e)
      }}
      {...props}
    >
      {children ?? (
        <>
          <ArrowDownIcon className="size-4" />
          <span className="sr-only">
            {direction === "end" ? t("ui.scrollToEnd") : t("ui.scrollToStart")}
          </span>
        </>
      )}
    </Button>
  )
}

export {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
}
