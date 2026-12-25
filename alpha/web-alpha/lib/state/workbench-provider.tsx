"use client"

/**
 * Top-level React workbench state adapter over the 4-layer Cordis v4 Web Kernel domain stack:
 *   1. `AuthDomainService`       (`"authDomain"`)       — accounts, single-flight refresh, vault, BroadcastChannel
 *   2. `TopologyDomainService`   (`"topologyDomain"`)   — Desktop bridge, LAN / 1-hop relay, anti-detour route table
 *   3. `ConnectionDomainService` (`"connectionDomain"`) — per-account child Cordis Fiber + per-device RPC sub-Contexts
 *   4. `ProjectionDomainService` (`"projectionDomain"`) — read-only SessionMerge & DeviceProjects stores
 *
 * Subscribes to domain `ObservableStore` slices via `useStore` and orchestrates live watch
 * streams, encrypted device activation, SAS pairing, and project/appearance mutations.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react"

import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import { threadMemory } from "@/components/conversation/virtual"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import {
  OFFLINE_ACCOUNT_ID,
  useHostEnv,
  useStore,
} from "@/lib/kernel"
import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import {
  applyDeviceSessionsWatchEvents,
  applySessionMergeEvent,
} from "@/lib/mesh/session-merge"
import { createSessionWatchBatcher } from "@/lib/workbench/session-watch-batcher"
import { unbindAccountsWebPushOnSignOut } from "@/lib/notifications/web-push-auth"
import {
  emitNetworkWake,
  jitteredBackoffMs,
  sleepAbortableWithWake,
} from "@/lib/platform/network-wake"
import {
  vault,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import { clientLabel as formatClientLabel } from "@/lib/terminal/label"
import {
  buildTemporarySessionContext,
  deviceInfoCache,
} from "@/lib/workbench/device-info"
import {
  classifyDeviceUpsertTransition,
  mergeCloudDeviceUpsert,
  reconcileCloudDeviceList,
  reconcileDeviceColorPreferences,
  runGuardedCloudDevicesRefresh,
} from "@/lib/workbench/device-sync"
import {
  applyDeviceProjectsSnapshot,
  applyDeviceProjectsWatchEvent,
  beginDeviceProjectsSnapshot,
  beginDeviceProjectsWatch,
  beginProjectMutation,
  commitProjectMutation,
  rollbackProjectMutation,
} from "@/lib/workbench/project-list-state"
import {
  explicitProjectCwdSet,
  findHiddenParentProject,
  isRemoteEncryptedDevice,
  resolveProjectCwd,
} from "@/lib/workbench/tree"
import {
  isSharedDevice,
  type ClientDeviceTrustRecord,
  type DeviceRecord,
  type ProjectRecordView,
  type SasPairingRequest,
  type SessionSummary,
} from "@/lib/types/v3"

import { useWorkbenchDomains } from "@/lib/state/use-workbench-domains"
import {
  WorkbenchContext,
  WorkbenchDomainStoresContext,
  type WorkbenchContextValue,
} from "@/lib/state/workbench-context"

const PROJECT_CWD_REFRESH_COOLDOWN_MS = 60_000
const VISIBILITY_PROJECTS_REFRESH_COOLDOWN_MS = 60_000
const HEALTHY_WATCH_RESET_MS = 10_000

function isTerminalWatchError(err: unknown): boolean {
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

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const { isDesktop: desktopMode } = useHostEnv()
  const { stores, servicesReady, getServices, awaitServices } = useWorkbenchDomains({
    onScopeCleanup: () => threadMemory.reset(),
  })

  // Reactive subscriptions to the 4 domain ObservableStores.
  const authSnap = useStore(stores.auth)
  const topologySnap = useStore(stores.topology)
  const connSnap = useStore(stores.connection)
  const projSnap = useStore(stores.projection)

  const {
    ready,
    allAccounts,
    activeAccount,
    clientIdentity,
    preferences,
    remoteLogoutPromptSeq,
  } = authSnap
  const {
    desktopState,
    localDevice,
    devices,
    devicesLoaded,
    lanPeers,
  } = topologySnap
  const {
    scopeKey,
    controlClient,
    tunnelManager,
    deviceTrusts,
    activatedEncryptedIds,
    encryptedMeshStates,
    meshConnected,
    meshReconnecting,
    meshReconnectAttempt,
    meshError,
    revokedRepairDevice,
  } = connSnap
  const { mergeState, sessions, projects, deviceProjectsMap } = projSnap

  // Transient coordination refs scoped to active watch loops & single-flight coalescing.
  const prevCloudDeviceIdsRef = useRef<Set<string>>(new Set())
  const revokingDeviceIdsRef = useRef<Set<string>>(new Set())
  const connectingEncryptedRef = useRef<Set<string>>(new Set())
  const directRefreshSeqRef = useRef<Map<string, number>>(new Map())
  const deviceSnapshotKeyRef = useRef("")
  const projectsRefreshRef = useRef<Set<string>>(new Set())
  const liveSessionWatchDevicesRef = useRef<Set<string>>(new Set())
  const attemptedProjectCwdsRef = useRef<Map<string, number>>(new Map())
  const lastVisibilityProjectsRefreshRef = useRef(0)
  const prevLanDeviceIdsRef = useRef<Set<string>>(new Set())
  const refreshSessionsRef = useRef<{
    running: Promise<void> | null
    rerun: boolean
    params: {
      accountId: string
      control: ControlPlaneClient | null
      tunnels: DeviceTunnelManager
      devices: DeviceRecord[]
      trusts: Record<string, ClientDeviceTrustRecord>
      signal?: AbortSignal
    } | null
  }>({ running: null, rerun: false, params: null })

  const connectEncryptedDeviceRef = useRef<((deviceId: string, forceReconnect: boolean) => Promise<void>) | null>(null)
  const refreshDeviceProjectsRef = useRef<((deviceId?: string) => Promise<void>) | null>(null)
  const refreshCloudRelayedPeersRef = useRef<((hostDeviceId?: string) => Promise<void>) | null>(null)

  const isLocalDevice = useCallback(
    (deviceId: string) => Boolean(stores.topology.getSnapshot().localDevice?.id === deviceId),
    [stores],
  )

  const refreshDesktopState = useCallback(async () => {
    const svcs = await awaitServices()
    await svcs.topology.refreshDesktopState()
  }, [awaitServices])

  const refreshLanPeers = useCallback(
    async (options?: { probeOffline?: boolean }) => {
      const svcs = await awaitServices()
      await svcs.topology.refreshLanPeers(options)
    },
    [awaitServices],
  )

  const getFreshAccessToken = useCallback(async () => {
    const svcs = await awaitServices()
    return svcs.auth.getFreshAccessToken()
  }, [awaitServices])

  const refreshAccountProfile = useCallback(
    async (force = false) => {
      const svcs = await awaitServices()
      return svcs.auth.refreshAccountProfile(force)
    },
    [awaitServices],
  )

  const refreshSessionsOnce = useCallback(
    async (
      accountId: string,
      control: ControlPlaneClient | null,
      tunnels: DeviceTunnelManager,
      deviceList: DeviceRecord[],
      trusts: Record<string, ClientDeviceTrustRecord>,
      signal?: AbortSignal,
    ) => {
      const isCurrent = () =>
        !signal?.aborted &&
        stores.connection.getSnapshot().tunnelManager === tunnels &&
        (stores.auth.getSnapshot().activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID) === accountId
      if (!isCurrent()) return
      const svcs = getServices()
      if (!svcs) return

      const localE2eeSet = new Set(Object.keys(trusts))
      const activated = stores.connection.getSnapshot().activatedEncryptedIds
      const directDevices = deviceList.filter((d) => {
        if (d.is_local || d.is_lan || tunnels.isLocalDevice(d.id)) return true
        const isEnc = d.mode_hint === "encrypted" || localE2eeSet.has(d.id)
        return isEnc && activated.has(d.id) && localE2eeSet.has(d.id)
      })

      const controlTask = control
        ? (async () => {
            try {
              for await (const res of control.listSessionsStream(undefined, signal)) {
                if (!isCurrent()) return
                if (tunnels.isLocalDevice(res.device_id)) continue
                if (liveSessionWatchDevicesRef.current.has(res.device_id)) continue
                svcs.projection.setMergeState((prev) =>
                  applySessionMergeEvent(prev, { source: "control_plane", result: res }, localE2eeSet),
                )
                if (res.status === "ok" && res.value && !localE2eeSet.has(res.device_id)) {
                  void vault.saveDeviceSessionCache(accountId, res.device_id, res.value)
                }
              }
            } catch {
              if (!isCurrent()) return
              try {
                const results = await control.listSessionsOnce()
                if (!isCurrent()) return
                for (const res of results) {
                  if (tunnels.isLocalDevice(res.device_id)) continue
                  if (liveSessionWatchDevicesRef.current.has(res.device_id)) continue
                  svcs.projection.setMergeState((prev) =>
                    applySessionMergeEvent(prev, { source: "control_plane", result: res }, localE2eeSet),
                  )
                  if (res.status === "ok" && res.value && !localE2eeSet.has(res.device_id)) {
                    void vault.saveDeviceSessionCache(accountId, res.device_id, res.value)
                  }
                }
              } catch {
                // Control plane temporarily unreachable; local & cached sessions stay visible.
              }
            }
          })()
        : Promise.resolve()

      const directTasks = directDevices.map(async (dev) => {
        if (!isCurrent()) return
        if (dev.presence === "offline") {
          svcs.projection.setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              { source: "client_tunnel", result: { device_id: dev.id, status: "offline" } },
              localE2eeSet,
            ),
          )
          return
        }
        const seq = (directRefreshSeqRef.current.get(dev.id) ?? 0) + 1
        directRefreshSeqRef.current.set(dev.id, seq)
        try {
          const payload = await tunnels.listSessions(dev)
          if (!isCurrent() || directRefreshSeqRef.current.get(dev.id) !== seq) return
          svcs.projection.setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              { source: "client_tunnel", result: { device_id: dev.id, status: "ok", value: payload } },
              localE2eeSet,
            ),
          )
          if (!dev.is_local) {
            void vault.saveDeviceSessionCache(accountId, dev.id, payload)
          }
        } catch (err) {
          if (!isCurrent() || directRefreshSeqRef.current.get(dev.id) !== seq) return
          const code = err instanceof PairingError ? err.code : "e2e_handshake_failed"
          const message = err instanceof Error ? err.message : String(err)
          svcs.projection.setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              { source: "client_tunnel", result: { device_id: dev.id, status: "error", error: { code, message } } },
              localE2eeSet,
            ),
          )
        }
      })

      await Promise.all([controlTask, ...directTasks])
    },
    [getServices, stores],
  )

  const refreshSessionsInternal = useCallback(
    async (
      accountId: string,
      control: ControlPlaneClient | null,
      tunnels: DeviceTunnelManager,
      deviceList: DeviceRecord[],
      trusts: Record<string, ClientDeviceTrustRecord>,
      signal?: AbortSignal,
    ) => {
      const gate = refreshSessionsRef.current
      gate.params = { accountId, control, tunnels, devices: deviceList, trusts, signal }
      if (gate.running) {
        gate.rerun = true
        return gate.running
      }
      const run = (async () => {
        do {
          gate.rerun = false
          const next = gate.params!
          await refreshSessionsOnce(
            next.accountId,
            next.control,
            next.tunnels,
            next.devices,
            next.trusts,
            next.signal,
          )
        } while (gate.rerun)
      })()
      gate.running = run
      try {
        await run
      } finally {
        if (gate.running === run) gate.running = null
      }
    },
    [refreshSessionsOnce],
  )

  // Account-scope bootstrap & cloud `watchDevices` stream tied to ConnectionDomainService's Cordis child Fiber.
  useEffect(() => {
    const svcs = getServices()
    if (!servicesReady || !svcs) return

    const abort = new AbortController()
    const scopeSignal = svcs.connection.getActiveAccountSignal()
    const onScopeAbort = () => abort.abort()
    if (scopeSignal) {
      if (scopeSignal.aborted) abort.abort()
      else scopeSignal.addEventListener("abort", onScopeAbort, { once: true })
    }

    prevCloudDeviceIdsRef.current = new Set()
    connectingEncryptedRef.current.clear()
    directRefreshSeqRef.current.clear()
    liveSessionWatchDevicesRef.current.clear()
    attemptedProjectCwdsRef.current.clear()
    deviceSnapshotKeyRef.current = ""

    if (!scopeKey || !tunnelManager) {
      svcs.topology.clearCloudTopology(ready && !activeAccount && !desktopMode)
      return () => {
        abort.abort()
        scopeSignal?.removeEventListener("abort", onScopeAbort)
      }
    }

    const acct = stores.auth.getSnapshot().activeAccount
    const effectiveAccountId = acct?.accountId ?? OFFLINE_ACCOUNT_ID
    const control = controlClient
    const tunnels = tunnelManager
    svcs.topology.setDevicesLoaded(!acct)

    void (async () => {
      const [trustList, cachedSessions] = await Promise.all([
        vault.listDeviceTrusts(effectiveAccountId),
        vault.getDeviceSessionCache(effectiveAccountId),
      ])
      if (abort.signal.aborted) return

      const trustMap: Record<string, ClientDeviceTrustRecord> = {}
      for (const item of trustList) trustMap[item.device_id] = item
      svcs.connection.setDeviceTrusts(trustMap)

      const initialCache: Record<string, (typeof cachedSessions)[string]> = {}
      const localIdNow = stores.topology.getSnapshot().localConnection?.deviceId
      for (const [devId, payload] of Object.entries(cachedSessions)) {
        const isLocalNow = Boolean(localIdNow && devId === localIdNow)
        if (!acct && localIdNow && !isLocalNow) continue
        if (!isLocalNow && trustMap[devId]) continue
        initialCache[devId] = payload
      }
      svcs.projection.hydrateSessionCache(initialCache)

      if (!acct || !control) {
        svcs.topology.clearCloudTopology(true)
        svcs.connection.patchMeshStatus({
          meshConnected: Boolean(stores.topology.getSnapshot().localConnection),
          meshError: null,
        })
        const retainSet = localIdNow ? new Set([localIdNow]) : new Set<string>()
        svcs.projection.retainDevices(retainSet)
        if (localIdNow) void vault.pruneDeviceSessionCaches(effectiveAccountId, [localIdNow])
        const localOnly = stores.topology
          .getSnapshot()
          .devices.filter((d) => d.is_local || (localIdNow && d.id === localIdNow))
        if (localOnly.length > 0) {
          void refreshSessionsInternal(effectiveAccountId, null, tunnels, localOnly, trustMap, abort.signal)
        }
        return
      }

      await svcs.auth.refreshAccountProfile(true)
      if (abort.signal.aborted) return

      const syncDeviceTrustHintsAndAppearance = (list: readonly DeviceRecord[]) => {
        const currentTrusts = stores.connection.getSnapshot().deviceTrusts
        let trustsNext: Record<string, ClientDeviceTrustRecord> | null = null
        for (const dev of list) {
          deviceInfoCache.patchAppearance(tunnels, dev.id, {
            name: dev.name,
            ...(dev.color !== undefined ? { color: dev.color } : {}),
          })
          const trust = currentTrusts[dev.id]
          if (trust && dev.name && trust.device_name_hint !== dev.name) {
            const updatedTrust: ClientDeviceTrustRecord = { ...trust, device_name_hint: dev.name }
            if (!trustsNext) trustsNext = { ...currentTrusts }
            trustsNext[dev.id] = updatedTrust
            void vault.saveDeviceTrust(acct.accountId, updatedTrust).catch(() => undefined)
          }
        }
        if (trustsNext) svcs.connection.setDeviceTrusts(trustsNext)
        const nextColors = reconcileDeviceColorPreferences(
          stores.auth.getSnapshot().preferences.deviceColors,
          list,
        )
        if (nextColors) {
          void svcs.auth.updatePreferences({ deviceColors: nextColors }).catch(() => undefined)
        }
      }

      const applyDeviceTransitionEffects = (
        prevDev: DeviceRecord | undefined,
        nextDev: DeviceRecord,
        opts?: { skipNormalRefresh?: boolean },
      ) => {
        const localId = stores.topology.getSnapshot().localConnection?.deviceId
        const isLocal = nextDev.id === localId
        const liveConn = stores.connection.getSnapshot()
        const hasTrust = Boolean(liveConn.deviceTrusts[nextDev.id])
        const transition = classifyDeviceUpsertTransition(prevDev, nextDev, {
          isLocal,
          hasTrust,
          isActivatedEncrypted: liveConn.activatedEncryptedIds.has(nextDev.id),
        })

        if (isLocal && transition.appearanceChanged) void svcs.topology.refreshDesktopState()

        if (transition.wentOffline) {
          void svcs.connection.disposeDeviceRpcScope(nextDev.id)
          void tunnels.closeDevice(nextDev.id)
          svcs.connection.setEncryptedMeshState(nextDev.id, null)
          const localE2eeSet = new Set(Object.keys(stores.connection.getSnapshot().deviceTrusts))
          svcs.projection.setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              { source: "client_tunnel", result: { device_id: nextDev.id, status: "offline" } },
              localE2eeSet,
            ),
          )
        }

        if (transition.switchedToEncryptedUnpaired) {
          void svcs.connection.disposeDeviceRpcScope(nextDev.id)
          void tunnels.closeDevice(nextDev.id)
          deviceInfoCache.clear(tunnels, nextDev.id)
          svcs.projection.removeDevice(nextDev.id)
          void vault.deleteDeviceSessionCache(acct.accountId, nextDev.id)
        }

        if (transition.switchedToNormal) {
          void svcs.connection.disposeDeviceRpcScope(nextDev.id)
          void tunnels.closeDevice(nextDev.id)
          svcs.connection.setEncryptedMeshState(nextDev.id, null)
        }

        if (transition.shouldAutoReconnectEncrypted) {
          if (deviceInfoCache.get(tunnels, nextDev.id).error) deviceInfoCache.clear(tunnels, nextDev.id)
          void connectEncryptedDeviceRef.current?.(nextDev.id, true)
        }

        if (transition.shouldRefreshNormalOnline && !opts?.skipNormalRefresh) {
          if (deviceInfoCache.get(tunnels, nextDev.id).error) deviceInfoCache.clear(tunnels, nextDev.id)
          void refreshSessionsInternal(
            acct.accountId,
            control,
            tunnels,
            [nextDev],
            stores.connection.getSnapshot().deviceTrusts,
            abort.signal,
          )
          void refreshDeviceProjectsRef.current?.(nextDev.id)
        }
      }

      const onVisibilityChange = () => {
        if (typeof document !== "undefined" && document.visibilityState === "visible") {
          emitNetworkWake()
          void svcs.auth.refreshAccountProfile(false)
          const nowMs = Date.now()
          if (nowMs - lastVisibilityProjectsRefreshRef.current >= VISIBILITY_PROJECTS_REFRESH_COOLDOWN_MS) {
            lastVisibilityProjectsRefreshRef.current = nowMs
            void refreshDeviceProjectsRef.current?.()
          }
        }
      }
      const onOnline = () => {
        emitNetworkWake()
        void svcs.auth.refreshAccountProfile(false)
        void refreshDeviceProjectsRef.current?.()
      }
      const onPageShow = (ev: PageTransitionEvent) => {
        if (ev.persisted) {
          emitNetworkWake()
          void svcs.auth.refreshAccountProfile(false)
          void refreshDeviceProjectsRef.current?.()
        }
      }
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange, { signal: abort.signal })
      }
      if (typeof window !== "undefined") {
        window.addEventListener("online", onOnline, { signal: abort.signal })
        window.addEventListener("pageshow", onPageShow, { signal: abort.signal })
      }

      let attempt = 0
      let everConnected = false
      while (!abort.signal.aborted) {
        const streamStartedAt = Date.now()
        try {
          if (attempt > 0 || everConnected) {
            svcs.connection.patchMeshStatus({ meshReconnecting: true })
          }
          for await (const ev of control.watchDevices(abort.signal)) {
            if (abort.signal.aborted) break
            everConnected = true
            if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
            svcs.connection.patchMeshStatus({
              meshConnected: true,
              meshReconnecting: false,
              meshReconnectAttempt: 0,
              meshError: null,
            })

            if (ev.type === "snapshot") {
              const topoNow = stores.topology.getSnapshot()
              const prevCloudMap = new Map(topoNow.cloudDevices.map((d) => [d.id, d]))
              const prevIds = prevCloudDeviceIdsRef.current
              const nextCloudIds = new Set(ev.devices.map((d) => d.id))
              prevCloudDeviceIdsRef.current = nextCloudIds
              const localId = topoNow.localConnection?.deviceId
              for (const oldId of prevIds) {
                if (!nextCloudIds.has(oldId) && oldId !== localId) {
                  void svcs.connection.disposeDeviceRpcScope(oldId)
                  void tunnels.closeDevice(oldId)
                  deviceInfoCache.clear(tunnels, oldId)
                  svcs.connection.setEncryptedMeshState(oldId, null)
                }
              }
              const reconciled = reconcileCloudDeviceList(topoNow.cloudDevices, ev.devices)
              if (reconciled !== topoNow.cloudDevices) svcs.topology.setCloudDevices(reconciled)
              svcs.topology.setDevicesLoaded(true)
              syncDeviceTrustHintsAndAppearance(ev.devices)
              if (prevCloudMap.size > 0) {
                for (const dev of ev.devices) {
                  applyDeviceTransitionEffects(prevCloudMap.get(dev.id), dev, { skipNormalRefresh: true })
                }
              }
              const liveDevices = stores.topology.getSnapshot().devices
              const combined = localId
                ? [
                    ...liveDevices.filter((d) => d.is_local),
                    ...reconciled.filter((d) => d.id !== localId),
                  ]
                : reconciled
              const validIds = new Set(combined.map((d) => d.id))
              for (const d of liveDevices) {
                if (d.is_lan) validIds.add(d.id)
              }
              svcs.projection.retainDevices(validIds)
              void vault.pruneDeviceSessionCaches(acct.accountId, validIds)
              const snapshotKey = combined
                .map((d) => `${d.id}:${d.presence}:${d.mode_hint ?? ""}:${d.is_local ? 1 : 0}`)
                .join("|")
              if (snapshotKey !== deviceSnapshotKeyRef.current) {
                deviceSnapshotKeyRef.current = snapshotKey
                void refreshSessionsInternal(
                  acct.accountId,
                  control,
                  tunnels,
                  combined,
                  stores.connection.getSnapshot().deviceTrusts,
                  abort.signal,
                )
              }
            } else if (ev.type === "upsert") {
              const prevDev = stores.topology.getSnapshot().cloudDevices.find((d) => d.id === ev.device.id)
              prevCloudDeviceIdsRef.current.add(ev.device.id)
              svcs.topology.setCloudDevices((prev) => mergeCloudDeviceUpsert(prev, ev.device))
              syncDeviceTrustHintsAndAppearance([ev.device])
              applyDeviceTransitionEffects(prevDev, ev.device)
            } else if (ev.type === "remove") {
              prevCloudDeviceIdsRef.current.delete(ev.device_id)
              svcs.topology.setCloudDevices((prev) => prev.filter((d) => d.id !== ev.device_id))
              svcs.topology.setCloudRelayedPeersForHost(ev.device_id, null)
              if (ev.device_id !== stores.topology.getSnapshot().localConnection?.deviceId) {
                void svcs.connection.disposeDeviceRpcScope(ev.device_id)
                void tunnels.closeDevice(ev.device_id)
                deviceInfoCache.clear(tunnels, ev.device_id)
                svcs.connection.setEncryptedMeshState(ev.device_id, null)
                svcs.projection.removeDevice(ev.device_id)
                void vault.deleteDeviceSessionCache(acct.accountId, ev.device_id)
              }
            }
          }
        } catch (err) {
          if (abort.signal.aborted) break
          if (
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403))
          ) {
            if (err instanceof ControlApiError && err.status === 401 && acct.authMode !== "desktop_sso") {
              void svcs.auth.expireSession(acct)
            }
            svcs.connection.patchMeshStatus({
              meshConnected: false,
              meshReconnecting: false,
              meshReconnectAttempt: 0,
              meshError: err.message,
            })
            break
          }
          svcs.connection.patchMeshStatus({ meshError: err instanceof Error ? err.message : String(err) })
        }
        if (abort.signal.aborted) break
        if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
        attempt++
        svcs.connection.patchMeshStatus({
          meshConnected: false,
          meshReconnecting: true,
          meshReconnectAttempt: attempt,
        })
        const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 30_000), abort.signal)
        if (outcome === "aborted") break
        if (outcome === "woken") {
          attempt = 0
          svcs.connection.patchMeshStatus({ meshReconnectAttempt: 0 })
        }
      }
    })()

    return () => {
      abort.abort()
      scopeSignal?.removeEventListener("abort", onScopeAbort)
    }
  }, [
    activeAccount,
    controlClient,
    desktopMode,
    getServices,
    ready,
    refreshSessionsInternal,
    scopeKey,
    servicesReady,
    stores,
    tunnelManager,
  ])

  const refreshCloudRelayedPeers = useCallback(
    async (hostDeviceId?: string) => {
      const svcs = getServices()
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!svcs || !tunnels) return
      const trusts = stores.connection.getSnapshot().deviceTrusts
      const activated = stores.connection.getSnapshot().activatedEncryptedIds
      const hosts = stores.topology.getSnapshot().devices.filter((d) => {
        if (hostDeviceId && d.id !== hostDeviceId) return false
        if (d.is_local || d.is_lan || isSharedDevice(d)) return false
        if (d.presence !== "online") return false
        const remoteEnc = isRemoteEncryptedDevice(d, {
          isLocalDevice: (id) => tunnels.isLocalDevice(id),
          hasTrust: Boolean(trusts[d.id]),
        })
        if (remoteEnc) {
          if (!trusts[d.id]) return false
          if (!hostDeviceId && !activated.has(d.id)) return false
        }
        return true
      })
      await Promise.all(
        hosts.map(async (host) => {
          try {
            const res = await tunnels.listDeviceLanPeers(host, false)
            svcs.topology.setCloudRelayedPeersForHost(host.id, res.supported ? res.peers : null)
          } catch {
            // Keep last known relayed peers on transient errors.
          }
        }),
      )
    },
    [getServices, stores],
  )
  useEffect(() => {
    refreshCloudRelayedPeersRef.current = refreshCloudRelayedPeers
  }, [refreshCloudRelayedPeers])

  // Prune removed LAN peers from deviceProjects and refresh newly online LAN peers.
  const lanPeerOnlineKey = useMemo(
    () =>
      devices
        .filter((d) => d.is_lan)
        .map((d) => `${d.id}:${d.presence === "online" ? "1" : "0"}:${d.lan_relay_host_id ?? ""}`)
        .sort()
        .join("|"),
    [devices],
  )
  useEffect(() => {
    const svcs = getServices()
    const nextLanIds = new Set(devices.filter((d) => d.is_lan).map((d) => d.id))
    for (const prevLanId of prevLanDeviceIdsRef.current) {
      if (!nextLanIds.has(prevLanId) && !devices.some((d) => d.id === prevLanId)) {
        svcs?.projection.removeDevice(prevLanId)
        void svcs?.connection.disposeDeviceRpcScope(prevLanId)
      }
    }
    prevLanDeviceIdsRef.current = nextLanIds
  }, [devices, getServices])

  useEffect(() => {
    if (!tunnelManager || !lanPeerOnlineKey) return
    const lanDevices = stores.topology
      .getSnapshot()
      .devices.filter((d) => d.is_lan && d.presence === "online")
    if (lanDevices.length === 0) return
    const effectiveAccountId = stores.auth.getSnapshot().activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID
    void refreshSessionsInternal(
      effectiveAccountId,
      null,
      tunnelManager,
      lanDevices,
      stores.connection.getSnapshot().deviceTrusts,
    )
    for (const dev of lanDevices) void refreshDeviceProjectsRef.current?.(dev.id)
  }, [lanPeerOnlineKey, refreshSessionsInternal, stores, tunnelManager])

  // Refresh local Desktop device sessions immediately when localConnection becomes ready or changes mode.
  const localDeviceId = localDevice?.id ?? null
  const localDeviceMode = localDevice?.mode_hint ?? null
  useEffect(() => {
    const svcs = getServices()
    const dev = stores.topology.getSnapshot().localDevice
    if (!svcs || !dev || !localDeviceId || !tunnelManager) return
    const activeAcct = stores.auth.getSnapshot().activeAccount
    const effectiveAccountId = activeAcct?.accountId ?? OFFLINE_ACCOUNT_ID
    if (!activeAcct) {
      const validIds = new Set([
        dev.id,
        ...stores.topology.getSnapshot().devices.filter((d) => d.is_lan).map((d) => d.id),
      ])
      svcs.projection.retainDevices(validIds)
      void vault.pruneDeviceSessionCaches(effectiveAccountId, validIds)
      svcs.connection.patchMeshStatus({ meshConnected: true })
    }
    void refreshSessionsInternal(
      effectiveAccountId,
      null,
      tunnelManager,
      [dev],
      stores.connection.getSnapshot().deviceTrusts,
    )
  }, [getServices, localDeviceId, localDeviceMode, refreshSessionsInternal, stores, tunnelManager])

  const refreshDeviceProjects = useCallback(
    async (deviceId?: string) => {
      const svcs = getServices()
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!svcs || !tunnels) return
      const key = deviceId ?? "*"
      if (projectsRefreshRef.current.has(key)) return
      projectsRefreshRef.current.add(key)
      try {
        const trusts = stores.connection.getSnapshot().deviceTrusts
        const activated = stores.connection.getSnapshot().activatedEncryptedIds
        const targets = stores.topology.getSnapshot().devices.filter((d) => {
          if (deviceId && d.id !== deviceId) return false
          if (d.presence !== "online") return false
          const remoteEnc = isRemoteEncryptedDevice(d, {
            isLocalDevice: (id) => tunnels.isLocalDevice(id),
            hasTrust: Boolean(trusts[d.id]),
          })
          if (remoteEnc) {
            if (!trusts[d.id]) return false
            if (!deviceId && !activated.has(d.id)) return false
          }
          return true
        })
        await Promise.all(
          targets.map(async (dev) => {
            let token!: ReturnType<typeof beginDeviceProjectsSnapshot>["token"]
            svcs.projection.updateProjectsState((prev) => {
              const started = beginDeviceProjectsSnapshot(prev, dev.id)
              token = started.token
              return started.state
            })
            try {
              const res = await tunnels.listProjects(dev, true)
              svcs.projection.updateProjectsState((prev) =>
                applyDeviceProjectsSnapshot(prev, token, res.projects),
              )
            } catch {
              // Keep last known projects for this device.
            }
          }),
        )
      } finally {
        projectsRefreshRef.current.delete(key)
      }
    },
    [getServices, stores],
  )
  useEffect(() => {
    refreshDeviceProjectsRef.current = refreshDeviceProjects
  }, [refreshDeviceProjects])

  // Live per-device watch streams: `watchDevice` & `watchAgents` flow through isolated per-device
  // Cordis RPC sub-Contexts (`lib/generated/cordis.ts` + `meshcall/cordis/web`).
  const activatedEncryptedKey = Array.from(activatedEncryptedIds).toSorted().join(",")
  const trustedDevicesKey = Object.keys(deviceTrusts).toSorted().join(",")
  const watchedDevicesKey = devices
    .filter((d) => {
      if (d.presence === "offline") return false
      if (isRemoteEncryptedDevice(d, { isLocalDevice, hasTrust: Boolean(deviceTrusts[d.id]) })) {
        return activatedEncryptedIds.has(d.id) && Boolean(deviceTrusts[d.id])
      }
      return true
    })
    .map((d) => `${d.id}:${d.mode_hint}`)
    .join("|")

  useEffect(() => {
    const svcs = getServices()
    if (!svcs || !tunnelManager || !watchedDevicesKey) return
    const abort = new AbortController()
    const liveWatchDevices = liveSessionWatchDevicesRef.current
    const watched = stores.topology.getSnapshot().devices.filter((d) => {
      if (d.presence === "offline") return false
      const trusts = stores.connection.getSnapshot().deviceTrusts
      const activated = stores.connection.getSnapshot().activatedEncryptedIds
      if (
        isRemoteEncryptedDevice(d, {
          isLocalDevice: (id) => tunnelManager.isLocalDevice(id),
          hasTrust: Boolean(trusts[d.id]),
        })
      ) {
        return activated.has(d.id) && Boolean(trusts[d.id])
      }
      return true
    })

    for (const dev of watched) {
      // 1. AAP session stream (`aap.v1.Sessions/watch`).
      void (async () => {
        const isLocal = Boolean(dev.is_local || tunnelManager.isLocalDevice(dev.id))
        const batcher = createSessionWatchBatcher({
          isLocal,
          onFlushEvents: (batch) => {
            if (abort.signal.aborted) return null
            const effectiveAccountId =
              stores.auth.getSnapshot().activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID
            let cachePayload: { projects: string[]; sessions: SessionSummary[] } | null = null
            svcs.projection.setMergeState((prev) => {
              const next = applyDeviceSessionsWatchEvents(prev, dev.id, batch, (s) =>
                mapAapSessionSummary(s, dev.id),
              )
              if (next === prev) return prev
              const slice = next.byDevice[dev.id]
              if (slice && !isLocal) {
                cachePayload = { projects: slice.projects, sessions: slice.sessions }
              }
              return next
            })

            // Deduplicate new-project cwd refreshes across all upserts in this batch.
            let shouldRefreshProjects = false
            let knownProjects: ProjectRecordView[] | null = null
            let explicitCwds: ReadonlySet<string> | null = null
            let tempCtx: ReturnType<typeof buildTemporarySessionContext> | null = null
            const nowMs = Date.now()
            for (const ev of batch) {
              if (ev.type !== "session_upsert" || !ev.session.cwd) continue
              if (!knownProjects) {
                knownProjects = stores.projection.getSnapshot().deviceProjectsMap[dev.id] ?? []
                explicitCwds = explicitProjectCwdSet(knownProjects)
                tempCtx = buildTemporarySessionContext([dev.id], tunnelManager)
              }
              const resolvedCwd = resolveProjectCwd(ev.session.cwd, {
                deviceId: dev.id,
                agent: ev.session.agent?.id,
                tempContext: tempCtx!,
                explicitManualCwds: explicitCwds!,
              })
              if (resolvedCwd && !knownProjects.some((p) => p.cwd === resolvedCwd)) {
                const cwdKey = `${dev.id}\0${resolvedCwd}`
                const lastAttempt = attemptedProjectCwdsRef.current.get(cwdKey) ?? 0
                if (nowMs - lastAttempt >= PROJECT_CWD_REFRESH_COOLDOWN_MS) {
                  attemptedProjectCwdsRef.current.set(cwdKey, nowMs)
                  shouldRefreshProjects = true
                }
              }
            }
            if (shouldRefreshProjects) void refreshDeviceProjects(dev.id)

            return cachePayload ? { accountId: effectiveAccountId, cachePayload } : null
          },
          onPersistCache: (accountId, payload) => {
            void vault.saveDeviceSessionCache(accountId, dev.id, payload)
          },
        })
        abort.signal.addEventListener("abort", () => batcher.dispose(), { once: true })

        let attempt = 0
        try {
          while (!abort.signal.aborted) {
            const streamStartedAt = Date.now()
            try {
              for await (const ev of tunnelManager.watchDeviceSessions(dev, abort.signal)) {
                if (abort.signal.aborted) return
                if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
                if (ev.type === "sessions_snapshot") liveWatchDevices.add(dev.id)
                batcher.push(ev)
              }
              batcher.flushEvents()
            } catch (err) {
              batcher.flushEvents()
              liveSessionWatchDevicesRef.current.delete(dev.id)
              if (isTerminalWatchError(err)) return
            }
            liveSessionWatchDevicesRef.current.delete(dev.id)
            if (abort.signal.aborted) return
            if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
            attempt++
            const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 30_000), abort.signal)
            if (outcome === "aborted") return
            if (outcome === "woken") attempt = 0
          }
        } finally {
          batcher.dispose()
        }
      })()

      // 2. Live device settings, projects & paired-clients stream via isolated Cordis `rpc:device`.
      void (async () => {
        let attempt = 0
        let sawFirstSnapshot = false
        while (!abort.signal.aborted) {
          if (!stores.topology.getSnapshot().devices.some((d) => d.id === dev.id)) return
          let watchToken!: ReturnType<typeof beginDeviceProjectsWatch>["token"]
          svcs.projection.updateProjectsState((prev) => {
            const started = beginDeviceProjectsWatch(prev, dev.id)
            watchToken = started.token
            return started.state
          })
          const streamStartedAt = Date.now()
          try {
            const deviceCtx = await svcs.connection.ensureDeviceRpcScope(dev)
            if (abort.signal.aborted) return
            const rpcDevice = deviceCtx?.get("rpc:device")
            const stream = rpcDevice
              ? rpcDevice.watch({ signal: abort.signal })
              : tunnelManager.watchDevice(dev, abort.signal)
            for await (const ev of stream) {
              if (abort.signal.aborted) return
              if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
              if ((ev.type === "snapshot" || ev.type === "projects_updated") && ev.projects) {
                svcs.projection.updateProjectsState((prev) =>
                  applyDeviceProjectsWatchEvent(
                    prev,
                    watchToken.accountId,
                    dev.id,
                    ev.projects!,
                    watchToken.accountEpoch,
                    watchToken.deviceGeneration,
                  ),
                )
              }
              if ((ev.type === "snapshot" || ev.type === "settings_updated") && ev.info) {
                const info = ev.info
                deviceInfoCache.patchFromDeviceInfo(tunnelManager, dev.id, info, dev.mode_hint)
                if (ev.type === "settings_updated") {
                  const nextName = info.device_name?.trim() || undefined
                  const nextColor = info.device_color ?? info.settings.device_color ?? null
                  svcs.topology.setCloudDevices((prev) => {
                    let changed = false
                    const next = prev.map((d) => {
                      if (d.id !== dev.id) return d
                      if ((!nextName || d.name === nextName) && (d.color ?? null) === nextColor) return d
                      changed = true
                      return { ...d, ...(nextName ? { name: nextName } : {}), color: nextColor }
                    })
                    return changed ? next : prev
                  })
                  if (tunnelManager.isLocalDevice(dev.id)) void svcs.topology.refreshDesktopState()
                }
                if (!dev.is_local && !dev.is_lan && !isSharedDevice(dev)) {
                  void refreshCloudRelayedPeersRef.current?.(dev.id)
                }
              }
              if ((ev.type === "snapshot" || ev.type === "update_updated") && ev.update) {
                deviceInfoCache.patchRemoteUpdate(tunnelManager, dev.id, ev.update)
              }
              if (ev.type === "snapshot") {
                if (sawFirstSnapshot) deviceInfoCache.bumpPairedClients(tunnelManager, dev.id)
                sawFirstSnapshot = true
              } else if (ev.type === "paired_clients_updated") {
                deviceInfoCache.bumpPairedClients(tunnelManager, dev.id)
              }
            }
          } catch (err) {
            if (isTerminalWatchError(err)) return
          }
          if (abort.signal.aborted) return
          if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
          attempt++
          const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 30_000), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      })()

      // 3. Live agent runtime & scratch_dirs stream via isolated Cordis `rpc:agents`.
      void (async () => {
        let attempt = 0
        while (!abort.signal.aborted) {
          const streamStartedAt = Date.now()
          const byId = new Map<string, AgentsListResponseAgentInfo>()
          try {
            const deviceCtx = await svcs.connection.ensureDeviceRpcScope(dev)
            if (abort.signal.aborted) return
            const rpcAgents = deviceCtx?.get("rpc:agents")
            const stream = rpcAgents
              ? rpcAgents.watch({ signal: abort.signal })
              : tunnelManager.watchAgents(dev, abort.signal)
            for await (const ev of stream) {
              if (abort.signal.aborted) return
              if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
              if (ev.type === "snapshot") {
                byId.clear()
                for (const a of ev.agents ?? []) byId.set(a.agent_id, a)
                deviceInfoCache.syncAgentInfos(tunnelManager, dev.id, Array.from(byId.values()))
              } else if (ev.agent) {
                byId.set(ev.agent.agent_id, ev.agent)
                deviceInfoCache.syncAgentInfos(tunnelManager, dev.id, Array.from(byId.values()))
              }
            }
          } catch (err) {
            if (isTerminalWatchError(err)) return
          }
          if (abort.signal.aborted) return
          if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) attempt = 0
          attempt++
          const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 30_000), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      })()
    }

    return () => {
      abort.abort()
      for (const dev of watched) liveWatchDevices.delete(dev.id)
    }
  }, [getServices, refreshDeviceProjects, stores, tunnelManager, watchedDevicesKey])

  // Fetch persistent projects whenever reachable devices change or an encrypted device is activated.
  const projectFetchKey = `${watchedDevicesKey}::${activatedEncryptedKey}::${trustedDevicesKey}`
  useEffect(() => {
    if (!tunnelManager || !watchedDevicesKey) return
    void refreshDeviceProjects()
  }, [projectFetchKey, refreshDeviceProjects, tunnelManager, watchedDevicesKey])

  const refreshDevices = useCallback(
    async (opts?: { refreshSessions?: boolean }) => {
      const svcs = await awaitServices()
      await svcs.topology.refreshDesktopState()
      const connNow = stores.connection.getSnapshot()
      const tunnels = connNow.tunnelManager
      const acct = stores.auth.getSnapshot().activeAccount
      if (!tunnels) return
      if (!acct) {
        if (stores.projection.getSnapshot().deviceProjectsState.accountId !== OFFLINE_ACCOUNT_ID) return
        const validIds = new Set(stores.topology.getSnapshot().devices.map((d) => d.id))
        svcs.projection.retainDevices(validIds)
        void vault.pruneDeviceSessionCaches(OFFLINE_ACCOUNT_ID, validIds)
        if (opts?.refreshSessions) {
          await refreshSessionsInternal(
            OFFLINE_ACCOUNT_ID,
            null,
            tunnels,
            stores.topology.getSnapshot().devices,
            stores.connection.getSnapshot().deviceTrusts,
          )
        }
        return
      }
      const prevCloudById = new Map(stores.topology.getSnapshot().cloudDevices.map((d) => [d.id, d]))
      await runGuardedCloudDevicesRefresh({
        getScope: () => {
          const authNow = stores.auth.getSnapshot()
          const cNow = stores.connection.getSnapshot()
          const pNow = stores.projection.getSnapshot().deviceProjectsState
          const liveAcctId = authNow.activeAccount?.accountId ?? null
          return {
            control: cNow.controlClient,
            tunnels: cNow.tunnelManager,
            accountId: liveAcctId,
            controlAccountId: cNow.controlClient ? cNow.accountId : null,
            projectsAccountId: pNow.accountId,
            accountEpoch: pNow.accountEpoch,
            authGeneration: liveAcctId ? svcs.auth.getAccountGeneration(liveAcctId) : -1,
          }
        },
        isAuthCurrent: (accountId, capturedGen) => svcs.auth.isAccountGenerationCurrent(accountId, capturedGen),
        onSuccess: async (list, captured) => {
          prevCloudDeviceIdsRef.current = new Set(list.map((d) => d.id))
          const prevCloud = stores.topology.getSnapshot().cloudDevices
          const reconciled = reconcileCloudDeviceList(prevCloud, list)
          if (reconciled !== prevCloud) svcs.topology.setCloudDevices(reconciled)
          svcs.topology.setDevicesLoaded(true)
          svcs.connection.patchMeshStatus({ meshConnected: true, meshError: null })
          const cloudIds = new Set(list.map((d) => d.id))
          const localId = stores.topology.getSnapshot().localConnection?.deviceId
          const liveDevices = stores.topology.getSnapshot().devices
          const lanCombined = liveDevices.filter(
            (d) =>
              d.is_lan &&
              d.id !== localId &&
              !cloudIds.has(d.id) &&
              !(d.lan_cloud_device_id && cloudIds.has(d.lan_cloud_device_id)),
          )
          const combined = localId
            ? [
                ...liveDevices.filter((d) => d.is_local),
                ...reconciled.filter((d) => d.id !== localId),
                ...lanCombined,
              ]
            : [...reconciled, ...lanCombined]
          const validIds = new Set(combined.map((d) => d.id))
          svcs.projection.retainDevices(validIds, {
            accountId: captured.accountId,
            accountEpoch: captured.accountEpoch,
          })
          void vault.pruneDeviceSessionCaches(captured.accountId, validIds)
          const newlyReachable = combined.filter((d) => {
            if (d.presence !== "online") return false
            const prev = prevCloudById.get(d.id)
            return !prev || prev.presence !== "online"
          })
          const trusts = stores.connection.getSnapshot().deviceTrusts
          if (opts?.refreshSessions) {
            await refreshSessionsInternal(captured.accountId, captured.control, captured.tunnels, combined, trusts)
          } else if (newlyReachable.length > 0) {
            await refreshSessionsInternal(captured.accountId, captured.control, captured.tunnels, newlyReachable, trusts)
          }
        },
        onError: (err) => {
          svcs.connection.patchMeshStatus({
            meshConnected: false,
            meshError: err instanceof Error ? err.message : String(err),
          })
        },
      })
    },
    [awaitServices, refreshSessionsInternal, stores],
  )

  const refreshSessions = useCallback(
    async (deviceId?: string) => {
      const svcs = getServices()
      const connNow = stores.connection.getSnapshot()
      if (!svcs || !connNow.tunnelManager) return
      const tunnels = connNow.tunnelManager
      const effectiveAccountId = stores.auth.getSnapshot().activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID
      if (deviceId) {
        const dev = stores.topology.getSnapshot().devices.find((d) => d.id === deviceId)
        if (!dev || dev.presence === "offline") return
        const trusts = connNow.deviceTrusts
        const localE2eeSet = new Set(Object.keys(trusts))
        const isEnc = dev.mode_hint === "encrypted" || localE2eeSet.has(dev.id)
        const canDirect =
          dev.is_local ||
          tunnels.isLocalDevice(dev.id) ||
          !isEnc ||
          (connNow.activatedEncryptedIds.has(dev.id) && localE2eeSet.has(dev.id))
        if (!canDirect) return
        const seq = (directRefreshSeqRef.current.get(dev.id) ?? 0) + 1
        directRefreshSeqRef.current.set(dev.id, seq)
        try {
          const payload = await tunnels.listSessions(dev)
          if (stores.connection.getSnapshot().tunnelManager !== tunnels || directRefreshSeqRef.current.get(dev.id) !== seq) {
            return
          }
          svcs.projection.setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              { source: "client_tunnel", result: { device_id: dev.id, status: "ok", value: payload } },
              localE2eeSet,
            ),
          )
          if (!dev.is_local) void vault.saveDeviceSessionCache(effectiveAccountId, dev.id, payload)
        } catch {
          // Keep current sessions slice for this device if single-device refresh fails transiently.
        }
        return
      }
      await refreshSessionsInternal(
        effectiveAccountId,
        connNow.controlClient,
        tunnels,
        stores.topology.getSnapshot().devices,
        connNow.deviceTrusts,
      )
    },
    [getServices, refreshSessionsInternal, stores],
  )

  const prependLocalSession = useCallback(
    (session: SessionSummary, previewTitle?: string) => {
      getServices()?.projection.prependLocalSession(session, previewTitle)
    },
    [getServices],
  )

  const patchLocalSessionMeta = useCallback(
    (
      deviceId: string,
      sessionId: string,
      patch: Partial<Pick<SessionSummary, "archived" | "pinned" | "unread" | "title">>,
    ) => {
      getServices()?.projection.patchLocalSessionMeta(deviceId, sessionId, patch)
    },
    [getServices],
  )

  const connectEncryptedDeviceInternal = useCallback(
    async (deviceId: string, forceReconnect: boolean) => {
      const svcs = await awaitServices()
      svcs.connection.markEncryptedActivated(deviceId)
      const connNow = stores.connection.getSnapshot()
      const tunnels = connNow.tunnelManager
      const dev = stores.topology.getSnapshot().devices.find((d) => d.id === deviceId)
      const trusts = connNow.deviceTrusts
      if (!tunnels || !dev || dev.presence !== "online" || !trusts[deviceId]) return
      if (!forceReconnect) {
        if (connectingEncryptedRef.current.has(deviceId)) return
        const currentStatus = connNow.encryptedMeshStates[deviceId]?.status
        if (currentStatus === "ready" || currentStatus === "error") return
      }
      if (forceReconnect) {
        await svcs.connection.disposeDeviceRpcScope(deviceId)
        await tunnels.closeDevice(deviceId).catch(() => undefined)
      }
      connectingEncryptedRef.current.add(deviceId)
      svcs.connection.setEncryptedMeshState(deviceId, { status: "connecting" })
      const effectiveAccountId = stores.auth.getSnapshot().activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID
      const localE2eeSet = new Set(Object.keys(trusts))
      let projToken!: ReturnType<typeof beginDeviceProjectsSnapshot>["token"]
      svcs.projection.updateProjectsState((prev) => {
        const started = beginDeviceProjectsSnapshot(prev, dev.id)
        projToken = started.token
        return started.state
      })
      try {
        const [sessionsPayload, projectsRes] = await Promise.all([
          tunnels.listSessions(dev),
          tunnels.listProjects(dev, true),
        ])
        svcs.projection.setMergeState((prev) =>
          applySessionMergeEvent(
            prev,
            { source: "client_tunnel", result: { device_id: dev.id, status: "ok", value: sessionsPayload } },
            localE2eeSet,
          ),
        )
        if (!dev.is_local) void vault.saveDeviceSessionCache(effectiveAccountId, dev.id, sessionsPayload)
        svcs.projection.updateProjectsState((prev) =>
          applyDeviceProjectsSnapshot(prev, projToken, projectsRes.projects),
        )
        svcs.connection.setEncryptedMeshState(deviceId, { status: "ready" })
      } catch (err) {
        const code = err instanceof PairingError ? err.code : "e2e_handshake_failed"
        const message = err instanceof Error ? err.message : String(err)
        svcs.projection.setMergeState((prev) =>
          applySessionMergeEvent(
            prev,
            { source: "client_tunnel", result: { device_id: dev.id, status: "error", error: { code, message } } },
            localE2eeSet,
          ),
        )
        svcs.connection.setEncryptedMeshState(deviceId, { status: "error", error: message })
      } finally {
        connectingEncryptedRef.current.delete(deviceId)
      }
    },
    [awaitServices, stores],
  )
  useEffect(() => {
    connectEncryptedDeviceRef.current = connectEncryptedDeviceInternal
  }, [connectEncryptedDeviceInternal])

  const activateEncryptedDevice = useCallback(
    async (deviceId: string) => connectEncryptedDeviceInternal(deviceId, false),
    [connectEncryptedDeviceInternal],
  )
  const retryEncryptedDevice = useCallback(
    async (deviceId: string) => connectEncryptedDeviceInternal(deviceId, true),
    [connectEncryptedDeviceInternal],
  )

  const findOnlineDevice = useCallback(
    (deviceId: string) => {
      const dev = stores.topology.getSnapshot().devices.find((d) => d.id === deviceId)
      if (!dev) throw new Error("Device not found")
      return dev
    },
    [stores],
  )

  const ensureDeviceProject = useCallback(
    async (deviceId: string, cwd: string, name?: string) => {
      const svcs = await awaitServices()
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      svcs.projection.updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, { kind: "ensure" })
        token = started.token
        return started.state
      })
      const created = await tunnels.ensureProject(dev, cwd, name)
      svcs.projection.updateProjectsState((prev) => commitProjectMutation(prev, { token, project: created }))
      return created
    },
    [awaitServices, findOnlineDevice, stores],
  )

  const updateDeviceProject = useCallback(
    async (
      deviceId: string,
      projectId: string,
      patch: { name?: string; pinned?: boolean; archived?: boolean },
    ) => {
      const svcs = await awaitServices()
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      const effectivePatch =
        patch.archived === true && patch.pinned === undefined ? { ...patch, pinned: false } : patch
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      svcs.projection.updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, {
          kind: "update",
          projectId,
          patch: effectivePatch,
        })
        token = started.token
        return started.state
      })
      try {
        const updated = await tunnels.updateProject(dev, projectId, effectivePatch)
        svcs.projection.updateProjectsState((prev) => commitProjectMutation(prev, { token, project: updated }))
        return updated
      } catch (err) {
        svcs.projection.updateProjectsState((prev) => rollbackProjectMutation(prev, token))
        throw err
      }
    },
    [awaitServices, findOnlineDevice, stores],
  )

  const reorderDeviceProject = useCallback(
    async (deviceId: string, projectId: string, prevId?: string | null, nextId?: string | null) => {
      const svcs = await awaitServices()
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      svcs.projection.updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, { kind: "reorder", projectId })
        token = started.token
        return started.state
      })
      try {
        const updated = await tunnels.reorderProject(dev, projectId, prevId, nextId)
        svcs.projection.updateProjectsState((prev) => commitProjectMutation(prev, { token, project: updated }))
        void refreshDeviceProjects(deviceId)
        return updated
      } catch (err) {
        svcs.projection.updateProjectsState((prev) => rollbackProjectMutation(prev, token))
        throw err
      }
    },
    [awaitServices, findOnlineDevice, refreshDeviceProjects, stores],
  )

  const deleteDeviceProject = useCallback(
    async (deviceId: string, projectId: string) => {
      const svcs = await awaitServices()
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      svcs.projection.updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, { kind: "delete", projectId })
        token = started.token
        return started.state
      })
      try {
        await tunnels.deleteProject(dev, projectId)
        svcs.projection.updateProjectsState((prev) => commitProjectMutation(prev, { token }))
      } catch (err) {
        svcs.projection.updateProjectsState((prev) => rollbackProjectMutation(prev, token))
        throw err
      }
    },
    [awaitServices, findOnlineDevice, stores],
  )

  const reorderDeviceSession = useCallback(
    async (deviceId: string, sessionId: string, prevId?: string | null, nextId?: string | null) => {
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      await tunnels.reorderSession(dev, sessionId, prevId, nextId)
      await refreshSessions(deviceId)
    },
    [findOnlineDevice, refreshSessions, stores],
  )

  const setDeviceSessionHidden = useCallback(
    async (
      deviceId: string,
      sessionId: string,
      hidden: boolean,
      opts?: { unpin?: boolean },
    ): Promise<{ unhidParentProject?: ProjectRecordView }> => {
      const svcs = await awaitServices()
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      const currentSession = stores.projection
        .getSnapshot()
        .mergeState.byDevice[deviceId]?.sessions.find((s) => s.id === sessionId)
      svcs.projection.patchLocalSessionMeta(deviceId, sessionId, {
        archived: hidden,
        ...(hidden ? { pinned: false } : {}),
      })
      try {
        await tunnels.setSessionHidden(dev, sessionId, hidden, {
          unpin: hidden && Boolean(opts?.unpin || currentSession?.pinned),
        })
        let unhidParentProject: ProjectRecordView | undefined
        if (!hidden && currentSession) {
          const hiddenParent = findHiddenParentProject(
            deviceId,
            currentSession,
            stores.projection.getSnapshot().deviceProjectsMap[deviceId] ?? [],
            buildTemporarySessionContext([deviceId], tunnels),
          )
          if (hiddenParent) {
            unhidParentProject = await updateDeviceProject(deviceId, hiddenParent.id, { archived: false })
          }
        }
        return { ...(unhidParentProject ? { unhidParentProject } : {}) }
      } catch (err) {
        void refreshSessions(deviceId)
        throw err
      }
    },
    [awaitServices, findOnlineDevice, refreshSessions, stores, updateDeviceProject],
  )

  const signInLocal = useCallback(
    async (params: { serverUrl: string; email: string; password: string }) => {
      const svcs = await awaitServices()
      await svcs.auth.signInLocal(params)
    },
    [awaitServices],
  )

  const registerLocal = useCallback(
    async (params: {
      serverUrl: string
      email: string
      password: string
      displayName: string
      setupToken?: string
    }) => {
      const svcs = await awaitServices()
      await svcs.auth.registerLocal(params)
    },
    [awaitServices],
  )

  const saveOidcAccount = useCallback(
    async (session: StoredAccountSession) => {
      const svcs = await awaitServices()
      await svcs.auth.saveOidcAccount(session)
    },
    [awaitServices],
  )

  const switchAccount = useCallback(
    async (accountId: string) => {
      const svcs = await awaitServices()
      await svcs.auth.switchAccount(accountId)
    },
    [awaitServices],
  )

  const signOutAccount = useCallback(
    async (accountId?: string) => {
      const svcs = await awaitServices()
      const topo = stores.topology.getSnapshot()
      await svcs.auth.signOutAccount(accountId, {
        desktopActiveProfileId: topo.desktopState?.status?.active_profile_id ?? null,
        beforeDesktopLogout: async () => {
          const localId = stores.topology.getSnapshot().localConnection?.deviceId
          if (localId) {
            await svcs.connection.disposeDeviceRpcScope(localId)
            await stores.connection.getSnapshot().tunnelManager?.closeDevice(localId).catch(() => undefined)
          }
        },
        afterDesktopLogout: async () => {
          await svcs.topology.refreshDesktopState()
        },
      })
    },
    [awaitServices, stores],
  )

  const signOutAllAccounts = useCallback(async () => {
    const svcs = await awaitServices()
    const topo = stores.topology.getSnapshot()
    await svcs.auth.signOutAllAccounts({
      desktopLoggedIn: Boolean(topo.desktopState?.status?.logged_in),
      desktopActiveProfileId: topo.desktopState?.status?.active_profile_id ?? null,
      beforeDesktopLogout: async () => {
        const localId = stores.topology.getSnapshot().localConnection?.deviceId
        if (localId) {
          await svcs.connection.disposeDeviceRpcScope(localId)
          await stores.connection.getSnapshot().tunnelManager?.closeDevice(localId).catch(() => undefined)
        }
      },
      afterDesktopLogout: async () => {
        await svcs.topology.refreshDesktopState()
      },
    })
  }, [awaitServices, stores])

  const startSasPairing = useCallback(
    async (deviceId: string, clientLabel?: string): Promise<SasPairingRequest> => {
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!tunnels) throw new Error("Not signed in")
      const device = stores.topology.getSnapshot().devices.find((d) => d.id === deviceId)
      if (!device) throw new PairingError("device_offline", "Unknown device")
      const label =
        clientLabel?.trim() ||
        (desktopMode
          ? stores.topology.getSnapshot().desktopState?.status?.device_name || "Agents Anywhere Desktop"
          : typeof navigator !== "undefined"
            ? formatClientLabel(navigator.userAgent)
            : "Web Browser")
      return tunnels.startSasPairing(device, label)
    },
    [desktopMode, stores],
  )

  const pollSasPairingStatus = useCallback(
    async (deviceId: string, pairingId: string) => {
      const tunnels = stores.connection.getSnapshot().tunnelManager
      if (!tunnels) throw new Error("Not signed in")
      return tunnels.pollSasPairingStatus(deviceId, pairingId)
    },
    [stores],
  )

  const completeSasPairing = useCallback(
    async (params: { deviceId: string; devicePub: string; deviceNameHint?: string }) => {
      const svcs = await awaitServices()
      const tunnels = stores.connection.getSnapshot().tunnelManager
      const acct = stores.auth.getSnapshot().activeAccount
      if (!tunnels || !acct) throw new Error("Not signed in")
      const res = await tunnels.completeSasPairing(params)
      const updatedTrusts = await vault.listDeviceTrusts(acct.accountId)
      const map: Record<string, ClientDeviceTrustRecord> = {}
      for (const t of updatedTrusts) map[t.device_id] = t
      svcs.connection.setDeviceTrusts(map)
      void connectEncryptedDeviceInternal(params.deviceId, true)
      return { deviceId: res.deviceId }
    },
    [awaitServices, connectEncryptedDeviceInternal, stores],
  )

  const removeLocalDeviceTrust = useCallback(
    async (deviceId: string) => {
      const svcs = await awaitServices()
      const effectiveAccountId = stores.auth.getSnapshot().activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID
      const tunnels = stores.connection.getSnapshot().tunnelManager
      svcs.projection.removeDevice(deviceId)
      await svcs.connection.disposeDeviceRpcScope(deviceId)
      await tunnels?.closeDevice(deviceId)
      if (tunnels) deviceInfoCache.clear(tunnels, deviceId)
      await vault.removeDeviceTrust(effectiveAccountId, deviceId)
      await vault.deleteDeviceSessionCache(effectiveAccountId, deviceId)
      const nextTrusts = { ...stores.connection.getSnapshot().deviceTrusts }
      delete nextTrusts[deviceId]
      svcs.connection.setDeviceTrusts(nextTrusts)
      svcs.connection.unmarkEncryptedActivated(deviceId)
      connectingEncryptedRef.current.delete(deviceId)
      svcs.connection.setEncryptedMeshState(deviceId, null)
    },
    [awaitServices, stores],
  )

  const clearRevokedRepairDevice = useCallback(() => {
    getServices()?.connection.setRevokedRepairDevice(null)
  }, [getServices])

  useEffect(() => {
    const svcs = getServices()
    if (!svcs || !tunnelManager) return
    return tunnelManager.onClientRevoked((deviceId) => {
      if (revokingDeviceIdsRef.current.has(deviceId)) return
      if (tunnelManager.isLocalDevice(deviceId)) return
      if (!stores.connection.getSnapshot().deviceTrusts[deviceId]) return
      const dev = stores.topology.getSnapshot().devices.find((d) => d.id === deviceId)
      if (dev && dev.mode_hint === "normal") return
      revokingDeviceIdsRef.current.add(deviceId)
      void (async () => {
        try {
          await removeLocalDeviceTrust(deviceId)
          svcs.connection.setRevokedRepairDevice({ id: deviceId, name: dev?.name ?? deviceId })
        } finally {
          revokingDeviceIdsRef.current.delete(deviceId)
        }
      })()
    })
  }, [getServices, removeLocalDeviceTrust, stores, tunnelManager])

  const normalModeDowngradeDevices = useMemo(
    () =>
      devices.filter(
        (d) => !d.is_local && !isLocalDevice(d.id) && d.mode_hint === "normal" && Boolean(deviceTrusts[d.id]),
      ),
    [deviceTrusts, devices, isLocalDevice],
  )

  const confirmNormalModeFallback = useCallback(
    async (deviceId: string) => {
      await removeLocalDeviceTrust(deviceId)
      await refreshSessions(deviceId)
      void refreshDeviceProjects(deviceId)
    },
    [refreshDeviceProjects, refreshSessions, removeLocalDeviceTrust],
  )

  const updatePreferences = useCallback(
    async (patch: Partial<UserPreferences>) => {
      const svcs = await awaitServices()
      return svcs.auth.updatePreferences(patch)
    },
    [awaitServices],
  )

  const setOrchesEnabled = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(enabled ? { orchesEnabled: true } : { orchesEnabled: false, assistantPrimary: false })
    },
    [updatePreferences],
  )

  const setOrchesAssistantEnabled = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(
        enabled
          ? { orchesEnabled: true, orchesAssistantEnabled: true }
          : { orchesAssistantEnabled: false, assistantPrimary: false },
      )
    },
    [updatePreferences],
  )

  const setAssistantPrimary = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(
        enabled
          ? { orchesEnabled: true, orchesAssistantEnabled: true, assistantPrimary: true }
          : { assistantPrimary: false },
      )
    },
    [updatePreferences],
  )

  const updateDeviceAppearance = useCallback(
    async (deviceId: string, patch: { name?: string; color?: string | null }) => {
      const svcs = await awaitServices()
      const cleanedName = patch.name !== undefined ? patch.name.trim() : undefined
      const nextColor = patch.color !== undefined ? patch.color?.trim().toLowerCase() || null : undefined
      if (cleanedName === "" && nextColor === undefined) return

      const target = stores.topology.getSnapshot().devices.find((d) => d.id === deviceId) ?? null
      const local = Boolean(target?.is_local || isLocalDevice(deviceId))
      const lan = Boolean(target?.is_lan)
      const connNow = stores.connection.getSnapshot()
      const tunnels = connNow.tunnelManager
      const control = connNow.controlClient

      if (nextColor !== undefined) {
        const nextMap = { ...(stores.auth.getSnapshot().preferences.deviceColors ?? {}) }
        if (nextColor) nextMap[deviceId] = nextColor
        else delete nextMap[deviceId]
        void svcs.auth.updatePreferences({ deviceColors: nextMap })
      }
      svcs.topology.patchOptimisticAppearance(deviceId, {
        ...(cleanedName ? { name: cleanedName } : {}),
        ...(nextColor !== undefined ? { color: nextColor } : {}),
      })
      if (tunnels) {
        deviceInfoCache.patchAppearance(tunnels, deviceId, {
          ...(cleanedName ? { name: cleanedName } : {}),
          ...(nextColor !== undefined ? { color: nextColor } : {}),
        })
      }
      if (cleanedName) {
        const existingTrust = connNow.deviceTrusts[deviceId]
        const acctId = stores.auth.getSnapshot().activeAccount?.accountId
        if (existingTrust && existingTrust.device_name_hint !== cleanedName) {
          const updatedTrust: ClientDeviceTrustRecord = { ...existingTrust, device_name_hint: cleanedName }
          svcs.connection.setDeviceTrusts({ ...connNow.deviceTrusts, [deviceId]: updatedTrust })
          if (acctId) void vault.saveDeviceTrust(acctId, updatedTrust).catch(() => undefined)
        }
      }

      let persistedToDevice = false
      const canUseTunnel = Boolean(
        tunnels &&
          target &&
          target.presence === "online" &&
          (local ||
            !isRemoteEncryptedDevice(target, {
              isLocalDevice: (id) => tunnels.isLocalDevice(id),
              hasTrust: Boolean(connNow.deviceTrusts[target.id]),
            }) ||
            Boolean(connNow.deviceTrusts[target.id])),
      )

      if (canUseTunnel && tunnels && target) {
        const updated = await tunnels.updateDeviceSettings(target, {
          ...(cleanedName ? { device_name: cleanedName } : {}),
          ...(nextColor !== undefined ? { device_color: nextColor } : {}),
        })
        deviceInfoCache.patchSettings(tunnels, deviceId, updated)
        persistedToDevice = true
      }

      const shouldSyncCloud = Boolean(
        !lan && control && (!local || stores.topology.getSnapshot().desktopState?.status?.mode),
      )
      if (shouldSyncCloud && control) {
        if (cleanedName) {
          try {
            await control.renameDevice(deviceId, cleanedName)
          } catch (err) {
            if (!persistedToDevice) throw err
          }
        }
        if (nextColor !== undefined) {
          try {
            await control.setDeviceColor(deviceId, nextColor)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            const unsupportedOnOlderServer = /method_not_found|not_found|unknown method/i.test(msg)
            if (!persistedToDevice && !unsupportedOnOlderServer) throw err
          }
        }
      } else if (!persistedToDevice && cleanedName) {
        throw new Error("Device is offline")
      }

      if (local) await svcs.topology.refreshDesktopState()
      if (lan) await svcs.topology.refreshLanPeers()
      if (shouldSyncCloud) await refreshDevices({ refreshSessions: false })
    },
    [awaitServices, isLocalDevice, refreshDevices, stores],
  )

  const resetBrowserVault = useCallback(async () => {
    const svcs = await awaitServices()
    const authNow = stores.auth.getSnapshot()
    const connNow = stores.connection.getSnapshot()
    const effectiveAccountId = authNow.activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID
    const trustIds = Object.keys(connNow.deviceTrusts)
    await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: authNow.accounts,
      remainingAccounts: [],
      clientId: authNow.clientIdentity?.clientId ?? null,
      clearLocalPref: false,
    }).catch(() => undefined)
    await connNow.tunnelManager?.closeAll()
    await svcs.auth.regenerateClientIdentity()
    for (const devId of trustIds) {
      await vault.deleteDeviceSessionCache(effectiveAccountId, devId)
      svcs.projection.removeDevice(devId)
    }
    svcs.connection.resetEncryptedTracking()
    connectingEncryptedRef.current.clear()
  }, [awaitServices, stores])

  const retryMesh = useCallback(() => {
    getServices()?.connection.patchMeshStatus({ meshError: null })
    emitNetworkWake()
    void refreshDevices({ refreshSessions: true })
  }, [getServices, refreshDevices])

  const value = useMemo<WorkbenchContextValue>(
    () => ({
      ready,
      accounts: allAccounts,
      activeAccount,
      clientIdentity,
      preferences,
      desktopState,
      isLocalDevice,
      refreshDesktopState,
      lanPeers,
      refreshLanPeers,
      refreshCloudRelayedPeers,
      devices,
      devicesLoaded,
      deviceTrusts,
      encryptedMeshStates,
      activateEncryptedDevice,
      retryEncryptedDevice,
      mergeState,
      sessions,
      projects,
      deviceProjectsMap,
      controlClient,
      tunnelManager,
      meshConnected,
      meshReconnecting,
      meshReconnectAttempt,
      meshError,
      retryMesh,
      getFreshAccessToken,
      refreshAccountProfile,
      signInLocal,
      registerLocal,
      saveOidcAccount,
      switchAccount,
      signOutAccount,
      signOutAllAccounts,
      refreshDevices,
      refreshSessions,
      prependLocalSession,
      patchLocalSessionMeta,
      refreshDeviceProjects,
      ensureDeviceProject,
      updateDeviceProject,
      reorderDeviceProject,
      deleteDeviceProject,
      reorderDeviceSession,
      setDeviceSessionHidden,
      startSasPairing,
      pollSasPairingStatus,
      completeSasPairing,
      removeLocalDeviceTrust,
      revokedRepairDevice,
      clearRevokedRepairDevice,
      remoteLogoutPromptSeq,
      normalModeDowngradeDevices,
      confirmNormalModeFallback,
      setOrchesEnabled,
      setOrchesAssistantEnabled,
      setAssistantPrimary,
      updatePreferences,
      updateDeviceAppearance,
      resetBrowserVault,
    }),
    [
      ready,
      allAccounts,
      activeAccount,
      clientIdentity,
      preferences,
      desktopState,
      isLocalDevice,
      refreshDesktopState,
      lanPeers,
      refreshLanPeers,
      refreshCloudRelayedPeers,
      devices,
      devicesLoaded,
      deviceTrusts,
      encryptedMeshStates,
      activateEncryptedDevice,
      retryEncryptedDevice,
      mergeState,
      sessions,
      projects,
      deviceProjectsMap,
      controlClient,
      tunnelManager,
      meshConnected,
      meshReconnecting,
      meshReconnectAttempt,
      meshError,
      retryMesh,
      getFreshAccessToken,
      refreshAccountProfile,
      signInLocal,
      registerLocal,
      saveOidcAccount,
      switchAccount,
      signOutAccount,
      signOutAllAccounts,
      refreshDevices,
      refreshSessions,
      prependLocalSession,
      patchLocalSessionMeta,
      refreshDeviceProjects,
      ensureDeviceProject,
      updateDeviceProject,
      reorderDeviceProject,
      deleteDeviceProject,
      reorderDeviceSession,
      setDeviceSessionHidden,
      startSasPairing,
      pollSasPairingStatus,
      completeSasPairing,
      removeLocalDeviceTrust,
      revokedRepairDevice,
      clearRevokedRepairDevice,
      remoteLogoutPromptSeq,
      normalModeDowngradeDevices,
      confirmNormalModeFallback,
      setOrchesEnabled,
      setOrchesAssistantEnabled,
      setAssistantPrimary,
      updatePreferences,
      updateDeviceAppearance,
      resetBrowserVault,
    ],
  )

  return (
    <WorkbenchDomainStoresContext.Provider value={stores}>
      <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>
    </WorkbenchDomainStoresContext.Provider>
  )
}
