"use client"

// Embedded `device_settings` view (`chrome.route.kind === "device_settings"`):
// Directly reuses Web's `<DeviceSettingsDialog inline />` inside a native iOS/Android sheet so
// Device Settings (General, Remote & Encryption, External Control/MCP, paired clients, rename,
// color swatches, idle sleep, sort mode, default cwd, unbind) stays 100% in sync with Web/Desktop.

import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

import type { DetailItem } from "@/components/console/detail-list"
import { useI18n } from "@/components/i18n-provider"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { DeviceSettingsDialog, type DeviceSection } from "@/components/workbench/device-settings-dialog"
import { useHostWorkspace } from "@/lib/kernel"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"
import { isLanDevice, isSharedDevice, type DeviceRecord } from "@/lib/types/v3"
import { deviceInfoCache, useDevice } from "@/lib/workbench/device-info"
import { resolveEmbedDeviceName } from "@/lib/workbench/device-sync"

function parseDeviceSection(raw?: string): DeviceSection | null {
  if (
    raw === "general" ||
    raw === "lan" ||
    raw === "encryption" ||
    raw === "permissions" ||
    raw === "sharing" ||
    raw === "plugins" ||
    raw === "hidden"
  ) {
    return raw
  }
  return null
}

function formatPlatform(platform: string): string {
  if (platform === "macos" || platform === "darwin") return "macOS"
  if (platform === "windows" || platform === "win32") return "Windows"
  if (platform === "linux") return "Linux"
  return platform
}

export default function EmbedDeviceSettingsView({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { bridge, registerDeviceRecord } = useMobileEmbed()
  const { updateDeviceAppearance } = useHostWorkspace()

  const deviceId = route.device_id ?? ""
  const encrypted = Boolean(route.encrypted)
  const paired = route.paired !== false

  const [section, setSection] = useState<DeviceSection | null>(() => parseDeviceSection(route.tab))
  const [prevRouteTab, setPrevRouteTab] = useState(route.tab)
  if (route.tab !== prevRouteTab) {
    setPrevRouteTab(route.tab)
    setSection(parseDeviceSection(route.tab))
  }

  // Signal mount to native sheet host so its loading spinner dismisses immediately.
  useEffect(() => {
    bridge.setChromeActions({ actions: [] })
  }, [bridge, deviceId])

  const { device, tunnelDevice, info, reload, tunnelManager } = useDevice(deviceId)
  const status = info.status
  const settings = info.settings

  const effectiveDevice = useMemo(() => {
    const base =
      device ??
      tunnelDevice ??
      (deviceId
        ? {
            id: deviceId,
            mode_hint: encrypted ? ("encrypted" as const) : ("normal" as const),
            presence: "online" as const,
          }
        : null)
    if (!base) return null
    const ownership = route.is_shared
      ? ("shared" as const)
      : (device?.ownership ?? ("owned" as const))
    return {
      ...base,
      ownership,
    }
  }, [device, deviceId, encrypted, route.is_shared, tunnelDevice])

  const deviceRecord = useMemo<DeviceRecord | null>(() => {
    if (!deviceId) return null
    const now = new Date().toISOString()
    return {
      ...device,
      id: deviceId,
      name: resolveEmbedDeviceName({
        settingsName: settings?.device_name,
        deviceName: device?.name,
        statusName: status?.device_name,
        hostname: status?.hostname,
        deviceId,
      }),
      platform: status?.platform ?? device?.platform ?? "macos",
      mode_hint: encrypted ? "encrypted" : "normal",
      presence: device?.presence ?? "online",
      connector_version: status?.connector_version ?? device?.connector_version ?? "",
      last_seen_at: device?.last_seen_at ?? now,
      created_at: device?.created_at ?? now,
      ...(settings?.device_color !== undefined
        ? { color: settings.device_color }
        : device?.color !== undefined
          ? { color: device.color }
          : {}),
    }
  }, [device, deviceId, encrypted, settings, status])

  useEffect(() => {
    if (!deviceRecord || !status) return
    registerDeviceRecord(deviceRecord)
  }, [deviceRecord, registerDeviceRecord, status])

  const deviceName = deviceRecord?.name ?? deviceId
  const details = useMemo<DetailItem[]>(() => {
    const items: DetailItem[] = []
    if (deviceRecord) {
      items.push({
        key: "presence",
        label: t("device.status"),
        value: deviceRecord.presence === "online" ? t("devices.online") : t("devices.offline"),
      })
    }
    if (status?.hostname) {
      items.push({ key: "host", label: t("device.hostname"), value: status.hostname })
    }
    if (status?.platform || deviceRecord?.platform) {
      const plat = status?.platform ?? deviceRecord?.platform ?? ""
      items.push({
        key: "platform",
        label: t("devices.platform"),
        value: status?.arch ? `${formatPlatform(plat)} · ${status.arch}` : formatPlatform(plat),
      })
    }
    items.push({
      key: "mode",
      label: t("devices.mode"),
      value: encrypted ? t("devices.modeEncrypted") : t("devices.modeNormal"),
    })
    const version = status?.connector_version ?? deviceRecord?.connector_version
    if (version) {
      items.push({ key: "version", label: "Connector", value: version })
    }
    return items
  }, [deviceRecord, encrypted, status, t])

  const nativeNavSection = parseDeviceSection(route.tab)
  const isShared = Boolean(route.is_shared || isSharedDevice(deviceRecord))
  const isLan = Boolean(isLanDevice(deviceRecord))

  return (
    <main
      data-embed-view="device_settings"
      className="aa-mobile-embed-settings bg-background text-foreground min-h-full w-full min-w-0"
    >
      <DeviceSettingsDialog
        open
        inline
        hideInlineHeader={nativeNavSection !== null}
        onOpenChange={(open) => {
          if (!open) bridge.navOpenPanel({ tab: "close" })
        }}
        section={section}
        onSection={setSection}
        name={deviceName}
        tunnelManager={tunnelManager}
        device={effectiveDevice}
        encrypted={encrypted}
        trust={encrypted && paired ? { device_pub: "" } : null}
        fingerprint={null}
        settings={settings}
        details={details}
        onRename={async (nextName) => {
          if (!deviceId) return
          await updateDeviceAppearance(deviceId, { name: nextName })
          void reload()
        }}
        onSettings={(next) => {
          if (tunnelManager && deviceId) {
            deviceInfoCache.patchSettings(tunnelManager, deviceId, next)
          }
        }}
        onPair={() => {
          if (deviceId) bridge.navPairDevice(deviceId)
        }}
        onUnpin={async () => {
          toast.message(t("e2ee.removePinHint"))
        }}
        onDelete={
          !isShared && !isLan && deviceId
            ? () => {
                bridge.navOpenPanel({ tab: "sign_out_device" })
              }
            : undefined
        }
        onLeftShare={() => {
          bridge.navOpenPanel({ tab: "close" })
        }}
        onOpenHostLanSettings={(hostId) => {
          bridge.navOpenDeviceSettings(hostId, "lan")
        }}
        webOrigin={route.web_origin}
      />
    </main>
  )
}
