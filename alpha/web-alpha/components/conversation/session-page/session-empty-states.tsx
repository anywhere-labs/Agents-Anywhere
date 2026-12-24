"use client"

/**
 * Full-pane empty, unavailable, and terminal error states for the session workspace page.
 */
import { LaptopIcon, LoaderCircleIcon, LockIcon, RefreshCwIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { isDesktopApp } from "@/lib/platform/desktop"
import { cn } from "@/lib/utils"
import { tildePath } from "@/lib/workbench/tree"

import type { SessionConnectError } from "./types"

export interface SessionDeviceUnavailableProps {
  devicesLoaded: boolean
  meshError: string | null
  isMobile: boolean
  sidebarCollapsed: boolean
  onRetryMesh: () => void
  onBackToWorkbench: () => void
}

/** Full-pane state rendered when the route's target device is still loading or unavailable. */
export function SessionDeviceUnavailable({
  devicesLoaded,
  meshError,
  isMobile,
  sidebarCollapsed,
  onRetryMesh,
  onBackToWorkbench,
}: SessionDeviceUnavailableProps) {
  const { t } = useI18n()

  if (!devicesLoaded) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <header
          className={cn(
            "desktop-drag desktop-win-header-end flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4",
            (isMobile || sidebarCollapsed) && "desktop-mac-collapsed-clearance"
          )}
        >
          <SidebarReopen />
        </header>
        {meshError ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 pb-14 text-center">
            <p className="text-base font-semibold text-foreground">{t("devices.listLoadFailed")}</p>
            <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">{meshError}</p>
            <div className="mt-5 flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={onRetryMesh}>
                <RefreshCwIcon className="size-3.5" />
                {t("wb.retry")}
              </Button>
              <Button size="sm" variant="ghost" onClick={onBackToWorkbench}>
                {t("conv.backToWorkbench")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <LoaderCircleIcon className="size-4 animate-spin" />
            <span>{t("common.loading")}</span>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <header
        className={cn(
          "desktop-drag desktop-win-header-end flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4",
          (isMobile || sidebarCollapsed) && "desktop-mac-collapsed-clearance"
        )}
      >
        <SidebarReopen />
      </header>
      <div className="flex flex-1 flex-col items-center justify-center px-6 pb-14 text-center">
        <LaptopIcon className="size-8 stroke-[1.5] text-muted-foreground" />
        <h2 className="mt-4 text-base font-semibold text-foreground">
          {t("conv.deviceUnavailableTitle")}
        </h2>
        <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
          {t("conv.deviceUnavailableDesc")}
        </p>
        <Button size="sm" className="mt-5" onClick={onBackToWorkbench}>
          {t("conv.backToWorkbench")}
        </Button>
      </div>
    </div>
  )
}

export interface SessionBlockingErrorStateProps {
  connectError: SessionConnectError | null
  hasMessages: boolean
  noMessages: boolean
  connecting: boolean
  loadFailed: boolean
  loadError?: string
  canNormalFallback: boolean
  onOpenPair: () => void
  onNormalFallback: () => void
  onRefresh: () => void
}

/**
 * Full-pane blocking error state shown instead of the thread when the session requires pairing,
 * fails to connect before any messages load, or fails initial history loading.
 */
export function SessionBlockingErrorState({
  connectError,
  hasMessages,
  noMessages,
  connecting,
  loadFailed,
  loadError,
  canNormalFallback,
  onOpenPair,
  onNormalFallback,
  onRefresh,
}: SessionBlockingErrorStateProps) {
  const { t } = useI18n()

  if (connectError?.code === "e2e_not_paired" || connectError?.code === "tunnel_revoked") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
        <LockIcon className="size-8 stroke-[1.5] text-warning" />
        <h2 className="mt-4 text-base font-semibold text-foreground">{t("devices.unpaired")}</h2>
        <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">{t("devices.unpairedHint")}</p>
        <Button size="sm" className="mt-5" onClick={onOpenPair}>{t("devices.pair")}</Button>
      </div>
    )
  }

  if (connectError && !hasMessages) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
        <p className="max-w-md text-sm font-medium text-foreground">
          {connectError.code === "e2e_required_locally"
            ? t(isDesktopApp() ? "devices.locallyLockedErrorDesktop" : "devices.locallyLockedError")
            : connectError.message}
        </p>
        {connectError.code === "e2e_required_locally" && canNormalFallback ? (
          <Button variant="outline" size="sm" className="mt-4" onClick={onNormalFallback}>
            {t("devices.normalFallbackAction")}
          </Button>
        ) : (
          <Button variant="outline" size="sm" className="mt-4" onClick={onRefresh}>
            <RefreshCwIcon className="size-3.5" />
            {t("common.refresh")}
          </Button>
        )}
      </div>
    )
  }

  if (!connecting && loadFailed && noMessages) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
        <p className="text-base font-semibold text-foreground">{t("conv.loadFailedTitle")}</p>
        <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
          {t("conv.loadFailedHint", { error: loadError ?? t("conv.loadFailedUnknown") })}
        </p>
        <Button variant="outline" size="sm" className="mt-5" onClick={onRefresh}>
          <RefreshCwIcon className="size-3.5" />
          {t("common.refresh")}
        </Button>
      </div>
    )
  }

  return null
}

/** Centered empty-conversation greeting displayed above the centered composer before the first turn. */
export function SessionEmptyGreeting({
  agentName,
  cwd,
  deviceName,
}: {
  agentName: string
  cwd?: string
  deviceName: string
}) {
  const { t } = useI18n()
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-end px-6 pt-16 pb-8 text-center">
      <p className="font-heading text-2xl font-semibold tracking-tight text-foreground">{t("conv.emptyTitle")}</p>
      <p className="mt-2 max-w-md text-sm text-muted-foreground">
        {t("conv.emptyHint", {
          agent: agentName || "Agent",
          cwd: cwd ? tildePath(cwd) : "~",
          device: deviceName,
        })}
      </p>
    </div>
  )
}
