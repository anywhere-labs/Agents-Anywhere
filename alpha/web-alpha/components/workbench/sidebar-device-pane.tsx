"use client"

/**
 * Self-contained Left Sidebar Device drill-down pane (`sidebar.drill.pane` key `"device"`).
 * Shared by Assistant-first mode (`assistantPrimary`) and normal mode's remote encrypted / shared
 * device drill-down — renders projects & sessions through `sidebar.item` without shell callbacks.
 *
 * Performance invariants:
 * - Memoized (`memo`) with `useMemo` on `devSessions`, `buildSidebarSections`, and capped lists.
 * - Uses `useSidebarActions()` + fine-grained `useSidebarStore(...)` + `<KeyedSlotList>` so
 *   switching sessions or toggling sibling rows never re-runs full section partitioning.
 */

import Link from "next/link"
import { memo, useCallback, useMemo } from "react"
import {
  ArrowLeftIcon,
  CheckCheckIcon,
  CircleAlertIcon,
  CopyIcon,
  EllipsisIcon,
  LaptopIcon,
  LoaderCircleIcon,
  PlusIcon,
  SquarePenIcon,
} from "lucide-react"
import { toast } from "sonner"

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
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { DeviceProblemIcon, DeviceStatusIcon } from "@/components/workbench/device-status"
import {
  useSidebarActions,
  useSidebarStore,
  useSidebarUiStore,
} from "@/components/workbench/sidebar-context"
import {
  PROJECT_PREVIEW,
  RECENT_SESSION_PREVIEW,
  SectionHeader,
  SidebarNewConversationRow,
  SidebarRecentGroups,
} from "@/components/workbench/sidebar-shared"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { KeyedSlotList, SlotErrorBoundary, useKeyedSlotMap } from "@/lib/kernel"
import { openContextMenu } from "@/lib/platform/context-menu"
import type {
  SidebarDrillPaneSlotProps,
  SidebarItemSlotProps,
} from "@/lib/plugins/slot-contracts"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { SessionSummary } from "@/lib/types/v3"
import { useTemporarySessionContext } from "@/lib/workbench/device-info"
import {
  buildSidebarSections,
  capSidebarSessions,
  deviceHref,
  sessionKey,
  type CrossDeviceProjectGroup,
} from "@/lib/workbench/tree"

export const SidebarDeviceDrillPane = memo(function SidebarDeviceDrillPane({
  target,
  pathname,
  closeDrill,
  closeOnMobile,
}: SidebarDrillPaneSlotProps) {
  const { t } = useI18n()
  const { requestNormalFallbackConfirm } = useWorkbenchUi()
  const {
    devices,
    sessions,
    deviceTrusts,
    deviceProjectsMap,
    encryptedMeshStates,
    retryEncryptedDevice,
  } = useWorkbench()
  const tempContext = useTemporarySessionContext()
  const actions = useSidebarActions()
  const sidebarUiStore = useSidebarUiStore()
  const { entriesByKey, maxSeq } = useKeyedSlotMap("sidebar.item")

  const paneUi = useSidebarStore((st) => ({
    assistantPrimary: st.assistantPrimary,
    deviceSortModes: st.deviceSortModes,
    pins: st.pins,
    showAllProjects: st.showAllProjects,
    showAllRecent: st.showAllRecent,
    activeSessionKey: st.activeSessionKey,
    routeDeviceId: st.routeDeviceId,
    pinnedSectionOpen: st.pinnedSectionOpen,
    projectsSectionOpen: st.projectsSectionOpen,
    recentSectionOpen: st.recentSectionOpen,
  }))

  const targetId = target.id ?? null
  const dev = useMemo(
    () => (targetId ? (devices.find((d) => d.id === targetId) ?? null) : null),
    [devices, targetId],
  )

  const devSessions = useMemo(
    () => (dev ? sessions.filter((s) => s.device_id === dev.id) : []),
    [dev, sessions],
  )

  const devSections = useMemo(() => {
    if (!dev) return null
    return buildSidebarSections({
      devices: [dev],
      sessions: devSessions,
      deviceProjectsMap,
      deviceSortModes: paneUi.deviceSortModes,
      localPins: paneUi.pins,
      tempContext,
    })
  }, [dev, devSessions, deviceProjectsMap, paneUi.deviceSortModes, paneUi.pins, tempContext])

  const devProjectsCapped = useMemo(() => {
    if (!devSections) return { visible: [] as CrossDeviceProjectGroup[], hiddenCount: 0 }
    const list = devSections.regularProjects
    if (paneUi.showAllProjects || list.length <= PROJECT_PREVIEW) {
      return { visible: list, hiddenCount: 0 }
    }
    const visible = list.slice(0, PROJECT_PREVIEW)
    const activeProject = list.find((g) =>
      g.sessions.some((s) => sessionKey(s) === paneUi.activeSessionKey),
    )
    if (activeProject && !visible.some((g) => g.key === activeProject.key)) {
      visible.push(activeProject)
    }
    return { visible, hiddenCount: list.length - visible.length }
  }, [devSections, paneUi.activeSessionKey, paneUi.showAllProjects])

  const devRecentCapped = useMemo(() => {
    if (!devSections) return { visible: [] as SessionSummary[], hiddenCount: 0 }
    return capSidebarSessions(devSections.recentSessions, {
      expanded: paneUi.showAllRecent,
      activeKey: paneUi.activeSessionKey,
      limit: RECENT_SESSION_PREVIEW,
    })
  }, [devSections, paneUi.activeSessionKey, paneUi.showAllRecent])

  const getProjectEntryKey = useCallback(() => "project" as const, [])
  const getProjectItemKey = useCallback((project: CrossDeviceProjectGroup) => project.key, [])
  const getPinnedProjectProps = useCallback(
    (project: CrossDeviceProjectGroup): SidebarItemSlotProps => ({
      item: {
        kind: "project",
        project,
        sectionList: devSections?.pinnedProjects ?? [],
        hideDeviceName: true,
      },
    }),
    [devSections?.pinnedProjects],
  )
  const getRegularProjectProps = useCallback(
    (project: CrossDeviceProjectGroup): SidebarItemSlotProps => ({
      item: {
        kind: "project",
        project,
        sectionList: devSections?.regularProjects ?? [],
        hideDeviceName: true,
      },
    }),
    [devSections?.regularProjects],
  )
  const getSessionEntryKey = useCallback(() => "session" as const, [])
  const getSessionItemKey = useCallback((s: SessionSummary) => sessionKey(s), [])
  const getPinnedSessionProps = useCallback(
    (s: SessionSummary): SidebarItemSlotProps => ({
      item: { kind: "session", session: s, showAge: false, hideDeviceDot: true },
    }),
    [],
  )

  const ProjectComponent = entriesByKey.get("project")?.component
  const renderProjectChunk = useCallback(
    (chunk: readonly CrossDeviceProjectGroup[]) => {
      if (!ProjectComponent) return null
      return chunk.map((project) => (
        <ProjectComponent key={project.key} {...getRegularProjectProps(project)} />
      ))
    },
    [ProjectComponent, getRegularProjectProps],
  )
  const isProjectPinnedInVirtual = useCallback(
    (project: CrossDeviceProjectGroup) => {
      const snap = sidebarUiStore.getSnapshot()
      return (
        snap.expandedProjects.has(project.key) ||
        snap.openProjectMenuKey === project.key ||
        (snap.dragState?.kind === "project" && snap.dragState.projectKey === project.key)
      )
    },
    [sidebarUiStore],
  )

  if (!dev || !devSections) return null

  const variant: "assistant" | "classic-encrypted" = paneUi.assistantPrimary
    ? "assistant"
    : "classic-encrypted"
  const unpaired = actions.isUnpairedRemote(dev)
  const online = dev.presence === "online"
  const remoteEnc = actions.isRemoteEnc(dev)
  const shared = actions.isShared(dev)
  const ownerName = dev.owner_display_name?.trim() || t("devices.sharedBadge")
  const meshState = remoteEnc ? encryptedMeshStates[dev.id] : undefined
  const hasAnyData = (deviceProjectsMap[dev.id]?.length ?? 0) > 0 || devSessions.length > 0
  const devHasPinned =
    devSections.pinnedProjects.length > 0 || devSections.pinnedSessions.length > 0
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
  const backLabel =
    variant === "assistant" ? t("shell.backToAssistantList") : t("shell.backToWorkbench")
  const handleBack = () =>
    closeDrill(variant === "assistant" ? false : paneUi.routeDeviceId === dev.id || pathname === "/new")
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
                    onSelect: () => actions.go(deviceHref(dev.id)),
                  },
                  online && !unpaired
                    ? {
                        id: "new-conversation",
                        label: t("wb.newConversation"),
                        icon: "square-pen",
                        onSelect: () => actions.go(`/new?device=${encodeURIComponent(dev.id)}`),
                      }
                    : null,
                  { type: "separator" },
                  {
                    id: "copy-id",
                    label: t("devices.copyId"),
                    icon: "copy",
                    onSelect: () => actions.copyText(dev.id),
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
                  <DropdownMenuItem onClick={() => actions.go(deviceHref(dev.id))}>
                    <LaptopIcon />
                    {t("conv.openDevice")}
                  </DropdownMenuItem>
                  {online && !unpaired && (
                    <DropdownMenuItem
                      onClick={() => actions.go(`/new?device=${encodeURIComponent(dev.id)}`)}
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
            </SidebarMenuItem>
            {showBody && (
              <SidebarNewConversationRow
                pathname={pathname}
                deviceId={dev.id}
                closeOnMobile={closeOnMobile}
              />
            )}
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
                onClick={() => actions.openPairDevice(dev)}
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
              <Collapsible
                open={paneUi.pinnedSectionOpen}
                onOpenChange={(open) => actions.setPrefs({ pinnedSectionOpen: open })}
              >
                <SectionHeader label={t("shell.navPinned")} open={paneUi.pinnedSectionOpen} />
                <CollapsibleContent className="-mx-1 px-1">
                  <SidebarGroupContent className="py-1">
                    <SidebarMenu>
                      <KeyedSlotList
                        name="sidebar.item"
                        items={devSections.pinnedProjects}
                        getEntryKey={getProjectEntryKey}
                        getItemKey={getProjectItemKey}
                        getProps={getPinnedProjectProps}
                      />
                      <KeyedSlotList
                        name="sidebar.item"
                        items={devSections.pinnedSessions}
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
              open={paneUi.projectsSectionOpen}
              onOpenChange={(open) => actions.setPrefs({ projectsSectionOpen: open })}
            >
              <SectionHeader
                label={t("shell.navProjects")}
                open={paneUi.projectsSectionOpen}
                actions={
                  online ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={t("projects.createTitle")}
                            onClick={() => actions.openCreateProject(dev.id)}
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
                          <KeyedSlotList
                            name="sidebar.item"
                            items={devProjectsCapped.visible}
                            getEntryKey={getProjectEntryKey}
                            getItemKey={getProjectItemKey}
                            getProps={getRegularProjectProps}
                          />
                        ) : (
                          <li role="presentation">
                            <SlotErrorBoundary
                              slotName="sidebar.item"
                              entryId={`dev-projects:${dev.id}`}
                              entrySeq={maxSeq}
                            >
                              <VirtualChunkList
                                items={devProjectsCapped.visible}
                                scopeKey={`sidebar-dev-projects:${dev.id}`}
                                chunkSize={10}
                                threshold={20}
                                itemEstimatePx={40}
                                listElement="ul"
                                className="flex w-full min-w-0 flex-col gap-1"
                                chunkClassName="flex w-full min-w-0 flex-col gap-1"
                                isItemPinned={isProjectPinnedInVirtual}
                                renderChunk={renderProjectChunk}
                              />
                            </SlotErrorBoundary>
                          </li>
                        )}
                        {devProjectsCapped.hiddenCount > 0 && (
                          <SidebarMenuItem>
                            <button
                              type="button"
                              onClick={() => actions.setShowAllProjects(true)}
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
                open={paneUi.recentSectionOpen}
                onOpenChange={(open) => actions.setPrefs({ recentSectionOpen: open })}
              >
                <SectionHeader
                  label={t("shell.navRecent")}
                  open={paneUi.recentSectionOpen}
                  actions={
                    devRecentUnread ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              aria-label={t("wb.markAllRead")}
                              onClick={() =>
                                void actions.markAllRead(
                                  devSections.recentSessions.filter((s) => s.unread),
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
                        visible={devRecentCapped.visible}
                        activeSessionKey={paneUi.activeSessionKey}
                        hideDeviceDot
                      />
                      {devRecentCapped.hiddenCount > 0 && (
                        <SidebarMenuItem>
                          <button
                            type="button"
                            onClick={() => actions.setShowAllRecent(true)}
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
})
