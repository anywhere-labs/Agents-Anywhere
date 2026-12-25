"use client"

/**
 * Self-contained Left Sidebar Device drill-down pane (`sidebar.drill.pane` key `"device"`).
 * Shared by Assistant-first mode (`assistantPrimary`) and normal mode's remote encrypted / shared
 * device drill-down — renders projects & sessions through `sidebar.item` without shell callbacks.
 */

import Link from "next/link"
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
import { DeviceProblemIcon, DeviceStatusIcon, LocalDeviceBadge } from "@/components/workbench/device-status"
import { useSidebarContext } from "@/components/workbench/sidebar-context"
import {
  PROJECT_PREVIEW,
  RECENT_SESSION_PREVIEW,
  SectionHeader,
  SidebarNewConversationRow,
  SidebarRecentGroups,
} from "@/components/workbench/sidebar-shared"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { KeyedSlot } from "@/lib/kernel"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { SidebarDrillPaneSlotProps } from "@/lib/plugins/slot-contracts"
import { useWorkbench } from "@/lib/state/workbench-context"
import { useTemporarySessionContext } from "@/lib/workbench/device-info"
import {
  buildSidebarSections,
  capSidebarSessions,
  deviceHref,
  sessionKey,
} from "@/lib/workbench/tree"

export function SidebarDeviceDrillPane({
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
  const sb = useSidebarContext()

  const dev = target.id ? (devices.find((d) => d.id === target.id) ?? null) : null
  if (!dev) return null

  const variant: "assistant" | "classic-encrypted" = sb.assistantPrimary
    ? "assistant"
    : "classic-encrypted"
  const unpaired = sb.isUnpairedRemote(dev)
  const online = dev.presence === "online"
  const remoteEnc = sb.isRemoteEnc(dev)
  const shared = sb.isShared(dev)
  const ownerName = dev.owner_display_name?.trim() || t("devices.sharedBadge")
  const meshState = remoteEnc ? encryptedMeshStates[dev.id] : undefined
  const devSessions = sessions.filter((s) => s.device_id === dev.id)
  const hasAnyData = (deviceProjectsMap[dev.id]?.length ?? 0) > 0 || devSessions.length > 0
  const devSections = buildSidebarSections({
    devices: [dev],
    sessions: devSessions,
    deviceProjectsMap,
    deviceSortModes: sb.deviceSortModes,
    localPins: sb.pins,
    tempContext,
  })
  const devHasPinned =
    devSections.pinnedProjects.length > 0 || devSections.pinnedSessions.length > 0
  const devProjectsCapped = (() => {
    const list = devSections.regularProjects
    if (sb.showAllProjects || list.length <= PROJECT_PREVIEW) {
      return { visible: list, hiddenCount: 0 }
    }
    const visible = list.slice(0, PROJECT_PREVIEW)
    const activeProject = list.find((g) =>
      g.sessions.some((s) => sessionKey(s) === sb.activeSessionKey),
    )
    if (activeProject && !visible.some((g) => g.key === activeProject.key)) {
      visible.push(activeProject)
    }
    return { visible, hiddenCount: list.length - visible.length }
  })()
  const devRecentCapped = capSidebarSessions(devSections.recentSessions, {
    expanded: sb.showAllRecent,
    activeKey: sb.activeSessionKey,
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
  const backLabel =
    variant === "assistant" ? t("shell.backToAssistantList") : t("shell.backToWorkbench")
  const handleBack = () =>
    closeDrill(variant === "assistant" ? false : sb.routeDeviceId === dev.id || pathname === "/new")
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
                    onSelect: () => sb.go(deviceHref(dev.id)),
                  },
                  online && !unpaired
                    ? {
                        id: "new-conversation",
                        label: t("wb.newConversation"),
                        icon: "square-pen",
                        onSelect: () => sb.go(`/new?device=${encodeURIComponent(dev.id)}`),
                      }
                    : null,
                  { type: "separator" },
                  {
                    id: "copy-id",
                    label: t("devices.copyId"),
                    icon: "copy",
                    onSelect: () => sb.copyText(dev.id),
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
                    <LocalDeviceBadge device={dev} />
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
                  <DropdownMenuItem onClick={() => sb.go(deviceHref(dev.id))}>
                    <LaptopIcon />
                    {t("conv.openDevice")}
                  </DropdownMenuItem>
                  {online && !unpaired && (
                    <DropdownMenuItem onClick={() => sb.go(`/new?device=${encodeURIComponent(dev.id)}`)}>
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
                onClick={() => sb.openPairDevice(dev)}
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
              <Collapsible
                open={sb.pinnedSectionOpen}
                onOpenChange={(open) => sb.setPrefs({ pinnedSectionOpen: open })}
              >
                <SectionHeader label={t("shell.navPinned")} open={sb.pinnedSectionOpen} />
                <CollapsibleContent className="-mx-1 px-1">
                  <SidebarGroupContent className="py-1">
                    <SidebarMenu>
                      {devSections.pinnedProjects.map((project) => (
                        <KeyedSlot
                          key={project.key}
                          name="sidebar.item"
                          entryKey="project"
                          props={{
                            item: {
                              kind: "project",
                              project,
                              sectionList: devSections.pinnedProjects,
                              hideDeviceName: true,
                            },
                          }}
                        />
                      ))}
                      {devSections.pinnedSessions.map((s) => (
                        <KeyedSlot
                          key={sessionKey(s)}
                          name="sidebar.item"
                          entryKey="session"
                          props={{
                            item: { kind: "session", session: s, showAge: false, hideDeviceDot: true },
                          }}
                        />
                      ))}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </CollapsibleContent>
              </Collapsible>
            </SidebarGroup>
          )}

          <SidebarGroup>
            <Collapsible
              open={sb.projectsSectionOpen}
              onOpenChange={(open) => sb.setPrefs({ projectsSectionOpen: open })}
            >
              <SectionHeader
                label={t("shell.navProjects")}
                open={sb.projectsSectionOpen}
                actions={
                  online ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={t("projects.createTitle")}
                            onClick={() => sb.openCreateProject(dev.id)}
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
                            <KeyedSlot
                              key={project.key}
                              name="sidebar.item"
                              entryKey="project"
                              props={{
                                item: {
                                  kind: "project",
                                  project,
                                  sectionList: devSections.regularProjects,
                                  hideDeviceName: true,
                                },
                              }}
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
                                sb.expandedProjects.has(project.key) ||
                                sb.openProjectMenuKey === project.key ||
                                (sb.dragState?.kind === "project" &&
                                  sb.dragState.projectKey === project.key)
                              }
                              renderChunk={(chunk) =>
                                chunk.map((project) => (
                                  <KeyedSlot
                                    key={project.key}
                                    name="sidebar.item"
                                    entryKey="project"
                                    props={{
                                      item: {
                                        kind: "project",
                                        project,
                                        sectionList: devSections.regularProjects,
                                        hideDeviceName: true,
                                      },
                                    }}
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
                              onClick={() => sb.setShowAllProjects(true)}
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
                open={sb.recentSectionOpen}
                onOpenChange={(open) => sb.setPrefs({ recentSectionOpen: open })}
              >
                <SectionHeader
                  label={t("shell.navRecent")}
                  open={sb.recentSectionOpen}
                  actions={
                    devRecentUnread ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              aria-label={t("wb.markAllRead")}
                              onClick={() =>
                                void sb.markAllRead(devSections.recentSessions.filter((s) => s.unread))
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
                        activeSessionKey={sb.activeSessionKey}
                        hideDeviceDot
                      />
                      {devRecentCapped.hiddenCount > 0 && (
                        <SidebarMenuItem>
                          <button
                            type="button"
                            onClick={() => sb.setShowAllRecent(true)}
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
