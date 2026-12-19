"use client"

// The conversation's right side panel (client-experience-proposal §2.4; Effi Cloud's tool panel; v2 session tool
// sidebar). It is organized as tabs the user adds and closes, like a browser's: a blank tab's new-tab page (files,
// changes, terminal, and the session's plan, slots and background tasks), Files (the conversation's directory, and
// files the thread points at), Changes (what this conversation's edits did, and the directory's uncommitted git diff)
// and Terminal (one or more in the conversation's directory). The page decides where the panel sits: beside the
// thread (≥ 1280), over it (768–1279) or in a bottom sheet (phones).
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangleIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudUploadIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  FilesIcon,
  FileTextIcon,
  FolderXIcon,
  GlobeIcon,
  LayoutListIcon,
  LoaderCircleIcon,
  MessageCircleQuestionMarkIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { diffCounts, isUnifiedDiffPatch, lineDiff } from "@/components/conversation/diff"
import type { ThreadEnv } from "@/components/conversation/env"
import { PanelNewTab } from "@/components/conversation/panel-new-tab"
import { SideBrowserView } from "@/components/conversation/side-browser-view"
import { SideQuestionPanel, type SideQuestionPanelProps } from "@/components/conversation/side-question-panel"
import type { DetailMode } from "@/components/conversation/steps"
import { SubagentPanelView } from "@/components/conversation/subagent-view"
import { ScrollRootContext, VirtualChunkList } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { TerminalView } from "@/components/terminal/terminal-view"
import { Button } from "@/components/ui/button"
import { CodeBlock, CodeBlockContent, CodeBlockLine } from "@/components/ui/code-block"
import { useFixedWindowRange } from "@/components/ui/virtual-list"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { GlassPillGroup } from "@/components/ui/glass-pill"
import { FileBrowser, FilePreview, FileTypeIcon } from "@/components/workbench/file-browser"
import { LocalPathDropdownActions } from "@/components/workbench/local-file-actions"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { ScopedStatusCapsule, StatusCapsuleScope, useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { invalidateDeviceImage, invalidateDeviceImages } from "@/lib/attachments/previews"
import { useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import { inspectRpcError, isMissingCwdRpcError, isMissingPathRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { clientLabel } from "@/lib/terminal/label"
import { createMeshTerminalTransport } from "@/lib/terminal/mesh-transport"
import type { Control, DeviceRecord, Message, TerminalInfo, ToolPart } from "@/lib/types/v3"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { isNativeMobileBridgeActive, nativeOpenLink } from "@/lib/mobile-embed/native-ui"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"
import { browserTabOrdinal, reorderPanelTabs, terminalTabOrdinal, type PanelTabSpec, type PanelViewKind } from "@/lib/workbench/panel-tabs"
import { devicePathBaseName, isWorktreePath, projectCwdOf, projectName, resolveDevicePath, tildePath } from "@/lib/workbench/tree"
import { parseUnifiedDiff, type DiffFile, type DiffLine } from "@/lib/workbench/unified-diff"
import { languageForPath } from "@/lib/workbench/file-lang"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import { HIGHLIGHT_MAX_LINES, useHighlightedDiff } from "@/hooks/use-highlighted-diff"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export type { PanelTabSpec, PanelViewKind } from "@/lib/workbench/panel-tabs"

const TAB_ICON: Record<PanelViewKind, typeof FilesIcon> = {
  blank: LayoutListIcon,
  files: FilesIcon,
  diff: FileDiffIcon,
  terminal: SquareTerminalIcon,
  file: FileTextIcon,
  subagent: BotIcon,
  browser: GlobeIcon,
  btw: MessageCircleQuestionMarkIcon,
}

/**
 * Converts vertical mouse-wheel movement (`deltaY`) into a horizontal `scrollLeft` pixel delta
 * for the side-panel tab strip while leaving pinch-zoom and native horizontal trackpad swipes untouched.
 */
export function computeHorizontalWheelDelta(
  e: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "ctrlKey">,
  viewportWidth: number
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
 * Views that render their own flush header/toolbar inside `[data-slot="panel-body"]` (`file`, `files`, `browser`,
 * `subagent`) push the capsule cleanly beneath that header so error/status pills never obscure filenames or action buttons.
 */
export function panelStatusCapsuleClass(activeKind: PanelViewKind | null | undefined): string {
  switch (activeKind) {
    case "file":
      return "top-[3.25rem]"
    case "files":
      return "top-12"
    case "browser":
      return "top-14"
    case "subagent":
      return "top-16"
    default:
      return "top-2"
  }
}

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
  sideQuestions,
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
  /** The conversation's side questions (`/btw`), for the btw tab. */
  sideQuestions?: SideQuestionPanelProps
  className?: string
}) {
  const { t } = useI18n()
  const workbench = useOptionalWorkbench()
  const isLocalDesktop = isDesktopLocalTarget({
    device,
    tunnelManager,
    isLocalDevice: workbench?.isLocalDevice,
  })
  const tabLabel = (tab: PanelTabSpec): string => {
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
    if (tab.kind === "file") return tab.path ? (devicePathBaseName(tab.path) || tab.path) : t("panel.files")
    if (tab.kind === "subagent") return tab.title || t("conv.subagentFallback")
    if (tab.kind === "btw") return t("panel.btw")
    return tab.kind === "files" ? t("panel.files") : t("panel.diff")
  }
  const activeTab = tabs.find((tab) => tab.id === activeId) ?? null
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
    [onCloseTab, onCloseTabs]
  )
  const copyText = useCallback(
    (value: string) => {
      void navigator.clipboard
        ?.writeText(value)
        .then(() => toast.success(t("common.copied")))
        .catch(() => toast.error(t("common.copyFailed")))
    },
    [t]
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
  const newTabPageProps = {
    tunnelManager,
    device,
    sessionId,
    cwd,
    messages,
    control,
    edits,
    tabs,
    activeTabId: activeId,
    onActivateTab: onActivate,
    onCloseTab,
    onOpen: onOpenView,
    onOpenPath,
    onOpenSubagent,
    onOpenBrowserUrl,
    sideQuestions: Boolean(sideQuestions?.available),
  }

  return (
    <aside className={cn("@container/panel flex min-h-0 flex-col bg-background", className)}>
      <div
        data-slot="panel-tabbar"
        className={cn(
          "desktop-drag relative flex shrink-0 items-center overflow-hidden",
          hideTopControls ? "h-[var(--aa-panel-tabbar-height,44px)]" : "h-12 md:h-14"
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
            clearWinTitlebar && "desktop-win-tablist-end"
          )}
        >
          {tabs.map((tab, i) => {
            const Icon = TAB_ICON[tab.kind]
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
                      divider ? "bg-border" : "bg-transparent"
                    )}
                  />
                )}
                <div
                data-tab-id={tab.id}
                draggable={canReorderTabs}
                onDragStart={(e) => {
                  if (!canReorderTabs) return
                  // Avoid starting a drag when pressing the close button directly.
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
                  setTabDropTarget((prev) =>
                    prev?.tabId === tab.id && prev.position === position
                      ? prev
                      : { tabId: tab.id, position }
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
                    onReorderTabs(next.map((t) => t.id))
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
                  // A middle press would otherwise start the browser's auto-scroll.
                  if (e.button === 1) e.preventDefault()
                }}
                onContextMenu={(e) => {
                  const otherIds = tabs.filter((item) => item.id !== tab.id).map((item) => item.id)
                  const rightIds = tabs.slice(i + 1).map((item) => item.id)
                  const allIds = tabs.map((item) => item.id)
                  const bridge = getDesktopBridge()
                  const hasBrowserUrl = tab.kind === "browser" && Boolean(tab.url && /^https?:\/\//i.test(tab.url))
                  const localTabPath =
                    tab.kind === "file" && tab.path
                      ? resolveDevicePath(tab.path, cwd)
                      : tab.kind === "files"
                        ? cwd
                        : undefined
                  const localTabKind = tab.kind === "files" ? ("folder" as const) : ("file" as const)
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
                                  setBrowserReloadNonces((prev) => ({
                                    ...prev,
                                    [tab.id]: (prev[tab.id] ?? 0) + 1,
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
                      ...(tab.kind === "file" || tab.kind === "files" || tab.kind === "diff" || tab.kind === "subagent"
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
                                setTabReloadNonces((prev) => ({
                                  ...prev,
                                  [tab.id]: (prev[tab.id] ?? 0) + 1,
                                }))
                              },
                            },
                            { type: "separator" as const },
                          ]
                        : []),
                      ...(localEntries.length > 0 ? [...localEntries, { type: "separator" as const }] : []),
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
                  draggingTabId === tab.id && "opacity-45"
                )}
              >
                {tabDropTarget?.tabId === tab.id && draggingTabId && draggingTabId !== tab.id && (
                  <span
                    aria-hidden="true"
                    data-slot="tab-drop-indicator"
                    data-position={tabDropTarget.position}
                    className={cn(
                      "pointer-events-none absolute top-1 bottom-1 z-20 w-0.5 rounded-full bg-foreground/80",
                      tabDropTarget.position === "before" ? "-left-1" : "-right-1"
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
                    hideTopControls ? "h-[40px]" : "h-8"
                  )}
                >
                  {tab.kind === "file" && tab.path ? (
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
                      : "opacity-70 group-hover/tab:opacity-100 focus-visible:opacity-100 @max-[340px]/panel:hidden"
                  )}
                >
                  <XIcon className="size-3" />
                </button>
              </div>
              </Fragment>
            )
          })}
        </div>
        {!hideTopControls && (
          <>
            <div
              aria-hidden
              className={cn(
                "pointer-events-none absolute inset-y-0 right-0 z-10 w-24 bg-gradient-to-l from-background from-15% via-background/30 via-50% to-transparent",
                clearWinTitlebar && "desktop-win-tablist-fade-end"
              )}
            />
            <GlassPillGroup
              aria-label={t("conv.togglePanel")}
              className={cn(
                "absolute top-1/2 right-3 z-20 -translate-y-1/2",
                clearWinTitlebar && "desktop-win-floating-end"
              )}
            >
              <Button variant="ghost" size="icon-sm" aria-label={t("panel.addTab")} onClick={onNewTab}>
                <PlusIcon className="size-4" />
              </Button>
              <Button variant="ghost" size="icon-sm" aria-label={t("panel.close")} onClick={onClose}>
                <XIcon className="size-4" />
              </Button>
            </GlassPillGroup>
          </>
        )}
      </div>
      <StatusCapsuleScope>
        <div data-slot="panel-body" className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScopedStatusCapsule className={panelStatusCapsuleClass(activeTab?.kind)} />
        {tabs.map((tab) => {
          const active = tab.id === activeId
          if (tab.kind === "terminal") {
            // Every open terminal stays mounted, so switching tabs does not drop its attach.
            return (
              <div key={tab.id} className={cn("min-h-0 flex-1 flex-col", active ? "flex" : "hidden")}>
                <ConversationTerminal
                  tunnelManager={tunnelManager}
                  device={device}
                  sessionId={sessionId}
                  cwd={cwd}
                  tabId={tab.id}
                  active={active}
                  terminalId={tab.terminalId}
                  onTerminal={(terminalId) => onTerminal(tab.id, terminalId)}
                  onMissingCwd={onMissingCwd}
                  storageKey={terminalStorageKey(device?.id ?? "", sessionId, tab.id)}
                  legacyKey={terminalStorageKey(device?.id ?? "", sessionId)}
                />
              </div>
            )
          }
          if (tab.kind === "browser") {
            // Keep open browser tabs mounted so Web iframes preserve state across tab switches;
            // Desktop WebContentsView syncs layout only while `active` is true.
            return (
              <div key={tab.id} className={cn("min-h-0 flex-1 flex-col", active ? "flex" : "hidden")}>
                <SideBrowserView
                  tabId={tab.id}
                  initialUrl={tab.url}
                  active={active}
                  reloadNonce={browserReloadNonces[tab.id] ?? 0}
                  tunnelManager={tunnelManager}
                  device={device}
                  deviceName={resolvedDeviceName}
                  onMetaChange={(patch) => onBrowserMeta?.(tab.id, patch)}
                  onOpenNewTab={(url) => onOpenBrowserUrl?.(url)}
                  className="min-h-0 flex-1"
                />
              </div>
            )
          }
          if (tab.kind === "files") {
            // Keep open file-tree tabs mounted while switching tabs so expanded folders & scroll stay intact.
            return (
              <div
                key={tab.id}
                className={cn(
                  "min-h-0 flex-1 flex-col",
                  active ? "flex" : "hidden [content-visibility:hidden]"
                )}
              >
                <FileBrowser
                  tunnelManager={tunnelManager}
                  device={device}
                  initialPath={cwd}
                  active={active}
                  reloadNonce={tabReloadNonces[tab.id] ?? 0}
                  onOpenFile={onOpenPath}
                  onMissingInitialPath={onMissingCwd}
                  layout="stack"
                  flush
                  className="min-h-0 flex-1"
                />
              </div>
            )
          }
          if (tab.kind === "file") {
            // Keep open file previews mounted so scroll position, view modes, search & unsaved drafts survive tab switches.
            return (
              <div
                key={tab.id}
                className={cn(
                  "min-h-0 flex-1 flex-col",
                  active ? "flex" : "hidden [content-visibility:hidden]"
                )}
              >
                <FilePreview
                  tunnelManager={tunnelManager}
                  device={device}
                  path={tab.path ?? cwd ?? ""}
                  cwd={cwd}
                  cwdPending={cwdPending}
                  active={active}
                  targetLine={tab.line}
                  lineNonce={tab.lineNonce}
                  changeVersion={active ? activeFileEditVersion : 0}
                  reloadNonce={tabReloadNonces[tab.id] ?? 0}
                  onOpenPath={onOpenPath}
                  threadEnv={threadEnv}
                  flush
                  className="min-h-0 flex-1"
                />
              </div>
            )
          }
          if (tab.kind === "subagent" && tab.subagentId) {
            return (
              <div
                key={tab.id}
                className={cn(
                  "min-h-0 flex-1 flex-col",
                  active ? "flex" : "hidden [content-visibility:hidden]"
                )}
              >
                <SubagentPanelView
                  tunnelManager={tunnelManager}
                  device={device}
                  sessionId={sessionId}
                  subagentId={tab.subagentId}
                  title={tab.title}
                  messages={messages}
                  threadEnv={threadEnv}
                  detail={detail}
                  active={active}
                  reloadNonce={tabReloadNonces[tab.id] ?? 0}
                  className="min-h-0 flex-1"
                />
              </div>
            )
          }
          if (tab.kind === "btw") {
            return sideQuestions ? (
              <div
                key={tab.id}
                className={cn(
                  "min-h-0 flex-1 flex-col",
                  active ? "flex" : "hidden [content-visibility:hidden]"
                )}
              >
                <SideQuestionPanel {...sideQuestions} className="min-h-0 flex-1" />
              </div>
            ) : null
          }
          if (tab.kind === "diff") {
            return (
              <div
                key={tab.id}
                className={cn(
                  "min-h-0 flex-1 flex-col",
                  active ? "flex" : "hidden [content-visibility:hidden]"
                )}
              >
                <ChangesTab
                  tunnelManager={tunnelManager}
                  device={device}
                  cwd={cwd}
                  messages={messages}
                  sessionStatus={control?.state}
                  active={active}
                  reloadNonce={tabReloadNonces[tab.id] ?? 0}
                  onOpenPath={onOpenPath}
                  onMissingCwd={onMissingCwd}
                />
              </div>
            )
          }
          return (
            <div
              key={tab.id}
              className={cn(
                "min-h-0 flex-1 flex-col",
                active ? "flex" : "hidden [content-visibility:hidden]"
              )}
            >
              <PanelNewTab {...newTabPageProps} currentTabId={tab.id} active={active} />
            </div>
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
      </StatusCapsuleScope>
    </aside>
  )
})

// ── Changes ───────────────────────────────────────────────────────────────────────────────────────────────────────

const DIFF_LINE_HEIGHT_PX = 20
const DIFF_VIRTUAL_THRESHOLD = 150
const DIFF_OVERSCAN_LINES = 25

function DiffLines({ path, lines }: { path: string; lines: DiffLine[] }) {
  const highlighted = useHighlightedDiff(lines, languageForPath(path, ""))
  const scrollRef = useRef<HTMLPreElement>(null)
  const win = useFixedWindowRange({
    containerRef: scrollRef,
    count: lines.length,
    rowHeight: DIFF_LINE_HEIGHT_PX,
    threshold: DIFF_VIRTUAL_THRESHOLD,
    overscan: DIFF_OVERSCAN_LINES,
  })
  const visible = win.virtualized ? lines.slice(win.startIndex, win.endIndex) : lines
  return (
    <CodeBlock size="sm" className="rounded-xl border-0 bg-background">
      <CodeBlockContent ref={scrollRef} className="max-h-96 text-xs">
        {win.topSpacerPx > 0 && <span aria-hidden className="block" style={{ height: win.topSpacerPx }} />}
        {visible.map((l, offset) => {
          const i = win.startIndex + offset
          return l.kind === "hunk" ? (
            <CodeBlockLine key={i} className="text-muted-foreground">
              {l.text}
            </CodeBlockLine>
          ) : (
            <CodeBlockLine key={i} variant={l.kind === "add" ? "added" : l.kind === "del" ? "removed" : "default"}>
              {highlighted[i]}
            </CodeBlockLine>
          )
        })}
        {win.bottomSpacerPx > 0 && <span aria-hidden className="block" style={{ height: win.bottomSpacerPx }} />}
      </CodeBlockContent>
    </CodeBlock>
  )
}

function Counts({ add, del }: { add: number; del: number }) {
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums">
      <span className="text-success">+{add}</span> <span className="text-destructive">−{del}</span>
    </span>
  )
}

function FileRow({
  file,
  device,
  cwd,
  defaultOpen,
  onOpenPath,
}: {
  file: DiffFile
  device?: TunnelDevice | null
  cwd?: string
  defaultOpen?: boolean
  onOpenPath?: (path: string) => void
}) {
  const { t } = useI18n()
  const workbench = useOptionalWorkbench()
  const isLocalDesktop = isDesktopLocalTarget({
    device,
    isLocalDevice: workbench?.isLocalDevice,
  })
  const driveTransfers = useOptionalDriveTransfers()
  const driveEnabled = Boolean(driveTransfers?.driveEnabled && device && device.presence === "online")
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const fullPath = resolveDevicePath(file.path, cwd)
  const fileName = devicePathBaseName(file.path) || file.path
  const copyVal = (val: string) =>
    void navigator.clipboard
      ?.writeText(val)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))
  return (
    <li className="group/row rounded-2xl bg-card">
      <div
        className="flex min-w-0 items-center"
        onContextMenu={(e) =>
          openLocalPathContextMenu(e, {
            path: fullPath,
            kind: "file",
            isLocal: isLocalDesktop,
            t,
            buildEntries: (localEntries) => [
              {
                id: "toggle",
                label: open ? t("wb.collapse") : t("wb.expand"),
                icon: open ? "chevron-down" : "chevron-right",
                onSelect: () => setOpen((v) => !v),
              },
              onOpenPath
                ? {
                    id: "open-in-tab",
                    label: t("panel.openInTab"),
                    icon: "external-link",
                    onSelect: () => onOpenPath(fullPath),
                  }
                : null,
              driveEnabled && device
                ? {
                    id: "upload-to-drive",
                    label: t("drive.uploadToDrive"),
                    icon: "arrow-up",
                    onSelect: () => {
                      driveTransfers?.enqueueDeviceFile({ device, path: fullPath, name: fileName })
                    },
                  }
                : null,
              ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
              { type: "separator" },
              {
                id: "copy-path",
                label: t("panel.copyPath"),
                icon: "copy",
                onSelect: () => copyVal(fullPath),
              },
              {
                id: "copy-name",
                label: t("panel.copyName"),
                icon: "copy",
                onSelect: () => copyVal(fileName),
              },
            ],
          })
        }
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex h-10 min-w-0 flex-1 items-center gap-2 pl-3 pr-1 text-left text-xs"
        >
          <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={file.path}>
            {file.path}
          </span>
          <Counts add={file.additions} del={file.deletions} />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("drive.moreActions", { name: fileName })}
                className="mr-1.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100"
              />
            }
          >
            <EllipsisIcon className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => setOpen((v) => !v)}>
              {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
              {open ? t("wb.collapse") : t("wb.expand")}
            </DropdownMenuItem>
            {onOpenPath && (
              <DropdownMenuItem onClick={() => onOpenPath(fullPath)}>
                <ExternalLinkIcon />
                {t("panel.openInTab")}
              </DropdownMenuItem>
            )}
            {driveEnabled && device && (
              <DropdownMenuItem
                onClick={() => driveTransfers?.enqueueDeviceFile({ device, path: fullPath, name: fileName })}
              >
                <CloudUploadIcon />
                {t("drive.uploadToDrive")}
              </DropdownMenuItem>
            )}
            {isLocalDesktop && <LocalPathDropdownActions path={fullPath} kind="file" />}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => copyVal(fullPath)}>
              <CopyIcon />
              {t("panel.copyPath")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => copyVal(fileName)}>
              <CopyIcon />
              {t("panel.copyName")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {open && file.lines.length > 0 && (
        <div className="px-2 pb-2">
          <DiffLines path={file.path} lines={file.lines} />
        </div>
      )}
    </li>
  )
}

/** The edits this conversation's tool calls made, per file (from ToolPart.diffs). */
export function conversationEdits(messages: Message[]): DiffFile[] {
  const byPath = new Map<string, DiffFile>()
  for (const m of messages) {
    if (m.role !== "assistant") continue
    const part = m.parts[0]
    if (part.type !== "tool") continue
    for (const d of (part as ToolPart).diffs ?? []) {
      if (isUnifiedDiffPatch(d.old_text, d.new_text)) {
        const parsed = parseUnifiedDiff(d.new_text)
        if (parsed.length > 0) {
          for (const pf of parsed) {
            const key = pf.path || d.path
            const file = byPath.get(key) ?? {
              path: key,
              status: pf.status,
              additions: 0,
              deletions: 0,
              lines: [],
            }
            file.additions += pf.additions
            file.deletions += pf.deletions
            file.lines.push(...pf.lines)
            byPath.set(key, file)
          }
          continue
        }
      }
      const rows = lineDiff(d.old_text ?? "", d.new_text)
      const counts = diffCounts(rows)
      const file = byPath.get(d.path) ?? {
        path: d.path,
        status: d.old_text == null ? ("added" as const) : ("modified" as const),
        additions: 0,
        deletions: 0,
        lines: [],
      }
      file.additions += counts.additions
      file.deletions += counts.deletions
      file.lines.push(
        { kind: "hunk", text: `@@ ${part.title}` },
        ...rows.map((r) => ({ kind: r.kind, text: r.text }) as DiffLine)
      )
      byPath.set(d.path, file)
    }
  }
  return [...byPath.values()]
}

/** A new file's content, all of it added, highlighted by its extension (a binary file's placeholder stays plain). */
function UntrackedContent({ path, content, binary }: { path: string; content: string; binary: boolean }) {
  const lines = useMemo(() => content.split("\n"), [content])
  const language = binary || lines.length > HIGHLIGHT_MAX_LINES ? "" : languageForPath(path, "")
  const highlighted = useHighlightedCode(language ? content : "", language)
  const scrollRef = useRef<HTMLPreElement>(null)
  const win = useFixedWindowRange({
    containerRef: scrollRef,
    count: lines.length,
    rowHeight: DIFF_LINE_HEIGHT_PX,
    threshold: DIFF_VIRTUAL_THRESHOLD,
    overscan: DIFF_OVERSCAN_LINES,
  })
  const visible = win.virtualized ? lines.slice(win.startIndex, win.endIndex) : lines
  return (
    <CodeBlock size="sm" className="rounded-xl border-0 bg-background">
      <CodeBlockContent ref={scrollRef} className="max-h-72 text-xs">
        {win.topSpacerPx > 0 && <span aria-hidden className="block" style={{ height: win.topSpacerPx }} />}
        {visible.map((line, offset) => {
          const idx = win.startIndex + offset
          return (
            <CodeBlockLine key={idx} variant="added">
              {language ? (highlighted[idx] ?? line) : line}
            </CodeBlockLine>
          )
        })}
        {win.bottomSpacerPx > 0 && <span aria-hidden className="block" style={{ height: win.bottomSpacerPx }} />}
      </CodeBlockContent>
    </CodeBlock>
  )
}

function UntrackedRow({
  tunnelManager,
  device,
  cwd,
  relPath,
  refreshNonce = 0,
  onOpenPath,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  cwd: string
  relPath: string
  refreshNonce?: number
  onOpenPath?: (path: string) => void
}) {
  const { t } = useI18n()
  const workbench = useOptionalWorkbench()
  const isLocalDesktop = isDesktopLocalTarget({
    device,
    tunnelManager,
    isLocalDevice: workbench?.isLocalDevice,
  })
  const driveTransfers = useOptionalDriveTransfers()
  const driveEnabled = Boolean(driveTransfers?.driveEnabled && device && device.presence === "online")
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState<string | null>(null)
  const [binary, setBinary] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fullPath = cwd.endsWith("/") || cwd.endsWith("\\") ? `${cwd}${relPath}` : `${cwd}/${relPath}`
  const fileName = relPath.split(/[\\/]/).pop() ?? relPath
  const copyVal = (val: string) =>
    void navigator.clipboard
      ?.writeText(val)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))

  const readUntracked = useCallback(async () => {
    if (!tunnelManager || !device) return
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.readFile(device, fullPath, { maxBytes: 256 * 1024 })
      setBinary(res.encoding === "base64")
      setContent(res.encoding === "base64" ? t("panel.binary") : res.content)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [device, fullPath, t, tunnelManager])

  const lastRefreshNonceRef = useRef(refreshNonce)
  useEffect(() => {
    if (refreshNonce === lastRefreshNonceRef.current) return
    lastRefreshNonceRef.current = refreshNonce
    let alive = true
    queueMicrotask(() => {
      if (!alive) return
      setContent(null)
      setError(null)
      if (open) {
        void readUntracked()
      }
    })
    return () => {
      alive = false
    }
  }, [open, readUntracked, refreshNonce])

  const toggle = async () => {
    const next = !open
    setOpen(next)
    if (!next || content !== null || !tunnelManager || !device) return
    await readUntracked()
  }

  return (
    <li className="group/row rounded-2xl bg-card">
      <div
        className="flex min-w-0 items-center"
        onContextMenu={(e) =>
          openLocalPathContextMenu(e, {
            path: fullPath,
            kind: "file",
            isLocal: isLocalDesktop,
            t,
            buildEntries: (localEntries) => [
              {
                id: "toggle",
                label: open ? t("wb.collapse") : t("wb.expand"),
                icon: open ? "chevron-down" : "chevron-right",
                onSelect: () => void toggle(),
              },
              onOpenPath
                ? {
                    id: "open-in-tab",
                    label: t("panel.openInTab"),
                    icon: "external-link",
                    onSelect: () => onOpenPath(fullPath),
                  }
                : null,
              driveEnabled && device
                ? {
                    id: "upload-to-drive",
                    label: t("drive.uploadToDrive"),
                    icon: "arrow-up",
                    onSelect: () => {
                      driveTransfers?.enqueueDeviceFile({ device, path: fullPath, name: fileName })
                    },
                  }
                : null,
              ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
              { type: "separator" },
              {
                id: "copy-path",
                label: t("panel.copyPath"),
                icon: "copy",
                onSelect: () => copyVal(fullPath),
              },
              {
                id: "copy-name",
                label: t("panel.copyName"),
                icon: "copy",
                onSelect: () => copyVal(fileName),
              },
            ],
          })
        }
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => void toggle()}
          className="flex h-10 min-w-0 flex-1 items-center gap-2 pl-3 pr-1 text-left text-xs"
        >
          <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={relPath}>
            {relPath}
          </span>
          <span className="shrink-0 font-mono text-xs text-success">U</span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("drive.moreActions", { name: fileName })}
                className="mr-1.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100"
              />
            }
          >
            <EllipsisIcon className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => void toggle()}>
              {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
              {open ? t("wb.collapse") : t("wb.expand")}
            </DropdownMenuItem>
            {onOpenPath && (
              <DropdownMenuItem onClick={() => onOpenPath(fullPath)}>
                <ExternalLinkIcon />
                {t("panel.openInTab")}
              </DropdownMenuItem>
            )}
            {driveEnabled && device && (
              <DropdownMenuItem
                onClick={() => driveTransfers?.enqueueDeviceFile({ device, path: fullPath, name: fileName })}
              >
                <CloudUploadIcon />
                {t("drive.uploadToDrive")}
              </DropdownMenuItem>
            )}
            {isLocalDesktop && <LocalPathDropdownActions path={fullPath} kind="file" />}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => copyVal(fullPath)}>
              <CopyIcon />
              {t("panel.copyPath")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => copyVal(fileName)}>
              <CopyIcon />
              {t("panel.copyName")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {open && (
        <div className="px-2 pb-2">
          {loading ? (
            <p className="flex items-center gap-1.5 px-2 py-2 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              {t("common.loading")}
            </p>
          ) : error ? (
            <p className="px-2 py-1 text-xs text-destructive">{error}</p>
          ) : (
            <UntrackedContent path={relPath} content={content ?? ""} binary={binary} />
          )}
        </div>
      )}
    </li>
  )
}

function ChangesTab({
  tunnelManager,
  device,
  cwd,
  messages,
  sessionStatus,
  active = true,
  reloadNonce = 0,
  onOpenPath,
  onMissingCwd,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  cwd?: string
  messages: Message[]
  sessionStatus?: Control["state"]
  active?: boolean
  reloadNonce?: number
  onOpenPath?: (path: string) => void
  onMissingCwd?: (cwd: string) => void
}) {
  const { t } = useI18n()
  const edits = useMemo(() => conversationEdits(messages), [messages])
  const [overrideCwd, setOverrideCwd] = useState<{ base: string; target: string } | null>(null)
  const activeCwd = overrideCwd && overrideCwd.base === (cwd ?? "") ? overrideCwd.target : cwd
  const viewingMainRepo = Boolean(overrideCwd && overrideCwd.base === (cwd ?? ""))
  const [git, setGit] = useState<{
    repo: boolean
    staged: DiffFile[]
    unstaged: DiffFile[]
    untracked: string[]
    truncated: boolean
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<{ code?: string; detail: string } | null>(null)
  const [missingPath, setMissingPath] = useState<string | null>(null)
  const [untrackedRefreshNonce, setUntrackedRefreshNonce] = useState(0)
  const loadSeqRef = useRef(0)

  const load = useCallback(async () => {
    if (!tunnelManager || !device || !activeCwd || device.presence !== "online") return
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    setMissingPath(null)
    try {
      const statusRes = await tunnelManager.gitStatus(device, activeCwd)
      if (seq !== loadSeqRef.current) return
      if (!statusRes?.is_repo) {
        setGit({
          repo: false,
          staged: [],
          unstaged: [],
          untracked: [],
          truncated: false,
        })
        return
      }
      const [unstagedRes, stagedRes] = await Promise.all([
        tunnelManager.gitDiff(device, activeCwd, { staged: false }),
        tunnelManager.gitDiff(device, activeCwd, { staged: true }),
      ])
      if (seq !== loadSeqRef.current) return
      const untracked = Array.isArray(statusRes.untracked) ? statusRes.untracked : []
      setGit({
        repo: true,
        staged: parseUnifiedDiff(stagedRes.diff ?? ""),
        unstaged: parseUnifiedDiff(unstagedRes.diff ?? ""),
        untracked,
        truncated: Boolean(unstagedRes.truncated || stagedRes.truncated),
      })
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      if (isMissingPathRpcError(err)) {
        setGit(null)
        setMissingPath(activeCwd)
        if (!viewingMainRepo) onMissingCwd?.(activeCwd)
      } else {
        const info = inspectRpcError(err)
        const raw = err instanceof Error ? err.message : String(err)
        const code = info.code ?? (raw.startsWith("git_unavailable") ? "git_unavailable" : raw.startsWith("git_failed") ? "git_failed" : undefined)
        setGit(null)
        setError({ code, detail: raw })
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [activeCwd, device, onMissingCwd, tunnelManager, viewingMainRepo])

  const refreshChanges = useCallback(() => {
    if (device && activeCwd) {
      sharedFilePreviewCache.deletePrefix(device.id, activeCwd)
      invalidateDeviceImages(device.id, activeCwd)
    }
    setUntrackedRefreshNonce((n) => n + 1)
    void load()
  }, [activeCwd, device, load])

  const lastExternalReloadRef = useRef(reloadNonce)
  useEffect(() => {
    if (reloadNonce === lastExternalReloadRef.current) return
    lastExternalReloadRef.current = reloadNonce
    queueMicrotask(() => refreshChanges())
  }, [refreshChanges, reloadNonce])

  useEffect(() => {
    if (!active) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [active, load])

  const prevStatusRef = useRef<Control["state"] | undefined>(sessionStatus)
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = sessionStatus
    if (active && prev === "running" && sessionStatus === "idle") {
      void load()
    }
  }, [active, load, sessionStatus])

  const totalCount = (git?.staged.length ?? 0) + (git?.unstaged.length ?? 0) + (git?.untracked.length ?? 0)
  const scrollRef = useRef<HTMLDivElement>(null)
  const getScrollRoot = useCallback(() => scrollRef.current, [])

  return (
    <ScrollRootContext.Provider value={getScrollRoot}>
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] px-3 pt-1.5 pb-4"
      >
        {edits.length > 0 && (
          <section className="space-y-2">
            <p className="px-1 text-xs font-medium text-muted-foreground">{t("panel.conversationEdits")}</p>
            <VirtualChunkList
              items={edits}
              scopeKey={`changes-edits:${activeCwd ?? ""}`}
              chunkSize={12}
              threshold={20}
              itemEstimatePx={46}
              listElement="ul"
              className="space-y-1.5"
              chunkClassName="space-y-1.5"
              renderChunk={(chunk) =>
                chunk.map((f) => (
                  <FileRow key={f.path} file={f} device={device} cwd={activeCwd} onOpenPath={onOpenPath} />
                ))
              }
            />
          </section>
        )}
      <section className="space-y-3">
        <div className="flex items-center gap-2 px-1">
          <p className="flex-1 text-xs font-medium text-muted-foreground">
            {totalCount > 0 ? t("panel.filesChanged", { count: totalCount }) : t("panel.workingTree")}
          </p>
          <Button variant="ghost" size="icon-xs" aria-label={t("panel.loadDiff")} onClick={refreshChanges}>
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>
        {viewingMainRepo && activeCwd && (
          <p className="truncate px-1 font-mono text-xs text-muted-foreground" title={activeCwd}>
            {t("panel.viewingMainRepo", { path: tildePath(activeCwd) })}
          </p>
        )}
        {error && (
          <div role="alert" className="space-y-3 rounded-2xl border border-border/70 bg-card p-3.5">
            <div className="flex items-start gap-2.5">
              <AlertTriangleIcon
                className="mt-0.5 size-4 shrink-0 stroke-[1.75] text-warning"
                aria-hidden
              />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-medium text-foreground">
                  {error.code === "git_unavailable"
                    ? t("panel.gitUnavailableTitle")
                    : t("panel.gitFailedTitle")}
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {error.code === "git_unavailable"
                    ? t("panel.gitUnavailableHint")
                    : t("panel.gitFailedHint")}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="shrink-0"
                disabled={loading}
                onClick={() => void load()}
              >
                <RefreshCwIcon className={cn("size-3", loading && "animate-spin")} />
                {t("wb.retry")}
              </Button>
            </div>
            <details className="aa-disclosure group/giterr border-t border-border/60 pt-2.5">
              <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground select-none transition-colors hover:text-foreground">
                <ChevronRightIcon className="size-3.5 shrink-0 transition-transform duration-150 group-open/giterr:rotate-90" />
                <span>{t("panel.gitFailureReason")}</span>
              </summary>
              <div className="mt-2 space-y-2">
                <pre className="max-h-40 overflow-auto rounded-xl bg-background/80 p-2.5 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
                  {error.detail}
                </pre>
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(error.detail)
                        .then(() => toast.success(t("common.copied")))
                        .catch(() => toast.error(t("common.copyFailed")))
                    }}
                  >
                    <CopyIcon className="size-3" />
                    {t("panel.copyReason")}
                  </Button>
                </div>
              </div>
            </details>
          </div>
        )}
        {missingPath && (
          <div role="alert" className="space-y-3 rounded-2xl bg-card p-4">
            <div className="flex items-start gap-2.5">
              <FolderXIcon className="mt-0.5 size-4 shrink-0 stroke-[1.5] text-muted-foreground" aria-hidden />
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {isWorktreePath(missingPath) ? t("panel.worktreeMissingTitle") : t("panel.cwdMissingTitle")}
                </p>
                <p className="text-xs leading-relaxed wrap-break-word text-muted-foreground">
                  {isWorktreePath(missingPath)
                    ? t("panel.worktreeMissingDesc", { cwd: tildePath(missingPath) })
                    : t("panel.cwdMissingDesc", { cwd: tildePath(missingPath) })}
                </p>
              </div>
            </div>
            {isWorktreePath(missingPath) && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setOverrideCwd({ base: cwd ?? "", target: projectCwdOf(missingPath) })}
              >
                {t("panel.openMainRepo", { name: projectName(projectCwdOf(missingPath)) })}
              </Button>
            )}
          </div>
        )}
        {!git && loading && (
          <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
            <LoaderCircleIcon className="size-3.5 animate-spin" />
            {t("common.loading")}
          </p>
        )}
        {git?.truncated && (
          <p className="rounded-xl bg-card px-3 py-2 text-xs text-warning">{t("panel.diffTruncated")}</p>
        )}
        {git && !git.repo && <p className="px-1 text-xs text-muted-foreground">{t("panel.notRepo")}</p>}
        {git?.repo && totalCount === 0 && (
          <p className="px-1 text-xs text-muted-foreground">{t("panel.noChanges")}</p>
        )}
        {git && git.staged.length > 0 && (
          <div className="space-y-1.5">
            <p className="px-1 text-xs text-muted-foreground">
              {t("panel.stagedChanges", { count: git.staged.length })}
            </p>
            <VirtualChunkList
              items={git.staged}
              scopeKey={`changes-staged:${activeCwd ?? ""}`}
              chunkSize={12}
              threshold={20}
              itemEstimatePx={46}
              listElement="ul"
              className="space-y-1.5"
              chunkClassName="space-y-1.5"
              renderChunk={(chunk) =>
                chunk.map((f) => (
                  <FileRow key={`staged:${f.path}`} file={f} device={device} cwd={activeCwd} defaultOpen={totalCount === 1} onOpenPath={onOpenPath} />
                ))
              }
            />
          </div>
        )}
        {git && git.unstaged.length > 0 && (
          <div className="space-y-1.5">
            <p className="px-1 text-xs text-muted-foreground">
              {t("panel.unstagedChanges", { count: git.unstaged.length })}
            </p>
            <VirtualChunkList
              items={git.unstaged}
              scopeKey={`changes-unstaged:${activeCwd ?? ""}`}
              chunkSize={12}
              threshold={20}
              itemEstimatePx={46}
              listElement="ul"
              className="space-y-1.5"
              chunkClassName="space-y-1.5"
              renderChunk={(chunk) =>
                chunk.map((f) => (
                  <FileRow key={`unstaged:${f.path}`} file={f} device={device} cwd={activeCwd} defaultOpen={totalCount === 1} onOpenPath={onOpenPath} />
                ))
              }
            />
          </div>
        )}
        {git && git.untracked.length > 0 && activeCwd && (
          <div className="space-y-1.5">
            <p className="px-1 text-xs text-muted-foreground">
              {t("panel.untrackedFiles", { count: git.untracked.length })}
            </p>
            <VirtualChunkList
              items={git.untracked}
              scopeKey={`changes-untracked:${activeCwd}`}
              chunkSize={12}
              threshold={20}
              itemEstimatePx={46}
              listElement="ul"
              className="space-y-1.5"
              chunkClassName="space-y-1.5"
              renderChunk={(chunk) =>
                chunk.map((relPath) => (
                  <UntrackedRow
                    key={`untracked:${relPath}`}
                    tunnelManager={tunnelManager}
                    device={device}
                    cwd={activeCwd}
                    relPath={relPath}
                    refreshNonce={untrackedRefreshNonce}
                    onOpenPath={onOpenPath}
                  />
                ))
              }
            />
          </div>
        )}
      </section>
      </div>
    </ScrollRootContext.Provider>
  )
}

// ── Terminal ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Where a terminal tab remembers the device terminal it attached: per conversation and per tab. Without `tabId` it is
 * the key used before tabs existed, still read by a conversation's first terminal tab.
 */
const terminalStorageKey = (deviceId: string, sessionId: string, tabId?: string) =>
  tabId ? `aa-v3.conv-terminal.${deviceId}.${sessionId}.${tabId}` : `aa-v3.conv-terminal.${deviceId}.${sessionId}`

/** One terminal in the conversation's directory: the one this tab used before (if it still runs), or a new one. */
function ConversationTerminal({
  tunnelManager,
  device,
  sessionId,
  cwd,
  tabId,
  active,
  terminalId,
  onTerminal,
  onMissingCwd,
  storageKey,
  legacyKey,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  cwd?: string
  tabId: string
  /** True when this terminal tab is the active tab in the panel. */
  active: boolean
  /** The terminal saved with the conversation's tab on the device, if any. */
  terminalId?: string
  /** Report the terminal this tab now shows (null once it exits), so it can be saved with the tab. */
  onTerminal: (terminalId: string | null) => void
  onMissingCwd?: (cwd: string) => void
  /** Where this tab remembers its terminal for this browser session. */
  storageKey: string
  /** The pre-tabs key for a conversation's first terminal, read when the tab has none yet. */
  legacyKey?: string
}) {
  const { t } = useI18n()
  const [info, setInfo] = useState<TerminalInfo | null>(null)
  const [created, setCreated] = useState(false)
  const [exited, setExited] = useState(false)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [missingPath, setMissingPath] = useState<string | null>(null)
  const [label] = useState(() => (typeof navigator === "undefined" ? "Web" : clientLabel(navigator.userAgent)))
  const transport = useMemo(
    () => (tunnelManager && device ? createMeshTerminalTransport(tunnelManager, device) : null),
    [device, tunnelManager]
  )

  const onTerminalRef = useRef(onTerminal)
  const onMissingCwdRef = useRef(onMissingCwd)
  const mountedRef = useRef(true)
  const creatingRef = useRef(false)
  const autoAttemptedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    onTerminalRef.current = onTerminal
    onMissingCwdRef.current = onMissingCwd
  })
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const create = useCallback(
    async (targetCwd = cwd) => {
      if (!tunnelManager || !device || creatingRef.current) return
      creatingRef.current = true
      if (mountedRef.current) {
        setBusy(true)
        setError(null)
        setMissingPath(null)
      }
      try {
        const term = await tunnelManager.createTerminal(device, targetCwd ? { cwd: targetCwd } : undefined)
        window.sessionStorage.setItem(storageKey, term.id)
        if (mountedRef.current) {
          setExited(false)
          setCreated(true)
          setInfo(term)
        }
        onTerminalRef.current(term.id)
      } catch (err) {
        if (!mountedRef.current) return
        if (targetCwd && (isMissingCwdRpcError(err) || isMissingPathRpcError(err))) {
          setMissingPath(targetCwd)
          if (targetCwd === cwd) onMissingCwdRef.current?.(targetCwd)
        } else {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        creatingRef.current = false
        if (mountedRef.current) setBusy(false)
      }
    },
    [cwd, device, storageKey, tunnelManager]
  )

  // Re-attach the terminal this tab used before (if still running), else automatically spawn one when active.
  useEffect(() => {
    if (!tunnelManager || !device || device.presence !== "online") return
    if (info && !exited) return
    let alive = true
    const saved =
      terminalId ??
      window.sessionStorage.getItem(storageKey) ??
      (legacyKey ? window.sessionStorage.getItem(legacyKey) : null)
    const attemptKey = `${device.id}:${sessionId}:${tabId}`
    const maybeAutoCreate = () => {
      if (!active || exited || creatingRef.current || autoAttemptedKeyRef.current === attemptKey) return
      autoAttemptedKeyRef.current = attemptKey
      void create()
    }
    if (!saved) {
      maybeAutoCreate()
      return
    }
    setChecking(true)
    void tunnelManager
      .listTerminals(device)
      .then((res) => {
        if (!alive) return
        const found = res.terminals.find((x) => x.id === saved && x.running)
        if (found) {
          window.sessionStorage.setItem(storageKey, found.id)
          setInfo(found)
          if (found.id !== terminalId) onTerminalRef.current(found.id)
        } else {
          window.sessionStorage.removeItem(storageKey)
          if (legacyKey && window.sessionStorage.getItem(legacyKey) === saved) {
            window.sessionStorage.removeItem(legacyKey)
          }
          if (terminalId === saved) onTerminalRef.current(null)
          maybeAutoCreate()
        }
      })
      .catch(() => {
        if (!alive) return
        maybeAutoCreate()
      })
      .finally(() => {
        if (alive) setChecking(false)
      })
    return () => {
      alive = false
    }
  }, [active, create, device, exited, info, legacyKey, sessionId, storageKey, tabId, terminalId, tunnelManager])

  const reopen = async () => {
    if (device) {
      window.sessionStorage.removeItem(storageKey)
      if (legacyKey) window.sessionStorage.removeItem(legacyKey)
    }
    onTerminalRef.current(null)
    setInfo(null)
    setExited(false)
    await create()
  }

  const terminalErrorItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!active || !error) return []
    return [
      {
        id: `panel-terminal-error-${tabId}`,
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.terminalFailed"),
        technicalDetail: error,
        action: {
          label: t("wb.retry"),
          loading: busy,
          onClick: () => void create(),
        },
      },
    ]
  }, [active, busy, create, error, t, tabId])

  const hasStatusScope = useStatusCapsuleNotice(`panel-terminal-${tabId}`, terminalErrorItems, 60)

  if (!device || device.presence !== "online") {
    return <p className="p-4 text-sm text-muted-foreground">{t("panel.offline")}</p>
  }
  if (!info || !transport) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        {missingPath ? (
          <div role="alert" className="w-full max-w-xs space-y-3 rounded-2xl bg-card p-4 text-left">
            <div className="flex items-start gap-2.5">
              <FolderXIcon className="mt-0.5 size-4 shrink-0 stroke-[1.5] text-muted-foreground" aria-hidden />
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {isWorktreePath(missingPath) ? t("panel.worktreeMissingTitle") : t("panel.cwdMissingTitle")}
                </p>
                <p className="text-xs leading-relaxed wrap-break-word text-muted-foreground">
                  {isWorktreePath(missingPath)
                    ? t("panel.worktreeMissingDesc", { cwd: tildePath(missingPath) })
                    : t("panel.cwdMissingDesc", { cwd: tildePath(missingPath) })}
                </p>
              </div>
            </div>
            {isWorktreePath(missingPath) && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void create(projectCwdOf(missingPath))}
              >
                {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
                {t("panel.openTerminalInRepo", { name: projectName(projectCwdOf(missingPath)) })}
              </Button>
            )}
          </div>
        ) : busy || checking ? (
          <>
            <LoaderCircleIcon className="size-6 animate-spin stroke-[1.5] text-muted-foreground" />
            <p className="text-xs text-muted-foreground">{t("panel.startingTerminal")}</p>
          </>
        ) : (
          <>
            <SquareTerminalIcon className="size-7 stroke-[1.5] text-muted-foreground" />
            <p className="text-xs text-muted-foreground">{t("panel.terminalHint")}</p>
            <Button size="sm" disabled={busy} onClick={() => void create()}>
              {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
              {t("devices.createTerminal")}
            </Button>
          </>
        )}
        {!hasStatusScope && error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TerminalView
        key={info.id}
        info={info}
        transport={transport}
        initialMode={created ? "control" : "view"}
        label={label}
        onExit={() => {
          window.sessionStorage.removeItem(storageKey)
          onTerminal(null)
          setExited(true)
        }}
        fill
        className="min-h-0 flex-1"
      />
      {exited && (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-card px-3 py-2 text-xs text-muted-foreground">
          <span>{t("panel.terminalExited")}</span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void reopen()}>
            {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
            {t("panel.reopenTerminal")}
          </Button>
        </div>
      )}
    </div>
  )
}
