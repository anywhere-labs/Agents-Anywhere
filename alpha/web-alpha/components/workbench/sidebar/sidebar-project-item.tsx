"use client"

/**
 * AA v2-style collapsible sidebar project row (`Folder`/`FolderOpen` + hover `...` & `SquarePen`
 * + indented partitioned session list with drag-and-drop and virtualization).
 */

import type { Dispatch, SetStateAction } from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  EllipsisIcon,
  EyeOffIcon,
  FolderIcon,
  FolderOpenIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
} from "lucide-react"
import { toast } from "sonner"

import { VirtualChunkList } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { DropInsertionLine } from "@/components/ui/drop-insertion-line"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { LocalPathDropdownActions } from "@/components/workbench/local-file-actions"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import type { DeviceRecord, ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  bumpToTopWithOrderState,
  canonicalProjectOrderKey,
  computeDropEdge,
  computeNextOrderWatermark,
  isLeavingDragContainer,
  resolveDropTargetIndex,
  type DropTarget,
  type SidebarOrderState,
} from "@/lib/workbench/drag-reorder"
import {
  partitionSidebarSessions,
  sessionKey,
  tildePath,
  type CrossDeviceProjectGroup,
} from "@/lib/workbench/tree"

import {
  PROJECT_SESSION_PREVIEW,
  SessionStatus,
  type SidebarDragState,
} from "./shared"
import { SidebarSessionRow, type SidebarSessionRowHandlers } from "./sidebar-session-row"

export interface SidebarProjectItemSharedProps {
  isMobile: boolean
  devices: DeviceRecord[]
  deviceColors?: Record<string, string>
  excludedDeviceIds: Set<string>
  canonicalDeviceMap: Map<string, string>
  sidebarOrder: SidebarOrderState
  pinnedProjects: CrossDeviceProjectGroup[]
  duplicateProjectNames: Set<string>
  expandedProjects: Set<string>
  openProjectMenuKey: string | null
  setOpenProjectMenuKey: Dispatch<SetStateAction<string | null>>
  expandedSessionProjects: Record<string, boolean>
  setExpandedSessionProjects: Dispatch<SetStateAction<Record<string, boolean>>>
  activeSessionKey: string | null
  dragState: SidebarDragState
  setDragState: Dispatch<SetStateAction<SidebarDragState>>
  dropTarget: DropTarget | null
  setDropTarget: Dispatch<SetStateAction<DropTarget | null>>
  tunnelManager: DeviceTunnelManager | null
  isLocalDevice: (deviceId: string) => boolean
  isSharedDeviceId: (deviceId: string) => boolean
  setProjectExpanded: (projectKey: string, open: boolean) => void
  openEditProject: (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
    displayName: string
  ) => void
  ensureProjectId: (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
    insertAt?: "start" | "chronological" | "end"
  ) => Promise<string>
  updateDeviceProject: (
    deviceId: string,
    projectId: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean }
  ) => Promise<ProjectRecordView>
  commitSidebarOrder: (patch: SidebarOrderState) => void
  moveProjectInSection: (
    sectionList: readonly CrossDeviceProjectGroup[],
    fromIndex: number,
    toIndex: number,
    opts?: { isolatedDeviceId?: string }
  ) => Promise<void>
  hideProject: (project: CrossDeviceProjectGroup) => Promise<void>
  copyText: (value: string) => void
  go: (href: string) => void
  rowHandlers: SidebarSessionRowHandlers
}

export interface SidebarProjectItemProps extends SidebarProjectItemSharedProps {
  project: CrossDeviceProjectGroup
  sectionList: readonly CrossDeviceProjectGroup[]
  hideDeviceName?: boolean
  isolatedDeviceId?: string
}

export function SidebarProjectItem({
  project,
  sectionList,
  hideDeviceName,
  isolatedDeviceId,
  isMobile,
  devices,
  deviceColors,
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
  dragState,
  setDragState,
  dropTarget,
  setDropTarget,
  tunnelManager,
  isLocalDevice,
  isSharedDeviceId,
  setProjectExpanded,
  openEditProject,
  ensureProjectId,
  updateDeviceProject,
  commitSidebarOrder,
  moveProjectInSection,
  hideProject,
  copyText,
  go,
  rowHandlers,
}: SidebarProjectItemProps) {
  const { t } = useI18n()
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
    return (
      <SidebarSessionRow
        key={sessionKey(s)}
        session={s}
        showAge
        orderCtx={{
          projectKey: project.key,
          list: visibleProjectSessions,
          index: visibleIndex >= 0 ? visibleIndex : 0,
          online: project.deviceOnline,
        }}
        hideDeviceDot={Boolean(hideDeviceName)}
        {...rowHandlers}
      />
    )
  }

  const sectionPartition = sectionList.filter((g) => Boolean(g.pinned) === Boolean(project.pinned))
  const sectionPartitionIndex = sectionPartition.findIndex((g) => g.key === project.key)
  const isIsolatedDrillView = Boolean(
    isolatedDeviceId &&
      (isSharedDeviceId(isolatedDeviceId) || excludedDeviceIds.has(isolatedDeviceId))
  )
  const reorderPool = sectionPartition
  const reorderIndex = sectionPartitionIndex
  const canReorderProject = isIsolatedDrillView
    ? project.deviceOnline && !isSharedDeviceId(project.deviceId) && reorderPool.length > 1
    : reorderPool.length > 1 && !isSharedDeviceId(project.deviceId)
  const projDropKey = `proj:${project.key}`
  const projDropEdge = dropTarget?.key === projDropKey ? dropTarget.edge : null
  const isDraggingProject = dragState?.kind === "project" && dragState.projectKey === project.key

  const showDeviceDot =
    !hideDeviceName && (duplicateProjectNames.has(displayName) || Boolean(project.pinned))
  const projectDeviceDotClass = showDeviceDot
    ? resolveDeviceColor(
        project.deviceId,
        devices.find((d) => d.id === project.deviceId)?.color ?? deviceColors?.[project.deviceId]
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
                isolatedDeviceId,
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
                            isolatedDeviceId,
                          }),
                      },
                      {
                        id: "move-down",
                        label: t("projects.moveDown"),
                        icon: "arrow-down" as const,
                        disabled: reorderIndex < 0 || reorderIndex >= reorderPool.length - 1,
                        onSelect: () =>
                          void moveProjectInSection(reorderPool, reorderIndex, reorderIndex + 1, {
                            isolatedDeviceId,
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
                <DropdownMenuItem disabled={!project.deviceOnline} onClick={toggleProjectPin}>
                  {project.pinned ? <PinOffIcon /> : <PinIcon />}
                  {project.pinned ? t("projects.unpin") : t("projects.pin")}
                </DropdownMenuItem>
                {canReorderProject && (
                  <>
                    <DropdownMenuItem
                      disabled={reorderIndex <= 0}
                      onClick={() =>
                        void moveProjectInSection(reorderPool, reorderIndex, reorderIndex - 1, {
                          isolatedDeviceId,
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
                          isolatedDeviceId,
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
                <DropdownMenuItem disabled={!project.deviceOnline} onClick={() => void hideProject(project)}>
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
