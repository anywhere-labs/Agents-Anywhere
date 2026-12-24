"use client"

/**
 * Top-level React workbench state orchestrator combining cloud account auth, `DeviceTunnelManager`,
 * local Desktop connector, direct LAN peers, 1-hop relayed peers, cross-device session merging,
 * projects, and live watch streams.
 *
 * Invariants:
 * - Anti-detour deduplication: never appends a LAN or 1-hop relayed peer already present as
 *   `localDevice`, a cloud device, or a direct LAN peer.
 * - Remote `encrypted` devices stay disconnected (and skip cold-boot caches) until activated;
 *   `client_revoked` clears the local trust pin and opens re-pairing immediately.
 * - Cross-tab refresh coordination prevents stale tabs from racing `POST /auth/refresh` (401).
 *
 * Gotchas:
 * - Memoized selectors intentionally key off primitive status fields so periodic `watch_status`
 *   ticks do not churn object references and cascade re-renders across the workbench.
 */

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
import {
  AccountSessionGuard,
  patchExistingAccountInList,
} from "@/lib/auth/account-session-guard"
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
  reconcileWebPushAllowlist,
  unbindAccountsWebPushOnSignOut,
} from "@/lib/notifications/web-push-auth"
import {
  applyDeviceSessionsWatchEvent,
  applySessionMergeEvent,
  createSessionMergeState,
  getMergedProjects,
  getMergedSessions,
  patchDeviceSessionMeta,
  prependDeviceSession,
  removeDeviceSessions,
  reorderDeviceSessionsOptimistic,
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
  migrateLegacySidebarOrder,
  type SidebarOrderState,
} from "@/lib/workbench/drag-reorder"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { SidebarOrderSyncCoordinator } from "@/lib/workbench/sidebar-order-sync"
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
  createDeviceProjectsState,
  removeDeviceProjects,
  resetDeviceProjectsAccount,
  retainDeviceProjects,
  rollbackProjectMutation,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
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
  WorkbenchContext,
  type EncryptedMeshState,
  type WorkbenchContextValue,
} from "@/lib/state/workbench-context"

const OFFLINE_ACCOUNT_ID = "local::offline"
const PROJECT_CWD_REFRESH_COOLDOWN_MS = 60_000
const VISIBILITY_PROJECTS_REFRESH_COOLDOWN_MS = 60_000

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
  const controlAccountIdRef = useRef<string | null>(null)
  const tunnelsRef = useRef<DeviceTunnelManager | null>(null)
  const localConnRef = useRef<DesktopLocalConnection | null>(null)
  const [controlClient, setControlClient] = useState<ControlPlaneClient | null>(null)
  const [tunnelManager, setTunnelManager] = useState<DeviceTunnelManager | null>(null)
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

  const projectsStateRef = useRef<DeviceProjectsState>(createDeviceProjectsState(OFFLINE_ACCOUNT_ID))
  const sidebarOrderSyncRef = useRef<SidebarOrderSyncCoordinator>(new SidebarOrderSyncCoordinator())

  const updateProjectsState = useCallback(
    (updater: (prev: DeviceProjectsState) => DeviceProjectsState) => {
      const prev = projectsStateRef.current
      const next = updater(prev)
      projectsStateRef.current = next
      if (next.byDevice !== prev.byDevice) {
        deviceProjectsMapRef.current = next.byDevice
        setDeviceProjectsMap(next.byDevice)
      }
      return next
    },
    []
  )

  const setDesktopStateIfChanged = useCallback((next: DesktopStateSnapshot | null) => {
    setDesktopState((prev) => (desktopStateEqual(prev, next) ? prev : next))
  }, [])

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

  // Subscribe to Desktop Electron bridge (`window.aaDesktop`) when present.
  const refreshDesktopState = useCallback(async () => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    try {
      const next = await bridge.connector.getState()
      localConnRef.current = next.localConnection
      setDesktopStateIfChanged(next)
    } catch {
      // Keep last known snapshot
    }
  }, [setDesktopStateIfChanged])

  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge) return
    let alive = true
    void bridge.connector
      .getState()
      .then((snap) => {
        if (!alive) return
        localConnRef.current = snap.localConnection
        setDesktopStateIfChanged(snap)
      })
      .catch(() => undefined)
    const unsubState = bridge.connector.onState((snap) => {
      if (!alive) return
      localConnRef.current = snap.localConnection
      setDesktopStateIfChanged(snap)
    })
    const unsubLocal = bridge.connector.onLocalConnection((conn) => {
      if (!alive) return
      const prevId = localConnRef.current?.deviceId
      localConnRef.current = conn
      setDesktopState((prev) => {
        if (!prev) return prev
        if (JSON.stringify(prev.localConnection) === JSON.stringify(conn)) return prev
        return { ...prev, localConnection: conn }
      })
      if (prevId && prevId !== conn?.deviceId) {
        void tunnelsRef.current?.closeDevice(prevId)
        setMergeState((prev) => removeDeviceSessions(prev, prevId))
        updateProjectsState((prev) => removeDeviceProjects(prev, prevId))
        const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
        void vault.deleteDeviceSessionCache(effectiveAccountId, prevId)
      } else if (conn?.deviceId) {
        void tunnelsRef.current?.closeDevice(conn.deviceId)
      }
    })
    const unsubResume = bridge.onSystemResume?.(() => {
      if (!alive) return
      emitNetworkWake()
    })
    return () => {
      alive = false
      unsubState()
      unsubLocal()
      unsubResume?.()
    }
  }, [setDesktopStateIfChanged, updateProjectsState])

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
  const localMountTimestampRef = useRef<string>(new Date().toISOString())
  const localDevice = useMemo<DeviceRecord | null>(() => {
    if (!localConnDeviceId) return null
    const bridge = getDesktopBridge()
    const ts = localMountTimestampRef.current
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
      created_at: ts,
      last_seen_at: ts,
      e2e_public_key_hint: localE2ePublicKey,
      is_local: true,
    }
  }, [localConnDeviceId, desktopStatusDeviceName, localDeviceColor, localConnectorVersion, localMode, localE2ePublicKey])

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
  const [localPrefs, setLocalPrefs] = useLocalPrefs(activeAccount?.accountId)
  const sidebarOrder = useMemo<SidebarOrderState>(
    () =>
      migrateLegacySidebarOrder({
        sidebarOrder: localPrefs.sidebarOrder,
        deviceOrder: preferences.deviceOrder,
        projectOrder: localPrefs.projectOrder,
        pinnedProjectOrder: localPrefs.pinnedProjectOrder,
      }),
    [localPrefs.pinnedProjectOrder, localPrefs.projectOrder, localPrefs.sidebarOrder, preferences.deviceOrder]
  )
  const sidebarOrderRef = useRef<SidebarOrderState>(sidebarOrder)
  useIsomorphicLayoutEffect(() => {
    sidebarOrderRef.current = sidebarOrder
  }, [sidebarOrder])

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
    return sortWorkbenchDevices(merged, sidebarOrder.devices ?? preferences.deviceOrder)
  }, [cloudDevices, cloudRelayedPeersByHost, hasLocalStatus, lanPeers, localDevice, preferences.deviceOrder, sidebarOrder.devices])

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
        void reconcileWebPushAllowlist({ accounts: savedAccounts, clientId: identity.clientId }).catch(() => undefined)
      } finally {
        if (alive) setReady(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  const accountGuardRef = useRef<AccountSessionGuard>(new AccountSessionGuard())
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
      accountGuardRef.current.invalidateAll()
      activeAccountRef.current = null
      const priorAccounts = await vault.listAccounts().catch(() => [])
      const priorIdentity = await vault.getOrCreateClientIdentity().catch(() => null)
      await vault.clearAllAccountSessions().catch(() => undefined)
      await unbindAccountsWebPushOnSignOut({
        accountsToSignOut: priorAccounts,
        remainingAccounts: [],
        clientId: priorIdentity?.clientId ?? null,
      }).catch(() => undefined)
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
        accountGuardRef.current.invalidateAccount(msg.accountId)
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
          void reconcileWebPushAllowlist({ accounts: rest, clientId: null }).catch(() => undefined)
        })
      } else if (msg.type === "signed_out") {
        accountGuardRef.current.invalidateAccount(msg.accountId)
        expiredAccountsRef.current.delete(msg.accountId)
        invalidateDriveQuota({ clear: true })
        void vault.listAccounts().then((rest) => {
          if (!alive) return
          setAccounts(rest)
          setActiveAccountId((prev) => (prev === msg.accountId ? (rest[0]?.accountId ?? null) : prev))
          void reconcileWebPushAllowlist({ accounts: rest, clientId: null }).catch(() => undefined)
        })
      } else if (msg.type === "signed_out_all") {
        accountGuardRef.current.invalidateAll()
        expiredAccountsRef.current.clear()
        activeAccountRef.current = null
        invalidateDriveQuota({ clear: true })
        setAccounts([])
        setActiveAccountId(null)
        void reconcileWebPushAllowlist({ accounts: [], clientId: null }).catch(() => undefined)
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
    const expectedEpoch = session.loginEpoch ?? null
    const removed = await vault.removeAccountSession(session.accountId, { expectedEpoch })
    if (!removed) return
    accountGuardRef.current.invalidateAccount(session.accountId)
    expiredAccountsRef.current.add(session.accountId)
    try {
      sessionStorage.setItem(SESSION_EXPIRED_FLAG, session.user?.email ?? "")
    } catch {
      // Ignore storage failures
    }
    const rest = await vault.listAccounts()
    const currentClientId =
      clientIdentity?.clientId ?? (await vault.getOrCreateClientIdentity().catch(() => null))?.clientId ?? null
    await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: [session],
      remainingAccounts: rest,
      clientId: currentClientId,
      clearLocalPref: false,
    }).catch(() => undefined)
    invalidateDriveQuota({ clear: true })
    setAccounts(rest)
    setActiveAccountId((prev) => (prev === session.accountId ? (rest[0]?.accountId ?? null) : prev))
    broadcastAuthSync({
      type: "session_expired",
      accountId: session.accountId,
      email: session.user?.email ?? undefined,
    })
    if (session.authMode === "local" && session.refreshToken) {
      await logoutLocalSession(session.serverUrl, session.refreshToken).catch(() => undefined)
    }
  }, [broadcastAuthSync, clientIdentity?.clientId])

  const getFreshAccessToken = useCallback(async (): Promise<string> => {
    const current = activeAccountRef.current
    if (!current) throw new Error("Not signed in")

    // Desktop SSO custody: Connector refreshes and manages the token natively.
    if (current.authMode === "desktop_sso") {
      const bridge = getDesktopBridge()
      if (!bridge) throw new Error("Desktop bridge unavailable")
      return accountGuardRef.current.runDeduplicated(current.accountId, async () => {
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
      })
    }

    return accountGuardRef.current.refreshAccessToken({
      current,
      vault,
      withLock: withCrossTabLock,
      refreshCredentials: async (stored) => {
        if (stored.authMode === "oidc") {
          return refreshOidcSession(stored)
        }
        const refreshed = await refreshLocalSession(stored.serverUrl, stored.refreshToken!)
        return {
          ...stored,
          accessToken: refreshed.access_token,
          refreshToken: refreshed.refresh_token,
          expiresAt: Date.now() + refreshed.expires_in * 1000,
          user: refreshed.user,
        }
      },
      isExpiredAccount: (accountId) => expiredAccountsRef.current.has(accountId),
      expireSession,
      getActiveAccount: () => activeAccountRef.current,
      setActiveAccount: (next) => {
        activeAccountRef.current = next
      },
      patchAccountInList: (next) => {
        setAccounts((prev) => patchExistingAccountInList(prev, next))
      },
      onSessionPersisted: (next, isStillActive) => {
        if (isStillActive) invalidateDriveQuota()
        broadcastAuthSync({ type: "session_updated", accountId: next.accountId })
      },
      isAuthExpiredError: (err) =>
        err instanceof SessionExpiredError || (err instanceof ControlApiError && err.status === 401),
    })
  }, [broadcastAuthSync, expireSession, refreshDesktopState])

  const lastMeRefreshRef = useRef<{ accountId: string; at: number }>({ accountId: "", at: 0 })

  const refreshAccountProfile = useCallback(
    async (force = false): Promise<UserView | null> => {
      const acct = activeAccountRef.current
      if (!acct) return null
      const expectedEpoch = acct.loginEpoch ?? null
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
        if (
          activeAccountRef.current?.accountId !== acct.accountId ||
          (activeAccountRef.current?.loginEpoch ?? null) !== expectedEpoch
        ) {
          return null
        }
        const prevUser = activeAccountRef.current.user
        const userChanged = JSON.stringify(prevUser) !== JSON.stringify(freshUser)
        const entitlementsChanged =
          prevUser.plan !== freshUser.plan ||
          JSON.stringify(prevUser.entitlements ?? {}) !== JSON.stringify(freshUser.entitlements ?? {})
        if (userChanged) {
          if (acct.authMode === "desktop_sso") {
            setDesktopSsoUser({ accountId: acct.accountId, user: freshUser })
          } else {
            await accountGuardRef.current.persistRefreshedProfile({
              accountId: acct.accountId,
              expectedEpoch,
              freshUser,
              vault,
              withLock: withCrossTabLock,
              getActiveAccount: () => activeAccountRef.current,
              setActiveAccount: (next) => {
                activeAccountRef.current = next
              },
              patchAccountInList: (next) => {
                setAccounts((prev) => patchExistingAccountInList(prev, next))
              },
            })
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

  const refreshCloudRelayedPeers = useCallback(async (hostDeviceId?: string) => {
    const tunnels = tunnelsRef.current
    if (!tunnels) return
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
          if (!res.supported) {
            setCloudRelayedPeersByHost((prev) => {
              if (!(host.id in prev)) return prev
              const copy = { ...prev }
              delete copy[host.id]
              return copy
            })
            return
          }
          setCloudRelayedPeersByHost((prev) => {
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
  }, [localDeviceId, localDeviceMode, tunnelManager, refreshSessionsInternal, updateProjectsState])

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
          const started = beginDeviceProjectsSnapshot(projectsStateRef.current, dev.id)
          projectsStateRef.current = started.state
          try {
            const res = await tunnels.listProjects(dev, true)
            updateProjectsState((prev) => applyDeviceProjectsSnapshot(prev, started.token, res.projects))
          } catch {
            // Keep last known projects for this device
          }
        })
      )
    } finally {
      projectsRefreshRef.current.delete(key)
    }
  }, [updateProjectsState])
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
  useEffect(() => {
    if (!tunnelManager || !watchedDevicesKey) return
    const abort = new AbortController()
    const liveWatchDevices = liveSessionWatchDevicesRef.current
    const watched = devicesRef.current.filter((d) => {
      if (d.presence === "offline") return false
      if (
        isRemoteEncryptedDevice(d, {
          isLocalDevice: (id) => tunnelManager.isLocalDevice(id),
          hasTrust: Boolean(deviceTrustsRef.current[d.id]),
        })
      ) {
        return activatedEncryptedRef.current.has(d.id) && Boolean(deviceTrustsRef.current[d.id])
      }
      return true
    })
    for (const dev of watched) {
      void (async () => {
        const HEALTHY_SESSION_WATCH_RESET_MS = 10_000
        let attempt = 0
        while (!abort.signal.aborted) {
          const streamStartedAt = Date.now()
          try {
            for await (const ev of tunnelManager.watchDeviceSessions(dev, abort.signal)) {
              if (abort.signal.aborted) return
              if (Date.now() - streamStartedAt >= HEALTHY_SESSION_WATCH_RESET_MS) {
                attempt = 0
              }
              if (ev.type === "sessions_snapshot") {
                liveWatchDevices.add(dev.id)
              }
              const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
              setMergeState((prev) => {
                const next = applyDeviceSessionsWatchEvent(prev, dev.id, ev, (s) =>
                  mapAapSessionSummary(s, dev.id)
                )
                if (next === prev) return prev
                const slice = next.byDevice[dev.id]
                if (slice) {
                  void vault.saveDeviceSessionCache(effectiveAccountId, dev.id, {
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
            liveSessionWatchDevicesRef.current.delete(dev.id)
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
          liveSessionWatchDevicesRef.current.delete(dev.id)
          if (abort.signal.aborted) return
          if (Date.now() - streamStartedAt >= HEALTHY_SESSION_WATCH_RESET_MS) {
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

      // Live device settings, project mutations, and paired-client stream (`aa.v3.Device/watch`).
      void (async () => {
        const HEALTHY_DEVICE_WATCH_RESET_MS = 10_000
        let attempt = 0
        let sawFirstSnapshot = false
        while (!abort.signal.aborted) {
          if (!devicesRef.current.some((d) => d.id === dev.id)) return
          const watchSession = beginDeviceProjectsWatch(projectsStateRef.current, dev.id)
          projectsStateRef.current = watchSession.state
          const streamStartedAt = Date.now()
          try {
            for await (const ev of tunnelManager.watchDevice(dev, abort.signal)) {
              if (abort.signal.aborted) return
              if (Date.now() - streamStartedAt >= HEALTHY_DEVICE_WATCH_RESET_MS) {
                attempt = 0
              }
              if ((ev.type === "snapshot" || ev.type === "projects_updated") && ev.projects) {
                updateProjectsState((prev) =>
                  applyDeviceProjectsWatchEvent(
                    prev,
                    watchSession.token.accountId,
                    dev.id,
                    ev.projects!,
                    watchSession.token.accountEpoch,
                    watchSession.token.deviceGeneration
                  )
                )
              }
              if ((ev.type === "snapshot" || ev.type === "settings_updated") && ev.info) {
                const info = ev.info
                deviceInfoCache.patchFromDeviceInfo(tunnelManager, dev.id, info, dev.mode_hint)
                if (info.sidebar_order !== undefined && !isSharedDevice(dev)) {
                  const reconciled = sidebarOrderSyncRef.current.reconcileFromDevice({
                    sourceDevice: dev,
                    remoteOrder: info.sidebar_order as SidebarOrderState,
                    localState: sidebarOrderRef.current,
                    allDevices: devicesRef.current,
                    tunnelManager,
                    isLocalDevice,
                    hasTrust: (id) => Boolean(deviceTrustsRef.current[id]),
                  })
                  if (reconciled.changed) {
                    sidebarOrderRef.current = reconciled.nextState
                    setLocalPrefs({
                      sidebarOrder: reconciled.nextState,
                      ...(reconciled.nextState.projects
                        ? { projectOrder: reconciled.nextState.projects.ids }
                        : {}),
                      ...(reconciled.nextState.pinned_projects
                        ? { pinnedProjectOrder: reconciled.nextState.pinned_projects.ids }
                        : {}),
                    })
                    if (reconciled.nextState.devices) {
                      void vault
                        .updatePreferences({ deviceOrder: reconciled.nextState.devices.ids })
                        .then((next) => setPreferences(next))
                        .catch(() => undefined)
                    }
                  }
                }
                if (ev.type === "settings_updated") {
                  const nextName = info.device_name?.trim() || undefined
                  const nextColor = info.device_color ?? info.settings.device_color ?? null
                  setCloudDevices((prev) => {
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
              if (abort.signal.aborted) return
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
    return () => {
      abort.abort()
      for (const dev of watched) {
        liveWatchDevices.delete(dev.id)
      }
    }
  }, [tunnelManager, watchedDevicesKey, refreshDesktopState, refreshDeviceProjects, updateProjectsState])

  const refreshDevices = useCallback(async (opts?: { refreshSessions?: boolean }) => {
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
  }, [refreshDesktopState, refreshSessionsInternal, updateProjectsState])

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
      if (!forceReconnect) {
        if (connectingEncryptedRef.current.has(deviceId)) return
        const currentStatus = encryptedMeshStatesRef.current[deviceId]?.status
        if (currentStatus === "ready" || currentStatus === "error") return
      }
      if (forceReconnect) {
        await tunnels.closeDevice(deviceId).catch(() => undefined)
      }
      connectingEncryptedRef.current.add(deviceId)
      updateEncryptedMeshState(deviceId, { status: "connecting" })
      const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
      const localE2eeSet = new Set(Object.keys(trusts))
      const projectSnapshot = beginDeviceProjectsSnapshot(projectsStateRef.current, dev.id)
      projectsStateRef.current = projectSnapshot.state
      try {
        const [sessionsPayload, projectsRes] = await Promise.all([
          tunnels.listSessions(dev),
          tunnels.listProjects(dev, true),
        ])
        setMergeState((prev) =>
          applySessionMergeEvent(
            prev,
            {
              source: "client_tunnel",
              result: { device_id: dev.id, status: "ok", value: sessionsPayload },
            },
            localE2eeSet
          )
        )
        if (!dev.is_local) {
          void vault.saveDeviceSessionCache(effectiveAccountId, dev.id, sessionsPayload)
        }
        updateProjectsState((prev) =>
          applyDeviceProjectsSnapshot(prev, projectSnapshot.token, projectsRes.projects)
        )
        updateEncryptedMeshState(deviceId, { status: "ready" })
      } catch (err) {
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
        updateEncryptedMeshState(deviceId, { status: "error", error: message })
      } finally {
        connectingEncryptedRef.current.delete(deviceId)
      }
    },
    [updateEncryptedMeshState, updateProjectsState]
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

  const commitSidebarOrder = useCallback(
    (patch: SidebarOrderState) => {
      const next: SidebarOrderState = {
        ...sidebarOrderRef.current,
        ...(patch.devices !== undefined ? { devices: patch.devices } : {}),
        ...(patch.pinned_projects !== undefined ? { pinned_projects: patch.pinned_projects } : {}),
        ...(patch.projects !== undefined ? { projects: patch.projects } : {}),
        ...(patch.pinned_sessions !== undefined ? { pinned_sessions: patch.pinned_sessions } : {}),
      }
      sidebarOrderRef.current = next
      setLocalPrefs({
        sidebarOrder: next,
        ...(patch.projects ? { projectOrder: patch.projects.ids } : {}),
        ...(patch.pinned_projects ? { pinnedProjectOrder: patch.pinned_projects.ids } : {}),
      })
      if (patch.devices) {
        void vault
          .updatePreferences({ deviceOrder: patch.devices.ids })
          .then((saved) => setPreferences(saved))
          .catch(() => undefined)
      }
      const tunnels = tunnelsRef.current
      if (tunnels) {
        void sidebarOrderSyncRef.current.fanOut(next, devicesRef.current, tunnels, {
          isLocalDevice,
          hasTrust: (id) => Boolean(deviceTrustsRef.current[id]),
        })
      }
    },
    [isLocalDevice, setLocalPrefs]
  )

  const ensureDeviceProject = useCallback(
    async (
      deviceId: string,
      cwd: string,
      name?: string,
      insertAt?: "start" | "chronological" | "end"
    ) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, { kind: "ensure" })
        token = started.token
        return started.state
      })
      const created = await tunnels.ensureProject(dev, cwd, name, insertAt)
      updateProjectsState((prev) => commitProjectMutation(prev, { token, project: created }))
      return created
    },
    [findOnlineDevice, updateProjectsState]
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
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      updateProjectsState((prev) => {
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
        updateProjectsState((prev) => commitProjectMutation(prev, { token, project: updated }))
        return updated
      } catch (err) {
        updateProjectsState((prev) => rollbackProjectMutation(prev, token))
        throw err
      }
    },
    [findOnlineDevice, updateProjectsState]
  )

  const reorderDeviceProject = useCallback(
    (
      deviceId: string,
      projectId: string,
      prevId?: string | null,
      nextId?: string | null,
      orderedIds?: readonly string[]
    ) =>
      sidebarOrderSyncRef.current.enqueueDeviceTask(deviceId, async () => {
        const tunnels = tunnelsRef.current
        if (!tunnels) throw new Error("Not connected")
        const dev = findOnlineDevice(deviceId)
        let token!: ReturnType<typeof beginProjectMutation>["token"]
        updateProjectsState((prev) => {
          const started = beginProjectMutation(prev, deviceId, { kind: "reorder", projectId })
          token = started.token
          return started.state
        })
        try {
          const updated = await tunnels.reorderProject(dev, projectId, prevId, nextId, orderedIds)
          updateProjectsState((prev) => commitProjectMutation(prev, { token, project: updated }))
          void refreshDeviceProjects(deviceId)
          return updated
        } catch (err) {
          updateProjectsState((prev) => rollbackProjectMutation(prev, token))
          throw err
        }
      }),
    [findOnlineDevice, refreshDeviceProjects, updateProjectsState]
  )

  const deleteDeviceProject = useCallback(
    async (deviceId: string, projectId: string) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, { kind: "delete", projectId })
        token = started.token
        return started.state
      })
      try {
        await tunnels.deleteProject(dev, projectId)
        updateProjectsState((prev) => commitProjectMutation(prev, { token }))
      } catch (err) {
        updateProjectsState((prev) => rollbackProjectMutation(prev, token))
        throw err
      }
    },
    [findOnlineDevice, updateProjectsState]
  )

  const reorderDeviceSession = useCallback(
    (
      deviceId: string,
      sessionId: string,
      prevId?: string | null,
      nextId?: string | null,
      orderedIds?: readonly string[]
    ) => {
      if (orderedIds && orderedIds.length > 0) {
        setMergeState((prev) => reorderDeviceSessionsOptimistic(prev, deviceId, orderedIds))
      }
      return sidebarOrderSyncRef.current.enqueueDeviceTask(deviceId, async () => {
        const tunnels = tunnelsRef.current
        if (!tunnels) throw new Error("Not connected")
        const dev = findOnlineDevice(deviceId)
        try {
          await tunnels.reorderSession(dev, sessionId, prevId, nextId, orderedIds)
          await refreshSessions(deviceId)
        } catch (err) {
          await refreshSessions(deviceId).catch(() => undefined)
          throw err
        }
      })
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
      accountGuardRef.current.invalidateAccount(session.accountId)
      expiredAccountsRef.current.delete(session.accountId)
      const saved = await vault.saveAccountSession(session)
      await vault.updatePreferences({ defaultServerUrl: serverUrl })
      const all = await vault.listAccounts()
      const hydratedList = all.map((a) =>
        a.accountId === saved.accountId ? { ...a, user: session.user } : a
      )
      const liveSaved = hydratedList.find((a) => a.accountId === saved.accountId) ?? {
        ...saved,
        user: session.user,
      }
      activeAccountRef.current = liveSaved
      setAccounts(hydratedList)
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(saved.accountId)
      broadcastAuthSync({ type: "session_updated", accountId: saved.accountId })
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
      accountGuardRef.current.invalidateAccount(session.accountId)
      expiredAccountsRef.current.delete(session.accountId)
      const saved = await vault.saveAccountSession(session)
      await vault.updatePreferences({ defaultServerUrl: serverUrl })
      const all = await vault.listAccounts()
      const hydratedList = all.map((a) =>
        a.accountId === saved.accountId ? { ...a, user: session.user } : a
      )
      const liveSaved = hydratedList.find((a) => a.accountId === saved.accountId) ?? {
        ...saved,
        user: session.user,
      }
      activeAccountRef.current = liveSaved
      setAccounts(hydratedList)
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(saved.accountId)
      broadcastAuthSync({ type: "session_updated", accountId: saved.accountId })
    },
    [broadcastAuthSync, clientIdentity]
  )

  const saveOidcAccount = useCallback(async (session: StoredAccountSession) => {
    accountGuardRef.current.invalidateAccount(session.accountId)
    expiredAccountsRef.current.delete(session.accountId)
    const saved = await vault.saveAccountSession(session)
    await vault.updatePreferences({ defaultServerUrl: session.serverUrl })
    const all = await vault.listAccounts()
    const hydratedList = all.map((a) =>
      a.accountId === saved.accountId ? { ...a, user: session.user } : a
    )
    const liveSaved = hydratedList.find((a) => a.accountId === saved.accountId) ?? {
      ...saved,
      user: session.user,
    }
    activeAccountRef.current = liveSaved
    setAccounts(hydratedList)
    invalidateDriveQuota({ clear: true })
    setActiveAccountId(saved.accountId)
    broadcastAuthSync({ type: "session_updated", accountId: saved.accountId })
  }, [broadcastAuthSync])

  const switchAccount = useCallback(
    async (accountId: string) => {
      const target = allAccounts.find((a) => a.accountId === accountId)
      if (!target) return
      activeAccountRef.current = target
      if (target.authMode !== "desktop_sso") {
        const selected = await vault.selectAccountSession(accountId)
        if (!selected) return
        const nextWithLiveUser: StoredAccountSession = { ...selected, user: target.user }
        activeAccountRef.current = nextWithLiveUser
        setAccounts((prev) => patchExistingAccountInList(prev, nextWithLiveUser))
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

      // Synchronously invalidate the account's generation & detach any in-flight refresh BEFORE any await.
      accountGuardRef.current.invalidateAccount(id)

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
        if (projectsStateRef.current.accountId === id) {
          updateProjectsState((prev) =>
            resetDeviceProjectsAccount(prev, OFFLINE_ACCOUNT_ID, {
              preserveDeviceId: localConnRef.current?.deviceId,
            })
          )
        }
        setDesktopSsoUser(null)
        invalidateDriveQuota({ clear: true })
      }

      if (hasStoredSession) {
        const stored = accounts.find((a) => a.accountId === id)
        // Remove from IDB FIRST so concurrent/cross-tab in-flight refreshes see the deletion immediately
        // and cannot resurrect the account while the server-side revoke request is in flight.
        await vault.removeAccountSession(id)
        const rest = await vault.listAccounts()
        if (projectsStateRef.current.accountId === id) {
          const nextAccountId = rest[0]?.accountId ?? OFFLINE_ACCOUNT_ID
          updateProjectsState((prev) =>
            resetDeviceProjectsAccount(prev, nextAccountId, {
              preserveDeviceId: !rest[0] ? localConnRef.current?.deviceId : null,
            })
          )
        }
        if (activeAccountRef.current?.accountId === id) {
          activeAccountRef.current = rest[0] ?? null
        }
        setAccounts(rest)
        invalidateDriveQuota({ clear: true })
        setActiveAccountId((prev) => (prev === id ? (rest[0]?.accountId ?? null) : prev))
        if (stored) {
          await unbindAccountsWebPushOnSignOut({
            accountsToSignOut: [stored],
            remainingAccounts: rest,
            clientId: clientIdentity?.clientId ?? null,
          }).catch(() => undefined)
        }
        broadcastAuthSync({ type: "signed_out", accountId: id })
        if (stored?.authMode === "local" && stored.refreshToken) {
          await logoutLocalSession(stored.serverUrl, stored.refreshToken).catch(() => undefined)
        }
      }
    },
    [
      accounts,
      allAccounts,
      broadcastAuthSync,
      clientIdentity?.clientId,
      desktopSsoAccount,
      desktopState?.status?.active_profile_id,
      refreshDesktopState,
      updateProjectsState,
    ]
  )

  const signOutAllAccounts = useCallback(async () => {
    // Synchronously invalidate all account generations & detach every in-flight refresh BEFORE any await.
    accountGuardRef.current.invalidateAll()
    const accountsSnapshot = [...accounts]
    const localRevocations = accountsSnapshot
      .filter((acct) => acct.authMode === "local" && Boolean(acct.refreshToken))
      .map((acct) => ({ serverUrl: acct.serverUrl, refreshToken: acct.refreshToken! }))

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
    await vault.clearAllAccountSessions()
    updateProjectsState((prev) =>
      resetDeviceProjectsAccount(prev, OFFLINE_ACCOUNT_ID, {
        preserveDeviceId: localConnRef.current?.deviceId,
      })
    )
    activeAccountRef.current = null
    invalidateDriveQuota({ clear: true })
    setAccounts([])
    setActiveAccountId(null)
    await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: accountsSnapshot,
      remainingAccounts: [],
      clientId: clientIdentity?.clientId ?? null,
    }).catch(() => undefined)
    broadcastAuthSync({ type: "signed_out_all" })
    for (const item of localRevocations) {
      await logoutLocalSession(item.serverUrl, item.refreshToken).catch(() => undefined)
    }
  }, [
    accounts,
    broadcastAuthSync,
    clientIdentity?.clientId,
    desktopState?.status?.active_profile_id,
    desktopState?.status?.logged_in,
    refreshDesktopState,
    updateProjectsState,
  ])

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
      updateProjectsState((prev) => removeDeviceProjects(prev, deviceId))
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
    },
    [updateEncryptedMeshState, updateProjectsState]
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
    const priorClientId = clientIdentity?.clientId ?? null
    const trustIds = Object.keys(deviceTrustsRef.current)
    await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: accounts,
      remainingAccounts: [],
      clientId: priorClientId,
      clearLocalPref: false,
    }).catch(() => undefined)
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
    updateProjectsState((prev) => {
      let next = prev
      for (const devId of trustIds) next = removeDeviceProjects(next, devId)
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
  }, [accounts, clientIdentity?.clientId, updateProjectsState])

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
      sidebarOrder,
      commitSidebarOrder,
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
      sidebarOrder,
      commitSidebarOrder,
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
