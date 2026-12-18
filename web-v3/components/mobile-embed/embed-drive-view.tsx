"use client"

// Embedded `drive` view (`chrome.route.kind === "drive"`):
// Directly reuses `DriveBrowser` in `embedMode` (keeps Web `<PageHeader>` with title, usage bar,
// and actions in the page body while clearing native `chrome.actions` and delegating confirmations,
// row menus, renames, clipboard copy, and downloads to native `ui.*` / `nav.*`).

import { useEffect, useState } from "react"
import { toast } from "sonner"

import { DriveBrowser, type DriveTab } from "@/components/drive/drive-browser"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { ControlApiError, resolveDrivePath } from "@/lib/api/control-http"
import { DRIVE_ROOT, normalizeDrivePath } from "@/lib/drive/paths"
import { DriveTransfersProvider } from "@/lib/drive/transfers-context"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"
import { useWorkbench } from "@/lib/state/workbench-context"

function EmbedDriveContent({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const serverUrl = activeAccount?.serverUrl ?? "/api/control"

  const rawPath = route.path ?? DRIVE_ROOT
  const isDriveRef = /^drive:/iu.test(rawPath)
  const normalizedRef = isDriveRef ? `drive:${rawPath.slice(6)}` : rawPath

  const [folderPath, setFolderPath] = useState<string>(() =>
    isDriveRef ? DRIVE_ROOT : normalizeDrivePath(rawPath)
  )
  const [openFileId, setOpenFileId] = useState<string | null>(null)
  const [tab, setTab] = useState<DriveTab>(() =>
    route.tab === "transfers" ? "transfers" : "files"
  )
  const [resolvingRef, setResolvingRef] = useState(isDriveRef)

  // Resolve `drive:<ref>` asynchronously when the native route targets an indirect Drive reference.
  useEffect(() => {
    if (!isDriveRef) return
    let alive = true
    void (async () => {
      try {
        const resolved = await resolveDrivePath(serverUrl, await getFreshAccessToken(), {
          ref: normalizedRef,
        })
        if (!alive) return
        if (resolved.kind === "file" && resolved.file) {
          setFolderPath(normalizeDrivePath(resolved.file.parent_path))
          setOpenFileId(resolved.file.id)
        } else {
          setFolderPath(normalizeDrivePath(resolved.path))
          setOpenFileId(null)
        }
        setTab("files")
      } catch (err) {
        if (!alive) return
        toast.error(
          err instanceof ControlApiError &&
            (err.code === "drive_path_not_found" || err.code === "drive_invalid_ref")
            ? t("drive.refNotFound", { ref: rawPath })
            : t("drive.refFailed", {
                ref: rawPath,
                error: err instanceof Error ? err.message : String(err),
              })
        )
        setFolderPath(DRIVE_ROOT)
        setOpenFileId(null)
      } finally {
        if (alive) setResolvingRef(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [getFreshAccessToken, isDriveRef, rawPath, serverUrl, t])

  if (resolvingRef) {
    return (
      <main data-embed-view="drive" className="aa-mobile-embed-page flex min-h-dvh items-center justify-center">
        <FullPageSpinner />
      </main>
    )
  }

  return (
    <main data-embed-view="drive" className="aa-mobile-embed-page min-w-0 w-full">
      <DriveBrowser
        embedMode
        path={folderPath}
        file={openFileId}
        tab={tab}
        onTabChange={(next) => {
          setOpenFileId(null)
          setTab(next)
        }}
        onNavigate={(nextPath) => {
          setFolderPath(normalizeDrivePath(nextPath))
          setOpenFileId(null)
          setTab("files")
        }}
        onOpenFile={(folder, fileId) => {
          setFolderPath(normalizeDrivePath(folder))
          setOpenFileId(fileId)
          setTab("files")
        }}
      />
    </main>
  )
}

export default function EmbedDriveView({ route }: { route: BridgeRoute }) {
  const routeKey = `${route.path ?? DRIVE_ROOT}::${route.tab ?? "files"}`
  return (
    <DriveTransfersProvider>
      <EmbedDriveContent key={routeKey} route={route} />
    </DriveTransfersProvider>
  )
}
