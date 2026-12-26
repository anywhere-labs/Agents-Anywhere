/**
 * Snapshot, event, and config types + pure tunnel topology sync helper for `ConnectionDomainService`.
 */

import { ControlPlaneClient } from "@/lib/mesh/control-client"
import { DeviceTunnelManager, type TunnelDeviceTarget } from "@/lib/mesh/device-tunnel"
import type { DesktopLocalConnection } from "@/lib/platform/desktop"
import type { StoredAccountSession } from "@/lib/storage/idb"
import type { ClientDeviceTrustRecord } from "@/lib/types/v3"
import type { ObservableStore } from "@/lib/kernel/store"
import type { TopologyDomainSnapshot } from "./topology-domain"

export interface EncryptedMeshState {
  status: "idle" | "connecting" | "ready" | "error"
  error?: string
}

export interface ConnectionDomainSnapshot {
  readonly scopeKey: string | null
  readonly accountId: string | null
  readonly controlClient: ControlPlaneClient | null
  readonly tunnelManager: DeviceTunnelManager | null
  readonly deviceTrusts: Record<string, ClientDeviceTrustRecord>
  readonly activatedEncryptedIds: Set<string>
  readonly encryptedMeshStates: Record<string, EncryptedMeshState>
  readonly meshConnected: boolean
  readonly meshReconnecting: boolean
  readonly meshReconnectAttempt: number
  readonly meshError: string | null
  readonly revokedRepairDevice: { readonly id: string; readonly name: string } | null
  readonly activeDeviceRpcIds: string[]
}

export interface AccountScopeEvent {
  readonly scopeKey: string | null
  readonly accountId: string | null
  readonly control: ControlPlaneClient | null
  readonly tunnels: DeviceTunnelManager | null
  readonly signal: AbortSignal | null
}

export interface ConnectionDomainServiceConfig {
  readonly store?: ObservableStore<ConnectionDomainSnapshot>
  /** Optional UI cleanup callback (e.g. `threadMemory.reset()`) invoked when an account Fiber disposes. */
  readonly onScopeCleanup?: () => void
}

export function createInitialConnectionDomainSnapshot(): ConnectionDomainSnapshot {
  return {
    scopeKey: null,
    accountId: null,
    controlClient: null,
    tunnelManager: null,
    deviceTrusts: {},
    activatedEncryptedIds: new Set(),
    encryptedMeshStates: {},
    meshConnected: false,
    meshReconnecting: false,
    meshReconnectAttempt: 0,
    meshError: null,
    revokedRepairDevice: null,
    activeDeviceRpcIds: [],
  }
}

export function syncTunnelManagerTopology(
  tunnels: DeviceTunnelManager,
  topo: TopologyDomainSnapshot,
): void {
  tunnels.setLanPeerIds(topo.lanPeers.map((p) => p.peer_device_id))
  const hostEntries: Array<[string, TunnelDeviceTarget]> = []
  for (const dev of topo.devices) {
    if (!dev.is_lan || !dev.lan_via_cloud || !dev.lan_relay_host_id) continue
    const host = topo.devices.find((h) => h.id === dev.lan_relay_host_id)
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
  tunnels.setCloudRelayedPeers(hostEntries)
}

export function createAccountTransportClients(params: {
  readonly account: StoredAccountSession | null
  readonly effectiveAccountId: string
  readonly clientId: string
  readonly isDesktop: boolean
  readonly getFreshAccessToken: () => Promise<string>
  readonly getLocalConnection: () => DesktopLocalConnection | null
  readonly refreshLocalConnection: () => Promise<DesktopLocalConnection | null>
  readonly getUserDisplayName: () => string | null
}): { readonly control: ControlPlaneClient | null; readonly tunnels: DeviceTunnelManager } {
  const control = params.account
    ? new ControlPlaneClient({
        serverUrl: params.account.serverUrl,
        getAccessToken: params.getFreshAccessToken,
        clientId: params.clientId,
      })
    : null
  const localProvider = params.isDesktop
    ? {
        getConnection: params.getLocalConnection,
        refreshConnection: params.refreshLocalConnection,
      }
    : undefined
  const tunnels = new DeviceTunnelManager(
    params.effectiveAccountId,
    control,
    localProvider,
    undefined,
    params.getUserDisplayName,
  )
  return { control, tunnels }
}
