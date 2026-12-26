"use client"

// A device page (Spec §7):
// - Unpaired remote encrypted device (`encrypted && !trust && !isLocal`): borderless centered pairing prompt only.
// - Paired/normal/local device: header (click to rename, semantic device color dot when online / amber when degraded /
//   grey when offline, E2EE lock badge), tabs: Overview (Desktop host banner on local, Agents, persistent Projects with
//   folder picker + pin/rename/archive/reorder, Recent), Conversations (grouped by Project → Session with AgentIcon,
//   Recent/Manual sort toggle + drag/menu reorder), Terminals, Files, Previews, Logs, Status (live host load).
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  EllipsisIcon,
  EyeOffIcon,
  FolderIcon,
  FolderPlusIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Settings2Icon,
  SquarePenIcon,
  UsersIcon,
  WaypointsIcon,
  WifiIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { type DetailItem } from "@/components/console/detail-list"
import { PageContainer } from "@/components/console/page-header"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { TerminalsPanel } from "@/components/terminal/terminals-panel"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropInsertionLine } from "@/components/ui/drop-insertion-line"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { useSidebar } from "@/components/ui/sidebar"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { DeviceAgents } from "@/components/workbench/device-agents"
import { DeviceLoadPanel } from "@/components/workbench/device-load-panel"
import { DeviceLogsPanel } from "@/components/workbench/device-logs-panel"
import { DevicePreviewsPanel } from "@/components/workbench/device-previews-panel"
import { DeviceSettingsDialog, type DeviceSection } from "@/components/workbench/device-settings-dialog"
import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import { SessionStatusIndicator, useDeviceState } from "@/components/workbench/device-status"
import { E2eeLockBadge } from "@/components/workbench/e2ee-lock-badge"
import { FileBrowser } from "@/components/workbench/file-browser"
import { LocalFolderOpenButton } from "@/components/workbench/local-file-actions"
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import { ProjectDialog, type ProjectDialogState } from "@/components/workbench/project-dialog"
import { SectionLabel } from "@/components/workbench/section-label"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useHeaderFit } from "@/hooks/use-header-fit"
import { useIsMobile } from "@/hooks/use-mobile"
import { formatKeyFingerprint } from "@/lib/mesh/pairing"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { openContextMenu } from "@/lib/platform/context-menu"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { useRouteParams } from "@/lib/platform/route-params"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isImeComposing } from "@/lib/ui/ime"
import {
  isCloudRelayedLanDevice,
  isLanDevice,
  isSharedDevice,
  type ProjectRecordView,
  type SessionSummary,
} from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { isInstalled, type ListedAgent } from "@/lib/workbench/agents"
import { deviceInfoCache, useDevice, useTemporarySessionContext } from "@/lib/workbench/device-info"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
  type DropEdge,
  type DropTarget,
} from "@/lib/workbench/drag-reorder"
import { toggleIn, useLocalPrefs } from "@/lib/workbench/local-prefs"
import { formatSize, shortAgo } from "@/lib/workbench/time"
import {
  agentLabel,
  buildProjectGroups,
  explicitProjectCwdSet,
  filterVisibleSessions,
  formatProjectDisplayName,
  isTemporarySession,
  matchesQuery,
  projectCwdOf,
  projectName,
  sessionHref,
  sessionKey,
  sortDeviceSessions,
  tildePath,
  type DeviceProjectGroup,
  type SortMode,
} from "@/lib/workbench/tree"
import { useDeviceAgents } from "@/lib/workbench/use-device-agents"

const TABS = ["overview", "conversations", "terminals", "files", "previews", "logs", "status"] as const
type Tab = (typeof TABS)[number]
const EMPTY_PROJECT_RECORDS: ProjectRecordView[] = []

function resolveDeviceSettingsDeepLink(raw: string | null): DeviceSection | null {
  if (!raw) return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === "general" || normalized === "1") return "general"
  if (normalized === "encryption" || normalized === "remote" || normalized === "security") return "encryption"
  if (normalized === "lan" || normalized === "local-network" || normalized === "network") return "lan"
  if (normalized === "permissions" || normalized === "mcp" || normalized === "external") return "permissions"
  if (normalized === "sharing" || normalized === "share" || normalized === "collaborators") return "sharing"
  if (normalized === "hidden" || normalized === "archived") return "hidden"
  return "general"
}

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

function SessionRow({
  s,
  deviceId,
  pinned = false,
  showAgent = true,
  draggable = false,
  dragging = false,
  dropEdge = null,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onMoveUp,
  onMoveDown,
  onTogglePin,
  onHide,
}: {
  s: SessionSummary
  deviceId: string
  pinned?: boolean
  showAgent?: boolean
  draggable?: boolean
  dragging?: boolean
  dropEdge?: DropEdge | null
  onDragStart?: (e: React.DragEvent) => void
  onDragOver?: (e: React.DragEvent) => void
  onDragLeave?: (e: React.DragEvent) => void
  onDrop?: (e: React.DragEvent) => void
  onDragEnd?: () => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  onTogglePin?: () => void
  onHide?: () => void
}) {
  const { t, locale } = useI18n()
  const router = useRouter()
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
      onContextMenu={(e) =>
        openContextMenu(e, [
          {
            id: "open",
            label: t("contextMenu.openConversation"),
            icon: "message-square",
            onSelect: () => router.push(sessionHref(deviceId, s.id)),
          },
          onTogglePin
            ? {
                id: "pin",
                label: pinned ? t("wb.unpin") : t("wb.pin"),
                icon: pinned ? "pin-off" : "pin",
                onSelect: onTogglePin,
              }
            : null,
          onMoveUp
            ? {
                id: "move-up",
                label: t("projects.moveUp"),
                icon: "arrow-up",
                onSelect: onMoveUp,
              }
            : null,
          onMoveDown
            ? {
                id: "move-down",
                label: t("projects.moveDown"),
                icon: "arrow-down",
                onSelect: onMoveDown,
              }
            : null,
          {
            id: "copy-id",
            label: t("conv.copyId"),
            icon: "copy",
            onSelect: () =>
              void navigator.clipboard
                ?.writeText(s.id)
                .then(() => toast.success(t("common.copied")))
                .catch(() => toast.error(t("common.copyFailed"))),
          },
          onHide ? { type: "separator" } : null,
          onHide
            ? {
                id: "hide",
                label: t("conv.hide"),
                icon: "eye-off",
                onSelect: onHide,
              }
            : null,
        ])
      }
      className={cn(
        "group/srow relative flex items-center gap-1 rounded-lg transition-colors hover:bg-surface-hover",
        dragging && "opacity-45 transition-opacity motion-reduce:transition-none"
      )}
    >
      <DropInsertionLine edge={dropEdge} placement="flush" />
      <Link
        href={sessionHref(deviceId, s.id)}
        className="flex min-h-10 min-w-0 flex-1 items-center gap-3 px-2 py-2"
      >
        {showAgent && <AgentIcon agent={s.agent} name={agentLabel(s.agent)} className="text-muted-foreground" />}
        <span className="min-w-0 flex-1 truncate text-sm text-foreground">{s.title || t("wb.untitled")}</span>
        {pinned && <PinIcon className="size-3 shrink-0 text-muted-foreground" />}
        {s.state === "running" || s.state === "waiting" || s.state === "error" ? (
          <span title={state} className="flex shrink-0 items-center">
            <SessionStatusIndicator state={s.state} />
          </span>
        ) : s.unread ? (
          <span className="size-1.5 shrink-0 rounded-full bg-foreground" />
        ) : null}
        {state && <span className="sr-only">{state}</span>}
        <span className="w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
          {shortAgo(s.updated_at, locale)}
        </span>
      </Link>
      {(onMoveUp || onMoveDown || onTogglePin || onHide) && (
        <div className="flex shrink-0 items-center pr-1 opacity-0 transition-opacity group-hover/srow:opacity-100 group-focus-within/srow:opacity-100">
          {onTogglePin && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={pinned ? t("wb.unpin") : t("wb.pin")}
              title={pinned ? t("wb.unpin") : t("wb.pin")}
              onClick={onTogglePin}
            >
              {pinned ? <PinOffIcon className="size-3" /> : <PinIcon className="size-3" />}
            </Button>
          )}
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
          {onHide && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("conv.hide")}
              title={t("conv.hide")}
              className="text-muted-foreground hover:text-foreground"
              onClick={onHide}
            >
              <EyeOffIcon className="size-3" />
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
    activeAccount,
    sessions,
    deviceProjectsMap,
    devicesLoaded,
    meshError,
    retryMesh,
    controlClient,
    desktopState,
    isLocalDevice,
    refreshDesktopState,
    refreshLanPeers,
    refreshDevices,
    refreshSessions,
    patchLocalSessionMeta,
    refreshDeviceProjects,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    reorderDeviceSession,
    setDeviceSessionHidden,
    removeLocalDeviceTrust,
    updateDeviceAppearance,
    signOutAccount,
  } = useWorkbench()
  const { requestNormalFallbackConfirm, setFullscreenExit } = useWorkbenchUi()
  const { state: sidebarState } = useSidebar()
  const isMobile = useIsMobile()
  const [prefs, setPrefs] = useLocalPrefs(activeAccount?.accountId)
  const localPins = useMemo(() => new Set(prefs.pins), [prefs.pins])
  const isSessionPinned = useCallback(
    (s: SessionSummary) => s.pinned || localPins.has(sessionKey(s)),
    [localPins]
  )

  const deviceId = params.deviceId ?? ""
  const { device, tunnelDevice, trust, encrypted, info, reload, tunnelManager } = useDevice(deviceId)
  const isLocal = Boolean(device?.is_local || isLocalDevice(deviceId))
  const isLan = Boolean(device && isLanDevice(device))
  const isCloudRelayed = Boolean(device && isCloudRelayedLanDevice(device))
  const isShared = Boolean(device && isSharedDevice(device))
  const sharedOwner = device?.owner_display_name?.trim() || t("devices.sharedBadge")
  const unpaired = encrypted && !trust && !isLocal && !isLan
  const status = info.status
  const settings = info.settings
  const tunnelError = info.error
  const sortMode: SortMode = settings?.sort_mode === "manual" ? "manual" : "recent"

  const searchTabParam = searchParams.get("tab")
  const searchCwdParam = searchParams.get("cwd")
  const searchSettingsParam = searchParams.get("settings")
  const initialDeepLinkSection = resolveDeviceSettingsDeepLink(searchSettingsParam)
  const searchKey = `${searchTabParam ?? ""}|${searchCwdParam ?? ""}|${searchSettingsParam ?? ""}`
  const initialTab = searchTabParam ?? "overview"
  const [seenSearchKey, setSeenSearchKey] = useState(searchKey)
  const [tab, setTab] = useState<Tab>(
    (TABS as readonly string[]).includes(initialTab)
      ? (initialTab as Tab)
      : initialTab === "sessions"
        ? "conversations"
        : "overview"
  )
  const activeTab: Tab =
    (isShared && (tab === "logs" || tab === "status")) || (isLan && tab === "previews") ? "overview" : tab
  const [fullscreenTab, setFullscreenTab] = useState<"terminals" | "files" | null>(null)
  const workspaceFullscreen =
    !unpaired && (activeTab === "terminals" || activeTab === "files") && fullscreenTab === activeTab
  useEffect(() => {
    if (!workspaceFullscreen) {
      setFullscreenExit(null)
      return
    }
    setFullscreenExit({ label: t("md.exitFullscreen"), onExit: () => setFullscreenTab(null) })
    return () => setFullscreenExit(null)
  }, [setFullscreenExit, t, workspaceFullscreen])
  const [settingsOpen, setSettingsOpen] = useState(
    initialTab === "security" || initialDeepLinkSection !== null
  )
  const [settingsSection, setSettingsSection] = useState<DeviceSection | null>(
    initialDeepLinkSection ?? (initialTab === "security" ? "encryption" : null)
  )
  const [filter, setFilter] = useState("")
  const [cwdFilter, setCwdFilter] = useState<string | null>(searchCwdParam)

  if (seenSearchKey !== searchKey) {
    setSeenSearchKey(searchKey)
    if (searchTabParam) {
      if ((TABS as readonly string[]).includes(searchTabParam)) {
        setTab(searchTabParam as Tab)
      } else if (searchTabParam === "sessions") {
        setTab("conversations")
      } else if (searchTabParam === "security") {
        setSettingsSection("encryption")
        setSettingsOpen(true)
      }
    }
    if (initialDeepLinkSection !== null) {
      setSettingsSection(initialDeepLinkSection)
      setSettingsOpen(true)
    }
    setCwdFilter(searchCwdParam)
  }

  // Strip `?settings=...` immediately via `router.replace` so refreshing the page never re-opens the dialog.
  useEffect(() => {
    if (!searchSettingsParam) return
    const next = new URLSearchParams(searchParams.toString())
    next.delete("settings")
    const qs = next.toString()
    router.replace(
      `/devices/${encodeURIComponent(deviceId)}${qs ? `?${qs}` : ""}`,
      { scroll: false }
    )
  }, [deviceId, router, searchParams, searchSettingsParam])

  const projectRecords = useMemo(
    () => deviceProjectsMap[deviceId] ?? EMPTY_PROJECT_RECORDS,
    [deviceProjectsMap, deviceId]
  )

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
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState>(null)
  const [dragState, setDragState] = useState<
    | { kind: "project"; projectKey: string }
    | { kind: "session"; projectKey: string; sessionId: string }
    | null
  >(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)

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
    await updateDeviceAppearance(device.id, { name: next })
    void reload()
  }

  const handleDelete = async () => {
    if (!device) return
    setDeleting(true)
    try {
      if (isLocal) {
        if (activeAccount) {
          await signOutAccount()
        } else {
          const bridge = getDesktopBridge()
          if (bridge && desktopState?.status?.mode) {
            await bridge.auth.logout({ unbind: true })
            await refreshDesktopState()
          }
        }
        await refreshDevices()
        setDeleteOpen(false)
        router.replace("/")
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

  const deviceIds = useMemo(() => [deviceId], [deviceId])
  const extraAgentEntries = useMemo(
    () => (deviceAgents.entries ? { [deviceId]: deviceAgents.entries } : undefined),
    [deviceAgents.entries, deviceId]
  )
  const tempContext = useTemporarySessionContext(deviceIds, extraAgentEntries)
  const deviceSessions = useMemo(
    () =>
      sortDeviceSessions(
        filterVisibleSessions(
          sessions.filter((s) => s.device_id === deviceId),
          deviceProjectsMap,
          { tempContext, localPins }
        ),
        sortMode,
        localPins
      ),
    [deviceId, deviceProjectsMap, localPins, sessions, sortMode, tempContext]
  )
  const liveDeviceState = useDeviceState(
    device ?? { id: deviceId, presence: "offline", mode_hint: "normal", is_local: false }
  )

  const projectGroups = useMemo(
    () => buildProjectGroups(deviceId, deviceSessions, projectRecords, sortMode, localPins, tempContext),
    [deviceId, deviceSessions, projectRecords, sortMode, localPins, tempContext]
  )

  const pinnedFromHiddenProjects = useMemo(() => {
    const groupedIds = new Set<string>()
    for (const g of projectGroups) {
      for (const s of g.sessions) groupedIds.add(s.id)
    }
    const explicitManualCwds = explicitProjectCwdSet(projectRecords)
    return deviceSessions.filter(
      (s) =>
        isSessionPinned(s) &&
        !groupedIds.has(s.id) &&
        !isTemporarySession(s, tempContext, explicitManualCwds)
    )
  }, [deviceSessions, isSessionPinned, projectGroups, projectRecords, tempContext])

  const filteredPinnedFromHidden = useMemo(() => {
    if (cwdFilter) return []
    if (!filter.trim()) return pinnedFromHiddenProjects
    return pinnedFromHiddenProjects.filter((s) =>
      matchesQuery(filter, s.title, s.agent, agentLabel(s.agent), s.cwd)
    )
  }, [cwdFilter, filter, pinnedFromHiddenProjects])

  const temporarySessions = useMemo(() => {
    const explicitManualCwds = explicitProjectCwdSet(projectRecords)
    return deviceSessions.filter((s) => isTemporarySession(s, tempContext, explicitManualCwds))
  }, [deviceSessions, projectRecords, tempContext])

  const filteredTemporarySessions = useMemo(() => {
    if (cwdFilter) return []
    if (!filter.trim()) return temporarySessions
    return temporarySessions.filter((s) => matchesQuery(filter, s.title, s.agent, agentLabel(s.agent), s.cwd))
  }, [cwdFilter, filter, temporarySessions])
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

  const normalizedCwdFilter = useMemo(() => (cwdFilter ? projectCwdOf(cwdFilter) : null), [cwdFilter])

  const filteredGroups = useMemo(() => {
    const out: DeviceProjectGroup[] = []
    for (const g of projectGroups) {
      if (normalizedCwdFilter && g.cwd !== normalizedCwdFilter) continue
      const matchingSessions = filter.trim()
        ? g.sessions.filter((s) => matchesQuery(filter, s.title, s.agent, agentLabel(s.agent), s.cwd, g.name))
        : g.sessions
      const projectMatches = !filter.trim() || matchesQuery(filter, g.name, g.cwd)
      if (matchingSessions.length > 0 || projectMatches) {
        out.push({ ...g, sessions: matchingSessions })
      }
    }
    return out
  }, [filter, normalizedCwdFilter, projectGroups])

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

  const deviceOnline = device?.presence === "online"
  const activeTunnelError =
    tunnelError && tunnelError.code !== "e2e_not_paired" && tunnelError.code !== "tunnel_revoked"
      ? tunnelError
      : null
  const isTerminalTunnelError = Boolean(
    activeTunnelError &&
      (activeTunnelError.code === "e2e_required_locally" ||
        activeTunnelError.code === "e2e_not_paired" ||
        activeTunnelError.code === "tunnel_revoked")
  )
  const retryDeviceNow = useCallback(() => {
    void reload()
    void deviceAgents.search()
    if (deviceId) void refreshDeviceProjects(deviceId)
  }, [deviceAgents, deviceId, refreshDeviceProjects, reload])

  // Auto-reconnect when an online device fails its status/tunnel read transiently (with jittered backoff + foreground wake).
  const [deviceReconnectAttempt, setDeviceReconnectAttempt] = useState(0)
  const [deviceReconnectedFlash, setDeviceReconnectedFlash] = useState(false)
  const wasDeviceErroredRef = useRef(false)
  const shouldAutoReconnectDevice = Boolean(device && deviceOnline && activeTunnelError && !isTerminalTunnelError)

  useEffect(() => {
    if (!shouldAutoReconnectDevice) {
      queueMicrotask(() => setDeviceReconnectAttempt(0))
      return
    }
    wasDeviceErroredRef.current = true
    const abort = new AbortController()
    let attempt = 0
    void (async () => {
      while (!abort.signal.aborted) {
        attempt += 1
        setDeviceReconnectAttempt(attempt)
        const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1500, 20_000), abort.signal)
        if (outcome === "aborted") return
        if (outcome === "woken") attempt = 0
        await reload()
        if (abort.signal.aborted) return
        void deviceAgents.search()
        if (deviceId) void refreshDeviceProjects(deviceId)
      }
    })()
    return () => abort.abort()
  }, [deviceAgents, deviceId, refreshDeviceProjects, reload, shouldAutoReconnectDevice])

  useEffect(() => {
    if (!device || !deviceOnline) {
      wasDeviceErroredRef.current = false
      return
    }
    if (!activeTunnelError && wasDeviceErroredRef.current) {
      wasDeviceErroredRef.current = false
      const showId = window.setTimeout(() => setDeviceReconnectedFlash(true), 0)
      const hideId = window.setTimeout(() => setDeviceReconnectedFlash(false), 1_600)
      return () => {
        window.clearTimeout(showId)
        window.clearTimeout(hideId)
      }
    }
  }, [activeTunnelError, device, deviceOnline])

  const deviceCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!device || !deviceOnline || unpaired) return []
    const list: StatusCapsuleItem[] = []
    if (activeTunnelError) {
      if (activeTunnelError.code === "e2e_required_locally") {
        list.push({
          id: `device-tunnel-e2ee-${device.id}`,
          tone: "danger",
          icon: "danger",
          label: t("statusCapsule.deviceConnectFailed"),
          detail: t(isDesktopApp() ? "devices.locallyLockedErrorDesktop" : "devices.locallyLockedError"),
          ...(device.mode_hint === "normal" && trust
            ? {
                action: {
                  label: t("devices.normalFallbackAction"),
                  onClick: () => requestNormalFallbackConfirm(device.id),
                },
              }
            : {}),
        })
      } else if (deviceReconnectAttempt > 0) {
        list.push({
          id: `device-tunnel-reconnecting-${device.id}`,
          tone: "info",
          icon: "reconnecting",
          label: t("statusCapsule.deviceReconnecting"),
          detail: t("statusCapsule.reconnectingAttempt", { attempt: deviceReconnectAttempt }),
          technicalDetail: activeTunnelError.message,
          action: {
            label: t("statusCapsule.retryNow"),
            loading: info.loading,
            onClick: retryDeviceNow,
          },
        })
      } else {
        list.push({
          id: `device-tunnel-error-${device.id}`,
          tone: "danger",
          icon: "danger",
          label: t("statusCapsule.deviceConnectFailed"),
          technicalDetail: activeTunnelError.message,
          action: {
            label: t("statusCapsule.retryNow"),
            loading: info.loading,
            onClick: retryDeviceNow,
          },
        })
      }
    } else if (deviceAgents.error) {
      list.push({
        id: `device-agents-error-${device.id}`,
        tone: "danger",
        icon: "danger",
        label: t("devices.agentsLoadFailed"),
        technicalDetail: deviceAgents.error,
        action: {
          label: t("statusCapsule.retryNow"),
          loading: info.loading,
          onClick: retryDeviceNow,
        },
      })
    } else if (deviceReconnectedFlash) {
      list.push({
        id: `device-reconnected-${device.id}`,
        tone: "success",
        icon: "reconnected",
        label: t("statusCapsule.reconnected"),
      })
    }
    return list
  }, [
    activeTunnelError,
    device,
    deviceAgents.error,
    deviceOnline,
    deviceReconnectAttempt,
    deviceReconnectedFlash,
    info.loading,
    requestNormalFallbackConfirm,
    retryDeviceNow,
    t,
    trust,
    unpaired,
  ])

  useStatusCapsuleNotice("device-page", deviceCapsuleItems, 80)

  if (!device) {
    if (!devicesLoaded) {
      if (meshError) {
        return (
          <div className="flex flex-1 flex-col items-center justify-center px-6 py-20 text-center">
            <CircleAlertIcon className="size-8 stroke-[1.5] text-destructive" />
            <p className="mt-4 text-sm font-medium text-foreground">{t("devices.listLoadFailed")}</p>
            <p className="mt-1.5 max-w-md text-xs text-muted-foreground">{meshError}</p>
            <div className="mt-5 flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={retryMesh}>
                <RefreshCwIcon className="size-3.5" />
                {t("wb.retry")}
              </Button>
              <Button variant="ghost" size="sm" render={<Link href="/" />} nativeButton={false}>
                {t("common.back")}
              </Button>
            </div>
          </div>
        )
      }
      return <FullPageSpinner label={t("common.loading")} />
    }
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-20 text-center">
        <LaptopIcon className="size-8 stroke-[1.5] text-muted-foreground" />
        <p className="mt-4 text-sm text-muted-foreground">{t("devices.empty")}</p>
        <Button variant="outline" size="sm" className="mt-5" render={<Link href="/" />} nativeButton={false}>
          {t("common.back")}
        </Button>
      </div>
    )
  }

  const online = device.presence === "online"
  const degraded = liveDeviceState.state === "problem"
  const deviceColor = liveDeviceState.color
  const agentsError = activeTunnelError?.message ?? deviceAgents.error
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
    if (!isLocal && !isLan && !controlClient) return
    void call(() => renameCurrentDevice(next), t("common.saved"))
  }

  const refresh = () => {
    void reload()
    void deviceAgents.search()
    void refreshDeviceProjects(device.id)
    if (isLan) {
      void refreshLanPeers()
      return
    }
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

  const toggleSessionPin = (s: SessionSummary) => {
    const nextPinned = !isSessionPinned(s)
    setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(s), nextPinned) }))
    patchLocalSessionMeta(s.device_id, s.id, { pinned: nextPinned })
    if (tunnelManager && tunnelDevice && online) {
      void tunnelManager
        .setSessionPinned(tunnelDevice, s.id, nextPinned)
        .catch(() => {
          void refreshSessions(s.device_id)
        })
    }
  }

  const hideSession = async (target: SessionSummary) => {
    const wasPinned = isSessionPinned(target)
    try {
      setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(target), false) }))
      await setDeviceSessionHidden(device.id, target.id, true, { unpin: wasPinned })
      toast.success(t("conv.hiddenToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void setDeviceSessionHidden(device.id, target.id, false)
              .then(() => toast.success(t("conv.unhiddenToast")))
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          },
        },
      })
    } catch (err) {
      if (wasPinned) {
        setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(target), true) }))
      }
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const hideProject = async (p: DeviceProjectGroup) => {
    try {
      const id = await ensureProjectId(p)
      const wasPinned = Boolean(p.pinned)
      await updateDeviceProject(device.id, id, { pinned: false, archived: true })
      toast.success(t("projects.hiddenToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void updateDeviceProject(device.id, id, {
              archived: false,
              ...(wasPinned ? { pinned: true } : {}),
            })
              .then(() => toast.success(t("device.unhiddenToast")))
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          },
        },
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const syncManualSortAfterReorder = () => {
    if (!tunnelManager || !tunnelDevice) return
    if (settings && settings.sort_mode !== "manual") {
      deviceInfoCache.patchSettings(tunnelManager, device.id, { ...settings, sort_mode: "manual" })
    }
    void reload()
  }

  const moveProject = async (list: DeviceProjectGroup[], fromIndex: number, toIndex: number) => {
    if (isShared) return
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    if (list[toIndex]!.pinned !== target.pinned) return
    const partition = list.filter((item) => item.pinned === target.pinned)
    const partFrom = partition.findIndex((item) => item.key === target.key)
    const partTo = partition.findIndex((item) => item.key === list[toIndex]!.key)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return
    await call(async () => {
      const targetId = await ensureProjectId(target)
      const without = partition.filter((_, i) => i !== partFrom)
      const insertAt = Math.min(partTo, without.length)
      const prevProj = insertAt > 0 ? without[insertAt - 1]! : null
      const nextProj = insertAt < without.length ? without[insertAt]! : null
      const prevId = prevProj ? await ensureProjectId(prevProj) : null
      const nextId = nextProj ? await ensureProjectId(nextProj) : null
      await reorderDeviceProject(device.id, targetId, prevId, nextId)
      if (!target.pinned) syncManualSortAfterReorder()
    })
  }

  const moveSession = async (list: SessionSummary[], fromIndex: number, toIndex: number) => {
    if (isShared) return
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    const targetPinned = isSessionPinned(target)
    if (isSessionPinned(list[toIndex]!) !== targetPinned) return
    const partition = list.filter((item) => isSessionPinned(item) === targetPinned)
    const partFrom = partition.findIndex((item) => item.id === target.id)
    const partTo = partition.findIndex((item) => item.id === list[toIndex]!.id)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return
    const without = partition.filter((_, i) => i !== partFrom)
    const insertAt = Math.min(partTo, without.length)
    const prevId = insertAt > 0 ? without[insertAt - 1]!.id : null
    const nextId = insertAt < without.length ? without[insertAt]!.id : null
    await call(async () => {
      await reorderDeviceSession(device.id, target.id, prevId, nextId)
      if (!targetPinned) syncManualSortAfterReorder()
    })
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
    formatProjectDisplayName(p.cwd, p.name, t("newConv.homeDirectory"))

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {!workspaceFullscreen && (
        <ProgressiveBlur direction="top" variant="compact" layers={2} className="z-10 hidden md:block" />
      )}
      <div
        data-soft-edge-scroller={!workspaceFullscreen ? "" : undefined}
        className={cn(
          "flex min-h-0 flex-1 flex-col pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)]",
          workspaceFullscreen
            ? "overflow-hidden"
            : "overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges] scroll-pt-18"
        )}
      >
        {workspaceFullscreen && (
          <div
            data-slot="device-fullscreen-topbar"
            className={cn(
              "desktop-drag flex h-14 shrink-0 items-center gap-2 px-4 text-sm text-muted-foreground",
              (isMobile || sidebarState === "collapsed") && "pl-14 desktop-mac-collapsed-clearance"
            )}
          >
            <span className={cn("size-2 shrink-0 rounded-full", !online ? "bg-muted-foreground/40" : degraded ? "bg-warning" : deviceColor.dotClass)} />
            <span className="truncate font-medium text-foreground">{device.name}</span>
            <span className="opacity-50">/</span>
            <span className="shrink-0">
              {activeTab === "terminals" ? t("devices.tabTerminals") : t("devices.tabFiles")}
            </span>
          </div>
        )}
        <PageContainer
          className={cn(
            "flex-1",
            workspaceFullscreen
              ? "min-h-0 max-w-none gap-0 overflow-hidden px-0 py-0"
              : "max-w-4xl gap-6 pt-20 pb-8"
          )}
        >
        {/* Header: device name (click to rename), semantic color dot when online / amber degraded / grey offline, E2EE badge */}
        <div ref={headerRef} className={cn("flex min-w-0 items-center gap-3", workspaceFullscreen && "hidden")}>
          <div ref={headerTitleRef} className={cn("flex min-w-0 items-center gap-3", editingName !== null && "flex-1")}>
            {editingName !== null && !isShared ? (
              <input
                autoFocus
                value={editingName}
                aria-label={t("devices.deviceName")}
                onChange={(e) => setEditingName(e.target.value)}
                onBlur={commitName}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return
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
            ) : isShared ? (
              <h1
                ref={headerNameRef as React.RefObject<HTMLHeadingElement | null>}
                title={device.name}
                className="min-w-0 truncate font-heading text-2xl font-semibold tracking-tight text-foreground"
              >
                {device.name}
              </h1>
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
            {isShared && (
              <Badge variant="secondary" className="shrink-0">
                <UsersIcon className="size-3" />
                {t("devices.sharedBy", { owner: sharedOwner })}
              </Badge>
            )}
            <span
              title={liveDeviceState.label}
              className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground"
            >
              {isCloudRelayed ? (
                <WaypointsIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0",
                    !online ? "text-muted-foreground/50" : degraded ? "text-warning" : deviceColor.textClass
                  )}
                />
              ) : isLan ? (
                <WifiIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0",
                    !online ? "text-muted-foreground/50" : degraded ? "text-warning" : deviceColor.textClass
                  )}
                />
              ) : (
                <span
                  className={cn(
                    "size-2 rounded-full",
                    !online ? "bg-muted-foreground/40" : degraded ? "bg-warning" : deviceColor.dotClass
                  )}
                />
              )}
              {!online ? t("device.offlineCached") : degraded ? t("devices.stateProblem") : t("devices.online")}
            </span>
            {isLan && device.lan_relay_host_name && (
              <Badge variant="secondary" className="shrink-0">
                {t(isCloudRelayed ? "lan.badgeCloudRelayed" : "lan.badgeRelayed", {
                  host: device.lan_relay_host_name,
                })}
              </Badge>
            )}
            {encrypted && <E2eeLockBadge paired={Boolean(trust || isLocalDevice(device.id) || isLan)} compact className="shrink-0" />}
          </div>
          <div ref={headerActionsRef} className="ml-auto flex shrink-0 items-center gap-1.5">
            {!unpaired && (
              online && !activeTunnelError ? (
                <Button
                  ref={headerMainActionRef as React.RefObject<HTMLButtonElement | null>}
                  size={headerCompact ? "icon-sm" : "sm"}
                  aria-label={t("wb.newConversation")}
                  title={headerCompact ? t("wb.newConversation") : undefined}
                  render={<Link href={newHref({})} />}
                  nativeButton={false}
                >
                  <PlusIcon className={headerCompact ? "size-4" : "size-3.5"} />
                  {!headerCompact && t("wb.newConversation")}
                </Button>
              ) : (
                <Button
                  ref={headerMainActionRef as React.RefObject<HTMLButtonElement | null>}
                  type="button"
                  size={headerCompact ? "icon-sm" : "sm"}
                  disabled
                  aria-label={t("wb.newConversation")}
                  title={headerCompact ? t("wb.newConversation") : undefined}
                >
                  <PlusIcon className={headerCompact ? "size-4" : "size-3.5"} />
                  {!headerCompact && t("wb.newConversation")}
                </Button>
              )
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
              {t("devices.sasStartButton")}
            </Button>
            {!online && <p className="mt-2.5 text-xs text-muted-foreground">{t("newConv.offline")}</p>}
          </div>
        ) : (
          <>
            <Tabs
              value={activeTab}
              onValueChange={(v) => {
                setFullscreenTab(null)
                setTab(v as Tab)
              }}
              className={cn("flex-1", workspaceFullscreen && "flex min-h-0 flex-col")}
            >
              <TabsList variant="pill" scrollable className={cn(workspaceFullscreen && "hidden")}>
                <TabsTrigger value="overview">{t("devices.tabOverview")}</TabsTrigger>
                <TabsTrigger value="conversations">{t("device.tabConversations")}</TabsTrigger>
                <TabsTrigger value="terminals">{t("devices.tabTerminals")}</TabsTrigger>
                <TabsTrigger value="files">{t("devices.tabFiles")}</TabsTrigger>
                {!isLan && <TabsTrigger value="previews">{t("device.tabPreviews")}</TabsTrigger>}
                {!isShared && <TabsTrigger value="logs">{t("device.tabLogs")}</TabsTrigger>}
                {!isShared && <TabsTrigger value="status">{t("device.tabStatus")}</TabsTrigger>}
              </TabsList>

              {/* Overview */}
              <TabsContent value="overview" className="mt-6 space-y-8">
                {isLan && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-card px-4 py-3 ring-1 ring-border/70">
                    <div className="flex min-w-0 items-center gap-2.5">
                      {isCloudRelayed ? (
                        <WaypointsIcon
                          aria-hidden="true"
                          className={cn(
                            "size-4 shrink-0",
                            !online ? "text-muted-foreground/50" : degraded ? "text-warning" : deviceColor.textClass
                          )}
                        />
                      ) : (
                        <WifiIcon
                          aria-hidden="true"
                          className={cn(
                            "size-4 shrink-0",
                            !online ? "text-muted-foreground/50" : degraded ? "text-warning" : deviceColor.textClass
                          )}
                        />
                      )}
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">
                          {device.lan_relay_host_name
                            ? t("lan.detailRelayedTitle", { host: device.lan_relay_host_name })
                            : t("lan.badgeDirect")}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {device.lan_relay_host_name
                            ? online
                              ? isCloudRelayed
                                ? t("lan.detailCloudRelayedHint", { host: device.lan_relay_host_name })
                                : t("lan.detailRelayedHint", {
                                    host: device.lan_relay_host_name,
                                    target: device.name,
                                  })
                              : t("lan.detailRelayedOffline", { host: device.lan_relay_host_name })
                            : device.lan_endpoint
                              ? `${t("lan.detailDirectHint")} · ${device.lan_endpoint}`
                              : t("lan.detailDirectHint")}
                        </p>
                      </div>
                    </div>
                    {device.lan_relay_host_id && device.lan_relay_host_name ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          router.push(buildDeviceSettingsDeepLink(device.lan_relay_host_id!, "lan"))
                        }
                      >
                        {t("lan.jumpToRelayHostSettings", { host: device.lan_relay_host_name })}
                        <ChevronRightIcon className="size-3.5" />
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          setSettingsSection("general")
                          setSettingsOpen(true)
                        }}
                      >
                        {t("lan.detailManage")}
                      </Button>
                    )}
                  </div>
                )}
                <DeviceAgents
                  tunnelManager={tunnelManager}
                  device={tunnelDevice}
                  online={online}
                  state={deviceAgents}
                  agents={agents}
                  loading={!status && !deviceAgents.entries && !agentsError}
                  error={agentsError}
                  showErrorRetry={false}
                  refreshing={info.loading}
                  readOnly={isShared}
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
                        disabled={!online || Boolean(activeTunnelError)}
                        onClick={() => setProjectDialog({ mode: "create", deviceId: device.id })}
                      >
                        <FolderPlusIcon className="size-3.5" />
                        {t("projects.addFolder")}
                      </Button>
                    }
                  >
                    {t("device.projects")}
                  </SectionLabel>
                  {projectGroups.length === 0 ? (
                    activeTunnelError ? (
                      <p className="rounded-xl bg-card px-3.5 py-2.5 text-sm text-muted-foreground">
                        {t("devices.projectsUnavailable")}
                      </p>
                    ) : info.loading && !status ? (
                      <div className="flex items-center gap-2 px-2 py-2 text-sm text-muted-foreground">
                        <LoaderCircleIcon className="size-3.5 animate-spin" />
                        <span>{t("common.loading")}</span>
                      </div>
                    ) : (
                      <p className="px-2 py-2 text-sm text-muted-foreground">{t("projects.empty")}</p>
                    )
                  ) : (
                    <>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {shownProjects.map((p) => {
                          const pName = displayProjectName(p)
                          const dropKey = `ov:${p.key}`
                          const ovDropEdge = dropTarget?.key === dropKey ? dropTarget.edge : null
                          const samePartition = projectGroups.filter((g) => g.pinned === p.pinned)
                          const partIdx = samePartition.findIndex((g) => g.key === p.key)
                          const isDraggingProject = dragState?.kind === "project" && dragState.projectKey === p.key
                          return (
                            <div
                              key={p.key}
                              draggable={!isShared && !isMobile && online}
                              onDragStart={(e) => {
                                if (isShared || !online) return
                                setDragState({ kind: "project", projectKey: p.key })
                                e.dataTransfer.effectAllowed = "move"
                              }}
                              onDragOver={(e) => {
                                if (dragState?.kind !== "project") return
                                const fromIdx = samePartition.findIndex((g) => g.key === dragState.projectKey)
                                if (fromIdx < 0 || partIdx < 0) {
                                  setDropTarget((prev) => (prev?.key === dropKey ? null : prev))
                                  return
                                }
                                e.preventDefault()
                                e.dataTransfer.dropEffect = "move"
                                const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
                                if (resolveDropTargetIndex(fromIdx, partIdx, edge) === null) {
                                  setDropTarget((prev) => (prev?.key === dropKey ? null : prev))
                                  return
                                }
                                setDropTarget((prev) =>
                                  prev && prev.key === dropKey && prev.edge === edge ? prev : { key: dropKey, edge }
                                )
                              }}
                              onDragLeave={(e) => {
                                if (!isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
                                setDropTarget((prev) => (prev?.key === dropKey ? null : prev))
                              }}
                              onDrop={(e) => {
                                if (dragState?.kind !== "project") return
                                const fromIdx = samePartition.findIndex((g) => g.key === dragState.projectKey)
                                const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
                                const targetIdx = resolveDropTargetIndex(fromIdx, partIdx, edge)
                                e.preventDefault()
                                setDragState(null)
                                setDropTarget(null)
                                if (targetIdx !== null) {
                                  void moveProject(samePartition, fromIdx, targetIdx)
                                }
                              }}
                              onDragEnd={() => {
                                setDragState(null)
                                setDropTarget(null)
                              }}
                              onContextMenu={(e) => {
                                openContextMenu(e, [
                                  {
                                    id: "new-conversation",
                                    label: t("wb.newConversation"),
                                    icon: "plus",
                                    disabled: !online,
                                    onSelect: () => router.push(newHref({ cwd: p.cwd })),
                                  },
                                  {
                                    id: "view-conversations",
                                    label: t("device.projectConversations"),
                                    icon: "folder-open",
                                    onSelect: () => {
                                      setCwdFilter(p.cwd)
                                      setTab("conversations")
                                    },
                                  },
                                  {
                                    id: "rename",
                                    label: t("projects.rename"),
                                    icon: "pencil",
                                    disabled: !online,
                                    onSelect: () =>
                                      setProjectDialog({
                                        mode: "edit",
                                        deviceId: device.id,
                                        projectId: p.id,
                                        cwd: p.cwd,
                                        originalName: p.name,
                                        name: pName,
                                      }),
                                  },
                                  {
                                    id: "pin",
                                    label: p.pinned ? t("projects.unpin") : t("projects.pin"),
                                    icon: p.pinned ? "pin-off" : "pin",
                                    disabled: !online,
                                    onSelect: () =>
                                      void call(async () => {
                                        const id = await ensureProjectId(p)
                                        await updateDeviceProject(device.id, id, { pinned: !p.pinned })
                                      }),
                                  },
                                  ...(online && samePartition.length > 1
                                    ? [
                                        {
                                          id: "move-up",
                                          label: t("projects.moveUp"),
                                          icon: "arrow-up" as const,
                                          disabled: partIdx <= 0,
                                          onSelect: () => void moveProject(samePartition, partIdx, partIdx - 1),
                                        },
                                        {
                                          id: "move-down",
                                          label: t("projects.moveDown"),
                                          icon: "arrow-down" as const,
                                          disabled: partIdx < 0 || partIdx >= samePartition.length - 1,
                                          onSelect: () => void moveProject(samePartition, partIdx, partIdx + 1),
                                        },
                                      ]
                                    : []),
                                  {
                                    id: "copy-path",
                                    label: t("panel.copyPath"),
                                    icon: "copy",
                                    onSelect: () =>
                                      void navigator.clipboard
                                        ?.writeText(p.cwd)
                                        .then(() => toast.success(t("common.copied")))
                                        .catch(() => toast.error(t("common.copyFailed"))),
                                  },
                                  { type: "separator" },
                                  {
                                    id: "hide",
                                    label: t("projects.hide"),
                                    icon: "eye-off",
                                    disabled: !online,
                                    onSelect: () => void hideProject(p),
                                  },
                                ])
                              }}
                              className={cn(
                                "relative flex min-w-0 items-center rounded-xl bg-card transition-colors hover:bg-surface-hover",
                                isDraggingProject && "opacity-45 transition-opacity motion-reduce:transition-none"
                              )}
                            >
                              <DropInsertionLine edge={ovDropEdge} placement="spaced" />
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
                                    onClick={() =>
                                      setProjectDialog({
                                        mode: "edit",
                                        deviceId: device.id,
                                        projectId: p.id,
                                        cwd: p.cwd,
                                        originalName: p.name,
                                        name: pName,
                                      })
                                    }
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
                                  {online && projectGroups.filter((g) => g.pinned === p.pinned).length > 1 && (() => {
                                    const samePartition = projectGroups.filter((g) => g.pinned === p.pinned)
                                    const partIdx = samePartition.findIndex((g) => g.key === p.key)
                                    return (
                                      <>
                                        <DropdownMenuItem
                                          disabled={partIdx <= 0}
                                          onClick={() => void moveProject(samePartition, partIdx, partIdx - 1)}
                                        >
                                          <ArrowUpIcon />
                                          {t("projects.moveUp")}
                                        </DropdownMenuItem>
                                        <DropdownMenuItem
                                          disabled={partIdx < 0 || partIdx >= samePartition.length - 1}
                                          onClick={() => void moveProject(samePartition, partIdx, partIdx + 1)}
                                        >
                                          <ArrowDownIcon />
                                          {t("projects.moveDown")}
                                        </DropdownMenuItem>
                                      </>
                                    )
                                  })()}
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    disabled={!online}
                                    onClick={() => void hideProject(p)}
                                  >
                                    <EyeOffIcon />
                                    {t("projects.hide")}
                                  </DropdownMenuItem>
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
                    activeTunnelError ? (
                      <p className="rounded-xl bg-card px-3.5 py-2.5 text-sm text-muted-foreground">
                        {t("devices.conversationsUnavailable")}
                      </p>
                    ) : info.loading && !status ? (
                      <div className="flex items-center gap-2 px-2 py-2 text-sm text-muted-foreground">
                        <LoaderCircleIcon className="size-3.5 animate-spin" />
                        <span>{t("common.loading")}</span>
                      </div>
                    ) : (
                      <p className="px-2 py-2 text-sm text-muted-foreground">{t("wb.deviceNoConversations")}</p>
                    )
                  ) : (
                    <div className="flex flex-col">
                      {deviceSessions.slice(0, RECENT_SHOWN).map((s) => (
                        <SessionRow
                          key={s.id}
                          s={s}
                          deviceId={device.id}
                          pinned={isSessionPinned(s)}
                          onTogglePin={() => toggleSessionPin(s)}
                          onHide={online ? () => void hideSession(s) : undefined}
                        />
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
                  {!isShared && (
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
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!online || Boolean(activeTunnelError)}
                    onClick={() => setProjectDialog({ mode: "create", deviceId: device.id })}
                  >
                    <FolderPlusIcon className="size-3.5" />
                    {t("projects.addFolder")}
                  </Button>
                </div>

                {filteredGroups.length === 0 && filteredTemporarySessions.length === 0 && filteredPinnedFromHidden.length === 0 ? (
                  activeTunnelError && deviceSessions.length === 0 ? (
                    <div className="flex flex-col items-center gap-3 py-10 text-center text-sm text-muted-foreground">
                      <p>{t("devices.conversationsUnavailable")}</p>
                      <Button type="button" variant="outline" size="sm" disabled={info.loading} onClick={refresh}>
                        <RefreshCwIcon className={cn("size-3.5", info.loading && "animate-spin")} />
                        {t("wb.retry")}
                      </Button>
                    </div>
                  ) : info.loading && !status && deviceSessions.length === 0 ? (
                    <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
                      <LoaderCircleIcon className="size-4 animate-spin" />
                      <span>{t("common.loading")}</span>
                    </div>
                  ) : (
                    <p className="px-2 py-6 text-center text-sm text-muted-foreground">
                      {deviceSessions.length ? t("device.noMatches") : t("wb.deviceNoConversations")}
                    </p>
                  )
                ) : (
                  <>
                    {filteredPinnedFromHidden.length > 0 && (
                      <section className="pt-2">
                        <SectionLabel>
                          <span className="inline-flex items-center gap-1.5">
                            <PinIcon className="size-3.5 shrink-0" />
                            <span>{t("shell.navPinned")}</span>
                            <span className="font-normal tabular-nums opacity-70">
                              · {filteredPinnedFromHidden.length}
                            </span>
                          </span>
                        </SectionLabel>
                        <div className="flex flex-col">
                          {filteredPinnedFromHidden.map((s) => (
                            <SessionRow
                              key={s.id}
                              s={s}
                              deviceId={device.id}
                              pinned
                              showAgent
                              onTogglePin={() => toggleSessionPin(s)}
                              onHide={online ? () => void hideSession(s) : undefined}
                            />
                          ))}
                        </div>
                      </section>
                    )}
                    {filteredGroups.map((p) => {
                    const pName = displayProjectName(p)
                    const dropProjKey = `conv:${p.key}`
                    const convProjDropEdge = dropTarget?.key === dropProjKey ? dropTarget.edge : null
                    const samePartitionProjects = filteredGroups.filter((g) => g.pinned === p.pinned)
                    const partProjIdx = samePartitionProjects.findIndex((g) => g.key === p.key)
                    const isDraggingProject = dragState?.kind === "project" && dragState.projectKey === p.key
                    return (
                      <section
                        key={p.key}
                        draggable={!isShared && !isMobile && online && !filter.trim() && !cwdFilter}
                        onDragStart={(e) => {
                          if (isShared || !online || filter.trim() || cwdFilter) return
                          setDragState({ kind: "project", projectKey: p.key })
                          e.dataTransfer.effectAllowed = "move"
                        }}
                        onDragOver={(e) => {
                          if (dragState?.kind !== "project") return
                          const fromIdx = samePartitionProjects.findIndex((g) => g.key === dragState.projectKey)
                          if (fromIdx < 0 || partProjIdx < 0) {
                            setDropTarget((prev) => (prev?.key === dropProjKey ? null : prev))
                            return
                          }
                          e.preventDefault()
                          e.dataTransfer.dropEffect = "move"
                          const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
                          if (resolveDropTargetIndex(fromIdx, partProjIdx, edge) === null) {
                            setDropTarget((prev) => (prev?.key === dropProjKey ? null : prev))
                            return
                          }
                          setDropTarget((prev) =>
                            prev && prev.key === dropProjKey && prev.edge === edge
                              ? prev
                              : { key: dropProjKey, edge }
                          )
                        }}
                        onDragLeave={(e) => {
                          if (!isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
                          setDropTarget((prev) => (prev?.key === dropProjKey ? null : prev))
                        }}
                        onDrop={(e) => {
                          if (dragState?.kind !== "project") return
                          const fromIdx = samePartitionProjects.findIndex((g) => g.key === dragState.projectKey)
                          const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
                          const targetIdx = resolveDropTargetIndex(fromIdx, partProjIdx, edge)
                          e.preventDefault()
                          setDragState(null)
                          setDropTarget(null)
                          if (targetIdx !== null) {
                            void moveProject(samePartitionProjects, fromIdx, targetIdx)
                          }
                        }}
                        onDragEnd={() => {
                          setDragState(null)
                          setDropTarget(null)
                        }}
                        className={cn(
                          "relative pt-2",
                          isDraggingProject && "opacity-45 transition-opacity motion-reduce:transition-none"
                        )}
                      >
                        <DropInsertionLine edge={convProjDropEdge} placement="section" />
                        <div
                          onContextMenu={(e) => {
                            const samePartition = filteredGroups.filter((g) => g.pinned === p.pinned)
                            const partIdx = samePartition.findIndex((g) => g.key === p.key)
                            const isLocalDesktop = isDesktopLocalTarget({
                              device,
                              deviceId,
                              tunnelManager,
                              isLocalDevice,
                            })
                            openLocalPathContextMenu(e, {
                              path: p.cwd,
                              kind: "folder",
                              isLocal: isLocalDesktop,
                              t,
                              buildEntries: (localEntries) => [
                                {
                                  id: "new-conversation",
                                  label: t("wb.newConversation"),
                                  icon: "plus",
                                  disabled: !online,
                                  onSelect: () => router.push(newHref({ cwd: p.cwd })),
                                },
                                {
                                  id: "rename",
                                  label: t("projects.rename"),
                                  icon: "pencil",
                                  disabled: !online,
                                  onSelect: () =>
                                    setProjectDialog({
                                      mode: "edit",
                                      deviceId: device.id,
                                      projectId: p.id,
                                      cwd: p.cwd,
                                      originalName: p.name,
                                      name: pName,
                                    }),
                                },
                                {
                                  id: "pin",
                                  label: p.pinned ? t("projects.unpin") : t("projects.pin"),
                                  icon: p.pinned ? "pin-off" : "pin",
                                  disabled: !online,
                                  onSelect: () =>
                                    void call(async () => {
                                      const id = await ensureProjectId(p)
                                      await updateDeviceProject(device.id, id, { pinned: !p.pinned })
                                    }),
                                },
                                ...(online && !filter.trim() && !cwdFilter && samePartition.length > 1
                                  ? [
                                      {
                                        id: "move-up",
                                        label: t("projects.moveUp"),
                                        icon: "arrow-up" as const,
                                        disabled: partIdx <= 0,
                                        onSelect: () => void moveProject(samePartition, partIdx, partIdx - 1),
                                      },
                                      {
                                        id: "move-down",
                                        label: t("projects.moveDown"),
                                        icon: "arrow-down" as const,
                                        disabled: partIdx < 0 || partIdx >= samePartition.length - 1,
                                        onSelect: () => void moveProject(samePartition, partIdx, partIdx + 1),
                                      },
                                    ]
                                  : []),
                                ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
                                { type: "separator" },
                                {
                                  id: "copy-path",
                                  label: t("panel.copyPath"),
                                  icon: "copy",
                                  onSelect: () =>
                                    void navigator.clipboard
                                      ?.writeText(p.cwd)
                                      .then(() => toast.success(t("common.copied")))
                                      .catch(() => toast.error(t("common.copyFailed"))),
                                },
                                { type: "separator" },
                                {
                                  id: "hide",
                                  label: t("projects.hide"),
                                  icon: "eye-off",
                                  disabled: !online,
                                  onSelect: () => void hideProject(p),
                                },
                              ],
                            })
                          }}
                        >
                        <SectionLabel
                          action={
                            <div className="flex items-center gap-1">
                              {online && !filter.trim() && !cwdFilter && filteredGroups.filter((g) => g.pinned === p.pinned).length > 1 && (() => {
                                const samePartition = filteredGroups.filter((g) => g.pinned === p.pinned)
                                const partIdx = samePartition.findIndex((g) => g.key === p.key)
                                return (
                                  <>
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      disabled={partIdx <= 0}
                                      aria-label={t("projects.moveUp")}
                                      onClick={() => void moveProject(samePartition, partIdx, partIdx - 1)}
                                    >
                                      <ArrowUpIcon className="size-3.5" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      disabled={partIdx < 0 || partIdx >= samePartition.length - 1}
                                      aria-label={t("projects.moveDown")}
                                      onClick={() => void moveProject(samePartition, partIdx, partIdx + 1)}
                                    >
                                      <ArrowDownIcon className="size-3.5" />
                                    </Button>
                                  </>
                                )
                              })()}
                              {isDesktopLocalTarget({ device, deviceId, tunnelManager, isLocalDevice }) && (
                                <LocalFolderOpenButton path={p.cwd} />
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
                        </div>
                        {p.sessions.length === 0 ? (
                          <p className="px-2 py-2 text-xs text-muted-foreground">{t("projects.emptySessions")}</p>
                        ) : (
                          <div className="flex flex-col">
                            {p.sessions.map((s) => {
                              const sPinned = isSessionPinned(s)
                              const samePartition = p.sessions.filter((item) => isSessionPinned(item) === sPinned)
                              const partIdx = samePartition.findIndex((item) => item.id === s.id)
                              const sDropKey = `csess:${p.key}:${s.id}`
                              const sDropEdge = dropTarget?.key === sDropKey ? dropTarget.edge : null
                              const isDraggingSession =
                                dragState?.kind === "session" &&
                                dragState.projectKey === p.key &&
                                dragState.sessionId === s.id
                              return (
                                <SessionRow
                                  key={s.id}
                                  s={s}
                                  deviceId={device.id}
                                  pinned={sPinned}
                                  showAgent
                                  draggable={!isShared && !isMobile && online && !filter.trim()}
                                  dragging={isDraggingSession}
                                  dropEdge={sDropEdge}
                                  onDragStart={(e) => {
                                    if (isShared || !online || filter.trim()) return
                                    e.stopPropagation()
                                    setDragState({ kind: "session", projectKey: p.key, sessionId: s.id })
                                    e.dataTransfer.effectAllowed = "move"
                                  }}
                                  onDragOver={(e) => {
                                    if (dragState?.kind !== "session" || dragState.projectKey !== p.key) return
                                    const fromIdx = samePartition.findIndex((item) => item.id === dragState.sessionId)
                                    if (fromIdx < 0 || partIdx < 0) {
                                      setDropTarget((prev) => (prev?.key === sDropKey ? null : prev))
                                      return
                                    }
                                    e.preventDefault()
                                    e.stopPropagation()
                                    e.dataTransfer.dropEffect = "move"
                                    const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
                                    if (resolveDropTargetIndex(fromIdx, partIdx, edge) === null) {
                                      setDropTarget((prev) => (prev?.key === sDropKey ? null : prev))
                                      return
                                    }
                                    setDropTarget((prev) =>
                                      prev && prev.key === sDropKey && prev.edge === edge
                                        ? prev
                                        : { key: sDropKey, edge }
                                    )
                                  }}
                                  onDragLeave={(e) => {
                                    if (!isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
                                    setDropTarget((prev) => (prev?.key === sDropKey ? null : prev))
                                  }}
                                  onDrop={(e) => {
                                    if (dragState?.kind !== "session" || dragState.projectKey !== p.key) return
                                    const fromIdx = samePartition.findIndex((item) => item.id === dragState.sessionId)
                                    const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
                                    const targetIdx = resolveDropTargetIndex(fromIdx, partIdx, edge)
                                    e.preventDefault()
                                    e.stopPropagation()
                                    setDragState(null)
                                    setDropTarget(null)
                                    if (targetIdx !== null) {
                                      void moveSession(samePartition, fromIdx, targetIdx)
                                    }
                                  }}
                                  onDragEnd={() => {
                                    setDragState(null)
                                    setDropTarget(null)
                                  }}
                                  onTogglePin={() => toggleSessionPin(s)}
                                  onHide={online ? () => void hideSession(s) : undefined}
                                  onMoveUp={
                                    !isShared && online && !filter.trim() && partIdx > 0
                                      ? () => void moveSession(samePartition, partIdx, partIdx - 1)
                                      : undefined
                                  }
                                  onMoveDown={
                                    !isShared && online && !filter.trim() && partIdx >= 0 && partIdx < samePartition.length - 1
                                      ? () => void moveSession(samePartition, partIdx, partIdx + 1)
                                      : undefined
                                  }
                                />
                              )
                            })}
                          </div>
                        )}
                      </section>
                    )
                  })}
                    {filteredTemporarySessions.length > 0 && (
                      <section className="pt-2">
                        <SectionLabel>
                          <span className="inline-flex items-center gap-1.5">
                            <span>{t("shell.navRecent")}</span>
                            <span className="font-normal tabular-nums opacity-70">
                              · {filteredTemporarySessions.length}
                            </span>
                          </span>
                        </SectionLabel>
                        <div className="flex flex-col">
                          {filteredTemporarySessions.map((s) => (
                            <SessionRow
                              key={s.id}
                              s={s}
                              deviceId={device.id}
                              pinned={isSessionPinned(s)}
                              showAgent
                              onTogglePin={() => toggleSessionPin(s)}
                              onHide={online ? () => void hideSession(s) : undefined}
                            />
                          ))}
                        </div>
                      </section>
                    )}
                  </>
                )}
              </TabsContent>

              {/* Terminals */}
              <TabsContent
                value="terminals"
                className={cn(workspaceFullscreen ? "mt-0 flex min-h-0 flex-1 flex-col" : "mt-6")}
              >
                <TerminalsPanel
                  tunnelManager={tunnelManager}
                  device={tunnelDevice}
                  defaultCwd={status?.cwd || undefined}
                  openNew={newTerminal}
                  onNewOpened={() => setNewTerminal(false)}
                  fullscreen={workspaceFullscreen}
                  onToggleFullscreen={() => setFullscreenTab("terminals")}
                />
              </TabsContent>

              {/* Files */}
              <TabsContent
                value="files"
                className={cn("flex flex-col", workspaceFullscreen ? "mt-0 min-h-0 flex-1" : "mt-6")}
              >
                <FileBrowser
                  tunnelManager={tunnelManager}
                  device={tunnelDevice}
                  initialPath={searchParams.get("path") ?? settings?.default_cwd ?? status?.cwd ?? undefined}
                  openFile={
                    searchParams.get("file")
                      ? { path: searchParams.get("file")!, nonce: 1 }
                      : null
                  }
                  onOpenInNewTab={(filePath, dirPath) => {
                    const params = new URLSearchParams({ tab: "files", file: filePath })
                    if (dirPath) params.set("path", dirPath)
                    const href = `/devices/${encodeURIComponent(device.id)}?${params.toString()}`
                    window.open(href, "_blank", "noopener,noreferrer")
                  }}
                  layout="split"
                  fullscreen={workspaceFullscreen}
                  onToggleFullscreen={() => setFullscreenTab("files")}
                  className={workspaceFullscreen ? "min-h-0 flex-1" : "h-[calc(100dvh-15rem)] min-h-[28rem]"}
                />
              </TabsContent>

              {/* Previews */}
              {!isLan && (
                <TabsContent value="previews" className="mt-6">
                  <DevicePreviewsPanel
                    tunnelManager={tunnelManager}
                    device={tunnelDevice}
                    online={online}
                    encrypted={encrypted}
                    privateOnly={isShared}
                  />
                </TabsContent>
              )}

              {/* Logs */}
              {!isShared && (
                <TabsContent value="logs" className="mt-6">
                  <DeviceLogsPanel tunnelManager={tunnelManager} device={tunnelDevice} online={online} />
                </TabsContent>
              )}

              {/* Status: live host load */}
              {!isShared && (
                <TabsContent value="status" className="mt-6">
                  <DeviceLoadPanel
                    key={device.id}
                    tunnelManager={tunnelManager}
                    device={tunnelDevice}
                    online={online && !activeTunnelError}
                    active={activeTab === "status"}
                  />
                </TabsContent>
              )}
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
        device={device}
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
        onDelete={
          !isShared && !isLan && (!isLocal || Boolean(desktopState?.status?.mode))
            ? () => setDeleteOpen(true)
            : undefined
        }
        onLeftShare={() => router.replace("/")}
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

      <ProjectDialog
        state={projectDialog}
        onClose={() => setProjectDialog(null)}
        devices={[device]}
        isLocalDevice={isLocalDevice}
        isUnpairedRemote={() => unpaired}
        tunnelManager={tunnelManager}
        onCreate={async ({ deviceId: targetDeviceId, cwd, name }) => {
          await ensureDeviceProject(targetDeviceId, cwd, name)
          toast.success(t("common.saved"))
        }}
        onEdit={async ({ deviceId: targetDeviceId, projectId, cwd, originalName, name }) => {
          const id =
            projectId ?? (await ensureDeviceProject(targetDeviceId, cwd, originalName)).id
          await updateDeviceProject(targetDeviceId, id, { name })
          toast.success(t("common.saved"))
        }}
      />

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t("devices.deleteConfirmTitle", { name: device.name })}
        description={t("devices.deleteConfirmDesc")}
        confirmLabel={t("device.signOutConfirm")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={deleting}
        onConfirm={() => void handleDelete()}
      />
      </div>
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
