"use client"

/**
 * Top-level React workbench state orchestrator composing modular domain hooks under
 * `lib/state/workbench/`:
 * - `useDesktopBridge`: Electron bridge (`window.aaDesktop`), Desktop SSO, local device, LAN & 1-hop peers
 * - `useWorkbenchAuth`: Vault hydration, multi-account sessions, cross-tab auth sync, remote logout & prefs
 * - `useWorkbenchMesh`: `ControlPlaneClient`, `DeviceTunnelManager`, `watchDevices` & coalesced session refresh
 * - `useProjectsAndMutations`: per-device projects, optimistic session/project mutations, sidebar order & appearance
 * - `useDeviceWatchers`: live `watchDeviceSessions`, `aa.v3.Device/watch`, and `aa.v3.Agents/watch` streams
 * - `useEncryptedPairing`: on-demand E2EE Mesh activation, Commit-Reveal SAS pairing, revocation & vault reset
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

import { useCallback, useMemo, useRef, useState, type ReactNode } from "react"

import { AccountSessionGuard } from "@/lib/auth/account-session-guard"
import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  createSessionMergeState,
  getMergedProjects,
  getMergedSessions,
  type SessionMergeState,
} from "@/lib/mesh/session-merge"
import type { DesktopLocalConnection } from "@/lib/platform/desktop"
import {
  DEFAULT_PREFERENCES,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import {
  migrateLegacySidebarOrder,
  type SidebarOrderState,
} from "@/lib/workbench/drag-reorder"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import {
  createDeviceProjectsState,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
import { SidebarOrderSyncCoordinator } from "@/lib/workbench/sidebar-order-sync"
import type {
  ClientDeviceTrustRecord,
  DeviceRecord,
  ProjectRecordView,
} from "@/lib/types/v3"

import {
  WorkbenchContext,
  type EncryptedMeshState,
  type WorkbenchContextValue,
} from "@/lib/state/workbench-context"
import {
  mergeWorkbenchDevices,
  OFFLINE_ACCOUNT_ID,
  useIsomorphicLayoutEffect,
} from "./workbench/helpers"
import { useDesktopBridge } from "./workbench/use-desktop-bridge"
import { useDeviceWatchers } from "./workbench/use-device-watchers"
import { useEncryptedPairing } from "./workbench/use-encrypted-pairing"
import { useProjectsAndMutations } from "./workbench/use-projects-and-mutations"
import { useWorkbenchAuth } from "./workbench/use-workbench-auth"
import { useWorkbenchMesh } from "./workbench/use-workbench-mesh"

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const [cloudDevices, setCloudDevices] = useState<DeviceRecord[]>([])
  const prevCloudDeviceIdsRef = useRef<Set<string>>(new Set())
  const [deviceTrusts, setDeviceTrusts] = useState<Record<string, ClientDeviceTrustRecord>>({})
  const [mergeState, setMergeState] = useState<SessionMergeState>(() => createSessionMergeState())
  const [deviceProjectsMap, setDeviceProjectsMap] = useState<Record<string, ProjectRecordView[]>>({})
  const [activatedEncryptedIds, setActivatedEncryptedIds] = useState<Set<string>>(() => new Set())
  const [encryptedMeshStates, setEncryptedMeshStates] = useState<Record<string, EncryptedMeshState>>({})
  const [controlClient, setControlClient] = useState<ControlPlaneClient | null>(null)
  const [tunnelManager, setTunnelManager] = useState<DeviceTunnelManager | null>(null)

  const controlRef = useRef<ControlPlaneClient | null>(null)
  const controlAccountIdRef = useRef<string | null>(null)
  const tunnelsRef = useRef<DeviceTunnelManager | null>(null)
  const localConnRef = useRef<DesktopLocalConnection | null>(null)
  const activeAccountRef = useRef<StoredAccountSession | null>(null)
  const deviceTrustsRef = useRef<Record<string, ClientDeviceTrustRecord>>({})
  const activatedEncryptedRef = useRef<Set<string>>(new Set())
  const encryptedMeshStatesRef = useRef<Record<string, EncryptedMeshState>>({})
  const connectingEncryptedRef = useRef<Set<string>>(new Set())
  const directRefreshSeqRef = useRef<Map<string, number>>(new Map())
  /** Devices whose live `watch_sessions` stream has already delivered a snapshot (fresher than control-plane fanout). */
  const liveSessionWatchDevicesRef = useRef<Set<string>>(new Set())
  /** Throttle ad-hoc cwd project lookups so repeated `session_upsert` ticks never spam `listProjects`. */
  const attemptedProjectCwdsRef = useRef<Map<string, number>>(new Map())
  const projectsStateRef = useRef<DeviceProjectsState>(createDeviceProjectsState(OFFLINE_ACCOUNT_ID))
  const sidebarOrderSyncRef = useRef<SidebarOrderSyncCoordinator>(new SidebarOrderSyncCoordinator())
  const accountGuardRef = useRef<AccountSessionGuard>(new AccountSessionGuard())

  const devicesRef = useRef<DeviceRecord[]>([])
  const cloudDevicesRef = useRef<DeviceRecord[]>([])
  const preferencesRef = useRef<UserPreferences>(DEFAULT_PREFERENCES)
  const connectEncryptedDeviceRef = useRef<((deviceId: string, forceReconnect: boolean) => Promise<void>) | null>(null)
  const refreshDeviceProjectsRef = useRef<((deviceId?: string) => Promise<void>) | null>(null)
  const deviceProjectsMapRef = useRef<Record<string, ProjectRecordView[]>>({})
  const mergeStateRef = useRef<SessionMergeState>(mergeState)

  useIsomorphicLayoutEffect(() => {
    deviceTrustsRef.current = deviceTrusts
  }, [deviceTrusts])
  useIsomorphicLayoutEffect(() => {
    cloudDevicesRef.current = cloudDevices
  }, [cloudDevices])
  useIsomorphicLayoutEffect(() => {
    deviceProjectsMapRef.current = deviceProjectsMap
  }, [deviceProjectsMap])
  useIsomorphicLayoutEffect(() => {
    mergeStateRef.current = mergeState
  }, [mergeState])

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

  const desktop = useDesktopBridge({
    localConnRef,
    tunnelsRef,
    activeAccountRef,
    devicesRef,
    deviceTrustsRef,
    activatedEncryptedRef,
    setMergeState,
    updateProjectsState,
  })

  const auth = useWorkbenchAuth({
    desktopState: desktop.desktopState,
    desktopLoggedIn: desktop.desktopLoggedIn,
    desktopSsoAccount: desktop.desktopSsoAccount,
    setDesktopSsoUser: desktop.setDesktopSsoUser,
    refreshDesktopState: desktop.refreshDesktopState,
    localConnRef,
    tunnelsRef,
    activeAccountRef,
    preferencesRef,
    projectsStateRef,
    accountGuardRef,
    updateProjectsState,
  })

  const hasLocalStatus = Boolean(desktop.desktopState?.status)
  const [localPrefs, setLocalPrefs] = useLocalPrefs(auth.activeAccount?.accountId)
  const sidebarOrder = useMemo<SidebarOrderState>(
    () =>
      migrateLegacySidebarOrder({
        sidebarOrder: localPrefs.sidebarOrder,
        deviceOrder: auth.preferences.deviceOrder,
        projectOrder: localPrefs.projectOrder,
        pinnedProjectOrder: localPrefs.pinnedProjectOrder,
      }),
    [localPrefs.pinnedProjectOrder, localPrefs.projectOrder, localPrefs.sidebarOrder, auth.preferences.deviceOrder]
  )
  const sidebarOrderRef = useRef<SidebarOrderState>(sidebarOrder)
  useIsomorphicLayoutEffect(() => {
    sidebarOrderRef.current = sidebarOrder
  }, [sidebarOrder])

  const devices = useMemo<DeviceRecord[]>(
    () =>
      mergeWorkbenchDevices({
        localDevice: desktop.localDevice,
        cloudDevices,
        hasLocalStatus,
        lanPeers: desktop.lanPeers,
        cloudRelayedPeersByHost: desktop.cloudRelayedPeersByHost,
        deviceOrder: sidebarOrder.devices ?? auth.preferences.deviceOrder,
      }),
    [
      cloudDevices,
      desktop.cloudRelayedPeersByHost,
      hasLocalStatus,
      desktop.lanPeers,
      desktop.localDevice,
      auth.preferences.deviceOrder,
      sidebarOrder.devices,
    ]
  )
  useIsomorphicLayoutEffect(() => {
    devicesRef.current = devices
  }, [devices])

  const mesh = useWorkbenchMesh({
    ready: auth.ready,
    desktopMode: desktop.desktopMode,
    activeAccount: auth.activeAccount,
    clientIdentity: auth.clientIdentity,
    devices,
    lanPeers: desktop.lanPeers,
    localDevice: desktop.localDevice,
    controlClient,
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
    setCloudRelayedPeersByHost: desktop.setCloudRelayedPeersByHost,
    setDeviceTrusts,
    setMergeState,
    setActivatedEncryptedIds,
    setEncryptedMeshStates,
    setDesktopState: desktop.setDesktopState,
    setPreferences: auth.setPreferences,
    updateEncryptedMeshState,
    updateProjectsState,
    getFreshAccessToken: auth.getFreshAccessToken,
    refreshAccountProfile: auth.refreshAccountProfile,
    expireSession: auth.expireSession,
    refreshDesktopState: desktop.refreshDesktopState,
  })

  const mutations = useProjectsAndMutations({
    desktopState: desktop.desktopState,
    preferences: auth.preferences,
    isLocalDevice: desktop.isLocalDevice,
    tunnelsRef,
    controlRef,
    activeAccountRef,
    devicesRef,
    cloudDevicesRef,
    deviceTrustsRef,
    activatedEncryptedRef,
    deviceProjectsMapRef,
    mergeStateRef,
    projectsStateRef,
    sidebarOrderRef,
    sidebarOrderSyncRef,
    refreshDeviceProjectsRef,
    setMergeState,
    setCloudDevices,
    setLanPeers: desktop.setLanPeers,
    setDeviceTrusts,
    setPreferences: auth.setPreferences,
    setLocalPrefs,
    updateProjectsState,
    updatePreferences: auth.updatePreferences,
    refreshDesktopState: desktop.refreshDesktopState,
    refreshLanPeers: desktop.refreshLanPeers,
    refreshDevices: mesh.refreshDevices,
    refreshSessions: mesh.refreshSessions,
  })

  useDeviceWatchers({
    tunnelManager,
    devices,
    deviceTrusts,
    activatedEncryptedIds,
    isLocalDevice: desktop.isLocalDevice,
    activeAccountRef,
    devicesRef,
    cloudDevicesRef,
    deviceTrustsRef,
    activatedEncryptedRef,
    deviceProjectsMapRef,
    projectsStateRef,
    liveSessionWatchDevicesRef,
    attemptedProjectCwdsRef,
    sidebarOrderRef,
    sidebarOrderSyncRef,
    refreshCloudRelayedPeersRef: desktop.refreshCloudRelayedPeersRef,
    setMergeState,
    setCloudDevices,
    setLocalPrefs,
    setPreferences: auth.setPreferences,
    refreshDesktopState: desktop.refreshDesktopState,
    refreshDeviceProjects: mutations.refreshDeviceProjects,
    updateProjectsState,
  })

  const pairing = useEncryptedPairing({
    devices,
    deviceTrusts,
    isLocalDevice: desktop.isLocalDevice,
    tunnelManager,
    accounts: auth.accounts,
    clientIdentity: auth.clientIdentity,
    desktopState: desktop.desktopState,
    tunnelsRef,
    activeAccountRef,
    devicesRef,
    deviceTrustsRef,
    activatedEncryptedRef,
    encryptedMeshStatesRef,
    connectingEncryptedRef,
    projectsStateRef,
    connectEncryptedDeviceRef,
    setDeviceTrusts,
    setActivatedEncryptedIds,
    setEncryptedMeshStates,
    setMergeState,
    setClientIdentity: auth.setClientIdentity,
    updateEncryptedMeshState,
    updateProjectsState,
    refreshSessions: mesh.refreshSessions,
    refreshDeviceProjects: mutations.refreshDeviceProjects,
  })

  const sessions = useMemo(() => getMergedSessions(mergeState), [mergeState])
  const projects = useMemo(() => getMergedProjects(mergeState), [mergeState])

  const value = useMemo<WorkbenchContextValue>(
    () => ({
      ready: auth.ready,
      accounts: auth.allAccounts,
      activeAccount: auth.activeAccount,
      clientIdentity: auth.clientIdentity,
      preferences: auth.preferences,
      desktopState: desktop.desktopState,
      isLocalDevice: desktop.isLocalDevice,
      refreshDesktopState: desktop.refreshDesktopState,
      lanPeers: desktop.lanPeers,
      refreshLanPeers: desktop.refreshLanPeers,
      refreshCloudRelayedPeers: desktop.refreshCloudRelayedPeers,
      devices,
      devicesLoaded: mesh.devicesLoaded,
      deviceTrusts,
      encryptedMeshStates,
      activateEncryptedDevice: pairing.activateEncryptedDevice,
      retryEncryptedDevice: pairing.retryEncryptedDevice,
      mergeState,
      sessions,
      projects,
      deviceProjectsMap,
      controlClient,
      tunnelManager,
      meshConnected: mesh.meshConnected,
      meshReconnecting: mesh.meshReconnecting,
      meshReconnectAttempt: mesh.meshReconnectAttempt,
      meshError: mesh.meshError,
      retryMesh: mesh.retryMesh,
      getFreshAccessToken: auth.getFreshAccessToken,
      refreshAccountProfile: auth.refreshAccountProfile,
      signInLocal: auth.signInLocal,
      registerLocal: auth.registerLocal,
      saveOidcAccount: auth.saveOidcAccount,
      switchAccount: auth.switchAccount,
      signOutAccount: auth.signOutAccount,
      signOutAllAccounts: auth.signOutAllAccounts,
      refreshDevices: mesh.refreshDevices,
      refreshSessions: mesh.refreshSessions,
      prependLocalSession: mutations.prependLocalSession,
      patchLocalSessionMeta: mutations.patchLocalSessionMeta,
      refreshDeviceProjects: mutations.refreshDeviceProjects,
      ensureDeviceProject: mutations.ensureDeviceProject,
      updateDeviceProject: mutations.updateDeviceProject,
      reorderDeviceProject: mutations.reorderDeviceProject,
      deleteDeviceProject: mutations.deleteDeviceProject,
      reorderDeviceSession: mutations.reorderDeviceSession,
      sidebarOrder,
      commitSidebarOrder: mutations.commitSidebarOrder,
      setDeviceSessionHidden: mutations.setDeviceSessionHidden,
      startSasPairing: pairing.startSasPairing,
      pollSasPairingStatus: pairing.pollSasPairingStatus,
      completeSasPairing: pairing.completeSasPairing,
      removeLocalDeviceTrust: pairing.removeLocalDeviceTrust,
      revokedRepairDevice: pairing.revokedRepairDevice,
      clearRevokedRepairDevice: pairing.clearRevokedRepairDevice,
      remoteLogoutPromptSeq: auth.remoteLogoutPromptSeq,
      normalModeDowngradeDevices: pairing.normalModeDowngradeDevices,
      confirmNormalModeFallback: pairing.confirmNormalModeFallback,
      setOrchesEnabled: auth.setOrchesEnabled,
      setOrchesAssistantEnabled: auth.setOrchesAssistantEnabled,
      setAssistantPrimary: auth.setAssistantPrimary,
      updatePreferences: auth.updatePreferences,
      updateDeviceAppearance: mutations.updateDeviceAppearance,
      resetBrowserVault: pairing.resetBrowserVault,
    }),
    [
      auth.ready,
      auth.allAccounts,
      auth.activeAccount,
      auth.clientIdentity,
      auth.preferences,
      desktop.desktopState,
      desktop.isLocalDevice,
      desktop.refreshDesktopState,
      desktop.lanPeers,
      desktop.refreshLanPeers,
      desktop.refreshCloudRelayedPeers,
      devices,
      mesh.devicesLoaded,
      deviceTrusts,
      encryptedMeshStates,
      pairing.activateEncryptedDevice,
      pairing.retryEncryptedDevice,
      mergeState,
      sessions,
      projects,
      deviceProjectsMap,
      controlClient,
      tunnelManager,
      mesh.meshConnected,
      mesh.meshReconnecting,
      mesh.meshReconnectAttempt,
      mesh.meshError,
      mesh.retryMesh,
      auth.getFreshAccessToken,
      auth.refreshAccountProfile,
      auth.signInLocal,
      auth.registerLocal,
      auth.saveOidcAccount,
      auth.switchAccount,
      auth.signOutAccount,
      auth.signOutAllAccounts,
      mesh.refreshDevices,
      mesh.refreshSessions,
      mutations.prependLocalSession,
      mutations.patchLocalSessionMeta,
      mutations.refreshDeviceProjects,
      mutations.ensureDeviceProject,
      mutations.updateDeviceProject,
      mutations.reorderDeviceProject,
      mutations.deleteDeviceProject,
      mutations.reorderDeviceSession,
      sidebarOrder,
      mutations.commitSidebarOrder,
      mutations.setDeviceSessionHidden,
      pairing.startSasPairing,
      pairing.pollSasPairingStatus,
      pairing.completeSasPairing,
      pairing.removeLocalDeviceTrust,
      pairing.revokedRepairDevice,
      pairing.clearRevokedRepairDevice,
      auth.remoteLogoutPromptSeq,
      pairing.normalModeDowngradeDevices,
      pairing.confirmNormalModeFallback,
      auth.setOrchesEnabled,
      auth.setOrchesAssistantEnabled,
      auth.setAssistantPrimary,
      auth.updatePreferences,
      mutations.updateDeviceAppearance,
      pairing.resetBrowserVault,
    ]
  )

  return <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>
}
