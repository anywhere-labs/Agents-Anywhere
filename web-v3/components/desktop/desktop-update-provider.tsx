"use client"

// Desktop software updates context, calm sidebar pill, update modal dialog, and Settings › Local group.
// Supports seamless background auto-update (Generic HTTPS Feed via electron-updater) and v2-compatible
// `/healthz` + streaming installer fallback. Completely inert on Web (`getDesktopBridge()?.updates` is absent).

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import {
  ArrowRightIcon,
  DownloadIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Progress } from "@/components/ui/progress"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import type { MessageKey } from "@/lib/i18n"
import {
  getDesktopBridge,
  type DesktopBridge,
  type DesktopUpdateErrorCode,
  type DesktopUpdatePreferences,
  type DesktopUpdateState,
} from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { formatSize, shortAgo } from "@/lib/workbench/time"

interface DesktopUpdatesContextValue {
  state: DesktopUpdateState | null
  busy: boolean
  check: () => Promise<void>
  download: () => Promise<void>
  cancel: () => Promise<void>
  install: () => Promise<void>
  ignore: () => Promise<void>
  openDialog: () => Promise<void>
  closeDialog: () => Promise<void>
  setPreferences: (patch: DesktopUpdatePreferences) => Promise<void>
}

const DesktopUpdatesContext = createContext<DesktopUpdatesContextValue>({
  state: null,
  busy: false,
  check: async () => undefined,
  download: async () => undefined,
  cancel: async () => undefined,
  install: async () => undefined,
  ignore: async () => undefined,
  openDialog: async () => undefined,
  closeDialog: async () => undefined,
  setPreferences: async () => undefined,
})

export function useDesktopUpdates(): DesktopUpdatesContextValue {
  return useContext(DesktopUpdatesContext)
}

function errorKeyFor(code: DesktopUpdateErrorCode): MessageKey {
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
    case "ignoreFailed":
      return "updates.error.ignoreFailed"
  }
}

export function DesktopUpdateProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const { activeAccount } = useWorkbench()
  const [state, setState] = useState<DesktopUpdateState | null>(null)
  const [pending, setPending] = useState(false)
  const notifiedReadyVersionRef = useRef<string | null>(null)
  const serverUrl = activeAccount?.serverUrl?.trim() || null

  const accept = useCallback((next: DesktopUpdateState | null) => {
    if (!next) return
    setState((prev) => (!prev || next.revision >= prev.revision ? next : prev))
  }, [])

  useEffect(() => {
    const updates = getDesktopBridge()?.updates
    if (!updates) return
    let alive = true
    const onState = (next: DesktopUpdateState) => {
      if (alive) accept(next)
    }
    const unsub = updates.onState(onState)
    void updates
      .getState()
      .then((initial) => {
        if (alive) accept(initial)
      })
      .catch(() => undefined)
    return () => {
      alive = false
      unsub()
    }
  }, [accept])

  useEffect(() => {
    const updates = getDesktopBridge()?.updates
    if (!updates) return
    let alive = true
    void updates
      .syncSession(serverUrl)
      .then((next) => {
        if (alive) accept(next)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [accept, serverUrl])

  const runAction = useCallback(
    async (fn: (updates: NonNullable<DesktopBridge["updates"]>) => Promise<DesktopUpdateState>) => {
      const updates = getDesktopBridge()?.updates
      if (!updates) return
      setPending(true)
      try {
        const next = await fn(updates)
        accept(next)
      } catch {
        toast.error(t("updates.error.actionFailed"))
      } finally {
        setPending(false)
      }
    },
    [accept, t]
  )

  const check = useCallback(() => runAction((u) => u.check()), [runAction])
  const download = useCallback(() => runAction((u) => u.download()), [runAction])
  const cancel = useCallback(
    () => runAction((u) => (u.cancel ? u.cancel() : u.getState())),
    [runAction]
  )
  const install = useCallback(() => runAction((u) => u.install()), [runAction])
  const ignore = useCallback(() => runAction((u) => u.ignore()), [runAction])
  const openDialog = useCallback(() => runAction((u) => u.openDialog()), [runAction])
  const closeDialog = useCallback(() => runAction((u) => u.closeDialog()), [runAction])
  const setPreferences = useCallback(
    (patch: DesktopUpdatePreferences) => runAction((u) => u.setPreferences(patch)),
    [runAction]
  )

  // Show one calm, actionable toast when a seamless background download completes.
  useEffect(() => {
    if (!state || state.status !== "ready" || state.mode !== "auto" || !state.latestVersion) return
    if (notifiedReadyVersionRef.current === state.latestVersion) return
    notifiedReadyVersionRef.current = state.latestVersion
    if (state.dialogOpen) return
    toast(t("updates.toastReadyTitle", { version: state.latestVersion }), {
      description: t("updates.toastReadyDesc"),
      action: {
        label: t("updates.toastRestart"),
        onClick: () => {
          void install()
        },
      },
    })
  }, [install, state, t])

  const busy =
    pending ||
    state?.status === "checking" ||
    state?.status === "downloading" ||
    state?.status === "installing"

  const value = useMemo<DesktopUpdatesContextValue>(
    () => ({
      state,
      busy,
      check,
      download,
      cancel,
      install,
      ignore,
      openDialog,
      closeDialog,
      setPreferences,
    }),
    [busy, cancel, check, closeDialog, download, ignore, install, openDialog, setPreferences, state]
  )

  const showDialog = Boolean(
    state?.dialogOpen &&
      (state.status === "available" ||
        state.status === "downloading" ||
        state.status === "ready" ||
        state.status === "installing" ||
        state.status === "error")
  )

  const versionLabel = state?.latestVersion ?? state?.currentVersion ?? ""
  const progressValue =
    state?.progressPercent ??
    (state?.totalBytes && state.totalBytes > 0
      ? Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100))
      : null)

  const dialogTitle =
    state?.status === "ready"
      ? t("updates.readyTitle", { version: versionLabel })
      : state?.status === "downloading"
        ? t("updates.downloadingTitle", { version: versionLabel })
        : t("updates.availableTitle", { version: versionLabel })

  const dialogDescription =
    state?.status === "ready"
      ? state.mode === "auto"
        ? t("updates.readyDesc")
        : t("updates.installerReadyDesc")
      : state?.status === "downloading"
        ? t("updates.downloadingHint")
        : t("updates.availableDesc")

  return (
    <DesktopUpdatesContext.Provider value={value}>
      {children}
      <Dialog
        open={showDialog}
        onOpenChange={(open) => {
          if (!open && state?.status !== "installing") {
            void closeDialog()
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{dialogTitle}</DialogTitle>
            <DialogDescription>{dialogDescription}</DialogDescription>
          </DialogHeader>

          {state && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3 rounded-xl bg-background px-3.5 py-2.5 text-xs tabular-nums">
                <span className="text-muted-foreground">
                  {t("updates.currentVersion", { version: state.currentVersion })}
                </span>
                {state.latestVersion && (
                  <>
                    <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="font-medium text-foreground">
                      {t("updates.latestVersion", { version: state.latestVersion })}
                    </span>
                  </>
                )}
              </div>

              {state.releaseNotes && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-muted-foreground">{t("updates.releaseNotes")}</p>
                  <div className="max-h-40 overflow-y-auto rounded-xl bg-background px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap text-foreground-secondary">
                    {state.releaseNotes}
                  </div>
                </div>
              )}

              {(state.status === "downloading" || state.status === "installing") && (
                <div className="space-y-2" aria-live="polite">
                  <Progress value={state.status === "installing" ? 100 : progressValue} />
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {state.status === "installing"
                      ? state.mode === "auto"
                        ? t("updates.installing")
                        : t("updates.openingInstaller")
                      : progressValue !== null && state.totalBytes
                        ? state.bytesPerSecond
                          ? t("updates.progressWithSpeed", {
                              percent: progressValue,
                              received: formatSize(state.downloadedBytes),
                              total: formatSize(state.totalBytes),
                              speed: formatSize(state.bytesPerSecond),
                            })
                          : t("updates.progress", {
                              percent: progressValue,
                              received: formatSize(state.downloadedBytes),
                              total: formatSize(state.totalBytes),
                            })
                        : t("updates.downloadedBytes", { size: formatSize(state.downloadedBytes) })}
                  </p>
                </div>
              )}

              {state.error && (
                <div role="alert" className="space-y-0.5 rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
                  <p className="font-medium">{t(errorKeyFor(state.error))}</p>
                  {state.errorDetail && <p className="break-words opacity-85">{state.errorDetail}</p>}
                </div>
              )}
            </div>
          )}

          <DialogFooter className="gap-2">
            {state?.status === "available" && (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void ignore()}>
                {t("updates.ignore")}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={state?.status === "installing"}
              onClick={() => void closeDialog()}
            >
              {t("updates.later")}
            </Button>
            {state?.status === "ready" ? (
              <Button size="sm" disabled={busy} onClick={() => void install()}>
                <RotateCcwIcon className="size-3.5" />
                {state.mode === "auto" ? t("updates.restartToUpdate") : t("updates.openInstaller")}
              </Button>
            ) : state?.status === "downloading" ? (
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => void cancel()}
              >
                {t("updates.cancelDownload")}
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={busy || !state?.latestVersion}
                onClick={() => void download()}
              >
                {busy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <DownloadIcon className="size-3.5" />}
                {t("updates.downloadNow")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DesktopUpdatesContext.Provider>
  )
}

/** Calm sidebar footer update indicator (renders only when an update is downloading, ready, or unignored). */
export function DesktopUpdateBanner() {
  const { t } = useI18n()
  const { state, openDialog, install } = useDesktopUpdates()
  if (!state || !state.latestVersion) return null

  const visible =
    state.status === "ready" ||
    state.status === "downloading" ||
    (state.status === "available" && !state.ignored)
  if (!visible) return null

  const isReady = state.status === "ready"
  const isDownloading = state.status === "downloading"
  const pct = state.progressPercent

  const label = isReady
    ? t("updates.sidebarReady", { version: state.latestVersion })
    : isDownloading
      ? pct !== null
        ? t("updates.sidebarDownloading", { version: state.latestVersion, percent: pct })
        : t("updates.sidebarDownloadingUnknown", { version: state.latestVersion })
      : t("updates.sidebarAvailable", { version: state.latestVersion })

  return (
    <div className="mb-1.5">
      <Button
        type="button"
        variant={isReady ? "secondary" : "ghost"}
        onClick={() => {
          void openDialog()
        }}
        onContextMenu={(e) => {
          if (isReady) {
            e.preventDefault()
            void install()
          }
        }}
        className="h-9 w-full justify-start gap-2 rounded-[14px] px-3 text-xs font-medium text-sidebar-foreground hover:bg-sidebar-accent"
      >
        {isDownloading ? (
          <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
        ) : isReady ? (
          <span className="size-2 shrink-0 rounded-full bg-success" aria-hidden />
        ) : (
          <DownloadIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate text-left tabular-nums">{label}</span>
      </Button>
    </div>
  )
}

/** Settings › Local software update controls (manual check, progress, auto-download, prerelease channel). */
export function DesktopUpdateSettingsGroup() {
  const { t, locale } = useI18n()
  const { state, busy, check, download, install, openDialog, setPreferences } = useDesktopUpdates()
  if (!getDesktopBridge()?.updates || !state) return null

  const statusText = (() => {
    if (state.status === "checking") return t("updates.checking")
    if (state.status === "ready" && state.latestVersion) {
      return t("updates.readyTitle", { version: state.latestVersion })
    }
    if (state.status === "downloading" && state.latestVersion) {
      return state.progressPercent !== null
        ? t("updates.sidebarDownloading", { version: state.latestVersion, percent: state.progressPercent })
        : t("updates.sidebarDownloadingUnknown", { version: state.latestVersion })
    }
    if (state.status === "available" && state.latestVersion) {
      return t("updates.availableTitle", { version: state.latestVersion })
    }
    if (state.status === "installing") {
      return state.mode === "auto" ? t("updates.installing") : t("updates.openingInstaller")
    }
    if (state.status === "error" && state.error) {
      return t(errorKeyFor(state.error))
    }
    if (state.status === "upToDate") return t("updates.upToDate")
    return state.lastCheckedAt
      ? t("updates.lastChecked", { time: shortAgo(state.lastCheckedAt, locale) })
      : t("updates.upToDate")
  })()

  const showSecondaryDetails =
    state.status === "available" || state.status === "downloading" || state.status === "ready"

  return (
    <Group title={t("updates.groupTitle")}>
      <Card>
        <Row
          label={`${t("updates.versionLabel")} · v${state.currentVersion}`}
          hint={
            state.lastCheckedAt && state.status !== "checking" && state.status !== "idle"
              ? `${statusText} · ${t("updates.lastChecked", { time: shortAgo(state.lastCheckedAt, locale) })}`
              : statusText
          }
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {showSecondaryDetails && (
              <Button variant="ghost" size="sm" onClick={() => void openDialog()}>
                {t("updates.viewDetails")}
              </Button>
            )}
            {state.status === "ready" ? (
              <Button size="sm" disabled={busy} onClick={() => void install()}>
                <RotateCcwIcon className="size-3.5" />
                {state.mode === "auto" ? t("updates.restartToUpdate") : t("updates.openInstaller")}
              </Button>
            ) : state.status === "available" ? (
              <Button size="sm" disabled={busy} onClick={() => void download()}>
                <DownloadIcon className="size-3.5" />
                {t("updates.downloadNow")}
              </Button>
            ) : (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void check()}>
                <RefreshCwIcon className={busy ? "size-3.5 animate-spin" : "size-3.5"} />
                {state.status === "checking" ? t("updates.checking") : t("updates.checkNow")}
              </Button>
            )}
          </div>
        </Row>

        {state.status === "downloading" && (
          <div className="py-3">
            <Progress value={state.progressPercent} />
          </div>
        )}

        {state.status === "error" && state.errorDetail && (
          <div role="alert" className="py-2.5 text-xs leading-relaxed break-words text-destructive">
            {state.errorDetail}
          </div>
        )}

        <Row label={t("updates.autoDownloadLabel")} hint={t("updates.autoDownloadHint")}>
          <Switch
            checked={state.autoDownload}
            disabled={busy}
            aria-label={t("updates.autoDownloadLabel")}
            onCheckedChange={(checked) => void setPreferences({ autoDownload: checked })}
          />
        </Row>

        <Row label={t("updates.prereleaseLabel")} hint={t("updates.prereleaseHint")}>
          <Switch
            checked={state.allowPrerelease}
            disabled={busy}
            aria-label={t("updates.prereleaseLabel")}
            onCheckedChange={(checked) => void setPreferences({ allowPrerelease: checked })}
          />
        </Row>
      </Card>
    </Group>
  )
}
