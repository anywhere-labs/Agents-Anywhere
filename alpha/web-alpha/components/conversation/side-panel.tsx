"use client"

// The conversation's right side panel (client-experience-proposal §2.4; Effi Cloud's tool panel; v2 session tool
// sidebar). Organized as a generic multi-tab shell backed by Cordis typed Slots:
//   - `sidepanel.view` (`keyed`, with typed `meta`: icon, labelKey, capsuleTopClass, showInNewTab)
//   - `sidepanel.toolbar.actions` (`single`, overridden by `MobileEmbedHostPlugin` for native Liquid Glass controls)
// Concrete views (`ChangesTab`, `ConversationTerminal`, `FileBrowser`, `FilePreview`, `SubagentPanelView`,
// `SideBrowserView`, `PanelNewTab`) live in their own focused modules and register via `builtin-sidepanel-slots.tsx`.

import { type ReactNode, Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { LayoutListIcon, PlusIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import type { ThreadEnv } from "@/components/conversation/env"
import { conversationEdits } from "@/components/conversation/side-panel-changes"
import {
  SidePanelSessionProvider,
  useCreateSidePanelScope,
  usePanelLocations,
} from "@/components/conversation/side-panel-context"
import type { DetailMode } from "@/components/conversation/steps"
import { useI18n } from "@/components/i18n-provider"
import { FileTypeIcon } from "@/components/workbench/file-browser"
import {
  ScopedStatusCapsule,
  StatusCapsuleScope,
} from "@/components/workbench/status-capsule-context"
import { invalidateDeviceImage } from "@/lib/attachments/previews"
import {
  getDefaultSlotRegistry,
  KeyedSlot,
  SingleSlot,
  useSlotEntries,
  useSlotRegistry,
  type SlotRegistry,
} from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { isNativeMobileBridgeActive, nativeOpenLink } from "@/lib/mobile-embed/native-ui"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { ensureDefaultSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type { Control, DeviceRecord, Message } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { isLocalPage, fileKey } from "@/lib/workbench/panel-files"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import {
  browserTabOrdinal,
  reorderPanelTabs,
  terminalTabOrdinal,
  type PanelTabSpec,
  type PanelViewKind,
} from "@/lib/workbench/panel-tabs"
import { devicePathBaseName, resolveDevicePath } from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export { conversationEdits }
export type { PanelTabSpec, PanelViewKind } from "@/lib/workbench/panel-tabs"

/**
 * Converts vertical mouse-wheel movement (`deltaY`) into a horizontal `scrollLeft` pixel delta
 * for the side-panel tab strip while leaving pinch-zoom and native horizontal trackpad swipes untouched.
 */
export function computeHorizontalWheelDelta(
  e: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "ctrlKey">,
  viewportWidth: number,
): number | null {
  if (e.ctrlKey) return null
  const absX = Math.abs(e.deltaX)
  const absY = Math.abs(e.deltaY)
  if (absY === 0 || absX > absY) return null
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(120, viewportWidth) : 1
  const delta = e.deltaY * unit
  return delta === 0 ? null : delta
}

/**
 * Top offset for `SidePanel`'s floating `ScopedStatusCapsule`.
 * Reads the registered `sidepanel.view` Slot metadata so views with flush headers (`file`, `files`,
 * `browser`, `subagent`) push status pills cleanly beneath their toolbar.
 */
export function panelStatusCapsuleClass(
  activeKind: PanelViewKind | null | undefined,
  registry?: SlotRegistry,
): string {
  if (!activeKind) return "top-2"
  const target = registry ?? (ensureDefaultSidePanelSlots(), getDefaultSlotRegistry())
  return target.getKeyed("sidepanel.view", activeKind)?.meta.capsuleTopClass ?? "top-2"
}

function effectiveViewKey(tab: PanelTabSpec) {
  return tab.kind === "file" && isLocalPage(tab.path) ? "browser" : tab.kind
}

/** Memoized tab pane isolating mounted `sidepanel.view` slots from `SidePanel` streaming re-renders. */
const SidePanelTabPane = memo(function SidePanelTabPane(props: {
  tab: PanelTabSpec
  active: boolean
  tabReloadNonce: number
  browserReloadNonce: number
  activeFileEditVersion: number
  hideClass: string
}) {
  const { tab, active, tabReloadNonce, browserReloadNonce, activeFileEditVersion, hideClass } = props
  const slotProps = useMemo(
    () => ({ tab, active, tabReloadNonce, browserReloadNonce, activeFileEditVersion }),
    [tab, active, tabReloadNonce, browserReloadNonce, activeFileEditVersion],
  )
  return (
    <div className={cn("min-h-0 flex-1 flex-col", active ? "flex" : hideClass)}>
      <KeyedSlot name="sidepanel.view" entryKey={effectiveViewKey(tab)} props={slotProps} />
    </div>
  )
})

export const SidePanel = memo(function SidePanel({
  tunnelManager,
  device,
  sessionId,
  cwd,
  cwdPending = false,
  messages,
  control,
  threadEnv,
  detail = "verbose",
  tabs,
  activeId,
  onActivate,
  onCloseTab,
  onCloseTabs,
  onReorderTabs,
  onNewTab,
  onOpenView,
  onOpenPath,
  onOpenSubagent,
  onOpenBrowserUrl,
  onBrowserMeta,
  onTerminal,
  onMissingCwd,
  onClose,
  deviceName,
  activeFileEditVersion = 0,
  clearWinTitlebar = true,
  hideTopControls = false,
  customTabs,
  className,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  /** Optional display name of the target device (used by remote browser port-forward guidance). */
  deviceName?: string
  sessionId: string
  cwd?: string
  /** True while session `cwd` is still hydrating so relative-path file tabs wait before calling `fs_stat`. */
  cwdPending?: boolean
  messages: Message[]
  control: Control | null
  threadEnv?: ThreadEnv
  /** Step-detail preference for SubagentPanelView (defaults to `"verbose"`). */
  detail?: DetailMode
  tabs: readonly PanelTabSpec[]
  activeId: string | null
  onActivate: (id: string) => void
  onCloseTab: (id: string) => void
  onCloseTabs?: (ids: readonly string[]) => void
  /** Persist a new tab ordering across devices after dragging a tab in the tab bar. */
  onReorderTabs?: (orderedIds: string[]) => void
  onNewTab: () => void
  /** Open a view from the new-tab page: navigate the active blank tab, or focus/open that view's tab. */
  onOpenView: (kind: PanelViewKind) => void
  onOpenPath: (path: string, line?: number) => void
  /** Open a subagent timeline in its own tab (or focus the tab already showing it). */
  onOpenSubagent: (subagentId: string, title?: string) => void
  /** Open a URL in a Desktop side-browser tab. */
  onOpenBrowserUrl?: (url: string) => void
  /** Persist a browser tab's live URL and page title. */
  onBrowserMeta?: (tabId: string, patch: { url?: string; title?: string }) => void
  /** A terminal tab created, attached to or lost its device terminal. */
  onTerminal: (tabId: string, terminalId: string | null) => void
  /** Fired when a panel view discovers that the conversation's directory/worktree no longer exists on the device. */
  onMissingCwd?: (cwd: string) => void
  onClose: () => void
  /** Incremented when the Agent completes a tool edit targeting the active file tab so FilePreview auto-refreshes. */
  activeFileEditVersion?: number
  /** Reserve right-side clearance for Windows native titleBarOverlay when docked against the window's right edge. */
  clearWinTitlebar?: boolean
  /** Omit Web's `<GlassPillGroup>` (`[+ ×]`) when native hosts its own Liquid Glass button group aligned to `--aa-panel-tabbar-height`. */
  hideTopControls?: boolean
  customTabs?: { icon: (id: string) => ReactNode; busy?: (id:string)=>boolean; render: (id: string, active: boolean) => ReactNode }
  className?: string
}) {
  const { t } = useI18n()
  const workbench = useOptionalWorkbench()
  const slotRegistry = useSlotRegistry()
  // Subscribe to dynamic `sidepanel.view` registrations so custom view plugins update icons & offsets reactively.
  useSlotEntries("sidepanel.view")

  const isLocalDesktop = isDesktopLocalTarget({
    device,
    tunnelManager,
    isLocalDevice: workbench?.isLocalDevice,
  })
  const tabLabel = (tab: PanelTabSpec): string => {
    if (customTabs && tab.title) return tab.title
    if (tab.kind === "terminal") {
      const ordinal = terminalTabOrdinal(tabs, tab.id)
      return ordinal > 1 ? `${t("panel.terminal")} ${ordinal}` : t("panel.terminal")
    }
    if (tab.kind === "browser") {
      if (tab.title) return tab.title
      if (tab.url) {
        try {
          return new URL(tab.url).host || tab.url
        } catch {
          return tab.url
        }
      }
      const ordinal = browserTabOrdinal(tabs, tab.id)
      return ordinal > 1 ? `${t("panel.browser")} ${ordinal}` : t("panel.browser")
    }
    if (tab.kind === "blank") return t("panel.newTab")
    if (tab.kind === "file") {
      return tab.path ? locations.state.previews.get(fileKey(tab.path, cwd))?.title || devicePathBaseName(tab.path) || tab.path : t("panel.files")
    }
    if (tab.kind === "subagent") return tab.title || t("conv.subagentFallback")
    const registered = slotRegistry.getKeyed("sidepanel.view", effectiveViewKey(tab))
    return registered ? t(registered.meta.labelKey) : t("panel.diff")
  }

  const activeTab = tabs.find((tab) => tab.id === activeId) ?? null
  const activeCapsuleClass = panelStatusCapsuleClass(activeTab && effectiveViewKey(activeTab), slotRegistry)

  const [browserReloadNonces, setBrowserReloadNonces] = useState<Record<string, number>>({})
  const [tabReloadNonces, setTabReloadNonces] = useState<Record<string, number>>({})
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null)
  const [tabDropTarget, setTabDropTarget] = useState<{
    tabId: string
    position: "before" | "after"
  } | null>(null)
  const resolvedDeviceName =
    deviceName ?? workbench?.devices.find((d) => d.id === device?.id)?.name ?? device?.id
  const tablistRef = useRef<HTMLDivElement | null>(null)
  const [tabsOverflow, setTabsOverflow] = useState(false)
  const canReorderTabs = Boolean(onReorderTabs && tabs.length > 1)

  useEffect(() => {
    const el = tablistRef.current
    if (!el) return
    const syncOverflow = () => {
      const next = el.scrollWidth > el.clientWidth + 1
      setTabsOverflow((prev) => (prev === next ? prev : next))
    }
    syncOverflow()
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncOverflow) : null
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [tabs])

  useEffect(() => {
    const el = tablistRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return
      const delta = computeHorizontalWheelDelta(e, el.clientWidth)
      if (delta === null) return
      const maxScrollLeft = el.scrollWidth - el.clientWidth
      const nextLeft = Math.max(0, Math.min(maxScrollLeft, el.scrollLeft + delta))
      if (nextLeft !== el.scrollLeft) {
        el.scrollLeft = nextLeft
      }
      e.preventDefault()
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  const clearTabDrag = useCallback(() => {
    setDraggingTabId(null)
    setTabDropTarget(null)
  }, [])

  const closeMany = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return
      if (onCloseTabs) {
        onCloseTabs(ids)
      } else {
        for (const id of ids) onCloseTab(id)
      }
    },
    [onCloseTab, onCloseTabs],
  )

  const copyText = useCallback(
    (value: string) => {
      void navigator.clipboard
        ?.writeText(value)
        .then(() => toast.success(t("common.copied")))
        .catch(() => toast.error(t("common.copyFailed")))
    },
    [t],
  )

  useEffect(() => {
    if (activeTab?.kind !== "browser") {
      void getDesktopBridge()?.browser?.hideAll()
    }
  }, [activeTab?.kind])

  useEffect(() => {
    return () => {
      void getDesktopBridge()?.browser?.hideAll()
    }
  }, [])

  const edits = useMemo(() => conversationEdits(messages), [messages])
  const locations = usePanelLocations(device?.id, sessionId, cwd, activeTab, onOpenView)
  const panelScope = useCreateSidePanelScope(
    {
      tunnelManager, device, resolvedDeviceName, sessionId, cwd, cwdPending, messages, control,
      ...locations.state, edits, threadEnv, detail, tabs, activeTabId: activeId, canOpenBrowserUrl: Boolean(onOpenBrowserUrl),
    },
    {
      ...locations.actions, onActivateTab: onActivate, onCloseTab, onOpenView, onOpenPath, onOpenSubagent, onTerminal,
      onOpenBrowserUrl: (url) => onOpenBrowserUrl?.(url),
      onBrowserMeta: (tabId, patch) => onBrowserMeta?.(tabId, patch),
      onMissingCwd: (missingPath) => onMissingCwd?.(missingPath),
    },
  )

  return (
    <aside className={cn("@container/panel flex min-h-0 flex-col bg-background", className)}>
      <div
        data-slot="panel-tabbar"
        className={cn(
          "desktop-drag relative flex shrink-0 items-center overflow-hidden",
          hideTopControls ? "h-[var(--aa-panel-tabbar-height,44px)]" : "h-12 md:h-14",
        )}
      >
        <div
          ref={tablistRef}
          role="tablist"
          data-slot="panel-tablist"
          style={
            hideTopControls
              ? {
                  WebkitMaskImage:
                    "linear-gradient(to right, black calc(100% - var(--aa-panel-controls-clearance, 116px) - 24px), transparent calc(100% - var(--aa-panel-controls-clearance, 116px) + 4px))",
                  maskImage:
                    "linear-gradient(to right, black calc(100% - var(--aa-panel-controls-clearance, 116px) - 24px), transparent calc(100% - var(--aa-panel-controls-clearance, 116px) + 4px))",
                }
              : undefined
          }
          className={cn(
            "no-scrollbar flex h-full w-full min-w-0 items-center overflow-x-auto overscroll-x-contain",
            hideTopControls
              ? "scroll-pl-4 scroll-pr-[var(--aa-panel-controls-clearance,116px)] pl-4 pr-[var(--aa-panel-controls-clearance,116px)]"
              : "scroll-pl-3 scroll-pr-24 pl-3 pr-24",
            tabsOverflow && "desktop-no-drag",
            clearWinTitlebar && "desktop-win-tablist-end",
          )}
        >
          {tabs.map((tab, i) => {
            const Icon =
              slotRegistry.getKeyed("sidepanel.view", effectiveViewKey(tab))?.meta.icon ?? LayoutListIcon
            const active = tab.id === activeId
            const prev = tabs[i - 1]
            // Chrome-style tab strip: a hairline between neighbours, none next to the active tab.
            const divider = prev != null && prev.id !== activeId && tab.id !== activeId
            return (
              <Fragment key={tab.id}>
                {prev != null && (
                  <span
                    aria-hidden
                    className={cn(
                      "mx-0.5 h-4 w-px shrink-0 transition-colors",
                      divider ? "bg-border" : "bg-transparent",
                    )}
                  />
                )}
                <div
                  data-tab-id={tab.id}
                  draggable={canReorderTabs}
                  onDragStart={(e) => {
                    if (!canReorderTabs) return
                    const target = e.target as HTMLElement | null
                    if (target?.closest('[data-tab-close="true"]')) {
                      e.preventDefault()
                      return
                    }
                    setDraggingTabId(tab.id)
                    setTabDropTarget(null)
                    e.dataTransfer.effectAllowed = "move"
                    try {
                      e.dataTransfer.setData("application/x-aa-panel-tab", tab.id)
                      e.dataTransfer.setData("text/plain", tab.id)
                    } catch {
                      // ignore restricted drag payloads
                    }
                  }}
                  onDragOver={(e) => {
                    if (!canReorderTabs || !draggingTabId || draggingTabId === tab.id) return
                    e.preventDefault()
                    e.dataTransfer.dropEffect = "move"
                    const rect = e.currentTarget.getBoundingClientRect()
                    const position: "before" | "after" =
                      e.clientX < rect.left + rect.width / 2 ? "before" : "after"
                    setTabDropTarget((prevTarget) =>
                      prevTarget?.tabId === tab.id && prevTarget.position === position
                        ? prevTarget
                        : { tabId: tab.id, position },
                    )
                  }}
                  onDrop={(e) => {
                    if (!canReorderTabs || !onReorderTabs) return
                    e.preventDefault()
                    const fromId =
                      draggingTabId ||
                      e.dataTransfer.getData("application/x-aa-panel-tab") ||
                      e.dataTransfer.getData("text/plain")
                    const rect = e.currentTarget.getBoundingClientRect()
                    const position: "before" | "after" =
                      tabDropTarget?.tabId === tab.id
                        ? tabDropTarget.position
                        : e.clientX < rect.left + rect.width / 2
                          ? "before"
                          : "after"
                    clearTabDrag()
                    if (!fromId || fromId === tab.id) return
                    const next = reorderPanelTabs(tabs, fromId, tab.id, position)
                    if (next !== tabs) {
                      onReorderTabs(next.map((item) => item.id))
                    }
                  }}
                  onDragEnd={clearTabDrag}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault()
                      onCloseTab(tab.id)
                    }
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault()
                  }}
                  onContextMenu={(e) => {
                    const otherIds = tabs
                      .filter((item) => item.id !== tab.id)
                      .map((item) => item.id)
                    const rightIds = tabs.slice(i + 1).map((item) => item.id)
                    const allIds = tabs.map((item) => item.id)
                    const bridge = getDesktopBridge()
                    const hasBrowserUrl =
                      tab.kind === "browser" && Boolean(tab.url && /^https?:\/\//i.test(tab.url))
                    const localTabPath =
                      tab.kind === "file" && tab.path
                        ? resolveDevicePath(tab.path, cwd)
                        : tab.kind === "files"
                          ? cwd
                          : undefined
                    const localTabKind =
                      tab.kind === "files" ? ("folder" as const) : ("file" as const)
                    openLocalPathContextMenu(e, {
                      path: localTabPath,
                      kind: localTabKind,
                      isLocal: isLocalDesktop && Boolean(localTabPath),
                      t,
                      buildEntries: (localEntries) => [
                        ...(tab.kind === "browser"
                          ? [
                              {
                                id: "browser-reload",
                                label: t("panel.browserReload"),
                                icon: "refresh" as const,
                                disabled: !bridge?.browser && !hasBrowserUrl,
                                onSelect: () => {
                                  onActivate(tab.id)
                                  if (bridge?.browser) {
                                    void bridge.browser.reload(tab.id, false)
                                  } else {
                                    setBrowserReloadNonces((prevNonces) => ({
                                      ...prevNonces,
                                      [tab.id]: (prevNonces[tab.id] ?? 0) + 1,
                                    }))
                                  }
                                },
                              },
                              hasBrowserUrl
                                ? {
                                    id: "browser-open-external",
                                    label: t("panel.browserOpenExternal"),
                                    icon: "external-link" as const,
                                    onSelect: () => {
                                      if (tab.url) {
                                        if (isNativeMobileBridgeActive()) nativeOpenLink(tab.url)
                                        else if (bridge) void bridge.openExternal(tab.url)
                                        else window.open(tab.url, "_blank", "noopener,noreferrer")
                                      }
                                    },
                                  }
                                : null,
                              hasBrowserUrl
                                ? {
                                    id: "browser-copy-url",
                                    label: t("panel.copyUrl"),
                                    icon: "link" as const,
                                    onSelect: () => {
                                      if (tab.url) copyText(tab.url)
                                    },
                                  }
                                : null,
                              bridge?.browser
                                ? {
                                    id: "browser-devtools",
                                    label: t("panel.browserDevTools"),
                                    icon: "wrench" as const,
                                    onSelect: () => {
                                      onActivate(tab.id)
                                      void bridge.browser?.toggleDevTools(tab.id)
                                    },
                                  }
                                : null,
                              { type: "separator" as const },
                            ]
                          : []),
                        ...(tab.kind === "file" ||
                        tab.kind === "files" ||
                        tab.kind === "diff" ||
                        tab.kind === "subagent"
                          ? [
                              {
                                id: "tab-refresh",
                                label: t("common.refresh"),
                                icon: "refresh" as const,
                                onSelect: () => {
                                  onActivate(tab.id)
                                  if (tab.kind === "file" && tab.path && device) {
                                    const resolved = resolveDevicePath(tab.path, cwd)
                                    if (resolved) {
                                      sharedFilePreviewCache.delete(device.id, resolved)
                                      invalidateDeviceImage(device.id, resolved)
                                    }
                                  }
                                  setTabReloadNonces((prevNonces) => ({
                                    ...prevNonces,
                                    [tab.id]: (prevNonces[tab.id] ?? 0) + 1,
                                  }))
                                },
                              },
                              { type: "separator" as const },
                            ]
                          : []),
                        ...(localEntries.length > 0
                          ? [...localEntries, { type: "separator" as const }]
                          : []),
                        ...(tab.kind === "file" && tab.path
                          ? [
                              {
                                id: "file-copy-path",
                                label: t("panel.copyPath"),
                                icon: "copy" as const,
                                onSelect: () => {
                                  if (tab.path) copyText(resolveDevicePath(tab.path, cwd) || tab.path)
                                },
                              },
                              {
                                id: "file-copy-name",
                                label: t("panel.copyName"),
                                icon: "file" as const,
                                onSelect: () => {
                                  if (tab.path) copyText(devicePathBaseName(tab.path) || tab.path)
                                },
                              },
                              { type: "separator" as const },
                            ]
                          : []),
                        {
                          id: "close-tab",
                          label: t("panel.closeTab"),
                          icon: "x",
                          onSelect: () => onCloseTab(tab.id),
                        },
                        {
                          id: "close-other-tabs",
                          label: t("panel.closeOtherTabs"),
                          icon: "x",
                          disabled: otherIds.length === 0,
                          onSelect: () => closeMany(otherIds),
                        },
                        {
                          id: "close-tabs-right",
                          label: t("panel.closeTabsToRight"),
                          icon: "x",
                          disabled: rightIds.length === 0,
                          onSelect: () => closeMany(rightIds),
                        },
                        { type: "separator" },
                        {
                          id: "close-all-tabs",
                          label: t("panel.closeAllTabs"),
                          icon: "x",
                          onSelect: () => closeMany(allIds),
                        },
                      ],
                    })
                  }}
                  className={cn(
                    "desktop-no-drag group/tab relative flex shrink-0 items-center rounded-full transition-colors",
                    hideTopControls ? "h-[40px]" : "h-8",
                    active
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:bg-secondary/50 hover:text-foreground",
                    draggingTabId === tab.id && "opacity-45",
                  )}
                >
                  {tabDropTarget?.tabId === tab.id &&
                    draggingTabId &&
                    draggingTabId !== tab.id && (
                      <span
                        aria-hidden="true"
                        data-slot="tab-drop-indicator"
                        data-position={tabDropTarget.position}
                        className={cn(
                          "pointer-events-none absolute top-1 bottom-1 z-20 w-0.5 rounded-full bg-foreground/80",
                          tabDropTarget.position === "before" ? "-left-1" : "-right-1",
                        )}
                      />
                    )}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={(e) => {
                      onActivate(tab.id)
                      e.currentTarget.scrollIntoView({ inline: "nearest", block: "nearest" })
                    }}
                    className={cn(
                      "flex max-w-48 items-center gap-1.5 rounded-full py-0 pr-2 pl-3.5 text-sm @max-[340px]/panel:w-8 @max-[340px]/panel:justify-center @max-[340px]/panel:px-0",
                      hideTopControls ? "h-[40px]" : "h-8",
                    )}
                  >
                    {customTabs ? customTabs.icon(tab.id) : tab.kind === "file" && tab.path ? (
                      <FileTypeIcon path={tab.path} className="size-3.5 shrink-0" />
                    ) : (
                      <Icon className="size-3.5 shrink-0" />
                    )}
                    <span className="hidden truncate @min-[340px]/panel:inline">{tabLabel(tab)}</span>
                  </button>
                  <button
                    type="button"
                    data-tab-close="true"
                    aria-label={t("panel.closeTab")}
                    onClick={() => onCloseTab(tab.id)}
                    className={cn(
                      "mr-1.5 flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground",
                      active
                        ? "opacity-100"
                        : "opacity-70 group-hover/tab:opacity-100 focus-visible:opacity-100 @max-[340px]/panel:hidden",
                    )}
                  >
                    {!active && customTabs?.busy?.(tab.id) ? <span className="size-1.5 rounded-full bg-foreground"/> : <XIcon className="size-3" />}
                  </button>
                </div>
              </Fragment>
            )
          })}
        </div>
        <SingleSlot
          name="sidepanel.toolbar.actions"
          props={{ onNewTab, onClose, clearWinTitlebar, hideTopControls }}
        />
      </div>
      <StatusCapsuleScope>
        <SidePanelSessionProvider store={panelScope.store} actions={panelScope.actions}>
          <div
            data-slot="panel-body"
            className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <ScopedStatusCapsule className={activeCapsuleClass} />
            {tabs.map((tab) => {
              const active = tab.id === activeId
              if (customTabs) return <Fragment key={tab.id}>{customTabs.render(tab.id, active)}</Fragment>
              const viewEntry = slotRegistry.getKeyed("sidepanel.view", effectiveViewKey(tab))
              const hideClass =
                viewEntry?.meta.useContentVisibilityWhenHidden !== false
                  ? "hidden [content-visibility:hidden]"
                  : "hidden"
              return (
                <SidePanelTabPane
                  key={tab.id}
                  tab={tab}
                  active={active}
                  tabReloadNonce={tabReloadNonces[tab.id] ?? 0}
                  browserReloadNonce={browserReloadNonces[tab.id] ?? 0}
                  activeFileEditVersion={active && tab.kind === "file" ? activeFileEditVersion : 0}
                  hideClass={hideClass}
                />
              )
            })}
            {activeTab === null && (
              <button
                type="button"
                onClick={onNewTab}
                className="flex min-h-0 w-full flex-1 cursor-pointer flex-col items-center justify-center gap-2 text-muted-foreground transition-colors hover:bg-surface-hover/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-inset focus-visible:outline-none"
              >
                <PlusIcon className="size-6 stroke-[1.5]" aria-hidden />
                <span className="text-xs">{t("panel.noTabs")}</span>
              </button>
            )}
          </div>
        </SidePanelSessionProvider>
      </StatusCapsuleScope>
    </aside>
  )
})
