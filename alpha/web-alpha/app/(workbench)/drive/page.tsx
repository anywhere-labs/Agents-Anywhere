"use client"

import { Suspense, useEffect } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"

import { DriveBrowser, type DriveTab } from "@/components/drive/drive-browser"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { ControlApiError, resolveDrivePath } from "@/lib/api/control-http"
import { driveFileHref, driveHref, driveTransfersHref, normalizeDrivePath } from "@/lib/drive/paths"
import { driveLocationOf } from "@/lib/drive/refs"
import { useWorkbench } from "@/lib/state/workbench-context"

// The open folder lives in the address (`/drive?path=/报告/2026`), so it survives reloads and can be linked; the
// query string (not a path segment) keeps the page a single static route for the Desktop export. `?file=<id>` opens
// a file's page; `?ref=drive:/…` (a reference linked from a reply) is resolved first and replaced by
// the folder, or by the file's folder and the file.
function DrivePageInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { activeAccount } = useWorkbench()
  const reference = searchParams.get("ref")
  const path = normalizeDrivePath(searchParams.get("path"))
  const file = searchParams.get("file")
  const tab: DriveTab = searchParams.get("tab") === "transfers" && !file ? "transfers" : "files"
  // The drive is on the cloud server; Desktop on its own (no account) has nothing to show.
  if (!activeAccount) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <div className="max-w-md space-y-1.5 text-center">
          <p className="text-sm font-medium text-foreground">{t("drive.needsAccountTitle")}</p>
          <p className="text-sm leading-relaxed text-muted-foreground">{t("drive.needsAccountHint")}</p>
        </div>
      </div>
    )
  }
  if (reference !== null) return <OpenDriveRef reference={reference} />
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProgressiveBlur direction="top" variant="compact" layers={2} className="z-10 hidden md:block" />
      <div
        data-soft-edge-scroller=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges] scroll-pt-18 pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)]"
      >
        <DriveBrowser
          path={path}
          file={file}
          tab={tab}
          onTabChange={(next) => router.replace(next === "transfers" ? driveTransfersHref(path) : driveHref(path))}
          onNavigate={(next) => router.push(driveHref(next))}
          onOpenFile={(folder, id) => router.push(driveFileHref(folder, id))}
        />
      </div>
    </div>
  )
}

function OpenDriveRef({ reference }: { reference: string }) {
  const { t } = useI18n()
  const router = useRouter()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const serverUrl = activeAccount?.serverUrl ?? null

  useEffect(() => {
    if (!serverUrl) return
    let alive = true
    void (async () => {
      try {
        const resolved = await resolveDrivePath(serverUrl, await getFreshAccessToken(), { ref: reference })
        if (alive) router.replace(driveLocationOf(resolved))
      } catch (error) {
        if (!alive) return
        toast.error(
          error instanceof ControlApiError && (error.code === "drive_path_not_found" || error.code === "drive_invalid_ref")
            ? t("drive.refNotFound", { ref: reference })
            : t("drive.refFailed", { ref: reference, error: error instanceof Error ? error.message : String(error) })
        )
        router.replace(driveHref("/"))
      }
    })()
    return () => {
      alive = false
    }
  }, [getFreshAccessToken, reference, router, serverUrl, t])

  return <FullPageSpinner />
}

export default function DrivePage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <DrivePageInner />
    </Suspense>
  )
}
