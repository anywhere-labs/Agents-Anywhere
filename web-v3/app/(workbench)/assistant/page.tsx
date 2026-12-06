"use client"

// Legacy `/assistant` route redirect -> `/orches`:
//   - `?tab=config` opens `Settings › Orches`
//   - `?tab=vfs` forwards to `/drive?path=/Orches` when signed in
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect } from "react"

import { FullPageSpinner } from "@/components/spinner"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useWorkbench } from "@/lib/state/workbench-context"
import { useDriveQuota } from "@/lib/workbench/device-info"

function AssistantRedirectInner() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { openSettings } = useWorkbenchUi()
  const { activeAccount, preferences } = useWorkbench()
  const driveQuota = useDriveQuota()
  const orchesEnabled = preferences.orchesEnabled !== false

  useEffect(() => {
    const tab = searchParams.get("tab")
    if (tab === "vfs" && activeAccount && driveQuota?.enabled) {
      router.replace("/drive?path=%2FOrches")
      return
    }
    if (tab === "config") {
      openSettings("orches")
    }
    router.replace(orchesEnabled ? "/orches" : "/")
  }, [activeAccount, driveQuota?.enabled, openSettings, orchesEnabled, router, searchParams])

  return <FullPageSpinner />
}

export default function AssistantRedirectPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <AssistantRedirectInner />
    </Suspense>
  )
}
