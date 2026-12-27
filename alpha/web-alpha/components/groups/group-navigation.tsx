"use client"

import Link from "next/link"
import { createContext, useContext } from "react"
import { ArrowLeftIcon, ChevronRightIcon, MessagesSquareIcon, PlusIcon } from "lucide-react"
import { useI18n } from "@/components/i18n-provider"
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { SectionHeader } from "@/components/workbench/sidebar-shared"
import type { SidebarDrillPaneSlotProps } from "@/lib/plugins/slot-contracts"
import { cn } from "@/lib/utils"
import { GroupMark, type GroupMemberSummary } from "./group-mark"

type GroupDestination = {
  id: string
  title: string
  href: string
  unread?: number
  members: readonly GroupMemberSummary[]
}

// The account host supplies only visible rooms. An empty list still allows creation.
export const GroupNavigation = createContext<{
  rooms: readonly GroupDestination[]
  onCreate: () => void
} | null>(null)

export function useGroupNavigationAvailable() {
  return useContext(GroupNavigation) !== null
}

type ListProps = Pick<SidebarDrillPaneSlotProps, "pathname" | "closeOnMobile">

function GroupList({ pathname, closeOnMobile, detailed }: ListProps & { detailed?: boolean }) {
  const navigation = useContext(GroupNavigation)
  const { t, locale } = useI18n()
  if (!navigation) return null
  const names = new Intl.ListFormat(locale, { type: "conjunction", style: "short" })
  function overview(members: readonly GroupMemberSummary[]) {
    if (!members.length) return t("group.memberCount", { count: 0 })
    if (members.length <= 3) return names.format(members.map((m) => m.display_name))
    return t("group.overview", {
      first: members[0].display_name,
      second: members[1].display_name,
      count: members.length,
    })
  }
  return (
    <SidebarMenu>
      {navigation.rooms.map((room) => {
        const active = pathname === room.href
        const unread = room.unread ?? 0
        return (
          <SidebarMenuItem key={room.id}>
            <SidebarMenuButton
              isActive={active}
              size={detailed ? "lg" : "default"}
              className={cn(detailed && "h-14 gap-3", unread > 0 && "pr-11")}
              render={
                <Link
                  href={room.href}
                  scroll={false}
                  aria-current={active ? "page" : undefined}
                  onClick={closeOnMobile}
                />
              }
            >
              <GroupMark members={room.members} className={detailed ? "size-6" : "size-[22px]"} />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{room.title}</span>
                {detailed && (
                  <span className="block truncate text-xs font-normal text-muted-foreground">
                    {overview(room.members)}
                  </span>
                )}
              </span>
            </SidebarMenuButton>
            {unread > 0 && (
              <SidebarMenuBadge
                aria-label={t("group.unread", { count: unread })}
                className="top-1/2! right-2 -translate-y-1/2 rounded-full bg-foreground/10"
              >
                {unread > 99 ? "99+" : unread}
              </SidebarMenuBadge>
            )}
          </SidebarMenuItem>
        )
      })}
    </SidebarMenu>
  )
}

export function SidebarGroupSection({
  open,
  onOpenChange,
  ...list
}: ListProps & {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const navigation = useContext(GroupNavigation)
  const { t } = useI18n()
  if (!navigation) return null
  return (
    <SidebarGroup>
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <SectionHeader
          label={t("group.group")}
          open={open}
          actions={
            <button
              type="button"
              aria-label={t("group.create")}
              title={t("group.create")}
              onClick={navigation.onCreate}
              className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
            >
              <PlusIcon className="size-3.5" />
            </button>
          }
        />
        <CollapsibleContent className="-mx-1 px-1">
          <SidebarGroupContent className="py-1">
            <GroupList {...list} />
          </SidebarGroupContent>
        </CollapsibleContent>
      </Collapsible>
    </SidebarGroup>
  )
}

export function GroupDrillEntry({ onOpen }: { onOpen: () => void }) {
  const { t } = useI18n()
  return (
    <SidebarMenuItem>
      <SidebarMenuButton onClick={onOpen}>
        <MessagesSquareIcon />
        <span className="flex-1">{t("group.group")}</span>
        <ChevronRightIcon className="text-muted-foreground" />
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

export function GroupDrillPane({ closeDrill, pathname, closeOnMobile }: SidebarDrillPaneSlotProps) {
  const navigation = useContext(GroupNavigation)
  const { t } = useI18n()
  if (!navigation) return null
  return (
    <>
      <SidebarGroup className="py-0">
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton className="text-muted-foreground" onClick={() => closeDrill(false)}>
                <ArrowLeftIcon />
                <span>{t("group.back")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton onClick={navigation.onCreate}>
                <PlusIcon />
                <span>{t("group.create")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>{t("group.group")}</SidebarGroupLabel>
        <SidebarGroupContent>
          <GroupList pathname={pathname} closeOnMobile={closeOnMobile} detailed />
        </SidebarGroupContent>
      </SidebarGroup>
    </>
  )
}
