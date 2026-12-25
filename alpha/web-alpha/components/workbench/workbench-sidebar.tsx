"use client"

// The workbench sidebar:
//
// Default mode (aligned with AA v2 `web-next/src/components/app-sidebar.tsx`):
//   Top actions (`sidebar.nav.top`: + New conversation, Orches, Drive, Mobile Connect)
//   → Devices (collapsible section, `sidebar.item` key `"device"`)
//   → Pinned (collapsible section, `sidebar.item` keys `"project"` / `"session"`)
//   → Projects (collapsible section with Device/Agent filter + Create Project button, `sidebar.item` key `"project"`)
//   → Recent (collapsible section, day-bucketed `sidebar.item` key `"session"`)
//
// Secondary drill-down pane (`sidebar.drill.pane`, open-set keyed with declarative `meta.matchRoute`
// and `meta.isAvailable`) slides in cleanly without hardcoded pane switches or render callbacks.
import { usePathname, useRouter } from "next/navigation"
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  ArrowLeftIcon,
  BookOpenIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  CloudIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LogOutIcon,
  PlusIcon,
  QrCodeIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  UserPlusIcon,
  WifiIcon,
} from "lucide-react"
import { toast } from "sonner"

import { SectionSwitcher, type SectionDestination } from "@/components/console/section-switcher"
import { UserAvatar } from "@/components/console/user-avatar"
import { ScrollRootContext, VirtualChunkList } from "@/components/conversation/virtual"
import { useDesktopUpdateIndicatorVisible } from "@/components/desktop/desktop-update-provider"
import { rememberHelpReturnPath } from "@/components/help/help-return"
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
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import { ProjectDialog, type ProjectDialogState } from "@/components/workbench/project-dialog"
import { DESKTOP_DOWNLOAD_URL } from "@/components/workbench/register-device-dialog"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import {
  SidebarCollapseButton,
  SidebarMobileCloser,
  SidebarRenameAndDeleteDialogs,
  SidebarResizeRail,
  type SidebarResize,
} from "@/components/workbench/sidebar-chrome"
import {
  SidebarContextProvider,
  useSidebarStoreBridge,
} from "@/components/workbench/sidebar-context"
import { OrchesConversationList } from "@/components/workbench/sidebar-orches-pane"
import {
  PROJECT_PREVIEW,
  RECENT_SESSION_PREVIEW,
  SectionHeader,
  SidebarRecentGroups,
} from "@/components/workbench/sidebar-shared"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useIsMobile, useIsMobileWeb } from "@/hooks/use-mobile"
import { ADMIN_HOME } from "@/lib/admin/paths"
import { useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import {
  KeyedSlot,
  KeyedSlotList,
  Slot,
  SlotErrorBoundary,
  useKeyedSlotMap,
  useSlotEntries,
  useSlotRegistry,
} from "@/lib/kernel"
import { isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { isDesktopLocalTarget } from "@/lib/platform/local-file-actions"
import { shouldShowMobileConnectNav } from "@/lib/platform/download-url"
import type {
  SidebarDrillRouteContext,
  SidebarDrillTarget,
  SidebarItemSlotProps,
} from "@/lib/plugins/slot-contracts"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isSharedDevice, type DeviceRecord, type SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { resolveDesktopLocalDeviceId } from "@/lib/workbench/desktop-single-device"
import { deviceInfoCache, useDriveQuota, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { reorderVisibleKeys } from "@/lib/workbench/drag-reorder"
import { toggleIn, useLocalPrefs } from "@/lib/workbench/local-prefs"
import {
  DEFAULT_SIDEBAR_FILTER,
  agentLabel,
  buildSidebarSections,
  capSidebarSessions,
  deviceHref,
  filterVisibleSessions,
  formatProjectDisplayName,
  isRemoteEncryptedDevice,
  prependCreatedProjectToOrder,
  sessionHref,
  sessionKey,
  type CrossDeviceProjectGroup,
  type SidebarFilter,
  type SortMode,
} from "@/lib/workbench/tree"

const OFFLINE_PREFS_KEY = "local::offline"

/** Derive the user-facing Web App URL from an account's control-plane URL (e.g. `https://host/api/control` -> `https://host`). */
function webAppUrlForServer(serverUrl: string | undefined): string | null {
  const raw = (serverUrl ?? "").trim()
  if (!raw || !/^https?:\/\//i.test(raw)) return null
  try {
    const parsed = new URL(raw)
    const strippedPath = parsed.pathname.replace(/\/+$/, "").replace(/\/api\/control$/i, "")
    return `${parsed.origin}${strippedPath || ""}`
  } catch {
    return null
  }
}

export type { SidebarResize }

export const WorkbenchSidebar = memo(function WorkbenchSidebar({ resize }: { resize: SidebarResize }) {
  const { t } = useI18n()
  const homePaneRef = useRef<HTMLDivElement>(null)
  const detailPaneRef = useRef<HTMLDivElement>(null)
  const getHomePaneRoot = useCallback(() => homePaneRef.current, [])
  const getDetailPaneRoot = useCallback(() => detailPaneRef.current, [])
  const pathname = usePathname()
  const router = useRouter()
  const isMobile = useIsMobile()
  const setOpenMobileRef = useRef<(open: boolean) => void>(() => undefined)
  const slotRegistry = useSlotRegistry()
  const drillPaneEntries = useSlotEntries("sidebar.drill.pane")
  const { entriesByKey: sidebarItemEntries, maxSeq: sidebarItemMaxSeq } =
    useKeyedSlotMap("sidebar.item")
  const updateIndicatorVisible = useDesktopUpdateIndicatorVisible()
  const {
    openMobileLoginQr,
    openPalette,
    openRegisterDevice,
    openAddLanDevice,
    openSettings,
    openSignIn,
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
    activateEncryptedDevice,
    deviceProjectsMap,
    isLocalDevice,
    sessions,
    preferences,
    updatePreferences,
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
    () => 0,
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
  const [showAllRecent, setShowAllRecent] = useState(false)
  const [showAllProjects, setShowAllProjects] = useState(false)

  const { renameConversation, deleteConversation } = useAssistant()

  const [prefs, setPrefs] = useLocalPrefs(activeAccount?.accountId ?? OFFLINE_PREFS_KEY)
  const onOrchesRoute =
    pathname === "/orches" || pathname.startsWith("/orches/") || pathname === "/assistant"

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

  const isAdmin = activeAccount?.user.role === "admin"
  const onAdminRoute = pathname === "/admin" || pathname.startsWith("/admin/")

  // Declarative drill-down routing: iterate registered `sidebar.drill.pane` slot metadata in order.
  const buildRouteCtx = (
    path: string,
    prevTarget: SidebarDrillTarget | null,
  ): SidebarDrillRouteContext => ({
    pathname: path,
    prevTarget,
    isAdmin,
    onAdminRoute: path === "/admin" || path.startsWith("/admin/"),
    orchesAssistantEnabled,
    assistantPrimary,
    devices,
    isIsolatedDrill,
  })

  const deriveRouteTarget = (
    path: string,
    prevTarget: SidebarDrillTarget | null,
  ): SidebarDrillTarget | null => {
    const routeCtx = buildRouteCtx(path, prevTarget)
    for (const entry of drillPaneEntries) {
      const hit = entry.meta.matchRoute(routeCtx)
      if (hit) return hit
    }
    return null
  }

  const [drillState, setDrillState] = useState<{
    target: SidebarDrillTarget | null
    retained: SidebarDrillTarget | null
    syncedPathname: string
    syncedAssistantEnabled: boolean
  }>(() => {
    const initial = deriveRouteTarget(pathname, null)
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

  const resolveValidTarget = (target: SidebarDrillTarget | null): SidebarDrillTarget | null => {
    if (!target) return null
    const entry = slotRegistry.getKeyed("sidebar.drill.pane", target.kind)
    if (!entry) return null
    return entry.meta.isAvailable(target, buildRouteCtx(pathname, target)) ? target : null
  }

  const activeTarget = resolveValidTarget(drillState.target)
  const retainedTarget = resolveValidTarget(drillState.retained)
  const detailOpen = activeTarget !== null
  const renderedTarget = activeTarget ?? retainedTarget

  const openDeviceDrill = (devId: string, nextHref?: string) => {
    const next: SidebarDrillTarget = { kind: "device", id: devId }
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
    const next: SidebarDrillTarget = { kind: "orches" }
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
    activeTarget?.kind === "device" && activeTarget.id
      ? (devices.find((d) => d.id === activeTarget.id) ?? null)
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
  const expandedProjects = useMemo(
    () => new Set(prefs.expandedProjects ?? []),
    [prefs.expandedProjects],
  )

  const devicesSectionOpen = prefs.devicesSectionOpen ?? true
  const pinnedSectionOpen = prefs.pinnedSectionOpen ?? true
  const projectsSectionOpen = prefs.projectsSectionOpen ?? true
  const recentSectionOpen = prefs.recentSectionOpen ?? prefs.unassignedSectionOpen ?? true

  const isPinned = (s: SessionSummary) => s.pinned || pins.has(sessionKey(s))
  const deviceName = (id: string) => devices.find((d) => d.id === id)?.name ?? id
  const isEncrypted = (id: string) =>
    Boolean(deviceTrusts[id]) || devices.find((d) => d.id === id)?.mode_hint === "encrypted"
  const isUnpairedRemote = (dev: DeviceRecord) =>
    dev.mode_hint === "encrypted" &&
    !dev.is_local &&
    !isLocalDevice(dev.id) &&
    !deviceTrusts[dev.id]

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
      void deviceInfoCache.load(tunnelManager, {
        id: dev.id,
        mode_hint: dev.mode_hint,
        presence: dev.presence,
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrateInfoKey, tunnelManager])

  const deviceSortModes = useMemo(() => {
    void deviceInfoVersion
    const out: Record<string, SortMode> = {}
    for (const dev of devices) {
      const cached = tunnelManager
        ? deviceInfoCache.get(tunnelManager, dev.id).settings?.sort_mode
        : undefined
      out[dev.id] = cached === "manual" ? "manual" : "recent"
    }
    return out
  }, [deviceInfoVersion, devices, tunnelManager])

  const tempContext = useTemporarySessionContext()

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
        projectOrder: prefs.projectOrder,
        pinnedProjectOrder: prefs.pinnedProjectOrder,
      }),
    [
      deviceProjectsMap,
      deviceSortModes,
      devices,
      excludedDeviceIds,
      pins,
      prefs.pinnedProjectOrder,
      prefs.projectOrder,
      sessions,
      sidebarFilter,
      tempContext,
    ],
  )

  const visibleSessions = useMemo(
    () => filterVisibleSessions(sessions, deviceProjectsMap, { tempContext, localPins: pins }),
    [deviceProjectsMap, pins, sessions, tempContext],
  )

  const filterAgents = useMemo(
    () =>
      Array.from(
        new Set(
          visibleSessions.filter((s) => !excludedDeviceIds.has(s.device_id)).map((s) => s.agent),
        ),
      ).toSorted((a, b) => agentLabel(a).localeCompare(agentLabel(b))),
    [excludedDeviceIds, visibleSessions],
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
    [devices, excludedDeviceIds],
  )

  const unreadSessions = useMemo(
    () => visibleSessions.filter((s) => s.unread && !excludedDeviceIds.has(s.device_id)),
    [excludedDeviceIds, visibleSessions],
  )

  const go = (href: string) => {
    router.push(href)
    if (isMobile) setOpenMobileRef.current(false)
  }
  const closeOnMobile = () => {
    if (isMobile) setOpenMobileRef.current(false)
  }

  const setProjectExpanded = (projectKey: string, open: boolean) => {
    setPrefs((p) => ({ expandedProjects: toggleIn(p.expandedProjects ?? [], projectKey, open) }))
  }

  const openCreateProject = (preferredDeviceId?: string) => {
    const preferredValid =
      preferredDeviceId &&
      devices.some(
        (d) => d.id === preferredDeviceId && d.presence === "online" && !isUnpairedRemote(d),
      )
        ? preferredDeviceId
        : null
    const defaultDeviceId =
      preferredValid ??
      (sidebarFilter.deviceId !== "all" &&
      onlinePairedDevices.some((d) => d.id === sidebarFilter.deviceId)
        ? sidebarFilter.deviceId
        : null) ??
      (routeDeviceId && onlinePairedDevices.some((d) => d.id === routeDeviceId)
        ? routeDeviceId
        : null) ??
      onlinePairedDevices[0]?.id ??
      ""
    setProjectDialog({ mode: "create", deviceId: defaultDeviceId })
  }

  const openEditProject = (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
    displayName: string,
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

  const togglePin = (s: SessionSummary) => {
    const nextPinned = !isPinned(s)
    setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(s), nextPinned) }))
    patchLocalSessionMeta(s.device_id, s.id, { pinned: nextPinned })
    const dev = devices.find((d) => d.id === s.device_id)
    if (tunnelManager && dev && dev.presence === "online") {
      void tunnelManager.setSessionPinned(dev, s.id, nextPinned).catch(() => {
        void refreshSessions(s.device_id)
      })
    }
  }

  const markAllRead = async (targets: readonly SessionSummary[] = unreadSessions) => {
    if (!tunnelManager || targets.length === 0) return
    const failedDeviceIds = new Set<string>()
    const calls = targets.map((s) => {
      patchLocalSessionMeta(s.device_id, s.id, { unread: false })
      const dev = devices.find((d) => d.id === s.device_id)
      if (!dev || dev.presence !== "online") return Promise.resolve()
      return tunnelManager.markSessionRead(dev, s.id).catch(() => {
        failedDeviceIds.add(s.device_id)
      })
    })
    await Promise.all(calls)
    for (const failedDevId of failedDeviceIds) {
      void refreshSessions(failedDevId)
    }
  }

  const ensureProjectId = async (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
  ): Promise<string> => {
    if (project.id) return project.id
    const created = await ensureDeviceProject(deviceId, project.cwd, project.name)
    return created.id
  }

  const syncManualSortMode = (deviceId: string) => {
    if (!tunnelManager) return
    const cached = deviceInfoCache.get(tunnelManager, deviceId)
    if (cached.settings && cached.settings.sort_mode !== "manual") {
      deviceInfoCache.patchSettings(tunnelManager, deviceId, {
        ...cached.settings,
        sort_mode: "manual",
      })
    }
    const dev = devices.find((d) => d.id === deviceId)
    if (dev && dev.presence === "online") {
      void deviceInfoCache.load(tunnelManager, dev, true)
    }
  }

  const moveDevice = (fromIndex: number, toIndex: number) => {
    const nextOrder = reorderVisibleKeys(
      preferences.deviceOrder,
      devices.map((d) => d.id),
      fromIndex,
      toIndex,
    )
    if (!nextOrder) return
    void updatePreferences({ deviceOrder: nextOrder })
  }

  const moveProject = async (
    deviceId: string,
    list: readonly { id?: string; cwd: string; name: string; pinned?: boolean }[],
    fromIndex: number,
    toIndex: number,
  ) => {
    if (isSharedDeviceId(deviceId)) return
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    const targetPinned = Boolean(target.pinned)
    if (Boolean(list[toIndex]?.pinned) !== targetPinned) return
    const partition = list.filter((item) => Boolean(item.pinned) === targetPinned)
    const partFrom = partition.indexOf(target)
    const partTo = partition.indexOf(list[toIndex]!)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return
    try {
      const targetId = await ensureProjectId(deviceId, target)
      const without = partition.filter((_, i) => i !== partFrom)
      const insertAt = Math.min(partTo, without.length)
      const prevProj = insertAt > 0 ? without[insertAt - 1]! : null
      const nextProj = insertAt < without.length ? without[insertAt]! : null
      const prevId = prevProj ? await ensureProjectId(deviceId, prevProj) : null
      const nextId = nextProj ? await ensureProjectId(deviceId, nextProj) : null
      await reorderDeviceProject(deviceId, targetId, prevId, nextId)
      if (!targetPinned) syncManualSortMode(deviceId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const moveProjectInSection = async (
    sectionList: readonly CrossDeviceProjectGroup[],
    fromIndex: number,
    toIndex: number,
    opts?: { crossDevice?: boolean },
  ) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= sectionList.length ||
      toIndex >= sectionList.length
    ) {
      return
    }
    const target = sectionList[fromIndex]!
    const targetPinned = Boolean(target.pinned)
    if (Boolean(sectionList[toIndex]?.pinned) !== targetPinned) return
    const partition = sectionList.filter((item) => Boolean(item.pinned) === targetPinned)
    const partFrom = partition.findIndex((item) => item.key === target.key)
    const partTo = partition.findIndex((item) => item.key === sectionList[toIndex]!.key)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return

    const hasMultipleDevices = new Set(partition.map((g) => g.deviceId)).size > 1
    const savedOrder = targetPinned ? prefs.pinnedProjectOrder : prefs.projectOrder
    const shouldPersistCrossDevice =
      (Boolean(opts?.crossDevice) && hasMultipleDevices) || (savedOrder?.length ?? 0) > 0

    if (shouldPersistCrossDevice) {
      const nextOrder = reorderVisibleKeys(
        savedOrder,
        partition.map((g) => g.key),
        partFrom,
        partTo,
      )
      if (nextOrder) {
        setPrefs(targetPinned ? { pinnedProjectOrder: nextOrder } : { projectOrder: nextOrder })
      }
    }

    if (!target.deviceOnline || isSharedDeviceId(target.deviceId)) return
    const nextPartition = [...partition]
    const [moved] = nextPartition.splice(partFrom, 1)
    if (!moved) return
    nextPartition.splice(partTo, 0, moved)

    const prevSameDev = partition.filter((g) => g.deviceId === target.deviceId)
    const nextSameDev = nextPartition.filter((g) => g.deviceId === target.deviceId)
    const prevSameIdx = prevSameDev.findIndex((g) => g.key === target.key)
    const nextSameIdx = nextSameDev.findIndex((g) => g.key === target.key)
    if (prevSameIdx < 0 || nextSameIdx < 0 || prevSameIdx === nextSameIdx) return
    await moveProject(target.deviceId, prevSameDev, prevSameIdx, nextSameIdx)
  }

  const moveSession = async (
    deviceId: string,
    list: SessionSummary[],
    fromIndex: number,
    toIndex: number,
  ) => {
    if (isSharedDeviceId(deviceId)) return
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    const targetPinned = isPinned(target)
    if (isPinned(list[toIndex]!) !== targetPinned) return
    const partition = list.filter((item) => isPinned(item) === targetPinned)
    const partFrom = partition.findIndex((item) => item.id === target.id)
    const partTo = partition.findIndex((item) => item.id === list[toIndex]!.id)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return
    const without = partition.filter((_, i) => i !== partFrom)
    const insertAt = Math.min(partTo, without.length)
    const prevId = insertAt > 0 ? without[insertAt - 1]!.id : null
    const nextId = insertAt < without.length ? without[insertAt]!.id : null
    try {
      await reorderDeviceSession(deviceId, target.id, prevId, nextId)
      if (!targetPinned) syncManualSortMode(deviceId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const copyText = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))
  }

  const hideSession = async (target: SessionSummary) => {
    const wasPinned = isPinned(target)
    try {
      setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(target), false) }))
      await setDeviceSessionHidden(target.device_id, target.id, true, { unpin: wasPinned })
      if (pathname === sessionHref(target.device_id, target.id)) {
        go("/")
      }
      toast.success(t("conv.hiddenToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void setDeviceSessionHidden(target.device_id, target.id, false)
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

  const hideProject = async (project: CrossDeviceProjectGroup) => {
    try {
      const id = await ensureProjectId(project.deviceId, project)
      const wasPinned = Boolean(project.pinned)
      await updateDeviceProject(project.deviceId, id, { pinned: false, archived: true })
      setPrefs((p) => {
        const nextOrder = p.projectOrder?.filter((k) => k !== project.key)
        const nextPinnedOrder = p.pinnedProjectOrder?.filter((k) => k !== project.key)
        const patch: Partial<typeof p> = {}
        if (p.projectOrder && nextOrder && nextOrder.length !== p.projectOrder.length) {
          patch.projectOrder = nextOrder
        }
        if (
          p.pinnedProjectOrder &&
          nextPinnedOrder &&
          nextPinnedOrder.length !== p.pinnedProjectOrder.length
        ) {
          patch.pinnedProjectOrder = nextPinnedOrder
        }
        return patch
      })
      toast.success(t("projects.hiddenToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void updateDeviceProject(project.deviceId, id, {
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

  const submitRename = async () => {
    if (!renaming || !tunnelManager) return
    const next = renaming.title.trim()
    const target = renaming.session
    const dev = devices.find((d) => d.id === target.device_id)
    setRenaming(null)
    if (!next || !dev || next === target.title) return
    patchLocalSessionMeta(target.device_id, target.id, { title: next })
    try {
      await tunnelManager.renameSession(dev, target.id, next)
    } catch (err) {
      patchLocalSessionMeta(target.device_id, target.id, { title: target.title })
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const {
    store: sidebarStore,
    actions: sidebarActions,
    stableCloseDrill,
  } = useSidebarStoreBridge(
    {
      pathname,
      isMobile,
      activeSessionKey,
      routeDeviceId,
      onOrchesRoute,
      orchesEnabled,
      orchesAssistantEnabled,
      assistantPrimary,
      driveEnabled,
      activeDriveTransfers,
      showMobileConnect,
      pins,
      deviceSortModes,
      expandedProjects,
      duplicateProjectNames,
      showAllProjects,
      showAllRecent,
      pinnedSectionOpen,
      projectsSectionOpen,
      recentSectionOpen,
    },
    {
      go,
      closeOnMobile,
      openDeviceDrill,
      openOrchesDrill,
      openCreateProject,
      openEditProject,
      openRenameSession: (session) => setRenaming({ session, title: session.title }),
      openRenameOrches: (conv) => setRenamingOrches(conv),
      openDeleteOrches: (conv) => setDeletingOrches(conv),
      openPairDevice: (dev) => setSidebarPairDevice(dev),
      setPrefs,
      setProjectExpanded,
      setShowAllProjects,
      setShowAllRecent,
      togglePin,
      hideSession,
      hideProject,
      moveSession,
      moveProjectInSection,
      moveDevice,
      ensureProjectId,
      updateDeviceProject,
      isDesktopLocalProject: (deviceId) =>
        isDesktopLocalTarget({ deviceId, tunnelManager, isLocalDevice }),
      markAllRead,
      copyText,
      isPinned,
      isEncrypted,
      isRemoteEnc,
      isShared,
      isSharedDeviceId,
      isIsolatedDrill,
      isUnpairedRemote,
      deviceName,
      getDevices: () => devices,
      closeDrill,
    },
  )
  const stableCloseOnMobile = sidebarActions.closeOnMobile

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
        <SidebarCollapseButton />
      </SectionSwitcher>
    </SidebarHeader>
  )

  const devicesSection = (assistantMode: boolean) => (
    <SidebarGroup>
      <Collapsible
        open={devicesSectionOpen}
        onOpenChange={(open) => setPrefs({ devicesSectionOpen: open })}
      >
        <SectionHeader
          label={t("shell.navDevices")}
          open={devicesSectionOpen}
          actions={
            desktopMode && activeAccount ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t("wb.addDevice")}
                      title={t("wb.addDevice")}
                      className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                    />
                  }
                >
                  <PlusIcon className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                  <DropdownMenuItem onClick={() => openAddLanDevice()}>
                    <WifiIcon className="size-3.5" />
                    {t("lan.sidebarAddLan")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => openRegisterDevice()}>
                    <CloudIcon className="size-3.5" />
                    {t("lan.sidebarAddCloud")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : desktopMode ? (
              <button
                type="button"
                aria-label={t("lan.addDevice")}
                title={t("lan.addDevice")}
                onClick={() => openAddLanDevice()}
                className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
              >
                <PlusIcon className="size-3.5" />
              </button>
            ) : activeAccount ? (
              <button
                type="button"
                aria-label={t("wb.addDevice")}
                title={t("wb.addDevice")}
                onClick={() => openRegisterDevice()}
                className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
              >
                <PlusIcon className="size-3.5" />
              </button>
            ) : null
          }
        />
        <CollapsibleContent className="-mx-1 px-1">
          <SidebarGroupContent className="py-1">
            <SidebarMenu>
              {devices.length === 0 ? (
                <SidebarMenuItem>
                  {!devicesLoaded && meshError ? (
                    <div
                      role="alert"
                      className="space-y-1.5 px-3 py-1.5 text-xs leading-relaxed text-muted-foreground"
                    >
                      <p className="font-medium text-destructive">{t("devices.listLoadFailed")}</p>
                      <p className="break-words">{meshError}</p>
                      <button
                        type="button"
                        onClick={retryMesh}
                        className="font-medium text-sidebar-foreground underline decoration-border-strong underline-offset-2 transition-colors hover:decoration-sidebar-foreground"
                      >
                        {t("wb.retry")}
                      </button>
                    </div>
                  ) : !devicesLoaded ? (
                    <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                      <LoaderCircleIcon className="size-3.5 animate-spin" />
                      <span>{t("common.loading")}</span>
                    </div>
                  ) : (
                    <div className="space-y-1 px-3 py-1.5 text-xs leading-relaxed text-muted-foreground">
                      <p>{t("newConv.noDevices")}</p>
                      <p>
                        {t("newConv.connectPrefix")}
                        <a
                          href={DESKTOP_DOWNLOAD_URL}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sidebar-foreground/85 underline decoration-border-strong underline-offset-2 transition-colors hover:text-sidebar-foreground hover:decoration-sidebar-foreground"
                        >
                          {t("newConv.downloadDesktop")}
                        </a>
                        {t("newConv.connectOr")}
                        <button
                          type="button"
                          onClick={() => openRegisterDevice("cli")}
                          className="text-sidebar-foreground/85 underline decoration-border-strong underline-offset-2 transition-colors hover:text-sidebar-foreground hover:decoration-sidebar-foreground"
                        >
                          {t("newConv.cliLogin")}
                        </button>
                        {t("newConv.connectSuffix")}
                      </p>
                    </div>
                  )}
                </SidebarMenuItem>
              ) : (
                <KeyedSlotList
                  name="sidebar.item"
                  items={devices}
                  getEntryKey={() => "device"}
                  getItemKey={(dev) => dev.id}
                  getProps={(dev, devIndex): SidebarItemSlotProps => ({
                    item: { kind: "device", device: dev, index: devIndex, assistantMode },
                  })}
                />
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        </CollapsibleContent>
      </Collapsible>
    </SidebarGroup>
  )

  const { pinnedProjects, regularProjects, pinnedSessions, recentSessions, hiddenByFilter } =
    sidebarSections
  const hasPinnedItems = pinnedProjects.length > 0 || pinnedSessions.length > 0
  const recentCapped = useMemo(
    () =>
      capSidebarSessions(recentSessions, {
        expanded: showAllRecent,
        activeKey: activeSessionKey,
        limit: RECENT_SESSION_PREVIEW,
      }),
    [activeSessionKey, recentSessions, showAllRecent],
  )
  const recentHasUnread = useMemo(
    () => recentSessions.some((s) => s.unread),
    [recentSessions],
  )
  const projectsCapped = useMemo(() => {
    if (showAllProjects || regularProjects.length <= PROJECT_PREVIEW) {
      return { visible: regularProjects, hiddenCount: 0 }
    }
    const visible = regularProjects.slice(0, PROJECT_PREVIEW)
    const activeProject = regularProjects.find((g) =>
      g.sessions.some((s) => sessionKey(s) === activeSessionKey),
    )
    if (activeProject && !visible.some((g) => g.key === activeProject.key)) {
      visible.push(activeProject)
    }
    return { visible, hiddenCount: regularProjects.length - visible.length }
  }, [activeSessionKey, regularProjects, showAllProjects])

  const getProjectEntryKey = useCallback(() => "project" as const, [])
  const getProjectItemKey = useCallback((project: CrossDeviceProjectGroup) => project.key, [])
  const getSessionEntryKey = useCallback(() => "session" as const, [])
  const getSessionItemKey = useCallback((s: SessionSummary) => sessionKey(s), [])
  const getPinnedProjectProps = useCallback(
    (project: CrossDeviceProjectGroup): SidebarItemSlotProps => ({
      item: { kind: "project", project, sectionList: pinnedProjects },
    }),
    [pinnedProjects],
  )
  const getPinnedSessionProps = useCallback(
    (s: SessionSummary): SidebarItemSlotProps => ({
      item: { kind: "session", session: s, showAge: false },
    }),
    [],
  )
  const getRegularProjectProps = useCallback(
    (project: CrossDeviceProjectGroup): SidebarItemSlotProps => ({
      item: { kind: "project", project, sectionList: regularProjects },
    }),
    [regularProjects],
  )
  const ProjectSlotComponent = sidebarItemEntries.get("project")?.component
  const renderHomeProjectChunk = useCallback(
    (chunk: readonly CrossDeviceProjectGroup[]) => {
      if (!ProjectSlotComponent) return null
      return chunk.map((project) => (
        <ProjectSlotComponent key={project.key} {...getRegularProjectProps(project)} />
      ))
    },
    [ProjectSlotComponent, getRegularProjectProps],
  )
  const isHomeProjectPinnedInVirtual = useCallback(
    (project: CrossDeviceProjectGroup) => {
      const snap = sidebarStore.getSnapshot()
      return (
        snap.expandedProjects.has(project.key) ||
        snap.openProjectMenuKey === project.key ||
        (snap.dragState?.kind === "project" && snap.dragState.projectKey === project.key)
      )
    },
    [sidebarStore],
  )

  const homePaneContent = useMemo(
    () =>
      assistantPrimary ? (
        <>
          <SidebarGroup className="pt-0 pb-0">
            <SidebarGroupContent>
              <SidebarMenu>
                <Slot
                  name="sidebar.nav.top"
                  props={{ pathname, assistantPrimary, closeOnMobile: stableCloseOnMobile }}
                />
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
          {devicesSection(true)}
          <SidebarGroup>
            <SidebarGroupLabel>{t("assistant.title")}</SidebarGroupLabel>
            <SidebarGroupContent>
              <OrchesConversationList />
            </SidebarGroupContent>
          </SidebarGroup>
        </>
      ) : (
        <>
          <SidebarGroup className="pt-0 pb-0">
            <SidebarGroupContent>
              <SidebarMenu>
                <Slot
                  name="sidebar.nav.top"
                  props={{ pathname, assistantPrimary, closeOnMobile: stableCloseOnMobile }}
                />
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>

          {devicesSection(false)}

          {hasPinnedItems && (
            <SidebarGroup>
              <Collapsible
                open={pinnedSectionOpen}
                onOpenChange={(open) => sidebarActions.setPrefs({ pinnedSectionOpen: open })}
              >
                <SectionHeader label={t("shell.navPinned")} open={pinnedSectionOpen} />
                <CollapsibleContent className="-mx-1 px-1">
                  <SidebarGroupContent className="py-1">
                    <SidebarMenu>
                      <KeyedSlotList
                        name="sidebar.item"
                        items={pinnedProjects}
                        getEntryKey={getProjectEntryKey}
                        getItemKey={getProjectItemKey}
                        getProps={getPinnedProjectProps}
                      />
                      <KeyedSlotList
                        name="sidebar.item"
                        items={pinnedSessions}
                        getEntryKey={getSessionEntryKey}
                        getItemKey={getSessionItemKey}
                        getProps={getPinnedSessionProps}
                      />
                    </SidebarMenu>
                  </SidebarGroupContent>
                </CollapsibleContent>
              </Collapsible>
            </SidebarGroup>
          )}

          <SidebarGroup>
            <Collapsible
              open={projectsSectionOpen}
              onOpenChange={(open) => sidebarActions.setPrefs({ projectsSectionOpen: open })}
            >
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
                              : "text-muted-foreground",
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
                          onValueChange={(value) =>
                            setSidebarFilter((prev) => ({ ...prev, deviceId: String(value) }))
                          }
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
                          onValueChange={(value) =>
                            setSidebarFilter((prev) => ({ ...prev, agent: String(value) }))
                          }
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
                              <DropdownMenuItem onClick={() => void sidebarActions.markAllRead()}>
                                <CheckCheckIcon />
                                {t("wb.markAllRead")}
                              </DropdownMenuItem>
                            )}
                            {filterActive && (
                              <DropdownMenuItem
                                onClick={() => setSidebarFilter(DEFAULT_SIDEBAR_FILTER)}
                              >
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
                          onClick={() => sidebarActions.openCreateProject()}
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
                          <KeyedSlotList
                            name="sidebar.item"
                            items={projectsCapped.visible}
                            getEntryKey={getProjectEntryKey}
                            getItemKey={getProjectItemKey}
                            getProps={getRegularProjectProps}
                          />
                        ) : (
                          <li role="presentation">
                            <SlotErrorBoundary
                              slotName="sidebar.item"
                              entryId="home-projects"
                              entrySeq={sidebarItemMaxSeq}
                            >
                              <VirtualChunkList
                                items={projectsCapped.visible}
                                scopeKey="sidebar-projects-home"
                                chunkSize={10}
                                threshold={20}
                                itemEstimatePx={40}
                                listElement="ul"
                                className="flex w-full min-w-0 flex-col gap-1"
                                chunkClassName="flex w-full min-w-0 flex-col gap-1"
                                isItemPinned={isHomeProjectPinnedInVirtual}
                                renderChunk={renderHomeProjectChunk}
                              />
                            </SlotErrorBoundary>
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
                onOpenChange={(open) => sidebarActions.setPrefs({ recentSectionOpen: open })}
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
                              onClick={() =>
                                void sidebarActions.markAllRead(
                                  recentSessions.filter((s) => s.unread),
                                )
                              }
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
      ),
    // Intentionally excludes `detailOpen` / `drillState` so the 240ms drill-down slide transition
    // never re-renders the home pane's 70+ project/session rows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      activeAccount,
      activeSessionKey,
      assistantPrimary,
      desktopMode,
      devices,
      devicesLoaded,
      devicesSectionOpen,
      excludedDeviceIds,
      filterActive,
      filterAgents,
      filterMenuOpen,
      getPinnedProjectProps,
      getPinnedSessionProps,
      getProjectEntryKey,
      getProjectItemKey,
      getRegularProjectProps,
      getSessionEntryKey,
      getSessionItemKey,
      hasPinnedItems,
      hiddenByFilter,
      isHomeProjectPinnedInVirtual,
      meshError,
      pathname,
      pinnedProjects,
      pinnedSectionOpen,
      pinnedSessions,
      projectsCapped,
      projectsSectionOpen,
      recentCapped,
      recentHasUnread,
      recentSectionOpen,
      recentSessions,
      regularProjects,
      renderHomeProjectChunk,
      sidebarActions,
      sidebarFilter,
      sidebarItemMaxSeq,
      stableCloseOnMobile,
      t,
      unreadSessions.length,
    ],
  )

  const detailPaneKey =
    renderedTarget === null
      ? "empty"
      : renderedTarget.id
        ? `${renderedTarget.kind}:${assistantPrimary ? "a" : "c"}:${renderedTarget.id}`
        : renderedTarget.kind

  const detailPaneContent: React.ReactNode = useMemo(
    () =>
      renderedTarget ? (
        <KeyedSlot
          name="sidebar.drill.pane"
          entryKey={renderedTarget.kind}
          props={{
            target: renderedTarget,
            pathname,
            closeDrill: stableCloseDrill,
            closeOnMobile: stableCloseOnMobile,
          }}
        />
      ) : null,
    [pathname, renderedTarget, stableCloseDrill, stableCloseOnMobile],
  )

  return (
    <SidebarContextProvider store={sidebarStore} actions={sidebarActions}>
      <Sidebar collapsible="offcanvas">
        <SidebarMobileCloser setOpenMobileRef={setOpenMobileRef} />
        {header}
        <SidebarContent className="overflow-hidden p-0!">
          <div
            data-sidebar-track=""
            data-flipped={detailOpen ? "true" : "false"}
            className={cn(
              "flex h-full w-[200%] transform-gpu transition-transform duration-[240ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
              detailOpen ? "-translate-x-1/2" : "translate-x-0",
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

        {/* Bottom Footer Account Switcher (or Offline Desktop Menu) */}
        {!activeAccount && (
          <SidebarFooter className="gap-1.5 p-2">
            <Slot name="sidebar.footer.offline.banner" props={{ closeOnMobile, openSignIn }} />
            <div className="flex items-center gap-1">
              <div className="relative min-w-0 flex-1">
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        data-multiline=""
                        className="h-auto w-full justify-start gap-2.5 rounded-[16px] px-3 py-2 hover:bg-sidebar-accent"
                      />
                    }
                  >
                    {desktopMode ? (
                      <SettingsIcon className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <CloudIcon className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <div
                      className={cn(
                        "flex min-w-0 flex-1 flex-col text-left leading-tight",
                        updateIndicatorVisible && "pr-8",
                      )}
                    >
                      <span className="truncate text-sm font-medium text-sidebar-foreground">
                        {desktopMode ? t("sidebar.settingsAndHelp") : t("signIn.title")}
                      </span>
                      {!desktopMode && (
                        <span className="truncate text-xs text-muted-foreground">
                          {t("desktop.offlineMode")}
                        </span>
                      )}
                    </div>
                    {desktopMode ? (
                      <kbd className="font-sans text-xs text-muted-foreground">
                        {isMacPlatform() ? "⌘," : "Ctrl+,"}
                      </kbd>
                    ) : (
                      <ChevronsUpDownIcon className="size-4 shrink-0 text-muted-foreground" />
                    )}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="start" className="w-64">
                    <DropdownMenuItem
                      onClick={() => {
                        closeOnMobile()
                        openSettings()
                      }}
                    >
                      <SettingsIcon />
                      <span className="flex-1">{t("shell.navSettings")}</span>
                      <kbd className="font-sans text-xs text-muted-foreground">
                        {isMacPlatform() ? "⌘," : "Ctrl+,"}
                      </kbd>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-sidebar-help=""
                      onClick={() => {
                        closeOnMobile()
                        rememberHelpReturnPath(pathname || "/")
                        go("/help")
                      }}
                    >
                      <BookOpenIcon />
                      <span>{t("shell.navHelp")}</span>
                    </DropdownMenuItem>
                    {desktopMode && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          data-sidebar-device-settings=""
                          disabled={!localDeviceId}
                          onClick={() => {
                            if (!localDeviceId) return
                            closeOnMobile()
                            go(deviceHref(localDeviceId))
                          }}
                        >
                          <LaptopIcon />
                          <span>{t("shell.openDeviceSettings")}</span>
                        </DropdownMenuItem>
                      </>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      data-sidebar-signin=""
                      onClick={() => {
                        closeOnMobile()
                        openSignIn()
                      }}
                    >
                      <CloudIcon />
                      <span>{t("signIn.title")}</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Slot
                  name="sidebar.footer.indicator"
                  props={{ className: "absolute top-1/2 right-9 z-10 -translate-y-1/2" }}
                />
              </div>
              <Slot
                name="sidebar.footer.offline.actions"
                props={{ localDeviceId, closeOnMobile, navigate: go }}
              />
            </div>
          </SidebarFooter>
        )}
        {activeAccount && (
          <SidebarFooter className="p-2">
            <div className="relative flex items-center">
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      data-multiline=""
                      className="h-auto w-full justify-start gap-2.5 rounded-[16px] px-3 py-2 hover:bg-sidebar-accent"
                    />
                  }
                >
                  <UserAvatar user={activeAccount.user} className="size-6 text-xs" />
                  <div
                    className={cn(
                      "flex min-w-0 flex-1 flex-col text-left leading-tight",
                      updateIndicatorVisible && "pr-8",
                    )}
                  >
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
                      <DropdownMenuItem
                        key={acct.accountId}
                        className="rounded-xl"
                        onClick={() => void switchAccount(acct.accountId)}
                      >
                        <UserAvatar user={acct.user} className="size-7 text-xs" />
                        <div className="flex min-w-0 flex-1 flex-col leading-tight">
                          <span className="truncate text-sm">
                            {acct.user.display_name || acct.user.email}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {acct.user.email ?? acct.serverUrl}
                          </span>
                        </div>
                        {acct.accountId === activeAccount.accountId && (
                          <CheckIcon className="size-4 shrink-0" />
                        )}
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
                    <kbd className="font-sans text-xs text-muted-foreground">
                      {isMacPlatform() ? "⌘," : "Ctrl+,"}
                    </kbd>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-sidebar-help=""
                    onClick={() => {
                      closeOnMobile()
                      rememberHelpReturnPath(pathname || "/")
                      go("/help")
                    }}
                  >
                    <BookOpenIcon />
                    <span>{t("shell.navHelp")}</span>
                  </DropdownMenuItem>
                  {!showMobileConnect && (
                    <DropdownMenuItem
                      onClick={() => {
                        closeOnMobile()
                        openMobileLoginQr()
                      }}
                    >
                      <QrCodeIcon />
                      <span>{t("settings.mobileLoginTitle")}</span>
                    </DropdownMenuItem>
                  )}
                  {(() => {
                    const desktopBridge = getDesktopBridge()
                    const webUrl = webAppUrlForServer(activeAccount.serverUrl)
                    if (!desktopBridge || !webUrl) return null
                    return (
                      <DropdownMenuItem
                        onClick={() => {
                          closeOnMobile()
                          void desktopBridge.openExternal(webUrl)
                        }}
                      >
                        <ExternalLinkIcon />
                        <span>{t("shell.openWebApp")}</span>
                      </DropdownMenuItem>
                    )
                  })()}
                  {desktopMode && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        data-sidebar-device-settings=""
                        disabled={!localDeviceId}
                        onClick={() => {
                          if (!localDeviceId) return
                          closeOnMobile()
                          go(deviceHref(localDeviceId))
                        }}
                      >
                        <LaptopIcon />
                        <span>{t("shell.openDeviceSettings")}</span>
                      </DropdownMenuItem>
                    </>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => {
                      closeOnMobile()
                      openSignIn({ addAccount: true })
                    }}
                  >
                    <UserPlusIcon />
                    <span>{t("shell.addAccount")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => {
                      closeOnMobile()
                      void (async () => {
                        const wasDesktop = Boolean(getDesktopBridge())
                        try {
                          await signOutAccount()
                          if (wasDesktop) {
                            toast.success(t("desktop.signedOutOffline"))
                          }
                        } catch (err) {
                          toast.error(err instanceof Error ? err.message : String(err))
                        }
                      })()
                    }}
                  >
                    <LogOutIcon />
                    <span>{t("shell.signOut")}</span>
                  </DropdownMenuItem>
                  {accounts.length > 1 && (
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => {
                        closeOnMobile()
                        void (async () => {
                          try {
                            await signOutAllAccounts()
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : String(err))
                          }
                        })()
                      }}
                    >
                      <LogOutIcon />
                      <span>{t("shell.signOutAll")}</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              <Slot
                name="sidebar.footer.indicator"
                props={{ className: "absolute top-1/2 right-9 z-10 -translate-y-1/2" }}
              />
            </div>
          </SidebarFooter>
        )}

        <SidebarResizeRail resize={resize} />
      </Sidebar>

      {/* Modals live outside <Sidebar> so on mobile they never nest inside Base UI's <Drawer modal>
          portal (avoiding nested-dialog inert/scroll-lock leaks or premature unmount when the drawer closes). */}
      <SidebarRenameAndDeleteDialogs
        renaming={renaming}
        onChangeRenaming={setRenaming}
        onSubmitRename={() => void submitRename()}
        renamingOrches={renamingOrches}
        onChangeRenamingOrches={setRenamingOrches}
        onSubmitRenameOrches={(target) => renameConversation(target.id, target.title)}
        deletingOrches={deletingOrches}
        onCloseDeletingOrches={() => setDeletingOrches(null)}
        onConfirmDeleteOrches={async (targetId) => {
          await deleteConversation(targetId)
          if (pathname === `/orches/${encodeURIComponent(targetId)}`) {
            router.push("/orches")
          }
        }}
      />

      <ProjectDialog
        state={projectDialog}
        onClose={() => setProjectDialog(null)}
        devices={devices}
        isLocalDevice={isLocalDevice}
        isUnpairedRemote={isUnpairedRemote}
        tunnelManager={tunnelManager}
        onCreate={async ({ deviceId, cwd, name }) => {
          const created = await ensureDeviceProject(deviceId, cwd, name)
          const key = `${deviceId}:${created.cwd}`
          const unfilteredRegularKeys = buildSidebarSections({
            devices,
            sessions,
            deviceProjectsMap,
            deviceSortModes,
            localPins: pins,
            filter: DEFAULT_SIDEBAR_FILTER,
            excludedDeviceIds,
            tempContext,
            projectOrder: prefs.projectOrder,
            pinnedProjectOrder: prefs.pinnedProjectOrder,
          }).regularProjects.map((g) => g.key)
          setPrefs((p) => {
            const nextProjectOrder = prependCreatedProjectToOrder(
              p.projectOrder,
              unfilteredRegularKeys,
              key,
            )
            return {
              projectsSectionOpen: true,
              expandedProjects: toggleIn(p.expandedProjects ?? [], key, true),
              ...(nextProjectOrder ? { projectOrder: nextProjectOrder } : {}),
            }
          })
          toast.success(t("common.saved"))
        }}
        onEdit={async ({ deviceId, projectId, cwd, originalName, name }) => {
          const id = await ensureProjectId(deviceId, { id: projectId, cwd, name: originalName })
          await updateDeviceProject(deviceId, id, { name })
          toast.success(t("common.saved"))
        }}
      />

      <PairDeviceDialog
        open={Boolean(activePairDevice)}
        onOpenChange={(open) => {
          if (!open) {
            setSidebarPairDevice(null)
            clearRevokedRepairDevice()
          }
        }}
        deviceId={activePairDevice?.id}
        deviceNameHint={activePairDevice?.name}
      />
    </SidebarContextProvider>
  )
})
