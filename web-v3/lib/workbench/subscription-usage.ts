"use client"

// Shared client-side subscription usage store & formatting helpers used by both Agent Settings (`AgentModels`) and
// the composer Model Picker (`ConfigPickers`). Mirrors `connector-v3`'s 10-minute fresh cache TTL, persists the
// last valid snapshot in `localStorage` for instant warm renders, deduplicates concurrent RPCs, never aborts an
// in-flight refresh when UI unmounts, and exposes explicit freshness helpers (`live` vs `cached`).

import { useCallback, useEffect, useSyncExternalStore } from "react"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, SubscriptionUsage } from "@/lib/types/v3"

export type UsageTunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export const USAGE_CACHE_TTL_MS = 10 * 60_000
const USAGE_NON_OK_TTL_MS = 60_000
/** Window (by client clock) during which a freshly fetched live response is displayed as "Latest / Live". */
export const USAGE_LIVE_WINDOW_MS = 60_000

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

/** Compact relative age for a subscription usage snapshot (e.g. "刚刚" / "3分钟前" / "3m ago"). */
export function formatUsageAge(
  queriedAt: number,
  now: number,
  locale: string,
  justNowLabel: string
): string {
  const elapsedMs = Math.max(0, now - queriedAt)
  if (!Number.isFinite(elapsedMs) || elapsedMs < 60_000) return justNowLabel
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "always", style: "narrow" })
  const minutes = Math.round(elapsedMs / 60_000)
  if (minutes < 60) return rtf.format(-minutes, "minute")
  const hours = Math.round(minutes / 60)
  if (hours < 48) return rtf.format(-hours, "hour")
  const days = Math.round(hours / 24)
  return rtf.format(-days, "day")
}

export interface SubscriptionUsageEntry {
  usage: SubscriptionUsage | null
  loading: boolean
  error: string | null
  /** Client clock timestamp when this entry was last confirmed with the device (0 if hydrated from storage or error). */
  fetchedAt: number
  /** Client clock timestamp when a live (non-cached) response arrived from upstream (0 if served from cache). */
  liveAt: number
}

export type UsageFreshness = "live" | "cached"

export function getUsageFreshness(
  entry: Pick<SubscriptionUsageEntry, "usage" | "liveAt">,
  now: number
): UsageFreshness | null {
  if (!entry.usage || entry.usage.status !== "ok") return null
  if (entry.usage.cached !== true && entry.liveAt > 0 && now - entry.liveAt < USAGE_LIVE_WINDOW_MS) {
    return "live"
  }
  return "cached"
}

const EMPTY_ENTRY: SubscriptionUsageEntry = {
  usage: null,
  loading: false,
  error: null,
  fetchedAt: 0,
  liveAt: 0,
}

// ── Client-side localStorage warm cache (non-secret quota snapshots only) ───────────────────────────────────────

const PERSISTED_USAGE_KEY = "aa-v3.subscription-usage-cache"
const MAX_PERSISTED_ENTRIES = 32

interface PersistedUsageRecord {
  usage: SubscriptionUsage
  savedAt: number
}

function isValidPersistedUsage(value: unknown): value is SubscriptionUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    rec.status === "ok" &&
    Array.isArray(rec.windows) &&
    typeof rec.queried_at === "number" &&
    Number.isFinite(rec.queried_at)
  )
}

function readPersistedUsageMap(): Record<string, PersistedUsageRecord> {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return {}
  try {
    const raw = window.localStorage.getItem(PERSISTED_USAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, PersistedUsageRecord> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue
      const item = v as Record<string, unknown>
      if (isValidPersistedUsage(item.usage) && typeof item.savedAt === "number" && Number.isFinite(item.savedAt)) {
        out[k] = {
          usage: { ...item.usage, cached: true },
          savedAt: item.savedAt,
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

function writePersistedUsageMap(map: Record<string, PersistedUsageRecord>): void {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return
  try {
    const entries = Object.entries(map)
    if (entries.length === 0) {
      window.localStorage.removeItem(PERSISTED_USAGE_KEY)
      return
    }
    if (entries.length > MAX_PERSISTED_ENTRIES) {
      entries.sort((a, b) => b[1].savedAt - a[1].savedAt)
      const trimmed: Record<string, PersistedUsageRecord> = {}
      for (const [k, v] of entries.slice(0, MAX_PERSISTED_ENTRIES)) trimmed[k] = v
      window.localStorage.setItem(PERSISTED_USAGE_KEY, JSON.stringify(trimmed))
      return
    }
    window.localStorage.setItem(PERSISTED_USAGE_KEY, JSON.stringify(map))
  } catch {
    // Storage unavailable: ignore write error.
  }
}

interface InflightUsageTask {
  promise: Promise<void>
  forced: boolean
  generation: number
}

function ttlForUsage(usage: SubscriptionUsage): number {
  return usage.status === "ok" ? USAGE_CACHE_TTL_MS : USAGE_NON_OK_TTL_MS
}

class SubscriptionUsageCache {
  private entries = new WeakMap<DeviceTunnelManager, Map<string, SubscriptionUsageEntry>>()
  private inflight = new WeakMap<DeviceTunnelManager, Map<string, InflightUsageTask>>()
  private generations = new WeakMap<DeviceTunnelManager, Map<string, number>>()
  private persistedEntries: Map<string, SubscriptionUsageEntry> | null = null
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

  private storageKey(deviceId: string, agentId: string) {
    return `${deviceId}:${agentId}`
  }

  private ensurePersistedLoaded(): Map<string, SubscriptionUsageEntry> {
    if (this.persistedEntries) return this.persistedEntries
    const loaded = new Map<string, SubscriptionUsageEntry>()
    const raw = readPersistedUsageMap()
    for (const [sk, rec] of Object.entries(raw)) {
      loaded.set(sk, {
        usage: { ...rec.usage, cached: true },
        loading: false,
        error: null,
        fetchedAt: 0,
        liveAt: 0,
      })
    }
    this.persistedEntries = loaded
    return loaded
  }

  private persistUsage(deviceId: string, agentId: string, usage: SubscriptionUsage): void {
    const sk = this.storageKey(deviceId, agentId)
    const map = readPersistedUsageMap()
    const cachedSnapshot: SubscriptionUsage = { ...usage, cached: true }
    if (usage.status === "ok") {
      map[sk] = { usage: cachedSnapshot, savedAt: Date.now() }
      this.ensurePersistedLoaded().set(sk, {
        usage: cachedSnapshot,
        loading: false,
        error: null,
        fetchedAt: 0,
        liveAt: 0,
      })
    } else {
      delete map[sk]
      this.ensurePersistedLoaded().delete(sk)
    }
    writePersistedUsageMap(map)
  }

  private removePersistedUsage(deviceId: string, agentId: string): void {
    const sk = this.storageKey(deviceId, agentId)
    const map = readPersistedUsageMap()
    if (sk in map) {
      delete map[sk]
      writePersistedUsageMap(map)
    }
    this.persistedEntries?.delete(sk)
  }

  /** Test-only helper to reset the hydrated `localStorage` mirror between isolated test cases. */
  resetPersistedForTests(): void {
    this.persistedEntries = null
  }

  private generationOf(manager: DeviceTunnelManager, key: string): number {
    return this.generations.get(manager)?.get(key) ?? 0
  }

  get(
    manager: DeviceTunnelManager | null,
    deviceId: string | null | undefined,
    agentId: string | null | undefined
  ): SubscriptionUsageEntry {
    if (!deviceId || !agentId) return EMPTY_ENTRY
    if (manager) {
      const mem = this.entries.get(manager)?.get(this.key(deviceId, agentId))
      if (mem) return mem
    }
    return this.ensurePersistedLoaded().get(this.storageKey(deviceId, agentId)) ?? EMPTY_ENTRY
  }

  private set(
    manager: DeviceTunnelManager,
    deviceId: string,
    agentId: string,
    patch: Partial<SubscriptionUsageEntry>
  ) {
    const k = this.key(deviceId, agentId)
    let map = this.entries.get(manager)
    if (!map) this.entries.set(manager, (map = new Map()))
    const base = map.get(k) ?? this.ensurePersistedLoaded().get(this.storageKey(deviceId, agentId)) ?? EMPTY_ENTRY
    map.set(k, { ...base, ...patch })
    this.rev += 1
    for (const listener of this.listeners) listener()
  }

  invalidate(manager: DeviceTunnelManager | null, deviceId: string, agentId: string) {
    this.removePersistedUsage(deviceId, agentId)
    if (!manager) {
      this.rev += 1
      for (const listener of this.listeners) listener()
      return
    }
    const k = this.key(deviceId, agentId)
    let gens = this.generations.get(manager)
    if (!gens) this.generations.set(manager, (gens = new Map()))
    gens.set(k, (gens.get(k) ?? 0) + 1)
    this.inflight.get(manager)?.delete(k)
    let map = this.entries.get(manager)
    if (!map) this.entries.set(manager, (map = new Map()))
    map.set(k, { ...EMPTY_ENTRY })
    this.rev += 1
    for (const listener of this.listeners) listener()
  }

  load(manager: DeviceTunnelManager, device: UsageTunnelDevice, agentId: string, force = false): Promise<void> {
    const k = this.key(device.id, agentId)
    const cur = this.get(manager, device.id, agentId)
    if (!force && cur.usage && cur.usage.status !== "error" && cur.fetchedAt > 0) {
      const ttl = ttlForUsage(cur.usage)
      if (Date.now() - cur.fetchedAt < ttl) {
        return Promise.resolve()
      }
    }
    let flights = this.inflight.get(manager)
    if (!flights) this.inflight.set(manager, (flights = new Map()))
    const gen = this.generationOf(manager, k)
    const running = flights.get(k)
    if (running && running.generation === gen && (!force || running.forced)) {
      return running.promise
    }

    // Detached from component lifecycle: closing the popover or dialog must never abort the fetch.
    const flight: InflightUsageTask = { promise: Promise.resolve(), forced: force, generation: gen }
    const isCurrent = () => this.generationOf(manager, k) === gen

    flight.promise = (async () => {
      this.set(manager, device.id, agentId, { loading: true })
      try {
        const usage = await manager.subscriptionUsage(device, agentId, force)
        if (!isCurrent()) return
        const receivedAt = Date.now()
        const isStaleDeviceCache =
          !force &&
          usage.cached === true &&
          usage.status !== "error" &&
          receivedAt - usage.queried_at >= ttlForUsage(usage)

        if (isStaleDeviceCache) {
          // Render the device's cached snapshot immediately while joining its background refresh.
          flight.forced = true
          if (usage.status === "ok") this.persistUsage(device.id, agentId, usage)
          this.set(manager, device.id, agentId, {
            usage,
            loading: true,
            error: null,
            fetchedAt: receivedAt,
            liveAt: 0,
          })
          try {
            const fresh = await manager.subscriptionUsage(device, agentId, true)
            if (!isCurrent()) return
            const freshReceivedAt = Date.now()
            if (fresh.status !== "error") {
              this.persistUsage(device.id, agentId, fresh)
              this.set(manager, device.id, agentId, {
                usage: fresh,
                loading: false,
                error: null,
                fetchedAt: freshReceivedAt,
                liveAt: fresh.cached === true ? 0 : freshReceivedAt,
              })
            } else {
              // Keep displaying the last valid cached snapshot when silent revalidation fails.
              this.set(manager, device.id, agentId, { loading: false, fetchedAt: 0, liveAt: 0 })
            }
          } catch {
            if (!isCurrent()) return
            this.set(manager, device.id, agentId, { loading: false, fetchedAt: 0, liveAt: 0 })
          }
          return
        }

        if (usage.status === "error") {
          const prev = this.get(manager, device.id, agentId).usage
          if (prev && prev.status !== "error") {
            this.set(manager, device.id, agentId, {
              usage: prev,
              loading: false,
              error: usage.error ?? "Failed to refresh subscription usage",
              fetchedAt: 0,
            })
          } else {
            this.set(manager, device.id, agentId, { usage, loading: false, error: null, fetchedAt: 0, liveAt: 0 })
          }
          return
        }

        this.persistUsage(device.id, agentId, usage)
        this.set(manager, device.id, agentId, {
          usage,
          loading: false,
          error: null,
          fetchedAt: receivedAt,
          liveAt: usage.cached === true ? 0 : receivedAt,
        })
      } catch (err) {
        if (!isCurrent()) return
        this.set(manager, device.id, agentId, {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          fetchedAt: 0,
        })
      } finally {
        if (flights!.get(k) === flight) flights!.delete(k)
      }
    })()
    flights.set(k, flight)
    return flight.promise
  }
}

export const subscriptionUsageCache = new SubscriptionUsageCache()

// ── Shared pure-render clock for relative timestamps and live -> cached aging ──────────────────────────────────

const USAGE_CLOCK_INTERVAL_MS = 15_000
const clockListeners = new Set<() => void>()
let clockNow = typeof window === "undefined" ? 0 : Date.now()
let clockTimer: ReturnType<typeof setInterval> | null = null

function tickClock() {
  clockNow = Date.now()
  for (const listener of clockListeners) listener()
}

function subscribeUsageClock(listener: () => void) {
  if (typeof window !== "undefined") {
    const now = Date.now()
    if (now - clockNow > 5_000) clockNow = now
    clockListeners.add(listener)
    if (!clockTimer) {
      clockTimer = setInterval(tickClock, USAGE_CLOCK_INTERVAL_MS)
    }
  }
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0 && clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }
}

function subscribeIdleClock() {
  return () => {}
}

function getClientUsageClock() {
  return clockNow
}

function getServerUsageClock() {
  return 0
}

/**
 * Pure-render current timestamp for usage age badges and `live -> cached` aging.
 * Avoids calling `Date.now()` during React render while ticking every 15s only while mounted and active.
 */
export function useUsageClock(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribeUsageClock : subscribeIdleClock,
    getClientUsageClock,
    getServerUsageClock
  )
}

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
    fetchedAt: entry.fetchedAt,
    liveAt: entry.liveAt,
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
