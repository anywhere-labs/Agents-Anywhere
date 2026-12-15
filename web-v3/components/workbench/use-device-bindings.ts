"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  evaluateBindingDrift,
  type BindingDriftResult,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import type {
  DeviceProviderBindings,
  DeviceRecord,
  ProviderBindingAgentState,
  ProviderBindingInfo,
} from "@/lib/types/v3"

export interface DeviceBindingEntryView {
  deviceId: string
  deviceName: string
  agentId: string
  binding: ProviderBindingInfo
  agentState: ProviderBindingAgentState | null
  drift: BindingDriftResult | null
}

export interface ProfileBindingOverview {
  boundDevicesCount: number
  boundAgentsCount: number
  outdatedCount: number
  activeOnlineCount: number
  entries: DeviceBindingEntryView[]
}

export interface DeviceBindingsSnapshot {
  deviceId: string
  status: "loaded" | "error"
  data?: DeviceProviderBindings
  error?: string
}

/**
 * Fetches lightweight `list_provider_bindings` snapshots in parallel across online devices
 * and evaluates per-(profile, format) drift without ever transferring raw API keys.
 */
export function useDevicesProviderBindings(params: {
  devices: readonly DeviceRecord[]
  tunnelManager: DeviceTunnelManager | null
  profiles: readonly ModelProviderProfile[]
  enabled?: boolean
}) {
  const { devices, tunnelManager, profiles, enabled = true } = params
  const [nonce, setNonce] = useState(0)
  const [loading, setLoading] = useState(false)
  const [snapshots, setSnapshots] = useState<Record<string, DeviceBindingsSnapshot>>({})
  const [overviewByProfileId, setOverviewByProfileId] = useState<
    Record<string, ProfileBindingOverview>
  >({})

  const onlineDevices = useMemo(
    () => devices.filter((d) => d.presence === "online"),
    [devices]
  )
  const onlineDevicesRef = useRef(onlineDevices)
  onlineDevicesRef.current = onlineDevices
  const hasOnlineDevices = onlineDevices.length > 0
  const hasLoadedOnceRef = useRef(false)
  const lastFetchedNonceRef = useRef(-1)

  const refresh = useCallback(() => {
    setNonce((n) => n + 1)
  }, [])

  // Fetch once on entry (and thereafter only on explicit `refresh()`), never on presence heartbeats.
  useEffect(() => {
    let cancelled = false
    const currentOnline = onlineDevicesRef.current
    if (!enabled || !tunnelManager) {
      hasLoadedOnceRef.current = false
      lastFetchedNonceRef.current = -1
      queueMicrotask(() => {
        if (cancelled) return
        setSnapshots({})
        setLoading(false)
      })
      return () => {
        cancelled = true
      }
    }
    if (currentOnline.length === 0) {
      if (!hasLoadedOnceRef.current) {
        queueMicrotask(() => {
          if (cancelled) return
          setSnapshots({})
          setLoading(false)
        })
      }
      return () => {
        cancelled = true
      }
    }
    if (hasLoadedOnceRef.current && lastFetchedNonceRef.current === nonce) {
      return
    }
    queueMicrotask(() => {
      if (!cancelled && !hasLoadedOnceRef.current) setLoading(true)
    })
    void Promise.all(
      currentOnline.map(async (device): Promise<[string, DeviceBindingsSnapshot]> => {
        try {
          const data = await tunnelManager.listProviderBindings(device)
          return [device.id, { deviceId: device.id, status: "loaded", data }]
        } catch (err) {
          return [
            device.id,
            {
              deviceId: device.id,
              status: "error",
              error: err instanceof Error ? err.message : String(err),
            },
          ]
        }
      })
    ).then((pairs) => {
      if (cancelled) return
      hasLoadedOnceRef.current = true
      lastFetchedNonceRef.current = nonce
      setSnapshots(Object.fromEntries(pairs))
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [enabled, hasOnlineDevices, nonce, tunnelManager])

  useEffect(() => {
    let cancelled = false
    if (!enabled || profiles.length === 0) {
      queueMicrotask(() => {
        if (!cancelled) setOverviewByProfileId({})
      })
      return () => {
        cancelled = true
      }
    }
    const deviceById = new Map(devices.map((d) => [d.id, d]))
    const profileById = new Map(profiles.map((p) => [p.id, p]))

    void (async () => {
      const grouped = new Map<string, DeviceBindingEntryView[]>()
      const tasks: Promise<void>[] = []

      for (const snap of Object.values(snapshots)) {
        if (snap.status !== "loaded" || !snap.data) continue
        const device = deviceById.get(snap.deviceId)
        if (!device) continue
        const agentById = new Map(snap.data.agents.map((a) => [a.agent_id, a]))

        for (const binding of snap.data.bindings) {
          const profile = profileById.get(binding.source_provider_id)
          if (!profile) continue
          const agentState = agentById.get(binding.agent_id) ?? null
          tasks.push(
            (async () => {
              const drift = agentState
                ? await evaluateBindingDrift(profile, binding, agentState.capabilities)
                : null
              const list = grouped.get(profile.id) ?? []
              list.push({
                deviceId: device.id,
                deviceName: device.name,
                agentId: binding.agent_id,
                binding,
                agentState,
                drift,
              })
              grouped.set(profile.id, list)
            })()
          )
        }
      }

      await Promise.all(tasks)
      if (cancelled) return

      const next: Record<string, ProfileBindingOverview> = {}
      for (const profile of profiles) {
        const entries = (grouped.get(profile.id) ?? []).sort((a, b) => {
          const aOut = a.drift?.outdated ? 0 : 1
          const bOut = b.drift?.outdated ? 0 : 1
          if (aOut !== bOut) return aOut - bOut
          return a.deviceName.localeCompare(b.deviceName) || a.agentId.localeCompare(b.agentId)
        })
        const deviceSet = new Set(entries.map((e) => e.deviceId))
        next[profile.id] = {
          boundDevicesCount: deviceSet.size,
          boundAgentsCount: entries.length,
          outdatedCount: entries.filter((e) => e.drift?.outdated).length,
          activeOnlineCount: entries.filter((e) => e.binding.is_current).length,
          entries,
        }
      }
      setOverviewByProfileId(next)
    })()

    return () => {
      cancelled = true
    }
  }, [devices, enabled, profiles, snapshots])

  return {
    loading,
    snapshots,
    overviewByProfileId,
    refresh,
  }
}
