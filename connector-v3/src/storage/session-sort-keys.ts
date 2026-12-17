import type { DatabaseSync } from "node:sqlite";

import {
  findChronologicalSortBracket,
  generateInitialSortKeys,
  midpoint,
} from "../common/fractional-index.js";

type SqlRow = Record<string, unknown>;

export const REPAIR_TAIL_SORT_KEYS_MIGRATION = "migration:repair_tail_sort_keys_v1";

/**
 * 8+ consecutive leading `'z'` characters can only be produced by 48+ sequential end-appends
 * (`midpoint(last, null)`), never by normal manual drag reordering.
 */
const DEGENERATE_TAIL_LIKE = "zzzzzzzz%";

export function normalizeSessionPartitionSortKeys(
  db: DatabaseSync,
  pinned: boolean,
  cwd?: string,
): void {
  const rows = (
    cwd
      ? db
          .prepare("SELECT id FROM sessions_meta WHERE pinned = ? AND cwd = ? ORDER BY updated_at DESC, id ASC")
          .all(pinned ? 1 : 0, cwd)
      : db
          .prepare("SELECT id FROM sessions_meta WHERE pinned = ? ORDER BY updated_at DESC, id ASC")
          .all(pinned ? 1 : 0)
  ) as SqlRow[];
  const keys = generateInitialSortKeys(rows.length);
  const stmt = db.prepare("UPDATE sessions_meta SET sort_key = ? WHERE id = ?");
  for (let i = 0; i < rows.length; i += 1) {
    stmt.run(keys[i]!, String(rows[i]!.id));
  }
}

function listOrderedSortPartition(
  db: DatabaseSync,
  pinned: boolean,
  cwd: string | null,
): Array<{ sort_key: string; updated_at: string }> {
  const rows = (
    cwd !== null
      ? db
          .prepare(
            "SELECT sort_key, updated_at FROM sessions_meta WHERE pinned = ? AND cwd = ? AND hidden = 0 AND sort_key != '' ORDER BY sort_key ASC, id ASC",
          )
          .all(pinned ? 1 : 0, cwd)
      : db
          .prepare(
            "SELECT sort_key, updated_at FROM sessions_meta WHERE pinned = ? AND hidden = 0 AND sort_key != '' ORDER BY sort_key ASC, id ASC",
          )
          .all(pinned ? 1 : 0)
  ) as SqlRow[];
  return rows.map((r) => ({
    sort_key: String(r.sort_key),
    updated_at: String(r.updated_at),
  }));
}

/**
 * Computes a fractional-index `sort_key` that places a newly discovered session in its natural
 * chronological (`updated_at DESC`) position within `(pinned, cwd)` instead of appending it to the
 * bottom of the project.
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
  if (prevKey !== null && nextKey !== null && prevKey >= nextKey) {
    normalizeSessionPartitionSortKeys(db, pinned, scopeCwd ?? undefined);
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
