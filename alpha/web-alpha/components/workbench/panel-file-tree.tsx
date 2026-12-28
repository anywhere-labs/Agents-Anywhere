"use client"
import { Fragment, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react"
import {
  ArrowUp,
  ChevronsDownUp,
  Copy,
  Eye,
  EyeOff,
  Folder,
  RefreshCw,
  Search,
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
  type MenuAction,
} from "./panel-controls"
import { FileLocation, FileTypeIcon } from "./panel-file-header"
import { gitLabels, shortPath, type FolderRequest } from "@/lib/workbench/panel-files"
import { devicePathBaseName, devicePathDirName, isWindowsPath, resolveDevicePath } from "@/lib/workbench/tree"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { SidePanelTunnelDevice } from "@/lib/plugins/slot-contracts"
import { LocalFolderOpenButton } from "./local-file-actions"

export function useFolderNavigation({
  device,
  tunnelManager,
  initialPath,
  currentPath,
  folderRequest,
  load,
}: {
  device: SidePanelTunnelDevice | null
  tunnelManager: DeviceTunnelManager | null
  initialPath?: string
  currentPath?: string
  folderRequest?: FolderRequest
  load: (path?: string) => Promise<void>
}) {
  const lastHandledFolderNonceRef = useRef<number | undefined>(undefined)
  const listingScope = useRef({ deviceId: device?.id, initialPath })
  // Keep navigation independent of device heartbeats and read the current directory on reconnect.
  const loadLocation = useEffectEvent(() => {
    if (!tunnelManager || device?.presence !== "online") return
    const previous = listingScope.current
    const changedRoot = previous.deviceId !== device.id || previous.initialPath !== initialPath
    listingScope.current = { deviceId: device.id, initialPath }
    if (folderRequest && folderRequest.nonce !== lastHandledFolderNonceRef.current) {
      lastHandledFolderNonceRef.current = folderRequest.nonce
      void load(folderRequest.path)
    } else {
      if (!folderRequest) lastHandledFolderNonceRef.current = undefined
      void load(changedRoot ? initialPath : (currentPath ?? initialPath))
    }
  })
  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) loadLocation()
    })
    return () => {
      alive = false
    }
  }, [device?.id, device?.presence, initialPath, tunnelManager, folderRequest?.nonce])
}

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

// Highlight the device's results without changing their order or rejecting fuzzy matches.
function MatchedName({ name, query }: { name: string; query: string }) {
  if (!query) return name
  const text = name.toLowerCase()
  const needle = query.toLowerCase()
  const exact = text.indexOf(needle)
  const ranges: [number, number][] = []
  if (exact >= 0) ranges.push([exact, exact + needle.length])
  else {
    let offset = 0
    for (const char of needle) {
      const index = text.indexOf(char, offset)
      if (index < 0) return name
      const last = ranges.at(-1)
      offset = index + char.length
      if (last && last[1] === index) last[1] = offset
      else ranges.push([index, offset])
    }
  }
  return (
    <>
      {ranges.map(([start, end], i) => (
        <Fragment key={start}>
          {name.slice(i ? ranges[i - 1][1] : 0, start)}
          <span className="rounded-sm bg-secondary font-semibold">{name.slice(start, end)}</span>
        </Fragment>
      ))}
      {name.slice(ranges.at(-1)![1])}
    </>
  )
}

export function PanelFileTree({
  manager,
  device,
  root,
  parent,
  cwd,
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
  const q = query?.trim() ?? ""
  const files = useFileMatches(manager, device, root, q, active)
  const matches = files.paths.map((p) => resolveDevicePath(p, root))
  const term = q.replace(/\\/g, "/")
  const split = term.lastIndexOf("/")
  const directoryQuery = split < 0 ? term : term.slice(0, split)
  const enter = (folder: string) => {
    setQuery(null)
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
          <PanelMore items={actions}>{local && root && <LocalFolderOpenButton path={root} />}</PanelMore>
        </div>
      )}
      {q ? (
        <div className="flex flex-col min-h-0 overflow-auto overscroll-contain px-5 pt-1 pb-4">
          <span role="status" className={matches.length ? "sr-only" : "py-3 text-sm text-muted-foreground"}>
            {files.loading
              ? t("common.loading")
              : files.failed
                ? t("panel.searchError")
                : matches.length
                  ? t("panel.fileTotal", { count: matches.length })
                  : t("panel.noMatchingFiles")}
          </span>
          {matches.map((path) => {
            const name = devicePathBaseName(path)
            const folder = devicePathDirName(shortPath(path, root))
            const matchedFolder = folder.toLowerCase().includes(term.toLowerCase())
            return (
              <div
                className="group/result flex shrink-0 items-center hover:bg-card -mx-2 rounded-xl px-2 gap-2"
                key={path}
              >
                <button
                  type="button"
                  title={path}
                  className="flex items-center min-w-0 flex-1 gap-2 h-9 pointer-coarse:h-11 text-sm"
                  onClick={() => open(path)}
                >
                  <FileTypeIcon path={path} className="size-[17px] text-muted-foreground shrink-0" />
                  <span className={folder ? "truncate shrink-0 max-w-[65%]" : "truncate"}>
                    <MatchedName name={name} query={term.slice(split + 1)} />
                  </span>
                  {folder && (
                    <span className="truncate text-xs text-muted-foreground">
                      <MatchedName name={folder} query={matchedFolder ? term : directoryQuery} />
                    </span>
                  )}
                </button>
                <div className="text-muted-foreground opacity-0 group-focus-within/result:opacity-100 group-hover/result:opacity-100 pointer-coarse:opacity-100">
                  <PanelMore
                    title={t("panel.fileMenu", { name })}
                    items={[
                      [Folder, t("panel.openInFiles"), () => enter(devicePathDirName(path) || root)],
                      [Copy, t("panel.copyRelative"), () => copy(shortPath(path, cwd))],
                      [Copy, t("panel.copyPath"), () => copy(path)],
                    ]}
                  />
                </div>
              </div>
            )
          })}
          {files.truncated && <p className="text-xs text-muted-foreground">{t("panel.searchTruncated")}</p>}
          <Button variant="ghost" className="text-muted-foreground shrink-0" onClick={() => setQuery(null)}>
            {t("panel.backToFiles")}
          </Button>
        </div>
      ) : (
        children
      )}
    </>
  )
}
