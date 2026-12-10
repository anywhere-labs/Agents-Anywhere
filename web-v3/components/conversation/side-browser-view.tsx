"use client"

// Embedded Side Browser tab — works on both Desktop (Electron native `WebContentsView`)
// and Web (`<iframe>` with viewport presets, history stack, and FRP preview auth-code support).
//
// Blank start page lists:
//   1. Real TCP listening ports discovered on the active device within a configurable port range.
//   2. Manually opened FRP port previews (with inline quick-forward form and live status watch).

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ClockIcon,
  Code2Icon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  HomeIcon,
  LoaderCircleIcon,
  LockIcon,
  MonitorIcon,
  PlugZapIcon,
  PlusIcon,
  RadioIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  SmartphoneIcon,
  TabletIcon,
  Trash2Icon,
  WifiOffIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import type {
  DeviceTunnelManager,
  ListeningPortInfo,
  PreviewInfo,
} from "@/lib/mesh/device-tunnel"
import {
  getDesktopBridge,
  isDesktopApp,
  type SideBrowserBounds,
  type SideBrowserTabState,
  type SideBrowserViewportPreset,
} from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord } from "@/lib/types/v3"
import { guardImeFormEnter } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { classifyBrowserError } from "@/lib/workbench/browser-errors"
import {
  DEFAULT_PORT_RANGE,
  PORT_RANGE_PRESETS,
  readSavedPortRange,
  validatePortRange,
  writeSavedPortRange,
  type PortRange,
} from "@/lib/workbench/port-range"
import { resolvePreviewOpenUrl } from "@/lib/workbench/preview-auth"
import {
  buildPreviewUrlWithPath,
  displayBrowserHost,
  extractLoopbackPort,
  findMatchingPreviewForUrl,
  normalizeSideBrowserUrl,
  stripEphemeralPreviewAuth,
} from "@/lib/workbench/side-browser-url"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

interface WebHistoryEntry {
  displayUrl: string
  loadUrl: string
  title?: string
  /** False when this navigation was applied from a remote sync or automatic loopback->FRP projection. */
  emitSync?: boolean
}

const OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="dialog-popup"]',
  '[data-slot="alert-dialog-popup"]',
  '[data-slot="sheet-popup"]',
  '[data-slot="drawer-popup"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="select-content"]',
  '[data-slot="command-dialog"]',
].join(",")

function hasActiveDomOverlay(): boolean {
  if (typeof document === "undefined") return false
  if (document.body.style.cursor === "col-resize") return true
  const nodes = document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)
  for (const el of nodes) {
    if (el.getAttribute("aria-hidden") === "true") continue
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return true
  }
  return false
}

function measureBounds(el: HTMLElement | null): SideBrowserBounds | null {
  if (!el) return null
  const rect = el.getBoundingClientRect()
  if (rect.width < 10 || rect.height < 10) return null
  return {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
  }
}

function isUnsupportedPortScanError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (code === "method_not_found") return true
  const msg = err instanceof Error ? err.message : String(err)
  return /method_not_found|list_ports/i.test(msg)
}

export function SideBrowserView({
  tabId,
  initialUrl,
  active = true,
  reloadNonce = 0,
  tunnelManager,
  device,
  deviceName,
  onMetaChange,
  onOpenNewTab,
  className,
}: {
  tabId: string
  initialUrl?: string
  active?: boolean
  reloadNonce?: number
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  /** Optional display name of the target device (shown in remote loopback port-forward guidance). */
  deviceName?: string
  onMetaChange?: (patch: { url?: string; title?: string }) => void
  onOpenNewTab?: (url: string) => void
  className?: string
}) {
  const { t } = useI18n()
  const { activeAccount, desktopState, getFreshAccessToken, isLocalDevice } = useWorkbench()
  const bridge = getDesktopBridge()
  const browserApi = bridge?.browser ?? null
  const isNativeDesktop = Boolean(browserApi)
  const isLocal = Boolean(device && isLocalDevice(device.id))
  const online = device?.presence === "online"
  const canOpenDirectLocal = isNativeDesktop && isLocal
  const frpAvailable = Boolean(
    device &&
      online &&
      activeAccount &&
      (!isLocal || !isDesktopApp() || desktopState?.status?.online)
  )
  const initialSanitizedUrl = stripEphemeralPreviewAuth(initialUrl) ?? ""
  const initialIsRemoteLoopback =
    !canOpenDirectLocal && Boolean(initialSanitizedUrl && extractLoopbackPort(initialSanitizedUrl))

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const onMetaRef = useRef(onMetaChange)
  const onOpenNewTabRef = useRef(onOpenNewTab)
  const lastSyncedUrlRef = useRef<string>(initialSanitizedUrl)
  const suppressNativeSyncRef = useRef<boolean>(false)
  const autoOpenedLoopbackKeyRef = useRef<string>("")
  const authedPreviewOriginKeyRef = useRef<string>("")
  useEffect(() => {
    onMetaRef.current = onMetaChange
    onOpenNewTabRef.current = onOpenNewTab
  }, [onMetaChange, onOpenNewTab])

  // When a non-local viewer receives a synced loopback URL (`localhost` / `127.0.0.1` / `[::1]`),
  // hold it here instead of blindly hitting the viewer's own localhost: auto-open via an existing
  // active FRP preview on the target device, or guide the user to enable port forwarding in 1 click.
  const [remoteLoopbackUrl, setRemoteLoopbackUrl] = useState<string | null>(() =>
    initialIsRemoteLoopback ? initialSanitizedUrl : null
  )
  const [autoForwardError, setAutoForwardError] = useState<string | null>(null)

  // ── Desktop Native State ──
  const [nativeState, setNativeState] = useState<SideBrowserTabState>({
    tabId,
    url: initialIsRemoteLoopback ? "" : initialSanitizedUrl,
    title: "",
    faviconUrl: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    devToolsOpen: false,
    lastError: null,
  })
  const [occluded, setOccluded] = useState(false)
  const [frozenSnapshot, setFrozenSnapshot] = useState<string | null>(null)

  // ── Web Iframe State ──
  const [webHistory, setWebHistory] = useState<{
    entries: WebHistoryEntry[]
    index: number
  }>(() => {
    if (isNativeDesktop || !initialSanitizedUrl || initialIsRemoteLoopback) {
      return { entries: [], index: -1 }
    }
    try {
      const normalized = normalizeSideBrowserUrl(initialSanitizedUrl)
      if (normalized === "about:blank") return { entries: [], index: -1 }
      return {
        entries: [{ displayUrl: normalized, loadUrl: normalized, emitSync: false }],
        index: 0,
      }
    } catch {
      return { entries: [], index: -1 }
    }
  })
  const [iframeKey, setIframeKey] = useState(0)
  const [webLoading, setWebLoading] = useState(
    () => !isNativeDesktop && Boolean(initialSanitizedUrl) && !initialIsRemoteLoopback
  )
  const prevReloadNonceRef = useRef(reloadNonce)

  // ── Shared Chrome State ──
  const remoteLoopbackTarget = useMemo(
    () => (remoteLoopbackUrl ? extractLoopbackPort(remoteLoopbackUrl) : null),
    [remoteLoopbackUrl]
  )
  const showingLoopbackGuidance = Boolean(remoteLoopbackUrl && remoteLoopbackTarget)
  const currentWebEntry =
    webHistory.index >= 0 ? (webHistory.entries[webHistory.index] ?? null) : null
  const activeDisplayUrl = showingLoopbackGuidance
    ? (remoteLoopbackUrl ?? "")
    : isNativeDesktop
      ? nativeState.url === "about:blank"
        ? ""
        : nativeState.url
      : (currentWebEntry?.displayUrl ?? "")
  const activeLoading = isNativeDesktop ? nativeState.loading : webLoading
  const canGoBack = isNativeDesktop ? nativeState.canGoBack : webHistory.index > 0
  const canGoForward = isNativeDesktop
    ? nativeState.canGoForward
    : webHistory.index >= 0 && webHistory.index < webHistory.entries.length - 1
  const hasLoadedPage =
    !showingLoopbackGuidance && Boolean(activeDisplayUrl && activeDisplayUrl !== "about:blank")
  const hasLoadError = Boolean(
    isNativeDesktop && hasLoadedPage && nativeState.lastError && !nativeState.loading
  )

  const [addressInput, setAddressInput] = useState(initialSanitizedUrl)
  const [inputError, setInputError] = useState<string | null>(null)
  const [viewportPreset, setViewportPreset] = useState<SideBrowserViewportPreset>("responsive")

  // ── Start-Page Data: Real Listening Ports & Active FRP Previews ──
  const [portRange, setPortRange] = useState<PortRange>(() => readSavedPortRange())
  const [showPortRange, setShowPortRange] = useState(false)
  const [minPortDraft, setMinPortDraft] = useState(() => String(readSavedPortRange().min))
  const [maxPortDraft, setMaxPortDraft] = useState(() => String(readSavedPortRange().max))
  const [listeningPorts, setListeningPorts] = useState<ListeningPortInfo[]>([])
  const [portsLoading, setPortsLoading] = useState(false)
  const [portsError, setPortsError] = useState<string | null>(null)
  const [portsUnsupported, setPortsUnsupported] = useState(false)

  const [activePreviews, setActivePreviews] = useState<PreviewInfo[]>([])
  const [previewsLoading, setPreviewsLoading] = useState(frpAvailable)
  const [previewsError, setPreviewsError] = useState<string | null>(null)
  const [connectingPort, setConnectingPort] = useState<number | null>(null)
  const [openingPreviewId, setOpeningPreviewId] = useState<string | null>(null)
  const [forwardingPort, setForwardingPort] = useState<number | null>(null)
  const [showAddFrp, setShowAddFrp] = useState(false)
  const [frpPortInput, setFrpPortInput] = useState("")
  const [frpTitleInput, setFrpTitleInput] = useState("")
  const [frpVisibility, setFrpVisibility] = useState<"private" | "public">("private")
  const [frpSubmitting, setFrpSubmitting] = useState(false)

  const previewByPort = useMemo(() => {
    const map = new Map<number, PreviewInfo>()
    for (const p of activePreviews) {
      if (p.status !== "closed" && !map.has(p.local_port)) {
        map.set(p.local_port, p)
      }
    }
    return map
  }, [activePreviews])

  // Sync Web tab metadata when history index changes (skipping remote-applied or auto-FRP entries to avoid echo loops).
  const webHistoryMountedRef = useRef(false)
  useEffect(() => {
    if (isNativeDesktop) return
    if (showingLoopbackGuidance) {
      if (document.activeElement !== inputRef.current) {
        setAddressInput(remoteLoopbackUrl ?? "")
      }
      return
    }
    if (document.activeElement !== inputRef.current) {
      setAddressInput(currentWebEntry?.displayUrl ?? "")
    }
    if (!webHistoryMountedRef.current) {
      webHistoryMountedRef.current = true
      return
    }
    if (currentWebEntry?.emitSync === false) return
    const cleanUrl = stripEphemeralPreviewAuth(currentWebEntry?.displayUrl) ?? ""
    if (cleanUrl === lastSyncedUrlRef.current) return
    lastSyncedUrlRef.current = cleanUrl
    onMetaRef.current?.(
      cleanUrl
        ? {
            url: cleanUrl,
            title: currentWebEntry?.title || displayBrowserHost(cleanUrl),
          }
        : { url: "", title: "" }
    )
  }, [currentWebEntry, isNativeDesktop, remoteLoopbackUrl, showingLoopbackGuidance])

  // Safety timeout for iframe loading spinner (in case target refuses framing and never fires onLoad cleanly).
  useEffect(() => {
    if (isNativeDesktop || !webLoading) return
    const timer = window.setTimeout(() => setWebLoading(false), 10_000)
    return () => window.clearTimeout(timer)
  }, [iframeKey, isNativeDesktop, webLoading])

  // Respond to external tab context-menu reload on Web.
  useEffect(() => {
    if (isNativeDesktop) return
    if (reloadNonce === prevReloadNonceRef.current) return
    prevReloadNonceRef.current = reloadNonce
    if (currentWebEntry) {
      setWebLoading(true)
      setIframeKey((k) => k + 1)
    }
  }, [currentWebEntry, isNativeDesktop, reloadNonce])

  // Load real listening ports from Connector when showing the start page.
  const loadListeningPorts = useCallback(
    async (range: PortRange = portRange) => {
      if (!tunnelManager || !device || !online) {
        setListeningPorts([])
        setPortsError(null)
        setPortsUnsupported(false)
        return
      }
      setPortsLoading(true)
      setPortsError(null)
      setPortsUnsupported(false)
      try {
        const res = await tunnelManager.listListeningPorts(device, {
          min_port: range.min,
          max_port: range.max,
        })
        setListeningPorts(res.ports)
      } catch (err) {
        if (isUnsupportedPortScanError(err)) {
          setPortsUnsupported(true)
          setListeningPorts([])
        } else {
          setPortsError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        setPortsLoading(false)
      }
    },
    [device, online, portRange, tunnelManager]
  )

  useEffect(() => {
    if (!active || hasLoadedPage) return
    void loadListeningPorts(portRange)
  }, [active, hasLoadedPage, loadListeningPorts, portRange])

  // Watch active FRP previews while on the start page (or when loaded on Web so we can match private previews).
  const reloadPreviews = useCallback(async () => {
    if (!tunnelManager || !device || !frpAvailable) {
      setActivePreviews([])
      setPreviewsLoading(false)
      setPreviewsError(null)
      return
    }
    setPreviewsLoading(true)
    setPreviewsError(null)
    try {
      const res = await tunnelManager.listPreviews(device)
      setActivePreviews(res.previews)
    } catch (err) {
      setPreviewsError(err instanceof Error ? err.message : String(err))
    } finally {
      setPreviewsLoading(false)
    }
  }, [device, frpAvailable, tunnelManager])

  useEffect(() => {
    if (!tunnelManager || !device || !frpAvailable || !active) {
      if (!frpAvailable) {
        setActivePreviews([])
        setPreviewsLoading(false)
        setPreviewsError(null)
      }
      return
    }
    const abort = new AbortController()
    setPreviewsLoading(true)
    setPreviewsError(null)
    ;(async () => {
      try {
        for await (const ev of tunnelManager.watchPreviews(device, abort.signal)) {
          if (abort.signal.aborted) break
          if (ev.type === "snapshot" && ev.previews) {
            setActivePreviews(ev.previews)
            setPreviewsLoading(false)
            setPreviewsError(null)
          } else if ((ev.type === "opened" || ev.type === "updated") && ev.preview) {
            setActivePreviews((prev) => {
              const idx = prev.findIndex((p) => p.preview_id === ev.preview!.preview_id)
              if (idx < 0) return [ev.preview!, ...prev]
              const next = prev.slice()
              next[idx] = ev.preview!
              return next
            })
          } else if (ev.type === "closed" && ev.preview_id) {
            setActivePreviews((prev) => prev.filter((p) => p.preview_id !== ev.preview_id))
          } else if (ev.type === "error" && ev.preview_id) {
            setActivePreviews((prev) =>
              prev.map((p) =>
                p.preview_id === ev.preview_id
                  ? { ...p, status: "error", error: ev.error || "Preview error" }
                  : p
              )
            )
          }
        }
      } catch {
        if (!abort.signal.aborted) void reloadPreviews()
      }
    })()
    return () => abort.abort()
  }, [active, device, frpAvailable, reloadPreviews, tunnelManager])

  // Subscribe to Electron main-process browser events & hydrate existing view state.
  useEffect(() => {
    if (!browserApi) return
    let alive = true

    const applyState = (next: SideBrowserTabState, opts?: { emitSync?: boolean }) => {
      setNativeState(next)
      if (document.activeElement !== inputRef.current && !remoteLoopbackUrl) {
        setAddressInput(next.url === "about:blank" ? "" : next.url)
      }
      if (opts?.emitSync === false || suppressNativeSyncRef.current) {
        return
      }
      const cleanUrl = stripEphemeralPreviewAuth(next.url) ?? ""
      if (cleanUrl) {
        lastSyncedUrlRef.current = cleanUrl
        onMetaRef.current?.({
          url: cleanUrl,
          ...(next.title ? { title: next.title } : {}),
        })
      }
    }

    const unsubscribe = browserApi.onEvent((event) => {
      if (!alive) return
      if (event.type === "state" && event.state.tabId === tabId) {
        applyState(event.state)
      } else if (event.type === "open-tab" && event.sourceTabId === tabId) {
        onOpenNewTabRef.current?.(event.url)
      }
    })

    void (async () => {
      try {
        const existing = await browserApi.getState(tabId)
        if (!alive) return
        if (existing) {
          applyState(existing, { emitSync: false })
        } else if (initialSanitizedUrl && !initialIsRemoteLoopback) {
          suppressNativeSyncRef.current = true
          try {
            const opened = await browserApi.open(tabId, initialSanitizedUrl)
            if (alive) applyState(opened, { emitSync: false })
          } finally {
            suppressNativeSyncRef.current = false
          }
        }
      } catch (err) {
        if (alive) setInputError(err instanceof Error ? err.message : String(err))
      }
    })()

    return () => {
      alive = false
      unsubscribe()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserApi, tabId])

  // Detect any modal / menu / sheet / resize drag overlaying the window and freeze the native WebContentsView.
  useEffect(() => {
    if (!browserApi || !active || !hasLoadedPage || hasLoadError) return
    let alive = true
    let lastOccluded = false
    let freezeSeq = 0

    const updateOcclusion = () => {
      if (!alive) return
      const next = hasActiveDomOverlay()
      if (next === lastOccluded) return
      lastOccluded = next
      setOccluded(next)
      if (next) {
        const seq = ++freezeSeq
        void browserApi.freeze(tabId).then((dataUrl) => {
          if (alive && seq === freezeSeq && lastOccluded) {
            setFrozenSnapshot(dataUrl)
          }
        })
      } else {
        freezeSeq += 1
        setFrozenSnapshot(null)
      }
    }

    queueMicrotask(updateOcclusion)

    const observer = new MutationObserver(updateOcclusion)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "data-open", "data-state", "aria-hidden", "class"],
    })
    return () => {
      alive = false
      observer.disconnect()
    }
  }, [active, browserApi, hasLoadError, hasLoadedPage, tabId])

  // Synchronize placeholder bounding rectangle -> Electron main WebContentsView.
  useEffect(() => {
    if (!browserApi) return
    const el = viewportRef.current

    if (!active || !hasLoadedPage || showingLoopbackGuidance || occluded || hasLoadError) {
      if (!occluded && active) {
        void browserApi.syncLayout({ activeTabId: null, bounds: null, visible: false })
      }
      return
    }

    let rafId: number | null = null
    const pushBounds = () => {
      rafId = null
      const bounds = measureBounds(viewportRef.current)
      void browserApi.syncLayout({
        activeTabId: tabId,
        bounds,
        visible: bounds !== null,
        viewportPreset,
      })
    }
    const schedule = () => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(pushBounds)
    }

    pushBounds()
    const ro = el ? new ResizeObserver(schedule) : null
    if (el && ro) ro.observe(el)
    window.addEventListener("resize", schedule)
    window.addEventListener("scroll", schedule, true)

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      ro?.disconnect()
      window.removeEventListener("resize", schedule)
      window.removeEventListener("scroll", schedule, true)
      void browserApi.syncLayout({ activeTabId: null, bounds: null, visible: false })
    }
  }, [active, browserApi, hasLoadError, hasLoadedPage, occluded, showingLoopbackGuidance, tabId, viewportPreset])

  const navigateTo = useCallback(
    async (
      raw: string,
      options?: { displayUrl?: string; title?: string; emitSync?: boolean; allowRemoteLoopback?: boolean }
    ) => {
      const trimmed = raw.trim()
      if (!trimmed) return
      const shouldEmit = options?.emitSync !== false
      setInputError(null)
      setAutoForwardError(null)

      // Intercept loopback URLs on non-local clients: never blindly hit the viewer's own localhost;
      // enter remote loopback resolution (auto-open active FRP preview or show port-forward guidance).
      if (trimmed !== "about:blank" && !canOpenDirectLocal && !options?.allowRemoteLoopback) {
        let normalizedCandidate: string | null = null
        try {
          normalizedCandidate = normalizeSideBrowserUrl(trimmed)
        } catch {
          normalizedCandidate = null
        }
        if (normalizedCandidate && extractLoopbackPort(normalizedCandidate)) {
          autoOpenedLoopbackKeyRef.current = ""
          setRemoteLoopbackUrl(normalizedCandidate)
          setAddressInput(normalizedCandidate)
          if (browserApi) {
            suppressNativeSyncRef.current = true
            void browserApi
              .open(tabId, "about:blank")
              .then((next) => setNativeState(next))
              .catch(() => undefined)
              .finally(() => {
                suppressNativeSyncRef.current = false
              })
          } else {
            setWebHistory({ entries: [], index: -1 })
            setWebLoading(false)
          }
          if (shouldEmit) {
            lastSyncedUrlRef.current = normalizedCandidate
            onMetaRef.current?.({
              url: normalizedCandidate,
              title: options?.title || displayBrowserHost(normalizedCandidate),
            })
          }
          return
        }
      }

      setRemoteLoopbackUrl(null)

      if (browserApi) {
        suppressNativeSyncRef.current = !shouldEmit
        try {
          const next = await browserApi.open(tabId, trimmed)
          setNativeState(next)
          const isBlank = next.url === "about:blank"
          const shownUrl = isBlank ? "" : (options?.displayUrl ?? next.url)
          setAddressInput(shownUrl)
          if (shouldEmit) {
            const syncedUrl = isBlank ? "" : (stripEphemeralPreviewAuth(shownUrl) ?? "")
            lastSyncedUrlRef.current = syncedUrl
            onMetaRef.current?.(
              isBlank
                ? { url: "", title: "" }
                : {
                    url: syncedUrl,
                    ...(options?.title || next.title ? { title: options?.title || next.title } : {}),
                  }
            )
          }
        } catch (err) {
          setInputError(err instanceof Error ? err.message : String(err))
        } finally {
          suppressNativeSyncRef.current = false
        }
        return
      }

      // Web iframe navigation
      if (trimmed === "about:blank") {
        setWebHistory({ entries: [], index: -1 })
        setWebLoading(false)
        setAddressInput("")
        if (shouldEmit) {
          lastSyncedUrlRef.current = ""
          onMetaRef.current?.({ url: "", title: "" })
        }
        return
      }
      try {
        const loadUrl = normalizeSideBrowserUrl(trimmed)
        const displayUrl = options?.displayUrl
          ? normalizeSideBrowserUrl(options.displayUrl)
          : loadUrl
        const title = options?.title || displayBrowserHost(displayUrl)
        setWebHistory((prev) => {
          const sliced = prev.index >= 0 ? prev.entries.slice(0, prev.index + 1) : []
          return {
            entries: [...sliced, { displayUrl, loadUrl, title, emitSync: shouldEmit }],
            index: sliced.length,
          }
        })
        setWebLoading(true)
        setIframeKey((k) => k + 1)
        setAddressInput(displayUrl)
      } catch (err) {
        setInputError(err instanceof Error ? err.message : String(err))
      }
    },
    [browserApi, canOpenDirectLocal, tabId]
  )

  const openPreviewInBrowser = useCallback(
    async (
      preview: PreviewInfo,
      opts?: { sourceUrl?: string | null; emitSync?: boolean }
    ) => {
      setOpeningPreviewId(preview.preview_id)
      setAutoForwardError(null)
      try {
        const { displayUrl, nextPath } = buildPreviewUrlWithPath(preview.url, opts?.sourceUrl)
        const targetUrl = await resolvePreviewOpenUrl({
          preview,
          serverUrl: activeAccount?.serverUrl,
          getFreshAccessToken,
          nextPath,
        })
        authedPreviewOriginKeyRef.current = `${preview.preview_id}:${displayUrl}`
        await navigateTo(targetUrl, {
          displayUrl,
          title: preview.title || `:${preview.local_port}`,
          emitSync: opts?.emitSync ?? true,
          allowRemoteLoopback: true,
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setAutoForwardError(msg)
        toast.error(t("previews.openInBrowserFailed", { error: msg }))
      } finally {
        setOpeningPreviewId(null)
      }
    },
    [activeAccount?.serverUrl, getFreshAccessToken, navigateTo, t]
  )

  // Apply live URL updates synced from another device on an already-mounted browser tab (without echo loops).
  useEffect(() => {
    const nextSynced = stripEphemeralPreviewAuth(initialUrl) ?? ""
    if (nextSynced === lastSyncedUrlRef.current) return
    lastSyncedUrlRef.current = nextSynced
    autoOpenedLoopbackKeyRef.current = ""
    setAutoForwardError(null)

    if (!nextSynced) {
      setRemoteLoopbackUrl(null)
      void navigateTo("about:blank", { emitSync: false })
      return
    }
    if (!canOpenDirectLocal && extractLoopbackPort(nextSynced)) {
      setRemoteLoopbackUrl(nextSynced)
      setAddressInput(nextSynced)
      if (browserApi) {
        suppressNativeSyncRef.current = true
        void browserApi
          .open(tabId, "about:blank")
          .then((next) => setNativeState(next))
          .catch(() => undefined)
          .finally(() => {
            suppressNativeSyncRef.current = false
          })
      } else {
        setWebHistory({ entries: [], index: -1 })
        setWebLoading(false)
      }
      return
    }
    const matched = findMatchingPreviewForUrl(nextSynced, activePreviews)
    if (matched && matched.preview.visibility === "private") {
      void openPreviewInBrowser(matched.preview, { sourceUrl: nextSynced, emitSync: false })
      return
    }
    void navigateTo(nextSynced, { emitSync: false })
  }, [activePreviews, browserApi, canOpenDirectLocal, initialUrl, navigateTo, openPreviewInBrowser, tabId])

  // Remote loopback auto-resolution: if the target device already has an active FRP preview for the synced
  // loopback port, automatically open it (preserving path/query/hash) without clobbering the synced URL.
  const matchedLoopbackPreview = remoteLoopbackTarget
    ? (previewByPort.get(remoteLoopbackTarget.port) ?? null)
    : null
  useEffect(() => {
    if (!active || !remoteLoopbackUrl || !matchedLoopbackPreview) return
    if (matchedLoopbackPreview.status === "error") return
    const key = `${remoteLoopbackUrl}::${matchedLoopbackPreview.preview_id}::${matchedLoopbackPreview.url}`
    if (autoOpenedLoopbackKeyRef.current === key) return
    autoOpenedLoopbackKeyRef.current = key
    void openPreviewInBrowser(matchedLoopbackPreview, {
      sourceUrl: remoteLoopbackUrl,
      emitSync: false,
    })
  }, [active, matchedLoopbackPreview, openPreviewInBrowser, remoteLoopbackUrl])

  // If a synced private FRP preview URL loaded before `activePreviews` hydrated, authenticate it once automatically.
  useEffect(() => {
    if (!active || !hasLoadedPage || showingLoopbackGuidance || !activeDisplayUrl) return
    const matched = findMatchingPreviewForUrl(activeDisplayUrl, activePreviews)
    if (!matched || matched.preview.visibility !== "private") return
    const key = `${matched.preview.preview_id}:${activeDisplayUrl}`
    if (authedPreviewOriginKeyRef.current === key) return
    authedPreviewOriginKeyRef.current = key
    void openPreviewInBrowser(matched.preview, {
      sourceUrl: activeDisplayUrl,
      emitSync: false,
    })
  }, [active, activeDisplayUrl, activePreviews, hasLoadedPage, openPreviewInBrowser, showingLoopbackGuidance])

  const openPreviewExternal = useCallback(
    async (preview: PreviewInfo) => {
      try {
        const targetUrl = await resolvePreviewOpenUrl({
          preview,
          serverUrl: activeAccount?.serverUrl,
          getFreshAccessToken,
        })
        if (bridge) void bridge.openExternal(targetUrl)
        else window.open(targetUrl, "_blank", "noopener,noreferrer")
      } catch (err) {
        toast.error(
          t("previews.openInBrowserFailed", {
            error: err instanceof Error ? err.message : String(err),
          })
        )
      }
    },
    [activeAccount?.serverUrl, bridge, getFreshAccessToken, t]
  )

  const openCurrentExternal = useCallback(async () => {
    if (!activeDisplayUrl) return
    const matched = activePreviews.find((p) => {
      try {
        return new URL(p.url).origin === new URL(activeDisplayUrl).origin
      } catch {
        return p.url === activeDisplayUrl
      }
    })
    if (matched && matched.visibility === "private") {
      await openPreviewExternal(matched)
      return
    }
    if (bridge) void bridge.openExternal(activeDisplayUrl)
    else window.open(activeDisplayUrl, "_blank", "noopener,noreferrer")
  }, [activeDisplayUrl, activePreviews, bridge, openPreviewExternal])

  const connectPortViaFrp = useCallback(
    async (
      port: number,
      host: string,
      processName?: string | null,
      opts?: { sourceUrl?: string | null; emitSync?: boolean }
    ) => {
      const existing = previewByPort.get(port)
      if (existing) {
        await openPreviewInBrowser(existing, opts)
        return
      }
      if (!tunnelManager || !device || !frpAvailable) {
        toast.error(t("previews.offlineDesktopHint"))
        return
      }
      setConnectingPort(port)
      setAutoForwardError(null)
      try {
        const created = await tunnelManager.openPreview(device, {
          local_port: port,
          local_host: host || "127.0.0.1",
          visibility: "private",
          ...(processName ? { title: `${processName} :${port}` } : {}),
        })
        if (opts?.sourceUrl) {
          autoOpenedLoopbackKeyRef.current = `${opts.sourceUrl}::${created.preview_id}::${created.url}`
        }
        setActivePreviews((prev) => [
          created,
          ...prev.filter((p) => p.preview_id !== created.preview_id),
        ])
        await openPreviewInBrowser(created, opts)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setAutoForwardError(msg)
        toast.error(msg)
      } finally {
        setConnectingPort(null)
      }
    },
    [device, frpAvailable, openPreviewInBrowser, previewByPort, t, tunnelManager]
  )

  const handleClickRunningPort = useCallback(
    (p: ListeningPortInfo) => {
      if (canOpenDirectLocal) {
        void navigateTo(`http://${p.host}:${p.port}`, {
          title: p.process_name ? `${p.process_name} :${p.port}` : `:${p.port}`,
        })
        return
      }
      void connectPortViaFrp(p.port, p.host, p.process_name)
    },
    [canOpenDirectLocal, connectPortViaFrp, navigateTo]
  )

  const handleQuickForwardPort = useCallback(
    async (p: ListeningPortInfo) => {
      if (!tunnelManager || !device || !frpAvailable) {
        toast.error(t("previews.offlineDesktopHint"))
        return
      }
      setForwardingPort(p.port)
      try {
        const created = await tunnelManager.openPreview(device, {
          local_port: p.port,
          local_host: p.host || "127.0.0.1",
          visibility: "private",
          ...(p.process_name ? { title: `${p.process_name} :${p.port}` } : {}),
        })
        setActivePreviews((prev) => [
          created,
          ...prev.filter((item) => item.preview_id !== created.preview_id),
        ])
        toast.success(t("previews.opened"))
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setForwardingPort(null)
      }
    },
    [device, frpAvailable, t, tunnelManager]
  )

  const handleCreateManualFrp = async () => {
    if (!tunnelManager || !device || !frpAvailable) return
    const port = Number.parseInt(frpPortInput.trim(), 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast.error(t("previews.invalidPort"))
      return
    }
    setFrpSubmitting(true)
    try {
      const created = await tunnelManager.openPreview(device, {
        local_port: port,
        local_host: "127.0.0.1",
        visibility: frpVisibility,
        ...(frpTitleInput.trim() ? { title: frpTitleInput.trim() } : {}),
      })
      setActivePreviews((prev) => [
        created,
        ...prev.filter((item) => item.preview_id !== created.preview_id),
      ])
      setFrpPortInput("")
      setFrpTitleInput("")
      setShowAddFrp(false)
      toast.success(t("previews.opened"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setFrpSubmitting(false)
    }
  }

  const handleClosePreview = async (previewId: string) => {
    if (!tunnelManager || !device) return
    try {
      await tunnelManager.closePreview(device, previewId)
      setActivePreviews((prev) => prev.filter((p) => p.preview_id !== previewId))
      toast.success(t("previews.closed"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const applyPortRange = (nextMin: number, nextMax: number) => {
    const valid = validatePortRange(nextMin, nextMax)
    if (!valid) {
      toast.error(t("previews.portRangeInvalid"))
      setMinPortDraft(String(portRange.min))
      setMaxPortDraft(String(portRange.max))
      return
    }
    setPortRange(valid)
    setMinPortDraft(String(valid.min))
    setMaxPortDraft(String(valid.max))
    writeSavedPortRange(valid)
  }

  const handleGoBack = () => {
    if (browserApi) {
      void browserApi.goBack(tabId)
    } else if (webHistory.index > 0) {
      setWebHistory((prev) => ({ ...prev, index: prev.index - 1 }))
      setWebLoading(true)
      setIframeKey((k) => k + 1)
    }
  }

  const handleGoForward = () => {
    if (browserApi) {
      void browserApi.goForward(tabId)
    } else if (webHistory.index >= 0 && webHistory.index < webHistory.entries.length - 1) {
      setWebHistory((prev) => ({ ...prev, index: prev.index + 1 }))
      setWebLoading(true)
      setIframeKey((k) => k + 1)
    }
  }

  const handleReloadOrStop = () => {
    if (browserApi) {
      if (nativeState.loading) void browserApi.stop(tabId)
      else void browserApi.reload(tabId)
    } else if (currentWebEntry) {
      setWebLoading(true)
      setIframeKey((k) => k + 1)
    }
  }

  const cyclePreset = () => {
    setViewportPreset((prev) =>
      prev === "responsive" ? "tablet" : prev === "tablet" ? "mobile" : "responsive"
    )
  }

  const presetLabel =
    viewportPreset === "mobile"
      ? t("panel.browserViewportMobile")
      : viewportPreset === "tablet"
        ? t("panel.browserViewportTablet")
        : t("panel.browserViewportResponsive")
  const PresetIcon =
    viewportPreset === "mobile"
      ? SmartphoneIcon
      : viewportPreset === "tablet"
        ? TabletIcon
        : MonitorIcon

  const isSecure = activeDisplayUrl.startsWith("https://")
  const isWebHttps = typeof window !== "undefined" && window.location.protocol === "https:"
  const webLoopbackTarget =
    !isNativeDesktop && isWebHttps && activeDisplayUrl.startsWith("http://")
      ? extractLoopbackPort(activeDisplayUrl)
      : null

  const browserCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!active || !frpAvailable || !previewsError) return []
    return [
      {
        id: `panel-browser-previews-error-${tabId}`,
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.previewsLoadFailed"),
        technicalDetail: previewsError,
        action: {
          label: t("wb.retry"),
          loading: previewsLoading,
          onClick: () => void reloadPreviews(),
        },
      },
    ]
  }, [active, frpAvailable, previewsError, previewsLoading, reloadPreviews, t, tabId])

  const hasStatusScope = useStatusCapsuleNotice(`panel-browser-${tabId}`, browserCapsuleItems, 60)

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
      {/* Edge-to-edge Browser Navigation Bar */}
      <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-2 pt-1 pb-2">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("panel.browserBack")}
          title={t("panel.browserBack")}
          disabled={!canGoBack}
          onClick={handleGoBack}
        >
          <ArrowLeftIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("panel.browserForward")}
          title={t("panel.browserForward")}
          disabled={!canGoForward}
          onClick={handleGoForward}
        >
          <ArrowRightIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={activeLoading ? t("panel.browserStop") : t("panel.browserReload")}
          title={activeLoading ? t("panel.browserStop") : t("panel.browserReload")}
          disabled={!hasLoadedPage}
          onClick={handleReloadOrStop}
        >
          {activeLoading && isNativeDesktop ? (
            <XIcon className="size-3.5" />
          ) : (
            <RotateCwIcon className={cn("size-3.5", activeLoading && !isNativeDesktop && "animate-spin")} />
          )}
        </Button>
        {(hasLoadedPage || showingLoopbackGuidance) && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("panel.browserHome")}
            title={t("panel.browserHome")}
            onClick={() => void navigateTo("about:blank")}
          >
            <HomeIcon className="size-3.5" />
          </Button>
        )}

        <form
          className="relative min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault()
            void navigateTo(addressInput)
          }}
        >
          <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground">
            {activeLoading ? (
              <LoaderCircleIcon className="size-3.5 animate-spin" />
            ) : isSecure ? (
              <LockIcon className="size-3.5 text-success" />
            ) : (
              <GlobeIcon className="size-3.5" />
            )}
          </span>
          <input
            ref={inputRef}
            value={addressInput}
            onChange={(e) => {
              setAddressInput(e.target.value)
              if (inputError) setInputError(null)
            }}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (guardImeFormEnter(e)) return
              if (e.key === "Escape") {
                setAddressInput(activeDisplayUrl)
                e.currentTarget.blur()
              }
            }}
            placeholder={t("panel.browserPlaceholder")}
            aria-label={t("panel.browserPlaceholder")}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            className="h-8 w-full rounded-full bg-secondary/50 pr-3 pl-8 font-mono text-xs text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground focus-visible:bg-secondary/70 focus-visible:ring-2 focus-visible:ring-ring/25"
          />
        </form>

        <Button
          type="button"
          variant={viewportPreset !== "responsive" ? "secondary" : "ghost"}
          size="icon-xs"
          aria-label={presetLabel}
          title={presetLabel}
          disabled={!hasLoadedPage}
          onClick={cyclePreset}
        >
          <PresetIcon className="size-3.5" />
        </Button>
        {isNativeDesktop && (
          <Button
            type="button"
            variant={nativeState.devToolsOpen ? "secondary" : "ghost"}
            size="icon-xs"
            aria-label={t("panel.browserDevTools")}
            title={t("panel.browserDevTools")}
            disabled={!hasLoadedPage}
            onClick={() => void browserApi?.toggleDevTools(tabId)}
          >
            <Code2Icon className="size-3.5" />
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={
            isNativeDesktop ? t("panel.browserOpenExternal") : t("panel.browserOpenNewTab")
          }
          title={isNativeDesktop ? t("panel.browserOpenExternal") : t("panel.browserOpenNewTab")}
          disabled={!hasLoadedPage}
          onClick={() => void openCurrentExternal()}
        >
          <ExternalLinkIcon className="size-3.5" />
        </Button>
      </div>

      {/* Subtle address-bar syntax hint */}
      {inputError && (
        <div className="mx-2 mt-1.5 flex shrink-0 items-center justify-between gap-2 rounded-xl bg-secondary/50 px-3 py-1.5 text-xs text-muted-foreground">
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircleIcon className="size-3.5 shrink-0" />
            <span className="truncate">{inputError}</span>
          </div>
          <button
            type="button"
            aria-label={t("common.close")}
            onClick={() => setInputError(null)}
            className="shrink-0 rounded-full p-0.5 text-muted-foreground transition-colors hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      )}

      {/* Viewport host: flush edge-to-edge surface when rendering a live page, padded canvas on start page */}
      <div
        ref={viewportRef}
        data-slot="side-browser-viewport"
        className={cn(
          "relative flex min-h-0 flex-1 flex-col overflow-hidden",
          hasLoadedPage && "bg-card"
        )}
      >
        {activeLoading && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 animate-pulse bg-series-1"
          />
        )}

        {showingLoopbackGuidance && remoteLoopbackTarget && remoteLoopbackUrl ? (
          <div
            data-slot="remote-loopback-guidance"
            className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8 text-center"
          >
            <div className="flex w-full max-w-sm flex-col items-center gap-4">
              <div className="flex size-11 items-center justify-center rounded-2xl bg-secondary/70 text-foreground">
                {previewsLoading && frpAvailable ? (
                  <LoaderCircleIcon className="size-5 animate-spin text-muted-foreground" />
                ) : (
                  <PlugZapIcon className="size-5" />
                )}
              </div>
              <div className="space-y-1.5">
                <p className="text-sm font-medium text-foreground">
                  {t("panel.browserRemoteLoopbackTitle")}
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {previewsLoading && frpAvailable
                    ? t("panel.browserRemoteLoopbackResolving")
                    : t("panel.browserRemoteLoopbackDesc", {
                        device: deviceName || device?.id || "",
                        port: String(remoteLoopbackTarget.port),
                      })}
                </p>
              </div>
              <div className="max-w-full rounded-full bg-secondary/50 px-3 py-1 font-mono text-xs text-muted-foreground break-all">
                {remoteLoopbackUrl}
              </div>
              {autoForwardError && (
                <p className="text-xs text-destructive">{autoForwardError}</p>
              )}
              {!previewsLoading && (
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  {frpAvailable ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        connectingPort === remoteLoopbackTarget.port || openingPreviewId !== null
                      }
                      onClick={() =>
                        void connectPortViaFrp(
                          remoteLoopbackTarget.port,
                          remoteLoopbackTarget.host,
                          null,
                          { sourceUrl: remoteLoopbackUrl, emitSync: false }
                        )
                      }
                    >
                      {connectingPort === remoteLoopbackTarget.port || openingPreviewId !== null ? (
                        <LoaderCircleIcon className="size-3.5 animate-spin" />
                      ) : (
                        <RadioIcon className="size-3.5" />
                      )}
                      {connectingPort === remoteLoopbackTarget.port || openingPreviewId !== null
                        ? t("panel.browserRemoteLoopbackForwarding")
                        : t("panel.browserRemoteLoopbackForward")}
                    </Button>
                  ) : (
                    <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                      {t("panel.browserRemoteLoopbackUnavailable")}
                    </p>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void navigateTo("about:blank")}
                  >
                    <HomeIcon className="size-3.5" />
                    {t("panel.browserHome")}
                  </Button>
                </div>
              )}
            </div>
          </div>
        ) : hasLoadedPage ? (
          isNativeDesktop ? (
            hasLoadError && nativeState.lastError ? (
              <BrowserErrorPage
                rawError={nativeState.lastError}
                url={nativeState.url}
                alternatePorts={listeningPorts.map((p) => p.port)}
                onReload={() => void browserApi?.reload(tabId, true)}
                onBackHome={() => {
                  setInputError(null)
                  void navigateTo("about:blank")
                }}
                onNavigate={(nextUrl) => void navigateTo(nextUrl)}
              />
            ) : occluded && frozenSnapshot ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={frozenSnapshot}
                alt=""
                className={cn(
                  "pointer-events-none h-full w-full select-none",
                  viewportPreset === "responsive" ? "object-cover object-top" : "object-contain"
                )}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                {nativeState.loading ? <LoaderCircleIcon className="size-4 animate-spin" /> : null}
              </div>
            )
          ) : (
            // Web iframe viewport + slim hint bar
            <div className="flex min-h-0 flex-1 flex-col">
              <div
                className={cn(
                  "relative flex min-h-0 flex-1",
                  viewportPreset === "responsive"
                    ? "flex-col"
                    : "items-start justify-center overflow-auto overscroll-contain bg-background/60 p-3"
                )}
              >
                <iframe
                  key={`${iframeKey}:${currentWebEntry?.loadUrl ?? ""}`}
                  src={currentWebEntry?.loadUrl ?? "about:blank"}
                  title={currentWebEntry?.title || activeDisplayUrl}
                  referrerPolicy="no-referrer"
                  allow="clipboard-read; clipboard-write; fullscreen"
                  onLoad={() => setWebLoading(false)}
                  onError={() => setWebLoading(false)}
                  className={cn(
                    "border-0 bg-background",
                    viewportPreset === "responsive" && "h-full w-full flex-1",
                    viewportPreset === "tablet" &&
                      "h-full w-[768px] max-w-full rounded-xl border border-border shadow-xs",
                    viewportPreset === "mobile" &&
                      "h-[844px] max-h-full w-[390px] max-w-full rounded-xl border border-border shadow-xs"
                  )}
                />
              </div>

              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-background/80 px-3 py-1.5 text-[11px] text-muted-foreground">
                <span className="min-w-0 flex-1 truncate">
                  {webLoopbackTarget
                    ? t("panel.browserIframeLoopbackHint")
                    : t("panel.browserIframeHint")}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {webLoopbackTarget && frpAvailable && (
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      disabled={connectingPort === webLoopbackTarget.port}
                      onClick={() =>
                        void connectPortViaFrp(webLoopbackTarget.port, webLoopbackTarget.host)
                      }
                    >
                      {connectingPort === webLoopbackTarget.port ? (
                        <LoaderCircleIcon className="size-3 animate-spin" />
                      ) : (
                        <RadioIcon className="size-3" />
                      )}
                      {t("previews.openViaFrp")}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void openCurrentExternal()}
                  >
                    <ExternalLinkIcon className="size-3" />
                    {t("panel.browserOpenNewTab")}
                  </Button>
                </div>
              </div>
            </div>
          )
        ) : (
          // Clean Start Page aligned with PanelNewTab: hairline-divided flat lists, zero nested cards.
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-3 pt-2.5 pb-4">
            {/* Section 1: Real Running Local Ports within configurable range */}
            <section className="space-y-1">
              <div className="flex items-center justify-between gap-2 px-1">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <span>{t("panel.browserRunningPorts")}</span>
                  {!portsLoading && !portsError && !portsUnsupported && online && (
                    <span className="tabular-nums text-muted-foreground/60">
                      {listeningPorts.length}
                    </span>
                  )}
                </p>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-expanded={showPortRange}
                    onClick={() => setShowPortRange((v) => !v)}
                    className={cn(
                      "rounded-full px-2 py-0.5 font-mono text-[11px] tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/25",
                      showPortRange
                        ? "bg-secondary text-foreground"
                        : "text-muted-foreground/80 hover:bg-surface-hover/60 hover:text-foreground"
                    )}
                  >
                    {portRange.min}–{portRange.max}
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("common.refresh")}
                    disabled={!online || portsLoading}
                    onClick={() => void loadListeningPorts(portRange)}
                  >
                    <RefreshCwIcon className={cn("size-3", portsLoading && "animate-spin")} />
                  </Button>
                </div>
              </div>

              {/* Collapsible inline port range controls */}
              {showPortRange && (
                <form
                  className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-1 pt-1 pb-2.5"
                  onSubmit={(e) => {
                    e.preventDefault()
                    applyPortRange(
                      Number.parseInt(minPortDraft.trim(), 10),
                      Number.parseInt(maxPortDraft.trim(), 10)
                    )
                  }}
                >
                  <input
                    value={minPortDraft}
                    onChange={(e) => setMinPortDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (guardImeFormEnter(e)) return
                    }}
                    onBlur={() => {
                      const min = Number.parseInt(minPortDraft.trim(), 10)
                      const max = Number.parseInt(maxPortDraft.trim(), 10)
                      if (min !== portRange.min || max !== portRange.max) {
                        applyPortRange(min, max)
                      }
                    }}
                    inputMode="numeric"
                    aria-label={t("previews.portRangeMin")}
                    className="h-7 w-16 rounded-lg bg-secondary/50 px-2 font-mono text-xs tabular-nums text-foreground outline-none focus-visible:bg-secondary/70 focus-visible:ring-2 focus-visible:ring-ring/25"
                  />
                  <span className="text-xs text-muted-foreground">–</span>
                  <input
                    value={maxPortDraft}
                    onChange={(e) => setMaxPortDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (guardImeFormEnter(e)) return
                    }}
                    onBlur={() => {
                      const min = Number.parseInt(minPortDraft.trim(), 10)
                      const max = Number.parseInt(maxPortDraft.trim(), 10)
                      if (min !== portRange.min || max !== portRange.max) {
                        applyPortRange(min, max)
                      }
                    }}
                    inputMode="numeric"
                    aria-label={t("previews.portRangeMax")}
                    className="h-7 w-16 rounded-lg bg-secondary/50 px-2 font-mono text-xs tabular-nums text-foreground outline-none focus-visible:bg-secondary/70 focus-visible:ring-2 focus-visible:ring-ring/25"
                  />
                  <div className="ml-auto flex items-center gap-1">
                    {PORT_RANGE_PRESETS.map((preset) => {
                      const selected =
                        portRange.min === preset.min && portRange.max === preset.max
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => applyPortRange(preset.min, preset.max)}
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[11px] transition-colors",
                            selected
                              ? "bg-secondary font-medium text-foreground"
                              : "text-muted-foreground hover:bg-surface-hover/60 hover:text-foreground"
                          )}
                        >
                          {preset.id === "dev"
                            ? t("previews.portRangeDev")
                            : t("previews.portRangeAll")}
                        </button>
                      )
                    })}
                  </div>
                </form>
              )}

              {/* Running ports list / states */}
              {!online ? (
                <p className="px-1 py-1.5 text-xs text-muted-foreground/80">
                  {t("newConv.offline")}
                </p>
              ) : portsLoading && listeningPorts.length === 0 ? (
                <div className="flex items-center gap-2 px-1 py-1.5 text-xs text-muted-foreground/80">
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : portsUnsupported ? (
                <p className="px-1 py-1.5 text-xs leading-relaxed text-muted-foreground/80">
                  {t("previews.runningPortsUnsupported")}
                </p>
              ) : portsError ? (
                <div className="flex items-center justify-between gap-2 px-1 py-1.5 text-xs text-destructive">
                  <span className="min-w-0 truncate">
                    {t("previews.runningPortsLoadFailed", { error: portsError })}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => void loadListeningPorts(portRange)}
                  >
                    {t("panel.browserRetry")}
                  </Button>
                </div>
              ) : listeningPorts.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 px-1 py-1.5 text-xs text-muted-foreground/80">
                  <span>
                    {t("previews.runningPortsEmpty", {
                      min: portRange.min,
                      max: portRange.max,
                    })}
                  </span>
                  {portRange.min === DEFAULT_PORT_RANGE.min &&
                    portRange.max === DEFAULT_PORT_RANGE.max && (
                      <button
                        type="button"
                        onClick={() => applyPortRange(1024, 49151)}
                        className="shrink-0 font-medium text-foreground underline-offset-4 hover:underline"
                      >
                        {t("previews.portRangeAll")}
                      </button>
                    )}
                </div>
              ) : (
                <ul className="flex flex-col divide-y divide-border/60">
                  {listeningPorts.map((p) => {
                    const matched = previewByPort.get(p.port)
                    const busy =
                      connectingPort === p.port ||
                      (matched !== undefined && openingPreviewId === matched.preview_id)
                    return (
                      <li key={p.port} className="group/row">
                        <div className="flex h-9 items-center gap-1.5 transition-colors hover:bg-surface-hover/60">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleClickRunningPort(p)}
                            title={
                              canOpenDirectLocal
                                ? t("panel.browserClickToConnectLocal")
                                : t("panel.browserClickToConnectFrp")
                            }
                            className="flex h-9 min-w-0 flex-1 items-center gap-2 px-1 text-left text-[13px] outline-none focus-visible:bg-surface-hover/60"
                          >
                            {busy ? (
                              <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                            ) : (
                              <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden />
                            )}
                            <span className="shrink-0 font-mono text-[13px] font-medium tabular-nums text-foreground">
                              :{p.port}
                            </span>
                            {p.process_name && (
                              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                                {p.process_name}
                              </span>
                            )}
                            {matched && (
                              <Badge variant="secondary" className="ml-auto shrink-0 gap-1 text-[10px]">
                                <RadioIcon className="size-2.5" />
                                {t("previews.forwardedBadge")}
                              </Badge>
                            )}
                          </button>
                          {canOpenDirectLocal && frpAvailable && !matched && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={forwardingPort === p.port}
                              onClick={() => void handleQuickForwardPort(p)}
                              className="mr-0.5 shrink-0 text-[11px] text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 hover:text-foreground focus-visible:opacity-100"
                            >
                              {forwardingPort === p.port ? (
                                <LoaderCircleIcon className="size-3 animate-spin" />
                              ) : (
                                <RadioIcon className="size-3" />
                              )}
                              {t("previews.forwardPort")}
                            </Button>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            {/* Section 2: Manually Opened FRP Port Previews */}
            <section className="space-y-1">
              <div className="flex items-center justify-between gap-2 px-1">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <span>{t("panel.browserFrpPorts")}</span>
                  {frpAvailable && (
                    <span className="tabular-nums text-muted-foreground/60">
                      {activePreviews.length}
                    </span>
                  )}
                </p>
                {frpAvailable && (
                  <Button
                    type="button"
                    variant={showAddFrp ? "secondary" : "ghost"}
                    size="xs"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => setShowAddFrp((v) => !v)}
                  >
                    <PlusIcon className="size-3" />
                    {t("panel.browserAddFrp")}
                  </Button>
                )}
              </div>

              {showAddFrp && frpAvailable && (
                <form
                  className="mt-1 space-y-2.5 rounded-2xl bg-card p-3"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void handleCreateManualFrp()
                  }}
                >
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={frpPortInput}
                      onChange={(e) => setFrpPortInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (guardImeFormEnter(e)) return
                      }}
                      placeholder={t("previews.portPlaceholder")}
                      aria-label={t("previews.port")}
                      inputMode="numeric"
                      className="h-8 w-28 font-mono text-xs"
                    />
                    <Input
                      value={frpTitleInput}
                      onChange={(e) => setFrpTitleInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (guardImeFormEnter(e)) return
                      }}
                      placeholder={t("previews.titlePlaceholder")}
                      aria-label={t("previews.titlePlaceholder")}
                      className="h-8 min-w-0 flex-1 text-xs"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-0.5 rounded-full bg-secondary/50 p-0.5">
                      <Button
                        type="button"
                        variant={frpVisibility === "private" ? "secondary" : "ghost"}
                        size="xs"
                        onClick={() => setFrpVisibility("private")}
                      >
                        <LockIcon className="size-3" />
                        {t("previews.private")}
                      </Button>
                      <Button
                        type="button"
                        variant={frpVisibility === "public" ? "secondary" : "ghost"}
                        size="xs"
                        onClick={() => setFrpVisibility("public")}
                      >
                        <GlobeIcon className="size-3" />
                        {t("previews.public")}
                      </Button>
                    </div>
                    <Button
                      type="submit"
                      size="xs"
                      disabled={frpSubmitting || !frpPortInput.trim()}
                    >
                      {frpSubmitting ? (
                        <LoaderCircleIcon className="size-3 animate-spin" />
                      ) : (
                        <PlusIcon className="size-3" />
                      )}
                      {t("previews.open")}
                    </Button>
                  </div>
                </form>
              )}

              {!frpAvailable ? (
                <p className="px-1 py-1.5 text-xs leading-relaxed text-muted-foreground/80">
                  {!online ? t("newConv.offline") : t("previews.needsCloudForFrp")}
                </p>
              ) : previewsLoading && activePreviews.length === 0 ? (
                <div className="flex items-center gap-2 px-1 py-1.5 text-xs text-muted-foreground/80">
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : previewsError && activePreviews.length === 0 && !hasStatusScope ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-2 px-1 py-1.5 text-xs">
                  <span className="min-w-0 flex-1 break-words text-destructive">
                    {t("devices.previewsLoadFailed")} ({previewsError})
                  </span>
                  <Button type="button" variant="outline" size="xs" onClick={() => void reloadPreviews()}>
                    {t("wb.retry")}
                  </Button>
                </div>
              ) : activePreviews.length === 0 ? (
                <p className="px-1 py-1.5 text-xs text-muted-foreground/80">
                  {t("previews.empty")}
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-border/60">
                  {activePreviews.map((p) => {
                    const opening = openingPreviewId === p.preview_id
                    return (
                      <li key={p.preview_id} className="group/row">
                        <div className="flex h-9 items-center gap-1 transition-colors hover:bg-surface-hover/60">
                          <button
                            type="button"
                            disabled={opening}
                            onClick={() => void openPreviewInBrowser(p)}
                            className="flex h-9 min-w-0 flex-1 items-center gap-2 px-1 text-left text-[13px] outline-none focus-visible:bg-surface-hover/60"
                          >
                            {opening ? (
                              <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                            ) : p.visibility === "public" ? (
                              <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            )}
                            <span className="min-w-0 flex-1 truncate text-foreground">
                              {p.title || `${p.local_host}:${p.local_port}`}
                            </span>
                            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                              :{p.local_port}
                            </span>
                          </button>
                          <div className="mr-0.5 flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t("common.copy")}
                              onClick={() =>
                                void navigator.clipboard
                                  ?.writeText(p.url)
                                  .then(() => toast.success(t("common.copied")))
                                  .catch(() => toast.error(t("common.copyFailed")))
                              }
                            >
                              <CopyIcon className="size-3" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t("previews.visit")}
                              onClick={() => void openPreviewExternal(p)}
                            >
                              <ExternalLinkIcon className="size-3" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              className="text-muted-foreground hover:text-destructive"
                              aria-label={t("previews.close")}
                              onClick={() => void handleClosePreview(p.preview_id)}
                            >
                              <Trash2Icon className="size-3" />
                            </Button>
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            {/* Quiet footer note matching PanelNewTab's bottom cwd line */}
            <p className="mt-auto truncate px-1 pt-1 text-[11px] text-muted-foreground/60">
              {isNativeDesktop ? t("panel.browserIsolatedNote") : t("panel.browserWebNote")}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

function BrowserErrorPage({
  rawError,
  url,
  alternatePorts,
  onReload,
  onBackHome,
  onNavigate,
}: {
  rawError: string
  url: string
  alternatePorts: readonly number[]
  onReload: () => void
  onBackHome: () => void
  onNavigate: (nextUrl: string) => void
}) {
  const { t } = useI18n()
  const parsed = classifyBrowserError(rawError, url)

  const Icon =
    parsed.kind === "local_port_refused" || parsed.kind === "connection_refused"
      ? PlugZapIcon
      : parsed.kind === "offline"
        ? WifiOffIcon
        : parsed.kind === "timed_out"
          ? ClockIcon
          : parsed.kind === "cert_error"
            ? ShieldAlertIcon
            : GlobeIcon

  const title =
    parsed.kind === "local_port_refused"
      ? t("panel.browserErrLocalPortTitle")
      : parsed.kind === "connection_refused"
        ? t("panel.browserErrRefusedTitle")
        : parsed.kind === "name_not_resolved"
          ? t("panel.browserErrDnsTitle")
          : parsed.kind === "timed_out"
            ? t("panel.browserErrTimeoutTitle")
            : parsed.kind === "offline"
              ? t("panel.browserErrOfflineTitle")
              : parsed.kind === "cert_error"
                ? t("panel.browserErrCertTitle")
                : t("panel.browserErrGenericTitle")

  const description =
    parsed.kind === "local_port_refused"
      ? t("panel.browserErrLocalPortDesc", { host: parsed.host })
      : parsed.kind === "connection_refused"
        ? t("panel.browserErrRefusedDesc", { host: parsed.host })
        : parsed.kind === "name_not_resolved"
          ? t("panel.browserErrDnsDesc", { host: parsed.host })
          : parsed.kind === "timed_out"
            ? t("panel.browserErrTimeoutDesc", { host: parsed.host })
            : parsed.kind === "offline"
              ? t("panel.browserErrOfflineDesc")
              : parsed.kind === "cert_error"
                ? t("panel.browserErrCertDesc", { host: parsed.host })
                : t("panel.browserErrGenericDesc", { host: parsed.host })

  const tips =
    parsed.kind === "local_port_refused"
      ? [
          t("panel.browserErrLocalPortTip1", { port: parsed.port ?? "3000" }),
          t("panel.browserErrLocalPortTip2"),
        ]
      : parsed.kind === "name_not_resolved"
        ? [t("panel.browserErrTipCheckUrl"), t("panel.browserErrTipCheckNet")]
        : [t("panel.browserErrTipCheckNet"), t("panel.browserErrTipCheckUrl")]

  const suggestedPorts =
    parsed.kind === "local_port_refused"
      ? alternatePorts.filter((p) => String(p) !== parsed.port).slice(0, 6)
      : []

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto overscroll-contain px-6 py-8">
      <div className="w-full max-w-sm space-y-5">
        <div className="space-y-3">
          <div className="flex size-11 items-center justify-center rounded-2xl bg-background text-muted-foreground">
            <Icon className="size-5 stroke-[1.6]" aria-hidden />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-base font-medium tracking-tight text-foreground">{title}</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
          </div>
        </div>

        <div className="space-y-1.5 text-xs text-muted-foreground">
          <p className="font-medium text-foreground/80">{t("panel.browserErrTryHeading")}</p>
          <ul className="list-disc space-y-1 pl-4 leading-relaxed">
            {tips.map((tip) => (
              <li key={tip}>{tip}</li>
            ))}
          </ul>
        </div>

        {parsed.code && (
          <p className="font-mono text-[11px] tracking-wide text-muted-foreground/70">{parsed.code}</p>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button type="button" size="sm" onClick={onReload}>
            <RotateCwIcon className="size-3.5" />
            {t("panel.browserReload")}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={onBackHome}>
            <HomeIcon className="size-3.5" />
            {t("panel.browserErrBackHome")}
          </Button>
        </div>

        {suggestedPorts.length > 0 && (
          <div className="space-y-2 border-t border-border/60 pt-4">
            <p className="text-[11px] font-medium text-muted-foreground">
              {t("panel.browserErrSwitchPort")}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {suggestedPorts.map((port) => (
                <button
                  key={port}
                  type="button"
                  onClick={() => onNavigate(`http://127.0.0.1:${port}`)}
                  className="rounded-full bg-background px-3 py-1 font-mono text-xs text-foreground transition-colors hover:bg-surface-hover"
                >
                  :{port}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
