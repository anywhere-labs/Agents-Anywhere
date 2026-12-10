"use client"

// Desktop "This Computer" control surface for Settings › Local (`docs/v3/next-architecture-proposal.md` §2 & §4.3):
// full local Connector runtime controls, remote-access enrollment, cloud toggle, MCP, E2EE mode switch,
// paired clients, and sign-out/unbind.

import { useCallback, useEffect, useState } from "react"
import {
  AlertTriangleIcon,
  CloudIcon,
  CloudOffIcon,
  CopyIcon,
  LoaderCircleIcon,
  LockIcon,
  LogOutIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DesktopUpdateSettingsGroup } from "@/components/desktop/desktop-update-provider"
import { FactoryResetDialog } from "@/components/desktop/factory-reset-dialog"
import { LocalMcpRows } from "@/components/desktop/local-mcp-panel"
import { isActionablePairingStatus, PendingPairingsList } from "@/components/desktop/pending-pairings-list"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { getDesktopBridge, type PairedClientsListResponse } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceMode } from "@/lib/types/v3"
import { deviceInfoCache } from "@/lib/workbench/device-info"

export function DesktopThisComputer() {
  const { t } = useI18n()
  const { desktopState, devices, tunnelManager, refreshDesktopState, refreshDevices, signOutAccount } = useWorkbench()

  const [busy, setBusy] = useState<string | null>(null)
  const [preferEncrypted, setPreferEncrypted] = useState(true)
  const [localOnlyProfiles, setLocalOnlyProfiles] = useState<string[]>([])
  const [startupLoaded, setStartupLoaded] = useState(false)
  const [openAtLogin, setOpenAtLogin] = useState(false)
  const [silentLaunch, setSilentLaunch] = useState(true)
  const [loginItemSupported, setLoginItemSupported] = useState(true)
  const [loginItemRequiresApproval, setLoginItemRequiresApproval] = useState(false)
  const [startupBusy, setStartupBusy] = useState(false)
  const [pairedClients, setPairedClients] = useState<PairedClientsListResponse["clients"]>([])
  const [showClients, setShowClients] = useState(false)

  // Destructive / mode-switch confirmation dialogs (Anywhere UI SKILL.md §4)
  const [confirmSwitchNormal, setConfirmSwitchNormal] = useState(false)
  const [confirmSwitchEncrypted, setConfirmSwitchEncrypted] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<PairedClientsListResponse["clients"][number] | null>(null)
  const [factoryResetOpen, setFactoryResetOpen] = useState(false)

  const bridge = getDesktopBridge()
  const status = desktopState?.status ?? null
  const ownership = desktopState?.ownership ?? "stopped"
  const conflict = desktopState?.conflict ?? null
  const localConn = desktopState?.localConnection ?? null

  const loggedIn = Boolean(status?.logged_in)
  const enrolled = Boolean(status?.mode)
  const online = Boolean(status?.online)
  const mode = status?.mode ?? null
  const activeProfileId = status?.active_profile_id ?? null
  const e2eeEnabled = enrolled ? mode === "encrypted" : preferEncrypted

  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.settings
      .get()
      .then((s) => {
        if (!alive) return
        if (Array.isArray(s.localOnlyProfiles)) setLocalOnlyProfiles(s.localOnlyProfiles)
        setOpenAtLogin(Boolean(s.openAtLogin))
        setSilentLaunch(s.silentLaunch !== false)
        setLoginItemSupported(s.loginItemSupported !== false)
        setLoginItemRequiresApproval(Boolean(s.loginItemRequiresApproval))
        setStartupLoaded(true)
      })
      .catch(() => {
        if (alive) setStartupLoaded(true)
      })
    return () => {
      alive = false
    }
  }, [bridge])

  const [clientsLoading, setClientsLoading] = useState(false)
  const [clientsError, setClientsError] = useState<string | null>(null)
  const loadClients = useCallback(async () => {
    if (!bridge) return
    setClientsLoading(true)
    setClientsError(null)
    try {
      const res = await bridge.pairings.listClients()
      setPairedClients(res.clients)
    } catch (err) {
      setClientsError(err instanceof Error ? err.message : String(err))
    } finally {
      setClientsLoading(false)
    }
  }, [bridge])

  useEffect(() => {
    if (!showClients || status?.mode !== "encrypted") return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadClients()
    })
    return () => {
      alive = false
    }
  }, [loadClients, showClients, status?.mode])

  if (!bridge) return null

  const runAction = async (
    key: string,
    task: () => Promise<unknown>,
    okMsg?: string,
    opts?: { closeLocalStreamsFirst?: boolean; skipDeviceRefresh?: boolean }
  ) => {
    setBusy(key)
    try {
      if (opts?.closeLocalStreamsFirst && localConn?.deviceId && tunnelManager) {
        await tunnelManager.closeDevice(localConn.deviceId).catch(() => undefined)
      }
      await task()
      await refreshDesktopState()
      if (!opts?.skipDeviceRefresh) {
        void refreshDevices()
      }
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

  const updateStartupPreference = async (patch: { openAtLogin?: boolean; silentLaunch?: boolean }) => {
    if (!bridge.settings.update) return
    const prevOpenAtLogin = openAtLogin
    const prevSilentLaunch = silentLaunch
    if (patch.openAtLogin !== undefined) setOpenAtLogin(patch.openAtLogin)
    if (patch.silentLaunch !== undefined) setSilentLaunch(patch.silentLaunch)
    setStartupBusy(true)
    try {
      const updated = await bridge.settings.update(patch)
      setOpenAtLogin(Boolean(updated.openAtLogin))
      setSilentLaunch(updated.silentLaunch !== false)
      setLoginItemSupported(updated.loginItemSupported !== false)
      setLoginItemRequiresApproval(Boolean(updated.loginItemRequiresApproval))
    } catch (err) {
      setOpenAtLogin(prevOpenAtLogin)
      setSilentLaunch(prevSilentLaunch)
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setStartupBusy(false)
    }
  }

  const isMacDesktop = bridge.platform === "darwin"

  const clearLocalOnlyAndEnroll = async (choice: DeviceMode) => {
    if (activeProfileId && localOnlyProfiles.includes(activeProfileId)) {
      const next = localOnlyProfiles.filter((id) => id !== activeProfileId)
      setLocalOnlyProfiles(next)
      await bridge.settings.update?.({ localOnlyProfiles: next }).catch(() => undefined)
    }
    await runAction("enroll", () => bridge.auth.enrollOnline(choice), t("common.saved"), {
      closeLocalStreamsFirst: true,
    })
  }

  const ownershipBadge = () => {
    switch (ownership) {
      case "managed":
        return (
          <Badge variant="secondary" className="gap-1.5">
            <span className="size-1.5 rounded-full bg-success" />
            {t("desktop.ownershipManaged")}
          </Badge>
        )
      case "attached":
        return (
          <Badge variant="secondary" className="gap-1.5">
            <span className="size-1.5 rounded-full bg-success" />
            {t("desktop.ownershipAttached")}
          </Badge>
        )
      case "starting":
        return (
          <Badge variant="secondary" className="gap-1.5">
            <LoaderCircleIcon className="size-3 animate-spin" />
            {t("desktop.ownershipStarting")}
          </Badge>
        )
      case "conflict":
        return (
          <Badge variant="destructive" className="gap-1.5">
            <AlertTriangleIcon className="size-3" />
            {t("desktop.ownershipConflict")}
          </Badge>
        )
      case "error":
        return (
          <Badge variant="destructive" className="gap-1.5">
            <AlertTriangleIcon className="size-3" />
            {t("desktop.ownershipError")}
          </Badge>
        )
      default:
        return (
          <Badge variant="outline" className="gap-1.5 text-muted-foreground">
            <span className="size-1.5 rounded-full bg-muted-foreground/50" />
            {t("desktop.ownershipStopped")}
          </Badge>
        )
    }
  }

  const showConflict = ownership === "conflict" && Boolean(conflict)
  const showRemoteControls = (ownership === "managed" || ownership === "attached") && loggedIn

  const copy = (text: string) =>
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))

  const modeBadge = online ? (
    <Badge variant="secondary" className="gap-1">
      {mode === "encrypted" ? (
        <LockIcon className="size-3 text-success" />
      ) : (
        <CloudIcon className="size-3 text-foreground" />
      )}
      {mode === "encrypted" ? t("devices.modeEncrypted") : t("devices.modeNormal")}
    </Badge>
  ) : (
    <Badge variant="outline" className="gap-1 text-muted-foreground">
      <CloudOffIcon className="size-3" />
      {t("desktop.offlineReady")}
    </Badge>
  )

  const confirmDialogs = (
    <>
      <ConfirmDialog
        open={confirmSwitchEncrypted}
        onOpenChange={setConfirmSwitchEncrypted}
        title={t("desktop.switchEncryptedConfirmTitle")}
        description={t("desktop.switchEncryptedConfirmDesc")}
        confirmLabel={t("desktop.switchToEncrypted")}
        cancelLabel={t("common.cancel")}
        pending={busy === "mode"}
        onConfirm={async () => {
          await runAction("mode", () => bridge.auth.switchMode("encrypted"), t("common.saved"), {
            closeLocalStreamsFirst: true,
          })
          setConfirmSwitchEncrypted(false)
        }}
      />

      <ConfirmDialog
        open={confirmSwitchNormal}
        onOpenChange={setConfirmSwitchNormal}
        title={t("desktop.switchNormalConfirmTitle")}
        description={t("desktop.switchNormalConfirmDesc")}
        confirmLabel={t("desktop.switchToNormal")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={busy === "mode"}
        onConfirm={async () => {
          await runAction("mode", () => bridge.auth.switchMode("normal"), t("common.saved"), {
            closeLocalStreamsFirst: true,
          })
          setConfirmSwitchNormal(false)
        }}
      />

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null)
        }}
        title={t("desktop.revokeClientConfirmTitle", {
          name: revokeTarget?.client_label || revokeTarget?.platform || "",
        })}
        description={t("desktop.revokeClientConfirmDesc")}
        confirmLabel={t("e2ee.revoke")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={Boolean(revokeTarget && busy === `revoke:${revokeTarget.client_pub_key}`)}
        onConfirm={async () => {
          if (!revokeTarget) return
          const target = revokeTarget
          await runAction(
            `revoke:${target.client_pub_key}`,
            async () => {
              await bridge.pairings.revokeClient(target.client_pub_key)
              await loadClients()
            },
            t("common.saved")
          )
          setRevokeTarget(null)
        }}
      />
    </>
  )

  const conflictBlock = showConflict && conflict ? (
    <div className="space-y-3">
      <div className="flex items-start gap-2.5">
        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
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
  ) : null

  return (
      <>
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
                    <PlayIcon className="size-3.5" />
                    {t("desktop.startConnector")}
                  </Button>
                ) : ownership === "managed" || ownership === "attached" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null}
                    aria-label={
                      ownership === "attached"
                        ? t("desktop.reconnectConnector")
                        : t("desktop.restartConnector")
                    }
                    title={
                      ownership === "attached"
                        ? t("desktop.reconnectConnector")
                        : t("desktop.restartConnector")
                    }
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
                      <LoaderCircleIcon className="size-3.5 animate-spin" />
                    ) : (
                      <RotateCwIcon className="size-3.5" />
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
                  title={t("common.refresh")}
                  onClick={() => void runAction("refresh", () => refreshDesktopState())}
                >
                  <RefreshCwIcon className="size-3.5" />
                </Button>
              </div>
            </Row>

            {status && (
              <Row label={t("desktop.connectorRuntime")}>
                <span className="text-sm text-muted-foreground tabular-nums">
                  {t("desktop.connectorMeta", { version: status.connector_version, pid: status.pid })}
                </span>
              </Row>
            )}

            {desktopState?.dataDir && (
              <Row label={t("desktop.dataDir")} hint={desktopState.dataDir}>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => copy(desktopState.dataDir)}
                >
                  <CopyIcon className="size-3.5" />
                  {t("common.copy")}
                </Button>
              </Row>
            )}

            {!status && desktopState?.lastError && (
              <Row label={t("desktop.ownershipError")} hint={desktopState.lastError} />
            )}

            {conflictBlock && <div className="py-3">{conflictBlock}</div>}
          </Card>
        </Group>

        {status && mode !== "encrypted" && (
          <Group title={t("assistant.mcpTitle")}>
            <Card>
              <LocalMcpRows
                bridge={bridge}
                allowMcp={Boolean(status.allow_mcp)}
                disabled={busy !== null}
                onToggle={(checked) => runAction("mcp", () => bridge.auth.setMcp(checked), t("common.saved"))}
              />
            </Card>
          </Group>
        )}

        {showRemoteControls && (
          <Group title={t("desktop.remoteControlSectionTitle")}>
            <Card>
              <Row
                label={t("desktop.remoteControlToggle")}
                hint={
                  online
                    ? status?.server_url || t("desktop.remoteControlEnabledHint")
                    : t("desktop.remoteControlDisabledHint")
                }
              >
                <Switch
                  checked={online}
                  disabled={busy !== null}
                  aria-label={t("desktop.remoteControlToggle")}
                  onCheckedChange={(checked) => {
                    if (checked) {
                      if (enrolled) {
                        void runAction("online", () => bridge.auth.goOnline(), t("common.saved"), {
                          closeLocalStreamsFirst: true,
                        })
                      } else {
                        void clearLocalOnlyAndEnroll(preferEncrypted ? "encrypted" : "normal")
                      }
                    } else {
                      void runAction("online", () => bridge.auth.goOffline(), t("common.saved"), {
                        closeLocalStreamsFirst: true,
                      })
                    }
                  }}
                />
              </Row>

              <Row
                label={t("desktop.e2eeToggle")}
                hint={e2eeEnabled ? t("desktop.enrollEncryptedDesc") : t("desktop.enrollNormalDesc")}
              >
                <Switch
                  checked={e2eeEnabled}
                  disabled={busy !== null}
                  aria-label={t("desktop.e2eeToggle")}
                  onCheckedChange={(checked) => {
                    if (enrolled) {
                      if (checked) {
                        setConfirmSwitchEncrypted(true)
                      } else {
                        setConfirmSwitchNormal(true)
                      }
                    } else {
                      setPreferEncrypted(checked)
                    }
                  }}
                />
              </Row>

              {enrolled &&
                mode === "encrypted" &&
                desktopState?.pendingPairings.some((p) => isActionablePairingStatus(p.status)) && (
                  <div className="py-1">
                    <p className="pt-2 text-xs font-medium text-muted-foreground">{t("desktop.sasPendingTitle")}</p>
                    <PendingPairingsList onResolved={() => void loadClients()} />
                  </div>
                )}

              {enrolled && mode === "encrypted" && (
                <Row label={t("devices.pairedClients")}>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setShowClients((v) => !v)}
                  >
                    <ShieldCheckIcon className="size-3.5" />
                    {t("devices.pairedClients")}
                  </Button>
                </Row>
              )}

              {enrolled && showClients && mode === "encrypted" && (
                <div className="space-y-2 py-3">
                  {clientsLoading && pairedClients.length === 0 ? (
                    <Note>{t("common.loading")}</Note>
                  ) : clientsError && pairedClients.length === 0 ? (
                    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="min-w-0 flex-1 text-destructive">
                        {t("devices.pairedClientsLoadFailed")} ({clientsError})
                      </span>
                      <Button type="button" variant="outline" size="xs" onClick={() => void loadClients()}>
                        {t("wb.retry")}
                      </Button>
                    </div>
                  ) : pairedClients.length === 0 ? (
                    <Note>{t("devices.noPairedClients")}</Note>
                  ) : (
                    pairedClients.map((client) => (
                      <div
                        key={client.client_pub_key}
                        className="flex items-center justify-between gap-2 rounded-lg bg-background/60 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-medium text-foreground">
                            {client.client_label || client.platform}
                          </p>
                          <p className="truncate font-mono text-muted-foreground">
                            {client.client_pub_key.slice(0, 20)}…
                          </p>
                        </div>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          className="text-destructive hover:text-destructive"
                          aria-label={t("e2ee.revoke")}
                          onClick={() => setRevokeTarget(client)}
                        >
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              )}
            </Card>
          </Group>
        )}

        {(ownership === "managed" || ownership === "attached") && loggedIn && (
          <Group>
            <Card>
              <Row
                label={t("shell.signOut")}
                hint={enrolled ? t("desktop.unbindConfirmDesc") : status?.user?.email || status?.server_url || undefined}
              >
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void runAction(
                      "logout",
                      () => signOutAccount(),
                      t("desktop.signedOutOffline"),
                      { closeLocalStreamsFirst: true, skipDeviceRefresh: true }
                    )
                  }
                >
                  <LogOutIcon className="size-3.5" />
                  {t("shell.signOut")}
                </Button>
              </Row>
            </Card>
          </Group>
        )}

        <Group title={t("desktop.startupSection")}>
          <Card>
            <Row
              label={t("desktop.openAtLogin")}
              hint={
                !loginItemSupported
                  ? t("desktop.openAtLoginUnsupported")
                  : loginItemRequiresApproval
                    ? t("desktop.openAtLoginApproval")
                    : t("desktop.openAtLoginHint")
              }
            >
              <Switch
                checked={openAtLogin}
                disabled={!startupLoaded || !loginItemSupported || startupBusy || busy !== null}
                aria-label={t("desktop.openAtLogin")}
                onCheckedChange={(checked) => void updateStartupPreference({ openAtLogin: checked })}
              />
            </Row>
            {loginItemSupported && (
              <Row
                label={t("desktop.silentLaunch")}
                hint={isMacDesktop ? t("desktop.silentLaunchHintMac") : t("desktop.silentLaunchHint")}
              >
                <Switch
                  checked={silentLaunch}
                  disabled={!startupLoaded || !openAtLogin || startupBusy || busy !== null}
                  aria-label={t("desktop.silentLaunch")}
                  onCheckedChange={(checked) => void updateStartupPreference({ silentLaunch: checked })}
                />
              </Row>
            )}
          </Card>
        </Group>

        <DesktopUpdateSettingsGroup />

        {bridge.factoryReset && (
          <Group title={t("desktop.dangerZone")}>
            <Card>
              <Row
                label={t("desktop.factoryResetTitle")}
                hint={t("desktop.factoryResetHint")}
              >
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => setFactoryResetOpen(true)}
                >
                  <Trash2Icon className="size-3.5" />
                  {t("desktop.factoryResetAction")}
                </Button>
              </Row>
            </Card>
          </Group>
        )}

        <FactoryResetDialog open={factoryResetOpen} onOpenChange={setFactoryResetOpen} />

        {confirmDialogs}
      </>
    )
}
