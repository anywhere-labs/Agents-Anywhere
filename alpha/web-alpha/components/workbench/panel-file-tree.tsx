"use client"
import { useEffect, useState, useMemo, type ReactNode } from "react"
import {
  ArrowUp,
  ChevronsDownUp,
  Copy,
  Eye,
  EyeOff,
  FileDiff,
  Folder,
  ChevronRight,
  ListFilter,
  RefreshCw,
  Search,
  X,
  HardDrive,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/components/i18n-provider"
import {
  PanelAction,
  PanelMore,
  PanelSearch,
  usePanelFind,
  useFileMatches,
  EditCounts,
  type MenuAction,
} from "./panel-controls"
import { FileLocation, FileTypeIcon } from "./panel-file-header"
import {
  fileKey,
  gitLabels,
  matchingEdits,
  groupFileResults,
  shortPath,
  type EditSummary,
} from "@/lib/workbench/panel-files"
import { devicePathBaseName, isWindowsPath, resolveDevicePath } from "@/lib/workbench/tree"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { SidePanelTunnelDevice } from "@/lib/plugins/slot-contracts"
import { LocalFolderOpenButton } from "./local-file-actions"

export function useTreeStatus(
  manager: DeviceTunnelManager | null,
  device: SidePanelTunnelDevice | null,
  cwd: string | undefined,
  active: boolean,
  revision: unknown
) {
  const [result, set] = useState<{ key: string; labels: ReturnType<typeof gitLabels> }>()
  const key = JSON.stringify([device?.id, cwd])
  useEffect(() => {
    if (!active || !manager?.gitStatus || device?.presence !== "online" || !cwd) return
    let live = true
    void manager
      .gitStatus(device, cwd)
      .then((git) => {
        if (live) set({ key, labels: gitLabels(git, cwd) })
      })
      .catch(() => {
        if (live) set(undefined)
      })
    return () => {
      live = false
    }
  }, [key, cwd, device, manager, revision, active])
  return result?.key === key ? result.labels : undefined
}

export function MatchedName({ name, query }: { name: string; query: string }) {
  const index = name.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0 || !query) return name
  return (
    <>
      {name.slice(0, index)}
      <span className="rounded-sm bg-secondary font-semibold">{name.slice(index, index + query.length)}</span>
      {name.slice(index + query.length)}
    </>
  )
}

export function PanelFileTree({
  manager,
  device,
  root,
  parent,
  cwd,
  edits,
  active,
  hidden,
  local,
  loading,
  changeHidden,
  open,
  go,
  collapse,
  refresh,
  copy,
  children,
}: {
  manager: DeviceTunnelManager | null
  device: SidePanelTunnelDevice
  root: string
  parent?: string | null
  cwd?: string
  edits: readonly EditSummary[]
  active: boolean
  hidden: boolean
  local: boolean
  loading: boolean
  changeHidden: () => void
  open: (path: string) => void
  go: (path: string) => void
  collapse: () => void
  refresh: () => void
  copy: (value: string) => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState<string | null>(null)
  const [changed, setChanged] = useState(false)
  const q = query?.trim() ?? ""
  const current = fileKey(root).replace(/\/$/, "")
  const changes = useMemo(() => new Map(edits.map((e) => [fileKey(e.path, cwd), e])), [edits, cwd])
  const files = useFileMatches(manager, device, root, q, active && !changed)
  const matches = changed
    ? matchingEdits(edits, q, cwd).filter((p) => !current || fileKey(p).startsWith(current + "/"))
    : files.paths
        .map((p) => resolveDevicePath(p, root))
        .filter((p) => devicePathBaseName(p).toLowerCase().includes(q.toLowerCase()))
  const reset = () => {
    setQuery(null)
    setChanged(false)
  }
  const enter = (folder: string) => {
    reset()
    go(folder)
  }
  usePanelFind(active && query === null, () => setQuery(""))
  const actions: MenuAction[] = [
    [ChevronsDownUp, t("panel.collapseAll"), collapse],
    [RefreshCw, t("common.refresh"), refresh, loading],
    [Copy, t("panel.copyPath"), () => copy(root), !root],
    [hidden ? EyeOff : Eye, t(hidden ? "panel.hideHidden" : "panel.showHidden"), changeHidden],
  ]
  if (parent) actions.unshift([ArrowUp, t("newConv.up"), () => enter(parent)])
  if (isWindowsPath(root)) actions.push([HardDrive, t("panel.drives"), () => enter("/")])
  return (
    <>
      {query !== null ? (
        <div className="shrink-0 px-5 py-2">
          <PanelSearch
            query={query}
            change={setQuery}
            hint={t("panel.searchIn", { folder: devicePathBaseName(root) || root })}
            close={() => setQuery(null)}
            submit={() => {
              if (matches[0]) open(matches[0])
            }}
          />
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-1 px-3 pl-5 min-h-12 pb-1.5 pt-0.5 text-sm text-muted-foreground">
          <FileLocation path={root} directory cwd={cwd} page={false} open={enter} />
          <PanelAction icon={Search} title={t("panel.findFile")} onClick={() => setQuery("")} />
          <PanelAction
            icon={ListFilter}
            title={t("panel.onlyChanges")}
            on={changed}
            onClick={() => setChanged(!changed)}
          />
          <PanelMore items={actions}>{local && root && <LocalFolderOpenButton path={root} />}</PanelMore>
        </div>
      )}
      {q || changed ? (
        <div className="flex flex-col min-h-0 overflow-auto overscroll-contain gap-4 px-5 pt-2 pb-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            {changed && (
              <Button variant="secondary" size="sm" onClick={() => setChanged(false)}>
                <FileDiff />
                {t("panel.changedHere")}
                <X />
              </Button>
            )}
            <span role="status" className="ml-auto">
              {files.loading
                ? t("common.loading")
                : files.failed
                  ? t("panel.searchError")
                  : matches.length
                    ? t("panel.fileTotal", { count: matches.length })
                    : t("panel.noMatchingFiles")}
            </span>
          </div>
          {groupFileResults(matches, root).map(([folder, paths]) => (
            <div key={folder} className="flex flex-col">
              <button
                className="flex items-center gap-2 h-9 font-medium text-sm text-muted-foreground hover:text-foreground"
                title={folder}
                onClick={() => enter(folder)}
              >
                <Folder className="size-4 shrink-0" />
                <span className="truncate">
                  {fileKey(folder) === fileKey(root) ? devicePathBaseName(root) : shortPath(folder, root)}
                </span>
                <ChevronRight className="size-3.5 shrink-0" />
              </button>
              {paths.map((path) => {
                const edit = changes.get(fileKey(path))
                const name = devicePathBaseName(path)
                return (
                  <div
                    className="group/result flex items-center hover:bg-card -mx-2 rounded-xl px-2 gap-2"
                    key={path}
                  >
                    <button
                      title={path}
                      className="flex items-center min-w-0 flex-1 gap-3 h-11 text-sm"
                      onClick={() => open(path)}
                    >
                      <FileTypeIcon path={path} className="size-[17px] text-muted-foreground shrink-0" />
                      <span className="truncate">
                        <MatchedName name={name} query={q} />
                      </span>
                      {edit && <EditCounts edit={edit} />}
                    </button>
                    <div className="text-muted-foreground opacity-0 group-focus-within/result:opacity-100 group-hover/result:opacity-100 pointer-coarse:opacity-100">
                      <PanelMore
                        title={t("panel.fileMenu", { name })}
                        items={[
                          [Folder, t("panel.openInFiles"), () => enter(folder)],
                          [Copy, t("panel.copyRelative"), () => copy(shortPath(path, cwd))],
                          [Copy, t("panel.copyPath"), () => copy(path)],
                        ]}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          ))}
          {files.truncated && <p className="text-xs text-muted-foreground">{t("panel.searchTruncated")}</p>}
          <Button variant="ghost" className="text-muted-foreground shrink-0" onClick={reset}>
            {t("panel.backToFiles")}
          </Button>
        </div>
      ) : (
        children
      )}
    </>
  )
}
