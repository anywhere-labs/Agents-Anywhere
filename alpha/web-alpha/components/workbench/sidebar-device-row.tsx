"use client"

/**
 * Built-in Left Sidebar device row (`sidebar.item` key `"device"`).
 * Handles drag/drop device reordering, drill-in / direct navigation, and device context menus.
 */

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
import { DeviceProblemIcon, DeviceStatusIcon, LocalDeviceBadge } from "@/components/workbench/device-status"
import { useSidebarContext } from "@/components/workbench/sidebar-context"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { SidebarItemSlotProps } from "@/lib/plugins/slot-contracts"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
} from "@/lib/workbench/drag-reorder"
import { deviceHref } from "@/lib/workbench/tree"

export function SidebarDeviceItemSlot({ item }: SidebarItemSlotProps) {
  const { t } = useI18n()
  const { devices } = useWorkbench()
  const sb = useSidebarContext()

  if (item.kind !== "device") return null

  const { device: dev, index: devIndex, assistantMode: drillIn } = item
  const href = deviceHref(dev.id)
  const unpaired = sb.isUnpairedRemote(dev)
  const online = dev.presence === "online"
  const isolated = sb.isIsolatedDrill(dev)
  const devDropKey = `dev:${dev.id}`
  const devDropEdge = sb.dropTarget?.key === devDropKey ? sb.dropTarget.edge : null
  const isDraggingDevice = sb.dragState?.kind === "device" && sb.dragState.deviceId === dev.id
  const canReorderDevices = !sb.isMobile && devices.length > 1

  const onPick = () => {
    if (drillIn) {
      sb.openDeviceDrill(dev.id)
    } else if (isolated) {
      sb.openDeviceDrill(dev.id, href)
    } else {
      sb.go(href)
    }
  }
  const openDevicePage = () => {
    if (drillIn) {
      sb.openDeviceDrill(dev.id, href)
    } else {
      onPick()
    }
  }
  const startDeviceConversation = () => {
    const nextHref = `/new?device=${encodeURIComponent(dev.id)}`
    if (drillIn || isolated) {
      sb.openDeviceDrill(dev.id, nextHref)
    } else {
      sb.go(nextHref)
    }
  }

  return (
    <SidebarMenuItem
      draggable={canReorderDevices}
      onDragStart={(e) => {
        if (!canReorderDevices) return
        e.stopPropagation()
        sb.setDragState({ kind: "device", deviceId: dev.id })
        e.dataTransfer.effectAllowed = "move"
      }}
      onDragOver={(e) => {
        const drag = sb.dragState
        if (drag?.kind !== "device") return
        const fromIdx = devices.findIndex((d) => d.id === drag.deviceId)
        if (fromIdx < 0) {
          sb.setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
          return
        }
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "move"
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        if (resolveDropTargetIndex(fromIdx, devIndex, edge) === null) {
          sb.setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
          return
        }
        sb.setDropTarget((prev) =>
          prev && prev.key === devDropKey && prev.edge === edge ? prev : { key: devDropKey, edge },
        )
      }}
      onDragLeave={(e) => {
        if (!isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
        sb.setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
      }}
      onDrop={(e) => {
        const drag = sb.dragState
        if (drag?.kind !== "device") return
        const fromIdx = devices.findIndex((d) => d.id === drag.deviceId)
        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
        const targetIdx = resolveDropTargetIndex(fromIdx, devIndex, edge)
        e.preventDefault()
        e.stopPropagation()
        sb.setDragState(null)
        sb.setDropTarget(null)
        if (targetIdx !== null) {
          sb.moveDevice(fromIdx, targetIdx)
        }
      }}
      onDragEnd={() => {
        sb.setDragState(null)
        sb.setDropTarget(null)
      }}
      className={cn(isDraggingDevice && "opacity-45 transition-opacity motion-reduce:transition-none")}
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
          ...(devices.length > 1
            ? [
                { type: "separator" as const },
                {
                  id: "move-up",
                  label: t("projects.moveUp"),
                  icon: "arrow-up" as const,
                  disabled: devIndex <= 0,
                  onSelect: () => sb.moveDevice(devIndex, devIndex - 1),
                },
                {
                  id: "move-down",
                  label: t("projects.moveDown"),
                  icon: "arrow-down" as const,
                  disabled: devIndex >= devices.length - 1,
                  onSelect: () => sb.moveDevice(devIndex, devIndex + 1),
                },
              ]
            : []),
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
      <DropInsertionLine edge={devDropEdge} placement="compact" surface="sidebar" />
      <SidebarMenuButton
        isActive={sb.pathname === href}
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
          <LocalDeviceBadge device={dev} />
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
          {devices.length > 1 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={devIndex <= 0}
                onClick={() => sb.moveDevice(devIndex, devIndex - 1)}
              >
                <ArrowUpIcon />
                {t("projects.moveUp")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={devIndex >= devices.length - 1}
                onClick={() => sb.moveDevice(devIndex, devIndex + 1)}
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
