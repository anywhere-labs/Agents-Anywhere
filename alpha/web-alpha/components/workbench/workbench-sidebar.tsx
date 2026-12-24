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
//
// Decomposed under `components/workbench/sidebar/`:
//   - `shared.tsx`: constants, types, `SessionStatus`, `SectionHeader`
//   - `use-sidebar-reorder.ts`: drag/drop state and ordering/mutation handlers
//   - `sidebar-session-row.tsx`: `SidebarSessionRow` & `SidebarRecentGroups`
//   - `sidebar-project-item.tsx`: collapsible `SidebarProjectItem`
//   - `sidebar-devices-section.tsx`: `SidebarDevicesSection`
//   - `sidebar-detail-panes.tsx`: Admin, Orches, and isolated Device drill-down panes
//   - `sidebar-footer.tsx`: `SidebarAccountFooter`
//   - `sidebar-dialogs.tsx`: modal dialogs kept outside `<Sidebar>`
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
  ArrowLeftIcon,
  CheckCheckIcon,
  CloudIcon,
  EllipsisIcon,
  PanelLeftIcon,
  PlusIcon,
  SearchIcon,
  ShieldIcon,
  SmartphoneIcon,
  SquarePenIcon,
} from "lucide-react"
import { toast } from "sonner"

import { SectionSwitcher, type SectionDestination } from "@/components/console/section-switcher"
import { ScrollRootContext, VirtualChunkList } from "@/components/conversation/virtual"
import { useDesktopUpdateIndicatorVisible } from "@/components/desktop/desktop-update-provider"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"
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
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { type ProjectDialogState } from "@/components/workbench/project-dialog"
import { ResizeHandle } from "@/components/workbench/resize-handle"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useIsMobileWeb } from "@/hooks/use-mobile"
import { ADMIN_HOME } from "@/lib/admin/paths"
import { useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import { isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { isDesktopApp } from "@/lib/platform/desktop"
import { shouldShowMobileConnectNav } from "@/lib/platform/download-url"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isSharedDevice, type DeviceRecord, type SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { resolveDesktopLocalDeviceId } from "@/lib/workbench/desktop-single-device"
import { deviceInfoCache, useDriveQuota, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { buildDeviceCanonicalMap } from "@/lib/workbench/drag-reorder"
import { toggleIn, useLocalPrefs } from "@/lib/workbench/local-prefs"
import {
  DEFAULT_SIDEBAR_FILTER,
  agentLabel,
  buildSidebarSections,
  capSidebarSessions,
  filterVisibleSessions,
  formatProjectDisplayName,
  isRemoteEncryptedDevice,
  sessionKey,
  type SidebarFilter,
  type SortMode,
} from "@/lib/workbench/tree"

import {
  OFFLINE_PREFS_KEY,
  PROJECT_PREVIEW,
  RECENT_SESSION_PREVIEW,
  SectionHeader,
  type DrillTarget,
  type SidebarResize,
} from "./sidebar/shared"
import {
  SidebarAdminDetailPane,
  SidebarDeviceDetailPane,
  SidebarOrchesConversationList,
  SidebarOrchesDetailPane,
  type SidebarOrchesConversationListProps,
} from "./sidebar/sidebar-detail-panes"
import { SidebarDevicesSection } from "./sidebar/sidebar-devices-section"
import { SidebarDialogs } from "./sidebar/sidebar-dialogs"
import { SidebarAccountFooter } from "./sidebar/sidebar-footer"
import { SidebarProjectItem, type SidebarProjectItemSharedProps } from "./sidebar/sidebar-project-item"
import {
  SidebarRecentGroups,
  SidebarSessionRow,
  type SidebarSessionRowHandlers,
} from "./sidebar/sidebar-session-row"
import { useSidebarReorder } from "./sidebar/use-sidebar-reorder"

export type { SidebarResize }

export function WorkbenchSidebar({ resize }: { resize: SidebarResize }) {
  const { t } = useI18n()
  const homePaneRef = useRef<HTMLDivElement>(null)
  const detailPaneRef = useRef<HTMLDivElement>(null)
  const getHomePaneRoot = useCallback(() => homePaneRef.current, [])
  const getDetailPaneRoot = useCallback(() => detailPaneRef.current, [])
  const pathname = usePathname()
  const router = useRouter()
  const { isMobile, setOpenMobile, state: sidebarState, toggleSidebar } = useSidebar()
  const updateIndicatorVisible = useDesktopUpdateIndicatorVisible()
  const {
    openMobileLoginQr,
    openPalette,
    openRegisterDevice,
    openAddLanDevice,
    openSettings,
    openSignIn,
    requestNormalFallbackConfirm,
  } = useWorkbenchUi()
  const {
    accounts,
    activeAccount,
    desktopState,
    devices,
    devicesLoaded,
    meshError,
    retryMesh,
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
    patchLocalSessionMeta,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    reorderDeviceSession,
    sidebarOrder,
    commitSidebarOrder,
    setDeviceSessionHidden,
    revokedRepairDevice,
    clearRevokedRepairDevice,
  } = useWorkbench()

  const desktopMode = isDesktopApp()
  const localDeviceId = desktopMode
    ? resolveDesktopLocalDeviceId({ desktopState, devices, isLocalDevice })
    : null

  const [renaming, setRenaming] = useState<{ session: SessionSummary; title: string } | null>(null)
  const [renamingOrches, setRenamingOrches] = useState<{ id: string; title: string } | null>(null)
  const [deletingOrches, setDeletingOrches] = useState<{ id: string; title: string } | null>(null)
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState>(null)
  const deviceInfoVersion = useSyncExternalStore(
    deviceInfoCache.subscribe,
    deviceInfoCache.version,
    () => 0
  )
  const [sidebarPairDevice, setSidebarPairDevice] = useState<DeviceRecord | null>(null)
  const activePairDevice = sidebarPairDevice ?? revokedRepairDevice
  const lastRevokedToastIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (!revokedRepairDevice) {
      lastRevokedToastIdRef.current = null
      return
    }
    if (lastRevokedToastIdRef.current === revokedRepairDevice.id) return
    lastRevokedToastIdRef.current = revokedRepairDevice.id
    toast.info(t("devices.revokedRepairNotice", { name: revokedRepairDevice.name }))
  }, [revokedRepairDevice, t])
  const [sidebarFilter, setSidebarFilter] = useState<SidebarFilter>(DEFAULT_SIDEBAR_FILTER)
  const [filterMenuOpen, setFilterMenuOpen] = useState(false)
  const [openProjectMenuKey, setOpenProjectMenuKey] = useState<string | null>(null)
  const [expandedSessionProjects, setExpandedSessionProjects] = useState<Record<string, boolean>>({})
  const [showAllRecent, setShowAllRecent] = useState(false)
  const [showAllProjects, setShowAllProjects] = useState(false)

  const {
    conversations,
    activeConversationId,
    selectConversation,
    startNewConversation,
    renameConversation,
    deleteConversation,
    runsById,
    encryptionEnabled,
  } = useAssistant()

  const [prefs, setPrefs] = useLocalPrefs(activeAccount?.accountId ?? OFFLINE_PREFS_KEY)
  const onOrchesRoute = pathname === "/orches" || pathname.startsWith("/orches/") || pathname === "/assistant"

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
  const isShared = (dev: DeviceRecord) => isSharedDevice(dev)
  const isSharedDeviceId = (id: string) => {
    const dev = devices.find((d) => d.id === id)
    return Boolean(dev && isSharedDevice(dev))
  }
  const isIsolatedDrill = (dev: DeviceRecord) => isRemoteEnc(dev) || isShared(dev)

  const orchesEnabled = preferences.orchesEnabled !== false
  const orchesAssistantEnabled = orchesEnabled && Boolean(preferences.orchesAssistantEnabled)
  const assistantPrimary = orchesAssistantEnabled && preferences.assistantPrimary
  const driveQuota = useDriveQuota()
  const driveTransfers = useOptionalDriveTransfers()
  const driveEnabled = Boolean(activeAccount && driveQuota?.enabled)
  const activeDriveTransfers = driveTransfers?.activeCount ?? 0
  const isMobileWeb = useIsMobileWeb()
  const showMobileConnect = shouldShowMobileConnectNav({
    isMobileWeb,
    isMobileEmbed: isNativeMobileBridgeActive(),
  })

  // Unified sidebar page-flip state (2-pane horizontal slide track):
  // - Default mode: clicking Orches, Admin, or a remote encrypted device slides Pane 1 left and brings Pane 2 in from right.
  // - Assistant-first mode: clicking Admin or any device slides into that pane.
  // `retained` keeps Pane 2's content populated while sliding back out to the right on "Back".
  const isAdmin = activeAccount?.user.role === "admin"
  const onAdminRoute = pathname === "/admin" || pathname.startsWith("/admin/")

  const deriveRouteTarget = (path: string, prevTarget: DrillTarget | null): DrillTarget | null => {
    if (path === "/admin" || path.startsWith("/admin/")) return { kind: "admin" }
    const isOrches = path === "/orches" || path.startsWith("/orches/") || path === "/assistant"
    const m = /^\/(?:sessions|devices)\/([^/]+)/.exec(path)
    const devId = m ? decodeURIComponent(m[1]) : null
    if (orchesAssistantEnabled && !assistantPrimary && isOrches) return { kind: "orches" }
    if (assistantPrimary) {
      return devId ? { kind: "device", id: devId } : prevTarget?.kind === "device" ? prevTarget : null
    }
    if (devId) {
      const routeDev = devices.find((d) => d.id === devId)
      return !routeDev || isIsolatedDrill(routeDev) ? { kind: "device", id: devId } : null
    }
    if (path === "/new") return prevTarget?.kind === "device" ? prevTarget : null
    return null
  }

  const [drillState, setDrillState] = useState<{
    target: DrillTarget | null
    retained: DrillTarget | null
    syncedPathname: string
    syncedAssistantEnabled: boolean
  }>(() => {
    const initial: DrillTarget | null = onAdminRoute
      ? { kind: "admin" }
      : orchesAssistantEnabled && !assistantPrimary && onOrchesRoute
        ? { kind: "orches" }
        : routeDeviceId
          ? { kind: "device", id: routeDeviceId }
          : null
    return {
      target: initial,
      retained: initial,
      syncedPathname: pathname,
      syncedAssistantEnabled: orchesAssistantEnabled,
    }
  })

  if (
    drillState.syncedPathname !== pathname ||
    drillState.syncedAssistantEnabled !== orchesAssistantEnabled
  ) {
    const nextTarget = deriveRouteTarget(pathname, drillState.target)
    setDrillState({
      target: nextTarget,
      retained: nextTarget ?? drillState.retained,
      syncedPathname: pathname,
      syncedAssistantEnabled: orchesAssistantEnabled,
    })
  }

  const resolveValidTarget = (target: DrillTarget | null): DrillTarget | null => {
    if (!target) return null
    if (target.kind === "admin") return isAdmin || onAdminRoute ? target : null
    if (target.kind === "orches") return !orchesAssistantEnabled || assistantPrimary ? null : target
    const dev = devices.find((d) => d.id === target.id)
    if (!dev) return null
    return assistantPrimary || isIsolatedDrill(dev) ? target : null
  }

  const activeTarget = resolveValidTarget(drillState.target)
  const retainedTarget = resolveValidTarget(drillState.retained)
  const detailOpen = activeTarget !== null
  const renderedTarget = activeTarget ?? retainedTarget

  const go = (href: string) => {
    router.push(href)
    if (isMobile) setOpenMobile(false)
  }
  const closeOnMobile = () => {
    if (isMobile) setOpenMobile(false)
  }

  const openDeviceDrill = (devId: string, nextHref?: string) => {
    const next: DrillTarget = { kind: "device", id: devId }
    setDrillState({
      target: next,
      retained: next,
      syncedPathname: pathname,
      syncedAssistantEnabled: orchesAssistantEnabled,
    })
    if (nextHref) go(nextHref)
  }

  const openOrchesDrill = () => {
    if (!orchesAssistantEnabled) {
      go("/orches")
      return
    }
    const next: DrillTarget = { kind: "orches" }
    setDrillState({
      target: next,
      retained: next,
      syncedPathname: pathname,
      syncedAssistantEnabled: orchesAssistantEnabled,
    })
    go("/orches")
  }

  const closeDrill = (shouldGoHome: boolean) => {
    setDrillState((prev) => ({
      target: null,
      retained: prev.retained,
      syncedPathname: pathname,
      syncedAssistantEnabled: orchesAssistantEnabled,
    }))
    if (shouldGoHome) go("/")
  }

  const activeDrilledDevice =
    activeTarget?.kind === "device" ? (devices.find((d) => d.id === activeTarget.id) ?? null) : null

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

  const devicesSectionOpen = prefs.devicesSectionOpen ?? true
  const pinnedSectionOpen = prefs.pinnedSectionOpen ?? true
  const projectsSectionOpen = prefs.projectsSectionOpen ?? true
  const recentSectionOpen = prefs.recentSectionOpen ?? prefs.unassignedSectionOpen ?? true

  const isPinned = (s: SessionSummary) => s.pinned || pins.has(sessionKey(s))
  const deviceName = (id: string) => devices.find((d) => d.id === id)?.name ?? id
  const isEncrypted = (id: string) =>
    Boolean(deviceTrusts[id]) || devices.find((d) => d.id === id)?.mode_hint === "encrypted"
  const isUnpairedRemote = (dev: DeviceRecord) =>
    dev.mode_hint === "encrypted" && !dev.is_local && !isLocalDevice(dev.id) && !deviceTrusts[dev.id]

  // Default Page 1 excludes ALL remote encrypted devices (paired or unpaired) and ALL shared devices:
  // their projects and conversations live inside their dedicated flipped secondary sidebar page.
  const excludedDeviceIds = useMemo(() => {
    const out = new Set<string>()
    for (const d of devices) {
      if (
        isSharedDevice(d) ||
        isRemoteEncryptedDevice(d, { isLocalDevice, hasTrust: Boolean(deviceTrusts[d.id]) })
      ) {
        out.add(d.id)
      }
    }
    for (const trustedId of Object.keys(deviceTrusts)) {
      if (!isLocalDevice(trustedId)) out.add(trustedId)
    }
    return out
  }, [deviceTrusts, devices, isLocalDevice])

  // Hydrate DeviceInfo (scratch_root + per-agent scratch_dirs + sort_mode) for online reachable devices on cold boot
  // and for whichever isolated (remote encrypted or shared) device the user has drilled into.
  const activeDrilledDeviceId = activeDrilledDevice?.id ?? null
  const canHydrateDevice = (d: DeviceRecord) => {
    if (!excludedDeviceIds.has(d.id)) return true
    if (activeDrilledDeviceId !== d.id) return false
    if (isRemoteEnc(d)) return Boolean(deviceTrusts[d.id])
    return true
  }
  const hydrateInfoKey = devices
    .filter((d) => d.presence === "online" && canHydrateDevice(d))
    .map((d) => `${d.id}:${d.mode_hint}`)
    .join("|")
  useEffect(() => {
    if (!tunnelManager || !hydrateInfoKey) return
    for (const dev of devices) {
      if (dev.presence !== "online" || !canHydrateDevice(dev)) continue
      void deviceInfoCache.load(tunnelManager, { id: dev.id, mode_hint: dev.mode_hint, presence: dev.presence })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrateInfoKey, tunnelManager])

  const deviceSortModes = useMemo(() => {
    void deviceInfoVersion
    const out: Record<string, SortMode> = {}
    for (const dev of devices) {
      const cached = tunnelManager ? deviceInfoCache.get(tunnelManager, dev.id).settings?.sort_mode : undefined
      out[dev.id] = cached === "manual" ? "manual" : "recent"
    }
    return out
  }, [deviceInfoVersion, devices, tunnelManager])

  const tempContext = useTemporarySessionContext()
  const canonicalDeviceMap = useMemo(() => buildDeviceCanonicalMap(devices), [devices])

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
        tempContext,
        sidebarOrder,
      }),
    [
      deviceProjectsMap,
      deviceSortModes,
      devices,
      excludedDeviceIds,
      pins,
      sessions,
      sidebarFilter,
      sidebarOrder,
      tempContext,
    ]
  )

  const visibleSessions = useMemo(
    () => filterVisibleSessions(sessions, deviceProjectsMap, { tempContext, localPins: pins }),
    [deviceProjectsMap, pins, sessions, tempContext]
  )

  const filterAgents = useMemo(
    () =>
      Array.from(
        new Set(visibleSessions.filter((s) => !excludedDeviceIds.has(s.device_id)).map((s) => s.agent))
      ).toSorted((a, b) => agentLabel(a).localeCompare(agentLabel(b))),
    [excludedDeviceIds, visibleSessions]
  )

  const filterActive = sidebarFilter.deviceId !== "all" || sidebarFilter.agent !== "all"

  const duplicateProjectNames = useMemo(() => {
    const counts = new Map<string, Set<string>>()
    for (const p of [...sidebarSections.pinnedProjects, ...sidebarSections.regularProjects]) {
      const label = formatProjectDisplayName(p.cwd, p.name, t("newConv.homeDirectory"))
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
    () => visibleSessions.filter((s) => s.unread && !excludedDeviceIds.has(s.device_id)),
    [excludedDeviceIds, visibleSessions]
  )

  const setProjectExpanded = (projectKey: string, open: boolean) => {
    setPrefs((p) => ({ expandedProjects: toggleIn(p.expandedProjects ?? [], projectKey, open) }))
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

  const openEditProject = (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
    displayName: string
  ) => {
    setProjectDialog({
      mode: "edit",
      deviceId,
      projectId: project.id,
      cwd: project.cwd,
      originalName: project.name,
      name: displayName,
    })
  }

  const reorder = useSidebarReorder({
    pathname,
    devices,
    excludedDeviceIds,
    canonicalDeviceMap,
    sidebarOrder,
    tunnelManager,
    unreadSessions,
    isPinned,
    isSharedDeviceId,
    go,
    setPrefs,
    patchLocalSessionMeta,
    refreshSessions,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    reorderDeviceSession,
    commitSidebarOrder,
    setDeviceSessionHidden,
    renaming,
    setRenaming,
    t,
  })

  const { pinnedProjects, regularProjects, pinnedSessions, recentSessions, hiddenByFilter } = sidebarSections
  const hasPinnedItems = pinnedProjects.length > 0 || pinnedSessions.length > 0
  const recentCapped = capSidebarSessions(recentSessions, {
    expanded: showAllRecent,
    activeKey: activeSessionKey,
    limit: RECENT_SESSION_PREVIEW,
  })
  const recentHasUnread = recentSessions.some((s) => s.unread)
  // Show the most recently active projects first; keep the open session's project visible beyond the cap.
  const projectsCapped = useMemo(() => {
    if (showAllProjects || regularProjects.length <= PROJECT_PREVIEW) {
      return { visible: regularProjects, hiddenCount: 0 }
    }
    const visible = regularProjects.slice(0, PROJECT_PREVIEW)
    const activeProject = regularProjects.find((g) => g.sessions.some((s) => sessionKey(s) === activeSessionKey))
    if (activeProject && !visible.some((g) => g.key === activeProject.key)) visible.push(activeProject)
    return { visible, hiddenCount: regularProjects.length - visible.length }
  }, [activeSessionKey, regularProjects, showAllProjects])

  const rowHandlers: SidebarSessionRowHandlers = {
    pathname,
    isMobile,
    devices,
    deviceColors: preferences.deviceColors,
    dragState: reorder.dragState,
    setDragState: reorder.setDragState,
    dropTarget: reorder.dropTarget,
    setDropTarget: reorder.setDropTarget,
    isPinned,
    isEncrypted,
    isSharedDeviceId,
    deviceName,
    closeOnMobile,
    go,
    copyText: reorder.copyText,
    togglePin: reorder.togglePin,
    hideSession: reorder.hideSession,
    movePinnedSession: reorder.movePinnedSession,
    moveSession: reorder.moveSession,
    onStartRename: (s) => setRenaming({ session: s, title: s.title }),
  }

  const projectItemShared: SidebarProjectItemSharedProps = {
    isMobile,
    devices,
    deviceColors: preferences.deviceColors,
    excludedDeviceIds,
    canonicalDeviceMap,
    sidebarOrder,
    pinnedProjects,
    duplicateProjectNames,
    expandedProjects,
    openProjectMenuKey,
    setOpenProjectMenuKey,
    expandedSessionProjects,
    setExpandedSessionProjects,
    activeSessionKey,
    dragState: reorder.dragState,
    setDragState: reorder.setDragState,
    dropTarget: reorder.dropTarget,
    setDropTarget: reorder.setDropTarget,
    tunnelManager,
    isLocalDevice,
    isSharedDeviceId,
    setProjectExpanded,
    openEditProject,
    ensureProjectId: reorder.ensureProjectId,
    updateDeviceProject,
    commitSidebarOrder,
    moveProjectInSection: reorder.moveProjectInSection,
    hideProject: reorder.hideProject,
    copyText: reorder.copyText,
    go,
    rowHandlers,
  }

  const orchesListProps: SidebarOrchesConversationListProps = {
    pathname,
    conversations,
    activeConversationId,
    runsById,
    encryptionEnabled,
    selectConversation,
    go,
    copyText: reorder.copyText,
    onStartRenameOrches: setRenamingOrches,
    onStartDeleteOrches: setDeletingOrches,
  }

  const adminDestinations: readonly SectionDestination[] = isAdmin
    ? onAdminRoute
      ? [{ href: "/", title: t("admin.backToWorkbench"), icon: ArrowLeftIcon }]
      : [{ href: ADMIN_HOME, title: t("shell.navAdmin"), icon: ShieldIcon }]
    : []

  const header = (
    <SidebarHeader className="desktop-drag desktop-mac-sidebar-header h-14 justify-center px-2 py-0">
      <SectionSwitcher
        homeHref={onAdminRoute ? ADMIN_HOME : "/"}
        homeLabel={onAdminRoute ? t("admin.nav.overview") : t("shell.backToWorkbench")}
        switchLabel={t("shell.switchConsole")}
        destinations={adminDestinations}
        onHomeClick={() => {
          if (!onAdminRoute) closeDrill(false)
          closeOnMobile()
        }}
      >
        <Tooltip hideOnWindowsDesktop>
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
          <Tooltip hideOnWindowsDesktop>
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
      </SectionSwitcher>
    </SidebarHeader>
  )

  const newConversationRow = (deviceId?: string) => {
    const href = deviceId ? `/new?device=${encodeURIComponent(deviceId)}` : "/"
    const active = deviceId ? pathname === "/new" : pathname === "/" || pathname === "/new"
    return (
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={active}
          render={<Link href={href} scroll={false} onClick={closeOnMobile} />}
          className="border border-sidebar-border font-medium text-sidebar-foreground shadow-xs hover:bg-sidebar-accent"
        >
          <PlusIcon />
          <span className="min-w-0 flex-1 truncate">{t("wb.newConversation")}</span>
          {!deviceId && (
            <kbd className="shrink-0 font-sans text-xs font-normal text-muted-foreground">
              {isMacPlatform() ? "⌘⇧O" : "Ctrl+Shift+O"}
            </kbd>
          )}
        </SidebarMenuButton>
      </SidebarMenuItem>
    )
  }

  const orchesRow = (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={onOrchesRoute} onClick={openOrchesDrill}>
        <OrchesIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navAssistant")}</span>
        {orchesAssistantEnabled ? (
          <kbd className="ml-auto font-sans text-xs text-muted-foreground">
            {isMacPlatform() ? "⌘J" : "Ctrl+J"}
          </kbd>
        ) : (
          <span className="ml-auto font-mono text-xs text-muted-foreground">CLI</span>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  )

  const driveRow = (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={pathname === "/drive"}
        render={<Link href="/drive" scroll={false} onClick={closeOnMobile} />}
      >
        <CloudIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navDrive")}</span>
        {activeDriveTransfers > 0 && (
          <span className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-foreground/10 px-1.5 text-xs font-medium tabular-nums text-foreground">
            {activeDriveTransfers}
          </span>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  )

  const mobileConnectRow = (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={pathname === "/mobile" || pathname === "/mobile/"}
        render={<Link href="/mobile" scroll={false} onClick={closeOnMobile} />}
      >
        <SmartphoneIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navMobileConnect")}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )

  const renderDevicesSection = (assistantMode: boolean) => (
    <SidebarDevicesSection
      assistantMode={assistantMode}
      open={devicesSectionOpen}
      onOpenChange={(open) => setPrefs({ devicesSectionOpen: open })}
      desktopMode={desktopMode}
      activeAccount={activeAccount}
      pathname={pathname}
      isMobile={isMobile}
      devices={devices}
      devicesLoaded={devicesLoaded}
      meshError={meshError}
      retryMesh={retryMesh}
      dragState={reorder.dragState}
      setDragState={reorder.setDragState}
      dropTarget={reorder.dropTarget}
      setDropTarget={reorder.setDropTarget}
      isUnpairedRemote={isUnpairedRemote}
      isIsolatedDrill={isIsolatedDrill}
      openDeviceDrill={openDeviceDrill}
      openRegisterDevice={openRegisterDevice}
      openAddLanDevice={openAddLanDevice}
      moveDevice={reorder.moveDevice}
      copyText={reorder.copyText}
      go={go}
    />
  )

  const homePaneContent = assistantPrimary ? (
    <>
      <SidebarGroup className="pt-0 pb-0">
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={pathname === "/" || pathname === "/orches"}
                onClick={async () => {
                  await startNewConversation()
                  go("/orches")
                }}
                className="border border-sidebar-border font-medium text-sidebar-foreground shadow-xs hover:bg-sidebar-accent"
              >
                <SquarePenIcon />
                <span className="min-w-0 flex-1 truncate">{t("assistant.newChat")}</span>
                <kbd className="shrink-0 font-sans text-xs font-normal text-muted-foreground">
                  {isMacPlatform() ? "⌘⇧O" : "Ctrl+Shift+O"}
                </kbd>
              </SidebarMenuButton>
            </SidebarMenuItem>
            {driveEnabled && driveRow}
            {showMobileConnect && mobileConnectRow}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      {renderDevicesSection(true)}
      <SidebarGroup>
        <SidebarGroupLabel>{t("assistant.title")}</SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarOrchesConversationList {...orchesListProps} />
        </SidebarGroupContent>
      </SidebarGroup>
    </>
  ) : (
    <>
      <SidebarGroup className="pt-0 pb-0">
        <SidebarGroupContent>
          <SidebarMenu>
            {newConversationRow()}
            {orchesEnabled && orchesRow}
            {driveEnabled && driveRow}
            {showMobileConnect && mobileConnectRow}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>

      {renderDevicesSection(false)}

      {hasPinnedItems && (
        <SidebarGroup>
          <Collapsible open={pinnedSectionOpen} onOpenChange={(open) => setPrefs({ pinnedSectionOpen: open })}>
            <SectionHeader label={t("shell.navPinned")} open={pinnedSectionOpen} />
            <CollapsibleContent className="-mx-1 px-1">
              <SidebarGroupContent className="py-1">
                <SidebarMenu>
                  {pinnedProjects.map((project) => (
                    <SidebarProjectItem
                      key={project.key}
                      project={project}
                      sectionList={pinnedProjects}
                      {...projectItemShared}
                    />
                  ))}
                  {pinnedSessions.map((s, idx) => (
                    <SidebarSessionRow
                      key={sessionKey(s)}
                      session={s}
                      orderCtx={{
                        projectKey: "pinned:home",
                        list: pinnedSessions,
                        index: idx,
                        online: devices.find((d) => d.id === s.device_id)?.presence === "online",
                        pinnedSection: true,
                      }}
                      {...rowHandlers}
                    />
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </CollapsibleContent>
          </Collapsible>
        </SidebarGroup>
      )}

      <SidebarGroup>
        <Collapsible open={projectsSectionOpen} onOpenChange={(open) => setPrefs({ projectsSectionOpen: open })}>
          <SectionHeader
            label={t("shell.navProjects")}
            open={projectsSectionOpen}
            leftExtra={
              <DropdownMenu open={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t("filters.buttonAria")}
                      title={t("filters.buttonAria")}
                      data-slot="sidebar-projects-filter"
                      className={cn(
                        "relative flex size-5 items-center justify-center rounded-full transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none",
                        filterActive
                          ? "bg-sidebar-accent text-sidebar-foreground"
                          : "text-muted-foreground"
                      )}
                    />
                  }
                >
                  <EllipsisIcon className="size-3.5" />
                  {filterActive && (
                    <span
                      aria-hidden
                      className="absolute top-0 right-0 size-1.5 rounded-full bg-foreground ring-[1.5px] ring-sidebar"
                    />
                  )}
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
                          <DropdownMenuItem onClick={() => void reorder.markAllRead()}>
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
            }
            actions={
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t("projects.createTitle")}
                      onClick={() => openCreateProject()}
                      className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                    />
                  }
                >
                  <PlusIcon className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent side="top">{t("projects.createTitle")}</TooltipContent>
              </Tooltip>
            }
          />
          <CollapsibleContent className="-mx-1 px-1">
            <SidebarGroupContent className="py-1">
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
                      <div className="space-y-1 px-3 py-1.5 text-xs leading-relaxed text-muted-foreground">
                        <p>{t("projects.empty")}</p>
                        <p>{t("projects.encryptedExcludedHint")}</p>
                      </div>
                    )}
                  </SidebarMenuItem>
                ) : (
                  <>
                    {projectsCapped.visible.length <= 20 ? (
                      projectsCapped.visible.map((project) => (
                        <SidebarProjectItem
                          key={project.key}
                          project={project}
                          sectionList={projectsCapped.visible}
                          {...projectItemShared}
                        />
                      ))
                    ) : (
                      <li role="presentation">
                        <VirtualChunkList
                          items={projectsCapped.visible}
                          scopeKey="sidebar-projects-home"
                          chunkSize={10}
                          threshold={20}
                          itemEstimatePx={40}
                          listElement="ul"
                          className="flex w-full min-w-0 flex-col gap-1"
                          chunkClassName="flex w-full min-w-0 flex-col gap-1"
                          isItemPinned={(project) =>
                            expandedProjects.has(project.key) ||
                            openProjectMenuKey === project.key ||
                            (reorder.dragState?.kind === "project" && reorder.dragState.projectKey === project.key)
                          }
                          renderChunk={(chunk) =>
                            chunk.map((project) => (
                              <SidebarProjectItem
                                key={project.key}
                                project={project}
                                sectionList={projectsCapped.visible}
                                {...projectItemShared}
                              />
                            ))
                          }
                        />
                      </li>
                    )}
                    {projectsCapped.hiddenCount > 0 && (
                      <SidebarMenuItem>
                        <button
                          type="button"
                          onClick={() => setShowAllProjects(true)}
                          className="w-full rounded-full px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                        >
                          {t("projects.showMoreProjects", { count: projectsCapped.hiddenCount })}
                        </button>
                      </SidebarMenuItem>
                    )}
                  </>
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </CollapsibleContent>
        </Collapsible>
      </SidebarGroup>

      {recentSessions.length > 0 && (
        <SidebarGroup>
          <Collapsible
            open={recentSectionOpen}
            onOpenChange={(open) => setPrefs({ recentSectionOpen: open })}
          >
            <SectionHeader
              label={t("shell.navRecent")}
              open={recentSectionOpen}
              actions={
                recentHasUnread ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label={t("wb.markAllRead")}
                          onClick={() => void reorder.markAllRead(recentSessions.filter((s) => s.unread))}
                          className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                        />
                      }
                    >
                      <CheckCheckIcon className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent side="top">{t("wb.markAllRead")}</TooltipContent>
                  </Tooltip>
                ) : null
              }
            />
            <CollapsibleContent className="-mx-1 px-1">
              <SidebarGroupContent className="py-1">
                <SidebarMenu>
                  <SidebarRecentGroups
                    visible={recentCapped.visible}
                    activeSessionKey={activeSessionKey}
                    rowHandlers={rowHandlers}
                  />
                  {recentCapped.hiddenCount > 0 && (
                    <SidebarMenuItem>
                      <button
                        type="button"
                        onClick={() => setShowAllRecent(true)}
                        className="w-full rounded-full px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                      >
                        {t("projects.showMoreSessions", { count: recentCapped.hiddenCount })}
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
  )

  const detailPaneKey =
    renderedTarget === null
      ? "empty"
      : renderedTarget.kind === "admin"
        ? "admin"
        : renderedTarget.kind === "orches"
          ? "orches"
          : `${assistantPrimary ? "dev" : "enc"}:${renderedTarget.id}`

  let detailPaneContent: React.ReactNode = null
  if (renderedTarget?.kind === "admin") {
    detailPaneContent = (
      <SidebarAdminDetailPane
        pathname={pathname}
        onAdminRoute={onAdminRoute}
        closeDrill={closeDrill}
        closeOnMobile={closeOnMobile}
      />
    )
  } else if (renderedTarget?.kind === "orches") {
    detailPaneContent = (
      <SidebarOrchesDetailPane
        pathname={pathname}
        onOrchesRoute={onOrchesRoute}
        closeDrill={closeDrill}
        startNewConversation={startNewConversation}
        go={go}
        orchesListProps={orchesListProps}
      />
    )
  } else if (renderedTarget?.kind === "device") {
    const dev = devices.find((d) => d.id === renderedTarget.id) ?? null
    if (dev) {
      detailPaneContent = (
        <SidebarDeviceDetailPane
          device={dev}
          variant={assistantPrimary ? "assistant" : "classic-encrypted"}
          pathname={pathname}
          routeDeviceId={routeDeviceId}
          activeSessionKey={activeSessionKey}
          sessions={sessions}
          deviceProjectsMap={deviceProjectsMap}
          deviceSortModes={deviceSortModes}
          deviceTrusts={deviceTrusts}
          encryptedMeshStates={encryptedMeshStates}
          excludedDeviceIds={excludedDeviceIds}
          pins={pins}
          tempContext={tempContext}
          sidebarOrder={sidebarOrder}
          tunnelManager={tunnelManager}
          pinnedSectionOpen={pinnedSectionOpen}
          projectsSectionOpen={projectsSectionOpen}
          recentSectionOpen={recentSectionOpen}
          onPinnedSectionOpenChange={(open) => setPrefs({ pinnedSectionOpen: open })}
          onProjectsSectionOpenChange={(open) => setPrefs({ projectsSectionOpen: open })}
          onRecentSectionOpenChange={(open) => setPrefs({ recentSectionOpen: open })}
          showAllProjects={showAllProjects}
          setShowAllProjects={setShowAllProjects}
          showAllRecent={showAllRecent}
          setShowAllRecent={setShowAllRecent}
          expandedProjects={expandedProjects}
          openProjectMenuKey={openProjectMenuKey}
          dragState={reorder.dragState}
          isUnpairedRemote={isUnpairedRemote}
          isRemoteEnc={isRemoteEnc}
          isShared={isShared}
          closeDrill={closeDrill}
          closeOnMobile={closeOnMobile}
          go={go}
          copyText={reorder.copyText}
          openCreateProject={openCreateProject}
          onPairDevice={setSidebarPairDevice}
          retryEncryptedDevice={retryEncryptedDevice}
          requestNormalFallbackConfirm={requestNormalFallbackConfirm}
          markAllRead={reorder.markAllRead}
          newConversationRow={newConversationRow}
          projectItemShared={projectItemShared}
          rowHandlers={rowHandlers}
        />
      )
    }
  }

  return (
    <>
      <Sidebar collapsible="offcanvas">
        {header}
        <SidebarContent className="overflow-hidden p-0!">
          <div
            data-sidebar-track=""
            data-flipped={detailOpen ? "true" : "false"}
            className={cn(
              "flex h-full w-[200%] transform-gpu transition-transform duration-[240ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
              detailOpen ? "-translate-x-1/2" : "translate-x-0"
            )}
          >
            <ScrollRootContext.Provider value={getHomePaneRoot}>
              <div
                ref={homePaneRef}
                data-sidebar-pane="home"
                inert={detailOpen}
                aria-hidden={detailOpen || undefined}
                className="no-scrollbar sidebar-scroll-fade flex h-full w-1/2 shrink-0 flex-col gap-2 overflow-x-hidden overflow-y-auto overscroll-contain"
              >
                {homePaneContent}
              </div>
            </ScrollRootContext.Provider>
            <ScrollRootContext.Provider value={getDetailPaneRoot}>
              <div
                key={detailPaneKey}
                ref={detailPaneRef}
                data-sidebar-pane="detail"
                inert={!detailOpen}
                aria-hidden={!detailOpen || undefined}
                className="no-scrollbar sidebar-scroll-fade flex h-full w-1/2 shrink-0 flex-col gap-2 overflow-x-hidden overflow-y-auto overscroll-contain"
              >
                {detailPaneContent}
              </div>
            </ScrollRootContext.Provider>
          </div>
        </SidebarContent>

        <SidebarAccountFooter
          accounts={accounts}
          activeAccount={activeAccount}
          desktopMode={desktopMode}
          localDeviceId={localDeviceId}
          pathname={pathname}
          showMobileConnect={showMobileConnect}
          updateIndicatorVisible={updateIndicatorVisible}
          closeOnMobile={closeOnMobile}
          go={go}
          openSettings={openSettings}
          openSignIn={openSignIn}
          openMobileLoginQr={openMobileLoginQr}
          switchAccount={switchAccount}
          signOutAccount={signOutAccount}
          signOutAllAccounts={signOutAllAccounts}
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

      <SidebarDialogs
        pathname={pathname}
        devices={devices}
        sessions={sessions}
        deviceProjectsMap={deviceProjectsMap}
        deviceSortModes={deviceSortModes}
        pins={pins}
        excludedDeviceIds={excludedDeviceIds}
        tempContext={tempContext}
        canonicalDeviceMap={canonicalDeviceMap}
        sidebarOrder={sidebarOrder}
        tunnelManager={tunnelManager}
        isLocalDevice={isLocalDevice}
        isUnpairedRemote={isUnpairedRemote}
        renaming={renaming}
        setRenaming={setRenaming}
        submitRename={reorder.submitRename}
        projectDialog={projectDialog}
        setProjectDialog={setProjectDialog}
        renamingOrches={renamingOrches}
        setRenamingOrches={setRenamingOrches}
        deletingOrches={deletingOrches}
        setDeletingOrches={setDeletingOrches}
        activePairDevice={activePairDevice}
        onClosePairDevice={() => {
          setSidebarPairDevice(null)
          clearRevokedRepairDevice()
        }}
        ensureDeviceProject={ensureDeviceProject}
        ensureProjectId={reorder.ensureProjectId}
        updateDeviceProject={updateDeviceProject}
        commitSidebarOrder={commitSidebarOrder}
        setPrefs={setPrefs}
        renameConversation={renameConversation}
        deleteConversation={deleteConversation}
        onNavigateOrchesRoot={() => router.push("/orches")}
      />
    </>
  )
}
