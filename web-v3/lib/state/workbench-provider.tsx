"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

import {
  ControlApiError,
  fetchMe,
  loginWithPassword,
  logoutLocalSession,
  normalizeServerUrl,
  refreshLocalSession,
  registerWithPassword,
} from "@/lib/api/control-http"
import { refreshOidcSession } from "@/lib/auth/oidc"
import { SESSION_EXPIRED_FLAG, SessionExpiredError } from "@/lib/auth/session"
import { mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import { clearAttachmentPreviews } from "@/lib/attachments/previews"
import { threadMemory } from "@/components/conversation/virtual"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import { ControlPlaneClient } from "@/lib/mesh/control-client"
import {
  DeviceTunnelManager,
  type LanRelayedPeerInfo,
  type TunnelDeviceTarget,
} from "@/lib/mesh/device-tunnel"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import { PairingError } from "@/lib/mesh/pairing"
import {
  applyDeviceSessionsWatchEvent,
  applySessionMergeEvent,
  createSessionMergeState,
  getMergedProjects,
  getMergedSessions,
  patchDeviceSessionMeta,
  prependDeviceSession,
  removeDeviceSessions,
  retainDeviceSessions,
  type SessionMergeState,
} from "@/lib/mesh/session-merge"
import {
  getDesktopBridge,
  isDesktopApp,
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
  evaluateRemoteLogoutSeq,
  readStoredRemoteLogoutSeq,
  writeStoredRemoteLogoutSeq,
} from "@/lib/platform/remote-logout"
import {
  DEFAULT_PREFERENCES,
  vault,
  type ClientIdentityRecord,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import { clientLabel as formatClientLabel } from "@/lib/terminal/label"
import {
  buildTemporarySessionContext,
  deviceInfoCache,
  invalidateDriveQuota,
} from "@/lib/workbench/device-info"
import {
  classifyDeviceUpsertTransition,
  mergeCloudDeviceUpsert,
  projectRecordsEqual,
  reconcileCloudDeviceList,
  reconcileDeviceColorPreferences,
} from "@/lib/workbench/device-sync"
import { isPlaceholderDeviceName } from "@/lib/workbench/device-name"
import {
  explicitProjectCwdSet,
  findHiddenParentProject,
  isRemoteEncryptedDevice,
  resolveProjectCwd,
  sortWorkbenchDevices,
} from "@/lib/workbench/tree"
import {
  isSharedDevice,
  type ClientDeviceTrustRecord,
  type DevicePlatform,
  type DeviceRecord,
  type ProjectRecordView,
  type SasPairingPollResult,
  type SasPairingRequest,
  type SessionSummary,
  type UserView,
} from "@/lib/types/v3"

import {
  observeRadarSummaryStream,
  reconcileRadarLocalWatchRoute,
  sameRadarLocalRoute,
  WorkbenchContext,
  type EncryptedMeshState,
  type RadarLocalWatchRoute,
  type WorkbenchContextValue,
} from "@/lib/state/workbench-context"

const OFFLINE_ACCOUNT_ID = "local::offline"
const PROJECT_CWD_REFRESH_COOLDOWN_MS = 60_000
const VISIBILITY_PROJECTS_REFRESH_COOLDOWN_MS = 60_000
const NO_RADAR_LOCAL_ROUTE: RadarLocalWatchRoute = { connection: null, scope: null }

function desktopStateEqual(
  prev: DesktopStateSnapshot | null,
  next: DesktopStateSnapshot | null
): boolean {
  if (prev === next) return true
  if (!prev || !next) return false
  return JSON.stringify(prev) === JSON.stringify(next)
}

function mapPlatformToDevicePlatform(platform: string | undefined): DevicePlatform {
  if (platform === "win32" || platform === "windows") return "windows"
  if (platform === "linux") return "linux"
  return "macos"
}

function withCrossTabLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined
  if (!locks?.request) return task()
  return locks.request(name, task) as Promise<T>
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  const [accounts, setAccounts] = useState<StoredAccountSession[]>([])
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null)
  const [desktopState, setDesktopState] = useState<DesktopStateSnapshot | null>(null)
  const [lanPeers, setLanPeers] = useState<LanPeerInfo[]>([])
  const [cloudRelayedPeersByHost, setCloudRelayedPeersByHost] = useState<
    Record<string, LanRelayedPeerInfo[]>
  >({})
  const lanPeersBootProbedRef = useRef(false)
  const [desktopSsoUser, setDesktopSsoUser] = useState<{ accountId: string; user: UserView } | null>(null)
  const [clientIdentity, setClientIdentity] = useState<ClientIdentityRecord | null>(null)
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_PREFERENCES)
  const [cloudDevices, setCloudDevices] = useState<DeviceRecord[]>([])
  const [devicesLoaded, setDevicesLoaded] = useState(false)
  const prevCloudDeviceIdsRef = useRef<Set<string>>(new Set())
  const [deviceTrusts, setDeviceTrusts] = useState<Record<string, ClientDeviceTrustRecord>>({})
  const [mergeState, setMergeState] = useState<SessionMergeState>(() => createSessionMergeState())
  const [deviceProjectsMap, setDeviceProjectsMap] = useState<Record<string, ProjectRecordView[]>>({})
  const [activatedEncryptedIds, setActivatedEncryptedIds] = useState<Set<string>>(() => new Set())
  const [encryptedMeshStates, setEncryptedMeshStates] = useState<Record<string, EncryptedMeshState>>({})
  const [meshConnected, setMeshConnected] = useState(false)
  const [meshReconnecting, setMeshReconnecting] = useState(false)
  const [meshReconnectAttempt, setMeshReconnectAttempt] = useState(0)
  const [meshError, setMeshError] = useState<string | null>(null)
  const [revokedRepairDevice, setRevokedRepairDevice] = useState<{ id: string; name: string } | null>(null)
  const [remoteLogoutPromptSeq, setRemoteLogoutPromptSeq] = useState(0)
  const lastRemoteLogoutSeqRef = useRef<number | null>(null)
  const revokingDeviceIdsRef = useRef<Set<string>>(new Set())

  const controlRef = useRef<ControlPlaneClient | null>(null)
  const tunnelsRef = useRef<DeviceTunnelManager | null>(null)
  const tunnelAccountRef = useRef<string | null>(null)
  const localConnRef = useRef<DesktopLocalConnection | null>(null)
  const desktopSnapshotRef = useRef<DesktopStateSnapshot | null>(null)
  const desktopStateRevisionRef = useRef(0)
  const radarLocalWatchRouteRef = useRef(NO_RADAR_LOCAL_ROUTE)
  const [radarLocalWatchRoute, setRadarLocalWatchRoute] = useState(NO_RADAR_LOCAL_ROUTE)
  const [controlClient, setControlClient] = useState<ControlPlaneClient | null>(null)
  const [tunnelManager, setTunnelManager] = useState<DeviceTunnelManager | null>(null)
  const [sessionSummaryOwner, setSessionSummaryOwner] = useState<{
    accountId: string; tunnels: DeviceTunnelManager; identity: ClientIdentityRecord
  } | null>(null)
  const [radarSummaryHealth, setRadarSummaryHealth] = useState<{
    owner: DeviceTunnelManager; disconnected: ReadonlySet<string>; localEpoch: object | null
  } | null>(null)
  const [radarLocalDeviceIds, setRadarLocalDeviceIds] = useState<ReadonlySet<string>>(() => new Set())
  const radarBoundDeviceIdsRef = useRef(new Set<string>())
  const activeAccountRef = useRef<StoredAccountSession | null>(null)
  const deviceTrustsRef = useRef<Record<string, ClientDeviceTrustRecord>>({})
  const activatedEncryptedRef = useRef<Set<string>>(new Set())
  const encryptedMeshStatesRef = useRef<Record<string, EncryptedMeshState>>({})
  const connectingEncryptedRef = useRef<Set<string>>(new Set())
  const directRefreshSeqRef = useRef<Map<string, number>>(new Map())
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
  const projectsRefreshRef = useRef<Set<string>>(new Set())
  /** Devices whose live `watch_sessions` stream has already delivered a snapshot (fresher than control-plane fanout). */
  const liveSessionWatchDevicesRef = useRef<Set<string>>(new Set())
  /** Throttle ad-hoc cwd project lookups so repeated `session_upsert` ticks never spam `listProjects`. */
  const attemptedProjectCwdsRef = useRef<Map<string, number>>(new Map())
  const lastVisibilityProjectsRefreshRef = useRef(0)

  const setProjectsForDevice = useCallback((deviceId: string, nextProjects: ProjectRecordView[]) => {
    setDeviceProjectsMap((prev) => {
      if (projectRecordsEqual(prev[deviceId], nextProjects)) return prev
      return { ...prev, [deviceId]: nextProjects }
    })
  }, [])

  const recordRadarLocalId = useCallback((id: string | undefined) => {
    if (id) setRadarLocalDeviceIds((previous) => previous.has(id) ? previous : new Set([...previous, id]))
  }, [])
  const updateRadarLocalWatchRoute = useCallback(() => {
    const previous = radarLocalWatchRouteRef.current
    const next = reconcileRadarLocalWatchRoute(previous, desktopSnapshotRef.current, localConnRef.current, radarBoundDeviceIdsRef.current)
    if (next === previous) return
    radarLocalWatchRouteRef.current = next
    // A same-credential profile switch still needs a new stream on the local tunnel.
    if (previous.scope && previous.scope !== next.scope && next.connection &&
      sameRadarLocalRoute(previous.connection, next.connection)) {
      void tunnelsRef.current?.closeDevice(next.connection.deviceId)
    }
    setRadarLocalWatchRoute(next)
  }, [])

  const setDesktopStateIfChanged = useCallback((next: DesktopStateSnapshot) => {
    desktopSnapshotRef.current = next
    localConnRef.current = next.localConnection
    recordRadarLocalId(next.localConnection?.deviceId)
    const binding = next.status?.device_id
    if (binding) radarBoundDeviceIdsRef.current.add(binding)
    updateRadarLocalWatchRoute()
    setDesktopState((prev) => (desktopStateEqual(prev, next) ? prev : next))
  }, [recordRadarLocalId, updateRadarLocalWatchRoute])

  const updateEncryptedMeshState = useCallback((deviceId: string, next: EncryptedMeshState | null) => {
    if (next === null) {
      const copy = { ...encryptedMeshStatesRef.current }
      delete copy[deviceId]
      encryptedMeshStatesRef.current = copy
      setEncryptedMeshStates(copy)
      return
    }
    const copy = { ...encryptedMeshStatesRef.current, [deviceId]: next }
    encryptedMeshStatesRef.current = copy
    setEncryptedMeshStates(copy)
  }, [])

  const invalidateDesktopState = useCallback(() => ++desktopStateRevisionRef.current, [])

  // Subscribe to Desktop Electron bridge (`window.aaDesktop`) when present.
  const refreshDesktopState = useCallback(async () => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    const revision = invalidateDesktopState()
    try {
      await bridge.connector.getState().then((next) => {
        if (desktopStateRevisionRef.current === revision) setDesktopStateIfChanged(next)
      })
    } catch {
      // Keep last known snapshot
    }
  }, [invalidateDesktopState, setDesktopStateIfChanged])

  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    let alive = true
    void refreshDesktopState()
    const unsubState = bridge.connector.onState((snap) => {
      if (!alive) return
      invalidateDesktopState()
      setDesktopStateIfChanged(snap)
    })
    const unsubLocal = bridge.connector.onLocalConnection((conn) => {
      if (!alive) return
      const previous = localConnRef.current
      const prevId = previous?.deviceId
      if (!sameRadarLocalRoute(previous, conn)) invalidateDesktopState()
      localConnRef.current = conn
      recordRadarLocalId(conn?.deviceId)
      updateRadarLocalWatchRoute()
      setDesktopState((prev) => {
        if (!prev) return prev
        if (JSON.stringify(prev.localConnection) === JSON.stringify(conn)) return prev
        return { ...prev, localConnection: conn }
      })
      if (prevId && prevId !== conn?.deviceId) {
        void tunnelsRef.current?.closeDevice(prevId)
        setMergeState((prev) => removeDeviceSessions(prev, prevId))
        setDeviceProjectsMap((prev) => {
          if (!(prevId in prev)) return prev
          const copy = { ...prev }
          delete copy[prevId]
          return copy
        })
        const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
        void vault.deleteDeviceSessionCache(effectiveAccountId, prevId)
      } else if (conn?.deviceId) {
        void tunnelsRef.current?.closeDevice(conn.deviceId)
      }
      // A connection notification has no profile. Obtain a complete snapshot even for standalone token renewal.
      if (!sameRadarLocalRoute(previous, conn)) void refreshDesktopState()
    })
    const unsubResume = bridge.onSystemResume?.(() => {
      if (!alive) return
      emitNetworkWake()
    })
    return () => {
      alive = false
      invalidateDesktopState()
      unsubState()
      unsubLocal()
      unsubResume?.()
    }
  }, [invalidateDesktopState, recordRadarLocalId, refreshDesktopState, setDesktopStateIfChanged, updateRadarLocalWatchRoute])

  // Synthesize Desktop SSO account when Connector is logged in (spec §2.3).
  // Depend only on primitive status fields so routine watch_status ticks never churn activeAccount references.
  const desktopLoggedIn = Boolean(desktopState?.status?.logged_in)
  const desktopStatusServerUrl = desktopState?.status?.server_url ?? null
  const desktopStatusUserId = desktopState?.status?.user?.id ?? null
  const desktopStatusUserEmail = desktopState?.status?.user?.email ?? null
  const desktopStatusUserName = desktopState?.status?.user?.name ?? null
  const desktopStatusDeviceName = desktopState?.status?.device_name ?? null
  const desktopSsoAccount = useMemo<StoredAccountSession | null>(() => {
    if (!desktopLoggedIn || !desktopStatusServerUrl || !desktopStatusUserId) return null
    const serverUrl = normalizeServerUrl(desktopStatusServerUrl)
    const accountId = `${serverUrl}::${desktopStatusUserId}`
    const user: UserView =
      desktopSsoUser?.accountId === accountId
        ? desktopSsoUser.user
        : {
            id: desktopStatusUserId,
            email: desktopStatusUserEmail,
            display_name: desktopStatusUserName || desktopStatusDeviceName || desktopStatusUserId,
            avatar: null,
            role: "user",
            created_at: new Date(0).toISOString(),
            plan: null,
            entitlements: {},
            active_context: null,
          }
    return {
      accountId,
      serverUrl,
      authMode: "desktop_sso",
      accessToken: "",
      refreshToken: null,
      expiresAt: Number.MAX_SAFE_INTEGER,
      user,
      lastUsedAt: 0,
    }
  }, [
    desktopLoggedIn,
    desktopStatusServerUrl,
    desktopStatusUserId,
    desktopStatusUserEmail,
    desktopStatusUserName,
    desktopStatusDeviceName,
    desktopSsoUser,
  ])

  const allAccounts = useMemo(() => {
    if (!desktopSsoAccount) return accounts
    if (accounts.some((a) => a.accountId === desktopSsoAccount.accountId)) return accounts
    return [desktopSsoAccount, ...accounts]
  }, [accounts, desktopSsoAccount])

  const activeAccount = useMemo(
    () =>
      allAccounts.find((a) => a.accountId === activeAccountId) ??
      desktopSsoAccount ??
      allAccounts[0] ??
      null,
    [allAccounts, activeAccountId, desktopSsoAccount]
  )

  useIsomorphicLayoutEffect(() => {
    activeAccountRef.current = activeAccount
  }, [activeAccount])

  useIsomorphicLayoutEffect(() => {
    deviceTrustsRef.current = deviceTrusts
  }, [deviceTrusts])

  // Synthesize Local Desktop device & merge with cloud devices (local ALWAYS wins on duplicate device_id).
  const localConnDeviceId = desktopState?.localConnection?.deviceId ?? null
  const localConnectorVersion = desktopState?.status?.connector_version ?? null
  const localMode = desktopState?.status?.mode ?? "normal"
  const localE2ePublicKey = desktopState?.status?.e2e_public_key ?? null
  const localDeviceColor = desktopState?.status?.device_color ?? null
  const [localMountTimestamp] = useState(() => new Date().toISOString())
  const localDevice = useMemo<DeviceRecord | null>(() => {
    if (!localConnDeviceId) return null
    const bridge = getDesktopBridge()
    const effectiveLocalName =
      desktopStatusDeviceName && !isPlaceholderDeviceName(desktopStatusDeviceName)
        ? desktopStatusDeviceName.trim()
        : ""
    return {
      id: localConnDeviceId,
      name: effectiveLocalName,
      color: localDeviceColor,
      platform: mapPlatformToDevicePlatform(bridge?.platform),
      connector_version: localConnectorVersion ?? bridge?.version ?? "3.0.0",
      mode_hint: localMode,
      presence: "online",
      created_at: localMountTimestamp,
      last_seen_at: localMountTimestamp,
      e2e_public_key_hint: localE2ePublicKey,
      is_local: true,
    }
  }, [localConnDeviceId, desktopStatusDeviceName, localDeviceColor, localConnectorVersion, localMode, localE2ePublicKey, localMountTimestamp])

  const refreshLanPeers = useCallback(async (options?: { probeOffline?: boolean }) => {
    const bridge = getDesktopBridge()
    if (!bridge?.lan) {
      setLanPeers([])
      return
    }
    try {
      const res = await bridge.lan.listPeers()
      const peers = res.peers ?? []
      setLanPeers(peers)
      if (options?.probeOffline && peers.length > 0) {
        const offlinePeers = peers.filter((p) => p.status === "offline")
        if (offlinePeers.length > 0) {
          void Promise.allSettled(
            offlinePeers.map((p) => bridge.lan!.reconnectPeer(p.peer_device_id))
          ).then(async () => {
            try {
              const latest = await bridge.lan!.listPeers()
              setLanPeers(latest.peers ?? [])
            } catch {
              // ignore transient refresh errors
            }
          })
        }
      }
    } catch {
      // Older desktop host or connector not yet ready
    }
  }, [])

  const desktopMode = isDesktopApp()
  const localLanStatusSig = desktopState?.status
    ? `${desktopState.status.pid}:${desktopState.status.lan_enabled ? 1 : 0}:${desktopState.status.lan_running ? 1 : 0}`
    : ""
  useEffect(() => {
    if (!desktopMode || !desktopState?.localConnection) return
    const firstProbe = !lanPeersBootProbedRef.current
    lanPeersBootProbedRef.current = true
    void refreshLanPeers({ probeOffline: firstProbe })
  }, [desktopMode, desktopState?.localConnection?.deviceId, localLanStatusSig, refreshLanPeers])

  const hasLocalStatus = Boolean(desktopState?.status)
  const devices = useMemo<DeviceRecord[]>(() => {
    const merged: DeviceRecord[] = []
    const knownIds = new Set<string>()
    if (!localDevice) {
      merged.push(...cloudDevices)
    } else {
      const cloudMatch = cloudDevices.find((d) => d.id === localDevice.id)
      merged.push(
        cloudMatch
          ? {
              ...cloudMatch,
              name: localDevice.name || cloudMatch.name,
              color: hasLocalStatus ? localDevice.color : (cloudMatch.color ?? null),
              presence: "online",
              mode_hint: localDevice.mode_hint,
              is_local: true,
            }
          : localDevice
      )
      for (const dev of cloudDevices) {
        if (dev.id !== localDevice.id) merged.push(dev)
      }
    }
    for (const dev of merged) knownIds.add(dev.id)
    // Anti-detour: never append a LAN peer that already matches localDevice or an existing cloud device.
    for (const peer of lanPeers) {
      if (knownIds.has(peer.peer_device_id)) continue
      if (peer.cloud_device_id && knownIds.has(peer.cloud_device_id)) continue
      knownIds.add(peer.peer_device_id)
      const ts = peer.last_connected_at ?? peer.added_at
      merged.push({
        id: peer.peer_device_id,
        name: peer.name,
        color: peer.device_color ?? null,
        platform: mapPlatformToDevicePlatform(peer.platform ?? undefined),
        connector_version: "3.0.0",
        mode_hint: "encrypted",
        presence: peer.status === "online" ? "online" : "offline",
        created_at: peer.added_at,
        last_seen_at: ts,
        e2e_public_key_hint: peer.e2e_public_key,
        is_lan: true,
        lan_endpoint: peer.active_endpoint ?? peer.last_good_endpoint ?? null,
        lan_endpoint_kind: peer.active_endpoint_kind ?? null,
        lan_allow_relay: peer.allow_relay,
        lan_pinned_endpoint: peer.pinned_endpoint ?? null,
        lan_cloud_device_id: peer.cloud_device_id ?? null,
      })
    }
    // 1-hop Cloud-Account-relayed local direct peers attached to owned remote cloud hosts.
    // Anti-detour: never append a peer that already matches localDevice, a cloud device, or a direct local LAN peer.
    for (const [hostId, relayedList] of Object.entries(cloudRelayedPeersByHost)) {
      const host = merged.find(
        (d) => d.id === hostId && !d.is_local && !isSharedDevice(d) && !d.is_lan
      )
      if (!host) continue
      const hostOnline = host.presence === "online"
      for (const peer of relayedList) {
        if (peer.allow_relay === false) continue
        if (knownIds.has(peer.peer_device_id)) continue
        if (peer.cloud_device_id && knownIds.has(peer.cloud_device_id)) continue
        knownIds.add(peer.peer_device_id)
        const ts = host.last_seen_at
        merged.push({
          id: peer.peer_device_id,
          name: peer.name,
          color: peer.device_color ?? null,
          platform: mapPlatformToDevicePlatform(peer.platform ?? undefined),
          connector_version: "3.0.0",
          mode_hint: "encrypted",
          presence: hostOnline && peer.status === "online" ? "online" : "offline",
          created_at: host.created_at,
          last_seen_at: ts,
          e2e_public_key_hint: peer.e2e_public_key ?? null,
          is_lan: true,
          lan_via_cloud: true,
          lan_endpoint: peer.active_endpoint ?? null,
          lan_endpoint_kind: peer.active_endpoint_kind ?? null,
          lan_relay_host_id: host.id,
          lan_relay_host_name: host.name,
          lan_allow_relay: peer.allow_relay ?? true,
          lan_cloud_device_id: peer.cloud_device_id ?? null,
        })
      }
    }
    return sortWorkbenchDevices(merged, preferences.deviceOrder)
  }, [cloudDevices, cloudRelayedPeersByHost, hasLocalStatus, lanPeers, localDevice, preferences.deviceOrder])

  const devicesRef = useRef<DeviceRecord[]>([])
  useIsomorphicLayoutEffect(() => {
    devicesRef.current = devices
  }, [devices])
  const cloudDevicesRef = useRef<DeviceRecord[]>([])
  useIsomorphicLayoutEffect(() => {
    cloudDevicesRef.current = cloudDevices
  }, [cloudDevices])
  const preferencesRef = useRef<UserPreferences>(DEFAULT_PREFERENCES)
  useIsomorphicLayoutEffect(() => {
    preferencesRef.current = preferences
  }, [preferences])
  const connectEncryptedDeviceRef = useRef<((deviceId: string, forceReconnect: boolean) => Promise<void>) | null>(null)
  const refreshDeviceProjectsRef = useRef<((deviceId?: string) => Promise<void>) | null>(null)
  const deviceProjectsMapRef = useRef<Record<string, ProjectRecordView[]>>({})
  useIsomorphicLayoutEffect(() => {
    deviceProjectsMapRef.current = deviceProjectsMap
  }, [deviceProjectsMap])
  const mergeStateRef = useRef<SessionMergeState>(mergeState)
  useIsomorphicLayoutEffect(() => {
    mergeStateRef.current = mergeState
  }, [mergeState])

  const isLocalDevice = useCallback(
    (deviceId: string) => Boolean(localDevice && localDevice.id === deviceId),
    [localDevice]
  )
  // Initial IndexedDB vault hydration
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const [identity, savedAccounts, savedActiveId, prefs] = await Promise.all([
          vault.getOrCreateClientIdentity(),
          vault.listAccounts(),
          vault.getActiveAccountId(),
          vault.getPreferences(),
        ])
        if (!alive) return
        const resolvedActiveId = savedActiveId ?? savedAccounts[0]?.accountId ?? null
        const resolvedActive =
          savedAccounts.find((a) => a.accountId === resolvedActiveId) ?? savedAccounts[0] ?? null
        if (!activeAccountRef.current && resolvedActive) {
          activeAccountRef.current = resolvedActive
        }
        setClientIdentity(identity)
        setAccounts(savedAccounts)
        setActiveAccountId(resolvedActiveId)
        setPreferences(prefs)
      } finally {
        if (alive) setReady(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  const refreshInFlightRef = useRef(new Map<string, Promise<string>>())
  const expiredAccountsRef = useRef(new Set<string>())
  const authChannelRef = useRef<BroadcastChannel | null>(null)

  type AuthSyncMessage =
    | { type: "session_expired"; accountId: string; email?: string }
    | { type: "signed_out"; accountId: string }
    | { type: "signed_out_all" }
    | { type: "session_updated"; accountId: string }

  const broadcastAuthSync = useCallback((msg: AuthSyncMessage) => {
    try {
      authChannelRef.current?.postMessage(msg)
    } catch {
      // Ignore closed/unsupported BroadcastChannel.
    }
  }, [])

  // Detect remote device sign-out ("在此设备上登出"): when the local Connector wipes credentials
  // and advances `remote_logout_seq`, clear renderer auth state and open the standard sign-in dialog once.
  const desktopStatusPresent = Boolean(desktopState?.status)
  const desktopRemoteLogoutSeq = desktopState?.status?.remote_logout_seq
  useEffect(() => {
    if (!desktopStatusPresent) return
    if (lastRemoteLogoutSeqRef.current === null) {
      lastRemoteLogoutSeqRef.current = readStoredRemoteLogoutSeq()
    }
    const evaluation = evaluateRemoteLogoutSeq({
      seq: desktopRemoteLogoutSeq,
      loggedIn: desktopLoggedIn,
      lastHandledSeq: lastRemoteLogoutSeqRef.current,
    })
    if (evaluation.nextStoredSeq !== lastRemoteLogoutSeqRef.current) {
      lastRemoteLogoutSeqRef.current = evaluation.nextStoredSeq
      writeStoredRemoteLogoutSeq(evaluation.nextStoredSeq)
    }
    if (!evaluation.shouldPromptSignIn) return
    void (async () => {
      await vault.clearAllAccountSessions().catch(() => undefined)
      invalidateDriveQuota({ clear: true })
      setDesktopSsoUser(null)
      setAccounts([])
      setActiveAccountId(null)
      broadcastAuthSync({ type: "signed_out_all" })
      await refreshDesktopState()
      setRemoteLogoutPromptSeq((n) => n + 1)
    })()
  }, [
    broadcastAuthSync,
    desktopLoggedIn,
    desktopRemoteLogoutSeq,
    desktopStatusPresent,
    refreshDesktopState,
  ])

  // Cross-tab auth synchronization: propagate sign-out, expiry, and refreshed tokens
  // across browser tabs so stale tabs never keep spamming `POST /auth/refresh` (401).
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return
    let channel: BroadcastChannel | null = null
    try {
      channel = new BroadcastChannel("aa-v3-auth")
    } catch {
      return
    }
    authChannelRef.current = channel
    let alive = true
    channel.onmessage = (event: MessageEvent<AuthSyncMessage>) => {
      if (!alive) return
      const msg = event.data
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return
      if (msg.type === "session_expired") {
        expiredAccountsRef.current.add(msg.accountId)
        try {
          sessionStorage.setItem(SESSION_EXPIRED_FLAG, msg.email ?? "")
        } catch {
          // Ignore storage failures.
        }
        invalidateDriveQuota({ clear: true })
        void vault.listAccounts().then((rest) => {
          if (!alive) return
          setAccounts(rest)
          setActiveAccountId((prev) => (prev === msg.accountId ? (rest[0]?.accountId ?? null) : prev))
        })
      } else if (msg.type === "signed_out") {
        expiredAccountsRef.current.delete(msg.accountId)
        invalidateDriveQuota({ clear: true })
        void vault.listAccounts().then((rest) => {
          if (!alive) return
          setAccounts(rest)
          setActiveAccountId((prev) => (prev === msg.accountId ? (rest[0]?.accountId ?? null) : prev))
        })
      } else if (msg.type === "signed_out_all") {
        expiredAccountsRef.current.clear()
        invalidateDriveQuota({ clear: true })
        setAccounts([])
        setActiveAccountId(null)
      } else if (msg.type === "session_updated") {
        expiredAccountsRef.current.delete(msg.accountId)
        void vault.listAccounts().then((all) => {
          if (!alive) return
          const updated = all.find((a) => a.accountId === msg.accountId)
          if (updated && activeAccountRef.current?.accountId === updated.accountId) {
            activeAccountRef.current = updated
          }
          setAccounts(all)
        })
      }
    }
    return () => {
      alive = false
      if (authChannelRef.current === channel) authChannelRef.current = null
      channel?.close()
    }
  }, [])

  const expireSession = useCallback(async (session: StoredAccountSession) => {
    if (session.authMode === "desktop_sso") return
    expiredAccountsRef.current.add(session.accountId)
    await vault.removeAccountSession(session.accountId)
    try {
      sessionStorage.setItem(SESSION_EXPIRED_FLAG, session.user?.email ?? "")
    } catch {
      // Ignore storage failures
    }
    const rest = await vault.listAccounts()
    invalidateDriveQuota({ clear: true })
    setAccounts(rest)
    setActiveAccountId((prev) => (prev === session.accountId ? (rest[0]?.accountId ?? null) : prev))
    broadcastAuthSync({
      type: "session_expired",
      accountId: session.accountId,
      email: session.user?.email ?? undefined,
    })
  }, [broadcastAuthSync])

  const getFreshAccessToken = useCallback(async (): Promise<string> => {
    const current = activeAccountRef.current
    if (!current) throw new Error("Not signed in")

    // Desktop SSO custody: Connector refreshes and manages the token natively.
    if (current.authMode === "desktop_sso") {
      const bridge = getDesktopBridge()
      if (!bridge) throw new Error("Desktop bridge unavailable")
      const inflight = refreshInFlightRef.current.get(current.accountId)
      if (inflight) return inflight
      const task = (async () => {
        try {
          const tok = await bridge.auth.getAccessToken(60)
          return tok.access_token
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
            /(not signed in|not logged in|unauthenticated|session expired|refresh failed|invalid_grant|\b401\b|\b403\b)/iu.test(
              msg
            )
          ) {
            setDesktopSsoUser(null)
            void refreshDesktopState()
            throw new SessionExpiredError(msg)
          }
          throw err
        }
      })()
      refreshInFlightRef.current.set(current.accountId, task)
      try {
        return await task
      } finally {
        if (refreshInFlightRef.current.get(current.accountId) === task) {
          refreshInFlightRef.current.delete(current.accountId)
        }
      }
    }

    if (expiredAccountsRef.current.has(current.accountId)) throw new SessionExpiredError()
    if (current.expiresAt - Date.now() > 60_000) {
      return current.accessToken
    }
    if (!current.refreshToken) {
      if (current.expiresAt <= Date.now()) {
        await expireSession(current)
        throw new SessionExpiredError()
      }
      return current.accessToken
    }
    const inflight = refreshInFlightRef.current.get(current.accountId)
    if (inflight) return inflight

    const task = withCrossTabLock(`aa-v3-token-refresh:${current.accountId}`, async () => {
      const stored =
        (await vault.listAccounts()).find((a) => a.accountId === current.accountId) ?? current
      let next: StoredAccountSession
      let didRefresh = false
      if (stored.expiresAt - Date.now() > 60_000) {
        const liveUser =
          activeAccountRef.current?.accountId === stored.accountId
            ? activeAccountRef.current.user
            : stored.user
        next = { ...stored, user: liveUser }
      } else if (!stored.refreshToken) {
        if (stored.expiresAt <= Date.now()) {
          await expireSession(stored)
          throw new SessionExpiredError()
        }
        return stored.accessToken
      } else {
        try {
          if (stored.authMode === "oidc") {
            next = await refreshOidcSession(stored)
          } else {
            const refreshed = await refreshLocalSession(stored.serverUrl, stored.refreshToken)
            next = {
              ...stored,
              accessToken: refreshed.access_token,
              refreshToken: refreshed.refresh_token,
              expiresAt: Date.now() + refreshed.expires_in * 1000,
              user: refreshed.user,
              lastUsedAt: Date.now(),
            }
          }
          didRefresh = true
        } catch (err) {
          if (err instanceof SessionExpiredError || (err instanceof ControlApiError && err.status === 401)) {
            await expireSession(stored)
            throw new SessionExpiredError()
          }
          throw err
        }
      }
      if (didRefresh) {
        await vault.saveAccountSession(next)
        invalidateDriveQuota()
        broadcastAuthSync({ type: "session_updated", accountId: next.accountId })
      }
      const tokenChanged =
        didRefresh ||
        next.accessToken !== current.accessToken ||
        next.expiresAt !== current.expiresAt ||
        next.refreshToken !== current.refreshToken
      if (activeAccountRef.current?.accountId === next.accountId && tokenChanged) {
        activeAccountRef.current = next
      }
      if (tokenChanged) {
        setAccounts((prev) => prev.map((a) => (a.accountId === next.accountId ? next : a)))
      }
      return next.accessToken
    })
    refreshInFlightRef.current.set(current.accountId, task)
    try {
      return await task
    } finally {
      if (refreshInFlightRef.current.get(current.accountId) === task) {
        refreshInFlightRef.current.delete(current.accountId)
      }
    }
  }, [broadcastAuthSync, expireSession, refreshDesktopState])

  const lastMeRefreshRef = useRef<{ accountId: string; at: number }>({ accountId: "", at: 0 })

  const refreshAccountProfile = useCallback(
    async (force = false): Promise<UserView | null> => {
      const acct = activeAccountRef.current
      if (!acct) return null
      const nowMs = Date.now()
      if (
        !force &&
        lastMeRefreshRef.current.accountId === acct.accountId &&
        nowMs - lastMeRefreshRef.current.at < 15_000
      ) {
        return acct.user
      }
      lastMeRefreshRef.current = { accountId: acct.accountId, at: nowMs }
      try {
        const tok = await getFreshAccessToken()
        const freshUser = await fetchMe(acct.serverUrl, tok, { force })
        if (activeAccountRef.current?.accountId !== acct.accountId) return null
        const prevUser = activeAccountRef.current.user
        const userChanged = JSON.stringify(prevUser) !== JSON.stringify(freshUser)
        const entitlementsChanged =
          prevUser.plan !== freshUser.plan ||
          JSON.stringify(prevUser.entitlements ?? {}) !== JSON.stringify(freshUser.entitlements ?? {})
        if (userChanged) {
          if (acct.authMode === "desktop_sso") {
            setDesktopSsoUser({ accountId: acct.accountId, user: freshUser })
          } else {
            await withCrossTabLock(`aa-v3-token-refresh:${acct.accountId}`, async () => {
              const latest = (await vault.listAccounts()).find((a) => a.accountId === acct.accountId)
              if (latest) await vault.saveAccountSession({ ...latest, user: freshUser })
            })
            const live = activeAccountRef.current
            if (live?.accountId === acct.accountId) activeAccountRef.current = { ...live, user: freshUser }
            setAccounts((prev) => prev.map((a) => (a.accountId === acct.accountId ? { ...a, user: freshUser } : a)))
          }
        }
        if (force || entitlementsChanged) {
          invalidateDriveQuota()
        }
        return freshUser
      } catch (err) {
        if (err instanceof ControlApiError && err.status === 401) {
          if (acct.authMode === "desktop_sso") {
            setDesktopSsoUser(null)
            void refreshDesktopState()
          } else {
            void expireSession(acct)
          }
        }
        return null
      }
    },
    [expireSession, getFreshAccessToken, refreshDesktopState]
  )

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
        tunnelAccountRef.current === accountId &&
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
                  isCurrent() ? applySessionMergeEvent(prev, { source: "control_plane", result: res }, localE2eeSet) : prev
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
                    isCurrent() ? applySessionMergeEvent(
                      prev,
                      { source: "control_plane", result: res },
                      localE2eeSet
                    ) : prev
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
        const local = Boolean(dev.is_local || tunnels.isLocalDevice(dev.id))
        const localRoute = radarLocalWatchRouteRef.current
        const isCurrentDevice = () => isCurrent() && (!local ||
          (radarLocalWatchRouteRef.current === localRoute && !liveSessionWatchDevicesRef.current.has(dev.id)))
        if (dev.presence === "offline") {
          setMergeState((prev) =>
            isCurrent() ? applySessionMergeEvent(
              prev,
              {
                source: "client_tunnel",
                result: { device_id: dev.id, status: "offline" },
              },
              localE2eeSet
            ) : prev
          )
          return
        }
        const seq = (directRefreshSeqRef.current.get(dev.id) ?? 0) + 1
        directRefreshSeqRef.current.set(dev.id, seq)
        try {
          const payload = await tunnels.listSessions(dev)
          if (!isCurrentDevice() || directRefreshSeqRef.current.get(dev.id) !== seq) return
          setMergeState((prev) =>
            isCurrentDevice() && directRefreshSeqRef.current.get(dev.id) === seq ? applySessionMergeEvent(
              prev,
              {
                source: "client_tunnel",
                result: { device_id: dev.id, status: "ok", value: payload },
              },
              localE2eeSet
            ) : prev
          )
          if (!dev.is_local) {
            void vault.saveDeviceSessionCache(accountId, dev.id, payload)
          }
        } catch (err) {
          if (!isCurrentDevice() || directRefreshSeqRef.current.get(dev.id) !== seq) return
          const code = err instanceof PairingError ? err.code : "e2e_handshake_failed"
          const message = err instanceof Error ? err.message : String(err)
          setMergeState((prev) =>
            isCurrentDevice() && directRefreshSeqRef.current.get(dev.id) === seq ? applySessionMergeEvent(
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
            ) : prev
          )
        }
      })

      await Promise.all([controlTask, ...directTasks])
    },
    []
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
      if (signal?.aborted || tunnelsRef.current !== tunnels || tunnelAccountRef.current !== accountId ||
        (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) !== accountId) return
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
  const sessionSummariesReady = Boolean(
    ready && devicesLoaded && sessionSummaryOwner && sessionSummaryOwner.tunnels === tunnelManager &&
    sessionSummaryOwner.identity === clientIdentity &&
    sessionSummaryOwner.accountId === (currentAccountId ?? OFFLINE_ACCOUNT_ID)
  )
  const radarSummaryDisconnected = radarSummaryHealth?.owner === tunnelManager ? radarSummaryHealth.disconnected : undefined
  const radarLocalSummariesReady = Boolean(radarLocalWatchRoute.scope && radarSummaryHealth?.owner === tunnelManager &&
    radarSummaryHealth.localEpoch === radarLocalWatchRoute)

  useEffect(() => {
    const abort = new AbortController()
    if (!ready || !clientIdentity || (!activeAccount && !desktopMode)) {
      queueMicrotask(() => {
        if (abort.signal.aborted) return
        setCloudDevices([])
        setCloudRelayedPeersByHost({})
        prevCloudDeviceIdsRef.current = new Set()
        setDevicesLoaded(ready && !activeAccount && !desktopMode)
        setDeviceTrusts({})
        setMergeState(createSessionMergeState())
        setSessionSummaryOwner(null)
        setRadarSummaryHealth(null)
        setDeviceProjectsMap({})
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
        tunnelsRef.current = null
        tunnelAccountRef.current = null
        setControlClient(null)
        setTunnelManager(null)
      })
      return () => {
        abort.abort()
      }
    }

    const acct = activeAccount
    const effectiveAccountId = acct?.accountId ?? OFFLINE_ACCOUNT_ID
    const control = acct
      ? new ControlPlaneClient({
          serverUrl: acct.serverUrl,
          getAccessToken: async (): Promise<string> => {
            if (!isCurrent()) throw new SessionExpiredError()
            const token = await getFreshAccessToken()
            if (!isCurrent()) throw new SessionExpiredError()
            return token
          },
          clientId: clientIdentity.clientId,
        })
      : null

    const localProvider = desktopMode
      ? {
          getConnection: () => localConnRef.current,
          refreshConnection: async () => {
            const bridge = getDesktopBridge()
            if (!bridge) return null
            const revision = desktopStateRevisionRef.current
            const fresh = await bridge.connector.refreshLocalConnection()
            if (!isCurrent()) return null
            if (revision === desktopStateRevisionRef.current && !sameRadarLocalRoute(localConnRef.current, fresh)) {
              localConnRef.current = fresh
              recordRadarLocalId(fresh?.deviceId)
              updateRadarLocalWatchRoute()
              setDesktopState((prev) => (prev ? { ...prev, localConnection: fresh } : prev))
              void refreshDesktopState()
            }
            return localConnRef.current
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
    tunnelsRef.current = tunnels
    tunnelAccountRef.current = effectiveAccountId
    const isCurrent = () => !abort.signal.aborted && tunnelsRef.current === tunnels &&
      (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) === effectiveAccountId
    queueMicrotask(() => {
      if (!isCurrent()) return
      setDevicesLoaded(false)
      cloudDevicesRef.current = []
      setCloudDevices(cloudDevicesRef.current)
      setCloudRelayedPeersByHost({})
      setDeviceProjectsMap({})
      setMeshConnected(false)
      prevCloudDeviceIdsRef.current = new Set()
      deviceSnapshotKeyRef.current = ""
      directRefreshSeqRef.current.clear()
      liveSessionWatchDevicesRef.current.clear()
      attemptedProjectCwdsRef.current.clear()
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
      if (!isCurrent()) return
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
      setSessionSummaryOwner({ accountId: effectiveAccountId, tunnels, identity: clientIdentity })

      // If offline Desktop (no cloud account), clear stale cloud state and hydrate local device sessions immediately.
      if (!acct || !control) {
        setCloudDevices([])
        setCloudRelayedPeersByHost({})
        prevCloudDeviceIdsRef.current = new Set()
        setDevicesLoaded(true)
        deviceSnapshotKeyRef.current = ""
        setMeshConnected(Boolean(localConnRef.current))
        setMeshError(null)
        setDeviceProjectsMap((prev) => {
          if (!localIdNow) return Object.keys(prev).length === 0 ? prev : {}
          const localOnly = prev[localIdNow]
          const keys = Object.keys(prev)
          if (keys.length === 0 || (keys.length === 1 && keys[0] === localIdNow)) return prev
          return localOnly ? { [localIdNow]: localOnly } : {}
        })
        if (localIdNow) {
          void vault.pruneDeviceSessionCaches(effectiveAccountId, [localIdNow])
        }
        const localOnlyDevices = devicesRef.current.filter((d) => d.is_local || (localIdNow && d.id === localIdNow))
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
      if (!isCurrent()) return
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
          setDeviceProjectsMap((prev) => {
            if (!(nextDev.id in prev)) return prev
            const copy = { ...prev }
            delete copy[nextDev.id]
            return copy
          })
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
            if (!isCurrent()) return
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
              setDeviceProjectsMap((prev) => {
                let changed = false
                const next: Record<string, ProjectRecordView[]> = {}
                for (const [id, list] of Object.entries(prev)) {
                  if (validIds.has(id)) next[id] = list
                  else changed = true
                }
                return changed ? next : prev
              })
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
                setDeviceProjectsMap((prev) => {
                  if (!(ev.device_id in prev)) return prev
                  const copy = { ...prev }
                  delete copy[ev.device_id]
                  return copy
                })
                void vault.deleteDeviceSessionCache(acct.accountId, ev.device_id)
              }
            }
          }
        } catch (err) {
          if (!isCurrent()) return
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
        if (!isCurrent()) return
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
      void control?.close()
      void tunnels.closeAll()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, currentAccountId, desktopMode, clientIdentity, getFreshAccessToken, recordRadarLocalId, refreshAccountProfile, refreshDesktopState, refreshSessionsInternal, updateRadarLocalWatchRoute])

  const refreshCloudRelayedPeers = useCallback(async (hostDeviceId?: string) => {
    const tunnels = tunnelsRef.current
    const accountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
    if (!tunnels || tunnelAccountRef.current !== accountId) return
    const isCurrent = () => tunnelsRef.current === tunnels &&
      (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) === accountId
    const trusts = deviceTrustsRef.current
    const hosts = devicesRef.current.filter((d) => {
      if (hostDeviceId && d.id !== hostDeviceId) return false
      if (d.is_local || d.is_lan || isSharedDevice(d)) return false
      if (d.presence !== "online") return false
      const remoteEnc = isRemoteEncryptedDevice(d, {
        isLocalDevice: (id) => tunnels.isLocalDevice(id),
        hasTrust: Boolean(trusts[d.id]),
      })
      if (remoteEnc) {
        if (!trusts[d.id]) return false
        if (!hostDeviceId && !activatedEncryptedRef.current.has(d.id)) return false
      }
      return true
    })
    await Promise.all(
      hosts.map(async (host) => {
        try {
          const res = await tunnels.listDeviceLanPeers(host, false)
          if (!isCurrent()) return
          if (!res.supported) {
            setCloudRelayedPeersByHost((prev) => {
              if (!isCurrent()) return prev
              if (!(host.id in prev)) return prev
              const copy = { ...prev }
              delete copy[host.id]
              return copy
            })
            return
          }
          setCloudRelayedPeersByHost((prev) => {
            if (!isCurrent()) return prev
            const existing = prev[host.id]
            const nextList = res.peers
            if (existing && JSON.stringify(existing) === JSON.stringify(nextList)) return prev
            if (nextList.length === 0) {
              if (!(host.id in prev)) return prev
              const copy = { ...prev }
              delete copy[host.id]
              return copy
            }
            return { ...prev, [host.id]: nextList }
          })
        } catch {
          // Keep last known relayed peers on transient errors
        }
      })
    )
  }, [])
  const refreshCloudRelayedPeersRef = useRef(refreshCloudRelayedPeers)
  useIsomorphicLayoutEffect(() => {
    refreshCloudRelayedPeersRef.current = refreshCloudRelayedPeers
  }, [refreshCloudRelayedPeers])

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
  useIsomorphicLayoutEffect(() => {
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
  }, [tunnelManager, lanPeers, devices])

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
  }, [lanPeerOnlineKey, tunnelManager, refreshSessionsInternal])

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
      const validIds = new Set([dev.id, ...devicesRef.current.filter((d) => d.is_lan).map((d) => d.id)])
      setMergeState((prev) => retainDeviceSessions(prev, validIds))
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
  }, [localDeviceId, localDeviceMode, tunnelManager, refreshSessionsInternal])

  const refreshDeviceProjects = useCallback(async (deviceId?: string) => {
    const tunnels = tunnelsRef.current
    if (!tunnels) return
    const key = deviceId ?? "*"
    if (projectsRefreshRef.current.has(key)) return
    projectsRefreshRef.current.add(key)
    try {
      const trusts = deviceTrustsRef.current
      const targets = devicesRef.current.filter((d) => {
        if (deviceId && d.id !== deviceId) return false
        if (d.presence !== "online") return false
        const remoteEnc = isRemoteEncryptedDevice(d, {
          isLocalDevice: (id) => tunnels.isLocalDevice(id),
          hasTrust: Boolean(trusts[d.id]),
        })
        if (remoteEnc) {
          if (!trusts[d.id]) return false
          if (!deviceId && !activatedEncryptedRef.current.has(d.id)) return false
        }
        return true
      })
      await Promise.all(
        targets.map(async (dev) => {
          try {
            const res = await tunnels.listProjects(dev, true)
            setProjectsForDevice(dev.id, res.projects)
          } catch {
            // Keep last known projects for this device
          }
        })
      )
    } finally {
      projectsRefreshRef.current.delete(key)
    }
  }, [setProjectsForDevice])
  useIsomorphicLayoutEffect(() => {
    refreshDeviceProjectsRef.current = refreshDeviceProjects
  }, [refreshDeviceProjects])

  // Follow every reachable non-encrypted device and every user-activated paired encrypted device:
  // encrypted devices stay disconnected until the user clicks into them (opening their dedicated Mesh on demand).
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
  const startSessionWatch = useCallback((
    dev: DeviceRecord,
    tunnelManager: DeviceTunnelManager,
    accountId: string,
    signal: AbortSignal,
    localRoute?: RadarLocalWatchRoute,
  ) => {
    const isCurrent = () => !signal.aborted && tunnelsRef.current === tunnelManager &&
      (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) === accountId &&
      (localRoute ? radarLocalWatchRouteRef.current === localRoute : localConnRef.current?.deviceId !== dev.id)
    const liveWatchDevices = liveSessionWatchDevicesRef.current
    void (async () => {
      const HEALTHY_SESSION_WATCH_RESET_MS = 10_000
      let attempt = 0
      while (isCurrent()) {
        const streamStartedAt = Date.now()
        let sawSnapshot = false
        try {
          const stream = observeRadarSummaryStream(tunnelManager.watchDeviceSessions(dev, signal), isCurrent, (fresh) => {
            if (!fresh) liveWatchDevices.delete(dev.id)
            setRadarSummaryHealth((previous) => {
              if (!isCurrent()) return previous
              const current = previous?.owner === tunnelManager ? previous : null
              const disconnected = new Set(current?.disconnected)
              const nextEpoch = localRoute && fresh ? localRoute : current?.localEpoch ?? null
              const changed = fresh ? disconnected.delete(dev.id) : !disconnected.has(dev.id)
              if (!fresh) disconnected.add(dev.id)
              return changed || nextEpoch !== current?.localEpoch || !current
                ? { owner: tunnelManager, disconnected, localEpoch: nextEpoch }
                : current
            })
          })
          for await (const ev of stream) {
            if (!isCurrent()) return
            if (Date.now() - streamStartedAt >= HEALTHY_SESSION_WATCH_RESET_MS) {
              attempt = 0
            }
            if (ev.type === "sessions_snapshot") {
              sawSnapshot = true
              liveWatchDevices.add(dev.id)
            }
            // A newly opened local stream must establish its own complete slice first.
            if (localRoute && !sawSnapshot) continue
            setMergeState((prev) => {
              if (!isCurrent()) return prev
              const next = applyDeviceSessionsWatchEvent(prev, dev.id, ev, (s) =>
                mapAapSessionSummary(s, dev.id)
              )
              if (next === prev) return prev
              const slice = next.byDevice[dev.id]
              if (slice) {
                void vault.saveDeviceSessionCache(accountId, dev.id, {
                  projects: slice.projects,
                  sessions: slice.sessions,
                })
              }
              return next
            })
            if (ev.type === "session_upsert") {
              const knownProjects = deviceProjectsMapRef.current[dev.id] ?? []
              const resolvedCwd = resolveProjectCwd(ev.session.cwd, {
                deviceId: dev.id,
                agent: ev.session.agent?.id,
                tempContext: buildTemporarySessionContext([dev.id], tunnelManager),
                explicitManualCwds: explicitProjectCwdSet(knownProjects),
              })
              if (resolvedCwd && !knownProjects.some((p) => p.cwd === resolvedCwd)) {
                const cwdKey = `${dev.id}\0${resolvedCwd}`
                const nowMs = Date.now()
                const lastAttempt = attemptedProjectCwdsRef.current.get(cwdKey) ?? 0
                if (nowMs - lastAttempt >= PROJECT_CWD_REFRESH_COOLDOWN_MS) {
                  attemptedProjectCwdsRef.current.set(cwdKey, nowMs)
                  void refreshDeviceProjects(dev.id)
                }
              }
            }
          }
        } catch (err) {
          if (!isCurrent()) return
          if (
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
            isMethodNotFound(err) ||
            (err instanceof PairingError &&
              (err.code === "tunnel_revoked" || err.code === "e2e_not_paired" || err.code === "e2e_required_locally"))
          ) {
            return
          }
          // A device that cannot be watched keeps the list it was read with; try again in a moment.
        }
        if (!isCurrent()) return
        if (Date.now() - streamStartedAt >= HEALTHY_SESSION_WATCH_RESET_MS) {
          attempt = 0
        }
        attempt++
        const outcome = await sleepAbortableWithWake(
          jitteredBackoffMs(attempt, 1000, 30_000),
          signal
        )
        if (outcome === "aborted") return
        if (outcome === "woken") attempt = 0
      }
    })()
  }, [refreshDeviceProjects])

  // Local profile/route changes require a fresh snapshot without restarting remote subscriptions.
  useEffect(() => {
    const dev = localDeviceRef.current
    if (!sessionSummariesReady || !tunnelManager || !dev ||
      radarLocalWatchRoute.connection?.deviceId !== dev.id) return
    const abort = new AbortController()
    const liveWatchDevices = liveSessionWatchDevicesRef.current
    startSessionWatch(dev, tunnelManager, currentAccountId ?? OFFLINE_ACCOUNT_ID, abort.signal, radarLocalWatchRoute)
    return () => {
      abort.abort()
      liveWatchDevices.delete(dev.id)
    }
  }, [currentAccountId, localDeviceId, localDeviceMode, radarLocalWatchRoute, sessionSummariesReady, startSessionWatch, tunnelManager])

  const remoteWatchedDevicesKey = devices
    .filter((d) => !d.is_local && d.id !== localDeviceId && d.presence !== "offline" &&
      (!isRemoteEncryptedDevice(d, { hasTrust: Boolean(deviceTrusts[d.id]) }) ||
        (activatedEncryptedIds.has(d.id) && Boolean(deviceTrusts[d.id]))))
    .map((d) => `${d.id}:${d.mode_hint}:${d.lan_relay_host_id ?? ""}`)
    .sort()
    .join("|")
  useEffect(() => {
    if (!sessionSummariesReady || !tunnelManager || !remoteWatchedDevicesKey) return
    const abort = new AbortController()
    const liveWatchDevices = liveSessionWatchDevicesRef.current
    const accountId = currentAccountId ?? OFFLINE_ACCOUNT_ID
    const remote = devicesRef.current.filter((d) => !d.is_local && !tunnelManager.isLocalDevice(d.id) &&
      d.presence !== "offline" && (!isRemoteEncryptedDevice(d, { hasTrust: Boolean(deviceTrustsRef.current[d.id]) }) ||
        (activatedEncryptedRef.current.has(d.id) && Boolean(deviceTrustsRef.current[d.id]))))
    for (const dev of remote) startSessionWatch(dev, tunnelManager, accountId, abort.signal)
    return () => {
      abort.abort()
      for (const dev of remote) liveWatchDevices.delete(dev.id)
    }
  }, [currentAccountId, remoteWatchedDevicesKey, sessionSummariesReady, startSessionWatch, tunnelManager])

  useEffect(() => {
    if (!sessionSummariesReady || !tunnelManager || !watchedDevicesKey) return
    const abort = new AbortController()
    const accountId = currentAccountId ?? OFFLINE_ACCOUNT_ID
    const isCurrent = () => !abort.signal.aborted && tunnelsRef.current === tunnelManager &&
      (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) === accountId
    const watched = devicesRef.current.filter((d) => {
      if (d.presence === "offline") return false
      if (isRemoteEncryptedDevice(d, {
        isLocalDevice: (id) => tunnelManager.isLocalDevice(id),
        hasTrust: Boolean(deviceTrustsRef.current[d.id]),
      })) {
        return activatedEncryptedRef.current.has(d.id) && Boolean(deviceTrustsRef.current[d.id])
      }
      return true
    })
    for (const dev of watched) {

      // Live device settings, project mutations, and paired-client stream (`aa.v3.Device/watch`).
      void (async () => {
        const HEALTHY_DEVICE_WATCH_RESET_MS = 10_000
        let attempt = 0
        let sawFirstSnapshot = false
        while (!abort.signal.aborted) {
          const streamStartedAt = Date.now()
          try {
            for await (const ev of tunnelManager.watchDevice(dev, abort.signal)) {
              if (!isCurrent()) return
              if (Date.now() - streamStartedAt >= HEALTHY_DEVICE_WATCH_RESET_MS) {
                attempt = 0
              }
              if ((ev.type === "snapshot" || ev.type === "projects_updated") && ev.projects) {
                setProjectsForDevice(dev.id, ev.projects)
              }
              if ((ev.type === "snapshot" || ev.type === "settings_updated") && ev.info) {
                const info = ev.info
                deviceInfoCache.patchFromDeviceInfo(tunnelManager, dev.id, info, dev.mode_hint)
                if (ev.type === "settings_updated") {
                  const nextName = info.device_name?.trim() || undefined
                  const nextColor = info.device_color ?? info.settings.device_color ?? null
                  setCloudDevices((prev) => {
                    if (!isCurrent()) return prev
                    let changed = false
                    const next = prev.map((d) => {
                      if (d.id !== dev.id) return d
                      if ((!nextName || d.name === nextName) && (d.color ?? null) === nextColor) return d
                      changed = true
                      return { ...d, ...(nextName ? { name: nextName } : {}), color: nextColor }
                    })
                    if (changed) cloudDevicesRef.current = next
                    return changed ? next : prev
                  })
                  if (tunnelManager.isLocalDevice(dev.id)) {
                    void refreshDesktopState()
                  }
                }
                if (!dev.is_local && !dev.is_lan && !isSharedDevice(dev)) {
                  void refreshCloudRelayedPeersRef.current(dev.id)
                }
              }
              if ((ev.type === "snapshot" || ev.type === "update_updated") && ev.update) {
                deviceInfoCache.patchRemoteUpdate(tunnelManager, dev.id, ev.update)
              }
              if (ev.type === "snapshot") {
                if (sawFirstSnapshot) {
                  deviceInfoCache.bumpPairedClients(tunnelManager, dev.id)
                }
                sawFirstSnapshot = true
              } else if (ev.type === "paired_clients_updated") {
                deviceInfoCache.bumpPairedClients(tunnelManager, dev.id)
              }
            }
          } catch (err) {
            if (
              err instanceof SessionExpiredError ||
              (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
              isMethodNotFound(err) ||
              (err instanceof PairingError &&
                (err.code === "tunnel_revoked" || err.code === "e2e_not_paired" || err.code === "e2e_required_locally"))
            ) {
              return
            }
          }
          if (abort.signal.aborted) return
          if (Date.now() - streamStartedAt >= HEALTHY_DEVICE_WATCH_RESET_MS) {
            attempt = 0
          }
          attempt++
          const outcome = await sleepAbortableWithWake(
            jitteredBackoffMs(attempt, 1000, 30_000),
            abort.signal
          )
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      })()

      // Live agent runtime & scratch_dirs stream (`aa.v3.Agents/watch`) so sidebar, /new, and device views stay in sync.
      void (async () => {
        const HEALTHY_AGENTS_WATCH_RESET_MS = 10_000
        let attempt = 0
        while (!abort.signal.aborted) {
          const streamStartedAt = Date.now()
          const byId = new Map<string, AgentsListResponseAgentInfo>()
          try {
            for await (const ev of tunnelManager.watchAgents(dev, abort.signal)) {
              if (!isCurrent()) return
              if (Date.now() - streamStartedAt >= HEALTHY_AGENTS_WATCH_RESET_MS) {
                attempt = 0
              }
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
            if (
              err instanceof SessionExpiredError ||
              (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
              isMethodNotFound(err) ||
              (err instanceof PairingError &&
                (err.code === "tunnel_revoked" || err.code === "e2e_not_paired" || err.code === "e2e_required_locally"))
            ) {
              return
            }
          }
          if (abort.signal.aborted) return
          if (Date.now() - streamStartedAt >= HEALTHY_AGENTS_WATCH_RESET_MS) {
            attempt = 0
          }
          attempt++
          const outcome = await sleepAbortableWithWake(
            jitteredBackoffMs(attempt, 1000, 30_000),
            abort.signal
          )
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      })()
    }
    return () => abort.abort()
  }, [currentAccountId, sessionSummariesReady, tunnelManager, watchedDevicesKey, refreshDesktopState, setProjectsForDevice])

  const refreshDevices = useCallback(async (opts?: { refreshSessions?: boolean }) => {
    await refreshDesktopState()
    const control = controlRef.current
    const tunnels = tunnelsRef.current
    const acct = activeAccountRef.current
    const accountId = acct?.accountId ?? OFFLINE_ACCOUNT_ID
    if (!tunnels || tunnelAccountRef.current !== accountId) return
    const isCurrent = () => tunnelsRef.current === tunnels &&
      (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) === accountId
    if (!control || !acct) {
      const validIds = new Set(devicesRef.current.map((d) => d.id))
      setMergeState((prev) => retainDeviceSessions(prev, validIds))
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
    try {
      const prevCloudById = new Map(cloudDevicesRef.current.map((d) => [d.id, d]))
      const list = await control.listDevices()
      if (!isCurrent()) return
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
      void vault.pruneDeviceSessionCaches(acct.accountId, validIds)
      const newlyReachable = combined.filter((d) => {
        if (d.presence !== "online") return false
        const prev = prevCloudById.get(d.id)
        return !prev || prev.presence !== "online"
      })
      if (opts?.refreshSessions) {
        await refreshSessionsInternal(acct.accountId, control, tunnels, combined, deviceTrustsRef.current)
      } else if (newlyReachable.length > 0) {
        await refreshSessionsInternal(acct.accountId, control, tunnels, newlyReachable, deviceTrustsRef.current)
      }
    } catch (err) {
      if (!isCurrent()) return
      setMeshConnected(false)
      setMeshError(err instanceof Error ? err.message : String(err))
    }
  }, [refreshDesktopState, refreshSessionsInternal])

  const refreshSessions = useCallback(
    async (deviceId?: string) => {
      const control = controlRef.current
      const tunnels = tunnelsRef.current
      const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
      if (!tunnels || tunnelAccountRef.current !== effectiveAccountId) return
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
        const local = Boolean(dev.is_local || tunnels.isLocalDevice(dev.id))
        const localRoute = radarLocalWatchRouteRef.current
        const seq = (directRefreshSeqRef.current.get(dev.id) ?? 0) + 1
        directRefreshSeqRef.current.set(dev.id, seq)
        const isCurrent = () => tunnelsRef.current === tunnels && directRefreshSeqRef.current.get(dev.id) === seq &&
          (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) === effectiveAccountId &&
          (!local || radarLocalWatchRouteRef.current === localRoute)
        try {
          const payload = await tunnels.listSessions(dev)
          if (!isCurrent()) return
          setMergeState((prev) =>
            isCurrent() ? applySessionMergeEvent(
              prev,
              { source: "client_tunnel", result: { device_id: dev.id, status: "ok", value: payload } },
              localE2eeSet
            ) : prev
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
    [refreshSessionsInternal]
  )

  const prependLocalSession = useCallback((session: SessionSummary, previewTitle?: string) => {
    setMergeState((prev) => prependDeviceSession(prev, session, previewTitle))
  }, [])

  const patchLocalSessionMeta = useCallback(
    (
      deviceId: string,
      sessionId: string,
      patch: Partial<Pick<SessionSummary, "archived" | "pinned" | "unread" | "title">>
    ) => {
      setMergeState((prev) => patchDeviceSessionMeta(prev, deviceId, sessionId, patch))
    },
    []
  )

  // Fetch persistent projects whenever reachable devices change or an encrypted device is activated.
  const projectFetchKey = `${watchedDevicesKey}::${activatedEncryptedKey}::${trustedDevicesKey}`
  useEffect(() => {
    if (!tunnelManager || !watchedDevicesKey) return
    void refreshDeviceProjects()
  }, [tunnelManager, watchedDevicesKey, projectFetchKey, refreshDeviceProjects])

  const connectEncryptedDeviceInternal = useCallback(
    async (deviceId: string, forceReconnect: boolean) => {
      if (!activatedEncryptedRef.current.has(deviceId)) {
        const nextSet = new Set(activatedEncryptedRef.current)
        nextSet.add(deviceId)
        activatedEncryptedRef.current = nextSet
        setActivatedEncryptedIds(nextSet)
      }
      const tunnels = tunnelsRef.current
      const dev = devicesRef.current.find((d) => d.id === deviceId)
      const trusts = deviceTrustsRef.current
      if (!tunnels || !dev || dev.presence !== "online" || !trusts[deviceId]) {
        return
      }
      const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
      if (tunnelAccountRef.current !== effectiveAccountId) return
      const isCurrent = () => tunnelsRef.current === tunnels &&
        (activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID) === effectiveAccountId
      if (!forceReconnect) {
        if (connectingEncryptedRef.current.has(deviceId)) return
        const currentStatus = encryptedMeshStatesRef.current[deviceId]?.status
        if (currentStatus === "ready" || currentStatus === "error") return
      }
      if (forceReconnect) {
        await tunnels.closeDevice(deviceId).catch(() => undefined)
        if (!isCurrent()) return
      }
      connectingEncryptedRef.current.add(deviceId)
      updateEncryptedMeshState(deviceId, { status: "connecting" })
      const localE2eeSet = new Set(Object.keys(trusts))
      try {
        const [sessionsPayload, projectsRes] = await Promise.all([
          tunnels.listSessions(dev),
          tunnels.listProjects(dev, true),
        ])
        if (!isCurrent()) return
        setMergeState((prev) =>
          isCurrent() ? applySessionMergeEvent(
            prev,
            {
              source: "client_tunnel",
              result: { device_id: dev.id, status: "ok", value: sessionsPayload },
            },
            localE2eeSet
          ) : prev
        )
        if (!dev.is_local) {
          void vault.saveDeviceSessionCache(effectiveAccountId, dev.id, sessionsPayload)
        }
        setProjectsForDevice(dev.id, projectsRes.projects)
        updateEncryptedMeshState(deviceId, { status: "ready" })
      } catch (err) {
        if (!isCurrent()) return
        const code = err instanceof PairingError ? err.code : "e2e_handshake_failed"
        const message = err instanceof Error ? err.message : String(err)
        setMergeState((prev) =>
          isCurrent() ? applySessionMergeEvent(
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
          ) : prev
        )
        updateEncryptedMeshState(deviceId, { status: "error", error: message })
      } finally {
        if (isCurrent()) connectingEncryptedRef.current.delete(deviceId)
      }
    },
    [setProjectsForDevice, updateEncryptedMeshState]
  )
  useIsomorphicLayoutEffect(() => {
    connectEncryptedDeviceRef.current = connectEncryptedDeviceInternal
  }, [connectEncryptedDeviceInternal])

  const activateEncryptedDevice = useCallback(
    async (deviceId: string) => {
      await connectEncryptedDeviceInternal(deviceId, false)
    },
    [connectEncryptedDeviceInternal]
  )

  const retryEncryptedDevice = useCallback(
    async (deviceId: string) => {
      await connectEncryptedDeviceInternal(deviceId, true)
    },
    [connectEncryptedDeviceInternal]
  )

  const findOnlineDevice = useCallback((deviceId: string) => {
    const dev = devicesRef.current.find((d) => d.id === deviceId)
    if (!dev) throw new Error("Device not found")
    return dev
  }, [])

  const ensureDeviceProject = useCallback(
    async (deviceId: string, cwd: string, name?: string) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      const created = await tunnels.ensureProject(dev, cwd, name)
      setDeviceProjectsMap((prev) => {
        const list = prev[deviceId] ?? []
        const exists = list.some((p) => p.id === created.id)
        return {
          ...prev,
          [deviceId]: exists ? list.map((p) => (p.id === created.id ? created : p)) : [created, ...list],
        }
      })
      return created
    },
    [findOnlineDevice]
  )

  const updateDeviceProject = useCallback(
    async (
      deviceId: string,
      projectId: string,
      patch: { name?: string; pinned?: boolean; archived?: boolean }
    ) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      const effectivePatch =
        patch.archived === true && patch.pinned === undefined ? { ...patch, pinned: false } : patch
      const updated = await tunnels.updateProject(dev, projectId, effectivePatch)
      setDeviceProjectsMap((prev) => {
        const list = prev[deviceId] ?? []
        const next = list.some((p) => p.id === projectId)
          ? list.map((p) => (p.id === projectId ? updated : p))
          : [updated, ...list]
        return { ...prev, [deviceId]: next }
      })
      return updated
    },
    [findOnlineDevice]
  )

  const reorderDeviceProject = useCallback(
    async (deviceId: string, projectId: string, prevId?: string | null, nextId?: string | null) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      const updated = await tunnels.reorderProject(dev, projectId, prevId, nextId)
      setDeviceProjectsMap((prev) => {
        const list = prev[deviceId] ?? []
        return { ...prev, [deviceId]: list.map((p) => (p.id === projectId ? updated : p)) }
      })
      void refreshDeviceProjects(deviceId)
      return updated
    },
    [findOnlineDevice, refreshDeviceProjects]
  )

  const deleteDeviceProject = useCallback(
    async (deviceId: string, projectId: string) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      await tunnels.deleteProject(dev, projectId)
      setDeviceProjectsMap((prev) => ({
        ...prev,
        [deviceId]: (prev[deviceId] ?? []).filter((p) => p.id !== projectId),
      }))
    },
    [findOnlineDevice]
  )

  const reorderDeviceSession = useCallback(
    async (deviceId: string, sessionId: string, prevId?: string | null, nextId?: string | null) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      await tunnels.reorderSession(dev, sessionId, prevId, nextId)
      await refreshSessions(deviceId)
    },
    [findOnlineDevice, refreshSessions]
  )

  const setDeviceSessionHidden = useCallback(
    async (
      deviceId: string,
      sessionId: string,
      hidden: boolean,
      opts?: { unpin?: boolean }
    ): Promise<{ unhidParentProject?: ProjectRecordView }> => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      const currentSession = mergeStateRef.current.byDevice[deviceId]?.sessions.find(
        (s) => s.id === sessionId
      )
      setMergeState((prev) =>
        patchDeviceSessionMeta(prev, deviceId, sessionId, {
          archived: hidden,
          ...(hidden ? { pinned: false } : {}),
        })
      )
      try {
        await tunnels.setSessionHidden(dev, sessionId, hidden, {
          unpin: hidden && Boolean(opts?.unpin || currentSession?.pinned),
        })
        let unhidParentProject: ProjectRecordView | undefined
        if (!hidden && currentSession) {
          const hiddenParent = findHiddenParentProject(
            deviceId,
            currentSession,
            deviceProjectsMapRef.current[deviceId] ?? [],
            buildTemporarySessionContext([deviceId], tunnels)
          )
          if (hiddenParent) {
            unhidParentProject = await updateDeviceProject(deviceId, hiddenParent.id, {
              archived: false,
            })
          }
        }
        return { ...(unhidParentProject ? { unhidParentProject } : {}) }
      } catch (err) {
        void refreshSessions(deviceId)
        throw err
      }
    },
    [findOnlineDevice, refreshSessions, updateDeviceProject]
  )

  const signInLocal = useCallback(
    async (params: { serverUrl: string; email: string; password: string }) => {
      const serverUrl = normalizeServerUrl(params.serverUrl)
      const identity = clientIdentity ?? (await vault.getOrCreateClientIdentity())
      const res = await loginWithPassword(serverUrl, {
        email: params.email,
        password: params.password,
        client_id: identity.clientId,
      })
      const session: StoredAccountSession = {
        accountId: `${serverUrl}::${res.user.id}`,
        serverUrl,
        authMode: "local",
        accessToken: res.access_token,
        refreshToken: res.refresh_token,
        expiresAt: Date.now() + res.expires_in * 1000,
        user: res.user,
        lastUsedAt: Date.now(),
      }
      expiredAccountsRef.current.delete(session.accountId)
      await vault.saveAccountSession(session)
      await vault.updatePreferences({ defaultServerUrl: serverUrl })
      const all = await vault.listAccounts()
      setAccounts(all.map((a) => (a.accountId === session.accountId ? { ...a, user: session.user } : a)))
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(session.accountId)
      broadcastAuthSync({ type: "session_updated", accountId: session.accountId })
    },
    [broadcastAuthSync, clientIdentity]
  )

  const registerLocal = useCallback(
    async (params: {
      serverUrl: string
      email: string
      password: string
      displayName: string
      setupToken?: string
    }) => {
      const serverUrl = normalizeServerUrl(params.serverUrl)
      const identity = clientIdentity ?? (await vault.getOrCreateClientIdentity())
      const res = await registerWithPassword(serverUrl, {
        email: params.email,
        password: params.password,
        display_name: params.displayName,
        setup_token: params.setupToken,
        client_id: identity.clientId,
      })
      const session: StoredAccountSession = {
        accountId: `${serverUrl}::${res.user.id}`,
        serverUrl,
        authMode: "local",
        accessToken: res.access_token,
        refreshToken: res.refresh_token,
        expiresAt: Date.now() + res.expires_in * 1000,
        user: res.user,
        lastUsedAt: Date.now(),
      }
      expiredAccountsRef.current.delete(session.accountId)
      await vault.saveAccountSession(session)
      await vault.updatePreferences({ defaultServerUrl: serverUrl })
      const all = await vault.listAccounts()
      setAccounts(all.map((a) => (a.accountId === session.accountId ? { ...a, user: session.user } : a)))
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(session.accountId)
      broadcastAuthSync({ type: "session_updated", accountId: session.accountId })
    },
    [broadcastAuthSync, clientIdentity]
  )

  const saveOidcAccount = useCallback(async (session: StoredAccountSession) => {
    expiredAccountsRef.current.delete(session.accountId)
    await vault.saveAccountSession(session)
    await vault.updatePreferences({ defaultServerUrl: session.serverUrl })
    const all = await vault.listAccounts()
    setAccounts(all.map((a) => (a.accountId === session.accountId ? { ...a, user: session.user } : a)))
    invalidateDriveQuota({ clear: true })
    setActiveAccountId(session.accountId)
    broadcastAuthSync({ type: "session_updated", accountId: session.accountId })
  }, [broadcastAuthSync])

  const switchAccount = useCallback(
    async (accountId: string) => {
      const target = allAccounts.find((a) => a.accountId === accountId)
      if (!target) return
      if (target.authMode !== "desktop_sso") {
        await vault.saveAccountSession({ ...target, lastUsedAt: Date.now() })
      } else {
        await vault.setActiveAccountId(accountId)
      }
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(accountId)
    },
    [allAccounts]
  )

  const signOutAccount = useCallback(
    async (accountId?: string) => {
      const id = accountId ?? activeAccountRef.current?.accountId
      if (!id) return
      const target = allAccounts.find((a) => a.accountId === id)
      const isDesktopSsoMatch =
        target?.authMode === "desktop_sso" ||
        (desktopSsoAccount !== null && desktopSsoAccount.accountId === id)
      const hasStoredSession = accounts.some((a) => a.accountId === id)

      if (isDesktopSsoMatch) {
        const bridge = getDesktopBridge()
        if (bridge) {
          const profileIdToClear = desktopState?.status?.active_profile_id ?? null
          // Close open local business streams first so even an older attached Connector drains immediately.
          const localId = localConnRef.current?.deviceId
          if (localId) {
            await tunnelsRef.current?.closeDevice(localId).catch(() => undefined)
          }
          try {
            await bridge.auth.logout({ unbind: true })
          } catch (err) {
            await refreshDesktopState()
            throw err
          }
          if (profileIdToClear && bridge.settings?.get && bridge.settings?.update) {
            try {
              const s = await bridge.settings.get()
              if (Array.isArray(s.localOnlyProfiles) && s.localOnlyProfiles.includes(profileIdToClear)) {
                await bridge.settings.update({
                  localOnlyProfiles: s.localOnlyProfiles.filter((pid) => pid !== profileIdToClear),
                })
              }
            } catch {
              // Non-fatal: sign-out already succeeded.
            }
          }
          await refreshDesktopState()
        }
        setDesktopSsoUser(null)
        invalidateDriveQuota({ clear: true })
      }

      if (hasStoredSession) {
        const stored = accounts.find((a) => a.accountId === id)
        if (stored?.authMode === "local" && stored.refreshToken) {
          await logoutLocalSession(stored.serverUrl, stored.refreshToken).catch(() => undefined)
        }
        await vault.removeAccountSession(id)
        const rest = await vault.listAccounts()
        setAccounts(rest)
        invalidateDriveQuota({ clear: true })
        setActiveAccountId(rest[0]?.accountId ?? null)
        broadcastAuthSync({ type: "signed_out", accountId: id })
      }
    },
    [accounts, allAccounts, broadcastAuthSync, desktopSsoAccount, desktopState?.status?.active_profile_id, refreshDesktopState]
  )

  const signOutAllAccounts = useCallback(async () => {
    const bridge = getDesktopBridge()
    if (bridge && desktopState?.status?.logged_in) {
      const profileIdToClear = desktopState?.status?.active_profile_id ?? null
      const localId = localConnRef.current?.deviceId
      if (localId) {
        await tunnelsRef.current?.closeDevice(localId).catch(() => undefined)
      }
      try {
        await bridge.auth.logout({ unbind: true })
      } catch (err) {
        await refreshDesktopState()
        throw err
      }
      if (profileIdToClear && bridge.settings?.get && bridge.settings?.update) {
        try {
          const s = await bridge.settings.get()
          if (Array.isArray(s.localOnlyProfiles) && s.localOnlyProfiles.includes(profileIdToClear)) {
            await bridge.settings.update({
              localOnlyProfiles: s.localOnlyProfiles.filter((pid) => pid !== profileIdToClear),
            })
          }
        } catch {
          // Non-fatal: sign-out already succeeded.
        }
      }
      await refreshDesktopState()
      setDesktopSsoUser(null)
    }
    for (const acct of accounts) {
      if (acct.authMode === "local" && acct.refreshToken) {
        await logoutLocalSession(acct.serverUrl, acct.refreshToken).catch(() => undefined)
      }
    }
    await vault.clearAllAccountSessions()
    invalidateDriveQuota({ clear: true })
    setAccounts([])
    setActiveAccountId(null)
    broadcastAuthSync({ type: "signed_out_all" })
  }, [accounts, broadcastAuthSync, desktopState?.status?.active_profile_id, desktopState?.status?.logged_in, refreshDesktopState])

  const startSasPairing = useCallback(
    async (deviceId: string, clientLabel?: string): Promise<SasPairingRequest> => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not signed in")
      const device = devicesRef.current.find((d) => d.id === deviceId)
      if (!device) throw new PairingError("device_offline", "Unknown device")
      const label =
        clientLabel?.trim() ||
        (isDesktopApp()
          ? desktopState?.status?.device_name || "Agents Anywhere Desktop"
          : typeof navigator !== "undefined"
            ? formatClientLabel(navigator.userAgent)
            : "Web Browser")
      return tunnels.startSasPairing(device, label)
    },
    [desktopState?.status?.device_name]
  )

  const pollSasPairingStatus = useCallback(
    async (deviceId: string, pairingId: string) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not signed in")
      return tunnels.pollSasPairingStatus(deviceId, pairingId)
    },
    []
  )

  const completeSasPairing = useCallback(
    async (params: {
      deviceId: string
      devicePub: string
      deviceNameHint?: string
    }): Promise<{ deviceId: string }> => {
      const tunnels = tunnelsRef.current
      const acct = activeAccountRef.current
      if (!tunnels || !acct) throw new Error("Not signed in")
      const res = await tunnels.completeSasPairing(params)
      const updatedTrusts = await vault.listDeviceTrusts(acct.accountId)
      const map: Record<string, ClientDeviceTrustRecord> = {}
      for (const t of updatedTrusts) map[t.device_id] = t
      setDeviceTrusts(map)
      deviceTrustsRef.current = map
      void connectEncryptedDeviceInternal(params.deviceId, true)
      return { deviceId: res.deviceId }
    },
    [connectEncryptedDeviceInternal]
  )

  const removeLocalDeviceTrust = useCallback(
    async (deviceId: string) => {
      const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
      await tunnelsRef.current?.closeDevice(deviceId)
      if (tunnelsRef.current) {
        deviceInfoCache.clear(tunnelsRef.current, deviceId)
      }
      await vault.removeDeviceTrust(effectiveAccountId, deviceId)
      await vault.deleteDeviceSessionCache(effectiveAccountId, deviceId)
      setMergeState((prev) => removeDeviceSessions(prev, deviceId))
      setDeviceTrusts((prev) => {
        const next = { ...prev }
        delete next[deviceId]
        deviceTrustsRef.current = next
        return next
      })
      if (activatedEncryptedRef.current.has(deviceId)) {
        const nextSet = new Set(activatedEncryptedRef.current)
        nextSet.delete(deviceId)
        activatedEncryptedRef.current = nextSet
        setActivatedEncryptedIds(nextSet)
      }
      connectingEncryptedRef.current.delete(deviceId)
      updateEncryptedMeshState(deviceId, null)
      setDeviceProjectsMap((prev) => {
        if (!(deviceId in prev)) return prev
        const next = { ...prev }
        delete next[deviceId]
        return next
      })
    },
    [updateEncryptedMeshState]
  )

  const clearRevokedRepairDevice = useCallback(() => {
    setRevokedRepairDevice(null)
  }, [])

  // When an encrypted remote device revokes this client, clear its local pin immediately and open re-pairing.
  useEffect(() => {
    if (!tunnelManager) return
    return tunnelManager.onClientRevoked((deviceId) => {
      if (revokingDeviceIdsRef.current.has(deviceId)) return
      if (tunnelManager.isLocalDevice(deviceId)) return
      if (!deviceTrustsRef.current[deviceId]) return
      const dev = devicesRef.current.find((d) => d.id === deviceId)
      if (dev && dev.mode_hint === "normal") return
      revokingDeviceIdsRef.current.add(deviceId)
      void (async () => {
        try {
          await removeLocalDeviceTrust(deviceId)
          setRevokedRepairDevice({ id: deviceId, name: dev?.name ?? deviceId })
        } finally {
          revokingDeviceIdsRef.current.delete(deviceId)
        }
      })()
    })
  }, [removeLocalDeviceTrust, tunnelManager])

  const normalModeDowngradeDevices = useMemo(
    () =>
      devices.filter(
        (d) => !d.is_local && !isLocalDevice(d.id) && d.mode_hint === "normal" && Boolean(deviceTrusts[d.id])
      ),
    [deviceTrusts, devices, isLocalDevice]
  )

  const confirmNormalModeFallback = useCallback(
    async (deviceId: string) => {
      await removeLocalDeviceTrust(deviceId)
      await refreshSessions(deviceId)
      void refreshDeviceProjects(deviceId)
    },
    [refreshDeviceProjects, refreshSessions, removeLocalDeviceTrust]
  )

  const updatePreferences = useCallback(async (patch: Partial<UserPreferences>) => {
    const next = await vault.updatePreferences(patch)
    setPreferences(next)
    return next
  }, [])

  const setOrchesEnabled = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(enabled ? { orchesEnabled: true } : { orchesEnabled: false, assistantPrimary: false })
    },
    [updatePreferences]
  )

  const setOrchesAssistantEnabled = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(
        enabled
          ? { orchesEnabled: true, orchesAssistantEnabled: true }
          : { orchesAssistantEnabled: false, assistantPrimary: false }
      )
    },
    [updatePreferences]
  )

  const setAssistantPrimary = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(
        enabled
          ? { orchesEnabled: true, orchesAssistantEnabled: true, assistantPrimary: true }
          : { assistantPrimary: false }
      )
    },
    [updatePreferences]
  )

  const updateDeviceAppearance = useCallback(
    async (deviceId: string, patch: { name?: string; color?: string | null }) => {
      const cleanedName = patch.name !== undefined ? patch.name.trim() : undefined
      const nextColor = patch.color !== undefined ? (patch.color?.trim().toLowerCase() || null) : undefined
      if (cleanedName === "" && nextColor === undefined) return

      const target = devicesRef.current.find((d) => d.id === deviceId) ?? null
      const local = Boolean(target?.is_local || isLocalDevice(deviceId))
      const lan = Boolean(target?.is_lan)
      const tunnels = tunnelsRef.current
      const control = controlRef.current

      // Optimistic local cache update for instant UI feedback across sidebar & headers.
      if (nextColor !== undefined) {
        const nextMap = { ...(preferences.deviceColors ?? {}) }
        if (nextColor) nextMap[deviceId] = nextColor
        else delete nextMap[deviceId]
        void updatePreferences({ deviceColors: nextMap })
      }
      if (lan) {
        setLanPeers((prev) =>
          prev.map((p) =>
            p.peer_device_id === deviceId
              ? {
                  ...p,
                  ...(cleanedName ? { name: cleanedName } : {}),
                  ...(nextColor !== undefined ? { device_color: nextColor } : {}),
                }
              : p
          )
        )
      }
      setCloudDevices((prev) => {
        const next = prev.map((d) =>
          d.id === deviceId
            ? {
                ...d,
                ...(cleanedName ? { name: cleanedName } : {}),
                ...(nextColor !== undefined ? { color: nextColor } : {}),
              }
            : d
        )
        cloudDevicesRef.current = next
        return next
      })
      if (tunnels) {
        deviceInfoCache.patchAppearance(tunnels, deviceId, {
          ...(cleanedName ? { name: cleanedName } : {}),
          ...(nextColor !== undefined ? { color: nextColor } : {}),
        })
      }
      if (cleanedName) {
        const existingTrust = deviceTrustsRef.current[deviceId]
        const acctId = activeAccountRef.current?.accountId
        if (existingTrust && existingTrust.device_name_hint !== cleanedName) {
          const updatedTrust: ClientDeviceTrustRecord = { ...existingTrust, device_name_hint: cleanedName }
          const nextTrusts = { ...deviceTrustsRef.current, [deviceId]: updatedTrust }
          deviceTrustsRef.current = nextTrusts
          setDeviceTrusts(nextTrusts)
          if (acctId) {
            void vault.saveDeviceTrust(acctId, updatedTrust).catch(() => undefined)
          }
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
              hasTrust: Boolean(deviceTrustsRef.current[target.id]),
            }) ||
            Boolean(deviceTrustsRef.current[target.id]))
      )

      if (canUseTunnel && tunnels && target) {
        const updated = await tunnels.updateDeviceSettings(target, {
          ...(cleanedName ? { device_name: cleanedName } : {}),
          ...(nextColor !== undefined ? { device_color: nextColor } : {}),
        })
        deviceInfoCache.patchSettings(tunnels, deviceId, updated)
        persistedToDevice = true
      }

      const shouldSyncCloud = Boolean(!lan && control && (!local || desktopState?.status?.mode))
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

      if (local) {
        await refreshDesktopState()
      }
      if (lan) {
        await refreshLanPeers()
      }
      if (shouldSyncCloud) {
        await refreshDevices({ refreshSessions: false })
      }
    },
    [desktopState?.status?.mode, isLocalDevice, preferences.deviceColors, refreshDesktopState, refreshDevices, refreshLanPeers, updatePreferences]
  )

  const resetBrowserVault = useCallback(async () => {
    const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
    const trustIds = Object.keys(deviceTrustsRef.current)
    await tunnelsRef.current?.closeAll()
    const fresh = await vault.regenerateClientIdentity()
    for (const devId of trustIds) {
      await vault.deleteDeviceSessionCache(effectiveAccountId, devId)
    }
    setMergeState((prev) => {
      let next = prev
      for (const devId of trustIds) next = removeDeviceSessions(next, devId)
      return next
    })
    setClientIdentity(fresh)
    setDeviceTrusts({})
    deviceTrustsRef.current = {}
    activatedEncryptedRef.current = new Set()
    setActivatedEncryptedIds(new Set())
    encryptedMeshStatesRef.current = {}
    setEncryptedMeshStates({})
    connectingEncryptedRef.current.clear()
  }, [])

  const retryMesh = useCallback(() => {
    setMeshError(null)
    emitNetworkWake()
    void refreshDevices({ refreshSessions: true })
  }, [refreshDevices])

  const sessions = useMemo(() => getMergedSessions(mergeState), [mergeState])
  const projects = useMemo(() => getMergedProjects(mergeState), [mergeState])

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
      sessionSummariesReady,
      radarSummaryDisconnected,
      radarLocalSummariesReady,
      radarLocalDeviceIds,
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
      sessionSummariesReady,
      radarSummaryDisconnected,
      radarLocalSummariesReady,
      radarLocalDeviceIds,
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
    ]
  )

  return <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>
}
