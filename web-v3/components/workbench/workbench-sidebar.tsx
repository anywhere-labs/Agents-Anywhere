"use client"

// The workbench sidebar:
//
// Default mode (aligned with AA v2 `web-next/src/components/app-sidebar.tsx`):
//   Top actions (+ New conversation, Orches, Drive when signed in)
//   → Devices (collapsible section, flat device rows with semantic color dots)
//   → Pinned (collapsible section, shown when pinned projects or pinned sessions exist)
//   → Projects (collapsible section with Device/Agent filter + Create Project button, collapsible Folder → Sessions)
//   → Unassigned (collapsible section, shown only when non-pinned sessions have no working directory)
//
// Assistant-first mode: Orches conversations are the main list, devices below; picking a device flips the sidebar
// into that device's projects & conversations.
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useEffect, useMemo, useState } from "react"
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  CloudIcon,
  CopyIcon,
  EllipsisIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  LogOutIcon,
  PanelLeftIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  SquarePenIcon,
  Trash2Icon,
  UserPlusIcon,
} from "lucide-react"
import { toast } from "sonner"

import { BrandWordmark } from "@/components/brand-wordmark"
import { UserAvatar } from "@/components/console/user-avatar"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { DeviceStatusIcon } from "@/components/workbench/device-status"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import { ProjectDialog, type ProjectDialogState } from "@/components/workbench/project-dialog"
import { ResizeHandle } from "@/components/workbench/resize-handle"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import { toggleIn, useLocalPrefs } from "@/lib/workbench/local-prefs"
import { shortAgo } from "@/lib/workbench/time"
import {
  DEFAULT_SIDEBAR_FILTER,
  agentLabel,
  buildProjectGroups,
  buildSidebarSections,
  capSidebarSessions,
  deviceHref,
  isRemoteEncryptedDevice,
  sessionHref,
  sessionKey,
  tildePath,
  type CrossDeviceProjectGroup,
  type DeviceProjectGroup,
  type SidebarFilter,
  type SortMode,
} from "@/lib/workbench/tree"

const PROJECT_SESSION_PREVIEW = 8
const UNASSIGNED_SESSION_PREVIEW = 50
const OFFLINE_PREFS_KEY = "local::offline"

function SessionStatus({ state, unread }: { state: SessionSummary["state"]; unread: boolean }) {
  if (state === "running") return <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" />
  if (state === "waiting") return <span className="size-2 rounded-full bg-warning" />
  if (state === "error") return <CircleAlertIcon className="size-3.5 text-destructive" />
  if (unread) return <span className="size-2 rounded-full bg-foreground" />
  return null
}

function SectionTrigger({ label, open }: { label: string; open: boolean }) {
  return (
    <CollapsibleTrigger
      render={
        <button
          type="button"
          className="flex min-w-0 items-center gap-1 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        />
      }
    >
      <span className="truncate">{label}</span>
      {open ? <ChevronDownIcon className="size-3.5 shrink-0" /> : <ChevronRightIcon className="size-3.5 shrink-0" />}
    </CollapsibleTrigger>
  )
}

/** The sidebar's width, owned by the shell (it sets `--sidebar-width` on the sidebar's wrapper). */
export interface SidebarResize {
  width: number
  min: number
  max: number
  preview: (width: number) => void
  commit: (width: number) => void
  reset: () => void
  onResizing: (resizing: boolean) => void
}

export function WorkbenchSidebar({ resize }: { resize: SidebarResize }) {
  const { t, locale } = useI18n()
  const pathname = usePathname()
  const router = useRouter()
  const { isMobile, setOpenMobile, state: sidebarState, toggleSidebar } = useSidebar()
  const { openPalette, openRegisterDevice, openSettings } = useWorkbenchUi()
  const {
    accounts,
    activeAccount,
    devices,
    deviceTrusts,
    encryptedMeshStates,
    activateEncryptedDevice,
    retryEncryptedDevice,
    deviceProjectsMap,
    isLocalDevice,
    sessions,
    preferences,
    switchAccount,
    signOutAccount,
    signOutAllAccounts,
    tunnelManager,
    refreshSessions,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    reorderDeviceSession,
  } = useWorkbench()

  const [renaming, setRenaming] = useState<{ session: SessionSummary; title: string } | null>(null)
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState>(null)
  const [sidebarPairDevice, setSidebarPairDevice] = useState<DeviceRecord | null>(null)
  const [sidebarFilter, setSidebarFilter] = useState<SidebarFilter>(DEFAULT_SIDEBAR_FILTER)
  const [filterMenuOpen, setFilterMenuOpen] = useState(false)
  const [openProjectMenuKey, setOpenProjectMenuKey] = useState<string | null>(null)
  const [expandedSessionProjects, setExpandedSessionProjects] = useState<Record<string, boolean>>({})
  const [showAllUnassigned, setShowAllUnassigned] = useState(false)
  const [dragState, setDragState] = useState<
    | { kind: "project"; deviceId: string; projectKey: string; projectId?: string; cwd: string; name: string }
    | { kind: "session"; deviceId: string; projectKey: string; sessionId: string }
    | null
  >(null)
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null)

  const {
    conversations,
    activeConversationId,
    selectConversation,
    startNewConversation,
    deleteConversation,
    encryptionEnabled,
  } = useAssistant()

  const [prefs, setPrefs] = useLocalPrefs(activeAccount?.accountId ?? OFFLINE_PREFS_KEY)
  const onOrchesRoute = pathname === "/orches" || pathname.startsWith("/orches/") || pathname === "/assistant"
  const [orchesDrill, setOrchesDrill] = useState<{ open: boolean; route: boolean }>({
    open: onOrchesRoute,
    route: onOrchesRoute,
  })
  if (orchesDrill.route !== onOrchesRoute) {
    setOrchesDrill({ open: onOrchesRoute, route: onOrchesRoute })
  }

  // The device or session the current page belongs to.
  const routeDeviceId = useMemo(() => {
    const m = /^\/(?:sessions|devices)\/([^/]+)/.exec(pathname)
    return m ? decodeURIComponent(m[1]) : null
  }, [pathname])

  const activeSessionKey = useMemo(() => {
    const m = /^\/sessions\/([^/]+)\/([^/]+)/.exec(pathname)
    return m ? `${decodeURIComponent(m[1])}:${decodeURIComponent(m[2])}` : null
  }, [pathname])

  const isRemoteEnc = (dev: DeviceRecord) =>
    isRemoteEncryptedDevice(dev, { isLocalDevice, hasTrust: Boolean(deviceTrusts[dev.id]) })

  // Sidebar page flip:
  // - Assistant-first mode: follows the route into any device, back button leaves it.
  // - Default mode: remote encrypted devices flip the sidebar into their dedicated E2EE mesh view;
  //   normal & local devices stay on Page 1.
  const [drill, setDrill] = useState<{ id: string | null; route: string | null; path: string; dir: "in" | "out" }>({
    id: routeDeviceId,
    route: routeDeviceId,
    path: pathname,
    dir: "in",
  })
  if (drill.route !== routeDeviceId || drill.path !== pathname) {
    if (preferences.assistantPrimary) {
      setDrill({ id: routeDeviceId ?? drill.id, route: routeDeviceId, path: pathname, dir: "in" })
    } else if (routeDeviceId) {
      const routeDev = devices.find((d) => d.id === routeDeviceId)
      if (!routeDev || isRemoteEnc(routeDev)) {
        setDrill({ id: routeDeviceId, route: routeDeviceId, path: pathname, dir: "in" })
      } else {
        setDrill({ id: null, route: routeDeviceId, path: pathname, dir: drill.id ? "out" : "in" })
      }
    } else if (pathname === "/new") {
      setDrill({ id: drill.id, route: null, path: pathname, dir: drill.dir })
    } else {
      setDrill({ id: null, route: null, path: pathname, dir: drill.id ? "out" : "in" })
    }
  }
  const drilledDevice = drill.id ? (devices.find((d) => d.id === drill.id) ?? null) : null
  const activeDrilledDevice = preferences.assistantPrimary
    ? drilledDevice
    : !orchesDrill.open && drilledDevice && isRemoteEnc(drilledDevice)
      ? drilledDevice
      : null

  const activeEncryptedDrillId =
    activeDrilledDevice && isRemoteEnc(activeDrilledDevice) ? activeDrilledDevice.id : null
  const activeEncryptedOnline = activeDrilledDevice?.presence === "online"
  const activeEncryptedPaired = Boolean(activeEncryptedDrillId && deviceTrusts[activeEncryptedDrillId])
  useEffect(() => {
    if (!activeEncryptedDrillId || !activeEncryptedOnline || !activeEncryptedPaired) return
    void activateEncryptedDevice(activeEncryptedDrillId)
  }, [activateEncryptedDevice, activeEncryptedDrillId, activeEncryptedOnline, activeEncryptedPaired])

  const pins = useMemo(() => new Set(prefs.pins), [prefs.pins])
  const expandedProjects = useMemo(() => new Set(prefs.expandedProjects ?? []), [prefs.expandedProjects])
  const collapsedProjects = useMemo(() => new Set(prefs.collapsedProjects ?? []), [prefs.collapsedProjects])

  const devicesSectionOpen = prefs.devicesSectionOpen ?? true
  const pinnedSectionOpen = prefs.pinnedSectionOpen ?? true
  const projectsSectionOpen = prefs.projectsSectionOpen ?? true
  const unassignedSectionOpen = prefs.unassignedSectionOpen ?? true

  const isPinned = (s: SessionSummary) => s.pinned || pins.has(sessionKey(s))
  const deviceName = (id: string) => devices.find((d) => d.id === id)?.name ?? id
  const isEncrypted = (id: string) =>
    Boolean(deviceTrusts[id]) || devices.find((d) => d.id === id)?.mode_hint === "encrypted"
  const isUnpairedRemote = (dev: DeviceRecord) =>
    dev.mode_hint === "encrypted" && !dev.is_local && !isLocalDevice(dev.id) && !deviceTrusts[dev.id]

  // Default Page 1 excludes ALL remote encrypted devices (paired or unpaired):
  // their projects and conversations live inside their dedicated flipped sidebar page behind their E2EE mesh.
  const excludedDeviceIds = useMemo(
    () =>
      new Set(
        devices
          .filter((d) => isRemoteEncryptedDevice(d, { isLocalDevice, hasTrust: Boolean(deviceTrusts[d.id]) }))
          .map((d) => d.id)
      ),
    [deviceTrusts, devices, isLocalDevice]
  )

  const deviceSortModes = useMemo(() => {
    const out: Record<string, SortMode> = {}
    for (const dev of devices) {
      const cached = tunnelManager ? deviceInfoCache.get(tunnelManager, dev.id).settings?.sort_mode : undefined
      out[dev.id] = cached === "manual" ? "manual" : "recent"
    }
    return out
  }, [devices, tunnelManager])

  const sidebarSections = useMemo(
    () =>
      buildSidebarSections({
        devices,
        sessions,
        deviceProjectsMap,
        deviceSortModes,
        localPins: pins,
        filter: sidebarFilter,
        excludedDeviceIds,
      }),
    [deviceProjectsMap, deviceSortModes, devices, excludedDeviceIds, pins, sessions, sidebarFilter]
  )

  const filterAgents = useMemo(
    () =>
      Array.from(new Set(sessions.filter((s) => !excludedDeviceIds.has(s.device_id)).map((s) => s.agent))).toSorted(
        (a, b) => agentLabel(a).localeCompare(agentLabel(b))
      ),
    [excludedDeviceIds, sessions]
  )

  const filterActive = sidebarFilter.deviceId !== "all" || sidebarFilter.agent !== "all"

  const duplicateProjectNames = useMemo(() => {
    const counts = new Map<string, Set<string>>()
    for (const p of [...sidebarSections.pinnedProjects, ...sidebarSections.regularProjects]) {
      const label = tildePath(p.cwd) === "~" && p.name === "~" ? t("newConv.homeDirectory") : p.name
      let set = counts.get(label)
      if (!set) counts.set(label, (set = new Set()))
      set.add(p.deviceId)
    }
    const dups = new Set<string>()
    for (const [label, devs] of counts) {
      if (devs.size > 1) dups.add(label)
    }
    return dups
  }, [sidebarSections.pinnedProjects, sidebarSections.regularProjects, t])

  const onlinePairedDevices = useMemo(
    () => devices.filter((d) => d.presence === "online" && !excludedDeviceIds.has(d.id)),
    [devices, excludedDeviceIds]
  )

  const unreadSessions = useMemo(
    () => sessions.filter((s) => s.unread && !excludedDeviceIds.has(s.device_id)),
    [excludedDeviceIds, sessions]
  )

  const projectsForDevice = (dev: DeviceRecord): DeviceProjectGroup[] => {
    const devSessions = sessions.filter((s) => s.device_id === dev.id)
    const records = deviceProjectsMap[dev.id] ?? []
    return buildProjectGroups(dev.id, devSessions, records, deviceSortModes[dev.id] ?? "recent", pins)
  }

  const go = (href: string) => {
    router.push(href)
    if (isMobile) setOpenMobile(false)
  }
  const closeOnMobile = () => {
    if (isMobile) setOpenMobile(false)
  }

  const setProjectExpanded = (projectKey: string, open: boolean) => {
    setPrefs((p) => ({ expandedProjects: toggleIn(p.expandedProjects ?? [], projectKey, open) }))
  }

  const toggleProjectCollapsed = (projectKey: string) => {
    setPrefs((p) => ({ collapsedProjects: toggleIn(p.collapsedProjects ?? [], projectKey) }))
  }

  const openCreateProject = (preferredDeviceId?: string) => {
    const preferredValid =
      preferredDeviceId &&
      devices.some((d) => d.id === preferredDeviceId && d.presence === "online" && !isUnpairedRemote(d))
        ? preferredDeviceId
        : null
    const defaultDeviceId =
      preferredValid ??
      (sidebarFilter.deviceId !== "all" && onlinePairedDevices.some((d) => d.id === sidebarFilter.deviceId)
        ? sidebarFilter.deviceId
        : null) ??
      (routeDeviceId && onlinePairedDevices.some((d) => d.id === routeDeviceId) ? routeDeviceId : null) ??
      onlinePairedDevices[0]?.id ??
      ""
    setProjectDialog({ mode: "create", deviceId: defaultDeviceId })
  }

  const openEditProject = (deviceId: string, project: { id?: string; cwd: string; name: string }, displayName: string) => {
    setProjectDialog({
      mode: "edit",
      deviceId,
      projectId: project.id,
      cwd: project.cwd,
      originalName: project.name,
      name: displayName,
    })
  }

  const togglePin = (s: SessionSummary) => {
    const nextPinned = !isPinned(s)
    setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(s)) }))
    const dev = devices.find((d) => d.id === s.device_id)
    if (tunnelManager && dev && dev.presence === "online") {
      void tunnelManager
        .setSessionPinned(dev, s.id, nextPinned)
        .then(() => refreshSessions())
        .catch(() => undefined)
    }
  }

  const markAllRead = async (targets: readonly SessionSummary[] = unreadSessions) => {
    if (!tunnelManager || targets.length === 0) return
    const calls = targets.map((s) => {
      const dev = devices.find((d) => d.id === s.device_id)
      if (!dev || dev.presence !== "online") return Promise.resolve()
      return tunnelManager.markSessionRead(dev, s.id).catch(() => undefined)
    })
    await Promise.all(calls)
    void refreshSessions()
  }

  const ensureProjectId = async (deviceId: string, project: { id?: string; cwd: string; name: string }): Promise<string> => {
    if (project.id) return project.id
    const created = await ensureDeviceProject(deviceId, project.cwd, project.name)
    return created.id
  }

  const moveProject = async (
    deviceId: string,
    list: readonly { id?: string; cwd: string; name: string }[],
    fromIndex: number,
    toIndex: number
  ) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    try {
      const targetId = await ensureProjectId(deviceId, target)
      const without = list.filter((_, i) => i !== fromIndex)
      const insertAt = Math.min(toIndex, without.length)
      const prevProj = insertAt > 0 ? without[insertAt - 1]! : null
      const nextProj = insertAt < without.length ? without[insertAt]! : null
      const prevId = prevProj ? await ensureProjectId(deviceId, prevProj) : null
      const nextId = nextProj ? await ensureProjectId(deviceId, nextProj) : null
      await reorderDeviceProject(deviceId, targetId, prevId, nextId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const moveSession = async (deviceId: string, list: SessionSummary[], fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    const without = list.filter((_, i) => i !== fromIndex)
    const insertAt = Math.min(toIndex, without.length)
    const prevId = insertAt > 0 ? without[insertAt - 1]!.id : null
    const nextId = insertAt < without.length ? without[insertAt]!.id : null
    try {
      await reorderDeviceSession(deviceId, target.id, prevId, nextId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const hasIndicator = (s: SessionSummary) =>
    s.state === "running" || s.state === "waiting" || s.state === "error" || s.unread

  const rowMenu = (
    s: SessionSummary,
    orderCtx?: { list: SessionSummary[]; index: number; online: boolean }
  ) => (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<SidebarMenuAction showOnHover className="top-1/2! -translate-y-1/2" aria-label={t("conv.more")} />}
      >
        <EllipsisIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="start" className="w-52">
        <DropdownMenuItem onClick={() => togglePin(s)}>
          {isPinned(s) ? <PinOffIcon /> : <PinIcon />}
          {isPinned(s) ? t("wb.unpin") : t("wb.pin")}
        </DropdownMenuItem>
        {orderCtx && orderCtx.online && orderCtx.list.length > 1 && (
          <>
            <DropdownMenuItem
              disabled={orderCtx.index === 0}
              onClick={() => void moveSession(s.device_id, orderCtx.list, orderCtx.index, orderCtx.index - 1)}
            >
              <ArrowUpIcon />
              {t("projects.moveUp")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={orderCtx.index === orderCtx.list.length - 1}
              onClick={() => void moveSession(s.device_id, orderCtx.list, orderCtx.index, orderCtx.index + 1)}
            >
              <ArrowDownIcon />
              {t("projects.moveDown")}
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuItem
          disabled={devices.find((d) => d.id === s.device_id)?.presence !== "online"}
          onClick={() => setRenaming({ session: s, title: s.title })}
        >
          <PencilIcon />
          {t("conv.rename")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() =>
            void navigator.clipboard
              ?.writeText(s.id)
              .then(() => toast.success(t("common.copied")))
              .catch(() => toast.error(t("common.copyFailed")))
          }
        >
          <CopyIcon />
          {t("conv.copyId")}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => go(deviceHref(s.device_id))}>
          <LaptopIcon />
          {t("conv.openDevice")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  const submitRename = async () => {
    if (!renaming || !tunnelManager) return
    const next = renaming.title.trim()
    const dev = devices.find((d) => d.id === renaming.session.device_id)
    setRenaming(null)
    if (!next || !dev || next === renaming.session.title) return
    try {
      await tunnelManager.renameSession(dev, renaming.session.id, next)
      void refreshSessions()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const renderRow = (
    s: SessionSummary,
    showAge = false,
    orderCtx?: { projectKey: string; list: SessionSummary[]; index: number; online: boolean }
  ) => {
    const href = sessionHref(s.device_id, s.id)
    const rowDropKey = orderCtx ? `sess:${orderCtx.projectKey}:${s.id}` : null
    return (
      <SidebarMenuItem
        key={sessionKey(s)}
        draggable={Boolean(orderCtx?.online)}
        onDragStart={(e) => {
          if (!orderCtx?.online) return
          e.stopPropagation()
          setDragState({
            kind: "session",
            deviceId: s.device_id,
            projectKey: orderCtx.projectKey,
            sessionId: s.id,
          })
          e.dataTransfer.effectAllowed = "move"
        }}
        onDragOver={(e) => {
          if (!orderCtx || dragState?.kind !== "session" || dragState.projectKey !== orderCtx.projectKey) return
          e.preventDefault()
          e.dataTransfer.dropEffect = "move"
          if (rowDropKey) setDropTargetKey(rowDropKey)
        }}
        onDragLeave={() => {
          if (rowDropKey && dropTargetKey === rowDropKey) setDropTargetKey(null)
        }}
        onDrop={(e) => {
          if (!orderCtx || dragState?.kind !== "session" || dragState.projectKey !== orderCtx.projectKey) return
          e.preventDefault()
          e.stopPropagation()
          const fromIndex = orderCtx.list.findIndex((item) => item.id === dragState.sessionId)
          setDragState(null)
          setDropTargetKey(null)
          if (fromIndex >= 0 && fromIndex !== orderCtx.index) {
            void moveSession(s.device_id, orderCtx.list, fromIndex, orderCtx.index)
          }
        }}
        onDragEnd={() => {
          setDragState(null)
          setDropTargetKey(null)
        }}
        className={cn(rowDropKey && dropTargetKey === rowDropKey && "rounded-lg ring-1 ring-ring")}
      >
        <SidebarMenuButton
          isActive={pathname === href}
          render={<Link href={href} onClick={closeOnMobile} />}
          title={`${agentLabel(s.agent)} · ${deviceName(s.device_id)}`}
        >
          <AgentIcon agent={s.agent} name={agentLabel(s.agent)} className="text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{s.title || t("wb.untitled")}</span>
          {isEncrypted(s.device_id) && <LockIcon className="size-3! shrink-0 text-muted-foreground" />}
        </SidebarMenuButton>
        {hasIndicator(s) ? (
          <SidebarMenuBadge className="top-1/2! -translate-y-1/2 transition-opacity group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0 group-has-data-popup-open/menu-item:opacity-0">
            <SessionStatus state={s.state} unread={s.unread} />
          </SidebarMenuBadge>
        ) : (
          showAge && (
            <SidebarMenuBadge className="top-1/2! -translate-y-1/2 transition-opacity group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0 group-has-data-popup-open/menu-item:opacity-0">
              <span className="text-xs font-normal tabular-nums text-muted-foreground">
                {shortAgo(s.updated_at, locale)}
              </span>
            </SidebarMenuBadge>
          )
        )}
        {rowMenu(s, orderCtx)}
      </SidebarMenuItem>
    )
  }

  /** Renders an AA v2-style collapsible project row (`Folder`/`FolderOpen` + hover `...` & `SquarePen` + indented sessions). */
  const renderCrossDeviceProjectItem = (
    project: CrossDeviceProjectGroup,
    sectionList: readonly CrossDeviceProjectGroup[],
    opts?: { hideDeviceName?: boolean }
  ) => {
    const isExpanded = expandedProjects.has(project.key)
    const displayName =
      tildePath(project.cwd) === "~" && project.name === "~" ? t("newConv.homeDirectory") : project.name
    const containsActiveSession = project.sessions.some((s) => sessionKey(s) === activeSessionKey)
    const menuOpen = openProjectMenuKey === project.key
    const showAllSessions = Boolean(expandedSessionProjects[project.key])
    const { visible: visibleSessions, hiddenCount } = capSidebarSessions(project.sessions, {
      expanded: showAllSessions,
      activeKey: activeSessionKey,
      limit: PROJECT_SESSION_PREVIEW,
    })

    const sameDeviceProjects = sectionList.filter((g) => g.deviceId === project.deviceId)
    const sameDeviceIndex = sameDeviceProjects.findIndex((g) => g.key === project.key)
    const projDropKey = `proj:${project.key}`

    const identityParts: string[] = []
    if (!opts?.hideDeviceName && (sidebarFilter.deviceId !== "all" || duplicateProjectNames.has(displayName))) {
      identityParts.push(project.deviceName)
    }
    if (!opts?.hideDeviceName && sidebarFilter.agent !== "all" && project.agents.length > 0) {
      const [primary, ...rest] = project.agents
      identityParts.push(rest.length > 0 ? `${primary!.label} +${rest.length}` : primary!.label)
    }
    const identityLine = identityParts.length > 0 ? identityParts.join(" · ") : null
    const agentSummary = project.agents
      .map((a) => (a.count > 1 ? `${a.label} ×${a.count}` : a.label))
      .join(", ")

    return (
      <SidebarMenuItem
        key={project.key}
        draggable={project.deviceOnline}
        onDragStart={(e) => {
          if (!project.deviceOnline) return
          setDragState({
            kind: "project",
            deviceId: project.deviceId,
            projectKey: project.key,
            projectId: project.id,
            cwd: project.cwd,
            name: project.name,
          })
          e.dataTransfer.effectAllowed = "move"
        }}
        onDragOver={(e) => {
          if (dragState?.kind !== "project" || dragState.deviceId !== project.deviceId) return
          e.preventDefault()
          e.dataTransfer.dropEffect = "move"
          setDropTargetKey(projDropKey)
        }}
        onDragLeave={() => {
          if (dropTargetKey === projDropKey) setDropTargetKey(null)
        }}
        onDrop={(e) => {
          if (dragState?.kind !== "project" || dragState.deviceId !== project.deviceId) return
          e.preventDefault()
          const fromIdx = sameDeviceProjects.findIndex((g) => g.key === dragState.projectKey)
          setDragState(null)
          setDropTargetKey(null)
          if (fromIdx >= 0 && sameDeviceIndex >= 0 && fromIdx !== sameDeviceIndex) {
            void moveProject(project.deviceId, sameDeviceProjects, fromIdx, sameDeviceIndex)
          }
        }}
        onDragEnd={() => {
          setDragState(null)
          setDropTargetKey(null)
        }}
        className={cn(dropTargetKey === projDropKey && "rounded-lg ring-1 ring-ring")}
      >
        <Collapsible open={isExpanded} onOpenChange={(open) => setProjectExpanded(project.key, open)}>
          <div className="group/project relative flex items-center">
            <Tooltip>
              <TooltipTrigger
                render={
                  <CollapsibleTrigger
                    render={
                      <SidebarMenuButton
                        className={cn(
                          "pr-14 text-muted-foreground",
                          identityLine && "h-auto py-1.5",
                          containsActiveSession && "text-foreground"
                        )}
                      />
                    }
                  />
                }
              >
                {isExpanded ? <FolderOpenIcon /> : <FolderIcon />}
                {identityLine ? (
                  <span className="flex min-w-0 flex-1 flex-col leading-tight">
                    <span className="truncate text-sm">{displayName}</span>
                    <span className="truncate text-xs text-muted-foreground">{identityLine}</span>
                  </span>
                ) : (
                  <span className="min-w-0 flex-1 truncate">{displayName}</span>
                )}
              </TooltipTrigger>
              <TooltipContent side="right" className="max-w-64">
                <div className="flex flex-col gap-0.5">
                  <span className="truncate font-medium">{project.deviceName}</span>
                  <span className="break-all font-mono text-xs opacity-80">{tildePath(project.cwd)}</span>
                  {agentSummary && <span className="text-xs opacity-80">{agentSummary}</span>}
                </div>
              </TooltipContent>
            </Tooltip>

            <div
              className={cn(
                "pointer-events-none absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity",
                "group-hover/project:pointer-events-auto group-hover/project:opacity-100",
                "group-focus-within/project:pointer-events-auto group-focus-within/project:opacity-100",
                (containsActiveSession || menuOpen) && "pointer-events-auto opacity-100"
              )}
            >
              <DropdownMenu
                open={menuOpen}
                onOpenChange={(open) => setOpenProjectMenuKey(open ? project.key : null)}
              >
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t("conv.more")}
                      onClick={(e) => e.stopPropagation()}
                      className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                    />
                  }
                >
                  <EllipsisIcon className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent side="right" align="start" className="w-52">
                  <DropdownMenuItem
                    disabled={!project.deviceOnline}
                    onClick={() => openEditProject(project.deviceId, project, displayName)}
                  >
                    <PencilIcon />
                    {t("projects.rename")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!project.deviceOnline}
                    onClick={() =>
                      void (async () => {
                        try {
                          const id = await ensureProjectId(project.deviceId, project)
                          await updateDeviceProject(project.deviceId, id, { pinned: !project.pinned })
                        } catch (err) {
                          toast.error(err instanceof Error ? err.message : String(err))
                        }
                      })()
                    }
                  >
                    {project.pinned ? <PinOffIcon /> : <PinIcon />}
                    {project.pinned ? t("projects.unpin") : t("projects.pin")}
                  </DropdownMenuItem>
                  {project.deviceOnline && sameDeviceProjects.length > 1 && (
                    <>
                      <DropdownMenuItem
                        disabled={sameDeviceIndex <= 0}
                        onClick={() =>
                          void moveProject(project.deviceId, sameDeviceProjects, sameDeviceIndex, sameDeviceIndex - 1)
                        }
                      >
                        <ArrowUpIcon />
                        {t("projects.moveUp")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={sameDeviceIndex < 0 || sameDeviceIndex >= sameDeviceProjects.length - 1}
                        onClick={() =>
                          void moveProject(project.deviceId, sameDeviceProjects, sameDeviceIndex, sameDeviceIndex + 1)
                        }
                      >
                        <ArrowDownIcon />
                        {t("projects.moveDown")}
                      </DropdownMenuItem>
                    </>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={!project.deviceOnline}
                    onClick={() =>
                      void (async () => {
                        try {
                          const id = await ensureProjectId(project.deviceId, project)
                          await updateDeviceProject(project.deviceId, id, { archived: true })
                          toast.success(t("common.saved"))
                        } catch (err) {
                          toast.error(err instanceof Error ? err.message : String(err))
                        }
                      })()
                    }
                  >
                    <ArchiveIcon />
                    {t("projects.archive")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      disabled={!project.deviceOnline}
                      aria-label={t("wb.newConversation")}
                      onClick={(e) => {
                        e.stopPropagation()
                        go(`/new?device=${encodeURIComponent(project.deviceId)}&cwd=${encodeURIComponent(project.cwd)}`)
                      }}
                      className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none disabled:opacity-40"
                    />
                  }
                >
                  <SquarePenIcon className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent side="top">{t("wb.newConversation")}</TooltipContent>
              </Tooltip>
            </div>
          </div>

          <CollapsibleContent>
            <SidebarMenu className="mt-0.5 pl-3">
              {project.sessions.length === 0 ? (
                <SidebarMenuItem>
                  <p className="px-2.5 py-1 text-xs text-muted-foreground">{t("projects.emptySessions")}</p>
                </SidebarMenuItem>
              ) : (
                visibleSessions.map((s) => {
                  const fullIndex = project.sessions.findIndex((item) => item.id === s.id)
                  return renderRow(s, false, {
                    projectKey: project.key,
                    list: project.sessions,
                    index: fullIndex >= 0 ? fullIndex : 0,
                    online: project.deviceOnline,
                  })
                })
              )}
              {project.sessions.length > PROJECT_SESSION_PREVIEW && (
                <SidebarMenuItem>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedSessionProjects((prev) => ({ ...prev, [project.key]: !prev[project.key] }))
                    }
                    className="w-full rounded-lg px-2.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                  >
                    {showAllSessions
                      ? t("projects.showFewerSessions")
                      : t("projects.showMoreSessions", { count: hiddenCount })}
                  </button>
                </SidebarMenuItem>
              )}
            </SidebarMenu>
          </CollapsibleContent>
        </Collapsible>
      </SidebarMenuItem>
    )
  }

  /** Assistant-first device drill-down: renders one device's persistent projects. */
  const renderDeviceProjects = (dev: DeviceRecord) => {
    const groups = projectsForDevice(dev)
    const online = dev.presence === "online"
    if (groups.length === 0) {
      return (
        <p className="px-3 py-1 text-xs text-muted-foreground">
          {online ? t("projects.empty") : t("sessions.staleCache")}
        </p>
      )
    }
    return (
      <div className="flex flex-col gap-0.5">
        {groups.map((project, projIndex) => {
          const isCollapsed = collapsedProjects.has(project.key)
          const displayName =
            tildePath(project.cwd) === "~" && project.name === "~" ? t("newConv.homeDirectory") : project.name
          return (
            <div key={project.key} className="flex flex-col">
              <div className="group/project relative flex items-center">
                <button
                  type="button"
                  onClick={() => toggleProjectCollapsed(project.key)}
                  title={tildePath(project.cwd)}
                  className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 pr-8 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                >
                  {isCollapsed ? (
                    <FolderIcon className="size-3.5 shrink-0" />
                  ) : (
                    <FolderOpenIcon className="size-3.5 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{displayName}</span>
                  {project.pinned && <PinIcon className="size-3 shrink-0 opacity-70" />}
                </button>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={t("conv.more")}
                        className="absolute right-1 flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-sidebar-foreground group-hover/project:opacity-100 group-focus-within/project:opacity-100 data-[popup-open]:opacity-100"
                      />
                    }
                  >
                    <EllipsisIcon className="size-3.5" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="right" align="start" className="w-52">
                    <DropdownMenuItem
                      disabled={!online}
                      onClick={() =>
                        go(`/new?device=${encodeURIComponent(dev.id)}&cwd=${encodeURIComponent(project.cwd)}`)
                      }
                    >
                      <PlusIcon />
                      {t("wb.newConversation")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={!online}
                      onClick={() => openEditProject(dev.id, project, displayName)}
                    >
                      <PencilIcon />
                      {t("projects.rename")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={!online}
                      onClick={() =>
                        void (async () => {
                          try {
                            const id = await ensureProjectId(dev.id, project)
                            await updateDeviceProject(dev.id, id, { pinned: !project.pinned })
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : String(err))
                          }
                        })()
                      }
                    >
                      {project.pinned ? <PinOffIcon /> : <PinIcon />}
                      {project.pinned ? t("projects.unpin") : t("projects.pin")}
                    </DropdownMenuItem>
                    {online && groups.length > 1 && (
                      <>
                        <DropdownMenuItem
                          disabled={projIndex === 0}
                          onClick={() => void moveProject(dev.id, groups, projIndex, projIndex - 1)}
                        >
                          <ArrowUpIcon />
                          {t("projects.moveUp")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={projIndex === groups.length - 1}
                          onClick={() => void moveProject(dev.id, groups, projIndex, projIndex + 1)}
                        >
                          <ArrowDownIcon />
                          {t("projects.moveDown")}
                        </DropdownMenuItem>
                      </>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={!online}
                      onClick={() =>
                        void (async () => {
                          try {
                            const id = await ensureProjectId(dev.id, project)
                            await updateDeviceProject(dev.id, id, { archived: true })
                            toast.success(t("common.saved"))
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : String(err))
                          }
                        })()
                      }
                    >
                      <ArchiveIcon />
                      {t("projects.archive")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {!isCollapsed && (
                <SidebarMenu className="mt-0.5 pl-3">
                  {project.sessions.length === 0 ? (
                    <SidebarMenuItem>
                      <p className="px-2.5 py-1 text-xs text-muted-foreground">{t("projects.emptySessions")}</p>
                    </SidebarMenuItem>
                  ) : (
                    project.sessions.map((s, sessIdx) =>
                      renderRow(s, false, {
                        projectKey: project.key,
                        list: project.sessions,
                        index: sessIdx,
                        online,
                      })
                    )
                  )}
                </SidebarMenu>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  const header = (
    <SidebarHeader className="desktop-drag desktop-mac-sidebar-header h-14 justify-center px-3 py-0">
      <div className="flex items-center gap-0.5">
        <Link
          href="/"
          onClick={() => {
            setDrill({ id: null, route: null, path: "/", dir: drill.id ? "out" : "in" })
            closeOnMobile()
          }}
          className="mr-auto inline-flex h-9 w-fit items-center rounded-md px-2 text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
        >
          <BrandWordmark size="sm" className="pointer-events-none" />
        </Link>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("wb.search")}
                onClick={() => {
                  closeOnMobile()
                  openPalette()
                }}
              />
            }
          >
            <SearchIcon className="size-4" />
          </TooltipTrigger>
          <TooltipContent>
            {t("wb.search")} · {isMacPlatform() ? "⌘K" : "Ctrl+K"}
          </TooltipContent>
        </Tooltip>
        {!isMobile && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("shell.collapseSidebar")}
                  onClick={toggleSidebar}
                />
              }
            >
              <PanelLeftIcon className="size-4" />
            </TooltipTrigger>
            <TooltipContent>
              {t("shell.collapseSidebar")} · {isMacPlatform() ? "⌘B" : "Ctrl+B"}
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </SidebarHeader>
  )

  const flatDeviceRows = (onPick: (dev: DeviceRecord) => void, drillIn: boolean) =>
    devices.map((dev) => {
      const href = deviceHref(dev.id)
      const unpaired = isUnpairedRemote(dev)
      const online = dev.presence === "online"
      const remoteEnc = isRemoteEnc(dev)
      return (
        <SidebarMenuItem key={dev.id}>
          <SidebarMenuButton
            isActive={pathname === href}
            onClick={() => onPick(dev)}
            className={cn(dev.presence === "offline" && "text-muted-foreground")}
          >
            <DeviceStatusIcon device={dev} />
            <span className="min-w-0 flex-1 truncate">{dev.name}</span>
            {drillIn && <ChevronRightIcon className="size-3.5! text-muted-foreground" />}
          </SidebarMenuButton>
          {!drillIn && remoteEnc && (
            <SidebarMenuBadge className="pointer-events-none top-1/2! -translate-y-1/2 text-muted-foreground transition-opacity group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0 group-has-data-popup-open/menu-item:opacity-0">
              <ChevronRightIcon className="size-3.5" />
            </SidebarMenuBadge>
          )}
          {!drillIn && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <SidebarMenuAction
                    showOnHover
                    className="top-1/2! -translate-y-1/2"
                    aria-label={t("conv.more")}
                  />
                }
              >
                <EllipsisIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="right" align="start" className="w-52">
                <DropdownMenuItem onClick={() => onPick(dev)}>
                  <LaptopIcon />
                  {t("conv.openDevice")}
                </DropdownMenuItem>
                {online && !unpaired && (
                  <DropdownMenuItem
                    onClick={() => {
                      if (remoteEnc) {
                        setDrill({ id: dev.id, route: null, path: "/new", dir: "in" })
                      }
                      go(`/new?device=${encodeURIComponent(dev.id)}`)
                    }}
                  >
                    <SquarePenIcon />
                    {t("wb.newConversation")}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(dev.id)
                      .then(() => toast.success(t("common.copied")))
                      .catch(() => toast.error(t("common.copyFailed")))
                  }
                >
                  <CopyIcon />
                  {t("devices.copyId")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </SidebarMenuItem>
      )
    })

  const devicesSection = (assistantMode: boolean) => (
    <SidebarGroup>
      <Collapsible open={devicesSectionOpen} onOpenChange={(open) => setPrefs({ devicesSectionOpen: open })}>
        <SidebarGroupLabel className="flex items-center justify-between pr-1">
          <SectionTrigger label={t("shell.navDevices")} open={devicesSectionOpen} />
          {activeAccount && (
            <button
              type="button"
              aria-label={t("wb.addDevice")}
              title={t("wb.addDevice")}
              onClick={openRegisterDevice}
              className="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
            >
              <PlusIcon className="size-3.5" />
            </button>
          )}
        </SidebarGroupLabel>
        <CollapsibleContent>
          <SidebarGroupContent>
            <SidebarMenu>
              {devices.length === 0 ? (
                <SidebarMenuItem>
                  <p className="px-3 py-1.5 text-xs text-muted-foreground">{t("wb.noDevicesHint")}</p>
                </SidebarMenuItem>
              ) : assistantMode ? (
                flatDeviceRows((dev) => setDrill({ id: dev.id, route: routeDeviceId, path: pathname, dir: "in" }), true)
              ) : (
                flatDeviceRows((dev) => {
                  const href = deviceHref(dev.id)
                  if (isRemoteEnc(dev)) {
                    setDrill({ id: dev.id, route: dev.id, path: href, dir: "in" })
                  }
                  go(href)
                }, false)
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        </CollapsibleContent>
      </Collapsible>
    </SidebarGroup>
  )

  const newConversationRow = (deviceId?: string) => {
    const href = deviceId ? `/new?device=${encodeURIComponent(deviceId)}` : "/"
    const active = deviceId ? pathname === "/new" : pathname === "/" || pathname === "/new"
    return (
      <SidebarMenuItem>
        <SidebarMenuButton isActive={active} render={<Link href={href} onClick={closeOnMobile} />}>
          <PlusIcon />
          <span className="min-w-0 flex-1 truncate">{t("wb.newConversation")}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    )
  }

  const orchesRow = (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={onOrchesRoute}
        onClick={() => {
          setOrchesDrill({ open: true, route: true })
          go("/orches")
        }}
      >
        <OrchesIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navAssistant")}</span>
        <kbd className="ml-auto font-sans text-xs text-muted-foreground">{isMacPlatform() ? "⌘J" : "Ctrl+J"}</kbd>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )

  const driveRow = (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={pathname === "/drive"} render={<Link href="/drive" onClick={closeOnMobile} />}>
        <CloudIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navDrive")}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )

  const renderOrchesConversationItems = (baseHome: boolean) => (
    <SidebarMenu>
      {conversations.length === 0 && (
        <SidebarMenuItem>
          <p className="px-3 py-1.5 text-xs text-muted-foreground">{t("wb.assistantEmpty")}</p>
        </SidebarMenuItem>
      )}
      {conversations.slice(0, 30).map((conv) => {
        const href = `/orches/${encodeURIComponent(conv.id)}`
        const isActive =
          (baseHome ? pathname === "/" || onOrchesRoute : onOrchesRoute) && conv.id === activeConversationId
        return (
          <SidebarMenuItem key={conv.id}>
            <SidebarMenuButton
              isActive={isActive}
              onClick={() => {
                selectConversation(conv.id)
                go(href)
              }}
            >
              {encryptionEnabled && <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />}
              <span className="min-w-0 flex-1 truncate">{conv.title || t("wb.untitled")}</span>
            </SidebarMenuButton>
            <SidebarMenuBadge className="group-hover/menu-item:opacity-0">
              <span className="text-xs font-normal tabular-nums text-muted-foreground">
                {shortAgo(conv.updatedAt, locale)}
              </span>
            </SidebarMenuBadge>
            <SidebarMenuAction
              showOnHover
              aria-label={t("common.delete")}
              onClick={() => void deleteConversation(conv.id)}
            >
              <Trash2Icon />
            </SidebarMenuAction>
          </SidebarMenuItem>
        )
      })}
    </SidebarMenu>
  )

  const { pinnedProjects, regularProjects, pinnedSessions, unassignedSessions, hiddenByFilter } = sidebarSections
  const hasPinnedItems = pinnedProjects.length > 0 || pinnedSessions.length > 0
  const unassignedCapped = capSidebarSessions(unassignedSessions, {
    expanded: showAllUnassigned,
    activeKey: activeSessionKey,
    limit: UNASSIGNED_SESSION_PREVIEW,
  })
  const unassignedHasUnread = unassignedSessions.some((s) => s.unread)

  let content: React.ReactNode
  if (preferences.assistantPrimary && drilledDevice) {
    const dev = drilledDevice
    const unpaired = isUnpairedRemote(dev)
    const meshState = isRemoteEnc(dev) ? encryptedMeshStates[dev.id] : undefined
    const devSessions = sessions.filter((s) => s.device_id === dev.id)
    const hasAnyData = (deviceProjectsMap[dev.id]?.length ?? 0) > 0 || devSessions.length > 0
    content = (
      <div
        key={`dev-${dev.id}`}
        className="flex flex-col animate-in fade-in slide-in-from-right-6 duration-200 motion-reduce:animate-none"
      >
        <SidebarGroup className="pb-0">
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  className="text-muted-foreground"
                  onClick={() => setDrill({ id: null, route: routeDeviceId, path: pathname, dir: "out" })}
                >
                  <ArrowLeftIcon />
                  <span>{t("shell.backToAssistantList")}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={pathname === deviceHref(dev.id)}
                  render={<Link href={deviceHref(dev.id)} onClick={closeOnMobile} />}
                  size="lg"
                >
                  <DeviceStatusIcon device={dev} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">{dev.name}</span>
                    <span className="truncate text-xs font-normal text-muted-foreground">
                      {dev.presence === "online" ? t("devices.online") : t("devices.offline")}
                    </span>
                  </span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        {unpaired ? (
          <div className="mx-3 mt-2 space-y-3 rounded-xl bg-sidebar-accent/50 p-3 text-xs text-muted-foreground">
            <LockIcon className="size-4 text-foreground" />
            <p className="leading-relaxed">{t("devices.sidebarUnpairedHint")}</p>
            {dev.presence === "online" && (
              <Button type="button" size="sm" className="w-full" onClick={() => setSidebarPairDevice(dev)}>
                {t("devices.sasStartButton")}
              </Button>
            )}
          </div>
        ) : meshState?.status === "connecting" && !hasAnyData ? (
          <div className="mx-3 mt-2 flex items-center gap-2 rounded-xl px-2 py-4 text-xs text-muted-foreground">
            <LoaderCircleIcon className="size-4 shrink-0 animate-spin" />
            <span>{t("devices.sidebarConnectingMesh")}</span>
          </div>
        ) : meshState?.status === "error" && !hasAnyData ? (
          <div className="mx-3 mt-2 space-y-2.5 rounded-xl bg-destructive/10 p-3 text-xs">
            <div className="flex items-start gap-2 text-destructive">
              <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 break-words">{meshState.error}</span>
            </div>
            <Button type="button" size="xs" variant="outline" onClick={() => void retryEncryptedDevice(dev.id)}>
              {t("devices.sidebarRetryMesh")}
            </Button>
          </div>
        ) : (
          <>
            <SidebarGroup className="py-0">
              <SidebarGroupContent>
                <SidebarMenu>{newConversationRow(dev.id)}</SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
            <SidebarGroup>
              <SidebarGroupLabel>{t("device.projects")}</SidebarGroupLabel>
              {dev.presence === "online" && (
                <SidebarGroupAction
                  title={t("projects.addFolder")}
                  onClick={() => openCreateProject(dev.id)}
                >
                  <FolderPlusIcon />
                </SidebarGroupAction>
              )}
              <SidebarGroupContent>{renderDeviceProjects(dev)}</SidebarGroupContent>
            </SidebarGroup>
          </>
        )}
      </div>
    )
  } else if (preferences.assistantPrimary) {
    content = (
      <div
        key="assistant"
        className={cn(
          "flex flex-col",
          drill.dir === "out" && "animate-in fade-in slide-in-from-left-6 duration-200 motion-reduce:animate-none"
        )}
      >
        <SidebarGroup className="pt-0 pb-0">
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  onClick={async () => {
                    const created = await startNewConversation()
                    go(created ? `/orches/${encodeURIComponent(created.id)}` : "/orches")
                  }}
                >
                  <SquarePenIcon />
                  <span className="min-w-0 flex-1 truncate">{t("assistant.newChat")}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              {activeAccount && driveRow}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupLabel>{t("assistant.title")}</SidebarGroupLabel>
          <SidebarGroupContent>{renderOrchesConversationItems(true)}</SidebarGroupContent>
        </SidebarGroup>
        {devicesSection(true)}
      </div>
    )
  } else if (!preferences.assistantPrimary && orchesDrill.open) {
    content = (
      <div
        key="classic-orches-drill"
        className="flex flex-col animate-in fade-in slide-in-from-right-6 duration-200 motion-reduce:animate-none"
      >
        <SidebarGroup className="pb-0">
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  className="text-muted-foreground"
                  onClick={() => {
                    setOrchesDrill({ open: false, route: onOrchesRoute })
                    if (onOrchesRoute) go("/")
                  }}
                >
                  <ArrowLeftIcon />
                  <span>{t("shell.backToWorkbench")}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton
                  onClick={async () => {
                    const created = await startNewConversation()
                    go(created ? `/orches/${encodeURIComponent(created.id)}` : "/orches")
                  }}
                >
                  <SquarePenIcon />
                  <span className="min-w-0 flex-1 truncate">{t("assistant.newChat")}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupLabel>{t("assistant.title")}</SidebarGroupLabel>
          <SidebarGroupContent>{renderOrchesConversationItems(false)}</SidebarGroupContent>
        </SidebarGroup>
      </div>
    )
  } else if (!preferences.assistantPrimary && activeDrilledDevice) {
    const dev = activeDrilledDevice
    const unpaired = isUnpairedRemote(dev)
    const online = dev.presence === "online"
    const meshState = encryptedMeshStates[dev.id]
    const devSessions = sessions.filter((s) => s.device_id === dev.id)
    const hasAnyData = (deviceProjectsMap[dev.id]?.length ?? 0) > 0 || devSessions.length > 0
    const devSections = buildSidebarSections({
      devices: [dev],
      sessions: devSessions,
      deviceProjectsMap,
      deviceSortModes,
      localPins: pins,
    })
    const devHasPinned = devSections.pinnedProjects.length > 0 || devSections.pinnedSessions.length > 0
    const devUnassignedCapped = capSidebarSessions(devSections.unassignedSessions, {
      expanded: showAllUnassigned,
      activeKey: activeSessionKey,
      limit: UNASSIGNED_SESSION_PREVIEW,
    })
    const devUnassignedUnread = devSections.unassignedSessions.some((s) => s.unread)
    const subtitle = !online
      ? t("devices.e2eeOffline")
      : unpaired
        ? t("devices.e2eeUnpaired")
        : meshState?.status === "connecting"
          ? t("devices.sidebarConnectingMesh")
          : t("devices.e2eeOnline")

    content = (
      <div
        key={`enc-dev-${dev.id}`}
        className="flex flex-col animate-in fade-in slide-in-from-right-6 duration-200 motion-reduce:animate-none"
      >
        <SidebarGroup className="pb-0">
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  className="text-muted-foreground"
                  onClick={() => {
                    setDrill({ id: null, route: null, path: "/", dir: "out" })
                    if (routeDeviceId === dev.id || pathname === "/new") go("/")
                  }}
                >
                  <ArrowLeftIcon />
                  <span>{t("shell.backToWorkbench")}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={pathname === deviceHref(dev.id)}
                  render={<Link href={deviceHref(dev.id)} onClick={closeOnMobile} />}
                  size="lg"
                >
                  <DeviceStatusIcon device={dev} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">{dev.name}</span>
                    <span className="truncate text-xs font-normal text-muted-foreground">{subtitle}</span>
                  </span>
                </SidebarMenuButton>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <SidebarMenuAction
                        showOnHover
                        className="top-1/2! -translate-y-1/2"
                        aria-label={t("conv.more")}
                      />
                    }
                  >
                    <EllipsisIcon />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="right" align="start" className="w-52">
                    <DropdownMenuItem onClick={() => go(deviceHref(dev.id))}>
                      <LaptopIcon />
                      {t("conv.openDevice")}
                    </DropdownMenuItem>
                    {online && !unpaired && (
                      <DropdownMenuItem onClick={() => go(`/new?device=${encodeURIComponent(dev.id)}`)}>
                        <SquarePenIcon />
                        {t("wb.newConversation")}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() =>
                        void navigator.clipboard
                          ?.writeText(dev.id)
                          .then(() => toast.success(t("common.copied")))
                          .catch(() => toast.error(t("common.copyFailed")))
                      }
                    >
                      <CopyIcon />
                      {t("devices.copyId")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        {unpaired ? (
          <div className="mx-3 mt-2 space-y-3 rounded-xl bg-sidebar-accent/50 p-3 text-xs text-muted-foreground">
            <LockIcon className="size-4 text-foreground" />
            <p className="leading-relaxed">{t("devices.sidebarUnpairedHint")}</p>
            {online && (
              <Button type="button" size="sm" className="w-full" onClick={() => setSidebarPairDevice(dev)}>
                {t("devices.sasStartButton")}
              </Button>
            )}
          </div>
        ) : meshState?.status === "connecting" && !hasAnyData ? (
          <div className="mx-3 mt-2 flex items-center gap-2 rounded-xl px-2 py-4 text-xs text-muted-foreground">
            <LoaderCircleIcon className="size-4 shrink-0 animate-spin" />
            <span>{t("devices.sidebarConnectingMesh")}</span>
          </div>
        ) : meshState?.status === "error" && !hasAnyData ? (
          <div className="mx-3 mt-2 space-y-2.5 rounded-xl bg-destructive/10 p-3 text-xs">
            <div className="flex items-start gap-2 text-destructive">
              <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 break-words">{meshState.error}</span>
            </div>
            <Button type="button" size="xs" variant="outline" onClick={() => void retryEncryptedDevice(dev.id)}>
              {t("devices.sidebarRetryMesh")}
            </Button>
          </div>
        ) : (
          <>
            {meshState?.status === "error" && hasAnyData && (
              <div className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <span className="min-w-0 truncate">{meshState.error}</span>
                <Button type="button" size="xs" variant="outline" onClick={() => void retryEncryptedDevice(dev.id)}>
                  {t("devices.sidebarRetryMesh")}
                </Button>
              </div>
            )}

            <SidebarGroup className="py-0">
              <SidebarGroupContent>
                <SidebarMenu>{newConversationRow(dev.id)}</SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>

            {devHasPinned && (
              <SidebarGroup>
                <Collapsible open={pinnedSectionOpen} onOpenChange={(open) => setPrefs({ pinnedSectionOpen: open })}>
                  <SidebarGroupLabel>
                    <SectionTrigger label={t("shell.navPinned")} open={pinnedSectionOpen} />
                  </SidebarGroupLabel>
                  <CollapsibleContent>
                    <SidebarGroupContent>
                      <SidebarMenu>
                        {devSections.pinnedProjects.map((project) =>
                          renderCrossDeviceProjectItem(project, devSections.pinnedProjects, { hideDeviceName: true })
                        )}
                        {devSections.pinnedSessions.map((s) => renderRow(s, false))}
                      </SidebarMenu>
                    </SidebarGroupContent>
                  </CollapsibleContent>
                </Collapsible>
              </SidebarGroup>
            )}

            <SidebarGroup>
              <Collapsible open={projectsSectionOpen} onOpenChange={(open) => setPrefs({ projectsSectionOpen: open })}>
                <SidebarGroupLabel className="flex items-center justify-between pr-1">
                  <SectionTrigger label={t("shell.navProjects")} open={projectsSectionOpen} />
                  {online && (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={t("projects.createTitle")}
                            onClick={() => openCreateProject(dev.id)}
                            className="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                          />
                        }
                      >
                        <PlusIcon className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipContent side="top">{t("projects.createTitle")}</TooltipContent>
                    </Tooltip>
                  )}
                </SidebarGroupLabel>
                <CollapsibleContent>
                  <SidebarGroupContent>
                    <SidebarMenu>
                      {devSections.regularProjects.length === 0 ? (
                        <SidebarMenuItem>
                          <p className="px-3 py-1.5 text-xs text-muted-foreground">
                            {online ? t("projects.empty") : t("sessions.staleCache")}
                          </p>
                        </SidebarMenuItem>
                      ) : (
                        devSections.regularProjects.map((project) =>
                          renderCrossDeviceProjectItem(project, devSections.regularProjects, { hideDeviceName: true })
                        )
                      )}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </CollapsibleContent>
              </Collapsible>
            </SidebarGroup>

            {devSections.unassignedSessions.length > 0 && (
              <SidebarGroup>
                <Collapsible
                  open={unassignedSectionOpen}
                  onOpenChange={(open) => setPrefs({ unassignedSectionOpen: open })}
                >
                  <SidebarGroupLabel className="flex items-center justify-between pr-1">
                    <SectionTrigger label={t("shell.navUnassigned")} open={unassignedSectionOpen} />
                    {devUnassignedUnread && (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              aria-label={t("wb.markAllRead")}
                              onClick={() =>
                                void markAllRead(devSections.unassignedSessions.filter((s) => s.unread))
                              }
                              className="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                            />
                          }
                        >
                          <CheckCheckIcon className="size-3.5" />
                        </TooltipTrigger>
                        <TooltipContent side="top">{t("wb.markAllRead")}</TooltipContent>
                      </Tooltip>
                    )}
                  </SidebarGroupLabel>
                  <CollapsibleContent>
                    <SidebarGroupContent>
                      <SidebarMenu>
                        {devUnassignedCapped.visible.map((s) => renderRow(s, true))}
                        {devUnassignedCapped.hiddenCount > 0 && (
                          <SidebarMenuItem>
                            <button
                              type="button"
                              onClick={() => setShowAllUnassigned(true)}
                              className="w-full rounded-lg px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                            >
                              {t("projects.showMoreSessions", { count: devUnassignedCapped.hiddenCount })}
                            </button>
                          </SidebarMenuItem>
                        )}
                      </SidebarMenu>
                    </SidebarGroupContent>
                  </CollapsibleContent>
                </Collapsible>
              </SidebarGroup>
            )}
          </>
        )}
      </div>
    )
  } else {
    content = (
      <div
        key="classic-home"
        className={cn(
          "flex flex-col",
          drill.dir === "out" && "animate-in fade-in slide-in-from-left-6 duration-200 motion-reduce:animate-none"
        )}
      >
        <SidebarGroup className="pt-0 pb-0">
          <SidebarGroupContent>
            <SidebarMenu>
              {newConversationRow()}
              {orchesRow}
              {activeAccount && driveRow}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        {devicesSection(false)}

        {hasPinnedItems && (
          <SidebarGroup>
            <Collapsible open={pinnedSectionOpen} onOpenChange={(open) => setPrefs({ pinnedSectionOpen: open })}>
              <SidebarGroupLabel>
                <SectionTrigger label={t("shell.navPinned")} open={pinnedSectionOpen} />
              </SidebarGroupLabel>
              <CollapsibleContent>
                <SidebarGroupContent>
                  <SidebarMenu>
                    {pinnedProjects.map((project) => renderCrossDeviceProjectItem(project, pinnedProjects))}
                    {pinnedSessions.map((s) => renderRow(s, false))}
                  </SidebarMenu>
                </SidebarGroupContent>
              </CollapsibleContent>
            </Collapsible>
          </SidebarGroup>
        )}

        <SidebarGroup>
          <Collapsible open={projectsSectionOpen} onOpenChange={(open) => setPrefs({ projectsSectionOpen: open })}>
            <SidebarGroupLabel className="flex items-center justify-between pr-1">
              <div className="flex min-w-0 items-center gap-1">
                <SectionTrigger label={t("shell.navProjects")} open={projectsSectionOpen} />
                <DropdownMenu open={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={t("filters.buttonAria")}
                        className={cn(
                          "flex size-5 items-center justify-center rounded-md transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none",
                          filterActive ? "text-foreground" : "text-muted-foreground"
                        )}
                      />
                    }
                  >
                    <ChevronRightIcon className={cn("size-3.5 transition-transform", filterMenuOpen && "rotate-90")} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" side="right" className="w-56">
                    <DropdownMenuGroup>
                      <DropdownMenuLabel className="text-xs text-muted-foreground">
                        {t("filters.devices")}
                      </DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={sidebarFilter.deviceId}
                        onValueChange={(value) => setSidebarFilter((prev) => ({ ...prev, deviceId: String(value) }))}
                      >
                        <DropdownMenuRadioItem value="all" closeOnClick>
                          <span className="truncate">{t("filters.allDevices")}</span>
                        </DropdownMenuRadioItem>
                        {devices
                          .filter((d) => !excludedDeviceIds.has(d.id))
                          .map((d) => (
                            <DropdownMenuRadioItem key={d.id} value={d.id} closeOnClick>
                              <span className="truncate">{d.name}</span>
                            </DropdownMenuRadioItem>
                          ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                      <DropdownMenuLabel className="text-xs text-muted-foreground">
                        {t("filters.agents")}
                      </DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={sidebarFilter.agent}
                        onValueChange={(value) => setSidebarFilter((prev) => ({ ...prev, agent: String(value) }))}
                      >
                        <DropdownMenuRadioItem value="all" closeOnClick>
                          <span className="truncate">{t("filters.allAgents")}</span>
                        </DropdownMenuRadioItem>
                        {filterAgents.map((agent) => (
                          <DropdownMenuRadioItem key={agent} value={agent} closeOnClick>
                            <span className="truncate">{agentLabel(agent)}</span>
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuGroup>
                    {(unreadSessions.length > 0 || filterActive) && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                          {unreadSessions.length > 0 && (
                            <DropdownMenuItem onClick={() => void markAllRead()}>
                              <CheckCheckIcon />
                              {t("wb.markAllRead")}
                            </DropdownMenuItem>
                          )}
                          {filterActive && (
                            <DropdownMenuItem onClick={() => setSidebarFilter(DEFAULT_SIDEBAR_FILTER)}>
                              {t("filters.clear")}
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuGroup>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t("projects.createTitle")}
                      onClick={() => openCreateProject()}
                      className="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                    />
                  }
                >
                  <PlusIcon className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent side="top">{t("projects.createTitle")}</TooltipContent>
              </Tooltip>
            </SidebarGroupLabel>
            <CollapsibleContent>
              <SidebarGroupContent>
                <SidebarMenu>
                  {regularProjects.length === 0 ? (
                    <SidebarMenuItem>
                      {hiddenByFilter ? (
                        <div className="px-3 py-1.5 text-xs text-muted-foreground">
                          <p>{t("projects.emptyFiltered")}</p>
                          <button
                            type="button"
                            onClick={() => setSidebarFilter(DEFAULT_SIDEBAR_FILTER)}
                            className="mt-1 rounded text-sidebar-foreground/80 underline-offset-2 transition-colors hover:text-sidebar-foreground hover:underline"
                          >
                            {t("filters.clear")}
                          </button>
                        </div>
                      ) : (
                        <p className="px-3 py-1.5 text-xs text-muted-foreground">{t("projects.empty")}</p>
                      )}
                    </SidebarMenuItem>
                  ) : (
                    regularProjects.map((project) => renderCrossDeviceProjectItem(project, regularProjects))
                  )}
                </SidebarMenu>
              </SidebarGroupContent>
            </CollapsibleContent>
          </Collapsible>
        </SidebarGroup>

        {unassignedSessions.length > 0 && (
          <SidebarGroup>
            <Collapsible
              open={unassignedSectionOpen}
              onOpenChange={(open) => setPrefs({ unassignedSectionOpen: open })}
            >
              <SidebarGroupLabel className="flex items-center justify-between pr-1">
                <SectionTrigger label={t("shell.navUnassigned")} open={unassignedSectionOpen} />
                {unassignedHasUnread && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label={t("wb.markAllRead")}
                          onClick={() => void markAllRead(unassignedSessions.filter((s) => s.unread))}
                          className="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                        />
                      }
                    >
                      <CheckCheckIcon className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent side="top">{t("wb.markAllRead")}</TooltipContent>
                  </Tooltip>
                )}
              </SidebarGroupLabel>
              <CollapsibleContent>
                <SidebarGroupContent>
                  <SidebarMenu>
                    {unassignedCapped.visible.map((s) => renderRow(s, true))}
                    {unassignedCapped.hiddenCount > 0 && (
                      <SidebarMenuItem>
                        <button
                          type="button"
                          onClick={() => setShowAllUnassigned(true)}
                          className="w-full rounded-lg px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                        >
                          {t("projects.showMoreSessions", { count: unassignedCapped.hiddenCount })}
                        </button>
                      </SidebarMenuItem>
                    )}
                  </SidebarMenu>
                </SidebarGroupContent>
              </CollapsibleContent>
            </Collapsible>
          </SidebarGroup>
        )}
      </div>
    )
  }

  return (
    <Sidebar collapsible="offcanvas">
      {header}
      <SidebarContent className="overflow-x-hidden">{content}</SidebarContent>

      {/* Bottom Footer Account Switcher (or Offline Desktop Sign-In + Settings shortcut) */}
      {!activeAccount && (
        <SidebarFooter className="p-2">
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              render={<Link href="/sign-in" onClick={closeOnMobile} />}
              nativeButton={false}
              className="h-auto min-w-0 flex-1 justify-start gap-2.5 rounded-full px-2.5 py-2 hover:bg-sidebar-accent"
            >
              <CloudIcon className="size-4 shrink-0 text-muted-foreground" />
              <div className="flex min-w-0 flex-1 flex-col text-left leading-tight">
                <span className="truncate text-sm font-medium text-sidebar-foreground">
                  {t("signIn.title")}
                </span>
                <span className="truncate text-xs text-muted-foreground">{t("desktop.offlineMode")}</span>
              </div>
            </Button>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("shell.navSettings")}
                    onClick={() => {
                      closeOnMobile()
                      openSettings()
                    }}
                  />
                }
              >
                <SettingsIcon className="size-4 text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent side="top">
                {t("shell.navSettings")} · {isMacPlatform() ? "⌘," : "Ctrl+,"}
              </TooltipContent>
            </Tooltip>
          </div>
        </SidebarFooter>
      )}
      {activeAccount && (
        <SidebarFooter className="p-2">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  className="h-auto w-full justify-start gap-2.5 rounded-full px-2.5 py-2 hover:bg-sidebar-accent"
                />
              }
            >
              <UserAvatar user={activeAccount.user} className="size-6 text-xs" />
              <div className="flex min-w-0 flex-1 flex-col text-left leading-tight">
                <span className="truncate text-sm font-medium text-sidebar-foreground">
                  {activeAccount.user.display_name || activeAccount.user.email}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {activeAccount.user.email ?? activeAccount.user.id}
                </span>
              </div>
              <ChevronsUpDownIcon className="size-4 shrink-0 text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="w-64">
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t("shell.accountsLabel")}</DropdownMenuLabel>
                {accounts.map((acct) => (
                  <DropdownMenuItem key={acct.accountId} onClick={() => void switchAccount(acct.accountId)}>
                    <UserAvatar user={acct.user} className="size-7 text-xs" />
                    <div className="flex min-w-0 flex-1 flex-col leading-tight">
                      <span className="truncate text-sm">{acct.user.display_name || acct.user.email}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {acct.user.email ?? acct.serverUrl}
                      </span>
                    </div>
                    {acct.accountId === activeAccount.accountId && <CheckIcon className="size-4 shrink-0" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => {
                  closeOnMobile()
                  openSettings()
                }}
              >
                <SettingsIcon />
                <span className="flex-1">{t("shell.navSettings")}</span>
                <kbd className="font-sans text-xs text-muted-foreground">{isMacPlatform() ? "⌘," : "Ctrl+,"}</kbd>
              </DropdownMenuItem>
              {activeAccount.user.role === "admin" && (
                <DropdownMenuItem onClick={() => go("/admin")}>
                  <ShieldIcon />
                  <span>{t("shell.navAdmin")}</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => router.push("/sign-in?add=1")}>
                <UserPlusIcon />
                <span>{t("shell.addAccount")}</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void signOutAccount()}>
                <LogOutIcon />
                <span>{t("shell.signOut")}</span>
              </DropdownMenuItem>
              {accounts.length > 1 && (
                <DropdownMenuItem variant="destructive" onClick={() => void signOutAllAccounts()}>
                  <LogOutIcon />
                  <span>{t("shell.signOutAll")}</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarFooter>
      )}

      {/* Session rename dialog */}
      <Dialog open={Boolean(renaming)} onOpenChange={(open) => !open && setRenaming(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("conv.renameTitle")}</DialogTitle>
          </DialogHeader>
          <form
            id="sidebar-rename"
            onSubmit={(e) => {
              e.preventDefault()
              void submitRename()
            }}
          >
            <Input
              autoFocus
              value={renaming?.title ?? ""}
              placeholder={t("conv.renamePlaceholder")}
              aria-label={t("conv.renameTitle")}
              onChange={(e) => setRenaming((r) => (r ? { ...r, title: e.target.value } : r))}
            />
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenaming(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" form="sidebar-rename">
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create / Edit Project dialog */}
      <ProjectDialog
        state={projectDialog}
        onClose={() => setProjectDialog(null)}
        devices={devices}
        isLocalDevice={isLocalDevice}
        isUnpairedRemote={isUnpairedRemote}
        tunnelManager={tunnelManager}
        onCreate={async ({ deviceId, cwd, name }) => {
          await ensureDeviceProject(deviceId, cwd, name)
          const key = `${deviceId}:${cwd}`
          setPrefs((p) => ({
            projectsSectionOpen: true,
            expandedProjects: toggleIn(p.expandedProjects ?? [], key, true),
          }))
          toast.success(t("common.saved"))
        }}
        onEdit={async ({ deviceId, projectId, cwd, originalName, name }) => {
          const id = await ensureProjectId(deviceId, { id: projectId, cwd, name: originalName })
          await updateDeviceProject(deviceId, id, { name })
          toast.success(t("common.saved"))
        }}
      />

      {/* Inline 4-stage SAS pairing dialog launched from encrypted device sidebar */}
      <PairDeviceDialog
        open={Boolean(sidebarPairDevice)}
        onOpenChange={(open) => {
          if (!open) setSidebarPairDevice(null)
        }}
        deviceId={sidebarPairDevice?.id}
        deviceNameHint={sidebarPairDevice?.name}
      />

      {!isMobile && sidebarState === "expanded" && (
        <ResizeHandle
          edge="right"
          width={resize.width}
          min={resize.min}
          max={resize.max}
          label={t("shell.resizeSidebar")}
          title={t("shell.resizeHint")}
          onPreview={resize.preview}
          onCommit={resize.commit}
          onReset={resize.reset}
          onResizing={resize.onResizing}
        />
      )}
    </Sidebar>
  )
}
