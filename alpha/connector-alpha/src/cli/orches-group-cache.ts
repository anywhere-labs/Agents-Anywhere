/**
 * Atomic file-locked group short-handle cache (`g1`, `g2`, …) and last-group memory
 * stored in `<dataDir>/orches-groups-cache.json` (mode `0600`).
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { writeAtomicFileSync } from "../common/paths.js";
import { OrchesCacheLockError, withOrchesCacheLockSync } from "./orches-cache-lock.js";

export const ORCHES_GROUPS_CACHE_FILE = "orches-groups-cache.json";
export const ORCHES_GROUP_CACHE_TTL_MS = 24 * 60 * 60_000;
const MAX_CACHED_GROUPS = 200;

export interface CachedGroupEntry {
  room_id: string;
  title?: string;
  handle?: string;
  updated_at_ms: number;
}

export interface GroupCacheUpsert {
  roomId: string;
  title?: string;
}

interface OrchesGroupsCache {
  v: 1;
  next_handle_seq?: number;
  groups: Record<string, CachedGroupEntry>;
  last_group?: CachedGroupEntry;
}

function groupsCachePath(dataDir: string): string {
  return path.join(dataDir, ORCHES_GROUPS_CACHE_FILE);
}

function readGroupsCache(dataDir: string): OrchesGroupsCache {
  try {
    const raw = JSON.parse(readFileSync(groupsCachePath(dataDir), "utf8")) as Partial<OrchesGroupsCache>;
    if (raw && raw.v === 1) {
      const groups =
        raw.groups && typeof raw.groups === "object" && !Array.isArray(raw.groups)
          ? (raw.groups as Record<string, CachedGroupEntry>)
          : {};
      return {
        v: 1,
        ...(typeof raw.next_handle_seq === "number" ? { next_handle_seq: raw.next_handle_seq } : {}),
        groups,
        ...(raw.last_group && typeof raw.last_group === "object" ? { last_group: raw.last_group } : {}),
      };
    }
  } catch {
    // missing or corrupt cache -> start clean
  }
  return { v: 1, groups: {} };
}

function writeGroupsCache(dataDir: string, cache: OrchesGroupsCache): void {
  cache.v = 1;
  writeAtomicFileSync(groupsCachePath(dataDir), JSON.stringify(cache), 0o600);
}

function parseGroupHandleSeq(handle: string | undefined): number {
  if (!handle) return 0;
  const m = /^g([1-9][0-9]*)$/iu.exec(handle.trim());
  return m ? Number(m[1]) : 0;
}

function ensureNextGroupHandleSeq(cache: OrchesGroupsCache): void {
  let maxSeq = (cache.next_handle_seq ?? 1) - 1;
  for (const entry of Object.values(cache.groups)) {
    const seq = parseGroupHandleSeq(entry.handle);
    if (seq > maxSeq) maxSeq = seq;
  }
  if (cache.last_group) {
    const seq = parseGroupHandleSeq(cache.last_group.handle);
    if (seq > maxSeq) maxSeq = seq;
  }
  if (maxSeq < 0) maxSeq = 0;
  cache.next_handle_seq = Math.max(1, maxSeq + 1);
}

function groupHandleUsedByOther(
  cache: OrchesGroupsCache,
  selfRoomId: string,
  handle: string | undefined,
  now: number,
): boolean {
  const want = handle?.trim().toLowerCase();
  if (!want) return false;
  for (const [roomId, entry] of Object.entries(cache.groups)) {
    if (roomId === selfRoomId) continue;
    if (now - entry.updated_at_ms > ORCHES_GROUP_CACHE_TTL_MS) continue;
    if (entry.handle?.trim().toLowerCase() === want) return true;
  }
  return false;
}

function upsertGroupIntoCache(
  cache: OrchesGroupsCache,
  item: GroupCacheUpsert,
  now: number,
): CachedGroupEntry {
  const existing = cache.groups[item.roomId];
  const title = item.title?.trim() || existing?.title || "";
  let handle = existing?.handle || "";
  if (!handle || groupHandleUsedByOther(cache, item.roomId, handle, now)) {
    ensureNextGroupHandleSeq(cache);
    handle = `g${cache.next_handle_seq}`;
    cache.next_handle_seq = (cache.next_handle_seq ?? 1) + 1;
  }
  const next: CachedGroupEntry = {
    room_id: item.roomId,
    ...(title ? { title } : {}),
    handle,
    updated_at_ms: now,
  };
  cache.groups[item.roomId] = next;
  return next;
}

function pruneGroupsCache(cache: OrchesGroupsCache, now: number): void {
  for (const [roomId, entry] of Object.entries(cache.groups)) {
    if (now - entry.updated_at_ms > ORCHES_GROUP_CACHE_TTL_MS) {
      delete cache.groups[roomId];
    }
  }
  const entries = Object.entries(cache.groups);
  if (entries.length > MAX_CACHED_GROUPS) {
    entries.sort((a, b) => {
      if (b[1].updated_at_ms !== a[1].updated_at_ms) return b[1].updated_at_ms - a[1].updated_at_ms;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    const trimmed: Record<string, CachedGroupEntry> = {};
    for (const [roomId, entry] of entries.slice(0, MAX_CACHED_GROUPS)) {
      trimmed[roomId] = entry;
    }
    if (cache.last_group?.room_id && cache.groups[cache.last_group.room_id]) {
      trimmed[cache.last_group.room_id] = cache.groups[cache.last_group.room_id]!;
    }
    cache.groups = trimmed;
  }
}

export function upsertOrchesGroupsCache(dataDir: string, items: readonly GroupCacheUpsert[]): string[] {
  if (items.length === 0) return [];
  const handles = items.map(() => "");
  const confirmed = items.map(() => "");
  try {
    withOrchesCacheLockSync(groupsCachePath(dataDir), (lock) => {
      const cache = readGroupsCache(dataDir);
      const now = Date.now();
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        if (!item.roomId) continue;
        const prev = cache.groups[item.roomId];
        if (prev?.handle && now - prev.updated_at_ms <= ORCHES_GROUP_CACHE_TTL_MS) {
          confirmed[i] = prev.handle;
        }
        const saved = upsertGroupIntoCache(cache, item, now);
        handles[i] = saved.handle ?? "";
      }
      pruneGroupsCache(cache, now);
      if (!lock.stillOwned()) {
        throw new OrchesCacheLockError("lock_lost", "Lost Orches group cache lock before commit");
      }
      writeGroupsCache(dataDir, cache);
    });
    return handles;
  } catch {
    return confirmed;
  }
}

export function recordOrchesLastGroup(dataDir: string, item: GroupCacheUpsert): CachedGroupEntry | null {
  if (!item.roomId) return null;
  let fallback: CachedGroupEntry = {
    room_id: item.roomId,
    ...(item.title ? { title: item.title } : {}),
    updated_at_ms: Date.now(),
  };
  try {
    return withOrchesCacheLockSync(groupsCachePath(dataDir), (lock) => {
      const cache = readGroupsCache(dataDir);
      const now = Date.now();
      const prev = cache.groups[item.roomId];
      const saved = upsertGroupIntoCache(cache, item, now);
      fallback = {
        room_id: saved.room_id,
        ...(saved.title ? { title: saved.title } : {}),
        ...(prev?.handle && now - prev.updated_at_ms <= ORCHES_GROUP_CACHE_TTL_MS ? { handle: prev.handle } : {}),
        updated_at_ms: now,
      };
      cache.last_group = saved;
      pruneGroupsCache(cache, now);
      if (!lock.stillOwned()) {
        throw new OrchesCacheLockError("lock_lost", "Lost Orches group cache lock before commit");
      }
      writeGroupsCache(dataDir, cache);
      return saved;
    });
  } catch {
    return fallback;
  }
}

export function lookupGroupByHandle(dataDir: string, handle: string): CachedGroupEntry | null {
  const want = handle.trim().toLowerCase();
  if (!want) return null;
  const cache = readGroupsCache(dataDir);
  const now = Date.now();
  let best: CachedGroupEntry | null = null;
  for (const entry of Object.values(cache.groups)) {
    if (!entry.room_id || now - entry.updated_at_ms > ORCHES_GROUP_CACHE_TTL_MS) continue;
    if (entry.handle?.trim().toLowerCase() === want) {
      if (!best || entry.updated_at_ms > best.updated_at_ms) best = entry;
    }
  }
  return best;
}

export function lookupLastGroup(dataDir: string): CachedGroupEntry | null {
  const cache = readGroupsCache(dataDir);
  const last = cache.last_group;
  if (!last || !last.room_id) return null;
  if (Date.now() - last.updated_at_ms > ORCHES_GROUP_CACHE_TTL_MS) return null;
  const cached = cache.groups[last.room_id];
  return {
    room_id: last.room_id,
    ...(last.title || cached?.title ? { title: last.title || cached?.title } : {}),
    ...(last.handle || cached?.handle ? { handle: last.handle || cached?.handle } : {}),
    updated_at_ms: last.updated_at_ms,
  };
}

export function listFreshCachedGroups(dataDir: string): CachedGroupEntry[] {
  const cache = readGroupsCache(dataDir);
  const now = Date.now();
  const out: CachedGroupEntry[] = [];
  for (const entry of Object.values(cache.groups)) {
    if (!entry.room_id || now - entry.updated_at_ms > ORCHES_GROUP_CACHE_TTL_MS) continue;
    out.push(entry);
  }
  out.sort((a, b) => {
    if (b.updated_at_ms !== a.updated_at_ms) return b.updated_at_ms - a.updated_at_ms;
    return a.room_id < b.room_id ? -1 : a.room_id > b.room_id ? 1 : 0;
  });
  return out;
}
