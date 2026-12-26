"use client"

/**
 * Left Sidebar Admin drill-down pane (`sidebar.drill.pane` key `"admin"`).
 * Extracted from `workbench-sidebar.tsx` into a self-contained Slot component.
 */

import Link from "next/link"
import { memo } from "react"
import {
  ArrowLeftIcon,
  BarChart3Icon,
  CloudIcon,
  LaptopIcon,
  MegaphoneIcon,
  RadioIcon,
  ScrollTextIcon,
  SlidersHorizontalIcon,
  UsersIcon,
} from "lucide-react"

import { isActivePath } from "@/components/console/nav"
import { useI18n } from "@/components/i18n-provider"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import {
  ADMIN_ANNOUNCEMENTS,
  ADMIN_AUDIT,
  ADMIN_DEVICES,
  ADMIN_DRIVE,
  ADMIN_HOME,
  ADMIN_PREVIEWS,
  ADMIN_SETTINGS,
  ADMIN_USERS,
} from "@/lib/admin/paths"
import type { SidebarDrillPaneSlotProps } from "@/lib/plugins/slot-contracts"

export const SidebarAdminDrillPane = memo(function SidebarAdminDrillPane({
  pathname,
  closeDrill,
  closeOnMobile,
}: SidebarDrillPaneSlotProps) {
  const { t } = useI18n()
  const onAdminRoute = pathname === "/admin" || pathname.startsWith("/admin/")

  return (
    <>
      <SidebarGroup className="pt-0 pb-0">
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                className="text-muted-foreground"
                onClick={() => closeDrill(onAdminRoute)}
              >
                <ArrowLeftIcon />
                <span>{t("admin.backToWorkbench")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>{t("admin.navGroup")}</SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                render={<Link href={ADMIN_HOME} scroll={false} onClick={closeOnMobile} />}
                isActive={isActivePath(pathname, ADMIN_HOME, ADMIN_HOME)}
              >
                <BarChart3Icon />
                <span className="min-w-0 flex-1 truncate">{t("admin.nav.overview")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>{t("admin.navManageGroup")}</SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu>
            {[
              { title: t("admin.nav.users"), href: ADMIN_USERS, icon: UsersIcon },
              { title: t("admin.nav.devices"), href: ADMIN_DEVICES, icon: LaptopIcon },
              { title: t("admin.nav.drive"), href: ADMIN_DRIVE, icon: CloudIcon },
              { title: t("admin.nav.previews"), href: ADMIN_PREVIEWS, icon: RadioIcon },
              { title: t("admin.nav.announcements"), href: ADMIN_ANNOUNCEMENTS, icon: MegaphoneIcon },
              { title: t("admin.nav.audit"), href: ADMIN_AUDIT, icon: ScrollTextIcon },
              { title: t("admin.nav.settings"), href: ADMIN_SETTINGS, icon: SlidersHorizontalIcon },
            ].map((item) => (
              <SidebarMenuItem key={item.href}>
                <SidebarMenuButton
                  render={<Link href={item.href} scroll={false} onClick={closeOnMobile} />}
                  isActive={isActivePath(pathname, item.href, ADMIN_HOME)}
                >
                  <item.icon />
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    </>
  )
})
