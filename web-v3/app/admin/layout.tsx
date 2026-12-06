"use client"

// The admin console: anywhere-ui's console template (ConsoleShell — wordmark switcher, grouped nav, account switcher
// at the bottom), separate from the workbench. Only admins get in; everyone else goes back to the workbench.
import {
  ArrowLeftIcon,
  BarChart3Icon,
  CloudIcon,
  GlobeIcon,
  LaptopIcon,
  MegaphoneIcon,
  ScrollTextIcon,
  SlidersHorizontalIcon,
  UsersIcon,
} from "lucide-react"
import { useRouter } from "next/navigation"
import { useEffect, useState } from "react"

import { ConsoleShell } from "@/components/console/console-shell"
import { AccountSwitcher } from "@/components/console/console-sidebar"
import type { NavGroup } from "@/components/console/nav"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { SidebarMenu, SidebarMenuItem } from "@/components/ui/sidebar"
import { SignInDialog } from "@/components/workbench/sign-in-dialog"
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
import { useWorkbench } from "@/lib/state/workbench-context"

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const { t } = useI18n()
  const router = useRouter()
  const { ready, accounts, activeAccount, switchAccount, signOutAccount, signOutAllAccounts } = useWorkbench()
  const [addAccountOpen, setAddAccountOpen] = useState(false)
  const isAdmin = activeAccount?.user.role === "admin"

  useEffect(() => {
    if (!ready) return
    if (!activeAccount) router.replace("/sign-in")
    else if (!isAdmin) router.replace("/")
  }, [ready, activeAccount, isAdmin, router])

  if (!ready || !activeAccount || !isAdmin) return <FullPageSpinner label={t("common.loading")} />

  const nav: NavGroup[] = [
    {
      label: t("admin.navGroup"),
      items: [
        { title: t("admin.nav.overview"), href: ADMIN_HOME, icon: BarChart3Icon },
      ],
    },
    {
      label: t("admin.navManageGroup"),
      items: [
        { title: t("admin.nav.users"), href: ADMIN_USERS, icon: UsersIcon },
        { title: t("admin.nav.devices"), href: ADMIN_DEVICES, icon: LaptopIcon },
        { title: t("admin.nav.drive"), href: ADMIN_DRIVE, icon: CloudIcon },
        { title: t("admin.nav.previews"), href: ADMIN_PREVIEWS, icon: GlobeIcon },
        { title: t("admin.nav.announcements"), href: ADMIN_ANNOUNCEMENTS, icon: MegaphoneIcon },
        { title: t("admin.nav.audit"), href: ADMIN_AUDIT, icon: ScrollTextIcon },
        { title: t("admin.nav.settings"), href: ADMIN_SETTINGS, icon: SlidersHorizontalIcon },
      ],
    },
  ]

  return (
    <ConsoleShell
      sectionKey="admin"
      badge={t("shell.adminConsole")}
      home={ADMIN_HOME}
      homeLabel={t("admin.nav.overview")}
      openNavigationLabel={t("shell.openNavigation")}
      switchLabel={t("shell.switchConsole")}
      destinations={[{ href: "/", title: t("admin.backToWorkbench"), icon: ArrowLeftIcon }]}
      nav={nav}
      footer={
        <SidebarMenu>
          <SidebarMenuItem>
            <AccountSwitcher
              accounts={accounts.map((a) => ({
                user: { id: a.accountId, display_name: a.user.display_name, email: a.user.email },
                active: a.accountId === activeAccount.accountId,
              }))}
              onSwitch={(id) => void switchAccount(id)}
              onAddAccount={() => setAddAccountOpen(true)}
              onSignOut={() => void signOutAccount()}
              onSignOutAll={accounts.length > 1 ? () => void signOutAllAccounts() : undefined}
              labels={{
                triggerAria: t("shell.switchAccount"),
                accountsHeading: t("shell.accountsLabel"),
                addAccount: t("shell.addAccount"),
                signOut: t("shell.signOut"),
                signOutAll: t("shell.signOutAll"),
              }}
            />
          </SidebarMenuItem>
        </SidebarMenu>
      }
    >
      {children}
      <SignInDialog
        open={addAccountOpen}
        onOpenChange={setAddAccountOpen}
        addAccount
        returnTo={ADMIN_HOME}
      />
    </ConsoleShell>
  )
}
