"use client"

import * as React from "react"
import { ArrowDownIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { GLASS_PILL_SURFACE } from "@/components/ui/glass-pill"
import { cn } from "@/lib/utils"

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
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
  const anchorRafRef = React.useRef<number | null>(null)
  const [atEnd, setAtEnd] = React.useState(true)
  const [scrollable, setScrollable] = React.useState(false)
  // The first item (or virtual block within a long turn) in view and where it sits; content that changes size above it
  // must not move it (see settle).
  const anchorRef = React.useRef<{ key?: string; blockId?: string; node: HTMLElement; top: number } | null>(null)

  const cancelAnchorCapture = React.useCallback(() => {
    if (anchorRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(anchorRafRef.current)
    }
    anchorRafRef.current = null
  }, [])

  React.useEffect(() => cancelAnchorCapture, [cancelAnchorCapture])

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
          top: block.getBoundingClientRect().top - top,
        }
        return
      }
    }
    anchorRef.current = {
      key: node.dataset.turnId,
      node,
      top: node.getBoundingClientRect().top - top,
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
   * After the content changed size: stay at the end, or hold the reader's place. The browser anchors on its own, but
   * not while a fling is running — scrolling fast up is exactly when it lets go — so the item in view is put back
   * where it was on every resize (an older page inserted above, a lazily drawn turn taking its real height, a trim).
   */
  const settle = React.useCallback(() => {
    const el = viewportRef.current
    if (!el) return
    const isScrollable = el.scrollHeight - el.clientHeight > 24
    setScrollable(isScrollable)
    if (stickToEndRef.current) {
      el.scrollTop = el.scrollHeight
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
      const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top - a.top
      if (Math.abs(delta) > 0.5) el.scrollTop += delta
    }
    setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight <= 48)
    captureAnchor()
  }, [captureAnchor])

  const registerViewport = React.useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
  }, [])

  const onViewportScroll = React.useCallback(
    (el: HTMLDivElement) => {
      const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
      stickToEndRef.current = nearEnd
      setAtEnd(nearEnd)
      setScrollable(el.scrollHeight - el.clientHeight > 24)
      if (nearEnd) {
        cancelAnchorCapture()
        anchorRef.current = null
      } else {
        scheduleAnchorCapture()
      }
    },
    [cancelAnchorCapture, scheduleAnchorCapture]
  )

  const scrollToEnd = React.useCallback((smooth = true) => {
    const el = viewportRef.current
    if (!el) return
    stickToEndRef.current = true
    cancelAnchorCapture()
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" })
    setAtEnd(true)
    anchorRef.current = null
  }, [cancelAnchorCapture])

  const scrollToStart = React.useCallback((smooth = true) => {
    const el = viewportRef.current
    if (!el) return
    stickToEndRef.current = false
    el.scrollTo({ top: 0, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" })
  }, [])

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
    }),
    [scrollToEnd, scrollToStart, settle, registerViewport, onViewportScroll]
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
  ref,
  ...props
}: React.ComponentProps<"div">) {
  const actions = React.useContext(MessageScrollerActionsContext)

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

  return (
    <div
      ref={setRef}
      data-slot="message-scroller-viewport"
      onScroll={handleScroll}
      className={cn(
        "size-full min-h-0 min-w-0 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges]",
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
