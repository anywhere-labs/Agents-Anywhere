"use client"

/**
 * Left Sidebar collapsible project row.
 * Renders folder header, drag/drop reorder, context/dropdown actions, and virtualized child
 * `<SidebarSessionRow />` entries directly (no per-row Slot indirection).
 *
 * Performance invariants:
 * - Zero `useWorkbench()` subscription (only fine-grained `useSidebarStore` / `useTopologySlice` /
 *   `useAuthSlice` scalars + ref-backed `useSidebarActions()`).
 * - Flat, referentially-stable props + standard React `memo` (no custom comparator).
 * - Memoized reorder pools, session index map, and lazy session partitioning (skipped when collapsed).
 */

import { memo, useCallback, useMemo } from "react"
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
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { LocalPathDropdownActions } from "@/components/workbench/local-file-actions"
import { useSidebarActions, useSidebarStore } from "@/components/workbench/sidebar-context"
import { SidebarSessionRow } from "@/components/workbench/sidebar-session-row"
import { PROJECT_SESSION_PREVIEW, SessionStatus } from "@/components/workbench/sidebar-shared"
import { openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { useAuthSlice, useTopologySlice } from "@/lib/state/workbench-context"
import { isSharedDevice, type SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
} from "@/lib/workbench/drag-reorder"
import {
  partitionSidebarSessions,
  sessionKey,
  tildePath,
  type CrossDeviceProjectGroup,
} from "@/lib/workbench/tree"

export interface SidebarProjectRowProps {
  readonly project: CrossDeviceProjectGroup
  readonly sectionList: readonly CrossDeviceProjectGroup[]
  readonly hideDeviceName?: boolean
}

export const SidebarProjectRow = memo(function SidebarProjectRow({
  project,
  sectionList,
  hideDeviceName = false,
}: SidebarProjectRowProps) {
  const { t } = useI18n()
  const actions = useSidebarActions()

  const projectKey = project.key
  const projectDeviceId = project.deviceId
  const projectCwd = project.cwd
  const projectName = project.name
  const projectPinned = Boolean(project.pinned)
  const projectOnline = Boolean(project.deviceOnline)
  const projectSessions = project.sessions

  const displayName =
    tildePath(projectCwd) === "~" && projectName === "~"
      ? t("newConv.homeDirectory")
      : projectName
  const projDropKey = `proj:${projectKey}`

  const { sessionKeySet, overflowSessionKeySet, sessionIndexById } = useMemo(() => {
    const all = new Set<string>()
    const overflow = new Set<string>()
    const indexById = new Map<string, number>()
    for (let i = 0; i < projectSessions.length; i++) {
      const s = projectSessions[i]!
      const k = sessionKey(s)
      all.add(k)
      indexById.set(s.id, i)
      if (i >= PROJECT_SESSION_PREVIEW) overflow.add(k)
    }
    return { sessionKeySet: all, overflowSessionKeySet: overflow, sessionIndexById: indexById }
  }, [projectSessions])

  const rowUi = useSidebarStore((st) => {
    const containsActiveSession = Boolean(
      st.activeSessionKey && sessionKeySet.has(st.activeSessionKey),
    )
    const overflowActiveSessionKey =
      st.activeSessionKey && overflowSessionKeySet.has(st.activeSessionKey)
        ? st.activeSessionKey
        : null
    const draggingSessionId =
      st.dragState?.kind === "session" && st.dragState.projectKey === projectKey
        ? st.dragState.sessionId
        : null
    return {
      isExpanded: Boolean(projectKey) && st.expandedProjects.has(projectKey),
      menuOpen: Boolean(projectKey) && st.openProjectMenuKey === projectKey,
      showAllSessions: Boolean(projectKey && st.expandedSessionProjects[projectKey]),
      containsActiveSession,
      overflowActiveSessionKey,
      dropEdge: projDropKey && st.dropTarget?.key === projDropKey ? st.dropTarget.edge : null,
      isDraggingProject:
        Boolean(projectKey) &&
        st.dragState?.kind === "project" &&
        st.dragState.projectKey === projectKey,
      draggingSessionId,
      isMobile: st.isMobile,
      isDuplicateName: st.duplicateProjectNames.has(displayName),
    }
  })

  const devSlice = useTopologySlice((st) => {
    const dev = st.devices.find((d) => d.id === projectDeviceId)
    return {
      color: dev?.color ?? null,
      shared: Boolean(dev && isSharedDevice(dev)),
    }
  })
  const prefDeviceColor = useAuthSlice((st) => st.preferences.deviceColors?.[projectDeviceId] ?? null)

  const reorderMeta = useMemo(() => {
    const sectionPartition = sectionList.filter((g) => Boolean(g.pinned) === projectPinned)
    const sectionPartitionIndex = sectionPartition.findIndex((g) => g.key === projectKey)
    const samePartitionProjects = sectionPartition.filter((g) => g.deviceId === projectDeviceId)
    const samePartitionIndex = samePartitionProjects.findIndex((g) => g.key === projectKey)
    const distinctDevices = new Set<string>()
    for (const g of sectionPartition) distinctDevices.add(g.deviceId)
    const isCrossDeviceSection = !hideDeviceName && distinctDevices.size > 1
    const reorderPool = isCrossDeviceSection ? sectionPartition : samePartitionProjects
    const reorderIndex = isCrossDeviceSection ? sectionPartitionIndex : samePartitionIndex
    const canReorderProject = isCrossDeviceSection
      ? reorderPool.length > 1
      : projectOnline && !devSlice.shared && reorderPool.length > 1
    return { isCrossDeviceSection, reorderPool, reorderIndex, canReorderProject }
  }, [
    devSlice.shared,
    hideDeviceName,
    projectDeviceId,
    projectKey,
    projectOnline,
    projectPinned,
    sectionList,
  ])

  const sessionPartition = useMemo(() => {
    if (!rowUi.isExpanded) return null
    return partitionSidebarSessions(projectSessions, {
      activeKey: rowUi.overflowActiveSessionKey,
      limit: PROJECT_SESSION_PREVIEW,
    })
  }, [projectSessions, rowUi.isExpanded, rowUi.overflowActiveSessionKey])

  const renderSessionRow = useCallback(
    (s: SessionSummary) => (
      <SidebarSessionRow
        key={sessionKey(s)}
        session={s}
        showAge
        orderProjectKey={projectKey}
        orderList={projectSessions}
        orderIndex={sessionIndexById.get(s.id)}
        orderOnline={projectOnline}
        hideDeviceDot={hideDeviceName}
      />
    ),
    [hideDeviceName, projectKey, projectOnline, projectSessions, sessionIndexById],
  )

  const renderChunk = useCallback(
    (chunk: readonly SessionSummary[]) => chunk.map(renderSessionRow),
    [renderSessionRow],
  )

  const isSessionItemPinned = useCallback(
    (s: SessionSummary) =>
      sessionKey(s) === rowUi.overflowActiveSessionKey ||
      s.state === "running" ||
      s.state === "waiting" ||
      rowUi.draggingSessionId === s.id,
    [rowUi.draggingSessionId, rowUi.overflowActiveSessionKey],
  )

  const showCollapsedRunningSpinner =
    !rowUi.isExpanded && project.sessions.some((s) => s.state === "running")
  const keepActionsVisible = rowUi.containsActiveSession || rowUi.menuOpen
  const { isCrossDeviceSection, reorderPool, reorderIndex, canReorderProject } = reorderMeta

  const showDeviceDot = !hideDeviceName && (rowUi.isDuplicateName || projectPinned)
  const projectDeviceDotClass = showDeviceDot
    ? resolveDeviceColor(project.deviceId, devSlice.color ?? prefDeviceColor).dotClass
    : null

  const agentSummary = project.agents
    .map((a) => (a.count > 1 ? `${a.label} ×${a.count}` : a.label))
    .join(", ")

  return (
    // Plain <li> rather than SidebarMenuItem so nested session rows do not inherit group/menu-item hover.
    <li
      draggable={!rowUi.isMobile && canReorderProject}
      onDragStart={(e) => {
        if (!canReorderProject) return
        actions.setDragState({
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
        const drag = actions.getDragState()
        if (drag?.kind !== "project" || !projDropKey) return
        if (!isCrossDeviceSection && drag.deviceId !== project.deviceId) return
        const fromIdx = reorderPool.findIndex((g) => g.key === drag.projectKey)
        if (fromIdx < 0 || reorderIndex < 0) {
          actions.setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
          return
        }
        e.preventDefault()
        e.dataTransfer.dropEffect = "move"
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        if (resolveDropTargetIndex(fromIdx, reorderIndex, edge) === null) {
          actions.setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
          return
        }
        actions.setDropTarget((prev) =>
          prev && prev.key === projDropKey && prev.edge === edge ? prev : { key: projDropKey, edge },
        )
      }}
      onDragLeave={(e) => {
        if (!projDropKey || !isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
        actions.setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
      }}
      onDrop={(e) => {
        const drag = actions.getDragState()
        if (drag?.kind !== "project") return
        if (!isCrossDeviceSection && drag.deviceId !== project.deviceId) return
        const fromIdx = reorderPool.findIndex((g) => g.key === drag.projectKey)
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        const targetIdx = resolveDropTargetIndex(fromIdx, reorderIndex, edge)
        e.preventDefault()
        e.stopPropagation()
        actions.setDragState(null)
        actions.setDropTarget(null)
        if (targetIdx !== null) {
          void actions.moveProjectInSection(reorderPool, fromIdx, targetIdx, {
            crossDevice: isCrossDeviceSection,
          })
        }
      }}
      onDragEnd={() => {
        actions.setDragState(null)
        actions.setDropTarget(null)
      }}
      className={cn(
        "relative",
        rowUi.isDraggingProject && "opacity-45 transition-opacity motion-reduce:transition-none",
      )}
    >
      <DropInsertionLine edge={rowUi.dropEdge} placement="compact" surface="sidebar" />
      <Collapsible
        open={rowUi.isExpanded}
        onOpenChange={(open) => actions.setProjectExpanded(project.key, open)}
      >
        <div
          className="group/project relative flex items-center"
          onContextMenu={(e) => {
            const isLocalProject = actions.isDesktopLocalProject(project.deviceId)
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
                    actions.go(
                      `/new?device=${encodeURIComponent(project.deviceId)}&cwd=${encodeURIComponent(project.cwd)}`,
                    ),
                },
                {
                  id: "rename",
                  label: t("projects.rename"),
                  icon: "pencil",
                  disabled: !project.deviceOnline,
                  onSelect: () => actions.openEditProject(project.deviceId, project, displayName),
                },
                {
                  id: "pin",
                  label: project.pinned ? t("projects.unpin") : t("projects.pin"),
                  icon: project.pinned ? "pin-off" : "pin",
                  disabled: !project.deviceOnline,
                  onSelect: () =>
                    void (async () => {
                      try {
                        const id = await actions.ensureProjectId(project.deviceId, project)
                        await actions.updateDeviceProject(project.deviceId, id, {
                          pinned: !project.pinned,
                        })
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : String(err))
                      }
                    })(),
                },
                ...(canReorderProject
                  ? [
                      {
                        id: "move-up",
                        label: t("projects.moveUp"),
                        icon: "arrow-up" as const,
                        disabled: reorderIndex <= 0,
                        onSelect: () =>
                          void actions.moveProjectInSection(
                            reorderPool,
                            reorderIndex,
                            reorderIndex - 1,
                            { crossDevice: isCrossDeviceSection },
                          ),
                      },
                      {
                        id: "move-down",
                        label: t("projects.moveDown"),
                        icon: "arrow-down" as const,
                        disabled: reorderIndex < 0 || reorderIndex >= reorderPool.length - 1,
                        onSelect: () =>
                          void actions.moveProjectInSection(
                            reorderPool,
                            reorderIndex,
                            reorderIndex + 1,
                            { crossDevice: isCrossDeviceSection },
                          ),
                      },
                    ]
                  : []),
                ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
                { type: "separator" },
                {
                  id: "copy-path",
                  label: t("panel.copyPath"),
                  icon: "copy",
                  onSelect: () => actions.copyText(project.cwd),
                },
                { type: "separator" },
                {
                  id: "hide",
                  label: t("projects.hide"),
                  icon: "eye-off",
                  disabled: !project.deviceOnline,
                  onSelect: () => void actions.hideProject(project),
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
                        rowUi.menuOpen && "bg-sidebar-accent text-sidebar-accent-foreground",
                        keepActionsVisible && "pr-15",
                        rowUi.containsActiveSession && "text-foreground",
                      )}
                    />
                  }
                />
              }
            >
              <span className="relative flex shrink-0 items-center">
                {rowUi.isExpanded ? <FolderOpenIcon /> : <FolderIcon />}
                {showDeviceDot && projectDeviceDotClass && (
                  <span
                    aria-hidden
                    data-slot="project-device-dot"
                    title={project.deviceName}
                    className={cn(
                      "absolute -right-1 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar",
                      projectDeviceDotClass,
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
                    !keepActionsVisible &&
                      "group-hover/project:hidden group-focus-within/project:hidden",
                  )}
                >
                  <SessionStatus state="running" unread={false} />
                </span>
              )}
            </TooltipTrigger>
            <TooltipContent side="right" className="max-w-64">
              <div className="flex flex-col gap-0.5">
                <span className="truncate font-medium">{project.deviceName}</span>
                <span className="break-all font-mono text-xs opacity-80">
                  {tildePath(project.cwd)}
                </span>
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
              keepActionsVisible && "pointer-events-auto opacity-100",
            )}
          >
            <DropdownMenu
              open={rowUi.menuOpen}
              onOpenChange={(open) => actions.setOpenProjectMenuKey(open ? project.key : null)}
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
                  onClick={() => actions.openEditProject(project.deviceId, project, displayName)}
                >
                  <PencilIcon />
                  {t("projects.rename")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!project.deviceOnline}
                  onClick={() =>
                    void (async () => {
                      try {
                        const id = await actions.ensureProjectId(project.deviceId, project)
                        await actions.updateDeviceProject(project.deviceId, id, {
                          pinned: !project.pinned,
                        })
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : String(err))
                      }
                    })()
                  }
                >
                  {project.pinned ? <PinOffIcon /> : <PinIcon />}
                  {project.pinned ? t("projects.unpin") : t("projects.pin")}
                </DropdownMenuItem>
                {canReorderProject && (
                  <>
                    <DropdownMenuItem
                      disabled={reorderIndex <= 0}
                      onClick={() =>
                        void actions.moveProjectInSection(
                          reorderPool,
                          reorderIndex,
                          reorderIndex - 1,
                          { crossDevice: isCrossDeviceSection },
                        )
                      }
                    >
                      <ArrowUpIcon />
                      {t("projects.moveUp")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={reorderIndex < 0 || reorderIndex >= reorderPool.length - 1}
                      onClick={() =>
                        void actions.moveProjectInSection(
                          reorderPool,
                          reorderIndex,
                          reorderIndex + 1,
                          { crossDevice: isCrossDeviceSection },
                        )
                      }
                    >
                      <ArrowDownIcon />
                      {t("projects.moveDown")}
                    </DropdownMenuItem>
                  </>
                )}
                {actions.isDesktopLocalProject(project.deviceId) && (
                  <LocalPathDropdownActions path={project.cwd} kind="folder" />
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={!project.deviceOnline}
                  onClick={() => void actions.hideProject(project)}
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
                      actions.go(
                        `/new?device=${encodeURIComponent(project.deviceId)}&cwd=${encodeURIComponent(project.cwd)}`,
                      )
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
          {sessionPartition && (
            <div className="py-1 pl-3">
              {project.sessions.length === 0 ? (
                <SidebarMenu>
                  <SidebarMenuItem>
                    <p className="px-2.5 py-1 text-xs text-muted-foreground">
                      {t("projects.emptySessions")}
                    </p>
                  </SidebarMenuItem>
                </SidebarMenu>
              ) : (
                <>
                  <SidebarMenu>{sessionPartition.head.map(renderSessionRow)}</SidebarMenu>
                  {sessionPartition.beforeActive.length > 0 && (
                    <Collapsible open={rowUi.showAllSessions}>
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
                          isItemPinned={isSessionItemPinned}
                          renderChunk={renderChunk}
                        />
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                  {sessionPartition.activeOverflow && (
                    <SidebarMenu className="pt-1">
                      {renderSessionRow(sessionPartition.activeOverflow)}
                    </SidebarMenu>
                  )}
                  {sessionPartition.afterActive.length > 0 && (
                    <Collapsible open={rowUi.showAllSessions}>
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
                          isItemPinned={isSessionItemPinned}
                          renderChunk={renderChunk}
                        />
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                  {sessionPartition.overflowCount > 0 && (
                    <button
                      type="button"
                      onClick={() => actions.toggleExpandedSessionProject(project.key)}
                      className="mt-1 w-full rounded-full px-3 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                    >
                      {rowUi.showAllSessions
                        ? t("projects.showFewerSessions")
                        : t("projects.showMoreSessions", { count: sessionPartition.overflowCount })}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </CollapsibleContent>
      </Collapsible>
    </li>
  )
})
