"use client"

// The conversation's top bar (client-experience-proposal §2.4; v2 session-view-header): the sidebar button (on phones,
// and with a new-conversation button while the sidebar is folded away);
// the agent icon badged with the device's signature color dot and the read-only title (rename via the top-right menu),
// its state and lock; then the side-panel toggle and the menu — rename, pin, fork, compact context,
// details, copy ID, export, open device, hide.
import Link from "next/link"
import { useRouter } from "next/navigation"
import { memo, useRef, useState } from "react"
import {
  CopyIcon,
  MessagesSquareIcon,
  DownloadIcon,
  EllipsisIcon,
  EyeIcon,
  EyeOffIcon,
  FileOutputIcon,
  GitForkIcon,
  InfoIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockOpenIcon,
  PanelBottomIcon,
  PanelRightIcon,
  PencilIcon,
  PinIcon,
  RefreshCwIcon,
  ShrinkIcon,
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
import { AgentIcon } from "@/components/workbench/agent-icon"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { E2eeLockBadge } from "@/components/workbench/e2ee-lock-badge"
import { isImeComposing } from "@/lib/ui/ime"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { openContextMenu } from "@/lib/platform/context-menu"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { SessionState } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { deviceHref } from "@/lib/workbench/tree"

export interface HeaderActions {
  rename: (title: string) => Promise<void>
  togglePin: () => void
  fork?: () => void
  compact?: () => void
  reload?: () => void
  releaseLock?: () => void
  createGroup?: () => void
  details: () => void
  copyId: () => void
  exportContext?: () => void
  exportJson: () => void
  toggleHide: () => void
}

export const ConversationHeader = memo(function ConversationHeader({
  title,
  deviceId,
  deviceName,
  agent,
  agentName,
  state,
  encrypted,
  paired,
  pinned,
  hidden = false,
  panelOpen,
  onTogglePanel,
  canCompact,
  canRename = true,
  canHide = true,
  reloading = false,
  canReleaseLock = false,
  releaseLockDisabled = false,
  releasingLock = false,
  pendingCount,
  readOnly,
  canReload = !readOnly,
  overlay = true,
  clearWinTitlebar = true,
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
  hidden?: boolean
  panelOpen: boolean
  onTogglePanel: () => void
  canCompact: boolean
  canRename?: boolean
  canHide?: boolean
  reloading?: boolean
  canReleaseLock?: boolean
  releaseLockDisabled?: boolean
  releasingLock?: boolean
  pendingCount: number
  readOnly: boolean
  canReload?: boolean
  /** Float over the conversation scroller with a progressive gradient blur behind the bar. */
  overlay?: boolean
  /** Reserve right-side clearance for Windows native titleBarOverlay when this header touches the window's right edge. */
  clearWinTitlebar?: boolean
  actions: HeaderActions
}) {
  const { t } = useI18n()
  const router = useRouter()
  const { state: sidebarState, isMobile } = useSidebar()
  const { devices, preferences } = useWorkbench()
  const deviceRecord = devices.find((d) => d.id === deviceId) ?? null
  const groupHint = deviceRecord?.presence === "offline" ? t("group.disconnected") :
    deviceRecord?.mode_hint === "normal" && !deviceRecord.is_lan && deviceRecord.orches_cli_installed !== true ? t("orches.missing") : null
  const groupLabel = [t("group.newChatGroup"), groupHint].filter(Boolean).join(" · ")
  const deviceLabel = deviceName ?? deviceRecord?.name ?? deviceId
  const deviceColor = resolveDeviceColor(deviceId, deviceRecord?.color ?? preferences.deviceColors?.[deviceId])
  const [editing, setEditing] = useState<string | null>(null)
  const doneRef = useRef(false)
  const sessionActive = state === "running" || state === "waiting" || pendingCount > 0
  const reloadDisabled = !canReload || sessionActive || reloading || !actions.reload
  const reloadLabel = reloading
    ? t("conv.reloading")
    : sessionActive
      ? t("conv.reloadWhileRunning")
      : t("conv.reload")
  const releaseDisabled =
    !canReleaseLock || releaseLockDisabled || sessionActive || releasingLock || !actions.releaseLock
  const releaseLabel = releasingLock
    ? t("conv.releasingLock")
    : sessionActive || releaseLockDisabled
      ? t("conv.releaseLockWhileRunning")
      : t("conv.releaseLock")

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
        "pt-[env(safe-area-inset-top,0px)] max-md:touch-none",
        overlay ? "absolute inset-x-0 top-0 z-20" : "relative z-20 shrink-0"
      )}
    >
      {overlay && <ProgressiveBlur direction="top" barHeight={56} variant="regular" />}
      <div
        className={cn(
          "desktop-drag relative flex h-14 items-center gap-2 px-3 sm:px-4",
          clearWinTitlebar && "desktop-win-header-end",
          (isMobile || sidebarState === "collapsed") && "desktop-mac-collapsed-clearance"
        )}
      >
        <SidebarReopen />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {/* Match sidebar identity: agent icon badged with the device's signature color dot. */}
          {agent ? (
            <span
              role="img"
              aria-label={`${agentName ?? agent} · ${deviceLabel}`}
              title={`${agentName ?? agent} · ${deviceLabel}`}
              className="relative ml-1 flex shrink-0 items-center"
            >
              <AgentIcon agent={agent} name={agentName} className="text-foreground" />
              <span
                aria-hidden
                className={cn(
                  "absolute -right-1 -bottom-0.5 size-1.5 rounded-full ring-1 ring-background",
                  deviceColor.dotClass
                )}
              />
            </span>
          ) : (
            <span
              role="img"
              aria-label={deviceLabel}
              title={deviceLabel}
              className="ml-1 flex shrink-0 items-center"
            >
              <span className={cn("size-2 rounded-full", deviceColor.dotClass)} />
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
            <span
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
                  canReleaseLock
                    ? {
                        id: "release-lock",
                        label: releaseLabel,
                        icon: "lock",
                        disabled: releaseDisabled,
                        onSelect: actions.releaseLock,
                      }
                    : null,
                  { type: "separator" },
                  actions.createGroup ? { id: "create-group", label: groupLabel, onSelect: actions.createGroup } : null,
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
                  actions.exportContext
                    ? {
                        id: "export-context",
                        label: t("conv.exportContext"),
                        icon: "file",
                        onSelect: actions.exportContext,
                      }
                    : null,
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
                    id: "toggle-hide",
                    label: hidden ? t("conv.unhide") : t("conv.hide"),
                    icon: hidden ? "eye" : "eye-off",
                    disabled: !canHide,
                    onSelect: actions.toggleHide,
                  },
                ])
              }
              className="max-w-md min-w-0 shrink truncate pl-0.5 text-sm font-medium text-foreground select-none"
            >
              {title}
            </span>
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
        </div>

        <GlassPillGroup aria-label={t("conv.more")}>
          {canReleaseLock && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={releaseLabel}
              title={releaseLabel}
              disabled={releaseDisabled}
              onClick={actions.releaseLock}
            >
              {releasingLock ? (
                <LoaderCircleIcon className="size-4 animate-spin" />
              ) : (
                <LockOpenIcon className="size-4" />
              )}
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
              {canReleaseLock && (
                <DropdownMenuItem disabled={releaseDisabled} onClick={actions.releaseLock}>
                  {releasingLock ? <LoaderCircleIcon className="animate-spin" /> : <LockOpenIcon />}
                  {releaseLabel}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              {actions.createGroup && <DropdownMenuItem onClick={actions.createGroup}>
                <MessagesSquareIcon />{groupLabel}
              </DropdownMenuItem>}
              <DropdownMenuItem onClick={actions.details}>
                <InfoIcon />
                {t("conv.details")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={actions.copyId}>
                <CopyIcon />
                {t("conv.copyId")}
              </DropdownMenuItem>
              {actions.exportContext && (
                <DropdownMenuItem onClick={actions.exportContext}>
                  <FileOutputIcon />
                  {t("conv.exportContext")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={actions.exportJson}>
                <DownloadIcon />
                {t("conv.exportJson")}
              </DropdownMenuItem>
              <DropdownMenuItem render={<Link href={deviceHref(deviceId)} />}>
                <LaptopIcon />
                {t("conv.openDevice")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!canHide} onClick={actions.toggleHide}>
                {hidden ? <EyeIcon /> : <EyeOffIcon />}
                {hidden ? t("conv.unhide") : t("conv.hide")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </GlassPillGroup>
      </div>
    </header>
  )
})
