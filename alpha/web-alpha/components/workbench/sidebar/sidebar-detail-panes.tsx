"use client"

/**
 * Secondary slide-in sidebar detail panes:
 * - `SidebarAdminDetailPane`: Admin console navigation
 * - `SidebarOrchesConversationList` & `SidebarOrchesDetailPane`: Orches conversations
 * - `SidebarDeviceDetailPane`: Unified drill-down pane for assistant-first mode and remote encrypted / shared devices
 */

import Link from "next/link"
import type { Dispatch, ReactNode, SetStateAction } from "react"
import {
  ArrowLeftIcon,
  BarChart3Icon,
  CheckCheckIcon,
  CircleAlertIcon,
  CloudIcon,
  CopyIcon,
  EllipsisIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  MegaphoneIcon,
  PencilIcon,
  PlusIcon,
  RadioIcon,
  ScrollTextIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react"
import { toast } from "sonner"

import { isActivePath } from "@/components/console/nav"
import { VirtualChunkList } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { DeviceProblemIcon, DeviceStatusIcon } from "@/components/workbench/device-status"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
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
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { ConversationRunState } from "@/lib/state/assistant-context"
import type { EncryptedMeshState } from "@/lib/state/workbench-context"
import type { LocalAssistantConversation } from "@/lib/storage/idb"
import type {
  ClientDeviceTrustRecord,
  DeviceRecord,
  ProjectRecordView,
  SessionSummary,
} from "@/lib/types/v3"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import type { SidebarOrderState } from "@/lib/workbench/drag-reorder"
import { shortAgo } from "@/lib/workbench/time"
import {
  buildSidebarSections,
  capSidebarSessions,
  deviceHref,
  sessionKey,
  type SortMode,
  type TemporarySessionContext,
} from "@/lib/workbench/tree"

import {
  PROJECT_PREVIEW,
  RECENT_SESSION_PREVIEW,
  SectionHeader,
  SessionStatus,
  type SidebarDragState,
} from "./shared"
import { SidebarProjectItem, type SidebarProjectItemSharedProps } from "./sidebar-project-item"
import {
  SidebarRecentGroups,
  SidebarSessionRow,
  type SidebarSessionRowHandlers,
} from "./sidebar-session-row"

export function SidebarAdminDetailPane({
  pathname,
  onAdminRoute,
  closeDrill,
  closeOnMobile,
}: {
  pathname: string
  onAdminRoute: boolean
  closeDrill: (shouldGoHome: boolean) => void
  closeOnMobile: () => void
}) {
  const { t } = useI18n()
  return (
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
}

export interface SidebarOrchesConversationListProps {
  pathname: string
  conversations: LocalAssistantConversation[]
  activeConversationId: string | null
  runsById: Record<string, ConversationRunState>
  encryptionEnabled: boolean
  selectConversation: (id: string | null) => void
  go: (href: string) => void
  copyText: (value: string) => void
  onStartRenameOrches: (target: { id: string; title: string }) => void
  onStartDeleteOrches: (target: { id: string; title: string }) => void
}

export function SidebarOrchesConversationList({
  pathname,
  conversations,
  activeConversationId,
  runsById,
  encryptionEnabled,
  selectConversation,
  go,
  copyText,
  onStartRenameOrches,
  onStartDeleteOrches,
}: SidebarOrchesConversationListProps) {
  const { t, locale } = useI18n()
  return (
    <SidebarMenu>
      {conversations.length === 0 && (
        <SidebarMenuItem>
          <p className="px-3 py-1.5 text-xs text-muted-foreground">{t("wb.assistantEmpty")}</p>
        </SidebarMenuItem>
      )}
      {conversations.slice(0, 30).map((conv) => {
        const href = `/orches/${encodeURIComponent(conv.id)}`
        const isActive =
          pathname === href || (pathname.startsWith("/orches/") && conv.id === activeConversationId)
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
                  onSelect: () => onStartRenameOrches({ id: conv.id, title: conv.title }),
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
                  onSelect: () =>
                    onStartDeleteOrches({ id: conv.id, title: conv.title || t("wb.untitled") }),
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
                <DropdownMenuItem onClick={() => onStartRenameOrches({ id: conv.id, title: conv.title })}>
                  <PencilIcon />
                  {t("conv.rename")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() =>
                    onStartDeleteOrches({ id: conv.id, title: conv.title || t("wb.untitled") })
                  }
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
}

export function SidebarOrchesDetailPane({
  pathname,
  onOrchesRoute,
  closeDrill,
  startNewConversation,
  go,
  orchesListProps,
}: {
  pathname: string
  onOrchesRoute: boolean
  closeDrill: (shouldGoHome: boolean) => void
  startNewConversation: () => Promise<LocalAssistantConversation | null>
  go: (href: string) => void
  orchesListProps: SidebarOrchesConversationListProps
}) {
  const { t } = useI18n()
  return (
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
        <SidebarGroupContent>
          <SidebarOrchesConversationList {...orchesListProps} />
        </SidebarGroupContent>
      </SidebarGroup>
    </>
  )
}

export interface SidebarDeviceDetailPaneProps {
  device: DeviceRecord
  variant: "assistant" | "classic-encrypted"
  pathname: string
  routeDeviceId: string | null
  activeSessionKey: string | null
  sessions: SessionSummary[]
  deviceProjectsMap: Record<string, ProjectRecordView[]>
  deviceSortModes: Record<string, SortMode>
  deviceTrusts: Record<string, ClientDeviceTrustRecord>
  encryptedMeshStates: Record<string, EncryptedMeshState>
  excludedDeviceIds: Set<string>
  pins: Set<string>
  tempContext: TemporarySessionContext
  sidebarOrder: SidebarOrderState
  tunnelManager: DeviceTunnelManager | null
  pinnedSectionOpen: boolean
  projectsSectionOpen: boolean
  recentSectionOpen: boolean
  onPinnedSectionOpenChange: (open: boolean) => void
  onProjectsSectionOpenChange: (open: boolean) => void
  onRecentSectionOpenChange: (open: boolean) => void
  showAllProjects: boolean
  setShowAllProjects: Dispatch<SetStateAction<boolean>>
  showAllRecent: boolean
  setShowAllRecent: Dispatch<SetStateAction<boolean>>
  expandedProjects: Set<string>
  openProjectMenuKey: string | null
  dragState: SidebarDragState
  isUnpairedRemote: (dev: DeviceRecord) => boolean
  isRemoteEnc: (dev: DeviceRecord) => boolean
  isShared: (dev: DeviceRecord) => boolean
  closeDrill: (shouldGoHome: boolean) => void
  closeOnMobile: () => void
  go: (href: string) => void
  copyText: (value: string) => void
  openCreateProject: (preferredDeviceId?: string) => void
  onPairDevice: (dev: DeviceRecord) => void
  retryEncryptedDevice: (deviceId: string) => Promise<void>
  requestNormalFallbackConfirm: (deviceId: string) => void
  markAllRead: (targets?: readonly SessionSummary[]) => Promise<void>
  newConversationRow: (deviceId?: string) => ReactNode
  projectItemShared: SidebarProjectItemSharedProps
  rowHandlers: SidebarSessionRowHandlers
}

/**
 * Unified device drill-down pane shared by Orches mode (`assistantPrimary`) and normal mode's
 * remote encrypted device drill-down — guarantees identical pinned, projects, recent, and action rows.
 */
export function SidebarDeviceDetailPane({
  device: dev,
  variant,
  pathname,
  routeDeviceId,
  activeSessionKey,
  sessions,
  deviceProjectsMap,
  deviceSortModes,
  deviceTrusts,
  encryptedMeshStates,
  excludedDeviceIds,
  pins,
  tempContext,
  sidebarOrder,
  tunnelManager,
  pinnedSectionOpen,
  projectsSectionOpen,
  recentSectionOpen,
  onPinnedSectionOpenChange,
  onProjectsSectionOpenChange,
  onRecentSectionOpenChange,
  showAllProjects,
  setShowAllProjects,
  showAllRecent,
  setShowAllRecent,
  expandedProjects,
  openProjectMenuKey,
  dragState,
  isUnpairedRemote,
  isRemoteEnc,
  isShared,
  closeDrill,
  closeOnMobile,
  go,
  copyText,
  openCreateProject,
  onPairDevice,
  retryEncryptedDevice,
  requestNormalFallbackConfirm,
  markAllRead,
  newConversationRow,
  projectItemShared,
  rowHandlers,
}: SidebarDeviceDetailPaneProps) {
  const { t } = useI18n()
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
      ? (tunnelManager ? (deviceInfoCache.get(tunnelManager, dev.id).sidebarOrder ?? undefined) : undefined)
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
    !unpaired &&
    !(meshState?.status === "connecting" && !hasAnyData) &&
    !(meshState?.status === "error" && !hasAnyData)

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
                    <span className="min-w-0 truncate font-medium">
                      {dev.name || t("desktop.thisComputer")}
                    </span>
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
                      className="top-1/2! right-1.5! -translate-y-1/2"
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
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="w-full"
                onClick={() => onPairDevice(dev)}
              >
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
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => void retryEncryptedDevice(dev.id)}
                >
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
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => void retryEncryptedDevice(dev.id)}
                  >
                    {t("devices.sidebarRetryMesh")}
                  </Button>
                )}
              </div>
            </SidebarGroup>
          )}

          {devHasPinned && (
            <SidebarGroup>
              <Collapsible open={pinnedSectionOpen} onOpenChange={onPinnedSectionOpenChange}>
                <SectionHeader label={t("shell.navPinned")} open={pinnedSectionOpen} />
                <CollapsibleContent className="-mx-1 px-1">
                  <SidebarGroupContent className="py-1">
                    <SidebarMenu>
                      {devSections.pinnedProjects.map((project) => (
                        <SidebarProjectItem
                          key={project.key}
                          project={project}
                          sectionList={devSections.pinnedProjects}
                          hideDeviceName
                          isolatedDeviceId={dev.id}
                          {...projectItemShared}
                        />
                      ))}
                      {devSections.pinnedSessions.map((s, idx) => (
                        <SidebarSessionRow
                          key={sessionKey(s)}
                          session={s}
                          orderCtx={{
                            projectKey: `pinned:${dev.id}`,
                            list: devSections.pinnedSessions,
                            index: idx,
                            online,
                            pinnedSection: true,
                            isolatedDeviceId: dev.id,
                          }}
                          hideDeviceDot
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
            <Collapsible open={projectsSectionOpen} onOpenChange={onProjectsSectionOpenChange}>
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
                          devProjectsCapped.visible.map((project) => (
                            <SidebarProjectItem
                              key={project.key}
                              project={project}
                              sectionList={devProjectsCapped.visible}
                              hideDeviceName
                              isolatedDeviceId={dev.id}
                              {...projectItemShared}
                            />
                          ))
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
                                chunk.map((project) => (
                                  <SidebarProjectItem
                                    key={project.key}
                                    project={project}
                                    sectionList={devProjectsCapped.visible}
                                    hideDeviceName
                                    isolatedDeviceId={dev.id}
                                    {...projectItemShared}
                                  />
                                ))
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
              <Collapsible open={recentSectionOpen} onOpenChange={onRecentSectionOpenChange}>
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
                      <SidebarRecentGroups
                        visible={devRecentCapped.visible}
                        activeSessionKey={activeSessionKey}
                        hideDeviceDot
                        rowHandlers={rowHandlers}
                      />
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
