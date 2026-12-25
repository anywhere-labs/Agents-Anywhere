"use client"

/**
 * Built-in Left Sidebar collapsible project row (`sidebar.item` key `"project"`).
 * Renders folder header, drag/drop reorder, context/dropdown actions, and virtualized child
 * sessions dispatched through `<KeyedSlot name="sidebar.item" entryKey="session" />`.
 */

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
import { useSidebarContext } from "@/components/workbench/sidebar-context"
import { PROJECT_SESSION_PREVIEW, SessionStatus } from "@/components/workbench/sidebar-shared"
import { KeyedSlot } from "@/lib/kernel"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import type { SidebarItemSlotProps } from "@/lib/plugins/slot-contracts"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
} from "@/lib/workbench/drag-reorder"
import { partitionSidebarSessions, sessionKey, tildePath } from "@/lib/workbench/tree"

export function SidebarProjectItemSlot({ item }: SidebarItemSlotProps) {
  const { t } = useI18n()
  const { devices, preferences, tunnelManager, isLocalDevice, updateDeviceProject } = useWorkbench()
  const sb = useSidebarContext()

  if (item.kind !== "project") return null

  const { project, sectionList, hideDeviceName } = item
  const isExpanded = sb.expandedProjects.has(project.key)
  const displayName =
    tildePath(project.cwd) === "~" && project.name === "~"
      ? t("newConv.homeDirectory")
      : project.name
  const containsActiveSession = project.sessions.some(
    (s) => sessionKey(s) === sb.activeSessionKey,
  )
  const showCollapsedRunningSpinner =
    !isExpanded && project.sessions.some((s) => s.state === "running")
  const menuOpen = sb.openProjectMenuKey === project.key
  const keepActionsVisible = containsActiveSession || menuOpen
  const showAllSessions = Boolean(sb.expandedSessionProjects[project.key])
  const sessionPartition = partitionSidebarSessions(project.sessions, {
    activeKey: sb.activeSessionKey,
    limit: PROJECT_SESSION_PREVIEW,
  })

  const renderProjectSessionRow = (s: SessionSummary) => {
    const fullIndex = project.sessions.findIndex((entry) => entry.id === s.id)
    return (
      <KeyedSlot
        key={sessionKey(s)}
        name="sidebar.item"
        entryKey="session"
        props={{
          item: {
            kind: "session",
            session: s,
            showAge: true,
            orderCtx: {
              projectKey: project.key,
              list: project.sessions,
              index: fullIndex >= 0 ? fullIndex : 0,
              online: project.deviceOnline,
            },
            hideDeviceDot: Boolean(hideDeviceName),
          },
        }}
      />
    )
  }

  const sectionPartition = sectionList.filter((g) => Boolean(g.pinned) === Boolean(project.pinned))
  const sectionPartitionIndex = sectionPartition.findIndex((g) => g.key === project.key)
  const samePartitionProjects = sectionPartition.filter((g) => g.deviceId === project.deviceId)
  const samePartitionIndex = samePartitionProjects.findIndex((g) => g.key === project.key)
  const isCrossDeviceSection =
    !hideDeviceName && new Set(sectionPartition.map((g) => g.deviceId)).size > 1
  const reorderPool = isCrossDeviceSection ? sectionPartition : samePartitionProjects
  const reorderIndex = isCrossDeviceSection ? sectionPartitionIndex : samePartitionIndex
  const canReorderProject = isCrossDeviceSection
    ? reorderPool.length > 1
    : project.deviceOnline && !sb.isSharedDeviceId(project.deviceId) && reorderPool.length > 1
  const projDropKey = `proj:${project.key}`
  const projDropEdge = sb.dropTarget?.key === projDropKey ? sb.dropTarget.edge : null
  const isDraggingProject =
    sb.dragState?.kind === "project" && sb.dragState.projectKey === project.key

  const showDeviceDot =
    !hideDeviceName && (sb.duplicateProjectNames.has(displayName) || Boolean(project.pinned))
  const projectDeviceDotClass = showDeviceDot
    ? resolveDeviceColor(
        project.deviceId,
        devices.find((d) => d.id === project.deviceId)?.color ??
          preferences.deviceColors?.[project.deviceId],
      ).dotClass
    : null

  const agentSummary = project.agents
    .map((a) => (a.count > 1 ? `${a.label} ×${a.count}` : a.label))
    .join(", ")

  return (
    // Plain <li> rather than SidebarMenuItem so nested session rows do not inherit group/menu-item hover.
    <li
      draggable={!sb.isMobile && canReorderProject}
      onDragStart={(e) => {
        if (!canReorderProject) return
        sb.setDragState({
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
        const drag = sb.dragState
        if (drag?.kind !== "project") return
        if (!isCrossDeviceSection && drag.deviceId !== project.deviceId) return
        const fromIdx = reorderPool.findIndex((g) => g.key === drag.projectKey)
        if (fromIdx < 0 || reorderIndex < 0) {
          sb.setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
          return
        }
        e.preventDefault()
        e.dataTransfer.dropEffect = "move"
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        if (resolveDropTargetIndex(fromIdx, reorderIndex, edge) === null) {
          sb.setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
          return
        }
        sb.setDropTarget((prev) =>
          prev && prev.key === projDropKey && prev.edge === edge ? prev : { key: projDropKey, edge },
        )
      }}
      onDragLeave={(e) => {
        if (!isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
        sb.setDropTarget((prev) => (prev?.key === projDropKey ? null : prev))
      }}
      onDrop={(e) => {
        const drag = sb.dragState
        if (drag?.kind !== "project") return
        if (!isCrossDeviceSection && drag.deviceId !== project.deviceId) return
        const fromIdx = reorderPool.findIndex((g) => g.key === drag.projectKey)
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        const targetIdx = resolveDropTargetIndex(fromIdx, reorderIndex, edge)
        e.preventDefault()
        e.stopPropagation()
        sb.setDragState(null)
        sb.setDropTarget(null)
        if (targetIdx !== null) {
          void sb.moveProjectInSection(reorderPool, fromIdx, targetIdx, {
            crossDevice: isCrossDeviceSection,
          })
        }
      }}
      onDragEnd={() => {
        sb.setDragState(null)
        sb.setDropTarget(null)
      }}
      className={cn(
        "relative",
        isDraggingProject && "opacity-45 transition-opacity motion-reduce:transition-none",
      )}
    >
      <DropInsertionLine edge={projDropEdge} placement="compact" surface="sidebar" />
      <Collapsible open={isExpanded} onOpenChange={(open) => sb.setProjectExpanded(project.key, open)}>
        <div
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
                    sb.go(
                      `/new?device=${encodeURIComponent(project.deviceId)}&cwd=${encodeURIComponent(project.cwd)}`,
                    ),
                },
                {
                  id: "rename",
                  label: t("projects.rename"),
                  icon: "pencil",
                  disabled: !project.deviceOnline,
                  onSelect: () => sb.openEditProject(project.deviceId, project, displayName),
                },
                {
                  id: "pin",
                  label: project.pinned ? t("projects.unpin") : t("projects.pin"),
                  icon: project.pinned ? "pin-off" : "pin",
                  disabled: !project.deviceOnline,
                  onSelect: () =>
                    void (async () => {
                      try {
                        const id = await sb.ensureProjectId(project.deviceId, project)
                        await updateDeviceProject(project.deviceId, id, { pinned: !project.pinned })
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
                          void sb.moveProjectInSection(reorderPool, reorderIndex, reorderIndex - 1, {
                            crossDevice: isCrossDeviceSection,
                          }),
                      },
                      {
                        id: "move-down",
                        label: t("projects.moveDown"),
                        icon: "arrow-down" as const,
                        disabled: reorderIndex < 0 || reorderIndex >= reorderPool.length - 1,
                        onSelect: () =>
                          void sb.moveProjectInSection(reorderPool, reorderIndex, reorderIndex + 1, {
                            crossDevice: isCrossDeviceSection,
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
                  onSelect: () => sb.copyText(project.cwd),
                },
                { type: "separator" },
                {
                  id: "hide",
                  label: t("projects.hide"),
                  icon: "eye-off",
                  disabled: !project.deviceOnline,
                  onSelect: () => void sb.hideProject(project),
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
                        containsActiveSession && "text-foreground",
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
              open={menuOpen}
              onOpenChange={(open) => sb.setOpenProjectMenuKey(open ? project.key : null)}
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
                  onClick={() => sb.openEditProject(project.deviceId, project, displayName)}
                >
                  <PencilIcon />
                  {t("projects.rename")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!project.deviceOnline}
                  onClick={() =>
                    void (async () => {
                      try {
                        const id = await sb.ensureProjectId(project.deviceId, project)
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
                {canReorderProject && (
                  <>
                    <DropdownMenuItem
                      disabled={reorderIndex <= 0}
                      onClick={() =>
                        void sb.moveProjectInSection(reorderPool, reorderIndex, reorderIndex - 1, {
                          crossDevice: isCrossDeviceSection,
                        })
                      }
                    >
                      <ArrowUpIcon />
                      {t("projects.moveUp")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={reorderIndex < 0 || reorderIndex >= reorderPool.length - 1}
                      onClick={() =>
                        void sb.moveProjectInSection(reorderPool, reorderIndex, reorderIndex + 1, {
                          crossDevice: isCrossDeviceSection,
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
                  onClick={() => void sb.hideProject(project)}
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
                      sb.go(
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
                          sessionKey(s) === sb.activeSessionKey ||
                          s.state === "running" ||
                          s.state === "waiting" ||
                          (sb.dragState?.kind === "session" && sb.dragState.sessionId === s.id)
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
                          sessionKey(s) === sb.activeSessionKey ||
                          s.state === "running" ||
                          s.state === "waiting" ||
                          (sb.dragState?.kind === "session" && sb.dragState.sessionId === s.id)
                        }
                        renderChunk={(chunk) => chunk.map(renderProjectSessionRow)}
                      />
                    </CollapsibleContent>
                  </Collapsible>
                )}
                {sessionPartition.overflowCount > 0 && (
                  <button
                    type="button"
                    onClick={() => sb.toggleExpandedSessionProject(project.key)}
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
    </li>
  )
}
