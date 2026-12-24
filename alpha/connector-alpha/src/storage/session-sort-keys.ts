import type { DatabaseSync } from "node:sqlite";

import {
  findChronologicalSortBracket,
  generateInitialSortKeys,
  midpoint,
} from "../common/fractional-index.js";
import { normalizeProjectCwd, rewriteWorktreeCwd } from "../common/paths.js";
import { applySlotPreservingOrder } from "../common/sidebar-order.js";

type SqlRow = Record<string, unknown>;

export const REPAIR_TAIL_SORT_KEYS_MIGRATION = "migration:repair_tail_sort_keys_v1";
export const REPAIR_TAIL_PROJECT_SORT_KEYS_MIGRATION = "migration:repair_tail_project_sort_keys_v1";
export const COMPACT_DEGENERATE_SORT_KEYS_MIGRATION = "migration:compact_degenerate_sort_keys_v1";

/**
 * Maximum length before a partition's `sort_key` values are losslessly re-spaced with
 * `generateInitialSortKeys(N)` while strictly preserving exact relative order.
 * Prevents unbounded leading-zero growth from repeated head inserts (`midpoint(null, first)`).
 */
export const MAX_SORT_KEY_LENGTH = 16;

/**
 * 8+ consecutive leading `'z'` characters can only be produced by 48+ sequential end-appends
 * (`midpoint(last, null)`), never by normal manual drag reordering.
 */
const DEGENERATE_TAIL_LIKE = "zzzzzzzz%";

/** Canonical project cwd for grouping worktree sessions alongside their parent repository. */
export function canonicalSessionGroupCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  const rewritten = rewriteWorktreeCwd(trimmed);
  return rewritten ? normalizeProjectCwd(rewritten) : normalizeProjectCwd(trimmed);
}

/**
 * Losslessly re-spaces `sort_key` values within a session partition while preserving existing
 * `sort_key ASC` manual order (or `updated_at DESC` ONLY when `recentBaseline` is true, e.g.
 * legacy client upgrading a `recent`-mode partition without passing `orderedIds`).
 */
export function rebalanceSessionPartition(
  db: DatabaseSync,
  pinned: boolean,
  cwd?: string,
  opts?: { orderedIds?: readonly string[]; recentBaseline?: boolean },
): void {
  const orderClause = opts?.recentBaseline
    ? "ORDER BY updated_at DESC, id ASC"
    : "ORDER BY CASE WHEN sort_key != '' THEN 0 ELSE 1 END ASC, sort_key ASC, updated_at DESC, id ASC";

  const canonicalCwd = !pinned && cwd ? canonicalSessionGroupCwd(cwd) : null;
  const allRows = (
    db
      .prepare(`SELECT id, cwd, sort_key FROM sessions_meta WHERE pinned = ? ${orderClause}`)
      .all(pinned ? 1 : 0)
  ) as SqlRow[];

  const rows = canonicalCwd
    ? allRows.filter((row) => canonicalSessionGroupCwd(String(row.cwd ?? "")) === canonicalCwd)
    : allRows;

  if (rows.length === 0) return;

  const existingIds = rows.map((r) => String(r.id));
  const existingSet = new Set(existingIds);
  const validOrdered = opts?.orderedIds
    ? opts.orderedIds.filter((id) => existingSet.has(id))
    : [];

  const finalIds =
    validOrdered.length > 0
      ? applySlotPreservingOrder(existingIds, validOrdered, Math.max(existingIds.length, validOrdered.length) + 16)
      : existingIds;

  const keys = generateInitialSortKeys(finalIds.length);
  const currentKeyById = new Map(rows.map((r) => [String(r.id), String(r.sort_key ?? "")]));
  const stmt = db.prepare("UPDATE sessions_meta SET sort_key = ? WHERE id = ?");
  for (let i = 0; i < finalIds.length; i += 1) {
    const id = finalIds[i]!;
    const key = keys[i]!;
    if (currentKeyById.get(id) !== key) {
      stmt.run(key, id);
    }
  }
}

export function normalizeSessionPartitionSortKeys(
  db: DatabaseSync,
  pinned: boolean,
  cwd?: string,
  opts?: { recentBaseline?: boolean },
): void {
  rebalanceSessionPartition(db, pinned, cwd, { recentBaseline: opts?.recentBaseline ?? false });
}

function listOrderedSortPartition(
  db: DatabaseSync,
  pinned: boolean,
  cwd: string | null,
): Array<{ sort_key: string; updated_at: string }> {
  const canonicalCwd = !pinned && cwd !== null ? canonicalSessionGroupCwd(cwd) : null;
  const rows = (
    db
      .prepare(
        "SELECT cwd, sort_key, updated_at FROM sessions_meta WHERE pinned = ? AND archived = 0 AND hidden = 0 AND sort_key != '' ORDER BY sort_key ASC, id ASC",
      )
      .all(pinned ? 1 : 0)
  ) as SqlRow[];
  const filtered = canonicalCwd
    ? rows.filter((r) => canonicalSessionGroupCwd(String(r.cwd ?? "")) === canonicalCwd)
    : rows;
  return filtered.map((r) => ({
    sort_key: String(r.sort_key),
    updated_at: String(r.updated_at),
  }));
}

/**
 * Computes a fractional-index `sort_key` that places a newly discovered session in its natural
 * chronological (`updated_at DESC`) position within `(pinned, canonicalCwd)` instead of appending
 * it to the bottom of the project.
 */
export function computeChronologicalSessionSortKey(
  db: DatabaseSync,
  pinned: boolean,
  cwd: string,
  updatedAt: string,
): string {
  let scopeCwd: string | null = cwd;
  let rows = listOrderedSortPartition(db, pinned, cwd);
  if (rows.length === 0) {
    scopeCwd = null;
    rows = listOrderedSortPartition(db, pinned, null);
  }
  if (rows.length === 0) {
    return midpoint(null, null);
  }
  let { prevKey, nextKey } = findChronologicalSortBracket(rows, updatedAt);
  const needsCompact =
    (prevKey !== null && nextKey !== null && prevKey >= nextKey) ||
    (prevKey !== null && prevKey.length > MAX_SORT_KEY_LENGTH) ||
    (nextKey !== null && nextKey.length > MAX_SORT_KEY_LENGTH);
  if (needsCompact) {
    // Preserve existing manual sort_key order while clearing duplicates / over-long keys.
    rebalanceSessionPartition(db, pinned, scopeCwd ?? undefined, { recentBaseline: false });
    rows = listOrderedSortPartition(db, pinned, scopeCwd);
    ({ prevKey, nextKey } = findChronologicalSortBracket(rows, updatedAt));
  }
  return prevKey !== null && nextKey !== null && prevKey >= nextKey
    ? midpoint(prevKey, null)
    : midpoint(prevKey, nextKey);
}

/**
 * One-time safe repair for historical `state.db` files whose unpinned discovered sessions were
 * previously appended to the bottom with degenerated `zzzzzzzz...` sort keys. Leaves pinned rows
 * and all non-degenerate/manually-ordered rows untouched.
 */
export function repairDegenerateTailSessionSortKeys(db: DatabaseSync): number {
  const candidates = db
    .prepare(
      "SELECT id, cwd, updated_at FROM sessions_meta WHERE pinned = 0 AND sort_key LIKE ? ORDER BY updated_at DESC, id ASC",
    )
    .all(DEGENERATE_TAIL_LIKE) as SqlRow[];
  if (candidates.length === 0) return 0;

  const clearStmt = db.prepare("UPDATE sessions_meta SET sort_key = '' WHERE id = ?");
  const updateStmt = db.prepare("UPDATE sessions_meta SET sort_key = ? WHERE id = ?");
  const byCwd = new Map<string, Array<{ id: string; cwd: string; updated_at: string }>>();

  for (const row of candidates) {
    const entry = {
      id: String(row.id),
      cwd: String(row.cwd),
      updated_at: String(row.updated_at),
    };
    clearStmt.run(entry.id);
    const list = byCwd.get(entry.cwd) ?? [];
    list.push(entry);
    byCwd.set(entry.cwd, list);
  }

  for (const [cwd, group] of byCwd) {
    const remaining = listOrderedSortPartition(db, false, cwd);
    if (remaining.length === 0) {
      const keys = generateInitialSortKeys(group.length);
      for (let i = 0; i < group.length; i += 1) {
        updateStmt.run(keys[i]!, group[i]!.id);
      }
      continue;
    }
    for (const item of group) {
      const sortKey = computeChronologicalSessionSortKey(db, false, item.cwd, item.updated_at);
      updateStmt.run(sortKey, item.id);
    }
  }
  return candidates.length;
}

/**
 * Losslessly re-spaces `sort_key` values within a project partition (`pinned = 0` or `1`) while
 * preserving existing `sort_key ASC` manual order (or `updated_at DESC` ONLY when `recentBaseline`
 * is true for legacy clients without `orderedIds`).
 */
export function rebalanceProjectPartition(
  db: DatabaseSync,
  pinned: boolean,
  opts?: { orderedIds?: readonly string[]; recentBaseline?: boolean },
): void {
  const orderClause = opts?.recentBaseline
    ? "ORDER BY updated_at DESC, id ASC"
    : "ORDER BY CASE WHEN sort_key != '' THEN 0 ELSE 1 END ASC, sort_key ASC, updated_at DESC, id ASC";
  const rows = db
    .prepare(`SELECT id, sort_key FROM projects WHERE pinned = ? ${orderClause}`)
    .all(pinned ? 1 : 0) as SqlRow[];
  if (rows.length === 0) return;

  const existingIds = rows.map((r) => String(r.id));
  const existingSet = new Set(existingIds);
  const validOrdered = opts?.orderedIds
    ? opts.orderedIds.filter((id) => existingSet.has(id))
    : [];

  const finalIds =
    validOrdered.length > 0
      ? applySlotPreservingOrder(existingIds, validOrdered, Math.max(existingIds.length, validOrdered.length) + 16)
      : existingIds;

  const keys = generateInitialSortKeys(finalIds.length);
  const currentKeyById = new Map(rows.map((r) => [String(r.id), String(r.sort_key ?? "")]));
  const stmt = db.prepare("UPDATE projects SET sort_key = ? WHERE id = ?");
  for (let i = 0; i < finalIds.length; i += 1) {
    const id = finalIds[i]!;
    const key = keys[i]!;
    if (currentKeyById.get(id) !== key) {
      stmt.run(key, id);
    }
  }
}

export function normalizeProjectPartitionSortKeys(
  db: DatabaseSync,
  pinned: boolean,
  opts?: { recentBaseline?: boolean },
): void {
  rebalanceProjectPartition(db, pinned, { recentBaseline: opts?.recentBaseline ?? false });
}

function listOrderedProjectSortPartition(
  db: DatabaseSync,
  pinned: boolean,
): Array<{ sort_key: string; updated_at: string }> {
  const rows = db
    .prepare(
      "SELECT sort_key, updated_at FROM projects WHERE pinned = ? AND archived = 0 AND sort_key != '' ORDER BY sort_key ASC, id ASC",
    )
    .all(pinned ? 1 : 0) as SqlRow[];
  return rows.map((r) => ({
    sort_key: String(r.sort_key),
    updated_at: String(r.updated_at),
  }));
}

/**
 * Computes a fractional-index `sort_key` that places a newly discovered project in its natural
 * chronological (`updated_at DESC`) position within its pinned partition instead of appending it to the bottom.
 */
export function computeChronologicalProjectSortKey(
  db: DatabaseSync,
  pinned: boolean,
  updatedAt: string,
): string {
  let rows = listOrderedProjectSortPartition(db, pinned);
  if (rows.length === 0) {
    return midpoint(null, null);
  }
  let { prevKey, nextKey } = findChronologicalSortBracket(rows, updatedAt);
  const needsCompact =
    (prevKey !== null && nextKey !== null && prevKey >= nextKey) ||
    (prevKey !== null && prevKey.length > MAX_SORT_KEY_LENGTH) ||
    (nextKey !== null && nextKey.length > MAX_SORT_KEY_LENGTH);
  if (needsCompact) {
    rebalanceProjectPartition(db, pinned, { recentBaseline: false });
    rows = listOrderedProjectSortPartition(db, pinned);
    ({ prevKey, nextKey } = findChronologicalSortBracket(rows, updatedAt));
  }
  return prevKey !== null && nextKey !== null && prevKey >= nextKey
    ? midpoint(prevKey, null)
    : midpoint(prevKey, nextKey);
}

/**
 * One-time safe repair for historical `state.db` files whose unpinned projects were previously
 * appended to the bottom with degenerated `zzzzzzzz...` sort keys. Leaves pinned rows and
 * manually-ordered rows untouched.
 */
export function repairDegenerateTailProjectSortKeys(db: DatabaseSync): number {
  const candidates = db
    .prepare(
      "SELECT id, updated_at FROM projects WHERE pinned = 0 AND manual = 0 AND archived = 0 AND sort_key LIKE ? ORDER BY updated_at DESC, id ASC",
    )
    .all(DEGENERATE_TAIL_LIKE) as SqlRow[];
  if (candidates.length === 0) return 0;

  const allVisible = db
    .prepare(
      "SELECT id, sort_key, updated_at, manual FROM projects WHERE pinned = 0 AND archived = 0 ORDER BY sort_key ASC, id ASC",
    )
    .all() as SqlRow[];

  const candidateIds = new Set(candidates.map((row) => String(row.id)));
  const anchoredNonTail: Array<{ id: string; updated_at: string }> = [];
  const anchoredManualTail: Array<{ id: string; updated_at: string }> = [];

  for (const row of allVisible) {
    const id = String(row.id);
    if (candidateIds.has(id)) continue;
    const entry = { id, updated_at: String(row.updated_at) };
    const sortKey = String(row.sort_key);
    if (Number(row.manual ?? 0) === 1 && sortKey.startsWith("zzzzzzzz")) {
      anchoredManualTail.push(entry);
    } else {
      anchoredNonTail.push(entry);
    }
  }

  const sequence = [...anchoredNonTail];
  for (const row of candidates) {
    const entry = { id: String(row.id), updated_at: String(row.updated_at) };
    const idx = sequence.findIndex((existing) => existing.updated_at < entry.updated_at);
    if (idx === -1) sequence.push(entry);
    else sequence.splice(idx, 0, entry);
  }
  sequence.push(...anchoredManualTail);

  const freshKeys = generateInitialSortKeys(sequence.length);
  const updateStmt = db.prepare("UPDATE projects SET sort_key = ? WHERE id = ?");
  for (let i = 0; i < sequence.length; i += 1) {
    updateStmt.run(freshKeys[i]!, sequence[i]!.id);
  }
  return candidates.length;
}

/**
 * One-time lossless compaction for any project or session partition containing over-long keys
 * (e.g. `0000000000000000000000000000000000007` from repeated head inserts). Strictly preserves
 * exact `sort_key ASC` relative ordering.
 */
export function compactDegenerateSortKeyPartitions(db: DatabaseSync): number {
  let compactedPartitions = 0;
  for (const pinned of [false, true]) {
    const hasLongProj = db
      .prepare("SELECT 1 FROM projects WHERE pinned = ? AND length(sort_key) > ? LIMIT 1")
      .get(pinned ? 1 : 0, MAX_SORT_KEY_LENGTH);
    if (hasLongProj) {
      rebalanceProjectPartition(db, pinned, { recentBaseline: false });
      compactedPartitions += 1;
    }
  }

  const hasLongPinnedSess = db
    .prepare("SELECT 1 FROM sessions_meta WHERE pinned = 1 AND length(sort_key) > ? LIMIT 1")
    .get(MAX_SORT_KEY_LENGTH);
  if (hasLongPinnedSess) {
    rebalanceSessionPartition(db, true, undefined, { recentBaseline: false });
    compactedPartitions += 1;
  }

  const longUnpinnedCwds = db
    .prepare("SELECT DISTINCT cwd FROM sessions_meta WHERE pinned = 0 AND length(sort_key) > ?")
    .all(MAX_SORT_KEY_LENGTH) as SqlRow[];
  const seenCanonical = new Set<string>();
  for (const row of longUnpinnedCwds) {
    const canon = canonicalSessionGroupCwd(String(row.cwd ?? ""));
    if (!canon || seenCanonical.has(canon)) continue;
    seenCanonical.add(canon);
    rebalanceSessionPartition(db, false, canon, { recentBaseline: false });
    compactedPartitions += 1;
  }

  return compactedPartitions;
}
