"use client"

// Embedded Desktop Side Browser tab (`desktop-v3` Electron native `WebContentsView`).
//
// How it works:
//   - Renders a sleek browser chrome (Back / Forward / Reload / URL bar / Viewport presets / DevTools / Open External)
//     and a viewport host box whose exact client rectangle is synced to Electron's Main process via ResizeObserver.
//   - Automatically detects open modals, menus, popovers, sheets, or panel resize drags via MutationObserver and
//     freezes the native WebContentsView into a static PNG snapshot underneath so native compositing never occludes
//     any main-window overlay.
//   - When no URL is loaded yet, renders quick localhost port chips and the device's live FRP previews.

import { useCallback, useEffect, useRef, useState } from "react"
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  Code2Icon,
  ExternalLinkIcon,
  GlobeIcon,
  LoaderCircleIcon,
  LockIcon,
  MonitorIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  TabletIcon,
  XIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import type { DeviceTunnelManager, PreviewInfo } from "@/lib/mesh/device-tunnel"
import {
  getDesktopBridge,
  type SideBrowserBounds,
  type SideBrowserTabState,
  type SideBrowserViewportPreset,
} from "@/lib/platform/desktop"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const QUICK_PORTS = [3000, 3001, 5173, 8000, 8080, 13099] as const

const OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="dialog-popup"]',
  '[data-slot="alert-dialog-popup"]',
  '[data-slot="sheet-popup"]',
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

export function SideBrowserView({
  tabId,
  initialUrl,
  tunnelManager,
  device,
  onMetaChange,
  onOpenNewTab,
  className,
}: {
  tabId: string
  initialUrl?: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  onMetaChange?: (patch: { url?: string; title?: string }) => void
  onOpenNewTab?: (url: string) => void
  className?: string
}) {
  const { t } = useI18n()
  const bridge = getDesktopBridge()
  const browserApi = bridge?.browser ?? null

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const onMetaRef = useRef(onMetaChange)
  const onOpenNewTabRef = useRef(onOpenNewTab)
  useEffect(() => {
    onMetaRef.current = onMetaChange
    onOpenNewTabRef.current = onOpenNewTab
  }, [onMetaChange, onOpenNewTab])

  const [state, setState] = useState<SideBrowserTabState>({
    tabId,
    url: initialUrl ?? "",
    title: "",
    faviconUrl: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    devToolsOpen: false,
    lastError: null,
  })
  const [addressInput, setAddressInput] = useState(initialUrl ?? "")
  const [inputError, setInputError] = useState<string | null>(null)
  const [viewportPreset, setViewportPreset] = useState<SideBrowserViewportPreset>("responsive")
  const [occluded, setOccluded] = useState(false)
  const [frozenSnapshot, setFrozenSnapshot] = useState<string | null>(null)
  const [activePreviews, setActivePreviews] = useState<PreviewInfo[]>([])

  const hasLoadedPage = Boolean(state.url && state.url !== "about:blank")

  // Load current device active FRP previews for the empty-state quick launcher.
  useEffect(() => {
    if (!tunnelManager || !device || device.presence !== "online" || hasLoadedPage) return
    let alive = true
    void tunnelManager
      .listPreviews(device)
      .then((res) => {
        if (alive) setActivePreviews(res.previews)
      })
      .catch(() => {
        if (alive) setActivePreviews([])
      })
    return () => {
      alive = false
    }
  }, [device, hasLoadedPage, tunnelManager])

  // Subscribe to Electron main-process browser events & hydrate existing view state.
  useEffect(() => {
    if (!browserApi) return
    let alive = true

    const applyState = (next: SideBrowserTabState) => {
      setState(next)
      if (document.activeElement !== inputRef.current) {
        setAddressInput(next.url === "about:blank" ? "" : next.url)
      }
      if (next.url && next.url !== "about:blank") {
        onMetaRef.current?.({
          url: next.url,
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
          applyState(existing)
        } else if (initialUrl && initialUrl.trim() !== "") {
          const opened = await browserApi.open(tabId, initialUrl)
          if (alive) applyState(opened)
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
    if (!browserApi || !hasLoadedPage) return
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
  }, [browserApi, hasLoadedPage, tabId])

  // Synchronize placeholder bounding rectangle -> Electron main WebContentsView.
  useEffect(() => {
    if (!browserApi) return
    const el = viewportRef.current

    if (!hasLoadedPage || occluded) {
      if (!occluded) {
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
  }, [browserApi, hasLoadedPage, occluded, tabId, viewportPreset])

  const navigateTo = useCallback(
    async (raw: string) => {
      if (!browserApi) return
      const trimmed = raw.trim()
      if (!trimmed) return
      setInputError(null)
      try {
        const next = await browserApi.open(tabId, trimmed)
        setState(next)
        setAddressInput(next.url === "about:blank" ? "" : next.url)
        onMetaRef.current?.({ url: next.url, ...(next.title ? { title: next.title } : {}) })
      } catch (err) {
        setInputError(err instanceof Error ? err.message : String(err))
      }
    },
    [browserApi, tabId]
  )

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

  if (!browserApi) {
    return (
      <div className={cn("flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center", className)}>
        <GlobeIcon className="size-8 stroke-[1.5] text-muted-foreground" />
        <p className="max-w-xs text-sm text-muted-foreground">{t("panel.browserDesktopOnly")}</p>
        {initialUrl && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => window.open(initialUrl, "_blank", "noopener,noreferrer")}
          >
            <ExternalLinkIcon className="size-3.5" />
            {t("panel.browserOpenExternal")}
          </Button>
        )}
      </div>
    )
  }

  const isSecure = state.url.startsWith("https://")

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col gap-2", className)}>
      {/* Compact Browser Navigation Bar */}
      <div className="flex shrink-0 items-center gap-1 rounded-2xl bg-card px-2 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("panel.browserBack")}
          title={t("panel.browserBack")}
          disabled={!state.canGoBack}
          onClick={() => void browserApi.goBack(tabId)}
        >
          <ArrowLeftIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("panel.browserForward")}
          title={t("panel.browserForward")}
          disabled={!state.canGoForward}
          onClick={() => void browserApi.goForward(tabId)}
        >
          <ArrowRightIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={state.loading ? t("panel.browserStop") : t("panel.browserReload")}
          title={state.loading ? t("panel.browserStop") : t("panel.browserReload")}
          disabled={!hasLoadedPage}
          onClick={() =>
            state.loading ? void browserApi.stop(tabId) : void browserApi.reload(tabId)
          }
        >
          {state.loading ? <XIcon className="size-3.5" /> : <RotateCwIcon className="size-3.5" />}
        </Button>

        <form
          className="relative min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault()
            void navigateTo(addressInput)
          }}
        >
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground">
            {state.loading ? (
              <LoaderCircleIcon className="size-3 animate-spin" />
            ) : isSecure ? (
              <LockIcon className="size-3 text-success" />
            ) : (
              <GlobeIcon className="size-3" />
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
              if (e.nativeEvent.isComposing) return
              if (e.key === "Escape") {
                setAddressInput(state.url === "about:blank" ? "" : state.url)
                e.currentTarget.blur()
              }
            }}
            placeholder={t("panel.browserPlaceholder")}
            aria-label={t("panel.browserPlaceholder")}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            className="h-7 w-full rounded-full bg-background pr-3 pl-7 font-mono text-xs text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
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
        <Button
          type="button"
          variant={state.devToolsOpen ? "secondary" : "ghost"}
          size="icon-xs"
          aria-label={t("panel.browserDevTools")}
          title={t("panel.browserDevTools")}
          disabled={!hasLoadedPage}
          onClick={() => void browserApi.toggleDevTools(tabId)}
        >
          <Code2Icon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("panel.browserOpenExternal")}
          title={t("panel.browserOpenExternal")}
          disabled={!hasLoadedPage}
          onClick={() => {
            if (state.url && bridge) void bridge.openExternal(state.url)
          }}
        >
          <ExternalLinkIcon className="size-3.5" />
        </Button>
      </div>

      {/* Inline URL validation or page load error banner */}
      {(inputError || state.lastError) && (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircleIcon className="size-3.5 shrink-0" />
            <span className="truncate">
              {inputError || t("panel.browserLoadFailed", { error: state.lastError ?? "" })}
            </span>
          </div>
          {state.lastError && hasLoadedPage && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 shrink-0 px-2 text-xs text-destructive hover:text-destructive"
              onClick={() => void browserApi.reload(tabId, true)}
            >
              {t("panel.browserRetry")}
            </Button>
          )}
        </div>
      )}

      {/* Viewport host box (native WebContentsView mounts directly over this rect when a URL is active) */}
      <div
        ref={viewportRef}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-card"
      >
        {state.loading && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 animate-pulse bg-series-1"
          />
        )}

        {hasLoadedPage ? (
          occluded && frozenSnapshot ? (
            // Static frame captured right before detaching WebContentsView so overlays render cleanly on top.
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
              {state.loading ? <LoaderCircleIcon className="size-4 animate-spin" /> : null}
            </div>
          )
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-6 overflow-y-auto p-6">
            <div className="flex max-w-sm flex-col items-center gap-2 text-center">
              <div className="flex size-11 items-center justify-center rounded-2xl bg-background text-muted-foreground">
                <GlobeIcon className="size-5 stroke-[1.75]" />
              </div>
              <p className="text-sm font-medium text-foreground">{t("panel.browser")}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("panel.browserEmptyHint")}
              </p>
            </div>

            {/* Quick Localhost Ports */}
            <div className="w-full max-w-sm space-y-2">
              <p className="text-[11px] font-medium text-muted-foreground">
                {t("panel.browserQuickPorts")}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {QUICK_PORTS.map((port) => (
                  <button
                    key={port}
                    type="button"
                    onClick={() => void navigateTo(`http://127.0.0.1:${port}`)}
                    className="rounded-full bg-background px-3 py-1 font-mono text-xs text-foreground transition-colors hover:bg-surface-hover"
                  >
                    :{port}
                  </button>
                ))}
              </div>
            </div>

            {/* Active Device FRP Previews */}
            {activePreviews.length > 0 && (
              <div className="w-full max-w-sm space-y-2">
                <p className="text-[11px] font-medium text-muted-foreground">
                  {t("panel.browserActivePreviews")}
                </p>
                <div className="divide-y divide-border/60 rounded-2xl bg-background">
                  {activePreviews.map((p) => (
                    <button
                      key={p.preview_id}
                      type="button"
                      onClick={() => void navigateTo(p.url)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors first:rounded-t-2xl last:rounded-b-2xl hover:bg-surface-hover"
                    >
                      <span className="truncate font-medium text-foreground">
                        {p.title || `${p.local_host}:${p.local_port}`}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        :{p.local_port}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground/80">
              <ShieldCheckIcon className="size-3.5 text-success" />
              <span>{t("panel.browserIsolatedNote")}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
