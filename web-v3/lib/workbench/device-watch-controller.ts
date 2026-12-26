/**
 * Incremental per-device live watch controller for Web & Desktop workbenches.
 *
 * Replaces the former monolithic single-`AbortController` watch loop so each watched device owns
 * an independent `AbortController` and route/mode signature:
 * - Device added / online / encrypted unlocked → starts ONLY that device's 3 streams
 *   (`watch_sessions`, `Device/watch`, `Agents/watch`).
 * - Device offline / removed / trust revoked → aborts ONLY that device, flushes/disposes its
 *   session batcher, clears its live-watch flag, and disposes its per-device Cordis RPC scope.
 * - Device `mode_hint` or transport route changes → aborts, disposes old RPC scope, and restarts
 *   ONLY that device; all other online devices continue uninterrupted (0 restarts).
 * - Account switch or unmount (`disposeAll()`) → atomically aborts every active device watcher.
 */

import type { Context } from "cordis"

import { mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import type { SessionsWatchEvent } from "@/lib/aap/web-client"
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import type { AgentsEvent, AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import type { DeviceInfo, DeviceWatchEvent } from "@/lib/generated/device"
import { OFFLINE_ACCOUNT_ID } from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import { applyDeviceSessionsWatchEvents, type SessionMergeState } from "@/lib/mesh/session-merge"
import {
  jitteredBackoffMs,
  sleepAbortableWithWake,
} from "@/lib/platform/network-wake"
import { vault } from "@/lib/storage/idb"
import {
  isSharedDevice,
  type ClientDeviceTrustRecord,
  type DeviceRecord,
  type ProjectRecordView,
  type SessionListPayload,
  type SessionSummary,
} from "@/lib/types/v3"
import {
  buildTemporarySessionContext,
  deviceInfoCache,
} from "@/lib/workbench/device-info"
import {
  applyDeviceProjectsWatchEvent,
  beginDeviceProjectsWatch,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
import { createSessionWatchBatcher } from "@/lib/workbench/session-watch-batcher"
import {
  explicitProjectCwdSet,
  isRemoteEncryptedDevice,
  resolveProjectCwd,
} from "@/lib/workbench/tree"

const PROJECT_CWD_REFRESH_COOLDOWN_MS = 60_000
const HEALTHY_WATCH_RESET_MS = 10_000

export function isTerminalWatchError(err: unknown): boolean {
  return (
    err instanceof SessionExpiredError ||
    (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
    isMethodNotFound(err) ||
    (err instanceof PairingError &&
      (err.code === "tunnel_revoked" ||
        err.code === "e2e_not_paired" ||
        err.code === "e2e_required_locally"))
  )
}

export interface DeviceWatchFilterState {
  readonly deviceTrusts: Readonly<Record<string, ClientDeviceTrustRecord>>
  readonly activatedEncryptedIds: ReadonlySet<string>
  readonly isLocalDevice: (deviceId: string) => boolean
}

export function isDeviceWatchEligible(
  device: DeviceRecord,
  state: DeviceWatchFilterState,
): boolean {
  if (device.presence === "offline") return false
  const hasTrust = Boolean(state.deviceTrusts[device.id])
  if (isRemoteEncryptedDevice(device, { isLocalDevice: state.isLocalDevice, hasTrust })) {
    return state.activatedEncryptedIds.has(device.id) && hasTrust
  }
  return true
}

/**
 * Computes the transport/security signature that requires tearing down and restarting a device's
 * watch streams when changed. Pure display/presence metadata (`name`, `color`, `last_seen_at`,
 * `summary`) is intentionally excluded so harmless updates never churn live streams.
 */
export function computeDeviceWatchSignature(device: DeviceRecord): string {
  const routeKind = device.is_local
    ? "local"
    : device.is_lan
      ? device.lan_via_cloud
        ? "lan-via-cloud"
        : "lan"
      : "cloud"
  return `${device.mode_hint}|${routeKind}|${device.lan_relay_host_id ?? ""}|${device.lan_cloud_device_id ?? ""}`
}

export interface DeviceWatchTunnelHost {
  isLocalDevice(deviceId: string): boolean
  watchDeviceSessions(device: DeviceRecord, signal?: AbortSignal): AsyncIterable<SessionsWatchEvent>
  watchDevice(device: DeviceRecord, signal?: AbortSignal): AsyncIterable<DeviceWatchEvent>
  watchAgents(device: DeviceRecord, signal?: AbortSignal): AsyncIterable<AgentsEvent>
}

export interface DeviceWatchRpcContext {
  get(key: "rpc:device"): { watch(options?: { signal?: AbortSignal }): AsyncIterable<DeviceWatchEvent> } | undefined
  get(key: "rpc:agents"): { watch(options?: { signal?: AbortSignal }): AsyncIterable<AgentsEvent> } | undefined
}

export interface DeviceWatchControllerDeps {
  readonly tunnelManager: DeviceWatchTunnelHost
  readonly liveWatchDevices: Set<string>
  readonly attemptedProjectCwds?: Map<string, number>
  readonly getEffectiveAccountId: () => string
  readonly isDeviceKnown: (deviceId: string) => boolean
  readonly getDeviceProjects: (deviceId: string) => ProjectRecordView[]
  readonly setMergeState: (updater: (prev: SessionMergeState) => SessionMergeState) => void
  readonly updateProjectsState: (updater: (prev: DeviceProjectsState) => DeviceProjectsState) => void
  readonly setCloudDevices: (updater: (prev: DeviceRecord[]) => DeviceRecord[]) => void
  readonly ensureDeviceRpcScope: (device: DeviceRecord) => Promise<DeviceWatchRpcContext | Context | null>
  readonly disposeDeviceRpcScope: (deviceId: string) => Promise<void> | void
  readonly refreshDeviceProjects: (deviceId: string) => Promise<void> | void
  readonly refreshDesktopState: () => Promise<unknown> | void
  readonly refreshCloudRelayedPeers: (hostDeviceId: string) => Promise<unknown> | void
  readonly patchDeviceInfo?: (deviceId: string, info: DeviceInfo, modeHint: DeviceRecord["mode_hint"]) => void
  readonly patchRemoteUpdate?: (deviceId: string, update: NonNullable<DeviceWatchEvent["update"]>) => void
  readonly bumpPairedClients?: (deviceId: string) => void
  readonly syncAgentInfos?: (deviceId: string, agents: AgentsListResponseAgentInfo[]) => void
  readonly persistSessionCache?: (accountId: string, deviceId: string, payload: SessionListPayload) => void
  readonly buildTempSessionContext?: (deviceIds: string[]) => ReturnType<typeof buildTemporarySessionContext>
  readonly sleepRetry?: (ms: number, signal: AbortSignal) => Promise<"elapsed" | "woken" | "aborted">
  readonly backoffMs?: (attempt: number) => number
  readonly nowMs?: () => number
  readonly batchMs?: number
  readonly cacheDebounceMs?: number
}

export interface DeviceWatchReconcileResult {
  readonly added: readonly string[]
  readonly restarted: readonly string[]
  readonly removed: readonly string[]
  readonly needsProjectRefresh: readonly string[]
}

export interface DeviceWatchController {
  reconcile(devices: readonly DeviceRecord[], state: DeviceWatchFilterState): DeviceWatchReconcileResult
  disposeAll(): void
  getActiveDeviceIds(): string[]
  getSignature(deviceId: string): string | null
}

interface WatchedDeviceEntry {
  signature: string
  device: DeviceRecord
  presence: DeviceRecord["presence"]
  abort: AbortController
}

export function createDeviceWatchController(deps: DeviceWatchControllerDeps): DeviceWatchController {
  const entries = new Map<string, WatchedDeviceEntry>()
  const attemptedProjectCwds = deps.attemptedProjectCwds ?? new Map<string, number>()
  const sleepRetry = deps.sleepRetry ?? sleepAbortableWithWake
  const backoffMs = deps.backoffMs ?? ((attempt: number) => jitteredBackoffMs(attempt, 1000, 30_000))
  const nowMs = deps.nowMs ?? Date.now
  const tunnelAsManager = deps.tunnelManager as DeviceTunnelManager
  const patchDeviceInfo =
    deps.patchDeviceInfo ??
    ((deviceId, info, modeHint) =>
      deviceInfoCache.patchFromDeviceInfo(tunnelAsManager, deviceId, info, modeHint))
  const patchRemoteUpdate =
    deps.patchRemoteUpdate ??
    ((deviceId, update) => deviceInfoCache.patchRemoteUpdate(tunnelAsManager, deviceId, update))
  const bumpPairedClients =
    deps.bumpPairedClients ??
    ((deviceId) => deviceInfoCache.bumpPairedClients(tunnelAsManager, deviceId))
  const syncAgentInfos =
    deps.syncAgentInfos ??
    ((deviceId, agents) => deviceInfoCache.syncAgentInfos(tunnelAsManager, deviceId, agents))
  const persistSessionCache =
    deps.persistSessionCache ??
    ((accountId, deviceId, payload) => {
      void vault.saveDeviceSessionCache(accountId, deviceId, payload)
    })
  const buildTempSessionContext =
    deps.buildTempSessionContext ??
    ((deviceIds) => buildTemporarySessionContext(deviceIds, tunnelAsManager))

  let disposed = false

  function clearAttemptedCwdsForDevice(deviceId: string): void {
    const prefix = `${deviceId}\0`
    for (const key of attemptedProjectCwds.keys()) {
      if (key.startsWith(prefix)) attemptedProjectCwds.delete(key)
    }
  }

  function stopDevice(deviceId: string, opts: { disposeRpcScope: boolean }): void {
    const existing = entries.get(deviceId)
    if (!existing) return
    entries.delete(deviceId)
    existing.abort.abort()
    deps.liveWatchDevices.delete(deviceId)
    clearAttemptedCwdsForDevice(deviceId)
    if (opts.disposeRpcScope) {
      void Promise.resolve(deps.disposeDeviceRpcScope(deviceId)).catch(() => undefined)
    }
  }

  function startDevice(device: DeviceRecord, signature: string, opts: { resetRpcScope: boolean }): void {
    const abort = new AbortController()
    const entry: WatchedDeviceEntry = {
      signature,
      device,
      presence: device.presence,
      abort,
    }
    entries.set(device.id, entry)

    const rpcResetReady: Promise<void> = opts.resetRpcScope
      ? Promise.resolve(deps.disposeDeviceRpcScope(device.id))
          .then(() => undefined)
          .catch(() => undefined)
      : Promise.resolve()

    // 1. AAP session stream (`aap.v1.Sessions/watch`).
    void (async () => {
      const isLocal = Boolean(device.is_local || deps.tunnelManager.isLocalDevice(device.id))
      const batcher = createSessionWatchBatcher({
        isLocal,
        batchMs: deps.batchMs,
        cacheDebounceMs: deps.cacheDebounceMs,
        onFlushEvents: (batch) => {
          if (abort.signal.aborted) return null
          const effectiveAccountId = deps.getEffectiveAccountId() || OFFLINE_ACCOUNT_ID
          let cachePayload: SessionListPayload | null = null
          deps.setMergeState((prev) => {
            const next = applyDeviceSessionsWatchEvents(prev, device.id, batch, (s) =>
              mapAapSessionSummary(s, device.id),
            )
            if (next === prev) return prev
            const slice = next.byDevice[device.id]
            if (slice && !isLocal) {
              cachePayload = { projects: slice.projects, sessions: slice.sessions as SessionSummary[] }
            }
            return next
          })

          // Deduplicate new-project cwd refreshes across all upserts in this batch.
          let shouldRefreshProjects = false
          let knownProjects: ProjectRecordView[] | null = null
          let explicitCwds: ReadonlySet<string> | null = null
          let tempCtx: ReturnType<typeof buildTemporarySessionContext> | null = null
          const currentNow = nowMs()
          for (const ev of batch) {
            if (ev.type !== "session_upsert" || !ev.session.cwd) continue
            if (!knownProjects) {
              knownProjects = deps.getDeviceProjects(device.id)
              explicitCwds = explicitProjectCwdSet(knownProjects)
              tempCtx = buildTempSessionContext([device.id])
            }
            const resolvedCwd = resolveProjectCwd(ev.session.cwd, {
              deviceId: device.id,
              agent: ev.session.agent?.id,
              tempContext: tempCtx!,
              explicitManualCwds: explicitCwds!,
            })
            if (resolvedCwd && !knownProjects.some((p) => p.cwd === resolvedCwd)) {
              const cwdKey = `${device.id}\0${resolvedCwd}`
              const lastAttempt = attemptedProjectCwds.get(cwdKey) ?? 0
              if (currentNow - lastAttempt >= PROJECT_CWD_REFRESH_COOLDOWN_MS) {
                attemptedProjectCwds.set(cwdKey, currentNow)
                shouldRefreshProjects = true
              }
            }
          }
          if (shouldRefreshProjects) void deps.refreshDeviceProjects(device.id)

          return cachePayload ? { accountId: effectiveAccountId, cachePayload } : null
        },
        onPersistCache: (accountId, payload) => {
          persistSessionCache(accountId, device.id, payload)
        },
      })
      abort.signal.addEventListener("abort", () => batcher.dispose(), { once: true })

      let attempt = 0
      try {
        while (!abort.signal.aborted) {
          const streamStartedAt = nowMs()
          try {
            for await (const ev of deps.tunnelManager.watchDeviceSessions(entry.device, abort.signal)) {
              if (abort.signal.aborted) return
              if (nowMs() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
              if (ev.type === "sessions_snapshot") deps.liveWatchDevices.add(device.id)
              batcher.push(ev)
            }
            batcher.flushEvents()
          } catch (err) {
            batcher.flushEvents()
            deps.liveWatchDevices.delete(device.id)
            if (isTerminalWatchError(err)) return
          }
          deps.liveWatchDevices.delete(device.id)
          if (abort.signal.aborted) return
          if (nowMs() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
          attempt++
          const outcome = await sleepRetry(backoffMs(attempt), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      } finally {
        batcher.dispose()
      }
    })()

    // 2. Live device settings, projects & paired-clients stream via isolated Cordis `rpc:device`.
    void (async () => {
      await rpcResetReady
      let attempt = 0
      let sawFirstSnapshot = false
      while (!abort.signal.aborted) {
        if (!deps.isDeviceKnown(device.id)) return
        let watchToken!: ReturnType<typeof beginDeviceProjectsWatch>["token"]
        deps.updateProjectsState((prev) => {
          const started = beginDeviceProjectsWatch(prev, device.id)
          watchToken = started.token
          return started.state
        })
        const streamStartedAt = nowMs()
        try {
          const deviceCtx = await deps.ensureDeviceRpcScope(entry.device)
          if (abort.signal.aborted) return
          const rpcDevice = deviceCtx?.get("rpc:device")
          const stream = rpcDevice
            ? rpcDevice.watch({ signal: abort.signal })
            : deps.tunnelManager.watchDevice(entry.device, abort.signal)
          for await (const ev of stream) {
            if (abort.signal.aborted) return
            if (nowMs() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
            if ((ev.type === "snapshot" || ev.type === "projects_updated") && ev.projects) {
              deps.updateProjectsState((prev) =>
                applyDeviceProjectsWatchEvent(
                  prev,
                  watchToken.accountId,
                  device.id,
                  ev.projects!,
                  watchToken.accountEpoch,
                  watchToken.deviceGeneration,
                ),
              )
            }
            if ((ev.type === "snapshot" || ev.type === "settings_updated") && ev.info) {
              const info = ev.info
              patchDeviceInfo(device.id, info, entry.device.mode_hint)
              if (ev.type === "settings_updated") {
                const nextName = info.device_name?.trim() || undefined
                const nextColor = info.device_color ?? info.settings.device_color ?? null
                deps.setCloudDevices((prev) => {
                  let changed = false
                  const next = prev.map((d) => {
                    if (d.id !== device.id) return d
                    if ((!nextName || d.name === nextName) && (d.color ?? null) === nextColor) return d
                    changed = true
                    return { ...d, ...(nextName ? { name: nextName } : {}), color: nextColor }
                  })
                  return changed ? next : prev
                })
                if (deps.tunnelManager.isLocalDevice(device.id)) void deps.refreshDesktopState()
              }
              if (!entry.device.is_local && !entry.device.is_lan && !isSharedDevice(entry.device)) {
                void deps.refreshCloudRelayedPeers(device.id)
              }
            }
            if ((ev.type === "snapshot" || ev.type === "update_updated") && ev.update) {
              patchRemoteUpdate(device.id, ev.update)
            }
            if (ev.type === "snapshot") {
              if (sawFirstSnapshot) bumpPairedClients(device.id)
              sawFirstSnapshot = true
            } else if (ev.type === "paired_clients_updated") {
              bumpPairedClients(device.id)
            }
          }
        } catch (err) {
          if (isTerminalWatchError(err)) return
        }
        if (abort.signal.aborted) return
        if (nowMs() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
        attempt++
        const outcome = await sleepRetry(backoffMs(attempt), abort.signal)
        if (outcome === "aborted") return
        if (outcome === "woken") attempt = 0
      }
    })()

    // 3. Live agent runtime & scratch_dirs stream via isolated Cordis `rpc:agents`.
    void (async () => {
      await rpcResetReady
      let attempt = 0
      while (!abort.signal.aborted) {
        const streamStartedAt = nowMs()
        const byId = new Map<string, AgentsListResponseAgentInfo>()
        try {
          const deviceCtx = await deps.ensureDeviceRpcScope(entry.device)
          if (abort.signal.aborted) return
          const rpcAgents = deviceCtx?.get("rpc:agents")
          const stream = rpcAgents
            ? rpcAgents.watch({ signal: abort.signal })
            : deps.tunnelManager.watchAgents(entry.device, abort.signal)
          for await (const ev of stream) {
            if (abort.signal.aborted) return
            if (nowMs() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
            if (ev.type === "snapshot") {
              byId.clear()
              for (const a of ev.agents ?? []) byId.set(a.agent_id, a)
              syncAgentInfos(device.id, Array.from(byId.values()))
            } else if (ev.agent) {
              byId.set(ev.agent.agent_id, ev.agent)
              syncAgentInfos(device.id, Array.from(byId.values()))
            }
          }
        } catch (err) {
          if (isTerminalWatchError(err)) return
        }
        if (abort.signal.aborted) return
        if (nowMs() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
        attempt++
        const outcome = await sleepRetry(backoffMs(attempt), abort.signal)
        if (outcome === "aborted") return
        if (outcome === "woken") attempt = 0
      }
    })()
  }

  return {
    reconcile(devices, state) {
      if (disposed) {
        return { added: [], restarted: [], removed: [], needsProjectRefresh: [] }
      }

      const desired = new Map<string, { device: DeviceRecord; signature: string }>()
      for (const dev of devices) {
        if (!isDeviceWatchEligible(dev, state)) continue
        desired.set(dev.id, { device: dev, signature: computeDeviceWatchSignature(dev) })
      }

      const removed: string[] = []
      const restarted: string[] = []
      const added: string[] = []
      const needsProjectRefresh: string[] = []

      // Stop devices that became offline, removed, or untrusted/unactivated.
      for (const existingId of [...entries.keys()]) {
        if (!desired.has(existingId)) {
          stopDevice(existingId, { disposeRpcScope: true })
          removed.push(existingId)
        }
      }

      // Start newly eligible devices, restart signature-changed devices, leave unchanged intact.
      for (const [deviceId, next] of desired) {
        const existing = entries.get(deviceId)
        if (!existing) {
          startDevice(next.device, next.signature, { resetRpcScope: false })
          added.push(deviceId)
          if (next.device.presence === "online") needsProjectRefresh.push(deviceId)
          continue
        }
        if (existing.signature !== next.signature) {
          stopDevice(deviceId, { disposeRpcScope: false })
          startDevice(next.device, next.signature, { resetRpcScope: true })
          restarted.push(deviceId)
          if (next.device.presence === "online") needsProjectRefresh.push(deviceId)
          continue
        }
        const becameOnline = existing.presence !== "online" && next.device.presence === "online"
        existing.device = next.device
        existing.presence = next.device.presence
        if (becameOnline) needsProjectRefresh.push(deviceId)
      }

      return { added, restarted, removed, needsProjectRefresh }
    },

    disposeAll() {
      disposed = true
      for (const existingId of [...entries.keys()]) {
        stopDevice(existingId, { disposeRpcScope: true })
      }
      attemptedProjectCwds.clear()
    },

    getActiveDeviceIds() {
      return [...entries.keys()]
    },

    getSignature(deviceId) {
      return entries.get(deviceId)?.signature ?? null
    },
  }
}
