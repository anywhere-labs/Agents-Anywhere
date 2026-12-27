"use client"

/**
 * Left workbench sidebar section for collaboration groups (`GroupsSidebarSection`).
 *
 * Mounted as a single clean sibling component inside `workbench-sidebar.tsx` without bloating it:
 * - Renders collapsible 「群组」 header with `+ 新建群组` button.
 * - Lists active rooms with unread badge and running/waiting-approval indicator dot.
 * - Gracefully hides when offline/signed out or when the server does not expose `aa.chat.v1.Chat`.
 */

import Link from "next/link"
import { useState } from "react"
import { ChevronRightIcon, PlusIcon, UsersIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { useChatRooms } from "@/lib/chat/chat-context"
import { cn } from "@/lib/utils"
import { CreateGroupDialog } from "./create-group-dialog"
import { groupHref } from "./group-status-helpers"

export interface GroupsSidebarSectionProps {
  pathname: string | null
  hasActiveAccount: boolean
  closeOnMobile: () => void
}

export function GroupsSidebarSection({
  pathname,
  hasActiveAccount,
  closeOnMobile,
}: GroupsSidebarSectionProps) {
  const { t } = useI18n()
  const { rooms, available } = useChatRooms()
  const [open, setOpen] = useState(true)
  const [createOpen, setCreateOpen] = useState(false)

  if (!hasActiveAccount || !available) {
    return null
  }

  return (
    <>
      <SidebarGroup data-slot="sidebar-groups-section" className="py-1">
        <Collapsible open={open} onOpenChange={setOpen}>
          <div className="flex h-7 items-center gap-1 px-2">
            <CollapsibleTrigger className="group/sec flex min-w-0 flex-1 items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-sidebar-foreground focus-visible:outline-none">
              <ChevronRightIcon
                className={cn(
                  "size-3 shrink-0 transition-transform duration-150",
                  open && "rotate-90"
                )}
                aria-hidden="true"
              />
              <span className="truncate">{t("groups.sectionTitle")}</span>
            </CollapsibleTrigger>
            <button
              type="button"
              aria-label={t("groups.newGroup")}
              title={t("groups.newGroup")}
              onClick={() => setCreateOpen(true)}
              className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
            >
              <PlusIcon className="size-3.5" aria-hidden="true" />
            </button>
          </div>

          <CollapsibleContent className="-mx-1 px-1">
            <SidebarGroupContent className="py-1">
              <SidebarMenu>
                {rooms.length === 0 ? (
                  <SidebarMenuItem>
                    <button
                      type="button"
                      onClick={() => setCreateOpen(true)}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                    >
                      <PlusIcon className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>{t("groups.newGroup")}</span>
                    </button>
                  </SidebarMenuItem>
                ) : (
                  rooms.map((summary) => {
                    const href = groupHref(summary.room.id)
                    const active = pathname === href
                    const hasApproval = summary.pending_interaction_count > 0
                    const hasRunning = summary.active_agent_count > 0
                    const paused = Boolean(summary.room.orchestration?.paused)
                    return (
                      <SidebarMenuItem key={summary.room.id}>
                        <SidebarMenuButton
                          isActive={active}
                          render={<Link href={href} onClick={closeOnMobile} />}
                          className="h-8 gap-2 px-2.5"
                        >
                          <span className="relative flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                            <UsersIcon className="size-3.5" aria-hidden="true" />
                            {(hasApproval || hasRunning) && (
                              <span
                                aria-hidden="true"
                                className={cn(
                                  "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar",
                                  hasApproval ? "bg-warning" : "bg-success"
                                )}
                              />
                            )}
                          </span>
                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate text-sm",
                              summary.unread_count > 0 ? "font-medium text-sidebar-foreground" : "text-sidebar-foreground/90",
                              paused && "opacity-70"
                            )}
                          >
                            {summary.room.title}
                          </span>
                          {summary.unread_count > 0 && (
                            <span
                              data-slot="group-unread-badge"
                              className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-xs font-medium text-primary-foreground tabular-nums"
                            >
                              {summary.unread_count > 99 ? "99+" : summary.unread_count}
                            </span>
                          )}
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    )
                  })
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </CollapsibleContent>
        </Collapsible>
      </SidebarGroup>

      <CreateGroupDialog open={createOpen} onOpenChange={setCreateOpen} />
    </>
  )
}
