"use client"

// Settings › This App › Developer Options:
// Houses engineering & diagnostic controls without cluttering everyday user tabs:
//   1. Desktop local Connector runtime (status, version/PID, start/restart/reconnect, data dir, lock conflicts)
//   2. Experimental features (Orches built-in browser assistant, assistant-first mode, QuickJS sandbox, controlled mode)
//   3. Connection diagnostics (active server URL, Mesh status, retry)

import { useEffect, useState } from "react"
import {
  AlertTriangleIcon,
  CloudIcon,
  CloudOffIcon,
  CopyIcon,
  FolderOpenIcon,
  LoaderCircleIcon,
  LockIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { getControlledModeSupport } from "@/lib/assistant/controlled-mode"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { deviceInfoCache } from "@/lib/workbench/device-info"

export function SettingsDeveloperSection() {
  const { t } = useI18n()
  const {
    activeAccount,
    desktopState,
    devices,
    tunnelManager,
    meshConnected,
    meshReconnecting,
    meshError,
    retryMesh,
    preferences,
    refreshDesktopState,
    refreshDevices,
    setOrchesAssistantEnabled,
    setAssistantPrimary,
    updatePreferences,
  } = useWorkbench()

  const bridge = getDesktopBridge()
  const desktop = isDesktopApp()
  const status = desktopState?.status ?? null
  const ownership = desktopState?.ownership ?? "stopped"
  const conflict = desktopState?.conflict ?? null
  const localConn = desktopState?.localConnection ?? null

  const [busy, setBusy] = useState<string | null>(null)
  const [allowDevTools, setAllowDevTools] = useState(false)
  const [devToolsLoaded, setDevToolsLoaded] = useState(!bridge)
  const [devToolsPending, setDevToolsPending] = useState(false)

  useEffect(() => {
    if (!bridge) return
    let cancelled = false
    void bridge.settings
      .get()
      .then((s) => {
        if (cancelled) return
        setAllowDevTools(Boolean(s.allowDevTools))
        setDevToolsLoaded(true)
      })
      .catch(() => {
        if (!cancelled) setDevToolsLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [bridge])

  const handleToggleDevTools = async (checked: boolean) => {
    const updateSettings = bridge?.settings.update
    if (!updateSettings || devToolsPending) return
    const prev = allowDevTools
    setAllowDevTools(checked)
    setDevToolsPending(true)
    try {
      const updated = await updateSettings({ allowDevTools: checked })
      setAllowDevTools(Boolean(updated.allowDevTools))
    } catch (err) {
      setAllowDevTools(prev)
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setDevToolsPending(false)
    }
  }

  const orchesEnabled = preferences.orchesEnabled !== false
  const orchesAssistantEnabled = orchesEnabled && Boolean(preferences.orchesAssistantEnabled)
  const experimental = preferences.assistantExperimental
  const setExperimental = (patch: Partial<typeof experimental>) =>
    void updatePreferences({ assistantExperimental: { ...experimental, ...patch } })
  const controlledMode = getControlledModeSupport()

  const copy = (text: string) =>
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))

  const runAction = async (key: string, task: () => Promise<unknown>, okMsg?: string) => {
    setBusy(key)
    try {
      await task()
      await refreshDesktopState()
      void refreshDevices()
      const localId = localConn?.deviceId
      const localDev = localId ? devices.find((d) => d.id === localId) : null
      if (tunnelManager && localDev && localDev.presence === "online") {
        void deviceInfoCache.load(tunnelManager, localDev, true)
      }
      if (okMsg) toast.success(okMsg)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const ownershipBadge = () => {
    switch (ownership) {
      case "managed":
        return (
          <Badge variant="secondary" className="gap-1.5">
            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            {t("desktop.ownershipManaged")}
          </Badge>
        )
      case "attached":
        return (
          <Badge variant="secondary" className="gap-1.5">
            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            {t("desktop.ownershipAttached")}
          </Badge>
        )
      case "starting":
        return (
          <Badge variant="secondary" className="gap-1.5">
            <LoaderCircleIcon className="size-3 animate-spin" aria-hidden="true" />
            {t("desktop.ownershipStarting")}
          </Badge>
        )
      case "conflict":
        return (
          <Badge variant="destructive" className="gap-1.5">
            <AlertTriangleIcon className="size-3" aria-hidden="true" />
            {t("desktop.ownershipConflict")}
          </Badge>
        )
      case "error":
        return (
          <Badge variant="destructive" className="gap-1.5">
            <AlertTriangleIcon className="size-3" aria-hidden="true" />
            {t("desktop.ownershipError")}
          </Badge>
        )
      default:
        return (
          <Badge variant="outline" className="gap-1.5 text-muted-foreground">
            <span className="size-1.5 rounded-full bg-muted-foreground/50" aria-hidden="true" />
            {t("desktop.ownershipStopped")}
          </Badge>
        )
    }
  }

  const modeBadge = status?.online ? (
    <Badge variant="secondary" className="gap-1">
      {status.mode === "encrypted" ? (
        <LockIcon className="size-3 text-success" aria-hidden="true" />
      ) : (
        <CloudIcon className="size-3 text-foreground" aria-hidden="true" />
      )}
      {status.mode === "encrypted" ? t("devices.modeEncrypted") : t("devices.modeNormal")}
    </Badge>
  ) : (
    <Badge variant="outline" className="gap-1 text-muted-foreground">
      <CloudOffIcon className="size-3" aria-hidden="true" />
      {t("desktop.offlineReady")}
    </Badge>
  )

  return (
    <div className="space-y-6">
      {bridge && (
        <Group title={t("desktop.localConnectorTitle")} description={t("desktop.localConnectorDesc")}>
          <Card>
            <Row label={t("desktop.connectorStatus")} hint={status?.device_name || t("desktop.thisComputer")}>
              <div className="flex flex-wrap items-center gap-1.5">
                {ownershipBadge()}
                {modeBadge}
                {ownership === "stopped" || ownership === "error" ? (
                  <Button
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void runAction("start", () => bridge.connector.start())}
                  >
                    <PlayIcon className="size-3.5" aria-hidden="true" />
                    {t("desktop.startConnector")}
                  </Button>
                ) : ownership === "managed" || ownership === "attached" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() =>
                      void runAction(
                        "restart",
                        () => bridge.connector.restart(),
                        ownership === "attached"
                          ? t("desktop.reconnectedConnector")
                          : t("desktop.restartedConnector")
                      )
                    }
                  >
                    {busy === "restart" ? (
                      <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <RotateCwIcon className="size-3.5" aria-hidden="true" />
                    )}
                    {ownership === "attached"
                      ? t("desktop.reconnectConnector")
                      : t("desktop.restartConnector")}
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy !== null}
                  aria-label={t("common.refresh")}
                  onClick={() => void runAction("refresh", () => refreshDesktopState())}
                >
                  <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </Row>

            {status && (
              <Row label={t("desktop.connectorRuntime")}>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {t("desktop.connectorMeta", { version: status.connector_version, pid: status.pid })}
                </span>
              </Row>
            )}

            {desktopState?.dataDir && (
              <Row label={t("desktop.dataDir")} hint={desktopState.dataDir}>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => copy(desktopState.dataDir)}
                  >
                    <CopyIcon className="size-3.5" aria-hidden="true" />
                    {t("common.copy")}
                  </Button>
                  {bridge.files?.showInFolder && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void bridge.files?.showInFolder?.(desktopState.dataDir).catch((err) => {
                          toast.error(err instanceof Error ? err.message : String(err))
                        })
                      }
                    >
                      <FolderOpenIcon className="size-3.5" aria-hidden="true" />
                      {t("settings.developer.openFolder")}
                    </Button>
                  )}
                </div>
              </Row>
            )}

            {!status && desktopState?.lastError && (
              <Row label={t("desktop.ownershipError")} hint={desktopState.lastError} />
            )}

            {ownership === "conflict" && conflict && (
              <div className="space-y-3 py-3">
                <div className="flex items-start gap-2.5">
                  <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
                  <div className="space-y-1 text-xs">
                    <p className="font-medium text-foreground">{t("desktop.conflictTitle")}</p>
                    <p className="text-muted-foreground">{conflict.message}</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy !== null}
                    onClick={() => void runAction("conflict", () => bridge.connector.resolveConflict("replace"))}
                  >
                    {t("desktop.conflictReplace")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void runAction("conflict", () => bridge.connector.resolveConflict("retry"))}
                  >
                    {t("desktop.conflictRetry")}
                  </Button>
                </div>
              </div>
            )}
          </Card>
        </Group>
      )}

      {bridge?.settings.update && (
        <Group title={t("settings.developer.debuggingTitle")}>
          <Card>
            <Row
              label={t("settings.developer.allowDevTools")}
              hint={t("settings.developer.allowDevToolsHint")}
            >
              <Switch
                data-developer-allow-devtools=""
                checked={allowDevTools}
                disabled={!devToolsLoaded || devToolsPending}
                aria-label={t("settings.developer.allowDevTools")}
                onCheckedChange={(checked) => void handleToggleDevTools(Boolean(checked))}
              />
            </Row>
          </Card>
        </Group>
      )}

      <Group
        title={t("settings.experimentalTitle")}
        description={t(desktop ? "settings.experimentalDescDesktop" : "settings.experimentalDesc")}
      >
        <Card>
          <Row
            label={
              <span className="inline-flex flex-wrap items-center gap-2">
                <span>{t("settings.orchesAssistantEnabled")}</span>
                <Badge variant="warning">{t("settings.orchesAssistantExperimental")}</Badge>
              </span>
            }
            hint={t("settings.orchesAssistantEnabledDesc")}
          >
            <Switch
              checked={orchesAssistantEnabled}
              disabled={!orchesEnabled}
              aria-label={t("settings.orchesAssistantEnabled")}
              onCheckedChange={(checked) => void setOrchesAssistantEnabled(Boolean(checked))}
            />
          </Row>
          {orchesAssistantEnabled && (
            <Row label={t("settings.assistantPrimary")} hint={t("settings.assistantPrimaryDesc")}>
              <Switch
                checked={preferences.assistantPrimary}
                aria-label={t("settings.assistantPrimary")}
                onCheckedChange={(checked) => void setAssistantPrimary(Boolean(checked))}
              />
            </Row>
          )}
          <Row label={t("settings.jsExecution")} hint={t("settings.jsExecutionDesc")}>
            <Switch
              checked={experimental.jsExecution}
              aria-label={t("settings.jsExecution")}
              onCheckedChange={(checked) => setExperimental({ jsExecution: Boolean(checked) })}
            />
          </Row>
          <Row
            label={t("settings.controlledMode")}
            hint={(() => {
              const desc = t(desktop ? "settings.controlledModeDescDesktop" : "settings.controlledModeDesc")
              return controlledMode.available
                ? desc
                : `${desc} ${t(desktop ? "settings.controlledModeUnavailableDesktop" : "settings.controlledModeUnavailable")}`
            })()}
          >
            <Switch
              checked={controlledMode.available && experimental.controlledMode}
              disabled={!controlledMode.available}
              aria-label={t("settings.controlledMode")}
              onCheckedChange={(checked) => setExperimental({ controlledMode: Boolean(checked) })}
            />
          </Row>
        </Card>
      </Group>

      <Group title={t("settings.developer.diagnosticsTitle")}>
        <Card>
          <Row
            label={t("settings.developer.serverUrl")}
            hint={activeAccount?.serverUrl || status?.server_url || t("settings.developer.notConnected")}
          >
            {(activeAccount?.serverUrl || status?.server_url) && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => copy(activeAccount?.serverUrl || status?.server_url || "")}
              >
                <CopyIcon className="size-3.5" aria-hidden="true" />
                {t("common.copy")}
              </Button>
            )}
          </Row>
          <Row
            label={t("settings.developer.connectionState")}
            hint={meshError || undefined}
          >
            <div className="flex items-center gap-2">
              <Badge variant={meshConnected ? "secondary" : meshReconnecting ? "warning" : "outline"}>
                {!activeAccount
                  ? t("settings.developer.stateOffline")
                  : meshConnected
                    ? t("settings.developer.stateConnected")
                    : meshReconnecting
                      ? t("settings.developer.stateReconnecting")
                      : t("settings.developer.stateDisconnected")}
              </Badge>
              {activeAccount && !meshConnected && (
                <Button variant="outline" size="xs" onClick={retryMesh}>
                  {t("wb.retry")}
                </Button>
              )}
            </div>
          </Row>
        </Card>
      </Group>
    </div>
  )
}
