"use client"

// Specialized file viewers for FilePreview (P1):
// - ImageFileViewer (raster images + safely rendered SVG via Blob URL, zoom/fit/1:1, checkerboard toggle, dimensions)
// - AudioFileViewer & VideoFileViewer (native HTML5 controls)
// - PdfFileViewer (iframe + open-in-new-tab fallback for mobile Safari/Chrome)
// - CsvTableViewer (semantic responsive sticky-header table per Modern Web Guidance)
// - JsonTreeViewer (collapsible interactive JSON tree with click-to-copy scalars)
// - DeviceMarkdownPreview (Markdown with relative local device image resolution over the tunnel)

import { memo, useCallback, useEffect, useMemo, useState } from "react"
import {
  ChevronDownIcon,
  ChevronRightIcon,
  Code2Icon,
  DownloadIcon,
  ExternalLinkIcon,
  GlobeIcon,
  Grid2x2Icon,
  ImageOffIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  MusicIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { getDesktopBridge, isDesktopApp, openDesktopTempPreview } from "@/lib/platform/desktop"
import { isUsableLocalPath, runOpenLocalPath } from "@/lib/platform/local-file-actions"
import {
  blobUrlToBase64,
  isNativeMobileBridgeActive,
  nativeImageViewer,
  nativeOpenFile,
  nativeOpenLink,
} from "@/lib/mobile-embed/native-ui"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { mimeOfPath, SVG_EXT } from "@/lib/workbench/file-lang"
import {
  bytesOfReadResult,
  parseDelimitedTable,
  resolveRelativeDevicePath,
  RPC_READ_CHUNK_BYTES,
  sharedFilePreviewCache,
} from "@/lib/workbench/file-preview-utils"
import { formatSize } from "@/lib/workbench/time"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const
const TRANSPARENT_IMAGE_EXT = /\.(png|svg|webp|gif|avif|ico)$/i

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, color-mix(in oklab, var(--muted-foreground) 14%, transparent) 25%, transparent 25%), " +
    "linear-gradient(-45deg, color-mix(in oklab, var(--muted-foreground) 14%, transparent) 25%, transparent 25%), " +
    "linear-gradient(45deg, transparent 75%, color-mix(in oklab, var(--muted-foreground) 14%, transparent) 75%), " +
    "linear-gradient(-45deg, transparent 75%, color-mix(in oklab, var(--muted-foreground) 14%, transparent) 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
}

// ── Image / SVG Viewer ────────────────────────────────────────────────────────────────────────────────────────────

export const ImageFileViewer = memo(function ImageFileViewer({
  blobUrl,
  name,
  path,
  className,
}: {
  blobUrl: string
  name: string
  path: string
  className?: string
}) {
  const { t } = useI18n()
  const [zoom, setZoom] = useState<"fit" | number>("fit")
  const [checkerboard, setCheckerboard] = useState(() => TRANSPARENT_IMAGE_EXT.test(path))
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)

  const zoomIn = useCallback(() => {
    setZoom((cur) => {
      const current = cur === "fit" ? 1 : cur
      const next = ZOOM_STEPS.find((s) => s > current + 0.01)
      return next ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!
    })
  }, [])

  const zoomOut = useCallback(() => {
    setZoom((cur) => {
      const current = cur === "fit" ? 1 : cur
      const prev = [...ZOOM_STEPS].reverse().find((s) => s < current - 0.01)
      return prev ?? ZOOM_STEPS[0]!
    })
  }, [])

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3 py-1.5">
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {dims ? `${dims.w} × ${dims.h} px` : "—"}
        </span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("preview.imageZoomOut")}
            title={t("preview.imageZoomOut")}
            onClick={zoomOut}
          >
            <ZoomOutIcon className="size-3.5" />
          </Button>
          <button
            type="button"
            onClick={() => setZoom((cur) => (cur === "fit" ? 1 : "fit"))}
            title={zoom === "fit" ? t("preview.imageActualSize") : t("preview.imageFit")}
            className="inline-flex h-6 min-w-12 cursor-pointer items-center justify-center rounded-md px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums transition-colors hover:bg-secondary hover:text-foreground"
          >
            {zoom === "fit" ? t("preview.imageFit") : `${Math.round(zoom * 100)}%`}
          </button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("preview.imageZoomIn")}
            title={t("preview.imageZoomIn")}
            onClick={zoomIn}
          >
            <ZoomInIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant={zoom === "fit" ? "secondary" : "ghost"}
            size="icon-xs"
            aria-label={t("preview.imageFit")}
            title={t("preview.imageFit")}
            onClick={() => setZoom("fit")}
          >
            <Maximize2Icon className="size-3" />
          </Button>
          <Button
            type="button"
            variant={checkerboard ? "secondary" : "ghost"}
            size="icon-xs"
            aria-label={t("preview.imageCheckerboard")}
            aria-pressed={checkerboard}
            title={t("preview.imageCheckerboard")}
            onClick={() => setCheckerboard((v) => !v)}
          >
            <Grid2x2Icon className="size-3.5" />
          </Button>
        </div>
      </div>

      <div
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey) return
          e.preventDefault()
          if (e.deltaY < 0) zoomIn()
          else zoomOut()
        }}
        className={cn(
          "flex min-h-0 flex-1 overflow-auto overscroll-contain p-4",
          zoom === "fit" ? "items-center justify-center" : "items-start justify-start"
        )}
      >
        <div
          style={checkerboard ? CHECKERBOARD_STYLE : undefined}
          className={cn(
            "inline-flex items-center justify-center rounded-xl transition-colors",
            zoom === "fit" ? "max-h-full max-w-full" : "m-auto",
            checkerboard && "border border-border/50 p-1"
          )}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={blobUrl}
            alt={name}
            onClick={() => {
              if (!isNativeMobileBridgeActive()) return
              void blobUrlToBase64(blobUrl).then((dataBase64) => {
                nativeImageViewer({
                  title: name,
                  path,
                  ...(dataBase64 ? { dataBase64 } : {}),
                })
              })
            }}
            onLoad={(e) => {
              const img = e.currentTarget
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ w: img.naturalWidth, h: img.naturalHeight })
              }
            }}
            style={
              zoom === "fit"
                ? undefined
                : dims
                  ? { width: Math.max(16, Math.round(dims.w * zoom)), height: "auto", maxWidth: "none" }
                  : { transform: `scale(${zoom})`, transformOrigin: "top left" }
            }
            className={cn(
              "rounded-lg select-none",
              zoom === "fit" ? "max-h-[calc(100dvh-14rem)] max-w-full object-contain" : "block"
            )}
          />
        </div>
      </div>
    </div>
  )
})

// ── Audio & Video Viewers ─────────────────────────────────────────────────────────────────────────────────────────

export function AudioFileViewer({
  blobUrl,
  name,
  size,
}: {
  blobUrl: string
  name: string
  size: number
}) {
  return (
    <div className="flex min-h-56 flex-1 flex-col items-center justify-center gap-4 rounded-2xl bg-background p-6 text-center">
      <div className="flex size-14 items-center justify-center rounded-2xl bg-secondary/70 text-foreground">
        <MusicIcon className="size-6 stroke-[1.75]" aria-hidden />
      </div>
      <div className="max-w-full space-y-0.5">
        <p className="truncate text-sm font-medium text-foreground">{name}</p>
        <p className="text-xs text-muted-foreground tabular-nums">{formatSize(size)}</p>
      </div>
      <audio controls preload="metadata" src={blobUrl} className="w-full max-w-md" />
    </div>
  )
}

export function VideoFileViewer({
  blobUrl,
  name,
}: {
  blobUrl: string
  name: string
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-2xl bg-black/95 p-2">
      <video
        controls
        playsInline
        preload="metadata"
        src={blobUrl}
        aria-label={name}
        className="max-h-full max-w-full rounded-xl"
      />
    </div>
  )
}

// ── PDF Viewer ────────────────────────────────────────────────────────────────────────────────────────────────────

export function PdfFileViewer({
  blobUrl,
  blob,
  name,
  localPath,
  isLocalDesktop,
  onDownload,
  downloading,
}: {
  blobUrl: string
  blob?: Blob | null
  name: string
  localPath?: string
  isLocalDesktop?: boolean
  onDownload: () => void
  downloading?: boolean
}) {
  const { t } = useI18n()
  const [openingExternal, setOpeningExternal] = useState(false)

  const desktop = isDesktopApp()
  const canOpenDesktopLocal = Boolean(desktop && isLocalDesktop && isUsableLocalPath(localPath))
  const canOpenDesktopTemp = Boolean(
    desktop && !canOpenDesktopLocal && blob && getDesktopBridge()?.files?.openTempPreview
  )
  const showExternalOpen = !desktop || canOpenDesktopLocal || canOpenDesktopTemp

  const handleOpenExternal = useCallback(async () => {
    if (isNativeMobileBridgeActive()) {
      if (localPath) {
        nativeOpenFile("", localPath)
      } else {
        nativeOpenLink(blobUrl)
      }
      return
    }
    if (canOpenDesktopLocal && localPath) {
      await runOpenLocalPath(localPath, t)
      return
    }
    if (canOpenDesktopTemp && blob) {
      setOpeningExternal(true)
      try {
        const res = await openDesktopTempPreview(name.toLowerCase().endsWith(".pdf") ? name : `${name}.pdf`, blob)
        if (!res.ok) {
          toast.error(t("localFile.openFailed", { error: res.error || "unknown" }))
        }
      } finally {
        setOpeningExternal(false)
      }
      return
    }
    window.open(blobUrl, "_blank", "noopener,noreferrer")
  }, [blob, blobUrl, canOpenDesktopLocal, canOpenDesktopTemp, localPath, name, t])

  return (
    <div
      data-slot="pdf-file-viewer"
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3 py-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">{t("panel.pdf")}</span>
        <div className="flex items-center gap-1.5">
          {showExternalOpen && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={openingExternal}
              onClick={() => void handleOpenExternal()}
            >
              {openingExternal ? (
                <LoaderCircleIcon className="size-3 animate-spin" />
              ) : (
                <ExternalLinkIcon className="size-3" />
              )}
              {desktop ? t("localFile.openDefault") : t("preview.pdfOpenNewTab")}
            </Button>
          )}
          <Button type="button" variant="ghost" size="xs" disabled={downloading} onClick={onDownload}>
            <DownloadIcon className="size-3" />
            {t("attach.download")}
          </Button>
        </div>
      </div>
      <iframe
        src={blobUrl}
        title={name}
        className="min-h-[60vh] w-full flex-1 bg-background"
      />
    </div>
  )
}

// ── Sandboxed HTML Viewer ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Isolated opaque-origin sandbox policy for HTML previews.
 * Strictly omits `allow-same-origin`, `allow-top-navigation`, and `allow-modals` so previewed HTML can never
 * read parent DOM, `window.aaDesktop`, `localStorage`, IndexedDB vaults, or cookies on either Desktop or Web.
 */
export const HTML_PREVIEW_SANDBOX_SCRIPTS =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"
export const HTML_PREVIEW_SANDBOX_STATIC = ""

export const HtmlFileViewer = memo(function HtmlFileViewer({
  content,
  name,
  localPath,
  isLocalDesktop,
  eof = true,
  loadedBytes,
  totalBytes,
  loadingMore,
  onLoadMore,
  className,
}: {
  content: string
  name: string
  localPath?: string
  isLocalDesktop?: boolean
  eof?: boolean
  loadedBytes?: number
  totalBytes?: number
  loadingMore?: boolean
  onLoadMore?: () => void
  className?: string
}) {
  const { t } = useI18n()
  const [allowScripts, setAllowScripts] = useState(true)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [expanded, setExpanded] = useState(false)

  const sandboxAttr = allowScripts ? HTML_PREVIEW_SANDBOX_SCRIPTS : HTML_PREVIEW_SANDBOX_STATIC
  const canOpenLocalBrowser = Boolean(isLocalDesktop && isUsableLocalPath(localPath))
  const frameKey = `${allowScripts ? "js" : "static"}:${reloadNonce}`

  return (
    <div
      data-slot="html-file-viewer"
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          <ShieldCheckIcon className="size-3.5 shrink-0 text-success/80" aria-hidden />
          <span className="truncate font-medium">
            {allowScripts ? t("preview.htmlSandboxed") : t("preview.htmlStatic")}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant={allowScripts ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={allowScripts}
            aria-label={allowScripts ? t("preview.htmlScriptsOn") : t("preview.htmlScriptsOff")}
            title={t("preview.htmlToggleScripts")}
            onClick={() => {
              setAllowScripts((v) => !v)
              setReloadNonce((n) => n + 1)
            }}
          >
            <Code2Icon className="size-3" />
            JS
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("preview.reloadFile")}
            title={t("preview.reloadFile")}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("preview.htmlFullscreen")}
            title={t("preview.htmlFullscreen")}
            onClick={() => setExpanded(true)}
          >
            <Maximize2Icon className="size-3.5" />
          </Button>
          {canOpenLocalBrowser && localPath && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title={t("preview.htmlOpenBrowser")}
              onClick={() => void runOpenLocalPath(localPath, t)}
            >
              <ExternalLinkIcon className="size-3" />
              {t("preview.htmlOpenBrowser")}
            </Button>
          )}
        </div>
      </div>

      <iframe
        key={frameKey}
        srcDoc={content}
        sandbox={sandboxAttr}
        referrerPolicy="no-referrer"
        title={name}
        className="min-h-[60vh] w-full flex-1 bg-white"
      />

      {!eof && onLoadMore && loadedBytes !== undefined && totalBytes !== undefined && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-card/40 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span className="tabular-nums">
            {t("preview.loadedPartial", { loaded: formatSize(loadedBytes), total: formatSize(totalBytes) })}
          </span>
          <Button type="button" variant="outline" size="xs" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore && <LoaderCircleIcon className="size-3 animate-spin" />}
            {loadingMore ? t("preview.loadingMore") : t("preview.loadMore")}
          </Button>
        </div>
      )}

      {expanded && (
        <Dialog open onOpenChange={setExpanded}>
          <DialogContent className="flex h-[86dvh] max-w-[92vw] flex-col gap-3 p-4 sm:max-w-[92vw]">
            <DialogHeader className="shrink-0 pr-8">
              <DialogTitle className="flex items-center gap-2 truncate text-sm font-medium">
                <GlobeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate font-mono">{name}</span>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
                  <ShieldCheckIcon className="size-3 text-success/80" aria-hidden />
                  {allowScripts ? t("preview.htmlSandboxed") : t("preview.htmlStatic")}
                </span>
              </DialogTitle>
            </DialogHeader>
            <iframe
              key={`expanded:${frameKey}`}
              srcDoc={content}
              sandbox={sandboxAttr}
              referrerPolicy="no-referrer"
              title={name}
              className="min-h-0 w-full flex-1 rounded-xl border border-border/60 bg-white"
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
})

// ── CSV / TSV Table Viewer ────────────────────────────────────────────────────────────────────────────────────────

export const CsvTableViewer = memo(function CsvTableViewer({
  text,
  path,
  className,
}: {
  text: string
  path: string
  className?: string
}) {
  const { t } = useI18n()
  const delimiter: "," | "\t" = /\.tsv$/i.test(path) ? "\t" : ","
  const table = useMemo(() => parseDelimitedTable(text, delimiter), [delimiter, text])

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3 py-1.5 text-[11px] text-muted-foreground tabular-nums">
        <span>{t("preview.tableSummary", { rows: table.rows.length, cols: table.totalColumns })}</span>
        {table.truncatedRows && <span>{t("preview.tableTruncated", { rows: table.rows.length })}</span>}
      </div>
      <div
        role="region"
        tabIndex={0}
        aria-label={path}
        className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable] outline-none focus-visible:ring-1 focus-visible:ring-ring/30"
      >
        <table className="w-max min-w-full border-separate border-spacing-0 text-left font-mono text-xs">
          <thead className="sticky top-0 z-20 bg-card">
            <tr>
              <th
                scope="col"
                className="sticky left-0 z-30 border-r border-b border-border/70 bg-card px-2.5 py-2 text-right text-[11px] font-medium text-muted-foreground tabular-nums select-none"
              >
                #
              </th>
              {Array.from({ length: table.totalColumns }, (_, colIdx) => (
                <th
                  key={colIdx}
                  scope="col"
                  className="max-w-72 truncate border-r border-b border-border/70 bg-card px-3 py-2 font-sans text-xs font-medium text-foreground last:border-r-0"
                  title={table.headers[colIdx] ?? ""}
                >
                  {table.headers[colIdx] || `Col ${colIdx + 1}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, rowIdx) => (
              <tr key={rowIdx} className="hover:bg-surface-hover/50">
                <th
                  scope="row"
                  className="sticky left-0 z-10 border-r border-b border-border/40 bg-background/95 px-2.5 py-1.5 text-right text-[11px] font-normal text-muted-foreground/75 tabular-nums select-none"
                >
                  {rowIdx + 1}
                </th>
                {Array.from({ length: table.totalColumns }, (_, colIdx) => {
                  const val = row[colIdx] ?? ""
                  return (
                    <td
                      key={colIdx}
                      title={val.length > 48 ? val : undefined}
                      className="max-w-80 truncate border-r border-b border-border/40 px-3 py-1.5 text-foreground/90 last:border-r-0"
                    >
                      {val}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
})

// ── Interactive JSON Tree Viewer ──────────────────────────────────────────────────────────────────────────────────

function JsonNode({
  label,
  value,
  depth,
  defaultExpandedDepth,
  onCopyScalar,
}: {
  label?: string
  value: unknown
  depth: number
  defaultExpandedDepth: number
  onCopyScalar: (text: string) => void
}) {
  const { t } = useI18n()
  const isArr = Array.isArray(value)
  const isObj = !isArr && value !== null && typeof value === "object"
  const [open, setOpen] = useState(depth < defaultExpandedDepth)

  if (!isArr && !isObj) {
    let rendered: React.ReactNode
    let rawCopy: string
    if (typeof value === "string") {
      rawCopy = value
      rendered = <span className="break-all text-emerald-600 dark:text-emerald-400">&quot;{value}&quot;</span>
    } else if (typeof value === "number") {
      rawCopy = String(value)
      rendered = <span className="text-sky-600 dark:text-sky-400">{rawCopy}</span>
    } else if (typeof value === "boolean") {
      rawCopy = String(value)
      rendered = <span className="text-amber-600 dark:text-amber-400">{rawCopy}</span>
    } else {
      rawCopy = "null"
      rendered = <span className="italic text-muted-foreground">null</span>
    }
    return (
      <div
        className="flex items-baseline gap-1.5 rounded px-1 py-0.5 font-mono text-xs leading-5 hover:bg-surface-hover/50"
        style={{ paddingLeft: depth * 16 + 18 }}
      >
        {label !== undefined && (
          <span className="shrink-0 text-foreground/85">
            {label}
            <span className="text-muted-foreground">:</span>
          </span>
        )}
        <button
          type="button"
          onClick={() => onCopyScalar(rawCopy)}
          title={rawCopy}
          className="min-w-0 cursor-pointer text-left hover:underline"
        >
          {rendered}
        </button>
      </div>
    )
  }

  const entries: Array<[string, unknown]> = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v])
    : Object.entries(value as Record<string, unknown>)

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{ paddingLeft: depth * 16 + 4 }}
        className="flex w-full cursor-pointer items-center gap-1 rounded py-0.5 pr-2 text-left font-mono text-xs leading-5 hover:bg-surface-hover/60"
      >
        {open ? (
          <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
        )}
        {label !== undefined && (
          <span className="text-foreground/90">
            {label}
            <span className="text-muted-foreground">:</span>
          </span>
        )}
        <span className="text-muted-foreground">{isArr ? "[" : "{"}</span>
        {!open && (
          <span className="text-[11px] text-muted-foreground/80">
            {isArr
              ? t("preview.jsonItems", { count: entries.length })
              : t("preview.jsonKeys", { count: entries.length })}
          </span>
        )}
        {!open && <span className="text-muted-foreground">{isArr ? "]" : "}"}</span>}
      </button>
      {open && (
        <div>
          {entries.map(([k, v]) => (
            <JsonNode
              key={k}
              label={isArr ? `[${k}]` : k}
              value={v}
              depth={depth + 1}
              defaultExpandedDepth={defaultExpandedDepth}
              onCopyScalar={onCopyScalar}
            />
          ))}
          <div
            className="font-mono text-xs leading-5 text-muted-foreground"
            style={{ paddingLeft: depth * 16 + 18 }}
          >
            {isArr ? "]" : "}"}
          </div>
        </div>
      )}
    </div>
  )
}

export const JsonTreeViewer = memo(function JsonTreeViewer({
  value,
  className,
}: {
  value: unknown
  className?: string
}) {
  const { t } = useI18n()
  const [depthKey, setDepthKey] = useState<{ nonce: number; depth: number }>({ nonce: 0, depth: 2 })
  const copyScalar = useCallback(
    (raw: string) => {
      void navigator.clipboard
        ?.writeText(raw)
        .then(() => toast.success(t("common.copied")))
        .catch(() => toast.error(t("common.copyFailed")))
    },
    [t]
  )

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background", className)}>
      <div className="flex shrink-0 items-center justify-end gap-1.5 border-b border-border/60 bg-card/40 px-3 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setDepthKey((s) => ({ nonce: s.nonce + 1, depth: 8 }))}
        >
          {t("preview.expandAll")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setDepthKey((s) => ({ nonce: s.nonce + 1, depth: 1 }))}
        >
          {t("preview.collapseAll")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable] p-3">
        <JsonNode
          key={depthKey.nonce}
          value={value}
          depth={0}
          defaultExpandedDepth={depthKey.depth}
          onCopyScalar={copyScalar}
        />
      </div>
    </div>
  )
})

// ── Markdown Preview with Relative Device Image Resolution ────────────────────────────────────────────────────────

function DeviceRelativeImage({
  src,
  alt,
  basePath,
  tunnelManager,
  device,
  className,
}: {
  src?: string
  alt?: string
  basePath: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  className?: string
}) {
  const resolvedPath = useMemo(
    () => (src ? resolveRelativeDevicePath(basePath, src) : null),
    [basePath, src]
  )
  const [loadState, setLoadState] = useState<{ path: string; url?: string; failed?: boolean } | null>(null)

  useEffect(() => {
    if (!resolvedPath || !tunnelManager || !device || device.presence !== "online") return
    let alive = true
    let createdUrl: string | null = null

    const toUrl = (res: { encoding: "utf8" | "base64"; content: string; eof: boolean }) => {
      if (!res.eof) return null
      const mime = mimeOfPath(resolvedPath)
      const blob =
        SVG_EXT.test(resolvedPath) && res.encoding === "utf8"
          ? new Blob([res.content], { type: "image/svg+xml;charset=utf-8" })
          : new Blob([bytesOfReadResult(res as Parameters<typeof bytesOfReadResult>[0]) as BlobPart], { type: mime })
      return URL.createObjectURL(blob)
    }

    const cached = sharedFilePreviewCache.get(device.id, resolvedPath)
    if (cached) {
      const url = toUrl(cached.result)
      if (url) {
        createdUrl = url
        queueMicrotask(() => {
          if (alive) setLoadState({ path: resolvedPath, url })
        })
        return () => {
          alive = false
          if (createdUrl) URL.revokeObjectURL(createdUrl)
        }
      }
    }

    void tunnelManager
      .readFile(device, resolvedPath, { maxBytes: RPC_READ_CHUNK_BYTES })
      .then((res) => {
        if (!alive) return
        sharedFilePreviewCache.set(device.id, resolvedPath, res)
        const url = toUrl(res)
        if (url) {
          createdUrl = url
          setLoadState({ path: resolvedPath, url })
        } else {
          setLoadState({ path: resolvedPath, failed: true })
        }
      })
      .catch(() => {
        if (alive) setLoadState({ path: resolvedPath, failed: true })
      })

    return () => {
      alive = false
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [device, resolvedPath, tunnelManager])

  const blobUrl = loadState?.path === resolvedPath ? (loadState.url ?? null) : null
  const failed = loadState?.path === resolvedPath ? Boolean(loadState.failed) : false

  if (!resolvedPath) {
    if (!src) return null
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={alt ?? ""} className={cn("max-w-full rounded-xl", className)} />
  }

  if (failed) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-muted/60 px-2.5 py-1 text-xs text-muted-foreground">
        <ImageOffIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{alt || src}</span>
      </span>
    )
  }

  if (!blobUrl) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground">
        <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
        <span className="truncate">{alt || src}</span>
      </span>
    )
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={blobUrl} alt={alt ?? ""} className={cn("max-w-full rounded-xl", className)} />
  )
}

export const DeviceMarkdownPreview = memo(function DeviceMarkdownPreview({
  content,
  path,
  tunnelManager,
  device,
}: {
  content: string
  path: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
}) {
  const ImageRenderer = useMemo(() => {
    function BoundDeviceImage({ src, alt, className }: React.ComponentProps<"img">) {
      return (
        <DeviceRelativeImage
          src={typeof src === "string" ? src : undefined}
          alt={alt}
          basePath={path}
          tunnelManager={tunnelManager}
          device={device}
          className={className}
        />
      )
    }
    return BoundDeviceImage
  }, [device, path, tunnelManager])

  return (
    <div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable] rounded-2xl bg-background px-5 py-4 text-sm">
      <Markdown imageComponent={ImageRenderer}>{content}</Markdown>
    </div>
  )
})
