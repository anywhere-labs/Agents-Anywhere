"use client"

// Shared client-side subscription usage store & formatting helpers used by both Agent Settings (`AgentModels`) and
// the composer Model Picker (`ConfigPickers`). Mirrors `connector-v3`'s 60s cache TTL, deduplicates concurrent RPCs,
// and exposes explicit invalidation when the user switches CC Switch providers.

import { useCallback, useEffect, useSyncExternalStore } from "react"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, SubscriptionUsage } from "@/lib/types/v3"

export type UsageTunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export const USAGE_WINDOW_KEYS = {
  five_hour: "models.window.fiveHour",
  seven_day: "models.window.week",
  seven_day_opus: "models.window.weekOpus",
  seven_day_sonnet: "models.window.weekSonnet",
  seven_day_fable: "models.window.weekFable",
  "30_day": "models.window.month",
  "gemini-5h": "models.window.geminiFiveHour",
  "gemini-weekly": "models.window.geminiWeek",
  "3p-5h": "models.window.thirdPartyFiveHour",
  "3p-weekly": "models.window.thirdPartyWeek",
} as const

export type UsageWindowTranslationKey = (typeof USAGE_WINDOW_KEYS)[keyof typeof USAGE_WINDOW_KEYS]

export function usageWindowKey(name: string): UsageWindowTranslationKey | undefined {
  return name in USAGE_WINDOW_KEYS ? USAGE_WINDOW_KEYS[name as keyof typeof USAGE_WINDOW_KEYS] : undefined
}

export function formatUsageReset(
  iso: string,
  now: number,
  locale: string,
  format: (when: string) => string
): string | null {
  const ms = Date.parse(iso) - now
  if (!Number.isFinite(ms) || ms <= 0) return null
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
  const minutes = Math.round(ms / 60_000)
  const when =
    minutes >= 2 * 24 * 60
      ? rtf.format(Math.round(minutes / 1440), "day")
      : minutes >= 60
        ? rtf.format(Math.round(minutes / 60), "hour")
        : rtf.format(Math.max(1, minutes), "minute")
  return format(when)
}

export interface SubscriptionUsageEntry {
  usage: SubscriptionUsage | null
  loading: boolean
  error: string | null
  fetchedAt: number
}

const EMPTY_ENTRY: SubscriptionUsageEntry = {
  usage: null,
  loading: false,
  error: null,
  fetchedAt: 0,
}

const CACHE_TTL_MS = 60_000

class SubscriptionUsageCache {
  private entries = new WeakMap<DeviceTunnelManager, Map<string, SubscriptionUsageEntry>>()
  private inflight = new WeakMap<DeviceTunnelManager, Map<string, Promise<void>>>()
  private listeners = new Set<() => void>()
  private rev = 0

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  version = () => this.rev

  private key(deviceId: string, agentId: string) {
    return `${deviceId}\0${agentId}`
  }

  get(manager: DeviceTunnelManager | null, deviceId: string | null | undefined, agentId: string | null | undefined): SubscriptionUsageEntry {
    if (!manager || !deviceId || !agentId) return EMPTY_ENTRY
    return this.entries.get(manager)?.get(this.key(deviceId, agentId)) ?? EMPTY_ENTRY
  }

  private set(manager: DeviceTunnelManager, key: string, patch: Partial<SubscriptionUsageEntry>) {
    let map = this.entries.get(manager)
    if (!map) this.entries.set(manager, (map = new Map()))
    map.set(key, { ...(map.get(key) ?? EMPTY_ENTRY), ...patch })
    this.rev += 1
    for (const listener of this.listeners) listener()
  }

  invalidate(manager: DeviceTunnelManager | null, deviceId: string, agentId: string) {
    if (!manager) return
    const k = this.key(deviceId, agentId)
    const map = this.entries.get(manager)
    if (!map?.has(k)) return
    const cur = map.get(k)!
    map.set(k, { ...cur, fetchedAt: 0 })
    this.rev += 1
    for (const listener of this.listeners) listener()
  }

  load(manager: DeviceTunnelManager, device: UsageTunnelDevice, agentId: string, force = false): Promise<void> {
    const k = this.key(device.id, agentId)
    const cur = this.get(manager, device.id, agentId)
    if (!force && cur.usage && Date.now() - cur.fetchedAt < CACHE_TTL_MS) {
      return Promise.resolve()
    }
    let flights = this.inflight.get(manager)
    if (!flights) this.inflight.set(manager, (flights = new Map()))
    const running = flights.get(k)
    if (running && !force) return running

    let task!: Promise<void>
    task = (async () => {
      this.set(manager, k, { loading: true })
      try {
        const usage = await manager.subscriptionUsage(device, agentId, force)
        this.set(manager, k, { usage, loading: false, error: null, fetchedAt: Date.now() })
      } catch (err) {
        this.set(manager, k, {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        })
      } finally {
        if (flights!.get(k) === task) flights!.delete(k)
      }
    })()
    flights.set(k, task)
    return task
  }
}

export const subscriptionUsageCache = new SubscriptionUsageCache()

export function useSubscriptionUsage({
  tunnelManager,
  device,
  agentId,
  enabled = true,
  refreshNonce = 0,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: UsageTunnelDevice | null
  agentId: string | null | undefined
  enabled?: boolean
  /** Bump to force a fresh RPC read (e.g. after switching CC Switch provider). */
  refreshNonce?: number
}) {
  useSyncExternalStore(
    subscriptionUsageCache.subscribe,
    subscriptionUsageCache.version,
    subscriptionUsageCache.version
  )
  const entry = subscriptionUsageCache.get(tunnelManager, device?.id, agentId)
  const online = device?.presence === "online"

  useEffect(() => {
    if (!enabled || !tunnelManager || !device || !online || !agentId) return
    void subscriptionUsageCache.load(tunnelManager, device, agentId, refreshNonce > 0)
  }, [agentId, device, enabled, online, refreshNonce, tunnelManager])

  const refresh = useCallback(async () => {
    if (!tunnelManager || !device || !online || !agentId) return
    await subscriptionUsageCache.load(tunnelManager, device, agentId, true)
  }, [agentId, device, online, tunnelManager])

  return {
    usage: entry.usage,
    loading: entry.loading,
    error: entry.error,
    refresh,
  }
}

// ── Per-(device, agent) Model Picker usage disclosure persistence ────────────────────────────────────────────────

const PICKER_USAGE_EXPANDED_KEY = "aa-v3.picker-usage-expanded"
const expandedListeners = new Set<() => void>()
let expandedRev = 0

function notifyExpanded() {
  expandedRev += 1
  for (const listener of expandedListeners) listener()
}

function readExpandedMap(): Record<string, boolean> {
  if (typeof window === "undefined") return {}
  try {
    const raw = window.localStorage.getItem(PICKER_USAGE_EXPANDED_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function pickerUsageKey(deviceId: string, agentId: string): string {
  return `${deviceId}:${agentId}`
}

export function readPickerUsageExpanded(
  deviceId: string | null | undefined,
  agentId: string | null | undefined
): boolean {
  if (!deviceId || !agentId) return false
  return readExpandedMap()[pickerUsageKey(deviceId, agentId)] === true
}

export function writePickerUsageExpanded(deviceId: string, agentId: string, expanded: boolean): void {
  if (!deviceId || !agentId || typeof window === "undefined") return
  const map = readExpandedMap()
  const key = pickerUsageKey(deviceId, agentId)
  if (expanded) map[key] = true
  else delete map[key]
  try {
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(PICKER_USAGE_EXPANDED_KEY)
    } else {
      window.localStorage.setItem(PICKER_USAGE_EXPANDED_KEY, JSON.stringify(map))
    }
  } catch {
    // Storage unavailable: ignore write error.
  }
  notifyExpanded()
}

function subscribeExpanded(listener: () => void) {
  expandedListeners.add(listener)
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === PICKER_USAGE_EXPANDED_KEY) notifyExpanded()
  }
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage)
  return () => {
    expandedListeners.delete(listener)
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage)
  }
}

export function usePickerUsageExpanded(
  deviceId: string | null | undefined,
  agentId: string | null | undefined
): [boolean, (next: boolean) => void] {
  useSyncExternalStore(
    subscribeExpanded,
    () => expandedRev,
    () => 0
  )
  const expanded = readPickerUsageExpanded(deviceId, agentId)
  const setExpanded = useCallback(
    (next: boolean) => {
      if (!deviceId || !agentId) return
      writePickerUsageExpanded(deviceId, agentId, next)
    },
    [agentId, deviceId]
  )
  return [expanded, setExpanded]
}
