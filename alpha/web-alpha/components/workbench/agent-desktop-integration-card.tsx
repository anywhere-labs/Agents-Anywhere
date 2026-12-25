"use client"

// Experimental protocol & Desktop integration cards inside `AgentSettingsDialog`:
// - Antigravity (two distinct sections):
//   1. Experimental protocol (`agy_transport`: `"native"` AAP vs `"acp"`).
//   2. Desktop integration (`agy_desktop_integration`: independent opt-in toggle + Desktop Sidecar plugin status & install/update).
// - Codex: Opt-in bundled Go `codex-bridge` toggle (`codex_desktop_bridge`) with explicit confirmation dialog,
//   live bridge/config status, and one-click `config.toml` restore.
// Gracefully hides itself when talking to older Connectors that do not expose `get_desktop_integration_status`.

import { useCallback, useEffect, useState } from "react"
import { DownloadIcon, LoaderCircleIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { AgentDesktopIntegrationStatus } from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { AgentEntry, AgentUpdate, DeviceRecord } from "@/lib/types/v3"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export function AgentDesktopIntegrationCard({
  agentId,
  tunnelManager,
  device,
  online,
  entry,
  onUpdate,
}: {
  agentId: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  online: boolean
  entry: AgentEntry
  onUpdate: (patch: Omit<AgentUpdate, "id">) => Promise<unknown>
}) {
  const { t } = useI18n()
  const isAgy = agentId === "antigravity"
  const isCodex = agentId === "codex"

  const [status, setStatus] = useState<AgentDesktopIntegrationStatus | null>(null)
  const [unsupported, setUnsupported] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [installingPlugin, setInstallingPlugin] = useState(false)
  const [installingCodex, setInstallingCodex] = useState(false)
  const [uninstallingCodex, setUninstallingCodex] = useState(false)
  const [confirmInstallCodex, setConfirmInstallCodex] = useState(false)
  const [confirmUninstallCodex, setConfirmUninstallCodex] = useState(false)

  const probe = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!tunnelManager || !device || !online || (!isAgy && !isCodex)) return
      if (opts?.silent) {
        setRefreshing(true)
      } else {
        setLoading(true)
      }
      setLoadError(null)
      try {
        const res = await tunnelManager.getDesktopIntegrationStatus(device, agentId)
        if (res === null) {
          setUnsupported(true)
          setStatus(null)
        } else {
          setUnsupported(false)
          setStatus(res)
        }
      } catch (err) {
        setLoadError(inspectRpcError(err).message || t("agent.desktopBridge.loadError"))
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [agentId, device, isAgy, isCodex, online, t, tunnelManager]
  )

  useEffect(() => {
    void probe()
  }, [probe])

  if (!isAgy && !isCodex) return null
  if (unsupported) return null

  const refreshBtn = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="text-muted-foreground"
      disabled={!online || loading || refreshing || toggling}
      onClick={() => void probe({ silent: true })}
    >
      <RefreshCwIcon className={refreshing ? "size-3 animate-spin" : "size-3"} aria-hidden="true" />
      {t("agent.desktopBridge.agyRefreshBtn")}
    </Button>
  )

  if (loading && !status && !loadError) {
    if (isAgy) {
      return (
        <>
          <Group
            title={t("agent.desktopBridge.agyProtocolTitle")}
            description={t("agent.desktopBridge.agyProtocolDesc")}
          >
            <Card>
              <div role="status" aria-busy="true" className="flex items-center justify-between gap-3 py-3">
                <span className="sr-only">{t("common.loading")}</span>
                <Skeleton className="h-4 w-44 rounded-full bg-foreground/10" />
                <Skeleton className="h-5 w-9 rounded-full bg-foreground/10" />
              </div>
            </Card>
          </Group>
          <Group
            title={t("agent.desktopBridge.sectionTitle")}
            description={t("agent.desktopBridge.agyDesc")}
          >
            <Card>
              <div role="status" aria-busy="true" className="flex items-center justify-between gap-3 py-3">
                <span className="sr-only">{t("common.loading")}</span>
                <Skeleton className="h-4 w-44 rounded-full bg-foreground/10" />
                <Skeleton className="h-5 w-9 rounded-full bg-foreground/10" />
              </div>
            </Card>
          </Group>
        </>
      )
    }
    return (
      <Group
        title={t("agent.desktopBridge.sectionTitle")}
        description={t("agent.desktopBridge.codexDesc")}
      >
        <Card>
          <div role="status" aria-busy="true" className="flex items-center justify-between gap-3 py-3">
            <span className="sr-only">{t("common.loading")}</span>
            <Skeleton className="h-4 w-44 rounded-full bg-foreground/10" />
            <Skeleton className="h-5 w-9 rounded-full bg-foreground/10" />
          </div>
        </Card>
      </Group>
    )
  }

  if (loadError && !status) {
    return (
      <Group
        title={t("agent.desktopBridge.sectionTitle")}
        description={t(isAgy ? "agent.desktopBridge.agyDesc" : "agent.desktopBridge.codexDesc")}
        action={refreshBtn}
      >
        <Card>
          <div className="py-3 text-xs text-destructive">{loadError}</div>
        </Card>
      </Group>
    )
  }

  // ── Antigravity: (1) Experimental native AAP protocol & (2) Desktop integration ──
  if (isAgy) {
    const agy = status?.antigravity ?? null
    const nativeEnabled = (agy?.transport ?? entry.agy_transport ?? "acp") === "native"
    const supportsDesktopToggle =
      agy?.desktop_integration_enabled !== undefined || entry.agy_desktop_integration !== undefined
    const desktopIntegrationEnabled = supportsDesktopToggle
      ? (agy?.desktop_integration_enabled ?? entry.agy_desktop_integration ?? false)
      : nativeEnabled
    const desktopIntegrationActive = nativeEnabled && desktopIntegrationEnabled

    const toggleAgyProtocol = async (checked: boolean) => {
      if (toggling || !online) return
      setToggling(true)
      try {
        const updated = await onUpdate({
          agy_transport: checked ? "native" : "acp",
          restart_if_running: true,
        })
        if (updated) {
          toast.success(
            t(
              checked
                ? "agent.desktopBridge.agyProtocolEnabledToast"
                : "agent.desktopBridge.agyProtocolDisabledToast"
            )
          )
          await probe({ silent: true })
        }
      } finally {
        setToggling(false)
      }
    }

    const toggleAgyDesktopIntegration = async (checked: boolean) => {
      if (toggling || !online || !nativeEnabled || !supportsDesktopToggle) return
      setToggling(true)
      try {
        const updated = await onUpdate({
          agy_desktop_integration: checked,
          restart_if_running: true,
        })
        if (updated) {
          toast.success(
            t(
              checked
                ? "agent.desktopBridge.agyDesktopEnabledToast"
                : "agent.desktopBridge.agyDesktopDisabledToast"
            )
          )
          await probe({ silent: true })
        }
      } finally {
        setToggling(false)
      }
    }

    const handleInstallPlugin = async () => {
      if (!tunnelManager || !device || !online || installingPlugin) return
      setInstallingPlugin(true)
      try {
        const res = await tunnelManager.installAgySidecar(device)
        setStatus((prev) => ({
          agent_id: "antigravity",
          antigravity: res.status,
          codex: prev?.codex ?? null,
        }))
        if (res.outcome === "installed") {
          toast.success(t("agent.desktopBridge.agyInstalledToast"))
        } else if (res.outcome === "updated") {
          toast.success(t("agent.desktopBridge.agyUpdatedToast"))
        } else if (res.outcome === "disabled") {
          toast.warning(t("agent.desktopBridge.agyDisabledToast"))
        } else {
          toast.success(t("agent.desktopBridge.agyCurrentToast"))
        }
      } catch (err) {
        toast.error(inspectRpcError(err).message)
      } finally {
        setInstallingPlugin(false)
      }
    }

    const pluginState = agy?.plugin_state ?? "not_installed"
    const pluginVersion = agy?.plugin_version ?? agy?.expected_plugin_version ?? "0.1.8"
    let pluginHint: string
    if (pluginState === "agy_missing") {
      pluginHint = t("agent.desktopBridge.agyPluginAgyMissing")
    } else if (pluginState === "installed") {
      if (desktopIntegrationActive) {
        pluginHint = agy?.sidecar_connected
          ? t("agent.desktopBridge.agyPluginInstalledConnected", { version: pluginVersion })
          : agy?.desktop_running
            ? t("agent.desktopBridge.agyPluginInstalledWaiting", { version: pluginVersion })
            : t("agent.desktopBridge.agyPluginInstalledIdle", { version: pluginVersion })
      } else {
        pluginHint = agy?.sidecar_connected
          ? t("agent.desktopBridge.agyPluginInstalledStandby", { version: pluginVersion })
          : agy?.desktop_running
            ? t("agent.desktopBridge.agyPluginInstalledWaiting", { version: pluginVersion })
            : t("agent.desktopBridge.agyPluginInstalledDisabledIdle", { version: pluginVersion })
      }
    } else if (pluginState === "outdated") {
      pluginHint = t("agent.desktopBridge.agyPluginOutdated", { version: pluginVersion })
    } else if (pluginState === "disabled") {
      pluginHint = t("agent.desktopBridge.agyPluginDisabled")
    } else if (agy && !agy.node_available) {
      pluginHint = t("agent.desktopBridge.agyPluginNoNode")
    } else {
      pluginHint = t("agent.desktopBridge.agyPluginNotInstalled")
    }

    const desktopToggleHint = !nativeEnabled
      ? t("agent.desktopBridge.agyDesktopToggleHintNeedsAap")
      : desktopIntegrationEnabled
        ? t("agent.desktopBridge.agyDesktopToggleHintOn")
        : t("agent.desktopBridge.agyDesktopToggleHintOff")

    const showInstallAction =
      pluginState === "not_installed" || pluginState === "outdated" || pluginState === "error"
    const canInstallPlugin =
      online &&
      !installingPlugin &&
      pluginState !== "agy_missing" &&
      (agy?.node_available ?? true)

    return (
      <>
        <Group
          title={t("agent.desktopBridge.agyProtocolTitle")}
          description={t("agent.desktopBridge.agyProtocolDesc")}
        >
          <Card>
            <Row
              label={t("agent.desktopBridge.agyProtocolToggleLabel")}
              hint={t(
                nativeEnabled
                  ? "agent.desktopBridge.agyProtocolToggleHintOn"
                  : "agent.desktopBridge.agyProtocolToggleHintOff"
              )}
            >
              <Switch
                checked={nativeEnabled}
                disabled={!online || toggling}
                onCheckedChange={(checked) => void toggleAgyProtocol(Boolean(checked))}
                aria-label={t("agent.desktopBridge.agyProtocolToggleLabel")}
              />
            </Row>
            {nativeEnabled && agy && !agy.language_server_available && (
              <div className="py-2 text-xs text-warning">
                {t("agent.desktopBridge.agyPluginNoServer")}
              </div>
            )}
          </Card>
        </Group>

        <Group
          title={t("agent.desktopBridge.sectionTitle")}
          description={t("agent.desktopBridge.agyDesc")}
          action={refreshBtn}
        >
          <Card>
            <Row label={t("agent.desktopBridge.agyDesktopToggleLabel")} hint={desktopToggleHint}>
              <Switch
                checked={desktopIntegrationEnabled}
                disabled={!online || toggling || !nativeEnabled || !supportsDesktopToggle}
                onCheckedChange={(checked) => void toggleAgyDesktopIntegration(Boolean(checked))}
                aria-label={t("agent.desktopBridge.agyDesktopToggleLabel")}
              />
            </Row>
            <Row label={t("agent.desktopBridge.agyPluginLabel")} hint={pluginHint}>
              {showInstallAction ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canInstallPlugin}
                  onClick={() => void handleInstallPlugin()}
                >
                  {installingPlugin ? (
                    <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <DownloadIcon className="size-3.5" aria-hidden="true" />
                  )}
                  {t(
                    pluginState === "outdated"
                      ? "agent.desktopBridge.agyUpdateBtn"
                      : "agent.desktopBridge.agyInstallBtn"
                  )}
                </Button>
              ) : (
                <span
                  aria-hidden="true"
                  className={
                    desktopIntegrationActive && agy?.sidecar_connected
                      ? "size-2 rounded-full bg-success"
                      : desktopIntegrationActive && pluginState === "installed"
                        ? "size-2 rounded-full bg-warning"
                        : "size-2 rounded-full bg-muted-foreground/40"
                  }
                />
              )}
            </Row>
          </Card>
        </Group>
      </>
    )
  }

  // ── Codex persistent background bridge service (Install / Update / Uninstall + pure business toggle) ──
  const codex = status?.codex ?? null
  const bridgeEnabled = codex?.enabled ?? entry.codex_desktop_bridge === true
  const bridgeAvailable = codex?.bridge_available ?? false
  const serviceState =
    codex?.service_state ??
    (codex?.bridge_running
      ? "installed"
      : codex?.config_patched || codex?.has_backup || codex?.stale_backup
        ? "stopped"
        : "not_installed")
  const serviceVersion = codex?.service_version ?? codex?.expected_service_version ?? "0.2.0"

  const applyCodexToggle = async (enabled: boolean) => {
    if (toggling || !online) return
    setToggling(true)
    try {
      const updated = await onUpdate({
        codex_desktop_bridge: enabled,
        restart_if_running: true,
      })
      if (updated) {
        toast.success(
          t(enabled ? "agent.desktopBridge.codexEnabledToast" : "agent.desktopBridge.codexDisabledToast")
        )
        await probe({ silent: true })
      }
    } finally {
      setToggling(false)
    }
  }

  const handleInstallCodexService = async () => {
    if (!tunnelManager || !device || !online || installingCodex) return
    setInstallingCodex(true)
    try {
      const res = await tunnelManager.installCodexBridge(device)
      setStatus((prev) => ({
        agent_id: "codex",
        antigravity: prev?.antigravity ?? null,
        codex: res.status,
      }))
      if (res.outcome === "installed") {
        toast.success(t("agent.desktopBridge.codexInstalledToast"))
      } else if (res.outcome === "updated") {
        toast.success(t("agent.desktopBridge.codexUpdatedToast"))
      } else if (res.outcome === "started") {
        toast.success(t("agent.desktopBridge.codexStartedToast"))
      } else {
        toast.success(t("agent.desktopBridge.codexCurrentToast"))
      }
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setInstallingCodex(false)
      setConfirmInstallCodex(false)
    }
  }

  const handleUninstallCodexService = async () => {
    if (!tunnelManager || !device || !online || uninstallingCodex) return
    setUninstallingCodex(true)
    try {
      const res = await tunnelManager.uninstallCodexBridge(device)
      setStatus((prev) => ({
        agent_id: "codex",
        antigravity: prev?.antigravity ?? null,
        codex: res.status,
      }))
      toast.success(t("agent.desktopBridge.codexUninstalledToast"))
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setUninstallingCodex(false)
      setConfirmUninstallCodex(false)
    }
  }

  let codexStatusHint: string
  if (!bridgeAvailable && serviceState === "not_installed") {
    codexStatusHint = t("agent.desktopBridge.codexStatusUnavailable")
  } else if (serviceState === "installed") {
    codexStatusHint = codex?.host_connected
      ? t("agent.desktopBridge.codexServiceConnected", { version: serviceVersion })
      : t("agent.desktopBridge.codexServiceWaiting", { version: serviceVersion })
  } else if (serviceState === "outdated") {
    codexStatusHint = t("agent.desktopBridge.codexServiceOutdated", { version: serviceVersion })
  } else if (serviceState === "stopped") {
    codexStatusHint = codex?.stale_backup
      ? t("agent.desktopBridge.codexStatusStale")
      : t("agent.desktopBridge.codexServiceStopped")
  } else {
    codexStatusHint = t("agent.desktopBridge.codexServiceNotInstalled")
  }

  const showInstallBtn =
    serviceState === "not_installed" ||
    serviceState === "outdated" ||
    serviceState === "stopped" ||
    serviceState === "error"
  const showUninstallBtn =
    serviceState !== "not_installed" ||
    Boolean(codex?.config_patched || codex?.has_backup || codex?.stale_backup || codex?.bridge_running)
  const installBtnLabel =
    serviceState === "outdated"
      ? t("agent.desktopBridge.codexUpdateBtn")
      : serviceState === "stopped"
        ? t("agent.desktopBridge.codexStartBtn")
        : t("agent.desktopBridge.codexInstallBtn")

  const busyCodex = installingCodex || uninstallingCodex

  return (
    <>
      <Group
        title={t("agent.desktopBridge.sectionTitle")}
        description={t("agent.desktopBridge.codexDesc")}
        action={refreshBtn}
      >
        <Card>
          <Row
            label={t("agent.desktopBridge.codexToggleLabel")}
            hint={t(
              bridgeEnabled
                ? "agent.desktopBridge.codexToggleHintOn"
                : "agent.desktopBridge.codexToggleHintOff"
            )}
          >
            <Switch
              checked={bridgeEnabled}
              disabled={!online || toggling}
              onCheckedChange={(checked) => void applyCodexToggle(Boolean(checked))}
              aria-label={t("agent.desktopBridge.codexToggleLabel")}
            />
          </Row>
          <Row label={t("agent.desktopBridge.codexStatusLabel")} hint={codexStatusHint}>
            <div className="flex items-center gap-2">
              {serviceState === "installed" && (
                <span
                  aria-hidden="true"
                  className={
                    codex?.host_connected
                      ? "size-2 rounded-full bg-success"
                      : "size-2 rounded-full bg-warning"
                  }
                />
              )}
              {showInstallBtn && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!online || busyCodex || !bridgeAvailable}
                  onClick={() => {
                    if (serviceState === "not_installed") {
                      setConfirmInstallCodex(true)
                    } else {
                      void handleInstallCodexService()
                    }
                  }}
                >
                  {installingCodex ? (
                    <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <DownloadIcon className="size-3.5" aria-hidden="true" />
                  )}
                  {installBtnLabel}
                </Button>
              )}
              {showUninstallBtn && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-destructive"
                  disabled={!online || busyCodex}
                  onClick={() => setConfirmUninstallCodex(true)}
                >
                  {uninstallingCodex ? (
                    <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Trash2Icon className="size-3.5" aria-hidden="true" />
                  )}
                  {t("agent.desktopBridge.codexUninstallBtn")}
                </Button>
              )}
            </div>
          </Row>
          {codex?.last_error && (
            <div className="py-2 text-xs text-destructive">{codex.last_error}</div>
          )}
        </Card>
      </Group>

      <ConfirmDialog
        open={confirmInstallCodex}
        onOpenChange={(next) => {
          if (!next && !installingCodex) setConfirmInstallCodex(false)
        }}
        title={t("agent.desktopBridge.codexConfirmTitle")}
        description={t("agent.desktopBridge.codexConfirmBody")}
        confirmLabel={t("agent.desktopBridge.codexConfirmAction")}
        cancelLabel={t("common.cancel")}
        pending={installingCodex}
        onConfirm={() => void handleInstallCodexService()}
      />

      <ConfirmDialog
        open={confirmUninstallCodex}
        onOpenChange={(next) => {
          if (!next && !uninstallingCodex) setConfirmUninstallCodex(false)
        }}
        title={t("agent.desktopBridge.codexUninstallTitle")}
        description={t("agent.desktopBridge.codexUninstallBody")}
        confirmLabel={t("agent.desktopBridge.codexUninstallAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={uninstallingCodex}
        onConfirm={() => void handleUninstallCodexService()}
      />
    </>
  )
}
