"use client"

// Embedded `drive` view (`chrome.route.kind === "drive"`):
// Directly reuses `DriveBrowser` in `embedMode` (keeps Web `<PageHeader>` with title, usage bar,
// and actions in the page body while delegating control-plane HTTP, confirmations, clipboard copy,
// toasts, and downloads to the uniform Host Capability Services).

import { useEffect, useMemo, useState } from "react"

import { DriveBrowser, type DriveTab } from "@/components/drive/drive-browser"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { ControlApiError } from "@/lib/api/control-http"
import { createHostDriveClient } from "@/lib/api/host-http-client"
import { DRIVE_ROOT, normalizeDrivePath } from "@/lib/drive/paths"
import { DriveTransfersProvider } from "@/lib/drive/transfers-context"
import { useHostHttp, useHostUi } from "@/lib/kernel"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"

function EmbedDriveContent({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const hostHttp = useHostHttp()
  const hostUi = useHostUi()
  const driveClient = useMemo(() => createHostDriveClient(hostHttp), [hostHttp])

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
    const controller = new AbortController()
    void (async () => {
      try {
        const resolved = await driveClient.resolvePath(
          { ref: normalizedRef },
          controller.signal
        )
        if (controller.signal.aborted) return
        if (resolved.kind === "file" && resolved.file) {
          setFolderPath(normalizeDrivePath(resolved.file.parent_path))
          setOpenFileId(resolved.file.id)
        } else {
          setFolderPath(normalizeDrivePath(resolved.path))
          setOpenFileId(null)
        }
        setTab("files")
      } catch (err) {
        if (controller.signal.aborted) return
        hostUi.toast(
          err instanceof ControlApiError &&
            (err.code === "drive_path_not_found" || err.code === "drive_invalid_ref")
            ? t("drive.refNotFound", { ref: rawPath })
            : t("drive.refFailed", {
                ref: rawPath,
                error: err instanceof Error ? err.message : String(err),
              }),
          "danger"
        )
        setFolderPath(DRIVE_ROOT)
        setOpenFileId(null)
      } finally {
        if (!controller.signal.aborted) setResolvingRef(false)
      }
    })()
    return () => {
      controller.abort()
    }
  }, [driveClient, hostUi, isDriveRef, normalizedRef, rawPath, t])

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
