"use client"

// Live device-level Magpie Model Gateway state probe across online owned devices:
//   - Polls `magpie_status` + `magpie_list_providers` for each online owned device
//   - Detects older pre-Magpie Connectors via `isMagpieUnsupportedError` for clean fallback
//   - Computes per-profile sync & drift overview (`syncedDevicesCount`, `outdatedDevicesCount`)
//   - Surfaces read-only user-owned local Magpie providers (`managed_by_aa === false`)

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { MagpieProviderSummary, MagpieStatus } from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { ModelProviderProfile } from "@/lib/providers/gateway"
import {
  compareProfileWithMagpieProviders,
  isMagpieUnsupportedError,
  type MagpieProfileSyncState,
} from "@/lib/providers/magpie"
import { isSharedDevice, type DeviceRecord } from "@/lib/types/v3"

export interface DeviceMagpieSnapshot {
  device: DeviceRecord
  loading: boolean
  supported: boolean
  status: MagpieStatus | null
  providers: MagpieProviderSummary[]
  error: string | null
}

export interface ProfileMagpieOverview {
  syncedDevicesCount: number
  outdatedDevicesCount: number
  stateByDeviceId: Record<string, MagpieProfileSyncState>
}

export function useDeviceMagpie({
  devices,
  tunnelManager,
  profiles,
  enabled,
  preferredDeviceId,
}: {
  devices: DeviceRecord[]
  tunnelManager: DeviceTunnelManager | null
  profiles: ModelProviderProfile[]
  enabled: boolean
  preferredDeviceId?: string | null
}) {
  const [snapshotsByDeviceId, setSnapshotsByDeviceId] = useState<Record<string, DeviceMagpieSnapshot>>({})
  const [loading, setLoading] = useState(false)
  const [nonce, setNonce] = useState(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const ownedDevices = useMemo(
    () => devices.filter((d) => !isSharedDevice(d)),
    [devices]
  )

  const sortedOwnedDevices = useMemo(() => {
    return [...ownedDevices].sort((a, b) => {
      const aPref = a.id === preferredDeviceId || a.is_local ? 1 : 0
      const bPref = b.id === preferredDeviceId || b.is_local ? 1 : 0
      if (aPref !== bPref) return bPref - aPref
      const aOnline = a.presence === "online" ? 1 : 0
      const bOnline = b.presence === "online" ? 1 : 0
      if (aOnline !== bOnline) return bOnline - aOnline
      return a.name.localeCompare(b.name)
    })
  }, [ownedDevices, preferredDeviceId])

  const onlineOwnedDevices = useMemo(
    () => sortedOwnedDevices.filter((d) => d.presence === "online"),
    [sortedOwnedDevices]
  )

  const onlineKey = useMemo(
    () => onlineOwnedDevices.map((d) => `${d.id}:${d.connector_version}`).join(","),
    [onlineOwnedDevices]
  )

  const refresh = useCallback(() => {
    setNonce((n) => n + 1)
  }, [])

  const probeOne = useCallback(
    async (device: DeviceRecord): Promise<DeviceMagpieSnapshot> => {
      if (!tunnelManager) {
        return {
          device,
          loading: false,
          supported: false,
          status: null,
          providers: [],
          error: null,
        }
      }
      try {
        const status = await tunnelManager.magpieStatus(device)
        let providers: MagpieProviderSummary[] = []
        try {
          const list = await tunnelManager.magpieListProviders(device)
          providers = list.providers
        } catch {
          providers = []
        }
        return {
          device,
          loading: false,
          supported: true,
          status,
          providers,
          error: null,
        }
      } catch (err) {
        if (isMagpieUnsupportedError(err)) {
          return {
            device,
            loading: false,
            supported: false,
            status: null,
            providers: [],
            error: null,
          }
        }
        return {
          device,
          loading: false,
          supported: true,
          status: null,
          providers: [],
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
    [tunnelManager]
  )

  useEffect(() => {
    if (!enabled || !tunnelManager || onlineOwnedDevices.length === 0) {
      setSnapshotsByDeviceId({})
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void Promise.all(onlineOwnedDevices.map((d) => probeOne(d))).then((results) => {
      if (cancelled || !mountedRef.current) return
      const next: Record<string, DeviceMagpieSnapshot> = {}
      for (const r of results) {
        next[r.device.id] = r
      }
      setSnapshotsByDeviceId(next)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [enabled, nonce, onlineKey, onlineOwnedDevices, probeOne, tunnelManager])

  const snapshots = useMemo(
    () =>
      onlineOwnedDevices
        .map((d) => snapshotsByDeviceId[d.id])
        .filter((s): s is DeviceMagpieSnapshot => Boolean(s)),
    [onlineOwnedDevices, snapshotsByDeviceId]
  )

  const primarySnapshot = snapshots[0] ?? null
  const hasAnyMagpieDevice = snapshots.some((s) => s.supported)
  const allOnlineAreLegacy = snapshots.length > 0 && snapshots.every((s) => !s.supported)

  const syncOverviewByProfileId = useMemo(() => {
    const out: Record<string, ProfileMagpieOverview> = {}
    for (const profile of profiles) {
      let syncedDevicesCount = 0
      let outdatedDevicesCount = 0
      const stateByDeviceId: Record<string, MagpieProfileSyncState> = {}
      for (const snap of snapshots) {
        if (!snap.supported) continue
        const cmp = compareProfileWithMagpieProviders(profile, snap.providers)
        stateByDeviceId[snap.device.id] = cmp
        if (cmp.synced) {
          syncedDevicesCount += 1
          if (cmp.needsUpdate) outdatedDevicesCount += 1
        }
      }
      out[profile.id] = {
        syncedDevicesCount,
        outdatedDevicesCount,
        stateByDeviceId,
      }
    }
    return out
  }, [profiles, snapshots])

  // User's own non-AA Magpie providers on the primary online device (read-only reassurance)
  const localUserMagpieProviders = useMemo(() => {
    if (!primarySnapshot?.supported) return []
    return primarySnapshot.providers.filter((p) => !p.managed_by_aa)
  }, [primarySnapshot])

  return {
    loading,
    sortedOwnedDevices,
    onlineOwnedDevices,
    snapshots,
    snapshotsByDeviceId,
    primarySnapshot,
    hasAnyMagpieDevice,
    allOnlineAreLegacy,
    syncOverviewByProfileId,
    localUserMagpieProviders,
    refresh,
  }
}
