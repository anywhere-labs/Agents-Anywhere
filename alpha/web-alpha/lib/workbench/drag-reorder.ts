import type { DeviceRecord } from "@/lib/types/v3"

export type DropEdge = "before" | "after"

export interface DropTarget {
  key: string
  edge: DropEdge
}

export const SIDEBAR_ORDER_MAX_IDS = 1000

export interface SidebarOrderPartition {
  ids: string[]
  watermark: string
  revision: number
  updated_at: string
}

export interface SidebarOrderState {
  devices?: SidebarOrderPartition
  pinned_projects?: SidebarOrderPartition
  projects?: SidebarOrderPartition
  pinned_sessions?: SidebarOrderPartition
}

export type SidebarOrderPartitionName = keyof SidebarOrderState

export const SIDEBAR_ORDER_PARTITION_NAMES: readonly SidebarOrderPartitionName[] = [
  "devices",
  "pinned_projects",
  "projects",
  "pinned_sessions",
] as const

export type OrderDeviceRef = Pick<DeviceRecord, "id" | "mode_hint"> & {
  is_local?: boolean
  is_lan?: boolean
  lan_cloud_device_id?: string | null
  ownership?: DeviceRecord["ownership"]
}

/**
 * Determine whether the pointer sits in the upper ("before") or lower ("after")
 * half of a reorderable item's bounding box.
 */
export function computeDropEdge(
  clientY: number,
  rect: { top: number; height: number }
): DropEdge {
  if (rect.height <= 0) return "before"
  return clientY < rect.top + rect.height / 2 ? "before" : "after"
}

/**
 * Convert a (fromIndex, hoverIndex, edge) drag gesture within a contiguous
 * reorderable partition into the final destination index expected by
 * `moveWithOrderState` / `moveProject` / `moveSession` (remove `fromIndex`, then insert at `targetIndex`).
 *
 * Returns `null` when dropping at that edge would be a no-op (dropping on self,
 * dropping "before" the next item, or dropping "after" the previous item).
 */
export function resolveDropTargetIndex(
  fromIndex: number,
  hoverIndex: number,
  edge: DropEdge
): number | null {
  if (fromIndex < 0 || hoverIndex < 0) return null
  if (fromIndex === hoverIndex) return null
  const rawSlot = edge === "before" ? hoverIndex : hoverIndex + 1
  const targetIndex = rawSlot > fromIndex ? rawSlot - 1 : rawSlot
  if (targetIndex === fromIndex) return null
  return targetIndex
}

/**
 * True when a `dragleave` event actually exited `currentTarget` rather than
 * moving onto a descendant element (prevents insertion-line flicker).
 */
export function isLeavingDragContainer(
  currentTarget: EventTarget & { contains?: (node: Node | null) => boolean },
  relatedTarget: EventTarget | null
): boolean {
  if (!relatedTarget || typeof currentTarget.contains !== "function") return true
  if (typeof Node !== "undefined" && !(relatedTarget instanceof Node)) return true
  return !currentTarget.contains(relatedTarget as Node)
}

/** Deduplicate and cap an ordered key array cleanly. */
export function dedupeOrderIds(ids: readonly string[], max = SIDEBAR_ORDER_MAX_IDS): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

/** Canonical stable device ID for sidebar order keys (aligns LAN peer ID with its cloud device ID). */
export function canonicalOrderDeviceId(
  dev: Pick<OrderDeviceRef, "id" | "lan_cloud_device_id">
): string {
  const cloudId = dev.lan_cloud_device_id?.trim()
  return cloudId || dev.id
}

export function buildDeviceCanonicalMap(
  devices: readonly Pick<OrderDeviceRef, "id" | "lan_cloud_device_id">[]
): Map<string, string> {
  const map = new Map<string, string>()
  for (const dev of devices) {
    const canon = canonicalOrderDeviceId(dev)
    map.set(dev.id, canon)
    if (dev.lan_cloud_device_id?.trim()) {
      map.set(dev.lan_cloud_device_id.trim(), canon)
    }
  }
  return map
}

export function resolveCanonicalDeviceId(
  deviceId: string,
  canonicalMap?: ReadonlyMap<string, string>
): string {
  return canonicalMap?.get(deviceId) ?? deviceId
}

export function canonicalProjectOrderKey(
  deviceId: string,
  cwd: string,
  canonicalMap?: ReadonlyMap<string, string>
): string {
  return `${resolveCanonicalDeviceId(deviceId, canonicalMap)}:${cwd}`
}

export function canonicalSessionOrderKey(
  deviceId: string,
  sessionId: string,
  canonicalMap?: ReadonlyMap<string, string>
): string {
  return `${resolveCanonicalDeviceId(deviceId, canonicalMap)}:${sessionId}`
}

export function extractOrderKeyDeviceId(key: string): string | null {
  const idx = key.indexOf(":")
  if (idx <= 0) return null
  return key.slice(0, idx)
}

/** True when a device uses E2EE or LAN encryption whose project/session keys must never leak to Normal peers. */
export function isEncryptedOrderDevice(
  dev: Pick<OrderDeviceRef, "mode_hint" | "is_lan">
): boolean {
  return dev.mode_hint === "encrypted" || Boolean(dev.is_lan)
}

export function computeNextOrderWatermark(
  timestamps: readonly (string | undefined | null)[],
  nowIso: string = new Date().toISOString()
): string {
  let maxTs = nowIso
  for (const raw of timestamps) {
    const ts = raw?.trim()
    if (ts && ts > maxTs) maxTs = ts
  }
  return maxTs
}

export function isOrderPartitionNewer(
  incoming: SidebarOrderPartition,
  current: SidebarOrderPartition | undefined
): boolean {
  if (!current) {
    return (
      incoming.revision > 0 ||
      incoming.ids.length > 0 ||
      incoming.watermark.length > 0 ||
      incoming.updated_at.length > 0
    )
  }
  if (incoming.revision !== current.revision) {
    return incoming.revision > current.revision
  }
  if (incoming.updated_at !== current.updated_at) {
    return incoming.updated_at > current.updated_at
  }
  return false
}

export function orderPartitionsEqual(
  a: SidebarOrderPartition | undefined,
  b: SidebarOrderPartition | undefined
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  if (
    a.revision !== b.revision ||
    a.watermark !== b.watermark ||
    a.updated_at !== b.updated_at ||
    a.ids.length !== b.ids.length
  ) {
    return false
  }
  for (let i = 0; i < a.ids.length; i += 1) {
    if (a.ids[i] !== b.ids[i]) return false
  }
  return true
}

/**
 * Unified 3-bucket render comparator:
 *   0. Brand-new unseen items (`!inIds && watermark && time > watermark`) — newest first at top;
 *   1. Ranked items (`inIds`) — exact `partition.ids` index order;
 *   2. Older unseen/historical items (`!inIds && (!watermark || time <= watermark)`) — fallback order at bottom.
 *
 * When `partition` is empty/absent, delegates directly to `fallbackCompare`.
 */
export function sortWithOrderState<T>(
  items: readonly T[],
  getId: (item: T) => string,
  getTime: (item: T) => string,
  partition: SidebarOrderPartition | undefined,
  fallbackCompare: (a: T, b: T) => number
): T[] {
  if (!partition || partition.ids.length === 0) {
    return items.toSorted(fallbackCompare)
  }
  const rank = new Map<string, number>()
  for (const id of partition.ids) {
    if (id && !rank.has(id)) rank.set(id, rank.size)
  }
  if (rank.size === 0) {
    return items.toSorted(fallbackCompare)
  }
  const watermark = partition.watermark
  const bucketOf = (item: T): 0 | 1 | 2 => {
    if (rank.has(getId(item))) return 1
    if (watermark) {
      const ts = getTime(item)
      if (ts && ts > watermark) return 0
    }
    return 2
  }
  return items.toSorted((a, b) => {
    const ba = bucketOf(a)
    const bb = bucketOf(b)
    if (ba !== bb) return ba - bb
    if (ba === 1) {
      return rank.get(getId(a))! - rank.get(getId(b))!
    }
    return fallbackCompare(a, b)
  })
}

/**
 * Slot-preserving merge of `orderedVisibleIds` into `existingIds`:
 * - Every offline/hidden/out-of-scope item in `existingIds` stays locked at its exact relative slot.
 * - Filtering the output to `orderedVisibleIds` is strictly equal to `orderedVisibleIds`.
 * - Filtering the output to hidden items preserves their exact original sequence.
 */
export function applySlotPreservingOrder(
  existingIds: readonly string[],
  orderedVisibleIds: readonly string[],
  max = SIDEBAR_ORDER_MAX_IDS
): string[] {
  const ordered = dedupeOrderIds(orderedVisibleIds, max)
  const existing = dedupeOrderIds(existingIds, max)
  if (ordered.length === 0) return existing
  if (existing.length === 0) return ordered

  const visibleSet = new Set(ordered)
  const existingSet = new Set(existing)

  const firstExistingIdx = ordered.findIndex((id) => existingSet.has(id))
  if (firstExistingIdx === -1) {
    return dedupeOrderIds([...ordered, ...existing], max)
  }

  let lastExistingIdx = ordered.length - 1
  while (lastExistingIdx > firstExistingIdx && !existingSet.has(ordered[lastExistingIdx]!)) {
    lastExistingIdx -= 1
  }

  const leadingNew = ordered.slice(0, firstExistingIdx)
  const trailingNew = ordered.slice(lastExistingIdx + 1)

  const buckets: string[][] = []
  for (let i = firstExistingIdx; i <= lastExistingIdx; i += 1) {
    const id = ordered[i]!
    if (existingSet.has(id)) {
      buckets.push([id])
    } else if (buckets.length > 0) {
      buckets[buckets.length - 1]!.push(id)
    }
  }

  const out: string[] = [...leadingNew]
  let bucketIdx = 0
  for (const id of existing) {
    if (visibleSet.has(id)) {
      const bucket = buckets[bucketIdx++]
      if (bucket) out.push(...bucket)
    } else {
      out.push(id)
    }
  }
  while (bucketIdx < buckets.length) {
    out.push(...buckets[bucketIdx++]!)
  }
  out.push(...trailingNew)
  return dedupeOrderIds(out, max)
}

/**
 * Core single-move operator (satisfies Single-Move Locality, Offline Drop/Reconnect Stability,
 * and View Projection Consistency):
 *
 * 1. Computes `nextVisible` by moving `fromIndex` -> `toIndex`.
 * 2. Materializes top unranked (`newUnranked`) and bottom unranked (`oldUnranked`) items from
 *    `visibleIds` into `full = [...topUnranked, ...savedIds, ...bottomUnranked]` so that
 *    `full.filter(in visibleSet) === visibleIds`.
 * 3. Refills visible slots with `nextVisible` while locking all offline/hidden slots in place.
 */
export function moveWithOrderState(
  partition: SidebarOrderPartition | undefined,
  visibleIds: readonly string[],
  fromIndex: number,
  toIndex: number,
  nextWatermark: string,
  nowIso: string = new Date().toISOString()
): SidebarOrderPartition | null {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visibleIds.length ||
    toIndex >= visibleIds.length
  ) {
    return null
  }
  const visible = dedupeOrderIds(visibleIds)
  if (fromIndex >= visible.length || toIndex >= visible.length) return null

  const nextVisible = [...visible]
  const [moved] = nextVisible.splice(fromIndex, 1)
  if (!moved) return null
  nextVisible.splice(toIndex, 0, moved)

  const savedIds = dedupeOrderIds(partition?.ids ?? [])
  const savedSet = new Set(savedIds)
  const firstSavedPos = visible.findIndex((id) => savedSet.has(id))
  const topUnranked = firstSavedPos === -1 ? visible : visible.slice(0, firstSavedPos)
  const bottomUnranked =
    firstSavedPos === -1 ? [] : visible.slice(firstSavedPos).filter((id) => !savedSet.has(id))
  const full = dedupeOrderIds([...topUnranked, ...savedIds, ...bottomUnranked])

  const visibleSet = new Set(visible)
  let cursor = 0
  const nextIds = dedupeOrderIds(
    full.map((id) => (visibleSet.has(id) ? nextVisible[cursor++]! : id))
  )

  return {
    ids: nextIds,
    watermark: nextWatermark >= (partition?.watermark ?? "") ? nextWatermark : (partition?.watermark ?? nextWatermark),
    revision: (partition?.revision ?? 0) + 1,
    updated_at: nowIso,
  }
}

/**
 * Explicitly places `targetId` at index 0 (used for newly created projects, pinned items,
 * and `autoReorderProjectOnSend`) while preserving the exact relative order of every other item
 * and every offline/hidden slot.
 */
export function bumpToTopWithOrderState(
  partition: SidebarOrderPartition | undefined,
  visibleIds: readonly string[],
  targetId: string,
  nextWatermark: string,
  nowIso: string = new Date().toISOString()
): SidebarOrderPartition | null {
  const cleanedTarget = targetId.trim()
  if (!cleanedTarget) return null
  const visible = dedupeOrderIds(visibleIds)
  const existingIdx = visible.indexOf(cleanedTarget)
  if (existingIdx > 0) {
    return moveWithOrderState(partition, visible, existingIdx, 0, nextWatermark, nowIso)
  }
  const savedIds = dedupeOrderIds(partition?.ids ?? [])
  if (existingIdx === 0 && savedIds[0] === cleanedTarget) {
    return null
  }
  const savedSet = new Set(savedIds)
  const firstSavedPos = visible.findIndex((id) => savedSet.has(id))
  const topUnranked = firstSavedPos === -1 ? visible : visible.slice(0, firstSavedPos)
  const bottomUnranked =
    firstSavedPos === -1 ? [] : visible.slice(firstSavedPos).filter((id) => !savedSet.has(id))
  const merged = dedupeOrderIds([
    cleanedTarget,
    ...topUnranked.filter((id) => id !== cleanedTarget),
    ...savedIds.filter((id) => id !== cleanedTarget),
    ...bottomUnranked.filter((id) => id !== cleanedTarget),
  ])
  return {
    ids: merged,
    watermark: nextWatermark >= (partition?.watermark ?? "") ? nextWatermark : (partition?.watermark ?? nextWatermark),
    revision: (partition?.revision ?? 0) + 1,
    updated_at: nowIso,
  }
}

/**
 * Remove keys belonging to one device from a partition (e.g. when switching a device back to `recent` mode)
 * while keeping every other device's order intact.
 */
export function removeDeviceFromOrderPartition(
  partition: SidebarOrderPartition | undefined,
  canonicalDeviceId: string,
  nowIso: string = new Date().toISOString()
): SidebarOrderPartition | null {
  if (!partition || partition.ids.length === 0) return null
  const nextIds = partition.ids.filter((k) => extractOrderKeyDeviceId(k) !== canonicalDeviceId)
  if (nextIds.length === partition.ids.length) return null
  return {
    ids: nextIds,
    watermark: partition.watermark,
    revision: partition.revision + 1,
    updated_at: nowIso,
  }
}

/**
 * Backwards-compatible wrapper around the slot-preserving merge for callers that only hold
 * `(savedOrder, visibleKeys, fromIndex, toIndex)`.
 */
export function reorderVisibleKeys(
  savedOrder: readonly string[] | undefined,
  visibleKeys: readonly string[],
  fromIndex: number,
  toIndex: number
): string[] | null {
  const next = moveWithOrderState(
    savedOrder && savedOrder.length > 0
      ? { ids: [...savedOrder], watermark: "", revision: 0, updated_at: "" }
      : undefined,
    visibleKeys,
    fromIndex,
    toIndex,
    ""
  )
  return next ? next.ids : null
}

/**
 * Security-domain filter for replicating `SidebarOrderState` to `targetDevice`:
 * - `devices`: always safe (public device UUIDs).
 * - `pinned_projects` / `projects` / `pinned_sessions`:
 *   - To a Normal-mode target: ONLY Normal owned devices' keys (ZERO E2EE/LAN keys ever leave!).
 *   - To an Encrypted/LAN target: Normal owned devices' keys + ONLY `targetDevice`'s own keys
 *     (never leaks Encrypted Device A's keys to Encrypted Device B!).
 */
export function filterOrderStateForTargetDevice(
  state: SidebarOrderState,
  targetDevice: OrderDeviceRef,
  allDevices: readonly OrderDeviceRef[]
): { order: SidebarOrderState; scopedDeviceIds?: string[] } {
  if (targetDevice.ownership === "shared") {
    return { order: {} }
  }
  const normalDeviceIds = new Set<string>()
  const encryptedDeviceIds = new Set<string>()
  for (const dev of allDevices) {
    const canon = canonicalOrderDeviceId(dev)
    if (isEncryptedOrderDevice(dev)) encryptedDeviceIds.add(canon)
    else normalDeviceIds.add(canon)
  }

  const targetCanon = canonicalOrderDeviceId(targetDevice)
  const targetIsEncrypted = isEncryptedOrderDevice(targetDevice)
  const allowedDeviceIds = new Set<string>(normalDeviceIds)
  if (targetIsEncrypted) {
    allowedDeviceIds.add(targetCanon)
  }

  const filterPartition = (
    part: SidebarOrderPartition | undefined
  ): SidebarOrderPartition | undefined => {
    if (!part) return undefined
    const filteredIds = part.ids.filter((key) => {
      const devId = extractOrderKeyDeviceId(key)
      if (!devId) return false
      if (targetIsEncrypted) {
        // Drop any known foreign encrypted device keys; keep target's own keys, normal keys,
        // and unknown offline normal keys (never keep another encrypted device).
        return devId === targetCanon || !encryptedDeviceIds.has(devId)
      }
      // Strict zero-leakage for Normal targets: drop every known encrypted device key.
      return !encryptedDeviceIds.has(devId)
    })
    return {
      ids: filteredIds,
      watermark: part.watermark,
      revision: part.revision,
      updated_at: part.updated_at,
    }
  }

  const order: SidebarOrderState = {
    ...(state.devices ? { devices: state.devices } : {}),
    ...(state.pinned_projects ? { pinned_projects: filterPartition(state.pinned_projects) } : {}),
    ...(state.projects ? { projects: filterPartition(state.projects) } : {}),
    ...(state.pinned_sessions ? { pinned_sessions: filterPartition(state.pinned_sessions) } : {}),
  }

  const stateHasTargetKeys = (["pinned_projects", "projects", "pinned_sessions"] as const).some(
    (name) => state[name]?.ids.some((k) => extractOrderKeyDeviceId(k) === targetCanon)
  )

  // Scope updates for encrypted targets so a sender that doesn't hold `targetCanon`'s keys
  // (e.g. a remote Normal host or newly paired client before E2EE sync) locks all of `targetCanon`'s
  // own slots instead of erasing them. Normal targets receive a full sanitized Normal-only partition
  // (so keys of any device that later switched Normal -> E2EE are immediately purged).
  const scopedDeviceIds = targetIsEncrypted
    ? stateHasTargetKeys
      ? [...allowedDeviceIds]
      : [...normalDeviceIds]
    : undefined

  return {
    order,
    ...(scopedDeviceIds && scopedDeviceIds.length > 0 ? { scopedDeviceIds } : {}),
  }
}

/**
 * Merges a remote owned Connector's `sidebar_order` into the client's local `SidebarOrderState`
 * using per-partition monotonic `(revision, updated_at)` and E2EE-safe scoped slot-preserving merge:
 * a Normal Connector's update NEVER wipes local E2EE device project/session slots, and an E2EE
 * Connector coming online after Normal sync seamlessly folds its own E2EE slots into local state.
 */
export function mergeRemoteSidebarOrder(
  local: SidebarOrderState,
  remote: SidebarOrderState,
  sourceDevice: OrderDeviceRef,
  allDevices: readonly OrderDeviceRef[]
): { state: SidebarOrderState; changed: boolean } {
  if (sourceDevice.ownership === "shared") {
    return { state: local, changed: false }
  }
  const sourceCanon = canonicalOrderDeviceId(sourceDevice)
  const sourceIsEncrypted = isEncryptedOrderDevice(sourceDevice)
  const encryptedDeviceIds = new Set<string>()
  for (const dev of allDevices) {
    if (isEncryptedOrderDevice(dev)) encryptedDeviceIds.add(canonicalOrderDeviceId(dev))
  }

  const next: SidebarOrderState = { ...local }
  let changed = false

  for (const name of SIDEBAR_ORDER_PARTITION_NAMES) {
    const incoming = remote[name]
    if (!incoming) continue
    const current = local[name]

    // Filter incoming keys to the security domain `sourceDevice` is authoritative for.
    const isOutOfSourceScope = (key: string): boolean => {
      const devId = extractOrderKeyDeviceId(key)
      if (!devId) return false
      if (sourceIsEncrypted) {
        return encryptedDeviceIds.has(devId) && devId !== sourceCanon
      }
      return encryptedDeviceIds.has(devId)
    }

    if (!isOrderPartitionNewer(incoming, current)) {
      // Special convergence case: `local` has equal/higher revision (e.g. synced from Normal peer),
      // `sourceDevice` is E2EE with its own `sourceCanon:*` slots, and `local` has zero `sourceCanon:*` keys.
      // Fold `sourceCanon`'s slots from `incoming` into `current` while keeping `local`'s newer order & rev.
      if (sourceIsEncrypted && name !== "devices" && current) {
        const localHasSource = current.ids.some((k) => extractOrderKeyDeviceId(k) === sourceCanon)
        const remoteHasSource = incoming.ids.some((k) => extractOrderKeyDeviceId(k) === sourceCanon)
        if (!localHasSource && remoteHasSource) {
          const sanitizedRemote = dedupeOrderIds(
            incoming.ids.filter((key) => !isOutOfSourceScope(key))
          )
          const foldedIds = applySlotPreservingOrder(sanitizedRemote, current.ids)
          const mergedWatermark =
            current.watermark && current.watermark > incoming.watermark
              ? current.watermark
              : incoming.watermark
          const folded: SidebarOrderPartition = {
            ids: foldedIds,
            watermark: mergedWatermark,
            revision: current.revision,
            updated_at: current.updated_at,
          }
          if (!orderPartitionsEqual(current, folded)) {
            next[name] = folded
            changed = true
          }
        }
      }
      continue
    }

    if (!current || name === "devices") {
      const normalized: SidebarOrderPartition = {
        ids: dedupeOrderIds(
          name === "devices"
            ? incoming.ids
            : incoming.ids.filter((key) => !isOutOfSourceScope(key))
        ),
        watermark: incoming.watermark,
        revision: incoming.revision,
        updated_at: incoming.updated_at,
      }
      if (!orderPartitionsEqual(current, normalized)) {
        next[name] = normalized
        changed = true
      }
      continue
    }

    const sanitizedIncomingIds = dedupeOrderIds(
      incoming.ids.filter((key) => !isOutOfSourceScope(key))
    )
    const localHasProtectedEntries = current.ids.some(isOutOfSourceScope)
    const mergedIds = localHasProtectedEntries
      ? applySlotPreservingOrder(current.ids, sanitizedIncomingIds)
      : sanitizedIncomingIds
    const mergedWatermark =
      current.watermark && current.watermark > incoming.watermark
        ? current.watermark
        : incoming.watermark
    const merged: SidebarOrderPartition = {
      ids: mergedIds,
      watermark: mergedWatermark,
      revision: incoming.revision,
      updated_at: incoming.updated_at,
    }
    if (!orderPartitionsEqual(current, merged)) {
      next[name] = merged
      changed = true
    }
  }

  return { state: changed ? next : local, changed }
}

/** Migrate legacy flat localStorage/IDB order arrays into a unified `SidebarOrderState` once. */
export function migrateLegacySidebarOrder(input: {
  sidebarOrder?: SidebarOrderState
  deviceOrder?: readonly string[]
  projectOrder?: readonly string[]
  pinnedProjectOrder?: readonly string[]
}): SidebarOrderState {
  const base: SidebarOrderState = { ...(input.sidebarOrder ?? {}) }
  if (!base.devices && input.deviceOrder && input.deviceOrder.length > 0) {
    base.devices = {
      ids: dedupeOrderIds(input.deviceOrder),
      watermark: "",
      revision: 1,
      updated_at: "",
    }
  }
  if (!base.projects && input.projectOrder && input.projectOrder.length > 0) {
    base.projects = {
      ids: dedupeOrderIds(input.projectOrder),
      watermark: "",
      revision: 1,
      updated_at: "",
    }
  }
  if (!base.pinned_projects && input.pinnedProjectOrder && input.pinnedProjectOrder.length > 0) {
    base.pinned_projects = {
      ids: dedupeOrderIds(input.pinnedProjectOrder),
      watermark: "",
      revision: 1,
      updated_at: "",
    }
  }
  return base
}
