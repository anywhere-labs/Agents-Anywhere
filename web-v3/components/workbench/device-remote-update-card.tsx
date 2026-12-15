"use client"

// Owner-only remote Desktop update control card mounted in Device Settings › General.
// Subscribes live to `deviceInfoCache` (fed by `aa.v3.Device/watch` `update_updated` events)
// and hydrates on open via `aa.v3.Device/get_update_state`. Hidden on standalone CLI devices
// (`supported === false`) and older Connectors without the remote-update RPCs.

import { useEffect, useState, useSyncExternalStore } from "react"
import {
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SquareIcon,
} from "lucide-react"
import { toast } from "sonner"

import { AnnouncementMarkdown } from "@/components/announcements/announcement-markdown"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { inspectRpcError, isMethodNotFound } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, DeviceRemoteUpdateState } from "@/lib/types/v3"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import { formatSize } from "@/lib/workbench/time"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

function errorKeyFor(code: string | null): Parameters<ReturnType<typeof useI18n>["t"]>[0] {
  switch (code) {
    case "checkFailed":
      return "updates.error.checkFailed"
    case "downloadNotConfigured":
      return "updates.error.downloadNotConfigured"
    case "downloadFailed":
      return "updates.error.downloadFailed"
    case "installFailed":
      return "updates.error.installFailed"
    case "openFailed":
      return "updates.error.openFailed"
    default:
      return "updates.error.actionFailed"
  }
}

export function DeviceRemoteUpdateCard({
  open,
  deviceName,
  tunnelManager,
  device,
  online,
}: {
  open: boolean
  deviceName: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  online: boolean
}) {
  const { t } = useI18n()
  useSyncExternalStore(deviceInfoCache.subscribe, deviceInfoCache.version, deviceInfoCache.version)
  const cached = deviceInfoCache.get(tunnelManager, device?.id).remoteUpdate

  const [pendingAction, setPendingAction] = useState<"check" | "start" | "cancel" | "install" | null>(null)
  const [confirmRestartOpen, setConfirmRestartOpen] = useState(false)
  const [showNotes, setShowNotes] = useState(false)
  const [unsupportedRpc, setUnsupportedRpc] = useState(false)

  // Hydrate once on open if watch stream hasn't already populated remoteUpdate.
  useEffect(() => {
    if (!open || !online || !tunnelManager || !device || cached !== null) return
    let alive = true
    void tunnelManager
      .getDeviceUpdateState(device)
      .then((state) => {
        if (!alive) return
        setUnsupportedRpc(false)
        deviceInfoCache.patchRemoteUpdate(tunnelManager, device.id, state)
      })
      .catch((err) => {
        if (!alive) return
        if (isMethodNotFound(err)) {
          setUnsupportedRpc(true)
        }
      })
    return () => {
      alive = false
    }
  }, [cached, device, online, open, tunnelManager])

  if (unsupportedRpc || !cached || !cached.supported) {
    return null
  }

  const state: DeviceRemoteUpdateState = cached
  const progressValue =
    state.progress_percent ??
    (state.total_bytes && state.total_bytes > 0
      ? Math.min(100, Math.round((state.downloaded_bytes / state.total_bytes) * 100))
      : null)

  const runAction = async (
    action: "check" | "start" | "cancel" | "install",
    fn: () => Promise<DeviceRemoteUpdateState>
  ) => {
    if (!tunnelManager || !device) return
    setPendingAction(action)
    try {
      const next = await fn()
      deviceInfoCache.patchRemoteUpdate(tunnelManager, device.id, next)
      if (action === "cancel") {
        toast.success(t("deviceUpdate.cancelledToast"))
      } else if (action === "install") {
        toast.success(t("deviceUpdate.restartingToast", { name: deviceName }))
      }
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setPendingAction(null)
    }
  }

  const handleCheck = () =>
    void runAction("check", () => tunnelManager!.checkDeviceUpdate(device!))

  const handleStart = () =>
    void runAction("start", () => tunnelManager!.startDeviceUpdate(device!))

  const handleCancel = () =>
    void runAction("cancel", () => tunnelManager!.cancelDeviceUpdate(device!))

  const handleConfirmInstall = () => {
    setConfirmRestartOpen(false)
    void runAction("install", async () => {
      const res = await tunnelManager!.installDeviceUpdate(device!)
      return res.state
    })
  }

  const isChecking = state.status === "checking" || pendingAction === "check"
  const isDownloading = state.status === "downloading"
  const isReady = state.status === "ready"
  const isInstalling = state.status === "installing" || pendingAction === "install"
  const isAvailable = state.status === "available"
  const hasNewVersion = Boolean(state.latest_version && state.latest_version !== state.current_version)

  const statusHint = isChecking
    ? t("deviceUpdate.checking")
    : isInstalling
      ? t("updates.installing")
      : isReady && state.latest_version
        ? state.can_auto_install
          ? t("deviceUpdate.readyHint", { version: state.latest_version })
          : t("deviceUpdate.readyManualHint", { version: state.latest_version })
        : isDownloading && state.latest_version
          ? t("deviceUpdate.downloadingTitle", { version: state.latest_version })
          : isAvailable && state.latest_version
            ? t("deviceUpdate.availableHint", {
                current: state.current_version,
                latest: state.latest_version,
              })
            : state.status === "up_to_date"
              ? t("deviceUpdate.upToDateHint", { version: state.current_version })
              : t("deviceUpdate.currentHint", { version: state.current_version })

  return (
    <>
      <Group title={t("deviceUpdate.title")} description={t("deviceUpdate.desc")}>
        <Card>
          <Row label={t("deviceUpdate.appVersionLabel")} hint={statusHint}>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
              {isDownloading ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!online || pendingAction === "cancel"}
                  onClick={handleCancel}
                >
                  {pendingAction === "cancel" ? (
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                  ) : (
                    <SquareIcon className="size-3" />
                  )}
                  {t("updates.cancelDownload")}
                </Button>
              ) : isReady ? (
                state.can_auto_install ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={!online || isInstalling}
                    onClick={() => setConfirmRestartOpen(true)}
                  >
                    {isInstalling ? (
                      <LoaderCircleIcon className="size-3.5 animate-spin" />
                    ) : (
                      <RotateCcwIcon className="size-3.5" />
                    )}
                    {t("deviceUpdate.restartToLatest")}
                  </Button>
                ) : null
              ) : isAvailable ? (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={!online || isChecking || pendingAction !== null}
                    onClick={handleCheck}
                    aria-label={t("updates.checkNow")}
                    title={t("updates.checkNow")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <RefreshCwIcon className={isChecking ? "size-3.5 animate-spin" : "size-3.5"} />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!online || pendingAction !== null}
                    onClick={handleStart}
                  >
                    {pendingAction === "start" ? (
                      <LoaderCircleIcon className="size-3.5 animate-spin" />
                    ) : (
                      <DownloadIcon className="size-3.5" />
                    )}
                    {t("deviceUpdate.startUpdate")}
                  </Button>
                </>
              ) : isInstalling ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                  {t("updates.installing")}
                </span>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!online || isChecking || pendingAction !== null}
                    onClick={handleCheck}
                  >
                    {isChecking ? (
                      <LoaderCircleIcon className="size-3.5 animate-spin" />
                    ) : (
                      <RefreshCwIcon className="size-3.5" />
                    )}
                    {t("updates.checkNow")}
                  </Button>
                  {state.status !== "up_to_date" && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={!online || isChecking || pendingAction !== null}
                      onClick={handleStart}
                    >
                      {pendingAction === "start" ? (
                        <LoaderCircleIcon className="size-3.5 animate-spin" />
                      ) : (
                        <DownloadIcon className="size-3.5" />
                      )}
                      {t("deviceUpdate.triggerUpdate")}
                    </Button>
                  )}
                </>
              )}
            </div>
          </Row>

          {hasNewVersion && (isAvailable || isDownloading || isReady || isInstalling) && (
            <div className="space-y-3 py-3">
              <div className="flex items-center justify-between gap-3 rounded-xl bg-background px-3 py-2 text-xs tabular-nums">
                <span className="text-muted-foreground">
                  {t("updates.currentVersion", { version: state.current_version })}
                </span>
                <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="font-medium text-foreground">
                  {t("updates.latestVersion", { version: state.latest_version ?? "" })}
                </span>
              </div>

              {(isDownloading || isInstalling) && (
                <div className="space-y-1.5" aria-live="polite">
                  <Progress value={isInstalling ? 100 : progressValue} />
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {isInstalling
                      ? t("deviceUpdate.installingHint")
                      : progressValue !== null && state.total_bytes
                        ? state.bytes_per_second
                          ? t("updates.progressWithSpeed", {
                              percent: progressValue,
                              received: formatSize(state.downloaded_bytes),
                              total: formatSize(state.total_bytes),
                              speed: formatSize(state.bytes_per_second),
                            })
                          : t("updates.progress", {
                              percent: progressValue,
                              received: formatSize(state.downloaded_bytes),
                              total: formatSize(state.total_bytes),
                            })
                        : t("updates.downloadedBytes", { size: formatSize(state.downloaded_bytes) })}
                  </p>
                </div>
              )}

              {state.release_notes && (
                <div className="space-y-1.5">
                  <button
                    type="button"
                    onClick={() => setShowNotes((v) => !v)}
                    className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {showNotes ? (
                      <ChevronDownIcon className="size-3.5" />
                    ) : (
                      <ChevronRightIcon className="size-3.5" />
                    )}
                    {t("updates.releaseNotes")}
                  </button>
                  {showNotes && (
                    <div
                      data-remote-update-release-notes=""
                      className="max-h-48 overflow-y-auto rounded-xl border border-border/60 bg-background px-3.5 py-2.5 text-foreground"
                    >
                      <AnnouncementMarkdown
                        text={state.release_notes}
                        size="compact"
                        animate={false}
                        className="text-[13px] leading-[1.6]"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {state.error && (
            <div className="py-3">
              <div
                role="alert"
                className="flex flex-wrap items-start justify-between gap-3 rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="font-medium">{t(errorKeyFor(state.error))}</p>
                  {state.error_detail && <p className="break-words opacity-85">{state.error_detail}</p>}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={!online || pendingAction !== null}
                  onClick={handleStart}
                >
                  {t("wb.retry")}
                </Button>
              </div>
            </div>
          )}
        </Card>
      </Group>

      <ConfirmDialog
        open={confirmRestartOpen}
        onOpenChange={setConfirmRestartOpen}
        title={t("deviceUpdate.restartConfirmTitle", {
          name: deviceName,
          version: state.latest_version ?? "",
        })}
        description={t("deviceUpdate.restartConfirmDesc")}
        confirmLabel={t("deviceUpdate.restartToLatest")}
        pending={isInstalling}
        onConfirm={handleConfirmInstall}
      />
    </>
  )
}
