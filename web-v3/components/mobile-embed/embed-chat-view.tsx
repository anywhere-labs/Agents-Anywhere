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
import { resolveMessageAuthorLabel, type ClientAuthorPlatform } from "@/lib/workbench/authors"
import { bytesOfReadResult } from "@/lib/workbench/file-preview-utils"
import { mimeOfPath } from "@/lib/workbench/file-lang"

const AT_BOTTOM_PX = 48
const STICK_REENGAGE_PX = 8
const LOAD_OLDER_PX = 480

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
  const { tunnelManager } = useWorkbench()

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
      sessionMeta: state.session
        ? {
            id: state.session.id,
            agent: state.session.agent,
            cwd: state.session.cwd,
            title: state.session.title,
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
      state.session,
      t,
      theme.reduce_motion,
      tunnelDevice,
      tunnelManager,
    ]
  )

  useWindowTrimmer(controller.store, documentRoot)
  const contentRef = useRef<HTMLDivElement>(null)
  useDocumentChatScroller({
    bridge,
    controller,
    contentRef,
    epoch: state.epoch,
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
            {state.loadingOlder && (
              <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <LoaderCircleIcon className="size-3.5 animate-spin" />
                {t("conv.loadingOlder")}
              </p>
            )}
            {!state.loadingOlder &&
              state.has_more &&
              !meta.stale &&
              state.messages.length > 0 && (
                <div className="flex justify-center">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => controller.requestLoadOlder()}
                  >
                    {t("conv.loadOlder")}
                  </Button>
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
              <Thread state={state} Item={DocumentItem} showQueued />
            )}
          </div>
        </main>
      </ScrollRootContext.Provider>
    </ThreadEnvContext.Provider>
  )
}

function useDocumentChatScroller({
  bridge,
  controller,
  contentRef,
  epoch,
  insetTop,
  reduceMotion,
}: {
  bridge: ReturnType<typeof useMobileEmbed>["bridge"]
  controller: AapChatController
  contentRef: React.RefObject<HTMLDivElement | null>
  epoch: number
  insetTop: number
  reduceMotion: boolean
}) {
  const stickRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const touchStartYRef = useRef<number | null>(null)
  const anchorRef = useRef<{ id: string; top: number } | null>(null)
  const smoothUntilRef = useRef(0)

  const setStick = useCallback((next: boolean) => {
    stickRef.current = next
    const el = scroller()
    el.dataset.stickToEnd = next ? "true" : "false"
  }, [])

  const captureAnchor = useCallback(() => {
    anchorRef.current = null
    for (const el of document.querySelectorAll<HTMLElement>("[data-turn-id]")) {
      const rect = el.getBoundingClientRect()
      if (rect.bottom > insetTop) {
        anchorRef.current = { id: el.dataset.turnId!, top: rect.top }
        return
      }
    }
  }, [insetTop])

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
    }
  }, [])

  const settle = useCallback(() => {
    if (stickRef.current) {
      if (distanceFromBottom() > 1 && performance.now() > smoothUntilRef.current) {
        toBottom(false)
      }
    } else if (anchorRef.current) {
      const el = document.querySelector<HTMLElement>(
        `[data-turn-id="${CSS.escape(anchorRef.current.id)}"]`
      )
      if (el) {
        const delta = el.getBoundingClientRect().top - anchorRef.current.top
        if (Math.abs(delta) >= 1) window.scrollBy(0, delta)
      }
    }
    captureAnchor()
    report()
    const el = scroller()
    if (el.scrollHeight <= el.clientHeight + LOAD_OLDER_PX) {
      controller.requestLoadOlder()
    }
  }, [captureAnchor, controller, report, toBottom])

  useLayoutEffect(() => {
    settle()
  })

  useLayoutEffect(() => {
    setStick(true)
    toBottom(false)
    lastScrollTopRef.current = scroller().scrollTop
  }, [epoch, setStick, toBottom])

  useEffect(() => {
    const el = contentRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => settle())
    ro.observe(el)
    return () => ro.disconnect()
  }, [contentRef, settle])

  useEffect(() => {
    let raf = 0
    const onTouchStart = (e: TouchEvent) => {
      touchStartYRef.current = e.touches[0]?.clientY ?? null
    }
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY
      if (y !== undefined && touchStartYRef.current !== null && y - touchStartYRef.current > 4) {
        // Finger dragging downward = scrolling upward away from the bottom; unlock immediately.
        smoothUntilRef.current = 0
        setStick(false)
      }
    }
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        smoothUntilRef.current = 0
        setStick(false)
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
        captureAnchor()
        bridge.reportScrollState(dist <= AT_BOTTOM_PX, dist)
        if (top < LOAD_OLDER_PX) {
          controller.requestLoadOlder()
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
    }
  }, [bridge, captureAnchor, controller, setStick, settle])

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
}
