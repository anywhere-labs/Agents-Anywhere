import type { ClientDeviceTrustRecord, DeviceRecord } from "@/lib/types/v3"

export interface DeviceUpsertTransition {
  wentOffline: boolean
  cameOnline: boolean
  switchedToEncryptedUnpaired: boolean
  switchedToNormal: boolean
  shouldAutoReconnectEncrypted: boolean
  shouldRefreshNormalOnline: boolean
  appearanceChanged: boolean
}

export function classifyDeviceUpsertTransition(
  prev: Pick<DeviceRecord, "presence" | "mode_hint" | "name" | "color"> | undefined,
  next: Pick<DeviceRecord, "presence" | "mode_hint" | "name" | "color">,
  opts: {
    isLocal: boolean
    hasTrust: boolean
    isActivatedEncrypted: boolean
  }
): DeviceUpsertTransition {
  const wentOffline = !opts.isLocal && prev?.presence === "online" && next.presence === "offline"
  const cameOnline = !opts.isLocal && prev?.presence !== "online" && next.presence === "online"
  const switchedToEncryptedUnpaired =
    !opts.isLocal && prev?.mode_hint !== "encrypted" && next.mode_hint === "encrypted" && !opts.hasTrust
  const switchedToNormal =
    !opts.isLocal && prev?.mode_hint === "encrypted" && next.mode_hint === "normal"
  const shouldAutoReconnectEncrypted =
    cameOnline && next.mode_hint === "encrypted" && opts.hasTrust && opts.isActivatedEncrypted
  const shouldRefreshNormalOnline =
    cameOnline && next.mode_hint === "normal" && !opts.hasTrust
  const appearanceChanged =
    prev !== undefined &&
    (prev.name !== next.name || (prev.color ?? null) !== (next.color ?? null))

  return {
    wentOffline,
    cameOnline,
    switchedToEncryptedUnpaired,
    switchedToNormal,
    shouldAutoReconnectEncrypted,
    shouldRefreshNormalOnline,
    appearanceChanged,
  }
}

/** Prefer the live device record's name over the frozen pairing-time `device_name_hint`. */
export function resolveTrustedDeviceLabel(
  trust: Pick<ClientDeviceTrustRecord, "device_id" | "device_name_hint">,
  devices: readonly Pick<DeviceRecord, "id" | "name">[]
): string {
  const liveName = devices.find((d) => d.id === trust.device_id)?.name?.trim()
  if (liveName) return liveName
  const hint = trust.device_name_hint?.trim()
  if (hint) return hint
  return trust.device_id
}

export function stripLocalHostnameSuffix(hostname: string | null | undefined): string {
  const trimmed = hostname?.trim() ?? ""
  if (!trimmed) return ""
  return trimmed.replace(/\.local\.?$/iu, "")
}

/**
 * Fallback chain for embedded mobile device headers/settings:
 * explicit `Device/info` settings name -> control-plane `device.name` -> resolved `status.device_name` -> cleaned hostname -> device ID.
 */
export function resolveEmbedDeviceName(input: {
  settingsName?: string | null
  deviceName?: string | null
  statusName?: string | null
  hostname?: string | null
  deviceId: string
}): string {
  const settingsName = input.settingsName?.trim()
  if (settingsName) return settingsName
  const deviceName = input.deviceName?.trim()
  if (deviceName) return deviceName
  const statusName = input.statusName?.trim()
  if (statusName) return statusName
  const cleanedHost = stripLocalHostnameSuffix(input.hostname)
  if (cleanedHost) return cleanedHost
  return input.deviceId
}

/**
 * Reconcile persisted per-device color overrides against authoritative server `DeviceRecord.color`.
 * Returns a new map only if an entry changed (including clearing a stale local color when server cleared it to `null`).
 */
export function reconcileDeviceColorPreferences(
  current: Record<string, string> | undefined,
  devices: readonly Pick<DeviceRecord, "id" | "color">[]
): Record<string, string> | null {
  let next: Record<string, string> | null = null
  for (const dev of devices) {
    if (dev.color === undefined) continue
    const normalized = dev.color ? dev.color.trim().toLowerCase() : null
    const existing = (next ?? current)?.[dev.id] ?? null
    if (existing === normalized) continue
    if (!next) next = { ...(current ?? {}) }
    if (normalized) next[dev.id] = normalized
    else delete next[dev.id]
  }
  return next
}
