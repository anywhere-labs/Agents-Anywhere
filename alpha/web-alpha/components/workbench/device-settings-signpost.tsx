"use client"

// Cross-layer wayfinding card placed in Global Settings (⌘,) wherever users commonly look for
// per-device settings (Remote Access, End-to-End Encryption, External Tool Control / MCP, Idle Sleep).
// Closes ⌘,, routes to `/devices/<id>?settings=<tab>`, and lets the device page auto-open
// DeviceSettingsDialog on the exact target tab while cleaning the query string immediately.

import { ArrowRightIcon, LaptopIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { DeviceSection } from "@/components/workbench/device-settings-dialog"
import { shallowEqual, useHostMirror, useHostUi } from "@/lib/kernel"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

export function buildDeviceSettingsDeepLink(deviceId: string, tab: DeviceSection): string {
  return `/devices/${encodeURIComponent(deviceId)}?settings=${encodeURIComponent(tab)}`
}

export function DeviceSettingsSignpost({
  targetTab,
  title,
  description,
  actionLabel,
  onNavigate,
  className,
}: {
  targetTab: DeviceSection
  title?: string
  description: string
  actionLabel?: string
  /** Closes the global Settings dialog (⌘,) before routing to the device page. */
  onNavigate: () => void
  className?: string
}) {
  const { t } = useI18n()
  const hostUi = useHostUi()
  const { devices, localDeviceId: mirrorLocalDeviceId } = useHostMirror(
    (s) => ({ devices: s.devices, localDeviceId: s.localDeviceId }),
    shallowEqual
  )
  const desktopState = useOptionalWorkbench()?.desktopState ?? null

  const localStatus = desktopState?.status ?? null
  const localDeviceId =
    mirrorLocalDeviceId ??
    localStatus?.device_id ??
    desktopState?.localConnection?.deviceId ??
    devices.find((d) => d.is_local)?.id ??
    null
  const localDevice = localDeviceId ? (devices.find((d) => d.id === localDeviceId) ?? null) : null
  const singleDevice = !localDeviceId && devices.length === 1 ? devices[0]! : null
  const jumpDeviceId = localDeviceId ?? singleDevice?.id ?? null

  const resolvedTitle =
    title ??
    (localDeviceId
      ? t("settings.signpost.thisComputer", {
          name: localDevice?.name || localStatus?.device_name || t("desktop.thisComputer"),
        })
      : singleDevice
        ? t("settings.signpost.deviceTitle", { name: singleDevice.name })
        : t("settings.signpost.devicesFallbackTitle"))

  const resolvedActionLabel = actionLabel ?? t("settings.signpost.openDeviceSettings")

  const statusPill = localDeviceId
    ? localStatus?.online
      ? {
          dotClass: "bg-success",
          text:
            localStatus.mode === "encrypted"
              ? t("settings.signpost.statusEncrypted")
              : t("settings.signpost.statusStandard"),
        }
      : {
          dotClass: "bg-muted-foreground/60",
          text: t("settings.signpost.statusLocalOnly"),
        }
    : null

  const handleJump = () => {
    if (!jumpDeviceId) return
    onNavigate()
    hostUi.navigate({ kind: "path", href: buildDeviceSettingsDeepLink(jumpDeviceId, targetTab) })
  }

  return (
    <div
      data-slot="device-settings-signpost"
      data-target-tab={targetTab}
      className={cn(
        "flex flex-col gap-3 rounded-2xl bg-card px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between",
        className
      )}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
          <LaptopIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 break-words">{resolvedTitle}</span>
          {statusPill && (
            <Badge variant="secondary" className="shrink-0 gap-1.5 font-normal text-muted-foreground">
              <span className={cn("size-1.5 rounded-full", statusPill.dotClass)} aria-hidden="true" />
              {statusPill.text}
            </Badge>
          )}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        {!jumpDeviceId && (
          <p className="pt-0.5 text-xs leading-relaxed text-muted-foreground/85">
            {t("settings.signpost.multiDeviceHint")}
          </p>
        )}
      </div>
      {jumpDeviceId && (
        <Button type="button" variant="outline" size="sm" className="w-fit shrink-0" onClick={handleJump}>
          {resolvedActionLabel}
          <ArrowRightIcon data-icon="inline-end" className="size-3.5" aria-hidden="true" />
        </Button>
      )}
    </div>
  )
}
