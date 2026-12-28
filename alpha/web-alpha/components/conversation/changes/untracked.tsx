"use client"
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { useI18n } from "@/components/i18n-provider"
import { driveUploadRejection } from "@/components/drive/drive-labels"
import { Button } from "@/components/ui/button"
import { FileFallbackActionCard } from "@/components/workbench/file-browser"
import { ImageFileViewer } from "@/components/workbench/media-file-viewers"
import { planDriveUpload } from "@/lib/drive/entries"
import { isActiveTransferStatus, useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { TunnelDeviceRef } from "@/lib/mesh/tunnel/types"
import { isNativeMobileBridgeActive, nativeDownloadFile } from "@/lib/mobile-embed/native-ui"
import { isDesktopLocalTarget } from "@/lib/platform/local-file-actions"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type { Change } from "@/lib/workbench/change-files"
import { classifyPreviewFile, mimeOfPath } from "@/lib/workbench/file-lang"
import {
  bytesOfReadResult,
  DOWNLOAD_MAX_BYTES,
  IMAGE_PDF_PREVIEW_MAX_BYTES,
  RPC_READ_CHUNK_BYTES,
  TEXT_PREVIEW_CHUNK_BYTES,
} from "@/lib/workbench/file-preview-utils"
import { devicePathBaseName } from "@/lib/workbench/tree"
import { CodeView, FileFooter, virtualThreshold } from "./code-view"
import type { FileActions } from "./file-actions"

type Target = { manager: DeviceTunnelManager; device: TunnelDeviceRef; file: Change }
type Fallback = {
  kind: "fallback"
  size: number
  mtime: string
  reason: "too_large" | "binary" | "too_many_lines"
  previewLimit: number
}
type Content =
  | Fallback
  | { kind: "text"; file: Change }
  | { kind: "image"; url: string }
  | { kind: "directory" | "failed" }

async function readBlob({ manager, device, file }: Target, signal: AbortSignal) {
  const parts: BlobPart[] = []
  let offset = 0
  for (;;) {
    signal.throwIfAborted()
    const chunk = await manager.readFile(device, file.fullPath, {
      offsetBytes: offset,
      maxBytes: RPC_READ_CHUNK_BYTES,
      signal,
    })
    signal.throwIfAborted()
    if (chunk.size > DOWNLOAD_MAX_BYTES || chunk.offset !== offset || (!chunk.eof && !chunk.bytes_read))
      throw Error("incomplete file")
    const bytes = bytesOfReadResult(chunk)
    offset += bytes.byteLength
    if (offset > DOWNLOAD_MAX_BYTES || bytes.byteLength !== chunk.bytes_read) throw Error("invalid file size")
    parts.push(bytes as BlobPart)
    if (chunk.eof) {
      if (offset !== chunk.size) throw Error("incomplete file")
      return new Blob(parts, { type: mimeOfPath(file.path) })
    }
  }
}

async function loadFile(target: Target, signal: AbortSignal): Promise<Content> {
  const { manager, device, file } = target
  const { size, mtime, is_dir } = await manager.statFile(device, file.fullPath, false, { signal })
  signal.throwIfAborted()
  if (is_dir) return { kind: "directory" }
  const kind = classifyPreviewFile(file.path)
  const image = kind === "image" || kind === "svg"
  const previewLimit = image ? IMAGE_PDF_PREVIEW_MAX_BYTES : TEXT_PREVIEW_CHUNK_BYTES
  const fallback: Fallback = { kind: "fallback", reason: "binary", size, mtime, previewLimit }
  if (size > previewLimit) return { ...fallback, reason: "too_large" }
  if (image) {
    const blob = await readBlob(target, signal)
    signal.throwIfAborted()
    return { kind: "image", url: URL.createObjectURL(blob) }
  }
  if (["binary", "video", "audio", "pdf"].includes(kind)) return fallback
  const chunk = await manager.readFile(device, file.fullPath, { maxBytes: previewLimit, signal })
  signal.throwIfAborted()
  if (!chunk.eof || chunk.size > previewLimit) return { ...fallback, size: chunk.size, reason: "too_large" }
  if (chunk.encoding !== "utf8" || chunk.content.includes("\0")) return fallback
  // Bound per-line allocation separately for newline-heavy files.
  let breaks = 0
  for (let i = 0; i < chunk.content.length; i++) {
    if (chunk.content.charCodeAt(i) === 10 && ++breaks >= 50000 && i < chunk.content.length - 1)
      return { ...fallback, reason: "too_many_lines" }
  }
  const lines = chunk.content ? chunk.content.replace(/\r?\n$/, "").split(/\r?\n/) : []
  return {
    kind: "text",
    file: {
      ...file,
      additions: lines.length,
      lines: [
        { kind: "hunk", text: "@@ -0,0 +1," + lines.length + " @@" },
        ...lines.map((text) => ({ kind: "add" as const, text })),
      ],
    },
  }
}

function FallbackView({ data, target }: { data: Fallback; target: Target }) {
  const { t } = useI18n()
  const { device, file } = target
  const path = file.fullPath
  const name = devicePathBaseName(path)
  const bench = useOptionalWorkbench()
  const local = isDesktopLocalTarget({ device, isLocalDevice: bench?.isLocalDevice })
  const drive = useOptionalDriveTransfers()
  const saving = drive?.tasks.some(
    (task) =>
      task.sourceKind === "device" &&
      task.sourceDeviceId === device.id &&
      task.sourcePath === path &&
      isActiveTransferStatus(task.status)
  )
  const plan =
    drive?.quota && drive.driveEnabled && !saving
      ? planDriveUpload(data.size, drive.quota, drive.pendingBytes)
      : null
  const [downloading, setDownloading] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const download = async () => {
    if (isNativeMobileBridgeActive()) return nativeDownloadFile(device.id, path, name)
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setDownloading(true)
    try {
      const blob = await readBlob(target, controller.signal)
      controller.signal.throwIfAborted()
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
    } catch {
      if (!controller.signal.aborted) toast.error(t("changes.downloadFailed"))
    } finally {
      pending.current = null
      if (!controller.signal.aborted) setDownloading(false)
    }
  }
  return (
    <FileFallbackActionCard
      {...data}
      path={path}
      name={name}
      isLocalDesktop={local}
      driveEnabled={!!drive?.driveEnabled}
      savingToDrive={saving}
      onSaveToDrive={() => drive?.enqueueDeviceFile({ device, path, name, size: data.size })}
      driveLimitHint={plan && !plan.ok ? driveUploadRejection(plan, name, t) : null}
      downloading={downloading}
      onDownload={download}
    />
  )
}

export function Untracked({
  file,
  device,
  manager,
  compact,
  wrap,
  onWrapAvailable,
  navigation,
  onOpenPath,
}: Target & {
  compact: boolean
  wrap: boolean
  onWrapAvailable: (available: boolean) => void
  navigation: ReactNode
  onOpenPath: FileActions["onOpenPath"]
}) {
  const { t } = useI18n()
  const [data, setData] = useState<Content>()
  const [retry, again] = useState(0)
  const path = file.fullPath
  const name = devicePathBaseName(path)
  const read = useEffectEvent((signal: AbortSignal) => loadFile({ manager, device, file }, signal))
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    const { signal } = controller
    read(signal)
      .then((result) => {
        if (result.kind === "image") {
          if (signal.aborted) {
            URL.revokeObjectURL(result.url)
            return
          }
          url = result.url
        }
        if (!signal.aborted) {
          setData(result)
          onWrapAvailable(
            result.kind === "text" && result.file.additions > 0 && result.file.additions <= virtualThreshold
          )
        }
      })
      .catch(() => {
        if (!signal.aborted) setData({ kind: "failed" })
      })
    return () => {
      controller.abort()
      onWrapAvailable(false)
      if (url) URL.revokeObjectURL(url)
    }
  }, [manager, device, path, retry, onWrapAvailable])
  if (data?.kind === "text")
    return (
      <CodeView
        file={data.file}
        compact={compact}
        wrap={wrap}
        split={false}
        onOpenPath={onOpenPath}
        navigation={navigation}
      />
    )
  return (
    <>
      {!data && (
        <div role="status" className="m-auto text-muted-foreground">
          {t("common.loading")}
        </div>
      )}
      {data?.kind === "failed" && (
        <div className="m-auto flex flex-col items-center gap-3">
          <p role="alert">{t("changes.failed")}</p>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setData(undefined)
              again((n) => n + 1)
            }}
          >
            {t("wb.retry")}
          </Button>
        </div>
      )}
      {data?.kind === "directory" && (
        <Button
          type="button"
          variant="secondary"
          className="m-auto"
          disabled={!onOpenPath}
          onClick={() => onOpenPath?.(path)}
        >
          {t("panel.openFolder")}
        </Button>
      )}
      {data?.kind === "image" && (
        <ImageFileViewer panel name={name} path={path} blobUrl={data.url} className="rounded-none" />
      )}
      {data?.kind === "fallback" && <FallbackView target={{ manager, device, file }} data={data} />}
      <FileFooter>{navigation}</FileFooter>
    </>
  )
}
