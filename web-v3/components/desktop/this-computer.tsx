"use client"

// Desktop "This Computer" control surface (`docs/v3/next-architecture-proposal.md` §2 & §4.3).
//
// Two presentations:
//   - `variant="banner"` (Home `/`): stays completely invisible during smooth Local-First or online operation
//     so `/` stays focused on `<NewConversation />`. Surfaces ONLY when user action is needed: lock conflict,
//     Connector error/stopped, or pending first-time enrollment choice (unless the user chose "Keep local-only").
//   - `variant="full"` (Local `/devices/<localId>`): full host status, Cloud SSO login (driven solely by
//     ConnectorSupervisor's `login_watch` with real `loginCancel`, zero `setInterval` leak), explicit no-default
//     enrollment (`encrypted` vs `normal` vs "Keep local-only"), online toggle, MCP toggle, mode switch & unbind
//     (all destructive changes guarded by `ConfirmDialog`), and paired clients list.

import Link from "next/link"
import { useCallback, useEffect, useState } from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CloudIcon,
  CloudOffIcon,
  CopyIcon,
  ExternalLinkIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  LockOpenIcon,
  LogOutIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SquareIcon,
  Trash2Icon,
  UnlinkIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DesktopServerChoice } from "@/components/desktop/desktop-server-choice"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { APP_CONFIG } from "@/lib/config"
import {
  ensureDesktopAllowedOrigin,
  getDesktopBridge,
  type LocalAdminLoginStart,
  type PairedClientsListResponse,
} from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceMode } from "@/lib/types/v3"
import { deviceHref } from "@/lib/workbench/tree"

export function DesktopThisComputer({ variant = "full" }: { variant?: "banner" | "full" }) {
  const { t } = useI18n()
  const { desktopState, preferences, refreshDesktopState, refreshDevices } = useWorkbench()

  const [busy, setBusy] = useState<string | null>(null)
  const [loginBusyTarget, setLoginBusyTarget] = useState<"cloud" | "server" | null>(null)
  const [loginError, setLoginError] = useState<string | null>(null)
  const [serverUrl, setServerUrl] = useState(preferences.defaultServerUrl || "")
  const [loginPrompt, setLoginPrompt] = useState<LocalAdminLoginStart | null>(null)
  const [enrollChoice, setEnrollChoice] = useState<DeviceMode | null>(null)
  const [localOnlyProfiles, setLocalOnlyProfiles] = useState<string[]>([])
  const [pairedClients, setPairedClients] = useState<PairedClientsListResponse["clients"]>([])
  const [showClients, setShowClients] = useState(false)

  // Destructive confirmation dialogs (Anywhere UI SKILL.md §4)
  const [confirmUnbind, setConfirmUnbind] = useState(false)
  const [confirmSwitchNormal, setConfirmSwitchNormal] = useState(false)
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
        if (s.controlUrl) setServerUrl((prev) => prev || s.controlUrl)
        if (Array.isArray(s.localOnlyProfiles)) setLocalOnlyProfiles(s.localOnlyProfiles)
      })
      .catch(() => undefined)
  }, [bridge])

  const activeLoginPrompt = loggedIn ? null : loginPrompt

  // Clear pending login prompt automatically as soon as ConnectorSupervisor's `login_watch` marks us logged in.
  useEffect(() => {
    if (!loggedIn || !loginPrompt) return
    let active = true
    queueMicrotask(() => {
      if (active) setLoginPrompt(null)
    })
    toast.success(t("desktop.loginComplete"))
    void refreshDevices()
    return () => {
      active = false
    }
  }, [loggedIn, loginPrompt, refreshDevices, t])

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
      if (okMsg) toast.success(okMsg)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const startLoginWithUrl = async (target: "cloud" | "server", targetUrl: string) => {
    setBusy("login")
    setLoginBusyTarget(target)
    setLoginError(null)
    try {
      await bridge.settings.setControlUrl(targetUrl).catch(() => undefined)
      await ensureDesktopAllowedOrigin(targetUrl)
      setServerUrl(targetUrl)
      const started = await bridge.auth.loginStart({
        serverUrl: targetUrl,
        openBrowser: true,
        watch: true,
      })
      setLoginPrompt(started)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setLoginError(msg)
      toast.error(msg)
    } finally {
      setBusy(null)
      setLoginBusyTarget(null)
    }
  }

  const cancelLogin = async () => {
    setLoginPrompt(null)
    if (bridge.auth.loginCancel) {
      await bridge.auth.loginCancel().catch(() => undefined)
    }
    toast.info(t("desktop.loginCancelled"))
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

  return (
    <>
      <section className="space-y-4 rounded-card bg-card p-5">
        {/* Header: Local-First machine status & ownership (borderless icon per Anywhere UI SKILL.md §1) */}
        <div className="flex flex-wrap items-center gap-3">
          <LaptopIcon className="size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-sm font-semibold text-foreground">
                {status?.device_name || t("desktop.thisComputer")}
              </h2>
              {ownershipBadge()}
              {online ? (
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
              )}
            </div>
            <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
              {status
                ? `${t("desktop.connectorMeta", { version: status.connector_version, pid: status.pid })} · ${desktopState?.dataDir ?? ""}`
                : desktopState?.lastError || t("desktop.localReadyHint")}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {variant === "banner" && localConn && (
              <Button variant="outline" size="sm" render={<Link href={deviceHref(localConn.deviceId)} />} nativeButton={false}>
                {t("desktop.openWorkbench")}
              </Button>
            )}
            {ownership === "stopped" || ownership === "error" ? (
              <Button
                size="sm"
                disabled={busy !== null}
                onClick={() => void runAction("start", () => bridge.connector.start())}
              >
                <PlayIcon className="size-3.5" />
                {t("desktop.startConnector")}
              </Button>
            ) : ownership === "managed" && variant === "full" ? (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy !== null}
                aria-label={t("desktop.stopConnector")}
                title={t("desktop.stopConnector")}
                onClick={() => void runAction("stop", () => bridge.connector.stop())}
              >
                <SquareIcon className="size-3.5" />
              </Button>
            ) : null}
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

        {/* Conflict Resolution Banner (incompatible version or unresponsive lock) */}
        {ownership === "conflict" && conflict && (
          <div className="space-y-3 rounded-2xl bg-background p-4">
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
                onClick={() =>
                  void runAction("conflict", () => bridge.connector.resolveConflict("replace"))
                }
              >
                {t("desktop.conflictReplace")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() =>
                  void runAction("conflict", () => bridge.connector.resolveConflict("retry"))
                }
              >
                {t("desktop.conflictRetry")}
              </Button>
            </div>
          </div>
        )}

        {/* Stage 1: Offline Ready + Optional Cloud SSO Sign-In (full view only) */}
        {variant === "full" && (ownership === "managed" || ownership === "attached") && !loggedIn && (
          <div className="space-y-3 rounded-2xl bg-background p-4">
            <div className="flex items-start gap-2.5">
              <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-success" />
              <div className="space-y-0.5">
                <p className="text-xs font-medium text-foreground">{t("desktop.offlineReadyTitle")}</p>
                <p className="text-xs text-muted-foreground">{t("desktop.offlineReadyDesc")}</p>
              </div>
            </div>

            {!activeLoginPrompt ? (
              <div className="pt-1">
                <DesktopServerChoice
                  compact
                  busyTarget={loginBusyTarget}
                  disabled={busy !== null && loginBusyTarget === null}
                  initialCustomUrl={serverUrl}
                  error={loginError}
                  onClearError={() => setLoginError(null)}
                  onConnectCloud={() => startLoginWithUrl("cloud", APP_CONFIG.cloudServerUrl)}
                  onConnectCustom={(url) => startLoginWithUrl("server", url)}
                />
              </div>
            ) : (
              <div className="space-y-3 rounded-xl bg-card p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">{t("desktop.loginWaiting")}</span>
                  <Button variant="ghost" size="xs" onClick={() => void cancelLogin()}>
                    {t("common.cancel")}
                  </Button>
                </div>
                <div className="flex items-center justify-between gap-3 rounded-xl bg-background px-4 py-3">
                  <span className="font-mono text-xl font-semibold tracking-widest text-foreground tabular-nums">
                    {activeLoginPrompt.user_code}
                  </span>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("common.copy")}
                      onClick={() =>
                        void navigator.clipboard
                          ?.writeText(activeLoginPrompt.user_code)
                          .then(() => toast.success(t("common.copied")))
                          .catch(() => toast.error(t("common.copyFailed")))
                      }
                    >
                      <CopyIcon className="size-3.5" />
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        void bridge.openExternal(
                          activeLoginPrompt.verification_uri_complete || activeLoginPrompt.verification_uri
                        )
                      }
                    >
                      <ExternalLinkIcon className="size-3" />
                      {t("desktop.openClaimPage")}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Stage 2: Explicit No-Default Two-Choice Enrollment (encrypted vs normal vs keep local-only) */}
        {(ownership === "managed" || ownership === "attached") && loggedIn && !enrolled && (
          <div className="space-y-3 rounded-2xl bg-background p-4">
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-foreground">{t("desktop.enrollTitle")}</p>
              <p className="text-xs text-muted-foreground">{t("desktop.enrollDesc")}</p>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <button
                type="button"
                aria-pressed={enrollChoice === "encrypted"}
                onClick={() => setEnrollChoice("encrypted")}
                className={`rounded-card p-3.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  enrollChoice === "encrypted"
                    ? "bg-secondary ring-2 ring-foreground"
                    : "bg-card hover:bg-surface-hover"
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
                className={`rounded-card p-3.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  enrollChoice === "normal"
                    ? "bg-secondary ring-2 ring-foreground"
                    : "bg-card hover:bg-surface-hover"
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
                    size="xs"
                    disabled={busy !== null}
                    onClick={() => void markLocalOnly()}
                  >
                    {t("desktop.stayLocalOnly")}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="xs"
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
        )}

        {/* Stage 3: Enrolled Cloud Sync Controls (full view only) */}
        {variant === "full" && (ownership === "managed" || ownership === "attached") && loggedIn && enrolled && (
          <div className="space-y-3 rounded-2xl bg-background p-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium text-foreground">{t("desktop.cloudOnlineToggle")}</p>
                <p className="truncate text-muted-foreground">{status?.server_url}</p>
              </div>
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
            </div>

            {mode === "normal" && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <div>
                  <p className="font-medium text-foreground">{t("devices.allowMcp")}</p>
                  <p className="text-muted-foreground">{t("devices.allowMcpDesc")}</p>
                </div>
                <Switch
                  checked={Boolean(status?.allow_mcp)}
                  disabled={busy !== null}
                  aria-label={t("devices.allowMcp")}
                  onCheckedChange={(checked) =>
                    void runAction("mcp", () => bridge.auth.setMcp(Boolean(checked)), t("common.saved"))
                  }
                />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <Button
                variant="outline"
                size="xs"
                disabled={busy !== null}
                onClick={() => {
                  if (mode === "encrypted") {
                    setConfirmSwitchNormal(true)
                  } else {
                    void runAction("mode", () => bridge.auth.switchMode("encrypted"), t("common.saved"))
                  }
                }}
              >
                {mode === "encrypted" ? (
                  <>
                    <LockOpenIcon className="size-3" />
                    {t("desktop.switchToNormal")}
                  </>
                ) : (
                  <>
                    <LockIcon className="size-3" />
                    {t("desktop.switchToEncrypted")}
                  </>
                )}
              </Button>

              {mode === "encrypted" && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => setShowClients((v) => !v)}
                >
                  <ShieldCheckIcon className="size-3" />
                  {t("devices.pairedClients")}
                </Button>
              )}

              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy !== null}
                  onClick={() =>
                    void runAction("logout", () => bridge.auth.logout({ unbind: false }), t("shell.signOut"))
                  }
                >
                  <LogOutIcon className="size-3" />
                  {t("shell.signOut")}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-destructive hover:text-destructive"
                  disabled={busy !== null}
                  onClick={() => setConfirmUnbind(true)}
                >
                  <UnlinkIcon className="size-3" />
                  {t("desktop.unbindDevice")}
                </Button>
              </div>
            </div>

            {showClients && mode === "encrypted" && (
              <div className="space-y-2 border-t border-border pt-3">
                {pairedClients.length === 0 ? (
                  <p className="text-muted-foreground">{t("devices.noPairedClients")}</p>
                ) : (
                  pairedClients.map((client) => (
                    <div
                      key={client.client_pub_key}
                      className="flex items-center justify-between gap-2 rounded-xl bg-card px-3 py-2"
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
          </div>
        )}
      </section>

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
}
