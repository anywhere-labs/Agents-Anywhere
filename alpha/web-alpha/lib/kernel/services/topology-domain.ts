/**
 * Layer 2 Cordis domain service — `TopologyDomainService` (`"topologyDomain"`).
 *
 * Subscribes to `ctx.hostEnv` and `ctx.authDomain` to own Desktop connector snapshots, local
 * device synthesis, direct LAN peer discovery, 1-hop cloud-relayed peers, cloud devices, and
 * anti-detour deduplication into one canonical `DeviceRouteTable` (`ObservableStore`).
 */

import { Context, Service } from "cordis"

import type { LanRelayedPeerInfo } from "@/lib/mesh/device-tunnel"
import type { DesktopBridge, DesktopLocalConnection, DesktopStateSnapshot, LanPeerInfo } from "@/lib/platform/desktop"
import { emitNetworkWake } from "@/lib/platform/network-wake"
import type { DeviceRecord } from "@/lib/types/v3"
import { ObservableStore, type ReadonlyObservableStore } from "@/lib/kernel/store"
import {
  buildDeviceRouteTable,
  patchCliStatus,
  desktopStateEqual,
  synthesizeLocalDevice,
  type DeviceRouteEntry,
} from "./route-table"

export type { DeviceRouteEntry, DeviceRouteKind } from "./route-table"
export { buildDeviceRouteTable } from "./route-table"

export interface TopologyDomainSnapshot {
  readonly desktopState: DesktopStateSnapshot | null
  readonly localConnection: DesktopLocalConnection | null
  readonly localDevice: DeviceRecord | null
  readonly cloudDevices: DeviceRecord[]
  readonly devicesLoaded: boolean
  readonly lanPeers: LanPeerInfo[]
  readonly cloudRelayedPeersByHost: Record<string, LanRelayedPeerInfo[]>
  readonly devices: DeviceRecord[]
  readonly routeTable: Record<string, DeviceRouteEntry>
}

export interface TopologyDomainServiceConfig {
  readonly store?: ObservableStore<TopologyDomainSnapshot>
}

export type LocalDeviceChangedListener = (event: {
  readonly prevDeviceId: string | null
  readonly nextDeviceId: string | null
}) => void

export function createInitialTopologyDomainSnapshot(): TopologyDomainSnapshot {
  return {
    desktopState: null,
    localConnection: null,
    localDevice: null,
    cloudDevices: [],
    devicesLoaded: false,
    lanPeers: [],
    cloudRelayedPeersByHost: {},
    devices: [],
    routeTable: {},
  }
}

export class TopologyDomainService extends Service {
  static override readonly name = "topologyDomain"
  static readonly inject = ["hostEnv", "authDomain"] as const

  readonly store: ReadonlyObservableStore<TopologyDomainSnapshot>
  private readonly _store: ObservableStore<TopologyDomainSnapshot>
  private readonly _mountTimestamp = new Date().toISOString()
  private readonly _localDeviceListeners = new Set<LocalDeviceChangedListener>()
  private _boundBridge: DesktopBridge | null = null
  private _unbindBridge: (() => void) | null = null
  private _lanPeersBootProbed = false
  private _lastLanProbeKey = ""
  private _lastDeviceOrder: readonly string[] | undefined = undefined

  constructor(ctx: Context, config: TopologyDomainServiceConfig = {}) {
    super(ctx, "topologyDomain")
    this._store =
      config.store ?? new ObservableStore<TopologyDomainSnapshot>(createInitialTopologyDomainSnapshot())
    this.store = this._store
  }

  getSnapshot(): TopologyDomainSnapshot {
    return this._store.getSnapshot()
  }

  onLocalDeviceIdChanged(listener: LocalDeviceChangedListener): () => void {
    this._localDeviceListeners.add(listener)
    return () => {
      this._localDeviceListeners.delete(listener)
    }
  }

  [Service.init]() {
    const clearRefreshHook = this.ctx.authDomain.setRefreshDesktopStateHook(() =>
      this.refreshDesktopState(),
    )
    this._lastDeviceOrder = this.ctx.authDomain.getSnapshot().preferences.deviceOrder
    this._syncBridgeSubscription()

    const unsubHost = this.ctx.hostEnv.store.subscribe(() => {
      this._syncBridgeSubscription()
    })
    const unsubAuth = this.ctx.authDomain.store.subscribe(() => {
      const nextOrder = this.ctx.authDomain.getSnapshot().preferences.deviceOrder
      if (nextOrder !== this._lastDeviceOrder) {
        this._lastDeviceOrder = nextOrder
        this._recomputeTopology({})
      }
    })

    return () => {
      clearRefreshHook()
      unsubHost()
      unsubAuth()
      this._unbindBridge?.()
      this._unbindBridge = null
      this._boundBridge = null
      this._localDeviceListeners.clear()
    }
  }

  private _syncBridgeSubscription(): void {
    const bridge = this.ctx.hostEnv.desktopBridge
    if (bridge === this._boundBridge) return
    this._unbindBridge?.()
    this._unbindBridge = null
    this._boundBridge = bridge
    if (!bridge) return

    let alive = true
    void bridge.connector
      .getState()
      .then((snap) => {
        if (alive) this._applyDesktopSnapshot(snap)
      })
      .catch(() => undefined)

    const unsubState = bridge.connector.onState((snap) => {
      if (alive) this._applyDesktopSnapshot(snap)
    })
    const unsubLocal = bridge.connector.onLocalConnection((conn) => {
      if (alive) this._applyLocalConnection(conn)
    })
    const unsubResume = bridge.onSystemResume?.(() => {
      if (alive) emitNetworkWake()
    })

    this._unbindBridge = () => {
      alive = false
      unsubState()
      unsubLocal()
      unsubResume?.()
    }
  }

  private _recomputeTopology(patch: {
    desktopState?: DesktopStateSnapshot | null
    localConnection?: DesktopLocalConnection | null
    cloudDevices?: DeviceRecord[]
    devicesLoaded?: boolean
    lanPeers?: LanPeerInfo[]
    cloudRelayedPeersByHost?: Record<string, LanRelayedPeerInfo[]>
  }): void {
    const prev = this._store.getSnapshot()
    const desktopState = patch.desktopState !== undefined ? patch.desktopState : prev.desktopState
    const localConnection =
      patch.localConnection !== undefined ? patch.localConnection : prev.localConnection
    const cloudDevices = patch.cloudDevices ?? prev.cloudDevices
    const lanPeers = patch.lanPeers ?? prev.lanPeers
    const cloudRelayedPeersByHost = patch.cloudRelayedPeersByHost ?? prev.cloudRelayedPeersByHost
    const localDevice = synthesizeLocalDevice({
      desktopState,
      localConnection,
      bridge: this.ctx.hostEnv.desktopBridge,
      mountTimestamp: this._mountTimestamp,
    })
    const { devices, routeTable } = buildDeviceRouteTable({
      previousRoutes: prev.routeTable,
      localDevice,
      hasLocalStatus: Boolean(desktopState?.status),
      cloudDevices,
      lanPeers,
      cloudRelayedPeersByHost,
      deviceOrder: this.ctx.authDomain.getSnapshot().preferences.deviceOrder,
    })
    this._store.patch({
      desktopState,
      localConnection,
      localDevice,
      cloudDevices,
      devicesLoaded: patch.devicesLoaded !== undefined ? patch.devicesLoaded : prev.devicesLoaded,
      lanPeers,
      cloudRelayedPeersByHost,
      devices,
      routeTable,
    })
  }

  private _applyDesktopSnapshot(next: DesktopStateSnapshot): void {
    const prev = this._store.getSnapshot()
    if (!desktopStateEqual(prev.desktopState, next)) {
      this._recomputeTopology({ desktopState: next, localConnection: next.localConnection })
    }
    this.ctx.authDomain.syncDesktopStatus(next.status)
    this._maybeProbeLanPeers(next)
  }

  private _applyLocalConnection(conn: DesktopLocalConnection | null): void {
    const prev = this._store.getSnapshot()
    const prevId = prev.localConnection?.deviceId ?? null
    const nextId = conn?.deviceId ?? null
    const nextDesktopState =
      prev.desktopState && JSON.stringify(prev.desktopState.localConnection) !== JSON.stringify(conn)
        ? { ...prev.desktopState, localConnection: conn }
        : prev.desktopState
    this._recomputeTopology({ desktopState: nextDesktopState, localConnection: conn })
    if (prevId !== nextId || nextId) {
      for (const listener of [...this._localDeviceListeners]) {
        try {
          listener({ prevDeviceId: prevId, nextDeviceId: nextId })
        } catch {
          // Isolate subscriber errors.
        }
      }
    }
    if (nextDesktopState) this._maybeProbeLanPeers(nextDesktopState)
  }

  private _maybeProbeLanPeers(snap: DesktopStateSnapshot): void {
    if (!this.ctx.hostEnv.isDesktop || !snap.localConnection) return
    const status = snap.status
    const sig = `${snap.localConnection.deviceId}:${status?.pid ?? ""}:${status?.lan_enabled ? 1 : 0}:${status?.lan_running ? 1 : 0}`
    if (sig === this._lastLanProbeKey) return
    this._lastLanProbeKey = sig
    const firstProbe = !this._lanPeersBootProbed
    this._lanPeersBootProbed = true
    void this.refreshLanPeers({ probeOffline: firstProbe })
  }

  refreshDesktopState = async (): Promise<DesktopStateSnapshot | null> => {
    const bridge = this.ctx.hostEnv.desktopBridge
    if (!bridge) return null
    try {
      const next = await bridge.connector.getState()
      this._applyDesktopSnapshot(next)
      return next
    } catch {
      return this._store.getSnapshot().desktopState
    }
  }

  refreshLocalConnection = async (): Promise<DesktopLocalConnection | null> => {
    const bridge = this.ctx.hostEnv.desktopBridge
    if (!bridge) return null
    const fresh = await bridge.connector.refreshLocalConnection()
    this._applyLocalConnection(fresh)
    return fresh
  }

  refreshLanPeers = async (options?: { probeOffline?: boolean }): Promise<void> => {
    const bridge = this.ctx.hostEnv.desktopBridge
    if (!bridge?.lan) {
      if (this._store.getSnapshot().lanPeers.length > 0) this._recomputeTopology({ lanPeers: [] })
      return
    }
    try {
      const res = await bridge.lan.listPeers()
      const peers = res.peers ?? []
      this._recomputeTopology({ lanPeers: peers })
      if (!options?.probeOffline || peers.length === 0) return
      const offlinePeers = peers.filter((p) => p.status === "offline")
      if (offlinePeers.length === 0) return
      void Promise.allSettled(offlinePeers.map((p) => bridge.lan!.reconnectPeer(p.peer_device_id)))
        .then(() => bridge.lan!.listPeers())
        .then((latest) => this._recomputeTopology({ lanPeers: latest.peers ?? [] }))
        .catch(() => undefined)
    } catch {
      // Older desktop host or connector not yet ready.
    }
  }

  setCloudDevices(next: DeviceRecord[] | ((prev: DeviceRecord[]) => DeviceRecord[])): void {
    const prev = this._store.getSnapshot().cloudDevices
    const resolved = typeof next === "function" ? next(prev) : next
    if (resolved === prev) return
    this._recomputeTopology({ cloudDevices: resolved })
  }

  setDevicesLoaded(devicesLoaded: boolean): void {
    this._store.patch({ devicesLoaded })
  }

  setCloudRelayedPeersForHost(hostId: string, peers: LanRelayedPeerInfo[] | null): void {
    const prev = this._store.getSnapshot().cloudRelayedPeersByHost
    if (!peers || peers.length === 0) {
      if (!(hostId in prev)) return
      const copy = { ...prev }
      delete copy[hostId]
      this._recomputeTopology({ cloudRelayedPeersByHost: copy })
      return
    }
    if (prev[hostId] && JSON.stringify(prev[hostId]) === JSON.stringify(peers)) return
    this._recomputeTopology({ cloudRelayedPeersByHost: { ...prev, [hostId]: peers } })
  }

  clearCloudTopology(devicesLoaded: boolean): void {
    this._recomputeTopology({ cloudDevices: [], cloudRelayedPeersByHost: {}, devicesLoaded })
  }

  setOrchesCliInstalled(deviceId: string, installed: boolean): void {
    const patch = patchCliStatus(this.getSnapshot(), deviceId, installed)
    if (patch) this._store.patch(patch)
  }

  patchOptimisticAppearance(deviceId: string, patch: { name?: string; color?: string | null }): void {
    const prev = this._store.getSnapshot()
    const lanPeers = prev.lanPeers.map((p) =>
      p.peer_device_id === deviceId
        ? {
            ...p,
            ...(patch.name ? { name: patch.name } : {}),
            ...(patch.color !== undefined ? { device_color: patch.color } : {}),
          }
        : p,
    )
    const cloudDevices = prev.cloudDevices.map((d) =>
      d.id === deviceId
        ? {
            ...d,
            ...(patch.name ? { name: patch.name } : {}),
            ...(patch.color !== undefined ? { color: patch.color } : {}),
          }
        : d,
    )
    this._recomputeTopology({ lanPeers, cloudDevices })
  }

  isLocalDevice = (deviceId: string): boolean => {
    const local = this._store.getSnapshot().localDevice
    return Boolean(local && local.id === deviceId)
  }
}

declare module "cordis" {
  interface Context {
    topologyDomain: TopologyDomainService
  }
}
