"use client"

/**
 * Built-in Left Sidebar top navigation entries (`sidebar.nav.top`).
 * Adding a new top-level sidebar destination is a single plugin registration — zero edits to
 * `workbench-sidebar.tsx`.
 */

import Link from "next/link"
import { memo } from "react"
import { CloudIcon, SmartphoneIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { useSidebarStore } from "@/components/workbench/sidebar-context"
import { SidebarNewConversationRow } from "@/components/workbench/sidebar-shared"
import type { SidebarNavTopSlotProps } from "@/lib/plugins/slot-contracts"

export const SidebarNewChatTopItem = memo(function SidebarNewChatTopItem({
  pathname,
  closeOnMobile,
}: SidebarNavTopSlotProps) {
  return <SidebarNewConversationRow pathname={pathname} closeOnMobile={closeOnMobile} />
})

export const SidebarOrchesTopItem = memo(function SidebarOrchesTopItem({
  closeOnMobile,
}: SidebarNavTopSlotProps) {
  const { t } = useI18n()
  const { orchesEnabled, onOrchesRoute } = useSidebarStore((st) => ({
    orchesEnabled: st.orchesEnabled,
    onOrchesRoute: st.onOrchesRoute,
  }))

  if (!orchesEnabled) return null

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={onOrchesRoute}
        render={<Link href="/orches" scroll={false} onClick={closeOnMobile} />}
      >
        <OrchesIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navAssistant")}</span>
        <span className="ml-auto font-mono text-xs text-muted-foreground">CLI</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
})

export const SidebarDriveTopItem = memo(function SidebarDriveTopItem({
  pathname,
  closeOnMobile,
}: SidebarNavTopSlotProps) {
  const { t } = useI18n()
  const { driveEnabled, activeDriveTransfers } = useSidebarStore((st) => ({
    driveEnabled: st.driveEnabled,
    activeDriveTransfers: st.activeDriveTransfers,
  }))

  if (!driveEnabled) return null

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={pathname === "/drive"}
        render={<Link href="/drive" scroll={false} onClick={closeOnMobile} />}
      >
        <CloudIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navDrive")}</span>
        {activeDriveTransfers > 0 && (
          <span className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-foreground/10 px-1.5 text-xs font-medium tabular-nums text-foreground">
            {activeDriveTransfers}
          </span>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
})

export const SidebarMobileConnectTopItem = memo(function SidebarMobileConnectTopItem({
  pathname,
  closeOnMobile,
}: SidebarNavTopSlotProps) {
  const { t } = useI18n()
  const showMobileConnect = useSidebarStore((st) => st.showMobileConnect)

  if (!showMobileConnect) return null

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={pathname === "/mobile" || pathname === "/mobile/"}
        render={<Link href="/mobile" scroll={false} onClick={closeOnMobile} />}
      >
        <SmartphoneIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navMobileConnect")}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
})
