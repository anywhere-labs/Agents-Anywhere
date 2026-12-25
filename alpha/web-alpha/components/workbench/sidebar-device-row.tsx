"use client"

/**
 * Built-in Left Sidebar device row (`sidebar.item` key `"device"`).
 * Handles drag/drop device reordering, drill-in / direct navigation, and device context menus.
 *
 * Subscribes strictly to its own scalar slices (`useSidebarStore`, `useTopologySlice`,
 * `useConnectionSlice`) + ref-backed `useSidebarActions()` so unrelated sidebar changes never
 * re-render device rows.
 */

import { memo } from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  CopyIcon,
  EllipsisIcon,
  LaptopIcon,
  SquarePenIcon,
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
import { DeviceProblemIcon, DeviceStatusIcon } from "@/components/workbench/device-status"
import { useSidebarActions, useSidebarStore } from "@/components/workbench/sidebar-context"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { SidebarItemSlotProps } from "@/lib/plugins/slot-contracts"
import { useConnectionSlice, useTopologySlice } from "@/lib/state/workbench-context"
import { isSharedDevice } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
} from "@/lib/workbench/drag-reorder"
import { deviceHref, isRemoteEncryptedDevice } from "@/lib/workbench/tree"

function areDeviceItemPropsEqual(
  prev: SidebarItemSlotProps,
  next: SidebarItemSlotProps,
): boolean {
  if (prev.item === next.item) return true
  if (prev.item.kind !== "device" || next.item.kind !== "device") return false
  return (
    prev.item.device === next.item.device &&
    prev.item.index === next.item.index &&
    prev.item.assistantMode === next.item.assistantMode
  )
}

function SidebarDeviceItemSlotInner({ item }: SidebarItemSlotProps) {
  const { t } = useI18n()
  const actions = useSidebarActions()

  const isDevice = item.kind === "device"
  const dev = isDevice ? item.device : null
  const devIndex = isDevice ? item.index : 0
  const drillIn = isDevice ? item.assistantMode : false
  const devId = dev?.id ?? ""
  const href = dev ? deviceHref(devId) : ""
  const devDropKey = dev ? `dev:${devId}` : null

  const rowUi = useSidebarStore((st) => ({
    isActive: Boolean(href) && st.pathname === href,
    dropEdge: devDropKey && st.dropTarget?.key === devDropKey ? st.dropTarget.edge : null,
    isDraggingDevice: Boolean(devId) && st.dragState?.kind === "device" && st.dragState.deviceId === devId,
    isMobile: st.isMobile,
  }))

  const topoSlice = useTopologySlice((st) => ({
    hasMultipleDevices: st.devices.length > 1,
    deviceCount: st.devices.length,
    isLocal: st.localDevice?.id === devId,
  }))
  const hasTrust = useConnectionSlice((st) => Boolean(st.deviceTrusts[devId]))

  if (!dev) return null

  const isLocal = Boolean(dev.is_local || topoSlice.isLocal)
  const unpaired = dev.mode_hint === "encrypted" && !isLocal && !hasTrust
  const online = dev.presence === "online"
  const remoteEnc = isRemoteEncryptedDevice(dev, {
    isLocalDevice: () => isLocal,
    hasTrust,
  })
  const isolated = remoteEnc || isSharedDevice(dev)
  const canReorderDevices = !rowUi.isMobile && topoSlice.hasMultipleDevices

  const onPick = () => {
    if (drillIn) {
      actions.openDeviceDrill(dev.id)
    } else if (isolated) {
      actions.openDeviceDrill(dev.id, href)
    } else {
      actions.go(href)
    }
  }
  const openDevicePage = () => {
    if (drillIn) {
      actions.openDeviceDrill(dev.id, href)
    } else {
      onPick()
    }
  }
  const startDeviceConversation = () => {
    const nextHref = `/new?device=${encodeURIComponent(dev.id)}`
    if (drillIn || isolated) {
      actions.openDeviceDrill(dev.id, nextHref)
    } else {
      actions.go(nextHref)
    }
  }

  return (
    <SidebarMenuItem
      draggable={canReorderDevices}
      onDragStart={(e) => {
        if (!canReorderDevices) return
        e.stopPropagation()
        actions.setDragState({ kind: "device", deviceId: dev.id })
        e.dataTransfer.effectAllowed = "move"
      }}
      onDragOver={(e) => {
        const drag = actions.getDragState()
        if (drag?.kind !== "device" || !devDropKey) return
        const fromIdx = actions.getDevices().findIndex((d) => d.id === drag.deviceId)
        if (fromIdx < 0) {
          actions.setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
          return
        }
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "move"
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        if (resolveDropTargetIndex(fromIdx, devIndex, edge) === null) {
          actions.setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
          return
        }
        actions.setDropTarget((prev) =>
          prev && prev.key === devDropKey && prev.edge === edge ? prev : { key: devDropKey, edge },
        )
      }}
      onDragLeave={(e) => {
        if (!devDropKey || !isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
        actions.setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
      }}
      onDrop={(e) => {
        const drag = actions.getDragState()
        if (drag?.kind !== "device") return
        const fromIdx = actions.getDevices().findIndex((d) => d.id === drag.deviceId)
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        const targetIdx = resolveDropTargetIndex(fromIdx, devIndex, edge)
        e.preventDefault()
        e.stopPropagation()
        actions.setDragState(null)
        actions.setDropTarget(null)
        if (targetIdx !== null) {
          actions.moveDevice(fromIdx, targetIdx)
        }
      }}
      onDragEnd={() => {
        actions.setDragState(null)
        actions.setDropTarget(null)
      }}
      className={cn(
        rowUi.isDraggingDevice && "opacity-45 transition-opacity motion-reduce:transition-none",
      )}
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
          ...(topoSlice.hasMultipleDevices
            ? [
                { type: "separator" as const },
                {
                  id: "move-up",
                  label: t("projects.moveUp"),
                  icon: "arrow-up" as const,
                  disabled: devIndex <= 0,
                  onSelect: () => actions.moveDevice(devIndex, devIndex - 1),
                },
                {
                  id: "move-down",
                  label: t("projects.moveDown"),
                  icon: "arrow-down" as const,
                  disabled: devIndex >= topoSlice.deviceCount - 1,
                  onSelect: () => actions.moveDevice(devIndex, devIndex + 1),
                },
              ]
            : []),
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
      <DropInsertionLine edge={rowUi.dropEdge} placement="compact" surface="sidebar" />
      <SidebarMenuButton
        isActive={rowUi.isActive}
        onClick={onPick}
        className={cn(
          "pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8! md:group-has-data-popup-open/menu-item:pr-8!",
          dev.presence === "offline" && "text-muted-foreground",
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
          {topoSlice.hasMultipleDevices && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={devIndex <= 0}
                onClick={() => actions.moveDevice(devIndex, devIndex - 1)}
              >
                <ArrowUpIcon />
                {t("projects.moveUp")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={devIndex >= topoSlice.deviceCount - 1}
                onClick={() => actions.moveDevice(devIndex, devIndex + 1)}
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
}

export const SidebarDeviceItemSlot = memo(SidebarDeviceItemSlotInner, areDeviceItemPropsEqual)
