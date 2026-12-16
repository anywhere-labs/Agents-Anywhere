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
  CircleArrowDownIcon,
  DownloadIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
} from "lucide-react"
import { toast } from "sonner"

import { AnnouncementMarkdown } from "@/components/announcements/announcement-markdown"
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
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
import { cn } from "@/lib/utils"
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
  promptTrustUnofficialOrigin: (origin: string) => void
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
  promptTrustUnofficialOrigin: () => undefined,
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
  const [pendingTrustOrigin, setPendingTrustOrigin] = useState<string | null>(null)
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
  const promptTrustUnofficialOrigin = useCallback((origin: string) => {
    setPendingTrustOrigin(origin)
  }, [])
  const confirmTrustUnofficialOrigin = useCallback(() => {
    if (!pendingTrustOrigin) return
    const target = pendingTrustOrigin
    setPendingTrustOrigin(null)
    void setPreferences({
      trustUnofficialOrigin: { origin: target, trusted: true },
    })
  }, [pendingTrustOrigin, setPreferences])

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
      promptTrustUnofficialOrigin,
    }),
    [
      busy,
      cancel,
      check,
      closeDialog,
      download,
      ignore,
      install,
      openDialog,
      promptTrustUnofficialOrigin,
      setPreferences,
      state,
    ]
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

  const isPreparingAfterDownload =
    state?.status === "downloading" && progressValue !== null && progressValue >= 100

  const dialogTitle =
    state?.status === "ready"
      ? t("updates.readyTitle", { version: versionLabel })
      : state?.status === "installing" || isPreparingAfterDownload
        ? t("updates.installingTitle", { version: versionLabel })
        : state?.status === "downloading"
          ? t("updates.downloadingTitle", { version: versionLabel })
          : t("updates.availableTitle", { version: versionLabel })

  const dialogDescription =
    state?.status === "ready"
      ? state.mode === "auto"
        ? t("updates.readyDesc")
        : t("updates.installerReadyDesc")
      : state?.status === "installing"
        ? state.mode === "auto"
          ? t("updates.installing")
          : t("updates.openingInstaller")
        : isPreparingAfterDownload
          ? t("updates.preparing")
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
        <DialogContent overlayClassName="z-[60]" className="z-[60] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{dialogTitle}</DialogTitle>
            <DialogDescription>{dialogDescription}</DialogDescription>
          </DialogHeader>

          {state && (
            <div className="space-y-4">
              {state.isUnofficialUpdate && (
                <div
                  role="note"
                  data-update-unofficial-source=""
                  className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-amber-800 dark:text-amber-200"
                >
                  <ShieldAlertIcon
                    className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                    aria-hidden
                  />
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium break-all">
                      {t("updates.unofficialSourceNotice", {
                        origin: state.updateSourceOrigin || state.unofficialServerOrigin || "",
                      })}
                    </p>
                    <p className="opacity-85">{t("updates.unofficialSourceDetail")}</p>
                  </div>
                </div>
              )}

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
                  <div
                    data-update-release-notes=""
                    className="max-h-60 overflow-y-auto rounded-xl border border-border/60 bg-background px-3.5 py-2.5 text-foreground"
                  >
                    <AnnouncementMarkdown
                      text={state.releaseNotes}
                      size="compact"
                      animate={false}
                      className="text-[13px] leading-[1.6]"
                    />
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
                      : isPreparingAfterDownload
                        ? t("updates.preparing")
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

      <Dialog
        open={pendingTrustOrigin !== null}
        onOpenChange={(open) => {
          if (!open) setPendingTrustOrigin(null)
        }}
      >
        <DialogContent
          overlayClassName="z-[60]"
          className="z-[60] sm:max-w-md"
          data-unofficial-update-trust-dialog=""
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlertIcon
                className="size-4 shrink-0 text-amber-600 dark:text-amber-400"
                aria-hidden
              />
              <span>{t("updates.unofficialTrustDialogTitle")}</span>
            </DialogTitle>
            <DialogDescription className="pt-1 leading-relaxed break-words">
              {t("updates.unofficialTrustDialogDesc", { origin: pendingTrustOrigin ?? "" })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPendingTrustOrigin(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              data-unofficial-update-trust-confirm=""
              onClick={confirmTrustUnofficialOrigin}
            >
              {t("updates.unofficialTrustConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DesktopUpdatesContext.Provider>
  )
}

export type DesktopUpdateIndicatorPhase = "available" | "downloading" | "installing" | "ready"

export interface DesktopUpdateIndicatorModel {
  phase: DesktopUpdateIndicatorPhase
  version: string
  progressPercent: number | null
}

/**
 * Resolves the compact sidebar footer update indicator phase:
 * - `available` -> download arrow icon
 * - `downloading` (< 100%) -> circular progress ring
 * - `installing` (or `downloading` at 100% while verifying/staging) -> spinner
 * - `ready` -> restart icon (click to review or right-click to restart immediately)
 */
export function resolveDesktopUpdateIndicatorModel(
  state: DesktopUpdateState | null
): DesktopUpdateIndicatorModel | null {
  if (!state || !state.latestVersion) return null
  const pct =
    state.progressPercent ??
    (state.totalBytes && state.totalBytes > 0
      ? Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100))
      : null)

  if (state.status === "ready") {
    return { phase: "ready", version: state.latestVersion, progressPercent: 100 }
  }
  if (state.status === "installing" || (state.status === "downloading" && pct !== null && pct >= 100)) {
    return { phase: "installing", version: state.latestVersion, progressPercent: 100 }
  }
  if (state.status === "downloading") {
    return { phase: "downloading", version: state.latestVersion, progressPercent: pct }
  }
  if (state.status === "available" && !state.ignored) {
    return { phase: "available", version: state.latestVersion, progressPercent: null }
  }
  return null
}

export function useDesktopUpdateIndicatorVisible(): boolean {
  const { state } = useDesktopUpdates()
  return resolveDesktopUpdateIndicatorModel(state) !== null
}

const PROGRESS_RING_RADIUS = 7
const PROGRESS_RING_CIRCUMFERENCE = 2 * Math.PI * PROGRESS_RING_RADIUS

function UpdateDownloadRing({ percent }: { percent: number | null }) {
  const isDeterminate = percent !== null && Number.isFinite(percent)
  const clamped = isDeterminate ? Math.max(4, Math.min(99, percent)) : 30
  const dashOffset = PROGRESS_RING_CIRCUMFERENCE * (1 - clamped / 100)

  return (
    <svg
      viewBox="0 0 20 20"
      aria-hidden
      className={cn("size-[18px] shrink-0", !isDeterminate && "animate-spin")}
    >
      <circle
        cx="10"
        cy="10"
        r={PROGRESS_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        className="text-muted-foreground/25"
      />
      <circle
        cx="10"
        cy="10"
        r={PROGRESS_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={PROGRESS_RING_CIRCUMFERENCE}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 10 10)"
        className="text-foreground transition-[stroke-dashoffset] duration-200 ease-out motion-reduce:transition-none"
      />
    </svg>
  )
}

/**
 * Compact update indicator placed inside the sidebar bottom-left account footer row
 * (immediately to the left of the account switcher chevron).
 */
export function DesktopUpdateFooterIndicator({ className }: { className?: string }) {
  const { t } = useI18n()
  const { state, openDialog, install } = useDesktopUpdates()
  const model = resolveDesktopUpdateIndicatorModel(state)
  if (!model) return null

  const label =
    model.phase === "ready"
      ? t("updates.sidebarReady", { version: model.version })
      : model.phase === "installing"
        ? t("updates.sidebarInstalling", { version: model.version })
        : model.phase === "downloading"
          ? model.progressPercent !== null
            ? t("updates.sidebarDownloading", { version: model.version, percent: model.progressPercent })
            : t("updates.sidebarDownloadingUnknown", { version: model.version })
          : t("updates.sidebarAvailable", { version: model.version })

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-desktop-update-indicator={model.phase}
            aria-label={label}
            onPointerDown={(e) => {
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.stopPropagation()
              void openDialog()
            }}
            onContextMenu={(e) => {
              if (model.phase === "ready") {
                e.preventDefault()
                e.stopPropagation()
                void install()
              }
            }}
            className={cn(
              "relative inline-flex size-7 shrink-0 items-center justify-center rounded-full text-foreground-secondary transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              model.phase === "ready" && "text-foreground",
              className
            )}
          />
        }
      >
        {model.phase === "downloading" ? (
          <UpdateDownloadRing percent={model.progressPercent} />
        ) : model.phase === "installing" ? (
          <LoaderCircleIcon className="size-4 animate-spin text-foreground-secondary" strokeWidth={2} aria-hidden />
        ) : model.phase === "ready" ? (
          <>
            <RotateCcwIcon className="size-4" strokeWidth={2} aria-hidden />
            <span
              className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-success ring-2 ring-sidebar"
              aria-hidden
            />
          </>
        ) : (
          <CircleArrowDownIcon className="size-4" strokeWidth={1.9} aria-hidden />
        )}
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={8} className="tabular-nums">
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

/** Settings › Local software update controls (manual check, progress, auto-download, prerelease channel). */
export function DesktopUpdateSettingsGroup() {
  const { t, locale } = useI18n()
  const {
    state,
    busy,
    check,
    download,
    install,
    openDialog,
    setPreferences,
    promptTrustUnofficialOrigin,
  } = useDesktopUpdates()
  if (!getDesktopBridge()?.updates || !state) return null

  const unofficialOrigin = state.unofficialServerOrigin?.trim() || null
  const autoDownloadChecked = unofficialOrigin
    ? Boolean(state.unofficialAutoDownloadTrusted)
    : state.autoDownload
  const autoDownloadHint = unofficialOrigin
    ? t("updates.unofficialAutoDownloadHint", { origin: unofficialOrigin })
    : t("updates.autoDownloadHint")

  const handleAutoDownloadToggle = (checked: boolean) => {
    if (unofficialOrigin) {
      if (checked) {
        promptTrustUnofficialOrigin(unofficialOrigin)
        return
      }
      void setPreferences({
        trustUnofficialOrigin: { origin: unofficialOrigin, trusted: false },
      })
      return
    }
    void setPreferences({ autoDownload: checked })
  }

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

        <Row label={t("updates.autoDownloadLabel")} hint={autoDownloadHint}>
          <Switch
            checked={autoDownloadChecked}
            disabled={busy}
            data-update-auto-download-switch=""
            aria-label={t("updates.autoDownloadLabel")}
            onCheckedChange={handleAutoDownloadToggle}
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
