import { z } from "meshcall";

export const SIDEBAR_ORDER_MAX_IDS = 1000;

export const SidebarOrderPartitionSchema = z
  .object({
    ids: z.array(z.string().min(1)).max(SIDEBAR_ORDER_MAX_IDS),
    watermark: z.string(),
    revision: z.number().int().nonnegative(),
    updated_at: z.string(),
  })
  .meta({ id: "SidebarOrderPartition" });

export type SidebarOrderPartition = z.infer<typeof SidebarOrderPartitionSchema>;

export const SidebarOrderStateSchema = z
  .object({
    devices: SidebarOrderPartitionSchema.optional(),
    pinned_projects: SidebarOrderPartitionSchema.optional(),
    projects: SidebarOrderPartitionSchema.optional(),
    pinned_sessions: SidebarOrderPartitionSchema.optional(),
  })
  .meta({ id: "SidebarOrderState" });

export type SidebarOrderState = z.infer<typeof SidebarOrderStateSchema>;

export type SidebarOrderPartitionName = keyof SidebarOrderState;

export const SIDEBAR_ORDER_PARTITION_NAMES: readonly SidebarOrderPartitionName[] = [
  "devices",
  "pinned_projects",
  "projects",
  "pinned_sessions",
] as const;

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

export function normalizeOrderPartition(raw: unknown): SidebarOrderPartition | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const rawIds = Array.isArray(obj.ids)
    ? obj.ids.filter((v): v is string => typeof v === "string")
    : [];
  const ids = dedupeOrderIds(rawIds);
  const watermark = typeof obj.watermark === "string" ? obj.watermark : "";
  const revision =
    typeof obj.revision === "number" && Number.isInteger(obj.revision) && obj.revision >= 0
      ? obj.revision
      : 0;
  const updated_at = typeof obj.updated_at === "string" ? obj.updated_at : "";
  if (ids.length === 0 && watermark === "" && revision === 0 && updated_at === "") {
    return undefined;
  }
  return { ids, watermark, revision, updated_at };
}

export function normalizeSidebarOrderState(raw: unknown): SidebarOrderState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: SidebarOrderState = {};
  for (const name of SIDEBAR_ORDER_PARTITION_NAMES) {
    const normalized = normalizeOrderPartition(obj[name]);
    if (normalized) out[name] = normalized;
  }
  return out;
}

export function isOrderPartitionNewer(
  incoming: SidebarOrderPartition,
  current: SidebarOrderPartition | undefined,
): boolean {
  if (!current) {
    return (
      incoming.revision > 0 ||
      incoming.ids.length > 0 ||
      incoming.watermark.length > 0 ||
      incoming.updated_at.length > 0
    );
  }
  if (incoming.revision !== current.revision) {
    return incoming.revision > current.revision;
  }
  if (incoming.updated_at !== current.updated_at) {
    return incoming.updated_at > current.updated_at;
  }
  return false;
}

export function orderPartitionsEqual(
  a: SidebarOrderPartition | undefined,
  b: SidebarOrderPartition | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (
    a.revision !== b.revision ||
    a.watermark !== b.watermark ||
    a.updated_at !== b.updated_at ||
    a.ids.length !== b.ids.length
  ) {
    return false;
  }
  for (let i = 0; i < a.ids.length; i += 1) {
    if (a.ids[i] !== b.ids[i]) return false;
  }
  return true;
}

/**
 * Slot-preserving merge of `orderedVisibleIds` into `existingIds`:
 * - Every item in `existingIds` NOT present in `orderedVisibleIds` (e.g. offline/hidden/archived/out-of-scope)
 *   remains locked at its exact slot relative to the visible slots.
 * - Filtering the result to `orderedVisibleIds` is mathematically guaranteed to equal `orderedVisibleIds`.
 * - Filtering the result to hidden items is mathematically guaranteed to preserve their exact original sequence.
 * - Any brand-new items in `orderedVisibleIds` not yet in `existingIds` are placed cleanly at the front
 *   (if before the first existing visible item), end (if after the last), or immediately following their
 *   preceding visible anchor.
 */
export function applySlotPreservingOrder(
  existingIds: readonly string[],
  orderedVisibleIds: readonly string[],
  max = SIDEBAR_ORDER_MAX_IDS,
): string[] {
  const ordered = dedupeOrderIds(orderedVisibleIds, max);
  const existing = dedupeOrderIds(existingIds, max);
  if (ordered.length === 0) return existing;
  if (existing.length === 0) return ordered;

  const visibleSet = new Set(ordered);
  const existingSet = new Set(existing);

  const firstExistingIdx = ordered.findIndex((id) => existingSet.has(id));
  if (firstExistingIdx === -1) {
    // Disjoint sets: place newly ordered visible items ahead of existing hidden items.
    return dedupeOrderIds([...ordered, ...existing], max);
  }

  let lastExistingIdx = ordered.length - 1;
  while (lastExistingIdx > firstExistingIdx && !existingSet.has(ordered[lastExistingIdx]!)) {
    lastExistingIdx -= 1;
  }

  const leadingNew = ordered.slice(0, firstExistingIdx);
  const trailingNew = ordered.slice(lastExistingIdx + 1);

  // Group middle slice into `K` non-empty buckets where `K` is the exact number of items in `existing`
  // that also appear in `ordered`. Each bucket starts with an item in `existingSet` and carries any
  // immediately following brand-new items.
  const buckets: string[][] = [];
  for (let i = firstExistingIdx; i <= lastExistingIdx; i += 1) {
    const id = ordered[i]!;
    if (existingSet.has(id)) {
      buckets.push([id]);
    } else if (buckets.length > 0) {
      buckets[buckets.length - 1]!.push(id);
    }
  }

  const out: string[] = [...leadingNew];
  let bucketIdx = 0;
  for (const id of existing) {
    if (visibleSet.has(id)) {
      const bucket = buckets[bucketIdx++];
      if (bucket) out.push(...bucket);
    } else {
      out.push(id);
    }
  }
  while (bucketIdx < buckets.length) {
    out.push(...buckets[bucketIdx++]!);
  }
  out.push(...trailingNew);
  return dedupeOrderIds(out, max);
}

/** Extract the `<deviceId>` prefix from a composite `${deviceId}:${rest}` sidebar key. */
export function extractOrderKeyDeviceId(key: string): string | null {
  const idx = key.indexOf(":");
  if (idx <= 0) return null;
  return key.slice(0, idx);
}

function newerIso(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

/**
 * Monotonic merge of an incoming partition into `current`:
 * - Unscoped (`scopedDeviceIds` omitted, or `devices` partition): higher `(revision, updated_at)` wins.
 * - Scoped (`scopedDeviceIds` provided for `projects` / `pinned_projects` / `pinned_sessions`):
 *   when `incoming` is newer than `current`, locks every key whose device prefix is NOT in `scopedDeviceIds`
 *   (e.g. preserving an E2EE device's own project slots when a Normal-mode peer sends an update) and refills
 *   the in-scope slots via `applySlotPreservingOrder`.
 */
export function mergeSidebarOrderPartition(
  name: SidebarOrderPartitionName,
  current: SidebarOrderPartition | undefined,
  incoming: SidebarOrderPartition,
  opts?: { scopedDeviceIds?: ReadonlySet<string> },
): { partition: SidebarOrderPartition; changed: boolean } {
  const normIncoming: SidebarOrderPartition = {
    ids: dedupeOrderIds(incoming.ids),
    watermark: incoming.watermark,
    revision: incoming.revision,
    updated_at: incoming.updated_at,
  };

  if (!isOrderPartitionNewer(normIncoming, current)) {
    return { partition: current ?? normIncoming, changed: false };
  }

  if (!current || name === "devices" || !opts?.scopedDeviceIds || opts.scopedDeviceIds.size === 0) {
    return {
      partition: normIncoming,
      changed: !orderPartitionsEqual(current, normIncoming),
    };
  }

  const scoped = opts.scopedDeviceIds;
  // Restrict incoming items strictly to `scopedDeviceIds`, then lock all out-of-scope entries in `current`.
  const incomingScopedIds = normIncoming.ids.filter((k) => {
    const devId = extractOrderKeyDeviceId(k);
    return devId !== null && scoped.has(devId);
  });
  const currentOutOfScope = current.ids.some((k) => {
    const devId = extractOrderKeyDeviceId(k);
    return devId === null || !scoped.has(devId);
  });

  if (!currentOutOfScope) {
    const merged: SidebarOrderPartition = {
      ids: incomingScopedIds,
      watermark: newerIso(current.watermark, normIncoming.watermark),
      revision: normIncoming.revision,
      updated_at: normIncoming.updated_at,
    };
    return { partition: merged, changed: !orderPartitionsEqual(current, merged) };
  }

  // Remove any previously tracked in-scope keys that were dropped from `incomingScopedIds`?
  // NO: keep offline/unseen in-scope keys anchored unless they are in `incomingScopedIds`, AND
  // lock ALL out-of-scope keys in place via `applySlotPreservingOrder`!
  const nextIds = applySlotPreservingOrder(current.ids, incomingScopedIds);
  const merged: SidebarOrderPartition = {
    ids: nextIds,
    watermark: newerIso(current.watermark, normIncoming.watermark),
    revision: normIncoming.revision,
    updated_at: normIncoming.updated_at,
  };
  return { partition: merged, changed: !orderPartitionsEqual(current, merged) };
}

/**
 * Rewrites keys belonging to `oldDeviceId` (e.g. offline `machineId`) to `newDeviceId` (e.g. cloud `deviceId`)
 * across all four partitions while preserving exact order and metadata.
 */
export function migrateSidebarOrderDeviceId(
  state: SidebarOrderState,
  oldDeviceId: string,
  newDeviceId: string,
): { state: SidebarOrderState; changed: boolean } {
  if (!oldDeviceId || !newDeviceId || oldDeviceId === newDeviceId) {
    return { state, changed: false };
  }
  const oldPrefix = `${oldDeviceId}:`;
  const newPrefix = `${newDeviceId}:`;
  let changed = false;
  const next: SidebarOrderState = { ...state };

  if (state.devices) {
    const mapped = dedupeOrderIds(
      state.devices.ids.map((id) => (id === oldDeviceId ? newDeviceId : id)),
    );
    if (mapped.length !== state.devices.ids.length || mapped.some((v, i) => v !== state.devices!.ids[i])) {
      next.devices = { ...state.devices, ids: mapped };
      changed = true;
    }
  }

  for (const name of ["pinned_projects", "projects", "pinned_sessions"] as const) {
    const part = state[name];
    if (!part) continue;
    const mapped = dedupeOrderIds(
      part.ids.map((id) => (id.startsWith(oldPrefix) ? `${newPrefix}${id.slice(oldPrefix.length)}` : id)),
    );
    if (mapped.length !== part.ids.length || mapped.some((v, i) => v !== part.ids[i])) {
      next[name] = { ...part, ids: mapped };
      changed = true;
    }
  }

  return { state: changed ? next : state, changed };
}
