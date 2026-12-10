"use client"

// Embedded `device` view (`chrome.route.kind === "device"`):
// Directly reuses `DeviceAgents`, `DeviceLogsPanel`, `DevicePreviewsPanel`, `FileBrowser`,
// `TerminalsPanel`, and `DeviceSettingsDialog` underneath the native Liquid Glass top bar
// (no Web top bar, no left drawer, declarative `chrome.actions` for top-right glass buttons).

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import type { DetailItem } from "@/components/console/detail-list"
import { useI18n } from "@/components/i18n-provider"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { TerminalsPanel } from "@/components/terminal/terminals-panel"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { DeviceAgents } from "@/components/workbench/device-agents"
import { DeviceLogsPanel } from "@/components/workbench/device-logs-panel"
import { DevicePreviewsPanel } from "@/components/workbench/device-previews-panel"
import {
  DeviceSettingsDialog,
  type DeviceSection,
} from "@/components/workbench/device-settings-dialog"
import { FileBrowser } from "@/components/workbench/file-browser"
import { DriveTransfersProvider } from "@/lib/drive/transfers-context"
import type { BridgeRoute, NativeBarAction } from "@/lib/mobile-embed/protocol"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord, DeviceSettings } from "@/lib/types/v3"
import { isInstalled, type ListedAgent } from "@/lib/workbench/agents"
import { useDevice } from "@/lib/workbench/device-info"
import { formatSize } from "@/lib/workbench/time"
import { agentLabel } from "@/lib/workbench/tree"
import { useDeviceAgents } from "@/lib/workbench/use-device-agents"

const DEVICE_TABS = ["overview", "files", "terminals", "previews", "logs"] as const
type DeviceTab = (typeof DEVICE_TABS)[number]

function resolveDeviceTab(raw?: string): DeviceTab {
  if (!raw) return "overview"
  if (raw === "agents") return "overview"
  if ((DEVICE_TABS as readonly string[]).includes(raw)) return raw as DeviceTab
  return "overview"
}

function formatPlatform(platform: string): string {
  if (platform === "macos" || platform === "darwin") return "macOS"
  if (platform === "windows" || platform === "win32") return "Windows"
  if (platform === "linux") return "Linux"
  return platform
}

function formatUptime(seconds: number, zh: boolean): string {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (zh) return d ? `${d} 天 ${h} 小时` : h ? `${h} 小时 ${m} 分钟` : `${m} 分钟`
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`
}

function EmbedDeviceContent({ route }: { route: BridgeRoute }) {
  const { t, locale } = useI18n()
  const { bridge, registerDeviceRecord } = useMobileEmbed()
  const { updateDeviceAppearance } = useWorkbench()

  const deviceId = route.device_id ?? ""
  const encrypted = Boolean(route.encrypted)

  const [tab, setTab] = useState<DeviceTab>(() => resolveDeviceTab(route.tab))
  const [settingsOpen, setSettingsOpen] = useState(() => route.tab === "security")
  const [settingsSection, setSettingsSection] = useState<DeviceSection | null>(() =>
    route.tab === "security" ? "encryption" : null
  )
  const [prevRouteTab, setPrevRouteTab] = useState(route.tab)
  const [openNewTerminal, setOpenNewTerminal] = useState(false)
  const [refreshingAgents, setRefreshingAgents] = useState(false)

  if (route.tab !== prevRouteTab) {
    setPrevRouteTab(route.tab)
    if (route.tab === "security") {
      setSettingsSection("encryption")
      setSettingsOpen(true)
    } else if (route.tab) {
      setTab(resolveDeviceTab(route.tab))
    }
  }

  const { device, tunnelDevice, info, reload, tunnelManager } = useDevice(deviceId)
  const status = info.status
  const [localSettings, setLocalSettings] = useState<DeviceSettings | null>(null)
  const settings = localSettings ?? info.settings
  const online = (device?.presence ?? "online") === "online"

  // Enrich synthetic device record with live `Device/info` metadata once loaded.
  useEffect(() => {
    if (!deviceId || !status) return
    const now = new Date().toISOString()
    const record: DeviceRecord = {
      id: deviceId,
      name: settings?.device_name || status.hostname || device?.name || deviceId,
      platform: status.platform,
      mode_hint: encrypted ? "encrypted" : "normal",
      presence: "online",
      connector_version: status.connector_version,
      last_seen_at: now,
      created_at: device?.created_at ?? now,
      ...(settings?.device_color !== undefined ? { color: settings.device_color } : {}),
    }
    registerDeviceRecord(record)
  }, [
    device?.created_at,
    device?.name,
    deviceId,
    encrypted,
    registerDeviceRecord,
    settings?.device_color,
    settings?.device_name,
    status,
  ])

  const deviceAgents = useDeviceAgents({
    tunnelManager,
    device: tunnelDevice,
    deviceId,
    shown: tab === "overview" && Boolean(deviceId),
    onNews: ({ kind, entry }) =>
      kind === "installed"
        ? toast.success(t("install.done", { agent: entry.name }))
        : toast.error(t("install.failedToast", { agent: entry.name })),
  })

  const agents = useMemo<ListedAgent[]>(() => {
    if (deviceAgents.entries && deviceAgents.managed) {
      return deviceAgents.entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        entry,
        installed: isInstalled(entry),
        enabled: entry.enabled,
        running: entry.running > 0,
        count: entry.sessions ?? 0,
      }))
    }
    return (status?.runtimes ?? []).map((r) => ({
      id: r.id,
      name: agentLabel(r.id, status?.runtimes),
      entry: null,
      installed: true,
      enabled: true,
      running: false,
      count: 0,
    }))
  }, [deviceAgents.entries, deviceAgents.managed, status?.runtimes])

  const details = useMemo<DetailItem[]>(() => {
    const items: DetailItem[] = [
      {
        key: "presence",
        label: t("device.status"),
        value: online ? t("devices.online") : t("devices.offline"),
      },
      { key: "host", label: t("device.hostname"), value: status?.hostname ?? "—" },
      {
        key: "platform",
        label: t("devices.platform"),
        value: status ? `${formatPlatform(status.platform)} · ${status.arch}` : "—",
      },
      {
        key: "mode",
        label: t("devices.mode"),
        value: encrypted ? t("devices.modeEncrypted") : t("devices.modeNormal"),
      },
      { key: "version", label: "Connector", value: status?.connector_version ?? "—" },
    ]
    if (status) {
      items.push({
        key: "uptime",
        label: t("device.uptime"),
        value: formatUptime(status.uptime_seconds, locale === "zh-CN"),
      })
    }
    if (settings) {
      items.push({
        key: "rpc",
        label: t("device.rpcCap"),
        value: formatSize(settings.max_rpc_file_bytes),
      })
    }
    return items
  }, [encrypted, locale, online, settings, status, t])

  const refreshAll = useCallback(() => {
    setRefreshingAgents(true)
    void Promise.allSettled([reload(), deviceAgents.search()]).finally(() => {
      setRefreshingAgents(false)
    })
  }, [deviceAgents, reload])

  // Declare top-right actions to native Liquid Glass bar based on active sub-tab.
  const actionsRef = useRef({ refreshAll })
  useEffect(() => {
    actionsRef.current = { refreshAll }
  })

  useEffect(() => {
    const title = settings?.device_name || status?.hostname || device?.name || deviceId
    const actions: NativeBarAction[] = []
    if (tab === "terminals") {
      actions.push({
        id: "device.new_terminal",
        label: t("devices.createTerminal"),
        symbol: "terminal",
      })
    } else {
      actions.push({
        id: "device.refresh",
        label: t("common.refresh"),
        symbol: "arrow.clockwise",
        disabled: info.loading || refreshingAgents,
      })
    }
    actions.push({
      id: "device.settings",
      label: t("device.settings"),
      symbol: "gearshape",
    })
    bridge.setChromeActions({
      title,
      subtitle: status ? `${formatPlatform(status.platform)} · ${status.arch}` : undefined,
      actions,
    })
  }, [
    bridge,
    device?.name,
    deviceId,
    info.loading,
    refreshingAgents,
    settings?.device_name,
    status,
    t,
    tab,
  ])

  useEffect(() => {
    return bridge.on("chrome.action_trigger", (msg) => {
      if (msg.action_id === "device.refresh") {
        actionsRef.current.refreshAll()
      } else if (msg.action_id === "device.settings") {
        setSettingsOpen(true)
      } else if (msg.action_id === "device.new_terminal") {
        setTab("terminals")
        setOpenNewTerminal(true)
      }
    })
  }, [bridge])

  const effectiveDevice = useMemo(
    () =>
      tunnelDevice ??
      (deviceId
        ? {
            id: deviceId,
            mode_hint: encrypted ? ("encrypted" as const) : ("normal" as const),
            presence: "online" as const,
          }
        : null),
    [deviceId, encrypted, tunnelDevice]
  )

  return (
    <main
      data-embed-view="device"
      className="aa-mobile-embed-root mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 py-3"
    >
      <Tabs
        value={tab}
        onValueChange={(next) => {
          bridge.haptic("selection")
          setTab(resolveDeviceTab(next))
        }}
        className="flex flex-1 flex-col gap-4"
      >
        <TabsList variant="pill" scrollable aria-label={t("device.agents")}>
          <TabsTrigger value="overview">{t("devices.tabOverview")}</TabsTrigger>
          <TabsTrigger value="files">{t("devices.tabFiles")}</TabsTrigger>
          <TabsTrigger value="terminals">{t("devices.tabTerminals")}</TabsTrigger>
          <TabsTrigger value="previews">{t("device.tabPreviews")}</TabsTrigger>
          <TabsTrigger value="logs">{t("device.tabLogs")}</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="flex flex-col gap-6">
          {status && (
            <section
              aria-label={t("device.status")}
              className="grid grid-cols-2 gap-3 rounded-card bg-card p-4 sm:grid-cols-4"
            >
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{t("device.hostname")}</p>
                <p className="truncate text-sm font-medium text-foreground">{status.hostname}</p>
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{t("devices.platform")}</p>
                <p className="truncate text-sm font-medium text-foreground">
                  {formatPlatform(status.platform)} · {status.arch}
                </p>
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Connector</p>
                <p className="truncate text-sm font-medium text-foreground tabular-nums">
                  {status.connector_version}
                </p>
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{t("device.uptime")}</p>
                <p className="truncate text-sm font-medium text-foreground tabular-nums">
                  {formatUptime(status.uptime_seconds, locale === "zh-CN")}
                </p>
              </div>
            </section>
          )}

          <DeviceAgents
            tunnelManager={tunnelManager}
            device={effectiveDevice}
            online={online}
            state={deviceAgents}
            agents={agents}
            loading={deviceAgents.entries === null && !deviceAgents.error && !info.error}
            error={deviceAgents.error ?? info.error?.message ?? null}
            refreshing={refreshingAgents || info.loading}
            onRefresh={refreshAll}
            onOpenTerminal={() => {
              setTab("terminals")
              setOpenNewTerminal(true)
            }}
          />
        </TabsContent>

        <TabsContent value="files" className="flex flex-col">
          <FileBrowser
            tunnelManager={tunnelManager}
            device={effectiveDevice}
            initialPath={route.path ?? settings?.default_cwd ?? undefined}
          />
        </TabsContent>

        <TabsContent value="terminals" className="flex flex-col">
          <TerminalsPanel
            tunnelManager={tunnelManager}
            device={effectiveDevice}
            defaultCwd={settings?.default_cwd ?? undefined}
            openNew={openNewTerminal}
            onNewOpened={() => setOpenNewTerminal(false)}
          />
        </TabsContent>

        <TabsContent value="previews" className="flex flex-col">
          <DevicePreviewsPanel
            tunnelManager={tunnelManager}
            device={effectiveDevice}
            online={online}
            encrypted={encrypted}
          />
        </TabsContent>

        <TabsContent value="logs" className="flex flex-col">
          <DeviceLogsPanel
            tunnelManager={tunnelManager}
            device={effectiveDevice}
            online={online}
          />
        </TabsContent>
      </Tabs>

      <DeviceSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        section={settingsSection}
        onSection={setSettingsSection}
        name={settings?.device_name || status?.hostname || device?.name || deviceId}
        tunnelManager={tunnelManager}
        device={
          effectiveDevice
            ? { ...effectiveDevice, color: settings?.device_color ?? device?.color ?? null }
            : null
        }
        encrypted={encrypted}
        trust={encrypted ? { device_pub: "native-keychain-pinned" } : null}
        fingerprint={null}
        settings={settings}
        details={details}
        onRename={async (nextName) => {
          await updateDeviceAppearance(deviceId, { name: nextName })
          void reload()
        }}
        onSettings={(next) => setLocalSettings(next)}
        onPair={() => {
          toast.info(t("devices.modeEncrypted"))
        }}
        onUnpin={async () => undefined}
      />
    </main>
  )
}

export default function EmbedDeviceView({ route }: { route: BridgeRoute }) {
  return (
    <DriveTransfersProvider>
      <EmbedDeviceContent route={route} />
    </DriveTransfersProvider>
  )
}
