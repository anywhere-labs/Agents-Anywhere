/**
 * Pure device state transition classifier, name/color preference reconciliation, and
 * structural-sharing list/upsert reconcilers for `watch_devices` and `list_projects`.
 *
 * Invariants:
 * - `deviceRecordVisuallyEqual` intentionally ignores volatile heartbeat fields (`last_seen_at`,
 *   `summary`) so 20s heartbeats keep `DeviceRecord` object identity stable and avoid re-renders.
 * - `reconcileDeviceColorPreferences` clears local overrides when server explicitly sets `null`
 *   and ignores `undefined`; `resolveEmbedDeviceName` never prioritizes `.local` hostnames.
 *
 * Gotchas:
 * - Adding any UI-visible field to `DeviceRecord` requires updating `deviceRecordVisuallyEqual`
 *   or the UI will silently skip re-rendering updates to that field.
 */
import type { ClientDeviceTrustRecord, DeviceRecord, ProjectRecordView } from "@/lib/types/v3"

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

/**
 * Compare all UI/routing-significant fields of a `DeviceRecord`, intentionally ignoring
 * volatile presence heartbeat fields (`last_seen_at`, `summary`) so 20s heartbeats do not
 * replace object references or re-render every consumer of `devices`.
 */
export function deviceRecordVisuallyEqual(a: DeviceRecord, b: DeviceRecord): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    (a.color ?? null) === (b.color ?? null) &&
    a.platform === b.platform &&
    a.connector_version === b.connector_version &&
    (a.orches_cli_installed ?? null) === (b.orches_cli_installed ?? null) &&
    a.mode_hint === b.mode_hint &&
    a.presence === b.presence &&
    (a.e2e_public_key_hint ?? null) === (b.e2e_public_key_hint ?? null) &&
    Boolean(a.is_local) === Boolean(b.is_local) &&
    (a.ownership ?? null) === (b.ownership ?? null) &&
    (a.share_id ?? null) === (b.share_id ?? null) &&
    (a.share_role ?? null) === (b.share_role ?? null) &&
    (a.shared_at ?? null) === (b.shared_at ?? null) &&
    (a.owner_user_id ?? null) === (b.owner_user_id ?? null) &&
    (a.owner_display_name ?? null) === (b.owner_display_name ?? null) &&
    a.created_at === b.created_at
  )
}

/**
 * Reconcile a full `watch_devices` snapshot or `listDevices` response against the previous list,
 * preserving identical `DeviceRecord` object references and returning `prev` unchanged when
 * nothing UI-visible changed.
 */
export function reconcileCloudDeviceList(prev: DeviceRecord[], next: DeviceRecord[]): DeviceRecord[] {
  const prevById = new Map<string, DeviceRecord>()
  for (const d of prev) prevById.set(d.id, d)
  let anyChanged = prev.length !== next.length
  const merged = next.map((dev, i) => {
    const existing = prevById.get(dev.id)
    if (existing && deviceRecordVisuallyEqual(existing, dev)) {
      if (prev[i] !== existing) anyChanged = true
      return existing
    }
    anyChanged = true
    return dev
  })
  return anyChanged ? merged : prev
}

/**
 * Apply a single `watch_devices` `upsert`, returning `prev` unchanged when only volatile
 * heartbeat metadata (`last_seen_at`, `summary`) changed.
 */
export function mergeCloudDeviceUpsert(prev: DeviceRecord[], incoming: DeviceRecord): DeviceRecord[] {
  const idx = prev.findIndex((d) => d.id === incoming.id)
  if (idx < 0) return [...prev, incoming]
  if (deviceRecordVisuallyEqual(prev[idx]!, incoming)) return prev
  return prev.map((d, i) => (i === idx ? incoming : d))
}

export function projectRecordEqual(a: ProjectRecordView, b: ProjectRecordView): boolean {
  return (
    a.id === b.id &&
    a.cwd === b.cwd &&
    a.name === b.name &&
    a.pinned === b.pinned &&
    a.sort_key === b.sort_key &&
    a.archived === b.archived &&
    Boolean(a.manual) === Boolean(b.manual) &&
    a.created_at === b.created_at &&
    a.updated_at === b.updated_at
  )
}

export function projectRecordsEqual(
  prev: readonly ProjectRecordView[] | undefined,
  next: readonly ProjectRecordView[]
): boolean {
  if (!prev || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i++) {
    if (!projectRecordEqual(prev[i]!, next[i]!)) return false
  }
  return true
}

export interface CloudDevicesRefreshScope<
  TControl extends { listDevices(): Promise<DeviceRecord[]> } = {
    listDevices(): Promise<DeviceRecord[]>
  },
  TTunnels = unknown,
> {
  control: TControl | null
  tunnels: TTunnels | null
  accountId: string | null
  controlAccountId: string | null
  projectsAccountId: string
  accountEpoch: number
  authGeneration: number
}

export interface CapturedCloudDevicesRefreshScope<
  TControl extends { listDevices(): Promise<DeviceRecord[]> },
  TTunnels,
> {
  control: TControl
  tunnels: TTunnels
  accountId: string
  accountEpoch: number
  authGeneration: number
}

export type GuardedCloudDevicesRefreshResult =
  | { applied: true }
  | { applied: false; reason: "inactive" | "scope_mismatch" | "stale_scope" | "error" }

/**
 * Executes `control.listDevices()` while freezing the active `(control, tunnels, accountId,
 * accountEpoch, authGeneration)` scope before the `await` and re-verifying it in BOTH success
 * and error branches so a slow response from a previous account can never wipe the newly active
 * account's devices, projects, `deviceGeneration`, or mesh status.
 */
export async function runGuardedCloudDevicesRefresh<
  TControl extends { listDevices(): Promise<DeviceRecord[]> },
  TTunnels,
>(params: {
  getScope: () => CloudDevicesRefreshScope<TControl, TTunnels>
  isAuthCurrent: (accountId: string, capturedGen: number) => boolean
  onSuccess: (
    list: DeviceRecord[],
    captured: CapturedCloudDevicesRefreshScope<TControl, TTunnels>
  ) => Promise<void> | void
  onError: (
    err: unknown,
    captured: CapturedCloudDevicesRefreshScope<TControl, TTunnels>
  ) => void
}): Promise<GuardedCloudDevicesRefreshResult> {
  const start = params.getScope()
  if (!start.control || !start.tunnels || !start.accountId) {
    return { applied: false, reason: "inactive" }
  }
  if (
    start.controlAccountId !== start.accountId ||
    start.projectsAccountId !== start.accountId
  ) {
    return { applied: false, reason: "scope_mismatch" }
  }
  if (!params.isAuthCurrent(start.accountId, start.authGeneration)) {
    return { applied: false, reason: "stale_scope" }
  }

  const captured: CapturedCloudDevicesRefreshScope<TControl, TTunnels> = {
    control: start.control,
    tunnels: start.tunnels,
    accountId: start.accountId,
    accountEpoch: start.accountEpoch,
    authGeneration: start.authGeneration,
  }

  const isStillCurrent = (): boolean => {
    const now = params.getScope()
    return (
      now.control === captured.control &&
      now.tunnels === captured.tunnels &&
      now.accountId === captured.accountId &&
      now.controlAccountId === captured.accountId &&
      now.projectsAccountId === captured.accountId &&
      now.accountEpoch === captured.accountEpoch &&
      params.isAuthCurrent(captured.accountId, captured.authGeneration)
    )
  }

  try {
    const list = await captured.control.listDevices()
    if (!isStillCurrent()) {
      return { applied: false, reason: "stale_scope" }
    }
    await params.onSuccess(list, captured)
    return { applied: true }
  } catch (err) {
    if (!isStillCurrent()) {
      return { applied: false, reason: "stale_scope" }
    }
    params.onError(err, captured)
    return { applied: false, reason: "error" }
  }
}
