/**
 * Peer-to-peer sidebar order replication & anti-entropy coordinator across all online owned Connectors.
 *
 * Invariants:
 * - Collaborator / shared devices are NEVER read from or written to (`!isSharedDevice(dev)`).
 * - E2EE / LAN project & session keys NEVER leave their security domain (`filterOrderStateForTargetDevice`).
 * - Per-device write queues serialize `set_sidebar_order` -> `reorder_project` / `reorder_session` so
 *   rapid consecutive drags never race or overwrite each other out of order.
 * - Older Connectors lacking `set_sidebar_order` gracefully degrade (`{ supported: false }`) without errors.
 */
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { isSharedDevice, type DeviceRecord } from "@/lib/types/v3"
import {
  filterOrderStateForTargetDevice,
  isOrderPartitionNewer,
  mergeRemoteSidebarOrder,
  SIDEBAR_ORDER_PARTITION_NAMES,
  type SidebarOrderState,
} from "@/lib/workbench/drag-reorder"

export function isOwnedSyncableDevice(
  dev: Pick<DeviceRecord, "id" | "presence" | "mode_hint" | "ownership" | "is_local" | "is_lan">,
  opts: { isLocalDevice: (id: string) => boolean; hasTrust: (id: string) => boolean }
): boolean {
  if (dev.presence !== "online") return false
  if (isSharedDevice(dev)) return false
  if (dev.is_local || dev.is_lan || opts.isLocalDevice(dev.id)) return true
  if (dev.mode_hint === "encrypted") return opts.hasTrust(dev.id)
  return true
}

function partitionStateSignature(state: SidebarOrderState): string {
  return SIDEBAR_ORDER_PARTITION_NAMES.map((name) => {
    const p = state[name]
    return p ? `${name}:${p.revision}:${p.updated_at}:${p.ids.join(",")}` : `${name}:-`
  }).join("|")
}

export function doesTargetLagBehind(
  targetRemote: SidebarOrderState | undefined,
  desiredFiltered: SidebarOrderState
): boolean {
  for (const name of SIDEBAR_ORDER_PARTITION_NAMES) {
    const desired = desiredFiltered[name]
    if (!desired) continue
    const remotePart = targetRemote?.[name]
    if (isOrderPartitionNewer(desired, remotePart)) {
      return true
    }
  }
  return false
}

export class SidebarOrderSyncCoordinator {
  private readonly deviceChains = new Map<string, Promise<unknown>>()
  private readonly lastSyncedSig = new Map<string, string>()
  private readonly unsupportedDevices = new Set<string>()
  private readonly lastKnownRemote = new Map<string, SidebarOrderState>()

  reset(): void {
    this.deviceChains.clear()
    this.lastSyncedSig.clear()
    this.unsupportedDevices.clear()
    this.lastKnownRemote.clear()
  }

  /** Serialize any per-device reorder/sidebar-order RPCs so rapid drags land in strict causal order. */
  enqueueDeviceTask<T>(deviceId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.deviceChains.get(deviceId) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(work)
    this.deviceChains.set(
      deviceId,
      next.finally(() => {
        if (this.deviceChains.get(deviceId) === next) {
          this.deviceChains.delete(deviceId)
        }
      })
    )
    return next
  }

  /** Push the filtered `state` to one owned online Connector (deduped by signature). */
  pushToDevice(
    device: DeviceRecord,
    state: SidebarOrderState,
    allDevices: readonly DeviceRecord[],
    tunnelManager: DeviceTunnelManager
  ): Promise<void> {
    if (this.unsupportedDevices.has(device.id)) return Promise.resolve()
    const { order, scopedDeviceIds } = filterOrderStateForTargetDevice(state, device, allDevices)
    const hasAnyPartition = SIDEBAR_ORDER_PARTITION_NAMES.some((k) => Boolean(order[k]))
    if (!hasAnyPartition) return Promise.resolve()

    const sig = partitionStateSignature(order)
    if (this.lastSyncedSig.get(device.id) === sig) return Promise.resolve()

    const knownRemote = this.lastKnownRemote.get(device.id)
    if (knownRemote && !doesTargetLagBehind(knownRemote, order)) {
      this.lastSyncedSig.set(device.id, sig)
      return Promise.resolve()
    }

    return this.enqueueDeviceTask(device.id, async () => {
      if (this.unsupportedDevices.has(device.id)) return
      if (this.lastSyncedSig.get(device.id) === sig) return
      try {
        const res = await tunnelManager.setSidebarOrder(device, order, scopedDeviceIds)
        if (!res.supported) {
          this.unsupportedDevices.add(device.id)
          return
        }
        this.lastSyncedSig.set(device.id, sig)
        this.lastKnownRemote.set(device.id, res.order)
      } catch {
        // Best-effort peer replication: will automatically heal on next watch/online tick.
      }
    })
  }

  /** Fan out an updated `SidebarOrderState` to every currently online owned Connector. */
  fanOut(
    state: SidebarOrderState,
    allDevices: readonly DeviceRecord[],
    tunnelManager: DeviceTunnelManager,
    opts: { isLocalDevice: (id: string) => boolean; hasTrust: (id: string) => boolean }
  ): Promise<void[]> {
    const targets = allDevices.filter((dev) => isOwnedSyncableDevice(dev, opts))
    return Promise.all(
      targets.map((dev) => this.pushToDevice(dev, state, allDevices, tunnelManager))
    )
  }

  /**
   * Reconcile an authoritative `info.sidebar_order` received from an owned Connector:
   * 1. Merges newer partitions into `localState` (preserving E2EE boundaries).
   * 2. Heals `sourceDevice` if it lags behind the merged state.
   * 3. Heals any other lagging online owned Connectors if `localState` advanced.
   */
  reconcileFromDevice(input: {
    sourceDevice: DeviceRecord
    remoteOrder: SidebarOrderState
    localState: SidebarOrderState
    allDevices: readonly DeviceRecord[]
    tunnelManager: DeviceTunnelManager
    isLocalDevice: (id: string) => boolean
    hasTrust: (id: string) => boolean
  }): { nextState: SidebarOrderState; changed: boolean } {
    const { sourceDevice, remoteOrder, localState, allDevices, tunnelManager, isLocalDevice, hasTrust } =
      input
    if (isSharedDevice(sourceDevice)) {
      return { nextState: localState, changed: false }
    }
    this.unsupportedDevices.delete(sourceDevice.id)
    this.lastKnownRemote.set(sourceDevice.id, remoteOrder)

    const merged = mergeRemoteSidebarOrder(localState, remoteOrder, sourceDevice, allDevices)
    const effective = merged.state

    // Check whether sourceDevice itself lags behind our merged state on its security domain.
    const filteredForSource = filterOrderStateForTargetDevice(effective, sourceDevice, allDevices)
    if (doesTargetLagBehind(remoteOrder, filteredForSource.order)) {
      void this.pushToDevice(sourceDevice, effective, allDevices, tunnelManager)
    } else {
      this.lastSyncedSig.set(sourceDevice.id, partitionStateSignature(filteredForSource.order))
    }

    // If remote advanced our local state, propagate to any other online owned Connectors that lag.
    if (merged.changed) {
      for (const dev of allDevices) {
        if (dev.id === sourceDevice.id) continue
        if (!isOwnedSyncableDevice(dev, { isLocalDevice, hasTrust })) continue
        void this.pushToDevice(dev, effective, allDevices, tunnelManager)
      }
    }

    return { nextState: effective, changed: merged.changed }
  }
}
