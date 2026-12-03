"use client"

// A device page (Spec §7):
// - Unpaired remote encrypted device (`encrypted && !trust && !isLocal`): borderless centered pairing prompt only.
// - Paired/normal/local device: header (click to rename, semantic device color dot when online / amber when degraded /
//   grey when offline, E2EE lock badge), tabs: Overview (Desktop host banner on local, Agents, persistent Projects with
//   folder picker + pin/rename/archive/reorder, Recent), Conversations (grouped by Project → Session with AgentIcon,
//   Recent/Manual sort toggle + drag/menu reorder), Terminals, Files, Previews, Logs.
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useMemo, useRef, useState } from "react"
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  LaptopIcon,
  LockIcon,
  PinIcon,
  PlusIcon,
  SearchIcon,
  Settings2Icon,
  SquarePenIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { type DetailItem } from "@/components/console/detail-list"
import { PageContainer } from "@/components/console/page-header"
import { DesktopThisComputer } from "@/components/desktop/this-computer"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { TerminalsPanel } from "@/components/terminal/terminals-panel"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { DeviceAgents } from "@/components/workbench/device-agents"
import { DeviceLogsPanel } from "@/components/workbench/device-logs-panel"
import { DevicePreviewsPanel } from "@/components/workbench/device-previews-panel"
import { DeviceSettingsDialog, type DeviceSection } from "@/components/workbench/device-settings-dialog"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { E2eeLockBadge } from "@/components/workbench/e2ee-lock-badge"
import { FileBrowser } from "@/components/workbench/file-browser"
import { FolderPickerDialog } from "@/components/workbench/folder-picker"
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import { SectionLabel } from "@/components/workbench/section-label"
import { useHeaderFit } from "@/hooks/use-header-fit"
import { formatKeyFingerprint } from "@/lib/mesh/pairing"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { useRouteParams } from "@/lib/platform/route-params"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { isInstalled, type ListedAgent } from "@/lib/workbench/agents"
import { deviceInfoCache, useDevice } from "@/lib/workbench/device-info"
import { formatSize, shortAgo } from "@/lib/workbench/time"
import {
  agentLabel,
  buildProjectGroups,
  matchesQuery,
  projectName,
  sessionHref,
  sortDeviceSessions,
  tildePath,
  type DeviceProjectGroup,
  type SortMode,
} from "@/lib/workbench/tree"
import { useDeviceAgents } from "@/lib/workbench/use-device-agents"

const TABS = ["overview", "conversations", "terminals", "files", "previews", "logs"] as const
type Tab = (typeof TABS)[number]

function uptime(seconds: number, zh: boolean): string {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (zh) return d ? `${d} 天 ${h} 小时` : h ? `${h} 小时 ${m} 分钟` : `${m} 分钟`
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`
}

function formatPlatform(platform: string): string {
  if (platform === "macos" || platform === "darwin") return "macOS"
  if (platform === "windows" || platform === "win32") return "Windows"
  if (platform === "linux") return "Linux"
  return platform
}

const STATE_DOT: Partial<Record<SessionSummary["state"], string>> = {
  running: "bg-success",
  waiting: "bg-warning",
  error: "bg-destructive",
}

function SessionRow({
  s,
  deviceId,
  showAgent = true,
  draggable = false,
  dropHighlight = false,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onMoveUp,
  onMoveDown,
}: {
  s: SessionSummary
  deviceId: string
  showAgent?: boolean
  draggable?: boolean
  dropHighlight?: boolean
  onDragStart?: (e: React.DragEvent) => void
  onDragOver?: (e: React.DragEvent) => void
  onDragLeave?: () => void
  onDrop?: (e: React.DragEvent) => void
  onDragEnd?: () => void
  onMoveUp?: () => void
  onMoveDown?: () => void
}) {
  const { t, locale } = useI18n()
  const state =
    s.state === "running"
      ? t("sessions.stateRunning")
      : s.state === "waiting"
        ? t("sessions.stateWaiting")
        : s.state === "error"
          ? t("sessions.stateError")
          : undefined
  return (
    <div
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={cn(
        "group/srow flex items-center gap-1 rounded-lg transition-colors hover:bg-surface-hover",
        dropHighlight && "ring-1 ring-ring"
      )}
    >
      <Link
        href={sessionHref(deviceId, s.id)}
        className="flex min-h-10 min-w-0 flex-1 items-center gap-3 px-2 py-2"
      >
        {showAgent && <AgentIcon agent={s.agent} name={agentLabel(s.agent)} className="text-muted-foreground" />}
        <span className="min-w-0 flex-1 truncate text-sm text-foreground">{s.title || t("wb.untitled")}</span>
        {s.pinned && <PinIcon className="size-3 shrink-0 text-muted-foreground" />}
        {(STATE_DOT[s.state] || s.unread) && (
          <span title={state} className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[s.state] ?? "bg-foreground")} />
        )}
        {state && <span className="sr-only">{state}</span>}
        <span className="w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
          {shortAgo(s.updated_at, locale)}
        </span>
      </Link>
      {(onMoveUp || onMoveDown) && (
        <div className="flex shrink-0 items-center pr-1 opacity-0 transition-opacity group-hover/srow:opacity-100 group-focus-within/srow:opacity-100">
          {onMoveUp && (
            <Button variant="ghost" size="icon-xs" aria-label={t("projects.moveUp")} onClick={onMoveUp}>
              <ArrowUpIcon className="size-3" />
            </Button>
          )}
          {onMoveDown && (
            <Button variant="ghost" size="icon-xs" aria-label={t("projects.moveDown")} onClick={onMoveDown}>
              <ArrowDownIcon className="size-3" />
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

const PROJECTS_SHOWN = 6
const RECENT_SHOWN = 8

function DeviceWorkbenchPageInner() {
  const params = useRouteParams<{ deviceId: string }>("/devices/[deviceId]")
  const searchParams = useSearchParams()
  const router = useRouter()
  const { t, locale } = useI18n()
  const {
    sessions,
    deviceProjectsMap,
    preferences,
    controlClient,
    desktopState,
    isLocalDevice,
    refreshDesktopState,
    refreshDevices,
    refreshDeviceProjects,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    deleteDeviceProject,
    reorderDeviceSession,
    removeLocalDeviceTrust,
  } = useWorkbench()

  const deviceId = decodeURIComponent(params.deviceId ?? "")
  const { device, tunnelDevice, trust, encrypted, info, reload, tunnelManager } = useDevice(deviceId)
  const isLocal = Boolean(device?.is_local || isLocalDevice(deviceId))
  const unpaired = encrypted && !trust && !isLocal
  const status = info.status
  const settings = info.settings
  const tunnelError = info.error
  const sortMode: SortMode = settings?.sort_mode === "manual" ? "manual" : "recent"

  const deviceSessions = useMemo(
    () =>
      sortDeviceSessions(
        sessions.filter((s) => s.device_id === deviceId),
        sortMode
      ),
    [sessions, deviceId, sortMode]
  )

  const initialTab = searchParams.get("tab") ?? "overview"
  const [tab, setTab] = useState<Tab>(
    (TABS as readonly string[]).includes(initialTab)
      ? (initialTab as Tab)
      : initialTab === "sessions"
        ? "conversations"
        : "overview"
  )
  const [settingsOpen, setSettingsOpen] = useState(initialTab === "security")
  const [settingsSection, setSettingsSection] = useState<DeviceSection | null>(
    initialTab === "security" ? "encryption" : null
  )
  const [filter, setFilter] = useState("")
  const [cwdFilter, setCwdFilter] = useState<string | null>(searchParams.get("cwd"))

  const [editingName, setEditingName] = useState<string | null>(null)
  const cancelNameEditRef = useRef(false)
  const {
    containerRef: headerRef,
    titleRef: headerTitleRef,
    nameRef: headerNameRef,
    actionsRef: headerActionsRef,
    mainActionRef: headerMainActionRef,
    compact: headerCompact,
  } = useHeaderFit(
    [
      device?.name ?? "",
      device?.presence ?? "",
      encrypted ? "e2e" : "",
      trust ? "paired" : "",
      editingName !== null ? "editing" : "",
      locale,
    ].join("|")
  )
  const [allProjects, setAllProjects] = useState(false)
  const [addProjectOpen, setAddProjectOpen] = useState(false)
  const [renamingProject, setRenamingProject] = useState<{ project: DeviceProjectGroup; name: string } | null>(null)
  const [deletingProject, setDeletingProject] = useState<DeviceProjectGroup | null>(null)
  const [dragState, setDragState] = useState<
    | { kind: "project"; projectKey: string }
    | { kind: "session"; projectKey: string; sessionId: string }
    | null
  >(null)
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null)

  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [pairOpen, setPairOpen] = useState(false)
  const [fingerprintState, setFingerprintState] = useState<{ pub: string; fp: string } | null>(null)

  const fingerprintPub = trust?.device_pub ?? (isLocal ? (device?.e2e_public_key_hint ?? null) : null)
  useEffect(() => {
    if (!fingerprintPub) return
    let alive = true
    const pub = fingerprintPub
    void formatKeyFingerprint(pub).then((fp) => {
      if (alive) setFingerprintState({ pub, fp })
    })
    return () => {
      alive = false
    }
  }, [fingerprintPub])
  const fingerprint = fingerprintPub && fingerprintState?.pub === fingerprintPub ? fingerprintState.fp : null

  const call = async (task: () => Promise<unknown>, ok?: string) => {
    try {
      await task()
      if (ok) toast.success(ok)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const renameCurrentDevice = async (next: string) => {
    if (!device) return
    if (isLocal && tunnelManager && tunnelDevice) {
      await tunnelManager.updateDeviceSettings(tunnelDevice, { device_name: next })
      if (controlClient && desktopState?.status?.mode) {
        await controlClient.renameDevice(device.id, next).catch(() => undefined)
      }
      await refreshDesktopState()
      await refreshDevices()
      return
    }
    if (!controlClient) {
      throw new Error(t("devices.offline"))
    }
    await controlClient.renameDevice(device.id, next)
    await refreshDevices()
  }

  const handleDelete = async () => {
    if (!device) return
    setDeleting(true)
    try {
      if (isLocal) {
        const bridge = getDesktopBridge()
        if (bridge && desktopState?.status?.mode) {
          await bridge.auth.logout({ unbind: true })
          await refreshDesktopState()
          await refreshDevices()
          setDeleteOpen(false)
          return
        }
        return
      }
      if (!controlClient) return
      await controlClient.deleteDevice(device.id)
      await refreshDevices()
      setDeleteOpen(false)
      router.replace("/")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setDeleting(false)
    }
  }

  const projectRecords = useMemo(() => deviceProjectsMap[deviceId] ?? [], [deviceProjectsMap, deviceId])
  const projectGroups = useMemo(
    () => buildProjectGroups(deviceId, deviceSessions, projectRecords, sortMode),
    [deviceId, deviceSessions, projectRecords, sortMode]
  )

  const [newTerminal, setNewTerminal] = useState(false)
  const deviceAgents = useDeviceAgents({
    tunnelManager,
    device: tunnelDevice,
    deviceId,
    shown: tab === "overview" && !unpaired,
    onNews: ({ kind, entry }) =>
      kind === "installed"
        ? toast.success(t("install.done", { agent: entry.name }))
        : toast.error(t("install.failedToast", { agent: entry.name })),
  })
  const agents = useMemo((): ListedAgent[] => {
    const counts = new Map<string, number>()
    for (const s of deviceSessions) counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1)
    if (deviceAgents.entries && deviceAgents.managed) {
      return deviceAgents.entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        entry,
        installed: isInstalled(entry),
        enabled: entry.enabled,
        running: entry.running > 0,
        count: counts.get(entry.id) ?? 0,
      }))
    }
    return (status?.runtimes ?? []).map((r) => ({
      id: r.id,
      name: agentLabel(r.id, status?.runtimes),
      entry: null,
      installed: true,
      enabled: true,
      running: false,
      count: counts.get(r.id) ?? 0,
    }))
  }, [deviceAgents.entries, deviceAgents.managed, deviceSessions, status?.runtimes])

  const filteredGroups = useMemo(() => {
    const out: DeviceProjectGroup[] = []
    for (const g of projectGroups) {
      if (cwdFilter && g.cwd !== cwdFilter) continue
      const matchingSessions = filter.trim()
        ? g.sessions.filter((s) => matchesQuery(filter, s.title, s.agent, agentLabel(s.agent), s.cwd, g.name))
        : g.sessions
      const projectMatches = !filter.trim() || matchesQuery(filter, g.name, g.cwd)
      if (matchingSessions.length > 0 || (projectMatches && !filter.trim())) {
        out.push({ ...g, sessions: matchingSessions })
      }
    }
    return out
  }, [cwdFilter, filter, projectGroups])

  const details = useMemo<DetailItem[]>(() => {
    if (!device) return []
    return [
      {
        key: "presence",
        label: t("device.status"),
        value: device.presence === "online" ? t("devices.online") : t("devices.offline"),
      },
      { key: "host", label: t("device.hostname"), value: status?.hostname ?? "—" },
      {
        key: "platform",
        label: t("devices.platform"),
        value: status ? `${formatPlatform(status.platform)} · ${status.arch}` : formatPlatform(device.platform),
      },
      { key: "mode", label: t("devices.mode"), value: encrypted ? t("devices.modeEncrypted") : t("devices.modeNormal") },
      { key: "version", label: "Connector", value: status?.connector_version ?? device.connector_version ?? "—" },
      ...(status
        ? [{ key: "uptime", label: t("device.uptime"), value: uptime(status.uptime_seconds, locale === "zh-CN") }]
        : []),
      ...(settings ? [{ key: "rpc", label: t("device.rpcCap"), value: formatSize(settings.max_rpc_file_bytes) }] : []),
    ]
  }, [device, encrypted, locale, settings, status, t])

  if (!device) {
    return (
      <div className="flex-1 overflow-y-auto">
        <PageContainer>
          <div className="rounded-card bg-card p-8 text-center">
            <LaptopIcon className="mx-auto size-8 stroke-[1.5] text-muted-foreground" />
            <p className="mt-3 text-sm text-muted-foreground">{t("devices.empty")}</p>
            <Button variant="outline" size="sm" className="mt-4" render={<Link href="/" />} nativeButton={false}>
              {t("common.back")}
            </Button>
          </div>
        </PageContainer>
      </div>
    )
  }

  const online = device.presence === "online"
  const degraded = online && !unpaired && Boolean(tunnelError && tunnelError.code !== "e2e_not_paired")
  const deviceColor = resolveDeviceColor(device.id, preferences.deviceColors?.[device.id])
  const newHref = (query: Record<string, string>) =>
    `/new?${new URLSearchParams({ device: device.id, ...query }).toString()}`

  const commitName = () => {
    if (cancelNameEditRef.current) {
      cancelNameEditRef.current = false
      setEditingName(null)
      return
    }
    const next = editingName?.trim()
    setEditingName(null)
    if (!next || next === device.name) return
    if (!isLocal && !controlClient) return
    void call(() => renameCurrentDevice(next), t("common.saved"))
  }

  const refresh = () => {
    void reload()
    void deviceAgents.search()
    void refreshDeviceProjects(device.id)
    if (isLocal && !desktopState?.status?.online) {
      void refreshDesktopState()
      return
    }
    void call(async () => {
      if (!controlClient) return
      const res = await controlClient.pingDevice(device.id)
      toast.success(t("devices.pingOk", { time: res.server_time }))
    })
  }

  const ensureProjectId = async (project: DeviceProjectGroup): Promise<string> => {
    if (project.id) return project.id
    const created = await ensureDeviceProject(device.id, project.cwd, project.name)
    return created.id
  }

  const moveProject = async (list: DeviceProjectGroup[], fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    await call(async () => {
      const targetId = await ensureProjectId(target)
      const without = list.filter((_, i) => i !== fromIndex)
      const insertAt = Math.min(toIndex, without.length)
      const prevProj = insertAt > 0 ? without[insertAt - 1]! : null
      const nextProj = insertAt < without.length ? without[insertAt]! : null
      const prevId = prevProj ? await ensureProjectId(prevProj) : null
      const nextId = nextProj ? await ensureProjectId(nextProj) : null
      await reorderDeviceProject(device.id, targetId, prevId, nextId)
    })
  }

  const moveSession = async (list: SessionSummary[], fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    const without = list.filter((_, i) => i !== fromIndex)
    const insertAt = Math.min(toIndex, without.length)
    const prevId = insertAt > 0 ? without[insertAt - 1]!.id : null
    const nextId = insertAt < without.length ? without[insertAt]!.id : null
    await call(() => reorderDeviceSession(device.id, target.id, prevId, nextId))
  }

  const submitProjectRename = async () => {
    if (!renamingProject) return
    const { project, name } = renamingProject
    const next = name.trim()
    setRenamingProject(null)
    if (!next || next === project.name) return
    await call(async () => {
      const id = await ensureProjectId(project)
      await updateDeviceProject(device.id, id, { name: next })
    }, t("common.saved"))
  }

  const changeSortMode = (nextMode: SortMode) => {
    if (!tunnelManager || !tunnelDevice || !online) return
    void call(async () => {
      const updated = await tunnelManager.updateDeviceSettings(tunnelDevice, { sort_mode: nextMode })
      deviceInfoCache.patchSettings(tunnelManager, device.id, updated)
      await refreshDeviceProjects(device.id)
    })
  }

  const shownProjects = allProjects ? projectGroups : projectGroups.slice(0, PROJECTS_SHOWN)
  const displayProjectName = (p: DeviceProjectGroup) =>
    tildePath(p.cwd) === "~" && p.name === "~" ? t("newConv.homeDirectory") : p.name

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <PageContainer className="max-w-4xl flex-1 gap-6 py-8">
        {/* Header: device name (click to rename), semantic color dot when online / amber degraded / grey offline, E2EE badge */}
        <div ref={headerRef} className="flex min-w-0 items-center gap-3">
          <div ref={headerTitleRef} className={cn("flex min-w-0 items-center gap-3", editingName !== null && "flex-1")}>
            {editingName !== null ? (
              <input
                autoFocus
                value={editingName}
                aria-label={t("devices.deviceName")}
                onChange={(e) => setEditingName(e.target.value)}
                onBlur={commitName}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                  if (e.key === "Enter") {
                    e.preventDefault()
                    commitName()
                  } else if (e.key === "Escape") {
                    e.preventDefault()
                    cancelNameEditRef.current = true
                    setEditingName(null)
                  }
                }}
                className="h-10 max-w-sm min-w-0 flex-1 rounded-lg bg-card px-2 font-heading text-2xl font-semibold tracking-tight text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            ) : (
              <h1 className="flex min-w-0">
                <button
                  ref={headerNameRef as React.RefObject<HTMLButtonElement | null>}
                  type="button"
                  title={device.name}
                  onClick={() => {
                    cancelNameEditRef.current = false
                    setEditingName(device.name)
                  }}
                  className="min-w-0 truncate text-left font-heading text-2xl font-semibold tracking-tight underline-offset-4 hover:underline"
                >
                  {device.name}
                </button>
              </h1>
            )}
            <span className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground">
              <span
                className={cn(
                  "size-2 rounded-full",
                  !online ? "bg-muted-foreground/40" : degraded ? "bg-warning" : deviceColor.dotClass
                )}
              />
              {!online ? t("device.offlineCached") : degraded ? t("devices.stateProblem") : t("devices.online")}
            </span>
            {encrypted && <E2eeLockBadge paired={Boolean(trust || isLocalDevice(device.id))} compact className="shrink-0" />}
          </div>
          <div ref={headerActionsRef} className="ml-auto flex shrink-0 items-center gap-1.5">
            {!unpaired && (
              <Button
                ref={headerMainActionRef as React.RefObject<HTMLButtonElement | null>}
                size={headerCompact ? "icon-sm" : "sm"}
                disabled={!online}
                aria-label={t("wb.newConversation")}
                title={headerCompact ? t("wb.newConversation") : undefined}
                render={<Link href={newHref({})} />}
                nativeButton={false}
              >
                <PlusIcon className={headerCompact ? "size-4" : "size-3.5"} />
                {!headerCompact && t("wb.newConversation")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("device.settings")}
              title={t("device.settings")}
              onClick={() => {
                setSettingsSection(null)
                setSettingsOpen(true)
              }}
            >
              <Settings2Icon className="size-4" />
            </Button>
          </div>
        </div>

        {unpaired ? (
          <div className="flex flex-1 flex-col items-center justify-center py-20 text-center">
            <LockIcon className="size-8 stroke-[1.5] text-muted-foreground" />
            <h2 className="mt-4 text-base font-semibold text-foreground">{t("devices.unpaired")}</h2>
            <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">{t("devices.unpairedHint")}</p>
            <Button size="sm" className="mt-5" disabled={!online} onClick={() => setPairOpen(true)}>
              {t("devices.pair")}
            </Button>
            {!online && <p className="mt-2.5 text-xs text-muted-foreground">{t("newConv.offline")}</p>}
          </div>
        ) : (
          <>
            {tunnelError && tunnelError.code !== "e2e_not_paired" && (
              <p className="rounded-2xl bg-card px-4 py-3 text-sm text-destructive">
                {tunnelError.code === "e2e_required_locally" ? t("devices.locallyLockedError") : tunnelError.message}
              </p>
            )}

            <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="flex-1">
              <TabsList variant="pill" scrollable>
                <TabsTrigger value="overview">{t("devices.tabOverview")}</TabsTrigger>
                <TabsTrigger value="conversations">{t("device.tabConversations")}</TabsTrigger>
                <TabsTrigger value="terminals">{t("devices.tabTerminals")}</TabsTrigger>
                <TabsTrigger value="files">{t("devices.tabFiles")}</TabsTrigger>
                <TabsTrigger value="previews">{t("device.tabPreviews")}</TabsTrigger>
                <TabsTrigger value="logs">{t("device.tabLogs")}</TabsTrigger>
              </TabsList>

              {/* Overview */}
              <TabsContent value="overview" className="mt-6 space-y-8">
                {isLocal && <DesktopThisComputer variant="full" />}
                <DeviceAgents
                  tunnelManager={tunnelManager}
                  device={tunnelDevice}
                  online={online}
                  state={deviceAgents}
                  agents={agents}
                  loading={!status && !deviceAgents.entries && !tunnelError}
                  refreshing={info.loading}
                  onRefresh={refresh}
                  onOpenTerminal={() => {
                    setNewTerminal(true)
                    setTab("terminals")
                  }}
                />

                {/* Persistent Projects (Spec §7) */}
                <section>
                  <SectionLabel
                    action={
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={!online}
                        onClick={() => setAddProjectOpen(true)}
                      >
                        <FolderPlusIcon className="size-3.5" />
                        {t("projects.addFolder")}
                      </Button>
                    }
                  >
                    {t("device.projects")}
                  </SectionLabel>
                  {projectGroups.length === 0 ? (
                    <p className="px-2 py-2 text-sm text-muted-foreground">{t("projects.empty")}</p>
                  ) : (
                    <>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {shownProjects.map((p, idx) => {
                          const pName = displayProjectName(p)
                          const dropKey = `ov:${p.key}`
                          return (
                            <div
                              key={p.key}
                              draggable={online}
                              onDragStart={(e) => {
                                if (!online) return
                                setDragState({ kind: "project", projectKey: p.key })
                                e.dataTransfer.effectAllowed = "move"
                              }}
                              onDragOver={(e) => {
                                if (dragState?.kind !== "project") return
                                e.preventDefault()
                                setDropTargetKey(dropKey)
                              }}
                              onDragLeave={() => {
                                if (dropTargetKey === dropKey) setDropTargetKey(null)
                              }}
                              onDrop={(e) => {
                                if (dragState?.kind !== "project") return
                                e.preventDefault()
                                const fromIdx = projectGroups.findIndex((g) => g.key === dragState.projectKey)
                                setDragState(null)
                                setDropTargetKey(null)
                                if (fromIdx >= 0 && fromIdx !== idx) {
                                  void moveProject(projectGroups, fromIdx, idx)
                                }
                              }}
                              onDragEnd={() => {
                                setDragState(null)
                                setDropTargetKey(null)
                              }}
                              className={cn(
                                "flex min-w-0 items-center rounded-xl bg-card transition-colors hover:bg-surface-hover",
                                dropTargetKey === dropKey && "ring-1 ring-ring"
                              )}
                            >
                              <button
                                type="button"
                                title={t("device.projectConversations")}
                                onClick={() => {
                                  setCwdFilter(p.cwd)
                                  setTab("conversations")
                                }}
                                className="flex min-w-0 flex-1 items-center gap-3 py-2.5 pl-3 text-left"
                              >
                                <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                                <span className="min-w-0 flex-1">
                                  <span className="flex items-center gap-1.5">
                                    <span className="truncate text-sm font-medium text-foreground">{pName}</span>
                                    {p.pinned && <PinIcon className="size-3 shrink-0 text-muted-foreground" />}
                                  </span>
                                  <span className="block truncate text-xs text-muted-foreground tabular-nums" title={p.cwd}>
                                    {tildePath(p.cwd)} · {t("device.agentConversations", { count: p.sessions.length })}
                                  </span>
                                </span>
                              </button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                disabled={!online}
                                aria-label={t("device.newInProject", { name: pName })}
                                title={t("device.newInProject", { name: pName })}
                                className="shrink-0"
                                render={<Link href={newHref({ cwd: p.cwd })} />}
                                nativeButton={false}
                              >
                                <PlusIcon className="size-4" />
                              </Button>
                              <DropdownMenu>
                                <DropdownMenuTrigger
                                  render={
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      className="mr-1 shrink-0"
                                      aria-label={t("conv.more")}
                                    />
                                  }
                                >
                                  <EllipsisIcon className="size-4" />
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" className="w-48">
                                  <DropdownMenuItem
                                    disabled={!online}
                                    onClick={() => setRenamingProject({ project: p, name: pName })}
                                  >
                                    <SquarePenIcon />
                                    {t("projects.rename")}
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    disabled={!online}
                                    onClick={() =>
                                      void call(async () => {
                                        const id = await ensureProjectId(p)
                                        await updateDeviceProject(device.id, id, { pinned: !p.pinned })
                                      })
                                    }
                                  >
                                    <PinIcon />
                                    {p.pinned ? t("projects.unpin") : t("projects.pin")}
                                  </DropdownMenuItem>
                                  {online && projectGroups.length > 1 && (
                                    <>
                                      <DropdownMenuItem
                                        disabled={idx === 0}
                                        onClick={() => void moveProject(projectGroups, idx, idx - 1)}
                                      >
                                        <ArrowUpIcon />
                                        {t("projects.moveUp")}
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        disabled={idx === projectGroups.length - 1}
                                        onClick={() => void moveProject(projectGroups, idx, idx + 1)}
                                      >
                                        <ArrowDownIcon />
                                        {t("projects.moveDown")}
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    disabled={!online}
                                    onClick={() =>
                                      void call(async () => {
                                        const id = await ensureProjectId(p)
                                        await updateDeviceProject(device.id, id, { archived: true })
                                      }, t("common.saved"))
                                    }
                                  >
                                    <ArchiveIcon />
                                    {t("projects.archive")}
                                  </DropdownMenuItem>
                                  {p.id && (
                                    <DropdownMenuItem
                                      variant="destructive"
                                      disabled={!online}
                                      onClick={() => setDeletingProject(p)}
                                    >
                                      <Trash2Icon />
                                      {t("projects.delete")}
                                    </DropdownMenuItem>
                                  )}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          )
                        })}
                      </div>
                      {projectGroups.length > PROJECTS_SHOWN && (
                        <button
                          type="button"
                          aria-expanded={allProjects}
                          onClick={() => setAllProjects((v) => !v)}
                          className="mt-2 flex items-center gap-1 px-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
                        >
                          {allProjects ? t("device.showLess") : t("wb.showAll", { count: projectGroups.length })}
                          <ChevronRightIcon className={cn("size-3.5 transition-transform", allProjects && "-rotate-90")} />
                        </button>
                      )}
                    </>
                  )}
                </section>

                <section>
                  <SectionLabel
                    action={
                      deviceSessions.length > RECENT_SHOWN && (
                        <Button
                          variant="ghost"
                          size="xs"
                          className="text-muted-foreground"
                          onClick={() => setTab("conversations")}
                        >
                          {t("wb.showAll", { count: deviceSessions.length })}
                          <ChevronRightIcon className="size-3.5" />
                        </Button>
                      )
                    }
                  >
                    {t("device.recent")}
                  </SectionLabel>
                  {deviceSessions.length === 0 ? (
                    <p className="px-2 py-2 text-sm text-muted-foreground">{t("wb.deviceNoConversations")}</p>
                  ) : (
                    <div className="flex flex-col">
                      {deviceSessions.slice(0, RECENT_SHOWN).map((s) => (
                        <SessionRow key={s.id} s={s} deviceId={device.id} />
                      ))}
                    </div>
                  )}
                </section>
              </TabsContent>

              {/* Conversations (Spec §7: Project → Session with AgentIcon, Recent / Manual sort) */}
              <TabsContent value="conversations" className="mt-6 space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-56 flex-1">
                    <SearchIcon className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder={t("device.filter")}
                      aria-label={t("device.filter")}
                      className="pl-10"
                    />
                  </div>
                  {cwdFilter && (
                    <Button variant="outline" size="sm" onClick={() => setCwdFilter(null)}>
                      <FolderIcon className="size-3.5" />
                      {t("device.filterProject", { name: projectName(cwdFilter) })}
                      <XIcon className="size-3.5" />
                    </Button>
                  )}
                  <DropdownSelect
                    value={sortMode}
                    disabled={!online || !tunnelManager || !tunnelDevice}
                    label={t("device.sortMode")}
                    options={[
                      { value: "recent", label: t("device.sortRecent") },
                      { value: "manual", label: t("device.sortManual") },
                    ]}
                    onChange={(v) => changeSortMode(v === "manual" ? "manual" : "recent")}
                    align="end"
                  />
                  <Button variant="outline" size="sm" disabled={!online} onClick={() => setAddProjectOpen(true)}>
                    <FolderPlusIcon className="size-3.5" />
                    {t("projects.addFolder")}
                  </Button>
                </div>

                {filteredGroups.length === 0 ? (
                  <p className="px-2 py-6 text-center text-sm text-muted-foreground">
                    {deviceSessions.length ? t("device.noMatches") : t("wb.deviceNoConversations")}
                  </p>
                ) : (
                  filteredGroups.map((p, projIdx) => {
                    const pName = displayProjectName(p)
                    const dropProjKey = `conv:${p.key}`
                    return (
                      <section
                        key={p.key}
                        draggable={online && !filter.trim() && !cwdFilter}
                        onDragStart={(e) => {
                          if (!online || filter.trim() || cwdFilter) return
                          setDragState({ kind: "project", projectKey: p.key })
                          e.dataTransfer.effectAllowed = "move"
                        }}
                        onDragOver={(e) => {
                          if (dragState?.kind !== "project") return
                          e.preventDefault()
                          setDropTargetKey(dropProjKey)
                        }}
                        onDragLeave={() => {
                          if (dropTargetKey === dropProjKey) setDropTargetKey(null)
                        }}
                        onDrop={(e) => {
                          if (dragState?.kind !== "project") return
                          e.preventDefault()
                          const fromIdx = filteredGroups.findIndex((g) => g.key === dragState.projectKey)
                          setDragState(null)
                          setDropTargetKey(null)
                          if (fromIdx >= 0 && fromIdx !== projIdx) {
                            void moveProject(filteredGroups, fromIdx, projIdx)
                          }
                        }}
                        onDragEnd={() => {
                          setDragState(null)
                          setDropTargetKey(null)
                        }}
                        className={cn("pt-2", dropTargetKey === dropProjKey && "rounded-xl ring-1 ring-ring")}
                      >
                        <SectionLabel
                          action={
                            <div className="flex items-center gap-1">
                              {online && !filter.trim() && !cwdFilter && filteredGroups.length > 1 && (
                                <>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    disabled={projIdx === 0}
                                    aria-label={t("projects.moveUp")}
                                    onClick={() => void moveProject(filteredGroups, projIdx, projIdx - 1)}
                                  >
                                    <ArrowUpIcon className="size-3.5" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    disabled={projIdx === filteredGroups.length - 1}
                                    aria-label={t("projects.moveDown")}
                                    onClick={() => void moveProject(filteredGroups, projIdx, projIdx + 1)}
                                  >
                                    <ArrowDownIcon className="size-3.5" />
                                  </Button>
                                </>
                              )}
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                disabled={!online}
                                aria-label={t("device.newInProject", { name: pName })}
                                title={t("device.newInProject", { name: pName })}
                                render={<Link href={newHref({ cwd: p.cwd })} />}
                                nativeButton={false}
                              >
                                <PlusIcon className="size-3.5" />
                              </Button>
                            </div>
                          }
                        >
                          <span className="inline-flex items-center gap-1.5" title={p.cwd}>
                            <FolderIcon className="size-3.5 shrink-0" />
                            <span>{pName}</span>
                            {p.pinned && <PinIcon className="size-3 shrink-0" />}
                            <span className="font-normal opacity-70">{tildePath(p.cwd)}</span>
                            <span className="font-normal tabular-nums opacity-70">· {p.sessions.length}</span>
                          </span>
                        </SectionLabel>
                        {p.sessions.length === 0 ? (
                          <p className="px-2 py-2 text-xs text-muted-foreground">{t("projects.emptySessions")}</p>
                        ) : (
                          <div className="flex flex-col">
                            {p.sessions.map((s, sIdx) => {
                              const sDropKey = `csess:${p.key}:${s.id}`
                              return (
                                <SessionRow
                                  key={s.id}
                                  s={s}
                                  deviceId={device.id}
                                  showAgent
                                  draggable={online && !filter.trim()}
                                  dropHighlight={dropTargetKey === sDropKey}
                                  onDragStart={(e) => {
                                    if (!online || filter.trim()) return
                                    e.stopPropagation()
                                    setDragState({ kind: "session", projectKey: p.key, sessionId: s.id })
                                    e.dataTransfer.effectAllowed = "move"
                                  }}
                                  onDragOver={(e) => {
                                    if (dragState?.kind !== "session" || dragState.projectKey !== p.key) return
                                    e.preventDefault()
                                    setDropTargetKey(sDropKey)
                                  }}
                                  onDragLeave={() => {
                                    if (dropTargetKey === sDropKey) setDropTargetKey(null)
                                  }}
                                  onDrop={(e) => {
                                    if (dragState?.kind !== "session" || dragState.projectKey !== p.key) return
                                    e.preventDefault()
                                    e.stopPropagation()
                                    const fromIdx = p.sessions.findIndex((item) => item.id === dragState.sessionId)
                                    setDragState(null)
                                    setDropTargetKey(null)
                                    if (fromIdx >= 0 && fromIdx !== sIdx) {
                                      void moveSession(p.sessions, fromIdx, sIdx)
                                    }
                                  }}
                                  onDragEnd={() => {
                                    setDragState(null)
                                    setDropTargetKey(null)
                                  }}
                                  onMoveUp={
                                    online && !filter.trim() && sIdx > 0
                                      ? () => void moveSession(p.sessions, sIdx, sIdx - 1)
                                      : undefined
                                  }
                                  onMoveDown={
                                    online && !filter.trim() && sIdx < p.sessions.length - 1
                                      ? () => void moveSession(p.sessions, sIdx, sIdx + 1)
                                      : undefined
                                  }
                                />
                              )
                            })}
                          </div>
                        )}
                      </section>
                    )
                  })
                )}
              </TabsContent>

              {/* Terminals */}
              <TabsContent value="terminals" className="mt-6">
                <TerminalsPanel
                  tunnelManager={tunnelManager}
                  device={tunnelDevice}
                  defaultCwd={status?.cwd || undefined}
                  openNew={newTerminal}
                  onNewOpened={() => setNewTerminal(false)}
                />
              </TabsContent>

              {/* Files */}
              <TabsContent value="files" className="mt-6 flex flex-col">
                <FileBrowser
                  tunnelManager={tunnelManager}
                  device={tunnelDevice}
                  initialPath={searchParams.get("path") ?? undefined}
                  layout="split"
                  className="lg:min-h-[28rem] lg:flex-1"
                />
              </TabsContent>

              {/* Previews */}
              <TabsContent value="previews" className="mt-6">
                <DevicePreviewsPanel
                  tunnelManager={tunnelManager}
                  device={tunnelDevice}
                  online={online}
                  encrypted={encrypted}
                />
              </TabsContent>

              {/* Logs */}
              <TabsContent value="logs" className="mt-6">
                <DeviceLogsPanel tunnelManager={tunnelManager} device={tunnelDevice} online={online} />
              </TabsContent>
            </Tabs>
          </>
        )}
      </PageContainer>

      <DeviceSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        section={settingsSection}
        onSection={setSettingsSection}
        name={device.name}
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        encrypted={encrypted}
        isLocal={isLocal}
        trust={trust ?? null}
        fingerprint={fingerprint}
        settings={settings ?? null}
        details={details}
        onRename={renameCurrentDevice}
        onSettings={(updated) => tunnelManager && deviceInfoCache.patchSettings(tunnelManager, device.id, updated)}
        onPair={() => setPairOpen(true)}
        onUnpin={() => removeLocalDeviceTrust(deviceId)}
        onDelete={!isLocal || Boolean(desktopState?.status?.mode) ? () => setDeleteOpen(true) : undefined}
      />

      <PairDeviceDialog
        open={pairOpen}
        onOpenChange={(open) => {
          setPairOpen(open)
          if (!open) void reload()
        }}
        deviceNameHint={device.name}
        deviceId={device.id}
      />

      <FolderPickerDialog
        open={addProjectOpen}
        onOpenChange={setAddProjectOpen}
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        start={settings?.default_cwd ?? status?.cwd ?? undefined}
        onPick={(path) => {
          setAddProjectOpen(false)
          void call(() => ensureDeviceProject(device.id, path), t("common.saved"))
        }}
      />

      <Dialog open={Boolean(renamingProject)} onOpenChange={(open) => !open && setRenamingProject(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("projects.renameTitle")}</DialogTitle>
          </DialogHeader>
          <form
            id="device-project-rename"
            onSubmit={(e) => {
              e.preventDefault()
              void submitProjectRename()
            }}
          >
            <Input
              autoFocus
              value={renamingProject?.name ?? ""}
              placeholder={t("projects.renamePlaceholder")}
              aria-label={t("projects.renameTitle")}
              onChange={(e) => setRenamingProject((r) => (r ? { ...r, name: e.target.value } : r))}
            />
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenamingProject(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" form="device-project-rename">
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deletingProject)}
        onOpenChange={(open) => {
          if (!open) setDeletingProject(null)
        }}
        title={t("projects.deleteConfirmTitle", { name: deletingProject ? displayProjectName(deletingProject) : "" })}
        description={t("projects.deleteConfirmDesc")}
        confirmLabel={t("projects.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          if (!deletingProject?.id) return
          const targetId = deletingProject.id
          setDeletingProject(null)
          await call(() => deleteDeviceProject(device.id, targetId), t("common.saved"))
        }}
      />

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t("devices.deleteConfirmTitle", { name: device.name })}
        description={t("devices.deleteConfirmDesc")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={deleting}
        onConfirm={() => void handleDelete()}
      />
    </div>
  )
}

export default function DeviceWorkbenchPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <DeviceWorkbenchPageInner />
    </Suspense>
  )
}
