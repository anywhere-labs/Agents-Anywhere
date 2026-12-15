"use client"

// Simplified Magpie Model Gateway "Sync to Devices" dialog:
// Replaces the heavy per-agent protocol matrix for Magpie-capable devices.
// Syncs a ModelProviderProfile's full multi-protocol endpoints & enabled models
// to selected owned online devices in one atomic step (auto-installing the local
// engine first when needed), while offering a clean fallback link for older Connectors.

import { useEffect, useMemo, useState } from "react"
import { CheckCircle2Icon, LaptopIcon, LoaderCircleIcon, XCircleIcon } from "lucide-react"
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
import type { DeviceMagpieSnapshot } from "@/components/workbench/use-device-magpie"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  activeEndpoints,
  formatShortLabel,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import {
  compareProfileWithMagpieProviders,
  profileToMagpieSyncInput,
} from "@/lib/providers/magpie"
import { isSharedDevice, type DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type DeviceSyncOutcome = "idle" | "syncing" | "done" | "error"

export function ModelGatewaySyncDialog({
  profile,
  devices,
  preferredDeviceId,
  snapshotsByDeviceId,
  loadingSnapshots,
  tunnelManager,
  onClose,
  onSynced,
  onOpenLegacyApply,
}: {
  profile: ModelProviderProfile | null
  devices: DeviceRecord[]
  preferredDeviceId: string | null
  snapshotsByDeviceId: Record<string, DeviceMagpieSnapshot>
  loadingSnapshots: boolean
  tunnelManager: DeviceTunnelManager | null
  onClose: () => void
  onSynced: () => void
  onOpenLegacyApply?: () => void
}) {
  const { t } = useI18n()
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [initializedFor, setInitializedFor] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [outcomes, setOutcomes] = useState<Record<string, { state: DeviceSyncOutcome; error?: string }>>({})

  const ownedDevices = useMemo(() => {
    const owned = devices.filter((d) => !isSharedDevice(d))
    return [...owned].sort((a, b) => {
      const aPref = a.id === preferredDeviceId || a.is_local ? 1 : 0
      const bPref = b.id === preferredDeviceId || b.is_local ? 1 : 0
      if (aPref !== bPref) return bPref - aPref
      const aOnline = a.presence === "online" ? 1 : 0
      const bOnline = b.presence === "online" ? 1 : 0
      if (aOnline !== bOnline) return bOnline - aOnline
      return a.name.localeCompare(b.name)
    })
  }, [devices, preferredDeviceId])

  const syncableDevices = useMemo(
    () =>
      ownedDevices.filter((d) => {
        if (d.presence !== "online") return false
        const snap = snapshotsByDeviceId[d.id]
        return snap ? snap.supported : !loadingSnapshots
      }),
    [loadingSnapshots, ownedDevices, snapshotsByDeviceId]
  )

  // Default selection: preselect devices with pending updates, or all unsynced/preferred online devices.
  useEffect(() => {
    if (!profile || loadingSnapshots) return
    if (initializedFor === profile.id) return
    const next = new Set<string>()
    const outdatedIds: string[] = []
    for (const dev of syncableDevices) {
      const snap = snapshotsByDeviceId[dev.id]
      if (!snap?.supported) continue
      const cmp = compareProfileWithMagpieProviders(profile, snap.providers)
      if (cmp.synced && cmp.needsUpdate) {
        outdatedIds.push(dev.id)
      }
    }
    if (outdatedIds.length > 0) {
      for (const id of outdatedIds) next.add(id)
    } else if (syncableDevices.length === 1) {
      next.add(syncableDevices[0].id)
    } else {
      for (const dev of syncableDevices) {
        const snap = snapshotsByDeviceId[dev.id]
        if (!snap?.supported) continue
        const cmp = compareProfileWithMagpieProviders(profile, snap.providers)
        if (!cmp.synced || dev.id === preferredDeviceId || dev.is_local) {
          next.add(dev.id)
        }
      }
    }
    setSelectedIds(next)
    setOutcomes({})
    setInitializedFor(profile.id)
  }, [initializedFor, loadingSnapshots, preferredDeviceId, profile, snapshotsByDeviceId, syncableDevices])

  const toggleDevice = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleSync = async () => {
    if (!profile || !tunnelManager || submitting) return
    const targets = syncableDevices.filter((d) => selectedIds.has(d.id))
    if (targets.length === 0) return

    setSubmitting(true)
    const payload = profileToMagpieSyncInput(profile)
    let ok = 0
    let fail = 0

    await Promise.all(
      targets.map(async (dev) => {
        setOutcomes((prev) => ({ ...prev, [dev.id]: { state: "syncing" } }))
        try {
          const snap = snapshotsByDeviceId[dev.id]
          if (snap?.status && !snap.status.installed) {
            await tunnelManager.magpieInstall(dev)
          }
          await tunnelManager.magpieSyncProvider(dev, payload)
          ok += 1
          setOutcomes((prev) => ({ ...prev, [dev.id]: { state: "done" } }))
        } catch (err) {
          fail += 1
          setOutcomes((prev) => ({
            ...prev,
            [dev.id]: { state: "error", error: inspectRpcError(err).message },
          }))
        }
      })
    )

    setSubmitting(false)
    onSynced()

    if (fail === 0) {
      toast.success(t("gateway.syncDone", { count: ok }))
      onClose()
    } else {
      toast.error(t("gateway.syncPartial", { ok, fail }))
    }
  }

  const eps = profile ? activeEndpoints(profile) : []
  const enabledModelsCount = profile
    ? profile.models.filter((m) => m.enabled !== false).length
    : 0
  const hasLegacyOnline = ownedDevices.some(
    (d) => d.presence === "online" && snapshotsByDeviceId[d.id]?.supported === false
  )

  return (
    <Dialog open={profile !== null} onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent className="flex max-h-[min(640px,calc(100dvh-4rem))] flex-col gap-0 p-0 sm:max-w-lg">
        {profile && (
          <>
            <DialogHeader className="border-b border-border py-4 pl-6 pr-12 text-left">
              <DialogTitle>{t("gateway.syncDialogTitle", { name: profile.name })}</DialogTitle>
              <DialogDescription className="text-xs leading-relaxed">
                {t("gateway.syncDialogDesc")}
              </DialogDescription>
              {eps.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1.5">
                  {eps.map((ep) => (
                    <span
                      key={ep.format}
                      className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-secondary-foreground"
                    >
                      {formatShortLabel(ep.format)}
                    </span>
                  ))}
                  {enabledModelsCount > 0 && (
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      · {t("providers.cardModelsCount", { count: enabledModelsCount })}
                    </span>
                  )}
                </div>
              )}
            </DialogHeader>

            <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-6 py-4">
              {loadingSnapshots ? (
                <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                  <LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />
                  <span>{t("providers.matrixLoading")}</span>
                </div>
              ) : ownedDevices.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {t("gateway.syncEmptyDevices")}
                </p>
              ) : (
                ownedDevices.map((dev) => {
                  const isOnline = dev.presence === "online"
                  const isLocal = dev.id === preferredDeviceId || Boolean(dev.is_local)
                  const snap = snapshotsByDeviceId[dev.id]
                  const supported = isOnline && (snap ? snap.supported : true)
                  const cmp =
                    supported && snap
                      ? compareProfileWithMagpieProviders(profile, snap.providers)
                      : null
                  const needsEngine = Boolean(supported && snap?.status && !snap.status.installed)
                  const outcome = outcomes[dev.id]
                  const checked = selectedIds.has(dev.id)
                  const selectable = isOnline && supported && !submitting

                  return (
                    <label
                      key={dev.id}
                      data-slot="gateway-sync-device-row"
                      className={cn(
                        "flex items-start gap-3 rounded-2xl border px-3.5 py-3 transition-colors",
                        selectable
                          ? checked
                            ? "cursor-pointer border-foreground/30 bg-card"
                            : "cursor-pointer border-border bg-card/70 hover:border-foreground/20"
                          : "border-border/60 bg-muted/25 opacity-70"
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={selectable && checked}
                        disabled={!selectable}
                        onChange={() => selectable && toggleDevice(dev.id)}
                        className="mt-1 size-4 shrink-0 accent-foreground"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="truncate text-sm font-medium text-foreground">
                            {dev.name}
                          </span>
                          {isLocal && (
                            <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal">
                              {t("providers.matrixThisComputer")}
                            </Badge>
                          )}
                          {!isOnline ? (
                            <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                              {t("providers.matrixOfflineTag")}
                            </Badge>
                          ) : !supported ? (
                            <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                              {t("gateway.syncStatusLegacy")}
                            </Badge>
                          ) : cmp?.synced && cmp.needsUpdate ? (
                            <Badge variant="warning" className="h-4.5 px-1.5 text-[10px] font-normal">
                              {t("gateway.syncStatusOutdated")}
                            </Badge>
                          ) : cmp?.synced ? (
                            <Badge variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px] font-normal">
                              <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                              {t("gateway.syncStatusSynced")}
                            </Badge>
                          ) : needsEngine ? (
                            <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                              {t("gateway.syncStatusNeedEngine")}
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                              {t("gateway.syncStatusNotSynced")}
                            </Badge>
                          )}
                        </div>
                        {!isOnline && (
                          <p className="text-xs text-muted-foreground">{t("providers.matrixOfflineHint")}</p>
                        )}
                        {isOnline && !supported && (
                          <p className="text-xs text-muted-foreground">{t("gateway.engineOutdated")}</p>
                        )}
                        {outcome?.state === "error" && outcome.error && (
                          <p className="text-xs break-words text-destructive">{outcome.error}</p>
                        )}
                      </div>
                      <div className="mt-0.5 shrink-0">
                        {outcome?.state === "syncing" ? (
                          <LoaderCircleIcon className="size-4 animate-spin text-muted-foreground" />
                        ) : outcome?.state === "done" ? (
                          <CheckCircle2Icon className="size-4 text-success" />
                        ) : outcome?.state === "error" ? (
                          <XCircleIcon className="size-4 text-destructive" />
                        ) : null}
                      </div>
                    </label>
                  )
                })
              )}
            </div>

            <DialogFooter className="flex-wrap items-center justify-between gap-2 border-t border-border px-6 py-3.5 sm:justify-between">
              <div>
                {hasLegacyOnline && onOpenLegacyApply && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={submitting}
                    onClick={() => {
                      onClose()
                      onOpenLegacyApply()
                    }}
                  >
                    {t("gateway.syncLegacyAction")}
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={submitting || selectedIds.size === 0 || !tunnelManager}
                  onClick={() => void handleSync()}
                >
                  {submitting && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                  {t("gateway.syncSubmit", { count: selectedIds.size })}
                </Button>
              </div>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
