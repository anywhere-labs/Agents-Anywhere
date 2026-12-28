"use client"

// Files on a device (client-experience-proposal §2.3 文件 / §3.3 预览): a directory list and a file preview, read over
// the tunnel (Device/list_dirs, Device/fs_stat, Device/fs_read).
// - Uses `fs_stat` pre-check + byte-budgeted LRU cache to avoid redundant full transfers on tab switches and to skip
//   blind reads on known non-previewable binaries or oversized media.
// - Renders virtualized, syntax-guarded code with line numbers, `#L123` jump, `Cmd/Ctrl+F` search, word wrap and
//   chunked "load more" pagination; Markdown (with relative device images), SVG (rendered/source), raster images
//   (zoom/fit/checkerboard/dimensions), PDF (with new-tab fallback), audio, video, CSV/TSV tables, and JSON trees.
import { KeyedSlot } from "@/lib/kernel"
import type { PageInfo } from "@/components/conversation/panel-feature"
import { isImeComposing } from "@/lib/ui/ime"
import { PanelFileTree, useTreeStatus } from "./panel-file-tree"
import { fileKey, shortPath, type EditSummary } from "@/lib/workbench/panel-files"
import { FileTypeIcon, FileLocation, PreviewModes, type ViewMode } from "./panel-file-header"
import { PanelAction, PanelMore, usePanelFind, type MenuAction } from "./panel-controls"
import { LocalPagePreview } from "./local-page-preview"
import { MonitorIcon, SmartphoneIcon } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudUploadIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  FileCodeIcon,
  FileJsonIcon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderXIcon,
  HardDriveIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  PencilIcon,
  RefreshCwIcon,
  SearchIcon,
  WrapTextIcon,
} from "lucide-react"
import { toast } from "sonner"

import type { ThreadEnv } from "@/components/conversation/env"
import { driveUploadRejection } from "@/components/drive/drive-labels"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useFixedWindowRange } from "@/components/ui/virtual-list"
import { CodeFileViewer, HighlightedText } from "@/components/workbench/code-file-viewer"
import {
  LocalFileOpenButton,
  LocalFolderOpenButton,
  LocalPathDropdownActions,
} from "@/components/workbench/local-file-actions"
import {
  AudioFileViewer,
  CsvTableViewer,
  DeviceMarkdownPreview,
  HtmlFileViewer,
  ImageFileViewer,
  JsonTreeViewer,
  PdfFileViewer,
  PdfOpenAction,
  VideoFileViewer,
} from "@/components/workbench/media-file-viewers"
import { ResizableSplitPane } from "@/components/workbench/resizable-split-pane"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { invalidateDeviceImage, invalidateDeviceImages } from "@/lib/attachments/previews"
import { planDriveUpload } from "@/lib/drive/entries"
import { isActiveTransferStatus, useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import { isMissingPathRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  isDesktopLocalTarget,
  isUsableLocalPath,
  openLocalPathContextMenu,
  runOpenLocalPath,
  runShowLocalInFolder,
  fileManagerRevealLabel,
} from "@/lib/platform/local-file-actions"
import {
  isNativeExternalDocumentPath,
  isNativeMobileBridgeActive,
  nativeDownloadFile,
  nativeOpenFile,
} from "@/lib/mobile-embed/native-ui"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord, ListDirsResult, ReadFileResult } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  runGuardedSubdirExpand,
  SubdirLoadGuard,
} from "@/lib/workbench/file-browser-tree-guard"
import {
  classifyPreviewFile,
  HTML_EXT,
  IMAGE_EXT,
  languageForPath,
  MD_EXT,
  mimeOfPath,
  PDF_EXT,
  SVG_EXT,
  type PreviewFileKind,
} from "@/lib/workbench/file-lang"
import {
  bytesOfReadResult,
  concatBytes,
  decodeContinuationText,
  DOWNLOAD_MAX_BYTES,
  exceedsDirectDownload,
  IMAGE_PDF_PREVIEW_MAX_BYTES,
  MEDIA_PREVIEW_MAX_BYTES,
  RPC_READ_CHUNK_BYTES,
  sharedFilePreviewCache,
  TEXT_PREVIEW_CHUNK_BYTES,
  tryParseJsonPreview,
} from "@/lib/workbench/file-preview-utils"
import { formatSize } from "@/lib/workbench/time"
import {
  devicePathBaseName,
  devicePathDirName,
  isAbsoluteDevicePath,
  isWindowsDriveEntry,
  isWindowsDrivesRoot,
  isWindowsPath,
  isWorktreePath,
  projectCwdOf,
  projectName,
  resolveDevicePath,
  tildePath,
} from "@/lib/workbench/tree"

export { HighlightedText, HTML_EXT, IMAGE_EXT, languageForPath, MD_EXT, PDF_EXT, SVG_EXT }

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
type DirEntry = ListDirsResult["entries"][number]

export type FlatFileTreeRow =
  | { kind: "entry"; key: string; entry: DirEntry; depth: number; open: boolean }
  | { kind: "empty"; key: string; parentPath: string; depth: number }

/**
 * Flattens an expanded directory tree into an ordered list of fixed-height rows so large folders
 * (hundreds or thousands of files) can be window-virtualized in O(viewport) DOM nodes.
 */
export function flattenVisibleFileTree(
  entries: readonly DirEntry[] | undefined,
  expanded: ReadonlySet<string>,
  childrenByPath: Readonly<Record<string, DirEntry[]>>,
  depth = 0,
  out: FlatFileTreeRow[] = []
): FlatFileTreeRow[] {
  if (!entries) return out
  for (const entry of entries) {
    const open = entry.is_dir && expanded.has(entry.path)
    out.push({ kind: "entry", key: entry.path, entry, depth, open })
    if (open) {
      const kids = childrenByPath[entry.path]
      if (kids) {
        if (kids.length === 0) {
          out.push({ kind: "empty", key: `${entry.path}:__empty__`, parentPath: entry.path, depth: depth + 1 })
        } else {
          flattenVisibleFileTree(kids, expanded, childrenByPath, depth + 1, out)
        }
      }
    }
  }
  return out
}

const FILE_TREE_VIRTUAL_THRESHOLD = 40
const FILE_TREE_OVERSCAN = 16

type PreviewPayload =
  | { kind: "ready"; result: ReadFileResult; blobBytes?: Uint8Array }
  | { kind: "binary_meta"; size: number; mtime: string; reason: "binary" | "too_large"; limit?: number }
  | { kind: "directory" }

export { FileTypeIcon } from "./panel-file-header"

function relativeParentLabel(filePath: string, cwd?: string): string | null {
  const dir = devicePathDirName(filePath)
  if (!dir) return null
  if (cwd) {
    const cleanCwd = cwd.replace(/[\\/]+$/, "")
    const normDir = dir.replace(/[\\/]+$/, "")
    if (normDir === cleanCwd) return null
    if (normDir.startsWith(`${cleanCwd}/`) || normDir.startsWith(`${cleanCwd}\\`)) {
      return normDir.slice(cleanCwd.length + 1)
    }
  }
  return tildePath(dir)
}

function isMediaKind(kind: PreviewFileKind): boolean {
  return kind === "image" || kind === "pdf" || kind === "audio" || kind === "video"
}

function mediaLimitForKind(kind: PreviewFileKind): number {
  return kind === "audio" || kind === "video" ? MEDIA_PREVIEW_MAX_BYTES : IMAGE_PDF_PREVIEW_MAX_BYTES
}

type ChunkedBinaryRead =
  | { ok: true; result: ReadFileResult; bytes: Uint8Array }
  | { ok: false; size: number; mtime: string }

async function readChunkedBinary(
  tunnelManager: DeviceTunnelManager,
  device: TunnelDevice,
  path: string,
  maxTotalBytes: number
): Promise<ChunkedBinaryRead> {
  const first = await tunnelManager.readFile(device, path, { maxBytes: RPC_READ_CHUNK_BYTES })
  if (first.size > maxTotalBytes) {
    return { ok: false, size: first.size, mtime: first.mtime }
  }
  const chunks: Uint8Array[] = [bytesOfReadResult(first)]
  let offset = first.offset + first.bytes_read
  let lastEof = first.eof
  while (!lastEof && offset < first.size && offset < maxTotalBytes) {
    const next = await tunnelManager.readFile(device, path, {
      offsetBytes: offset,
      maxBytes: RPC_READ_CHUNK_BYTES,
    })
    if (next.bytes_read === 0) break
    chunks.push(bytesOfReadResult(next))
    offset += next.bytes_read
    lastEof = next.eof
  }
  if (!lastEof) return { ok: false, size: first.size, mtime: first.mtime }
  const bytes = concatBytes(chunks)
  return {
    ok: true,
    result: {
      ...first,
      bytes_read: bytes.byteLength,
      eof: true,
    },
    bytes,
  }
}

export interface FileFallbackActionCardProps {
  path: string
  name: string
  size: number | null
  mtime?: string | null
  reason: "binary" | "too_large" | "truncated"
  previewLimit?: number
  loadedBytes?: number
  driveEnabled: boolean
  driveLimitHint?: string | null
  downloading?: boolean
  savingToDrive?: boolean
  isLocalDesktop?: boolean
  onDownload: () => void
  onSaveToDrive?: () => void
}

/**
 * Fallback preview surface for non-previewable binaries and oversized files.
 * Files larger than `DOWNLOAD_MAX_BYTES` (10 MiB) replace the direct RPC download button
 * with a direct-to-Cloud-Drive transfer CTA (or a clear explanation when Drive is off).
 */
export function FileFallbackActionCard({
  path,
  name,
  size,
  reason,
  mtime,
  previewLimit,
  loadedBytes,
  driveEnabled,
  driveLimitHint,
  downloading = false,
  savingToDrive = false,
  isLocalDesktop = false,
  onDownload,
  onSaveToDrive,
}: FileFallbackActionCardProps) {
  const { t, locale } = useI18n()
  const tooLargeForDirect = exceedsDirectDownload(size)
  const canOpenLocally = isLocalDesktop && isUsableLocalPath(path)

  const description = tooLargeForDirect
    ? t(driveEnabled ? "preview.tooLargeForDirectDownloadDrive" : "preview.tooLargeForDirectDownloadNoDrive", {
        size: formatSize(size!),
        limit: formatSize(DOWNLOAD_MAX_BYTES),
      })
    : reason === "too_large" && previewLimit && size !== null
      ? t("preview.mediaTooLarge", {
          size: formatSize(size),
          limit: formatSize(previewLimit),
        })
      : reason === "truncated" && loadedBytes !== undefined
        ? t("panel.truncated", { size: formatSize(loadedBytes) })
        : t("panel.binary")

  const metadata = [
    name.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toUpperCase(),
    size !== null && formatSize(size),
    mtime &&
      Number.isFinite(Date.parse(mtime)) &&
      new Date(mtime).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }),
  ]
    .filter(Boolean)
    .join(" · ")
  return (
    <div className="flex min-h-0 flex-1 overflow-auto bg-background p-5 text-center">
      <div className="m-auto flex min-w-0 max-w-sm flex-col items-center gap-4">
        <FileTypeIcon path={path} className="size-10 shrink-0 stroke-[1.4] text-muted-foreground" />
        <div className="w-full space-y-1">
          <p className="break-all text-base font-medium">{name}</p>
          {metadata && (
            <p className="truncate text-xs text-muted-foreground" title={metadata}>
              {metadata}
            </p>
          )}
        </div>
        <p className="text-balance text-sm leading-6 text-muted-foreground">{description}</p>
        {canOpenLocally && (
          <Button onClick={() => void runOpenLocalPath(path, t)}>
            <ExternalLinkIcon />
            {t("localFile.openDefault")}
          </Button>
        )}
        {!tooLargeForDirect && (
          <Button variant={canOpenLocally ? "ghost" : "default"} disabled={downloading} onClick={onDownload}>
            {downloading ? <LoaderCircleIcon className="animate-spin" /> : <DownloadIcon />}
            {t("attach.download")}
          </Button>
        )}
        {driveEnabled && onSaveToDrive && (
          <Button
            variant={tooLargeForDirect && !canOpenLocally ? "default" : "ghost"}
            disabled={savingToDrive}
            onClick={onSaveToDrive}
          >
            {savingToDrive ? <LoaderCircleIcon className="animate-spin" /> : <CloudUploadIcon />}
            {t(
              savingToDrive
                ? "preview.savingToDrive"
                : tooLargeForDirect
                  ? "preview.saveToDrive"
                  : "drive.uploadToDrive"
            )}
          </Button>
        )}
        {canOpenLocally && (
          <div className="flex flex-wrap items-center justify-center gap-1">
            <LocalFileOpenButton path={path} variant="ghost" />
            <Button variant="ghost" size="xs" onClick={() => void runShowLocalInFolder(path, t)}>
              <FolderOpenIcon />
              {fileManagerRevealLabel(t)}
            </Button>
          </div>
        )}
        {driveLimitHint && <p className="text-xs text-muted-foreground">{driveLimitHint}</p>}
      </div>
    </div>
  )
}

function defaultViewModeFor(kind: PreviewFileKind): ViewMode {
  if (kind === "markdown" || kind === "svg" || kind === "html") return "rendered"
  if (kind === "csv") return "table"
  if (kind === "json") return "tree"
  return "source"
}

/** One file's preview, stat-validated, cached, and read on demand. */
export function FilePreview({
  onPageInfo, onFolder,
  tunnelManager,
  device,
  path,
  cwd,
  cwdPending = false,
  mtime,
  active = true,
  targetLine,
  lineNonce = 0,
  changeVersion = 0,
  reloadNonce = 0,
  onSaved,
  onOpenPath,
  onOpenInNewTab,
  threadEnv,
  flush = false,
  extraHeaderAction,
  className,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  path: string
  onPageInfo?: (path:string, info:PageInfo) => void
  onFolder?: (path:string) => void
  /** Optional project/session root for compact relative parent breadcrumbs & relative-path resolution. */
  cwd?: string
  /** True while session `cwd` is still hydrating; defers RPC for relative `path` tabs until `cwd` settles. */
  cwdPending?: boolean
  mtime?: string | null
  /** False while hidden in an inactive side-panel tab; re-becoming true checks disk freshness via `fs_stat`. */
  active?: boolean
  /** 1-based line number to jump to & highlight (e.g. from `#L123` link). */
  targetLine?: number
  /** Monotonic counter bumped when jumping to a line on an already-open tab. */
  lineNonce?: number
  /** Incremented by SidePanel when the Agent finishes editing this file so the preview auto-refreshes. */
  changeVersion?: number
  /** Incremented by a parent container (e.g. SidePanel tab context menu or FileBrowser refresh) to force-invalidate cache. */
  reloadNonce?: number
  onSaved?: () => void
  onOpenPath?: (path: string, line?: number) => void
  onOpenInNewTab?: () => void
  threadEnv?: ThreadEnv
  /** Edge-to-edge layout inside SidePanel with zero dead outer gutter. */
  flush?: boolean
  /** Optional trailing icon button (e.g. fullscreen expand on the Device Files tab). */
  extraHeaderAction?: React.ReactNode
  className?: string
}) {
  const { t } = useI18n()
  const workbench = useOptionalWorkbench()
  const isLocalDesktop = isDesktopLocalTarget({
    device,
    tunnelManager,
    isLocalDevice: workbench?.isLocalDevice,
  })
  const driveTransfers = useOptionalDriveTransfers()
  const driveEnabled = Boolean(driveTransfers?.driveEnabled && device && device.presence === "online")
  const effectivePath = useMemo(() => resolveDevicePath(path, cwd), [cwd, path])
  const waitingForCwd = Boolean(cwdPending && effectivePath && !isAbsoluteDevicePath(effectivePath))
  const fileKind = useMemo(() => classifyPreviewFile(effectivePath), [effectivePath])

  const [state, setState] = useState<{
    path: string
    payload?: PreviewPayload
    error?: string
  } | null>(null)
  const viewKey = `${effectivePath}:${targetLine && targetLine >= 1 ? lineNonce : 0}`
  const defaultViewMode: ViewMode =
    targetLine && targetLine >= 1 ? "source" : defaultViewModeFor(fileKind)
  const [viewModeState, setViewModeState] = useState<{ key: string; mode: ViewMode }>(() => ({
    key: viewKey,
    mode: defaultViewMode,
  }))
  const [wrap, setWrap] = useState(Boolean(onFolder))
  const [searchOpen, setSearchOpen] = useState(false)
  const [editState, setEditState] = useState<{ path: string; draft: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadingFile, setLoadingFile] = useState(false)
  const [diskChanged, setDiskChanged] = useState(false)
  const [manualRefresh, setManualRefresh] = useState<{ path: string; nonce: number }>({ path: "", nonce: 0 })
  const [seenExternalReload, setSeenExternalReload] = useState(reloadNonce)
  if (reloadNonce !== seenExternalReload) {
    setSeenExternalReload(reloadNonce)
    setManualRefresh((prev) => ({
      path: effectivePath,
      nonce: prev.path === effectivePath ? prev.nonce + 1 : 1,
    }))
  }
  const activeRefreshNonce = manualRefresh.path === effectivePath ? manualRefresh.nonce : 0

  const editing = editState?.path === effectivePath
  const draft = editing ? editState.draft : ""
  const viewMode = viewModeState.key === viewKey ? viewModeState.mode : defaultViewMode
  const setViewMode = useCallback((mode: ViewMode) => setViewModeState({ key: viewKey, mode }), [viewKey])

  const triggerRefresh = useCallback(() => {
    if (device && effectivePath) {
      sharedFilePreviewCache.delete(device.id, effectivePath)
      invalidateDeviceImage(device.id, effectivePath)
    }
    setEditState(null)
    setDiskChanged(false)
    setManualRefresh((prev) => ({
      path: effectivePath,
      nonce: prev.path === effectivePath ? prev.nonce + 1 : 1,
    }))
  }, [device, effectivePath])

  // Primary load pipeline: fs_stat pre-check -> LRU cache -> chunked binary / text read.
  useEffect(() => {
    if (!tunnelManager || !device || !effectivePath || waitingForCwd) return
    let alive = true
    const forceReload = activeRefreshNonce > 0
    if (forceReload) {
      sharedFilePreviewCache.delete(device.id, effectivePath)
    }
    const cachedEntry = !forceReload ? sharedFilePreviewCache.get(device.id, effectivePath) : undefined

    queueMicrotask(() => {
      if (!alive) return
      setDiskChanged(false)
      setLoadingFile(true)
      if (cachedEntry) {
        setState({ path: effectivePath, payload: { kind: "ready", result: cachedEntry.result } })
      } else {
        setState({ path: effectivePath })
      }
    })

    const loadFile = async () => {
      try {
        // 1. Lightweight stat pre-check (falls back gracefully if an older connector lacks fs_stat)
        let stat: Awaited<ReturnType<DeviceTunnelManager["statFile"]>> | null = null
        try {
          stat = await tunnelManager.statFile(device, effectivePath)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          // If stat says method unsupported, fall through to direct readFile; otherwise report real fs errors.
          if (!/unknown method|not_found.*method|unimplemented/i.test(msg)) {
            const isDir = /is_a_directory|is a directory|EISDIR/i.test(msg)
            const isGone = /not_found|no such file|ENOENT/i.test(msg)
            if (isDir || isGone) {
              sharedFilePreviewCache.delete(device.id, effectivePath)
            }
            if (alive && (!cachedEntry || isDir || isGone)) {
              setState(
                isDir ? { path: effectivePath, payload: { kind: "directory" } } : { path: effectivePath, error: msg }
              )
            }
            return
          }
        }

        if (!alive) return

        if (stat?.is_dir) {
          sharedFilePreviewCache.delete(device.id, effectivePath)
          setState({ path: effectivePath, payload: { kind: "directory" } })
          return
        }

        // Skip blind 1 MiB read for known non-previewable binaries (zip, dmg, docx, sqlite, etc.)
        if (stat && fileKind === "binary") {
          setState({
            path: effectivePath,
            payload: { kind: "binary_meta", size: stat.size, mtime: stat.mtime, reason: "binary" },
          })
          return
        }

        // Skip read when media exceeds preview cap
        if (stat && isMediaKind(fileKind)) {
          const limit = mediaLimitForKind(fileKind)
          if (stat.size > limit) {
            setState({
              path: effectivePath,
              payload: { kind: "binary_meta", size: stat.size, mtime: stat.mtime, reason: "too_large", limit },
            })
            return
          }
        }

        // Freshness cache hit: mtime & size unchanged -> zero fs_read transfer!
        if (stat && !forceReload && cachedEntry && cachedEntry.mtime === stat.mtime && cachedEntry.size === stat.size) {
          return
        }

        try {
          if (isMediaKind(fileKind)) {
            const limit = mediaLimitForKind(fileKind)
            const assembled = await readChunkedBinary(tunnelManager, device, effectivePath, limit)
            if (!alive) return
            if (!assembled.ok) {
              setState({
                path: effectivePath,
                payload: {
                  kind: "binary_meta",
                  size: stat?.size ?? assembled.size,
                  mtime: stat?.mtime ?? assembled.mtime,
                  reason: "too_large",
                  limit,
                },
              })
              return
            }
            // Only cache single-chunk responses directly; multi-chunk assembled bytes stay in component state.
            if (assembled.result.bytes_read <= RPC_READ_CHUNK_BYTES) {
              sharedFilePreviewCache.set(device.id, effectivePath, assembled.result)
            }
            setState({
              path: effectivePath,
              payload: { kind: "ready", result: assembled.result, blobBytes: assembled.bytes },
            })
            return
          }

          const result = await tunnelManager.readFile(device, effectivePath, { maxBytes: TEXT_PREVIEW_CHUNK_BYTES })
          if (!alive) return
          sharedFilePreviewCache.set(device.id, effectivePath, result)
          setState({ path: effectivePath, payload: { kind: "ready", result } })
        } catch (err) {
          if (!alive) return
          const message = err instanceof Error ? err.message : String(err)
          if (/is_a_directory|is a directory|EISDIR/i.test(message)) {
            sharedFilePreviewCache.delete(device.id, effectivePath)
            setState({ path: effectivePath, payload: { kind: "directory" } })
          } else if (!cachedEntry) {
            setState({ path: effectivePath, error: message })
          }
        }
      } finally {
        if (alive) setLoadingFile(false)
      }
    }

    void loadFile()
    return () => {
      alive = false
    }
  }, [activeRefreshNonce, device, effectivePath, fileKind, mtime, tunnelManager, waitingForCwd])

  // Live freshness check when tab becomes active again or when the Agent finishes editing this file.
  const payload = state?.path === effectivePath ? state.payload : undefined
  const result = payload?.kind === "ready" ? payload.result : undefined
  const error = state?.path === effectivePath ? state.error : undefined
  const lastActiveRef = useRef(active)
  const lastChangeVerRef = useRef(changeVersion)

  useEffect(() => {
    const becameActive = active && !lastActiveRef.current
    const agentEdited = changeVersion !== lastChangeVerRef.current
    lastActiveRef.current = active
    lastChangeVerRef.current = changeVersion
    if (!active || (!becameActive && !agentEdited)) return
    if (!tunnelManager || !device || device.presence !== "online" || !result || !effectivePath || waitingForCwd) return

    let alive = true
    void tunnelManager
      .statFile(device, effectivePath)
      .then((stat) => {
        if (!alive) return
        if (stat.mtime !== result.mtime || stat.size !== result.size) {
          if (editing) {
            setDiskChanged(true)
          } else {
            sharedFilePreviewCache.delete(device.id, effectivePath)
            invalidateDeviceImage(device.id, effectivePath)
            setManualRefresh((prev) => ({
              path: effectivePath,
              nonce: prev.path === effectivePath ? prev.nonce + 1 : 1,
            }))
          }
        }
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [active, changeVersion, device, editing, effectivePath, result, tunnelManager, waitingForCwd])

  // Build Blob URL for raster images, PDFs, audio, video, AND UTF-8 SVG files!
  const blobBytes = payload?.kind === "ready" ? payload.blobBytes : undefined
  const previewBlob = useMemo<Blob | null>(() => {
    if (!result || !result.eof) return null
    const needsBlob = isMediaKind(fileKind) || fileKind === "svg"
    if (!needsBlob) return null
    if (fileKind === "svg") {
      return result.encoding === "utf8"
        ? new Blob([result.content], { type: "image/svg+xml;charset=utf-8" })
        : new Blob([bytesOfReadResult(result) as BlobPart], { type: "image/svg+xml" })
    }
    if (blobBytes) return new Blob([blobBytes as BlobPart], { type: mimeOfPath(effectivePath) })
    if (result.encoding === "base64") {
      return new Blob([bytesOfReadResult(result) as BlobPart], { type: mimeOfPath(effectivePath) })
    }
    return null
  }, [blobBytes, effectivePath, fileKind, result])

  const [blobUrlState, setBlobUrlState] = useState<{ blob: Blob; url: string } | null>(null)
  useEffect(() => {
    if (!previewBlob) return
    let alive = true
    const url = URL.createObjectURL(previewBlob)
    queueMicrotask(() => {
      if (alive) setBlobUrlState({ blob: previewBlob, url })
    })
    return () => {
      alive = false
      URL.revokeObjectURL(url)
    }
  }, [previewBlob])
  const blobUrl = blobUrlState?.blob === previewBlob ? blobUrlState.url : null

  // Load next 1 MiB text chunk when file was truncated
  const loadMoreText = useCallback(async () => {
    if (!tunnelManager || !device || !result || result.eof || loadingMore || !effectivePath) return
    setLoadingMore(true)
    try {
      const nextOffset = result.offset + result.bytes_read
      const chunk = await tunnelManager.readFile(device, effectivePath, {
        offsetBytes: nextOffset,
        maxBytes: TEXT_PREVIEW_CHUNK_BYTES,
      })
      const appended = decodeContinuationText(chunk)
      const merged: ReadFileResult = {
        ...result,
        content: result.content + appended,
        bytes_read: result.bytes_read + chunk.bytes_read,
        eof: chunk.eof,
        size: chunk.size,
        mtime: chunk.mtime,
      }
      sharedFilePreviewCache.set(device.id, effectivePath, merged)
      setState({ path: effectivePath, payload: { kind: "ready", result: merged } })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingMore(false)
    }
  }, [device, effectivePath, loadingMore, result, tunnelManager])

  // Chunked download for partial text, media, or non-previewable binaries
  const [downloading, setDownloading] = useState(false)
  const download = useCallback(async () => {
    if (!tunnelManager || !device || !effectivePath) return
    const knownSize =
      payload?.kind === "ready"
        ? payload.result.size
        : payload?.kind === "binary_meta"
          ? payload.size
          : 0
    if (knownSize > DOWNLOAD_MAX_BYTES) {
      toast.error(
        t("panel.tooLargeToDownload", { size: formatSize(knownSize), limit: formatSize(DOWNLOAD_MAX_BYTES) })
      )
      return
    }
    if (isNativeMobileBridgeActive()) {
      nativeDownloadFile(device.id, effectivePath, devicePathBaseName(effectivePath) || undefined)
      return
    }

    const parts: Uint8Array[] = []
    let offset = 0
    let done = false

    if (payload?.kind === "ready") {
      parts.push(payload.blobBytes ?? bytesOfReadResult(payload.result))
      offset = payload.result.offset + payload.result.bytes_read
      done = payload.result.eof
    }

    if (!done) {
      setDownloading(true)
      try {
        while (true) {
          const chunk = await tunnelManager.readFile(device, effectivePath, {
            offsetBytes: offset,
            maxBytes: RPC_READ_CHUNK_BYTES,
          })
          if (offset === 0 && chunk.size > DOWNLOAD_MAX_BYTES) {
            toast.error(
              t("panel.tooLargeToDownload", { size: formatSize(chunk.size), limit: formatSize(DOWNLOAD_MAX_BYTES) })
            )
            return
          }
          if (chunk.bytes_read === 0) break
          parts.push(bytesOfReadResult(chunk))
          offset += chunk.bytes_read
          if (chunk.eof || offset >= chunk.size) break
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
        return
      } finally {
        setDownloading(false)
      }
    }

    const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: mimeOfPath(effectivePath) }))
    const a = document.createElement("a")
    a.href = url
    a.download = devicePathBaseName(effectivePath) || "file"
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }, [device, effectivePath, payload, t, tunnelManager])

  const name = devicePathBaseName(effectivePath) || effectivePath
  const parentLabel = useMemo(() => relativeParentLabel(effectivePath, cwd), [cwd, effectivePath])
  const isTextReady = Boolean(result && result.encoding === "utf8" && !isMediaKind(fileKind))
  const parsedJson = useMemo(
    () => (fileKind === "json" && isTextReady && result?.eof ? tryParseJsonPreview(result.content) : null),
    [fileKind, isTextReady, result]
  )
  const canEdit = Boolean(
    result && result.encoding === "utf8" && result.eof && !isMediaKind(fileKind) && device?.presence === "online"
  )
  const showingCode =
    !editing &&
    isTextReady &&
    (fileKind === "code" ||
      viewMode === "source" ||
      (fileKind === "json" && (viewMode === "formatted" || !parsedJson)))

  const copyVal = useCallback(
    (val: string) => {
      void navigator.clipboard
        ?.writeText(val)
        .then(() => toast.success(t("common.copied")))
        .catch(() => toast.error(t("common.copyFailed")))
    },
    [t]
  )

  const saveEdit = async () => {
    if (!tunnelManager || !device || !effectivePath) return
    setSaving(true)
    try {
      await tunnelManager.writeFile(device, effectivePath, draft, "utf8")
      sharedFilePreviewCache.delete(device.id, effectivePath)
      invalidateDeviceImage(device.id, effectivePath)
      setEditState(null)
      setDiskChanged(false)
      setManualRefresh((prev) => ({
        path: effectivePath,
        nonce: prev.path === effectivePath ? prev.nonce + 1 : 1,
      }))
      onSaved?.()
      toast.success(t("panel.savedFile"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  // Publish read errors to the scoped floating StatusCapsule instead of raw inline red paragraphs.
  const previewErrorItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!active || !error) return []
    return [
      {
        id: `file-preview-error:${effectivePath}`,
        tone: "danger",
        icon: "danger",
        label: t("preview.fileLoadFailed"),
        technicalDetail: error,
        action: {
          label: t("wb.retry"),
          onClick: triggerRefresh,
        },
      },
    ]
  }, [active, effectivePath, error, t, triggerRefresh])
  const hasStatusScope = useStatusCapsuleNotice(`file-preview:${effectivePath}`, previewErrorItems, 55)

  const displaySize =
    payload?.kind === "ready"
      ? payload.result.size
      : payload?.kind === "binary_meta"
        ? payload.size
        : null
  const tooLargeForDirectDownload = exceedsDirectDownload(displaySize)
  const isSavingToDrive = Boolean(
    device &&
      driveTransfers?.tasks.some(
        (task) =>
          task.sourceKind === "device" &&
          task.sourceDeviceId === device.id &&
          task.sourcePath === effectivePath &&
          isActiveTransferStatus(task.status)
      )
  )
  const saveCurrentFileToDrive = useCallback(() => {
    if (!driveTransfers || !device || !effectivePath) return
    driveTransfers.enqueueDeviceFile({
      device,
      path: effectivePath,
      name,
      ...(displaySize !== null ? { size: displaySize } : {}),
    })
  }, [device, displaySize, driveTransfers, effectivePath, name])
  const driveQuota = driveTransfers?.quota ?? null
  const drivePendingBytes = driveTransfers?.pendingBytes ?? 0
  const driveLimitHint = useMemo(() => {
    if (!driveEnabled || isSavingToDrive || displaySize === null || !driveQuota) return null
    const plan = planDriveUpload(displaySize, driveQuota, drivePendingBytes)
    return plan.ok ? null : driveUploadRejection(plan, name, t)
  }, [displaySize, driveEnabled, drivePendingBytes, driveQuota, isSavingToDrive, name, t])


  const [phone, setPhone] = useState(false)
  const [scripts, setScripts] = useState(true)
  const [stage, setStage] = useState<HTMLDivElement | null>(null)
  const expandPreview = useCallback(() => {
    void stage?.requestFullscreen().catch(() => undefined)
  }, [stage])
  const panel = Boolean(onFolder)
  const localPage = fileKind === "html" && panel && isTextReady && Boolean(device && tunnelManager)
  const openSearch = () => {
    if (!showingCode) setViewMode("source")
    setSearchOpen(true)
  }
  usePanelFind(active && panel && isTextReady && !editing && !searchOpen && showingCode, openSearch)
  useEffect(() => {
    if (!active || !panel || !isTextReady || editing) return
    function handleFind(e: KeyboardEvent) {
      if (e.defaultPrevented || isImeComposing(e) || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "f")
        return
      if (e.target instanceof Element && e.target.closest("input, textarea, [contenteditable=true]")) return
      e.preventDefault()
      if (!showingCode) setViewMode("source")
      setSearchOpen(true)
    }
    window.addEventListener("keydown", handleFind)
    return () => window.removeEventListener("keydown", handleFind)
  }, [active, panel, isTextReady, editing, showingCode, setViewMode])

  if (payload?.kind === "directory") {
    return (
      <FileBrowser
        tunnelManager={tunnelManager}
        device={device}
        initialPath={effectivePath}
        active={active}
        onOpenFile={onOpenPath}
        onOpenInNewTab={onOpenInNewTab}
        layout="stack"
        flush={flush}
        className={className}
      />
    )
  }

  const primary = defaultViewModeFor(fileKind)
  const modes = isTextReady && primary !== "source" && (fileKind !== "json" || Boolean(parsedJson))
  const edit = () => setEditState({ path: effectivePath, draft: result?.content ?? "" })
  const prominentDownload = fileKind === "image" || fileKind === "svg" || fileKind === "pdf"
  const menu: MenuAction[] = []
  if (showingCode) menu.push([WrapTextIcon, t("preview.wordWrap"), () => setWrap((v) => !v)])
  if (parsedJson) menu.push([FileJsonIcon, t("preview.viewFormatted"), () => setViewMode("formatted")])
  if (canEdit && modes) menu.push([PencilIcon, t("panel.editFile"), edit])
  if (localPage && !showingCode) {
    if (typeof document !== "undefined" && document.fullscreenEnabled)
      menu.push([Maximize2Icon, t("preview.htmlFullscreen"), expandPreview])
    menu.push([
      FileCodeIcon,
      scripts ? t("preview.htmlScriptsOn") : t("preview.htmlScriptsOff"),
      () => setScripts((v) => !v),
    ])
  }
  if (isTextReady && result) menu.push([CopyIcon, t("preview.copyContent"), () => copyVal(result.content)])
  menu.push([CopyIcon, t("panel.copyPath"), () => copyVal(effectivePath)])
  if (cwd && shortPath(effectivePath, cwd) !== effectivePath)
    menu.push([CopyIcon, t("panel.copyRelative"), () => copyVal(shortPath(effectivePath, cwd))])
  if (onOpenInNewTab) menu.push([ExternalLinkIcon, t("panel.openInTab"), onOpenInNewTab])
  if (payload && device && driveEnabled)
    menu.push([
      CloudUploadIcon,
      isSavingToDrive ? t("preview.savingToDrive") : t("drive.uploadToDrive"),
      saveCurrentFileToDrive,
      isSavingToDrive,
    ])
  if (payload && !tooLargeForDirectDownload && !prominentDownload)
    menu.push([DownloadIcon, t("attach.download"), download, downloading])
  if (tooLargeForDirectDownload && !driveEnabled)
    menu.push([
      DownloadIcon,
      t("preview.tooLargeForDirectDownloadNoDrive", {
        size: formatSize(displaySize!),
        limit: formatSize(DOWNLOAD_MAX_BYTES),
      }),
      download,
      true,
    ])
  if (panel) menu.push([RefreshCwIcon, t("common.refresh"), triggerRefresh, loadingFile])

  const body = editing ? (
    <textarea
      aria-label={name}
      value={draft}
      disabled={saving}
      onChange={(e) => setEditState({ path: effectivePath, draft: e.target.value })}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault()
          if (!saving) void saveEdit()
        }
      }}
      spellCheck={false}
      className={cn(
        "h-full min-h-64 w-full flex-1 resize-none bg-background font-mono text-xs leading-relaxed text-foreground outline-none",
        flush
          ? "rounded-none border-0 px-3.5 py-3"
          : "rounded-2xl border border-border p-4 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
      )}
    />
  ) : error && !payload ? (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl bg-background p-8 text-center">
      <FileTypeIcon path={effectivePath} className="size-7 stroke-[1.5] text-muted-foreground" />
      <p className="text-xs font-medium text-foreground">{t("preview.fileLoadFailed")}</p>
      {!hasStatusScope && <p className="max-w-sm break-words text-xs text-muted-foreground">{error}</p>}
      <Button type="button" variant="outline" size="sm" onClick={triggerRefresh}>
        <RefreshCwIcon className={cn("size-3.5", loadingFile && "animate-spin")} />
        {t("wb.retry")}
      </Button>
    </div>
  ) : !payload ? (
    <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
      <LoaderCircleIcon className="size-3.5 animate-spin" />
      {t("common.loading")}
    </div>
  ) : payload.kind === "binary_meta" ? (
    <FileFallbackActionCard
      path={effectivePath}
      name={name}
      size={payload.size}
      reason={payload.reason}
      mtime={payload.mtime}
      previewLimit={payload.limit}
      driveEnabled={driveEnabled}
      driveLimitHint={driveLimitHint}
      downloading={downloading}
      savingToDrive={isSavingToDrive}
      isLocalDesktop={isLocalDesktop}
      onDownload={() => void download()}
      onSaveToDrive={driveEnabled ? saveCurrentFileToDrive : undefined}
    />
  ) : (fileKind === "image" || (fileKind === "svg" && viewMode === "rendered")) && blobUrl ? (
    <ImageFileViewer panel={panel} blobUrl={blobUrl} name={name} path={effectivePath} />
  ) : fileKind === "audio" && blobUrl ? (
    <AudioFileViewer blobUrl={blobUrl} name={name} size={payload.result.size} />
  ) : fileKind === "video" && blobUrl ? (
    <VideoFileViewer blobUrl={blobUrl} name={name} size={payload.result.size} />
  ) : fileKind === "pdf" && blobUrl ? (
    <PdfFileViewer blobUrl={blobUrl} name={name} />
  ) : payload.result.encoding === "base64" ? (
    <FileFallbackActionCard
      path={effectivePath}
      name={name}
      size={payload.result.size}
      mtime={payload.result.mtime}
      reason={isMediaKind(fileKind) ? "truncated" : "binary"}
      loadedBytes={payload.result.bytes_read}
      driveEnabled={driveEnabled}
      driveLimitHint={driveLimitHint}
      downloading={downloading}
      savingToDrive={isSavingToDrive}
      isLocalDesktop={isLocalDesktop}
      onDownload={() => void download()}
      onSaveToDrive={driveEnabled ? saveCurrentFileToDrive : undefined}
    />
  ) : fileKind === "markdown" && viewMode === "rendered" ? (
    <DeviceMarkdownPreview
      content={payload.result.content}
      path={effectivePath}
      cwd={cwd}
      tunnelManager={tunnelManager}
      device={device}
      refreshNonce={activeRefreshNonce}
      onOpenPath={onOpenPath}
      threadEnv={threadEnv}
    />
  ) : fileKind === "html" && viewMode === "rendered" ? (
    localPage ? null : (
      <HtmlFileViewer
        content={payload.result.content}
        name={name}
        localPath={effectivePath}
        isLocalDesktop={isLocalDesktop}
        externalReloadNonce={activeRefreshNonce}
        eof={payload.result.eof}
        loadedBytes={payload.result.bytes_read}
        totalBytes={payload.result.size}
        loadingMore={loadingMore}
        onLoadMore={() => void loadMoreText()}
      />
    )
  ) : fileKind === "csv" && viewMode === "table" ? (
    <CsvTableViewer text={payload.result.content} path={effectivePath} />
  ) : fileKind === "json" && viewMode === "tree" && parsedJson ? (
    <JsonTreeViewer
      className={
        panel
          ? "rounded-none [&>div:first-child]:border-0 [&>div:first-child]:bg-transparent [&>div:first-child]:px-5 [&>div:first-child]:py-2 [&>div:first-child]:justify-start [&>div:last-child]:px-5"
          : undefined
      }
      value={parsedJson.value}
    />
  ) : fileKind === "json" && viewMode === "formatted" && parsedJson ? (
    <CodeFileViewer
      text={parsedJson.formatted}
      path={effectivePath}
      languageOverride="json"
      wrap={wrap}
      searchOpen={searchOpen}
      onSearchOpenChange={setSearchOpen}
      eof={payload.result.eof}
      loadedBytes={payload.result.bytes_read}
      totalBytes={payload.result.size}
      loadingMore={loadingMore}
      onLoadMore={() => void loadMoreText()}
    />
  ) : (
    <CodeFileViewer
      text={payload.result.content}
      path={effectivePath}
      targetLine={targetLine}
      lineNonce={lineNonce}
      wrap={wrap}
      searchOpen={searchOpen}
      onSearchOpenChange={setSearchOpen}
      eof={payload.result.eof}
      loadedBytes={payload.result.bytes_read}
      totalBytes={payload.result.size}
      loadingMore={loadingMore}
      onLoadMore={() => void loadMoreText()}
    />
  )
  const viewer = (
    <>
      {localPage && device && tunnelManager && result && (
        <LocalPagePreview
          key={effectivePath + ":" + activeRefreshNonce}
          file={result}
          path={effectivePath}
          device={device}
          manager={tunnelManager}
          phone={phone}
          scripts={scripts}
          active={active}
          visible={!editing && viewMode === "rendered"}
          stage={setStage}
          onPageInfo={onPageInfo}
          more={loadMoreText}
          loading={loadingMore}
        />
      )}
      {body}
    </>
  )

  return (
    <div className={cn("flex min-h-0 flex-col", flush ? "gap-0" : "gap-2.5", className)}>
      <div
        className={cn(
          "flex min-w-0 items-center shrink-0 gap-1",
          flush && "border-b border-border/55 min-h-12 pl-5 pr-3 pb-1.5 text-sm text-muted-foreground"
        )}
      >
        {onFolder ? (
          <FileLocation path={effectivePath} cwd={cwd} page={fileKind === "html"} open={onFolder} />
        ) : (
          <>
            <FileTypeIcon path={effectivePath} className="size-4 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex min-w-0 items-baseline gap-1.5">
                <span className="truncate font-mono text-xs font-medium text-foreground" title={effectivePath}>
                  {name}
                </span>
                {displaySize !== null && (
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {formatSize(displaySize)}
                  </span>
                )}
              </div>
              {parentLabel && (
                <span
                  className="truncate font-mono text-xs leading-tight text-muted-foreground/75"
                  title={effectivePath}
                >
                  {parentLabel}
                </span>
              )}
            </div>
          </>
        )}
        {editing ? (
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="xs" disabled={saving} onClick={() => setEditState(null)}>
              {t("common.cancel")}
            </Button>
            <Button size="xs" disabled={saving} onClick={() => void saveEdit()}>
              {saving ? (
                <LoaderCircleIcon className="size-3.5 animate-spin" />
              ) : (
                <CheckIcon className="size-3.5" />
              )}
              {t("common.save")}
            </Button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-0.5">
            {modes && (
              <PreviewModes
                mode={viewMode}
                primary={primary}
                set={(m) => {
                  setViewMode(m)
                  setSearchOpen(false)
                }}
              />
            )}
            {showingCode && (
              <PanelAction
                title={t("preview.findInFile")}
                icon={SearchIcon}
                on={searchOpen}
                onClick={() => setSearchOpen((v) => !v)}
              />
            )}
            {canEdit && !modes && <PanelAction title={t("panel.editFile")} icon={PencilIcon} onClick={edit} />}
            {localPage && !showingCode && (
              <div className="pointer-coarse:hidden">
                <PanelAction
                  icon={phone ? MonitorIcon : SmartphoneIcon}
                  title={phone ? t("panel.fitPanel") : t("panel.phoneWidth")}
                  on={phone}
                  onClick={() => setPhone((v) => !v)}
                />
              </div>
            )}
            {fileKind === "pdf" && blobUrl && (
              <PdfOpenAction
                blobUrl={blobUrl}
                blob={previewBlob}
                name={name}
                localPath={effectivePath}
                isLocalDesktop={isLocalDesktop}
              />
            )}
            {!panel && (
              <PanelAction
                icon={RefreshCwIcon}
                title={t("common.refresh")}
                disabled={loadingFile}
                onClick={triggerRefresh}
              />
            )}
            {prominentDownload && payload && !tooLargeForDirectDownload && (
              <PanelAction
                icon={DownloadIcon}
                title={t("attach.download")}
                disabled={downloading}
                onClick={download}
              />
            )}
            <PanelMore items={menu}>
              {isLocalDesktop && <LocalFileOpenButton path={effectivePath} variant="ghost" />}
            </PanelMore>
            {extraHeaderAction}
          </div>
        )}
      </div>

      {/* Non-destructive disk change notification while editing */}
      {diskChanged && (
        <div
          className={cn(
            "flex shrink-0 items-center justify-between gap-2 rounded-xl border border-border/70 bg-card px-3 py-1.5 text-xs",
            flush && "mx-2 mt-1.5"
          )}
        >
          <span className="text-muted-foreground">{t("preview.diskChanged")}</span>
          <Button type="button" variant="outline" size="xs" onClick={triggerRefresh}>
            <RefreshCwIcon className="size-3" />
            {t("preview.reloadFile")}
          </Button>
        </div>
      )}

      {/* Main preview surface */}
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", flush && "[&>*]:rounded-none")}>
        {result && !editing ? (
          <KeyedSlot
            name="file.viewer"
            entryKey={fileKind}
            props={{
              path: effectivePath,
              active,
              kind: fileKind,
              mode: viewMode,
              eof: result.eof,
              content: isTextReady ? result.content : undefined,
              blobUrl: blobUrl ?? undefined,
            }}
            fallback={viewer}
            errorFallback={viewer}
          />
        ) : (
          viewer
        )}
      </div>
    </div>
  )
}

/** A file tree rooted anywhere on the device, with up / refresh, and a preview of the picked file. */
export function FileBrowser({
  editSummaries, selectedPath, folderRequest,
  tunnelManager,
  device,
  initialPath,
  active = true,
  reloadNonce = 0,
  openFile,
  onOpenFile,
  onOpenInNewTab,
  onMissingInitialPath,
  layout = "split",
  flush = false,
  fullscreen = false,
  onToggleFullscreen,
  className,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  initialPath?: string
  editSummaries?: readonly EditSummary[]
  selectedPath?: string
  folderRequest?: {path:string}
  /** False while hidden in an inactive side-panel tab so its error capsule stays scoped to the active tab. */
  active?: boolean
  /** Incremented by SidePanel tab context menu to reload directory listings and invalidate preview caches. */
  reloadNonce?: number
  /** Open this file (a path the conversation pointed at); `nonce` reopens it after the user went back. */
  openFile?: { path: string; nonce: number } | null
  /**
   * When provided (e.g. conversation SidePanel), clicking a file invokes this callback to open the file in a new
   * panel tab instead of replacing the file browser tree in-place.
   */
  onOpenFile?: (path: string) => void
  /**
   * When provided (e.g. Device page split view), adds an "Open in new tab" action on files and preview headers.
   */
  onOpenInNewTab?: (path: string, dirPath?: string) => void
  /** Fired when `initialPath` itself no longer exists on the device (e.g. a deleted git worktree). */
  onMissingInitialPath?: (path: string) => void
  layout?: "split" | "stack"
  /** Edge-to-edge layout inside SidePanel with zero dead outer gutter. */
  flush?: boolean
  /** Fullscreen fills the entire workbench inset below the top bar; exit lives in the top-right GlassPillGroup. */
  fullscreen?: boolean
  onToggleFullscreen?: () => void
  className?: string
}) {
  const { t } = useI18n()
  const workbench = useOptionalWorkbench()
  const isLocalDesktop = isDesktopLocalTarget({
    device,
    tunnelManager,
    isLocalDevice: workbench?.isLocalDevice,
  })
  const driveTransfers = useOptionalDriveTransfers()
  const driveEnabled = Boolean(driveTransfers?.driveEnabled && device && device.presence === "online")
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null)
  const [listing, setListing] = useState<ListDirsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [missingPath, setMissingPath] = useState<string | null>(null)
  const [file, setFile] = useState<string | null>(null)
  const [previewReloadNonce, setPreviewReloadNonce] = useState(0)
  const [showHidden, setShowHidden] = useState(false)
  const showHiddenRef = useRef(false)
  const [seenOpen, setSeenOpen] = useState<string | null>(null)
  const openKey = openFile ? `${openFile.nonce}:${openFile.path}` : null
  if (openFile && openKey !== seenOpen) {
    setSeenOpen(openKey)
    setFile(openFile.path)
  }

  // The tree under the root: a folder's entries are read the first time it is opened, and kept while it stays open.
  const [children, setChildren] = useState<Record<string, DirEntry[]>>({})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const expandedRef = useRef(expanded)
  const rootRef = useRef<string | null>(null)
  const loadSeqRef = useRef(0)
  const subdirGuardRef = useRef<SubdirLoadGuard>(
    new SubdirLoadGuard({
      showHidden: false,
      deviceId: device?.id ?? null,
      rootPath: null,
    })
  )
  const setOpenDirs = (next: ReadonlySet<string>) => {
    expandedRef.current = next
    setExpanded(next)
  }

  // Invalidate active subdirectory requests whenever device changes.
  useEffect(() => {
    if (subdirGuardRef.current.syncContext({ deviceId: device?.id ?? null })) {
      setPending(new Set())
    }
  }, [device?.id])

  const readDir = useCallback(
    async (dir: string | undefined, hidden: boolean) => {
      const res = await tunnelManager!.listDirs(device!, dir || undefined, hidden)
      const dot = (n: string) => Number(n.startsWith("."))
      res.entries.sort(
        (a, b) => Number(b.is_dir) - Number(a.is_dir) || dot(a.name) - dot(b.name) || a.name.localeCompare(b.name)
      )
      return res
    },
    [device, tunnelManager]
  )

  /** Read the root (a new root starts collapsed; the same root re-reads every open folder too). */
  const load = useCallback(
    async (dir?: string, hidden?: boolean) => {
      if (!tunnelManager || !device || device.presence !== "online") return
      const seq = ++loadSeqRef.current
      const effectiveHidden = hidden ?? showHiddenRef.current
      subdirGuardRef.current.syncContext({
        showHidden: effectiveHidden,
        deviceId: device.id,
      })
      subdirGuardRef.current.invalidateAll()
      setPending(new Set())
      setLoading(true)
      setError(null)
      setMissingPath(null)
      try {
        const res = await readDir(dir, effectiveHidden)
        if (seq !== loadSeqRef.current) return
        if (res.path !== rootRef.current) {
          rootRef.current = res.path
          subdirGuardRef.current.syncContext({
            showHidden: effectiveHidden,
            deviceId: device.id,
            rootPath: res.path,
          })
          setPending(new Set())
          expandedRef.current = new Set()
          setExpanded(expandedRef.current)
          setChildren({})
        } else {
          const open = [...expandedRef.current]
          const read = await Promise.all(
            open.map((path) =>
              readDir(path, effectiveHidden).then(
                (r) => [path, r.entries] as const,
                () => [path, null] as const
              )
            )
          )
          if (seq !== loadSeqRef.current) return
          // A folder that can no longer be read (deleted, renamed) closes.
          const next: Record<string, DirEntry[]> = {}
          const still = new Set<string>()
          for (const [path, entries] of read) {
            if (!entries) continue
            next[path] = entries
            still.add(path)
          }
          expandedRef.current = still
          setExpanded(still)
          setChildren(next)
        }
        setListing(res)
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        if (dir && isMissingPathRpcError(err)) {
          setListing(null)
          setMissingPath(dir)
          if (dir === initialPath) onMissingInitialPath?.(dir)
        } else {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (seq === loadSeqRef.current) setLoading(false)
      }
    },
    [device, initialPath, onMissingInitialPath, readDir, tunnelManager]
  )

  const toggleDir = async (path: string) => {
    if (expandedRef.current.has(path)) {
      subdirGuardRef.current.invalidatePath(path)
      setPending((cur) => {
        if (!cur.has(path)) return cur
        const next = new Set(cur)
        next.delete(path)
        return next
      })
      const next = new Set(expandedRef.current)
      next.delete(path)
      setOpenDirs(next)
      return
    }
    if (!tunnelManager || !device) return
    subdirGuardRef.current.syncContext({
      showHidden: showHiddenRef.current,
      deviceId: device.id,
      rootPath: rootRef.current,
    })
    setOpenDirs(new Set(expandedRef.current).add(path))
    await runGuardedSubdirExpand({
      guard: subdirGuardRef.current,
      path,
      readDir: (dirPath, hidden) => readDir(dirPath, hidden),
      onStartLoading: (dirPath) => {
        setPending((cur) => new Set(cur).add(dirPath))
      },
      onCommitEntries: (dirPath, entries) => {
        setChildren((cur) => ({ ...cur, [dirPath]: entries }))
      },
      onError: (dirPath, err) => {
        const next = new Set(expandedRef.current)
        next.delete(dirPath)
        setOpenDirs(next)
        setError(err instanceof Error ? err.message : String(err))
      },
      onClearLoading: (dirPath) => {
        setPending((cur) => {
          if (!cur.has(dirPath)) return cur
          const next = new Set(cur)
          next.delete(dirPath)
          return next
        })
      },
    })
  }

  const refreshBrowser = useCallback(() => {
    const targetDir = listing?.path ?? missingPath ?? initialPath
    if (device) {
      if (targetDir) {
        sharedFilePreviewCache.deletePrefix(device.id, targetDir)
        invalidateDeviceImages(device.id, targetDir)
      } else {
        sharedFilePreviewCache.deleteDevice(device.id)
        invalidateDeviceImages(device.id)
      }
      if (file) {
        sharedFilePreviewCache.delete(device.id, file)
        invalidateDeviceImage(device.id, file)
      }
    }
    setPreviewReloadNonce((n) => n + 1)
    void load(targetDir)
  }, [device, file, initialPath, listing?.path, load, missingPath])

  const lastExternalReloadRef = useRef(reloadNonce)
  useEffect(() => {
    if (reloadNonce === lastExternalReloadRef.current) return
    lastExternalReloadRef.current = reloadNonce
    queueMicrotask(() => refreshBrowser())
  }, [refreshBrowser, reloadNonce])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load(folderRequest?.path ?? initialPath)
    })
    return () => {
      alive = false
    }
  }, [initialPath, load, folderRequest])

  const downloadEntry = useCallback(
    async (entry: DirEntry) => {
      if (!tunnelManager || !device || entry.is_dir) return
      if (entry.size > DOWNLOAD_MAX_BYTES) {
        toast.error(
          t("panel.tooLargeToDownload", { size: formatSize(entry.size), limit: formatSize(DOWNLOAD_MAX_BYTES) })
        )
        return
      }
      if (isNativeMobileBridgeActive()) {
        nativeDownloadFile(device.id, entry.path, entry.name || undefined)
        return
      }
      setDownloadingPath(entry.path)
      try {
        const parts: Uint8Array[] = []
        let offset = 0
        while (true) {
          const chunk = await tunnelManager.readFile(device, entry.path, {
            offsetBytes: offset,
            maxBytes: RPC_READ_CHUNK_BYTES,
          })
          if (offset === 0 && chunk.size > DOWNLOAD_MAX_BYTES) {
            toast.error(
              t("panel.tooLargeToDownload", { size: formatSize(chunk.size), limit: formatSize(DOWNLOAD_MAX_BYTES) })
            )
            return
          }
          parts.push(bytesOfReadResult(chunk))
          offset += chunk.bytes_read
          if (chunk.eof || chunk.bytes_read === 0 || offset >= chunk.size) break
        }
        const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: mimeOfPath(entry.path) }))
        const a = document.createElement("a")
        a.href = url
        a.download = entry.name || "file"
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 5000)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setDownloadingPath((cur) => (cur === entry.path ? null : cur))
      }
    },
    [device, t, tunnelManager]
  )

  const openEntryFile = useCallback(
    (entryPath: string) => {
      if (isNativeMobileBridgeActive() && device && isNativeExternalDocumentPath(entryPath)) {
        nativeOpenFile(device.id, entryPath)
        return
      }
      if (onOpenFile) {
        onOpenFile(entryPath)
      } else {
        setFile(entryPath)
      }
    },
    [device, onOpenFile, setFile]
  )

  const fileBrowserErrorItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!active || !device || device.presence !== "online" || !error) return []
    return [
      {
        id: "file-browser-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.filesLoadFailed"),
        technicalDetail: error,
        action: {
          label: t("wb.retry"),
          loading,
          onClick: () => void load(listing?.path ?? missingPath ?? initialPath),
        },
      },
    ]
  }, [active, device, error, initialPath, listing?.path, load, loading, missingPath, t])

  const hasStatusScope = useStatusCapsuleNotice("file-browser", fileBrowserErrorItems, 60)

  const savingPaths = useMemo(() => {
    const out = new Set<string>()
    if (!device || !driveTransfers) return out
    for (const task of driveTransfers.tasks) {
      if (
        task.sourceKind === "device" &&
        task.sourceDeviceId === device.id &&
        task.sourcePath &&
        isActiveTransferStatus(task.status)
      ) {
        out.add(task.sourcePath)
      }
    }
    return out
  }, [device, driveTransfers])

  const treeScrollRef = useRef<HTMLDivElement>(null)
  const flatRows = useMemo(
    () => flattenVisibleFileTree(listing?.entries, expanded, children),
    [children, expanded, listing?.entries]
  )
  const handset = typeof window !== "undefined" && window.innerWidth < 768
  const treeRowHeight = editSummaries ? (handset ? 44 : 34) : (handset ? 38 : 30)
  const git = useTreeStatus(tunnelManager, device, initialPath ?? listing?.path, Boolean(editSummaries && active), listing)
  const selected = selectedPath ? fileKey(selectedPath, initialPath) : undefined
  const treeWindow = useFixedWindowRange({
    containerRef: treeScrollRef,
    count: flatRows.length,
    rowHeight: treeRowHeight,
    threshold: FILE_TREE_VIRTUAL_THRESHOLD,
    overscan: FILE_TREE_OVERSCAN,
  })
  const visibleFlatRows = useMemo(
    () =>
      treeWindow.virtualized
        ? flatRows.slice(treeWindow.startIndex, treeWindow.endIndex)
        : flatRows,
    [flatRows, treeWindow.endIndex, treeWindow.startIndex, treeWindow.virtualized]
  )

  if (!device || device.presence !== "online") {
    return <p className={cn("p-4 text-sm text-muted-foreground", className)}>{t("panel.offline")}</p>
  }

  const copyText = (val: string) =>
    void navigator.clipboard
      ?.writeText(val)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))

  const uploadEntryToDrive = (entry: DirEntry) => {
    if (!driveTransfers || entry.is_dir) return
    driveTransfers.enqueueDeviceFile({
      device,
      path: entry.path,
      name: entry.name,
      size: entry.size,
    })
  }

  const renderFlatRow = (row: FlatFileTreeRow): React.ReactNode => {
    if (row.kind === "empty") {
      return (
        <li
          key={row.key}
          className="h-7 truncate text-xs leading-7 text-muted-foreground"
          style={{ paddingLeft: 6 + row.depth * 14 + 20 }}
        >
          {t("panel.emptyDir")}
        </li>
      )
    }
    const { entry, depth, open } = row
    const active = onOpenFile ? selected === fileKey(entry.path) : file === entry.path
    const status = git?.get(fileKey(entry.path))
    const isDownloading = downloadingPath === entry.path
    const isSavingRow = !entry.is_dir && savingPaths.has(entry.path)
    const rowTooLargeForDirect = !entry.is_dir && exceedsDirectDownload(entry.size)
    const canOpenNewTab = !entry.is_dir && Boolean(onOpenFile || onOpenInNewTab)
    const handleOpenNewTab = () => {
      if (onOpenFile) onOpenFile(entry.path)
      else onOpenInNewTab?.(entry.path, listing?.path ?? initialPath)
    }

    return (
      <li key={row.key}>
        <div
          data-active={active || undefined}
          className={cn(
            "group/row flex min-w-0 items-center rounded-lg transition-colors hover:bg-surface-hover",
            editSummaries && "relative rounded-xl hover:bg-card",
            active && (editSummaries ? "bg-card font-medium" : "bg-surface-raised")
          )}
          onContextMenu={(e) => {
            openLocalPathContextMenu(e, {
              path: entry.path,
              kind: entry.is_dir ? "folder" : "file",
              isLocal: isLocalDesktop,
              t,
              buildEntries: (localEntries) => [
                entry.is_dir
                  ? {
                      id: "toggle-dir",
                      label: open ? t("wb.collapse") : t("wb.expand"),
                      icon: open ? "chevron-down" : "chevron-right",
                      onSelect: () => void toggleDir(entry.path),
                    }
                  : onOpenFile
                    ? {
                        id: "open-in-tab",
                        label: t("panel.openInTab"),
                        icon: "external-link",
                        onSelect: () => onOpenFile(entry.path),
                      }
                    : {
                        id: "open-file",
                        label: t("contextMenu.openFile"),
                        icon: "file",
                        onSelect: () => setFile(entry.path),
                      },
                !entry.is_dir && !onOpenFile && onOpenInNewTab
                  ? {
                      id: "open-in-tab",
                      label: t("panel.openInTab"),
                      icon: "external-link",
                      onSelect: () => onOpenInNewTab(entry.path, listing?.path ?? initialPath),
                    }
                  : null,
                entry.is_dir
                  ? {
                      id: "open-folder",
                      label: t("panel.openFolder"),
                      icon: "folder-open",
                      onSelect: () => void load(entry.path),
                    }
                  : rowTooLargeForDirect
                    ? driveEnabled
                      ? {
                          id: "save-to-drive",
                          label: isSavingRow ? t("preview.savingToDrive") : t("preview.saveToDrive"),
                          icon: "arrow-up",
                          disabled: isSavingRow,
                          onSelect: () => uploadEntryToDrive(entry),
                        }
                      : {
                          id: "download-file",
                          label: t("preview.saveToDriveHint", { limit: formatSize(DOWNLOAD_MAX_BYTES) }),
                          icon: "download",
                          disabled: true,
                        }
                    : {
                        id: "download-file",
                        label: t("attach.download"),
                        icon: "download",
                        disabled: isDownloading,
                        onSelect: () => void downloadEntry(entry),
                      },
                !entry.is_dir && !rowTooLargeForDirect && driveEnabled
                  ? {
                      id: "upload-to-drive",
                      label: isSavingRow ? t("preview.savingToDrive") : t("drive.uploadToDrive"),
                      icon: "arrow-up",
                      disabled: isSavingRow,
                      onSelect: () => uploadEntryToDrive(entry),
                    }
                  : null,
                ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
                { type: "separator" },
                {
                  id: "copy-path",
                  label: t("panel.copyPath"),
                  icon: "copy",
                  onSelect: () => copyText(entry.path),
                },
                {
                  id: "copy-name",
                  label: t("panel.copyName"),
                  icon: "copy",
                  onSelect: () => copyText(entry.name),
                },
              ],
            })
          }}
        >
          {editSummaries && Array.from({length:depth},(_,i) => (
            <span key={i} aria-hidden style={{left:14+22*i}} className="absolute inset-y-0 border-l border-border/75 pointer-events-none" />
          ))}
          <button
            type="button"
            aria-expanded={entry.is_dir ? open : undefined}
            className="flex h-9 min-w-0 flex-1 items-center gap-1.5 pr-1 text-left text-sm md:h-7"
            style={editSummaries ? {paddingLeft: 7 + depth * 22, height:treeRowHeight - 2, gap:8} : {paddingLeft:6+depth*14}}
            onClick={() => (entry.is_dir ? void toggleDir(entry.path) : openEntryFile(entry.path))}
          >
            {entry.is_dir ? (
              pending.has(entry.path) ? (
                <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
              ) : (
                <ChevronRightIcon
                  className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
                />
              )
            ) : (
              <span className="size-3.5 shrink-0" />
            )}
            {isWindowsDriveEntry(entry) ? (
              <HardDriveIcon className="size-4 shrink-0 text-muted-foreground" />
            ) : entry.is_dir ? (
              open ? (
                <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              )
            ) : (
              <FileTypeIcon path={entry.name} className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            {!entry.is_dir && (
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {isDownloading || isSavingRow ? (
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                ) : (
                  editSummaries ? (status ? t(`panel.${status}`) : null) : formatSize(entry.size)
                )}
              </span>
            )}
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("drive.moreActions", { name: entry.name })}
                  className={cn("mr-0.5 shrink-0 text-muted-foreground transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 data-popup-open:opacity-100 [@media(hover:none)]:opacity-100", !active && "opacity-0")}
                />
              }
            >
              <EllipsisIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {entry.is_dir ? (
                <>
                  <DropdownMenuItem onClick={() => void toggleDir(entry.path)}>
                    {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
                    {open ? t("wb.collapse") : t("wb.expand")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void load(entry.path)}>
                    <FolderOpenIcon />
                    {t("panel.openFolder")}
                  </DropdownMenuItem>
                </>
              ) : (
                <>
                  {!onOpenFile && (
                    <DropdownMenuItem onClick={() => setFile(entry.path)}>
                      <FileTextIcon />
                      {t("contextMenu.openFile")}
                    </DropdownMenuItem>
                  )}
                  {canOpenNewTab && (
                    <DropdownMenuItem onClick={handleOpenNewTab}>
                      <ExternalLinkIcon />
                      {t("panel.openInTab")}
                    </DropdownMenuItem>
                  )}
                  {rowTooLargeForDirect ? (
                    driveEnabled ? (
                      <DropdownMenuItem disabled={isSavingRow} onClick={() => uploadEntryToDrive(entry)}>
                        {isSavingRow ? <LoaderCircleIcon className="animate-spin" /> : <CloudUploadIcon />}
                        {isSavingRow ? t("preview.savingToDrive") : t("preview.saveToDrive")}
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem
                        disabled
                        title={t("preview.tooLargeForDirectDownloadNoDrive", {
                          size: formatSize(entry.size),
                          limit: formatSize(DOWNLOAD_MAX_BYTES),
                        })}
                      >
                        <DownloadIcon />
                        {t("attach.download")}
                      </DropdownMenuItem>
                    )
                  ) : (
                    <>
                      <DropdownMenuItem disabled={isDownloading} onClick={() => void downloadEntry(entry)}>
                        <DownloadIcon />
                        {t("attach.download")}
                      </DropdownMenuItem>
                      {driveEnabled && (
                        <DropdownMenuItem disabled={isSavingRow} onClick={() => uploadEntryToDrive(entry)}>
                          {isSavingRow ? <LoaderCircleIcon className="animate-spin" /> : <CloudUploadIcon />}
                          {isSavingRow ? t("preview.savingToDrive") : t("drive.uploadToDrive")}
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                </>
              )}
              {isLocalDesktop && (
                <LocalPathDropdownActions path={entry.path} kind={entry.is_dir ? "folder" : "file"} />
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => copyText(entry.path)}>
                <CopyIcon />
                {t("panel.copyPath")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => copyText(entry.name)}>
                <CopyIcon />
                {t("panel.copyName")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </li>
    )
  }

  const atDrivesRoot = isWindowsDrivesRoot(listing)
  const showDrivesShortcut = isWindowsPath(listing?.path)

  const tree = (
    <>
      {!hasStatusScope && error && (
        <div
          role="alert"
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 text-xs text-destructive",
            flush ? "px-3 pt-2" : "px-1"
          )}
        >
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={loading}
            onClick={() => void load(listing?.path ?? missingPath ?? initialPath)}
          >
            <RefreshCwIcon className={cn("size-3", loading && "animate-spin")} />
            {t("wb.retry")}
          </Button>
        </div>
      )}
      {missingPath && !listing && (
        <div role="alert" className={cn("space-y-3 rounded-2xl bg-card p-4", flush && "mx-3 mt-2")}>
          <div className="flex items-start gap-2.5">
            <FolderXIcon className="mt-0.5 size-4 shrink-0 stroke-[1.5] text-muted-foreground" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium text-foreground">
                {isWorktreePath(missingPath) ? t("panel.worktreeMissingTitle") : t("panel.cwdMissingTitle")}
              </p>
              <p className="text-xs leading-relaxed wrap-break-word text-muted-foreground">
                {isWorktreePath(missingPath)
                  ? t("panel.worktreeMissingDesc", { cwd: tildePath(missingPath) })
                  : t("panel.cwdMissingDesc", { cwd: tildePath(missingPath) })}
              </p>
            </div>
          </div>
          {isWorktreePath(missingPath) && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void load(projectCwdOf(missingPath))}
            >
              {t("panel.openMainRepo", { name: projectName(projectCwdOf(missingPath)) })}
            </Button>
          )}
        </div>
      )}
      <div
        ref={treeScrollRef}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]",
          flush && (editSummaries ? "px-3.5 py-1 pb-4" : "px-2 py-1.5")
        )}
      >
        {!listing && loading && !error && !missingPath && (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <LoaderCircleIcon className="size-3.5 animate-spin" />
            <span>{t("common.loading")}</span>
          </div>
        )}
        {!error && listing?.entries.length === 0 && (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">{t("panel.emptyDir")}</p>
        )}
        <ul
          data-virtualized-tree={treeWindow.virtualized ? "true" : undefined}
          className="flex flex-col gap-0.5"
        >
          {treeWindow.topSpacerPx > 0 && (
            <li aria-hidden style={{ height: treeWindow.topSpacerPx }} className="shrink-0" />
          )}
          {visibleFlatRows.map(renderFlatRow)}
          {treeWindow.bottomSpacerPx > 0 && (
            <li aria-hidden style={{ height: treeWindow.bottomSpacerPx }} className="shrink-0" />
          )}
        </ul>
      </div>
    </>
  )
  const list = (
    <div className={cn("flex min-h-0 flex-1 flex-col", flush ? "gap-0" : "gap-2")}>
      {editSummaries ? (
        <PanelFileTree
          key={folderRequest?.path}
          manager={tunnelManager}
          device={device}
          active={active}
          cwd={initialPath}
          root={listing?.path ?? initialPath ?? "~"}
          parent={listing?.parent}
          edits={editSummaries}
          hidden={showHidden}
          loading={loading}
          local={isLocalDesktop}
          open={openEntryFile}
          refresh={refreshBrowser}
          go={load}
          copy={copyText}
          changeHidden={() => {
            const next = !showHidden
            showHiddenRef.current = next
            setShowHidden(next)
            void load(listing?.path ?? missingPath ?? initialPath, next)
          }}
          collapse={() => setOpenDirs(new Set())}
        >
          {tree}
        </PanelFileTree>
      ) : (
        <>
          <div className={cn("flex min-w-0 items-center gap-1", flush && "border-b border-border/60 px-2 py-1.5")}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("newConv.up")}
              disabled={!listing?.parent}
              onClick={() => listing?.parent && void load(listing.parent)}
            >
              <ArrowUpIcon className="size-3.5" />
            </Button>
            {showDrivesShortcut && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("panel.drives")}
                title={t("panel.drives")}
                onClick={() => void load("/")}
              >
                <HardDriveIcon className="size-3.5" />
              </Button>
            )}
            <span
              className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
              title={atDrivesRoot ? t("panel.thisPcDrives") : (listing?.path ?? missingPath ?? initialPath)}
              onContextMenu={(e) => {
                const curPath = !atDrivesRoot ? listing?.path : undefined
                if (!curPath) return
                openLocalPathContextMenu(e, {
                  path: curPath,
                  kind: "folder",
                  isLocal: isLocalDesktop,
                  t,
                  buildEntries: (localEntries) => [
                    ...localEntries,
                    ...(localEntries.length > 0 ? [{ type: "separator" as const }] : []),
                    {
                      id: "copy-path",
                      label: t("panel.copyPath"),
                      icon: "copy",
                      onSelect: () => copyText(curPath),
                    },
                  ],
                })
              }}
            >
              {atDrivesRoot
                ? t("panel.thisPcDrives")
                : listing
                  ? tildePath(listing.path)
                  : missingPath
                    ? tildePath(missingPath)
                    : ""}
            </span>
            {isLocalDesktop && !atDrivesRoot && listing?.path && <LocalFolderOpenButton path={listing.path} />}
            <Button
              variant={showHidden ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label={t("panel.showHidden")}
              aria-pressed={showHidden}
              title={t("panel.showHidden")}
              onClick={() => {
                const next = !showHidden
                showHiddenRef.current = next
                subdirGuardRef.current.syncContext({ showHidden: next })
                setPending(new Set())
                setShowHidden(next)
                void load(listing?.path ?? missingPath ?? initialPath, next)
              }}
            >
              {showHidden ? <EyeIcon className="size-3.5" /> : <EyeOffIcon className="size-3.5" />}
            </Button>
            <Button variant="ghost" size="icon-xs" aria-label={t("common.refresh")} onClick={refreshBrowser}>
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            </Button>
          </div>
          {tree}
        </>
      )}
    </div>
  )

  const activeMtime =
    [listing?.entries ?? [], ...Object.values(children)].flat().find((e) => e.path === file)?.mtime ?? null

  if (layout === "stack") {
    return (
      <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
        {!onOpenFile && file ? (
          <div className={cn("flex min-h-0 flex-1 flex-col", flush ? "gap-0" : "gap-2")}>
            <div className={cn(flush && "border-b border-border/60 px-2 py-1")}>
              <Button variant="ghost" size="xs" onClick={() => setFile(null)}>
                <ArrowLeftIcon className="size-3.5" />
                {t("panel.back")}
              </Button>
            </div>
            <FilePreview
              tunnelManager={tunnelManager}
              device={device}
              path={file}
              cwd={listing?.path ?? initialPath}
              mtime={activeMtime}
              active={active}
              reloadNonce={previewReloadNonce}
              flush={flush}
              onSaved={() => void load(listing?.path ?? initialPath)}
              onOpenPath={(nextPath) => setFile(nextPath)}
              onOpenInNewTab={onOpenInNewTab ? () => onOpenInNewTab(file, listing?.path ?? initialPath) : undefined}
              className="flex-1"
            />
          </div>
        ) : (
          list
        )}
      </div>
    )
  }

  const expandAction =
    !fullscreen && onToggleFullscreen ? (
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t("md.viewFullscreen")}
        title={t("md.viewFullscreen")}
        onClick={onToggleFullscreen}
        className="text-muted-foreground hover:text-foreground"
      >
        <Maximize2Icon className="size-3.5" />
      </Button>
    ) : null

  return (
    <ResizableSplitPane
      storageKey="aa.v3.device.files.splitWidth.v2"
      initialWidth={232}
      minWidth={180}
      maxWidth={480}
      minRightWidth={340}
      className={cn(fullscreen && "min-h-0 flex-1 rounded-none border-t border-border/60", className)}
      hideLeftOnMobile={Boolean(file)}
      hideRightOnMobile={!file}
      leftClassName="p-3"
      rightClassName="gap-2 p-4"
      left={list}
      right={
        file ? (
          <>
            <div className="lg:hidden">
              <Button variant="ghost" size="xs" onClick={() => setFile(null)}>
                <ArrowLeftIcon className="size-3.5" />
                {t("panel.back")}
              </Button>
            </div>
            <FilePreview
              tunnelManager={tunnelManager}
              device={device}
              path={file}
              cwd={listing?.path ?? initialPath}
              mtime={activeMtime}
              active={active}
              reloadNonce={previewReloadNonce}
              onSaved={() => void load(listing?.path ?? initialPath)}
              onOpenPath={(nextPath) => (onOpenFile ? onOpenFile(nextPath) : setFile(nextPath))}
              onOpenInNewTab={onOpenInNewTab ? () => onOpenInNewTab(file, listing?.path ?? initialPath) : undefined}
              extraHeaderAction={expandAction}
              className="flex-1"
            />
          </>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {expandAction && <div className="flex justify-end">{expandAction}</div>}
            <p className="py-16 text-center text-sm text-muted-foreground">{t("device.pickFile")}</p>
          </div>
        )
      }
    />
  )
}
