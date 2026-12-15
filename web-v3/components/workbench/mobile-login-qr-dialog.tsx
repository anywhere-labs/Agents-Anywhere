"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SmartphoneIcon,
} from "lucide-react"
import { toast } from "sonner"

import { DESKTOP_DOWNLOAD_URL } from "@/components/workbench/register-device-dialog"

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
import { Skeleton } from "@/components/ui/skeleton"
import {
  confirmMobileLogin,
  ControlApiError,
  createMobileLoginQr,
  fetchMobileLoginStatus,
  resolveQrServerUrl,
} from "@/lib/api/control-http"
import { intlLocale } from "@/lib/i18n"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { buildQrSvgPath, encodeQrMatrix } from "@/lib/qr/qr-svg"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { MobileLoginQrCreateResponse, MobileLoginQrPayload, MobileLoginStatus } from "@/lib/types/v3"

const POLL_INTERVAL_MS = 1500

export function MobileLoginQrDialog({
  open,
  onOpenChange,
  postEnrollDeviceName,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** When set, shows the Step-2 post-enrollment wording ("Scan to continue on your phone") with app download link. */
  postEnrollDeviceName?: string | null
}) {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken, refreshDesktopState } = useWorkbench()
  const bridge = getDesktopBridge()

  const [qrRecord, setQrRecord] = useState<MobileLoginQrCreateResponse | null>(null)
  const [status, setStatus] = useState<MobileLoginStatus>("pending_scan")
  const [deviceName, setDeviceName] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fullAccessRequired, setFullAccessRequired] = useState(false)
  const [upgradingFullAccess, setUpgradingFullAccess] = useState(false)
  const [upgradeUserCode, setUpgradeUserCode] = useState<string | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)

  const abortRef = useRef<AbortController | null>(null)

  const mintQr = useCallback(async () => {
    if (!activeAccount) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl

    setLoading(true)
    setError(null)
    setFullAccessRequired(false)
    setUpgradingFullAccess(false)
    setUpgradeUserCode(null)
    setQrRecord(null)
    setDeviceName(null)
    setStatus("pending_scan")

    try {
      const token = await getFreshAccessToken()
      const created = await createMobileLoginQr(activeAccount.serverUrl, token, ctrl.signal)
      if (ctrl.signal.aborted) return
      setQrRecord(created)
      setStatus("pending_scan")
    } catch (err) {
      if (ctrl.signal.aborted) return
      if (err instanceof ControlApiError && err.status === 403 && err.code === "full_access_required") {
        setFullAccessRequired(true)
        setError(t("mobileLogin.fullAccessRequired"))
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (!ctrl.signal.aborted) setLoading(false)
    }
  }, [activeAccount, getFreshAccessToken, t])

  const handleUpgradeFullAccess = useCallback(async () => {
    if (!bridge || !activeAccount || upgradingFullAccess) return
    setUpgradingFullAccess(true)
    setUpgradeUserCode(null)
    try {
      const started = await bridge.auth.loginStart({
        serverUrl: activeAccount.serverUrl,
        openBrowser: true,
        watch: true,
      })
      setUpgradeUserCode(started.user_code)
    } catch (err) {
      setUpgradingFullAccess(false)
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [activeAccount, bridge, upgradingFullAccess])

  useEffect(() => {
    if (!open || !upgradingFullAccess || !bridge) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      if (cancelled) return
      try {
        const res = await bridge.auth.loginPoll()
        if (cancelled) return
        if (
          res.status === "approved" ||
          (res.status === "none" && res.auth?.logged_in && res.auth.access_level === "full")
        ) {
          setUpgradingFullAccess(false)
          setUpgradeUserCode(null)
          await refreshDesktopState().catch(() => undefined)
          if (!cancelled) void mintQr()
          return
        }
        if (res.status === "denied" || res.status === "expired") {
          setUpgradingFullAccess(false)
          setUpgradeUserCode(null)
          return
        }
      } catch {
        if (cancelled) return
        setUpgradingFullAccess(false)
        setUpgradeUserCode(null)
        return
      }
      if (!cancelled) {
        timer = setTimeout(() => {
          void tick()
        }, POLL_INTERVAL_MS)
      }
    }

    timer = setTimeout(() => {
      void tick()
    }, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [bridge, mintQr, open, refreshDesktopState, upgradingFullAccess])

  useEffect(() => {
    if (!open || !activeAccount) {
      abortRef.current?.abort()
      abortRef.current = null
      setUpgradingFullAccess(false)
      setUpgradeUserCode(null)
      return
    }
    queueMicrotask(() => {
      void mintQr()
    })
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [activeAccount, mintQr, open])

  // Wall-clock expiry guard (re-arms if monotonic setTimeout fires slightly before wall-clock deadline).
  useEffect(() => {
    if (!open || !qrRecord) return
    if (status === "approved" || status === "consumed" || status === "rejected" || status === "expired") {
      return
    }
    const deadlineMs = Date.parse(qrRecord.expires_at)
    if (!Number.isFinite(deadlineMs)) return

    let timer: ReturnType<typeof setTimeout> | null = null
    const arm = () => {
      const remaining = deadlineMs - Date.now()
      if (remaining <= 0) {
        setStatus("expired")
        return
      }
      timer = setTimeout(arm, Math.min(remaining + 25, 30_000))
    }
    arm()
    return () => {
      if (timer !== null) clearTimeout(timer)
    }
  }, [open, qrRecord, status])

  // Poll `/auth/mobile-login/status` while waiting for scan or awaiting user confirmation.
  useEffect(() => {
    if (!open || !activeAccount || !qrRecord) return
    if (status !== "pending_scan" && status !== "pending_web_confirm") return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const pollCtrl = new AbortController()

    const tick = async () => {
      if (cancelled) return
      try {
        const token = await getFreshAccessToken()
        const res = await fetchMobileLoginStatus(
          activeAccount.serverUrl,
          token,
          qrRecord.login_token,
          pollCtrl.signal
        )
        if (cancelled) return
        if (res.device_name) setDeviceName(res.device_name)
        setStatus(res.status)
        if (res.status !== "pending_scan" && res.status !== "pending_web_confirm") {
          return
        }
      } catch (err) {
        if (cancelled) return
        if (err instanceof ControlApiError && (err.status === 410 || err.status === 401)) {
          setStatus("expired")
          return
        }
      }
      if (!cancelled) {
        timer = setTimeout(() => {
          void tick()
        }, POLL_INTERVAL_MS)
      }
    }

    timer = setTimeout(() => {
      void tick()
    }, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      pollCtrl.abort()
      if (timer !== null) clearTimeout(timer)
    }
  }, [activeAccount, getFreshAccessToken, open, qrRecord, status])

  const qrSvg = useMemo(() => {
    if (!activeAccount || !qrRecord) return null
    try {
      const serverUrl = resolveQrServerUrl(activeAccount.serverUrl)
      const labelParts = [qrRecord.display_name.trim(), qrRecord.user_email?.trim()].filter(Boolean)
      const payload: MobileLoginQrPayload = {
        type: "agents-anywhere.mobile-login",
        version: 3,
        serverUrl,
        userId: qrRecord.user_id,
        userLabel: labelParts.join(" · ") || qrRecord.user_id,
        loginToken: qrRecord.login_token,
        expiresAt: qrRecord.expires_at,
      }
      const matrix = encodeQrMatrix(JSON.stringify(payload), "M")
      return buildQrSvgPath(matrix, 4)
    } catch {
      return null
    }
  }, [activeAccount, qrRecord])

  const formattedExpiry = useMemo(() => {
    if (!qrRecord) return ""
    const parsed = new Date(qrRecord.expires_at)
    if (Number.isNaN(parsed.getTime())) return ""
    return parsed.toLocaleTimeString(intlLocale(locale), {
      hour: "2-digit",
      minute: "2-digit",
    })
  }, [locale, qrRecord])

  const handleConfirm = async (approved: boolean) => {
    if (!activeAccount || !qrRecord || confirmBusy) return
    setConfirmBusy(true)
    try {
      const token = await getFreshAccessToken()
      const res = await confirmMobileLogin(
        activeAccount.serverUrl,
        token,
        qrRecord.login_token,
        approved
      )
      if (res.device_name) setDeviceName(res.device_name)
      setStatus(res.status)
    } catch (err) {
      if (err instanceof ControlApiError && err.status === 410) {
        setStatus("expired")
      } else {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setConfirmBusy(false)
    }
  }

  const resolvedDevice = deviceName?.trim() || t("mobileLogin.defaultPhoneName")
  const isApproved = status === "approved" || status === "consumed"

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!confirmBusy) onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {postEnrollDeviceName ? t("mobileLogin.postEnrollTitle") : t("mobileLogin.dialogTitle")}
          </DialogTitle>
          <DialogDescription>
            {postEnrollDeviceName
              ? t("mobileLogin.postEnrollDesc", { device: postEnrollDeviceName })
              : t("mobileLogin.dialogDesc")}
          </DialogDescription>
        </DialogHeader>

        {loading && !qrRecord ? (
          <div role="status" aria-busy="true" className="flex flex-col items-center gap-3 py-4">
            <span className="sr-only">{t("common.loading")}</span>
            <Skeleton aria-hidden="true" className="size-56 rounded-2xl bg-foreground/10" />
            <Skeleton aria-hidden="true" className="h-4 w-36 rounded-full bg-foreground/10" />
          </div>
        ) : error ? (
          <div role="alert" className="flex flex-col items-center gap-3 rounded-2xl bg-muted/60 p-5 text-center">
            <p className="text-sm leading-relaxed text-destructive">{error}</p>
            {fullAccessRequired && bridge ? (
              upgradingFullAccess ? (
                <div className="flex flex-col items-center gap-2 text-xs text-muted-foreground">
                  <div className="flex items-center gap-1.5">
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                    <span>{t("mobileLogin.upgradeWaiting")}</span>
                  </div>
                  {upgradeUserCode && (
                    <span className="rounded-md bg-background px-2.5 py-1 font-mono text-sm font-medium tracking-wider text-foreground ring-1 ring-border">
                      {upgradeUserCode}
                    </span>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button type="button" size="sm" onClick={() => void handleUpgradeFullAccess()}>
                    <ExternalLinkIcon className="size-3.5" />
                    {t("mobileLogin.upgradeFullAccessAction")}
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => void mintQr()}>
                    <RefreshCwIcon className="size-3.5" />
                    {t("wb.retry")}
                  </Button>
                </div>
              )
            ) : (
              <Button type="button" variant="outline" size="sm" onClick={() => void mintQr()}>
                <RefreshCwIcon className="size-3.5" />
                {t("wb.retry")}
              </Button>
            )}
          </div>
        ) : status === "pending_web_confirm" ? (
          <div className="flex flex-col items-center gap-3 rounded-2xl bg-muted/60 p-5 text-center">
            <div className="flex size-11 items-center justify-center rounded-full bg-background ring-1 ring-border">
              <SmartphoneIcon className="size-5 text-foreground" />
            </div>
            <div className="space-y-1">
              <p className="text-base font-semibold text-foreground">
                {t("mobileLogin.confirmHeading", { device: resolvedDevice })}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("mobileLogin.confirmBody")}
              </p>
            </div>
          </div>
        ) : isApproved ? (
          <div className="flex flex-col items-center gap-3 rounded-2xl bg-muted/60 p-5 text-center">
            <CheckCircle2Icon className="size-10 text-emerald-500" />
            <div className="space-y-1">
              <p className="text-base font-semibold text-foreground">
                {t("mobileLogin.approvedTitle", { device: resolvedDevice })}
              </p>
              <p className="text-xs text-muted-foreground">{t("mobileLogin.approvedDesc")}</p>
            </div>
          </div>
        ) : status === "rejected" || status === "expired" ? (
          <div className="flex flex-col items-center gap-3 rounded-2xl bg-muted/60 p-5 text-center">
            <p className="text-sm text-muted-foreground">
              {status === "rejected" ? t("mobileLogin.rejectedNotice") : t("mobileLogin.expired")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void mintQr()}>
              <RefreshCwIcon className="size-3.5" />
              {t("mobileLogin.refreshQr")}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 py-1">
            {qrSvg && (
              <div className="rounded-2xl bg-white p-3 shadow-xs ring-1 ring-black/10">
                <svg
                  viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                  shapeRendering="crispEdges"
                  role="img"
                  aria-label={t("mobileLogin.dialogTitle")}
                  className="size-52"
                >
                  <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="white" />
                  <path d={qrSvg.pathData} fill="black" />
                </svg>
              </div>
            )}
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              {formattedExpiry && <span>{t("mobileLogin.expiresAt", { time: formattedExpiry })}</span>}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={loading}
                onClick={() => void mintQr()}
              >
                <RefreshCwIcon className="size-3" />
                {t("mobileLogin.refreshQr")}
              </Button>
            </div>
            {postEnrollDeviceName && (
              <div className="mt-1 w-full space-y-1.5 rounded-xl bg-muted/50 px-3.5 py-3 text-xs text-muted-foreground">
                <p>1. {t("mobileLogin.step1")}</p>
                <p>2. {t("mobileLogin.step2")}</p>
                <p className="pt-1">
                  {t("mobileLogin.noAppYet")}{" "}
                  <a
                    href={DESKTOP_DOWNLOAD_URL}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => {
                      if (!bridge) return
                      e.preventDefault()
                      void bridge.openExternal(DESKTOP_DOWNLOAD_URL).catch(() => undefined)
                    }}
                    className="inline-flex items-center gap-0.5 font-medium text-foreground underline underline-offset-4"
                  >
                    {t("mobileLogin.downloadApps")}
                    <ArrowUpRightIcon className="size-3" aria-hidden="true" />
                  </a>
                </p>
              </div>
            )}
          </div>
        )}

        {status === "pending_web_confirm" ? (
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={confirmBusy}
              onClick={() => void handleConfirm(false)}
            >
              {t("mobileLogin.rejectAction")}
            </Button>
            <Button
              type="button"
              disabled={confirmBusy}
              onClick={() => void handleConfirm(true)}
            >
              {confirmBusy && <LoaderCircleIcon className="size-4 animate-spin" />}
              {t("mobileLogin.approveAction")}
            </Button>
          </DialogFooter>
        ) : postEnrollDeviceName ? (
          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-xs text-muted-foreground">{t("mobileLogin.laterInSettings")}</span>
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              {t("mobileLogin.doneAction")}
            </Button>
          </div>
        ) : (
          <DialogFooter showCloseButton />
        )}
      </DialogContent>
    </Dialog>
  )
}
