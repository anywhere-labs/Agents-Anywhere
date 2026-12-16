"use client"

// Embedded `device` view (`chrome.route.kind === "device"`):
// Full 6-tab parity with the mobile Web device page (`app/(workbench)/devices/[deviceId]/page.tsx`):
//   - Web renders the complete device header (inline-renamable device name, semantic status dot +
//     online/offline/E2EE + host/platform summary, clickable E2eeLockBadge, "+ New conversation",
//     and Settings gear button that opens the NATIVE device settings Sheet).
//   - Zero Web `<DeviceSettingsDialog />` and zero duplicate native top-bar actions (`chrome.actions: []`).
//   - All 7 tabs: Overview (Agents + Persistent Projects + Recent Conversations), Conversations
//     (search filter, project filter chip, Recent/Manual sort, grouped sessions), Terminals, Files,
//     Previews, Logs, and Status (live host load).
//   - Unpaired encrypted device (`route.paired === false` or `e2e_not_paired`) renders a clean
//     pairing prompt delegating to `bridge.navPairDevice(deviceId)`.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  LoaderCircleIcon,
  LockIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  UsersIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { TerminalsPanel } from "@/components/terminal/terminals-panel"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { DeviceAgents } from "@/components/workbench/device-agents"
import { DeviceLoadPanel } from "@/components/workbench/device-load-panel"
import { DeviceLogsPanel } from "@/components/workbench/device-logs-panel"
import { DevicePreviewsPanel } from "@/components/workbench/device-previews-panel"
import { resolveDeviceColor, SessionStatusIndicator } from "@/components/workbench/device-status"
import { E2eeLockBadge } from "@/components/workbench/e2ee-lock-badge"
import { FileBrowser } from "@/components/workbench/file-browser"
import { ProjectDialog, type ProjectDialogState } from "@/components/workbench/project-dialog"
import { SectionLabel } from "@/components/workbench/section-label"
import { DriveTransfersProvider } from "@/lib/drive/transfers-context"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { nativeMenu } from "@/lib/mobile-embed/native-ui"
import type { BridgeRoute, NativeMenuOption } from "@/lib/mobile-embed/protocol"
import { MobileProvidersScope } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isSharedDevice, type DeviceRecord, type ProjectRecordView, type SessionSummary } from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { isInstalled, type ListedAgent } from "@/lib/workbench/agents"
import { deviceInfoCache, useDevice, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { resolveEmbedDeviceName } from "@/lib/workbench/device-sync"
import { shortAgo } from "@/lib/workbench/time"
import {
  agentLabel,
  buildProjectGroups,
  explicitProjectCwdSet,
  formatProjectDisplayName,
  isTemporarySession,
  matchesQuery,
  projectCwdOf,
  projectName,
  sortDeviceSessions,
  tildePath,
  type DeviceProjectGroup,
  type SortMode,
} from "@/lib/workbench/tree"
import { useDeviceAgents } from "@/lib/workbench/use-device-agents"

const DEVICE_TABS = ["overview", "conversations", "terminals", "files", "previews", "logs", "status"] as const
type DeviceTab = (typeof DEVICE_TABS)[number]

const EMPTY_PROJECT_RECORDS: ProjectRecordView[] = []
const PROJECTS_SHOWN = 6
const RECENT_SHOWN = 8

function resolveDeviceTab(raw?: string): DeviceTab {
  if (!raw) return "overview"
  if (raw === "agents") return "overview"
  if (raw === "sessions") return "conversations"
  if ((DEVICE_TABS as readonly string[]).includes(raw)) return raw as DeviceTab
  return "overview"
}

function formatPlatform(platform: string): string {
  if (platform === "macos" || platform === "darwin") return "macOS"
  if (platform === "windows" || platform === "win32") return "Windows"
  if (platform === "linux") return "Linux"
  return platform
}

function EmbedSessionRow({
  s,
  pinned,
  showAgent = true,
  onOpen,
  onMore,
}: {
  s: SessionSummary
  pinned: boolean
  showAgent?: boolean
  onOpen: () => void
  onMore?: () => void
}) {
  const { t, locale } = useI18n()
  const stateLabel =
    s.state === "running"
      ? t("sessions.stateRunning")
      : s.state === "waiting"
        ? t("sessions.stateWaiting")
        : s.state === "error"
          ? t("sessions.stateError")
          : undefined

  return (
    <div className="relative flex items-center gap-1 rounded-lg transition-colors active:bg-surface-hover">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left"
      >
        {showAgent && (
          <AgentIcon agent={s.agent} name={agentLabel(s.agent)} className="shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate text-sm text-foreground">
          {s.title || t("wb.untitled")}
        </span>
        {pinned && <PinIcon className="size-3 shrink-0 text-muted-foreground" />}
        {s.state === "running" || s.state === "waiting" || s.state === "error" ? (
          <span title={stateLabel} className="flex shrink-0 items-center">
            <SessionStatusIndicator state={s.state} />
          </span>
        ) : s.unread ? (
          <span className="size-1.5 shrink-0 rounded-full bg-foreground" />
        ) : null}
        {stateLabel && <span className="sr-only">{stateLabel}</span>}
        <span className="w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
          {shortAgo(s.updated_at, locale)}
        </span>
      </button>
      {onMore && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("conv.more")}
          className="shrink-0 text-muted-foreground"
          onClick={onMore}
        >
          <EllipsisIcon className="size-4" />
        </Button>
      )}
    </div>
  )
}

function EmbedDeviceContent({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { bridge, registerDeviceRecord } = useMobileEmbed()
  const {
    deviceProjectsMap,
    refreshDeviceProjects,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    deleteDeviceProject,
    reorderDeviceSession,
    updateDeviceAppearance,
  } = useWorkbench()

  const deviceId = route.device_id ?? ""
  const encrypted = Boolean(route.encrypted)

  const [tab, setTab] = useState<DeviceTab>(() => resolveDeviceTab(route.tab))
  const [prevRouteTab, setPrevRouteTab] = useState(route.tab)
  const [openNewTerminal, setOpenNewTerminal] = useState(false)
  const [refreshingAll, setRefreshingAll] = useState(false)

  // Filter / project / session UI state (matching `app/(workbench)/devices/[deviceId]/page.tsx`).
  const [filter, setFilter] = useState("")
  const [cwdFilter, setCwdFilter] = useState<string | null>(null)
  const [allProjects, setAllProjects] = useState(false)
  const [archivedProjects, setArchivedProjects] = useState<ProjectRecordView[]>([])
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState>(null)
  const [deletingProject, setDeletingProject] = useState<DeviceProjectGroup | null>(null)
  const [rawSessions, setRawSessions] = useState<SessionSummary[]>([])
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  const [sessionsErrorCode, setSessionsErrorCode] = useState<string | null>(null)

  // Inline device name editing.
  const [editingName, setEditingName] = useState<string | null>(null)
  const cancelNameEditRef = useRef(false)

  if (route.tab !== prevRouteTab) {
    setPrevRouteTab(route.tab)
    if (route.tab && route.tab !== "security") {
      setTab(resolveDeviceTab(route.tab))
    }
  }

  // If native routes directly to `tab: "security"`, immediately open native device settings on encryption section.
  useEffect(() => {
    if (route.tab === "security" && deviceId) {
      bridge.navOpenDeviceSettings(deviceId, "encryption")
    }
  }, [bridge, deviceId, route.tab])

  // Clear native top-bar actions: the device header, "+ New conversation", and native Settings gear
  // live in the Web page header; the native top bar only keeps the top-left sidebar button.
  useEffect(() => {
    bridge.setChromeActions({ actions: [] })
  }, [bridge, deviceId])

  const { device, tunnelDevice, info, reload, tunnelManager } = useDevice(deviceId)
  const isShared = Boolean(device && isSharedDevice(device))
  const sharedOwner = device?.owner_display_name?.trim() || t("devices.sharedBadge")
  const activeTab: DeviceTab = isShared && (tab === "logs" || tab === "status") ? "overview" : tab
  const status = info.status
  const settings = info.settings
  const tunnelError = info.error
  const online = (device?.presence ?? "online") === "online"

  const isUnpaired = Boolean(
    encrypted &&
      (route.paired === false ||
        tunnelError?.code === "e2e_not_paired" ||
        sessionsErrorCode === "e2e_not_paired")
  )
  const activeTunnelError =
    tunnelError && tunnelError.code !== "e2e_not_paired" && tunnelError.code !== "tunnel_revoked"
      ? tunnelError
      : null
  const degraded = Boolean(online && !isUnpaired && activeTunnelError)

  const effectiveDevice = useMemo(
    () =>
      tunnelDevice ??
      (deviceId
        ? {
            id: deviceId,
            mode_hint: encrypted ? ("encrypted" as const) : ("normal" as const),
            presence: "online" as const,
            ...(device?.ownership ? { ownership: device.ownership } : {}),
            ...(device?.owner_display_name !== undefined ? { owner_display_name: device.owner_display_name } : {}),
            ...(device?.share_id !== undefined ? { share_id: device.share_id } : {}),
          }
        : null),
    [device?.owner_display_name, device?.ownership, device?.share_id, deviceId, encrypted, tunnelDevice]
  )

  const deviceRecord = useMemo<DeviceRecord | null>(() => {
    if (!deviceId) return null
    const now = new Date().toISOString()
    return {
      ...device,
      id: deviceId,
      name: resolveEmbedDeviceName({
        settingsName: settings?.device_name,
        deviceName: device?.name,
        statusName: status?.device_name,
        hostname: status?.hostname,
        deviceId,
      }),
      platform: status?.platform ?? device?.platform ?? "macos",
      mode_hint: encrypted ? "encrypted" : "normal",
      presence: device?.presence ?? "online",
      connector_version: status?.connector_version ?? device?.connector_version ?? "",
      last_seen_at: device?.last_seen_at ?? now,
      created_at: device?.created_at ?? now,
      ...(isShared
        ? device?.color !== undefined
          ? { color: device.color }
          : settings?.device_color !== undefined
            ? { color: settings.device_color }
            : {}
        : settings?.device_color !== undefined
          ? { color: settings.device_color }
          : device?.color !== undefined
            ? { color: device.color }
            : {}),
    }
  }, [device, deviceId, encrypted, isShared, settings, status])

  const deviceName = deviceRecord?.name ?? deviceId
  const deviceColor = resolveDeviceColor(
    deviceId,
    isShared ? (device?.color ?? settings?.device_color ?? null) : (settings?.device_color ?? device?.color ?? null)
  )

  // Enrich synthetic device record with live `Device/info` metadata once loaded.
  useEffect(() => {
    if (!deviceRecord || !status) return
    registerDeviceRecord(deviceRecord)
  }, [deviceRecord, registerDeviceRecord, status])

  const loadSessions = useCallback(async () => {
    if (!tunnelManager || !effectiveDevice || !online || isUnpaired) {
      setRawSessions([])
      setSessionsLoaded(true)
      return
    }
    try {
      const res = await tunnelManager.listSessions(effectiveDevice)
      setRawSessions(res.sessions)
      setSessionsErrorCode(null)
    } catch (err) {
      const inspected = inspectRpcError(err)
      setSessionsErrorCode(inspected.code ?? "error")
    } finally {
      setSessionsLoaded(true)
    }
  }, [effectiveDevice, isUnpaired, online, tunnelManager])

  const loadArchivedProjects = useCallback(async () => {
    if (!tunnelManager || !effectiveDevice || !online || isUnpaired) {
      setArchivedProjects([])
      return
    }
    try {
      const res = await tunnelManager.listProjects(effectiveDevice, true)
      setArchivedProjects(res.projects.filter((p) => p.archived))
    } catch {
      // Keep last known archived list.
    }
  }, [effectiveDevice, isUnpaired, online, tunnelManager])

  useEffect(() => {
    if (!deviceId || isUnpaired) return
    let alive = true
    queueMicrotask(() => {
      if (!alive) return
      void loadSessions()
      void refreshDeviceProjects(deviceId)
      void loadArchivedProjects()
    })
    return () => {
      alive = false
    }
  }, [deviceId, isUnpaired, loadArchivedProjects, loadSessions, refreshDeviceProjects])

  const deviceAgents = useDeviceAgents({
    tunnelManager,
    device: effectiveDevice,
    deviceId,
    shown: tab === "overview" && Boolean(deviceId) && !isUnpaired,
    onNews: ({ kind, entry }) =>
      kind === "installed"
        ? toast.success(t("install.done", { agent: entry.name }))
        : toast.error(t("install.failedToast", { agent: entry.name })),
  })

  const sortMode: SortMode = settings?.sort_mode === "manual" ? "manual" : "recent"
  const emptyPins = useMemo(() => new Set<string>(), [])
  const deviceSessions = useMemo(
    () => sortDeviceSessions(rawSessions, sortMode, emptyPins),
    [rawSessions, sortMode, emptyPins]
  )

  const projectRecords = useMemo(
    () => deviceProjectsMap[deviceId] ?? EMPTY_PROJECT_RECORDS,
    [deviceProjectsMap, deviceId]
  )

  const deviceIds = useMemo(() => (deviceId ? [deviceId] : []), [deviceId])
  const extraAgentEntries = useMemo(
    () => (deviceAgents.entries ? { [deviceId]: deviceAgents.entries } : undefined),
    [deviceAgents.entries, deviceId]
  )
  const tempContext = useTemporarySessionContext(deviceIds, extraAgentEntries)

  const projectGroups = useMemo(
    () => buildProjectGroups(deviceId, deviceSessions, projectRecords, sortMode, emptyPins, tempContext),
    [deviceId, deviceSessions, projectRecords, sortMode, emptyPins, tempContext]
  )

  const temporarySessions = useMemo(() => {
    const explicitManualCwds = explicitProjectCwdSet(projectRecords)
    return deviceSessions.filter((s) => isTemporarySession(s, tempContext, explicitManualCwds))
  }, [deviceSessions, projectRecords, tempContext])

  const filteredTemporarySessions = useMemo(() => {
    if (cwdFilter) return []
    if (!filter.trim()) return temporarySessions
    return temporarySessions.filter((s) =>
      matchesQuery(filter, s.title, s.agent, agentLabel(s.agent), s.cwd)
    )
  }, [cwdFilter, filter, temporarySessions])

  const normalizedCwdFilter = useMemo(() => (cwdFilter ? projectCwdOf(cwdFilter) : null), [cwdFilter])

  const filteredGroups = useMemo(() => {
    const out: DeviceProjectGroup[] = []
    for (const g of projectGroups) {
      if (normalizedCwdFilter && g.cwd !== normalizedCwdFilter) continue
      const matchingSessions = filter.trim()
        ? g.sessions.filter((s) =>
            matchesQuery(filter, s.title, s.agent, agentLabel(s.agent), s.cwd, g.name)
          )
        : g.sessions
      const projectMatches = !filter.trim() || matchesQuery(filter, g.name, g.cwd)
      if (matchingSessions.length > 0 || projectMatches) {
        out.push({ ...g, sessions: matchingSessions })
      }
    }
    return out
  }, [filter, normalizedCwdFilter, projectGroups])

  const agents = useMemo<ListedAgent[]>(() => {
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
        count: counts.get(entry.id) ?? entry.sessions ?? 0,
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

  const call = useCallback(async (task: () => Promise<unknown>, ok?: string) => {
    try {
      await task()
      if (ok) toast.success(ok)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const refreshAll = useCallback(() => {
    setRefreshingAll(true)
    void Promise.allSettled([
      reload(),
      deviceAgents.search(),
      loadSessions(),
      refreshDeviceProjects(deviceId),
      loadArchivedProjects(),
    ]).finally(() => {
      setRefreshingAll(false)
    })
  }, [deviceAgents, deviceId, loadArchivedProjects, loadSessions, refreshDeviceProjects, reload])

  const commitName = () => {
    if (cancelNameEditRef.current) {
      cancelNameEditRef.current = false
      setEditingName(null)
      return
    }
    const next = editingName?.trim()
    setEditingName(null)
    if (!next || next === deviceName || !deviceId) return
    void call(async () => {
      await updateDeviceAppearance(deviceId, { name: next })
      void reload()
    }, t("common.saved"))
  }

  const ensureProjectId = async (project: DeviceProjectGroup): Promise<string> => {
    if (project.id) return project.id
    const created = await ensureDeviceProject(deviceId, project.cwd, project.name)
    return created.id
  }

  const syncManualSortAfterReorder = () => {
    if (!tunnelManager || !effectiveDevice) return
    if (settings && settings.sort_mode !== "manual") {
      deviceInfoCache.patchSettings(tunnelManager, deviceId, { ...settings, sort_mode: "manual" })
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
      await reorderDeviceProject(deviceId, targetId, prevId, nextId)
      if (!target.pinned) syncManualSortAfterReorder()
    })
  }

  const moveSession = async (list: SessionSummary[], fromIndex: number, toIndex: number) => {
    if (isShared) return
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    const targetPinned = Boolean(target.pinned)
    if (Boolean(list[toIndex]!.pinned) !== targetPinned) return
    const partition = list.filter((item) => Boolean(item.pinned) === targetPinned)
    const partFrom = partition.findIndex((item) => item.id === target.id)
    const partTo = partition.findIndex((item) => item.id === list[toIndex]!.id)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return
    const without = partition.filter((_, i) => i !== partFrom)
    const insertAt = Math.min(partTo, without.length)
    const prevId = insertAt > 0 ? without[insertAt - 1]!.id : null
    const nextId = insertAt < without.length ? without[insertAt]!.id : null
    await call(async () => {
      await reorderDeviceSession(deviceId, target.id, prevId, nextId)
      if (!targetPinned) syncManualSortAfterReorder()
      await loadSessions()
    })
  }

  const changeSortMode = (nextMode: SortMode) => {
    if (isShared || !tunnelManager || !effectiveDevice || !online) return
    void call(async () => {
      const updated = await tunnelManager.updateDeviceSettings(effectiveDevice, { sort_mode: nextMode })
      deviceInfoCache.patchSettings(tunnelManager, deviceId, updated)
      await refreshDeviceProjects(deviceId)
    })
  }

  const toggleSessionPin = (s: SessionSummary) => {
    if (!tunnelManager || !effectiveDevice || !online) return
    void call(async () => {
      await tunnelManager.setSessionPinned(effectiveDevice, s.id, !s.pinned)
      await loadSessions()
    })
  }

  const hideSession = async (target: SessionSummary) => {
    if (!tunnelManager || !effectiveDevice) return
    const wasPinned = Boolean(target.pinned)
    try {
      await tunnelManager.setSessionHidden(effectiveDevice, target.id, true, { unpin: wasPinned })
      await loadSessions()
      toast.success(t("conv.hiddenToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void tunnelManager
              .setSessionHidden(effectiveDevice, target.id, false)
              .then(async () => {
                await loadSessions()
                toast.success(t("conv.unhiddenToast"))
              })
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          },
        },
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const displayProjectName = (p: DeviceProjectGroup) =>
    formatProjectDisplayName(p.cwd, p.name, t("newConv.homeDirectory"))

  const openProjectActionMenu = (p: DeviceProjectGroup, list: DeviceProjectGroup[]) => {
    const pName = displayProjectName(p)
    const samePartition = list.filter((g) => g.pinned === p.pinned)
    const partIdx = samePartition.findIndex((g) => g.key === p.key)
    const options: NativeMenuOption[] = [
      { id: "new", label: t("wb.newConversation"), symbol: "plus", disabled: !online },
      { id: "view", label: t("device.projectConversations"), symbol: "folder" },
      { id: "rename", label: t("projects.rename"), symbol: "pencil", disabled: !online },
      { id: "pin", label: p.pinned ? t("projects.unpin") : t("projects.pin"), symbol: p.pinned ? "pin.slash" : "pin", disabled: !online },
    ]
    if (!isShared && online && samePartition.length > 1) {
      options.push(
        { id: "move_up", label: t("projects.moveUp"), symbol: "arrow.up", disabled: partIdx <= 0 },
        {
          id: "move_down",
          label: t("projects.moveDown"),
          symbol: "arrow.down",
          disabled: partIdx < 0 || partIdx >= samePartition.length - 1,
        }
      )
    }
    options.push(
      { id: "copy_path", label: t("panel.copyPath"), symbol: "doc.on.doc" },
      { id: "archive", label: t("projects.archive"), symbol: "archivebox", disabled: !online }
    )
    if (p.id) {
      options.push({
        id: "delete",
        label: t("projects.delete"),
        symbol: "trash",
        destructive: true,
        disabled: !online,
      })
    }

    void nativeMenu({ title: pName, options }, bridge).then((selected) => {
      if (!selected) return
      if (selected === "new") {
        bridge.haptic("light")
        bridge.navOpenNewSession({ deviceId, cwd: p.cwd })
      } else if (selected === "view") {
        setCwdFilter(p.cwd)
        setTab("conversations")
      } else if (selected === "rename") {
        setProjectDialog({
          mode: "edit",
          deviceId,
          projectId: p.id,
          cwd: p.cwd,
          originalName: p.name,
          name: pName,
        })
      } else if (selected === "pin") {
        void call(async () => {
          const id = await ensureProjectId(p)
          await updateDeviceProject(deviceId, id, { pinned: !p.pinned })
        })
      } else if (selected === "move_up") {
        void moveProject(samePartition, partIdx, partIdx - 1)
      } else if (selected === "move_down") {
        void moveProject(samePartition, partIdx, partIdx + 1)
      } else if (selected === "copy_path") {
        bridge.copy(p.cwd)
        toast.success(t("common.copied"))
      } else if (selected === "archive") {
        void call(async () => {
          const id = await ensureProjectId(p)
          await updateDeviceProject(deviceId, id, { archived: true })
          await loadArchivedProjects()
        }, t("common.saved"))
      } else if (selected === "delete") {
        setDeletingProject(p)
      }
    })
  }

  const openSessionActionMenu = (s: SessionSummary, groupSessions?: SessionSummary[]) => {
    const pinned = Boolean(s.pinned)
    const options: NativeMenuOption[] = [
      { id: "open", label: t("contextMenu.openConversation"), symbol: "bubble.left" },
      { id: "pin", label: pinned ? t("wb.unpin") : t("wb.pin"), symbol: pinned ? "pin.slash" : "pin", disabled: !online },
    ]
    if (!isShared && groupSessions && online && !filter.trim()) {
      const samePartition = groupSessions.filter((item) => Boolean(item.pinned) === pinned)
      const partIdx = samePartition.findIndex((item) => item.id === s.id)
      if (samePartition.length > 1) {
        options.push(
          { id: "move_up", label: t("projects.moveUp"), symbol: "arrow.up", disabled: partIdx <= 0 },
          {
            id: "move_down",
            label: t("projects.moveDown"),
            symbol: "arrow.down",
            disabled: partIdx < 0 || partIdx >= samePartition.length - 1,
          }
        )
      }
    }
    options.push({ id: "copy_id", label: t("conv.copyId"), symbol: "doc.on.doc" })
    if (online) {
      options.push({ id: "hide", label: t("conv.hide"), symbol: "eye.slash" })
    }

    void nativeMenu({ title: s.title || t("wb.untitled"), options }, bridge).then((selected) => {
      if (!selected) return
      if (selected === "open") {
        bridge.haptic("light")
        bridge.navOpenSession(deviceId, s.id)
      } else if (selected === "pin") {
        toggleSessionPin(s)
      } else if (selected === "move_up" && groupSessions) {
        const samePartition = groupSessions.filter((item) => Boolean(item.pinned) === pinned)
        const partIdx = samePartition.findIndex((item) => item.id === s.id)
        void moveSession(samePartition, partIdx, partIdx - 1)
      } else if (selected === "move_down" && groupSessions) {
        const samePartition = groupSessions.filter((item) => Boolean(item.pinned) === pinned)
        const partIdx = samePartition.findIndex((item) => item.id === s.id)
        void moveSession(samePartition, partIdx, partIdx + 1)
      } else if (selected === "copy_id") {
        bridge.copy(s.id)
        toast.success(t("common.copied"))
      } else if (selected === "hide") {
        void hideSession(s)
      }
    })
  }

  const shownProjects = allProjects ? projectGroups : projectGroups.slice(0, PROJECTS_SHOWN)
  const hostSummary = status
    ? `${status.hostname} · ${formatPlatform(status.platform)} · ${status.arch}`
    : device?.platform
      ? formatPlatform(device.platform)
      : null
  const agentsError = activeTunnelError?.message ?? deviceAgents.error

  return (
    <main
      data-embed-view="device"
      className="aa-mobile-embed-page mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-6"
    >
      {/* Web device header: inline-renameable title, E2EE lock badge, and status/host summary.
          The "+ New conversation" and "Device settings" icon buttons live in the native top-right Liquid Glass group. */}
      <header className="flex flex-col gap-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <div
            className={cn("flex min-w-0 items-center gap-2", editingName !== null && "flex-1")}
          >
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
              <h1 className="min-w-0 truncate font-heading text-2xl font-semibold tracking-tight text-foreground">
                {deviceName}
              </h1>
            ) : (
              <h1 className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  title={deviceName}
                  disabled={!online || isUnpaired}
                  onClick={() => {
                    cancelNameEditRef.current = false
                    setEditingName(deviceName)
                  }}
                  className="min-w-0 truncate text-left font-heading text-2xl font-semibold tracking-tight text-foreground underline-offset-4 hover:underline disabled:no-underline"
                >
                  {deviceName}
                </button>
              </h1>
            )}
            {isShared && (
              <Badge variant="secondary" className="shrink-0 gap-1 text-xs font-medium">
                <UsersIcon className="size-3" />
                {t("devices.sharedBy", { owner: sharedOwner })}
              </Badge>
            )}
            {encrypted && (
              <button
                type="button"
                aria-label={isUnpaired ? t("devices.unpaired") : t("devices.modeEncrypted")}
                onClick={() => {
                  bridge.haptic("light")
                  if (isUnpaired) {
                    bridge.navPairDevice(deviceId)
                  } else {
                    bridge.navOpenDeviceSettings(deviceId, "encryption")
                  }
                }}
                className="inline-flex shrink-0 items-center rounded-md p-1 transition-opacity active:opacity-70"
              >
                <E2eeLockBadge paired={!isUnpaired} compact />
              </button>
            )}
          </div>
        </div>

        {/* Status line: semantic color dot + online/offline/E2EE status + clean host/platform subtitle */}
        <div className="flex flex-col gap-0.5 text-sm text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <span
                className={cn(
                  "size-2 rounded-full",
                  !online ? "bg-muted-foreground/40" : degraded ? "bg-warning" : deviceColor.dotClass
                )}
              />
              <span>
                {!online
                  ? t("device.offlineCached")
                  : degraded
                    ? t("devices.stateProblem")
                    : t("devices.online")}
              </span>
            </span>
            {encrypted && (
              <span className="inline-flex shrink-0 items-center gap-1.5">
                <span aria-hidden="true">·</span>
                <span>{isUnpaired ? t("devices.unpaired") : t("devices.modeEncrypted")}</span>
              </span>
            )}
          </div>
          {hostSummary && (
            <p className="truncate text-xs text-muted-foreground">{hostSummary}</p>
          )}
        </div>
      </header>

      {isUnpaired ? (
        <div className="flex flex-1 flex-col items-center justify-center py-16 text-center">
          <LockIcon className="size-8 stroke-[1.5] text-muted-foreground" />
          <h2 className="mt-4 text-base font-semibold text-foreground">{t("devices.unpaired")}</h2>
          <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
            {t("devices.unpairedHint")}
          </p>
          <Button
            type="button"
            size="sm"
            className="mt-5"
            disabled={!online}
            onClick={() => {
              bridge.haptic("light")
              bridge.navPairDevice(deviceId)
            }}
          >
            {t("devices.sasStartButton")}
          </Button>
          {!online && <p className="mt-2.5 text-xs text-muted-foreground">{t("newConv.offline")}</p>}
        </div>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={(next) => {
            bridge.haptic("selection")
            setTab(resolveDeviceTab(next))
          }}
          className="flex min-w-0 max-w-full flex-1 flex-col"
        >
          <TabsList variant="pill" scrollable aria-label={t("device.agents")}>
            <TabsTrigger value="overview">{t("devices.tabOverview")}</TabsTrigger>
            <TabsTrigger value="conversations">{t("device.tabConversations")}</TabsTrigger>
            <TabsTrigger value="terminals">{t("devices.tabTerminals")}</TabsTrigger>
            <TabsTrigger value="files">{t("devices.tabFiles")}</TabsTrigger>
            <TabsTrigger value="previews">{t("device.tabPreviews")}</TabsTrigger>
            {!isShared && <TabsTrigger value="logs">{t("device.tabLogs")}</TabsTrigger>}
            {!isShared && <TabsTrigger value="status">{t("device.tabStatus")}</TabsTrigger>}
          </TabsList>

          {/* 1. Overview: Agents + Persistent Projects + Recent Conversations */}
          <TabsContent value="overview" className="mt-6 min-w-0 max-w-full space-y-8">
            {isShared ? (
              <DeviceAgents
                tunnelManager={tunnelManager}
                device={effectiveDevice}
                online={online}
                state={deviceAgents}
                agents={agents}
                loading={!status && !deviceAgents.entries && !agentsError}
                error={agentsError}
                refreshing={refreshingAll || info.loading}
                readOnly
                onRefresh={refreshAll}
                onOpenTerminal={() => {
                  setTab("terminals")
                  setOpenNewTerminal(true)
                }}
              />
            ) : (
              <MobileProvidersScope>
                <DeviceAgents
                  tunnelManager={tunnelManager}
                  device={effectiveDevice}
                  online={online}
                  state={deviceAgents}
                  agents={agents}
                  loading={!status && !deviceAgents.entries && !agentsError}
                  error={agentsError}
                  refreshing={refreshingAll || info.loading}
                  readOnly={false}
                  onRefresh={refreshAll}
                  onOpenTerminal={() => {
                    setTab("terminals")
                    setOpenNewTerminal(true)
                  }}
                />
              </MobileProvidersScope>
            )}

            {/* Persistent Projects */}
            <section>
              <SectionLabel
                action={
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={!online || Boolean(activeTunnelError)}
                    onClick={() => setProjectDialog({ mode: "create", deviceId })}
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
                  <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
                    {shownProjects.map((p) => {
                      const pName = displayProjectName(p)
                      return (
                        <div
                          key={p.key}
                          className="relative flex min-w-0 items-center rounded-xl bg-card transition-colors active:bg-surface-hover"
                        >
                          <button
                            type="button"
                            title={t("device.projectConversations")}
                            onClick={() => {
                              bridge.haptic("selection")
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
                              <span
                                className="block truncate text-xs text-muted-foreground tabular-nums"
                                title={p.cwd}
                              >
                                {tildePath(p.cwd)} · {t("device.agentConversations", { count: p.sessions.length })}
                              </span>
                            </span>
                          </button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={!online}
                            aria-label={t("device.newInProject", { name: pName })}
                            title={t("device.newInProject", { name: pName })}
                            className="shrink-0"
                            onClick={() => {
                              bridge.haptic("light")
                              bridge.navOpenNewSession({ deviceId, cwd: p.cwd })
                            }}
                          >
                            <PlusIcon className="size-4" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="mr-1 shrink-0"
                            aria-label={t("conv.more")}
                            onClick={() => openProjectActionMenu(p, projectGroups)}
                          >
                            <EllipsisIcon className="size-4" />
                          </Button>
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
                      <ChevronRightIcon
                        className={cn("size-3.5 transition-transform", allProjects && "-rotate-90")}
                      />
                    </button>
                  )}
                </>
              )}

              {archivedProjects.length > 0 && (
                <div className="mt-3">
                  <button
                    type="button"
                    aria-expanded={archivedOpen}
                    onClick={() => setArchivedOpen((v) => !v)}
                    className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                  >
                    <ChevronRightIcon
                      className={cn("size-3.5 transition-transform", archivedOpen && "rotate-90")}
                    />
                    <ArchiveIcon className="size-3.5" />
                    <span>{t("projects.archivedSection", { count: archivedProjects.length })}</span>
                  </button>
                  {archivedOpen && (
                    <div className="mt-1.5 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
                      {archivedProjects.map((ap) => {
                        const apName =
                          tildePath(ap.cwd) === "~" && ap.name === "~" ? t("newConv.homeDirectory") : ap.name
                        return (
                          <div
                            key={ap.id}
                            className="flex min-w-0 items-center gap-3 rounded-xl bg-card px-3 py-2.5 opacity-80"
                          >
                            <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium text-foreground">{apName}</p>
                              <p className="truncate font-mono text-xs text-muted-foreground" title={ap.cwd}>
                                {tildePath(ap.cwd)}
                              </p>
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={!online}
                              onClick={() =>
                                void call(async () => {
                                  await updateDeviceProject(deviceId, ap.id, { archived: false })
                                  await loadArchivedProjects()
                                }, t("common.saved"))
                              }
                            >
                              <ArchiveRestoreIcon className="size-3.5" />
                              {t("projects.restore")}
                            </Button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Recent Conversations */}
            <section>
              <SectionLabel
                action={
                  deviceSessions.length > RECENT_SHOWN && (
                    <Button
                      type="button"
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
                ) : !sessionsLoaded ? (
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
                    <EmbedSessionRow
                      key={s.id}
                      s={s}
                      pinned={Boolean(s.pinned)}
                      onOpen={() => {
                        bridge.haptic("light")
                        bridge.navOpenSession(deviceId, s.id)
                      }}
                      onMore={() => openSessionActionMenu(s)}
                    />
                  ))}
                </div>
              )}
            </section>
          </TabsContent>

          {/* 2. Conversations: Filter + Project chip + Sort mode + Project-grouped session list */}
          <TabsContent value="conversations" className="mt-6 min-w-0 max-w-full space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-48 flex-1">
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
                <Button type="button" variant="outline" size="sm" onClick={() => setCwdFilter(null)}>
                  <FolderIcon className="size-3.5" />
                  {t("device.filterProject", { name: projectName(cwdFilter) })}
                  <XIcon className="size-3.5" />
                </Button>
              )}
              {!isShared && (
                <DropdownSelect
                  value={sortMode}
                  disabled={!online || !tunnelManager || !effectiveDevice}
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
                type="button"
                variant="outline"
                size="sm"
                disabled={!online || Boolean(activeTunnelError)}
                onClick={() => setProjectDialog({ mode: "create", deviceId })}
              >
                <FolderPlusIcon className="size-3.5" />
                {t("projects.addFolder")}
              </Button>
            </div>

            {filteredGroups.length === 0 && filteredTemporarySessions.length === 0 ? (
              activeTunnelError && deviceSessions.length === 0 ? (
                <div className="flex flex-col items-center gap-3 py-10 text-center text-sm text-muted-foreground">
                  <p>{t("devices.conversationsUnavailable")}</p>
                  <Button type="button" variant="outline" size="sm" disabled={refreshingAll} onClick={refreshAll}>
                    <RefreshCwIcon className={cn("size-3.5", refreshingAll && "animate-spin")} />
                    {t("wb.retry")}
                  </Button>
                </div>
              ) : !sessionsLoaded ? (
                <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
                  <LoaderCircleIcon className="size-4 animate-spin" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  {deviceSessions.length ? t("device.noMatches") : t("wb.deviceNoConversations")}
                </p>
              )
            ) : (
              <>
                {filteredGroups.map((p) => {
                  const pName = displayProjectName(p)
                  return (
                    <section key={p.key} className="pt-2">
                      <SectionLabel
                        action={
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={!online}
                              aria-label={t("device.newInProject", { name: pName })}
                              title={t("device.newInProject", { name: pName })}
                              onClick={() => {
                                bridge.haptic("light")
                                bridge.navOpenNewSession({ deviceId, cwd: p.cwd })
                              }}
                            >
                              <PlusIcon className="size-3.5" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t("conv.more")}
                              onClick={() => openProjectActionMenu(p, filteredGroups)}
                            >
                              <EllipsisIcon className="size-3.5" />
                            </Button>
                          </div>
                        }
                      >
                        <span className="inline-flex min-w-0 items-center gap-1.5" title={p.cwd}>
                          <FolderIcon className="size-3.5 shrink-0" />
                          <span className="truncate">{pName}</span>
                          {p.pinned && <PinIcon className="size-3 shrink-0" />}
                          <span className="truncate font-normal opacity-70">{tildePath(p.cwd)}</span>
                          <span className="shrink-0 font-normal tabular-nums opacity-70">
                            · {p.sessions.length}
                          </span>
                        </span>
                      </SectionLabel>
                      {p.sessions.length === 0 ? (
                        <p className="px-2 py-2 text-xs text-muted-foreground">{t("projects.emptySessions")}</p>
                      ) : (
                        <div className="flex flex-col">
                          {p.sessions.map((s) => (
                            <EmbedSessionRow
                              key={s.id}
                              s={s}
                              pinned={Boolean(s.pinned)}
                              showAgent
                              onOpen={() => {
                                bridge.haptic("light")
                                bridge.navOpenSession(deviceId, s.id)
                              }}
                              onMore={() => openSessionActionMenu(s, p.sessions)}
                            />
                          ))}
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
                        <EmbedSessionRow
                          key={s.id}
                          s={s}
                          pinned={Boolean(s.pinned)}
                          showAgent
                          onOpen={() => {
                            bridge.haptic("light")
                            bridge.navOpenSession(deviceId, s.id)
                          }}
                          onMore={() => openSessionActionMenu(s)}
                        />
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}
          </TabsContent>

          {/* 3. Terminals */}
          <TabsContent value="terminals" className="mt-6 flex min-w-0 max-w-full flex-col">
            <TerminalsPanel
              tunnelManager={tunnelManager}
              device={effectiveDevice}
              defaultCwd={settings?.default_cwd ?? status?.cwd ?? undefined}
              openNew={openNewTerminal}
              onNewOpened={() => setOpenNewTerminal(false)}
            />
          </TabsContent>

          {/* 4. Files */}
          <TabsContent value="files" className="mt-6 flex min-w-0 max-w-full flex-col">
            <FileBrowser
              tunnelManager={tunnelManager}
              device={effectiveDevice}
              initialPath={route.path ?? settings?.default_cwd ?? status?.cwd ?? undefined}
            />
          </TabsContent>

          {/* 5. Previews */}
          <TabsContent value="previews" className="mt-6 flex min-w-0 max-w-full flex-col">
            <DevicePreviewsPanel
              tunnelManager={tunnelManager}
              device={effectiveDevice}
              online={online}
              encrypted={encrypted}
              privateOnly={isShared}
            />
          </TabsContent>

          {/* 6. Logs */}
          {!isShared && (
            <TabsContent value="logs" className="mt-6 flex min-w-0 max-w-full flex-col">
              <DeviceLogsPanel tunnelManager={tunnelManager} device={effectiveDevice} online={online} />
            </TabsContent>
          )}

          {/* 7. Status: live host load */}
          {!isShared && (
            <TabsContent value="status" className="mt-6 flex min-w-0 max-w-full flex-col">
              <DeviceLoadPanel
                key={deviceId}
                tunnelManager={tunnelManager}
                device={effectiveDevice}
                online={online && !activeTunnelError}
                active={activeTab === "status"}
              />
            </TabsContent>
          )}
        </Tabs>
      )}

      {deviceRecord && (
        <ProjectDialog
          state={projectDialog}
          onClose={() => setProjectDialog(null)}
          devices={[deviceRecord]}
          isLocalDevice={() => false}
          isUnpairedRemote={() => isUnpaired}
          tunnelManager={tunnelManager}
          onCreate={async ({ deviceId: targetDeviceId, cwd, name }) => {
            await ensureDeviceProject(targetDeviceId, cwd, name)
            toast.success(t("common.saved"))
          }}
          onEdit={async ({ deviceId: targetDeviceId, projectId, cwd, originalName, name }) => {
            const id = projectId ?? (await ensureDeviceProject(targetDeviceId, cwd, originalName)).id
            await updateDeviceProject(targetDeviceId, id, { name })
            toast.success(t("common.saved"))
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(deletingProject)}
        onOpenChange={(open) => {
          if (!open) setDeletingProject(null)
        }}
        title={t("projects.deleteConfirmTitle", {
          name: deletingProject ? displayProjectName(deletingProject) : "",
        })}
        description={t("projects.deleteConfirmDesc")}
        confirmLabel={t("projects.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          if (!deletingProject?.id) return
          const targetId = deletingProject.id
          setDeletingProject(null)
          await call(() => deleteDeviceProject(deviceId, targetId), t("common.saved"))
        }}
      />
    </main>
  )
}

export default function EmbedDeviceView({ route }: { route: BridgeRoute }) {
  return (
    <DriveTransfersProvider>
      <EmbedDeviceContent route={route} />
    </DriveTransfersProvider>
  )
}
