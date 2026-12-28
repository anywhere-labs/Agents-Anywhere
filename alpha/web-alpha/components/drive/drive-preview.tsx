"use client"

// A drive file's preview (in a dialog over the list): its name and actions, its details (size, modified, expiry, reference),
// and a preview read straight from object storage through a presigned link. Images and PDFs show inline, text and
// code highlighted, Markdown rendered (with a source toggle); encrypted files (the server holds ciphertext only),
// large files and other kinds get a download instead.

import { useCallback, useEffect, useMemo, useState } from "react"
import { DownloadIcon, FileIcon, Link2Icon, LoaderCircleIcon, LockIcon, RefreshCwIcon } from "lucide-react"

import { RowIcon, RowMenu, driveRowLabel, type DriveRowHandlers } from "@/components/drive/drive-entry-list"
import { driveErrorMessage } from "@/components/drive/drive-labels"
import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { HighlightedText, HTML_EXT, IMAGE_EXT, MD_EXT, PDF_EXT, languageForPath } from "@/components/workbench/file-browser"
import { HtmlFileViewer, ImageFileViewer, PdfFileViewer, PdfOpenAction } from "@/components/workbench/media-file-viewers"
import { createHostDriveClient } from "@/lib/api/host-http-client"
import { driveExpiry, formatDriveTime, type DriveRow } from "@/lib/drive/entries"
import { useHostHttp, useHostMirror } from "@/lib/kernel"
import { formatSize } from "@/lib/workbench/time"
import { cn } from "@/lib/utils"

type FileRow = Extract<DriveRow, { kind: "file" }>
type PreviewKind = "image" | "pdf" | "markdown" | "html" | "text"

const BINARY_MAX = 20 * 1024 * 1024
const TEXT_MAX = 1024 * 1024
const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-sh|x-yaml|toml))/

/** How a file of this name and type would be shown, whatever its size. */
function previewKindOf(row: FileRow): PreviewKind | null {
  const mime = row.file.mime_type ?? ""
  const name = row.name
  return mime.startsWith("image/") || IMAGE_EXT.test(name)
      ? "image"
      : mime === "application/pdf" || PDF_EXT.test(name)
        ? "pdf"
        : MD_EXT.test(name)
          ? "markdown"
          : mime === "text/html" || HTML_EXT.test(name)
            ? "html"
            : TEXT_MIME.test(mime) || languageForPath(name) !== "text" || /\.(txt|log|csv|tsv)$/i.test(name)
              ? "text"
              : null
}

const previewLimit = (kind: PreviewKind) => (kind === "image" || kind === "pdf" ? BINARY_MAX : TEXT_MAX)

/** The largest file of this kind that is previewed. */
export const drivePreviewLimit = (row: FileRow) => previewLimit(previewKindOf(row) ?? "text")

/** How the file can be previewed, or why not. */
export function drivePreviewKind(row: FileRow): PreviewKind | "encrypted" | "tooLarge" | null {
  if (row.encrypted) return "encrypted"
  const kind = previewKindOf(row)
  if (!kind) return null
  return row.size > previewLimit(kind) ? "tooLarge" : kind
}

type Loaded = { id: string; blob?: Blob; text?: string; error?: string }

// file id + modified time → fetched content (a few recent ones), so going back to a file shows it at once.
const cache = new Map<string, Loaded>()
function remember(key: string, value: Loaded) {
  cache.set(key, value)
  if (cache.size > 12) cache.delete(cache.keys().next().value!)
}

/** Drop cached Drive file previews (for one file id or all files) so manual refresh fetches fresh bytes. */
export function clearDrivePreviewCache(fileId?: string): void {
  if (!fileId) {
    cache.clear()
    return
  }
  const prefix = `${fileId}:`
  for (const key of [...cache.keys()]) {
    if (key.startsWith(prefix)) cache.delete(key)
  }
}

export function DrivePreview({
  row,
  now,
  handlers,
  trailing,
  className,
}: {
  row: FileRow
  /** When the listing was loaded; the expiry reads relative to it. */
  now: number
  handlers: DriveRowHandlers
  /** After the actions (a close button). */
  trailing?: React.ReactNode
  className?: string
}) {
  const { t, locale } = useI18n()
  const hostHttp = useHostHttp()
  const hasAccount = useHostMirror((s) => s.accountId !== null)
  const driveClient = useMemo(() => createHostDriveClient(hostHttp), [hostHttp])
  const kind = drivePreviewKind(row)
  const fetchable = kind === "image" || kind === "pdf" || kind === "markdown" || kind === "html" || kind === "text"
  const key = `${row.id}:${row.modifiedAt}`
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [loading, setLoading] = useState(false)
  const [reloadState, setReloadState] = useState<{ key: string; nonce: number }>({ key, nonce: 0 })
  const reloadNonce = reloadState.key === key ? reloadState.nonce : 0
  const [sourceToggle, setSourceToggle] = useState<{ key: string; show: boolean }>({ key, show: false })
  const showSource = sourceToggle.key === key ? sourceToggle.show : false
  const toggleSource = () => setSourceToggle({ key, show: !showSource })

  const triggerRefresh = useCallback(() => {
    clearDrivePreviewCache(row.id)
    setReloadState((prev) => ({
      key,
      nonce: prev.key === key ? prev.nonce + 1 : 1,
    }))
  }, [key, row.id])

  useEffect(() => {
    if (!fetchable || !hasAccount) return
    const forceReload = reloadNonce > 0
    if (forceReload) clearDrivePreviewCache(row.id)
    const cached = !forceReload ? cache.get(key) : undefined
    const controller = new AbortController()
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      setLoaded(cached ?? null)
      setLoading(!cached || Boolean(cached.error))
    })
    if (cached && !cached.error) {
      return () => {
        controller.abort()
      }
    }
    void (async () => {
      try {
        const res = await driveClient.fetchDownloadUrl(row.id, controller.signal)
        const response = await fetch(res.download.url, {
          signal: controller.signal,
          ...(forceReload ? { cache: "reload" as const } : {}),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const value: Loaded =
          kind === "image" || kind === "pdf"
            ? { id: key, blob: await response.blob() }
            : { id: key, text: await response.text() }
        remember(key, value)
        if (!controller.signal.aborted) setLoaded(value)
      } catch (err) {
        if (!controller.signal.aborted) setLoaded({ id: key, error: driveErrorMessage(err, t, row.name) })
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => {
      controller.abort()
    }
  }, [driveClient, fetchable, hasAccount, key, kind, reloadNonce, row.id, row.name, t])

  const shown = loaded?.id === key ? loaded : null
  const [preview, setPreview] = useState<{ blob: Blob; url: string }>()
  const blobUrl = preview && preview.blob === shown?.blob ? preview.url : null
  useEffect(() => {
    const blob = shown?.blob
    if (!blob) return
    const type = kind === "pdf" ? "application/pdf" : row.file.mime_type || blob.type
    const url = URL.createObjectURL(new Blob([blob], { type }))
    let alive = true
    queueMicrotask(() => {
      if (alive) setPreview({ blob, url })
    })
    return () => {
      alive = false
      URL.revokeObjectURL(url)
    }
  }, [kind, row.file.mime_type, shown])

  const label = driveRowLabel(row, t)
  const expiry = driveExpiry(row.expiresAt, locale, now)
  const download = (
    <Button variant="outline" size="sm" onClick={() => handlers.onDownload(row)}>
      <DownloadIcon className="size-3.5" />
      {t("drive.download")}
    </Button>
  )
  const noPreview = (text: string, allowRetry = false) => (
    <div className="flex flex-col items-center gap-3 rounded-2xl bg-background px-6 py-12 text-center">
      {kind === "encrypted" ? (
        <LockIcon className="size-6 text-muted-foreground" />
      ) : (
        <FileIcon className="size-6 text-muted-foreground" />
      )}
      <p className="max-w-sm text-sm text-muted-foreground">{text}</p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {allowRetry && (
          <Button variant="outline" size="sm" onClick={triggerRefresh}>
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            {t("wb.retry")}
          </Button>
        )}
        {kind !== "encrypted" && download}
      </div>
    </div>
  )

  let body: React.ReactNode
  if (kind === "encrypted") body = noPreview(t("drive.previewEncrypted"))
  else if (kind === "tooLarge")
    body = noPreview(t("drive.previewTooLarge", { limit: formatSize(drivePreviewLimit(row)) }))
  else if (kind === null) body = noPreview(t("drive.previewNone"))
  else if (shown?.error) body = noPreview(t("drive.previewFailed", { error: shown.error }), true)
  else if (!shown)
    body = (
      <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
        <LoaderCircleIcon className="size-3.5 animate-spin" />
        {t("common.loading")}
      </div>
    )
  else if (kind === "image" && blobUrl)
    body = <ImageFileViewer blobUrl={blobUrl} name={label} path={row.name} />
  else if (kind === "pdf" && blobUrl)
    body = (
      <PdfFileViewer blobUrl={blobUrl} name={label} />
    )
  else if (kind === "markdown" && !showSource)
    body = (
      <div className="rounded-2xl bg-background px-5 py-4 text-sm">
        <Markdown>{shown.text ?? ""}</Markdown>
      </div>
    )
  else if (kind === "html" && !showSource)
    body = <HtmlFileViewer content={shown.text ?? ""} name={label} />
  else if (languageForPath(row.name) === "text")
    // Plain text (notes, transcripts, logs) wraps; code keeps its lines.
    body = (
      <pre className="rounded-2xl bg-background px-4 py-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
        {shown.text}
      </pre>
    )
  else body = <HighlightedText text={shown.text ?? ""} path={row.name} />

  const meta = [
    formatSize(row.size),
    formatDriveTime(row.modifiedAt, locale, now),
    expiry.expired ? t("drive.expired") : t("drive.expiresIn", { when: expiry.label }),
  ]

  return (
    <div className={cn("flex min-h-0 flex-col gap-3", className)}>
      <div className="flex min-w-0 items-center gap-2">
        <RowIcon row={row} />
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium" title={row.path}>
          {label}
        </h2>
        {(kind === "markdown" || kind === "html") && shown?.text !== undefined && (
          <Button variant="ghost" size="xs" onClick={toggleSource}>
            {showSource ? t("panel.rendered") : t("panel.source")}
          </Button>
        )}
        {kind === "pdf" && blobUrl && <PdfOpenAction blobUrl={blobUrl} blob={shown?.blob} name={label} />}
        {fetchable && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("common.refresh")}
            aria-busy={loading}
            title={t("common.refresh")}
            onClick={triggerRefresh}
          >
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={row.encrypted}
          aria-label={t("drive.copyDownloadLink")}
          title={t("drive.copyDownloadLink")}
          onClick={() => handlers.onShareLink(row)}
        >
          <Link2Icon className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={row.encrypted}
          aria-label={t("drive.downloadName", { name: label })}
          onClick={() => handlers.onDownload(row)}
        >
          <DownloadIcon className="size-3.5" />
        </Button>
        <RowMenu row={row} label={label} handlers={handlers} />
        {trailing}
      </div>
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground tabular-nums">
        {meta.map((part, index) => (
          <span key={index} className={cn(index === 2 && expiry.soon && "text-destructive")} title={index === 2 ? expiry.title : undefined}>
            {index > 0 && <span className="mr-1.5">·</span>}
            {part}
          </span>
        ))}
        {row.encrypted && (
          <span className="flex items-center gap-1">
            <span className="mr-0.5">·</span>
            <LockIcon className="size-3" />
            {t("drive.encrypted")}
          </span>
        )}
      </p>
      {row.nameHidden && <p className="truncate font-mono text-xs text-muted-foreground">{row.name}</p>}
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">{body}</div>
    </div>
  )
}
