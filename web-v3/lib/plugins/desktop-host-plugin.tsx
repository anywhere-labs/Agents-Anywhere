"use client"

/**
 * `DesktopHostPlugin`: Cordis v4 plugin mounted ONLY when running inside Electron Desktop
 * (`window.aaDesktop` present).
 *
 * Contributes all Desktop-exclusive UI through typed Slots — zero `if (desktopMode)` clutter
 * inside `WorkbenchShell`, `SettingsDialog`, or `WorkbenchSidebar`, and automatic retraction if
 * the plugin Fiber unloads.
 */

import { useState } from "react"
import { ArrowRightIcon, QrCodeIcon, Trash2Icon } from "lucide-react"
import type { Context } from "cordis"

import { DesktopServiceProxyGroup } from "@/components/desktop/desktop-service-proxy-group"
import { DesktopSidebarTranslucencyRows } from "@/components/desktop/desktop-sidebar-translucency"
import { DesktopStartupGroup } from "@/components/desktop/desktop-startup-group"
import { DesktopUpdateFooterIndicator } from "@/components/desktop/desktop-update-provider"
import { DeviceEnrollmentDialog } from "@/components/desktop/device-enrollment-dialog"
import { FactoryResetDialog } from "@/components/desktop/factory-reset-dialog"
import { SasApprovalDialog } from "@/components/desktop/sas-approval-dialog"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { AddLanDeviceDialog } from "@/components/workbench/add-lan-device-dialog"
import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import { Row } from "@/components/workbench/settings-parts"
import { getDesktopBridge } from "@/lib/platform/desktop"
import type {
  SettingsAdvancedInterfaceRowProps,
  SettingsOnCloseProps,
  ShellOverlaysSlotProps,
  SidebarFooterIndicatorSlotProps,
  SidebarFooterOfflineActionsSlotProps,
  SidebarFooterOfflineBannerSlotProps,
} from "./slot-contracts"

// ── Shell Overlays ───────────────────────────────────────────────────────────────────────────────────────────────

function DesktopEnrollmentOverlay({
  onboardingOpen,
  signInOpen,
  settingsOpen,
  onboardingConfiguredIdentity,
}: ShellOverlaysSlotProps) {
  return (
    <DeviceEnrollmentDialog
      suppressed={onboardingOpen || signInOpen || settingsOpen}
      skipIdentityRow={onboardingConfiguredIdentity}
    />
  )
}

function DesktopSasApprovalOverlay() {
  return <SasApprovalDialog />
}

function DesktopAddLanDeviceOverlay({
  addLanDeviceOpen,
  onAddLanDeviceOpenChange,
}: ShellOverlaysSlotProps) {
  return <AddLanDeviceDialog open={addLanDeviceOpen} onOpenChange={onAddLanDeviceOpenChange} />
}

// ── Settings Contributions ───────────────────────────────────────────────────────────────────────────────────────

function DesktopServiceProxySettingsGroup({ onClose }: SettingsOnCloseProps) {
  return <DesktopServiceProxyGroup onNavigateHelp={onClose} />
}

function DesktopOnboardingReplayRow({
  onClose,
  openOnboarding,
}: SettingsAdvancedInterfaceRowProps) {
  const { t } = useI18n()
  return (
    <Row label={t("onboarding.replayTitle")} hint={t("onboarding.replayDesc")}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          onClose()
          openOnboarding()
        }}
      >
        {t("onboarding.replayAction")}
      </Button>
    </Row>
  )
}

function DesktopFactoryResetRow() {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const bridge = getDesktopBridge()
  if (!bridge?.factoryReset) return null
  return (
    <>
      <Row label={t("desktop.factoryResetTitle")} hint={t("desktop.factoryResetHint")}>
        <Button type="button" variant="destructive" size="sm" onClick={() => setOpen(true)}>
          <Trash2Icon className="size-3.5" aria-hidden="true" />
          {t("desktop.factoryResetAction")}
        </Button>
      </Row>
      <FactoryResetDialog open={open} onOpenChange={setOpen} />
    </>
  )
}

// ── Left Sidebar Footer Contributions ────────────────────────────────────────────────────────────────────────────

function DesktopUpdateIndicatorSlot({ className }: SidebarFooterIndicatorSlotProps) {
  return <DesktopUpdateFooterIndicator className={className} />
}

function DesktopContinueOnMobileBanner({
  closeOnMobile,
  openSignIn,
}: SidebarFooterOfflineBannerSlotProps) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      data-sidebar-continue-mobile=""
      onClick={() => {
        closeOnMobile()
        openSignIn()
      }}
      className="group flex w-full items-center gap-2.5 rounded-[16px] bg-sidebar-accent/70 px-3 py-2.5 text-left ring-1 ring-border/60 transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
    >
      <div className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="truncate text-sm font-medium text-sidebar-foreground">
          {t("sidebar.continueOnMobile")}
        </span>
        <span className="mt-0.5 truncate text-xs text-muted-foreground">
          {t("sidebar.continueOnMobileDesc")}
        </span>
      </div>
      <ArrowRightIcon
        className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
        aria-hidden="true"
      />
    </button>
  )
}

function DesktopOfflineLanQrAction({
  localDeviceId,
  closeOnMobile,
  navigate,
}: SidebarFooterOfflineActionsSlotProps) {
  const { t } = useI18n()
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-sidebar-lan-qr=""
            disabled={!localDeviceId}
            aria-label={t("sidebar.localDirectQr")}
            className="size-9 shrink-0 rounded-[16px] text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
            onClick={() => {
              if (!localDeviceId) return
              closeOnMobile()
              navigate(buildDeviceSettingsDeepLink(localDeviceId, "lan"))
            }}
          />
        }
      >
        <QrCodeIcon className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="top" align="end">
        {t("sidebar.localDirectQr")}
      </TooltipContent>
    </Tooltip>
  )
}

// ── Plugin Entry ─────────────────────────────────────────────────────────────────────────────────────────────────

export function DesktopHostPlugin(ctx: Context): void {
  // 1. Workbench Shell global modals
  ctx.slots.register(
    { name: "shell.overlays", id: "desktop.enrollment", order: 10 },
    DesktopEnrollmentOverlay,
  )
  ctx.slots.register(
    { name: "shell.overlays", id: "desktop.sas-approval", order: 20 },
    DesktopSasApprovalOverlay,
  )
  ctx.slots.register(
    { name: "shell.overlays", id: "desktop.add-lan-device", order: 30 },
    DesktopAddLanDeviceOverlay,
  )

  // 2. Settings dialog Desktop rows & groups
  ctx.slots.register(
    { name: "settings.general.appearance.rows", id: "desktop.sidebar-translucency", order: 10 },
    DesktopSidebarTranslucencyRows,
  )
  ctx.slots.register(
    { name: "settings.general.groups", id: "desktop.startup", order: 10 },
    DesktopStartupGroup,
  )
  ctx.slots.register(
    { name: "settings.general.groups", id: "desktop.service-proxy", order: 20 },
    DesktopServiceProxySettingsGroup,
  )
  ctx.slots.register(
    { name: "settings.advanced.interface.rows", id: "desktop.onboarding-replay", order: 10 },
    DesktopOnboardingReplayRow,
  )
  ctx.slots.register(
    { name: "settings.advanced.reset.rows", id: "desktop.factory-reset", order: 90 },
    DesktopFactoryResetRow,
  )

  // 3. Left Sidebar Desktop footer contributions
  ctx.slots.register(
    { name: "sidebar.footer.indicator", id: "desktop.update-indicator", order: 10 },
    DesktopUpdateIndicatorSlot,
  )
  ctx.slots.register(
    { name: "sidebar.footer.offline.banner", id: "desktop.continue-on-mobile", order: 10 },
    DesktopContinueOnMobileBanner,
  )
  ctx.slots.register(
    { name: "sidebar.footer.offline.actions", id: "desktop.lan-qr", order: 10 },
    DesktopOfflineLanQrAction,
  )
}

DesktopHostPlugin.inject = ["slots"] as const
