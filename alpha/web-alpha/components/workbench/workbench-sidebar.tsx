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
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BarChart3Icon,
  BookOpenIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  CloudIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FolderIcon,
  FolderOpenIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  LogOutIcon,
  MegaphoneIcon,
  PanelLeftIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  QrCodeIcon,
  RadioIcon,
  ScrollTextIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  SmartphoneIcon,
  SquarePenIcon,
  Trash2Icon,
  UserPlusIcon,
  UsersIcon,
  WifiIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { isActivePath } from "@/components/console/nav"
import { SectionSwitcher, type SectionDestination } from "@/components/console/section-switcher"
import { UserAvatar } from "@/components/console/user-avatar"
import { rememberHelpReturnPath } from "@/components/help/help-return"
import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import {
  ADMIN_ANNOUNCEMENTS,
  ADMIN_AUDIT,
  ADMIN_DEVICES,
  ADMIN_DRIVE,
  ADMIN_HOME,
  ADMIN_PREVIEWS,
  ADMIN_SETTINGS,
  ADMIN_USERS,
} from "@/lib/admin/paths"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { DropInsertionLine } from "@/components/ui/drop-insertion-line"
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
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  DesktopUpdateFooterIndicator,
  useDesktopUpdateIndicatorVisible,
} from "@/components/desktop/desktop-update-provider"
import { ScrollRootContext, VirtualChunkList } from "@/components/conversation/virtual"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { DeviceProblemIcon, DeviceStatusIcon, resolveDeviceColor } from "@/components/workbench/device-status"
import { LocalPathDropdownActions } from "@/components/workbench/local-file-actions"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import { ProjectDialog, type ProjectDialogState } from "@/components/workbench/project-dialog"
import { DESKTOP_DOWNLOAD_URL } from "@/components/workbench/register-device-dialog"
import { ResizeHandle } from "@/components/workbench/resize-handle"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useIsMobileWeb } from "@/hooks/use-mobile"
import { isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { openContextMenu } from "@/lib/platform/context-menu"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { shouldShowMobileConnectNav } from "@/lib/platform/download-url"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { useOptionalDriveTransfers } from "@/lib/drive/transfers-context"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isSharedDevice, type DeviceRecord, type SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { resolveDesktopLocalDeviceId } from "@/lib/workbench/desktop-single-device"
import { deviceInfoCache, useDriveQuota, useTemporarySessionContext } from "@/lib/workbench/device-info"
import {
  buildDeviceCanonicalMap,
  bumpToTopWithOrderState,
  canonicalOrderDeviceId,
  canonicalProjectOrderKey,
  canonicalSessionOrderKey,
  computeDropEdge,
  computeNextOrderWatermark,
  isLeavingDragContainer,
  moveWithOrderState,
  resolveDropTargetIndex,
  type DropTarget,
} from "@/lib/workbench/drag-reorder"
import { toggleIn, useLocalPrefs } from "@/lib/workbench/local-prefs"
import { shortAgo } from "@/lib/workbench/time"
import {
  DEFAULT_SIDEBAR_FILTER,
  agentLabel,
  buildSidebarSections,
  capSidebarSessions,
  deviceHref,
  filterVisibleSessions,
  formatProjectDisplayName,
  isRemoteEncryptedDevice,
  partitionSidebarSessions,
  sessionHref,
  sessionKey,
  tildePath,
  type CrossDeviceProjectGroup,
  type SidebarFilter,
  type SortMode,
} from "@/lib/workbench/tree"

const PROJECT_SESSION_PREVIEW = 8
const RECENT_SESSION_PREVIEW = 8
const PROJECT_PREVIEW = 10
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

/** Which calendar-day heading a recent conversation falls under, like a chat history list. */
function recentDayBucket(iso: string | undefined, now: Date): "today" | "yesterday" | "week" | "older" {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return "older"
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const day = 86_400_000
  if (t >= startOfToday) return "today"
  if (t >= startOfToday - day) return "yesterday"
  if (t >= startOfToday - 7 * day) return "week"
  return "older"
}

function SessionStatus({ state, unread }: { state: SessionSummary["state"]; unread: boolean }) {
  if (state === "running") return <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" />
  if (state === "waiting") return <span className="size-2 rounded-full bg-warning" />
  if (state === "error") return <CircleAlertIcon className="size-3.5 text-destructive" />
  if (unread) return <span className="size-2 rounded-full bg-foreground" />
  return null
}

function SectionHeader({
  label,
  open,
  leftExtra,
  actions,
}: {
  label: string
  open: boolean
  leftExtra?: React.ReactNode
  actions?: React.ReactNode
}) {
  return (
    <SidebarGroupLabel className="flex items-center justify-between gap-1 pr-1">
      <div className="flex min-w-0 items-center gap-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 items-center rounded-md text-left outline-none transition-colors hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
            />
          }
        >
          <span className="truncate">{label}</span>
        </CollapsibleTrigger>
        {leftExtra}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {actions}
        <CollapsibleTrigger
          render={
            <button
              type="button"
              aria-label={label}
              data-slot="section-collapse-toggle"
              className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
            />
          }
        >
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              open && "rotate-90"
            )}
          />
        </CollapsibleTrigger>
      </div>
    </SidebarGroupLabel>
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
  const [dragState, setDragState] = useState<
    | { kind: "device"; deviceId: string }
    | { kind: "project"; deviceId: string; projectKey: string; projectId?: string; cwd: string; name: string }
    | { kind: "session"; deviceId: string; projectKey: string; sessionId: string; sessionKey: string }
    | null
  >(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)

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
  type DrillTarget = { kind: "device"; id: string } | { kind: "orches" } | { kind: "admin" }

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
    setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(s), nextPinned) }))
    patchLocalSessionMeta(s.device_id, s.id, { pinned: nextPinned })
    const dev = devices.find((d) => d.id === s.device_id)
    if (tunnelManager && dev && dev.presence === "online") {
      void tunnelManager
        .setSessionPinned(dev, s.id, nextPinned)
        .catch(() => {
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
    insertAt?: "start" | "chronological" | "end"
  ): Promise<string> => {
    if (project.id) return project.id
    const created = await ensureDeviceProject(deviceId, project.cwd, project.name, insertAt)
    return created.id
  }

  const syncManualSortMode = (deviceId: string) => {
    if (!tunnelManager) return
    const cached = deviceInfoCache.get(tunnelManager, deviceId)
    if (cached.settings && cached.settings.sort_mode !== "manual") {
      deviceInfoCache.patchSettings(tunnelManager, deviceId, { ...cached.settings, sort_mode: "manual" })
    }
    const dev = devices.find((d) => d.id === deviceId)
    if (dev && dev.presence === "online") {
      void deviceInfoCache.load(tunnelManager, dev, true)
    }
  }

  const moveDevice = (fromIndex: number, toIndex: number) => {
    const visibleDeviceIds = devices.map((d) => canonicalOrderDeviceId(d))
    const nextPart = moveWithOrderState(
      sidebarOrder.devices,
      visibleDeviceIds,
      fromIndex,
      toIndex,
      computeNextOrderWatermark([])
    )
    if (!nextPart) return
    commitSidebarOrder({ devices: nextPart })
  }

  const moveProject = async (
    deviceId: string,
    list: readonly { id?: string; cwd: string; name: string; pinned?: boolean }[],
    fromIndex: number,
    toIndex: number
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
      const targetId = await ensureProjectId(deviceId, target, "chronological")
      const without = partition.filter((_, i) => i !== partFrom)
      const insertAt = Math.min(partTo, without.length)
      const prevProj = insertAt > 0 ? without[insertAt - 1]! : null
      const nextProj = insertAt < without.length ? without[insertAt]! : null
      const prevId = prevProj ? await ensureProjectId(deviceId, prevProj, "chronological") : null
      const nextId = nextProj ? await ensureProjectId(deviceId, nextProj, "chronological") : null
      const nextPartition = [...without.slice(0, insertAt), target, ...without.slice(insertAt)]
      const orderedIds: string[] = []
      for (const item of nextPartition) {
        if (item === target) orderedIds.push(targetId)
        else if (item === prevProj && prevId) orderedIds.push(prevId)
        else if (item === nextProj && nextId) orderedIds.push(nextId)
        else if (item.id) orderedIds.push(item.id)
      }
      await reorderDeviceProject(deviceId, targetId, prevId, nextId, orderedIds)
      if (!targetPinned) syncManualSortMode(deviceId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const moveProjectInSection = async (
    sectionList: readonly CrossDeviceProjectGroup[],
    fromIndex: number,
    toIndex: number,
    opts?: { isolatedDeviceId?: string }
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

    const isIsolatedDrillView = Boolean(
      opts?.isolatedDeviceId &&
        (isSharedDeviceId(opts.isolatedDeviceId) || excludedDeviceIds.has(opts.isolatedDeviceId))
    )

    // Always commit the unified `sidebarOrder` partition FIRST on Page 1 (regardless of how many
    // devices are currently online or filtered) so UI updates optimistically at 0ms and `set_sidebar_order`
    // lands on the device queue strictly before `reorder_project`.
    if (!isIsolatedDrillView) {
      const visibleKeys = partition.map((g) =>
        canonicalProjectOrderKey(g.deviceId, g.cwd, canonicalDeviceMap)
      )
      const watermark = computeNextOrderWatermark(partition.map((g) => g.updated_at))
      const currentPart = targetPinned ? sidebarOrder.pinned_projects : sidebarOrder.projects
      const nextPart = moveWithOrderState(currentPart, visibleKeys, partFrom, partTo, watermark)
      if (nextPart) {
        commitSidebarOrder(targetPinned ? { pinned_projects: nextPart } : { projects: nextPart })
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

  const movePinnedSession = async (
    list: readonly SessionSummary[],
    fromIndex: number,
    toIndex: number,
    opts?: { isolatedDeviceId?: string }
  ) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= list.length || toIndex >= list.length) {
      return
    }
    const target = list[fromIndex]!
    const isIsolatedDrillView = Boolean(
      opts?.isolatedDeviceId &&
        (isSharedDeviceId(opts.isolatedDeviceId) || excludedDeviceIds.has(opts.isolatedDeviceId))
    )
    if (!isIsolatedDrillView) {
      const visibleKeys = list.map((s) =>
        canonicalSessionOrderKey(s.device_id, s.id, canonicalDeviceMap)
      )
      const watermark = computeNextOrderWatermark(list.map((s) => s.updated_at))
      const nextPart = moveWithOrderState(
        sidebarOrder.pinned_sessions,
        visibleKeys,
        fromIndex,
        toIndex,
        watermark
      )
      if (nextPart) {
        commitSidebarOrder({ pinned_sessions: nextPart })
      }
    }

    const devOnline = devices.find((d) => d.id === target.device_id)?.presence === "online"
    if (!devOnline || isSharedDeviceId(target.device_id) || !target.pinned) return

    const nextList = [...list]
    const [moved] = nextList.splice(fromIndex, 1)
    if (!moved) return
    nextList.splice(toIndex, 0, moved)

    const prevSameDev = list.filter((s) => s.device_id === target.device_id && s.pinned)
    const nextSameDev = nextList.filter((s) => s.device_id === target.device_id && s.pinned)
    const prevSameIdx = prevSameDev.findIndex((s) => s.id === target.id)
    const nextSameIdx = nextSameDev.findIndex((s) => s.id === target.id)
    if (prevSameIdx < 0 || nextSameIdx < 0 || prevSameIdx === nextSameIdx) return
    const prevId = nextSameIdx > 0 ? nextSameDev[nextSameIdx - 1]!.id : null
    const nextId = nextSameIdx < nextSameDev.length - 1 ? nextSameDev[nextSameIdx + 1]!.id : null
    try {
      await reorderDeviceSession(
        target.device_id,
        target.id,
        prevId,
        nextId,
        nextSameDev.map((s) => s.id)
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const moveSession = async (deviceId: string, list: SessionSummary[], fromIndex: number, toIndex: number) => {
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
    const nextPartition = [...without.slice(0, insertAt), target, ...without.slice(insertAt)]
    try {
      await reorderDeviceSession(
        deviceId,
        target.id,
        prevId,
        nextId,
        nextPartition.map((item) => item.id)
      )
      if (!targetPinned) syncManualSortMode(deviceId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const hasIndicator = (s: SessionSummary) =>
    s.state === "running" || s.state === "waiting" || s.state === "error" || s.unread

  const copyText = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))
  }

  type SessionOrderCtx = {
    projectKey: string
    list: SessionSummary[]
    index: number
    online: boolean
    pinnedSection?: boolean
    isolatedDeviceId?: string
  }

  const openSessionContextMenu = (
    e: React.MouseEvent,
    s: SessionSummary,
    orderCtx?: SessionOrderCtx
  ) => {
    const devOnline = devices.find((d) => d.id === s.device_id)?.presence === "online"
    const canReorderRow = Boolean(
      orderCtx &&
        orderCtx.list.length > 1 &&
        (orderCtx.pinnedSection
          ? !orderCtx.isolatedDeviceId || (!isSharedDeviceId(s.device_id) && orderCtx.online)
          : orderCtx.online && !isSharedDeviceId(s.device_id))
    )
    const runRowMove = (fromIdx: number, toIdx: number) => {
      if (!orderCtx) return
      if (orderCtx.pinnedSection) {
        void movePinnedSession(orderCtx.list, fromIdx, toIdx, {
          isolatedDeviceId: orderCtx.isolatedDeviceId,
        })
      } else {
        void moveSession(s.device_id, orderCtx.list, fromIdx, toIdx)
      }
    }
    openContextMenu(e, [
      {
        id: "pin",
        label: isPinned(s) ? t("wb.unpin") : t("wb.pin"),
        icon: isPinned(s) ? "pin-off" : "pin",
        onSelect: () => togglePin(s),
      },
      ...(canReorderRow && orderCtx
        ? [
            {
              id: "move-up",
              label: t("projects.moveUp"),
              icon: "arrow-up" as const,
              disabled: orderCtx.index === 0,
              onSelect: () => runRowMove(orderCtx.index, orderCtx.index - 1),
            },
            {
              id: "move-down",
              label: t("projects.moveDown"),
              icon: "arrow-down" as const,
              disabled: orderCtx.index === orderCtx.list.length - 1,
              onSelect: () => runRowMove(orderCtx.index, orderCtx.index + 1),
            },
          ]
        : []),
      {
        id: "rename",
        label: t("conv.rename"),
        icon: "pencil",
        disabled: !devOnline,
        onSelect: () => setRenaming({ session: s, title: s.title }),
      },
      {
        id: "copy-id",
        label: t("conv.copyId"),
        icon: "copy",
        onSelect: () => copyText(s.id),
      },
      {
        id: "open-device",
        label: t("conv.openDevice"),
        icon: "laptop",
        onSelect: () => go(deviceHref(s.device_id)),
      },
      { type: "separator" },
      {
        id: "hide",
        label: t("conv.hide"),
        icon: "eye-off",
        disabled: !devOnline,
        onSelect: () => void hideSession(s),
      },
    ])
  }

  const rowMenu = (
    s: SessionSummary,
    orderCtx?: SessionOrderCtx
  ) => {
    const canReorderRow = Boolean(
      orderCtx &&
        orderCtx.list.length > 1 &&
        (orderCtx.pinnedSection
          ? !orderCtx.isolatedDeviceId || (!isSharedDeviceId(s.device_id) && orderCtx.online)
          : orderCtx.online && !isSharedDeviceId(s.device_id))
    )
    const runRowMove = (fromIdx: number, toIdx: number) => {
      if (!orderCtx) return
      if (orderCtx.pinnedSection) {
        void movePinnedSession(orderCtx.list, fromIdx, toIdx, {
          isolatedDeviceId: orderCtx.isolatedDeviceId,
        })
      } else {
        void moveSession(s.device_id, orderCtx.list, fromIdx, toIdx)
      }
    }
    return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <SidebarMenuAction
            showOnHover
            className="top-1/2! right-1.5! -translate-y-1/2"
            aria-label={t("conv.more")}
          />
        }
      >
        <EllipsisIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="start" className="w-52">
        <DropdownMenuItem onClick={() => togglePin(s)}>
          {isPinned(s) ? <PinOffIcon /> : <PinIcon />}
          {isPinned(s) ? t("wb.unpin") : t("wb.pin")}
        </DropdownMenuItem>
        {canReorderRow && orderCtx && (
          <>
            <DropdownMenuItem
              disabled={orderCtx.index === 0}
              onClick={() => runRowMove(orderCtx.index, orderCtx.index - 1)}
            >
              <ArrowUpIcon />
              {t("projects.moveUp")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={orderCtx.index === orderCtx.list.length - 1}
              onClick={() => runRowMove(orderCtx.index, orderCtx.index + 1)}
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
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={devices.find((d) => d.id === s.device_id)?.presence !== "online"}
          onClick={() => void hideSession(s)}
        >
          <EyeOffIcon />
          {t("conv.hide")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    )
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
      const id = await ensureProjectId(project.deviceId, project, "chronological")
      const wasPinned = Boolean(project.pinned)
      await updateDeviceProject(project.deviceId, id, { pinned: false, archived: true })
      // Intentionally retain the project's key inside `sidebarOrder` so clicking Undo restores
      // it back to its exact original slot (slot-preserving merge keeps hidden entries inert).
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

  const renderRow = (
    s: SessionSummary,
    showAge = false,
    orderCtx?: SessionOrderCtx,
    opts?: { hideDeviceDot?: boolean }
  ) => {
    const href = sessionHref(s.device_id, s.id)
    const showDeviceDot = !opts?.hideDeviceDot
    const rowKey = sessionKey(s)
    const rowDropKey = orderCtx ? `sess:${orderCtx.projectKey}:${rowKey}` : null
    const rowDropEdge = rowDropKey && dropTarget?.key === rowDropKey ? dropTarget.edge : null
    const canDragRow = Boolean(
      !isMobile &&
        orderCtx &&
        orderCtx.list.length > 1 &&
        (orderCtx.pinnedSection
          ? !orderCtx.isolatedDeviceId || (!isSharedDeviceId(s.device_id) && orderCtx.online)
          : orderCtx.online && !isSharedDeviceId(s.device_id))
    )
    const isDraggingRow =
      Boolean(orderCtx) &&
      dragState?.kind === "session" &&
      dragState.projectKey === orderCtx?.projectKey &&
      dragState.sessionKey === rowKey
    return (
      <SidebarMenuItem
        key={rowKey}
        onContextMenu={(e) => openSessionContextMenu(e, s, orderCtx)}
        draggable={canDragRow}
        onDragStart={(e) => {
          if (!canDragRow || !orderCtx) return
          e.stopPropagation()
          setDragState({
            kind: "session",
            deviceId: s.device_id,
            projectKey: orderCtx.projectKey,
            sessionId: s.id,
            sessionKey: rowKey,
          })
          e.dataTransfer.effectAllowed = "move"
        }}
        onDragOver={(e) => {
          if (!orderCtx || !rowDropKey || dragState?.kind !== "session" || dragState.projectKey !== orderCtx.projectKey) return
          const samePartition = orderCtx.pinnedSection
            ? orderCtx.list
            : orderCtx.list.filter((item) => isPinned(item) === isPinned(s))
          const fromIdx = samePartition.findIndex((item) => sessionKey(item) === dragState.sessionKey)
          const hoverIdx = samePartition.findIndex((item) => sessionKey(item) === rowKey)
          if (fromIdx < 0 || hoverIdx < 0) {
            setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
            return
          }
          e.preventDefault()
          e.stopPropagation()
          e.dataTransfer.dropEffect = "move"
          const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
          if (resolveDropTargetIndex(fromIdx, hoverIdx, edge) === null) {
            setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
            return
          }
          setDropTarget((prev) =>
            prev && prev.key === rowDropKey && prev.edge === edge ? prev : { key: rowDropKey, edge }
          )
        }}
        onDragLeave={(e) => {
          if (!rowDropKey || !isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
          setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
        }}
        onDrop={(e) => {
          if (!orderCtx || dragState?.kind !== "session" || dragState.projectKey !== orderCtx.projectKey) return
          const samePartition = orderCtx.pinnedSection
            ? orderCtx.list
            : orderCtx.list.filter((item) => isPinned(item) === isPinned(s))
          const fromIdx = samePartition.findIndex((item) => sessionKey(item) === dragState.sessionKey)
          const hoverIdx = samePartition.findIndex((item) => sessionKey(item) === rowKey)
          const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
          const targetIdx = resolveDropTargetIndex(fromIdx, hoverIdx, edge)
          e.preventDefault()
          e.stopPropagation()
          setDragState(null)
          setDropTarget(null)
          if (targetIdx !== null) {
            if (orderCtx.pinnedSection) {
              void movePinnedSession(samePartition, fromIdx, targetIdx, {
                isolatedDeviceId: orderCtx.isolatedDeviceId,
              })
            } else {
              void moveSession(s.device_id, samePartition, fromIdx, targetIdx)
            }
          }
        }}
        onDragEnd={() => {
          setDragState(null)
          setDropTarget(null)
        }}
        className={cn(isDraggingRow && "opacity-45 transition-opacity motion-reduce:transition-none")}
      >
        <DropInsertionLine edge={rowDropEdge} placement="compact" surface="sidebar" />
        <SidebarMenuButton
          isActive={pathname === href}
          render={<Link href={href} scroll={false} onClick={closeOnMobile} />}
          title={`${agentLabel(s.agent)} · ${deviceName(s.device_id)}`}
          className="pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8! md:group-has-data-popup-open/menu-item:pr-8!"
        >
          <span className="relative flex shrink-0 items-center">
            <AgentIcon agent={s.agent} name={agentLabel(s.agent)} className="text-muted-foreground" />
            {showDeviceDot && (
              <span
                aria-hidden
                data-slot="session-device-dot"
                title={deviceName(s.device_id)}
                className={cn(
                  "absolute -right-1 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar",
                  resolveDeviceColor(
                    s.device_id,
                    devices.find((d) => d.id === s.device_id)?.color ?? preferences.deviceColors?.[s.device_id]
                  ).dotClass
                )}
              />
            )}
          </span>
          <span className="min-w-0 flex-1 truncate">{s.title || t("wb.untitled")}</span>
          {isEncrypted(s.device_id) && <LockIcon className="size-3! shrink-0 text-muted-foreground" />}
          {hasIndicator(s) ? (
            <span className="flex shrink-0 items-center md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden md:group-has-data-popup-open/menu-item:hidden">
              <SessionStatus state={s.state} unread={s.unread} />
            </span>
          ) : (
            showAge && (
              <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden md:group-has-data-popup-open/menu-item:hidden">
                {shortAgo(s.updated_at, locale)}
              </span>
            )
          )}
        </SidebarMenuButton>
        {rowMenu(s, orderCtx)}
      </SidebarMenuItem>
    )
  }

  /** Recent conversations under day headings (today / yesterday / past week / older), like a chat history list. */
  const renderRecentGroups = (visible: readonly SessionSummary[], opts?: { hideDeviceDot?: boolean }) => {
    const now = new Date()
    const buckets = new Map<string, SessionSummary[]>()
    for (const s of visible) {
      const key = recentDayBucket(s.updated_at, now)
      const list = buckets.get(key)
      if (list) list.push(s)
      else buckets.set(key, [s])
    }
    const headings = [
      ["today", t("shell.dateToday")],
      ["yesterday", t("shell.dateYesterday")],
      ["week", t("shell.dateWeek")],
      ["older", t("shell.dateOlder")],
    ] as const
    return headings.map(([key, label]) => {
      const rows = buckets.get(key)
      if (!rows || rows.length === 0) return null
      return (
        <Fragment key={key}>
          <SidebarMenuItem>
            <p className="px-3 pt-2 pb-1 text-[11px] font-medium text-muted-foreground/70">{label}</p>
          </SidebarMenuItem>
          {rows.length <= 20 ? (
            rows.map((s) => renderRow(s, true, undefined, opts))
          ) : (
            <li role="presentation">
              <VirtualChunkList
                items={rows}
                scopeKey={`sidebar-recent:${key}`}
                chunkSize={16}
                threshold={20}
                itemEstimatePx={36}
                listElement="ul"
                className="flex w-full min-w-0 flex-col gap-1"
                chunkClassName="flex w-full min-w-0 flex-col gap-1"
                isItemPinned={(s) =>
                  sessionKey(s) === activeSessionKey || s.state === "running" || s.state === "waiting"
                }
                renderChunk={(chunk) => chunk.map((s) => renderRow(s, true, undefined, opts))}
              />
            </li>
          )}
        </Fragment>
      )
    })
  }

  /** Renders an AA v2-style collapsible project row (`Folder`/`FolderOpen` + hover `...` & `SquarePen` + indented sessions). */
  const renderCrossDeviceProjectItem = (
    project: CrossDeviceProjectGroup,
    sectionList: readonly CrossDeviceProjectGroup[],
    opts?: { hideDeviceName?: boolean; isolatedDeviceId?: string }
  ) => {
    const isExpanded = expandedProjects.has(project.key)
    const displayName =
      tildePath(project.cwd) === "~" && project.name === "~" ? t("newConv.homeDirectory") : project.name
    const containsActiveSession = project.sessions.some((s) => sessionKey(s) === activeSessionKey)
    const showCollapsedRunningSpinner = !isExpanded && project.sessions.some((s) => s.state === "running")
    const menuOpen = openProjectMenuKey === project.key
    const keepActionsVisible = containsActiveSession || menuOpen
    const showAllSessions = Boolean(expandedSessionProjects[project.key])
    const sessionPartition = partitionSidebarSessions(project.sessions, {
      activeKey: activeSessionKey,
      limit: PROJECT_SESSION_PREVIEW,
    })
    // Compute session reorder indices strictly against the visible rendered slice so dragging next to
    // an `activeOverflow` row never teleports a session into hidden collapsed overflow.
    const visibleProjectSessions = showAllSessions
      ? project.sessions
      : [
          ...sessionPartition.head,
          ...(sessionPartition.activeOverflow ? [sessionPartition.activeOverflow] : []),
        ]
    const renderProjectSessionRow = (s: SessionSummary) => {
      const visibleIndex = visibleProjectSessions.findIndex((item) => item.id === s.id)
      return renderRow(
        s,
        true,
        {
          projectKey: project.key,
          list: visibleProjectSessions,
          index: visibleIndex >= 0 ? visibleIndex : 0,
          online: project.deviceOnline,
        },
        { hideDeviceDot: Boolean(opts?.hideDeviceName) }
      )
    }

    const sectionPartition = sectionList.filter((g) => Boolean(g.pinned) === Boolean(project.pinned))
    const sectionPartitionIndex = sectionPartition.findIndex((g) => g.key === project.key)
    const isIsolatedDrillView = Boolean(
      opts?.isolatedDeviceId &&
        (isSharedDeviceId(opts.isolatedDeviceId) || excludedDeviceIds.has(opts.isolatedDeviceId))
    )
    const reorderPool = sectionPartition
    const reorderIndex = sectionPartitionIndex
    const canReorderProject = isIsolatedDrillView
      ? project.deviceOnline && !isSharedDeviceId(project.deviceId) && reorderPool.length > 1
      : reorderPool.length > 1 && (!isSharedDeviceId(project.deviceId))
    const projDropKey = `proj:${project.key}`
    const projDropEdge = dropTarget?.key === projDropKey ? dropTarget.edge : null
    const isDraggingProject = dragState?.kind === "project" && dragState.projectKey === project.key

    const showDeviceDot =
      !opts?.hideDeviceName &&
      (duplicateProjectNames.has(displayName) || Boolean(project.pinned))
    const projectDeviceDotClass = showDeviceDot
      ? resolveDeviceColor(
          project.deviceId,
          devices.find((d) => d.id === project.deviceId)?.color ?? preferences.deviceColors?.[project.deviceId]
        ).dotClass
      : null

    const agentSummary = project.agents
      .map((a) => (a.count > 1 ? `${a.label} ×${a.count}` : a.label))
      .join(", ")

    const toggleProjectPin = () =>
      void (async () => {
        try {
          const nextPinned = !project.pinned
          const id = await ensureProjectId(project.deviceId, project, "chronological")
          await updateDeviceProject(project.deviceId, id, { pinned: nextPinned })
          if (nextPinned && !isIsolatedDrillView) {
            const canonKey = canonicalProjectOrderKey(project.deviceId, project.cwd, canonicalDeviceMap)
            const nextPart = bumpToTopWithOrderState(
              sidebarOrder.pinned_projects,
              pinnedProjects.map((g) => canonicalProjectOrderKey(g.deviceId, g.cwd, canonicalDeviceMap)),
              canonKey,
              computeNextOrderWatermark([project.updated_at, ...pinnedProjects.map((g) => g.updated_at)])
            )
            if (nextPart) commitSidebarOrder({ pinned_projects: nextPart })
          }
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      })()

    return (
      // A plain <li>, not SidebarMenuItem: that item carries `group/menu-item`, and the session rows nested inside
      // would then all show their hover actions whenever the pointer is anywhere in the project.
      // Drag listeners live on the compact project header row below (not on this outer <li>, which grows to 300px+
      // when expanded and would otherwise skew the before/after midpoint calculation).
      <li
        key={project.key}
        className={cn("relative", isDraggingProject && "opacity-45 transition-opacity motion-reduce:transition-none")}
      >
        <DropInsertionLine edge={projDropEdge === "before" ? "before" : null} placement="compact" surface="sidebar" />
        <Collapsible open={isExpanded} onOpenChange={(open) => setProjectExpanded(project.key, open)}>
          <div
            draggable={!isMobile && canReorderProject}
            onDragStart={(e) => {
              if (!canReorderProject) return
              e.stopPropagation()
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
              if (dragState?.kind !== "project") return
              if (isIsolatedDrillView && dragState.deviceId !== project.deviceId) return
              const fromIdx = reorderPool.findIndex((g) => g.key === dragState.projectKey)
              if (fromIdx < 0 || reorderIndex < 0) {
                setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
                return
              }
              e.preventDefault()
              e.stopPropagation()
              e.dataTransfer.dropEffect = "move"
              const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
              if (resolveDropTargetIndex(fromIdx, reorderIndex, edge) === null) {
                setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
                return
              }
              setDropTarget((prev) =>
                prev && prev.key === projDropKey && prev.edge === edge ? prev : { key: projDropKey, edge }
              )
            }}
            onDragLeave={(e) => {
              if (!isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
              setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
            }}
            onDrop={(e) => {
              if (dragState?.kind !== "project") return
              if (isIsolatedDrillView && dragState.deviceId !== project.deviceId) return
              const fromIdx = reorderPool.findIndex((g) => g.key === dragState.projectKey)
              const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
              const targetIdx = resolveDropTargetIndex(fromIdx, reorderIndex, edge)
              e.preventDefault()
              e.stopPropagation()
              setDragState(null)
              setDropTarget(null)
              if (targetIdx !== null) {
                void moveProjectInSection(reorderPool, fromIdx, targetIdx, {
                  isolatedDeviceId: opts?.isolatedDeviceId,
                })
              }
            }}
            onDragEnd={() => {
              setDragState(null)
              setDropTarget(null)
            }}
            className="group/project relative flex items-center"
            onContextMenu={(e) => {
              const isLocalProject = isDesktopLocalTarget({
                deviceId: project.deviceId,
                tunnelManager,
                isLocalDevice,
              })
              openLocalPathContextMenu(e, {
                path: project.cwd,
                kind: "folder",
                isLocal: isLocalProject,
                t,
                buildEntries: (localEntries) => [
                  {
                    id: "new-conversation",
                    label: t("wb.newConversation"),
                    icon: "square-pen",
                    disabled: !project.deviceOnline,
                    onSelect: () =>
                      go(`/new?device=${encodeURIComponent(project.deviceId)}&cwd=${encodeURIComponent(project.cwd)}`),
                  },
                  {
                    id: "rename",
                    label: t("projects.rename"),
                    icon: "pencil",
                    disabled: !project.deviceOnline,
                    onSelect: () => openEditProject(project.deviceId, project, displayName),
                  },
                  {
                    id: "pin",
                    label: project.pinned ? t("projects.unpin") : t("projects.pin"),
                    icon: project.pinned ? "pin-off" : "pin",
                    disabled: !project.deviceOnline,
                    onSelect: toggleProjectPin,
                  },
                  ...(canReorderProject
                    ? [
                        {
                          id: "move-up",
                          label: t("projects.moveUp"),
                          icon: "arrow-up" as const,
                          disabled: reorderIndex <= 0,
                          onSelect: () =>
                            void moveProjectInSection(reorderPool, reorderIndex, reorderIndex - 1, {
                              isolatedDeviceId: opts?.isolatedDeviceId,
                            }),
                        },
                        {
                          id: "move-down",
                          label: t("projects.moveDown"),
                          icon: "arrow-down" as const,
                          disabled: reorderIndex < 0 || reorderIndex >= reorderPool.length - 1,
                          onSelect: () =>
                            void moveProjectInSection(reorderPool, reorderIndex, reorderIndex + 1, {
                              isolatedDeviceId: opts?.isolatedDeviceId,
                            }),
                        },
                      ]
                    : []),
                  ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
                  { type: "separator" },
                  {
                    id: "copy-path",
                    label: t("panel.copyPath"),
                    icon: "copy",
                    onSelect: () => copyText(project.cwd),
                  },
                  { type: "separator" },
                  {
                    id: "hide",
                    label: t("projects.hide"),
                    icon: "eye-off",
                    disabled: !project.deviceOnline,
                    onSelect: () => void hideProject(project),
                  },
                ],
              })
            }}
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <CollapsibleTrigger
                    render={
                      <SidebarMenuButton
                        className={cn(
                          "pr-3 text-muted-foreground group-focus-within/project:pr-15 group-hover/project:bg-sidebar-accent group-hover/project:pr-15 group-hover/project:text-sidebar-accent-foreground",
                          menuOpen && "bg-sidebar-accent text-sidebar-accent-foreground",
                          keepActionsVisible && "pr-15",
                          containsActiveSession && "text-foreground"
                        )}
                      />
                    }
                  />
                }
              >
                <span className="relative flex shrink-0 items-center">
                  {isExpanded ? <FolderOpenIcon /> : <FolderIcon />}
                  {showDeviceDot && projectDeviceDotClass && (
                    <span
                      aria-hidden
                      data-slot="project-device-dot"
                      title={project.deviceName}
                      className={cn(
                        "absolute -right-1 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar",
                        projectDeviceDotClass
                      )}
                    />
                  )}
                </span>
                <span className="min-w-0 flex-1 truncate">{displayName}</span>
                {showCollapsedRunningSpinner && (
                  <span
                    data-slot="project-running-indicator"
                    className={cn(
                      "flex shrink-0 items-center overflow-visible!",
                      !keepActionsVisible && "group-hover/project:hidden group-focus-within/project:hidden"
                    )}
                  >
                    <SessionStatus state="running" unread={false} />
                  </span>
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
              data-project-actions=""
              data-visible={keepActionsVisible ? "true" : undefined}
              className={cn(
                "pointer-events-none absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity duration-150 motion-reduce:transition-none",
                "group-hover/project:pointer-events-auto group-hover/project:opacity-100",
                "group-focus-within/project:pointer-events-auto group-focus-within/project:opacity-100",
                keepActionsVisible && "pointer-events-auto opacity-100"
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
                      className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none dark:hover:bg-foreground/12"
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
                    onClick={toggleProjectPin}
                  >
                    {project.pinned ? <PinOffIcon /> : <PinIcon />}
                    {project.pinned ? t("projects.unpin") : t("projects.pin")}
                  </DropdownMenuItem>
                  {canReorderProject && (
                    <>
                      <DropdownMenuItem
                        disabled={reorderIndex <= 0}
                        onClick={() =>
                          void moveProjectInSection(reorderPool, reorderIndex, reorderIndex - 1, {
                            isolatedDeviceId: opts?.isolatedDeviceId,
                          })
                        }
                      >
                        <ArrowUpIcon />
                        {t("projects.moveUp")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={reorderIndex < 0 || reorderIndex >= reorderPool.length - 1}
                        onClick={() =>
                          void moveProjectInSection(reorderPool, reorderIndex, reorderIndex + 1, {
                            isolatedDeviceId: opts?.isolatedDeviceId,
                          })
                        }
                      >
                        <ArrowDownIcon />
                        {t("projects.moveDown")}
                      </DropdownMenuItem>
                    </>
                  )}
                  {isDesktopLocalTarget({
                    deviceId: project.deviceId,
                    tunnelManager,
                    isLocalDevice,
                  }) && <LocalPathDropdownActions path={project.cwd} kind="folder" />}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={!project.deviceOnline}
                    onClick={() => void hideProject(project)}
                  >
                    <EyeOffIcon />
                    {t("projects.hide")}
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
                      className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none disabled:opacity-40 dark:hover:bg-foreground/12"
                    />
                  }
                >
                  <SquarePenIcon className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent side="top">{t("wb.newConversation")}</TooltipContent>
              </Tooltip>
            </div>
          </div>

          <CollapsibleContent className="-mx-1 px-1">
            <div className="py-1 pl-3">
              {project.sessions.length === 0 ? (
                <SidebarMenu>
                  <SidebarMenuItem>
                    <p className="px-2.5 py-1 text-xs text-muted-foreground">{t("projects.emptySessions")}</p>
                  </SidebarMenuItem>
                </SidebarMenu>
              ) : (
                <>
                  <SidebarMenu>{sessionPartition.head.map(renderProjectSessionRow)}</SidebarMenu>
                  {sessionPartition.beforeActive.length > 0 && (
                    <Collapsible open={showAllSessions}>
                      <CollapsibleContent className="-mx-1 px-1">
                        <VirtualChunkList
                          items={sessionPartition.beforeActive}
                          scopeKey={`sidebar-proj-before:${project.key}`}
                          chunkSize={16}
                          threshold={20}
                          itemEstimatePx={36}
                          listElement="ul"
                          className="flex w-full min-w-0 flex-col gap-1 pt-1"
                          chunkClassName="flex w-full min-w-0 flex-col gap-1"
                          isItemPinned={(s) =>
                            sessionKey(s) === activeSessionKey ||
                            s.state === "running" ||
                            s.state === "waiting" ||
                            (dragState?.kind === "session" && dragState.sessionId === s.id)
                          }
                          renderChunk={(chunk) => chunk.map(renderProjectSessionRow)}
                        />
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                  {sessionPartition.activeOverflow && (
                    <SidebarMenu className="pt-1">
                      {renderProjectSessionRow(sessionPartition.activeOverflow)}
                    </SidebarMenu>
                  )}
                  {sessionPartition.afterActive.length > 0 && (
                    <Collapsible open={showAllSessions}>
                      <CollapsibleContent className="-mx-1 px-1">
                        <VirtualChunkList
                          items={sessionPartition.afterActive}
                          scopeKey={`sidebar-proj-after:${project.key}`}
                          chunkSize={16}
                          threshold={20}
                          itemEstimatePx={36}
                          listElement="ul"
                          className="flex w-full min-w-0 flex-col gap-1 pt-1"
                          chunkClassName="flex w-full min-w-0 flex-col gap-1"
                          isItemPinned={(s) =>
                            sessionKey(s) === activeSessionKey ||
                            s.state === "running" ||
                            s.state === "waiting" ||
                            (dragState?.kind === "session" && dragState.sessionId === s.id)
                          }
                          renderChunk={(chunk) => chunk.map(renderProjectSessionRow)}
                        />
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                  {sessionPartition.overflowCount > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSessionProjects((prev) => ({ ...prev, [project.key]: !prev[project.key] }))
                      }
                      className="mt-1 w-full rounded-full px-3 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                    >
                      {showAllSessions
                        ? t("projects.showFewerSessions")
                        : t("projects.showMoreSessions", { count: sessionPartition.overflowCount })}
                    </button>
                  )}
                </>
              )}
            </div>
          </CollapsibleContent>
        </Collapsible>
        <DropInsertionLine edge={projDropEdge === "after" ? "after" : null} placement="compact" surface="sidebar" />
      </li>
    )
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

  const flatDeviceRows = (onPick: (dev: DeviceRecord) => void, drillIn: boolean) =>
    devices.map((dev, devIndex) => {
      const href = deviceHref(dev.id)
      const unpaired = isUnpairedRemote(dev)
      const online = dev.presence === "online"
      const isolated = isIsolatedDrill(dev)
      const devDropKey = `dev:${dev.id}`
      const devDropEdge = dropTarget?.key === devDropKey ? dropTarget.edge : null
      const isDraggingDevice = dragState?.kind === "device" && dragState.deviceId === dev.id
      const canReorderDevices = !isMobile && devices.length > 1
      const openDevicePage = () => {
        if (drillIn) {
          openDeviceDrill(dev.id, href)
        } else {
          onPick(dev)
        }
      }
      const startDeviceConversation = () => {
        const nextHref = `/new?device=${encodeURIComponent(dev.id)}`
        if (drillIn || isolated) {
          openDeviceDrill(dev.id, nextHref)
        } else {
          go(nextHref)
        }
      }
      return (
        <SidebarMenuItem
          key={dev.id}
          draggable={canReorderDevices}
          onDragStart={(e) => {
            if (!canReorderDevices) return
            e.stopPropagation()
            setDragState({ kind: "device", deviceId: dev.id })
            e.dataTransfer.effectAllowed = "move"
          }}
          onDragOver={(e) => {
            if (dragState?.kind !== "device") return
            const fromIdx = devices.findIndex((d) => d.id === dragState.deviceId)
            if (fromIdx < 0) {
              setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
              return
            }
            e.preventDefault()
            e.stopPropagation()
            e.dataTransfer.dropEffect = "move"
            const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
            if (resolveDropTargetIndex(fromIdx, devIndex, edge) === null) {
              setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
              return
            }
            setDropTarget((prev) =>
              prev && prev.key === devDropKey && prev.edge === edge ? prev : { key: devDropKey, edge }
            )
          }}
          onDragLeave={(e) => {
            if (!isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
            setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
          }}
          onDrop={(e) => {
            if (dragState?.kind !== "device") return
            const fromIdx = devices.findIndex((d) => d.id === dragState.deviceId)
            const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
            const targetIdx = resolveDropTargetIndex(fromIdx, devIndex, edge)
            e.preventDefault()
            e.stopPropagation()
            setDragState(null)
            setDropTarget(null)
            if (targetIdx !== null) {
              moveDevice(fromIdx, targetIdx)
            }
          }}
          onDragEnd={() => {
            setDragState(null)
            setDropTarget(null)
          }}
          className={cn(isDraggingDevice && "opacity-45 transition-opacity motion-reduce:transition-none")}
          onContextMenu={(e) =>
            openContextMenu(e, [
              {
                id: "open-device",
                label: t("conv.openDevice"),
                icon: "laptop",
                onSelect: openDevicePage,
              },
              online && !unpaired
                ? {
                    id: "new-conversation",
                    label: t("wb.newConversation"),
                    icon: "square-pen",
                    onSelect: startDeviceConversation,
                  }
                : null,
              ...(devices.length > 1
                ? [
                    { type: "separator" as const },
                    {
                      id: "move-up",
                      label: t("projects.moveUp"),
                      icon: "arrow-up" as const,
                      disabled: devIndex <= 0,
                      onSelect: () => moveDevice(devIndex, devIndex - 1),
                    },
                    {
                      id: "move-down",
                      label: t("projects.moveDown"),
                      icon: "arrow-down" as const,
                      disabled: devIndex >= devices.length - 1,
                      onSelect: () => moveDevice(devIndex, devIndex + 1),
                    },
                  ]
                : []),
              { type: "separator" },
              {
                id: "copy-id",
                label: t("devices.copyId"),
                icon: "copy",
                onSelect: () => copyText(dev.id),
              },
            ])
          }
        >
          <DropInsertionLine edge={devDropEdge} placement="compact" surface="sidebar" />
          <SidebarMenuButton
            isActive={pathname === href}
            onClick={() => onPick(dev)}
            className={cn(
              "pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8! md:group-has-data-popup-open/menu-item:pr-8!",
              dev.presence === "offline" && "text-muted-foreground"
            )}
          >
            <DeviceStatusIcon device={dev} />
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="min-w-0 truncate">{dev.name || t("desktop.thisComputer")}</span>
              <DeviceProblemIcon device={dev} />
            </span>
            {(drillIn || isolated) && (
              <ChevronRightIcon className="size-3.5! shrink-0 text-muted-foreground md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden md:group-has-data-popup-open/menu-item:hidden" />
            )}
          </SidebarMenuButton>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <SidebarMenuAction
                  showOnHover
                  className="top-1/2! right-1.5! -translate-y-1/2"
                  aria-label={t("conv.more")}
                />
              }
            >
              <EllipsisIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="right" align="start" className="w-52">
              <DropdownMenuItem onClick={openDevicePage}>
                <LaptopIcon />
                {t("conv.openDevice")}
              </DropdownMenuItem>
              {online && !unpaired && (
                <DropdownMenuItem onClick={startDeviceConversation}>
                  <SquarePenIcon />
                  {t("wb.newConversation")}
                </DropdownMenuItem>
              )}
              {devices.length > 1 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem disabled={devIndex <= 0} onClick={() => moveDevice(devIndex, devIndex - 1)}>
                    <ArrowUpIcon />
                    {t("projects.moveUp")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={devIndex >= devices.length - 1}
                    onClick={() => moveDevice(devIndex, devIndex + 1)}
                  >
                    <ArrowDownIcon />
                    {t("projects.moveDown")}
                  </DropdownMenuItem>
                </>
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
      )
    })

  const devicesSection = (assistantMode: boolean) => (
    <SidebarGroup>
      <Collapsible open={devicesSectionOpen} onOpenChange={(open) => setPrefs({ devicesSectionOpen: open })}>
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
                    <div role="alert" className="space-y-1.5 px-3 py-1.5 text-xs leading-relaxed text-muted-foreground">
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
              ) : assistantMode ? (
                flatDeviceRows((dev) => openDeviceDrill(dev.id), true)
              ) : (
                flatDeviceRows((dev) => {
                  const href = deviceHref(dev.id)
                  if (isIsolatedDrill(dev)) {
                    openDeviceDrill(dev.id, href)
                  } else {
                    go(href)
                  }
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
      <SidebarMenuButton
        isActive={onOrchesRoute}
        onClick={openOrchesDrill}
      >
        <OrchesIcon />
        <span className="min-w-0 flex-1 truncate">{t("shell.navAssistant")}</span>
        {orchesAssistantEnabled ? (
          <kbd className="ml-auto font-sans text-xs text-muted-foreground">{isMacPlatform() ? "⌘J" : "Ctrl+J"}</kbd>
        ) : (
          <span className="ml-auto font-mono text-xs text-muted-foreground">CLI</span>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  )

  const driveRow = (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={pathname === "/drive"} render={<Link href="/drive" scroll={false} onClick={closeOnMobile} />}>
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

  const renderOrchesConversationItems = () => (
    <SidebarMenu>
      {conversations.length === 0 && (
        <SidebarMenuItem>
          <p className="px-3 py-1.5 text-xs text-muted-foreground">{t("wb.assistantEmpty")}</p>
        </SidebarMenuItem>
      )}
      {conversations.slice(0, 30).map((conv) => {
        const href = `/orches/${encodeURIComponent(conv.id)}`
        const isActive = pathname === href || (pathname.startsWith("/orches/") && conv.id === activeConversationId)
        const run = runsById[conv.id]
        const runStatus: SessionSummary["state"] = run?.pendingConfirm
          ? "waiting"
          : run?.running
            ? "running"
            : run?.error
              ? "error"
              : "idle"
        return (
          <SidebarMenuItem
            key={conv.id}
            onContextMenu={(e) =>
              openContextMenu(e, [
                {
                  id: "open",
                  label: t("contextMenu.openConversation"),
                  icon: "message-square",
                  onSelect: () => {
                    selectConversation(conv.id)
                    go(href)
                  },
                },
                {
                  id: "rename",
                  label: t("conv.rename"),
                  icon: "pencil",
                  onSelect: () => setRenamingOrches({ id: conv.id, title: conv.title }),
                },
                {
                  id: "copy-id",
                  label: t("conv.copyId"),
                  icon: "copy",
                  onSelect: () => copyText(conv.id),
                },
                { type: "separator" },
                {
                  id: "delete",
                  label: t("common.delete"),
                  icon: "trash",
                  destructive: true,
                  onSelect: () => setDeletingOrches({ id: conv.id, title: conv.title || t("wb.untitled") }),
                },
              ])
            }
          >
            <SidebarMenuButton
              isActive={isActive}
              onClick={() => {
                selectConversation(conv.id)
                go(href)
              }}
              className="pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8!"
            >
              {encryptionEnabled && <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />}
              <span className="min-w-0 flex-1 truncate">{conv.title || t("wb.untitled")}</span>
              {runStatus !== "idle" ? (
                <span className="flex shrink-0 items-center md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden">
                  <SessionStatus state={runStatus} unread={false} />
                </span>
              ) : (
                <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground md:group-focus-within/menu-item:hidden md:group-hover/menu-item:hidden">
                  {shortAgo(conv.updatedAt, locale)}
                </span>
              )}
            </SidebarMenuButton>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <SidebarMenuAction
                    showOnHover
                    className="top-1/2! right-1.5! -translate-y-1/2"
                    aria-label={t("conv.more")}
                  />
                }
              >
                <EllipsisIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="right" align="start" className="w-44">
                <DropdownMenuItem onClick={() => setRenamingOrches({ id: conv.id, title: conv.title })}>
                  <PencilIcon />
                  {t("conv.rename")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setDeletingOrches({ id: conv.id, title: conv.title || t("wb.untitled") })}
                >
                  <Trash2Icon />
                  {t("common.delete")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        )
      })}
    </SidebarMenu>
  )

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

  const renderAdminDetail = () => (
    <>
      <SidebarGroup className="pt-0 pb-0">
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                className="text-muted-foreground"
                onClick={() => closeDrill(onAdminRoute)}
              >
                <ArrowLeftIcon />
                <span>{t("admin.backToWorkbench")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>{t("admin.navGroup")}</SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                render={<Link href={ADMIN_HOME} scroll={false} onClick={closeOnMobile} />}
                isActive={isActivePath(pathname, ADMIN_HOME, ADMIN_HOME)}
              >
                <BarChart3Icon />
                <span className="min-w-0 flex-1 truncate">{t("admin.nav.overview")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>{t("admin.navManageGroup")}</SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu>
            {[
              { title: t("admin.nav.users"), href: ADMIN_USERS, icon: UsersIcon },
              { title: t("admin.nav.devices"), href: ADMIN_DEVICES, icon: LaptopIcon },
              { title: t("admin.nav.drive"), href: ADMIN_DRIVE, icon: CloudIcon },
              { title: t("admin.nav.previews"), href: ADMIN_PREVIEWS, icon: RadioIcon },
              { title: t("admin.nav.announcements"), href: ADMIN_ANNOUNCEMENTS, icon: MegaphoneIcon },
              { title: t("admin.nav.audit"), href: ADMIN_AUDIT, icon: ScrollTextIcon },
              { title: t("admin.nav.settings"), href: ADMIN_SETTINGS, icon: SlidersHorizontalIcon },
            ].map((item) => (
              <SidebarMenuItem key={item.href}>
                <SidebarMenuButton
                  render={<Link href={item.href} scroll={false} onClick={closeOnMobile} />}
                  isActive={isActivePath(pathname, item.href, ADMIN_HOME)}
                >
                  <item.icon />
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    </>
  )

  const renderClassicOrchesDetail = () => (
    <>
      <SidebarGroup className="pt-0 pb-0">
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                className="text-muted-foreground"
                onClick={() => closeDrill(onOrchesRoute)}
              >
                <ArrowLeftIcon />
                <span>{t("shell.backToWorkbench")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={pathname === "/orches"}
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
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>{t("assistant.title")}</SidebarGroupLabel>
        <SidebarGroupContent>{renderOrchesConversationItems()}</SidebarGroupContent>
      </SidebarGroup>
    </>
  )

  /**
   * Unified device drill-down pane shared by Orches mode (`assistantPrimary`) and normal mode's
   * remote encrypted device drill-down — guarantees identical pinned, projects, recent, and action rows.
   */
  const renderDeviceDetail = (dev: DeviceRecord, variant: "assistant" | "classic-encrypted") => {
    const unpaired = isUnpairedRemote(dev)
    const online = dev.presence === "online"
    const remoteEnc = isRemoteEnc(dev)
    const shared = isShared(dev)
    const ownerName = dev.owner_display_name?.trim() || t("devices.sharedBadge")
    const meshState = remoteEnc ? encryptedMeshStates[dev.id] : undefined
    const devSessions = sessions.filter((s) => s.device_id === dev.id)
    const hasAnyData = (deviceProjectsMap[dev.id]?.length ?? 0) > 0 || devSessions.length > 0
    const devSidebarOrder = shared
      ? undefined
      : excludedDeviceIds.has(dev.id)
        ? (tunnelManager ? deviceInfoCache.get(tunnelManager, dev.id).sidebarOrder ?? undefined : undefined)
        : sidebarOrder
    const devSections = buildSidebarSections({
      devices: [dev],
      sessions: devSessions,
      deviceProjectsMap,
      deviceSortModes,
      localPins: pins,
      tempContext,
      sidebarOrder: devSidebarOrder,
    })
    const devHasPinned = devSections.pinnedProjects.length > 0 || devSections.pinnedSessions.length > 0
    const devProjectsCapped = (() => {
      const list = devSections.regularProjects
      if (showAllProjects || list.length <= PROJECT_PREVIEW) {
        return { visible: list, hiddenCount: 0 }
      }
      const visible = list.slice(0, PROJECT_PREVIEW)
      const activeProject = list.find((g) => g.sessions.some((s) => sessionKey(s) === activeSessionKey))
      if (activeProject && !visible.some((g) => g.key === activeProject.key)) visible.push(activeProject)
      return { visible, hiddenCount: list.length - visible.length }
    })()
    const devRecentCapped = capSidebarSessions(devSections.recentSessions, {
      expanded: showAllRecent,
      activeKey: activeSessionKey,
      limit: RECENT_SESSION_PREVIEW,
    })
    const devRecentUnread = devSections.recentSessions.some((s) => s.unread)
    const subtitle = shared
      ? remoteEnc
        ? !online
          ? t("devices.sharedOffline", { owner: ownerName })
          : unpaired
            ? t("devices.sharedUnpaired", { owner: ownerName })
            : meshState?.status === "connecting"
              ? t("devices.sharedConnecting", { owner: ownerName })
              : t("devices.sharedEncrypted", { owner: ownerName })
        : online
          ? t("devices.sharedOnline", { owner: ownerName })
          : t("devices.sharedOffline", { owner: ownerName })
      : remoteEnc
        ? !online
          ? t("devices.e2eeOffline")
          : unpaired
            ? t("devices.e2eeUnpaired")
            : meshState?.status === "connecting"
              ? t("devices.sidebarConnectingMesh")
              : t("devices.e2eeOnline")
        : online
          ? t("devices.online")
          : t("devices.offline")
    const backLabel = variant === "assistant" ? t("shell.backToAssistantList") : t("shell.backToWorkbench")
    const handleBack = () =>
      closeDrill(variant === "assistant" ? false : routeDeviceId === dev.id || pathname === "/new")
    const showBody =
      !unpaired && !(meshState?.status === "connecting" && !hasAnyData) && !(meshState?.status === "error" && !hasAnyData)

    return (
      <>
        <SidebarGroup className="pt-0 pb-0">
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton className="text-muted-foreground" onClick={handleBack}>
                  <ArrowLeftIcon />
                  <span>{backLabel}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem
                onContextMenu={(e) =>
                  openContextMenu(e, [
                    {
                      id: "open-device",
                      label: t("conv.openDevice"),
                      icon: "laptop",
                      onSelect: () => go(deviceHref(dev.id)),
                    },
                    online && !unpaired
                      ? {
                          id: "new-conversation",
                          label: t("wb.newConversation"),
                          icon: "square-pen",
                          onSelect: () => go(`/new?device=${encodeURIComponent(dev.id)}`),
                        }
                      : null,
                    { type: "separator" },
                    {
                      id: "copy-id",
                      label: t("devices.copyId"),
                      icon: "copy",
                      onSelect: () => copyText(dev.id),
                    },
                  ])
                }
              >
                <SidebarMenuButton
                  isActive={pathname === deviceHref(dev.id)}
                  render={<Link href={deviceHref(dev.id)} scroll={false} onClick={closeOnMobile} />}
                  size="lg"
                  className="pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8! md:group-has-data-popup-open/menu-item:pr-8!"
                >
                  <DeviceStatusIcon device={dev} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 truncate font-medium">{dev.name || t("desktop.thisComputer")}</span>
                      <DeviceProblemIcon device={dev} />
                    </span>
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
              {showBody && newConversationRow(dev.id)}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        {unpaired ? (
          <SidebarGroup className="py-1">
            <div className="space-y-2.5 px-3 py-1 text-xs text-muted-foreground">
              <p className="leading-relaxed">{t("devices.sidebarUnpairedHint")}</p>
              {online && (
                <Button type="button" size="sm" variant="outline" className="w-full" onClick={() => setSidebarPairDevice(dev)}>
                  {t("devices.sasStartButton")}
                </Button>
              )}
            </div>
          </SidebarGroup>
        ) : meshState?.status === "connecting" && !hasAnyData ? (
          <SidebarGroup className="py-1">
            <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground">
              <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" />
              <span>{t("devices.sidebarConnectingMesh")}</span>
            </div>
          </SidebarGroup>
        ) : meshState?.status === "error" && !hasAnyData ? (
          <SidebarGroup className="py-1">
            <div className="space-y-2 px-3 py-1 text-xs">
              <div className="flex items-start gap-2 text-destructive">
                <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 break-words">{meshState.error}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {dev.mode_hint === "normal" && deviceTrusts[dev.id] ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => requestNormalFallbackConfirm(dev.id)}
                  >
                    {t("devices.normalFallbackAction")}
                  </Button>
                ) : (
                  <Button type="button" size="xs" variant="outline" onClick={() => void retryEncryptedDevice(dev.id)}>
                    {t("devices.sidebarRetryMesh")}
                  </Button>
                )}
              </div>
            </div>
          </SidebarGroup>
        ) : (
          <>
            {meshState?.status === "error" && hasAnyData && (
              <SidebarGroup className="py-0">
                <div className="flex items-center justify-between gap-2 px-3 py-1 text-xs text-destructive">
                  <span className="min-w-0 truncate">{meshState.error}</span>
                  {dev.mode_hint === "normal" && deviceTrusts[dev.id] ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => requestNormalFallbackConfirm(dev.id)}
                    >
                      {t("devices.normalFallbackAction")}
                    </Button>
                  ) : (
                    <Button type="button" size="xs" variant="outline" onClick={() => void retryEncryptedDevice(dev.id)}>
                      {t("devices.sidebarRetryMesh")}
                    </Button>
                  )}
                </div>
              </SidebarGroup>
            )}

            {devHasPinned && (
              <SidebarGroup>
                <Collapsible open={pinnedSectionOpen} onOpenChange={(open) => setPrefs({ pinnedSectionOpen: open })}>
                  <SectionHeader label={t("shell.navPinned")} open={pinnedSectionOpen} />
                  <CollapsibleContent className="-mx-1 px-1">
                    <SidebarGroupContent className="py-1">
                      <SidebarMenu>
                        {devSections.pinnedProjects.map((project) =>
                          renderCrossDeviceProjectItem(project, devSections.pinnedProjects, {
                            hideDeviceName: true,
                            isolatedDeviceId: dev.id,
                          })
                        )}
                        {devSections.pinnedSessions.map((s, idx) =>
                          renderRow(
                            s,
                            false,
                            {
                              projectKey: `pinned:${dev.id}`,
                              list: devSections.pinnedSessions,
                              index: idx,
                              online,
                              pinnedSection: true,
                              isolatedDeviceId: dev.id,
                            },
                            { hideDeviceDot: true }
                          )
                        )}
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
                  actions={
                    online ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              aria-label={t("projects.createTitle")}
                              onClick={() => openCreateProject(dev.id)}
                              className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                            />
                          }
                        >
                          <PlusIcon className="size-3.5" />
                        </TooltipTrigger>
                        <TooltipContent side="top">{t("projects.createTitle")}</TooltipContent>
                      </Tooltip>
                    ) : null
                  }
                />
                <CollapsibleContent className="-mx-1 px-1">
                  <SidebarGroupContent className="py-1">
                    <SidebarMenu>
                      {devSections.regularProjects.length === 0 ? (
                        <SidebarMenuItem>
                          <p className="px-3 py-1.5 text-xs text-muted-foreground">
                            {online ? t("projects.empty") : t("sessions.staleCache")}
                          </p>
                        </SidebarMenuItem>
                      ) : (
                        <>
                          {devProjectsCapped.visible.length <= 20 ? (
                            devProjectsCapped.visible.map((project) =>
                              renderCrossDeviceProjectItem(project, devProjectsCapped.visible, {
                                hideDeviceName: true,
                                isolatedDeviceId: dev.id,
                              })
                            )
                          ) : (
                            <li role="presentation">
                              <VirtualChunkList
                                items={devProjectsCapped.visible}
                                scopeKey={`sidebar-dev-projects:${dev.id}`}
                                chunkSize={10}
                                threshold={20}
                                itemEstimatePx={40}
                                listElement="ul"
                                className="flex w-full min-w-0 flex-col gap-1"
                                chunkClassName="flex w-full min-w-0 flex-col gap-1"
                                isItemPinned={(project) =>
                                  expandedProjects.has(project.key) ||
                                  openProjectMenuKey === project.key ||
                                  (dragState?.kind === "project" && dragState.projectKey === project.key)
                                }
                                renderChunk={(chunk) =>
                                  chunk.map((project) =>
                                    renderCrossDeviceProjectItem(project, devProjectsCapped.visible, {
                                      hideDeviceName: true,
                                      isolatedDeviceId: dev.id,
                                    })
                                  )
                                }
                              />
                            </li>
                          )}
                          {devProjectsCapped.hiddenCount > 0 && (
                            <SidebarMenuItem>
                              <button
                                type="button"
                                onClick={() => setShowAllProjects(true)}
                                className="w-full rounded-full px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                              >
                                {t("projects.showMoreProjects", { count: devProjectsCapped.hiddenCount })}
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

            {devSections.recentSessions.length > 0 && (
              <SidebarGroup>
                <Collapsible
                  open={recentSectionOpen}
                  onOpenChange={(open) => setPrefs({ recentSectionOpen: open })}
                >
                  <SectionHeader
                    label={t("shell.navRecent")}
                    open={recentSectionOpen}
                    actions={
                      devRecentUnread ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label={t("wb.markAllRead")}
                                onClick={() =>
                                  void markAllRead(devSections.recentSessions.filter((s) => s.unread))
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
                        {renderRecentGroups(devRecentCapped.visible, { hideDeviceDot: true })}
                        {devRecentCapped.hiddenCount > 0 && (
                          <SidebarMenuItem>
                            <button
                              type="button"
                              onClick={() => setShowAllRecent(true)}
                              className="w-full rounded-full px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                            >
                              {t("projects.showMoreSessions", { count: devRecentCapped.hiddenCount })}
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
      </>
    )
  }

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
      {devicesSection(true)}
      <SidebarGroup>
        <SidebarGroupLabel>{t("assistant.title")}</SidebarGroupLabel>
        <SidebarGroupContent>{renderOrchesConversationItems()}</SidebarGroupContent>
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

      {devicesSection(false)}

      {hasPinnedItems && (
        <SidebarGroup>
          <Collapsible open={pinnedSectionOpen} onOpenChange={(open) => setPrefs({ pinnedSectionOpen: open })}>
            <SectionHeader label={t("shell.navPinned")} open={pinnedSectionOpen} />
            <CollapsibleContent className="-mx-1 px-1">
              <SidebarGroupContent className="py-1">
                <SidebarMenu>
                  {pinnedProjects.map((project) => renderCrossDeviceProjectItem(project, pinnedProjects))}
                  {pinnedSessions.map((s, idx) =>
                    renderRow(s, false, {
                      projectKey: "pinned:home",
                      list: pinnedSessions,
                      index: idx,
                      online: devices.find((d) => d.id === s.device_id)?.presence === "online",
                      pinnedSection: true,
                    })
                  )}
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
                      projectsCapped.visible.map((project) =>
                        renderCrossDeviceProjectItem(project, projectsCapped.visible)
                      )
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
                            (dragState?.kind === "project" && dragState.projectKey === project.key)
                          }
                          renderChunk={(chunk) =>
                            chunk.map((project) =>
                              renderCrossDeviceProjectItem(project, projectsCapped.visible)
                            )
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
                          onClick={() => void markAllRead(recentSessions.filter((s) => s.unread))}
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
                  {renderRecentGroups(recentCapped.visible)}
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
    detailPaneContent = renderAdminDetail()
  } else if (renderedTarget?.kind === "orches") {
    detailPaneContent = renderClassicOrchesDetail()
  } else if (renderedTarget?.kind === "device") {
    const dev = devices.find((d) => d.id === renderedTarget.id) ?? null
    if (dev) {
      detailPaneContent = renderDeviceDetail(dev, assistantPrimary ? "assistant" : "classic-encrypted")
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

      {/* Bottom Footer Account Switcher (or Offline Desktop Menu) */}
      {!activeAccount && (
        <SidebarFooter className="gap-1.5 p-2">
          {desktopMode && (
            <button
              type="button"
              data-sidebar-continue-mobile=""
              onClick={() => {
                closeOnMobile()
                openSignIn()
              }}
              className="group flex w-full items-center gap-2.5 rounded-[16px] bg-sidebar-accent/70 px-3 py-2.5 text-left ring-1 ring-border/60 transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
            >
              <div className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className="truncate text-sm font-medium text-sidebar-foreground">
                  {t("sidebar.continueOnMobile")}
                </span>
                <span className="mt-0.5 truncate text-xs text-muted-foreground">
                  {t("sidebar.continueOnMobileDesc")}
                </span>
              </div>
              <ArrowRightIcon
                className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                aria-hidden="true"
              />
            </button>
          )}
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
                      updateIndicatorVisible && "pr-8"
                    )}
                  >
                    <span className="truncate text-sm font-medium text-sidebar-foreground">
                      {desktopMode ? t("sidebar.settingsAndHelp") : t("signIn.title")}
                    </span>
                    {!desktopMode && (
                      <span className="truncate text-xs text-muted-foreground">{t("desktop.offlineMode")}</span>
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
                    <kbd className="font-sans text-xs text-muted-foreground">{isMacPlatform() ? "⌘," : "Ctrl+,"}</kbd>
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
              <DesktopUpdateFooterIndicator className="absolute top-1/2 right-9 z-10 -translate-y-1/2" />
            </div>
            {desktopMode && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-sidebar-lan-qr=""
                      disabled={!localDeviceId}
                      aria-label={t("sidebar.localDirectQr")}
                      className="size-9 shrink-0 rounded-[16px] text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
                      onClick={() => {
                        if (!localDeviceId) return
                        closeOnMobile()
                        go(buildDeviceSettingsDeepLink(localDeviceId, "lan"))
                      }}
                    />
                  }
                >
                  <QrCodeIcon className="size-4" />
                </TooltipTrigger>
                <TooltipContent side="top" align="end">
                  {t("sidebar.localDirectQr")}
                </TooltipContent>
              </Tooltip>
            )}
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
                    updateIndicatorVisible && "pr-8"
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
          <DesktopUpdateFooterIndicator className="absolute top-1/2 right-9 z-10 -translate-y-1/2" />
          </div>
        </SidebarFooter>
      )}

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

      {/* Modals live outside <Sidebar> so on mobile they never nest inside Base UI's <Drawer modal>
          portal (avoiding nested-dialog inert/scroll-lock leaks or premature unmount when the drawer closes). */}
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
          const created = await ensureDeviceProject(deviceId, cwd, name, "start")
          const key = `${deviceId}:${created.cwd}`
          const canonKey = canonicalProjectOrderKey(deviceId, created.cwd, canonicalDeviceMap)
          const unfilteredRegular = buildSidebarSections({
            devices,
            sessions,
            deviceProjectsMap,
            deviceSortModes,
            localPins: pins,
            filter: DEFAULT_SIDEBAR_FILTER,
            excludedDeviceIds,
            tempContext,
            sidebarOrder,
          }).regularProjects
          const nextPart = bumpToTopWithOrderState(
            sidebarOrder.projects,
            unfilteredRegular.map((g) => canonicalProjectOrderKey(g.deviceId, g.cwd, canonicalDeviceMap)),
            canonKey,
            computeNextOrderWatermark([created.updated_at, ...unfilteredRegular.map((g) => g.updated_at)])
          )
          if (nextPart) {
            commitSidebarOrder({ projects: nextPart })
          }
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

      {/* Rename Orches conversation dialog */}
      <Dialog
        open={Boolean(renamingOrches)}
        onOpenChange={(open) => {
          if (!open) setRenamingOrches(null)
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("conv.rename")}</DialogTitle>
          </DialogHeader>
          <form
            id="sidebar-orches-rename"
            onSubmit={async (e) => {
              e.preventDefault()
              if (!renamingOrches) return
              const target = renamingOrches
              setRenamingOrches(null)
              await renameConversation(target.id, target.title)
            }}
          >
            <Input
              autoFocus
              value={renamingOrches?.title ?? ""}
              placeholder={t("conv.renamePlaceholder")}
              aria-label={t("conv.renameTitle")}
              onChange={(e) => setRenamingOrches((r) => (r ? { ...r, title: e.target.value } : r))}
            />
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenamingOrches(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" form="sidebar-orches-rename">
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Orches conversation confirmation */}
      <ConfirmDialog
        open={Boolean(deletingOrches)}
        onOpenChange={(open) => {
          if (!open) setDeletingOrches(null)
        }}
        title={t("assistant.deleteConfirmTitle")}
        description={t("assistant.deleteConfirmDesc")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          if (!deletingOrches) return
          const targetId = deletingOrches.id
          setDeletingOrches(null)
          await deleteConversation(targetId)
          if (pathname === `/orches/${encodeURIComponent(targetId)}`) {
            router.push("/orches")
          }
        }}
      />

      {/* Inline 4-stage SAS pairing dialog launched from encrypted device sidebar or revocation auto-recovery */}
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
    </>
  )
}
