"use client"

// Files on a device (client-experience-proposal §2.3 文件 / §3.3 预览): a directory list and a file preview, read over
// the tunnel (Device/list_dirs, Device/read_file ≤ the RPC cap). Text and code are highlighted, Markdown rendered (with
// a source toggle), images and PDFs shown inline from the bytes; anything else gets a download. `layout="split"` puts
// list and preview side by side (device page), `"stack"` shows one at a time (the conversation's side panel). Reads
// are cached per device + path + mtime.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FileIcon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderXIcon,
  HardDriveIcon,
  ImageIcon,
  LoaderCircleIcon,
  PencilIcon,
  RefreshCwIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Markdown } from "@/components/conversation/markdown"
import { languageForPath } from "@/lib/workbench/file-lang"

export { languageForPath }
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { CodeBlock, CodeBlockContent, CodeBlockLine } from "@/components/ui/code-block"
import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import { isMissingPathRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { DeviceRecord, ListDirsResult, ReadFileResult } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { formatSize } from "@/lib/workbench/time"
import {
  isWindowsDriveEntry,
  isWindowsDrivesRoot,
  isWindowsPath,
  isWorktreePath,
  projectCwdOf,
  projectName,
  tildePath,
} from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
type DirEntry = ListDirsResult["entries"][number]

const PREVIEW_MAX = 1024 * 1024
const BINARY_MAX = 8 * 1024 * 1024
/** A download reads the whole file over the tunnel in BINARY_MAX slices; past this it is not offered. */
const DOWNLOAD_MAX = 256 * 1024 * 1024

const bytesOf = (r: ReadFileResult) =>
  r.encoding === "base64" ? base64ToBytes(r.content) : new TextEncoder().encode(r.content)

export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i
export const PDF_EXT = /\.pdf$/i
export const MD_EXT = /\.(md|markdown|mdx)$/i
const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
}
const mimeOf = (path: string) => MIME_BY_EXT[(path.split(".").pop() ?? "").toLowerCase()] ?? "application/octet-stream"

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

// device + path + mtime → read result (a few recent ones).
const readCache = new Map<string, ReadFileResult>()
function remember(key: string, value: ReadFileResult) {
  readCache.set(key, value)
  if (readCache.size > 40) readCache.delete(readCache.keys().next().value!)
}

export function HighlightedText({ text, path }: { text: string; path: string }) {
  const lines = useHighlightedCode(text, languageForPath(path))
  return (
    <CodeBlock size="sm" className="rounded-2xl border-0 bg-background">
      <CodeBlockContent lineNumbers={false} className="text-xs">
        {lines.map((line, i) => (
          <CodeBlockLine key={i}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

/** One file's preview, read on demand. */
export function FilePreview({
  tunnelManager,
  device,
  path,
  mtime,
  onSaved,
  className,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  path: string
  mtime?: string | null
  onSaved?: () => void
  className?: string
}) {
  const { t } = useI18n()
  const [state, setState] = useState<{ path: string; result?: ReadFileResult; error?: string } | null>(null)
  const [showSource, setShowSource] = useState(false)
  const [editState, setEditState] = useState<{ path: string; draft: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const binaryKind = IMAGE_EXT.test(path) ? "image" : PDF_EXT.test(path) ? "pdf" : null
  const [nonce, setNonce] = useState(0)
  const editing = editState?.path === path
  const draft = editing ? editState.draft : ""

  useEffect(() => {
    if (!tunnelManager || !device) return
    let alive = true
    const key = `${device.id}:${path}:${mtime ?? ""}`
    const cached = nonce === 0 ? readCache.get(key) : undefined
    queueMicrotask(() => {
      if (alive) setState(cached ? { path, result: cached } : { path })
    })
    void tunnelManager
      .readFile(device, path, { maxBytes: binaryKind ? BINARY_MAX : PREVIEW_MAX })
      .then((result) => {
        remember(`${device.id}:${path}:${result.mtime}`, result)
        remember(key, result)
        if (alive) setState({ path, result })
      })
      .catch((err) => {
        if (alive && !cached) setState({ path, error: err instanceof Error ? err.message : String(err) })
      })
    return () => {
      alive = false
    }
  }, [binaryKind, device, mtime, nonce, path, tunnelManager])

  const result = state?.path === path ? state.result : undefined
  const error = state?.path === path ? state.error : undefined

  const blobUrl = useMemo(() => {
    if (!result || result.encoding !== "base64" || !binaryKind || !result.eof) return null
    return URL.createObjectURL(new Blob([base64ToBytes(result.content) as BlobPart], { type: mimeOf(path) }))
  }, [binaryKind, path, result])
  useEffect(() => () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl)
  }, [blobUrl])

  // The preview holds only the first slice of a large file: a download reads the rest before saving.
  const [downloading, setDownloading] = useState(false)
  const download = useCallback(async () => {
    if (!result) return
    const parts: Uint8Array[] = [bytesOf(result)]
    if (!result.eof) {
      if (!tunnelManager || !device) return
      if (result.size > DOWNLOAD_MAX) {
        toast.error(t("panel.tooLargeToDownload", { size: formatSize(result.size), limit: formatSize(DOWNLOAD_MAX) }))
        return
      }
      setDownloading(true)
      try {
        let offset = result.offset + result.bytes_read
        while (offset < result.size) {
          const chunk = await tunnelManager.readFile(device, path, { offsetBytes: offset, maxBytes: BINARY_MAX })
          if (chunk.bytes_read === 0) break
          parts.push(bytesOf(chunk))
          offset += chunk.bytes_read
          if (chunk.eof) break
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
        return
      } finally {
        setDownloading(false)
      }
    }
    const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: mimeOf(path) }))
    const a = document.createElement("a")
    a.href = url
    a.download = path.split(/[\\/]/).pop() || "file"
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }, [device, path, result, t, tunnelManager])

  const name = path.split(/[\\/]/).pop() || path
  const isMarkdown = MD_EXT.test(path)
  const canEdit = Boolean(result && result.encoding === "utf8" && result.eof && !binaryKind && device?.presence === "online")

  const saveEdit = async () => {
    if (!tunnelManager || !device) return
    setSaving(true)
    try {
      await tunnelManager.writeFile(device, path, draft, "utf8")
      for (const k of [...readCache.keys()]) {
        if (k.startsWith(`${device.id}:${path}:`)) readCache.delete(k)
      }
      setEditState(null)
      setNonce((n) => n + 1)
      onSaved?.()
      toast.success(t("panel.savedFile"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={cn("flex min-h-0 flex-col gap-3", className)}>
      <div className="flex min-w-0 items-center gap-2">
        <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={path}>
          {name}
        </span>
        {result && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatSize(result.size)}</span>}
        {editing ? (
          <>
            <Button variant="ghost" size="xs" disabled={saving} onClick={() => setEditState(null)}>
              {t("common.cancel")}
            </Button>
            <Button size="xs" disabled={saving} onClick={() => void saveEdit()}>
              {saving ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <CheckIcon className="size-3.5" />}
              {t("common.save")}
            </Button>
          </>
        ) : (
          <>
            {canEdit && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setEditState({ path, draft: result?.content ?? "" })}
              >
                <PencilIcon className="size-3.5" />
                {t("panel.editFile")}
              </Button>
            )}
            {isMarkdown && result?.encoding === "utf8" && (
              <Button variant="ghost" size="xs" onClick={() => setShowSource((v) => !v)}>
                {showSource ? t("panel.rendered") : t("panel.source")}
              </Button>
            )}
            <Button variant="ghost" size="icon-xs" aria-label={t("common.refresh")} onClick={() => setNonce((n) => n + 1)}>
              <RefreshCwIcon className="size-3.5" />
            </Button>
            {result && (
              <Button variant="ghost" size="icon-xs" aria-label={t("attach.download")} disabled={downloading} onClick={() => void download()}>
                {downloading ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <DownloadIcon className="size-3.5" />}
              </Button>
            )}
          </>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {editing ? (
          <textarea
            aria-label={name}
            value={draft}
            disabled={saving}
            onChange={(e) => setEditState({ path, draft: e.target.value })}
            spellCheck={false}
            className="h-full min-h-64 w-full resize-none rounded-2xl border border-border bg-background p-4 font-mono text-xs leading-relaxed text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
          />
        ) : error ? (
          <p className="rounded-2xl bg-background p-4 text-xs text-destructive">{error}</p>
        ) : !result ? (
          <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
            <LoaderCircleIcon className="size-3.5 animate-spin" />
            {t("common.loading")}
          </div>
        ) : binaryKind === "image" && blobUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={blobUrl} alt={name} className="mx-auto max-h-full max-w-full rounded-2xl object-contain" />
        ) : binaryKind === "pdf" && blobUrl ? (
          <iframe src={blobUrl} title={name} className="h-full min-h-[60vh] w-full rounded-2xl bg-background" />
        ) : result.encoding === "base64" ? (
          <div className="flex flex-col items-center gap-3 rounded-2xl bg-background p-8 text-center">
            <FileIcon className="size-7 stroke-[1.5] text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              {binaryKind ? t("panel.truncated", { size: formatSize(result.bytes_read) }) : t("panel.binary")}
            </p>
            <Button variant="outline" size="sm" disabled={downloading} onClick={() => void download()}>
              {downloading ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <DownloadIcon className="size-3.5" />}
              {t("attach.download")}
            </Button>
          </div>
        ) : (
          <div className="space-y-2">
            {isMarkdown && !showSource ? (
              <div className="rounded-2xl bg-background px-5 py-4 text-sm">
                <Markdown>{result.content}</Markdown>
              </div>
            ) : (
              <HighlightedText text={result.content} path={path} />
            )}
            {!result.eof && (
              <p className="text-xs text-muted-foreground">
                {t("panel.truncated", { size: formatSize(result.bytes_read) })}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** A file tree rooted anywhere on the device, with up / refresh, and a preview of the picked file. */
export function FileBrowser({
  tunnelManager,
  device,
  initialPath,
  openFile,
  onMissingInitialPath,
  layout = "split",
  className,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  initialPath?: string
  /** Open this file (a path the conversation pointed at); `nonce` reopens it after the user went back. */
  openFile?: { path: string; nonce: number } | null
  /** Fired when `initialPath` itself no longer exists on the device (e.g. a deleted git worktree). */
  onMissingInitialPath?: (path: string) => void
  layout?: "split" | "stack"
  className?: string
}) {
  const { t } = useI18n()
  const [listing, setListing] = useState<ListDirsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [missingPath, setMissingPath] = useState<string | null>(null)
  const [file, setFile] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const showHiddenRef = useRef(false)
  const [seenOpen, setSeenOpen] = useState<number | null>(null)
  if (openFile && openFile.nonce !== seenOpen) {
    setSeenOpen(openFile.nonce)
    setFile(openFile.path)
  }

  // The tree under the root: a folder's entries are read the first time it is opened, and kept while it stays open.
  const [children, setChildren] = useState<Record<string, DirEntry[]>>({})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const expandedRef = useRef(expanded)
  const rootRef = useRef<string | null>(null)
  const loadSeqRef = useRef(0)
  const setOpenDirs = (next: ReadonlySet<string>) => {
    expandedRef.current = next
    setExpanded(next)
  }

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
      setLoading(true)
      setError(null)
      setMissingPath(null)
      try {
        const res = await readDir(dir, effectiveHidden)
        if (seq !== loadSeqRef.current) return
        if (res.path !== rootRef.current) {
          rootRef.current = res.path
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
      const next = new Set(expandedRef.current)
      next.delete(path)
      setOpenDirs(next)
      return
    }
    if (!tunnelManager || !device) return
    setOpenDirs(new Set(expandedRef.current).add(path))
    setPending((cur) => new Set(cur).add(path))
    try {
      const res = await readDir(path, showHiddenRef.current)
      setChildren((cur) => ({ ...cur, [path]: res.entries }))
    } catch (err) {
      const next = new Set(expandedRef.current)
      next.delete(path)
      setOpenDirs(next)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPending((cur) => {
        const next = new Set(cur)
        next.delete(path)
        return next
      })
    }
  }

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load(initialPath)
    })
    return () => {
      alive = false
    }
  }, [initialPath, load])

  if (!device || device.presence !== "online") {
    return <p className={cn("p-4 text-sm text-muted-foreground", className)}>{t("panel.offline")}</p>
  }

  const renderEntries = (entries: DirEntry[], depth: number): React.ReactNode =>
    entries.map((entry) => {
      const open = entry.is_dir && expanded.has(entry.path)
      const kids = children[entry.path]
      return (
        <li key={entry.path}>
          <button
            type="button"
            data-active={file === entry.path || undefined}
            aria-expanded={entry.is_dir ? open : undefined}
            className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded-lg pr-2 text-left text-sm hover:bg-surface-hover data-active:bg-surface-raised"
            style={{ paddingLeft: 6 + depth * 14 }}
            onClick={() => (entry.is_dir ? void toggleDir(entry.path) : setFile(entry.path))}
            onContextMenu={(e) => {
              const copy = (val: string) =>
                void navigator.clipboard
                  ?.writeText(val)
                  .then(() => toast.success(t("common.copied")))
                  .catch(() => toast.error(t("common.copyFailed")))
              openContextMenu(e, [
                entry.is_dir
                  ? {
                      id: "toggle-dir",
                      label: open ? t("wb.collapse") : t("wb.expand"),
                      icon: open ? "chevron-down" : "chevron-right",
                      onSelect: () => void toggleDir(entry.path),
                    }
                  : {
                      id: "open-file",
                      label: t("contextMenu.openFile"),
                      icon: "file",
                      onSelect: () => setFile(entry.path),
                    },
                entry.is_dir
                  ? {
                      id: "open-folder",
                      label: t("panel.openFolder"),
                      icon: "folder-open",
                      onSelect: () => void load(entry.path),
                    }
                  : null,
                { type: "separator" },
                {
                  id: "copy-path",
                  label: t("panel.copyPath"),
                  icon: "copy",
                  onSelect: () => copy(entry.path),
                },
                {
                  id: "copy-name",
                  label: t("panel.copyName"),
                  icon: "copy",
                  onSelect: () => copy(entry.name),
                },
              ])
            }}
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
            ) : IMAGE_EXT.test(entry.name) ? (
              <ImageIcon className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            {!entry.is_dir && (
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatSize(entry.size)}</span>
            )}
          </button>
          {open && kids && (
            <ul className="flex flex-col gap-0.5 pt-0.5">
              {kids.length === 0 ? (
                <li
                  className="h-7 truncate text-xs leading-7 text-muted-foreground"
                  style={{ paddingLeft: 6 + (depth + 1) * 14 + 20 }}
                >
                  {t("panel.emptyDir")}
                </li>
              ) : (
                renderEntries(kids, depth + 1)
              )}
            </ul>
          )}
        </li>
      )
    })

  const atDrivesRoot = isWindowsDrivesRoot(listing)
  const showDrivesShortcut = isWindowsPath(listing?.path)

  const list = (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-1">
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
        >
          {atDrivesRoot
            ? t("panel.thisPcDrives")
            : listing
              ? tildePath(listing.path)
              : missingPath
                ? tildePath(missingPath)
                : ""}
        </span>
        <Button
          variant={showHidden ? "secondary" : "ghost"}
          size="icon-xs"
          aria-label={t("panel.showHidden")}
          aria-pressed={showHidden}
          title={t("panel.showHidden")}
          onClick={() => {
            const next = !showHidden
            showHiddenRef.current = next
            setShowHidden(next)
            void load(listing?.path ?? missingPath ?? initialPath, next)
          }}
        >
          {showHidden ? <EyeIcon className="size-3.5" /> : <EyeOffIcon className="size-3.5" />}
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("common.refresh")}
          onClick={() => void load(listing?.path ?? missingPath ?? initialPath)}
        >
          <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
        </Button>
      </div>
      {error && (
        <p role="alert" className="px-1 text-xs text-destructive">
          {error}
        </p>
      )}
      {missingPath && !listing && (
        <div role="alert" className="space-y-3 rounded-2xl bg-card p-4">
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
      <div className="min-h-0 flex-1 overflow-y-auto">
        {listing?.entries.length === 0 && (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">{t("panel.emptyDir")}</p>
        )}
        <ul className="flex flex-col gap-0.5">{listing && renderEntries(listing.entries, 0)}</ul>
      </div>
    </div>
  )

  const activeMtime =
    [listing?.entries ?? [], ...Object.values(children)].flat().find((e) => e.path === file)?.mtime ?? null

  if (layout === "stack") {
    return (
      <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
        {file ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div>
              <Button variant="ghost" size="xs" onClick={() => setFile(null)}>
                <ArrowLeftIcon className="size-3.5" />
                {t("panel.back")}
              </Button>
            </div>
            <FilePreview
              tunnelManager={tunnelManager}
              device={device}
              path={file}
              mtime={activeMtime}
              onSaved={() => void load(listing?.path ?? initialPath)}
              className="flex-1"
            />
          </div>
        ) : (
          list
        )}
      </div>
    )
  }

  return (
    <div
      className={cn(
        "grid min-h-0 overflow-hidden rounded-card bg-card lg:grid-cols-[minmax(16rem,22rem)_1fr] lg:grid-rows-[minmax(0,1fr)]",
        className
      )}
    >
      <div className={cn("flex min-h-64 flex-col p-3 lg:min-h-0 lg:border-r lg:border-border", file && "max-lg:hidden")}>
        {list}
      </div>
      <div className={cn("flex min-h-64 min-w-0 flex-col gap-2 p-4 lg:min-h-0", !file && "max-lg:hidden")}>
        {file ? (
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
              mtime={activeMtime}
              onSaved={() => void load(listing?.path ?? initialPath)}
              className="flex-1"
            />
          </>
        ) : (
          <p className="py-16 text-center text-sm text-muted-foreground">{t("device.pickFile")}</p>
        )}
      </div>
    </div>
  )
}
