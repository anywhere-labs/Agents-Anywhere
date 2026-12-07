"use client"

// What the UI needs to know about a device beyond its control-plane record, read once over its tunnel and shared by
// every page: Device/status (agents = runtimes, cwd, platform) and Device/get_settings (the RPC file cap). Also the
// account's drive quota (GET /drive/quota) for the attachment limits. Cached per tunnel manager, refreshable.

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"

import { ControlApiError, fetchDriveQuota } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AgentEntry, DeviceRecord, DeviceSettings, DeviceStatus, DriveQuotaView } from "@/lib/types/v3"
import { isInstalled } from "@/lib/workbench/agents"
import type { TemporarySessionContext } from "@/lib/workbench/tree"

export type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & {
  e2e_public_key_hint?: string | null
}

export interface DeviceInfoState {
  status: DeviceStatus | null
  settings: DeviceSettings | null
  loading: boolean
  error: { code: string; message: string } | null
}

const EMPTY: DeviceInfoState = { status: null, settings: null, loading: false, error: null }

/** How long a failed status read is trusted before the next page that asks reads it again. */
const RETRY_AFTER_MS = 5_000

class DeviceInfoCache {
  private entries = new WeakMap<DeviceTunnelManager, Map<string, DeviceInfoState>>()
  private inflight = new WeakMap<DeviceTunnelManager, Map<string, Promise<void>>>()
  private failedAt = new WeakMap<DeviceTunnelManager, Map<string, number>>()
  private listeners = new Set<() => void>()
  private rev = 0

  subscribe = (l: () => void) => {
    this.listeners.add(l)
    return () => {
      this.listeners.delete(l)
    }
  }

  version = () => this.rev

  get(manager: DeviceTunnelManager | null, deviceId: string | null | undefined): DeviceInfoState {
    if (!manager || !deviceId) return EMPTY
    return this.entries.get(manager)?.get(deviceId) ?? EMPTY
  }

  private set(manager: DeviceTunnelManager, deviceId: string, patch: Partial<DeviceInfoState>) {
    let map = this.entries.get(manager)
    if (!map) this.entries.set(manager, (map = new Map()))
    map.set(deviceId, { ...(map.get(deviceId) ?? EMPTY), ...patch })
    this.rev += 1
    for (const l of this.listeners) l()
  }

  load(manager: DeviceTunnelManager, device: TunnelDevice, force = false): Promise<void> {
    const current = this.get(manager, device.id)
    if (!force && current.status) return Promise.resolve()
    // A failure is not kept for good: asked again (another page, the device back online) it is retried after a pause.
    const failed = this.failedAt.get(manager)?.get(device.id)
    if (!force && current.error && failed !== undefined && Date.now() - failed < RETRY_AFTER_MS) return Promise.resolve()
    let flights = this.inflight.get(manager)
    if (!flights) this.inflight.set(manager, (flights = new Map()))
    const running = flights.get(device.id)
    if (running) return running
    const task = (async () => {
      this.set(manager, device.id, { loading: true, error: null })
      try {
        const [status, settings] = await Promise.all([
          manager.getDeviceStatus(device),
          manager.getDeviceSettings(device).catch(() => null),
        ])
        this.set(manager, device.id, { status, settings, loading: false, error: null })
        this.failedAt.get(manager)?.delete(device.id)
      } catch (err) {
        let failures = this.failedAt.get(manager)
        if (!failures) this.failedAt.set(manager, (failures = new Map()))
        failures.set(device.id, Date.now())
        const code = err instanceof PairingError ? err.code : "device_error"
        this.set(manager, device.id, {
          loading: false,
          error: { code, message: err instanceof Error ? err.message : String(err) },
        })
      } finally {
        flights!.delete(device.id)
      }
    })()
    flights.set(device.id, task)
    return task
  }

  patchSettings(manager: DeviceTunnelManager, deviceId: string, settings: DeviceSettings) {
    this.set(manager, deviceId, { settings })
  }

  clear(manager: DeviceTunnelManager, deviceId: string) {
    const map = this.entries.get(manager)
    const hadEntry = Boolean(map?.delete(deviceId))
    const hadFail = Boolean(this.failedAt.get(manager)?.delete(deviceId))
    if (hadEntry || hadFail) {
      this.rev += 1
      for (const l of this.listeners) l()
    }
  }

  /** Keep cached `status.runtimes` and `status.agent_scratch_dirs` synchronized with authoritative `aa.v3.Agents` entries. */
  syncAgentEntries(manager: DeviceTunnelManager, deviceId: string, entries: readonly AgentEntry[]) {
    const current = this.get(manager, deviceId)
    if (!current.status) return
    const nextRuntimes = entries
      .filter((e) => isInstalled(e) && e.enabled)
      .map((e) => ({
        id: e.id,
        name: e.name,
        ...(e.usage ? { usage: true } : {}),
        ...(e.side_question ? { side_question: true } : {}),
      }))
    const keyOf = (r: DeviceStatus["runtimes"][number]) =>
      `${r.id}:${r.name}:${r.usage ? 1 : 0}:${r.side_question ? 1 : 0}`
    const prevKey = current.status.runtimes.map(keyOf).join("|")
    const nextKey = nextRuntimes.map(keyOf).join("|")
    const nextScratch: Record<string, string[]> = { ...(current.status.agent_scratch_dirs ?? {}) }
    let scratchChanged = false
    for (const e of entries) {
      if (e.scratch_dirs === undefined) continue
      const prevDirs = nextScratch[e.id]
      if (!prevDirs || prevDirs.join("\0") !== e.scratch_dirs.join("\0")) {
        nextScratch[e.id] = [...e.scratch_dirs]
        scratchChanged = true
      }
    }
    if (prevKey === nextKey && !scratchChanged) return
    this.set(manager, deviceId, {
      status: {
        ...current.status,
        runtimes: nextRuntimes,
        agent_scratch_dirs: nextScratch,
      },
    })
  }

  /** Patch one agent's effective scratch directories immediately so sidebar & device page re-classify without waiting. */
  patchAgentScratchDirs(manager: DeviceTunnelManager, deviceId: string, agentId: string, dirs: readonly string[]) {
    const current = this.get(manager, deviceId)
    if (!current.status) return
    const nextScratch = { ...(current.status.agent_scratch_dirs ?? {}), [agentId]: [...dirs] }
    this.set(manager, deviceId, {
      status: {
        ...current.status,
        agent_scratch_dirs: nextScratch,
      },
    })
  }
}

export const deviceInfoCache = new DeviceInfoCache()

/** A device's record, its tunnel handle (stable across presence heartbeats), lock state and status/settings. */
export function useDevice(deviceId: string | null | undefined, opts: { load?: boolean } = {}) {
  const { devices, deviceTrusts, tunnelManager } = useWorkbench()
  const device = useMemo(
    () => (deviceId ? (devices.find((d) => d.id === deviceId) ?? null) : null),
    [devices, deviceId]
  )
  // The record is replaced on every presence heartbeat (~20 s); tunnel calls must not restart on that.
  const tunnelDevice = useMemo<TunnelDevice | null>(
    () =>
      device
        ? {
            id: device.id,
            mode_hint: device.mode_hint,
            presence: device.presence,
            e2e_public_key_hint: device.e2e_public_key_hint ?? null,
          }
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [device?.id, device?.mode_hint, device?.presence, device?.e2e_public_key_hint]
  )
  const trust = deviceId ? deviceTrusts[deviceId] : undefined
  const encrypted = device?.mode_hint === "encrypted" || Boolean(trust)
  const info = useSyncExternalStore(
    deviceInfoCache.subscribe,
    () => deviceInfoCache.get(tunnelManager, deviceId),
    () => EMPTY
  )
  const shouldLoad = opts.load !== false
  // Pairing in this browser clears an "unpaired" failure at once; clearing a pin for normal mode retries immediately.
  const paired = Boolean(trust)
  useEffect(() => {
    if (!shouldLoad || !tunnelManager || !tunnelDevice || tunnelDevice.presence !== "online") return
    const prevCode = deviceInfoCache.get(tunnelManager, tunnelDevice.id).error?.code
    const force =
      (paired && (prevCode === "e2e_not_paired" || prevCode === "tunnel_revoked")) ||
      (!paired && tunnelDevice.mode_hint === "normal" && prevCode === "e2e_required_locally")
    void deviceInfoCache.load(tunnelManager, tunnelDevice, force)
  }, [paired, shouldLoad, tunnelDevice, tunnelManager])
  const reload = useCallback(() => {
    if (!tunnelManager || !tunnelDevice) return Promise.resolve()
    return deviceInfoCache.load(tunnelManager, tunnelDevice, true)
  }, [tunnelDevice, tunnelManager])
  return { device, tunnelDevice, trust, encrypted, info, reload, tunnelManager }
}

/**
 * Pure builder for `TemporarySessionContext` from `deviceInfoCache` plus optional live agent overrides.
 * Never populates an empty `{}` map under `deviceAgentScratchDirs` so offline/partial status reads
 * still fall back to `DEFAULT_AGENT_SCRATCH_DIRS`.
 */
export function buildTemporarySessionContext(
  deviceIds: readonly string[],
  tunnelManager: DeviceTunnelManager | null,
  extraAgentEntriesByDevice?: Record<string, readonly AgentEntry[] | null | undefined>
): TemporarySessionContext {
  const deviceScratchRoots: Record<string, string | undefined> = {}
  const deviceAgentScratchDirs: Record<string, Record<string, readonly string[] | undefined> | undefined> = {}
  for (const deviceId of deviceIds) {
    const status = tunnelManager ? deviceInfoCache.get(tunnelManager, deviceId).status : null
    if (status?.scratch_root) {
      deviceScratchRoots[deviceId] = status.scratch_root
    }
    const merged: Record<string, readonly string[] | undefined> = {
      ...(status?.agent_scratch_dirs ?? {}),
    }
    for (const entry of extraAgentEntriesByDevice?.[deviceId] ?? []) {
      if (entry.scratch_dirs !== undefined) {
        merged[entry.id] = entry.scratch_dirs
      }
    }
    if (Object.keys(merged).length > 0) {
      deviceAgentScratchDirs[deviceId] = merged
    }
  }
  return { deviceScratchRoots, deviceAgentScratchDirs }
}

/** Single reactive source for `TemporarySessionContext` across sidebar, ⌘K, /new, device page, and header. */
export function useTemporarySessionContext(
  deviceIds?: readonly string[],
  extraAgentEntriesByDevice?: Record<string, readonly AgentEntry[] | null | undefined>
): TemporarySessionContext {
  const { devices, tunnelManager } = useWorkbench()
  const version = useSyncExternalStore(
    deviceInfoCache.subscribe,
    deviceInfoCache.version,
    deviceInfoCache.version
  )
  const targetIds = useMemo(
    () => (deviceIds ? [...deviceIds] : devices.map((d) => d.id)),
    [deviceIds, devices]
  )
  return useMemo(() => {
    void version
    return buildTemporarySessionContext(targetIds, tunnelManager, extraAgentEntriesByDevice)
  }, [extraAgentEntriesByDevice, targetIds, tunnelManager, version])
}

// ── Drive quota (account-wide) ──

let quotaState: { key: string; quota: DriveQuotaView | null; at: number } | null = null
const quotaListeners = new Set<() => void>()
let quotaInflight: { key: string; seq: number } | null = null
let quotaSeq = 0
let quotaVersion = 0

/** Mark the cached Drive quota stale (or clear it) so active subscribers immediately refetch live limits. */
export function invalidateDriveQuota(opts?: { clear?: boolean }): void {
  quotaVersion += 1
  if (opts?.clear) {
    quotaState = null
  } else if (quotaState) {
    quotaState = { ...quotaState, at: 0 }
  }
  quotaInflight = null
  for (const l of quotaListeners) l()
}

/** The account's live drive quota; refetches immediately on login, account switch, or invalidation. */
export function useDriveQuota(): DriveQuotaView | null {
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const key = activeAccount?.accountId ?? ""
  const serverUrl = activeAccount?.serverUrl ?? ""
  const version = useSyncExternalStore(
    (l) => {
      quotaListeners.add(l)
      return () => {
        quotaListeners.delete(l)
      }
    },
    () => quotaVersion,
    () => 0
  )
  const snap = useSyncExternalStore(
    (l) => {
      quotaListeners.add(l)
      return () => {
        quotaListeners.delete(l)
      }
    },
    () => (quotaState?.key === key ? quotaState.quota : null),
    () => null
  )
  useEffect(() => {
    if (!key || !serverUrl) return
    if (quotaState?.key === key && Date.now() - quotaState.at < 60_000) return
    if (quotaInflight?.key === key) return
    const abort = new AbortController()
    const seq = ++quotaSeq
    quotaInflight = { key, seq }
    const waitAbortable = (ms: number) =>
      new Promise<boolean>((resolve) => {
        if (abort.signal.aborted) {
          resolve(false)
          return
        }
        const timer = setTimeout(() => {
          abort.signal.removeEventListener("abort", onAbort)
          resolve(true)
        }, ms)
        const onAbort = () => {
          clearTimeout(timer)
          resolve(false)
        }
        abort.signal.addEventListener("abort", onAbort, { once: true })
      })
    void (async () => {
      // Run after this commit: the provider learns the active account in its own effect, which runs after ours.
      if (!(await waitAbortable(0))) return
      let quota: DriveQuotaView | null = null
      for (let attempt = 0; attempt < 3 && !quota; attempt++) {
        if (abort.signal.aborted || seq !== quotaSeq) return
        try {
          const token = await getFreshAccessToken()
          if (abort.signal.aborted || seq !== quotaSeq) return
          quota = await fetchDriveQuota(serverUrl, token)
        } catch (err) {
          if (
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403))
          ) {
            break
          }
          if (attempt < 2 && !(await waitAbortable(2000 * (attempt + 1)))) return
        }
      }
      if (abort.signal.aborted || seq !== quotaSeq) return
      quotaState = { key, quota, at: Date.now() }
      if (quotaInflight?.seq === seq) quotaInflight = null
      for (const l of quotaListeners) l()
    })()
    return () => {
      abort.abort()
      if (quotaInflight?.seq === seq) quotaInflight = null
    }
  }, [getFreshAccessToken, key, serverUrl, version])
  return snap
}
