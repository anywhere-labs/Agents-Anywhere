"use client"

/**
 * Scroll viewport, window trimming, scroll-rest monitoring, older-history pagination,
 * first-screen auto-fill reveal guard, and `--composer-h` ResizeObserver for `SessionWorkspacePage`.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { threadMemory, useWindowTrimmer } from "@/components/conversation/virtual"
import type { MessageScrollerHandle } from "@/components/ui/message-scroller"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { AutoFillCheckParams } from "@/lib/timeline/auto-fill"
import { createScrollRestMonitor, type ScrollRestMonitor, type ScrollRestState } from "@/lib/timeline/scroll-settle"
import type { TimelineStore } from "@/lib/timeline/store"
import type { TunnelDevice } from "@/lib/workbench/device-info"

import { errorText } from "./types"

export interface UseSessionHistoryScrollParams {
  deviceId: string
  sessionId: string
  retryNonce: number
  store: TimelineStore
  hasMessages: boolean
  hasMore: boolean
  loadingOlder: boolean
  connecting: boolean
  historyLoading: boolean
  offline: boolean
  hasConnectError: boolean
  tunnelManager: DeviceTunnelManager | null
  tunnelDevice: TunnelDevice | null
  shouldAutoFill: (params: AutoFillCheckParams) => boolean
  didAdvance: (
    before: { messageCount: number; floorSeq?: number },
    after: { messageCount: number; floorSeq?: number }
  ) => boolean
}

export interface UseSessionHistoryScrollResult {
  setViewportRef: (node: HTMLDivElement | null) => void
  getScrollRoot: () => HTMLDivElement | null
  scrollerActionsRef: React.RefObject<MessageScrollerHandle | null>
  composerRef: (node: HTMLDivElement | null) => (() => void) | undefined
  scrollRestState: ScrollRestState
  preFillingFirstScreen: boolean
  loadOlderManual: () => void
  scrollToEnd: (smooth: boolean) => void
}

export function useSessionHistoryScroll({
  deviceId,
  sessionId,
  retryNonce,
  store,
  hasMessages,
  hasMore,
  loadingOlder,
  connecting,
  historyLoading,
  offline,
  hasConnectError,
  tunnelManager,
  tunnelDevice,
  shouldAutoFill,
  didAdvance,
}: UseSessionHistoryScrollParams): UseSessionHistoryScrollResult {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const [viewportEpoch, setViewportEpoch] = useState(0)
  const scrollerActionsRef = useRef<MessageScrollerHandle | null>(null)
  const viewportWidthRoRef = useRef<ResizeObserver | null>(null)

  const setViewportRef = useCallback((node: HTMLDivElement | null) => {
    const changed = viewportRef.current !== node
    viewportRef.current = node
    if (changed) setViewportEpoch((n) => n + 1)
    viewportWidthRoRef.current?.disconnect()
    viewportWidthRoRef.current = null
    if (node && typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width
        if (w && w > 0) threadMemory.syncContainerWidth(w)
      })
      ro.observe(node)
      viewportWidthRoRef.current = ro
    }
  }, [])

  useEffect(
    () => () => {
      viewportWidthRoRef.current?.disconnect()
      viewportWidthRoRef.current = null
    },
    []
  )

  const getScrollRoot = useCallback(() => viewportRef.current, [])
  useWindowTrimmer(store, getScrollRoot)

  const scrollToEnd = useCallback((smooth: boolean) => {
    scrollerActionsRef.current?.scrollToEnd(smooth)
  }, [])

  const scrollRestMonitorRef = useRef<ScrollRestMonitor | null>(null)
  const [scrollRestState, setScrollRestState] = useState<ScrollRestState>({
    movingOrHeld: false,
    holdingTop: false,
    pointerHeld: false,
  })
  const [revealedFillKey, setRevealedFillKey] = useState<string | null>(null)

  const loadOlder = useCallback(
    async (opts?: { deferUntilRest?: boolean }): Promise<{ ok: boolean; advanced: boolean }> => {
      if (!tunnelManager || !tunnelDevice) return { ok: false, advanced: false }
      const before = store.get()
      if (before.loadingOlder || !before.has_more) return { ok: true, advanced: false }
      try {
        await store.loadOlder(
          (beforeSeq) =>
            tunnelManager.listMessages(tunnelDevice, {
              id: sessionId,
              before_seq: beforeSeq,
              limit: 10,
            }),
          {
            waitBeforeCommit: opts?.deferUntilRest
              ? () => scrollRestMonitorRef.current?.waitUntilRest() ?? Promise.resolve()
              : undefined,
            onBeforeCommit: () => scrollerActionsRef.current?.beginPrepend(),
          }
        )
        const after = store.get()
        return {
          ok: true,
          advanced: didAdvance(
            { messageCount: before.messages.length, floorSeq: before.floorSeq },
            { messageCount: after.messages.length, floorSeq: after.floorSeq }
          ),
        }
      } catch (err) {
        toast.error(errorText(err))
        return { ok: false, advanced: false }
      } finally {
        scrollerActionsRef.current?.endPrepend()
      }
    },
    [didAdvance, sessionId, store, tunnelDevice, tunnelManager]
  )

  // Auto-fill the first viewport whenever earlier history exists (`has_more`) but the initial messages do not yet
  // fill > 1 viewport, holding the conversation skeleton until pre-fill settles so the first reveal is full & scrollable.
  const autoFillStateRef = useRef<{ key: string; attempts: number; stopped: boolean; inFlight: boolean }>({
    key: "",
    attempts: 0,
    stopped: false,
    inFlight: false,
  })
  const scheduleAutoFillRef = useRef<(() => void) | null>(null)
  const autoFillKey = `${deviceId}:${sessionId}:${retryNonce}`
  const preFillingFirstScreen =
    revealedFillKey !== autoFillKey &&
    hasMessages &&
    hasMore &&
    !connecting &&
    !historyLoading &&
    !offline &&
    !hasConnectError &&
    Boolean(tunnelManager && tunnelDevice)

  // Older pages fetch early as the reader nears the top (180 px), then wait until scroll velocity reaches 0
  // (`scrollend` + release + out of top overscroll) before committing into DOM to prevent bounce/momentum jumps.
  // Lifecycle is bound strictly to `viewportEpoch` (never recreated on `connecting` / `has_more` / `loadOlder`
  // changes) so mid-scroll state updates never tear down the monitor or emit false idle events.
  const loadOlderRef = useRef(loadOlder)
  const preFillingFirstScreenRef = useRef(preFillingFirstScreen)
  useLayoutEffect(() => {
    loadOlderRef.current = loadOlder
    preFillingFirstScreenRef.current = preFillingFirstScreen
  }, [loadOlder, preFillingFirstScreen])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    let wasMoving = false
    const syncScrollActive = (next: ScrollRestState) => {
      el.dataset.scrollActive = next.movingOrHeld ? "true" : "false"
      el.dataset.scrollHeld = next.pointerHeld ? "true" : "false"
      if (wasMoving && !next.movingOrHeld) {
        el.dispatchEvent(new Event("aa:scroll-idle"))
      }
      wasMoving = next.movingOrHeld
    }
    const monitor = createScrollRestMonitor(el, {
      onStateChange: (next) => {
        setScrollRestState(next)
        syncScrollActive(next)
      },
    })
    syncScrollActive(monitor.getState())
    scrollRestMonitorRef.current = monitor
    const onScroll = () => {
      if (preFillingFirstScreenRef.current) return
      if (el.scrollTop < 180) void loadOlderRef.current({ deferUntilRest: true })
    }
    el.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      el.removeEventListener("scroll", onScroll)
      monitor.dispose()
      if (scrollRestMonitorRef.current === monitor) scrollRestMonitorRef.current = null
      delete el.dataset.scrollActive
      delete el.dataset.scrollHeld
      setScrollRestState({ movingOrHeld: false, holdingTop: false, pointerHeld: false })
    }
  }, [viewportEpoch])

  useEffect(() => {
    if (autoFillStateRef.current.key !== autoFillKey) {
      autoFillStateRef.current = { key: autoFillKey, attempts: 0, stopped: false, inFlight: false }
    }
  }, [autoFillKey])

  // Safety ceiling: never hold the initial-fill skeleton longer than 1.2 s on slow remote links.
  useEffect(() => {
    if (!preFillingFirstScreen) return
    const timer = window.setTimeout(() => {
      scrollerActionsRef.current?.scrollToEnd(false)
      setRevealedFillKey(autoFillKey)
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [autoFillKey, preFillingFirstScreen])

  useEffect(() => {
    if (
      !hasMore ||
      loadingOlder ||
      connecting ||
      historyLoading ||
      offline ||
      hasConnectError ||
      !tunnelManager ||
      !tunnelDevice
    ) {
      scheduleAutoFillRef.current = null
      return
    }
    const el = viewportRef.current
    if (!el) {
      scheduleAutoFillRef.current = null
      return
    }
    let cancelled = false
    let rafId: number | null = null

    const finishInitialReveal = () => {
      if (revealedFillKey !== autoFillKey) {
        scrollerActionsRef.current?.scrollToEnd(false)
        setRevealedFillKey(autoFillKey)
      }
    }

    const checkAndFill = () => {
      if (cancelled) return
      const state = autoFillStateRef.current
      if (state.key !== autoFillKey) {
        autoFillStateRef.current = { key: autoFillKey, attempts: 0, stopped: false, inFlight: false }
      }
      const cur = autoFillStateRef.current
      if (cur.inFlight) return
      const snap = store.get()
      if (
        !shouldAutoFill({
          hasMore: snap.has_more,
          loadingOlder: snap.loadingOlder,
          connecting,
          historyLoading,
          offline,
          hasConnectError,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          attempts: cur.attempts,
          stopped: cur.stopped,
        })
      ) {
        finishInitialReveal()
        return
      }
      const callKey = cur.key
      cur.inFlight = true
      cur.attempts += 1
      void loadOlder({ deferUntilRest: false }).then((result) => {
        if (autoFillStateRef.current.key !== callKey) return
        autoFillStateRef.current.inFlight = false
        if (!result.ok || !result.advanced) {
          autoFillStateRef.current.stopped = true
          finishInitialReveal()
          return
        }
        scheduleAutoFillRef.current?.()
      })
    }

    const scheduleCheck = () => {
      if (cancelled) return
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId)
      }
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null
          checkAndFill()
        })
      } else {
        checkAndFill()
      }
    }

    scheduleAutoFillRef.current = scheduleCheck
    scheduleCheck()
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => scheduleCheck())
      ro.observe(el)
    }
    return () => {
      cancelled = true
      if (scheduleAutoFillRef.current === scheduleCheck) {
        scheduleAutoFillRef.current = null
      }
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId)
      }
      ro?.disconnect()
    }
  }, [
    autoFillKey,
    connecting,
    hasConnectError,
    hasMessages,
    hasMore,
    historyLoading,
    loadOlder,
    loadingOlder,
    offline,
    revealedFillKey,
    shouldAutoFill,
    store,
    tunnelDevice,
    tunnelManager,
  ])

  const loadOlderManual = useCallback(() => {
    autoFillStateRef.current.stopped = false
    void loadOlder({ deferUntilRest: false })
  }, [loadOlder])

  // The composer floats over the thread (Effi Cloud). Its height, which grows with the text, attachments,
  // the queue and approvals, is kept on the column as --composer-h: the thread leaves that much room at its end
  // and the jump-to-end button sits above it. Written by the observer itself, so nothing waits for a React render.
  const composerRef = useCallback((node: HTMLDivElement | null) => {
    const column = node?.parentElement
    if (!node || !column) return
    const observer = new ResizeObserver(() => column.style.setProperty("--composer-h", `${node.offsetHeight}px`))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  return {
    setViewportRef,
    getScrollRoot,
    scrollerActionsRef,
    composerRef,
    scrollRestState,
    preFillingFirstScreen,
    loadOlderManual,
    scrollToEnd,
  }
}
