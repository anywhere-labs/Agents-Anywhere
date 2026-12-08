"use client"

// 4-Stage Cross-Device Commit-Reveal + 8-character Crockford Base32 SAS Pairing Dialog
// (`docs/v3/next-architecture-proposal.md` §1.9 & §4.2):
//   Stage 1: Immediately sends `pairing_start` (commitment) when opened for an online device;
//            waits cleanly while the target device user clicks "Allow pairing".
//   Stage 2: Target device clicks "Allow pairing" -> unlocks `(d_pub, nonce_d)`.
//   Stage 3: Client automatically performs single-use `pairing_reveal(nonce_c)` and computes the
//            8-char `XXXX-XXXX` verification code; both screens display the matching code together.
//   Stage 4: Both sides click "Code matches, confirm". Clicking on the client first cleanly waits
//            until the target device also clicks confirm, then establishes the `Noise_IK` tunnel.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  KeyRoundIcon,
  LoaderCircleIcon,
  LockIcon,
  TerminalIcon,
} from "lucide-react"
import { MeshCallError } from "meshcall/web"
import { toast } from "sonner"

import { CopyButton } from "@/components/copy-button"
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
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import type { MessageKey } from "@/lib/i18n"
import { PairingError } from "@/lib/mesh/pairing"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { SasPairingChallenge, SasPairingRequest, SasPairingStatus } from "@/lib/types/v3"

const PAIRING_ERROR_KEYS: Partial<Record<string, MessageKey>> = {
  invalid_pairing_code: "devices.pairError.invalidCode",
  e2e_handshake_failed: "devices.pairError.handshake",
  pairing_expired: "devices.pairError.expired",
  pairing_rejected: "devices.pairError.rejected",
  pairing_in_progress: "devices.pairError.inProgress",
  pairing_rate_limited: "devices.pairError.rateLimited",
  device_pub_mismatch: "devices.pairError.keyMismatch",
  device_offline: "devices.pairError.noKey",
}

export function PairDeviceDialog({
  open,
  onOpenChange,
  deviceNameHint,
  deviceId,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  deviceNameHint?: string
  deviceId?: string
}) {
  const { t } = useI18n()
  const {
    devices,
    deviceTrusts,
    isLocalDevice,
    startSasPairing,
    pollSasPairingStatus,
    completeSasPairing,
  } = useWorkbench()

  const [request, setRequest] = useState<SasPairingRequest | null>(null)
  const [challenge, setChallenge] = useState<SasPairingChallenge | null>(null)
  const [remoteStatus, setRemoteStatus] = useState<SasPairingStatus>("awaiting_allow")
  const [clientConfirmed, setClientConfirmed] = useState(false)
  const [busy, setBusy] = useState<"starting" | "completing" | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [showCliHelp, setShowCliHelp] = useState(false)
  const [showFingerprint, setShowFingerprint] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const autoStartedRef = useRef(false)
  const completingRef = useRef(false)

  const encryptedDevices = useMemo(
    () => devices.filter((d) => d.mode_hint === "encrypted" && !isLocalDevice(d.id)),
    [devices, isLocalDevice]
  )
  const fallbackDeviceId =
    encryptedDevices.find((d) => d.presence === "online" && !deviceTrusts[d.id])?.id ??
    encryptedDevices.find((d) => d.presence === "online")?.id ??
    encryptedDevices[0]?.id ??
    null
  const requestedId = deviceId && !isLocalDevice(deviceId) ? deviceId : null
  const targetId = requestedId ?? fallbackDeviceId
  const target = encryptedDevices.find((d) => d.id === targetId) ?? null
  const deviceLabel = deviceNameHint ?? target?.name ?? targetId ?? ""

  const describeError = useCallback(
    (err: unknown): string => {
      if (err instanceof PairingError) {
        if (err.code === "device_pub_mismatch" && isDesktopApp()) {
          return t("devices.pairError.keyMismatchDesktop")
        }
        const key = PAIRING_ERROR_KEYS[err.code]
        if (key) return t(key)
      }
      return err instanceof Error ? err.message : String(err)
    },
    [t]
  )

  const reset = useCallback(() => {
    autoStartedRef.current = false
    completingRef.current = false
    setRequest(null)
    setChallenge(null)
    setRemoteStatus("awaiting_allow")
    setClientConfirmed(false)
    setBusy(null)
    setErrorMsg(null)
    setShowCliHelp(false)
    setShowFingerprint(false)
  }, [])

  const beginRequest = useCallback(async () => {
    if (!target || target.presence !== "online") return
    completingRef.current = false
    setBusy("starting")
    setErrorMsg(null)
    setRequest(null)
    setChallenge(null)
    setClientConfirmed(false)
    setRemoteStatus("awaiting_allow")
    try {
      const req = await startSasPairing(target.id)
      setRequest(req)
      setRemoteStatus(req.status)
      setNowMs(Date.now())
    } catch (err) {
      const msg = describeError(err)
      setErrorMsg(msg)
      toast.error(msg)
    } finally {
      setBusy(null)
    }
  }, [describeError, startSasPairing, target])

  // Stage 1: auto-send pairing request immediately upon opening (StrictMode-safe: only latch once started).
  useEffect(() => {
    if (!open) {
      autoStartedRef.current = false
      return
    }
    if (autoStartedRef.current || !target || target.presence !== "online") return
    let alive = true
    queueMicrotask(() => {
      if (!alive || autoStartedRef.current) return
      autoStartedRef.current = true
      void beginRequest()
    })
    return () => {
      alive = false
    }
  }, [beginRequest, open, target])

  // Live countdown ticker while an active pairing request is displayed.
  const activeExpiresAt = challenge?.expiresAt ?? request?.expiresAt ?? null
  useEffect(() => {
    if (!open || !activeExpiresAt) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [activeExpiresAt, open])

  // Stages 2–4: poll status (advances Commit-Reveal automatically once Host clicks Allow).
  const terminalFailure =
    remoteStatus === "rejected" || remoteStatus === "expired" || remoteStatus === "invalidated"

  useEffect(() => {
    if (!open || !request || terminalFailure || errorMsg) return
    if (remoteStatus === "approved" && challenge) return
    let alive = true
    let inFlight = false
    const tick = () => {
      if (!alive || inFlight) return
      inFlight = true
      void pollSasPairingStatus(request.deviceId, request.pairingId)
        .then((res) => {
          if (!alive) return
          setRemoteStatus(res.status)
          if (res.challenge) {
            setChallenge(res.challenge)
            setRequest((prev) =>
              prev ? { ...prev, status: res.status, expiresAt: res.expires_at } : prev
            )
          }
        })
        .catch((err) => {
          if (!alive) return
          if (
            err instanceof PairingError ||
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403 || err.status === 404)) ||
            (err instanceof MeshCallError &&
              (err.code === "not_found" || err.code === "unauthenticated" || err.code === "permission_denied"))
          ) {
            setErrorMsg(describeError(err))
          }
        })
        .finally(() => {
          inFlight = false
        })
    }
    const timer = window.setInterval(tick, 900)
    const first = window.setTimeout(tick, 350)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.clearTimeout(first)
    }
  }, [challenge, describeError, errorMsg, open, pollSasPairingStatus, remoteStatus, request, terminalFailure])

  // Stage 4: once BOTH client user clicked Confirm AND target device reports approved, open Noise_IK tunnel.
  const runComplete = useCallback(
    async (activeChallenge: SasPairingChallenge) => {
      if (completingRef.current) return
      completingRef.current = true
      setBusy("completing")
      try {
        await completeSasPairing({
          deviceId: activeChallenge.deviceId,
          devicePub: activeChallenge.devicePub,
          deviceNameHint: deviceNameHint ?? target?.name,
        })
        toast.success(t("devices.pairSuccessFingerprint", { fingerprint: activeChallenge.fingerprint }))
        reset()
        onOpenChange(false)
      } catch (err) {
        completingRef.current = false
        const msg = describeError(err)
        setErrorMsg(msg)
        toast.error(msg)
      } finally {
        setBusy(null)
      }
    },
    [completeSasPairing, describeError, deviceNameHint, onOpenChange, reset, t, target]
  )

  useEffect(() => {
    if (!open || !clientConfirmed || !challenge || remoteStatus !== "approved" || errorMsg) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void runComplete(challenge)
    })
    return () => {
      alive = false
    }
  }, [challenge, clientConfirmed, errorMsg, open, remoteStatus, runComplete])

  const desktop = isDesktopApp()
  const remainingSeconds = activeExpiresAt
    ? Math.max(0, Math.ceil((Date.parse(activeExpiresAt) - nowMs) / 1000))
    : 0
  const pairingId = challenge?.pairingId ?? request?.pairingId ?? ""

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("devices.pair")}</DialogTitle>
          <DialogDescription>
            {challenge
              ? t("devices.sasCompareDesc", { device: deviceLabel })
              : t("devices.sasPairDesc")}
          </DialogDescription>
        </DialogHeader>

        {!target || target.presence !== "online" ? (
          <div className="min-w-0 space-y-4 py-4 text-center">
            <AlertCircleIcon className="mx-auto size-7 stroke-[1.5] text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              {!target ? t("devices.pairNoEncryptedDevices") : t("newConv.offline")}
            </p>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t("common.close")}
              </Button>
            </DialogFooter>
          </div>
        ) : terminalFailure || errorMsg ? (
          <div className="min-w-0 space-y-4">
            <div className="space-y-2 rounded-2xl bg-background px-5 py-6 text-center">
              <AlertCircleIcon className="mx-auto size-7 stroke-[1.5] text-destructive" />
              <p className="text-sm font-medium text-foreground">
                {errorMsg ??
                  (remoteStatus === "rejected"
                    ? t("devices.pairError.rejected")
                    : t("devices.pairError.expired"))}
              </p>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button type="button" disabled={busy !== null} onClick={() => void beginRequest()}>
                {busy === "starting" && <LoaderCircleIcon className="size-4 animate-spin" />}
                {t("devices.sasRestart")}
              </Button>
            </DialogFooter>
          </div>
        ) : !challenge ? (
          <div className="min-w-0 space-y-4">
            <div className="space-y-3 rounded-2xl bg-background px-5 py-7 text-center">
              <LoaderCircleIcon className="mx-auto size-7 animate-spin text-muted-foreground" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {busy === "starting"
                    ? t("devices.sasRequesting")
                    : remoteStatus === "pending_reveal"
                      ? t("devices.sasExchanging")
                      : t("devices.sasWaitingAllowTitle")}
                </p>
                {busy !== "starting" && (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t("devices.sasWaitingAllowDesc", { device: deviceLabel })}
                  </p>
                )}
              </div>
              {activeExpiresAt && (
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t("desktop.sasExpiresIn", { seconds: remainingSeconds })}
                </p>
              )}
            </div>

            <div className="flex items-start gap-2 px-1 text-xs text-muted-foreground">
              <LockIcon className={`mt-0.5 size-3.5 shrink-0 ${desktop ? "text-success" : ""}`} />
              <span>{t(desktop ? "devices.greenLockDesc" : "devices.greyLockDesc")}</span>
            </div>

            {pairingId && (
              <div className="rounded-xl bg-background px-3.5 py-2.5 text-xs">
                <button
                  type="button"
                  onClick={() => setShowCliHelp((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 text-muted-foreground hover:text-foreground"
                >
                  <span className="flex items-center gap-1.5">
                    <TerminalIcon className="size-3.5" />
                    {t("devices.sasCliFallbackTitle")}
                  </span>
                  <ChevronDownIcon className={`size-3.5 transition-transform ${showCliHelp ? "rotate-180" : ""}`} />
                </button>
                {showCliHelp && (
                  <div className="mt-2 space-y-2.5 border-t border-border pt-2.5">
                    <div className="space-y-1">
                      <p className="text-muted-foreground">{t("devices.sasCliInteractiveHint")}</p>
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-1.5 font-mono text-foreground">
                        <code className="min-w-0 truncate select-all">aa-connector pair</code>
                        <CopyButton
                          value="aa-connector pair"
                          copyLabel={t("common.copy")}
                          copyFailedLabel={t("common.copyFailed")}
                          size="icon-xs"
                          className="shrink-0"
                        />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <p className="text-muted-foreground">{t("devices.sasCliNonInteractiveHint")}</p>
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-1.5 font-mono text-muted-foreground">
                        <code className="min-w-0 truncate select-all">aa-connector pair allow</code>
                        <CopyButton
                          value="aa-connector pair allow"
                          copyLabel={t("common.copy")}
                          copyFailedLabel={t("common.copyFailed")}
                          size="icon-xs"
                          className="shrink-0"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="min-w-0 space-y-4">
            <div className="space-y-2.5 rounded-2xl bg-background px-5 py-6 text-center">
              <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {t("devices.sasCodeLabel")}
              </p>
              <p className="font-mono text-3xl font-semibold tracking-widest text-foreground tabular-nums select-all">
                {challenge.sasCode}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {remoteStatus === "approved" ? (
                  <Badge variant="secondary" className="gap-1.5 text-success">
                    <CheckCircle2Icon className="size-3.5" />
                    {t("devices.sasDeviceApproved")}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="gap-1.5 text-muted-foreground">
                    <LoaderCircleIcon className="size-3 animate-spin" />
                    {t("devices.sasWaitingDevice")}
                  </Badge>
                )}
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t("desktop.sasExpiresIn", { seconds: remainingSeconds })}
                </span>
              </div>
            </div>

            <div className="space-y-1.5 px-1 text-xs">
              <button
                type="button"
                onClick={() => setShowFingerprint((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-muted-foreground hover:text-foreground"
              >
                <span className="flex items-center gap-1.5">
                  <KeyRoundIcon className="size-3.5" />
                  {t("devices.sasFingerprintToggle")}
                </span>
                <ChevronDownIcon className={`size-3.5 transition-transform ${showFingerprint ? "rotate-180" : ""}`} />
              </button>
              {showFingerprint && (
                <p className="rounded-lg bg-background px-3 py-2 font-mono break-all text-muted-foreground">
                  {challenge.fingerprint}
                </p>
              )}
            </div>

            <div className="rounded-xl bg-background px-3.5 py-2.5 text-xs">
              <button
                type="button"
                onClick={() => setShowCliHelp((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-muted-foreground hover:text-foreground"
              >
                <span className="flex items-center gap-1.5">
                  <TerminalIcon className="size-3.5" />
                  {t("devices.sasCliFallbackTitle")}
                </span>
                <ChevronDownIcon className={`size-3.5 transition-transform ${showCliHelp ? "rotate-180" : ""}`} />
              </button>
              {showCliHelp && (
                <div className="mt-2 space-y-1.5 border-t border-border pt-2.5">
                  <p className="text-muted-foreground">{t("devices.sasCliApproveHint")}</p>
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-1.5 font-mono text-foreground">
                    <code className="min-w-0 break-all select-all">
                      aa-connector pair approve --code {challenge.sasCode}
                    </code>
                    <CopyButton
                      value={`aa-connector pair approve --code ${challenge.sasCode}`}
                      copyLabel={t("common.copy")}
                      copyFailedLabel={t("common.copyFailed")}
                      size="icon-xs"
                      className="shrink-0"
                    />
                  </div>
                </div>
              )}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy === "completing"}
                onClick={() => onOpenChange(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                className="min-w-0 max-w-full"
                disabled={busy !== null || (clientConfirmed && remoteStatus !== "approved")}
                onClick={() => {
                  setClientConfirmed(true)
                  if (remoteStatus === "approved") {
                    void runComplete(challenge)
                  }
                }}
              >
                {(busy === "completing" || (clientConfirmed && remoteStatus !== "approved")) && (
                  <LoaderCircleIcon className="size-4 shrink-0 animate-spin" />
                )}
                <span className="truncate">
                  {busy === "completing"
                    ? t("common.loading")
                    : clientConfirmed && remoteStatus !== "approved"
                      ? t("devices.sasClientConfirmedWaiting")
                      : t("devices.sasConfirmMatch")}
                </span>
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
