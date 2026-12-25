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
import { toast } from "sonner"

import { ThreadEnvContext, type OpenTarget, type ThreadEnv } from "@/components/conversation/env"
import { RemoteLoopbackDialog, useRemoteLoopbackLink } from "@/components/conversation/remote-loopback-dialog"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { ScrollRootContext, threadMemory, useWindowTrimmer } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { Button } from "@/components/ui/button"
import { resolveOpenTarget } from "@/lib/file-refs"
import { dispatchAppRouteToMobileBridge } from "@/lib/nav-links"
import { shallowEqual, useHostHttp, useHostMirror, useHostTunnelManager } from "@/lib/kernel"
import type { AapChatController } from "@/lib/mobile-embed/aap-chat-controller"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"
import { didOlderHistoryAdvance, shouldAutoFillOlderHistory } from "@/lib/timeline/auto-fill"
import { isSharedDevice } from "@/lib/types/v3"
import { isOtherUserMessage, resolveMessageAuthorLabel, type ClientAuthorPlatform } from "@/lib/workbench/authors"
import { bytesOfReadResult } from "@/lib/workbench/file-preview-utils"
import { mimeOfPath } from "@/lib/workbench/file-lang"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { resolvePreviewOpenUrl } from "@/lib/workbench/preview-auth"
import { mergePreviewUrlWithSourcePath } from "@/lib/workbench/remote-loopback"
import { resolveDevicePath } from "@/lib/workbench/tree"

const AT_BOTTOM_PX = 48
const STICK_REENGAGE_PX = 8
// Preemptively fetch the next older page (~0.4 viewport before the top edge) so history arrives
// before the reader slams into the top rubber-band wall; native WebView defers prepending until
// any active drag/deceleration settles so mid-fling momentum is never interrupted.
const LOAD_OLDER_TOP_PX = 360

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

interface NativeScrollWindow extends Window {
  __aaExtraBottomInset?: number
  __aaSuppressScrollIntentUntil?: number
}

function extraBottomInset(): number {
  if (typeof window === "undefined") return 0
  const raw = (window as NativeScrollWindow).__aaExtraBottomInset
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0
}

function isNativeScrollTransitionActive(): boolean {
  if (typeof window === "undefined") return false
  const until = (window as NativeScrollWindow).__aaSuppressScrollIntentUntil
  return typeof until === "number" && performance.now() < until
}

function scroller(): HTMLElement {
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement
}

function distanceFromBottom(): number {
  const el = scroller()
  return Math.max(0, el.scrollHeight + extraBottomInset() - el.scrollTop - el.clientHeight)
}

export default function EmbedChatView({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { bridge, theme, chatController: controller } = useMobileEmbed()
  const hostHttp = useHostHttp()
  const tunnelManager = useHostTunnelManager()
  const { accountId, devices } = useHostMirror(
    (s) => ({ accountId: s.accountId, devices: s.devices }),
    shallowEqual
  )
  const [localPrefs] = useLocalPrefs(accountId ?? "mobile::native")
  const mobileControlServerUrl = accountId ? "/api/control" : null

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
  const deviceRecord = useMemo(
    () =>
      route.devices?.find((d) => d.id === deviceId) ??
      devices.find((d) => d.id === deviceId),
    [deviceId, devices, route.devices]
  )
  const sharedDevice = route.is_shared ?? Boolean(deviceRecord && isSharedDevice(deviceRecord))
  const sharedOwnerName = sharedDevice ? (route.shared_owner_name ?? deviceRecord?.owner_display_name ?? null) : null
  const deviceDisplayName = deviceRecord?.name ?? deviceId

  const openMobilePreviewLink = useCallback(
    async (
      preview: { preview_id: string; url: string; visibility: "public" | "private" },
      sourceUrl: string
    ) => {
      const merged = mergePreviewUrlWithSourcePath(preview.url, sourceUrl)
      const targetUrl =
        preview.visibility === "private"
          ? await resolvePreviewOpenUrl({
              preview,
              hostHttp,
              nextPath: merged.nextPath,
            }).catch(() => merged.displayUrl)
          : merged.displayUrl
      bridge.navOpenLink(targetUrl)
    },
    [bridge, hostHttp]
  )

  const remoteLoopback = useRemoteLoopbackLink({
    deviceName: deviceDisplayName,
    isLocalDevice: false,
    deviceOnline: true,
    serverUrl: mobileControlServerUrl,
    tunnelManager,
    tunnelDevice,
    onOpenOriginal: (url) => bridge.navOpenLink(url),
    onOpenPreview: openMobilePreviewLink,
    onNotifyExisting: (name) => toast.success(t("loopbackPrompt.openedExisting", { device: name })),
  })
  const sessionMetaId = state.session?.id
  const sessionMetaAgent = state.session?.agent
  const sessionMetaCwd = state.session?.cwd
  const sessionMetaTitle = state.session?.title

  const env = useMemo<ThreadEnv>(
    () => ({
      me: route.me ?? "",
      whoIs: (author, authorPlatform, authorUserId, authorName) =>
        resolveMessageAuthorLabel({
          author,
          authorPlatform,
          authorUserId,
          authorName,
          currentPlatform,
          myUserId: route.user_id ?? null,
          isSharedDevice: sharedDevice,
          sharedOwnerName,
          t,
        }),
      isOtherUser: (author, authorUserId) =>
        isOtherUserMessage({
          author,
          authorUserId,
          myUserId: route.user_id ?? null,
          isSharedDevice: sharedDevice,
        }),
      // Native iOS / Android hosts render the Liquid Glass ApprovalDock; the WebView thread only shows a compact waiting badge.
      approvals: "host",
      // Match Web v3 (`sessions/[deviceId]/[sessionId]/page.tsx`) and `streamdown/styles.css`:
      // Streamdown's opacity-only word fade (`sd-fadeIn`) stays active even under reduced motion,
      // while scrolling and sweep/positional animations still honor `theme.reduce_motion`.
      reduceMotion: false,
      imageSrc: (path, mime, _name, opts) => {
        const resolved = resolveDevicePath(path, sessionMetaCwd)
        if (deviceId && resolved) {
          if (bridge.transport === "ios") {
            const query = new URLSearchParams({ path: resolved })
            if (mime) query.set("mime", mime)
            if (opts?.cacheBust) {
              query.set("v", String(opts.cacheBust))
              query.set("reload", "1")
            }
            return `aa-app://device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
          }
          if (bridge.transport === "android-webmsg" || bridge.transport === "android-jsi") {
            const query = new URLSearchParams({ path: resolved })
            if (mime) query.set("mime", mime)
            if (opts?.cacheBust) {
              query.set("v", String(opts.cacheBust))
              query.set("reload", "1")
            }
            return `https://appassets.androidplatform.net/__aa/device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
          }
        }
        if (opts?.cacheBust) return ""
        return resolved ? (imageCacheRef.current.get(resolved) ?? "") : ""
      },
      loadImage: async (path, mime, opts) => {
        const resolved = resolveDevicePath(path, sessionMetaCwd)
        if (!resolved) return null
        if (deviceId) {
          if (bridge.transport === "ios") {
            const query = new URLSearchParams({ path: resolved })
            if (mime) query.set("mime", mime)
            if (opts?.force) {
              query.set("v", String(Date.now()))
              query.set("reload", "1")
            }
            return `aa-app://device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
          }
          if (bridge.transport === "android-webmsg" || bridge.transport === "android-jsi") {
            const query = new URLSearchParams({ path: resolved })
            if (mime) query.set("mime", mime)
            if (opts?.force) {
              query.set("v", String(Date.now()))
              query.set("reload", "1")
            }
            return `https://appassets.androidplatform.net/__aa/device-file/${encodeURIComponent(deviceId)}?${query.toString()}`
          }
        }
        if (opts?.force) {
          const prev = imageCacheRef.current.get(resolved)
          if (prev) {
            imageCacheRef.current.delete(resolved)
            URL.revokeObjectURL(prev)
          }
        } else {
          const cached = imageCacheRef.current.get(resolved)
          if (cached) return cached
        }
        if (!tunnelManager || !tunnelDevice) return null
        try {
          const res = await tunnelManager.readFile(tunnelDevice, resolved, { maxBytes: 8 * 1024 * 1024 })
          const bytes = bytesOfReadResult(res)
          const copy = new Uint8Array(bytes.byteLength)
          copy.set(bytes)
          const blob = new Blob([copy], { type: mime || mimeOfPath(resolved) || "image/png" })
          const url = URL.createObjectURL(blob)
          imageCacheRef.current.set(resolved, url)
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
        const resolved = resolveOpenTarget(target, sessionMetaCwd)
        if (resolved.kind === "app_route") {
          bridge.haptic("light")
          dispatchAppRouteToMobileBridge(bridge, resolved.route, {
            unsupportedMessage: t("nav.updateAppForLink"),
          })
        } else if (resolved.kind === "url") {
          remoteLoopback.openUrl(resolved.url)
        } else if (resolved.kind === "drive") {
          bridge.navOpenDrive(resolved.ref)
        } else if (deviceId && resolved.path) {
          bridge.navOpenFile(deviceId, resolved.path, resolved.line)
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
      exportContext:
        deviceId && sessionId && bridge.hasHostCapability("nav.export_context")
          ? () => {
              bridge.haptic("light")
              bridge.navExportContext(deviceId, sessionId)
            }
          : undefined,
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
      markdownControls: {
        table: { copy: true, download: false, fullscreen: false },
        code: true,
        mermaid: false,
        image: false,
      },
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
      theme,
      sharedDevice,
      sharedOwnerName,
      remoteLoopback.openUrl,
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
    queuedCount: 0,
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
              <div className="flex h-8 min-h-8 items-center justify-center">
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
              // Native iOS / Android hosts render the unified queued-message bar above the composer;
              // disable WebView's inline queued bubbles to avoid duplicate rendering (`6a2e873cd`).
              <Thread state={state} Item={DocumentItem} showQueued={false} detail={localPrefs.detail} />
            )}
          </div>
        </main>
        <RemoteLoopbackDialog
          target={remoteLoopback.pending}
          deviceName={deviceDisplayName}
          serverUrl={mobileControlServerUrl}
          opensInSideBrowser={false}
          onOpenChange={(open) => {
            if (!open) remoteLoopback.setPending(null)
          }}
          onStartForward={remoteLoopback.startForward}
          onOpenOriginal={(url) => bridge.navOpenLink(url)}
        />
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
  /**
   * When provided, `saved*ContentTop` values are offsets relative to the thread container's top
   * (`node.rect.top - container.rect.top`). Comparing two rects from the same layout snapshot makes
   * anchor deltas 100% invariant to iOS WKWebView top rubber-band overscroll and scrollTop clamping.
   */
  currentContainerViewportTop?: number | null
}): { delta: number; nextScrollTop: number } | null {
  const useContainerRelative =
    params.currentContainerViewportTop !== undefined && params.currentContainerViewportTop !== null
  const baseScrollTop = useContainerRelative ? Math.max(0, params.currentScrollTop) : params.currentScrollTop

  if (
    params.savedBlockContentTop !== undefined &&
    params.currentBlockViewportTop !== undefined &&
    params.currentBlockViewportTop !== null
  ) {
    const delta = useContainerRelative
      ? params.currentBlockViewportTop - params.currentContainerViewportTop! - params.savedBlockContentTop
      : computeContentTopDelta(
          params.savedBlockContentTop,
          params.currentScrollTop,
          params.currentBlockViewportTop
        )
    return { delta, nextScrollTop: Math.max(0, baseScrollTop + delta) }
  }
  if (params.currentTurnViewportTop !== null) {
    const delta = useContainerRelative
      ? params.currentTurnViewportTop - params.currentContainerViewportTop! - params.savedTurnContentTop
      : computeContentTopDelta(
          params.savedTurnContentTop,
          params.currentScrollTop,
          params.currentTurnViewportTop
        )
    return { delta, nextScrollTop: Math.max(0, baseScrollTop + delta) }
  }
  return null
}

export function shouldLeapBeforeSmoothScrollToEnd(
  distancePx: number,
  viewportHeightPx: number
): boolean {
  const safeViewport = Math.max(320, viewportHeightPx)
  return distancePx > Math.max(2400, safeViewport * 3.5)
}

/**
 * Detects when the browser automatically clamped `scrollTop` downward to the new `maxScrollTop`
 * because `scrollHeight` shrank (e.g., an unfolded prompt or step collapsed above the viewport).
 * Treating a shrink-clamp as a user scroll would wipe the saved anchor at `dist = 0` (bottom)
 * and leave the reader stranded at the bottom of the thread.
 */
export function isBrowserShrinkClamp(params: {
  prevScrollHeight: number
  currentScrollHeight: number
  prevScrollTop: number
  currentScrollTop: number
  clientHeight: number
  extraBottomInset?: number
}): boolean {
  if (!(params.prevScrollHeight > 0)) return false
  if (params.currentScrollHeight >= params.prevScrollHeight - 1) return false
  if (params.currentScrollTop >= params.prevScrollTop - 0.5) return false
  const extra = params.extraBottomInset ?? 0
  const maxScroll = Math.max(0, params.currentScrollHeight + extra - params.clientHeight)
  return Math.abs(params.currentScrollTop - maxScroll) <= 2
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
  const lastScrollHeightRef = useRef(0)
  const programmaticWindowRef = useRef<{ min: number; max: number; latest: number; at: number } | null>(null)
  const settlingRef = useRef(false)
  const touchStartXRef = useRef<number | null>(null)
  const touchStartYRef = useRef<number | null>(null)
  const isTouchActiveRef = useRef(false)
  const anchorRef = useRef<ScrollAnchor | null>(null)
  const anchorRafRef = useRef<number | null>(null)
  const prependCooldownUntilRef = useRef<number>(0)
  const postSnapRafRef = useRef<number | null>(null)
  const smoothScrollTokenRef = useRef(0)
  const smoothScrollingToEndRef = useRef(false)
  const smoothTargetHeightRef = useRef(0)
  const smoothCleanupRef = useRef<(() => void) | null>(null)
  const prevFirstSeqRef = useRef<{ sessionKey: string; seq: number | undefined }>({
    sessionKey: "",
    seq: undefined,
  })
  const autoFillRef = useRef<{
    sessionKey: string
    attempts: number
    stopped: boolean
    lastBefore: { messageCount: number; floorSeq?: number } | null
  }>({ sessionKey: "", attempts: 0, stopped: false, lastBefore: null })

  // Keep reactive inputs in a ref so `captureAnchor`, `settle`, `ResizeObserver`, and window
  // scroll/touch listeners stay referentially stable across inset updates and streaming chunks.
  const latestPropsRef = useRef({
    sessionKey,
    firstMessageSeq,
    loadingOlder,
    loaded,
    hasMore,
    stale,
    historyLoading,
    insetTop,
    reduceMotion,
  })
  latestPropsRef.current = {
    sessionKey,
    firstMessageSeq,
    loadingOlder,
    loaded,
    hasMore,
    stale,
    historyLoading,
    insetTop,
    reduceMotion,
  }

  const cancelAnchorCapture = useCallback(() => {
    if (anchorRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(anchorRafRef.current)
    }
    anchorRafRef.current = null
  }, [])

  const cancelSmoothTracking = useCallback(() => {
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

  const setStick = useCallback(
    (next: boolean) => {
      stickRef.current = next
      if (next) {
        cancelAnchorCapture()
        anchorRef.current = null
      }
      const el = scroller()
      if (el.dataset.stickToEnd !== (next ? "true" : "false")) {
        el.dataset.stickToEnd = next ? "true" : "false"
      }
    },
    [cancelAnchorCapture]
  )

  const writeScrollTop = useCallback((el: HTMLElement, nextTop: number) => {
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    const clamped = Math.max(0, Math.min(nextTop, maxScroll))
    el.scrollTop = clamped
    if (Math.abs(el.scrollTop - clamped) > 2) {
      window.scrollTo(0, clamped)
    }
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

  // Locate the first visible turn & leaf `[data-virtual-anchor]` in O(1) when the existing anchor
  // still spans the top edge (or is the very first turn while at the top / rubber-banding), falling
  // back to O(log N + log K) binary search across turns/blocks.
  // Offsets are stored relative to `contentRef.current`'s top rect so iOS top rubber-band overscroll
  // and `scrollTop` clamping can never corrupt the saved anchor position.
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
    const thresholdTop = latestPropsRef.current.insetTop
    const containerTop = container.getBoundingClientRect().top

    // O(1) fast path during continuous scrolling & top-edge rubber-banding: if the previously
    // captured anchor node is still connected and remains the first visible element crossing
    // `thresholdTop` (or is the first turn at the top of the thread), refresh its container-relative
    // offset directly without allocating NodeLists or running full-thread `querySelectorAll`.
    const existing = anchorRef.current
    if (existing && existing.node.isConnected) {
      const rect = existing.node.getBoundingClientRect()
      const viewportHeight = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800
      // If a turn-level anchor hydrated into a tall multi-segment turn, fall through to refine to
      // its leaf `[data-virtual-anchor]` so shifts above the reader inside the same turn compensate 1:1.
      const shouldRefineTallTurn = !existing.blockId && rect.height > viewportHeight * 0.6
      if (!shouldRefineTallTurn) {
        const turnEl = existing.blockId
          ? existing.node.closest<HTMLElement>("[data-turn-id]")
          : existing.node
        const isFirstTurnAtTop =
          turnEl !== null &&
          rect.top > thresholdTop + 2 &&
          !(turnEl.previousElementSibling?.matches("[data-turn-id]") ?? false)
        if ((rect.top <= thresholdTop + 2 || isFirstTurnAtTop) && rect.bottom > thresholdTop + 1) {
          if (existing.blockId) {
            anchorRef.current = {
              ...existing,
              turnContentTop: turnEl
                ? turnEl.getBoundingClientRect().top - containerTop
                : existing.turnContentTop,
              blockContentTop: rect.top - containerTop,
            }
          } else {
            anchorRef.current = {
              ...existing,
              turnContentTop: rect.top - containerTop,
            }
          }
          return
        }
      }
    }

    const turns = container.querySelectorAll<HTMLElement>("[data-turn-id]")
    const turnNode = findFirstVisibleByBinarySearch(turns, thresholdTop)
    if (!turnNode) {
      anchorRef.current = null
      return
    }
    const turnContentTop = turnNode.getBoundingClientRect().top - containerTop
    const blocks = turnNode.querySelectorAll<HTMLElement>("[data-virtual-anchor]")
    const block = findFirstVisibleByBinarySearch(blocks, thresholdTop)
    if (block && block.dataset.virtualAnchor) {
      anchorRef.current = {
        key: turnNode.dataset.turnId,
        turnContentTop,
        blockId: block.dataset.virtualAnchor,
        blockContentTop: block.getBoundingClientRect().top - containerTop,
        node: block,
      }
      return
    }
    anchorRef.current = {
      key: turnNode.dataset.turnId,
      turnContentTop,
      node: turnNode,
    }
  }, [contentRef])

  const requestLoadOlderWithAnchor = useCallback(() => {
    cancelSmoothTracking()
    setStick(false)
    captureAnchor()
    controller.requestLoadOlder()
  }, [cancelSmoothTracking, captureAnchor, controller, setStick])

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

  const scrollToEnd = useCallback(
    (smooth: boolean) => {
      const el = scroller()
      cancelAnchorCapture()
      cancelSmoothTracking()
      setStick(true)

      const useSmooth = smooth && !latestPropsRef.current.reduceMotion
      const initialDist = distanceFromBottom()
      const nativeBottomOverhang = extraBottomInset()
      if (!useSmooth || initialDist <= 2) {
        if (nativeBottomOverhang <= 0) {
          writeScrollTop(el, el.scrollHeight)
        }
        report()
        return
      }
      // When native UIKit owns a dynamic keyboard/composer `scrollView.contentInset.bottom` overhang
      // and we are within normal smooth-scroll range, native `setContentOffset` smoothly lands at
      // the true bottom (`contentSize.height + contentInset.bottom - bounds.height`) so JS never
      // fights or clamps against the UIKit overhang.
      if (nativeBottomOverhang > 0 && !shouldLeapBeforeSmoothScrollToEnd(initialDist, el.clientHeight)) {
        report()
        return
      }

      const token = ++smoothScrollTokenRef.current
      smoothScrollingToEndRef.current = true
      let leapRafId: number | null = null
      let idleTimer: ReturnType<typeof setTimeout> | null = null
      let safetyTimer: ReturnType<typeof setTimeout> | null = null

      const clearTimers = () => {
        if (leapRafId !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(leapRafId)
          leapRafId = null
        }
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
        idleTimer = setTimeout(finish, 140)
      }

      const cleanup = () => {
        clearTimers()
        window.removeEventListener("scrollend", finish)
        window.removeEventListener("scroll", onScrollIdle)
      }

      const finish = () => {
        if (smoothScrollTokenRef.current !== token) return
        smoothScrollingToEndRef.current = false
        cleanup()
        smoothCleanupRef.current = null
        if (!stickRef.current) return
        const currentEl = scroller()
        if (distanceFromBottom() > 1 && extraBottomInset() <= 0) {
          writeScrollTop(currentEl, currentEl.scrollHeight)
        }
        report()
        // One post-landing verification frame in case newly hydrated bottom turns expanded height.
        if (typeof requestAnimationFrame === "function") {
          if (postSnapRafRef.current !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(postSnapRafRef.current)
          }
          postSnapRafRef.current = requestAnimationFrame(() => {
            postSnapRafRef.current = null
            if (!stickRef.current || smoothScrollingToEndRef.current) return
            const lateEl = scroller()
            if (distanceFromBottom() > 1 && extraBottomInset() <= 0) {
              writeScrollTop(lateEl, lateEl.scrollHeight)
            }
            report()
          })
        }
      }

      smoothCleanupRef.current = cleanup

      const launchSmoothGlide = () => {
        if (smoothScrollTokenRef.current !== token || !stickRef.current) return
        const targetEl = scroller()
        smoothTargetHeightRef.current = targetEl.scrollHeight
        window.addEventListener("scrollend", finish, { once: true })
        window.addEventListener("scroll", onScrollIdle, { passive: true })
        window.scrollTo({ top: targetEl.scrollHeight, behavior: "smooth" })
        idleTimer = setTimeout(finish, 240)
        safetyTimer = setTimeout(finish, 1800)
      }

      if (
        shouldLeapBeforeSmoothScrollToEnd(initialDist, el.clientHeight) &&
        typeof requestAnimationFrame === "function"
      ) {
        // When scrolled many screens above the bottom, skip hydrating dozens of intermediate turns
        // by leaping into the bottom hydration band (~2.2 viewports above bottom), letting bottom
        // LazyTurns measure on the next frame, and then smoothly gliding to the true bottom.
        const leapTop = Math.max(0, el.scrollHeight - el.clientHeight * 2.2)
        writeScrollTop(el, leapTop)
        leapRafId = requestAnimationFrame(() => {
          leapRafId = null
          launchSmoothGlide()
        })
      } else {
        launchSmoothGlide()
      }
    },
    [cancelAnchorCapture, cancelSmoothTracking, report, setStick, writeScrollTop]
  )

  const onUserScrollUpIntent = useCallback(() => {
    programmaticWindowRef.current = null
    if (smoothScrollingToEndRef.current) {
      cancelSmoothTracking()
    }
    if (stickRef.current) {
      setStick(false)
      captureAnchor()
    }
  }, [cancelSmoothTracking, captureAnchor, setStick])

  const settle = useCallback(() => {
    if (settlingRef.current) return
    settlingRef.current = true
    try {
      cancelAnchorCapture()
      const el = scroller()
      const container = contentRef.current
      if (container && container.clientWidth > 0) {
        threadMemory.syncContainerWidth(container.clientWidth)
      }
      const dist = distanceFromBottom()
      const props = latestPropsRef.current
      const nativeOverhang = extraBottomInset()

      const shrinkClamped = isBrowserShrinkClamp({
        prevScrollHeight: lastScrollHeightRef.current,
        currentScrollHeight: el.scrollHeight,
        prevScrollTop: lastScrollTopRef.current,
        currentScrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        extraBottomInset: nativeOverhang,
      })

      // Respect compositor/inertial upward scroll that happened before JS `onScroll` fired —
      // unless the decrease was only the browser auto-clamping `scrollTop` after content shrank.
      if (
        !shrinkClamped &&
        stickRef.current &&
        !smoothScrollingToEndRef.current &&
        !isNativeScrollTransitionActive() &&
        dist > 2 &&
        el.scrollTop < lastScrollTopRef.current - 1
      ) {
        setStick(false)
        lastScrollTopRef.current = el.scrollTop
      }

      const prevFirst = prevFirstSeqRef.current
      const didPrependOlder =
        prevFirst.sessionKey === props.sessionKey &&
        prevFirst.seq !== undefined &&
        props.firstMessageSeq !== undefined &&
        props.firstMessageSeq < prevFirst.seq
      prevFirstSeqRef.current = { sessionKey: props.sessionKey, seq: props.firstMessageSeq }

      if (stickRef.current) {
        if (smoothScrollingToEndRef.current) {
          if (nativeOverhang <= 0 && el.scrollHeight > smoothTargetHeightRef.current + 1) {
            smoothTargetHeightRef.current = el.scrollHeight
            window.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
          }
          lastScrollHeightRef.current = el.scrollHeight
          return
        }
        if (isNativeScrollTransitionActive()) {
          lastScrollHeightRef.current = el.scrollHeight
          return
        }
        // When UIKit owns an active keyboard/composer `contentInset.bottom` overhang, native
        // `contentSize` KVO keeps `contentOffset.y` glued to the true bottom above the composer;
        // calling `window.scrollTo(0, el.scrollHeight)` here would clamp and snap upward by `-overhang`.
        if (nativeOverhang > 0) {
          lastScrollTopRef.current = el.scrollTop
          lastScrollHeightRef.current = el.scrollHeight
        } else if (dist > 1) {
          writeScrollTop(el, el.scrollHeight)
        } else {
          lastScrollTopRef.current = el.scrollTop
          lastScrollHeightRef.current = el.scrollHeight
        }
      } else {
        if (anchorRef.current) {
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

          const containerTop = container ? container.getBoundingClientRect().top : null
          const effectiveScrollTop = shrinkClamped ? lastScrollTopRef.current : el.scrollTop
          const resolved = resolveAnchoredScrollTarget({
            currentScrollTop: effectiveScrollTop,
            savedTurnContentTop: a.turnContentTop,
            currentTurnViewportTop: turnNode ? turnNode.getBoundingClientRect().top : null,
            savedBlockContentTop: a.blockContentTop,
            currentBlockViewportTop: blockNode ? blockNode.getBoundingClientRect().top : null,
            currentContainerViewportTop: containerTop,
          })

          const minDelta = isTouchActiveRef.current && !didPrependOlder ? 2 : 1
          if (resolved && Math.abs(resolved.delta) >= minDelta) {
            writeScrollTop(el, resolved.nextScrollTop)
            if (didPrependOlder) {
              prependCooldownUntilRef.current =
                typeof performance !== "undefined" ? performance.now() + 280 : 0
            }
          } else if (shrinkClamped) {
            lastScrollTopRef.current = el.scrollTop
          }
          lastScrollHeightRef.current = el.scrollHeight
          // Right after `didPrependOlder`, keep `anchorRef` pinned to the pre-prepend reading anchor
          // node (refreshed to its post-prepend container-relative offset) instead of letting
          // `captureAnchor()` climb upward into a newly prepended turn above the seam. That way ANY
          // delayed height settlement inside newly prepended turns (images, code highlight, folding)
          // shifts the seam anchor strictly above the reader and compensates 1:1.
          if (didPrependOlder && container && turnNode && turnNode.isConnected) {
            const refreshedContainerTop = container.getBoundingClientRect().top
            const refreshedTurnTop = turnNode.getBoundingClientRect().top - refreshedContainerTop
            if (a.blockId && blockNode && blockNode.isConnected) {
              anchorRef.current = {
                key: a.key,
                turnContentTop: refreshedTurnTop,
                blockId: a.blockId,
                blockContentTop: blockNode.getBoundingClientRect().top - refreshedContainerTop,
                node: blockNode,
              }
            } else {
              anchorRef.current = {
                key: a.key,
                turnContentTop: refreshedTurnTop,
                node: turnNode,
              }
            }
          } else {
            // ALWAYS refresh the anchor immediately after compensating (1:1 with Web v3 MessageScroller):
            // ResizeObserver runs right after useLayoutEffect in the same frame; skipping captureAnchor()
            // would leave stale pre-prepend offsets and re-apply +delta repeatedly straight to the bottom.
            captureAnchor()
          }
        } else {
          lastScrollHeightRef.current = el.scrollHeight
          captureAnchor()
        }
      }
      report()

      // Mirror Web v3 `shouldAutoFillOlderHistory` + `didOlderHistoryAdvance`:
      // Only auto-fetch older pages on initial entry (while sticking to bottom) when the loaded turns
      // genuinely cannot fill one viewport — never fire while the user is manually scrolling.
      const af = autoFillRef.current
      if (af.sessionKey !== props.sessionKey) {
        autoFillRef.current = {
          sessionKey: props.sessionKey,
          attempts: 0,
          stopped: false,
          lastBefore: null,
        }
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
        props.loaded &&
        stickRef.current &&
        shouldAutoFillOlderHistory({
          hasMore: snap.has_more,
          loadingOlder: snap.loadingOlder,
          connecting: !props.loaded,
          historyLoading: props.historyLoading,
          offline: props.stale,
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
    } finally {
      settlingRef.current = false
    }
  }, [
    cancelAnchorCapture,
    captureAnchor,
    contentRef,
    controller,
    report,
    setStick,
    writeScrollTop,
  ])

  // Only reset scroll position & remembered turn heights when switching to a different conversation —
  // never on in-session watch reconnect `epoch` bumps (1:1 with Web v3 `MessageScroller`).
  // Registered BEFORE `settle()` so switching sessions resets `threadMemory` and `stickRef` first.
  useLayoutEffect(() => {
    threadMemory.reset(sessionKey)
    cancelSmoothTracking()
    programmaticWindowRef.current = null
    setStick(true)
    const el = scroller()
    writeScrollTop(el, el.scrollHeight)
  }, [cancelSmoothTracking, sessionKey, setStick, writeScrollTop])

  useEffect(() => {
    const scope = sessionKey
    return () => {
      threadMemory.releaseScope(scope)
    }
  }, [sessionKey])

  useLayoutEffect(() => {
    settle()
  }, [settle, messagesRef, outgoingRef, queuedCount, loadingOlder, loaded, hasMore, stale, epoch])

  // Run `settle()` SYNCHRONOUSLY inside `ResizeObserver` (1:1 with Web v3 `MessageScroller`):
  // ResizeObserver fires after layout and BEFORE browser paint, so anchor scroll compensation
  // lands in the exact same frame with zero 1-frame jump/flash.
  useEffect(() => {
    const el = contentRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => {
      settle()
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
    }
  }, [contentRef, settle])

  useEffect(() => {
    const onTouchStart = (e: TouchEvent) => {
      isTouchActiveRef.current = true
      prependCooldownUntilRef.current = 0
      programmaticWindowRef.current = null
      // Touching the WebView thread directly while a smooth scroll-to-bottom is in flight catches
      // and halts the scroll where the user tapped (tapping native's bottom pill hits chromeLayer, not window).
      if (smoothScrollingToEndRef.current) {
        cancelSmoothTracking()
        setStick(false)
        captureAnchor()
      }
      touchStartXRef.current = e.touches.length === 1 ? (e.touches[0]?.clientX ?? null) : null
      touchStartYRef.current = e.touches.length === 1 ? (e.touches[0]?.clientY ?? null) : null
    }
    const onTouchEnd = () => {
      isTouchActiveRef.current = false
      touchStartXRef.current = null
      touchStartYRef.current = null
    }
    const onTouchMove = (e: TouchEvent) => {
      if (bridge.isHorizontalGestureLocked()) return
      const touch = e.touches.length === 1 ? e.touches[0] : undefined
      if (touch && touchStartYRef.current !== null) {
        const dy = touch.clientY - touchStartYRef.current
        const dx = touchStartXRef.current !== null ? touch.clientX - touchStartXRef.current : 0
        if (dy > 4 && Math.abs(dy) >= Math.abs(dx)) {
          // Finger dragging downward = scrolling upward away from the bottom; unlock & anchor immediately.
          onUserScrollUpIntent()
        }
      }
    }
    const onWheel = (e: WheelEvent) => {
      prependCooldownUntilRef.current = 0
      if (e.deltaY < 0) {
        onUserScrollUpIntent()
      }
    }
    const onScroll = () => {
      const el = scroller()
      const curTop = el.scrollTop
      const prevTop = lastScrollTopRef.current
      const dist = distanceFromBottom()
      const now = typeof performance !== "undefined" ? performance.now() : 0
      const nativeOverhang = extraBottomInset()

      // If `scrollHeight` just shrank and the browser auto-clamped `scrollTop` down to the new
      // `maxScrollTop`, do NOT treat the clamp as a user scroll or overwrite `anchorRef` / `lastScrollTopRef`
      // before `settle()` runs — keep pinned when sticking, or compensate from pre-clamp `lastScrollTopRef`.
      if (
        !smoothScrollingToEndRef.current &&
        isBrowserShrinkClamp({
          prevScrollHeight: lastScrollHeightRef.current,
          currentScrollHeight: el.scrollHeight,
          prevScrollTop: prevTop,
          currentScrollTop: curTop,
          clientHeight: el.clientHeight,
          extraBottomInset: nativeOverhang,
        })
      ) {
        programmaticWindowRef.current = null
        if (stickRef.current) {
          lastScrollTopRef.current = curTop
          lastScrollHeightRef.current = el.scrollHeight
          if (!isNativeScrollTransitionActive()) {
            bridge.reportScrollState(dist <= AT_BOTTOM_PX, dist)
          }
          return
        }
        settle()
        return
      }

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

      const suppressIntent = isNativeScrollTransitionActive()
      if (!isProgrammatic && !smoothScrollingToEndRef.current && !suppressIntent) {
        const scrolledUp = curTop < prevTop - 0.5
        const scrolledDown = curTop > prevTop + 0.5
        if (scrolledUp && dist > 1) {
          setStick(false)
        } else if (scrolledDown && curTop > 16 && dist <= STICK_REENGAGE_PX && now >= prependCooldownUntilRef.current) {
          setStick(true)
        } else if (dist > AT_BOTTOM_PX) {
          setStick(false)
        }
      }

      if (!suppressIntent) {
        bridge.reportScrollState(dist <= AT_BOTTOM_PX, dist)
      }

      const props = latestPropsRef.current
      if (
        !isProgrammatic &&
        !smoothScrollingToEndRef.current &&
        !suppressIntent &&
        !stickRef.current &&
        !props.loadingOlder &&
        props.hasMore &&
        !props.stale &&
        now >= prependCooldownUntilRef.current &&
        curTop < prevTop - 0.5 &&
        curTop <= LOAD_OLDER_TOP_PX
      ) {
        captureAnchor()
        controller.requestLoadOlder()
      } else if (!isProgrammatic && !stickRef.current && !smoothScrollingToEndRef.current && !suppressIntent) {
        if (!anchorRef.current) {
          cancelAnchorCapture()
          captureAnchor()
        } else {
          scheduleAnchorCapture()
        }
      }
    }
    window.addEventListener("touchstart", onTouchStart, { passive: true })
    window.addEventListener("touchend", onTouchEnd, { passive: true })
    window.addEventListener("touchcancel", onTouchEnd, { passive: true })
    window.addEventListener("touchmove", onTouchMove, { passive: true })
    window.addEventListener("wheel", onWheel, { passive: true })
    window.addEventListener("scroll", onScroll, { passive: true })
    window.addEventListener("resize", settle)
    return () => {
      window.removeEventListener("touchstart", onTouchStart)
      window.removeEventListener("touchend", onTouchEnd)
      window.removeEventListener("touchcancel", onTouchEnd)
      window.removeEventListener("touchmove", onTouchMove)
      window.removeEventListener("wheel", onWheel)
      window.removeEventListener("scroll", onScroll)
      window.removeEventListener("resize", settle)
      cancelAnchorCapture()
      cancelSmoothTracking()
    }
  }, [
    bridge,
    cancelAnchorCapture,
    cancelSmoothTracking,
    captureAnchor,
    controller,
    onUserScrollUpIntent,
    scheduleAnchorCapture,
    setStick,
    settle,
  ])

  useEffect(
    () =>
      bridge.on("chrome.route", (msg) => {
        if (msg.kind === "chat") {
          report()
        }
      }),
    [bridge, report]
  )

  useEffect(
    () =>
      bridge.on("scroll", (msg) => {
        if (msg.to === "bottom") {
          scrollToEnd(true)
        } else {
          cancelSmoothTracking()
          setStick(false)
          window.scrollTo({
            top: 0,
            behavior: latestPropsRef.current.reduceMotion ? "auto" : "smooth",
          })
        }
      }),
    [bridge, cancelSmoothTracking, scrollToEnd, setStick]
  )

  return requestLoadOlderWithAnchor
}
