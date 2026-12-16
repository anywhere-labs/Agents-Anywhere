"use client"

// Orches right side panel — mirrors `components/conversation/side-panel.tsx` and `panel-new-tab.tsx`
// with Chrome-style capsule tabs, true empty-tabs state ("无标签页"), and hairline lists (`divide-y`) for:
//   - Connected device conversations (auto-linked via AA /mcp or linked manually, with live session status)
//   - Workspace files (`/workspace` VFS browse, create, Markdown preview, and full-height editing)

import Link from "next/link"
import { useRouter } from "next/navigation"
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CloudIcon,
  ExternalLinkIcon,
  FilePlus2Icon,
  FilesIcon,
  FileTextIcon,
  LaptopIcon,
  LayoutListIcon,
  Link2Icon,
  LoaderCircleIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  Trash2Icon,
  Unlink2Icon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { Markdown } from "@/components/conversation/markdown"
import { ScrollRootContext, VirtualChunkList } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { isImeComposing } from "@/lib/ui/ime"
import { formatSize } from "@/lib/workbench/time"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { isDeviceEncrypted, SessionStatusIndicator } from "@/components/workbench/device-status"
import { Button } from "@/components/ui/button"
import { GlassPillGroup } from "@/components/ui/glass-pill"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { openContextMenu } from "@/lib/platform/context-menu"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { OrchesConnection } from "@/lib/storage/idb"
import type { SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { useDriveQuota } from "@/lib/workbench/device-info"
import { deviceHref, sessionHref } from "@/lib/workbench/tree"

export type OrchesPanelTabKind = "blank" | "connections" | "files" | "file"

export interface OrchesPanelTab {
  id: string
  kind: OrchesPanelTabKind
  path?: string
}

const TAB_ICON: Record<OrchesPanelTabKind, typeof FilesIcon> = {
  blank: LayoutListIcon,
  connections: Link2Icon,
  files: FilesIcon,
  file: FileTextIcon,
}

function fileBaseName(path: string): string {
  const clean = path.replace(/\/+$/, "")
  return clean.split("/").pop() || clean
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path)
}

function ConnectionStatusDot({ state, offline }: { state?: SessionSummary["state"]; offline: boolean }) {
  return <SessionStatusIndicator state={state} offline={offline} showIdle />
}

export function OrchesSidePanel({
  conversationId,
  connections,
  tabs,
  activeId,
  onActivate,
  onCloseTab,
  onCloseTabs,
  onNewTab,
  onOpenView,
  onOpenFile,
  onClose,
  clearWinTitlebar = true,
  className,
}: {
  conversationId: string | null
  connections: readonly OrchesConnection[]
  tabs: readonly OrchesPanelTab[]
  activeId: string | null
  onActivate: (id: string) => void
  onCloseTab: (id: string) => void
  onCloseTabs?: (ids: readonly string[]) => void
  onNewTab: () => void
  onOpenView: (kind: "connections" | "files") => void
  onOpenFile: (path: string) => void
  onClose: () => void
  /** Reserve right-side clearance for Windows native titleBarOverlay when docked against the window's right edge. */
  clearWinTitlebar?: boolean
  className?: string
}) {
  const { t } = useI18n()
  const router = useRouter()
  const { activeAccount, devices, deviceTrusts, sessions } = useWorkbench()
  const {
    vfsFiles,
    vfsSyncing,
    writeVfsFile,
    readVfsFile,
    deleteVfsFile,
    syncVfsWithDrive,
    connectDeviceSession,
    disconnectDeviceSession,
  } = useAssistant()

  const activeTab = tabs.find((tab) => tab.id === activeId) ?? null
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
  const openConnectionContextMenu = (e: React.MouseEvent, conn: OrchesConnection) => {
    openContextMenu(e, [
      {
        id: "open-conversation",
        label: t("contextMenu.openConversation"),
        icon: "message-square",
        onSelect: () => router.push(sessionHref(conn.device_id, conn.session_id)),
      },
      {
        id: "open-device",
        label: t("conv.openDevice"),
        icon: "laptop",
        onSelect: () => router.push(deviceHref(conn.device_id)),
      },
      {
        id: "copy-id",
        label: t("conv.copyId"),
        icon: "copy",
        onSelect: () => copyText(conn.session_id),
      },
      ...(conversationId
        ? [
            { type: "separator" as const },
            {
              id: "unlink",
              label: t("assistant.connectionsUnlink"),
              icon: "unlink" as const,
              destructive: true,
              onSelect: () => void disconnectDeviceSession(conversationId, conn.device_id, conn.session_id),
            },
          ]
        : []),
    ])
  }

  const deviceById = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices])
  const sessionByKey = useMemo(
    () => new Map(sessions.map((s) => [`${s.device_id}:${s.id}`, s])),
    [sessions]
  )

  const linkableSessions = useMemo(() => {
    const linked = new Set(connections.map((c) => `${c.device_id}:${c.session_id}`))
    return sessions
      .filter((s) => {
        const dev = deviceById.get(s.device_id)
        if (!dev || isDeviceEncrypted(dev, deviceTrusts[dev.id])) return false
        return !linked.has(`${s.device_id}:${s.id}`)
      })
      .slice(0, 20)
  }, [connections, deviceById, deviceTrusts, sessions])

  const fileDraftsRef = useRef<Record<string, { content: string; savedContent: string }>>({})
  const connectionsScrollRef = useRef<HTMLDivElement>(null)
  const getConnectionsScrollRoot = useCallback(() => connectionsScrollRef.current, [])
  const [deleteFileTarget, setDeleteFileTarget] = useState<string | null>(null)
  const [deletingFile, setDeletingFile] = useState(false)

  const handleCloseTab = useCallback(
    (tabId: string) => {
      const target = tabs.find((item) => item.id === tabId)
      if (target?.kind === "file" && target.path) {
        delete fileDraftsRef.current[target.path]
      }
      onCloseTab(tabId)
    },
    [onCloseTab, tabs]
  )

  const tabLabel = (tab: OrchesPanelTab): string => {
    if (tab.kind === "blank") return t("panel.newTab")
    if (tab.kind === "connections") return t("assistant.panelConnections")
    if (tab.kind === "files") return t("assistant.panelFiles")
    return tab.path ? fileBaseName(tab.path) : t("assistant.panelFiles")
  }

  return (
    <aside className={cn("@container/panel flex min-h-0 flex-col bg-background", className)}>
      {/* Chrome-style tab strip matching `SidePanel` */}
      <div
        data-slot="panel-tabbar"
        className="desktop-drag relative flex h-12 shrink-0 items-center overflow-hidden md:h-14"
      >
        <div
          role="tablist"
          aria-label={t("assistant.title")}
          className={cn(
            "no-scrollbar flex h-full w-full min-w-0 items-center overflow-x-auto overscroll-x-contain scroll-pl-3 scroll-pr-24 pl-3 pr-24",
            clearWinTitlebar && "desktop-win-tablist-end"
          )}
        >
          {tabs.map((tab, i) => {
            const Icon = TAB_ICON[tab.kind]
            const active = tab.id === activeId
            const prev = tabs[i - 1]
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
                    const otherIds = tabs.filter((item) => item.id !== tab.id).map((item) => item.id)
                    const rightIds = tabs.slice(i + 1).map((item) => item.id)
                    const allIds = tabs.map((item) => item.id)
                    openContextMenu(e, [
                      ...(tab.kind === "file" && tab.path
                        ? [
                            {
                              id: "copy-path",
                              label: t("panel.copyPath"),
                              icon: "copy" as const,
                              onSelect: () => {
                                if (tab.path) copyText(tab.path)
                              },
                            },
                            {
                              id: "copy-name",
                              label: t("panel.copyName"),
                              icon: "file" as const,
                              onSelect: () => {
                                if (tab.path) copyText(fileBaseName(tab.path))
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
                    ])
                  }}
                  className={cn(
                    "desktop-no-drag group/tab flex h-8 shrink-0 items-center rounded-full transition-colors",
                    active
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
                  )}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    title={tabLabel(tab)}
                    onClick={(e) => {
                      onActivate(tab.id)
                      e.currentTarget.scrollIntoView({ inline: "nearest", block: "nearest" })
                    }}
                    className="flex h-8 max-w-44 items-center gap-1.5 rounded-full py-0 pr-1.5 pl-3 text-sm focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none @max-[22.5rem]/panel:w-8 @max-[22.5rem]/panel:justify-center @max-[22.5rem]/panel:px-0"
                  >
                    <Icon className="size-3.5 shrink-0" />
                    <span className="hidden truncate @min-[22.5rem]/panel:inline">{tabLabel(tab)}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("panel.closeTab")}
                    onClick={() => handleCloseTab(tab.id)}
                    className={cn(
                      "mr-1 flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                      active
                        ? "opacity-100"
                        : "opacity-70 group-hover/tab:opacity-100 focus-visible:opacity-100 @max-[22.5rem]/panel:hidden"
                    )}
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
              </Fragment>
            )
          })}
        </div>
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
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("panel.newTab")}
            onClick={onNewTab}
          >
            <PlusIcon className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("common.close")}
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </GlassPillGroup>
      </div>

      {/* Tab content or true empty-tabs state */}
      {!activeTab ? (
        <button
          type="button"
          onClick={onNewTab}
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-muted-foreground transition-colors hover:bg-surface-hover/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-inset"
        >
          <PlusIcon className="size-6 stroke-[1.5]" />
          <span className="text-sm">{t("panel.noTabs")}</span>
        </button>
      ) : activeTab.kind === "blank" ? (
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] px-3 pt-1.5 pb-4">
          {/* Quick-open tiles matching `PanelNewTab` */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onOpenView("connections")}
              className="flex flex-col items-center justify-center gap-1.5 rounded-2xl bg-card px-3 py-4 text-center transition-colors hover:bg-surface-hover"
            >
              <Link2Icon className="size-5 stroke-[1.5] text-muted-foreground" />
              <span className="text-xs font-medium text-foreground">{t("assistant.panelConnections")}</span>
              <span className="text-[11px] tabular-nums text-muted-foreground">{connections.length}</span>
            </button>
            <button
              type="button"
              onClick={() => onOpenView("files")}
              className="flex flex-col items-center justify-center gap-1.5 rounded-2xl bg-card px-3 py-4 text-center transition-colors hover:bg-surface-hover"
            >
              <FilesIcon className="size-5 stroke-[1.5] text-muted-foreground" />
              <span className="text-xs font-medium text-foreground">{t("assistant.panelFiles")}</span>
              <span className="text-[11px] tabular-nums text-muted-foreground">{vfsFiles.length}</span>
            </button>
          </div>

          {/* Connected device conversations preview */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-xs font-medium text-muted-foreground">
                {t("assistant.connectionsTitle")}{" "}
                <span className="tabular-nums opacity-70">{connections.length}</span>
              </h3>
              {connections.length > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenView("connections")}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  {t("assistant.panelConnections")}
                </button>
              )}
            </div>
            {connections.length === 0 ? (
              <p className="px-1 py-2 text-xs leading-relaxed text-muted-foreground">
                {t("assistant.connectionsEmpty")}
              </p>
            ) : (
              <ul className="flex flex-col divide-y divide-border/60">
                {connections.slice(0, 6).map((conn) => {
                  const dev = deviceById.get(conn.device_id)
                  const live = sessionByKey.get(`${conn.device_id}:${conn.session_id}`)
                  const offline = dev ? dev.presence !== "online" : true
                  return (
                    <li
                      key={`${conn.device_id}:${conn.session_id}`}
                      onContextMenu={(e) => openConnectionContextMenu(e, conn)}
                    >
                      <button
                        type="button"
                        onClick={() => router.push(sessionHref(conn.device_id, conn.session_id))}
                        className="flex h-9 w-full items-center gap-2 px-1 text-left text-[13px] transition-colors hover:bg-surface-hover/60"
                      >
                        {live?.agent ? (
                          <AgentIcon agent={live.agent} className="size-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="min-w-0 flex-1 truncate text-foreground">
                          {live?.title || conn.title || conn.session_id}
                        </span>
                        <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">
                          {dev?.name ?? conn.device_id}
                        </span>
                        <ConnectionStatusDot state={live?.state} offline={offline} />
                        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/60" />
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          {/* Workspace files preview */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-xs font-medium text-muted-foreground">
                {t("assistant.panelFiles")}{" "}
                <span className="tabular-nums opacity-70">{vfsFiles.length}</span>
              </h3>
              <button
                type="button"
                onClick={() => onOpenView("files")}
                className="text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                {t("assistant.vfsNewFile")}
              </button>
            </div>
            {vfsFiles.length === 0 ? (
              <p className="px-1 py-2 text-xs leading-relaxed text-muted-foreground">{t("assistant.vfsEmpty")}</p>
            ) : (
              <ul className="flex flex-col divide-y divide-border/60">
                {vfsFiles.slice(0, 8).map((file) => (
                  <li
                    key={file.path}
                    onContextMenu={(e) =>
                      openContextMenu(e, [
                        {
                          id: "open-file",
                          label: t("contextMenu.openFile"),
                          icon: "file",
                          onSelect: () => onOpenFile(file.path),
                        },
                        {
                          id: "copy-path",
                          label: t("panel.copyPath"),
                          icon: "copy",
                          onSelect: () => copyText(file.path),
                        },
                        {
                          id: "copy-name",
                          label: t("panel.copyName"),
                          icon: "copy",
                          onSelect: () => copyText(fileBaseName(file.path)),
                        },
                        { type: "separator" },
                        {
                          id: "delete",
                          label: t("common.delete"),
                          icon: "trash",
                          destructive: true,
                          onSelect: () => void deleteVfsFile(file.path),
                        },
                      ])
                    }
                  >
                    <button
                      type="button"
                      onClick={() => onOpenFile(file.path)}
                      className="flex h-9 w-full items-center gap-2 px-1 text-left text-[13px] transition-colors hover:bg-surface-hover/60"
                    >
                      <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{file.path}</span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {formatSize(file.size)}
                      </span>
                      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/60" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      ) : activeTab.kind === "connections" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              {t("assistant.connectionsTitle")}{" "}
              <span className="tabular-nums opacity-70">{connections.length}</span>
            </span>
            {conversationId && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button variant="outline" size="xs" className="gap-1">
                      <PlusIcon className="size-3" />
                      {t("assistant.connectionsLink")}
                    </Button>
                  }
                />
                <DropdownMenuContent align="end" className="max-h-72 w-72 overflow-y-auto">
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>{t("assistant.connectionsLink")}</DropdownMenuLabel>
                    {linkableSessions.length === 0 ? (
                      <p className="px-2 py-2 text-xs text-muted-foreground">
                        {t("assistant.connectionsLinkNone")}
                      </p>
                    ) : (
                      linkableSessions.map((s) => {
                        const dev = deviceById.get(s.device_id)
                        return (
                          <DropdownMenuItem
                            key={`${s.device_id}:${s.id}`}
                            onClick={() =>
                              void connectDeviceSession(conversationId, {
                                device_id: s.device_id,
                                session_id: s.id,
                                title: s.title,
                                created_by: "manual",
                              })
                            }
                          >
                            <AgentIcon agent={s.agent} className="size-3.5 shrink-0" />
                            <span className="min-w-0 flex-1 truncate">{s.title || t("wb.untitled")}</span>
                            <span className="max-w-20 shrink-0 truncate text-xs text-muted-foreground">
                              {dev?.name ?? s.device_id}
                            </span>
                          </DropdownMenuItem>
                        )
                      })
                    )}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          <ScrollRootContext.Provider value={getConnectionsScrollRoot}>
            <div ref={connectionsScrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-1 pb-4">
              {connections.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-16 text-center">
                  <Link2Icon className="size-7 stroke-[1.5] text-muted-foreground" />
                  <p className="mt-3 text-sm font-medium text-foreground">{t("assistant.connectionsEmpty")}</p>
                  <p className="mt-1 max-w-xs text-xs leading-relaxed text-muted-foreground">
                    {t("assistant.connectionsEmptyHint")}
                  </p>
                </div>
              ) : (
                <VirtualChunkList
                  items={connections}
                  scopeKey={`orches-connections:${conversationId ?? "none"}`}
                  chunkSize={16}
                  threshold={20}
                  itemEstimatePx={44}
                  listElement="ul"
                  className="flex flex-col divide-y divide-border/60"
                  chunkClassName="flex flex-col divide-y divide-border/60"
                  isItemPinned={(conn) => {
                    const live = sessionByKey.get(`${conn.device_id}:${conn.session_id}`)
                    return live?.state === "running" || live?.state === "waiting"
                  }}
                  renderChunk={(chunk) =>
                    chunk.map((conn) => {
                      const dev = deviceById.get(conn.device_id)
                      const live = sessionByKey.get(`${conn.device_id}:${conn.session_id}`)
                      const offline = dev ? dev.presence !== "online" : true
                      return (
                        <li
                          key={`${conn.device_id}:${conn.session_id}`}
                          onContextMenu={(e) => openConnectionContextMenu(e, conn)}
                          className="group/row flex h-11 items-center gap-2 px-1 transition-colors hover:bg-surface-hover/60"
                        >
                          <button
                            type="button"
                            onClick={() => router.push(sessionHref(conn.device_id, conn.session_id))}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            {live?.agent ? (
                              <AgentIcon agent={live.agent} className="size-4 shrink-0 text-muted-foreground" />
                            ) : (
                              <LaptopIcon className="size-4 shrink-0 text-muted-foreground" />
                            )}
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate text-[13px] font-medium text-foreground">
                                {live?.title || conn.title || conn.session_id}
                              </span>
                              <span className="truncate text-xs text-muted-foreground">
                                {dev?.name ?? conn.device_id} ·{" "}
                                {conn.created_by === "auto"
                                  ? t("assistant.connectionsAuto")
                                  : t("assistant.connectionsManual")}
                              </span>
                            </span>
                            <ConnectionStatusDot state={live?.state} offline={offline} />
                          </button>
                          {conversationId && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t("assistant.connectionsUnlink")}
                              title={t("assistant.connectionsUnlink")}
                              className="shrink-0 opacity-100 transition-opacity focus-visible:opacity-100 sm:opacity-0 sm:group-hover/row:opacity-100"
                              onClick={() =>
                                void disconnectDeviceSession(conversationId, conn.device_id, conn.session_id)
                              }
                            >
                              <Unlink2Icon className="size-3.5" />
                            </Button>
                          )}
                        </li>
                      )
                    })
                  }
                />
              )}
            </div>
          </ScrollRootContext.Provider>
        </div>
      ) : activeTab.kind === "files" ? (
        <WorkspaceFilesTab
          files={vfsFiles}
          online={Boolean(activeAccount)}
          syncing={vfsSyncing}
          onOpenFile={onOpenFile}
          onCreateFile={async (path) => {
            const clean = path.trim()
            if (!clean) return
            const normalized = clean.startsWith("/") ? clean : `/workspace/${clean}`
            await writeVfsFile(normalized, "")
            onOpenFile(normalized)
          }}
          onDeleteFile={(path) => {
            setDeleteFileTarget(path)
          }}
          onSyncDrive={async () => {
            try {
              const res = await syncVfsWithDrive()
              toast.success(
                t("assistant.vfsSyncedSummary", { uploaded: res.uploaded, downloaded: res.downloaded })
              )
            } catch (err) {
              toast.error(err instanceof Error ? err.message : String(err))
            }
          }}
        />
      ) : (
        <WorkspaceFileEditorTab
          key={activeTab.path}
          path={activeTab.path ?? "/workspace/untitled.md"}
          readFile={readVfsFile}
          writeFile={writeVfsFile}
          draftsRef={fileDraftsRef}
        />
      )}
      <ConfirmDialog
        open={deleteFileTarget !== null}
        onOpenChange={(next) => {
          if (!next && !deletingFile) setDeleteFileTarget(null)
        }}
        title={t("assistant.fileDeleteConfirmTitle")}
        description={t("assistant.fileDeleteConfirmDesc", { path: deleteFileTarget ?? "" })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={deletingFile}
        onConfirm={async () => {
          if (!deleteFileTarget) return
          const targetPath = deleteFileTarget
          setDeletingFile(true)
          try {
            await deleteVfsFile(targetPath)
            delete fileDraftsRef.current[targetPath]
            setDeleteFileTarget(null)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setDeletingFile(false)
          }
        }}
      />
    </aside>
  )
}

function WorkspaceFilesTab({
  files,
  online,
  syncing,
  onOpenFile,
  onCreateFile,
  onDeleteFile,
  onSyncDrive,
}: {
  files: readonly { path: string; size: number; synced: boolean }[]
  online: boolean
  syncing: boolean
  onOpenFile: (path: string) => void
  onCreateFile: (path: string) => Promise<void>
  onDeleteFile: (path: string) => void
  onSyncDrive: () => Promise<void>
}) {
  const { t } = useI18n()
  const driveQuota = useDriveQuota()
  const driveEnabled = online && Boolean(driveQuota?.enabled)
  const [newPath, setNewPath] = useState("")
  const [creating, setCreating] = useState(false)
  const filesScrollRef = useRef<HTMLDivElement>(null)
  const getFilesScrollRoot = useCallback(() => filesScrollRef.current, [])

  const handleCreate = async () => {
    if (!newPath.trim() || creating) return
    setCreating(true)
    try {
      await onCreateFile(newPath)
      setNewPath("")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-col gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <Input
            value={newPath}
            onChange={(e) => setNewPath(e.target.value)}
            placeholder={t("assistant.fileCreatePlaceholder")}
            className="h-8 font-mono text-sm"
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === "Enter") {
                e.preventDefault()
                void handleCreate()
              }
            }}
          />
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={t("assistant.vfsNewFile")}
            title={t("assistant.vfsNewFile")}
            disabled={!newPath.trim() || creating}
            onClick={() => void handleCreate()}
          >
            <FilePlus2Icon className="size-4" />
          </Button>
        </div>
        {driveEnabled && (
          <div className="flex items-center justify-between gap-2">
            <Button
              variant="ghost"
              size="xs"
              className="gap-1.5 text-muted-foreground"
              render={<Link href="/drive?path=%2FOrches" />}
              nativeButton={false}
            >
              <CloudIcon className="size-3.5" />
              <span>/Orches</span>
              <ExternalLinkIcon className="size-3" />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              className="gap-1.5 text-muted-foreground"
              disabled={syncing}
              onClick={() => void onSyncDrive()}
            >
              <RefreshCwIcon className={cn("size-3.5", syncing && "animate-spin")} />
              {t("assistant.vfsSync")}
            </Button>
          </div>
        )}
      </div>

      <ScrollRootContext.Provider value={getFilesScrollRoot}>
        <div ref={filesScrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-1 pb-4">
          {files.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <FilesIcon className="size-7 stroke-[1.5] text-muted-foreground" />
              <p className="mt-3 text-sm font-medium text-foreground">{t("assistant.vfsEmpty")}</p>
            </div>
          ) : (
            <VirtualChunkList
              items={files}
              scopeKey="orches-vfs-files"
              chunkSize={16}
              threshold={20}
              itemEstimatePx={36}
              listElement="ul"
              className="flex flex-col divide-y divide-border/60"
              chunkClassName="flex flex-col divide-y divide-border/60"
              renderChunk={(chunk) =>
                chunk.map((file) => (
                  <li
                    key={file.path}
                    onContextMenu={(e) =>
                      openContextMenu(e, [
                        {
                          id: "open-file",
                          label: t("contextMenu.openFile"),
                          icon: "file",
                          onSelect: () => onOpenFile(file.path),
                        },
                        {
                          id: "copy-path",
                          label: t("panel.copyPath"),
                          icon: "copy",
                          onSelect: () =>
                            void navigator.clipboard
                              ?.writeText(file.path)
                              .then(() => toast.success(t("common.copied")))
                              .catch(() => toast.error(t("common.copyFailed"))),
                        },
                        {
                          id: "copy-name",
                          label: t("panel.copyName"),
                          icon: "copy",
                          onSelect: () =>
                            void navigator.clipboard
                              ?.writeText(fileBaseName(file.path))
                              .then(() => toast.success(t("common.copied")))
                              .catch(() => toast.error(t("common.copyFailed"))),
                        },
                        { type: "separator" },
                        {
                          id: "delete",
                          label: t("common.delete"),
                          icon: "trash",
                          destructive: true,
                          onSelect: () => onDeleteFile(file.path),
                        },
                      ])
                    }
                    className="group/row flex h-9 items-center gap-2 px-1 transition-colors hover:bg-surface-hover/60"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenFile(file.path)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{file.path}</span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {formatSize(file.size)}
                      </span>
                    </button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("common.delete")}
                      className="shrink-0 opacity-100 transition-opacity focus-visible:opacity-100 sm:opacity-0 sm:group-hover/row:opacity-100"
                      onClick={() => onDeleteFile(file.path)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </li>
                ))
              }
            />
          )}
        </div>
      </ScrollRootContext.Provider>
    </div>
  )
}

function WorkspaceFileEditorTab({
  path,
  readFile,
  writeFile,
  draftsRef,
}: {
  path: string
  readFile: (path: string) => Promise<string>
  writeFile: (path: string, content: string) => Promise<unknown>
  draftsRef: React.MutableRefObject<Record<string, { content: string; savedContent: string }>>
}) {
  const { t } = useI18n()
  const markdown = isMarkdownPath(path)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [content, setContent] = useState("")
  const [savedContent, setSavedContent] = useState("")
  const [mode, setMode] = useState<"preview" | "edit">(markdown ? "preview" : "edit")
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    const cachedDraft = reloadNonce === 0 ? draftsRef.current[path] : undefined
    if (cachedDraft) {
      queueMicrotask(() => {
        if (!alive) return
        setContent(cachedDraft.content)
        setSavedContent(cachedDraft.savedContent)
        setLoadError(null)
        setLoading(false)
        if (cachedDraft.content !== cachedDraft.savedContent || !cachedDraft.content.trim()) {
          setMode("edit")
        }
      })
      return () => {
        alive = false
      }
    }
    queueMicrotask(() => {
      if (!alive) return
      setLoading(true)
      setLoadError(null)
    })
    void readFile(path)
      .then((text) => {
        if (!alive) return
        setContent(text)
        setSavedContent(text)
        setLoadError(null)
        if (!text.trim()) setMode("edit")
      })
      .catch((err) => {
        if (!alive) return
        setLoadError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [draftsRef, path, readFile, reloadNonce])

  const dirty = content !== savedContent

  const updateContent = (next: string) => {
    setContent(next)
    if (next !== savedContent) {
      draftsRef.current[path] = { content: next, savedContent }
    } else {
      delete draftsRef.current[path]
    }
  }

  const save = useCallback(async () => {
    if (saving || !dirty) return
    setSaving(true)
    try {
      await writeFile(path, content)
      setSavedContent(content)
      delete draftsRef.current[path]
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }, [content, dirty, draftsRef, path, saving, t, writeFile])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={path}>
          {path}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          {!loadError && dirty && <span className="text-xs text-warning">{t("assistant.fileUnsaved")}</span>}
          {!loadError && !loading && markdown && (
            <div className="flex items-center rounded-full bg-card p-0.5">
              <button
                type="button"
                aria-pressed={mode === "preview"}
                onClick={() => setMode("preview")}
                className={cn(
                  "rounded-full px-2.5 py-0.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
                  mode === "preview"
                    ? "bg-secondary font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("assistant.filePreview")}
              </button>
              <button
                type="button"
                aria-pressed={mode === "edit"}
                onClick={() => setMode("edit")}
                className={cn(
                  "rounded-full px-2.5 py-0.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
                  mode === "edit"
                    ? "bg-secondary font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("assistant.fileEdit")}
              </button>
            </div>
          )}
          {!loadError && !loading && (mode === "edit" || dirty) && (
            <Button size="xs" disabled={!dirty || saving} onClick={() => void save()}>
              <SaveIcon className="size-3" />
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          )}
          {!loadError && !loading && !dirty && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("common.refresh")}
              title={t("common.refresh")}
              onClick={() => {
                delete draftsRef.current[path]
                setReloadNonce((n) => n + 1)
              }}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          )}
          {!loadError && !loading && mode === "preview" && !dirty && (
            <Button variant="ghost" size="icon-xs" aria-label={t("assistant.fileEdit")} onClick={() => setMode("edit")}>
              <PencilIcon className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <LoaderCircleIcon className="size-4 animate-spin" />
          <span>{t("common.loading")}</span>
        </div>
      ) : loadError ? (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
          <CircleAlertIcon className="size-6 stroke-[1.5] text-destructive" />
          <p className="text-sm font-medium text-foreground">{t("assistant.fileLoadFailed")}</p>
          <p className="max-w-sm text-xs text-muted-foreground">{loadError}</p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="mt-2"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCwIcon className="size-3.5" />
            {t("wb.retry")}
          </Button>
        </div>
      ) : mode === "preview" ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 text-reading">
          <Markdown>{content || `_${t("assistant.vfsEmpty")}_`}</Markdown>
        </div>
      ) : (
        <textarea
          value={content}
          onChange={(e) => updateContent(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
              e.preventDefault()
              void save()
            }
          }}
          placeholder={t("assistant.vfsPlaceholder")}
          spellCheck={false}
          className="min-h-0 flex-1 resize-none bg-background px-4 py-3 font-mono text-sm leading-relaxed text-foreground outline-none"
        />
      )}
    </div>
  )
}
