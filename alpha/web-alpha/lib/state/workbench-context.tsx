"use client"

import { createContext, useContext } from "react"

import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { SessionMergeState } from "@/lib/mesh/session-merge"
import type { DesktopStateSnapshot, LanPeerInfo } from "@/lib/platform/desktop"
import type {
  ClientIdentityRecord,
  StoredAccountSession,
  UserPreferences,
} from "@/lib/storage/idb"
import type {
  ClientDeviceTrustRecord,
  DeviceRecord,
  ProjectRecordView,
  SasPairingPollResult,
  SasPairingRequest,
  SessionSummary,
  UserView,
} from "@/lib/types/v3"

import {
  shallowEqual,
  useStore,
  type AuthDomainSnapshot,
  type ConnectionDomainSnapshot,
  type EncryptedMeshState,
  type ProjectionDomainSnapshot,
  type TopologyDomainSnapshot,
  type WorkbenchDomainStores,
} from "@/lib/kernel"

export type { EncryptedMeshState }

export interface WorkbenchContextValue {
  ready: boolean
  accounts: StoredAccountSession[]
  activeAccount: StoredAccountSession | null
  clientIdentity: ClientIdentityRecord | null
  preferences: UserPreferences
  desktopState: DesktopStateSnapshot | null
  isLocalDevice: (deviceId: string) => boolean
  refreshDesktopState: () => Promise<void>
  lanPeers: LanPeerInfo[]
  refreshLanPeers: (options?: { probeOffline?: boolean }) => Promise<void>
  refreshCloudRelayedPeers: (hostDeviceId?: string) => Promise<void>
  devices: DeviceRecord[]
  /** True after the initial device snapshot (or offline local-only hydration) completes for the active account. */
  devicesLoaded: boolean
  deviceTrusts: Record<string, ClientDeviceTrustRecord>
  encryptedMeshStates: Record<string, EncryptedMeshState>
  activateEncryptedDevice: (deviceId: string) => Promise<void>
  retryEncryptedDevice: (deviceId: string) => Promise<void>
  mergeState: SessionMergeState
  sessions: SessionSummary[]
  projects: { device_id: string; cwd: string; name: string }[]
  /** Per-device persistent projects from `aa.v3.Device/list_projects` (Spec §7). */
  deviceProjectsMap: Record<string, ProjectRecordView[]>
  controlClient: ControlPlaneClient | null
  tunnelManager: DeviceTunnelManager | null
  meshConnected: boolean
  meshReconnecting: boolean
  meshReconnectAttempt: number
  meshError: string | null
  /** Wake the control-plane watch loop immediately to retry after a router/network failure. */
  retryMesh: () => void
  getFreshAccessToken: () => Promise<string>
  refreshAccountProfile: (force?: boolean) => Promise<UserView | null>
  signInLocal: (params: { serverUrl: string; email: string; password: string }) => Promise<void>
  registerLocal: (params: {
    serverUrl: string
    email: string
    password: string
    displayName: string
    setupToken?: string
  }) => Promise<void>
  saveOidcAccount: (session: StoredAccountSession) => Promise<void>
  switchAccount: (accountId: string) => Promise<void>
  signOutAccount: (accountId?: string) => Promise<void>
  signOutAllAccounts: () => Promise<void>
  refreshDevices: (opts?: { refreshSessions?: boolean }) => Promise<void>
  refreshSessions: (deviceId?: string) => Promise<void>
  prependLocalSession: (session: SessionSummary, previewTitle?: string) => void
  patchLocalSessionMeta: (
    deviceId: string,
    sessionId: string,
    patch: Partial<Pick<SessionSummary, "archived" | "pinned" | "unread" | "title">>
  ) => void
  refreshDeviceProjects: (deviceId?: string) => Promise<void>
  ensureDeviceProject: (deviceId: string, cwd: string, name?: string) => Promise<ProjectRecordView>
  updateDeviceProject: (
    deviceId: string,
    projectId: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean }
  ) => Promise<ProjectRecordView>
  reorderDeviceProject: (
    deviceId: string,
    projectId: string,
    prevId?: string | null,
    nextId?: string | null
  ) => Promise<ProjectRecordView>
  deleteDeviceProject: (deviceId: string, projectId: string) => Promise<void>
  reorderDeviceSession: (
    deviceId: string,
    sessionId: string,
    prevId?: string | null,
    nextId?: string | null
  ) => Promise<void>
  setDeviceSessionHidden: (
    deviceId: string,
    sessionId: string,
    hidden: boolean,
    opts?: { unpin?: boolean }
  ) => Promise<{ unhidParentProject?: ProjectRecordView }>
  startSasPairing: (deviceId: string, clientLabel?: string) => Promise<SasPairingRequest>
  pollSasPairingStatus: (deviceId: string, pairingId: string) => Promise<SasPairingPollResult>
  completeSasPairing: (params: {
    deviceId: string
    devicePub: string
    deviceNameHint?: string
  }) => Promise<{ deviceId: string }>
  removeLocalDeviceTrust: (deviceId: string) => Promise<void>
  /** Remote encrypted device whose pairing was just revoked by the host (opens existing PairDeviceDialog). */
  revokedRepairDevice: { id: string; name: string } | null
  clearRevokedRepairDevice: () => void
  /** Monotonic trigger incremented when this Desktop device is signed out remotely (opens standard SignInDialog). */
  remoteLogoutPromptSeq: number
  /** Remote devices that report `mode_hint === "normal"` while still holding a local E2EE trust pin. */
  normalModeDowngradeDevices: DeviceRecord[]
  /** Clear local E2EE pin after user confirmation and reconnect the device in normal mode. */
  confirmNormalModeFallback: (deviceId: string) => Promise<void>
  setOrchesEnabled: (enabled: boolean) => Promise<void>
  setOrchesAssistantEnabled: (enabled: boolean) => Promise<void>
  setAssistantPrimary: (enabled: boolean) => Promise<void>
  updatePreferences: (patch: Partial<UserPreferences>) => Promise<UserPreferences>
  updateDeviceAppearance: (deviceId: string, patch: { name?: string; color?: string | null }) => Promise<void>
  resetBrowserVault: () => Promise<void>
}

export const WorkbenchContext = createContext<WorkbenchContextValue | null>(null)
export const WorkbenchDomainStoresContext = createContext<WorkbenchDomainStores | null>(null)

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext)
  if (!ctx) throw new Error("useWorkbench must be used inside WorkbenchProvider")
  return ctx
}

export function useOptionalWorkbench(): WorkbenchContextValue | null {
  return useContext(WorkbenchContext)
}

function useRequiredDomainStores(): WorkbenchDomainStores {
  const stores = useContext(WorkbenchDomainStoresContext)
  if (!stores) throw new Error("Workbench domain slice hooks must be used inside WorkbenchProvider")
  return stores
}

export function useAuthSlice<S = AuthDomainSnapshot>(
  selector?: (state: AuthDomainSnapshot) => S,
  isEqual: (a: S, b: S) => boolean = shallowEqual,
): S {
  return useStore(useRequiredDomainStores().auth, selector, isEqual)
}

export function useTopologySlice<S = TopologyDomainSnapshot>(
  selector?: (state: TopologyDomainSnapshot) => S,
  isEqual: (a: S, b: S) => boolean = shallowEqual,
): S {
  return useStore(useRequiredDomainStores().topology, selector, isEqual)
}

export function useConnectionSlice<S = ConnectionDomainSnapshot>(
  selector?: (state: ConnectionDomainSnapshot) => S,
  isEqual: (a: S, b: S) => boolean = shallowEqual,
): S {
  return useStore(useRequiredDomainStores().connection, selector, isEqual)
}

export function useProjectionSlice<S = ProjectionDomainSnapshot>(
  selector?: (state: ProjectionDomainSnapshot) => S,
  isEqual: (a: S, b: S) => boolean = shallowEqual,
): S {
  return useStore(useRequiredDomainStores().projection, selector, isEqual)
}
