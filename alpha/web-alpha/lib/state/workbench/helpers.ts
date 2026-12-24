import { useEffect, useLayoutEffect } from "react"

import type { LanRelayedPeerInfo } from "@/lib/mesh/device-tunnel"
import type { DesktopStateSnapshot, LanPeerInfo } from "@/lib/platform/desktop"
import type { SidebarOrderPartition } from "@/lib/workbench/drag-reorder"
import { sortWorkbenchDevices } from "@/lib/workbench/tree"
import {
  isSharedDevice,
  type DevicePlatform,
  type DeviceRecord,
} from "@/lib/types/v3"

export const OFFLINE_ACCOUNT_ID = "local::offline"
export const PROJECT_CWD_REFRESH_COOLDOWN_MS = 60_000
export const VISIBILITY_PROJECTS_REFRESH_COOLDOWN_MS = 60_000

export type AuthSyncMessage =
  | { type: "session_expired"; accountId: string; email?: string }
  | { type: "signed_out"; accountId: string }
  | { type: "signed_out_all" }
  | { type: "session_updated"; accountId: string }

export const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect

export function desktopStateEqual(
  prev: DesktopStateSnapshot | null,
  next: DesktopStateSnapshot | null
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

export function withCrossTabLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined
  if (!locks?.request) return task()
  return locks.request(name, task) as Promise<T>
}

export function mergeWorkbenchDevices(params: {
  localDevice: DeviceRecord | null
  cloudDevices: readonly DeviceRecord[]
  hasLocalStatus: boolean
  lanPeers: readonly LanPeerInfo[]
  cloudRelayedPeersByHost: Record<string, LanRelayedPeerInfo[]>
  deviceOrder?: SidebarOrderPartition | readonly string[] | null
}): DeviceRecord[] {
  const {
    localDevice,
    cloudDevices,
    hasLocalStatus,
    lanPeers,
    cloudRelayedPeersByHost,
    deviceOrder,
  } = params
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

  return sortWorkbenchDevices(merged, deviceOrder ?? undefined)
}
