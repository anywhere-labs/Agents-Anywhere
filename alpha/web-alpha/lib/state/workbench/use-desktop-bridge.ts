"use client"

/**
 * Desktop Electron bridge subscription (`window.aaDesktop`), synthesized Desktop SSO account &
 * local device record, direct LAN peers, and 1-hop cloud-relayed LAN peers.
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

import { normalizeServerUrl } from "@/lib/api/control-http"
import type { DeviceTunnelManager, LanRelayedPeerInfo } from "@/lib/mesh/device-tunnel"
import { removeDeviceSessions, type SessionMergeState } from "@/lib/mesh/session-merge"
import {
  getDesktopBridge,
  isDesktopApp,
  type DesktopLocalConnection,
  type DesktopStateSnapshot,
  type LanPeerInfo,
} from "@/lib/platform/desktop"
import { emitNetworkWake } from "@/lib/platform/network-wake"
import { vault, type StoredAccountSession } from "@/lib/storage/idb"
import { isPlaceholderDeviceName } from "@/lib/workbench/device-name"
import { removeDeviceProjects, type DeviceProjectsState } from "@/lib/workbench/project-list-state"
import { isRemoteEncryptedDevice } from "@/lib/workbench/tree"
import {
  isSharedDevice,
  type ClientDeviceTrustRecord,
  type DeviceRecord,
  type UserView,
} from "@/lib/types/v3"

import {
  desktopStateEqual,
  mapPlatformToDevicePlatform,
  OFFLINE_ACCOUNT_ID,
  useIsomorphicLayoutEffect,
} from "./helpers"

export interface UseDesktopBridgeOptions {
  localConnRef: MutableRefObject<DesktopLocalConnection | null>
  tunnelsRef: MutableRefObject<DeviceTunnelManager | null>
  activeAccountRef: MutableRefObject<StoredAccountSession | null>
  devicesRef: MutableRefObject<DeviceRecord[]>
  deviceTrustsRef: MutableRefObject<Record<string, ClientDeviceTrustRecord>>
  activatedEncryptedRef: MutableRefObject<Set<string>>
  setMergeState: Dispatch<SetStateAction<SessionMergeState>>
  updateProjectsState: (updater: (prev: DeviceProjectsState) => DeviceProjectsState) => DeviceProjectsState
}

export function useDesktopBridge({
  localConnRef,
  tunnelsRef,
  activeAccountRef,
  devicesRef,
  deviceTrustsRef,
  activatedEncryptedRef,
  setMergeState,
  updateProjectsState,
}: UseDesktopBridgeOptions) {
  const [desktopState, setDesktopState] = useState<DesktopStateSnapshot | null>(null)
  const [lanPeers, setLanPeers] = useState<LanPeerInfo[]>([])
  const [cloudRelayedPeersByHost, setCloudRelayedPeersByHost] = useState<
    Record<string, LanRelayedPeerInfo[]>
  >({})
  const lanPeersBootProbedRef = useRef(false)
  const [desktopSsoUser, setDesktopSsoUser] = useState<{ accountId: string; user: UserView } | null>(null)

  const setDesktopStateIfChanged = useCallback((next: DesktopStateSnapshot | null) => {
    setDesktopState((prev) => (desktopStateEqual(prev, next) ? prev : next))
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
  }, [localConnRef, setDesktopStateIfChanged])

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
  }, [activeAccountRef, localConnRef, setDesktopStateIfChanged, setMergeState, tunnelsRef, updateProjectsState])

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

  // Synthesize Local Desktop device & merge with cloud devices (local ALWAYS wins on duplicate device_id).
  const localConnDeviceId = desktopState?.localConnection?.deviceId ?? null
  const localConnectorVersion = desktopState?.status?.connector_version ?? null
  const localMode = desktopState?.status?.mode ?? "normal"
  const localE2ePublicKey = desktopState?.status?.e2e_public_key ?? null
  const localDeviceColor = desktopState?.status?.device_color ?? null
  const [localMountTimestamp] = useState<string>(() => new Date().toISOString())
  const localDevice = useMemo<DeviceRecord | null>(() => {
    if (!localConnDeviceId) return null
    const bridge = getDesktopBridge()
    const ts = localMountTimestamp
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
  }, [
    localConnDeviceId,
    localMountTimestamp,
    desktopStatusDeviceName,
    localDeviceColor,
    localConnectorVersion,
    localMode,
    localE2ePublicKey,
  ])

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
    if (!desktopMode || !localConnDeviceId) return
    const firstProbe = !lanPeersBootProbedRef.current
    lanPeersBootProbedRef.current = true
    void refreshLanPeers({ probeOffline: firstProbe })
  }, [desktopMode, localConnDeviceId, localLanStatusSig, refreshLanPeers])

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
  }, [activatedEncryptedRef, deviceTrustsRef, devicesRef, tunnelsRef])

  const refreshCloudRelayedPeersRef = useRef(refreshCloudRelayedPeers)
  useIsomorphicLayoutEffect(() => {
    refreshCloudRelayedPeersRef.current = refreshCloudRelayedPeers
  }, [refreshCloudRelayedPeers])

  const isLocalDevice = useCallback(
    (deviceId: string) => Boolean(localDevice && localDevice.id === deviceId),
    [localDevice]
  )

  return {
    desktopMode,
    desktopState,
    setDesktopState,
    desktopLoggedIn,
    desktopSsoAccount,
    setDesktopSsoUser,
    localDevice,
    isLocalDevice,
    refreshDesktopState,
    lanPeers,
    setLanPeers,
    refreshLanPeers,
    cloudRelayedPeersByHost,
    setCloudRelayedPeersByHost,
    refreshCloudRelayedPeers,
    refreshCloudRelayedPeersRef,
  }
}
