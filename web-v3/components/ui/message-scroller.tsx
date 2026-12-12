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

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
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

function MessageScrollerProvider({ children }: { children: React.ReactNode }) {
  const viewportRef = React.useRef<HTMLDivElement | null>(null)
  const stickToEndRef = React.useRef(true)
  const lastScrollTopRef = React.useRef(0)
  const smoothScrollTokenRef = React.useRef(0)
  const smoothScrollingToEndRef = React.useRef(false)
  const smoothCleanupRef = React.useRef<(() => void) | null>(null)
  const programmaticTargetRef = React.useRef<number | null>(null)
  const anchorRafRef = React.useRef<number | null>(null)
  const [atEnd, setAtEnd] = React.useState(true)
  const [scrollable, setScrollable] = React.useState(false)
  // The first item (or virtual block within a long turn) in view and its scroll-invariant content offset
  // (`scrollTop + (node.top - viewport.top)`). Storing the content offset ensures user scrolls between
  // anchor capture and a ResizeObserver callback never produce a false snap-back delta.
  const anchorRef = React.useRef<{ key?: string; blockId?: string; node: HTMLElement; contentTop: number } | null>(
    null
  )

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
    smoothCleanupRef.current?.()
    smoothCleanupRef.current = null
  }, [])

  const cancelAnchorCapture = React.useCallback(() => {
    if (anchorRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(anchorRafRef.current)
    }
    anchorRafRef.current = null
  }, [])

  React.useEffect(() => {
    return () => {
      cancelAnchorCapture()
      cancelSmoothTracking()
    }
  }, [cancelAnchorCapture, cancelSmoothTracking])

  const writeScrollTop = React.useCallback((el: HTMLDivElement, nextTop: number) => {
    el.scrollTop = nextTop
    const actual = el.scrollTop
    lastScrollTopRef.current = actual
    programmaticTargetRef.current = actual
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
          blockId: block.dataset.virtualAnchor,
          node: block,
          contentTop: scrollTop + (block.getBoundingClientRect().top - top),
        }
        return
      }
    }
    anchorRef.current = {
      key: node.dataset.turnId,
      node,
      contentTop: scrollTop + (node.getBoundingClientRect().top - top),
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
    programmaticTargetRef.current = null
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
    // If the viewport already scrolled upward before `onViewportScroll` fired (e.g. compositor scroll or
    // scrollbar drag), respect the user's upward movement instead of snapping them back to the bottom.
    if (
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
        return
      }
      if (distanceFromBottom > 0.5) {
        writeScrollTop(el, el.scrollHeight)
      } else {
        lastScrollTopRef.current = el.scrollTop
      }
      setAtEnd(true)
      anchorRef.current = null
      return
    }
    const a = anchorRef.current
    const node = a
      ? a.blockId
        ? el.querySelector<HTMLElement>(`[data-virtual-anchor="${CSS.escape(a.blockId)}"]`)
        : a.key
          ? el.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(a.key)}"]`)
          : a.node.isConnected
            ? a.node
            : null
      : null
    if (a && node) {
      const currentContentTop = el.scrollTop + (node.getBoundingClientRect().top - el.getBoundingClientRect().top)
      const delta = currentContentTop - a.contentTop
      if (Math.abs(delta) > 0.5) {
        writeScrollTop(el, el.scrollTop + delta)
      }
    }
    setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight <= AT_END_UI_THRESHOLD_PX)
    captureAnchor()
  }, [captureAnchor, setStickToEnd, writeScrollTop])

  const registerViewport = React.useCallback(
    (node: HTMLDivElement | null) => {
      const prev = viewportRef.current
      viewportRef.current = node
      if (node !== prev) {
        cancelAnchorCapture()
        cancelSmoothTracking()
        programmaticTargetRef.current = null
        anchorRef.current = null
        lastScrollTopRef.current = node?.scrollTop ?? 0
        stickToEndRef.current = true
        if (node) {
          node.dataset.stickToEnd = "true"
        }
      }
    },
    [cancelAnchorCapture, cancelSmoothTracking]
  )

  const onViewportScroll = React.useCallback(
    (el: HTMLDivElement) => {
      const curTop = el.scrollTop
      const prevTop = lastScrollTopRef.current
      const distanceFromBottom = Math.max(0, el.scrollHeight - curTop - el.clientHeight)
      const nearEndUi = distanceFromBottom <= AT_END_UI_THRESHOLD_PX
      const isScrollable = el.scrollHeight - el.clientHeight > SCROLLABLE_THRESHOLD_PX

      const programmaticTarget = programmaticTargetRef.current
      programmaticTargetRef.current = null
      const isProgrammatic =
        programmaticTarget !== null && Math.abs(curTop - programmaticTarget) <= 1.5

      lastScrollTopRef.current = curTop
      setAtEnd(nearEndUi)
      setScrollable(isScrollable)

      if (!isProgrammatic) {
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
      } else {
        scheduleAnchorCapture()
      }
    },
    [cancelAnchorCapture, cancelSmoothTracking, scheduleAnchorCapture, setStickToEnd]
  )

  const scrollToEnd = React.useCallback(
    (smooth = true) => {
      const el = viewportRef.current
      if (!el) return
      cancelAnchorCapture()
      cancelSmoothTracking()
      setStickToEnd(true)
      setAtEnd(true)
      anchorRef.current = null

      const useSmooth = smooth && !prefersReducedMotion()
      if (!useSmooth) {
        writeScrollTop(el, el.scrollHeight)
        return
      }

      const token = ++smoothScrollTokenRef.current
      smoothScrollingToEndRef.current = true
      const finish = () => {
        if (smoothScrollTokenRef.current !== token) return
        smoothScrollingToEndRef.current = false
        smoothCleanupRef.current?.()
        smoothCleanupRef.current = null
        if (stickToEndRef.current && viewportRef.current === el) {
          writeScrollTop(el, el.scrollHeight)
        }
      }

      const result = el.scrollTo({ top: el.scrollHeight, behavior: "smooth" }) as unknown
      if (result instanceof Promise) {
        void result.then(finish)
        return
      }

      let idleTimer: ReturnType<typeof setTimeout> | null = null
      const clearIdle = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
      }
      const onScrollIdle = () => {
        clearIdle()
        idleTimer = setTimeout(finish, 120)
      }
      const cleanup = () => {
        clearIdle()
        el.removeEventListener("scrollend", finish)
        el.removeEventListener("scroll", onScrollIdle)
      }
      smoothCleanupRef.current = cleanup
      el.addEventListener("scrollend", finish, { once: true })
      el.addEventListener("scroll", onScrollIdle, { passive: true })
      idleTimer = setTimeout(finish, 120)
    },
    [cancelAnchorCapture, cancelSmoothTracking, setStickToEnd, writeScrollTop]
  )

  const scrollToStart = React.useCallback(
    (smooth = true) => {
      const el = viewportRef.current
      if (!el) return
      cancelSmoothTracking()
      setStickToEnd(false)
      el.scrollTo({ top: 0, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" })
    },
    [cancelSmoothTracking, setStickToEnd]
  )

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
      touchStartYRef.current = e.touches.length === 1 ? e.touches[0]!.clientY : null
      onTouchStart?.(e)
    },
    [onTouchStart]
  )

  const handleTouchMove = React.useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (touchStartYRef.current !== null && e.touches.length === 1) {
        // Finger dragging downward scrolls the thread upward toward earlier messages.
        if (e.touches[0]!.clientY > touchStartYRef.current + 2) {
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
    ro.observe(el)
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
