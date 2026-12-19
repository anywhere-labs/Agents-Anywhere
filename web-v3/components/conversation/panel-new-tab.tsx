"use client"

// A blank panel tab: the side panel's "new tab" page. Like a browser's, it offers a search box, the views this
// conversation can open (files, changes, terminal) and — below them — what the session holds so far: the agent's plan,
// checklists, artifacts, command logs and background tasks. Tab kinds are the views; this page is the overview.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  BotIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  FileDiffIcon,
  FileTextIcon,
  FilesIcon,
  GitBranchIcon,
  GlobeIcon,
  LayoutListIcon,
  LoaderCircleIcon,
  MessageCircleQuestionMarkIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SearchIcon,
  SquareIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Markdown } from "@/components/conversation/markdown"
import { ChecklistEntriesList } from "@/components/conversation/todo-pill"
import { ScrollRootContext, VirtualChunkList } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { LocalFolderOpenButton } from "@/components/workbench/local-file-actions"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { useSlotWatch } from "@/lib/aap/use-slot-watch"
import { applySlotsWatchEvent, type SlotKind, type SlotSummary } from "@/lib/aap/web-client"
import { isUnsupportedSlotsMethodError, type DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { Control, DeviceRecord, Message } from "@/lib/types/v3"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { isTerminalStreamError } from "@/lib/platform/reconnect-policy"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import {
  browserTabOrdinal,
  isUrlLikeQuery,
  terminalTabOrdinal,
  type PanelTabSpec,
  type PanelViewKind,
} from "@/lib/workbench/panel-tabs"
import { readRecentFiles, type RecentFile } from "@/lib/workbench/recent-files"
import { devicePathBaseName, devicePathDirName, isAbsoluteDevicePath, resolveDevicePath } from "@/lib/workbench/tree"
import type { DiffFile } from "@/lib/workbench/unified-diff"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

interface GitOverview {
  branch: string | null
  clean: boolean
  staged: string[]
  modified: string[]
  untracked: string[]
  conflicted: string[]
}

const MAX_NEW_TAB_CACHE_ENTRIES = 32
const gitOverviewCache = new Map<string, GitOverview>()
const panelSlotsCache = new Map<string, SlotSummary[]>()

function writeBoundedCache<V>(cache: Map<string, V>, key: string, value: V) {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_NEW_TAB_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

export function PanelNewTab({
  tunnelManager,
  device,
  sessionId,
  cwd,
  messages,
  control,
  edits,
  tabs,
  activeTabId,
  currentTabId,
  active = true,
  onActivateTab,
  onCloseTab,
  onOpen,
  onOpenPath,
  onOpenSubagent,
  onOpenBrowserUrl,
  sideQuestions,
  className,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  cwd?: string
  messages: Message[]
  control: Control | null
  /** The files this conversation's tool calls changed. */
  edits?: readonly DiffFile[]
  /** The panel's tabs, so this page can list the others. */
  tabs: readonly PanelTabSpec[]
  activeTabId: string | null
  /** This new-tab page's own tab, left out of the list. */
  currentTabId: string | null
  /** Whether this tab is currently visible; hidden mounted tabs pause live RPC streams while keeping layout cached. */
  active?: boolean
  onActivateTab: (id: string) => void
  onCloseTab: (id: string) => void
  onOpen: (kind: "files" | "diff" | "terminal" | "browser" | "btw") => void
  onOpenPath: (path: string) => void
  onOpenSubagent?: (subagentId: string, title?: string) => void
  onOpenBrowserUrl?: (url: string) => void
  /** The session's agent takes side questions (`/btw`): offer their tab. */
  sideQuestions?: boolean
  className?: string
}) {
  const { t, locale } = useI18n()
  const workbench = useOptionalWorkbench()
  const isLocalDesktop = isDesktopLocalTarget({
    device,
    tunnelManager,
    isLocalDevice: workbench?.isLocalDevice,
  })
  const copyVal = (value: string) =>
    void navigator.clipboard
      ?.writeText(value)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))
  const [query, setQuery] = useState("")
  const q = query.trim()
  const urlLike = isUrlLikeQuery(q)
  const pathLike =
    !urlLike &&
    q !== "" &&
    (isAbsoluteDevicePath(q) || q.startsWith("./") || q.startsWith(".\\") || q.includes("/") || q.includes("\\"))
  const entries = [
    { kind: "files" as const, label: t("panel.files"), Icon: FilesIcon },
    { kind: "diff" as const, label: t("panel.diff"), Icon: FileDiffIcon },
    { kind: "terminal" as const, label: t("panel.terminal"), Icon: SquareTerminalIcon },
    { kind: "browser" as const, label: t("panel.browser"), Icon: GlobeIcon },
    ...(sideQuestions ? [{ kind: "btw" as const, label: t("panel.btw"), Icon: MessageCircleQuestionMarkIcon }] : []),
  ]
  const tabIcon = (kind: PanelViewKind) =>
    kind === "blank"
      ? LayoutListIcon
      : kind === "files"
        ? FilesIcon
        : kind === "diff"
          ? FileDiffIcon
          : kind === "terminal"
            ? SquareTerminalIcon
            : kind === "browser"
              ? GlobeIcon
              : kind === "subagent"
                ? BotIcon
                : kind === "btw"
                  ? MessageCircleQuestionMarkIcon
                  : FileTextIcon
  const tabLabel = (tab: PanelTabSpec): string => {
    if (tab.kind === "file") return tab.path ? (devicePathBaseName(tab.path) || tab.path) : t("panel.files")
    if (tab.kind === "subagent") return tab.title || t("conv.subagentFallback")
    if (tab.kind === "btw") return t("panel.btw")
    if (tab.kind === "browser") {
      if (tab.title) return tab.title
      if (tab.url) {
        try {
          return new URL(tab.url).host || tab.url
        } catch {
          return tab.url
        }
      }
      const ordinal = browserTabOrdinal(tabs, tab.id)
      return ordinal > 1 ? `${t("panel.browser")} ${ordinal}` : t("panel.browser")
    }
    if (tab.kind === "blank") return t("panel.newTab")
    if (tab.kind === "terminal") {
      const ordinal = terminalTabOrdinal(tabs, tab.id)
      return ordinal > 1 ? `${t("panel.terminal")} ${ordinal}` : t("panel.terminal")
    }
    return tab.kind === "files" ? t("panel.files") : t("panel.diff")
  }
  const matching = q && !pathLike && !urlLike ? entries.filter((e) => e.label.toLowerCase().includes(q.toLowerCase())) : entries

  const submit = () => {
    if (urlLike && onOpenBrowserUrl) onOpenBrowserUrl(q)
    else if (pathLike) onOpenPath(q)
    else if (matching[0]) onOpen(matching[0].kind)
  }

  // A real search over the conversation's directory: the device walks it and returns name matches (bounded there).
  const [hits, setHits] = useState<{ entries: { name: string; path: string; is_dir: boolean }[]; truncated: boolean } | null>(null)
  const [searching, setSearching] = useState(false)
  useEffect(() => {
    if (!q || pathLike || urlLike) {
      setHits(null)
      setSearching(false)
      return
    }
    if (!tunnelManager || !device || device.presence !== "online") {
      setHits(null)
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      setSearching(true)
      void tunnelManager
        .searchFiles(device, cwd ?? "~", q)
        .then((res) => {
          if (alive) setHits({ entries: res.entries.filter((e) => !e.is_dir), truncated: res.truncated })
        })
        .catch(() => {
          if (alive) setHits({ entries: [], truncated: false })
        })
        .finally(() => {
          if (alive) setSearching(false)
        })
    }, 250)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [cwd, device, pathLike, q, tunnelManager, urlLike])

  const recent: RecentFile[] = useMemo(
    () => (device ? readRecentFiles(device.id, sessionId) : []),
    // Re-read synchronously when switching back to this mounted tab so newly opened files appear on frame 0.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [active, device, sessionId]
  )
  const gitKey = device && cwd ? `${device.id}|${cwd}` : null
  const [gitState, setGitState] = useState<{ key: string; data: GitOverview } | null>(() => {
    const cached = gitKey ? gitOverviewCache.get(gitKey) : undefined
    return gitKey && cached ? { key: gitKey, data: cached } : null
  })
  const git = gitKey ? (gitState?.key === gitKey ? gitState.data : (gitOverviewCache.get(gitKey) ?? null)) : null
  useEffect(() => {
    if (!active || !gitKey || !tunnelManager || !device || device.presence !== "online" || !cwd) return
    let alive = true
    void tunnelManager
      .gitStatus(device, cwd)
      .then((res) => {
        if (!alive) return
        if (!res.is_repo) {
          gitOverviewCache.delete(gitKey)
          setGitState((prev) => (prev?.key === gitKey ? null : prev))
          return
        }
        const next: GitOverview = {
          branch: res.branch,
          clean: res.clean,
          staged: res.staged ?? [],
          modified: res.modified ?? [],
          untracked: res.untracked ?? [],
          conflicted: res.conflicted ?? [],
        }
        writeBoundedCache(gitOverviewCache, gitKey, next)
        setGitState({ key: gitKey, data: next })
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [active, cwd, device, gitKey, tunnelManager])

  const scrollRef = useRef<HTMLDivElement>(null)
  const getScrollRoot = useCallback(() => scrollRef.current, [])

  return (
    <ScrollRootContext.Provider value={getScrollRoot}>
      <div
        ref={scrollRef}
        className={cn("flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] px-3 pt-1.5 pb-4", className)}
      >
      <label className="relative block shrink-0">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === "Enter") {
              e.preventDefault()
              submit()
            } else if (e.key === "Escape") {
              setQuery("")
            }
          }}
          placeholder={t("panel.searchPlaceholder")}
          aria-label={t("panel.searchPlaceholder")}
          spellCheck={false}
          className="h-9 w-full rounded-full bg-secondary/50 pr-3 pl-9 text-sm outline-none placeholder:text-muted-foreground focus-visible:bg-secondary/70 focus-visible:ring-2 focus-visible:ring-ring/25"
        />
      </label>

      {q === "" ? (
        // Shortcuts, like a browser's new-tab page: the views this panel can show.
        <section
          className={cn(
            "grid shrink-0 gap-2 @max-[23rem]/panel:grid-cols-1 @max-[23rem]/panel:gap-1.5",
            entries.length >= 5
              ? "grid-cols-2 @min-[26rem]/panel:grid-cols-3 @min-[36rem]/panel:grid-cols-5"
              : entries.length >= 4
                ? "grid-cols-2 @min-[26rem]/panel:grid-cols-4"
                : "grid-cols-3"
          )}
        >
          {entries.map(({ kind, label, Icon }) => (
            <button
              key={kind}
              type="button"
              onClick={() => onOpen(kind)}
              className="flex min-w-0 flex-col items-center justify-center gap-2 rounded-2xl bg-card py-4 text-sm text-foreground transition-colors hover:bg-secondary/60 focus-visible:bg-secondary/60 focus-visible:outline-none @max-[23rem]/panel:flex-row @max-[23rem]/panel:justify-start @max-[23rem]/panel:gap-2.5 @max-[23rem]/panel:px-3.5 @max-[23rem]/panel:py-2.5"
            >
              <Icon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
              <span className="max-w-full truncate">{label}</span>
            </button>
          ))}
        </section>
      ) : (
        <section className="shrink-0">
          <p className="px-3.5 pt-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground">
            {t("panel.openGroup")}
          </p>
          <ul className="divide-y divide-border/60">
            {urlLike && onOpenBrowserUrl && (
              <li>
                <EntryRow Icon={GlobeIcon} label={t("panel.openUrl", { url: q })} onClick={() => onOpenBrowserUrl(q)} mono />
              </li>
            )}
            {pathLike && (
              <li>
                <EntryRow Icon={FilesIcon} label={t("panel.openPath", { path: q })} onClick={() => onOpenPath(q)} mono />
              </li>
            )}
            {matching.map(({ kind, label, Icon }) => (
              <li key={kind}>
                <EntryRow Icon={Icon} label={label} onClick={() => onOpen(kind)} />
              </li>
            ))}
            {matching.length === 0 && !pathLike && !urlLike && (
              <li className="px-3.5 py-2.5 text-xs text-muted-foreground">{t("panel.nothingMatches")}</li>
            )}
          </ul>
        </section>
      )}

      {q !== "" && !pathLike && !urlLike && (
        <section className="shrink-0">
          <p className="flex items-center gap-1.5 px-3.5 pt-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground">
            {t("panel.files")}
            {searching ? (
              <LoaderCircleIcon className="size-3 animate-spin" />
            ) : (
              hits && <span className="tabular-nums text-muted-foreground/60">{hits.entries.length}{hits.truncated ? "+" : ""}</span>
            )}
          </p>
          {hits && hits.entries.length > 0 ? (
            <VirtualChunkList
              items={hits.entries}
              scopeKey={`panel-search:${q}`}
              chunkSize={16}
              threshold={20}
              itemEstimatePx={36}
              listElement="ul"
              className="divide-y divide-border/60"
              chunkClassName="divide-y divide-border/60"
              renderChunk={(chunk) =>
                chunk.map((hit) => {
                  const dir = devicePathDirName(hit.path) || hit.path
                  return (
                    <li
                      key={hit.path}
                      onContextMenu={(e) =>
                        openLocalPathContextMenu(e, {
                          path: hit.path,
                          kind: "file",
                          isLocal: isLocalDesktop,
                          t,
                          buildEntries: (localEntries) => [
                            {
                              id: "open",
                              label: t("contextMenu.openFile"),
                              icon: "file",
                              onSelect: () => onOpenPath(hit.path),
                            },
                            ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
                            { type: "separator" },
                            {
                              id: "copy-path",
                              label: t("panel.copyPath"),
                              icon: "copy",
                              onSelect: () => copyVal(hit.path),
                            },
                            {
                              id: "copy-name",
                              label: t("panel.copyName"),
                              icon: "copy",
                              onSelect: () => copyVal(hit.name),
                            },
                          ],
                        })
                      }
                    >
                      <button
                        type="button"
                        onClick={() => onOpenPath(hit.path)}
                        title={hit.path}
                        className="flex h-9 w-full min-w-0 items-center gap-2 px-1 text-left text-sm transition-colors hover:bg-surface-hover/60 focus-visible:bg-surface-hover/60 focus-visible:outline-none"
                      >
                        <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="shrink-0 max-w-[55%] truncate font-mono">{hit.name}</span>
                        <span className="min-w-0 flex-1 truncate text-right text-[10px] text-muted-foreground/70">{dir}</span>
                      </button>
                    </li>
                  )
                })
              }
            />
          ) : !searching && hits && hits.entries.length === 0 ? (
            <ul className="divide-y divide-border/60">
              <li className="px-3.5 py-2.5 text-xs text-muted-foreground">{t("panel.nothingMatches")}</li>
            </ul>
          ) : null}
        </section>
      )}

      {tabs.some((tab) => tab.id !== currentTabId) && (
        <section className="space-y-1">
          <p className="px-1 text-xs font-medium text-muted-foreground">{t("panel.openTabs")}</p>
          <ul className="flex flex-col divide-y divide-border/60">
            {tabs
              .filter((tab) => tab.id !== currentTabId)
              .slice(0, 6)
              .map((tab) => {
                const Icon = tabIcon(tab.kind)
                return (
                  <li
                    key={tab.id}
                    className="group/row"
                    onContextMenu={(e) => {
                      const localTabPath = tab.kind === "file" ? tab.path : tab.kind === "files" ? cwd : undefined
                      const localTabKind = tab.kind === "files" ? ("folder" as const) : ("file" as const)
                      openLocalPathContextMenu(e, {
                        path: localTabPath,
                        kind: localTabKind,
                        isLocal: isLocalDesktop && Boolean(localTabPath),
                        t,
                        buildEntries: (localEntries) => [
                          {
                            id: "activate",
                            label: t("drive.open"),
                            icon: "folder-open",
                            onSelect: () => onActivateTab(tab.id),
                          },
                          ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
                          ...(tab.kind === "file" && tab.path
                            ? [
                                { type: "separator" as const },
                                {
                                  id: "copy-path",
                                  label: t("panel.copyPath"),
                                  icon: "copy" as const,
                                  onSelect: () => {
                                    if (tab.path) copyVal(tab.path)
                                  },
                                },
                              ]
                            : []),
                          ...(tab.kind === "browser" && tab.url
                            ? [
                                {
                                  id: "copy-url",
                                  label: t("panel.copyUrl"),
                                  icon: "link" as const,
                                  onSelect: () => {
                                    if (tab.url) copyVal(tab.url)
                                  },
                                },
                              ]
                            : []),
                          { type: "separator" },
                          {
                            id: "close",
                            label: t("panel.closeTab"),
                            icon: "x",
                            onSelect: () => onCloseTab(tab.id),
                          },
                        ],
                      })
                    }}
                  >
                    <div
                      data-active={tab.id === activeTabId || undefined}
                      className="flex h-9 items-center transition-colors hover:bg-surface-hover/60 data-active:bg-secondary/30"
                    >
                      <button
                        type="button"
                        onClick={() => onActivateTab(tab.id)}
                        onAuxClick={(e) => {
                          if (e.button === 1) {
                            e.preventDefault()
                            onCloseTab(tab.id)
                          }
                        }}
                        onMouseDown={(e) => {
                          if (e.button === 1) e.preventDefault()
                        }}
                        className="flex h-9 min-w-0 flex-1 items-center gap-2 px-1 text-left text-sm outline-none focus-visible:bg-surface-hover/60"
                      >
                        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{tabLabel(tab)}</span>
                        {tab.id === activeTabId && <span aria-hidden className="size-1 shrink-0 rounded-full bg-foreground/50" />}
                      </button>
                      <button
                        type="button"
                        aria-label={t("panel.closeTab")}
                        onClick={() => onCloseTab(tab.id)}
                        className="mr-1 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 hover:bg-background/70 hover:text-foreground focus-visible:opacity-100"
                      >
                        <XIcon className="size-3" />
                      </button>
                    </div>
                  </li>
                )
              })}
          </ul>
        </section>
      )}

      {recent.length > 0 && (
        <section className="space-y-1">
          <p className="px-1 text-xs font-medium text-muted-foreground">{t("panel.recentFiles")}</p>
          <ul className="flex flex-col divide-y divide-border/60">
            {recent.slice(0, 6).map((f) => {
              const name = devicePathBaseName(f.path) || f.path
              const dir = devicePathDirName(f.path) || f.path
              return (
                <li
                  key={f.path}
                  onContextMenu={(e) =>
                    openLocalPathContextMenu(e, {
                      path: f.path,
                      kind: "file",
                      isLocal: isLocalDesktop,
                      t,
                      buildEntries: (localEntries) => [
                        {
                          id: "open",
                          label: t("contextMenu.openFile"),
                          icon: "file",
                          onSelect: () => onOpenPath(f.path),
                        },
                        ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
                        { type: "separator" },
                        {
                          id: "copy-path",
                          label: t("panel.copyPath"),
                          icon: "copy",
                          onSelect: () => copyVal(f.path),
                        },
                        {
                          id: "copy-name",
                          label: t("panel.copyName"),
                          icon: "copy",
                          onSelect: () => copyVal(name),
                        },
                      ],
                    })
                  }
                >
                  <button
                    type="button"
                    onClick={() => onOpenPath(f.path)}
                    title={f.path}
                    className="flex h-9 w-full min-w-0 items-center gap-2 px-1 text-left text-sm transition-colors hover:bg-surface-hover/60 focus-visible:bg-surface-hover/60 focus-visible:outline-none"
                  >
                    <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="shrink-0 max-w-[55%] truncate font-mono">{name}</span>
                    <span className="min-w-0 flex-1 truncate text-right text-[10px] text-muted-foreground/70">{dir}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {cwd && (
        <section
          data-slot="panel-new-tab-cwd"
          className="flex min-w-0 items-center justify-between gap-2 px-1"
          onContextMenu={(e) =>
            openLocalPathContextMenu(e, {
              path: cwd,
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
                  onSelect: () => copyVal(cwd),
                },
              ],
            })
          }
        >
          <p className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground/75" title={cwd}>
            {cwd}
          </p>
          {isLocalDesktop && (
            <LocalFolderOpenButton
              path={cwd}
              variant="pill"
              label={t("localFile.openInFileManager")}
            />
          )}
        </section>
      )}

      {git && (
        <section className="space-y-1">
          <p className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
            <GitBranchIcon className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{git.branch ?? "git"}</span>
            {!git.clean && (
              <span className="tabular-nums text-muted-foreground/60">
                {git.staged.length + git.modified.length + git.untracked.length + git.conflicted.length}
              </span>
            )}
          </p>
          {git.clean ? (
            <p className="px-2 text-xs text-muted-foreground/70">{t("panel.noChanges")}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border/60">
              {[
                ...git.conflicted.map((p) => ["!", p] as const),
                ...git.staged.map((p) => ["S", p] as const),
                ...git.modified.map((p) => ["M", p] as const),
                ...git.untracked.map((p) => ["U", p] as const),
              ]
                .slice(0, 6)
                .map(([flag, filePath]) => {
                  const fullPath = resolveDevicePath(filePath, cwd)
                  const name = devicePathBaseName(filePath) || filePath
                  return (
                    <li
                      key={`${flag}:${filePath}`}
                      onContextMenu={(e) =>
                        openLocalPathContextMenu(e, {
                          path: fullPath,
                          kind: "file",
                          isLocal: isLocalDesktop,
                          t,
                          buildEntries: (localEntries) => [
                            {
                              id: "open-in-tab",
                              label: t("panel.openInTab"),
                              icon: "external-link",
                              onSelect: () => onOpenPath(fullPath),
                            },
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
                              onSelect: () => copyVal(name),
                            },
                          ],
                        })
                      }
                    >
                      <button
                        type="button"
                        onClick={() => onOpen("diff")}
                        title={filePath}
                        className="flex h-9 w-full min-w-0 items-center gap-2 px-1 text-left text-sm transition-colors hover:bg-surface-hover/60 focus-visible:bg-surface-hover/60 focus-visible:outline-none"
                      >
                        <span className="w-3 shrink-0 text-center font-mono text-[10px] text-muted-foreground">
                          {flag}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono">{filePath}</span>
                      </button>
                    </li>
                  )
                })}
            </ul>
          )}
        </section>
      )}

      {edits && edits.length > 0 && (
        <section className="space-y-1.5">
          <p className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
            {t("panel.conversationEdits")}
            <span className="tabular-nums text-muted-foreground/60">{edits.length}</span>
          </p>
          <ul className="flex flex-col divide-y divide-border/60">
            {edits.slice(0, 6).map((f) => {
              const fullPath = resolveDevicePath(f.path, cwd)
              const name = devicePathBaseName(f.path) || f.path
              return (
                <li
                  key={f.path}
                  onContextMenu={(e) =>
                    openLocalPathContextMenu(e, {
                      path: fullPath,
                      kind: "file",
                      isLocal: isLocalDesktop,
                      t,
                      buildEntries: (localEntries) => [
                        {
                          id: "open-in-tab",
                          label: t("panel.openInTab"),
                          icon: "external-link",
                          onSelect: () => onOpenPath(fullPath),
                        },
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
                          onSelect: () => copyVal(name),
                        },
                      ],
                    })
                  }
                >
                  <button
                    type="button"
                    onClick={() => onOpen("diff")}
                    title={f.path}
                    className="flex h-9 w-full min-w-0 items-center gap-2 px-1 text-left text-sm transition-colors hover:bg-surface-hover/60 focus-visible:bg-surface-hover/60 focus-visible:outline-none"
                  >
                    <FileDiffIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-mono">{f.path}</span>
                    <span className="shrink-0 font-mono tabular-nums">
                      <span className="text-success">+{f.additions}</span>{" "}
                      <span className="text-destructive">−{f.deletions}</span>
                    </span>
                  </button>
                </li>
              )
            })}
            {edits.length > 6 && (
              <li className="px-1 py-2 text-xs text-muted-foreground">
                {t("panel.moreChangedFiles", { count: edits.length - 6 })}
              </li>
            )}
          </ul>
        </section>
      )}

      <SessionOverview
        tunnelManager={tunnelManager}
        device={device}
        sessionId={sessionId}
        messages={messages}
        control={control}
        active={active}
        onOpenSubagent={onOpenSubagent}
      />
      </div>
    </ScrollRootContext.Provider>
  )
}

function EntryRow({
  Icon,
  label,
  onClick,
  mono,
}: {
  Icon: typeof FilesIcon
  label: string
  onClick: () => void
  mono?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-9 w-full min-w-0 items-center gap-2 px-1 text-left text-sm text-foreground transition-colors hover:bg-secondary/50 focus-visible:bg-secondary/50 focus-visible:outline-none"
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className={cn("min-w-0 flex-1 truncate", mono && "font-mono text-xs")}>{label}</span>
    </button>
  )
}

const PANEL_SLOT_KINDS: SlotKind[] = ["document", "checklist", "log"]
const PANEL_SLOTS_HEALTHY_RESET_MS = 10_000
const PANEL_SLOTS_RECOVERED_MS = 1_600

function SessionOverview({
  tunnelManager,
  device,
  sessionId,
  messages,
  control,
  active,
  onOpenSubagent,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  messages: Message[]
  control: Control | null
  active: boolean
  onOpenSubagent?: (subagentId: string, title?: string) => void
}) {
  const { t } = useI18n()
  const [reloadNonce, setReloadNonce] = useState(0)
  const slotsOnline = device?.presence === "online"
  const cachedSlotsKey = device && sessionId ? `${device.id}|${sessionId}` : null
  const slotsKey = tunnelManager && device && slotsOnline && sessionId ? `${device.id}|${sessionId}` : null
  const [panelSlotsState, setPanelSlotsState] = useState<{
    key: string
    slots: SlotSummary[]
    error: string | null
    reconnecting: boolean
    attempt: number
  }>(() => {
    const cached = cachedSlotsKey ? panelSlotsCache.get(cachedSlotsKey) : undefined
    return {
      key: cached && cachedSlotsKey ? cachedSlotsKey : "",
      slots: cached ?? [],
      error: null,
      reconnecting: false,
      attempt: 0,
    }
  })
  const [reconnectedFlash, setReconnectedFlash] = useState(false)
  const hadSlotErrorRef = useRef(false)

  // Non-inline slots (`document`, `checklist`, `log`) are omitted from the main conversation stream
  // and subscribed live here ONLY while this side-panel overview tab is active, with automatic backoff reconnect.
  useEffect(() => {
    if (!active || !slotsKey || !tunnelManager || !device) return
    const abort = new AbortController()
    let current: SlotSummary[] = panelSlotsCache.get(slotsKey) ?? []
    let attempt = 0
    let recoveredTimer: number | null = null

    void (async () => {
      while (!abort.signal.aborted) {
        const startedAt = Date.now()
        try {
          for await (const ev of tunnelManager.watchSessionSlots(device, sessionId, PANEL_SLOT_KINDS, abort.signal)) {
            if (abort.signal.aborted) break
            if (Date.now() - startedAt >= PANEL_SLOTS_HEALTHY_RESET_MS) {
              attempt = 0
            }
            current = applySlotsWatchEvent(current, ev)
            writeBoundedCache(panelSlotsCache, slotsKey, current)
            setPanelSlotsState({ key: slotsKey, slots: current, error: null, reconnecting: false, attempt: 0 })
            if (hadSlotErrorRef.current) {
              hadSlotErrorRef.current = false
              setReconnectedFlash(true)
              if (recoveredTimer !== null) window.clearTimeout(recoveredTimer)
              recoveredTimer = window.setTimeout(() => setReconnectedFlash(false), PANEL_SLOTS_RECOVERED_MS)
            }
          }
          if (abort.signal.aborted) return
          // Stream ended unexpectedly while session overview is mounted: retry with backoff.
          hadSlotErrorRef.current = true
          attempt += 1
          setPanelSlotsState((prev) => ({
            key: slotsKey,
            slots: prev.key === slotsKey ? prev.slots : current,
            error: null,
            reconnecting: true,
            attempt,
          }))
          const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 20_000), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        } catch (err) {
          if (abort.signal.aborted) return
          if (isUnsupportedSlotsMethodError(err)) {
            setPanelSlotsState((prev) => ({
              key: slotsKey,
              slots: prev.key === slotsKey ? prev.slots : current,
              error: null,
              reconnecting: false,
              attempt: 0,
            }))
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          if (isTerminalStreamError(err)) {
            setPanelSlotsState((prev) => ({
              key: slotsKey,
              slots: prev.key === slotsKey ? prev.slots : current,
              error: msg,
              reconnecting: false,
              attempt: 0,
            }))
            return
          }
          hadSlotErrorRef.current = true
          if (Date.now() - startedAt >= PANEL_SLOTS_HEALTHY_RESET_MS) {
            attempt = 0
          }
          attempt += 1
          setPanelSlotsState((prev) => ({
            key: slotsKey,
            slots: prev.key === slotsKey ? prev.slots : current,
            error: msg,
            reconnecting: true,
            attempt,
          }))
          const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 20_000), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      }
    })()

    return () => {
      abort.abort()
      if (recoveredTimer !== null) window.clearTimeout(recoveredTimer)
    }
  }, [active, device, reloadNonce, sessionId, slotsKey, tunnelManager])

  const plan = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === "assistant" && m.parts[0]?.type === "plan") {
        return m.parts[0].entries.length ? m.parts[0] : null
      }
    }
    return null
  }, [messages])

  const activePanelState = cachedSlotsKey && panelSlotsState.key === cachedSlotsKey ? panelSlotsState : null
  const cachedSlots = cachedSlotsKey ? panelSlotsCache.get(cachedSlotsKey) : undefined
  const slots = useMemo(() => {
    const base = control?.slots ?? []
    const extra = activePanelState?.slots ?? cachedSlots ?? []
    if (extra.length === 0) return base
    const byId = new Map<string, SlotSummary>()
    for (const s of base) byId.set(s.id, s)
    for (const s of extra) byId.set(s.id, s)
    return [...byId.values()]
  }, [activePanelState?.slots, cachedSlots, control?.slots])
  const slotsError = activePanelState?.error ?? null
  const slotsReconnecting = Boolean(activePanelState?.reconnecting)
  const slotsAttempt = activePanelState?.attempt ?? 0

  const slotStatusItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!active) return []
    if (slotsReconnecting) {
      return [
        {
          id: "panel-slots-reconnecting",
          tone: "info",
          icon: "reconnecting",
          label: t("statusCapsule.panelSlotsReconnecting"),
          detail:
            slotsAttempt > 0
              ? t("statusCapsule.reconnectingAttempt", { attempt: slotsAttempt })
              : undefined,
          technicalDetail: slotsError ?? undefined,
          action: {
            label: t("statusCapsule.retryNow"),
            onClick: () => setReloadNonce((n) => n + 1),
          },
        },
      ]
    }
    if (slotsError) {
      return [
        {
          id: "panel-slots-error",
          tone: "danger",
          icon: "danger",
          label: t("statusCapsule.panelSlotsError"),
          technicalDetail: slotsError,
          action: {
            label: t("statusCapsule.retryNow"),
            onClick: () => setReloadNonce((n) => n + 1),
          },
        },
      ]
    }
    if (reconnectedFlash) {
      return [
        {
          id: "panel-slots-reconnected",
          tone: "success",
          icon: "reconnected",
          label: t("statusCapsule.reconnected"),
        },
      ]
    }
    return []
  }, [active, reconnectedFlash, slotsAttempt, slotsError, slotsReconnecting, t])

  useStatusCapsuleNotice("panel-slots", slotStatusItems, 70)

  const timelines = useMemo(() => slots.filter((s) => s.kind === "timeline"), [slots])
  const checklists = useMemo(() => slots.filter((s) => s.kind === "checklist"), [slots])
  const documents = useMemo(() => slots.filter((s) => s.kind === "document"), [slots])
  const logs = useMemo(() => slots.filter((s) => s.kind === "log"), [slots])
  const background = control?.background ?? []
  const done = plan?.entries.filter((e) => e.status === "completed").length ?? 0

  if (!plan && slots.length === 0 && background.length === 0) return null

  return (
    <>
      {plan && (
        <section className="space-y-1.5">
          <p className="px-1 text-xs font-medium text-muted-foreground tabular-nums">
            {t("panel.planProgress", { done, total: plan.entries.length })}
          </p>
          <VirtualChunkList
            items={plan.entries}
            scopeKey={`overview-plan:${sessionId}`}
            chunkSize={12}
            threshold={16}
            itemEstimatePx={36}
            listElement="ul"
            className="flex flex-col divide-y divide-border/60"
            chunkClassName="flex flex-col divide-y divide-border/60"
            isItemPinned={(e) => e.status === "in_progress"}
            renderChunk={(chunk, startIdx) =>
              chunk.map((e, offset) => (
                <li key={startIdx + offset} className="flex items-start gap-2 px-1 py-2 text-sm">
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
              ))
            }
          />
        </section>
      )}
      {timelines.length > 0 && onOpenSubagent && (
        <section className="space-y-1.5">
          <p className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
            {t("panel.subagents")}
            <span className="tabular-nums text-muted-foreground/60">{timelines.length}</span>
          </p>
          <VirtualChunkList
            items={timelines}
            scopeKey={`overview-subagents:${sessionId}`}
            chunkSize={12}
            threshold={16}
            itemEstimatePx={36}
            listElement="ul"
            className="flex flex-col divide-y divide-border/60"
            chunkClassName="flex flex-col divide-y divide-border/60"
            isItemPinned={(slot) => slot.status === "running"}
            renderChunk={(chunk) =>
              chunk.map((slot) => (
                <li key={slot.id}>
                  <button
                    type="button"
                    onClick={() => onOpenSubagent(slot.id, slot.title || undefined)}
                    className="flex h-9 w-full min-w-0 items-center gap-2 px-1 text-left text-sm transition-colors hover:bg-surface-hover/60 focus-visible:bg-surface-hover/60 focus-visible:outline-none"
                  >
                    {slot.status === "running" ? (
                      <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                    ) : (
                      <BotIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{slot.title || t("conv.subagentFallback")}</span>
                    {slot.summary && (
                      <span className="max-w-[40%] shrink-0 truncate text-xs text-muted-foreground tabular-nums">
                        {slot.summary}
                      </span>
                    )}
                    <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  </button>
                </li>
              ))
            }
          />
        </section>
      )}
      <SlotGroup title={t("panel.tasks")} slots={checklists} tunnelManager={tunnelManager} device={device} sessionId={sessionId} active={active} />
      <SlotGroup title={t("panel.artifacts")} slots={documents} tunnelManager={tunnelManager} device={device} sessionId={sessionId} active={active} />
      {background.length > 0 && (
        <section className="space-y-1.5">
          <p className="px-1 text-xs font-medium text-muted-foreground">{t("panel.background")}</p>
          <VirtualChunkList
            items={background}
            scopeKey={`overview-bg:${sessionId}`}
            chunkSize={12}
            threshold={16}
            itemEstimatePx={44}
            listElement="ul"
            className="flex flex-col divide-y divide-border/60"
            chunkClassName="flex flex-col divide-y divide-border/60"
            isItemPinned={(b) => b.status === "running"}
            renderChunk={(chunk) =>
              chunk.map((b) => (
                <li key={b.id} className="space-y-1.5 px-1 py-2">
                  <div className="flex items-center gap-2 text-sm">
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
                    <pre className="max-h-32 overflow-auto rounded-xl bg-card p-2 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
                      {b.output_tail}
                    </pre>
                  )}
                </li>
              ))
            }
          />
        </section>
      )}
      <SlotGroup title={t("panel.taskLogs")} slots={logs} tunnelManager={tunnelManager} device={device} sessionId={sessionId} active={active} />
    </>
  )
}

function SlotCard({
  tunnelManager,
  device,
  sessionId,
  slot,
  active,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  slot: SlotSummary
  active: boolean
}) {
  const { t } = useI18n()
  // Documents and logs open strictly on demand: a session may hold dozens of artifacts and command logs, so
  // collapsed rows render straight from `slot` summary without opening concurrent watchSlot streams.
  const [open, setOpen] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const [stopping, setStopping] = useState(false)
  const isChecklist = slot.kind === "checklist"

  useEffect(() => {
    if (slot.status !== "running") setStopping(false)
  }, [slot.id, slot.status])

  const canStopLog =
    slot.kind === "log" &&
    slot.status === "running" &&
    Boolean(slot.capabilities?.interrupt?.available) &&
    Boolean(tunnelManager && device && device.presence === "online")

  const handleStopLog = useCallback(() => {
    if (!tunnelManager || !device || stopping) return
    setStopping(true)
    void tunnelManager
      .stopSlot(device, sessionId, slot.id)
      .catch((err: unknown) => {
        setStopping(false)
        const msg = err instanceof Error ? err.message : String(err)
        toast.error(t("panel.stopTaskFailed", { error: msg }))
      })
  }, [device, sessionId, slot.id, stopping, t, tunnelManager])

  const watchSlotFn = useMemo(
    () =>
      tunnelManager && device && device.presence === "online"
        ? (id: string, signal?: AbortSignal) => tunnelManager.watchSlot(device, sessionId, id, signal)
        : undefined,
    [device, sessionId, tunnelManager]
  )
  const getSlotFn = useMemo(
    () =>
      tunnelManager && device && device.presence === "online"
        ? (id: string) => tunnelManager.getSlot(device, sessionId, id)
        : undefined,
    [device, sessionId, tunnelManager]
  )
  const { snapshot: snap, loaded, error: slotError } = useSlotWatch({
    slotId: slot.id,
    enabled: active && Boolean(watchSlotFn) && (isChecklist || open),
    preserveWhileDisabled: true,
    watchSlot: watchSlotFn,
    getSlot: getSlotFn,
    resetKey: `${device?.id ?? ""}:${sessionId}:${retryNonce}`,
  })

  if (isChecklist) {
    if (!snap) {
      if (slotError) {
        return (
          <div className="flex h-9 items-center gap-2 px-1 text-xs text-muted-foreground">
            <CircleAlertIcon className="size-3.5 shrink-0 text-destructive" />
            <span className="min-w-0 flex-1 truncate">{slot.title}</span>
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-foreground hover:bg-surface-hover"
            >
              <RefreshCwIcon className="size-3" />
              {t("wb.retry")}
            </button>
          </div>
        )
      }
      return (
        <div className="flex h-9 items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
          <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" />
          <span className="min-w-0 truncate">{slot.title}</span>
        </div>
      )
    }
    if (snap.kind !== "checklist") return null
    const doneCount = snap.entries.filter((e) => e.status === "completed").length
    return (
      <div className="space-y-1.5">
        <p className="px-1 text-xs font-medium text-muted-foreground tabular-nums">
          {slot.title} · {snap.entries.length
            ? t("panel.planProgress", { done: doneCount, total: snap.entries.length })
            : t("panel.slotEmpty")}
        </p>
        <ChecklistEntriesList entries={snap.entries} />
      </div>
    )
  }

  if (slot.kind === "document") {
    return (
      <li>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex h-9 w-full min-w-0 items-center gap-2 px-1 text-left text-sm transition-colors hover:bg-surface-hover/60 focus-visible:bg-surface-hover/60 focus-visible:outline-none"
        >
          <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{slot.title || t("aap.planDocument")}</span>
          {slot.summary && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{slot.summary}</span>}
          <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        </button>
        {open && (
          <div className="pb-2">
            {snap?.kind === "document" ? (
              <div className="rounded-xl bg-card/60 px-2.5 py-2 text-xs">
                <Markdown size="compact">{snap.content}</Markdown>
              </div>
            ) : slotError ? (
              <div className="flex items-center justify-between gap-2 rounded-xl bg-card/60 px-3 py-2 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">{slotError}</span>
                <button
                  type="button"
                  onClick={() => setRetryNonce((n) => n + 1)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-foreground hover:bg-surface-hover"
                >
                  <RefreshCwIcon className="size-3" />
                  {t("wb.retry")}
                </button>
              </div>
            ) : !loaded && watchSlotFn ? (
              <div className="flex items-center gap-2 rounded-xl bg-card/60 px-3 py-2 text-xs text-muted-foreground">
                <LoaderCircleIcon className="size-3.5 animate-spin" />
                <span>{t("common.loading")}</span>
              </div>
            ) : (
              <div className="rounded-xl bg-card/60 px-3 py-2 text-xs text-muted-foreground">
                {t("panel.slotEmpty")}
              </div>
            )}
          </div>
        )}
      </li>
    )
  }

  if (slot.kind === "log") {
    const exitCode = snap?.kind === "log" ? snap.exit_code : undefined
    return (
      <li>
        <div className="flex h-9 w-full min-w-0 items-center gap-1">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="flex h-full min-w-0 flex-1 items-center gap-2 px-1 text-left text-sm transition-colors hover:bg-surface-hover/60 focus-visible:bg-surface-hover/60 focus-visible:outline-none"
          >
            {slot.status === "running" ? (
              <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
            ) : slot.status === "failed" ? (
              <CircleAlertIcon className="size-3.5 shrink-0 text-destructive" />
            ) : slot.status === "cancelled" ? (
              <XIcon className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ScrollTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1 truncate font-mono">{slot.title || t("aap.slotLogs")}</span>
            {exitCode != null ? (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">exit {exitCode}</span>
            ) : slot.summary ? (
              <span className="max-w-[35%] shrink-0 truncate text-xs text-muted-foreground tabular-nums">
                {slot.summary}
              </span>
            ) : null}
            <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
          </button>
          {canStopLog && (
            <button
              type="button"
              disabled={stopping}
              onClick={handleStopLog}
              aria-label={stopping ? t("panel.stoppingTask") : `${t("panel.stopTask")} ${slot.title || t("aap.slotLogs")}`}
              title={stopping ? t("panel.stoppingTask") : t("panel.stopTask")}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
            >
              {stopping ? (
                <LoaderCircleIcon className="size-3 animate-spin" />
              ) : (
                <SquareIcon className="size-2.5 fill-current" />
              )}
              <span>{stopping ? t("panel.stoppingTask") : t("panel.stopTask")}</span>
            </button>
          )}
        </div>
        {open && (
          <div className="pb-2">
            {snap?.kind === "log" ? (
              <pre className="max-h-56 overflow-auto rounded-xl bg-card p-3 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
                {snap.text || t("panel.slotEmpty")}
              </pre>
            ) : slotError ? (
              <div className="flex items-center justify-between gap-2 rounded-xl bg-card px-3 py-2 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">{slotError}</span>
                <button
                  type="button"
                  onClick={() => setRetryNonce((n) => n + 1)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-foreground hover:bg-surface-hover"
                >
                  <RefreshCwIcon className="size-3" />
                  {t("wb.retry")}
                </button>
              </div>
            ) : !loaded && watchSlotFn ? (
              <div className="flex items-center gap-2 rounded-xl bg-card px-3 py-2 text-xs text-muted-foreground">
                <LoaderCircleIcon className="size-3.5 animate-spin" />
                <span>{t("common.loading")}</span>
              </div>
            ) : (
              <div className="rounded-xl bg-card px-3 py-2 text-xs text-muted-foreground">
                {t("panel.slotEmpty")}
              </div>
            )}
          </div>
        )}
      </li>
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
  active,
}: {
  title: string
  slots: SlotSummary[]
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  active: boolean
}) {
  if (slots.length === 0) return null
  const isChecklist = slots[0]?.kind === "checklist"
  return (
    <section className="space-y-1.5">
      <p className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        {title}
        <span className="tabular-nums text-muted-foreground/60">{slots.length}</span>
      </p>
      {isChecklist ? (
        <VirtualChunkList
          items={slots}
          scopeKey={`overview-slots:${sessionId}:${slots[0]?.kind ?? "checklist"}`}
          chunkSize={8}
          threshold={12}
          itemEstimatePx={96}
          className="space-y-3"
          chunkClassName="space-y-3"
          isItemPinned={(slot) => slot.status === "running"}
          renderChunk={(chunk) =>
            chunk.map((slot) => (
              <SlotCard key={slot.id} tunnelManager={tunnelManager} device={device} sessionId={sessionId} slot={slot} active={active} />
            ))
          }
        />
      ) : (
        <VirtualChunkList
          items={slots}
          scopeKey={`overview-slots:${sessionId}:${slots[0]?.kind ?? "slot"}`}
          chunkSize={12}
          threshold={16}
          itemEstimatePx={36}
          listElement="ul"
          className="flex flex-col divide-y divide-border/60"
          chunkClassName="flex flex-col divide-y divide-border/60"
          isItemPinned={(slot) => slot.status === "running"}
          renderChunk={(chunk) =>
            chunk.map((slot) => (
              <SlotCard key={slot.id} tunnelManager={tunnelManager} device={device} sessionId={sessionId} slot={slot} active={active} />
            ))
          }
        />
      )}
    </section>
  )
}
