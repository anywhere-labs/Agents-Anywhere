/**
 * Pure anti-detour route table builder & Desktop snapshot helpers for `TopologyDomainService`.
 *
 * Route precedence:
 *   1. Local Desktop device always wins over a duplicate cloud device ID.
 *   2. Direct LAN peers skip any device already present as local or cloud.
 *   3. 1-hop Cloud-relayed LAN peers skip any device already local, cloud, or direct LAN.
 */

import type { LanRelayedPeerInfo } from "@/lib/mesh/device-tunnel"
import type {
  DesktopBridge,
  DesktopLocalConnection,
  DesktopStateSnapshot,
  LanPeerInfo,
} from "@/lib/platform/desktop"
import { isSharedDevice, type DevicePlatform, type DeviceRecord } from "@/lib/types/v3"
import { isPlaceholderDeviceName } from "@/lib/workbench/device-name"
import { sortWorkbenchDevices } from "@/lib/workbench/tree"

export type DeviceRouteKind = "local" | "cloud" | "lan_direct" | "lan_relayed"

export interface DeviceRouteEntry {
  readonly device: DeviceRecord
  readonly routeKind: DeviceRouteKind
  readonly relayHostId: string | null
}

export function desktopStateEqual(
  prev: DesktopStateSnapshot | null,
  next: DesktopStateSnapshot | null,
): boolean {
  if (prev === next) return true
  if (!prev || !next) return false
  return JSON.stringify(prev) === JSON.stringify(next)
}

export function mapPlatformToDevicePlatform(platform: string | undefined): DevicePlatform {
  if (platform === "win32" || platform === "windows") return "windows"
  if (platform === "linux") return "linux"
  return "macos"
}

export function synthesizeLocalDevice(input: {
  readonly desktopState: DesktopStateSnapshot | null
  readonly localConnection: DesktopLocalConnection | null
  readonly bridge: DesktopBridge | null
  readonly mountTimestamp: string
}): DeviceRecord | null {
  const deviceId = input.localConnection?.deviceId ?? null
  if (!deviceId) return null
  const rawName = input.desktopState?.status?.device_name ?? null
  const effectiveName = rawName && !isPlaceholderDeviceName(rawName) ? rawName.trim() : ""
  return {
    id: deviceId,
    name: effectiveName,
    color: input.desktopState?.status?.device_color ?? null,
    platform: mapPlatformToDevicePlatform(input.bridge?.platform),
    connector_version: input.desktopState?.status?.connector_version ?? input.bridge?.version ?? "3.0.0",
    mode_hint: input.desktopState?.status?.mode ?? "normal",
    presence: "online",
    created_at: input.mountTimestamp,
    last_seen_at: input.mountTimestamp,
    e2e_public_key_hint: input.desktopState?.status?.e2e_public_key ?? null,
    is_local: true,
  }
}

export function buildDeviceRouteTable(input: {
  readonly localDevice: DeviceRecord | null
  readonly previousRoutes?: Readonly<Record<string, DeviceRouteEntry>>
  readonly hasLocalStatus: boolean
  readonly cloudDevices: readonly DeviceRecord[]
  readonly lanPeers: readonly LanPeerInfo[]
  readonly cloudRelayedPeersByHost: Readonly<Record<string, readonly LanRelayedPeerInfo[]>>
  readonly deviceOrder?: readonly string[]
}): { readonly devices: DeviceRecord[]; readonly routeTable: Record<string, DeviceRouteEntry> } {
  const merged: DeviceRecord[] = []
  const routeKindById = new Map<string, { kind: DeviceRouteKind; relayHostId: string | null }>()
  const knownIds = new Set<string>()

  if (!input.localDevice) {
    for (const dev of input.cloudDevices) {
      merged.push(dev)
      routeKindById.set(dev.id, { kind: "cloud", relayHostId: null })
    }
  } else {
    const cloudMatch = input.cloudDevices.find((d) => d.id === input.localDevice!.id)
    const localMerged: DeviceRecord = cloudMatch
      ? {
          ...cloudMatch,
          name: input.localDevice.name || cloudMatch.name,
          color: input.hasLocalStatus ? input.localDevice.color : (cloudMatch.color ?? null),
          presence: "online",
          mode_hint: input.localDevice.mode_hint,
          is_local: true,
        }
      : input.localDevice
    merged.push(localMerged)
    routeKindById.set(localMerged.id, { kind: "local", relayHostId: null })
    for (const dev of input.cloudDevices) {
      if (dev.id !== input.localDevice.id) {
        merged.push(dev)
        routeKindById.set(dev.id, { kind: "cloud", relayHostId: null })
      }
    }
  }
  for (const dev of merged) knownIds.add(dev.id)

  for (const peer of input.lanPeers) {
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
    routeKindById.set(peer.peer_device_id, { kind: "lan_direct", relayHostId: null })
  }

  for (const [hostId, relayedList] of Object.entries(input.cloudRelayedPeersByHost)) {
    const host = merged.find((d) => d.id === hostId && !d.is_local && !isSharedDevice(d) && !d.is_lan)
    if (!host) continue
    const hostOnline = host.presence === "online"
    for (const peer of relayedList) {
      if (peer.allow_relay === false) continue
      if (knownIds.has(peer.peer_device_id)) continue
      if (peer.cloud_device_id && knownIds.has(peer.cloud_device_id)) continue
      knownIds.add(peer.peer_device_id)
      merged.push({
        id: peer.peer_device_id,
        name: peer.name,
        color: peer.device_color ?? null,
        platform: mapPlatformToDevicePlatform(peer.platform ?? undefined),
        connector_version: "3.0.0",
        mode_hint: "encrypted",
        presence: hostOnline && peer.status === "online" ? "online" : "offline",
        created_at: host.created_at,
        last_seen_at: host.last_seen_at,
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
      routeKindById.set(peer.peer_device_id, { kind: "lan_relayed", relayHostId: host.id })
    }
  }

  // Direct-only devices have no watch_devices snapshot. Retain the confirmed status
  // across topology refreshes until disconnect. Cloud records always take precedence.
  const sorted = sortWorkbenchDevices(merged, input.deviceOrder).map((device) => {
    if (!device.is_local && !device.is_lan) return device
    const previous = input.previousRoutes?.[device.id]?.device
    if (!previous?.orches_cli_installed || device.presence !== "online") return device
    if (device.is_local && input.cloudDevices.some((d) => d.id === device.id)) return device
    return { ...device, orches_cli_installed: true }
  })
  const routeTable: Record<string, DeviceRouteEntry> = {}
  for (const device of sorted) {
    const meta = routeKindById.get(device.id) ?? { kind: "cloud" as const, relayHostId: null }
    routeTable[device.id] = { device, routeKind: meta.kind, relayHostId: meta.relayHostId }
  }
  return { devices: sorted, routeTable }
}

/** Publish a successful install/uninstall to every projection before the next watch event. */
export function patchCliStatus(
  snapshot: {
    devices: DeviceRecord[]
    cloudDevices: DeviceRecord[]
    routeTable: Record<string, DeviceRouteEntry>
  },
  deviceId: string,
  installed: boolean,
) {
  const entry = snapshot.routeTable[deviceId]
  if (!entry || entry.device.orches_cli_installed === installed) return
  const device = { ...entry.device, orches_cli_installed: installed }
  return {
    cloudDevices: snapshot.cloudDevices.map((d) => d.id === deviceId ? { ...d, orches_cli_installed: installed } : d),
    devices: snapshot.devices.map((d) => d.id === deviceId ? device : d),
    routeTable: { ...snapshot.routeTable, [deviceId]: { ...entry, device } },
  }
}
