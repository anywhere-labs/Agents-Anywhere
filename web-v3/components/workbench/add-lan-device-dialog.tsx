"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { LoaderCircleIcon, RefreshCwIcon, ShieldCheckIcon, WifiIcon } from "lucide-react"
import { toast } from "sonner"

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
import { Switch } from "@/components/ui/switch"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { getDesktopBridge, type LanDiscoveredDevice } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { deviceHref } from "@/lib/workbench/tree"

function friendlyLanError(err: unknown, t: ReturnType<typeof useI18n>["t"]): string {
  const info = inspectRpcError(err)
  const msg = info.message || (err instanceof Error ? err.message : String(err))
  if (info.reason === "cannot_add_self" || /cannot_add_self/i.test(msg)) {
    return t("lan.errSelf")
  }
  if (info.reason === "device_already_in_list" || /device_already_in_list/i.test(msg)) {
    return t("lan.errAlreadyInList")
  }
  if (info.reason === "invalid_pair_token" || /invalid_pair_token/i.test(msg)) {
    return t("lan.errInvalidToken")
  }
  if (info.reason === "lan_unreachable" || /lan_unreachable|timed out|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
    return t("lan.errUnreachable")
  }
  return msg
}

export function AddLanDeviceDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const router = useRouter()
  const { devices, refreshLanPeers } = useWorkbench()
  const bridge = getDesktopBridge()

  const [scanning, setScanning] = useState(false)
  const [discovered, setDiscovered] = useState<LanDiscoveredDevice[]>([])
  const [manualInput, setManualInput] = useState("")
  const [allowRelay, setAllowRelay] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  const [pendingSas, setPendingSas] = useState<{
    pairingId: string
    deviceName: string
    status: "awaiting_allow" | "pending_reveal" | "awaiting_approval"
    sasCode: string | null
  } | null>(null)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const knownDeviceIds = useMemo(() => {
    const ids = new Set<string>()
    for (const d of devices) {
      ids.add(d.id)
      if (d.lan_cloud_device_id) ids.add(d.lan_cloud_device_id)
    }
    return [...ids]
  }, [devices])

  const scanNearby = useCallback(async () => {
    if (!bridge?.lan) return
    setScanning(true)
    try {
      const res = await bridge.lan.discover({ timeout_ms: 1800, known_device_ids: knownDeviceIds })
      setDiscovered(res.devices ?? [])
    } catch {
      setDiscovered([])
    } finally {
      setScanning(false)
    }
  }, [bridge, knownDeviceIds])

  useEffect(() => {
    if (!open) {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
      if (pendingSas && bridge?.lan) {
        void bridge.lan.cancelPeerPairing(pendingSas.pairingId).catch(() => undefined)
      }
      setPendingSas(null)
      setErrorText(null)
      return
    }
    void scanNearby()
  }, [open, scanNearby]) // eslint-disable-line react-hooks/exhaustive-deps

  // Poll outbound manual SAS pairing state until approved/rejected/expired
  useEffect(() => {
    if (!open || !pendingSas || !bridge?.lan) return
    let cancelled = false
    const pairingId = pendingSas.pairingId
    const deviceName = pendingSas.deviceName

    const tick = async () => {
      if (cancelled) return
      try {
        const res = await bridge.lan!.pollPeerPairing(pairingId)
        if (cancelled) return
        if (res.status === "approved" && res.peer) {
          setPendingSas(null)
          await refreshLanPeers()
          toast.success(t("lan.pairingApproved", { name: res.peer.name }))
          onOpenChange(false)
          router.push(deviceHref(res.peer.peer_device_id))
          return
        }
        if (res.status === "rejected") {
          setPendingSas(null)
          setErrorText(t("lan.pairingRejected"))
          return
        }
        if (res.status === "expired" || res.status === "invalidated") {
          setPendingSas(null)
          setErrorText(t("lan.pairingExpired"))
          return
        }
        setPendingSas({
          pairingId,
          deviceName,
          status:
            res.status === "awaiting_approval" || res.status === "pending_reveal"
              ? res.status
              : "awaiting_allow",
          sasCode: res.sas_code ?? null,
        })
      } catch (err) {
        if (cancelled) return
        setPendingSas(null)
        setErrorText(friendlyLanError(err, t))
        return
      }
      if (!cancelled) {
        pollTimerRef.current = setTimeout(() => void tick(), 1200)
      }
    }

    pollTimerRef.current = setTimeout(() => void tick(), 900)
    return () => {
      cancelled = true
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
  }, [bridge, onOpenChange, open, pendingSas?.pairingId, refreshLanPeers, router, t])

  const startPairing = async (input: { uri?: string; endpoints?: string[] }) => {
    if (!bridge?.lan) return
    setSubmitting(true)
    setErrorText(null)
    try {
      const res = await bridge.lan.startPeerPairing({
        ...input,
        allow_relay: allowRelay,
        known_device_ids: knownDeviceIds,
      })
      if (res.status === "approved" && res.peer) {
        await refreshLanPeers()
        toast.success(t("lan.pairingApproved", { name: res.peer.name }))
        setManualInput("")
        onOpenChange(false)
        router.push(deviceHref(res.peer.peer_device_id))
        return
      }
      if (res.pairing_id) {
        setPendingSas({
          pairingId: res.pairing_id,
          deviceName: res.device_name,
          status: res.status === "awaiting_approval" || res.status === "pending_reveal" ? res.status : "awaiting_allow",
          sasCode: res.sas_code ?? null,
        })
      }
    } catch (err) {
      setErrorText(friendlyLanError(err, t))
    } finally {
      setSubmitting(false)
    }
  }

  const handleManualSubmit = () => {
    const trimmed = manualInput.trim()
    if (!trimmed) return
    if (trimmed.toLowerCase().startsWith("aa-lan://")) {
      void startPairing({ uri: trimmed })
    } else {
      const list = trimmed
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      void startPairing({ endpoints: list })
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <WifiIcon className="size-4 text-primary" />
            {t("lan.addDeviceTitle")}
          </DialogTitle>
          <DialogDescription>{t("lan.addDeviceDesc")}</DialogDescription>
        </DialogHeader>

        {pendingSas ? (
          <div className="space-y-4 py-3 text-center">
            <div className="mx-auto flex size-11 items-center justify-center rounded-full bg-primary/10 text-primary">
              {pendingSas.sasCode ? (
                <ShieldCheckIcon className="size-5" />
              ) : (
                <LoaderCircleIcon className="size-5 animate-spin" />
              )}
            </div>
            <p className="text-sm text-foreground">
              {pendingSas.sasCode
                ? t("lan.pairingWaitingApprove", { name: pendingSas.deviceName })
                : t("lan.pairingWaitingAllow", { name: pendingSas.deviceName })}
            </p>
            {pendingSas.sasCode && (
              <div className="mx-auto inline-flex rounded-xl bg-muted/80 px-5 py-3 font-mono text-2xl font-semibold tracking-[0.18em] text-foreground tabular-nums ring-1 ring-border">
                {pendingSas.sasCode}
              </div>
            )}
            <DialogFooter className="justify-center pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  if (bridge?.lan) void bridge.lan.cancelPeerPairing(pendingSas.pairingId).catch(() => undefined)
                  setPendingSas(null)
                }}
              >
                {t("common.cancel")}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-5 py-1">
            {/* Nearby auto-discovered LAN hosts */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-muted-foreground">{t("lan.nearbyTitle")}</p>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={scanning}
                  onClick={() => void scanNearby()}
                >
                  <RefreshCwIcon className={cn("size-3", scanning && "animate-spin")} />
                  {t("lan.nearbyRescan")}
                </Button>
              </div>
              <div className="rounded-xl bg-muted/40 ring-1 ring-border/60">
                {scanning && discovered.length === 0 ? (
                  <div className="flex items-center gap-2 px-3.5 py-3 text-xs text-muted-foreground">
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                    <span>{t("lan.nearbyScanning")}</span>
                  </div>
                ) : discovered.length === 0 ? (
                  <p className="px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">{t("lan.nearbyEmpty")}</p>
                ) : (
                  <div className="divide-y divide-border/50">
                    {discovered.map((dev) => {
                      const already = Boolean(
                        dev.already_in_list ||
                          knownDeviceIds.includes(dev.device_id) ||
                          (dev.cloud_device_id && knownDeviceIds.includes(dev.cloud_device_id))
                      )
                      const color = resolveDeviceColor(dev.device_id, dev.device_color)
                      const epText = dev.endpoints[0] ? `${dev.endpoints[0].host}:${dev.endpoints[0].port}` : ""
                      return (
                        <div key={dev.device_id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <WifiIcon
                              className={cn("size-4 shrink-0", already ? "text-muted-foreground/45" : color.textClass)}
                              strokeWidth={2.2}
                            />
                            <div className="min-w-0">
                              <p className={cn("truncate text-sm font-medium", already && "text-muted-foreground")}>
                                {dev.name}
                              </p>
                              <p className="truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                                {epText}
                              </p>
                            </div>
                          </div>
                          {already ? (
                            <Badge variant="secondary" className="shrink-0">
                              {t("lan.alreadyInList")}
                            </Badge>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              disabled={submitting}
                              onClick={() =>
                                void startPairing({
                                  endpoints: dev.endpoints.map((e) => `${e.host}:${e.port}`),
                                })
                              }
                            >
                              {t("lan.connectButton")}
                            </Button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Manual pairing link or host:port */}
            <div className="space-y-2.5">
              <p className="text-xs font-medium text-muted-foreground">{t("lan.manualTitle")}</p>
              <Input
                value={manualInput}
                onChange={(e) => {
                  setManualInput(e.target.value)
                  if (errorText) setErrorText(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) handleManualSubmit()
                }}
                placeholder={t("lan.manualPlaceholder")}
                disabled={submitting}
                className="font-mono text-xs"
              />
              <label className="flex items-center justify-between gap-3 rounded-xl bg-muted/35 px-3 py-2.5 text-xs text-muted-foreground ring-1 ring-border/50">
                <span>{t("lan.manualAllowRelay")}</span>
                <Switch checked={allowRelay} disabled={submitting} onCheckedChange={setAllowRelay} />
              </label>
            </div>

            {errorText && (
              <p className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive ring-1 ring-destructive/20">
                {errorText}
              </p>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                disabled={submitting || !manualInput.trim()}
                onClick={handleManualSubmit}
              >
                {submitting && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {t("lan.manualSubmit")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
