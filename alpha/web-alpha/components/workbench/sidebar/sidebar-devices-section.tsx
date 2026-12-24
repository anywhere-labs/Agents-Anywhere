"use client"

/**
 * Collapsible sidebar Devices section with flat draggable device rows, add-device menu
 * (LAN + Cloud), loading/error/empty onboarding states, and per-device context/dropdown menus.
 */

import type { Dispatch, SetStateAction } from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  CloudIcon,
  CopyIcon,
  EllipsisIcon,
  LaptopIcon,
  LoaderCircleIcon,
  PlusIcon,
  SquarePenIcon,
  WifiIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"
import { DropInsertionLine } from "@/components/ui/drop-insertion-line"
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
import { DeviceProblemIcon, DeviceStatusIcon } from "@/components/workbench/device-status"
import { DESKTOP_DOWNLOAD_URL } from "@/components/workbench/register-device-dialog"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { StoredAccountSession } from "@/lib/storage/idb"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
  type DropTarget,
} from "@/lib/workbench/drag-reorder"
import { deviceHref } from "@/lib/workbench/tree"

import { SectionHeader, type SidebarDragState } from "./shared"

export interface SidebarDevicesSectionProps {
  assistantMode: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  desktopMode: boolean
  activeAccount: StoredAccountSession | null
  pathname: string
  isMobile: boolean
  devices: DeviceRecord[]
  devicesLoaded: boolean
  meshError: string | null
  retryMesh: () => void
  dragState: SidebarDragState
  setDragState: Dispatch<SetStateAction<SidebarDragState>>
  dropTarget: DropTarget | null
  setDropTarget: Dispatch<SetStateAction<DropTarget | null>>
  isUnpairedRemote: (dev: DeviceRecord) => boolean
  isIsolatedDrill: (dev: DeviceRecord) => boolean
  openDeviceDrill: (devId: string, nextHref?: string) => void
  openRegisterDevice: (tab?: "desktop" | "cli") => void
  openAddLanDevice: () => void
  moveDevice: (fromIndex: number, toIndex: number) => void
  copyText: (value: string) => void
  go: (href: string) => void
}

export function SidebarDevicesSection({
  assistantMode,
  open,
  onOpenChange,
  desktopMode,
  activeAccount,
  pathname,
  isMobile,
  devices,
  devicesLoaded,
  meshError,
  retryMesh,
  dragState,
  setDragState,
  dropTarget,
  setDropTarget,
  isUnpairedRemote,
  isIsolatedDrill,
  openDeviceDrill,
  openRegisterDevice,
  openAddLanDevice,
  moveDevice,
  copyText,
  go,
}: SidebarDevicesSectionProps) {
  const { t } = useI18n()

  const onPickDevice = (dev: DeviceRecord) => {
    if (assistantMode) {
      openDeviceDrill(dev.id)
      return
    }
    const href = deviceHref(dev.id)
    if (isIsolatedDrill(dev)) {
      openDeviceDrill(dev.id, href)
    } else {
      go(href)
    }
  }

  return (
    <SidebarGroup>
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <SectionHeader
          label={t("shell.navDevices")}
          open={open}
          actions={
            desktopMode && activeAccount ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t("wb.addDevice")}
                      title={t("wb.addDevice")}
                      className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
                    />
                  }
                >
                  <PlusIcon className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                  <DropdownMenuItem onClick={() => openAddLanDevice()}>
                    <WifiIcon className="size-3.5" />
                    {t("lan.sidebarAddLan")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => openRegisterDevice()}>
                    <CloudIcon className="size-3.5" />
                    {t("lan.sidebarAddCloud")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : desktopMode ? (
              <button
                type="button"
                aria-label={t("lan.addDevice")}
                title={t("lan.addDevice")}
                onClick={() => openAddLanDevice()}
                className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
              >
                <PlusIcon className="size-3.5" />
              </button>
            ) : activeAccount ? (
              <button
                type="button"
                aria-label={t("wb.addDevice")}
                title={t("wb.addDevice")}
                onClick={() => openRegisterDevice()}
                className="flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
              >
                <PlusIcon className="size-3.5" />
              </button>
            ) : null
          }
        />
        <CollapsibleContent className="-mx-1 px-1">
          <SidebarGroupContent className="py-1">
            <SidebarMenu>
              {devices.length === 0 ? (
                <SidebarMenuItem>
                  {!devicesLoaded && meshError ? (
                    <div
                      role="alert"
                      className="space-y-1.5 px-3 py-1.5 text-xs leading-relaxed text-muted-foreground"
                    >
                      <p className="font-medium text-destructive">{t("devices.listLoadFailed")}</p>
                      <p className="break-words">{meshError}</p>
                      <button
                        type="button"
                        onClick={retryMesh}
                        className="font-medium text-sidebar-foreground underline decoration-border-strong underline-offset-2 transition-colors hover:decoration-sidebar-foreground"
                      >
                        {t("wb.retry")}
                      </button>
                    </div>
                  ) : !devicesLoaded ? (
                    <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                      <LoaderCircleIcon className="size-3.5 animate-spin" />
                      <span>{t("common.loading")}</span>
                    </div>
                  ) : (
                    <div className="space-y-1 px-3 py-1.5 text-xs leading-relaxed text-muted-foreground">
                      <p>{t("newConv.noDevices")}</p>
                      <p>
                        {t("newConv.connectPrefix")}
                        <a
                          href={DESKTOP_DOWNLOAD_URL}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sidebar-foreground/85 underline decoration-border-strong underline-offset-2 transition-colors hover:text-sidebar-foreground hover:decoration-sidebar-foreground"
                        >
                          {t("newConv.downloadDesktop")}
                        </a>
                        {t("newConv.connectOr")}
                        <button
                          type="button"
                          onClick={() => openRegisterDevice("cli")}
                          className="text-sidebar-foreground/85 underline decoration-border-strong underline-offset-2 transition-colors hover:text-sidebar-foreground hover:decoration-sidebar-foreground"
                        >
                          {t("newConv.cliLogin")}
                        </button>
                        {t("newConv.connectSuffix")}
                      </p>
                    </div>
                  )}
                </SidebarMenuItem>
              ) : (
                devices.map((dev, devIndex) => {
                  const href = deviceHref(dev.id)
                  const unpaired = isUnpairedRemote(dev)
                  const online = dev.presence === "online"
                  const isolated = isIsolatedDrill(dev)
                  const devDropKey = `dev:${dev.id}`
                  const devDropEdge = dropTarget?.key === devDropKey ? dropTarget.edge : null
                  const isDraggingDevice = dragState?.kind === "device" && dragState.deviceId === dev.id
                  const canReorderDevices = !isMobile && devices.length > 1
                  const openDevicePage = () => {
                    if (assistantMode) {
                      openDeviceDrill(dev.id, href)
                    } else {
                      onPickDevice(dev)
                    }
                  }
                  const startDeviceConversation = () => {
                    const nextHref = `/new?device=${encodeURIComponent(dev.id)}`
                    if (assistantMode || isolated) {
                      openDeviceDrill(dev.id, nextHref)
                    } else {
                      go(nextHref)
                    }
                  }
                  return (
                    <SidebarMenuItem
                      key={dev.id}
                      draggable={canReorderDevices}
                      onDragStart={(e) => {
                        if (!canReorderDevices) return
                        e.stopPropagation()
                        setDragState({ kind: "device", deviceId: dev.id })
                        e.dataTransfer.effectAllowed = "move"
                      }}
                      onDragOver={(e) => {
                        if (dragState?.kind !== "device") return
                        const fromIdx = devices.findIndex((d) => d.id === dragState.deviceId)
                        if (fromIdx < 0) {
                          setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
                          return
                        }
                        e.preventDefault()
                        e.stopPropagation()
                        e.dataTransfer.dropEffect = "move"
                        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
                        if (resolveDropTargetIndex(fromIdx, devIndex, edge) === null) {
                          setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
                          return
                        }
                        setDropTarget((prev) =>
                          prev && prev.key === devDropKey && prev.edge === edge
                            ? prev
                            : { key: devDropKey, edge }
                        )
                      }}
                      onDragLeave={(e) => {
                        if (!isLeavingDragContainer(e.currentTarget, e.relatedTarget)) return
                        setDropTarget((prev) => (prev?.key === devDropKey ? null : prev))
                      }}
                      onDrop={(e) => {
                        if (dragState?.kind !== "device") return
                        const fromIdx = devices.findIndex((d) => d.id === dragState.deviceId)
                        const edge = computeDropEdge(e.clientY, e.currentTarget.getBoundingClientRect())
                        const targetIdx = resolveDropTargetIndex(fromIdx, devIndex, edge)
                        e.preventDefault()
                        e.stopPropagation()
                        setDragState(null)
                        setDropTarget(null)
                        if (targetIdx !== null) {
                          moveDevice(fromIdx, targetIdx)
                        }
                      }}
                      onDragEnd={() => {
                        setDragState(null)
                        setDropTarget(null)
                      }}
                      className={cn(
                        isDraggingDevice && "opacity-45 transition-opacity motion-reduce:transition-none"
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
                          ...(devices.length > 1
                            ? [
                                { type: "separator" as const },
                                {
                                  id: "move-up",
                                  label: t("projects.moveUp"),
                                  icon: "arrow-up" as const,
                                  disabled: devIndex <= 0,
                                  onSelect: () => moveDevice(devIndex, devIndex - 1),
                                },
                                {
                                  id: "move-down",
                                  label: t("projects.moveDown"),
                                  icon: "arrow-down" as const,
                                  disabled: devIndex >= devices.length - 1,
                                  onSelect: () => moveDevice(devIndex, devIndex + 1),
                                },
                              ]
                            : []),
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
                      <DropInsertionLine edge={devDropEdge} placement="compact" surface="sidebar" />
                      <SidebarMenuButton
                        isActive={pathname === href}
                        onClick={() => onPickDevice(dev)}
                        className={cn(
                          "pr-8! md:pr-3! md:group-focus-within/menu-item:pr-8! md:group-hover/menu-item:pr-8! md:group-has-data-popup-open/menu-item:pr-8!",
                          dev.presence === "offline" && "text-muted-foreground"
                        )}
                      >
                        <DeviceStatusIcon device={dev} />
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span className="min-w-0 truncate">{dev.name || t("desktop.thisComputer")}</span>
                          <DeviceProblemIcon device={dev} />
                        </span>
                        {(assistantMode || isolated) && (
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
                                onClick={() => moveDevice(devIndex, devIndex - 1)}
                              >
                                <ArrowUpIcon />
                                {t("projects.moveUp")}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                disabled={devIndex >= devices.length - 1}
                                onClick={() => moveDevice(devIndex, devIndex + 1)}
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
                })
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        </CollapsibleContent>
      </Collapsible>
    </SidebarGroup>
  )
}
