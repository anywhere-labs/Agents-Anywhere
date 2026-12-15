"use client"

// Unified Add Device Dialog (Codex / AA v2 UX):
//   - Step 1: Choose how to connect a work machine:
//       1) Agents Anywhere Desktop (recommended — sign in on the machine, appears automatically)
//       2) Connector CLI (servers / SSH — copy login command & enter the 8-char code inline without leaving workbench)
//   - Collapsible headless/scripted registration (`POST /devices/register`) tucked at the bottom of the CLI step.

import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowLeftIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  TerminalIcon,
} from "lucide-react"
import { toast } from "sonner"

import { CopyableValue } from "@/components/console/copyable-value"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  claimDeviceAuthorization,
  confirmMobileLogin,
  ControlApiError,
  createMobileLoginQr,
  fetchMobileLoginStatus,
  previewDeviceAuthorization,
  registerDevice,
  resolveQrServerUrl,
} from "@/lib/api/control-http"
import {
  buildDesktopLoginDeepLink,
  triggerCustomProtocolUrl,
} from "@/lib/auth/desktop-handoff"
import { formatCliLoginCommand } from "@/lib/cli-commands"
import { formatCrockfordCode8, normalizeCrockfordCode8 } from "@/lib/mesh/pairing"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type {
  DeviceAuthPreview,
  DeviceMode,
  DevicePlatform,
  MobileLoginQrCreateResponse,
  MobileLoginStatus,
  RegisterDeviceResponse,
} from "@/lib/types/v3"
import { cn } from "@/lib/utils"

export const DESKTOP_DOWNLOAD_URL = "https://github.com/anywhere-labs/Agents-Anywhere/releases/latest"
const HANDOFF_POLL_INTERVAL_MS = 1500

export type RegisterDeviceMethod = "choose" | "desktop" | "cli"

export function RegisterDeviceDialog({
  open,
  onOpenChange,
  initialMethod = "choose",
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialMethod?: RegisterDeviceMethod
}) {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken, refreshDevices } = useWorkbench()
  const desktopApp = isDesktopApp()

  const [method, setMethod] = useState<RegisterDeviceMethod>(initialMethod)
  const [prevOpenKey, setPrevOpenKey] = useState<string | null>(open ? initialMethod : null)
  const openKey = open ? initialMethod : null
  if (openKey !== prevOpenKey) {
    setPrevOpenKey(openKey)
    if (open) {
      setMethod(initialMethod)
    }
  }

  // Web -> local offline Desktop Deep Link handoff login state
  const [handoffRecord, setHandoffRecord] = useState<MobileLoginQrCreateResponse | null>(null)
  const [handoffDeepLink, setHandoffDeepLink] = useState<string | null>(null)
  const [handoffStatus, setHandoffStatus] = useState<"idle" | "starting" | MobileLoginStatus>("idle")
  const [handoffDeviceName, setHandoffDeviceName] = useState<string | null>(null)
  const [handoffError, setHandoffError] = useState<string | null>(null)
  const [handoffConfirmBusy, setHandoffConfirmBusy] = useState(false)
  const handoffAbortRef = useRef<AbortController | null>(null)

  const resetHandoff = useCallback(() => {
    handoffAbortRef.current?.abort()
    handoffAbortRef.current = null
    setHandoffRecord(null)
    setHandoffDeepLink(null)
    setHandoffStatus("idle")
    setHandoffDeviceName(null)
    setHandoffError(null)
    setHandoffConfirmBusy(false)
  }, [])

  useEffect(() => {
    if (!open) {
      handoffAbortRef.current?.abort()
      handoffAbortRef.current = null
    }
  }, [open])

  // Wall-clock expiry guard for Desktop Deep Link handoff (re-arms if setTimeout wakes early).
  useEffect(() => {
    if (!open || method !== "desktop" || !handoffRecord) return
    if (handoffStatus !== "pending_scan" && handoffStatus !== "pending_web_confirm") return
    const deadlineMs = Date.parse(handoffRecord.expires_at)
    if (!Number.isFinite(deadlineMs)) return

    let timer: ReturnType<typeof setTimeout> | null = null
    const arm = () => {
      const remaining = deadlineMs - Date.now()
      if (remaining <= 0) {
        setHandoffStatus("expired")
        return
      }
      timer = setTimeout(arm, Math.min(remaining + 25, 30_000))
    }
    arm()
    return () => {
      if (timer !== null) clearTimeout(timer)
    }
  }, [handoffRecord, handoffStatus, method, open])

  // Poll `/auth/mobile-login/status` while waiting for local Desktop to claim & user to confirm.
  useEffect(() => {
    if (!open || method !== "desktop" || !activeAccount || !handoffRecord) return
    if (handoffStatus !== "pending_scan" && handoffStatus !== "pending_web_confirm") return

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
          handoffRecord.login_token,
          pollCtrl.signal
        )
        if (cancelled) return
        if (res.device_name) setHandoffDeviceName(res.device_name)
        setHandoffStatus(res.status)
        if (res.status === "approved" || res.status === "consumed") {
          void refreshDevices().catch(() => undefined)
          return
        }
        if (res.status !== "pending_scan" && res.status !== "pending_web_confirm") {
          return
        }
      } catch (err) {
        if (cancelled) return
        if (err instanceof ControlApiError && (err.status === 410 || err.status === 401)) {
          setHandoffStatus("expired")
          return
        }
      }
      if (!cancelled) {
        timer = setTimeout(() => {
          void tick()
        }, HANDOFF_POLL_INTERVAL_MS)
      }
    }

    timer = setTimeout(() => {
      void tick()
    }, HANDOFF_POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      pollCtrl.abort()
      if (timer !== null) clearTimeout(timer)
    }
  }, [activeAccount, getFreshAccessToken, handoffRecord, handoffStatus, method, open, refreshDevices])

  const startDesktopHandoff = useCallback(async () => {
    if (!activeAccount) return
    handoffAbortRef.current?.abort()
    const ctrl = new AbortController()
    handoffAbortRef.current = ctrl

    setHandoffStatus("starting")
    setHandoffError(null)
    setHandoffRecord(null)
    setHandoffDeepLink(null)
    setHandoffDeviceName(null)

    try {
      const token = await getFreshAccessToken()
      const created = await createMobileLoginQr(activeAccount.serverUrl, token, ctrl.signal)
      if (ctrl.signal.aborted) return
      const serverUrl = resolveQrServerUrl(activeAccount.serverUrl)
      const labelParts = [created.display_name.trim(), created.user_email?.trim()].filter(Boolean)
      const deepLink = buildDesktopLoginDeepLink({
        serverUrl,
        userId: created.user_id,
        loginToken: created.login_token,
        userLabel: labelParts.join(" · ") || created.user_id,
      })
      setHandoffRecord(created)
      setHandoffDeepLink(deepLink)
      setHandoffStatus("pending_scan")
      triggerCustomProtocolUrl(deepLink)
    } catch (err) {
      if (ctrl.signal.aborted) return
      setHandoffError(err instanceof Error ? err.message : String(err))
      setHandoffStatus("idle")
    }
  }, [activeAccount, getFreshAccessToken])

  const handleDesktopConfirm = async (approved: boolean) => {
    if (!activeAccount || !handoffRecord || handoffConfirmBusy) return
    setHandoffConfirmBusy(true)
    try {
      const token = await getFreshAccessToken()
      const res = await confirmMobileLogin(
        activeAccount.serverUrl,
        token,
        handoffRecord.login_token,
        approved
      )
      if (res.device_name) setHandoffDeviceName(res.device_name)
      setHandoffStatus(res.status)
      if (res.status === "approved" || res.status === "consumed") {
        void refreshDevices().catch(() => undefined)
      }
    } catch (err) {
      if (err instanceof ControlApiError && err.status === 410) {
        setHandoffStatus("expired")
      } else {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setHandoffConfirmBusy(false)
    }
  }

  // Inline CLI 8-character Device Flow claim
  const [codeInput, setCodeInput] = useState("")
  const [preview, setPreview] = useState<DeviceAuthPreview | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [claimed, setClaimed] = useState(false)
  const [claimError, setClaimError] = useState<string | null>(null)

  // Headless / scripted pre-registration fallback
  const [mode, setMode] = useState<DeviceMode | null>(null)
  const [name, setName] = useState("")
  const [platform, setPlatform] = useState<DevicePlatform>("linux")
  const [submitting, setSubmitting] = useState(false)
  const [created, setCreated] = useState<RegisterDeviceResponse | null>(null)

  const loginCommand = formatCliLoginCommand("aa-connector", activeAccount?.serverUrl)

  const normalized = normalizeCrockfordCode8(codeInput)
  const formatted = normalized ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : null

  const resetAll = () => {
    setMethod("choose")
    resetHandoff()
    setCodeInput("")
    setPreview(null)
    setLoadingPreview(false)
    setClaiming(false)
    setClaimed(false)
    setClaimError(null)
    setMode(null)
    setName("")
    setCreated(null)
    setSubmitting(false)
  }

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen && handoffConfirmBusy) return
    if (!nextOpen) resetAll()
    onOpenChange(nextOpen)
  }

  const handlePreviewCode = async (userCode: string) => {
    if (!activeAccount) return
    setLoadingPreview(true)
    setClaimError(null)
    setPreview(null)
    try {
      const token = await getFreshAccessToken()
      const res = await previewDeviceAuthorization(activeAccount.serverUrl, token, userCode)
      setPreview(res)
      setCodeInput(formatCrockfordCode8(userCode) ?? userCode)
    } catch (err) {
      setClaimError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingPreview(false)
    }
  }

  const handleClaimCode = async () => {
    if (!activeAccount || !preview || !formatted) return
    setClaiming(true)
    setClaimError(null)
    try {
      const token = await getFreshAccessToken()
      await claimDeviceAuthorization(activeAccount.serverUrl, token, formatted)
      setClaimed(true)
      toast.success(t("claim.success"))
      void refreshDevices().catch(() => undefined)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setClaimError(msg)
      toast.error(msg)
    } finally {
      setClaiming(false)
    }
  }

  const handleCreateHeadless = async () => {
    if (!activeAccount || !name.trim() || !mode) return
    setSubmitting(true)
    try {
      const token = await getFreshAccessToken()
      const res = await registerDevice(activeAccount.serverUrl, token, {
        name: name.trim(),
        platform,
        mode_hint: mode,
      })
      setCreated(res)
      void refreshDevices().catch(() => undefined)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2">
            {method !== "choose" && !created && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("devices.addBack")}
                onClick={() => {
                  setMethod("choose")
                  resetHandoff()
                  setClaimError(null)
                }}
              >
                <ArrowLeftIcon className="size-4" />
              </Button>
            )}
            <DialogTitle>{t("devices.addTitle")}</DialogTitle>
          </div>
          {method === "choose" && <DialogDescription>{t("devices.addDesc")}</DialogDescription>}
        </DialogHeader>

        {created ? (
          <div className="space-y-4">
            <p className="text-sm text-warning">{t("devices.secretOnce")}</p>
            <CopyableValue
              label="Device ID"
              value={created.device.id}
              copyLabel={t("common.copy")}
              copyFailedLabel={t("common.copyFailed")}
            />
            <CopyableValue
              label="Device Secret"
              value={created.device_secret}
              copyLabel={t("common.copy")}
              copyFailedLabel={t("common.copyFailed")}
            />
            <DialogFooter>
              <Button onClick={() => handleClose(false)}>{t("common.close")}</Button>
            </DialogFooter>
          </div>
        ) : method === "choose" ? (
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => setMethod("desktop")}
              className="flex w-full items-start gap-3.5 rounded-2xl border border-border bg-card p-4 text-left transition-colors hover:bg-surface-hover"
            >
              <LaptopIcon className="mt-0.5 size-5 shrink-0 text-foreground" />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block text-sm font-medium text-foreground">
                  {t("devices.addDesktopTitle")}
                </span>
                <span className="block text-xs leading-relaxed text-muted-foreground">
                  {t("devices.addDesktopDesc")}
                </span>
              </span>
            </button>

            <button
              type="button"
              onClick={() => setMethod("cli")}
              className="flex w-full items-start gap-3.5 rounded-2xl border border-border bg-card p-4 text-left transition-colors hover:bg-surface-hover"
            >
              <TerminalIcon className="mt-0.5 size-5 shrink-0 text-foreground" />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block text-sm font-medium text-foreground">
                  {t("devices.addCliTitle")}
                </span>
                <span className="block text-xs leading-relaxed text-muted-foreground">
                  {t("devices.addCliDesc")}
                </span>
              </span>
            </button>
          </div>
        ) : method === "desktop" ? (
          (() => {
            const resolvedDesktopName = handoffDeviceName?.trim() || t("devices.addDesktopDefaultName")
            const handoffApproved = handoffStatus === "approved" || handoffStatus === "consumed"

            if (handoffStatus === "starting") {
              return (
                <div className="space-y-4">
                  <div
                    role="status"
                    aria-busy="true"
                    className="flex flex-col items-center gap-3 rounded-2xl bg-background px-5 py-7 text-center"
                  >
                    <LoaderCircleIcon className="size-6 animate-spin text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">{t("devices.addDesktopStarting")}</p>
                  </div>
                  <DialogFooter>
                    <Button variant="outline" onClick={resetHandoff}>
                      {t("common.cancel")}
                    </Button>
                  </DialogFooter>
                </div>
              )
            }

            if (handoffError) {
              return (
                <div className="space-y-4">
                  <div
                    role="alert"
                    className="flex flex-col items-center gap-3 rounded-2xl bg-background px-5 py-6 text-center"
                  >
                    <p className="text-sm text-destructive">{handoffError}</p>
                    <Button type="button" variant="outline" size="sm" onClick={() => void startDesktopHandoff()}>
                      <RefreshCwIcon className="size-3.5" />
                      {t("wb.retry")}
                    </Button>
                  </div>
                  <DialogFooter>
                    <Button variant="outline" onClick={resetHandoff}>
                      {t("devices.addBack")}
                    </Button>
                  </DialogFooter>
                </div>
              )
            }

            if (handoffStatus === "pending_web_confirm") {
              return (
                <div className="space-y-4" data-add-desktop-confirm="">
                  <div className="flex flex-col items-center gap-3 rounded-2xl bg-background px-5 py-6 text-center">
                    <div className="flex size-11 items-center justify-center rounded-full bg-card ring-1 ring-border">
                      <LaptopIcon className="size-5 text-foreground" />
                    </div>
                    <div className="space-y-1.5">
                      <p className="text-base font-semibold text-foreground">
                        {t("devices.addDesktopConfirmHeading", { device: resolvedDesktopName })}
                      </p>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {t("devices.addDesktopConfirmDesc")}
                      </p>
                    </div>
                  </div>
                  <DialogFooter>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={handoffConfirmBusy}
                      onClick={() => void handleDesktopConfirm(false)}
                    >
                      {t("devices.addDesktopReject")}
                    </Button>
                    <Button
                      type="button"
                      data-add-desktop-approve=""
                      disabled={handoffConfirmBusy}
                      onClick={() => void handleDesktopConfirm(true)}
                    >
                      {handoffConfirmBusy && <LoaderCircleIcon className="size-4 animate-spin" />}
                      {t("devices.addDesktopApprove")}
                    </Button>
                  </DialogFooter>
                </div>
              )
            }

            if (handoffApproved) {
              return (
                <div className="space-y-4" data-add-desktop-approved="">
                  <div className="flex flex-col items-center gap-3 rounded-2xl bg-background px-5 py-6 text-center">
                    <CheckCircle2Icon className="size-10 text-success" />
                    <div className="space-y-1.5">
                      <p className="text-base font-semibold text-foreground">
                        {t("devices.addDesktopApprovedTitle", { device: resolvedDesktopName })}
                      </p>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {t("devices.addDesktopApprovedDesc")}
                      </p>
                    </div>
                  </div>
                  <DialogFooter>
                    <Button onClick={() => handleClose(false)}>{t("devices.addDesktopDone")}</Button>
                  </DialogFooter>
                </div>
              )
            }

            if (handoffStatus === "rejected" || handoffStatus === "expired") {
              return (
                <div className="space-y-4">
                  <div className="flex flex-col items-center gap-3 rounded-2xl bg-background px-5 py-6 text-center">
                    <p className="text-sm text-muted-foreground">
                      {handoffStatus === "rejected"
                        ? t("devices.addDesktopRejected")
                        : t("devices.addDesktopExpired")}
                    </p>
                    <Button type="button" variant="outline" size="sm" onClick={() => void startDesktopHandoff()}>
                      <RefreshCwIcon className="size-3.5" />
                      {t("wb.retry")}
                    </Button>
                  </div>
                  <DialogFooter>
                    <Button variant="outline" onClick={() => handleClose(false)}>
                      {t("common.close")}
                    </Button>
                  </DialogFooter>
                </div>
              )
            }

            if (handoffStatus === "pending_scan") {
              return (
                <div className="space-y-4" data-add-desktop-waiting="">
                  <div className="flex flex-col items-center gap-3 rounded-2xl bg-background px-5 py-6 text-center">
                    <LoaderCircleIcon className="size-7 animate-spin text-muted-foreground" />
                    <div className="space-y-1.5">
                      <p className="text-sm font-medium text-foreground">
                        {t("devices.addDesktopWaitingTitle")}
                      </p>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {t("devices.addDesktopWaitingDesc")}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                      {handoffDeepLink && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => triggerCustomProtocolUrl(handoffDeepLink)}
                        >
                          <LaptopIcon className="size-3.5" />
                          {t("devices.addDesktopReopen")}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        nativeButton={false}
                        render={<a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noreferrer" />}
                      >
                        <ExternalLinkIcon className="size-3.5" />
                        {t("devices.addDesktopDownload")}
                      </Button>
                    </div>
                  </div>
                  <DialogFooter>
                    <Button variant="outline" onClick={resetHandoff}>
                      {t("common.cancel")}
                    </Button>
                  </DialogFooter>
                </div>
              )
            }

            return (
              <div className="space-y-4">
                <ol className="space-y-2.5 rounded-2xl bg-background p-4 text-sm text-foreground">
                  <li className="flex gap-2.5">
                    <span className="font-mono text-xs font-medium text-muted-foreground">1.</span>
                    <span>{t("devices.addDesktopStep1")}</span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono text-xs font-medium text-muted-foreground">2.</span>
                    <span>{t("devices.addDesktopStep2")}</span>
                  </li>
                </ol>
                <DialogFooter>
                  {!desktopApp && activeAccount ? (
                    <>
                      <Button
                        variant="outline"
                        nativeButton={false}
                        render={<a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noreferrer" />}
                      >
                        <ExternalLinkIcon className="size-4" />
                        {t("devices.addDesktopDownload")}
                      </Button>
                      <Button
                        type="button"
                        data-add-desktop-deeplink=""
                        onClick={() => void startDesktopHandoff()}
                      >
                        <LaptopIcon className="size-4" />
                        {t("devices.addDesktopOpenLocal")}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button variant="outline" onClick={() => handleClose(false)}>
                        {t("common.close")}
                      </Button>
                      <Button
                        nativeButton={false}
                        render={<a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noreferrer" />}
                      >
                        <ExternalLinkIcon className="size-4" />
                        {t("devices.addDesktopDownload")}
                      </Button>
                    </>
                  )}
                </DialogFooter>
              </div>
            )
          })()
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">{t("devices.addCliStep1")}</p>
              <CopyableValue
                label="Connector CLI"
                value={loginCommand}
                copyLabel={t("common.copy")}
                copyFailedLabel={t("common.copyFailed")}
              />
            </div>

            {claimed ? (
              <div className="space-y-3 rounded-2xl bg-background p-5 text-center">
                <CheckCircle2Icon className="mx-auto size-7 text-success" />
                <p className="text-sm font-medium text-foreground">{t("claim.successTitle")}</p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("devices.addCliAfterClaim")}
                </p>
              </div>
            ) : (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (preview && formatted) void handleClaimCode()
                  else if (formatted) void handlePreviewCode(formatted)
                }}
              >
                <Field
                  label={t("devices.addCliStep2")}
                  htmlFor="add-device-code"
                  error={claimError ?? undefined}
                >
                  <div className="flex items-center gap-2">
                    <Input
                      id="add-device-code"
                      autoComplete="off"
                      autoCapitalize="characters"
                      spellCheck={false}
                      placeholder="XXXX-XXXX"
                      className="text-center font-mono text-base tracking-widest"
                      value={codeInput}
                      onChange={(e) => {
                        setCodeInput(e.target.value.toUpperCase())
                        setPreview(null)
                        setClaimError(null)
                      }}
                      onBlur={() => {
                        if (formatted) setCodeInput(formatted)
                      }}
                    />
                    {!preview ? (
                      <Button
                        type="submit"
                        disabled={!formatted || loadingPreview}
                        className="shrink-0"
                      >
                        {loadingPreview ? (
                          <LoaderCircleIcon className="size-4 animate-spin" />
                        ) : (
                          <KeyRoundIcon className="size-4" />
                        )}
                        {t("claim.continue")}
                      </Button>
                    ) : (
                      <Button type="submit" disabled={claiming} className="shrink-0">
                        {claiming && <LoaderCircleIcon className="size-4 animate-spin" />}
                        {t("claim.approve")}
                      </Button>
                    )}
                  </div>
                </Field>

                {preview && (
                  <div className="space-y-2.5 rounded-2xl bg-background p-3.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{t("claim.accessLevel")}</span>
                      <Badge variant={preview.access_level === "full" ? "destructive" : "secondary"}>
                        {preview.access_level === "full"
                          ? t("claim.levelFull")
                          : t("claim.levelDevice")}
                      </Badge>
                    </div>
                    {preview.client_label && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">{t("claim.sourceLabel")}</span>
                        <span className="truncate font-medium text-foreground">
                          {preview.client_label}
                        </span>
                      </div>
                    )}
                    <div className="flex items-start gap-2 border-t border-border pt-2 text-muted-foreground">
                      {preview.access_level === "full" ? (
                        <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                      ) : (
                        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-success" />
                      )}
                      <span>
                        {preview.access_level === "full"
                          ? t("claim.levelFullWarn")
                          : t("claim.levelDeviceHint")}
                      </span>
                    </div>
                  </div>
                )}
              </form>
            )}

            {/* Collapsible headless / scripted registration fallback */}
            <details className="rounded-2xl bg-background px-4 py-3 text-sm">
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                {t("devices.registerHeadlessTitle")}
              </summary>
              <div className="mt-3 space-y-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    aria-pressed={mode === "encrypted"}
                    onClick={() => setMode("encrypted")}
                    className={cn(
                      "flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors",
                      mode === "encrypted"
                        ? "border-foreground bg-surface-raised text-foreground"
                        : "border-border bg-card text-muted-foreground hover:bg-surface-hover"
                    )}
                  >
                    <LockIcon className="size-3.5 shrink-0" />
                    {t("devices.modeEncrypted")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "normal"}
                    onClick={() => setMode("normal")}
                    className={cn(
                      "flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors",
                      mode === "normal"
                        ? "border-foreground bg-surface-raised text-foreground"
                        : "border-border bg-card text-muted-foreground hover:bg-surface-hover"
                    )}
                  >
                    <ShieldOffIcon className="size-3.5 shrink-0" />
                    {t("devices.modeNormal")}
                  </button>
                </div>
                <Field label={t("devices.deviceName")}>
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="linux-build-box"
                  />
                </Field>
                <Field label={t("devices.platform")}>
                  <DropdownSelect
                    value={platform}
                    label={t("devices.platform")}
                    onChange={setPlatform}
                    options={[
                      { value: "linux", label: "Linux" },
                      { value: "macos", label: "macOS" },
                      { value: "windows", label: "Windows" },
                    ]}
                  />
                </Field>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!name.trim() || !mode || submitting}
                  onClick={() => void handleCreateHeadless()}
                >
                  {submitting ? t("common.loading") : t("common.create")}
                </Button>
              </div>
            </details>

            <DialogFooter>
              <Button variant={claimed ? "default" : "outline"} onClick={() => handleClose(false)}>
                {t("common.close")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
