"use client"

// The workbench sidebar (Spec §7):
//
// Device-first (default): New conversation, Orches, Drive (when signed in), Devices (expandable
// `Device (color dot online / grey offline) → Persistent Project → Session (with AgentIcon)` with
// pin, rename, archive, add folder, and recent/manual Fractional Indexing reorder), Pinned, and Recent.
//
// Assistant-first: Orches' conversations are the main list, devices below; picking a device flips the sidebar to
// that device's projects & conversations (back button, new conversation, projects → conversations).
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useMemo, useState } from "react"
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  CloudIcon,
  CopyIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  KeyRoundIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  LogOutIcon,
  PanelLeftIcon,
  PinIcon,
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
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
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
import { FolderPickerDialog } from "@/components/workbench/folder-picker"
import { OrchesIcon } from "@/components/workbench/orches-icon"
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
  agentLabel,
  buildProjectGroups,
  deviceHref,
  sessionHref,
  sessionKey,
  tildePath,
  type DeviceProjectGroup,
  type SortMode,
} from "@/lib/workbench/tree"

const RECENT_LIMIT = 40
const OFFLINE_PREFS_KEY = "local::offline"

function SessionStatus({ state, unread }: { state: SessionSummary["state"]; unread: boolean }) {
  if (state === "running") return <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" />
  if (state === "waiting") return <span className="size-2 rounded-full bg-warning" />
  if (state === "error") return <CircleAlertIcon className="size-3.5 text-destructive" />
  if (unread) return <span className="size-2 rounded-full bg-foreground" />
  return null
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
  const { openPalette, openRegisterDevice, openPairDevice, openSettings } = useWorkbenchUi()
  const {
    accounts,
    activeAccount,
    devices,
    deviceTrusts,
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
  const [renamingProject, setRenamingProject] = useState<{
    deviceId: string
    project: DeviceProjectGroup
    name: string
  } | null>(null)
  const [addFolderDevice, setAddFolderDevice] = useState<DeviceRecord | null>(null)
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

  // The device the current page belongs to (/sessions/<device>/…, /devices/<device>).
  const routeDeviceId = useMemo(() => {
    const m = /^\/(?:sessions|devices)\/([^/]+)/.exec(pathname)
    return m ? decodeURIComponent(m[1]) : null
  }, [pathname])

  // Assistant-first page flip: follows the route into a device, the back button leaves it.
  const [drill, setDrill] = useState<{ id: string | null; route: string | null; dir: "in" | "out" }>({
    id: routeDeviceId,
    route: routeDeviceId,
    dir: "in",
  })
  if (drill.route !== routeDeviceId) {
    setDrill({ id: routeDeviceId ?? drill.id, route: routeDeviceId, dir: "in" })
  }
  const drilledDevice = drill.id ? (devices.find((d) => d.id === drill.id) ?? null) : null

  const pins = useMemo(() => new Set(prefs.pins), [prefs.pins])
  const expandedDevices = useMemo(() => new Set(prefs.expandedDevices ?? []), [prefs.expandedDevices])
  const collapsedProjects = useMemo(() => new Set(prefs.collapsedProjects ?? []), [prefs.collapsedProjects])

  const isPinned = (s: SessionSummary) => s.pinned || pins.has(sessionKey(s))
  const pinnedSessions = useMemo(
    () => sessions.filter((s) => s.pinned || pins.has(sessionKey(s))),
    [pins, sessions]
  )
  const recentSessions = useMemo(
    () =>
      sessions
        .filter((s) => !(s.pinned || pins.has(sessionKey(s))))
        .toSorted(
          (a, b) =>
            Number(b.state === "running") - Number(a.state === "running") ||
            b.updated_at.localeCompare(a.updated_at)
        )
        .slice(0, RECENT_LIMIT),
    [pins, sessions]
  )

  const deviceName = (id: string) => devices.find((d) => d.id === id)?.name ?? id
  const isEncrypted = (id: string) =>
    Boolean(deviceTrusts[id]) || devices.find((d) => d.id === id)?.mode_hint === "encrypted"
  const isUnpairedRemote = (dev: DeviceRecord) =>
    dev.mode_hint === "encrypted" && !dev.is_local && !isLocalDevice(dev.id) && !deviceTrusts[dev.id]

  const deviceSortMode = (deviceId: string): SortMode => {
    const cached = tunnelManager ? deviceInfoCache.get(tunnelManager, deviceId).settings?.sort_mode : undefined
    return cached === "manual" ? "manual" : "recent"
  }

  const projectsForDevice = (dev: DeviceRecord): DeviceProjectGroup[] => {
    const devSessions = sessions.filter((s) => s.device_id === dev.id)
    const records = deviceProjectsMap[dev.id] ?? []
    return buildProjectGroups(dev.id, devSessions, records, deviceSortMode(dev.id), pins)
  }

  const go = (href: string) => {
    router.push(href)
    if (isMobile) setOpenMobile(false)
  }
  const closeOnMobile = () => {
    if (isMobile) setOpenMobile(false)
  }

  const toggleDeviceExpanded = (deviceId: string) => {
    setPrefs((p) => ({ expandedDevices: toggleIn(p.expandedDevices ?? [], deviceId) }))
  }

  const toggleProjectCollapsed = (projectKey: string) => {
    setPrefs((p) => ({ collapsedProjects: toggleIn(p.collapsedProjects ?? [], projectKey) }))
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

  const ensureProjectId = async (deviceId: string, project: DeviceProjectGroup): Promise<string> => {
    if (project.id) return project.id
    const created = await ensureDeviceProject(deviceId, project.cwd, project.name)
    return created.id
  }

  const moveProject = async (deviceId: string, list: DeviceProjectGroup[], fromIndex: number, toIndex: number) => {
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
          <PinIcon />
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
          <SquarePenIcon />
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

  const submitProjectRename = async () => {
    if (!renamingProject) return
    const { deviceId, project, name } = renamingProject
    const next = name.trim()
    setRenamingProject(null)
    if (!next || next === project.name) return
    try {
      const id = await ensureProjectId(deviceId, project)
      await updateDeviceProject(deviceId, id, { name: next })
      toast.success(t("common.saved"))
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

  /** Renders a device's persistent projects (`Project → Session (with AgentIcon)`). */
  const renderDeviceProjects = (dev: DeviceRecord, indented: boolean) => {
    const groups = projectsForDevice(dev)
    const online = dev.presence === "online"
    if (groups.length === 0) {
      return (
        <p className={cn("py-1 text-xs text-muted-foreground", indented ? "pl-8 pr-3" : "px-3")}>
          {online ? t("projects.empty") : t("sessions.staleCache")}
        </p>
      )
    }
    return (
      <div className={cn("flex flex-col gap-0.5", indented && "mt-0.5 pl-4")}>
        {groups.map((project, projIndex) => {
          const isCollapsed = collapsedProjects.has(project.key)
          const projDropKey = `proj:${project.key}`
          const displayName =
            tildePath(project.cwd) === "~" && project.name === "~" ? t("newConv.homeDirectory") : project.name
          return (
            <div
              key={project.key}
              draggable={online}
              onDragStart={(e) => {
                if (!online) return
                setDragState({
                  kind: "project",
                  deviceId: dev.id,
                  projectKey: project.key,
                  projectId: project.id,
                  cwd: project.cwd,
                  name: project.name,
                })
                e.dataTransfer.effectAllowed = "move"
              }}
              onDragOver={(e) => {
                if (dragState?.kind !== "project" || dragState.deviceId !== dev.id) return
                e.preventDefault()
                e.dataTransfer.dropEffect = "move"
                setDropTargetKey(projDropKey)
              }}
              onDragLeave={() => {
                if (dropTargetKey === projDropKey) setDropTargetKey(null)
              }}
              onDrop={(e) => {
                if (dragState?.kind !== "project" || dragState.deviceId !== dev.id) return
                e.preventDefault()
                const fromIndex = groups.findIndex((g) => g.key === dragState.projectKey)
                setDragState(null)
                setDropTargetKey(null)
                if (fromIndex >= 0 && fromIndex !== projIndex) {
                  void moveProject(dev.id, groups, fromIndex, projIndex)
                }
              }}
              onDragEnd={() => {
                setDragState(null)
                setDropTargetKey(null)
              }}
              className={cn("flex flex-col", dropTargetKey === projDropKey && "rounded-lg ring-1 ring-ring")}
            >
              <div className="group/project relative flex items-center">
                <button
                  type="button"
                  onClick={() => toggleProjectCollapsed(project.key)}
                  title={tildePath(project.cwd)}
                  className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 pr-8 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                >
                  <ChevronRightIcon
                    className={cn("size-3 shrink-0 transition-transform", !isCollapsed && "rotate-90")}
                  />
                  <FolderIcon className="size-3.5 shrink-0" />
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
                      onClick={() => setRenamingProject({ deviceId: dev.id, project, name: displayName })}
                    >
                      <SquarePenIcon />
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
                      <PinIcon />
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
            setDrill({ id: null, route: routeDeviceId, dir: "out" })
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

  const deviceRows = (onPick: (dev: DeviceRecord) => void, drillIn: boolean) =>
    devices.map((dev) => {
      const href = deviceHref(dev.id)
      const unpaired = isUnpairedRemote(dev)
      const canExpand = !drillIn && !unpaired
      const isExpanded =
        canExpand && (expandedDevices.has(dev.id) || (expandedDevices.size === 0 && devices.length === 1))
      const online = dev.presence === "online"

      return (
        <SidebarMenuItem key={dev.id}>
          <div className="group/dev relative flex items-center">
            {canExpand && (
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-label={dev.name}
                onClick={() => toggleDeviceExpanded(dev.id)}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
              >
                <ChevronRightIcon className={cn("size-3.5 transition-transform", isExpanded && "rotate-90")} />
              </button>
            )}
            <SidebarMenuButton
              isActive={pathname === href}
              onClick={() => onPick(dev)}
              className={cn("flex-1", dev.presence === "offline" && "text-muted-foreground")}
            >
              <DeviceStatusIcon device={dev} />
              <span className="min-w-0 flex-1 truncate">{dev.name}</span>
              {drillIn && <ChevronRightIcon className="size-3.5! text-muted-foreground" />}
            </SidebarMenuButton>
            {canExpand && online && (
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
                  <DropdownMenuItem onClick={() => setAddFolderDevice(dev)}>
                    <FolderPlusIcon />
                    {t("projects.addFolder")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => go(`/new?device=${encodeURIComponent(dev.id)}`)}>
                    <SquarePenIcon />
                    {t("wb.newConversation")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => go(href)}>
                    <LaptopIcon />
                    {t("conv.openDevice")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {isExpanded && renderDeviceProjects(dev, true)}
        </SidebarMenuItem>
      )
    })

  const devicesGroup = (assistantMode: boolean) => (
    <SidebarGroup>
      <SidebarGroupLabel>{t("shell.navDevices")}</SidebarGroupLabel>
      {activeAccount && (
        <DropdownMenu>
          <DropdownMenuTrigger render={<SidebarGroupAction title={t("wb.addDevice")} />}>
            <PlusIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start" className="w-56">
            <DropdownMenuItem onClick={openRegisterDevice}>
              <LaptopIcon />
              {t("devices.register")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={openPairDevice}>
              <KeyRoundIcon />
              {t("devices.pair")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <SidebarGroupContent>
        <SidebarMenu>
          {devices.length === 0 && (
            <SidebarMenuItem>
              <p className="px-3 py-1.5 text-sm text-muted-foreground">{t("wb.noDevicesHint")}</p>
            </SidebarMenuItem>
          )}
          {assistantMode
            ? deviceRows((dev) => setDrill({ id: dev.id, route: routeDeviceId, dir: "in" }), true)
            : deviceRows((dev) => go(deviceHref(dev.id)), false)}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )

  const newConversationRow = (deviceId?: string) => {
    const href = deviceId ? `/new?device=${encodeURIComponent(deviceId)}` : "/new"
    return (
      <SidebarMenuItem>
        <SidebarMenuButton isActive={pathname === "/new"} render={<Link href={href} onClick={closeOnMobile} />}>
          <SquarePenIcon />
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

  let content: React.ReactNode
  if (preferences.assistantPrimary && drilledDevice) {
    const dev = drilledDevice
    const unpaired = isUnpairedRemote(dev)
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
                  onClick={() => setDrill({ id: null, route: routeDeviceId, dir: "out" })}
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
        {!unpaired && (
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
                  onClick={() => setAddFolderDevice(dev)}
                >
                  <FolderPlusIcon />
                </SidebarGroupAction>
              )}
              <SidebarGroupContent>{renderDeviceProjects(dev, false)}</SidebarGroupContent>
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
        {devicesGroup(true)}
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
  } else {
    content = (
      <>
        <SidebarGroup className="pt-0 pb-0">
          <SidebarGroupContent>
            <SidebarMenu>
              {newConversationRow()}
              {orchesRow}
              {activeAccount && driveRow}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        {devicesGroup(false)}

        {pinnedSessions.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>{t("shell.navPinned")}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>{pinnedSessions.map((s) => renderRow(s))}</SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}

        {recentSessions.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>{t("shell.navRecent")}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>{recentSessions.map((s) => renderRow(s, true))}</SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </>
    )
  }

  return (
    <Sidebar collapsible="offcanvas">
      {header}
      <SidebarContent className="overflow-x-hidden">{content}</SidebarContent>

      {/* Bottom Footer Account Switcher (or Local Offline settings shortcut on Desktop) */}
      {!activeAccount && (
        <SidebarFooter className="p-2">
          <Button
            variant="ghost"
            className="h-auto w-full justify-start gap-2.5 rounded-full px-2.5 py-2 hover:bg-sidebar-accent"
            onClick={() => {
              closeOnMobile()
              openSettings()
            }}
          >
            <LaptopIcon className="size-4 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-1 flex-col text-left leading-tight">
              <span className="truncate text-sm font-medium text-sidebar-foreground">
                {t("desktop.offlineMode")}
              </span>
              <span className="truncate text-xs text-muted-foreground">{t("shell.navSettings")}</span>
            </div>
            <SettingsIcon className="size-4 shrink-0 text-muted-foreground" />
          </Button>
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

      {/* Project rename dialog */}
      <Dialog open={Boolean(renamingProject)} onOpenChange={(open) => !open && setRenamingProject(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("projects.renameTitle")}</DialogTitle>
          </DialogHeader>
          <form
            id="sidebar-project-rename"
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
            <Button type="submit" form="sidebar-project-rename">
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add project folder picker */}
      <FolderPickerDialog
        open={Boolean(addFolderDevice)}
        onOpenChange={(open) => {
          if (!open) setAddFolderDevice(null)
        }}
        tunnelManager={tunnelManager}
        device={
          addFolderDevice
            ? {
                id: addFolderDevice.id,
                mode_hint: addFolderDevice.mode_hint,
                presence: addFolderDevice.presence,
              }
            : null
        }
        onPick={(path) => {
          const target = addFolderDevice
          setAddFolderDevice(null)
          if (!target) return
          void ensureDeviceProject(target.id, path)
            .then(() => {
              setPrefs((p) => ({ expandedDevices: toggleIn(p.expandedDevices ?? [], target.id, true) }))
              toast.success(t("common.saved"))
            })
            .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
        }}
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
