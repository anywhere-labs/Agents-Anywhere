"use client"

// Unified Product Improvement Program cards for Device Settings and Global App Settings ("此应用"):
// - `DeviceTelemetryGroup`: per-device owner control via `Device.update_settings` (or `LocalAdmin.set_telemetry`
//   for the local Desktop computer even while offline), with instant optimistic feedback and full disclosure.
// - `AppTelemetryGroup`:
//     * Web browser: controls `aa.telemetry.enabled` in `localStorage` (default `true`).
//     * Desktop app: mirrors & controls the local computer's Connector setting (`bridge.connector.setTelemetry`)
//       so Desktop users have one unified switch rather than two confusing toggles.

import { useState, useSyncExternalStore } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { TelemetryLearnMoreLink } from "@/components/workbench/telemetry-disclosure"
import { useHostMirror, useHostTunnelManager } from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import {
  readWebTelemetryEnabled,
  subscribeWebTelemetryEnabled,
  writeWebTelemetryEnabled,
} from "@/lib/telemetry/client-telemetry"
import type { DeviceRecord, DeviceSettings } from "@/lib/types/v3"
import { deviceInfoCache } from "@/lib/workbench/device-info"

type TelemetryTunnelDevice = Pick<
  DeviceRecord,
  | "id"
  | "mode_hint"
  | "presence"
  | "color"
  | "ownership"
  | "owner_display_name"
  | "share_id"
  | "is_lan"
  | "lan_via_cloud"
  | "lan_relay_host_id"
  | "lan_relay_host_name"
>

const getWebEnabledServerSnapshot = () => true

export function DeviceTelemetryGroup({
  isLocal,
  online,
  device,
  tunnelManager,
  settings,
  onSettings,
  onNavigatePrivacy,
}: {
  isLocal: boolean
  online: boolean
  device: TelemetryTunnelDevice | null
  tunnelManager: DeviceTunnelManager | null
  settings: DeviceSettings | null
  onSettings: (settings: DeviceSettings) => void
  onNavigatePrivacy?: () => void
}) {
  const { t } = useI18n()
  const optionalWorkbench = useOptionalWorkbench()
  const desktopState = optionalWorkbench?.desktopState ?? null
  const refreshDesktopState = optionalWorkbench?.refreshDesktopState
  const [optimistic, setOptimistic] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)

  const bridge = isLocal && isDesktopApp() ? getDesktopBridge() : null
  const localStatus = isLocal ? desktopState?.status ?? null : null
  const envDisabled = Boolean(
    settings?.telemetry_env_disabled ?? localStatus?.telemetry_env_disabled
  )
  const persistedEnabled =
    settings?.telemetry_enabled ?? localStatus?.telemetry_enabled ?? true
  const checked = envDisabled ? false : (optimistic ?? persistedEnabled)

  const canSaveLocal = Boolean(bridge?.connector.setTelemetry)
  const canSaveRemote = Boolean(online && tunnelManager && device)
  const disabled = envDisabled || busy || (!canSaveLocal && !canSaveRemote)

  const handleToggle = async (next: boolean) => {
    if (disabled) return
    setOptimistic(next)
    setBusy(true)
    try {
      if (canSaveLocal && bridge?.connector.setTelemetry) {
        const res = await bridge.connector.setTelemetry(next)
        await refreshDesktopState?.().catch(() => undefined)
        if (settings) {
          onSettings({
            ...settings,
            telemetry_enabled: res.telemetry_enabled,
            telemetry_env_disabled: res.telemetry_env_disabled,
          })
        }
        toast.success(t(res.telemetry_enabled ? "telemetry.savedOn" : "telemetry.savedOff"))
      } else if (canSaveRemote && tunnelManager && device) {
        const updated = await tunnelManager.updateDeviceSettings(device, {
          telemetry_enabled: next,
        })
        onSettings(updated)
        toast.success(
          t((updated.telemetry_enabled ?? next) ? "telemetry.savedOn" : "telemetry.savedOff")
        )
      }
      setOptimistic(null)
    } catch (err) {
      setOptimistic(null)
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Group title={t("telemetry.sectionTitle")}>
      <Card>
        <div data-telemetry-settings="device">
          <Row
            label={t("telemetry.title")}
            hint={
              <span className="inline">
                {envDisabled ? t("telemetry.envDisabledHint") : t("telemetry.deviceHint")}{" "}
                <TelemetryLearnMoreLink onNavigatePrivacy={onNavigatePrivacy} />
              </span>
            }
          >
            <Switch
              checked={checked}
              disabled={disabled}
              aria-label={t("telemetry.title")}
              onCheckedChange={(value) => void handleToggle(Boolean(value))}
            />
          </Row>
        </div>
      </Card>
    </Group>
  )
}

export function AppTelemetryGroup({
  onNavigatePrivacy,
}: {
  onNavigatePrivacy?: () => void
}) {
  const { t } = useI18n()
  const tunnelManager = useHostTunnelManager()
  const mirrorLocalDeviceId = useHostMirror((s) => s.localDeviceId)
  const optionalWorkbench = useOptionalWorkbench()
  const desktopState = optionalWorkbench?.desktopState ?? null
  const refreshDesktopState = optionalWorkbench?.refreshDesktopState
  const desktop = isDesktopApp()
  const bridge = desktop ? getDesktopBridge() : null
  const webEnabled = useSyncExternalStore(
    subscribeWebTelemetryEnabled,
    () => readWebTelemetryEnabled(),
    getWebEnabledServerSnapshot
  )
  const [optimistic, setOptimistic] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)

  const localStatus = desktop ? desktopState?.status ?? null : null
  const envDisabled = desktop ? Boolean(localStatus?.telemetry_env_disabled) : false
  const persistedEnabled = desktop
    ? (localStatus?.telemetry_enabled ?? true)
    : webEnabled
  const checked = envDisabled ? false : (optimistic ?? persistedEnabled)

  const canSaveDesktop = Boolean(bridge?.connector.setTelemetry)
  const disabled = desktop ? envDisabled || busy || !canSaveDesktop : false

  const handleToggle = async (next: boolean) => {
    if (disabled) return
    if (!desktop) {
      writeWebTelemetryEnabled(next)
      toast.success(t(next ? "telemetry.savedOn" : "telemetry.savedOff"))
      return
    }
    if (!bridge?.connector.setTelemetry) return
    setOptimistic(next)
    setBusy(true)
    try {
      const res = await bridge.connector.setTelemetry(next)
      await refreshDesktopState?.().catch(() => undefined)
      const localDeviceId =
        mirrorLocalDeviceId ?? desktopState?.localConnection?.deviceId ?? localStatus?.device_id
      if (tunnelManager && localDeviceId) {
        const cached = deviceInfoCache.get(tunnelManager, localDeviceId)
        if (cached.settings) {
          deviceInfoCache.patchSettings(tunnelManager, localDeviceId, {
            ...cached.settings,
            telemetry_enabled: res.telemetry_enabled,
            telemetry_env_disabled: res.telemetry_env_disabled,
          })
        }
      }
      setOptimistic(null)
      toast.success(t(res.telemetry_enabled ? "telemetry.savedOn" : "telemetry.savedOff"))
    } catch (err) {
      setOptimistic(null)
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Group title={t("telemetry.sectionTitle")}>
      <Card>
        <div data-telemetry-settings="app">
          <Row
            label={t("telemetry.title")}
            hint={
              <span className="inline">
                {envDisabled
                  ? t("telemetry.envDisabledHint")
                  : t(desktop ? "telemetry.desktopHint" : "telemetry.webHint")}{" "}
                <TelemetryLearnMoreLink onNavigatePrivacy={onNavigatePrivacy} />
              </span>
            }
          >
            <Switch
              checked={checked}
              disabled={disabled}
              aria-label={t("telemetry.title")}
              onCheckedChange={(value) => void handleToggle(Boolean(value))}
            />
          </Row>
        </div>
      </Card>
    </Group>
  )
}
