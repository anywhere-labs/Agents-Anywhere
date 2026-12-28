"use client"

import { useMemo, useRef, useState, type KeyboardEvent } from "react"
import {
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Copy,
  FileDiff,
  FolderX,
  GitBranch,
  Info,
  List,
  ListTree,
  RefreshCw,
  Search,
} from "lucide-react"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { PanelAction, PanelSearch } from "@/components/workbench/panel-controls"
import { useElementWidth } from "@/hooks/use-element-width"
import type { Message } from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { filterChanges, toolChanges, type Change } from "@/lib/workbench/change-files"
import { isWorktreePath, projectCwdOf, projectName, tildePath } from "@/lib/workbench/tree"
import type { DiffFile } from "@/lib/workbench/unified-diff"
import { ChangeList } from "./changes/change-list"
import { ChangeReader } from "./changes/change-reader"
import { Counts, useCopyText, type FileActions } from "./changes/file-actions"
import { conversationEdits, useConversationEdits } from "./changes/tool-edits"
import { useWorkspace, type GitProps } from "./changes/use-workspace"

export { conversationEdits }
type Props = GitProps & FileActions & { sessionId?: string; messages?: Message[]; edits?: readonly DiffFile[] }
type Snapshot = ReturnType<typeof useWorkspace>["state"]
const empty: Change[] = []

function Empty({
  state,
  chat,
  history,
  cwd,
  retry,
  main,
}: {
  state: Snapshot
  chat: boolean
  history?: () => void
  cwd?: string
  retry: () => void
  main: () => void
}) {
  const { t } = useI18n()
  const copy = useCopyText()
  const worktree = !!cwd && isWorktreePath(cwd)
  const Icon = chat
    ? FileDiff
    : state.kind === "ready"
      ? CheckCircle2
      : state.kind === "missing"
        ? FolderX
        : CircleAlert
  function title() {
    if (chat) return t("changes.noEdits")
    switch (state.kind) {
      case "ready":
        return t(state.partial ? "changes.partial" : "changes.empty")
      case "loading":
        return t("common.loading")
      case "offline":
        return t("panel.offline")
      case "noFolder":
        return t("changes.noFolder")
      case "notRepo":
        return t("panel.notRepo")
      case "missing":
        return t(worktree ? "changes.missingTree" : "panel.cwdMissingTitle")
      case "error":
        return t(state.unavailable ? "panel.gitUnavailableTitle" : "panel.gitFailedTitle")
    }
  }
  if (!chat && state.kind === "loading")
    return (
      <p className="p-5 text-muted-foreground" role="status">
        {title()}
      </p>
    )
  return (
    <div className="m-auto flex w-full max-w-sm flex-col items-center gap-3 px-4 py-8 text-center">
      <Icon className="size-9 text-muted-foreground" strokeWidth={1.35} />
      <p role={state.kind === "error" && !chat ? "alert" : "status"} className="text-base font-medium">
        {title()}
      </p>
      {!chat && state.kind === "missing" && cwd && (
        <>
          <p className="text-sm wrap-anywhere text-muted-foreground">
            {t("changes.missingHint", { name: worktree ? projectName(cwd) : tildePath(cwd) })}
          </p>
          {worktree && (
            <Button type="button" variant="secondary" onClick={main}>
              {t("changes.main")}
            </Button>
          )}
        </>
      )}
      {!chat && state.kind === "error" && (
        <>
          <p className="text-muted-foreground">
            {t(state.unavailable ? "panel.gitUnavailableHint" : "panel.gitFailedHint")}
          </p>
          <Button type="button" variant="secondary" onClick={retry}>
            {t("wb.retry")}
          </Button>
          <details className="aa-disclosure group w-full">
            <summary className="flex cursor-pointer items-center justify-center gap-1 text-muted-foreground">
              {t("panel.gitFailureReason")}
              <ChevronRight className="size-4 group-open:rotate-90" />
            </summary>
            <div className="mt-2 flex items-center gap-2 rounded-xl bg-card px-4 py-2">
              <pre className="min-w-0 flex-1 text-left text-xs wrap-anywhere whitespace-pre-wrap">
                {state.detail}
              </pre>
              <PanelAction title={t("panel.copyReason")} icon={Copy} onClick={() => void copy(state.detail)} />
            </div>
          </details>
        </>
      )}
      {!chat && history && state.kind === "ready" && (
        <Button type="button" variant="secondary" className="mt-2 font-normal" onClick={history}>
          {t("changes.history")}
        </Button>
      )}
    </div>
  )
}

export function ChangesTab(props: Props) {
  // Folder changes reset both data and list navigation. Presence heartbeats must not restart reads.
  const { sessionId, cwd, device } = props
  return <Review key={JSON.stringify([sessionId, cwd, device?.id, device?.mode_hint])} {...props} />
}

function Review({
  device: record,
  tunnelManager,
  cwd,
  messages,
  edits,
  active = true,
  sessionStatus,
  reloadNonce,
  onOpenPath,
  onMissingCwd,
}: Props) {
  const { t } = useI18n()
  const [measure, width] = useElementWidth<HTMLDivElement>()
  const { id, mode_hint, presence } = record ?? {}
  const device = useMemo(
    () => (id && mode_hint && presence ? { id, mode_hint, presence } : null),
    [id, mode_hint, presence]
  )
  const [main, setMain] = useState(false)
  const root = main && cwd ? projectCwdOf(cwd) : cwd
  const { state, busy, refresh, reloading } = useWorkspace({
    device,
    tunnelManager,
    cwd: root,
    active,
    sessionStatus,
    reloadNonce,
    onMissingCwd: main ? undefined : onMissingCwd,
  })
  const fallback = useConversationEdits(edits ? undefined : messages)
  const inputs = edits ?? fallback
  const tools = useMemo(() => toolChanges(inputs, cwd), [inputs, cwd])
  const workspace = state.kind === "ready" ? state.files : empty
  // Follow the first tool edit until the user starts browsing a scope.
  const [scope, setScope] = useState<boolean>()
  const chat = scope ?? tools.length > 0
  const lockScope = () => setScope(chat)
  const files = chat ? tools : workspace
  const [tree, setTree] = useState(false)
  const [query, setQuery] = useState<string | null>(null)
  const [selection, setSelection] = useState<string>()
  const selected = selection ? files.find((f) => f.id === selection) : undefined
  const rail = !!selected && width >= 1100
  const list = !selected || rail
  const scroll = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const result = useMemo(() => filterChanges(files, query ?? ""), [files, query])
  const choose = (file: Change) => {
    setScope(file.source === "chat")
    setSelection(file.id)
    panel.current?.focus({ preventScroll: true })
  }
  const back = () => {
    setSelection(undefined)
    panel.current?.focus({ preventScroll: true })
  }
  const search = (value: string | null) => {
    if (value !== null) lockScope()
    setQuery(value)
    if (scroll.current) scroll.current.scrollTop = 0
    if (value === null) panel.current?.focus({ preventScroll: true })
  }
  const switchScope = (next: boolean) => {
    setScope(next)
    setSelection(undefined)
    search(null)
  }
  const keyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (
      !active ||
      e.defaultPrevented ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.repeat ||
      isImeComposing(e) ||
      !(e.target instanceof Element) ||
      !e.currentTarget.contains(e.target) ||
      document.querySelector('[role="dialog"][aria-modal="true"], [data-popup-open]') ||
      e.target.closest(
        "input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=menu]"
      )
    )
      return
    if (e.key === "/" && list && files.length) {
      e.preventDefault()
      e.stopPropagation()
      if (query === null) search("")
      else e.currentTarget.querySelector("input")?.focus()
    } else if (e.key === "Escape" && (selected || query !== null)) {
      e.preventDefault()
      e.stopPropagation()
      if (selected) back()
      else search(null)
    }
  }
  // Main-repository snapshots can compare their own index and worktree, but never the missing checkout.
  const comparisons = main || !selected ? files : [...tools, ...workspace]
  const links = selected ? comparisons.filter((f) => f.key === selected.key && f.source !== "conflict") : []
  const partial = !chat && state.kind === "ready" && state.partial && !!files.length
  return (
    <div ref={measure} className="flex min-h-0 min-w-0 flex-1">
      <div
        ref={panel}
        tabIndex={-1}
        onKeyDown={keyDown}
        className="flex min-h-0 min-w-0 flex-1 overflow-hidden text-sm outline-none"
      >
        <div
          hidden={!list}
          onClickCapture={lockScope}
          onScrollCapture={lockScope}
          className={cn(
            "min-w-0 flex-1 flex-col",
            list ? "flex" : "hidden",
            rail && "w-60 flex-none border-r border-border/70"
          )}
        >
          {query !== null ? (
            <div className="shrink-0 px-5 pt-1 pb-2">
              <PanelSearch
                hint={t("changes.searchHint")}
                query={query}
                change={search}
                close={() => search(null)}
                submit={() => {
                  if (result.matches[0]) choose(result.matches[0])
                }}
              />
            </div>
          ) : (
            <div
              className={cn(
                "flex shrink-0 items-center justify-between gap-1 pt-1 pr-3 pb-3 pl-5",
                rail && "px-3",
                width > 0 && width < 360 && "px-2"
              )}
            >
              <div className="inline-flex min-w-0 items-center rounded-full bg-card p-[3px]">
                {[true, false].map((v) => (
                  <Button
                    type="button"
                    key={String(v)}
                    variant="ghost"
                    size="sm"
                    aria-pressed={chat === v}
                    onClick={() => switchScope(v)}
                    className={cn(
                      "h-7 min-w-0 rounded-full px-3.5 text-sm font-normal text-muted-foreground pointer-coarse:h-8",
                      ((width > 0 && width < 395) || rail) && "px-2",
                      chat === v && "bg-background text-foreground shadow-2xs"
                    )}
                  >
                    <span className="truncate">{t(v ? "changes.chat" : "changes.workspace")}</span>
                  </Button>
                ))}
              </div>
              <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
                {!!files.length && (
                  <PanelAction icon={Search} title={t("changes.search")} onClick={() => search("")} />
                )}
                {!!files.length && !rail && (
                  <PanelAction
                    icon={tree ? List : ListTree}
                    title={t(tree ? "changes.list" : "changes.tree")}
                    onClick={() => setTree(!tree)}
                  />
                )}
                {!rail &&
                  !chat &&
                  (state.kind === "ready" || state.kind === "notRepo" || state.kind === "missing") && (
                    <PanelAction icon={RefreshCw} title={t("panel.loadDiff")} onClick={refresh} disabled={busy} />
                  )}
              </div>
            </div>
          )}
          {chat && !!files.length ? (
            <div
              className={cn(
                "mb-1.5 flex shrink-0 items-center gap-2 px-5 py-3",
                width > 0 && width < 430 && "py-1",
                rail && "px-3"
              )}
            >
              <span className="min-w-0 truncate text-base font-medium">
                {t("panel.fileTotal", { count: result.total })}
              </span>
              <Popover>
                <PopoverTrigger
                  render={
                    <button type="button" className="text-muted-foreground" aria-label={t("changes.summary")} />
                  }
                >
                  <Info className="size-4" />
                </PopoverTrigger>
                <PopoverContent className="max-w-64 text-sm">{t("changes.summary")}</PopoverContent>
              </Popover>
              {!rail && (
                <div className="ml-auto">
                  <Counts file={result} />
                </div>
              )}
            </div>
          ) : (
            !chat &&
            state.kind === "ready" && (
              <>
                <div
                  className={cn(
                    "mb-1.5 flex shrink-0 items-center gap-2 px-5 py-3 text-muted-foreground",
                    width > 0 && width < 430 && "py-1",
                    rail && "px-4 pt-1"
                  )}
                >
                  {(state.branch || state.detached) && (
                    <>
                      <GitBranch className="size-4 shrink-0" />
                      <span className="truncate" title={state.branch ?? undefined}>
                        {state.branch || t("changes.detached")}
                      </span>
                    </>
                  )}
                  {!rail && !!files.length && (
                    <span className="ml-auto shrink-0 text-xs tabular-nums">
                      {t(result.q ? "changes.matched" : "panel.fileTotal", { count: result.total })}
                    </span>
                  )}
                </div>
                {main && root && (
                  <p className="truncate px-5 pb-2 text-xs text-muted-foreground">
                    {t("panel.viewingMainRepo", { path: tildePath(root) })}
                  </p>
                )}
                {partial && (
                  <p role="status" className="px-5 pb-2 text-sm text-warning">
                    {t("changes.partial")}
                  </p>
                )}
              </>
            )
          )}
          <div ref={scroll} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
            {!files.length ? (
              <Empty
                chat={chat}
                state={state}
                cwd={root}
                history={tools.length ? () => switchScope(true) : undefined}
                main={() => setMain(true)}
                retry={refresh}
              />
            ) : (
              <>
                {!result.total && (
                  <p className="p-5 text-center text-muted-foreground">{t("panel.noMatchingFiles")}</p>
                )}
                <ChangeList
                  groups={result.groups}
                  query={result.q}
                  tree={tree}
                  rail={rail}
                  selected={selected?.id}
                  choose={choose}
                  container={scroll}
                  device={device}
                  onOpenPath={onOpenPath}
                />
              </>
            )}
          </div>
        </div>
        {selected && (
          <ChangeReader
            key={selected.id}
            file={selected}
            links={links}
            files={files}
            select={choose}
            back={back}
            width={width - (rail ? 240 : 0)}
            rail={rail}
            active={active}
            device={device}
            tunnelManager={tunnelManager}
            reloading={reloading}
            onOpenPath={onOpenPath}
          />
        )}
      </div>
    </div>
  )
}
