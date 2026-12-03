"use client"

// Cross-device Commit-Reveal + 8-character Crockford Base32 SAS Pairing Dialog
// (`docs/v3/next-architecture-proposal.md` §1.9 & §4.2).
//
// Step 1: Pick an online encrypted device and start pairing (sends commitment + reveal).
// Step 2: Displays the large `XXXX-XXXX` SAS code + fingerprint; polls advisory status while
//         the device approves in Desktop (or CLI fallback). User confirms both codes match,
//         then `Noise_IK_25519_AESGCM_SHA256` handshake pins trust and connects.

import { useEffect, useMemo, useState } from "react"
import { CheckCircle2Icon, ChevronDownIcon, LoaderCircleIcon, LockIcon, TerminalIcon } from "lucide-react"
import { toast } from "sonner"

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
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import type { MessageKey } from "@/lib/i18n"
import { PairingError } from "@/lib/mesh/pairing"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { SasPairingChallenge, SasPairingStatus } from "@/lib/types/v3"

const PAIRING_ERROR_KEYS: Partial<Record<string, MessageKey>> = {
  invalid_pairing_code: "devices.pairError.invalidCode",
  e2e_handshake_failed: "devices.pairError.handshake",
  pairing_expired: "devices.pairError.expired",
  pairing_rejected: "devices.pairError.rejected",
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

  const [pickedDeviceId, setPickedDeviceId] = useState<string | null>(null)
  const [challenge, setChallenge] = useState<SasPairingChallenge | null>(null)
  const [remoteStatus, setRemoteStatus] = useState<SasPairingStatus>("awaiting_approval")
  const [busy, setBusy] = useState<"starting" | "completing" | null>(null)
  const [showCliHelp, setShowCliHelp] = useState(false)

  // Local Desktop machine never needs pairing.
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
  const targetId = requestedId ?? pickedDeviceId ?? fallbackDeviceId
  const target = encryptedDevices.find((d) => d.id === targetId) ?? null

  const describeError = (err: unknown): string => {
    if (err instanceof PairingError) {
      const key = PAIRING_ERROR_KEYS[err.code]
      if (key) return t(key)
    }
    return err instanceof Error ? err.message : String(err)
  }

  // Advisory status polling while SAS challenge is displayed.
  useEffect(() => {
    if (!open || !challenge) return
    let alive = true
    const timer = window.setInterval(() => {
      void pollSasPairingStatus(challenge.deviceId, challenge.pairingId)
        .then((res) => {
          if (!alive) return
          setRemoteStatus(res.status)
        })
        .catch(() => undefined)
    }, 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [challenge, open, pollSasPairingStatus])

  const reset = () => {
    setChallenge(null)
    setRemoteStatus("awaiting_approval")
    setPickedDeviceId(null)
    setShowCliHelp(false)
    setBusy(null)
  }

  const handleStart = async () => {
    if (!target || target.presence !== "online") return
    setBusy("starting")
    try {
      const res = await startSasPairing(target.id)
      setChallenge(res)
      setRemoteStatus("awaiting_approval")
    } catch (err) {
      toast.error(describeError(err))
    } finally {
      setBusy(null)
    }
  }

  const handleConfirm = async () => {
    if (!challenge) return
    setBusy("completing")
    try {
      await completeSasPairing({
        deviceId: challenge.deviceId,
        devicePub: challenge.devicePub,
        deviceNameHint: deviceNameHint ?? target?.name,
      })
      toast.success(t("devices.pairSuccessFingerprint", { fingerprint: challenge.fingerprint }))
      reset()
      onOpenChange(false)
    } catch (err) {
      toast.error(describeError(err))
    } finally {
      setBusy(null)
    }
  }

  const desktop = isDesktopApp()
  const terminalFailure =
    remoteStatus === "rejected" || remoteStatus === "expired" || remoteStatus === "invalidated"

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("devices.pair")}</DialogTitle>
          <DialogDescription>{t("devices.sasPairDesc")}</DialogDescription>
        </DialogHeader>

        {!challenge ? (
          <div className="space-y-4">
            {!deviceId && (
              <Field label={t("devices.pairDeviceLabel")}>
                {encryptedDevices.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("devices.pairNoEncryptedDevices")}</p>
                ) : (
                  <RadioGroup
                    value={targetId ?? undefined}
                    onValueChange={(value) => setPickedDeviceId(String(value))}
                    className="gap-2"
                  >
                    {encryptedDevices.map((d) => (
                      <label
                        key={d.id}
                        className="flex cursor-pointer items-center gap-3 rounded-xl bg-surface-raised px-3.5 py-2.5 text-sm"
                      >
                        <RadioGroupItem value={d.id} />
                        <span className="min-w-0 flex-1 truncate">{d.name}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {deviceTrusts[d.id]
                            ? t("devices.pairAlreadyPaired")
                            : d.presence === "online"
                              ? t("devices.pairOnline")
                              : t("devices.pairOffline")}
                        </span>
                      </label>
                    ))}
                  </RadioGroup>
                )}
              </Field>
            )}

            <div className="flex items-start gap-2 rounded-xl bg-background p-3.5 text-xs text-muted-foreground">
              <LockIcon className={`mt-0.5 size-3.5 shrink-0 ${desktop ? "text-success" : ""}`} />
              <span>{t(desktop ? "devices.greenLockDesc" : "devices.greyLockDesc")}</span>
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                disabled={!target || target.presence !== "online" || busy !== null}
                onClick={() => void handleStart()}
              >
                {busy === "starting" && <LoaderCircleIcon className="size-4 animate-spin" />}
                {t("devices.sasStartButton")}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Large 8-char Crockford Base32 SAS Code */}
            <div className="space-y-2 rounded-2xl bg-background px-5 py-6 text-center">
              <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {t("devices.sasCodeLabel")}
              </p>
              <p className="font-mono text-3xl font-semibold tracking-widest text-foreground tabular-nums select-all">
                {challenge.sasCode}
              </p>
              <div className="flex justify-center pt-1">
                {remoteStatus === "approved" ? (
                  <Badge variant="secondary" className="gap-1.5 text-success">
                    <CheckCircle2Icon className="size-3.5" />
                    {t("devices.sasDeviceApproved")}
                  </Badge>
                ) : terminalFailure ? (
                  <Badge variant="destructive">
                    {remoteStatus === "rejected"
                      ? t("devices.pairError.rejected")
                      : t("devices.pairError.expired")}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="gap-1.5 text-muted-foreground">
                    <LoaderCircleIcon className="size-3 animate-spin" />
                    {t("devices.sasWaitingDevice")}
                  </Badge>
                )}
              </div>
            </div>

            <div className="space-y-1.5 rounded-xl bg-background p-4 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{t("devices.pairDevice")}</span>
                <span className="truncate font-medium text-foreground">
                  {target?.name ?? challenge.deviceId}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{t("devices.pairFingerprint")}</span>
                <span className="font-mono text-foreground">{challenge.fingerprint}</span>
              </div>
            </div>

            {/* Collapsible headless CLI fallback (secondary position per spec §4.2) */}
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
                <div className="mt-2 space-y-1.5 border-t border-border pt-2 font-mono text-muted-foreground">
                  <p>aa-connector pair list</p>
                  <p>aa-connector pair approve {challenge.pairingId}</p>
                </div>
              )}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => reset()}
              >
                {t("devices.sasRestart")}
              </Button>
              <Button
                type="button"
                disabled={busy !== null || terminalFailure}
                onClick={() => void handleConfirm()}
              >
                {busy === "completing" && <LoaderCircleIcon className="size-4 animate-spin" />}
                {t("devices.sasConfirmMatch")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
