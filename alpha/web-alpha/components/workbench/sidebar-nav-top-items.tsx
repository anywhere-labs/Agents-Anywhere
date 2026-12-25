"use client"

/**
 * Built-in Left Sidebar top navigation entries (`sidebar.nav.top`).
 * Adding a new top-level sidebar destination is a single plugin registration — zero edits to
 * `workbench-sidebar.tsx`.
 */

import Link from "next/link"
import { CloudIcon, SmartphoneIcon, SquarePenIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { useSidebarContext } from "@/components/workbench/sidebar-context"
import { SidebarNewConversationRow } from "@/components/workbench/sidebar-shared"
import type { SidebarNavTopSlotProps } from "@/lib/plugins/slot-contracts"
import { useAssistant } from "@/lib/state/assistant-context"

export function SidebarNewChatTopItem({
  pathname,
  assistantPrimary,
  closeOnMobile,
}: SidebarNavTopSlotProps) {
  const { t } = useI18n()
  const { go } = useSidebarContext()
  const { startNewConversation } = useAssistant()

  if (assistantPrimary) {
    return (
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={pathname === "/" || pathname === "/orches"}
          onClick={async () => {
            await startNewConversation()
            go("/orches")
          }}
          className="border border-sidebar-border font-medium text-sidebar-foreground shadow-xs hover:bg-sidebar-accent"
        >
          <SquarePenIcon />
          <span className="min-w-0 flex-1 truncate">{t("assistant.newChat")}</span>
          <kbd className="shrink-0 font-sans text-xs font-normal text-muted-foreground">
            {isMacPlatform() ? "⌘⇧O" : "Ctrl+Shift+O"}
          </kbd>
        </SidebarMenuButton>
      </SidebarMenuItem>
    )
  }

  return <SidebarNewConversationRow pathname={pathname} closeOnMobile={closeOnMobile} />
}

export function SidebarOrchesTopItem({ assistantPrimary }: SidebarNavTopSlotProps) {
  const { t } = useI18n()
  const { orchesEnabled, orchesAssistantEnabled, onOrchesRoute, openOrchesDrill } =
    useSidebarContext()

  if (assistantPrimary || !orchesEnabled) return null

  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={onOrchesRoute} onClick={openOrchesDrill}>
        <OrchesIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navAssistant")}</span>
        {orchesAssistantEnabled ? (
          <kbd className="ml-auto font-sans text-xs text-muted-foreground">
            {isMacPlatform() ? "⌘J" : "Ctrl+J"}
          </kbd>
        ) : (
          <span className="ml-auto font-mono text-xs text-muted-foreground">CLI</span>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

export function SidebarDriveTopItem({ pathname, closeOnMobile }: SidebarNavTopSlotProps) {
  const { t } = useI18n()
  const { driveEnabled, activeDriveTransfers } = useSidebarContext()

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
}

export function SidebarMobileConnectTopItem({ pathname, closeOnMobile }: SidebarNavTopSlotProps) {
  const { t } = useI18n()
  const { showMobileConnect } = useSidebarContext()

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
}
