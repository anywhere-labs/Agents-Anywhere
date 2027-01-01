/**
 * Barrel & Cordis plugin installer for the 4-layer Workbench domain kernel:
 *   hostEnv → authDomain → topologyDomain → connectionDomain → projectionDomain
 */

import type { Context } from "cordis"

import { ObservableStore } from "@/lib/kernel/store"
import {
  AuthDomainService,
  createInitialAuthDomainSnapshot,
  OFFLINE_ACCOUNT_ID,
  type AuthDomainServiceConfig,
  type AuthDomainSnapshot,
  type SignOutHooks,
} from "./auth-domain"
import {
  ConnectionDomainService,
  createInitialConnectionDomainSnapshot,
  type AccountScopeEvent,
  type ConnectionDomainServiceConfig,
  type ConnectionDomainSnapshot,
  type EncryptedMeshState,
} from "./connection-domain"
import {
  createTunnelDeviceRpc,
  mountDeviceRpcScope,
  type MountedDeviceRpcScope,
} from "./device-rpc-bridge"
import {
  createInitialProjectionDomainSnapshot,
  ProjectionDomainService,
  type ProjectionDomainServiceConfig,
  type ProjectionDomainSnapshot,
} from "./projection-domain"
import {
  mountSessionRuntime,
} from "./session-runtime"
import {
  createInitialSessionRuntimeSnapshot,
  type MountedSessionRuntime,
  type SessionConnectError,
  type SessionContinueProviderResult,
  type SessionLazyCommandsState,
  type SessionPanelSyncApi,
  type SessionPanelSyncState,
  type SessionPollLockedResult,
  type SessionReleaseLockResult,
  type SessionReloadResult,
  type SessionRuntimeConfig,
  type SessionRuntimePorts,
  type SessionRuntimeSnapshot,
  type SessionSummarySyncInput,
  type SessionWatchTarget,
} from "./session-runtime-types"
import {
  buildDeviceRouteTable,
  createInitialTopologyDomainSnapshot,
  TopologyDomainService,
  type DeviceRouteEntry,
  type DeviceRouteKind,
  type LocalDeviceChangedListener,
  type TopologyDomainServiceConfig,
  type TopologyDomainSnapshot,
} from "./topology-domain"

export {
  AuthDomainService,
  buildDeviceRouteTable,
  ConnectionDomainService,
  createInitialAuthDomainSnapshot,
  createInitialConnectionDomainSnapshot,
  createInitialProjectionDomainSnapshot,
  createInitialSessionRuntimeSnapshot,
  createInitialTopologyDomainSnapshot,
  createTunnelDeviceRpc,
  mountDeviceRpcScope,
  mountSessionRuntime,
  OFFLINE_ACCOUNT_ID,
  ProjectionDomainService,
  TopologyDomainService,
  type AccountScopeEvent,
  type AuthDomainServiceConfig,
  type AuthDomainSnapshot,
  type ConnectionDomainServiceConfig,
  type ConnectionDomainSnapshot,
  type DeviceRouteEntry,
  type DeviceRouteKind,
  type EncryptedMeshState,
  type LocalDeviceChangedListener,
  type MountedDeviceRpcScope,
  type MountedSessionRuntime,
  type ProjectionDomainServiceConfig,
  type ProjectionDomainSnapshot,
  type SessionConnectError,
  type SessionContinueProviderResult,
  type SessionLazyCommandsState,
  type SessionPanelSyncApi,
  type SessionPanelSyncState,
  type SessionPollLockedResult,
  type SessionReleaseLockResult,
  type SessionReloadResult,
  type SessionRuntimeConfig,
  type SessionRuntimePorts,
  type SessionRuntimeSnapshot,
  type SessionSummarySyncInput,
  type SessionWatchTarget,
  type SignOutHooks,
  type TopologyDomainServiceConfig,
  type TopologyDomainSnapshot,
}

export interface WorkbenchDomainStores {
  readonly auth: ObservableStore<AuthDomainSnapshot>
  readonly topology: ObservableStore<TopologyDomainSnapshot>
  readonly connection: ObservableStore<ConnectionDomainSnapshot>
  readonly projection: ObservableStore<ProjectionDomainSnapshot>
}

export function createWorkbenchDomainStores(): WorkbenchDomainStores {
  return {
    auth: new ObservableStore<AuthDomainSnapshot>(createInitialAuthDomainSnapshot()),
    topology: new ObservableStore<TopologyDomainSnapshot>(createInitialTopologyDomainSnapshot()),
    connection: new ObservableStore<ConnectionDomainSnapshot>(createInitialConnectionDomainSnapshot()),
    projection: new ObservableStore<ProjectionDomainSnapshot>(createInitialProjectionDomainSnapshot()),
  }
}

export interface WorkbenchDomainPluginConfig {
  readonly stores?: WorkbenchDomainStores
  readonly skipInitialAuthHydration?: boolean
  readonly onScopeCleanup?: () => void
}

/**
 * Cordis v4 plugin mounting all 4 domain services in strict unidirectional dependency order:
 *   hostEnv → authDomain → topologyDomain → connectionDomain → projectionDomain
 */
export const WorkbenchDomainPlugin = {
  name: "workbench-domain-services",
  inject: ["hostEnv"] as const,
  async apply(ctx: Context, config: WorkbenchDomainPluginConfig = {}) {
    const stores = config.stores ?? createWorkbenchDomainStores()
    await ctx.use(AuthDomainService, {
      store: stores.auth,
      skipInitialHydration: config.skipInitialAuthHydration,
    })
    await ctx.use(TopologyDomainService, {
      store: stores.topology,
    })
    await ctx.use(ConnectionDomainService, {
      store: stores.connection,
      onScopeCleanup: config.onScopeCleanup,
    })
    await ctx.use(ProjectionDomainService, {
      store: stores.projection,
    })
  },
}
