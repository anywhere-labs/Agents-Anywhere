"use client"

// What the UI needs to know about a device beyond its control-plane record, read once over its tunnel and shared by
// every page: Device/status (agents = runtimes, cwd, platform) and Device/get_settings (the RPC file cap). Also the
// account's drive quota (GET /drive/quota) for the attachment limits. Cached per tunnel manager, refreshable.

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"

import { ControlApiError } from "@/lib/api/control-http"
import { createHostDriveTransfersClient } from "@/lib/api/host-http-client"
import { SessionExpiredError } from "@/lib/auth/session"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import type { DeviceInfo } from "@/lib/generated/device"
import {
  useHostBound,
  useHostMirror,
  useHostTunnelManager,
  useOptionalHostHttp,
} from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type {
  AgentEntry,
  ClientDeviceTrustRecord,
  DeviceMode,
  DeviceRecord,
  DeviceRemoteUpdateState,
  DeviceSettings,
  DeviceStatus,
  DriveQuotaView,
} from "@/lib/types/v3"
import { isInstalled } from "@/lib/workbench/agents"
import { agentIconStore } from "@/lib/workbench/agent-icon-store"
import type { TemporarySessionContext } from "@/lib/workbench/tree"

export type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & {
  name?: string
  e2e_public_key_hint?: string | null
  is_lan?: boolean
  lan_via_cloud?: boolean
  lan_relay_host_id?: string | null
}

export interface DeviceInfoState {
  status: DeviceStatus | null
  settings: DeviceSettings | null
  remoteUpdate: DeviceRemoteUpdateState | null
  loading: boolean
  error: { code: string; message: string } | null
}

const EMPTY: DeviceInfoState = { status: null, settings: null, remoteUpdate: null, loading: false, error: null }

/** How long a failed status read is trusted before the next page that asks reads it again. */
const RETRY_AFTER_MS = 5_000

class DeviceInfoCache {
  private entries = new WeakMap<DeviceTunnelManager, Map<string, DeviceInfoState>>()
  private inflight = new WeakMap<DeviceTunnelManager, Map<string, Promise<void>>>()
  private failedAt = new WeakMap<DeviceTunnelManager, Map<string, number>>()
  private pairedClientsRev = new WeakMap<DeviceTunnelManager, Map<string, number>>()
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
      const hadStatus = Boolean(current.status)
      if (!hadStatus || current.error) {
        this.set(manager, device.id, { loading: true, error: null })
      }
      try {
        const [status, settings] = await Promise.all([
          manager.getDeviceStatus(device),
          manager.getDeviceSettings(device).catch(() => null),
        ])
        const latest = this.get(manager, device.id)
        const unchanged =
          !latest.loading &&
          latest.error === null &&
          latest.status !== null &&
          JSON.stringify(latest.status) === JSON.stringify(status) &&
          JSON.stringify(latest.settings) === JSON.stringify(settings)
        if (!unchanged) {
          this.set(manager, device.id, { status, settings, loading: false, error: null })
        }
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
    const current = this.get(manager, deviceId)
    const nextStatus =
      current.status
        ? {
            ...current.status,
            ...(settings.device_name ? { device_name: settings.device_name } : {}),
            ...(settings.default_cwd !== undefined ? { cwd: settings.default_cwd ?? "~" } : {}),
            mode: settings.mode,
            allow_mcp: settings.allow_mcp,
            ...(settings.allow_local_mcp !== undefined ? { allow_local_mcp: settings.allow_local_mcp } : {}),
            ...(settings.allow_cloud_mcp !== undefined ? { allow_cloud_mcp: settings.allow_cloud_mcp } : {}),
          }
        : current.status
    if (
      JSON.stringify(current.settings) === JSON.stringify(settings) &&
      JSON.stringify(current.status) === JSON.stringify(nextStatus)
    ) {
      return
    }
    this.set(manager, deviceId, { settings, status: nextStatus })
  }

  patchRemoteUpdate(
    manager: DeviceTunnelManager,
    deviceId: string,
    remoteUpdate: DeviceRemoteUpdateState | null
  ) {
    const current = this.get(manager, deviceId)
    if (JSON.stringify(current.remoteUpdate) === JSON.stringify(remoteUpdate)) return
    this.set(manager, deviceId, { remoteUpdate })
  }

  /** Apply a live `Device/watch` `DeviceInfo` payload without wiping `status.runtimes` or `agent_scratch_dirs`. */
  patchFromDeviceInfo(
    manager: DeviceTunnelManager,
    deviceId: string,
    info: DeviceInfo,
    fallbackMode?: DeviceMode | null
  ) {
    const current = this.get(manager, deviceId)
    const effectiveMode: DeviceMode = info.mode ?? fallbackMode ?? current.settings?.mode ?? current.status?.mode ?? "normal"
    const allowLocalMcp = typeof info.allow_local_mcp === "boolean" ? info.allow_local_mcp : info.allow_mcp
    const allowCloudMcp =
      effectiveMode === "encrypted"
        ? false
        : typeof info.allow_cloud_mcp === "boolean"
          ? info.allow_cloud_mcp
          : info.allow_mcp
    const nextSettings: DeviceSettings = {
      mode: effectiveMode,
      allow_mcp: info.allow_mcp,
      allow_local_mcp: allowLocalMcp,
      allow_cloud_mcp: allowCloudMcp,
      require_pairing_confirm: current.settings?.require_pairing_confirm ?? true,
      max_rpc_file_bytes: info.max_rpc_file_bytes ?? current.settings?.max_rpc_file_bytes ?? 10 * 1024 * 1024,
      device_name: info.device_name,
      device_color: info.device_color ?? info.settings.device_color ?? null,
      idle_sleep_seconds: info.settings.idle_sleep_seconds,
      sort_mode: info.settings.sort_mode,
      default_cwd: info.settings.default_cwd,
      terminal_proxy:
        info.settings.terminal_proxy ??
        current.settings?.terminal_proxy ?? { mode: "system", url: null, no_proxy: null },
    }
    const nextStatus: DeviceStatus | null = current.status
      ? {
          ...current.status,
          device_id: info.device_id,
          device_name: info.device_name,
          platform: info.platform,
          hostname: info.hostname,
          cwd: info.settings.default_cwd ?? "~",
          arch: info.arch,
          node_version: info.node_version ?? info.os_release,
          connector_version: info.connector_version,
          uptime_seconds: info.uptime_seconds ?? current.status.uptime_seconds,
          mode: effectiveMode,
          allow_mcp: info.allow_mcp,
          allow_local_mcp: allowLocalMcp,
          allow_cloud_mcp: allowCloudMcp,
          scratch_root: info.scratch_root,
        }
      : null
    const settingsSame =
      current.settings !== null &&
      current.settings.mode === nextSettings.mode &&
      current.settings.allow_mcp === nextSettings.allow_mcp &&
      current.settings.allow_local_mcp === nextSettings.allow_local_mcp &&
      current.settings.allow_cloud_mcp === nextSettings.allow_cloud_mcp &&
      current.settings.max_rpc_file_bytes === nextSettings.max_rpc_file_bytes &&
      current.settings.device_name === nextSettings.device_name &&
      (current.settings.device_color ?? null) === (nextSettings.device_color ?? null) &&
      (current.settings.idle_sleep_seconds ?? null) === (nextSettings.idle_sleep_seconds ?? null) &&
      current.settings.sort_mode === nextSettings.sort_mode &&
      (current.settings.default_cwd ?? null) === (nextSettings.default_cwd ?? null)
    const statusSame =
      current.status === null ||
      (current.status.device_name === nextStatus?.device_name &&
        current.status.cwd === nextStatus?.cwd &&
        current.status.mode === nextStatus?.mode &&
        current.status.allow_mcp === nextStatus?.allow_mcp &&
        current.status.allow_local_mcp === nextStatus?.allow_local_mcp &&
        current.status.allow_cloud_mcp === nextStatus?.allow_cloud_mcp &&
        current.status.connector_version === nextStatus?.connector_version &&
        current.status.scratch_root === nextStatus?.scratch_root)
    if (settingsSame && statusSame) return
    this.set(manager, deviceId, {
      settings: nextSettings,
      ...(nextStatus ? { status: nextStatus } : {}),
    })
  }

  /** Keep cached status/settings name & color aligned with control-plane `watch_devices` updates. */
  patchAppearance(
    manager: DeviceTunnelManager,
    deviceId: string,
    patch: { name?: string; color?: string | null }
  ) {
    const current = this.get(manager, deviceId)
    if (!current.status && !current.settings) return
    const nextName = patch.name?.trim() || undefined
    let changed = false
    let nextStatus = current.status
    let nextSettings = current.settings
    if (nextStatus && nextName && nextStatus.device_name !== nextName) {
      nextStatus = { ...nextStatus, device_name: nextName }
      changed = true
    }
    if (nextSettings) {
      const nameDiff = Boolean(nextName && nextSettings.device_name !== nextName)
      const colorDiff =
        patch.color !== undefined && (nextSettings.device_color ?? null) !== (patch.color ?? null)
      if (nameDiff || colorDiff) {
        nextSettings = {
          ...nextSettings,
          ...(nameDiff ? { device_name: nextName } : {}),
          ...(colorDiff ? { device_color: patch.color ?? null } : {}),
        }
        changed = true
      }
    }
    if (!changed) return
    this.set(manager, deviceId, { status: nextStatus, settings: nextSettings })
  }

  bumpPairedClients(manager: DeviceTunnelManager, deviceId: string) {
    let map = this.pairedClientsRev.get(manager)
    if (!map) this.pairedClientsRev.set(manager, (map = new Map()))
    map.set(deviceId, (map.get(deviceId) ?? 0) + 1)
    this.rev += 1
    for (const l of this.listeners) l()
  }

  getPairedClientsRevision(
    manager: DeviceTunnelManager | null,
    deviceId: string | null | undefined
  ): number {
    if (!manager || !deviceId) return 0
    return this.pairedClientsRev.get(manager)?.get(deviceId) ?? 0
  }

  /** Sync raw `aa.v3.Agents` watch payloads directly into cached `status.runtimes` and `agent_scratch_dirs`. */
  syncAgentInfos(
    manager: DeviceTunnelManager,
    deviceId: string,
    infos: readonly AgentsListResponseAgentInfo[],
    deviceRef?: TunnelDevice | null
  ) {
    const current = this.get(manager, deviceId)
    const tunnelRef: TunnelDevice = deviceRef ?? {
      id: deviceId,
      mode_hint: current.status?.mode ?? current.settings?.mode ?? "normal",
      presence: "online",
    }
    agentIconStore.registerAgents(
      deviceId,
      infos.map((a) => ({
        id: a.agent_id,
        name: a.name,
        ...(a.icon_hash ? { iconHash: a.icon_hash } : {}),
      })),
      async (ids) => (await manager.getAgentIcons(tunnelRef, ids)).icons
    )
    if (!current.status) return
    const nextRuntimes = infos
      .filter((a) => a.installed && a.enabled)
      .map((a) => ({ id: a.agent_id, name: a.name, ...(a.usage_supported ? { usage: true } : {}) }))
    const prevKey = current.status.runtimes.map((r) => `${r.id}:${r.name}:${r.usage ? 1 : 0}`).join("|")
    const nextKey = nextRuntimes.map((r) => `${r.id}:${r.name}:${r.usage ? 1 : 0}`).join("|")
    const nextScratch: Record<string, string[]> = { ...(current.status.agent_scratch_dirs ?? {}) }
    let scratchChanged = false
    for (const a of infos) {
      if (a.scratch_dirs === undefined) continue
      const prevDirs = nextScratch[a.agent_id]
      if (!prevDirs || prevDirs.join("\0") !== a.scratch_dirs.join("\0")) {
        nextScratch[a.agent_id] = [...a.scratch_dirs]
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
  syncAgentEntries(
    manager: DeviceTunnelManager,
    deviceId: string,
    entries: readonly AgentEntry[],
    deviceRef?: TunnelDevice | null
  ) {
    const current = this.get(manager, deviceId)
    const tunnelRef: TunnelDevice = deviceRef ?? {
      id: deviceId,
      mode_hint: current.status?.mode ?? current.settings?.mode ?? "normal",
      presence: "online",
    }
    agentIconStore.registerAgents(
      deviceId,
      entries.map((e) => ({
        id: e.id,
        name: e.name,
        ...(e.icon_hash ? { iconHash: e.icon_hash } : {}),
      })),
      async (ids) => (await manager.getAgentIcons(tunnelRef, ids)).icons
    )
    if (!current.status) return
    const nextRuntimes = entries
      .filter((e) => isInstalled(e) && e.enabled)
      .map((e) => ({ id: e.id, name: e.name, ...(e.usage ? { usage: true } : {}) }))
    const prevKey = current.status.runtimes.map((r) => `${r.id}:${r.name}:${r.usage ? 1 : 0}`).join("|")
    const nextKey = nextRuntimes.map((r) => `${r.id}:${r.name}:${r.usage ? 1 : 0}`).join("|")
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
    const prevDirs = current.status.agent_scratch_dirs?.[agentId]
    if (prevDirs && prevDirs.join("\0") === dirs.join("\0")) return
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
  const devices = useHostMirror((s) => s.devices)
  const pairedDeviceIds = useHostMirror((s) => s.pairedDeviceIds)
  const tunnelManager = useHostTunnelManager()
  const optionalWorkbench = useOptionalWorkbench()
  const device = useMemo(
    () => (deviceId ? (devices.find((d) => d.id === deviceId) ?? null) : null),
    [devices, deviceId]
  )
  // The record is replaced on every presence heartbeat (~20 s); tunnel calls must not restart on that.
  // Normalize optional fields to stable primitives so `undefined` vs `null` / `false` never tears down `watchSession`.
  const deviceKey = device?.id ?? null
  const deviceName = device?.name || undefined
  const deviceModeHint = device?.mode_hint ?? null
  const devicePresence = device?.presence ?? null
  const deviceE2eKeyHint = device?.e2e_public_key_hint ?? null
  const deviceIsLan = Boolean(device?.is_lan)
  const deviceLanViaCloud = Boolean(device?.lan_via_cloud)
  const deviceLanRelayHostId = device?.lan_relay_host_id ?? null
  const tunnelDevice = useMemo<TunnelDevice | null>(
    () =>
      deviceKey && deviceModeHint && devicePresence
        ? {
            id: deviceKey,
            ...(deviceName ? { name: deviceName } : {}),
            mode_hint: deviceModeHint,
            presence: devicePresence,
            e2e_public_key_hint: deviceE2eKeyHint,
            ...(deviceIsLan ? { is_lan: true } : {}),
            ...(deviceLanViaCloud ? { lan_via_cloud: true } : {}),
            ...(deviceLanRelayHostId ? { lan_relay_host_id: deviceLanRelayHostId } : {}),
          }
        : null,
    [
      deviceKey,
      deviceName,
      deviceModeHint,
      devicePresence,
      deviceE2eKeyHint,
      deviceIsLan,
      deviceLanViaCloud,
      deviceLanRelayHostId,
    ]
  )
  const workbenchTrust = deviceId ? optionalWorkbench?.deviceTrusts[deviceId] : undefined
  const pairedInMirror = Boolean(deviceId && pairedDeviceIds.has(deviceId))
  const syntheticTrust = useMemo<ClientDeviceTrustRecord | undefined>(
    () =>
      !workbenchTrust && pairedInMirror && deviceId
        ? {
            device_id: deviceId,
            device_pub: "native-keychain",
            require_e2ee: true,
            trust_tier: "verified_app",
            paired_at: "1970-01-01T00:00:00Z",
          }
        : undefined,
    [deviceId, pairedInMirror, workbenchTrust]
  )
  const trust = workbenchTrust ?? syntheticTrust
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
  const devices = useHostMirror((s) => s.devices)
  const tunnelManager = useHostTunnelManager()
  const version = useSyncExternalStore(
    deviceInfoCache.subscribe,
    deviceInfoCache.version,
    deviceInfoCache.version
  )
  const rawTargetIds = deviceIds ?? devices.map((d) => d.id)
  const targetIdsKey = rawTargetIds.join("\0")
  const targetIds = useMemo(
    () => (targetIdsKey ? targetIdsKey.split("\0") : []),
    [targetIdsKey]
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
  const hostHttp = useOptionalHostHttp()
  const hostBound = useHostBound()
  const key = useHostMirror((s) => s.accountId) ?? ""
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
    if (!key || !hostHttp || !hostBound) return
    if (quotaState?.key === key && Date.now() - quotaState.at < 60_000) return
    if (quotaInflight?.key === key) return
    const abort = new AbortController()
    const seq = ++quotaSeq
    quotaInflight = { key, seq }
    const driveTransfers = createHostDriveTransfersClient(hostHttp)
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
          quota = await driveTransfers.fetchDriveQuota(abort.signal)
        } catch (err) {
          if (
            abort.signal.aborted ||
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
  }, [hostBound, hostHttp, key, version])
  return snap
}
