"use client"

/**
 * Built-in Left Sidebar session row (`sidebar.item` key `"session"`).
 * Self-contained drag/drop reorder, context menu, and action dropdown shared across Pinned,
 * Projects, Recent, and Device Drill panes.
 *
 * Subscribes strictly to its own scalar slices (`useSidebarStore`, `useTopologySlice`,
 * `useAuthSlice`, `useConnectionSlice`) and ref-backed `useSidebarActions()` so sibling row
 * toggles, session switches, and sidebar animations incur 0 wasted renders.
 */

import Link from "next/link"
import { memo } from "react"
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
import { useSidebarActions, useSidebarStore } from "@/components/workbench/sidebar-context"
import { SessionStatus } from "@/components/workbench/sidebar-shared"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { SidebarItemSlotProps } from "@/lib/plugins/slot-contracts"
import {
  useAuthSlice,
  useConnectionSlice,
  useTopologySlice,
} from "@/lib/state/workbench-context"
import { isSharedDevice, type SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
} from "@/lib/workbench/drag-reorder"
import { shortAgo } from "@/lib/workbench/time"
import { agentLabel, deviceHref, sessionHref, sessionKey } from "@/lib/workbench/tree"

function hasIndicator(s: SessionSummary): boolean {
  return s.state === "running" || s.state === "waiting" || s.state === "error" || s.unread
}

function areSessionItemPropsEqual(
  prev: SidebarItemSlotProps,
  next: SidebarItemSlotProps,
): boolean {
  if (prev.item === next.item) return true
  if (prev.item.kind !== "session" || next.item.kind !== "session") return false
  const a = prev.item
  const b = next.item
  if (
    a.session !== b.session ||
    Boolean(a.showAge) !== Boolean(b.showAge) ||
    Boolean(a.hideDeviceDot) !== Boolean(b.hideDeviceDot)
  ) {
    return false
  }
  if (a.orderCtx === b.orderCtx) return true
  if (!a.orderCtx || !b.orderCtx) return false
  return (
    a.orderCtx.projectKey === b.orderCtx.projectKey &&
    a.orderCtx.list === b.orderCtx.list &&
    a.orderCtx.index === b.orderCtx.index &&
    a.orderCtx.online === b.orderCtx.online
  )
}

function SidebarSessionItemSlotInner({ item }: SidebarItemSlotProps) {
  const { t, locale } = useI18n()
  const actions = useSidebarActions()

  const isSession = item.kind === "session"
  const s = isSession ? item.session : null
  const orderCtx = isSession ? item.orderCtx : undefined
  const showAge = isSession ? Boolean(item.showAge) : false
  const showDeviceDot = isSession ? !item.hideDeviceDot : false

  const deviceId = s?.device_id ?? ""
  const sessId = s?.id ?? ""
  const sessKey = s ? sessionKey(s) : ""
  const href = s ? sessionHref(deviceId, sessId) : ""
  const rowDropKey = orderCtx && s ? `sess:${orderCtx.projectKey}:${sessId}` : null
  const orderProjectKey = orderCtx?.projectKey ?? null

  const rowUi = useSidebarStore((st) => ({
    isActive: Boolean(href) && st.pathname === href,
    isPinnedLocal: Boolean(sessKey) && st.pins.has(sessKey),
    dropEdge: rowDropKey && st.dropTarget?.key === rowDropKey ? st.dropTarget.edge : null,
    isDraggingRow:
      Boolean(orderProjectKey) &&
      st.dragState?.kind === "session" &&
      st.dragState.projectKey === orderProjectKey &&
      st.dragState.sessionId === sessId,
    isMobile: st.isMobile,
  }))

  const devSlice = useTopologySlice((st) => {
    const dev = st.devices.find((d) => d.id === deviceId)
    return {
      online: dev?.presence === "online",
      color: dev?.color ?? null,
      name: dev?.name ?? deviceId,
      shared: Boolean(dev && isSharedDevice(dev)),
      encHint: dev?.mode_hint === "encrypted",
    }
  })

  const prefDeviceColor = useAuthSlice((st) => st.preferences.deviceColors?.[deviceId] ?? null)
  const hasTrust = useConnectionSlice((st) => Boolean(st.deviceTrusts[deviceId]))

  if (!s) return null

  const pinned = s.pinned || rowUi.isPinnedLocal
  const encrypted = hasTrust || devSlice.encHint
  const canReorder = Boolean(
    orderCtx && orderCtx.online && !devSlice.shared && orderCtx.list.length > 1,
  )

  return (
    <SidebarMenuItem
      onContextMenu={(e) =>
        openContextMenu(e, [
          {
            id: "pin",
            label: pinned ? t("wb.unpin") : t("wb.pin"),
            icon: pinned ? "pin-off" : "pin",
            onSelect: () => actions.togglePin(s),
          },
          ...(canReorder && orderCtx
            ? [
                {
                  id: "move-up",
                  label: t("projects.moveUp"),
                  icon: "arrow-up" as const,
                  disabled: orderCtx.index === 0,
                  onSelect: () =>
                    void actions.moveSession(
                      s.device_id,
                      orderCtx.list,
                      orderCtx.index,
                      orderCtx.index - 1,
                    ),
                },
                {
                  id: "move-down",
                  label: t("projects.moveDown"),
                  icon: "arrow-down" as const,
                  disabled: orderCtx.index === orderCtx.list.length - 1,
                  onSelect: () =>
                    void actions.moveSession(
                      s.device_id,
                      orderCtx.list,
                      orderCtx.index,
                      orderCtx.index + 1,
                    ),
                },
              ]
            : []),
          {
            id: "rename",
            label: t("conv.rename"),
            icon: "pencil",
            disabled: !devSlice.online,
            onSelect: () => actions.openRenameSession(s),
          },
          {
            id: "copy-id",
            label: t("conv.copyId"),
            icon: "copy",
            onSelect: () => actions.copyText(s.id),
          },
          {
            id: "open-device",
            label: t("conv.openDevice"),
            icon: "laptop",
            onSelect: () => actions.go(deviceHref(s.device_id)),
          },
          { type: "separator" },
          {
            id: "hide",
            label: t("conv.hide"),
            icon: "eye-off",
            disabled: !devSlice.online,
            onSelect: () => void actions.hideSession(s),
          },
        ])
      }
      draggable={!rowUi.isMobile && Boolean(orderCtx?.online) && !devSlice.shared}
      onDragStart={(e) => {
        if (!orderCtx?.online) return
        e.stopPropagation()
        actions.setDragState({
          kind: "session",
          deviceId: s.device_id,
          projectKey: orderCtx.projectKey,
          sessionId: s.id,
        })
        e.dataTransfer.effectAllowed = "move"
      }}
      onDragOver={(e) => {
        const drag = actions.getDragState()
        if (
          !orderCtx ||
          !rowDropKey ||
          drag?.kind !== "session" ||
          drag.projectKey !== orderCtx.projectKey
        ) {
          return
        }
        const targetPinned = actions.isPinned(s)
        const samePartition = orderCtx.list.filter((entry) => actions.isPinned(entry) === targetPinned)
        const fromIdx = samePartition.findIndex((entry) => entry.id === drag.sessionId)
        const hoverIdx = samePartition.findIndex((entry) => entry.id === s.id)
        if (fromIdx < 0 || hoverIdx < 0) {
          actions.setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
          return
        }
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "move"
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        if (resolveDropTargetIndex(fromIdx, hoverIdx, edge) === null) {
          actions.setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
          return
        }
        actions.setDropTarget((prev) =>
          prev && prev.key === rowDropKey && prev.edge === edge ? prev : { key: rowDropKey, edge },
        )
      }}
      onDragLeave={(e) => {
        if (!rowDropKey || !isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
        actions.setDropTarget((prev) => (prev?.key === rowDropKey ? null : prev))
      }}
      onDrop={(e) => {
        const drag = actions.getDragState()
        if (!orderCtx || drag?.kind !== "session" || drag.projectKey !== orderCtx.projectKey) {
          return
        }
        const targetPinned = actions.isPinned(s)
        const samePartition = orderCtx.list.filter((entry) => actions.isPinned(entry) === targetPinned)
        const fromIdx = samePartition.findIndex((entry) => entry.id === drag.sessionId)
        const hoverIdx = samePartition.findIndex((entry) => entry.id === s.id)
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        const targetIdx = resolveDropTargetIndex(fromIdx, hoverIdx, edge)
        e.preventDefault()
        e.stopPropagation()
        actions.setDragState(null)
        actions.setDropTarget(null)
        if (targetIdx !== null) {
          void actions.moveSession(s.device_id, samePartition, fromIdx, targetIdx)
        }
      }}
      onDragEnd={() => {
        actions.setDragState(null)
        actions.setDropTarget(null)
      }}
      className={cn(
        rowUi.isDraggingRow && "opacity-45 transition-opacity motion-reduce:transition-none",
      )}
    >
      <DropInsertionLine edge={rowUi.dropEdge} placement="compact" surface="sidebar" />
      <SidebarMenuButton
        isActive={rowUi.isActive}
        render={<Link href={href} scroll={false} onClick={actions.closeOnMobile} />}
        title={`${agentLabel(s.agent)} · ${devSlice.name}`}
        className="pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8! md:group-has-data-popup-open/menu-item:pr-8!"
      >
        <span className="relative flex shrink-0 items-center">
          <AgentIcon agent={s.agent} name={agentLabel(s.agent)} className="text-muted-foreground" />
          {showDeviceDot && (
            <span
              aria-hidden
              data-slot="session-device-dot"
              title={devSlice.name}
              className={cn(
                "absolute -right-1 -bottom-0.5 size-1.5 rounded-full ring-1 ring-sidebar",
                resolveDeviceColor(s.device_id, devSlice.color ?? prefDeviceColor).dotClass,
              )}
            />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{s.title || t("wb.untitled")}</span>
        {encrypted && <LockIcon className="size-3! shrink-0 text-muted-foreground" />}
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
          <DropdownMenuItem onClick={() => actions.togglePin(s)}>
            {pinned ? <PinOffIcon /> : <PinIcon />}
            {pinned ? t("wb.unpin") : t("wb.pin")}
          </DropdownMenuItem>
          {canReorder && orderCtx && (
            <>
              <DropdownMenuItem
                disabled={orderCtx.index === 0}
                onClick={() =>
                  void actions.moveSession(
                    s.device_id,
                    orderCtx.list,
                    orderCtx.index,
                    orderCtx.index - 1,
                  )
                }
              >
                <ArrowUpIcon />
                {t("projects.moveUp")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={orderCtx.index === orderCtx.list.length - 1}
                onClick={() =>
                  void actions.moveSession(
                    s.device_id,
                    orderCtx.list,
                    orderCtx.index,
                    orderCtx.index + 1,
                  )
                }
              >
                <ArrowDownIcon />
                {t("projects.moveDown")}
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuItem disabled={!devSlice.online} onClick={() => actions.openRenameSession(s)}>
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
          <DropdownMenuItem onClick={() => actions.go(deviceHref(s.device_id))}>
            <LaptopIcon />
            {t("conv.openDevice")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!devSlice.online} onClick={() => void actions.hideSession(s)}>
            <EyeOffIcon />
            {t("conv.hide")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  )
}

export const SidebarSessionItemSlot = memo(SidebarSessionItemSlotInner, areSessionItemPropsEqual)
