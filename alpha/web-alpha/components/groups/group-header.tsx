"use client"

/**
 * Top bar for an IM collaboration group (`GroupHeader`).
 *
 * Includes `SidebarReopen`, editable title (owner), member count, prominent Pause/Resume Routing
 * control, owner busy-delivery quick switcher, member panel toggle, and room actions menu.
 */

import { useRef, useState } from "react"
import {
  EllipsisIcon,
  LogOutIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react"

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
import { useSidebar } from "@/components/ui/sidebar"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import type { BusyDeliveryPolicy, Room, ViewerRoomCapabilities } from "@/lib/chat/chat-types"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { busyPolicyLabel } from "./group-status-helpers"

export interface GroupHeaderProps {
  room: Room
  memberCount: number
  capabilities: ViewerRoomCapabilities | null
  panelOpen: boolean
  busyUpdating: boolean
  clearWinTitlebar?: boolean
  onTogglePanel: () => void
  onTogglePause: () => void
  onChangeBusyPolicy: (policy: BusyDeliveryPolicy) => void
  onRename: (nextTitle: string) => Promise<void>
  onOpenInvite: () => void
  onOpenAddAgent: () => void
  onRequestLeave: () => void
  onRequestDelete: () => void
}

const POLICIES: readonly BusyDeliveryPolicy[] = ["queue", "defer", "interrupt"]

export function GroupHeader({
  room,
  memberCount,
  capabilities,
  panelOpen,
  busyUpdating,
  clearWinTitlebar = true,
  onTogglePanel,
  onTogglePause,
  onChangeBusyPolicy,
  onRename,
  onOpenInvite,
  onOpenAddAgent,
  onRequestLeave,
  onRequestDelete,
}: GroupHeaderProps) {
  const { t } = useI18n()
  const { state: sidebarState, isMobile } = useSidebar()
  const [editing, setEditing] = useState<string | null>(null)
  const doneRef = useRef(false)

  const canManage = Boolean(capabilities?.can_manage_room)
  const canTogglePause = capabilities?.can_toggle_pause ?? true
  const paused = Boolean(room.orchestration?.paused)
  const busyPolicy: BusyDeliveryPolicy = room.orchestration?.busy_delivery_policy ?? "queue"

  const startRename = () => {
    if (!canManage) return
    doneRef.current = false
    setEditing(room.title)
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
    if (next && next !== room.title) {
      await onRename(next)
    }
  }

  return (
    <header
      data-slot="group-header"
      className="relative z-20 shrink-0 border-b border-border/70 bg-background/90 pt-[env(safe-area-inset-top,0px)] backdrop-blur-xl"
    >
      <div
        className={cn(
          "desktop-drag relative flex h-14 items-center gap-2 px-3 sm:px-4",
          clearWinTitlebar && "desktop-win-header-end",
          (isMobile || sidebarState === "collapsed") && "desktop-mac-collapsed-clearance"
        )}
      >
        <SidebarReopen />

        <div className="flex min-w-0 flex-1 items-center gap-2">
          <UsersIcon className="ml-1 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {editing !== null ? (
            <input
              autoFocus
              value={editing}
              aria-label={t("groups.renameGroup")}
              placeholder={t("groups.renamePlaceholder")}
              onChange={(e) => setEditing(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (isImeComposing(e) || e.keyCode === 229) return
                if (e.key === "Enter") {
                  e.preventDefault()
                  void commitRename()
                } else if (e.key === "Escape") {
                  e.preventDefault()
                  cancelRename()
                }
              }}
              className="h-8 max-w-sm min-w-0 flex-1 rounded-full border border-input bg-popover px-3 text-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            />
          ) : (
            <button
              type="button"
              disabled={!canManage}
              onClick={canManage ? startRename : undefined}
              title={canManage ? t("groups.renameGroup") : room.title}
              className={cn(
                "max-w-xs min-w-0 truncate text-left text-sm font-medium text-foreground sm:max-w-md",
                canManage && "cursor-pointer rounded-md px-1 -mx-1 hover:bg-surface-hover"
              )}
            >
              {room.title}
            </button>
          )}
          <span className="shrink-0 text-xs text-muted-foreground max-sm:hidden">
            {t("groups.memberCount", { count: memberCount })}
          </span>
          {room.has_external_humans && (
            <Badge variant="secondary" className="shrink-0 max-md:hidden">
              {t("groups.externalHumansBadge")}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {canTogglePause && (
            <Button
              type="button"
              size="sm"
              variant={paused ? "default" : "secondary"}
              disabled={busyUpdating}
              onClick={onTogglePause}
              data-slot="group-pause-toggle"
              className="h-8 gap-1.5 rounded-full px-3 text-xs"
            >
              {paused ? (
                <>
                  <PlayIcon className="size-3.5" aria-hidden="true" />
                  <span>{t("groups.resumeRouting")}</span>
                </>
              ) : (
                <>
                  <PauseIcon className="size-3.5" aria-hidden="true" />
                  <span className="max-sm:hidden">{t("groups.pauseRouting")}</span>
                </>
              )}
            </Button>
          )}

          {canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busyUpdating}
                    aria-label={t("groups.policyLabel")}
                    className="h-8 gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground max-lg:hidden"
                  />
                }
              >
                <SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
                <span>{busyPolicyLabel(busyPolicy, t)}</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {POLICIES.map((p) => (
                  <DropdownMenuItem
                    key={p}
                    onClick={() => onChangeBusyPolicy(p)}
                    className="flex flex-col items-start gap-0.5"
                  >
                    <span className={cn("text-sm", p === busyPolicy && "font-medium")}>
                      {busyPolicyLabel(p, t)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {p === "queue"
                        ? t("groups.policyQueueDesc")
                        : p === "defer"
                          ? t("groups.policyDeferDesc")
                          : t("groups.policyInterruptDesc")}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <GlassPillGroup aria-label={t("groups.toggleMembers")}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("groups.toggleMembers")}
              aria-pressed={panelOpen}
              onClick={onTogglePanel}
            >
              <UsersIcon className="size-4" />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={t("conv.more")} />
                }
              >
                <EllipsisIcon className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {canManage && (
                  <DropdownMenuItem onClick={startRename}>
                    <PencilIcon />
                    {t("groups.renameGroup")}
                  </DropdownMenuItem>
                )}
                {canManage && (
                  <DropdownMenuItem onClick={onOpenInvite}>
                    <UserPlusIcon />
                    {t("groups.invitePeople")}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={onOpenAddAgent}>
                  <PlusIcon />
                  {t("groups.addAgent")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {canManage ? (
                  <DropdownMenuItem variant="destructive" onClick={onRequestDelete}>
                    <Trash2Icon />
                    {t("groups.deleteGroup")}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem variant="destructive" onClick={onRequestLeave}>
                    <LogOutIcon />
                    {t("groups.leaveGroup")}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </GlassPillGroup>
        </div>
      </div>
    </header>
  )
}
