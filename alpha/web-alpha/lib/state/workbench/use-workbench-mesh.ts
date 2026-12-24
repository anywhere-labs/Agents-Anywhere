"use client"

/**
 * Control-plane Mesh lifecycle (`ControlPlaneClient` + `DeviceTunnelManager`), `watchDevices`
 * stream with backoff/wake recovery, coalesced session fan-out (`refreshSessions`), guarded
 * `refreshDevices`, and LAN/local tunnel wiring.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"

import { threadMemory } from "@/components/conversation/virtual"
import { ControlApiError } from "@/lib/api/control-http"
import { clearAttachmentPreviews } from "@/lib/attachments/previews"
import type { AccountSessionGuard } from "@/lib/auth/account-session-guard"
import { SessionExpiredError } from "@/lib/auth/session"
import { ControlPlaneClient } from "@/lib/mesh/control-client"
import {
  DeviceTunnelManager,
  type LanRelayedPeerInfo,
  type TunnelDeviceTarget,
} from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import {
  applySessionMergeEvent,
  createSessionMergeState,
  removeDeviceSessions,
  retainDeviceSessions,
  type SessionMergeState,
} from "@/lib/mesh/session-merge"
import {
  getDesktopBridge,
  type DesktopLocalConnection,
  type DesktopStateSnapshot,
  type LanPeerInfo,
} from "@/lib/platform/desktop"
import {
  emitNetworkWake,
  jitteredBackoffMs,
  sleepAbortableWithWake,
} from "@/lib/platform/network-wake"
import {
  vault,
  type ClientIdentityRecord,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import {
  classifyDeviceUpsertTransition,
  mergeCloudDeviceUpsert,
  reconcileCloudDeviceList,
  reconcileDeviceColorPreferences,
  runGuardedCloudDevicesRefresh,
} from "@/lib/workbench/device-sync"
import {
  removeDeviceProjects,
  resetDeviceProjectsAccount,
  retainDeviceProjects,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
import type { SidebarOrderSyncCoordinator } from "@/lib/workbench/sidebar-order-sync"
import type {
  ClientDeviceTrustRecord,
  DeviceRecord,
  UserView,
} from "@/lib/types/v3"

import type { EncryptedMeshState } from "@/lib/state/workbench-context"
import {
  OFFLINE_ACCOUNT_ID,
  useIsomorphicLayoutEffect,
  VISIBILITY_PROJECTS_REFRESH_COOLDOWN_MS,
} from "./helpers"

export interface UseWorkbenchMeshOptions {
  ready: boolean
  desktopMode: boolean
  activeAccount: StoredAccountSession | null
  clientIdentity: ClientIdentityRecord | null
  devices: DeviceRecord[]
  lanPeers: LanPeerInfo[]
  localDevice: DeviceRecord | null
  controlClient: ControlPlaneClient | null
  setControlClient: Dispatch<SetStateAction<ControlPlaneClient | null>>
  tunnelManager: DeviceTunnelManager | null
  setTunnelManager: Dispatch<SetStateAction<DeviceTunnelManager | null>>
  controlRef: MutableRefObject<ControlPlaneClient | null>
  controlAccountIdRef: MutableRefObject<string | null>
  tunnelsRef: MutableRefObject<DeviceTunnelManager | null>
  localConnRef: MutableRefObject<DesktopLocalConnection | null>
  activeAccountRef: MutableRefObject<StoredAccountSession | null>
  devicesRef: MutableRefObject<DeviceRecord[]>
  cloudDevicesRef: MutableRefObject<DeviceRecord[]>
  prevCloudDeviceIdsRef: MutableRefObject<Set<string>>
  preferencesRef: MutableRefObject<UserPreferences>
  deviceTrustsRef: MutableRefObject<Record<string, ClientDeviceTrustRecord>>
  activatedEncryptedRef: MutableRefObject<Set<string>>
  encryptedMeshStatesRef: MutableRefObject<Record<string, EncryptedMeshState>>
  connectingEncryptedRef: MutableRefObject<Set<string>>
  directRefreshSeqRef: MutableRefObject<Map<string, number>>
  liveSessionWatchDevicesRef: MutableRefObject<Set<string>>
  attemptedProjectCwdsRef: MutableRefObject<Map<string, number>>
  projectsStateRef: MutableRefObject<DeviceProjectsState>
  sidebarOrderSyncRef: MutableRefObject<SidebarOrderSyncCoordinator>
  accountGuardRef: MutableRefObject<AccountSessionGuard>
  connectEncryptedDeviceRef: MutableRefObject<((deviceId: string, forceReconnect: boolean) => Promise<void>) | null>
  refreshDeviceProjectsRef: MutableRefObject<((deviceId?: string) => Promise<void>) | null>
  setCloudDevices: Dispatch<SetStateAction<DeviceRecord[]>>
  setCloudRelayedPeersByHost: Dispatch<SetStateAction<Record<string, LanRelayedPeerInfo[]>>>
  setDeviceTrusts: Dispatch<SetStateAction<Record<string, ClientDeviceTrustRecord>>>
  setMergeState: Dispatch<SetStateAction<SessionMergeState>>
  setActivatedEncryptedIds: Dispatch<SetStateAction<Set<string>>>
  setEncryptedMeshStates: Dispatch<SetStateAction<Record<string, EncryptedMeshState>>>
  setDesktopState: Dispatch<SetStateAction<DesktopStateSnapshot | null>>
  setPreferences: Dispatch<SetStateAction<UserPreferences>>
  updateEncryptedMeshState: (deviceId: string, next: EncryptedMeshState | null) => void
  updateProjectsState: (updater: (prev: DeviceProjectsState) => DeviceProjectsState) => DeviceProjectsState
  getFreshAccessToken: () => Promise<string>
  refreshAccountProfile: (force?: boolean) => Promise<UserView | null>
  expireSession: (session: StoredAccountSession) => Promise<void>
  refreshDesktopState: () => Promise<void>
}

export function useWorkbenchMesh({
  ready,
  desktopMode,
  activeAccount,
  clientIdentity,
  devices,
  lanPeers,
  localDevice,
  setControlClient,
  tunnelManager,
  setTunnelManager,
  controlRef,
  controlAccountIdRef,
  tunnelsRef,
  localConnRef,
  activeAccountRef,
  devicesRef,
  cloudDevicesRef,
  prevCloudDeviceIdsRef,
  preferencesRef,
  deviceTrustsRef,
  activatedEncryptedRef,
  encryptedMeshStatesRef,
  connectingEncryptedRef,
  directRefreshSeqRef,
  liveSessionWatchDevicesRef,
  attemptedProjectCwdsRef,
  projectsStateRef,
  sidebarOrderSyncRef,
  accountGuardRef,
  connectEncryptedDeviceRef,
  refreshDeviceProjectsRef,
  setCloudDevices,
  setCloudRelayedPeersByHost,
  setDeviceTrusts,
  setMergeState,
  setActivatedEncryptedIds,
  setEncryptedMeshStates,
  setDesktopState,
  setPreferences,
  updateEncryptedMeshState,
  updateProjectsState,
  getFreshAccessToken,
  refreshAccountProfile,
  expireSession,
  refreshDesktopState,
}: UseWorkbenchMeshOptions) {
  const [devicesLoaded, setDevicesLoaded] = useState(false)
  const [meshConnected, setMeshConnected] = useState(false)
  const [meshReconnecting, setMeshReconnecting] = useState(false)
  const [meshReconnectAttempt, setMeshReconnectAttempt] = useState(0)
  const [meshError, setMeshError] = useState<string | null>(null)

  /** One session refresh at a time; a refresh asked for while one runs is folded into a single rerun. */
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
  /** The device list a `watch_devices` snapshot last carried; identical snapshots do not refresh sessions. */
  const deviceSnapshotKeyRef = useRef("")
  const lastVisibilityProjectsRefreshRef = useRef(0)

  const refreshSessionsOnce = useCallback(
    async (
      accountId: string,
      control: ControlPlaneClient | null,
      tunnels: DeviceTunnelManager,
      deviceList: DeviceRecord[],
      trusts: Record<string, ClientDeviceTrustRecord>,
      signal?: AbortSignal
    ) => {
      const isCurrent = () =>
        !signal?.aborted &&
        tunnelsRef.current === tunnels &&
        (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) === accountId
      if (!isCurrent()) return
      const localE2eeSet = new Set(Object.keys(trusts))
      const directDevices = deviceList.filter((d) => {
        if (d.is_local || d.is_lan || tunnels.isLocalDevice(d.id)) return true
        const isEnc = d.mode_hint === "encrypted" || localE2eeSet.has(d.id)
        return isEnc && activatedEncryptedRef.current.has(d.id) && localE2eeSet.has(d.id)
      })

      const controlTask = control
        ? (async () => {
            try {
              for await (const res of control.listSessionsStream(undefined, signal)) {
                if (!isCurrent()) return
                if (tunnels.isLocalDevice(res.device_id)) continue
                if (liveSessionWatchDevicesRef.current.has(res.device_id)) continue
                setMergeState((prev) =>
                  applySessionMergeEvent(prev, { source: "control_plane", result: res }, localE2eeSet)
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
                  setMergeState((prev) =>
                    applySessionMergeEvent(
                      prev,
                      { source: "control_plane", result: res },
                      localE2eeSet
                    )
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
          setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              {
                source: "client_tunnel",
                result: { device_id: dev.id, status: "offline" },
              },
              localE2eeSet
            )
          )
          return
        }
        const seq = (directRefreshSeqRef.current.get(dev.id) ?? 0) + 1
        directRefreshSeqRef.current.set(dev.id, seq)
        try {
          const payload = await tunnels.listSessions(dev)
          if (!isCurrent() || directRefreshSeqRef.current.get(dev.id) !== seq) return
          setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              {
                source: "client_tunnel",
                result: { device_id: dev.id, status: "ok", value: payload },
              },
              localE2eeSet
            )
          )
          if (!dev.is_local) {
            void vault.saveDeviceSessionCache(accountId, dev.id, payload)
          }
        } catch (err) {
          if (!isCurrent() || directRefreshSeqRef.current.get(dev.id) !== seq) return
          const code = err instanceof PairingError ? err.code : "e2e_handshake_failed"
          const message = err instanceof Error ? err.message : String(err)
          setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              {
                source: "client_tunnel",
                result: {
                  device_id: dev.id,
                  status: "error",
                  error: { code, message },
                },
              },
              localE2eeSet
            )
          )
        }
      })

      await Promise.all([controlTask, ...directTasks])
    },
    [
      activatedEncryptedRef,
      activeAccountRef,
      directRefreshSeqRef,
      liveSessionWatchDevicesRef,
      setMergeState,
      tunnelsRef,
    ]
  )

  /**
   * Session refresh entry point. Device snapshots arrive often (and can overlap), so calls are coalesced: while one
   * refresh runs, further calls only mark one rerun — with the latest device list — instead of piling up requests.
   */
  const refreshSessionsInternal = useCallback(
    async (
      accountId: string,
      control: ControlPlaneClient | null,
      tunnels: DeviceTunnelManager,
      deviceList: DeviceRecord[],
      trusts: Record<string, ClientDeviceTrustRecord>,
      signal?: AbortSignal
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
            next.signal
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
    [refreshSessionsOnce]
  )

  const currentAccountId = activeAccount?.accountId ?? null

  useEffect(() => {
    const abort = new AbortController()
    if (!ready || !clientIdentity || (!activeAccount && !desktopMode)) {
      sidebarOrderSyncRef.current.reset()
      updateProjectsState((prev) => resetDeviceProjectsAccount(prev, OFFLINE_ACCOUNT_ID))
      queueMicrotask(() => {
        if (abort.signal.aborted) return
        setCloudDevices([])
        setCloudRelayedPeersByHost({})
        prevCloudDeviceIdsRef.current = new Set()
        setDevicesLoaded(ready && !activeAccount && !desktopMode)
        setDeviceTrusts({})
        setMergeState(createSessionMergeState())
        activatedEncryptedRef.current = new Set()
        setActivatedEncryptedIds(new Set())
        encryptedMeshStatesRef.current = {}
        setEncryptedMeshStates({})
        connectingEncryptedRef.current.clear()
        directRefreshSeqRef.current.clear()
        liveSessionWatchDevicesRef.current.clear()
        attemptedProjectCwdsRef.current.clear()
        deviceSnapshotKeyRef.current = ""
        setMeshConnected(false)
        setMeshReconnecting(false)
        setMeshReconnectAttempt(0)
        setMeshError(null)
        clearAttachmentPreviews()
        threadMemory.reset()
        void controlRef.current?.close()
        void tunnelsRef.current?.closeAll()
        controlRef.current = null
        controlAccountIdRef.current = null
        tunnelsRef.current = null
        setControlClient(null)
        setTunnelManager(null)
      })
      return () => {
        abort.abort()
      }
    }

    const acct = activeAccount
    const effectiveAccountId = acct?.accountId ?? OFFLINE_ACCOUNT_ID
    if (projectsStateRef.current.accountId !== effectiveAccountId) {
      // Preserve local device's cached projects when transitioning to offline Desktop for the same machine,
      // while resetting account scope so snapshots from the prior cloud account can never land here.
      sidebarOrderSyncRef.current.reset()
      updateProjectsState((prev) =>
        resetDeviceProjectsAccount(prev, effectiveAccountId, {
          preserveDeviceId: !acct ? localConnRef.current?.deviceId : null,
        })
      )
    }
    const control = acct
      ? new ControlPlaneClient({
          serverUrl: acct.serverUrl,
          getAccessToken: getFreshAccessToken,
          clientId: clientIdentity.clientId,
        })
      : null

    const localProvider = desktopMode
      ? {
          getConnection: () => localConnRef.current,
          refreshConnection: async () => {
            const bridge = getDesktopBridge()
            if (!bridge) return null
            const fresh = await bridge.connector.refreshLocalConnection()
            localConnRef.current = fresh
            setDesktopState((prev) => (prev ? { ...prev, localConnection: fresh } : prev))
            return fresh
          },
        }
      : undefined

    const tunnels = new DeviceTunnelManager(
      effectiveAccountId,
      control,
      localProvider,
      undefined,
      () => activeAccountRef.current?.user.display_name ?? null
    )
    controlRef.current = control
    controlAccountIdRef.current = acct?.accountId ?? null
    tunnelsRef.current = tunnels
    queueMicrotask(() => {
      if (abort.signal.aborted) return
      setDevicesLoaded(!acct)
      prevCloudDeviceIdsRef.current = new Set()
      activatedEncryptedRef.current = new Set()
      setActivatedEncryptedIds(new Set())
      encryptedMeshStatesRef.current = {}
      setEncryptedMeshStates({})
      connectingEncryptedRef.current.clear()
      setControlClient(control)
      setTunnelManager(tunnels)
    })

    ;(async () => {
      const [trustList, cachedSessions] = await Promise.all([
        vault.listDeviceTrusts(effectiveAccountId),
        vault.getDeviceSessionCache(effectiveAccountId),
      ])
      if (abort.signal.aborted) return
      const trustMap: Record<string, ClientDeviceTrustRecord> = {}
      for (const item of trustList) trustMap[item.device_id] = item
      setDeviceTrusts(trustMap)
      deviceTrustsRef.current = trustMap
      // Skip remote encrypted device caches on cold boot until the user explicitly opens that device's Mesh.
      const initialCache: Record<string, (typeof cachedSessions)[string]> = {}
      const localIdNow = localConnRef.current?.deviceId
      for (const [devId, payload] of Object.entries(cachedSessions)) {
        const isLocalNow = Boolean(localIdNow && devId === localIdNow)
        if (!acct && localIdNow && !isLocalNow) continue
        if (!isLocalNow && trustMap[devId]) continue
        initialCache[devId] = payload
      }
      setMergeState(createSessionMergeState(initialCache))

      // If offline Desktop (no cloud account), clear stale cloud state and hydrate local device sessions immediately.
      if (!acct || !control) {
        setCloudDevices([])
        setCloudRelayedPeersByHost({})
        prevCloudDeviceIdsRef.current = new Set()
        setDevicesLoaded(true)
        deviceSnapshotKeyRef.current = ""
        setMeshConnected(Boolean(localConnRef.current))
        setMeshError(null)
        updateProjectsState((prev) =>
          retainDeviceProjects(prev, localIdNow ? new Set([localIdNow]) : new Set())
        )
        if (localIdNow) {
          void vault.pruneDeviceSessionCaches(effectiveAccountId, [localIdNow])
        }
        const localOnlyDevices = devicesRef.current.filter(
          (d) => d.is_local || (localIdNow && d.id === localIdNow)
        )
        if (localOnlyDevices.length > 0) {
          void refreshSessionsInternal(
            effectiveAccountId,
            null,
            tunnels,
            localOnlyDevices,
            trustMap,
            abort.signal
          )
        }
        return
      }

      // Refresh user profile (including upstream OIDC avatar) & live entitlements on mount and when returning to the tab.
      await refreshAccountProfile(true)
      if (abort.signal.aborted) return
      const syncDeviceTrustHintsAndAppearance = (list: readonly DeviceRecord[]) => {
        let trustsNext: Record<string, ClientDeviceTrustRecord> | null = null
        for (const dev of list) {
          deviceInfoCache.patchAppearance(tunnels, dev.id, {
            name: dev.name,
            ...(dev.color !== undefined ? { color: dev.color } : {}),
          })
          const trust = deviceTrustsRef.current[dev.id]
          if (trust && dev.name && trust.device_name_hint !== dev.name) {
            const updatedTrust: ClientDeviceTrustRecord = { ...trust, device_name_hint: dev.name }
            if (!trustsNext) trustsNext = { ...deviceTrustsRef.current }
            trustsNext[dev.id] = updatedTrust
            void vault.saveDeviceTrust(acct.accountId, updatedTrust).catch(() => undefined)
          }
        }
        if (trustsNext) {
          deviceTrustsRef.current = trustsNext
          setDeviceTrusts(trustsNext)
        }
        const nextColors = reconcileDeviceColorPreferences(preferencesRef.current.deviceColors, list)
        if (nextColors) {
          void vault
            .updatePreferences({ deviceColors: nextColors })
            .then((updated) => {
              preferencesRef.current = updated
              setPreferences(updated)
            })
            .catch(() => undefined)
        }
      }

      const applyDeviceTransitionEffects = (
        prevDev: DeviceRecord | undefined,
        nextDev: DeviceRecord,
        opts?: { skipNormalRefresh?: boolean }
      ) => {
        const isLocal = nextDev.id === localConnRef.current?.deviceId
        const hasTrust = Boolean(deviceTrustsRef.current[nextDev.id])
        const transition = classifyDeviceUpsertTransition(prevDev, nextDev, {
          isLocal,
          hasTrust,
          isActivatedEncrypted: activatedEncryptedRef.current.has(nextDev.id),
        })

        if (isLocal && transition.appearanceChanged) {
          void refreshDesktopState()
        }

        if (transition.wentOffline) {
          void tunnels.closeDevice(nextDev.id)
          updateEncryptedMeshState(nextDev.id, null)
          const localE2eeSet = new Set(Object.keys(deviceTrustsRef.current))
          setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              { source: "client_tunnel", result: { device_id: nextDev.id, status: "offline" } },
              localE2eeSet
            )
          )
        }

        if (transition.switchedToEncryptedUnpaired) {
          void tunnels.closeDevice(nextDev.id)
          deviceInfoCache.clear(tunnels, nextDev.id)
          setMergeState((prev) => removeDeviceSessions(prev, nextDev.id))
          updateProjectsState((prev) => removeDeviceProjects(prev, nextDev.id))
          void vault.deleteDeviceSessionCache(acct.accountId, nextDev.id)
        }

        if (transition.switchedToNormal) {
          void tunnels.closeDevice(nextDev.id)
          updateEncryptedMeshState(nextDev.id, null)
        }

        if (transition.shouldAutoReconnectEncrypted) {
          if (deviceInfoCache.get(tunnels, nextDev.id).error) {
            deviceInfoCache.clear(tunnels, nextDev.id)
          }
          void connectEncryptedDeviceRef.current?.(nextDev.id, true)
        }

        if (transition.shouldRefreshNormalOnline && !opts?.skipNormalRefresh) {
          if (deviceInfoCache.get(tunnels, nextDev.id).error) {
            deviceInfoCache.clear(tunnels, nextDev.id)
          }
          void refreshSessionsInternal(
            acct.accountId,
            control,
            tunnels,
            [nextDev],
            deviceTrustsRef.current,
            abort.signal
          )
          void refreshDeviceProjectsRef.current?.(nextDev.id)
        }
      }

      const onVisibilityChange = () => {
        if (typeof document !== "undefined" && document.visibilityState === "visible") {
          emitNetworkWake()
          void refreshAccountProfile(false)
          const nowMs = Date.now()
          if (nowMs - lastVisibilityProjectsRefreshRef.current >= VISIBILITY_PROJECTS_REFRESH_COOLDOWN_MS) {
            lastVisibilityProjectsRefreshRef.current = nowMs
            void refreshDeviceProjectsRef.current?.()
          }
        }
      }
      const onOnline = () => {
        emitNetworkWake()
        void refreshAccountProfile(false)
        void refreshDeviceProjectsRef.current?.()
      }
      const onPageShow = (ev: PageTransitionEvent) => {
        if (ev.persisted) {
          emitNetworkWake()
          void refreshAccountProfile(false)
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

      const HEALTHY_WATCH_RESET_MS = 10_000
      let attempt = 0
      let everConnected = false
      while (!abort.signal.aborted) {
        const streamStartedAt = Date.now()
        try {
          if (attempt > 0 || everConnected) {
            setMeshReconnecting(true)
          }
          for await (const ev of control.watchDevices(abort.signal)) {
            if (abort.signal.aborted) break
            everConnected = true
            if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
              attempt = 0
            }
            setMeshConnected(true)
            setMeshReconnecting(false)
            setMeshReconnectAttempt(0)
            setMeshError(null)
            if (ev.type === "snapshot") {
              const prevCloudMap = new Map(cloudDevicesRef.current.map((d) => [d.id, d]))
              const prevIds = prevCloudDeviceIdsRef.current
              const nextCloudIds = new Set(ev.devices.map((d) => d.id))
              prevCloudDeviceIdsRef.current = nextCloudIds
              for (const oldId of prevIds) {
                if (!nextCloudIds.has(oldId) && oldId !== localConnRef.current?.deviceId) {
                  void tunnels.closeDevice(oldId)
                  deviceInfoCache.clear(tunnels, oldId)
                  updateEncryptedMeshState(oldId, null)
                }
              }
              const reconciled = reconcileCloudDeviceList(cloudDevicesRef.current, ev.devices)
              if (reconciled !== cloudDevicesRef.current) {
                cloudDevicesRef.current = reconciled
                setCloudDevices(reconciled)
              }
              setDevicesLoaded(true)
              syncDeviceTrustHintsAndAppearance(ev.devices)
              if (prevCloudMap.size > 0) {
                for (const dev of ev.devices) {
                  applyDeviceTransitionEffects(prevCloudMap.get(dev.id), dev, { skipNormalRefresh: true })
                }
              }
              const combined = localConnRef.current
                ? [
                    ...devicesRef.current.filter((d) => d.is_local),
                    ...reconciled.filter((d) => d.id !== localConnRef.current?.deviceId),
                  ]
                : reconciled
              const validIds = new Set(combined.map((d) => d.id))
              for (const d of devicesRef.current) {
                if (d.is_lan) validIds.add(d.id)
              }
              setMergeState((prev) => retainDeviceSessions(prev, validIds))
              updateProjectsState((prev) => retainDeviceProjects(prev, validIds))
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
                  deviceTrustsRef.current,
                  abort.signal
                )
              }
            } else if (ev.type === "upsert") {
              const prevDev = cloudDevicesRef.current.find((d) => d.id === ev.device.id)
              prevCloudDeviceIdsRef.current.add(ev.device.id)
              setCloudDevices((prev) => {
                const next = mergeCloudDeviceUpsert(prev, ev.device)
                if (next !== prev) cloudDevicesRef.current = next
                return next
              })
              syncDeviceTrustHintsAndAppearance([ev.device])
              applyDeviceTransitionEffects(prevDev, ev.device)
            } else if (ev.type === "remove") {
              prevCloudDeviceIdsRef.current.delete(ev.device_id)
              setCloudDevices((prev) => {
                const next = prev.filter((d) => d.id !== ev.device_id)
                cloudDevicesRef.current = next
                return next
              })
              setCloudRelayedPeersByHost((prev) => {
                if (!(ev.device_id in prev)) return prev
                const copy = { ...prev }
                delete copy[ev.device_id]
                return copy
              })
              if (ev.device_id !== localConnRef.current?.deviceId) {
                void tunnels.closeDevice(ev.device_id)
                deviceInfoCache.clear(tunnels, ev.device_id)
                updateEncryptedMeshState(ev.device_id, null)
                setMergeState((prev) => removeDeviceSessions(prev, ev.device_id))
                updateProjectsState((prev) => removeDeviceProjects(prev, ev.device_id))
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
              void expireSession(acct)
            }
            setMeshConnected(false)
            setMeshReconnecting(false)
            setMeshReconnectAttempt(0)
            setMeshError(err.message)
            break
          }
          setMeshError(err instanceof Error ? err.message : String(err))
        }
        if (abort.signal.aborted) break
        setMeshConnected(false)
        setMeshReconnecting(true)
        if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
          attempt = 0
        }
        attempt++
        setMeshReconnectAttempt(attempt)
        const outcome = await sleepAbortableWithWake(
          jitteredBackoffMs(attempt, 1000, 30_000),
          abort.signal
        )
        if (outcome === "aborted") break
        if (outcome === "woken") {
          attempt = 0
          setMeshReconnectAttempt(0)
        }
      }
    })()

    return () => {
      abort.abort()
      clearAttachmentPreviews()
      threadMemory.reset()
      if (controlRef.current === control) {
        controlRef.current = null
        controlAccountIdRef.current = null
      }
      if (tunnelsRef.current === tunnels) {
        tunnelsRef.current = null
      }
      void control?.close()
      void tunnels.closeAll()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, currentAccountId, desktopMode, clientIdentity, getFreshAccessToken, refreshAccountProfile, refreshSessionsInternal])

  // Keep DeviceTunnelManager's direct LAN peer IDs & cloud-relayed host map in sync synchronously before effects run.
  const lanPeerOnlineKey = useMemo(
    () =>
      devices
        .filter((d) => d.is_lan)
        .map((d) => `${d.id}:${d.presence === "online" ? "1" : "0"}:${d.lan_relay_host_id ?? ""}`)
        .sort()
        .join("|"),
    [devices]
  )
  const prevLanDeviceIdsRef = useRef<Set<string>>(new Set())
  useIsomorphicLayoutEffect(() => {
    const nextLanIds = new Set(devices.filter((d) => d.is_lan).map((d) => d.id))
    for (const prevLanId of prevLanDeviceIdsRef.current) {
      if (!nextLanIds.has(prevLanId) && !devices.some((d) => d.id === prevLanId)) {
        updateProjectsState((prev) => removeDeviceProjects(prev, prevLanId))
      }
    }
    prevLanDeviceIdsRef.current = nextLanIds
    if (!tunnelManager) return
    tunnelManager.setLanPeerIds(lanPeers.map((p) => p.peer_device_id))
    const hostEntries: Array<[string, TunnelDeviceTarget]> = []
    for (const dev of devices) {
      if (!dev.is_lan || !dev.lan_via_cloud || !dev.lan_relay_host_id) continue
      const host = devices.find((h) => h.id === dev.lan_relay_host_id)
      if (!host) continue
      hostEntries.push([
        dev.id,
        {
          id: host.id,
          mode_hint: host.mode_hint,
          presence: host.presence,
          e2e_public_key_hint: host.e2e_public_key_hint ?? null,
        },
      ])
    }
    tunnelManager.setCloudRelayedPeers(hostEntries)
  }, [tunnelManager, lanPeers, devices, updateProjectsState])

  useEffect(() => {
    if (!tunnelManager || !lanPeerOnlineKey) return
    const lanDevices = devicesRef.current.filter((d) => d.is_lan && d.presence === "online")
    if (lanDevices.length === 0) return
    const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
    void refreshSessionsInternal(
      effectiveAccountId,
      null,
      tunnelManager,
      lanDevices,
      deviceTrustsRef.current
    )
    for (const dev of lanDevices) {
      void refreshDeviceProjectsRef.current?.(dev.id)
    }
  }, [
    activeAccountRef,
    deviceTrustsRef,
    devicesRef,
    lanPeerOnlineKey,
    refreshDeviceProjectsRef,
    refreshSessionsInternal,
    tunnelManager,
  ])

  // Whenever the local Desktop connection becomes ready or changes deviceId/mode, refresh local device sessions immediately.
  const localDeviceId = localDevice?.id ?? null
  const localDeviceMode = localDevice?.mode_hint ?? null
  const localDeviceRef = useRef<DeviceRecord | null>(localDevice)
  useIsomorphicLayoutEffect(() => {
    localDeviceRef.current = localDevice
  }, [localDevice])
  useEffect(() => {
    const dev = localDeviceRef.current
    if (!dev || !localDeviceId || !tunnelManager) return
    const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
    if (!activeAccountRef.current) {
      const validIds = new Set([
        dev.id,
        ...devicesRef.current.filter((d) => d.is_lan).map((d) => d.id),
      ])
      setMergeState((prev) => retainDeviceSessions(prev, validIds))
      updateProjectsState((prev) => retainDeviceProjects(prev, validIds))
      void vault.pruneDeviceSessionCaches(effectiveAccountId, validIds)
    }
    void refreshSessionsInternal(
      effectiveAccountId,
      null,
      tunnelManager,
      [dev],
      deviceTrustsRef.current
    )
    if (!activeAccountRef.current) {
      setMeshConnected(true)
    }
  }, [
    activeAccountRef,
    deviceTrustsRef,
    devicesRef,
    localDeviceId,
    localDeviceMode,
    refreshSessionsInternal,
    setMergeState,
    tunnelManager,
    updateProjectsState,
  ])

  const refreshDevices = useCallback(
    async (opts?: { refreshSessions?: boolean }) => {
      await refreshDesktopState()
      const tunnels = tunnelsRef.current
      const acct = activeAccountRef.current
      if (!tunnels) return
      if (!acct) {
        if (projectsStateRef.current.accountId !== OFFLINE_ACCOUNT_ID) return
        const validIds = new Set(devicesRef.current.map((d) => d.id))
        setMergeState((prev) => retainDeviceSessions(prev, validIds))
        updateProjectsState((prev) =>
          prev.accountId === OFFLINE_ACCOUNT_ID ? retainDeviceProjects(prev, validIds) : prev
        )
        void vault.pruneDeviceSessionCaches(OFFLINE_ACCOUNT_ID, validIds)
        if (opts?.refreshSessions) {
          await refreshSessionsInternal(
            OFFLINE_ACCOUNT_ID,
            null,
            tunnels,
            devicesRef.current,
            deviceTrustsRef.current
          )
        }
        return
      }
      const prevCloudById = new Map(cloudDevicesRef.current.map((d) => [d.id, d]))
      await runGuardedCloudDevicesRefresh({
        getScope: () => {
          const liveAcctId = activeAccountRef.current?.accountId ?? null
          return {
            control: controlRef.current,
            tunnels: tunnelsRef.current,
            accountId: liveAcctId,
            controlAccountId: controlAccountIdRef.current,
            projectsAccountId: projectsStateRef.current.accountId,
            accountEpoch: projectsStateRef.current.accountEpoch,
            authGeneration: liveAcctId ? accountGuardRef.current.getGeneration(liveAcctId) : -1,
          }
        },
        isAuthCurrent: (accountId, capturedGen) =>
          accountGuardRef.current.isCurrent(accountId, capturedGen),
        onSuccess: async (list, captured) => {
          prevCloudDeviceIdsRef.current = new Set(list.map((d) => d.id))
          const reconciled = reconcileCloudDeviceList(cloudDevicesRef.current, list)
          if (reconciled !== cloudDevicesRef.current) {
            cloudDevicesRef.current = reconciled
            setCloudDevices(reconciled)
          }
          setDevicesLoaded(true)
          setMeshConnected(true)
          setMeshError(null)
          const cloudIds = new Set(list.map((d) => d.id))
          const lanCombined = devicesRef.current.filter(
            (d) =>
              d.is_lan &&
              d.id !== localConnRef.current?.deviceId &&
              !cloudIds.has(d.id) &&
              !(d.lan_cloud_device_id && cloudIds.has(d.lan_cloud_device_id))
          )
          const combined = localConnRef.current
            ? [
                ...devicesRef.current.filter((d) => d.is_local),
                ...reconciled.filter((d) => d.id !== localConnRef.current?.deviceId),
                ...lanCombined,
              ]
            : [...reconciled, ...lanCombined]
          const validIds = new Set(combined.map((d) => d.id))
          setMergeState((prev) => retainDeviceSessions(prev, validIds))
          updateProjectsState((prev) =>
            prev.accountId === captured.accountId && prev.accountEpoch === captured.accountEpoch
              ? retainDeviceProjects(prev, validIds)
              : prev
          )
          void vault.pruneDeviceSessionCaches(captured.accountId, validIds)
          const newlyReachable = combined.filter((d) => {
            if (d.presence !== "online") return false
            const prev = prevCloudById.get(d.id)
            return !prev || prev.presence !== "online"
          })
          if (opts?.refreshSessions) {
            await refreshSessionsInternal(
              captured.accountId,
              captured.control,
              captured.tunnels,
              combined,
              deviceTrustsRef.current
            )
          } else if (newlyReachable.length > 0) {
            await refreshSessionsInternal(
              captured.accountId,
              captured.control,
              captured.tunnels,
              newlyReachable,
              deviceTrustsRef.current
            )
          }
        },
        onError: (err) => {
          setMeshConnected(false)
          setMeshError(err instanceof Error ? err.message : String(err))
        },
      })
    },
    [
      accountGuardRef,
      activeAccountRef,
      cloudDevicesRef,
      controlAccountIdRef,
      controlRef,
      deviceTrustsRef,
      devicesRef,
      localConnRef,
      prevCloudDeviceIdsRef,
      projectsStateRef,
      refreshDesktopState,
      refreshSessionsInternal,
      setCloudDevices,
      setMergeState,
      tunnelsRef,
      updateProjectsState,
    ]
  )

  const refreshSessions = useCallback(
    async (deviceId?: string) => {
      const control = controlRef.current
      const tunnels = tunnelsRef.current
      if (!tunnels) return
      const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
      if (deviceId) {
        const dev = devicesRef.current.find((d) => d.id === deviceId)
        if (!dev || dev.presence === "offline") return
        const trusts = deviceTrustsRef.current
        const localE2eeSet = new Set(Object.keys(trusts))
        const isEnc = dev.mode_hint === "encrypted" || localE2eeSet.has(dev.id)
        const canDirect =
          dev.is_local ||
          tunnels.isLocalDevice(dev.id) ||
          !isEnc ||
          (activatedEncryptedRef.current.has(dev.id) && localE2eeSet.has(dev.id))
        if (!canDirect) return
        const seq = (directRefreshSeqRef.current.get(dev.id) ?? 0) + 1
        directRefreshSeqRef.current.set(dev.id, seq)
        try {
          const payload = await tunnels.listSessions(dev)
          if (tunnelsRef.current !== tunnels || directRefreshSeqRef.current.get(dev.id) !== seq) return
          setMergeState((prev) =>
            applySessionMergeEvent(
              prev,
              { source: "client_tunnel", result: { device_id: dev.id, status: "ok", value: payload } },
              localE2eeSet
            )
          )
          if (!dev.is_local) {
            void vault.saveDeviceSessionCache(effectiveAccountId, dev.id, payload)
          }
        } catch {
          // Keep current sessions slice for this device if the single-device refresh fails transiently.
        }
        return
      }
      await refreshSessionsInternal(
        effectiveAccountId,
        control,
        tunnels,
        devicesRef.current,
        deviceTrustsRef.current
      )
    },
    [
      activatedEncryptedRef,
      activeAccountRef,
      controlRef,
      deviceTrustsRef,
      devicesRef,
      directRefreshSeqRef,
      refreshSessionsInternal,
      setMergeState,
      tunnelsRef,
    ]
  )

  const retryMesh = useCallback(() => {
    setMeshError(null)
    emitNetworkWake()
    void refreshDevices({ refreshSessions: true })
  }, [refreshDevices])

  return {
    devicesLoaded,
    meshConnected,
    meshReconnecting,
    meshReconnectAttempt,
    meshError,
    refreshDevices,
    refreshSessions,
    retryMesh,
  }
}
