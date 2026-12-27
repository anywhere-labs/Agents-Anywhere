"use client"

/**
 * Minimalist right-hand member panel (`GroupMemberPanel`).
 *
 * Strictly divided into two clean groups:
 * 1. People (Humans) — owner badge + `+ Invite People` (owner).
 * 2. Agent Conversations — live activity indicator, Leader badge & toggle (owner),
 *    one-click `↗` jump to native 1v1 conversation (with permission guard), and `+ Add Conversation`.
 */

import {
  ArrowUpRightIcon,
  CrownIcon,
  PlusIcon,
  Trash2Icon,
  UserPlusIcon,
} from "lucide-react"

import { UserAvatar } from "@/components/console/user-avatar"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { canViewerOpenNativeSession, type RoomState } from "@/lib/chat/chat-reducer"
import type { Participant } from "@/lib/chat/chat-types"
import { cn } from "@/lib/utils"
import { activityDotClass, activityLabel } from "./group-status-helpers"

export interface GroupMemberPanelProps {
  roomState: RoomState
  viewerUserId: string | null
  busyUpdating: boolean
  /** Pad right edge on Windows Desktop when the panel sits flush against the window control buttons. */
  clearWinTitlebar?: boolean
  onOpenInvite: () => void
  onOpenAddAgent: () => void
  onOpenAgentSession: (participant: Participant) => void
  onToggleLeader: (participant: Participant) => void
  onRequestRemoveParticipant: (participant: Participant) => void
}

export function GroupMemberPanel({
  roomState,
  viewerUserId,
  busyUpdating,
  clearWinTitlebar = false,
  onOpenInvite,
  onOpenAddAgent,
  onOpenAgentSession,
  onToggleLeader,
  onRequestRemoveParticipant,
}: GroupMemberPanelProps) {
  const { t } = useI18n()

  const caps = roomState.viewer_capabilities
  const canManage = Boolean(caps?.can_manage_room)
  const removableIds = new Set(caps?.removable_participant_ids ?? [])
  const leaderId = roomState.room?.orchestration?.leader_participant_id ?? null

  const humans = roomState.participants.filter((p) => p.kind === "human")
  const agents = roomState.participants.filter((p) => p.kind === "agent")

  return (
    <aside
      data-slot="group-member-panel"
      aria-label={t("groups.membersPanelTitle")}
      className="flex h-full w-full flex-col overflow-hidden bg-background"
    >
      <div
        className={cn(
          "desktop-drag flex h-14 shrink-0 items-center justify-between border-b border-border/70 px-4",
          clearWinTitlebar && "desktop-win-header-end"
        )}
      >
        <h2 className="text-sm font-semibold text-foreground">{t("groups.membersPanelTitle")}</h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {roomState.participants.length}
        </span>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto overscroll-contain p-3">
        {/* Section 1: People */}
        <section className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t("groups.humansSection", { count: humans.length })}
            </h3>
            {canManage && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={onOpenInvite}
                className="h-7 gap-1 rounded-full px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <UserPlusIcon className="size-3.5" aria-hidden="true" />
                <span>{t("groups.invitePeople")}</span>
              </Button>
            )}
          </div>

          <div className="space-y-1">
            {humans.map((p) => {
              const isSelf = p.subject.user?.user_id === viewerUserId
              const canRemove = removableIds.has(p.id) && p.role !== "owner"
              return (
                <div
                  key={p.id}
                  data-member-id={p.id}
                  className="group flex items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-surface-hover/70"
                >
                  <UserAvatar
                    user={{
                      display_name: p.display_name,
                      email: p.subject.user?.email ?? undefined,
                      avatar: p.subject.user?.avatar_url ?? undefined,
                    }}
                    className="size-7 shrink-0 text-xs"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {p.display_name}
                      </span>
                      {isSelf && (
                        <span className="text-xs text-muted-foreground">
                          ({t("groups.youLabel")})
                        </span>
                      )}
                      {p.role === "owner" && (
                        <Badge variant="secondary" className="h-4 px-1.5 text-xs">
                          {t("groups.ownerBadge")}
                        </Badge>
                      )}
                    </div>
                    <p className="truncate text-xs text-muted-foreground">@{p.handle}</p>
                  </div>
                  {canRemove && (
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      disabled={busyUpdating}
                      aria-label={t("groups.removeMember")}
                      onClick={() => onRequestRemoveParticipant(p)}
                      className="size-7 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-destructive"
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  )}
                </div>
              )
            })}
          </div>
        </section>

        {/* Section 2: Agent Conversations */}
        <section className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t("groups.agentsSection", { count: agents.length })}
            </h3>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onOpenAddAgent}
              className="h-7 gap-1 rounded-full px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <PlusIcon className="size-3.5" aria-hidden="true" />
              <span>{t("groups.addAgent")}</span>
            </Button>
          </div>

          <div className="space-y-1">
            {agents.map((p) => {
              const aap = p.subject.aap_session
              const isLeader = leaderId === p.id
              const canOpen = canViewerOpenNativeSession(roomState, p)
              const canRemove = removableIds.has(p.id)
              const swatch = aap ? resolveDeviceColor(aap.device_id, aap.device_color) : null
              return (
                <div
                  key={p.id}
                  data-member-id={p.id}
                  className="group flex items-start gap-2.5 rounded-xl px-2 py-2 transition-colors hover:bg-surface-hover/70"
                >
                  <span className="relative mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-card ring-1 ring-border/70">
                    {aap ? (
                      <AgentIcon agent={aap.agent_id || ""} name={aap.agent_name} className="size-4 text-foreground" />
                    ) : null}
                    {swatch && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-1 ring-background",
                          swatch.dotClass
                        )}
                      />
                    )}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {p.display_name}
                      </span>
                      {isLeader && (
                        <Badge variant="secondary" className="h-4 px-1.5 text-xs">
                          {t("groups.leaderBadge")}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <span
                        aria-hidden="true"
                        className={cn("size-1.5 shrink-0 rounded-full", activityDotClass(p.activity))}
                      />
                      <span className="truncate">
                        {activityLabel(p.activity, t)}
                        {aap?.device_name ? ` · ${aap.device_name}` : ""}
                      </span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5">
                    {canManage && (
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        disabled={busyUpdating}
                        title={isLeader ? t("groups.clearLeader") : t("groups.setAsLeader")}
                        aria-label={isLeader ? t("groups.clearLeader") : t("groups.setAsLeader")}
                        onClick={() => onToggleLeader(p)}
                        className={cn(
                          "size-7 text-muted-foreground transition-opacity hover:text-foreground",
                          isLeader ? "opacity-100 text-foreground" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        )}
                      >
                        <CrownIcon className="size-3.5" />
                      </Button>
                    )}

                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      title={
                        canOpen ? t("groups.openNativeSession") : t("groups.noDeviceAccessToast")
                      }
                      aria-label={`${p.display_name} · ${t("groups.openNativeSession")}`}
                      data-open-native-session={p.id}
                      onClick={() => onOpenAgentSession(p)}
                      className={cn(
                        "size-7 text-muted-foreground hover:text-foreground",
                        !canOpen && "opacity-55"
                      )}
                    >
                      <ArrowUpRightIcon className="size-3.5" />
                    </Button>

                    {canRemove && (
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        disabled={busyUpdating}
                        aria-label={t("groups.removeMember")}
                        onClick={() => onRequestRemoveParticipant(p)}
                        className="size-7 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-destructive"
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      </div>
    </aside>
  )
}
