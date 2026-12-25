"use client"

/**
 * Built-in Left Sidebar session row (`sidebar.item` key `"session"`).
 * Self-contained drag/drop reorder, context menu, and action dropdown shared across Pinned,
 * Projects, Recent, and Device Drill panes.
 */

import Link from "next/link"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CopyIcon,
  EllipsisIcon,
  EyeOffIcon,
  LaptopIcon,
  LockIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { DropInsertionLine } from "@/components/ui/drop-insertion-line"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SidebarMenuAction, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { useSidebarContext } from "@/components/workbench/sidebar-context"
import { SessionStatus } from "@/components/workbench/sidebar-shared"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { SidebarItemSlotProps } from "@/lib/plugins/slot-contracts"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
} from "@/lib/workbench/drag-reorder"
import { shortAgo } from "@/lib/workbench/time"
import { agentLabel, deviceHref, sessionHref } from "@/lib/workbench/tree"

function hasIndicator(s: SessionSummary): boolean {
  return s.state === "running" || s.state === "waiting" || s.state === "error" || s.unread
}

export function SidebarSessionItemSlot({ item }: SidebarItemSlotProps) {
  const { t, locale } = useI18n()
  const { devices, preferences } = useWorkbench()
  const sb = useSidebarContext()

  if (item.kind !== "session") return null

  const { session: s, showAge = false, orderCtx, hideDeviceDot } = item
  const href = sessionHref(s.device_id, s.id)
  const showDeviceDot = !hideDeviceDot
  const rowDropKey = orderCtx ? `sess:${orderCtx.projectKey}:${s.id}` : null
  const rowDropEdge = rowDropKey && sb.dropTarget?.key === rowDropKey ? sb.dropTarget.edge : null
  const isDraggingRow =
    Boolean(orderCtx) &&
    sb.dragState?.kind === "session" &&
    sb.dragState.projectKey === orderCtx?.projectKey &&
    sb.dragState.sessionId === s.id
  const devOnline = devices.find((d) => d.id === s.device_id)?.presence === "online"
  const canReorder = Boolean(
    orderCtx && orderCtx.online && !sb.isSharedDeviceId(s.device_id) && orderCtx.list.length > 1,
  )

  return (
    <SidebarMenuItem
      onContextMenu={(e) =>
        openContextMenu(e, [
          {
            id: "pin",
            label: sb.isPinned(s) ? t("wb.unpin") : t("wb.pin"),
            icon: sb.isPinned(s) ? "pin-off" : "pin",
            onSelect: () => sb.togglePin(s),
          },
          ...(canReorder && orderCtx
            ? [
                {
                  id: "move-up",
                  label: t("projects.moveUp"),
                  icon: "arrow-up" as const,
                  disabled: orderCtx.index === 0,
                  onSelect: () =>
                    void sb.moveSession(s.device_id, orderCtx.list, orderCtx.index, orderCtx.index - 1),
                },
                {
                  id: "move-down",
                  label: t("projects.moveDown"),
                  icon: "arrow-down" as const,
                  disabled: orderCtx.index === orderCtx.list.length - 1,
                  onSelect: () =>
                    void sb.moveSession(s.device_id, orderCtx.list, orderCtx.index, orderCtx.index + 1),
                },
              ]
            : []),
          {
            id: "rename",
            label: t("conv.rename"),
            icon: "pencil",
            disabled: !devOnline,
            onSelect: () => sb.openRenameSession(s),
          },
          {
            id: "copy-id",
            label: t("conv.copyId"),
            icon: "copy",
            onSelect: () => sb.copyText(s.id),
          },
          {
            id: "open-device",
            label: t("conv.openDevice"),
            icon: "laptop",
            onSelect: () => sb.go(deviceHref(s.device_id)),
          },
          { type: "separator" },
          {
            id: "hide",
            label: t("conv.hide"),
            icon: "eye-off",
            disabled: !devOnline,
            onSelect: () => void sb.hideSession(s),
          },
        ])
      }
      draggable={!sb.isMobile && Boolean(orderCtx?.online) && !sb.isSharedDeviceId(s.device_id)}
      onDragStart={(e) => {
        if (!orderCtx?.online) return
        e.stopPropagation()
        sb.setDragState({
          kind: "session",
          deviceId: s.device_id,
          projectKey: orderCtx.projectKey,
          sessionId: s.id,
        })
        e.dataTransfer.effectAllowed = "move"
      }}
      onDragOver={(e) => {
        const drag = sb.dragState
        if (
          !orderCtx ||
          !rowDropKey ||
          drag?.kind !== "session" ||
          drag.projectKey !== orderCtx.projectKey
        ) {
          return
        }
        const targetPinned = sb.isPinned(s)
        const samePartition = orderCtx.list.filter((entry) => sb.isPinned(entry) === targetPinned)
        const fromIdx = samePartition.findIndex((entry) => entry.id === drag.sessionId)
        const hoverIdx = samePartition.findIndex((entry) => entry.id === s.id)
        if (fromIdx < 0 || hoverIdx < 0) {
          sb.setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
          return
        }
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "move"
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        if (resolveDropTargetIndex(fromIdx, hoverIdx, edge) === null) {
          sb.setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
          return
        }
        sb.setDropTarget((prev) =>
          prev && prev.key === rowDropKey && prev.edge === edge ? prev : { key: rowDropKey, edge },
        )
      }}
      onDragLeave={(e) => {
        if (!rowDropKey || !isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
        sb.setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
      }}
      onDrop={(e) => {
        const drag = sb.dragState
        if (!orderCtx || drag?.kind !== "session" || drag.projectKey !== orderCtx.projectKey) {
          return
        }
        const targetPinned = sb.isPinned(s)
        const samePartition = orderCtx.list.filter((entry) => sb.isPinned(entry) === targetPinned)
        const fromIdx = samePartition.findIndex((entry) => entry.id === drag.sessionId)
        const hoverIdx = samePartition.findIndex((entry) => entry.id === s.id)
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        const targetIdx = resolveDropTargetIndex(fromIdx, hoverIdx, edge)
        e.preventDefault()
        e.stopPropagation()
        sb.setDragState(null)
        sb.setDropTarget(null)
        if (targetIdx !== null) {
          void sb.moveSession(s.device_id, samePartition, fromIdx, targetIdx)
        }
      }}
      onDragEnd={() => {
        sb.setDragState(null)
        sb.setDropTarget(null)
      }}
      className={cn(isDraggingRow && "opacity-45 transition-opacity motion-reduce:transition-none")}
    >
      <DropInsertionLine edge={rowDropEdge} placement="compact" surface="sidebar" />
      <SidebarMenuButton
        isActive={sb.pathname === href}
        render={<Link href={href} scroll={false} onClick={sb.closeOnMobile} />}
        title={`${agentLabel(s.agent)} · ${sb.deviceName(s.device_id)}`}
        className="pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8! md:group-has-data-popup-open/menu-item:pr-8!"
      >
        <span className="relative flex shrink-0 items-center">
          <AgentIcon agent={s.agent} name={agentLabel(s.agent)} className="text-muted-foreground" />
          {showDeviceDot && (
            <span
              aria-hidden
              data-slot="session-device-dot"
              title={sb.deviceName(s.device_id)}
              className={cn(
                "absolute -right-1 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar",
                resolveDeviceColor(
                  s.device_id,
                  devices.find((d) => d.id === s.device_id)?.color ??
                    preferences.deviceColors?.[s.device_id],
                ).dotClass,
              )}
            />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{s.title || t("wb.untitled")}</span>
        {sb.isEncrypted(s.device_id) && <LockIcon className="size-3! shrink-0 text-muted-foreground" />}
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
          <DropdownMenuItem onClick={() => sb.togglePin(s)}>
            {sb.isPinned(s) ? <PinOffIcon /> : <PinIcon />}
            {sb.isPinned(s) ? t("wb.unpin") : t("wb.pin")}
          </DropdownMenuItem>
          {canReorder && orderCtx && (
            <>
              <DropdownMenuItem
                disabled={orderCtx.index === 0}
                onClick={() =>
                  void sb.moveSession(s.device_id, orderCtx.list, orderCtx.index, orderCtx.index - 1)
                }
              >
                <ArrowUpIcon />
                {t("projects.moveUp")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={orderCtx.index === orderCtx.list.length - 1}
                onClick={() =>
                  void sb.moveSession(s.device_id, orderCtx.list, orderCtx.index, orderCtx.index + 1)
                }
              >
                <ArrowDownIcon />
                {t("projects.moveDown")}
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuItem disabled={!devOnline} onClick={() => sb.openRenameSession(s)}>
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
          <DropdownMenuItem onClick={() => sb.go(deviceHref(s.device_id))}>
            <LaptopIcon />
            {t("conv.openDevice")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!devOnline} onClick={() => void sb.hideSession(s)}>
            <EyeOffIcon />
            {t("conv.hide")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  )
}
