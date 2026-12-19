"use client"

// Admin console guard & scrollable stage rendered directly inside `WorkbenchShell`,
// sharing the exact same `WorkbenchSidebar` (with Orches-style horizontal sidebar flip),
// command palette (`⌘K`), settings (`⌘,`), and top progressive-blur chrome.
import { useRouter } from "next/navigation"
import { useEffect } from "react"

import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { useWorkbench } from "@/lib/state/workbench-context"

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const { t } = useI18n()
  const router = useRouter()
  const { ready, activeAccount } = useWorkbench()
  const isAdmin = activeAccount?.user.role === "admin"
  const desktopSsoPending =
    activeAccount?.authMode === "desktop_sso" &&
    activeAccount.user.created_at === new Date(0).toISOString()

  useEffect(() => {
    if (!ready) return
    if (!activeAccount) {
      router.replace("/sign-in")
      return
    }
    if (isAdmin) return
    if (desktopSsoPending) {
      // Wait for Desktop SSO's initial `/auth/me` hydration before bouncing away from `/admin`.
      const timer = window.setTimeout(() => router.replace("/"), 4000)
      return () => window.clearTimeout(timer)
    }
    router.replace("/")
  }, [ready, activeAccount, isAdmin, desktopSsoPending, router])

  if (!ready || !activeAccount || !isAdmin) return <FullPageSpinner label={t("common.loading")} />

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <ProgressiveBlur direction="top" variant="compact" layers={2} className="z-10 hidden md:block" />
      <div
        data-soft-edge-scroller=""
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges] scroll-pt-18 pt-[calc(3.5rem+env(safe-area-inset-top,0px))] pb-[env(safe-area-inset-bottom,0px)] md:pt-10"
      >
        {children}
      </div>
    </div>
  )
}
