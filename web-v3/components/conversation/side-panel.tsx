"use client"

// The conversation's right side panel (client-experience-proposal §2.4; Effi Cloud's tool panel; v2 session tool
// sidebar): Overview (the agent's plan and the session's slots — task lists, artifacts, command logs, background
// tasks — opened on demand), Files (the conversation's directory, and files the thread points at), Changes (what this
// conversation's edits did, and the directory's uncommitted git diff) and Terminal (one in the conversation's
// directory). The page decides where it sits: beside the thread (≥ 1280), over it (768–1279) or in a bottom sheet
// (phones).
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  FileDiffIcon,
  FileTextIcon,
  FilesIcon,
  LayoutListIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react"

import { diffCounts, lineDiff } from "@/components/conversation/diff"
import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { TerminalView } from "@/components/terminal/terminal-view"
import { Button } from "@/components/ui/button"
import { CodeBlock, CodeBlockContent, CodeBlockLine } from "@/components/ui/code-block"
import { FileBrowser } from "@/components/workbench/file-browser"
import type { SlotSnapshot, SlotSummary } from "@/lib/aap/web-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { clientLabel } from "@/lib/terminal/label"
import { createMeshTerminalTransport } from "@/lib/terminal/mesh-transport"
import type { Control, DeviceRecord, Message, PlanPart, TerminalInfo, ToolPart } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { parseUnifiedDiff, type DiffFile, type DiffLine } from "@/lib/workbench/unified-diff"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export type PanelTab = "overview" | "files" | "diff" | "terminal"
export const PANEL_TABS: PanelTab[] = ["overview", "files", "diff", "terminal"]

const TAB_ICON: Record<PanelTab, typeof FilesIcon> = {
  overview: LayoutListIcon,
  files: FilesIcon,
  diff: FileDiffIcon,
  terminal: SquareTerminalIcon,
}

export function SidePanel({
  tunnelManager,
  device,
  sessionId,
  cwd,
  messages,
  control,
  tab,
  onTab,
  onClose,
  openFile,
  className,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  cwd?: string
  messages: Message[]
  control: Control | null
  tab: PanelTab
  onTab: (tab: PanelTab) => void
  onClose: () => void
  openFile?: { path: string; nonce: number } | null
  className?: string
}) {
  const { t } = useI18n()
  const label: Record<PanelTab, string> = {
    overview: t("panel.overview"),
    files: t("panel.files"),
    diff: t("panel.diff"),
    terminal: t("panel.terminal"),
  }
  // Terminals stay mounted once opened so switching tabs does not drop the attach.
  const [terminalSeen, setTerminalSeen] = useState(tab === "terminal")
  if (tab === "terminal" && !terminalSeen) setTerminalSeen(true)

  return (
    <aside className={cn("flex min-h-0 flex-col bg-background", className)}>
      <div className="flex shrink-0 items-center gap-1 px-3 pt-3 pb-2">
        <div role="tablist" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {PANEL_TABS.map((id) => {
            const Icon = TAB_ICON[id]
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                onClick={() => onTab(id)}
                className={cn(
                  "flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm text-muted-foreground transition-colors hover:text-foreground",
                  tab === id && "bg-secondary text-foreground"
                )}
              >
                <Icon className="size-3.5" />
                {label[id]}
              </button>
            )
          })}
        </div>
        <Button variant="ghost" size="icon-sm" aria-label={t("panel.close")} onClick={onClose}>
          <XIcon className="size-4" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-3 pb-3">
        {tab === "files" && (
          <FileBrowser
            tunnelManager={tunnelManager}
            device={device}
            initialPath={cwd}
            openFile={openFile}
            layout="stack"
            className="min-h-0 flex-1"
          />
        )}
        {tab === "diff" && (
          <ChangesTab
            tunnelManager={tunnelManager}
            device={device}
            cwd={cwd}
            messages={messages}
            sessionStatus={control?.state}
          />
        )}
        {terminalSeen && (
          <div className={cn("min-h-0 flex-1 flex-col", tab === "terminal" ? "flex" : "hidden")}>
            <ConversationTerminal tunnelManager={tunnelManager} device={device} sessionId={sessionId} cwd={cwd} />
          </div>
        )}
        {tab === "overview" && (
          <OverviewTab
            tunnelManager={tunnelManager}
            device={device}
            sessionId={sessionId}
            messages={messages}
            control={control}
          />
        )}
      </div>
    </aside>
  )
}

// ── Changes ───────────────────────────────────────────────────────────────────────────────────────────────────────

function DiffLines({ lines }: { lines: DiffLine[] }) {
  return (
    <CodeBlock size="sm" className="rounded-xl border-0 bg-background">
      <CodeBlockContent className="max-h-96 text-xs">
        {lines.map((l, i) =>
          l.kind === "hunk" ? (
            <CodeBlockLine key={i} className="text-muted-foreground">
              {l.text}
            </CodeBlockLine>
          ) : (
            <CodeBlockLine key={i} variant={l.kind === "add" ? "added" : l.kind === "del" ? "removed" : "default"}>
              {l.text}
            </CodeBlockLine>
          )
        )}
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

function FileRow({ file, defaultOpen }: { file: DiffFile; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(Boolean(defaultOpen))
  return (
    <li className="rounded-2xl bg-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-10 w-full min-w-0 items-center gap-2 px-3 text-left text-xs"
      >
        <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={file.path}>
          {file.path}
        </span>
        <Counts add={file.additions} del={file.deletions} />
      </button>
      {open && file.lines.length > 0 && (
        <div className="px-2 pb-2">
          <DiffLines lines={file.lines} />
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
      const looksUnified =
        !d.old_text &&
        (d.new_text.startsWith("diff --git") || d.new_text.startsWith("--- ") || d.new_text.includes("\n@@ "))
      if (looksUnified) {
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
        ...rows.map((r) => ({ kind: r.kind, text: r.text }) as DiffLine)
      )
      byPath.set(d.path, file)
    }
  }
  return [...byPath.values()]
}

function UntrackedRow({
  tunnelManager,
  device,
  cwd,
  relPath,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  cwd: string
  relPath: string
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const toggle = async () => {
    const next = !open
    setOpen(next)
    if (!next || content !== null || !tunnelManager || !device) return
    setLoading(true)
    setError(null)
    try {
      const fullPath = cwd.endsWith("/") || cwd.endsWith("\\") ? `${cwd}${relPath}` : `${cwd}/${relPath}`
      const res = await tunnelManager.readFile(device, fullPath, { maxBytes: 256 * 1024 })
      setContent(res.encoding === "base64" ? t("panel.binary") : res.content)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <li className="rounded-2xl bg-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => void toggle()}
        className="flex h-10 w-full min-w-0 items-center gap-2 px-3 text-left text-xs"
      >
        <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={relPath}>
          {relPath}
        </span>
        <span className="shrink-0 font-mono text-xs text-success">U</span>
      </button>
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
            <CodeBlock size="sm" className="rounded-xl border-0 bg-background">
              <CodeBlockContent className="max-h-72 text-xs">
                {(content ?? "").split("\n").map((line, idx) => (
                  <CodeBlockLine key={idx} variant="added">
                    {line}
                  </CodeBlockLine>
                ))}
              </CodeBlockContent>
            </CodeBlock>
          )}
        </div>
      )}
    </li>
  )
}

function ChangesTab({
  tunnelManager,
  device,
  cwd,
  messages,
  sessionStatus,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  cwd?: string
  messages: Message[]
  sessionStatus?: Control["state"]
}) {
  const { t } = useI18n()
  const edits = useMemo(() => conversationEdits(messages), [messages])
  const [git, setGit] = useState<{
    repo: boolean
    staged: DiffFile[]
    unstaged: DiffFile[]
    untracked: string[]
    truncated: boolean
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!tunnelManager || !device || !cwd || device.presence !== "online") return
    setLoading(true)
    setError(null)
    try {
      const [statusRes, unstagedRes, stagedRes] = await Promise.all([
        tunnelManager.gitStatus(device, cwd).catch(() => null),
        tunnelManager.gitDiff(device, cwd, { staged: false }),
        tunnelManager.gitDiff(device, cwd, { staged: true }).catch(() => ({
          is_repo: false,
          diff: "",
          truncated: false,
        })),
      ])
      const isRepo = Boolean(statusRes?.is_repo ?? unstagedRes.is_repo)
      const untracked = Array.isArray(statusRes?.untracked) ? statusRes.untracked : []
      setGit({
        repo: isRepo,
        staged: parseUnifiedDiff(stagedRes.diff ?? ""),
        unstaged: parseUnifiedDiff(unstagedRes.diff ?? ""),
        untracked,
        truncated: Boolean(unstagedRes.truncated || stagedRes.truncated),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [cwd, device, tunnelManager])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  const prevStatusRef = useRef<Control["state"] | undefined>(sessionStatus)
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = sessionStatus
    if (prev === "running" && sessionStatus === "idle") {
      void load()
    }
  }, [load, sessionStatus])

  const totalCount = (git?.staged.length ?? 0) + (git?.unstaged.length ?? 0) + (git?.untracked.length ?? 0)

  return (
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto">
      {edits.length > 0 && (
        <section className="space-y-2">
          <p className="px-1 text-xs font-medium text-muted-foreground">{t("panel.conversationEdits")}</p>
          <ul className="space-y-1.5">
            {edits.map((f) => (
              <FileRow key={f.path} file={f} />
            ))}
          </ul>
        </section>
      )}
      <section className="space-y-3">
        <div className="flex items-center gap-2 px-1">
          <p className="flex-1 text-xs font-medium text-muted-foreground">
            {totalCount > 0 ? t("panel.filesChanged", { count: totalCount }) : t("panel.workingTree")}
          </p>
          <Button variant="ghost" size="icon-xs" aria-label={t("panel.loadDiff")} onClick={() => void load()}>
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>
        {error && <p className="px-1 text-xs text-destructive">{error}</p>}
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
            <ul className="space-y-1.5">
              {git.staged.map((f) => (
                <FileRow key={`staged:${f.path}`} file={f} defaultOpen={totalCount === 1} />
              ))}
            </ul>
          </div>
        )}
        {git && git.unstaged.length > 0 && (
          <div className="space-y-1.5">
            <p className="px-1 text-xs text-muted-foreground">
              {t("panel.unstagedChanges", { count: git.unstaged.length })}
            </p>
            <ul className="space-y-1.5">
              {git.unstaged.map((f) => (
                <FileRow key={`unstaged:${f.path}`} file={f} defaultOpen={totalCount === 1} />
              ))}
            </ul>
          </div>
        )}
        {git && git.untracked.length > 0 && cwd && (
          <div className="space-y-1.5">
            <p className="px-1 text-xs text-muted-foreground">
              {t("panel.untrackedFiles", { count: git.untracked.length })}
            </p>
            <ul className="space-y-1.5">
              {git.untracked.map((relPath) => (
                <UntrackedRow
                  key={`untracked:${relPath}`}
                  tunnelManager={tunnelManager}
                  device={device}
                  cwd={cwd}
                  relPath={relPath}
                />
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  )
}

// ── Terminal ──────────────────────────────────────────────────────────────────────────────────────────────────────

const terminalKey = (deviceId: string, sessionId: string) => `aa-v3.conv-terminal.${deviceId}.${sessionId}`

/** One terminal in the conversation's directory: the one opened here before (if it still runs), or a new one. */
function ConversationTerminal({
  tunnelManager,
  device,
  sessionId,
  cwd,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  cwd?: string
}) {
  const { t } = useI18n()
  const [info, setInfo] = useState<TerminalInfo | null>(null)
  const [created, setCreated] = useState(false)
  const [exited, setExited] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [label] = useState(() => (typeof navigator === "undefined" ? "Web" : clientLabel(navigator.userAgent)))
  const transport = useMemo(
    () => (tunnelManager && device ? createMeshTerminalTransport(tunnelManager, device) : null),
    [device, tunnelManager]
  )

  // Re-attach the terminal this conversation used before, if it is still there.
  useEffect(() => {
    if (!tunnelManager || !device || device.presence !== "online") return
    let alive = true
    const saved = window.sessionStorage.getItem(terminalKey(device.id, sessionId))
    if (!saved) return
    void tunnelManager
      .listTerminals(device)
      .then((res) => {
        const found = res.terminals.find((x) => x.id === saved && x.running)
        if (alive && found) setInfo(found)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [device, sessionId, tunnelManager])

  const create = async () => {
    if (!tunnelManager || !device) return
    setBusy(true)
    setError(null)
    try {
      const term = await tunnelManager.createTerminal(device, cwd ? { cwd } : undefined)
      window.sessionStorage.setItem(terminalKey(device.id, sessionId), term.id)
      setExited(false)
      setCreated(true)
      setInfo(term)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const reopen = async () => {
    if (device) window.sessionStorage.removeItem(terminalKey(device.id, sessionId))
    setInfo(null)
    setExited(false)
    await create()
  }

  if (!device || device.presence !== "online") {
    return <p className="p-4 text-sm text-muted-foreground">{t("panel.offline")}</p>
  }
  if (!info || !transport) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <SquareTerminalIcon className="size-7 stroke-[1.5] text-muted-foreground" />
        <p className="text-xs text-muted-foreground">{t("panel.terminalHint")}</p>
        <Button size="sm" disabled={busy} onClick={() => void create()}>
          {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
          {t("devices.createTerminal")}
        </Button>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <TerminalView
        key={info.id}
        info={info}
        transport={transport}
        initialMode={created ? "control" : "view"}
        label={label}
        onExit={() => {
          window.sessionStorage.removeItem(terminalKey(device.id, sessionId))
          setExited(true)
        }}
        className="min-h-0 flex-1 [&>div:last-child]:min-h-0 [&>div:last-child]:flex-1"
      />
      {exited && (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-card px-3 py-2 text-xs text-muted-foreground">
          <span>{t("panel.terminalExited")}</span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void reopen()}>
            {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
            {t("panel.reopenTerminal")}
          </Button>
        </div>
      )}
    </div>
  )
}

// ── Plan ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function SlotCard({
  tunnelManager,
  device,
  sessionId,
  slot,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  slot: SlotSummary
}) {
  const { t } = useI18n()
  const [snap, setSnap] = useState<SlotSnapshot | null>(null)
  // Documents and logs open on demand: a session may hold dozens of artifacts and hundreds of task logs, and the
  // overview should stay a list of what exists until one is asked for.
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!tunnelManager || !device || device.presence !== "online") return
    const abort = new AbortController()
    let alive = true
    ;(async () => {
      try {
        for await (const ev of tunnelManager.watchSlot(device, sessionId, slot.id, abort.signal)) {
          if (!alive || abort.signal.aborted) break
          if (ev.type === "slot_snapshot") {
            setSnap(ev.snapshot)
          }
        }
      } catch {
        if (alive && !abort.signal.aborted) {
          const fallback = await tunnelManager.getSlot(device, sessionId, slot.id).catch(() => null)
          if (alive && fallback) setSnap(fallback)
        }
      }
    })()
    return () => {
      alive = false
      abort.abort()
    }
  }, [device, sessionId, slot.id, tunnelManager])

  if (!snap) {
    return (
      <section className="space-y-2">
        <p className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
          <LoaderCircleIcon className="size-3.5 animate-spin" />
          {slot.title}
        </p>
      </section>
    )
  }

  if (snap.kind === "checklist") {
    const doneCount = snap.entries.filter((e) => e.status === "completed").length
    return (
      <section className="space-y-2">
        <p className="px-1 text-xs font-medium text-muted-foreground tabular-nums">
          {slot.title} · {t("panel.planProgress", { done: doneCount, total: snap.entries.length })}
        </p>
        <ul className="space-y-1 rounded-2xl bg-card p-2">
          {snap.entries.map((e, i) => (
            <li key={e.id ?? i} className="flex items-start gap-2.5 rounded-xl px-2 py-1.5 text-sm">
              {e.status === "completed" ? (
                <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              ) : e.status === "in_progress" ? (
                <CircleDotIcon className="mt-0.5 size-4 shrink-0 text-foreground" />
              ) : (
                <CircleIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              )}
              <span
                className={cn(
                  "min-w-0 leading-relaxed",
                  e.status === "completed" && "text-muted-foreground line-through decoration-muted-foreground/40"
                )}
              >
                {e.text}
              </span>
            </li>
          ))}
        </ul>
      </section>
    )
  }

  if (snap.kind === "document") {
    return (
      <section className="space-y-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex h-9 w-full min-w-0 items-center gap-2 rounded-2xl bg-card px-3 text-left text-sm"
        >
          <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{slot.title || t("aap.planDocument")}</span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{slot.summary}</span>
          <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        </button>
        {open && (
          <div className="rounded-2xl bg-card px-4 py-3 text-sm">
            <Markdown size="compact">{snap.content}</Markdown>
          </div>
        )}
      </section>
    )
  }

  if (snap.kind === "log") {
    return (
      <section className="space-y-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex h-9 w-full min-w-0 items-center gap-2 rounded-2xl bg-card px-3 text-left text-sm"
        >
          {slot.status === "running" ? (
            <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : (
            <ScrollTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-xs">{slot.title || t("aap.slotLogs")}</span>
          {snap.exit_code != null && (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">exit {snap.exit_code}</span>
          )}
          <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        </button>
        {open && (
          <pre className="max-h-56 overflow-auto rounded-2xl bg-card p-3 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
            {snap.text}
          </pre>
        )}
      </section>
    )
  }

  return null
}

function SlotGroup({
  title,
  slots,
  tunnelManager,
  device,
  sessionId,
}: {
  title: string
  slots: SlotSummary[]
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
}) {
  if (slots.length === 0) return null
  return (
    <section className="space-y-2">
      <p className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        {title}
        <span className="tabular-nums text-muted-foreground/60">{slots.length}</span>
      </p>
      {slots.map((slot) => (
        <SlotCard key={slot.id} tunnelManager={tunnelManager} device={device} sessionId={sessionId} slot={slot} />
      ))}
    </section>
  )
}

function OverviewTab({
  tunnelManager,
  device,
  sessionId,
  messages,
  control,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  messages: Message[]
  control: Control | null
}) {
  const { t } = useI18n()
  const plan = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === "assistant" && m.parts[0].type === "plan") return m.parts[0] as PlanPart
    }
    return null
  }, [messages])
  const slots = control?.slots ?? []
  const checklists = useMemo(() => slots.filter((s) => s.kind === "checklist"), [slots])
  const documents = useMemo(() => slots.filter((s) => s.kind === "document"), [slots])
  const logs = useMemo(() => slots.filter((s) => s.kind === "log"), [slots])
  const background = control?.background ?? []
  const done = plan?.entries.filter((e) => e.status === "completed").length ?? 0
  const empty = !plan && checklists.length + documents.length + logs.length + background.length === 0
  return (
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto">
      {plan && (
        <section className="space-y-2">
          <p className="px-1 text-xs font-medium text-muted-foreground tabular-nums">
            {t("panel.planProgress", { done, total: plan.entries.length })}
          </p>
          <ul className="space-y-1 rounded-2xl bg-card p-2">
            {plan.entries.map((e, i) => (
              <li key={i} className="flex items-start gap-2.5 rounded-xl px-2 py-1.5 text-sm">
                {e.status === "completed" ? (
                  <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                ) : e.status === "in_progress" ? (
                  <CircleDotIcon className="mt-0.5 size-4 shrink-0 text-foreground" />
                ) : (
                  <CircleIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                )}
                <span
                  className={cn(
                    "min-w-0 leading-relaxed",
                    e.status === "completed" && "text-muted-foreground line-through decoration-muted-foreground/40"
                  )}
                >
                  {e.content}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <SlotGroup
        title={t("panel.tasks")}
        slots={checklists}
        tunnelManager={tunnelManager}
        device={device}
        sessionId={sessionId}
      />
      <SlotGroup
        title={t("panel.artifacts")}
        slots={documents}
        tunnelManager={tunnelManager}
        device={device}
        sessionId={sessionId}
      />
      <SlotGroup
        title={t("panel.taskLogs")}
        slots={logs}
        tunnelManager={tunnelManager}
        device={device}
        sessionId={sessionId}
      />
      {empty && <p className="px-1 pt-2 text-xs text-muted-foreground">{t("panel.noPlan")}</p>}
      {background.length > 0 && (
        <section className="space-y-2">
          <p className="px-1 text-xs font-medium text-muted-foreground">{t("panel.background")}</p>
          <ul className="space-y-1.5">
            {background.map((b) => (
              <li key={b.id} className="space-y-1 rounded-2xl bg-card px-3 py-2">
                <div className="flex items-center gap-2 text-xs">
                  {b.status === "running" ? (
                    <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                  ) : (
                    <CircleCheckIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate font-mono">{b.title}</span>
                  {b.exit_code != null && (
                    <span className="text-xs tabular-nums text-muted-foreground">exit {b.exit_code}</span>
                  )}
                </div>
                {b.output_tail && (
                  <pre className="max-h-32 overflow-auto rounded-xl bg-background p-2 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
                    {b.output_tail}
                  </pre>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
