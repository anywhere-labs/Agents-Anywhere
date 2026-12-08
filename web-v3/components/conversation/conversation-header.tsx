"use client"

// The conversation's top bar (client-experience-proposal §2.4; v2 session-view-header): the sidebar button (on phones,
// and with a new-conversation button while the sidebar is folded away);
// the agent's icon and the title (click to rename in place: Enter saves, Esc cancels), its state and lock, then where it
// runs (device · project) in quieter type; then the side-panel toggle and the menu — rename, pin, fork, compact context,
// details, copy ID, export, open device, archive, and delete only when the agent reports it can.
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useMemo, useRef, useState } from "react"
import {
  ArchiveIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  GitForkIcon,
  InfoIcon,
  LaptopIcon,
  LoaderCircleIcon,
  PanelBottomIcon,
  PanelRightIcon,
  PencilIcon,
  PinIcon,
  RefreshCwIcon,
  ShrinkIcon,
  Trash2Icon,
} from "lucide-react"

import { useSidebar } from "@/components/ui/sidebar"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { GlassPillGroup } from "@/components/ui/glass-pill"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { E2eeLockBadge } from "@/components/workbench/e2ee-lock-badge"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { isImeComposing } from "@/lib/ui/ime"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { openContextMenu } from "@/lib/platform/context-menu"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { SessionState } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { useTemporarySessionContext } from "@/lib/workbench/device-info"
import {
  deviceHref,
  explicitProjectCwdSet,
  formatProjectDisplayName,
  resolveProjectCwd,
  tildePath,
} from "@/lib/workbench/tree"

export interface HeaderActions {
  rename: (title: string) => Promise<void>
  togglePin: () => void
  fork?: () => void
  compact?: () => void
  reload?: () => void
  details: () => void
  copyId: () => void
  exportJson: () => void
  /** Move the conversation out of the lists; the device keeps it and Settings restores it. */
  archive?: () => void
  remove: () => void
}

export function ConversationHeader({
  title,
  deviceId,
  deviceName,
  agent,
  agentName,
  cwd,
  state,
  encrypted,
  paired,
  pinned,
  panelOpen,
  onTogglePanel,
  canCompact,
  canRename = true,
  canDelete = false,
  reloading = false,
  pendingCount,
  readOnly,
  canReload = !readOnly,
  overlay = true,
  actions,
}: {
  title: string
  deviceId: string
  deviceName?: string
  /** The agent's id, for its icon before the title; `agentName` names it (tooltip). */
  agent?: string
  agentName?: string
  cwd?: string
  state?: SessionState
  encrypted: boolean
  paired: boolean
  pinned: boolean
  panelOpen: boolean
  onTogglePanel: () => void
  canCompact: boolean
  canRename?: boolean
  canDelete?: boolean
  reloading?: boolean
  pendingCount: number
  readOnly: boolean
  canReload?: boolean
  /** Float over the conversation scroller with a progressive gradient blur behind the bar. */
  overlay?: boolean
  actions: HeaderActions
}) {
  const { t } = useI18n()
  const router = useRouter()
  const { state: sidebarState, isMobile } = useSidebar()
  const { orchesEnabled, orchesSheetOpen, toggleOrches } = useWorkbenchUi()
  const { deviceProjectsMap } = useWorkbench()
  const headerDeviceIds = useMemo(() => [deviceId], [deviceId])
  const tempContext = useTemporarySessionContext(headerDeviceIds)
  const resolvedProject = useMemo(() => {
    if (!cwd) return null
    const records = deviceProjectsMap[deviceId] ?? []
    const projectCwd = resolveProjectCwd(cwd, {
      deviceId,
      agent,
      tempContext,
      explicitManualCwds: explicitProjectCwdSet(records),
    })
    if (!projectCwd) return null
    const record = records.find((r) => !r.archived && r.cwd === projectCwd)
    return {
      cwd: projectCwd,
      label: formatProjectDisplayName(projectCwd, record?.name, t("newConv.homeDirectory")),
    }
  }, [agent, cwd, deviceId, deviceProjectsMap, t, tempContext])
  const [editing, setEditing] = useState<string | null>(null)
  const doneRef = useRef(false)
  const sessionActive = state === "running" || state === "waiting" || pendingCount > 0
  const reloadDisabled = !canReload || sessionActive || reloading || !actions.reload
  const reloadLabel = reloading
    ? t("conv.reloading")
    : sessionActive
      ? t("conv.reloadWhileRunning")
      : t("conv.reload")

  const startRename = () => {
    doneRef.current = false
    setEditing(title)
  }

  const cancelRename = () => {
    doneRef.current = true
    setEditing(null)
  }

  const commitRename = async () => {
    if (doneRef.current) return
    doneRef.current = true
    const next = editing?.trim()
    setEditing(null)
    if (next && next !== title) await actions.rename(next)
  }

  return (
    <header
      data-slot="conversation-header"
      className={cn(
        overlay ? "pointer-events-none absolute inset-x-0 top-0 z-20" : "relative z-20 shrink-0"
      )}
    >
      {overlay && <ProgressiveBlur direction="top" />}
      <div
        className={cn(
          "desktop-drag desktop-win-header-end pointer-events-auto relative flex h-14 items-center gap-2 px-3 sm:px-4",
          (isMobile || sidebarState === "collapsed") && "desktop-mac-collapsed-clearance"
        )}
      >
        <SidebarReopen />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {/* The conversation first, like any chat app, behind its agent's icon; where it runs follows in quieter type. */}
          {agent && (
            <span role="img" aria-label={agentName ?? agent} title={agentName ?? agent} className="-mr-1.5 flex shrink-0 pl-1">
              <AgentIcon agent={agent} name={agentName} className="text-foreground" />
            </span>
          )}
          {editing !== null ? (
            <input
              autoFocus
              value={editing}
              aria-label={t("conv.renameTitle")}
              placeholder={t("conv.renamePlaceholder")}
              onChange={(e) => setEditing(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return
                if (e.key === "Enter") {
                  e.preventDefault()
                  void commitRename()
                } else if (e.key === "Escape") {
                  e.preventDefault()
                  cancelRename()
                }
              }}
              className="h-8 max-w-md min-w-0 flex-1 rounded-full border border-input bg-popover/85 px-3 text-sm font-medium text-foreground shadow-xs backdrop-blur-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
            />
          ) : (
            <button
              type="button"
              disabled={readOnly || !canRename}
              title={t("conv.rename")}
              onClick={startRename}
              onContextMenu={(e) =>
                openContextMenu(e, [
                  {
                    id: "rename",
                    label: t("conv.rename"),
                    icon: "pencil",
                    disabled: readOnly || !canRename,
                    onSelect: startRename,
                  },
                  {
                    id: "pin",
                    label: pinned ? t("wb.unpin") : t("wb.pin"),
                    icon: pinned ? "pin-off" : "pin",
                    onSelect: actions.togglePin,
                  },
                  {
                    id: "fork",
                    label: t("conv.fork"),
                    icon: "git-fork",
                    disabled: readOnly || !actions.fork,
                    onSelect: actions.fork,
                  },
                  {
                    id: "compact",
                    label: canCompact ? t("conv.compact") : t("conv.compactUnsupported"),
                    icon: "shrink",
                    disabled: readOnly || !canCompact || !actions.compact,
                    onSelect: actions.compact,
                  },
                  {
                    id: "reload",
                    label: reloadLabel,
                    icon: "refresh",
                    disabled: reloadDisabled,
                    onSelect: actions.reload,
                  },
                  { type: "separator" },
                  {
                    id: "details",
                    label: t("conv.details"),
                    icon: "info",
                    onSelect: actions.details,
                  },
                  {
                    id: "copy-id",
                    label: t("conv.copyId"),
                    icon: "copy",
                    onSelect: actions.copyId,
                  },
                  {
                    id: "export-json",
                    label: t("conv.exportJson"),
                    icon: "download",
                    onSelect: actions.exportJson,
                  },
                  {
                    id: "open-device",
                    label: t("conv.openDevice"),
                    icon: "laptop",
                    onSelect: () => router.push(deviceHref(deviceId)),
                  },
                  { type: "separator" },
                  {
                    id: "archive",
                    label: t("conv.archive"),
                    icon: "archive",
                    disabled: readOnly || !actions.archive,
                    onSelect: actions.archive,
                  },
                  ...(canDelete
                    ? [
                        {
                          id: "delete",
                          label: t("conv.delete"),
                          icon: "trash" as const,
                          destructive: true,
                          disabled: readOnly,
                          onSelect: actions.remove,
                        },
                      ]
                    : []),
                ])
              }
              className="h-8 max-w-md min-w-0 shrink truncate rounded-full px-2 text-left text-sm font-medium text-foreground transition-colors hover:bg-foreground/[0.06] disabled:hover:bg-transparent dark:hover:bg-foreground/[0.1]"
            >
              {title}
            </button>
          )}
          {state === "running" && <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />}
          {state === "error" && (
            <Badge variant="destructive" className="shrink-0">
              {t("sessions.stateError")}
            </Badge>
          )}
          {pendingCount > 0 && (
            <Badge variant="warning" className="shrink-0">
              {t("conv.pendingCount", { count: pendingCount })}
            </Badge>
          )}
          {encrypted && <E2eeLockBadge paired={paired} compact className="shrink-0" />}
          <nav
            aria-label={t("conv.details")}
            className="hidden min-w-0 shrink-[2] items-center gap-1.5 text-sm text-muted-foreground md:flex"
          >
            <Link href={deviceHref(deviceId)} className="min-w-0 truncate transition-colors hover:text-foreground">
              {deviceName ?? deviceId}
            </Link>
            {resolvedProject && (
              <>
                <span aria-hidden className="hidden shrink-0 lg:inline">·</span>
                <Tooltip hideOnWindowsDesktop>
                  <TooltipTrigger
                    render={
                      <Link
                        href={`${deviceHref(deviceId, "conversations")}&cwd=${encodeURIComponent(resolvedProject.cwd)}`}
                        className="hidden max-w-48 min-w-0 truncate transition-colors hover:text-foreground lg:inline"
                      />
                    }
                  >
                    {resolvedProject.label}
                  </TooltipTrigger>
                  <TooltipContent>
                    <span className="font-mono">{tildePath(resolvedProject.cwd)}</span>
                  </TooltipContent>
                </Tooltip>
              </>
            )}
          </nav>
        </div>

        <GlassPillGroup aria-label={t("conv.more")}>
          {orchesEnabled && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("shell.quickAssistant")}
              aria-pressed={orchesSheetOpen}
              onClick={toggleOrches}
            >
              <OrchesIcon className="size-4" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("conv.togglePanel")}
            aria-pressed={panelOpen}
            onClick={onTogglePanel}
          >
            {isMobile ? <PanelBottomIcon className="size-4" /> : <PanelRightIcon className="size-4" />}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("conv.more")} />}>
              <EllipsisIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-56">
              <DropdownMenuItem disabled={readOnly || !canRename} onClick={startRename}>
                <PencilIcon />
                {t("conv.rename")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={actions.togglePin}>
                <PinIcon />
                {pinned ? t("wb.unpin") : t("wb.pin")}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={readOnly || !actions.fork} onClick={actions.fork}>
                <GitForkIcon />
                {t("conv.fork")}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={readOnly || !canCompact || !actions.compact} onClick={actions.compact}>
                <ShrinkIcon />
                {canCompact ? t("conv.compact") : t("conv.compactUnsupported")}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={reloadDisabled} onClick={actions.reload}>
                <RefreshCwIcon className={cn(reloading && "animate-spin")} />
                {reloadLabel}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={actions.details}>
                <InfoIcon />
                {t("conv.details")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={actions.copyId}>
                <CopyIcon />
                {t("conv.copyId")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={actions.exportJson}>
                <DownloadIcon />
                {t("conv.exportJson")}
              </DropdownMenuItem>
              <DropdownMenuItem render={<Link href={deviceHref(deviceId)} />}>
                <LaptopIcon />
                {t("conv.openDevice")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={readOnly || !actions.archive} onClick={actions.archive}>
                <ArchiveIcon />
                {t("conv.archive")}
              </DropdownMenuItem>
              {canDelete && (
                <DropdownMenuItem variant="destructive" disabled={readOnly} onClick={actions.remove}>
                  <Trash2Icon />
                  {t("conv.delete")}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </GlassPillGroup>
      </div>
    </header>
  )
}
