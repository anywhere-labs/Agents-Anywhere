"use client"

/**
 * Right SidePanel "Changes" view (`sidepanel.view` key `"diff"`):
 * renders conversation tool-call edits (`conversationEdits`) plus live Git working-tree diff
 * (staged, unstaged, untracked) with syntax highlighting and virtualization.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudUploadIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FolderXIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
} from "lucide-react"
import { toast } from "sonner"

import { diffCounts, isUnifiedDiffPatch, lineDiff } from "@/components/conversation/diff"
import { ScrollRootContext, VirtualChunkList } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { CodeBlock, CodeBlockContent, CodeBlockLine } from "@/components/ui/code-block"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useFixedWindowRange } from "@/components/ui/virtual-list"
import { LocalPathDropdownActions } from "@/components/workbench/local-file-actions"
import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import { HIGHLIGHT_MAX_LINES, useHighlightedDiff } from "@/hooks/use-highlighted-diff"
import { invalidateDeviceImages } from "@/lib/attachments/previews"
import { useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import { inspectRpcError, isMissingPathRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type { Control, DeviceRecord, Message, ToolPart } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { languageForPath } from "@/lib/workbench/file-lang"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import {
  devicePathBaseName,
  isWorktreePath,
  projectCwdOf,
  projectName,
  resolveDevicePath,
  tildePath,
} from "@/lib/workbench/tree"
import { parseUnifiedDiff, type DiffFile, type DiffLine } from "@/lib/workbench/unified-diff"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const DIFF_LINE_HEIGHT_PX = 20
const DIFF_VIRTUAL_THRESHOLD = 150
const DIFF_OVERSCAN_LINES = 25

function DiffLines({ path, lines }: { path: string; lines: DiffLine[] }) {
  const highlighted = useHighlightedDiff(lines, languageForPath(path, ""))
  const scrollRef = useRef<HTMLPreElement>(null)
  const win = useFixedWindowRange({
    containerRef: scrollRef,
    count: lines.length,
    rowHeight: DIFF_LINE_HEIGHT_PX,
    threshold: DIFF_VIRTUAL_THRESHOLD,
    overscan: DIFF_OVERSCAN_LINES,
  })
  const visible = win.virtualized ? lines.slice(win.startIndex, win.endIndex) : lines
  return (
    <CodeBlock size="sm" className="rounded-xl border-0 bg-background">
      <CodeBlockContent ref={scrollRef} className="max-h-96 text-xs">
        {win.topSpacerPx > 0 && <span aria-hidden className="block" style={{ height: win.topSpacerPx }} />}
        {visible.map((l, offset) => {
          const i = win.startIndex + offset
          return l.kind === "hunk" ? (
            <CodeBlockLine key={i} className="text-muted-foreground">
              {l.text}
            </CodeBlockLine>
          ) : (
            <CodeBlockLine key={i} variant={l.kind === "add" ? "added" : l.kind === "del" ? "removed" : "default"}>
              {highlighted[i]}
            </CodeBlockLine>
          )
        })}
        {win.bottomSpacerPx > 0 && <span aria-hidden className="block" style={{ height: win.bottomSpacerPx }} />}
      </CodeBlockContent>
    </CodeBlock>
  )
}

function Counts({ add, del }: { add: number; del: number }) {
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums">
      <span className="text-success">+{add}</span> <span className="text-destructive">−{del}</span>
    </span>
  )
}

function FileRow({
  file,
  device,
  cwd,
  defaultOpen,
  onOpenPath,
}: {
  file: DiffFile
  device?: TunnelDevice | null
  cwd?: string
  defaultOpen?: boolean
  onOpenPath?: (path: string) => void
}) {
  const { t } = useI18n()
  const workbench = useOptionalWorkbench()
  const isLocalDesktop = isDesktopLocalTarget({
    device,
    isLocalDevice: workbench?.isLocalDevice,
  })
  const driveTransfers = useOptionalDriveTransfers()
  const driveEnabled = Boolean(driveTransfers?.driveEnabled && device && device.presence === "online")
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const fullPath = resolveDevicePath(file.path, cwd)
  const fileName = devicePathBaseName(file.path) || file.path
  const copyVal = (val: string) =>
    void navigator.clipboard
      ?.writeText(val)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))
  return (
    <li className="group/row rounded-2xl bg-card">
      <div
        className="flex min-w-0 items-center"
        onContextMenu={(e) =>
          openLocalPathContextMenu(e, {
            path: fullPath,
            kind: "file",
            isLocal: isLocalDesktop,
            t,
            buildEntries: (localEntries) => [
              {
                id: "toggle",
                label: open ? t("wb.collapse") : t("wb.expand"),
                icon: open ? "chevron-down" : "chevron-right",
                onSelect: () => setOpen((v) => !v),
              },
              onOpenPath
                ? {
                    id: "open-in-tab",
                    label: t("panel.openInTab"),
                    icon: "external-link",
                    onSelect: () => onOpenPath(fullPath),
                  }
                : null,
              driveEnabled && device
                ? {
                    id: "upload-to-drive",
                    label: t("drive.uploadToDrive"),
                    icon: "arrow-up",
                    onSelect: () => {
                      driveTransfers?.enqueueDeviceFile({ device, path: fullPath, name: fileName })
                    },
                  }
                : null,
              ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
              { type: "separator" },
              {
                id: "copy-path",
                label: t("panel.copyPath"),
                icon: "copy",
                onSelect: () => copyVal(fullPath),
              },
              {
                id: "copy-name",
                label: t("panel.copyName"),
                icon: "copy",
                onSelect: () => copyVal(fileName),
              },
            ],
          })
        }
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex h-10 min-w-0 flex-1 items-center gap-2 pl-3 pr-1 text-left text-xs"
        >
          <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={file.path}>
            {file.path}
          </span>
          <Counts add={file.additions} del={file.deletions} />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("drive.moreActions", { name: fileName })}
                className="mr-1.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100"
              />
            }
          >
            <EllipsisIcon className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => setOpen((v) => !v)}>
              {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
              {open ? t("wb.collapse") : t("wb.expand")}
            </DropdownMenuItem>
            {onOpenPath && (
              <DropdownMenuItem onClick={() => onOpenPath(fullPath)}>
                <ExternalLinkIcon />
                {t("panel.openInTab")}
              </DropdownMenuItem>
            )}
            {driveEnabled && device && (
              <DropdownMenuItem
                onClick={() => driveTransfers?.enqueueDeviceFile({ device, path: fullPath, name: fileName })}
              >
                <CloudUploadIcon />
                {t("drive.uploadToDrive")}
              </DropdownMenuItem>
            )}
            {isLocalDesktop && <LocalPathDropdownActions path={fullPath} kind="file" />}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => copyVal(fullPath)}>
              <CopyIcon />
              {t("panel.copyPath")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => copyVal(fileName)}>
              <CopyIcon />
              {t("panel.copyName")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {open && file.lines.length > 0 && (
        <div className="px-2 pb-2">
          <DiffLines path={file.path} lines={file.lines} />
        </div>
      )}
    </li>
  )
}

/** The edits this conversation's tool calls made, per file (from ToolPart.diffs). */
export function conversationEdits(messages: Message[]): DiffFile[] {
  const byPath = new Map<string, DiffFile>()
  for (const m of messages) {
    if (m.role !== "assistant") continue
    const part = m.parts[0]
    if (part.type !== "tool") continue
    for (const d of (part as ToolPart).diffs ?? []) {
      if (isUnifiedDiffPatch(d.old_text, d.new_text)) {
        const parsed = parseUnifiedDiff(d.new_text)
        if (parsed.length > 0) {
          for (const pf of parsed) {
            const key = pf.path || d.path
            const file = byPath.get(key) ?? {
              path: key,
              status: pf.status,
              additions: 0,
              deletions: 0,
              lines: [],
            }
            file.additions += pf.additions
            file.deletions += pf.deletions
            file.lines.push(...pf.lines)
            byPath.set(key, file)
          }
          continue
        }
      }
      const rows = lineDiff(d.old_text ?? "", d.new_text)
      const counts = diffCounts(rows)
      const file = byPath.get(d.path) ?? {
        path: d.path,
        status: d.old_text == null ? ("added" as const) : ("modified" as const),
        additions: 0,
        deletions: 0,
        lines: [],
      }
      file.additions += counts.additions
      file.deletions += counts.deletions
      file.lines.push(
        { kind: "hunk", text: `@@ ${part.title}` },
        ...rows.map((r) => ({ kind: r.kind, text: r.text }) as DiffLine),
      )
      byPath.set(d.path, file)
    }
  }
  return [...byPath.values()]
}

/** A new file's content, all of it added, highlighted by its extension (a binary file's placeholder stays plain). */
function UntrackedContent({ path, content, binary }: { path: string; content: string; binary: boolean }) {
  const lines = useMemo(() => content.split("\n"), [content])
  const language = binary || lines.length > HIGHLIGHT_MAX_LINES ? "" : languageForPath(path, "")
  const highlighted = useHighlightedCode(language ? content : "", language)
  const scrollRef = useRef<HTMLPreElement>(null)
  const win = useFixedWindowRange({
    containerRef: scrollRef,
    count: lines.length,
    rowHeight: DIFF_LINE_HEIGHT_PX,
    threshold: DIFF_VIRTUAL_THRESHOLD,
    overscan: DIFF_OVERSCAN_LINES,
  })
  const visible = win.virtualized ? lines.slice(win.startIndex, win.endIndex) : lines
  return (
    <CodeBlock size="sm" className="rounded-xl border-0 bg-background">
      <CodeBlockContent ref={scrollRef} className="max-h-72 text-xs">
        {win.topSpacerPx > 0 && <span aria-hidden className="block" style={{ height: win.topSpacerPx }} />}
        {visible.map((line, offset) => {
          const idx = win.startIndex + offset
          return (
            <CodeBlockLine key={idx} variant="added">
              {language ? (highlighted[idx] ?? line) : line}
            </CodeBlockLine>
          )
        })}
        {win.bottomSpacerPx > 0 && <span aria-hidden className="block" style={{ height: win.bottomSpacerPx }} />}
      </CodeBlockContent>
    </CodeBlock>
  )
}

function UntrackedRow({
  tunnelManager,
  device,
  cwd,
  relPath,
  refreshNonce = 0,
  onOpenPath,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  cwd: string
  relPath: string
  refreshNonce?: number
  onOpenPath?: (path: string) => void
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
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState<string | null>(null)
  const [binary, setBinary] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fullPath = cwd.endsWith("/") || cwd.endsWith("\\") ? `${cwd}${relPath}` : `${cwd}/${relPath}`
  const fileName = relPath.split(/[\\/]/).pop() ?? relPath
  const copyVal = (val: string) =>
    void navigator.clipboard
      ?.writeText(val)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))

  const readUntracked = useCallback(async () => {
    if (!tunnelManager || !device) return
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.readFile(device, fullPath, { maxBytes: 256 * 1024 })
      setBinary(res.encoding === "base64")
      setContent(res.encoding === "base64" ? t("panel.binary") : res.content)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [device, fullPath, t, tunnelManager])

  const lastRefreshNonceRef = useRef(refreshNonce)
  useEffect(() => {
    if (refreshNonce === lastRefreshNonceRef.current) return
    lastRefreshNonceRef.current = refreshNonce
    let alive = true
    queueMicrotask(() => {
      if (!alive) return
      setContent(null)
      setError(null)
      if (open) {
        void readUntracked()
      }
    })
    return () => {
      alive = false
    }
  }, [open, readUntracked, refreshNonce])

  const toggle = async () => {
    const next = !open
    setOpen(next)
    if (!next || content !== null || !tunnelManager || !device) return
    await readUntracked()
  }

  return (
    <li className="group/row rounded-2xl bg-card">
      <div
        className="flex min-w-0 items-center"
        onContextMenu={(e) =>
          openLocalPathContextMenu(e, {
            path: fullPath,
            kind: "file",
            isLocal: isLocalDesktop,
            t,
            buildEntries: (localEntries) => [
              {
                id: "toggle",
                label: open ? t("wb.collapse") : t("wb.expand"),
                icon: open ? "chevron-down" : "chevron-right",
                onSelect: () => void toggle(),
              },
              onOpenPath
                ? {
                    id: "open-in-tab",
                    label: t("panel.openInTab"),
                    icon: "external-link",
                    onSelect: () => onOpenPath(fullPath),
                  }
                : null,
              driveEnabled && device
                ? {
                    id: "upload-to-drive",
                    label: t("drive.uploadToDrive"),
                    icon: "arrow-up",
                    onSelect: () => {
                      driveTransfers?.enqueueDeviceFile({ device, path: fullPath, name: fileName })
                    },
                  }
                : null,
              ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
              { type: "separator" },
              {
                id: "copy-path",
                label: t("panel.copyPath"),
                icon: "copy",
                onSelect: () => copyVal(fullPath),
              },
              {
                id: "copy-name",
                label: t("panel.copyName"),
                icon: "copy",
                onSelect: () => copyVal(fileName),
              },
            ],
          })
        }
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => void toggle()}
          className="flex h-10 min-w-0 flex-1 items-center gap-2 pl-3 pr-1 text-left text-xs"
        >
          <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={relPath}>
            {relPath}
          </span>
          <span className="shrink-0 font-mono text-xs text-success">U</span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("drive.moreActions", { name: fileName })}
                className="mr-1.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100"
              />
            }
          >
            <EllipsisIcon className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => void toggle()}>
              {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
              {open ? t("wb.collapse") : t("wb.expand")}
            </DropdownMenuItem>
            {onOpenPath && (
              <DropdownMenuItem onClick={() => onOpenPath(fullPath)}>
                <ExternalLinkIcon />
                {t("panel.openInTab")}
              </DropdownMenuItem>
            )}
            {driveEnabled && device && (
              <DropdownMenuItem
                onClick={() => driveTransfers?.enqueueDeviceFile({ device, path: fullPath, name: fileName })}
              >
                <CloudUploadIcon />
                {t("drive.uploadToDrive")}
              </DropdownMenuItem>
            )}
            {isLocalDesktop && <LocalPathDropdownActions path={fullPath} kind="file" />}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => copyVal(fullPath)}>
              <CopyIcon />
              {t("panel.copyPath")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => copyVal(fileName)}>
              <CopyIcon />
              {t("panel.copyName")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {open && (
        <div className="px-2 pb-2">
          {loading ? (
            <p className="flex items-center gap-1.5 px-2 py-2 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              {t("common.loading")}
            </p>
          ) : error ? (
            <p className="px-2 py-1 text-xs text-destructive">{error}</p>
          ) : (
            <UntrackedContent path={relPath} content={content ?? ""} binary={binary} />
          )}
        </div>
      )}
    </li>
  )
}

export function ChangesTab({
  tunnelManager,
  device,
  cwd,
  messages,
  sessionStatus,
  active = true,
  reloadNonce = 0,
  onOpenPath,
  onMissingCwd,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  cwd?: string
  messages: Message[]
  sessionStatus?: Control["state"]
  active?: boolean
  reloadNonce?: number
  onOpenPath?: (path: string) => void
  onMissingCwd?: (cwd: string) => void
}) {
  const { t } = useI18n()
  const edits = useMemo(() => conversationEdits(messages), [messages])
  const [overrideCwd, setOverrideCwd] = useState<{ base: string; target: string } | null>(null)
  const activeCwd = overrideCwd && overrideCwd.base === (cwd ?? "") ? overrideCwd.target : cwd
  const viewingMainRepo = Boolean(overrideCwd && overrideCwd.base === (cwd ?? ""))
  const [git, setGit] = useState<{
    repo: boolean
    staged: DiffFile[]
    unstaged: DiffFile[]
    untracked: string[]
    truncated: boolean
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<{ code?: string; detail: string } | null>(null)
  const [missingPath, setMissingPath] = useState<string | null>(null)
  const [untrackedRefreshNonce, setUntrackedRefreshNonce] = useState(0)
  const loadSeqRef = useRef(0)

  const load = useCallback(async () => {
    if (!tunnelManager || !device || !activeCwd || device.presence !== "online") return
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    setMissingPath(null)
    try {
      const statusRes = await tunnelManager.gitStatus(device, activeCwd)
      if (seq !== loadSeqRef.current) return
      if (!statusRes?.is_repo) {
        setGit({
          repo: false,
          staged: [],
          unstaged: [],
          untracked: [],
          truncated: false,
        })
        return
      }
      const [unstagedRes, stagedRes] = await Promise.all([
        tunnelManager.gitDiff(device, activeCwd, { staged: false }),
        tunnelManager.gitDiff(device, activeCwd, { staged: true }),
      ])
      if (seq !== loadSeqRef.current) return
      const untracked = Array.isArray(statusRes.untracked) ? statusRes.untracked : []
      setGit({
        repo: true,
        staged: parseUnifiedDiff(stagedRes.diff ?? ""),
        unstaged: parseUnifiedDiff(unstagedRes.diff ?? ""),
        untracked,
        truncated: Boolean(unstagedRes.truncated || stagedRes.truncated),
      })
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      if (isMissingPathRpcError(err)) {
        setGit(null)
        setMissingPath(activeCwd)
        if (!viewingMainRepo) onMissingCwd?.(activeCwd)
      } else {
        const info = inspectRpcError(err)
        const raw = err instanceof Error ? err.message : String(err)
        const code =
          info.code ??
          (raw.startsWith("git_unavailable")
            ? "git_unavailable"
            : raw.startsWith("git_failed")
              ? "git_failed"
              : undefined)
        setGit(null)
        setError({ code, detail: raw })
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [activeCwd, device, onMissingCwd, tunnelManager, viewingMainRepo])

  const refreshChanges = useCallback(() => {
    if (device && activeCwd) {
      sharedFilePreviewCache.deletePrefix(device.id, activeCwd)
      invalidateDeviceImages(device.id, activeCwd)
    }
    setUntrackedRefreshNonce((n) => n + 1)
    void load()
  }, [activeCwd, device, load])

  const lastExternalReloadRef = useRef(reloadNonce)
  useEffect(() => {
    if (reloadNonce === lastExternalReloadRef.current) return
    lastExternalReloadRef.current = reloadNonce
    queueMicrotask(() => refreshChanges())
  }, [refreshChanges, reloadNonce])

  useEffect(() => {
    if (!active) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [active, load])

  const prevStatusRef = useRef<Control["state"] | undefined>(sessionStatus)
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = sessionStatus
    if (active && prev === "running" && sessionStatus === "idle") {
      void load()
    }
  }, [active, load, sessionStatus])

  const totalCount =
    (git?.staged.length ?? 0) + (git?.unstaged.length ?? 0) + (git?.untracked.length ?? 0)
  const scrollRef = useRef<HTMLDivElement>(null)
  const getScrollRoot = useCallback(() => scrollRef.current, [])

  return (
    <ScrollRootContext.Provider value={getScrollRoot}>
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] px-3 pt-1.5 pb-4"
      >
        {edits.length > 0 && (
          <section className="space-y-2">
            <p className="px-1 text-xs font-medium text-muted-foreground">
              {t("panel.conversationEdits")}
            </p>
            <VirtualChunkList
              items={edits}
              scopeKey={`changes-edits:${activeCwd ?? ""}`}
              chunkSize={12}
              threshold={20}
              itemEstimatePx={46}
              listElement="ul"
              className="space-y-1.5"
              chunkClassName="space-y-1.5"
              renderChunk={(chunk) =>
                chunk.map((f) => (
                  <FileRow
                    key={f.path}
                    file={f}
                    device={device}
                    cwd={activeCwd}
                    onOpenPath={onOpenPath}
                  />
                ))
              }
            />
          </section>
        )}
        <section className="space-y-3">
          <div className="flex items-center gap-2 px-1">
            <p className="flex-1 text-xs font-medium text-muted-foreground">
              {totalCount > 0 ? t("panel.filesChanged", { count: totalCount }) : t("panel.workingTree")}
            </p>
            <Button variant="ghost" size="icon-xs" aria-label={t("panel.loadDiff")} onClick={refreshChanges}>
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            </Button>
          </div>
          {viewingMainRepo && activeCwd && (
            <p className="truncate px-1 font-mono text-xs text-muted-foreground" title={activeCwd}>
              {t("panel.viewingMainRepo", { path: tildePath(activeCwd) })}
            </p>
          )}
          {error && (
            <div role="alert" className="space-y-3 rounded-2xl border border-border/70 bg-card p-3.5">
              <div className="flex items-start gap-2.5">
                <AlertTriangleIcon
                  className="mt-0.5 size-4 shrink-0 stroke-[1.75] text-warning"
                  aria-hidden
                />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-sm font-medium text-foreground">
                    {error.code === "git_unavailable"
                      ? t("panel.gitUnavailableTitle")
                      : t("panel.gitFailedTitle")}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {error.code === "git_unavailable"
                      ? t("panel.gitUnavailableHint")
                      : t("panel.gitFailedHint")}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="shrink-0"
                  disabled={loading}
                  onClick={() => void load()}
                >
                  <RefreshCwIcon className={cn("size-3", loading && "animate-spin")} />
                  {t("wb.retry")}
                </Button>
              </div>
              <details className="aa-disclosure group/giterr border-t border-border/60 pt-2.5">
                <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground select-none transition-colors hover:text-foreground">
                  <ChevronRightIcon className="size-3.5 shrink-0 transition-transform duration-150 group-open/giterr:rotate-90" />
                  <span>{t("panel.gitFailureReason")}</span>
                </summary>
                <div className="mt-2 space-y-2">
                  <pre className="max-h-40 overflow-auto rounded-xl bg-background/80 p-2.5 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
                    {error.detail}
                  </pre>
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(error.detail)
                          .then(() => toast.success(t("common.copied")))
                          .catch(() => toast.error(t("common.copyFailed")))
                      }}
                    >
                      <CopyIcon className="size-3" />
                      {t("panel.copyReason")}
                    </Button>
                  </div>
                </div>
              </details>
            </div>
          )}
          {missingPath && (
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
                  onClick={() => setOverrideCwd({ base: cwd ?? "", target: projectCwdOf(missingPath) })}
                >
                  {t("panel.openMainRepo", { name: projectName(projectCwdOf(missingPath)) })}
                </Button>
              )}
            </div>
          )}
          {!git && loading && (
            <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 animate-spin" />
              {t("common.loading")}
            </p>
          )}
          {git?.truncated && (
            <p className="rounded-xl bg-card px-3 py-2 text-xs text-warning">{t("panel.diffTruncated")}</p>
          )}
          {git && !git.repo && <p className="px-1 text-xs text-muted-foreground">{t("panel.notRepo")}</p>}
          {git?.repo && totalCount === 0 && (
            <p className="px-1 text-xs text-muted-foreground">{t("panel.noChanges")}</p>
          )}
          {git && git.staged.length > 0 && (
            <div className="space-y-1.5">
              <p className="px-1 text-xs text-muted-foreground">
                {t("panel.stagedChanges", { count: git.staged.length })}
              </p>
              <VirtualChunkList
                items={git.staged}
                scopeKey={`changes-staged:${activeCwd ?? ""}`}
                chunkSize={12}
                threshold={20}
                itemEstimatePx={46}
                listElement="ul"
                className="space-y-1.5"
                chunkClassName="space-y-1.5"
                renderChunk={(chunk) =>
                  chunk.map((f) => (
                    <FileRow
                      key={`staged:${f.path}`}
                      file={f}
                      device={device}
                      cwd={activeCwd}
                      defaultOpen={totalCount === 1}
                      onOpenPath={onOpenPath}
                    />
                  ))
                }
              />
            </div>
          )}
          {git && git.unstaged.length > 0 && (
            <div className="space-y-1.5">
              <p className="px-1 text-xs text-muted-foreground">
                {t("panel.unstagedChanges", { count: git.unstaged.length })}
              </p>
              <VirtualChunkList
                items={git.unstaged}
                scopeKey={`changes-unstaged:${activeCwd ?? ""}`}
                chunkSize={12}
                threshold={20}
                itemEstimatePx={46}
                listElement="ul"
                className="space-y-1.5"
                chunkClassName="space-y-1.5"
                renderChunk={(chunk) =>
                  chunk.map((f) => (
                    <FileRow
                      key={`unstaged:${f.path}`}
                      file={f}
                      device={device}
                      cwd={activeCwd}
                      defaultOpen={totalCount === 1}
                      onOpenPath={onOpenPath}
                    />
                  ))
                }
              />
            </div>
          )}
          {git && git.untracked.length > 0 && activeCwd && (
            <div className="space-y-1.5">
              <p className="px-1 text-xs text-muted-foreground">
                {t("panel.untrackedFiles", { count: git.untracked.length })}
              </p>
              <VirtualChunkList
                items={git.untracked}
                scopeKey={`changes-untracked:${activeCwd}`}
                chunkSize={12}
                threshold={20}
                itemEstimatePx={46}
                listElement="ul"
                className="space-y-1.5"
                chunkClassName="space-y-1.5"
                renderChunk={(chunk) =>
                  chunk.map((relPath) => (
                    <UntrackedRow
                      key={`untracked:${relPath}`}
                      tunnelManager={tunnelManager}
                      device={device}
                      cwd={activeCwd}
                      relPath={relPath}
                      refreshNonce={untrackedRefreshNonce}
                      onOpenPath={onOpenPath}
                    />
                  ))
                }
              />
            </div>
          )}
        </section>
      </div>
    </ScrollRootContext.Provider>
  )
}
