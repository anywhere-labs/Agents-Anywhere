"use client"

// Embedded `chat` view (`chrome.route.kind === "chat"`):
// Reuses `web-v3`'s live `Thread`, `TimelineStore`, and `timeline-adapter.ts` directly over
// raw AAP v0.1 frames (`aap.snapshot`, `aap.event`, `aap.older`, `aap.cached`) in a single
// document-level scroller so content glides smoothly under native Liquid Glass bars.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react"
import type * as React from "react"
import { LoaderCircleIcon } from "lucide-react"

import { ThreadEnvContext, type OpenTarget, type ThreadEnv } from "@/components/conversation/env"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { ScrollRootContext, useWindowTrimmer } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { Button } from "@/components/ui/button"
import type { AapChatController } from "@/lib/mobile-embed/aap-chat-controller"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"
import { useWorkbench } from "@/lib/state/workbench-context"
import { didOlderHistoryAdvance, shouldAutoFillOlderHistory } from "@/lib/timeline/auto-fill"
import { resolveMessageAuthorLabel, type ClientAuthorPlatform } from "@/lib/workbench/authors"
import { bytesOfReadResult } from "@/lib/workbench/file-preview-utils"
import { mimeOfPath } from "@/lib/workbench/file-lang"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"

const AT_BOTTOM_PX = 48
const STICK_REENGAGE_PX = 8
// Only trigger older-history fetch once the user genuinely scrolls up near the very top edge
// (taking into account the ~103px translucent native top nav bar inset above the first message).
const LOAD_OLDER_TOP_PX = 28

const DocumentItem: ThreadItem = ({ id, children }) => (
  <div data-turn-id={id} className="min-w-0">
    {children}
  </div>
)

const documentRoot = () => null

function detectNativeEmbedPlatform(): ClientAuthorPlatform {
  if (typeof window !== "undefined") {
    const w = window as unknown as {
      webkit?: { messageHandlers?: { aa?: unknown } }
      aaAndroid?: unknown
    }
    if (w.webkit?.messageHandlers?.aa) return "ios"
    if (w.aaAndroid) return "android"
  }
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : ""
  if (/Android/i.test(ua)) return "android"
  return "ios"
}

function scroller(): HTMLElement {
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement
}

function distanceFromBottom(): number {
  const el = scroller()
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
}

export default function EmbedChatView({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { bridge, theme, chatController: controller } = useMobileEmbed()
  const { tunnelManager, activeAccount } = useWorkbench()
  const [localPrefs] = useLocalPrefs(activeAccount?.accountId ?? "mobile::native")

  const deviceId = route.device_id ?? ""
  const sessionId = route.session_id ?? ""
  const readonly = Boolean(route.readonly)

  useEffect(() => {
    if (deviceId && sessionId) {
      controller.resetForSession(deviceId, sessionId)
    }
  }, [controller, deviceId, sessionId])

  const state = useSyncExternalStore(
    controller.store.subscribe,
    controller.store.snapshot,
    controller.store.snapshot
  )
  const meta = useSyncExternalStore(
    controller.subscribeMeta,
    controller.getMeta,
    controller.getMeta
  )

  // Clear any leftover top-bar actions from Device / Drive views when switching back to Chat.
  useEffect(() => {
    bridge.setChromeActions({ actions: [] })
  }, [bridge, deviceId, sessionId])

  // Cache object URLs for loaded device attachment images and revoke on unmount.
  const imageCacheRef = useRef(new Map<string, string>())
  useEffect(() => {
    const cache = imageCacheRef.current
    return () => {
      for (const url of cache.values()) {
        URL.revokeObjectURL(url)
      }
      cache.clear()
    }
  }, [])

  const tunnelDevice = useMemo(
    () =>
      deviceId
        ? {
            id: deviceId,
            mode_hint: route.encrypted ? ("encrypted" as const) : ("normal" as const),
            presence: "online" as const,
          }
        : null,
    [deviceId, route.encrypted]
  )

  const currentPlatform = useMemo(() => detectNativeEmbedPlatform(), [])
  const sessionMetaId = state.session?.id
  const sessionMetaAgent = state.session?.agent
  const sessionMetaCwd = state.session?.cwd
  const sessionMetaTitle = state.session?.title

  const env = useMemo<ThreadEnv>(
    () => ({
      me: route.me ?? "",
      whoIs: (author, authorPlatform) =>
        resolveMessageAuthorLabel({
          author,
          authorPlatform,
          currentPlatform,
          myUserId: route.user_id ?? null,
          t,
        }),
      // Native iOS / Android hosts render the Liquid Glass ApprovalDock; the WebView thread only shows a compact waiting badge.
      approvals: "host",
      reduceMotion: theme.reduce_motion,
      imageSrc: (path, mime) => {
        if (bridge.transport === "ios" && deviceId && path) {
          const query = new URLSearchParams({ path })
          if (mime) query.set("mime", mime)
          return `aa-app://device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
        }
        return imageCacheRef.current.get(path) ?? ""
      },
      loadImage: async (path, mime) => {
        if (bridge.transport === "ios" && deviceId && path) {
          const query = new URLSearchParams({ path })
          if (mime) query.set("mime", mime)
          return `aa-app://device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
        }
        const cached = imageCacheRef.current.get(path)
        if (cached) return cached
        if (!tunnelManager || !tunnelDevice) return null
        try {
          const res = await tunnelManager.readFile(tunnelDevice, path, { maxBytes: 8 * 1024 * 1024 })
          const bytes = bytesOfReadResult(res)
          const copy = new Uint8Array(bytes.byteLength)
          copy.set(bytes)
          const blob = new Blob([copy], { type: mime || mimeOfPath(path) || "image/png" })
          const url = URL.createObjectURL(blob)
          imageCacheRef.current.set(path, url)
          return url
        } catch {
          return null
        }
      },
      answer: (interactionId, actionId, input) => {
        bridge.haptic("light")
        controller.interact(interactionId, actionId, input)
      },
      open: (target: OpenTarget) => {
        if (target.kind === "url") {
          bridge.navOpenLink(target.url)
        } else if (target.kind === "drive") {
          bridge.navOpenDrive(target.ref)
        } else if (deviceId) {
          bridge.navOpenFile(deviceId, target.path, target.line)
        }
      },
      openSubagent: (slotId) => {
        bridge.haptic("light")
        controller.openSlot(slotId)
      },
      getSlot:
        tunnelManager && tunnelDevice && sessionId
          ? (slotId) => tunnelManager.getSlot(tunnelDevice, sessionId, slotId)
          : undefined,
      watchSlot:
        tunnelManager && tunnelDevice && sessionId
          ? (slotId, signal) => tunnelManager.watchSlot(tunnelDevice, sessionId, slotId, signal)
          : undefined,
      copy: (text) => {
        bridge.copy(text)
        bridge.haptic("success")
      },
      haptic: (style) => bridge.haptic(style),
      sessionMeta:
        sessionMetaId && sessionMetaAgent !== undefined
          ? {
              id: sessionMetaId,
              agent: sessionMetaAgent,
              cwd: sessionMetaCwd ?? "",
              title: sessionMetaTitle ?? "",
            }
          : undefined,
      markdownControls: false,
    }),
    [
      bridge,
      controller,
      currentPlatform,
      deviceId,
      route.me,
      route.user_id,
      sessionId,
      sessionMetaAgent,
      sessionMetaCwd,
      sessionMetaId,
      sessionMetaTitle,
      t,
      theme.reduce_motion,
      tunnelDevice,
      tunnelManager,
    ]
  )

  useWindowTrimmer(controller.store, documentRoot)
  const contentRef = useRef<HTMLDivElement>(null)
  const requestLoadOlderWithAnchor = useDocumentChatScroller({
    bridge,
    controller,
    contentRef,
    sessionKey: `${deviceId}:${sessionId}`,
    epoch: state.epoch,
    firstMessageSeq: state.messages[0]?.seq,
    messagesRef: state.messages,
    outgoingRef: state.outgoing,
    queuedCount: state.control?.queued.length ?? 0,
    loadingOlder: state.loadingOlder,
    loaded: meta.loaded,
    hasMore: state.has_more,
    stale: meta.stale,
    historyLoading: state.control?.load?.state === "loading",
    insetTop: theme.insets.top,
    reduceMotion: theme.reduce_motion,
  })

  const isEmpty =
    meta.loaded &&
    state.messages.length === 0 &&
    state.outgoing.length === 0 &&
    (state.control?.queued.length ?? 0) === 0

  return (
    <ThreadEnvContext.Provider value={env}>
      <ScrollRootContext.Provider value={documentRoot}>
        <main
          data-embed-view="chat"
          className="aa-mobile-embed-page mx-auto w-full max-w-3xl min-w-0"
        >
          <div ref={contentRef} className="flex min-w-0 flex-col gap-6 pt-4 pb-8" data-embed-thread="">
            {(state.loadingOlder || (state.has_more && !meta.stale && state.messages.length > 0)) && (
              <div className="flex min-h-8 items-center justify-center">
                {state.loadingOlder ? (
                  <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                    {t("conv.loadingOlder")}
                  </p>
                ) : (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={requestLoadOlderWithAnchor}
                  >
                    {t("conv.loadOlder")}
                  </Button>
                )}
              </div>
            )}

            {!meta.loaded ? (
              <p className="flex items-center justify-center gap-2 py-24 text-sm text-muted-foreground">
                <LoaderCircleIcon className="size-4 animate-spin" />
                {t("common.loading")}
              </p>
            ) : isEmpty ? (
              <p className="py-24 text-center text-sm text-muted-foreground">
                {t("conv.emptyTitle")}
              </p>
            ) : (
              <Thread state={state} Item={DocumentItem} showQueued detail={localPrefs.detail} />
            )}
          </div>
        </main>
      </ScrollRootContext.Provider>
    </ThreadEnvContext.Provider>
  )
}

interface ScrollAnchor {
  key?: string
  turnContentTop: number
  blockId?: string
  blockContentTop?: number
  node: HTMLElement
}

/**
 * Pure document-relative scroll anchor calculation (1:1 with Web v3 `message-scroller.tsx`).
 * Storing `scrollTop + rect.top` makes the anchor invariant to the user's own upward/downward
 * scroll so a `ResizeObserver` / `LazyBlock` hydration mid-swipe NEVER undoes the user's scroll,
 * while older-history prepends during iOS top rubber-band overscroll (`scrollTop < 0`) still
 * preserve the exact pre-load reading position.
 */
export function computeContentTopDelta(
  savedContentTop: number,
  currentScrollTop: number,
  currentNodeViewportTop: number
): number {
  return currentScrollTop + currentNodeViewportTop - savedContentTop
}

export function resolveAnchoredScrollTarget(params: {
  currentScrollTop: number
  savedTurnContentTop: number
  currentTurnViewportTop: number | null
  savedBlockContentTop?: number
  currentBlockViewportTop?: number | null
}): { delta: number; nextScrollTop: number } | null {
  if (
    params.savedBlockContentTop !== undefined &&
    params.currentBlockViewportTop !== undefined &&
    params.currentBlockViewportTop !== null
  ) {
    const delta = computeContentTopDelta(
      params.savedBlockContentTop,
      params.currentScrollTop,
      params.currentBlockViewportTop
    )
    return { delta, nextScrollTop: Math.max(0, params.currentScrollTop + delta) }
  }
  if (params.currentTurnViewportTop !== null) {
    const delta = computeContentTopDelta(
      params.savedTurnContentTop,
      params.currentScrollTop,
      params.currentTurnViewportTop
    )
    return { delta, nextScrollTop: Math.max(0, params.currentScrollTop + delta) }
  }
  return null
}

function findFirstVisibleByBinarySearch(
  nodes: NodeListOf<HTMLElement>,
  thresholdTop: number
): HTMLElement | null {
  if (nodes.length === 0) return null
  let lo = 0
  let hi = nodes.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (nodes[mid]!.getBoundingClientRect().bottom <= thresholdTop + 1) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return nodes[lo] ?? null
}

function useDocumentChatScroller({
  bridge,
  controller,
  contentRef,
  sessionKey,
  epoch,
  firstMessageSeq,
  messagesRef,
  outgoingRef,
  queuedCount,
  loadingOlder,
  loaded,
  hasMore,
  stale,
  historyLoading,
  insetTop,
  reduceMotion,
}: {
  bridge: ReturnType<typeof useMobileEmbed>["bridge"]
  controller: AapChatController
  contentRef: React.RefObject<HTMLDivElement | null>
  sessionKey: string
  epoch: number
  firstMessageSeq: number | undefined
  messagesRef: unknown
  outgoingRef: unknown
  queuedCount: number
  loadingOlder: boolean
  loaded: boolean
  hasMore: boolean
  stale: boolean
  historyLoading: boolean
  insetTop: number
  reduceMotion: boolean
}) {
  const stickRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const touchStartYRef = useRef<number | null>(null)
  const anchorRef = useRef<ScrollAnchor | null>(null)
  const anchorRafRef = useRef<number | null>(null)
  const prependGuardRafRef = useRef<number | null>(null)
  const prevFirstSeqRef = useRef<{ sessionKey: string; seq: number | undefined }>({
    sessionKey: "",
    seq: undefined,
  })
  const userTouchedSincePrependRef = useRef(false)
  const smoothUntilRef = useRef(0)
  const autoFillRef = useRef<{
    sessionKey: string
    attempts: number
    stopped: boolean
    lastBefore: { messageCount: number; floorSeq?: number } | null
  }>({ sessionKey: "", attempts: 0, stopped: false, lastBefore: null })

  const cancelAnchorCapture = useCallback(() => {
    if (anchorRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(anchorRafRef.current)
    }
    anchorRafRef.current = null
  }, [])

  const cancelPrependGuard = useCallback(() => {
    if (prependGuardRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(prependGuardRafRef.current)
    }
    prependGuardRafRef.current = null
  }, [])

  const setStick = useCallback(
    (next: boolean) => {
      stickRef.current = next
      if (next) {
        cancelAnchorCapture()
        cancelPrependGuard()
        anchorRef.current = null
      }
      const el = scroller()
      if (el.dataset.stickToEnd !== (next ? "true" : "false")) {
        el.dataset.stickToEnd = next ? "true" : "false"
      }
    },
    [cancelAnchorCapture, cancelPrependGuard]
  )

  // Locate the first visible turn & leaf `[data-virtual-anchor]` in O(log N + log K) layout reads
  // and record BOTH turn-level and block-level document-relative `contentTop = scrollTop + rect.top`
  // so even if a large prepend temporarily pushes a `LazyTurn`'s inner blocks off-screen, we still
  // anchor accurately onto its outer `[data-turn-id]` wrapper.
  const captureAnchor = useCallback(() => {
    if (stickRef.current) {
      anchorRef.current = null
      return
    }
    const container = contentRef.current
    if (!container) {
      anchorRef.current = null
      return
    }
    const turns = container.querySelectorAll<HTMLElement>("[data-turn-id]")
    const turnNode = findFirstVisibleByBinarySearch(turns, insetTop)
    if (!turnNode) {
      anchorRef.current = null
      return
    }
    const scrollTop = scroller().scrollTop
    const turnContentTop = scrollTop + turnNode.getBoundingClientRect().top
    const blocks = turnNode.querySelectorAll<HTMLElement>("[data-virtual-anchor]")
    const block = findFirstVisibleByBinarySearch(blocks, insetTop)
    if (block && block.dataset.virtualAnchor) {
      anchorRef.current = {
        key: turnNode.dataset.turnId,
        turnContentTop,
        blockId: block.dataset.virtualAnchor,
        blockContentTop: scrollTop + block.getBoundingClientRect().top,
        node: block,
      }
      return
    }
    anchorRef.current = {
      key: turnNode.dataset.turnId,
      turnContentTop,
      node: turnNode,
    }
  }, [contentRef, insetTop])

  const requestLoadOlderWithAnchor = useCallback(() => {
    setStick(false)
    captureAnchor()
    controller.requestLoadOlder()
  }, [captureAnchor, controller, setStick])

  const scheduleAnchorCapture = useCallback(() => {
    if (stickRef.current) {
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

  const report = useCallback(() => {
    const dist = distanceFromBottom()
    bridge.reportScrollState(dist <= AT_BOTTOM_PX, dist)
  }, [bridge])

  const toBottom = useCallback((smooth: boolean) => {
    const el = scroller()
    const top = el.scrollHeight
    if (smooth) {
      smoothUntilRef.current = performance.now() + 700
      window.scrollTo({ top, behavior: "smooth" })
    } else {
      window.scrollTo(0, top)
      lastScrollTopRef.current = scroller().scrollTop
    }
  }, [])

  const settle = useCallback(() => {
    const el = scroller()
    const dist = distanceFromBottom()
    // Respect compositor/inertial upward scroll that happened before JS `onScroll` fired.
    if (
      stickRef.current &&
      performance.now() > smoothUntilRef.current &&
      dist > 2 &&
      el.scrollTop < lastScrollTopRef.current - 1
    ) {
      setStick(false)
      lastScrollTopRef.current = el.scrollTop
    }
    const prevFirst = prevFirstSeqRef.current
    const didPrependOlder =
      prevFirst.sessionKey === sessionKey &&
      prevFirst.seq !== undefined &&
      firstMessageSeq !== undefined &&
      firstMessageSeq < prevFirst.seq
    prevFirstSeqRef.current = { sessionKey, seq: firstMessageSeq }

    if (stickRef.current) {
      if (dist > 1 && performance.now() > smoothUntilRef.current) {
        toBottom(false)
      }
    } else if (anchorRef.current) {
      const a = anchorRef.current
      const container = contentRef.current
      const blockNode = a.blockId
        ? container?.querySelector<HTMLElement>(
            `[data-virtual-anchor="${CSS.escape(a.blockId)}"]`
          ) ?? null
        : null
      const turnNode = a.key
        ? container?.querySelector<HTMLElement>(
            `[data-turn-id="${CSS.escape(a.key)}"]`
          ) ?? null
        : a.node.isConnected
          ? a.node
          : null

      const resolved = resolveAnchoredScrollTarget({
        currentScrollTop: el.scrollTop,
        savedTurnContentTop: a.turnContentTop,
        currentTurnViewportTop: turnNode ? turnNode.getBoundingClientRect().top : null,
        savedBlockContentTop: a.blockContentTop,
        currentBlockViewportTop: blockNode ? blockNode.getBoundingClientRect().top : null,
      })

      if (resolved && Math.abs(resolved.delta) > 0.5) {
        window.scrollTo(0, resolved.nextScrollTop)
        lastScrollTopRef.current = scroller().scrollTop

        // On iOS WKWebView, an active top rubber-band bounce can override a synchronous scrollTo on
        // the next compositor tick; re-verify once on the next frame after an older-history prepend.
        if (didPrependOlder && typeof requestAnimationFrame === "function") {
          cancelPrependGuard()
          userTouchedSincePrependRef.current = false
          const targetTop = resolved.nextScrollTop
          prependGuardRafRef.current = requestAnimationFrame(() => {
            prependGuardRafRef.current = null
            if (userTouchedSincePrependRef.current || stickRef.current) return
            const cur = scroller().scrollTop
            if (Math.abs(cur - targetTop) > 8) {
              window.scrollTo(0, targetTop)
              lastScrollTopRef.current = scroller().scrollTop
              captureAnchor()
            }
          })
        }
      }
      captureAnchor()
    }
    report()

    // Mirror Web v3 `shouldAutoFillOlderHistory` + `didOlderHistoryAdvance`:
    // Only auto-fetch older pages on initial entry (while sticking to bottom) when the loaded turns
    // genuinely cannot fill one viewport — never fire while the user is manually scrolling.
    const af = autoFillRef.current
    if (af.sessionKey !== sessionKey) {
      autoFillRef.current = { sessionKey, attempts: 0, stopped: false, lastBefore: null }
    }
    const curAf = autoFillRef.current
    const snap = controller.store.get()
    if (!snap.loadingOlder && curAf.lastBefore) {
      const advanced = didOlderHistoryAdvance(curAf.lastBefore, {
        messageCount: snap.messages.length,
        floorSeq: snap.floorSeq,
      })
      curAf.lastBefore = null
      if (!advanced) {
        curAf.stopped = true
      }
    }
    if (
      loaded &&
      stickRef.current &&
      shouldAutoFillOlderHistory({
        hasMore: snap.has_more,
        loadingOlder: snap.loadingOlder,
        connecting: !loaded,
        historyLoading,
        offline: stale,
        hasConnectError: false,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        attempts: curAf.attempts,
        stopped: curAf.stopped,
      })
    ) {
      curAf.attempts += 1
      curAf.lastBefore = { messageCount: snap.messages.length, floorSeq: snap.floorSeq }
      controller.requestLoadOlder()
    }
  }, [
    cancelPrependGuard,
    captureAnchor,
    contentRef,
    controller,
    firstMessageSeq,
    historyLoading,
    loaded,
    report,
    sessionKey,
    setStick,
    stale,
    toBottom,
  ])

  useLayoutEffect(() => {
    settle()
  }, [settle, messagesRef, outgoingRef, queuedCount, loadingOlder, loaded, hasMore, stale, epoch])

  // Only reset scroll position to bottom when switching to a different conversation — never on
  // in-session watch reconnect `epoch` bumps (1:1 with Web v3 `MessageScroller`).
  useLayoutEffect(() => {
    setStick(true)
    toBottom(false)
    lastScrollTopRef.current = scroller().scrollTop
  }, [sessionKey, setStick, toBottom])

  useEffect(() => {
    const el = contentRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    let raf = 0
    const ro = new ResizeObserver(() => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        settle()
      })
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [contentRef, settle])

  useEffect(() => {
    let raf = 0
    const onTouchStart = (e: TouchEvent) => {
      userTouchedSincePrependRef.current = true
      cancelPrependGuard()
      touchStartYRef.current = e.touches[0]?.clientY ?? null
    }
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY
      if (y !== undefined && touchStartYRef.current !== null && y - touchStartYRef.current > 4) {
        // Finger dragging downward = scrolling upward away from the bottom; unlock & anchor immediately.
        smoothUntilRef.current = 0
        if (stickRef.current) {
          setStick(false)
          captureAnchor()
        }
      }
    }
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        smoothUntilRef.current = 0
        if (stickRef.current) {
          setStick(false)
          captureAnchor()
        }
      }
    }
    const onScroll = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        const el = scroller()
        const top = el.scrollTop
        const movedUp = top < lastScrollTopRef.current - 1
        lastScrollTopRef.current = top
        const dist = distanceFromBottom()
        if (movedUp) {
          smoothUntilRef.current = 0
          setStick(false)
        } else if (dist <= STICK_REENGAGE_PX) {
          setStick(true)
        } else if (dist > AT_BOTTOM_PX && performance.now() > smoothUntilRef.current) {
          setStick(false)
        }
        bridge.reportScrollState(dist <= AT_BOTTOM_PX, dist)
        if (movedUp && !stickRef.current && top <= LOAD_OLDER_TOP_PX) {
          captureAnchor()
          controller.requestLoadOlder()
        } else {
          scheduleAnchorCapture()
        }
      })
    }
    window.addEventListener("touchstart", onTouchStart, { passive: true })
    window.addEventListener("touchmove", onTouchMove, { passive: true })
    window.addEventListener("wheel", onWheel, { passive: true })
    window.addEventListener("scroll", onScroll, { passive: true })
    window.addEventListener("resize", settle)
    return () => {
      window.removeEventListener("touchstart", onTouchStart)
      window.removeEventListener("touchmove", onTouchMove)
      window.removeEventListener("wheel", onWheel)
      window.removeEventListener("scroll", onScroll)
      window.removeEventListener("resize", settle)
      if (raf) cancelAnimationFrame(raf)
      cancelAnchorCapture()
      cancelPrependGuard()
    }
  }, [
    bridge,
    cancelAnchorCapture,
    cancelPrependGuard,
    captureAnchor,
    controller,
    scheduleAnchorCapture,
    setStick,
    settle,
  ])

  useEffect(
    () =>
      bridge.on("scroll", (msg) => {
        if (msg.to === "bottom") {
          setStick(true)
          toBottom(!reduceMotion)
        } else {
          setStick(false)
          window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" })
        }
      }),
    [bridge, reduceMotion, setStick, toBottom]
  )

  return requestLoadOlderWithAnchor
}
