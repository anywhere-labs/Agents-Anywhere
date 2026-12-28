"use client"
import { useState, useCallback, useRef, useMemo } from "react"
import {
  ArrowUpRight,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Circle,
  CircleDashed,
  Folder,
  History,
  Search,
  Globe,
} from "lucide-react"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { GlassPillGroup, GLASS_PILL_SURFACE } from "@/components/ui/glass-pill"
import {
  PanelAction,
  PanelSection,
  PanelSearch,
  panelRow,
  quiet,
  subtleButton,
  useFileMatches,
  usePanelFind,
  EditCounts,
} from "@/components/workbench/panel-controls"
import { FileTypeIcon } from "@/components/workbench/file-browser"
import { useSlotEntries } from "@/lib/kernel"
import { cn } from "@/lib/utils"
import { latestPlan, panelProgress, fileKey, shortPath, isLocalPage } from "@/lib/workbench/panel-files"
import { isUrlLikeQuery, type PanelTabSpec } from "@/lib/workbench/panel-tabs"
import {
  devicePathBaseName as base,
  devicePathDirName as dir,
  isAbsoluteDevicePath,
} from "@/lib/workbench/tree"
import { shortAgo } from "@/lib/workbench/time"
import { readRecentFiles } from "@/lib/workbench/recent-files"
import type { DiffFile } from "@/lib/workbench/unified-diff"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { Control, DeviceRecord, Message, PlanEntry } from "@/lib/types/v3"
import { ScrollRootContext } from "./virtual"
import { PanelFeature, type PageInfo } from "./panel-feature"
import { SlotCard, SlotGroup, TaskRow, usePanelSlots } from "./panel-session-slots"
type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

function Progress({ plan, done, current }: { plan: PlanEntry[]; done: number; current?: PlanEntry }) {
  const { t } = useI18n()
  const [open, toggle] = useState(false)
  const total = plan.length
  const arc = 88 / total
  const gap = Math.min(7, arc * 0.38)
  return (
    <div className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => toggle(!open)}
        className={cn(panelRow, "py-2 gap-3.5")}
      >
        {done === total ? (
          <CircleCheck strokeWidth={1.65} className="size-7 shrink-0" />
        ) : (
          <svg width="32" height="32" viewBox="0 0 36 36" aria-hidden className="shrink-0 -rotate-90">
            {total <= 16 ? (
              plan.map((e, i) => (
                <circle
                  key={i}
                  cx="18"
                  cy="18"
                  r="14"
                  stroke="currentColor"
                  fill="none"
                  className={e.status === "completed" ? "text-foreground" : "text-foreground/15"}
                  strokeWidth={3.5}
                  strokeLinecap={total > 9 ? "butt" : "round"}
                  strokeDasharray={arc - gap + " 88"}
                  transform={"rotate(" + ((360 / total) * i + gap * 2) + " 18 18)"}
                />
              ))
            ) : (
              <>
                <circle
                  cx="18"
                  cy="18"
                  r="14"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3.5"
                  className="text-foreground/15"
                />
                <circle
                  cx="18"
                  cy="18"
                  r="14"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3.5"
                  strokeDasharray={done * arc + " 88"}
                />
              </>
            )}
          </svg>
        )}
        <span className="flex flex-col gap-1 min-w-0">
          <span className="text-lg font-medium tracking-tight line-clamp-2 wrap-anywhere">
            {current?.content || t(done === total ? "panel.planDone" : "panel.tasks")}
          </span>
          <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
            {t("panel.planCount", { done, total })}
            <ChevronDown className={cn("size-3.5", open && "rotate-180")} />
          </span>
        </span>
      </button>
      {open && (
        <ol className="py-2 mt-2 flex flex-col pl-3 bg-card rounded-2xl">
          {plan.map((entry, i) => {
            const Icon =
              entry.status === "completed" ? CircleCheck : entry.status === "pending" ? Circle : CircleDashed
            return (
              <li
                key={i}
                className={cn(
                  "flex items-start gap-3 text-sm min-h-9 px-2 py-2 wrap-anywhere",
                  entry.status === "in_progress" ? "font-medium" : "text-muted-foreground"
                )}
              >
                <Icon className="size-4 mt-0.5 shrink-0" />
                {entry.content}
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}

export function PanelNewTab({
  tunnelManager,
  device,
  sessionId,
  cwd,
  messages,
  control,
  edits = [],
  active = true,
  onOpen,
  onOpenPath,
  onOpenSubagent,
  onOpenBrowserUrl,
  previews,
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
  onOpen: (kind: "files" | "diff" | "terminal" | "browser") => void
  onOpenPath: (path: string) => void
  onOpenSubagent?: (subagentId: string, title?: string) => void
  onOpenBrowserUrl?: (url: string) => void
  previews?: ReadonlyMap<string, PageInfo>
  className?: string
}) {
  const { t, locale } = useI18n()
  const [query, setQuery] = useState<string | null>(null)
  const [detail, show] = useState("")
  const [history, showHistory] = useState(false)
  const [more, expand] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const getScrollRoot = useCallback(() => scrollRef.current, [])
  const host = { device, tunnelManager, sessionId, active }
  const { slots, hasNotice } = usePanelSlots({ ...host, control })
  const deviceId = device?.id
  const recent = useMemo(
    () => (active && deviceId ? readRecentFiles(deviceId, sessionId) : []),
    [active, deviceId, sessionId]
  )
  const agents = slots.filter((s) => s.kind === "timeline")
  const logs = slots.filter((s) => s.kind === "log")
  const background = control?.background ?? []
  const legacy = background.filter((b) => !logs.some((s) => s.id === b.id))
  const jobs = logs.length + legacy.length
  const working = [...agents, ...logs, ...legacy].some(
    (s) => s.status === "running" || s.status === "waiting_interaction"
  )
  const plan = useMemo(() => latestPlan(messages), [messages])
  const progress = panelProgress(plan, control, edits, recent, cwd, working)
  const { done, current, output, rest } = progress
  const past =
    !!(agents.length || jobs) && !working && control?.state === "idle" && (!plan.length || progress.complete)
  const empty = !plan.length && !slots.length && !jobs && !edits.length && !recent.length
  const entries = useSlotEntries("sidepanel.view").filter((e) => e.meta.showInNewTab && e.key)
  const find = () => setQuery("")
  usePanelFind(active && query === null, find)
  const q = query?.trim() ?? ""
  const url = !!onOpenBrowserUrl && isUrlLikeQuery(q)
  const path = !url && (isAbsoluteDevicePath(q) || /[\\/]/.test(q))
  const search = useFileMatches(tunnelManager, device, cwd || "~", q, active && !path && !url)
  const matches = url || path ? [q] : q ? search.paths : recent.map((f) => f.path)
  const choose = (p: string) => (url ? onOpenBrowserUrl?.(p) : onOpenPath(p))
  function tools(center = false) {
    return (
      <div
        className={cn(
          "flex items-center gap-2",
          center ? "w-full justify-evenly" : "py-4 pointer-coarse:py-2 justify-center shrink-0"
        )}
      >
        {!center && (
          <GlassPillGroup className="size-11 justify-center">
            <PanelAction icon={Search} title={t("panel.lookup")} onClick={find} />
          </GlassPillGroup>
        )}
        <div
          className={cn(
            "flex items-center justify-evenly min-w-0",
            center ? "w-full" : cn(GLASS_PILL_SURFACE, "rounded-full p-1 h-11 grow max-w-[364px]")
          )}
        >
          {entries.map(({ key, meta: { icon: Icon, labelKey } }) => (
            <Button
              variant="ghost"
              size="sm"
              key={key}
              title={t(labelKey)}
              className={cn(
                "gap-1.5 px-2 min-w-0 font-normal text-foreground/90",
                center
                  ? "flex-col h-auto gap-2 px-3 rounded-xl py-3"
                  : "@max-[405px]/panel:px-1.5 @max-[405px]/panel:gap-1 pointer-coarse:h-10"
              )}
              onClick={() => onOpen(key as Parameters<typeof onOpen>[0])}
            >
              <Icon
                className={center ? "size-[21px]" : "size-4 @max-[365px]/panel:hidden"}
                strokeWidth={1.65}
              />
              <span className="truncate">{t(labelKey)}</span>
            </Button>
          ))}
        </div>
      </div>
    )
  }
  function file(p: string, tail?: React.ReactNode) {
    return (
      <button type="button" key={p} onClick={() => choose(p)} title={p} className={cn(panelRow, "h-11")}>
        {url ? (
          <Globe className="size-4" />
        ) : (
          <FileTypeIcon path={p} className="size-[18px] shrink-0 text-muted-foreground" />
        )}
        <span className="truncate">{url ? p : base(p)}</span>
        {!url && <span className={cn(quiet, "truncate")}>{dir(shortPath(p, cwd))}</span>}
        {tail}
      </button>
    )
  }
  if (query !== null)
    return (
      <div className="flex flex-1 flex-col min-h-0 px-6 pt-3 overflow-y-auto gap-6 text-sm">
        {hasNotice && <div aria-hidden className="h-5 shrink-0" />}
        <PanelSearch
          hint={t("panel.lookup")}
          query={query}
          change={setQuery}
          close={() => setQuery(null)}
          submit={() => {
            if (matches[0]) choose(matches[0])
          }}
        />
        <PanelSection title={t(q ? "panel.matches" : "panel.recent")}>
          {matches.map((p) => file(p))}
          {!matches.length && (
            <p className="text-muted-foreground">
              {t(
                search.loading
                  ? "common.loading"
                  : search.failed
                    ? "panel.searchError"
                    : !device || device.presence !== "online"
                      ? "panel.offline"
                      : "panel.nothingMatches"
              )}
            </p>
          )}
          {search.truncated && <p className={quiet}>{t("panel.searchTruncated")}</p>}
        </PanelSection>
      </div>
    )
  if (empty)
    return (
      <div className="flex min-h-0 overflow-auto flex-1 px-8 py-5">
        <div className="w-full max-w-[365px] flex flex-col items-center gap-5 m-auto pb-10">
          <button
            type="button"
            className="flex w-full items-center h-12 px-4 rounded-full bg-card gap-2.5 text-sm text-muted-foreground"
            onClick={find}
          >
            <Search className="size-[18px]" />
            {t("panel.lookup")}
            <kbd className="ml-auto pointer-coarse:hidden">/</kbd>
          </button>
          {tools(true)}
          {cwd && (
            <button
              type="button"
              onClick={() => onOpen("files")}
              className="flex items-center gap-1.5 mt-4 text-sm text-muted-foreground max-w-full"
            >
              <Folder className="size-4 shrink-0" />
              <span className="truncate">{base(cwd)}</span>
              <ChevronRight className="size-3.5 shrink-0" />
            </button>
          )}
        </div>
      </div>
    )
  const toggle = (id: string) => show(detail === id ? "" : id)
  const activity = (
    <div className="flex flex-col">
      {agents.map((s) => (
        <div key={s.id} className="flex flex-col">
          <button
            type="button"
            className={cn(panelRow, "h-11")}
            onClick={() => toggle(s.id)}
            aria-expanded={detail === s.id}
          >
            <Bot className="size-[18px] shrink-0 text-muted-foreground" strokeWidth={1.65} />
            <span className="truncate">{s.title || t("conv.subagentFallback")}</span>
            <span className="ml-auto text-muted-foreground text-xs shrink-0">
              {t("panel.child")} ·{" "}
              {t(
                s.status === "running"
                  ? "panel.working"
                  : s.status === "failed"
                    ? "panel.failed"
                    : s.status === "completed"
                      ? "panel.finished"
                      : s.status === "waiting_interaction"
                        ? "panel.waiting"
                        : s.status === "cancelled"
                          ? "panel.stopped"
                          : "panel.openGroup"
              )}
            </span>
            <ChevronRight
              className={cn("size-3.5 text-muted-foreground shrink-0", detail === s.id && "rotate-90")}
            />
          </button>
          {detail === s.id && (
            <div className="flex flex-col gap-3 mb-2 bg-card p-4 rounded-2xl text-sm">
              {s.summary && <p className="leading-6 wrap-anywhere">{s.summary}</p>}
              {onOpenSubagent && (
                <button
                  type="button"
                  className="flex gap-1.5 items-center self-start text-muted-foreground"
                  onClick={() => onOpenSubagent(s.id, s.title)}
                >
                  {t("panel.openChild")}
                  <ArrowUpRight className="size-4" />
                </button>
              )}
            </div>
          )}
        </div>
      ))}
      {logs.map((slot) => (
        <SlotCard key={slot.id} slot={slot} task={background.find((b) => b.id === slot.id)} {...host} />
      ))}
      {legacy.map((b) => (
        <TaskRow key={b.id} task={b} open={detail === b.id} toggle={() => toggle(b.id)} />
      ))}
    </div>
  )
  const feature = (p: string, compact = false) => (
    <PanelFeature
      key={p}
      info={previews?.get(fileKey(p, cwd))}
      path={p}
      cwd={cwd}
      compact={compact}
      open={() => onOpenPath(p)}
    />
  )
  return (
    <ScrollRootContext.Provider value={getScrollRoot}>
      <div className={cn("flex min-h-0 flex-col flex-1 text-sm", className)}>
        <div
          ref={scrollRef}
          className="overflow-y-auto overscroll-contain min-h-0 flex-1 flex flex-col px-7 @max-[415px]/panel:px-5 pt-5 pointer-coarse:pt-2 pb-4 gap-7 pointer-coarse:gap-5"
        >
          {hasNotice && <div aria-hidden className="h-5 shrink-0" />}
          {(plan.length > 0 || output || (!past && (agents.length > 0 || jobs > 0))) && (
            <section className="flex flex-col gap-3 shrink-0">
              {output && feature(output)}
              {!!plan.length && <Progress plan={plan} done={done} current={current} />}
              {!past && (agents.length > 0 || jobs > 0) && activity}
            </section>
          )}
          {edits.length > 0 && (
            <PanelSection
              title={t("panel.changedHere")}
              extra={
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn(subtleButton, "-mr-2")}
                  onClick={() => onOpen("diff")}
                >
                  {t("panel.seeDiff")}
                  <ChevronRight className="size-3.5" />
                </Button>
              }
            >
              {edits.map((e) => (
                <button
                  type="button"
                  key={e.path}
                  onClick={() => (e.status === "deleted" ? onOpen("diff") : onOpenPath(e.path))}
                  title={e.path}
                  className={cn(panelRow, "h-11")}
                >
                  <FileTypeIcon path={e.path} className="size-[18px] shrink-0 text-muted-foreground" />
                  <span className="truncate">{base(e.path)}</span>
                  <span className={cn(quiet, "truncate")}>{dir(shortPath(e.path, cwd))}</span>
                  <EditCounts edit={e} />
                </button>
              ))}
            </PanelSection>
          )}
          <SlotGroup title={t("panel.tasks")} slots={slots.filter((s) => s.kind === "checklist")} {...host} />
          <SlotGroup
            title={t("panel.artifacts")}
            slots={slots.filter((s) => s.kind === "document")}
            {...host}
          />
          {!!rest.length && (
            <PanelSection
              title={t("panel.recent")}
              extra={
                rest.length > 3 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className={cn(subtleButton, "-mr-2")}
                    onClick={() => expand(!more)}
                  >
                    {t(more ? "panel.less" : "panel.allRecent")}
                    <ChevronRight className={cn("size-3.5", more && "-rotate-90")} />
                  </Button>
                ) : undefined
              }
            >
              {rest
                .slice(0, more ? undefined : 3)
                .map(({ path: p, at }) =>
                  isLocalPage(p)
                    ? feature(p, true)
                    : file(
                        p,
                        at > 0 ? (
                          <span className={cn(quiet, "ml-auto shrink-0")}>{shortAgo(at, locale)}</span>
                        ) : null
                      )
                )}
            </PanelSection>
          )}
          {past && (
            <div className="flex flex-col shrink-0">
              <button
                type="button"
                aria-expanded={history}
                onClick={() => showHistory(!history)}
                className={cn(panelRow, "text-muted-foreground h-10")}
              >
                <History className="size-[18px]" />
                {t("panel.activityLog")}
                <span className="ml-auto text-xs">
                  {[
                    agents.length ? t("panel.agentCount", { count: agents.length }) : "",
                    jobs ? t("panel.jobCount", { count: jobs }) : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <ChevronRight className={cn("size-3.5", history && "rotate-90")} />
              </button>
              {history && activity}
            </div>
          )}
        </div>
        <div className="px-5 @max-[415px]/panel:px-3">{tools()}</div>
      </div>
    </ScrollRootContext.Provider>
  )
}
