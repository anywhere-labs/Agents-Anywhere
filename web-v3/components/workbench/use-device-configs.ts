"use client"

// Fetches live `aa.v3.Agents/list_agent_configs` snapshots across all online owned devices.
// Uses stable device-key dependencies and refs so periodic `last_seen_at` heartbeats never
// trigger infinite refresh loops or loading flashes.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { AgentConfigInspection } from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { isAgentConfigUnsupportedError } from "@/lib/providers/vendor-models"
import { isSharedDevice, type DeviceRecord } from "@/lib/types/v3"

export interface DeviceAgentConfigSnapshot {
  device: DeviceRecord
  supported: boolean
  configs: AgentConfigInspection[]
  error: string | null
}

export function useDeviceAgentConfigs({
  devices,
  tunnelManager,
  enabled = true,
  preferredDeviceId = null,
}: {
  devices: readonly DeviceRecord[]
  tunnelManager: DeviceTunnelManager | null
  enabled?: boolean
  preferredDeviceId?: string | null
}) {
  const [snapshotsByDeviceId, setSnapshotsByDeviceId] = useState<
    Record<string, DeviceAgentConfigSnapshot>
  >({})
  const [loading, setLoading] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)
  const hasLoadedOnceRef = useRef(false)

  const onlineOwnedDevices = useMemo(
    () =>
      devices
        .filter((d) => !isSharedDevice(d) && d.presence === "online")
        .sort((a, b) => {
          if (a.id === preferredDeviceId) return -1
          if (b.id === preferredDeviceId) return 1
          return a.name.localeCompare(b.name)
        }),
    [devices, preferredDeviceId]
  )

  const onlineOwnedDevicesRef = useRef(onlineOwnedDevices)
  onlineOwnedDevicesRef.current = onlineOwnedDevices

  const onlineKey = useMemo(
    () => onlineOwnedDevices.map((d) => `${d.id}:${d.mode_hint}:${d.presence}`).join("|"),
    [onlineOwnedDevices]
  )

  const refresh = useCallback(() => {
    setRefreshTick((n) => n + 1)
  }, [])

  useEffect(() => {
    const currentDevices = onlineOwnedDevicesRef.current
    if (!enabled || !tunnelManager || currentDevices.length === 0) {
      setSnapshotsByDeviceId({})
      setLoading(false)
      hasLoadedOnceRef.current = false
      return
    }
    let cancelled = false
    if (!hasLoadedOnceRef.current) {
      setLoading(true)
    }

    void Promise.all(
      currentDevices.map(async (device): Promise<[string, DeviceAgentConfigSnapshot]> => {
        try {
          const res = await tunnelManager.listAgentConfigs(device)
          return [
            device.id,
            {
              device,
              supported: true,
              configs: res.configs,
              error: null,
            },
          ]
        } catch (err) {
          if (isAgentConfigUnsupportedError(err)) {
            return [
              device.id,
              {
                device,
                supported: false,
                configs: [],
                error: null,
              },
            ]
          }
          return [
            device.id,
            {
              device,
              supported: false,
              configs: [],
              error: err instanceof Error ? err.message : String(err),
            },
          ]
        }
      })
    ).then((entries) => {
      if (cancelled) return
      hasLoadedOnceRef.current = true
      setSnapshotsByDeviceId(Object.fromEntries(entries))
      setLoading(false)
    })

    return () => {
      cancelled = true
    }
  }, [enabled, onlineKey, refreshTick, tunnelManager])

  const snapshots = useMemo(
    () =>
      onlineOwnedDevices
        .map((d) => snapshotsByDeviceId[d.id])
        .filter((s): s is DeviceAgentConfigSnapshot => s !== undefined),
    [onlineOwnedDevices, snapshotsByDeviceId]
  )

  const hasAnyNativeConfigDevice = useMemo(
    () => snapshots.some((s) => s.supported),
    [snapshots]
  )

  const allOnlineAreLegacy = useMemo(
    () => snapshots.length > 0 && snapshots.every((s) => !s.supported),
    [snapshots]
  )

  /** Map from profileId -> set of deviceIds where at least one agent uses that profile. */
  const appliedDevicesCountByProfileId = useMemo(() => {
    const map: Record<string, { devices: Set<string>; agentsCount: number }> = {}
    for (const snap of snapshots) {
      if (!snap.supported) continue
      for (const cfg of snap.configs) {
        if (cfg.mode !== "aa_profile" || !cfg.active_profile_id) continue
        const entry = map[cfg.active_profile_id] ?? { devices: new Set<string>(), agentsCount: 0 }
        entry.devices.add(snap.device.id)
        entry.agentsCount += 1
        map[cfg.active_profile_id] = entry
      }
    }
    const out: Record<string, { devicesCount: number; agentsCount: number }> = {}
    for (const [k, v] of Object.entries(map)) {
      out[k] = { devicesCount: v.devices.size, agentsCount: v.agentsCount }
    }
    return out
  }, [snapshots])

  const proxyWarningCount = useMemo(() => {
    let count = 0
    for (const snap of snapshots) {
      for (const cfg of snap.configs) {
        if (cfg.mode === "external_proxy") count += 1
      }
    }
    return count
  }, [snapshots])

  return {
    snapshots,
    snapshotsByDeviceId,
    loading,
    hasAnyNativeConfigDevice,
    allOnlineAreLegacy,
    appliedDevicesCountByProfileId,
    proxyWarningCount,
    refresh,
  }
}
