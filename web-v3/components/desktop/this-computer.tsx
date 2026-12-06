"use client"

// Desktop "This Computer" control surface (`docs/v3/next-architecture-proposal.md` §2 & §4.3).
//
// Two presentations:
//   - `variant="banner"` (Home `/` & Local Device Overview): stays invisible during healthy operation;
//     surfaces ONLY when user action is needed (lock conflict, Connector error/stopped, or pending enrollment).
//   - `variant="settings"` (Settings › Local): full local Connector runtime controls, cloud toggle, MCP,
//     E2EE mode switch, paired clients, and sign-out/unbind.

import Link from "next/link"
import { useCallback, useEffect, useState } from "react"
import {
  AlertTriangleIcon,
  CloudIcon,
  CloudOffIcon,
  CopyIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  LockOpenIcon,
  LogOutIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UnlinkIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DesktopUpdateSettingsGroup } from "@/components/desktop/desktop-update-provider"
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
import { deviceHref } from "@/lib/workbench/tree"

export function DesktopThisComputer({
  variant = "settings",
  hideOpenWorkbench = false,
}: {
  variant?: "banner" | "settings"
  hideOpenWorkbench?: boolean
}) {
  const { t } = useI18n()
  const { desktopState, devices, tunnelManager, refreshDesktopState, refreshDevices } = useWorkbench()

  const [busy, setBusy] = useState<string | null>(null)
  const [enrollChoice, setEnrollChoice] = useState<DeviceMode | null>(null)
  const [localOnlyProfiles, setLocalOnlyProfiles] = useState<string[]>([])
  const [pairedClients, setPairedClients] = useState<PairedClientsListResponse["clients"]>([])
  const [showClients, setShowClients] = useState(false)

  // Destructive / mode-switch confirmation dialogs (Anywhere UI SKILL.md §4)
  const [confirmUnbind, setConfirmUnbind] = useState(false)
  const [confirmSwitchNormal, setConfirmSwitchNormal] = useState(false)
  const [confirmSwitchEncrypted, setConfirmSwitchEncrypted] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<PairedClientsListResponse["clients"][number] | null>(null)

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
  const isMarkedLocalOnly = Boolean(activeProfileId && localOnlyProfiles.includes(activeProfileId))

  useEffect(() => {
    if (!bridge) return
    void bridge.settings
      .get()
      .then((s) => {
        if (Array.isArray(s.localOnlyProfiles)) setLocalOnlyProfiles(s.localOnlyProfiles)
      })
      .catch(() => undefined)
  }, [bridge])

  const loadClients = useCallback(async () => {
    if (!bridge) return
    try {
      const res = await bridge.pairings.listClients()
      setPairedClients(res.clients)
    } catch {
      setPairedClients([])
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

  const needsActionOnHome =
    ownership === "conflict" ||
    ownership === "error" ||
    ownership === "stopped" ||
    (loggedIn && !enrolled && !isMarkedLocalOnly)

  if (variant === "banner" && !needsActionOnHome) {
    return null
  }

  const runAction = async (key: string, task: () => Promise<unknown>, okMsg?: string) => {
    setBusy(key)
    try {
      await task()
      await refreshDesktopState()
      await refreshDevices()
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

  const markLocalOnly = async () => {
    if (!activeProfileId) return
    const next = [...new Set([...localOnlyProfiles, activeProfileId])]
    setLocalOnlyProfiles(next)
    if (bridge.settings.update) {
      await bridge.settings.update({ localOnlyProfiles: next }).catch(() => undefined)
    }
    toast.success(t("desktop.stayLocalOnlyDone"))
  }

  const clearLocalOnlyAndEnroll = async (choice: DeviceMode) => {
    if (activeProfileId && localOnlyProfiles.includes(activeProfileId)) {
      const next = localOnlyProfiles.filter((id) => id !== activeProfileId)
      setLocalOnlyProfiles(next)
      await bridge.settings.update?.({ localOnlyProfiles: next }).catch(() => undefined)
    }
    await runAction("enroll", () => bridge.auth.enrollOnline(choice), t("desktop.enrollDone"))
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
  const showEnroll = (ownership === "managed" || ownership === "attached") && loggedIn && !enrolled
  const showCloudControls =
    variant === "settings" &&
    (ownership === "managed" || ownership === "attached") &&
    loggedIn &&
    enrolled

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
          await runAction("mode", () => bridge.auth.switchMode("encrypted"), t("common.saved"))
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
          await runAction("mode", () => bridge.auth.switchMode("normal"), t("common.saved"))
          setConfirmSwitchNormal(false)
        }}
      />

      <ConfirmDialog
        open={confirmUnbind}
        onOpenChange={setConfirmUnbind}
        title={t("desktop.unbindConfirmTitle")}
        description={t("desktop.unbindConfirmDesc")}
        confirmLabel={t("desktop.unbindDevice")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={busy === "unbind"}
        onConfirm={async () => {
          await runAction("unbind", () => bridge.auth.logout({ unbind: true }), t("desktop.unbound"))
          setConfirmUnbind(false)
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

  const enrollBlock = (compactActions: boolean) => (
    <div className="space-y-3">
      <div className="grid gap-2.5 sm:grid-cols-2">
        <button
          type="button"
          aria-pressed={enrollChoice === "encrypted"}
          onClick={() => setEnrollChoice("encrypted")}
          className={`rounded-xl p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
            enrollChoice === "encrypted"
              ? "bg-secondary ring-2 ring-foreground"
              : "bg-background/60 hover:bg-surface-hover"
          }`}
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <LockIcon className="size-3.5 text-success" />
            {t("devices.modeEncrypted")}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {t("desktop.enrollEncryptedDesc")}
          </p>
        </button>
        <button
          type="button"
          aria-pressed={enrollChoice === "normal"}
          onClick={() => setEnrollChoice("normal")}
          className={`rounded-xl p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
            enrollChoice === "normal"
              ? "bg-secondary ring-2 ring-foreground"
              : "bg-background/60 hover:bg-surface-hover"
          }`}
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <LockOpenIcon className="size-3.5 text-muted-foreground" />
            {t("devices.modeNormal")}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {t("desktop.enrollNormalDesc")}
          </p>
        </button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {!isMarkedLocalOnly && (
            <Button
              variant="outline"
              size={compactActions ? "xs" : "sm"}
              disabled={busy !== null}
              onClick={() => void markLocalOnly()}
            >
              {t("desktop.stayLocalOnly")}
            </Button>
          )}
          <Button
            variant="ghost"
            size={compactActions ? "xs" : "sm"}
            disabled={busy !== null}
            onClick={() =>
              void runAction("logout", () => bridge.auth.logout({ unbind: false }), t("shell.signOut"))
            }
          >
            <LogOutIcon className="size-3.5" />
            {t("shell.signOut")}
          </Button>
        </div>
        <Button
          size="sm"
          disabled={!enrollChoice || busy !== null}
          onClick={() => {
            if (!enrollChoice) return
            void clearLocalOnlyAndEnroll(enrollChoice)
          }}
        >
          {busy === "enroll" && <LoaderCircleIcon className="size-3.5 animate-spin" />}
          {t("desktop.enrollConfirm")}
        </Button>
      </div>
    </div>
  )

  if (variant === "settings") {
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

        {showEnroll && (
          <Group title={t("desktop.enrollTitle")} description={t("desktop.enrollDesc")}>
            <Card>
              <div className="py-3">{enrollBlock(false)}</div>
            </Card>
          </Group>
        )}

        {showCloudControls && (
          <>
            <Group title={t("desktop.cloudSectionTitle")}>
              <Card>
                <Row label={t("desktop.cloudOnlineToggle")} hint={status?.server_url || undefined}>
                  <Switch
                    checked={online}
                    disabled={busy !== null}
                    aria-label={t("desktop.cloudOnlineToggle")}
                    onCheckedChange={(checked) =>
                      void runAction(
                        "online",
                        () => (checked ? bridge.auth.goOnline() : bridge.auth.goOffline()),
                        t("common.saved")
                      )
                    }
                  />
                </Row>

                <Row
                  label={t("devices.mode")}
                  hint={mode === "encrypted" ? t("devices.modeEncrypted") : t("devices.modeNormal")}
                >
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => {
                      if (mode === "encrypted") {
                        setConfirmSwitchNormal(true)
                      } else {
                        setConfirmSwitchEncrypted(true)
                      }
                    }}
                  >
                    {mode === "encrypted" ? (
                      <>
                        <LockOpenIcon className="size-3.5" />
                        {t("desktop.switchToNormal")}
                      </>
                    ) : (
                      <>
                        <LockIcon className="size-3.5" />
                        {t("desktop.switchToEncrypted")}
                      </>
                    )}
                  </Button>
                </Row>

                {mode === "encrypted" &&
                  desktopState?.pendingPairings.some((p) => isActionablePairingStatus(p.status)) && (
                    <div className="py-1">
                      <p className="pt-2 text-xs font-medium text-muted-foreground">{t("desktop.sasPendingTitle")}</p>
                      <PendingPairingsList onResolved={() => void loadClients()} />
                    </div>
                  )}

                {mode === "encrypted" && (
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

                {showClients && mode === "encrypted" && (
                  <div className="space-y-2 py-3">
                    {pairedClients.length === 0 ? (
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

            <Group>
              <Card>
                <Row label={t("desktop.unbindDevice")} hint={t("desktop.unbindConfirmDesc")}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() =>
                        void runAction("logout", () => bridge.auth.logout({ unbind: false }), t("shell.signOut"))
                      }
                    >
                      <LogOutIcon className="size-3.5" />
                      {t("shell.signOut")}
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => setConfirmUnbind(true)}
                    >
                      <UnlinkIcon className="size-3.5" />
                      {t("desktop.unbindDevice")}
                    </Button>
                  </div>
                </Row>
              </Card>
            </Group>
          </>
        )}

        <DesktopUpdateSettingsGroup />

        {confirmDialogs}
      </>
    )
  }

  // Banner presentation: surfaced only when action is required (conflict, stopped/error, pending enrollment).
  return (
    <>
      <section className="space-y-4 rounded-2xl bg-card p-4">
        <div className="flex flex-wrap items-center gap-3">
          <LaptopIcon className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-sm font-semibold text-foreground">
                {status?.device_name || t("desktop.thisComputer")}
              </h2>
              {ownershipBadge()}
              {modeBadge}
            </div>
            <p className="mt-1 truncate text-xs text-muted-foreground tabular-nums">
              {status
                ? `${t("desktop.connectorMeta", { version: status.connector_version, pid: status.pid })} · ${desktopState?.dataDir ?? ""}`
                : desktopState?.lastError || t("desktop.localReadyHint")}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {!hideOpenWorkbench && localConn && (
              <Button variant="outline" size="sm" render={<Link href={deviceHref(localConn.deviceId)} />} nativeButton={false}>
                {t("desktop.openWorkbench")}
              </Button>
            )}
            {(ownership === "stopped" || ownership === "error") && (
              <Button
                size="sm"
                disabled={busy !== null}
                onClick={() => void runAction("start", () => bridge.connector.start())}
              >
                <PlayIcon className="size-3.5" />
                {t("desktop.startConnector")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={busy !== null}
              aria-label={t("common.refresh")}
              onClick={() => void runAction("refresh", () => refreshDesktopState())}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        {conflictBlock && <div className="border-t border-border pt-3">{conflictBlock}</div>}

        {showEnroll && (
          <div className="space-y-3 border-t border-border pt-3">
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-foreground">{t("desktop.enrollTitle")}</p>
              <p className="text-xs text-muted-foreground">{t("desktop.enrollDesc")}</p>
            </div>
            {enrollBlock(true)}
          </div>
        )}
      </section>

      {confirmDialogs}
    </>
  )
}
