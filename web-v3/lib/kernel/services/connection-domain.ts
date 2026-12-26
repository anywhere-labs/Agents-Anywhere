/**
 * Layer 3 Cordis domain service — `ConnectionDomainService` (`"connectionDomain"`).
 *
 * Mounts an isolated **per-account child Cordis Fiber** owning `ControlPlaneClient`,
 * `DeviceTunnelManager`, and **per-device isolated Cordis RPC sub-Contexts** (`lib/generated/cordis.ts`
 * + `meshcall/cordis/web`). Switching accounts or signing out atomically disposes the active
 * account child Fiber — cancelling every in-flight RPC/watch stream, closing all tunnels, and
 * preventing cross-account Map/Timer leaks.
 */

import { Context, Service, type Fiber } from "cordis"

import { clearAttachmentPreviews } from "@/lib/attachments/previews"
import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import type { DeviceTunnelManager, TunnelDeviceTarget } from "@/lib/mesh/device-tunnel"
import type { ClientDeviceTrustRecord } from "@/lib/types/v3"
import { ObservableStore, type ReadonlyObservableStore } from "@/lib/kernel/store"
import { OFFLINE_ACCOUNT_ID } from "./auth-helpers"
import {
  createAccountTransportClients,
  createInitialConnectionDomainSnapshot,
  syncTunnelManagerTopology,
  type AccountScopeEvent,
  type ConnectionDomainServiceConfig,
  type ConnectionDomainSnapshot,
  type EncryptedMeshState,
} from "./connection-types"
import { mountDeviceRpcScope, type MountedDeviceRpcScope } from "./device-rpc-bridge"

export {
  createInitialConnectionDomainSnapshot,
  type AccountScopeEvent,
  type ConnectionDomainServiceConfig,
  type ConnectionDomainSnapshot,
  type EncryptedMeshState,
} from "./connection-types"

export class ConnectionDomainService extends Service {
  static override readonly name = "connectionDomain"
  static readonly inject = ["hostEnv", "authDomain", "topologyDomain"] as const

  readonly store: ReadonlyObservableStore<ConnectionDomainSnapshot>
  private readonly _store: ObservableStore<ConnectionDomainSnapshot>
  private readonly _config: ConnectionDomainServiceConfig
  private readonly _scopeListeners = new Set<(ev: AccountScopeEvent) => void>()
  private readonly _deviceScopes = new Map<string, MountedDeviceRpcScope>()
  private readonly _deviceScopePending = new Map<string, Promise<MountedDeviceRpcScope | null>>()
  private _accountFiber: Fiber | null = null
  private _activeScopeKey: string | null = null
  private _activeControl: ControlPlaneClient | null = null
  private _activeTunnels: DeviceTunnelManager | null = null
  private _scopeGen = 0

  constructor(ctx: Context, config: ConnectionDomainServiceConfig = {}) {
    super(ctx, "connectionDomain")
    this._config = config
    this._store =
      config.store ??
      new ObservableStore<ConnectionDomainSnapshot>(createInitialConnectionDomainSnapshot())
    this.store = this._store
  }

  getSnapshot(): ConnectionDomainSnapshot {
    return this._store.getSnapshot()
  }

  getActiveAccountSignal(): AbortSignal | null {
    return this._accountFiber?.ctx.fiber.signal ?? null
  }

  getActiveAccountFiber(): Fiber | null {
    return this._accountFiber
  }

  onAccountScopeChanged(listener: (ev: AccountScopeEvent) => void): () => void {
    this._scopeListeners.add(listener)
    return () => {
      this._scopeListeners.delete(listener)
    }
  }

  [Service.init]() {
    this._reconcileAccountScope()

    const unsubAuth = this.ctx.authDomain.store.subscribe(() => {
      this._reconcileAccountScope()
    })
    const unsubHost = this.ctx.hostEnv.store.subscribe(() => {
      this._reconcileAccountScope()
    })
    const unsubTopology = this.ctx.topologyDomain.store.subscribe(() => {
      if (this._activeTunnels) {
        syncTunnelManagerTopology(this._activeTunnels, this.ctx.topologyDomain.getSnapshot())
      }
    })
    const unsubLocalDevice = this.ctx.topologyDomain.onLocalDeviceIdChanged(({ prevDeviceId, nextDeviceId }) => {
      const targetId = prevDeviceId && prevDeviceId !== nextDeviceId ? prevDeviceId : nextDeviceId
      if (!targetId) return
      void this.disposeDeviceRpcScope(targetId)
      void this._activeTunnels?.closeDevice(targetId)
    })

    return async () => {
      unsubAuth()
      unsubHost()
      unsubTopology()
      unsubLocalDevice()
      this._scopeListeners.clear()
      await this._teardownAccountScope()
    }
  }

  private _computeDesiredScopeKey(): string | null {
    const auth = this.ctx.authDomain.getSnapshot()
    const isDesktop = this.ctx.hostEnv.isDesktop
    if (!auth.ready || !auth.clientIdentity || (!auth.activeAccount && !isDesktop)) {
      return null
    }
    const accountId = auth.activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID
    return `${accountId}::${auth.clientIdentity.clientId}::${isDesktop ? "desktop" : "web"}`
  }

  private _reconcileAccountScope(): void {
    const desiredKey = this._computeDesiredScopeKey()
    if (desiredKey === this._activeScopeKey) return

    const gen = ++this._scopeGen
    const prevFiber = this._accountFiber
    this._accountFiber = null
    this._activeScopeKey = desiredKey
    this._activeControl = null
    this._activeTunnels = null
    this._deviceScopes.clear()
    this._deviceScopePending.clear()
    if (prevFiber) {
      void prevFiber.dispose().catch(() => undefined)
    }

    if (!desiredKey) {
      this._store.setState(createInitialConnectionDomainSnapshot())
      this._emitScopeChanged({ scopeKey: null, accountId: null, control: null, tunnels: null, signal: null })
      return
    }

    const auth = this.ctx.authDomain.getSnapshot()
    const acct = auth.activeAccount
    const effectiveAccountId = acct?.accountId ?? OFFLINE_ACCOUNT_ID
    const { control, tunnels } = createAccountTransportClients({
      account: acct,
      effectiveAccountId,
      clientId: auth.clientIdentity!.clientId,
      isDesktop: this.ctx.hostEnv.isDesktop,
      getFreshAccessToken: this.ctx.authDomain.getFreshAccessToken,
      getLocalConnection: () => this.ctx.topologyDomain.getSnapshot().localConnection,
      refreshLocalConnection: () => this.ctx.topologyDomain.refreshLocalConnection(),
      getUserDisplayName: () => this.ctx.authDomain.getSnapshot().activeAccount?.user.display_name ?? null,
    })

    // Per-account child Cordis Fiber: disposing it atomically cancels all child device RPC
    // sub-Contexts, closes ControlPlaneClient & DeviceTunnelManager, and clears transient previews.
    const accountFiber = this.ctx.use((accountCtx) => {
      accountCtx.effect(() => () => {
        clearAttachmentPreviews()
        this._config.onScopeCleanup?.()
        void control?.close()
        void tunnels.closeAll()
      })
    })
    this._accountFiber = accountFiber

    // Wait for Cordis v4 to transition the child Fiber from PENDING -> ACTIVE so
    // `accountFiber.isLive` is true and `accountFiber.ctx.fiber.signal` is a live AbortSignal
    // before publishing the scope to downstream watchers and React subscribers.
    void accountFiber.then(
      () => {
        if (this._scopeGen !== gen || this._accountFiber !== accountFiber || !accountFiber.isLive) {
          void accountFiber.dispose().catch(() => undefined)
          return
        }
        this._activeControl = control
        this._activeTunnels = tunnels
        syncTunnelManagerTopology(tunnels, this.ctx.topologyDomain.getSnapshot())
        this._store.setState({
          ...createInitialConnectionDomainSnapshot(),
          scopeKey: desiredKey,
          accountId: effectiveAccountId,
          controlClient: control,
          tunnelManager: tunnels,
        })
        this._emitScopeChanged({
          scopeKey: desiredKey,
          accountId: effectiveAccountId,
          control,
          tunnels,
          signal: accountFiber.ctx.fiber.signal,
        })
      },
      () => {
        if (this._scopeGen === gen && this._accountFiber === accountFiber) {
          this._accountFiber = null
        }
      },
    )
  }

  private async _teardownAccountScope(): Promise<void> {
    const prevFiber = this._accountFiber
    this._accountFiber = null
    this._activeScopeKey = null
    this._activeControl = null
    this._activeTunnels = null
    this._deviceScopes.clear()
    this._deviceScopePending.clear()
    if (prevFiber) await prevFiber.dispose().catch(() => undefined)
  }

  private _emitScopeChanged(ev: AccountScopeEvent): void {
    for (const listener of [...this._scopeListeners]) {
      try {
        listener(ev)
      } catch {
        // Isolate subscriber failures.
      }
    }
  }

  /**
   * Ensure an isolated per-device Cordis RPC sub-Context (`lib/generated/cordis.ts` +
   * `meshcall/cordis/web`) is mounted inside the active account child Fiber for `device`.
   */
  async ensureDeviceRpcScope(device: TunnelDeviceTarget): Promise<Context | null> {
    const accountFiber = this._accountFiber
    const tunnels = this._activeTunnels
    if (!accountFiber || !tunnels || accountFiber.ctx.fiber.signal.aborted) return null

    const existing = this._deviceScopes.get(device.id)
    if (existing && existing.fiber.isLive) return existing.ctx

    const pending = this._deviceScopePending.get(device.id)
    if (pending) {
      const mounted = await pending
      return mounted?.fiber.isLive ? mounted.ctx : null
    }

    let mountTask: Promise<MountedDeviceRpcScope | null> | null = null
    mountTask = (async (): Promise<MountedDeviceRpcScope | null> => {
      try {
        await accountFiber
        if (this._accountFiber !== accountFiber || accountFiber.ctx.fiber.signal.aborted) return null
        const mounted = await mountDeviceRpcScope(accountFiber.ctx, tunnels.getRpcHost(), device)
        if (this._accountFiber !== accountFiber || accountFiber.ctx.fiber.signal.aborted) {
          await mounted.dispose()
          return null
        }
        this._deviceScopes.set(device.id, mounted)
        this._publishActiveDeviceRpcIds()
        return mounted
      } finally {
        if (mountTask && this._deviceScopePending.get(device.id) === mountTask) {
          this._deviceScopePending.delete(device.id)
        }
      }
    })()

    this._deviceScopePending.set(device.id, mountTask)
    const mounted = await mountTask
    return mounted?.fiber.isLive ? mounted.ctx : null
  }

  getDeviceRpcContext(deviceId: string): Context | null {
    const scope = this._deviceScopes.get(deviceId)
    return scope && scope.fiber.isLive ? scope.ctx : null
  }

  async disposeDeviceRpcScope(deviceId: string): Promise<void> {
    const scope = this._deviceScopes.get(deviceId)
    this._deviceScopes.delete(deviceId)
    if (scope) {
      await scope.dispose()
      this._publishActiveDeviceRpcIds()
    }
  }

  private _publishActiveDeviceRpcIds(): void {
    const nextIds = [...this._deviceScopes.keys()].sort()
    const prevIds = this._store.getSnapshot().activeDeviceRpcIds
    if (nextIds.length === prevIds.length && nextIds.every((id, i) => id === prevIds[i])) return
    this._store.patch({ activeDeviceRpcIds: nextIds })
  }

  setDeviceTrusts(next: Record<string, ClientDeviceTrustRecord>): void {
    this._store.patch({ deviceTrusts: next })
  }

  markEncryptedActivated(deviceId: string): void {
    const prev = this._store.getSnapshot().activatedEncryptedIds
    if (prev.has(deviceId)) return
    const next = new Set(prev)
    next.add(deviceId)
    this._store.patch({ activatedEncryptedIds: next })
  }

  unmarkEncryptedActivated(deviceId: string): void {
    const prev = this._store.getSnapshot().activatedEncryptedIds
    if (!prev.has(deviceId)) return
    const next = new Set(prev)
    next.delete(deviceId)
    this._store.patch({ activatedEncryptedIds: next })
  }

  setEncryptedMeshState(deviceId: string, next: EncryptedMeshState | null): void {
    const prev = this._store.getSnapshot().encryptedMeshStates
    if (next === null) {
      if (!(deviceId in prev)) return
      const copy = { ...prev }
      delete copy[deviceId]
      this._store.patch({ encryptedMeshStates: copy })
      return
    }
    this._store.patch({ encryptedMeshStates: { ...prev, [deviceId]: next } })
  }

  patchMeshStatus(patch: {
    meshConnected?: boolean
    meshReconnecting?: boolean
    meshReconnectAttempt?: number
    meshError?: string | null
  }): void {
    this._store.patch(patch)
  }

  setRevokedRepairDevice(next: { readonly id: string; readonly name: string } | null): void {
    this._store.patch({ revokedRepairDevice: next })
  }

  resetEncryptedTracking(): void {
    this._store.patch({ deviceTrusts: {}, activatedEncryptedIds: new Set(), encryptedMeshStates: {} })
  }
}

declare module "cordis" {
  interface Context {
    connectionDomain: ConnectionDomainService
  }
}
