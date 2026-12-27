"use client"

import Link from "next/link"
import { createContext, useContext } from "react"
import { UsersRoundIcon } from "lucide-react"
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import type { SidebarNavTopSlotProps } from "@/lib/plugins/slot-contracts"

export const GroupNavigation = createContext<readonly { id: string; title: string; href: string }[]>([])

// The account host supplies only visible destinations. No empty section in personal or offline mode.
export function SidebarGroups({ pathname, closeOnMobile }: SidebarNavTopSlotProps) {
  const rooms = useContext(GroupNavigation)
  return (
    <>
      {rooms.map((room) => (
        <SidebarMenuItem key={room.id}>
          <SidebarMenuButton
            isActive={pathname === room.href}
            render={<Link href={room.href} scroll={false} onClick={closeOnMobile} />}
          >
            <UsersRoundIcon />
            <span className="min-w-0 flex-1 truncate">{room.title}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ))}
    </>
  )
}
