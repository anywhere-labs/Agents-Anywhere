/**
 * Adaptive tail-window payload budget for AAP session snapshots and timeline pages.
 *
 * Agentic conversations can pack hundreds of tool calls (hundreds of KB to several MB) into a
 * handful of turns. Relying on a fixed `max_turns` alone lets a single first-frame snapshot balloon
 * to 10+ MB, stalling serialization, E2EE encryption, JSON parsing, and first paint.
 *
 * This module walks turns from newest to oldest with O(budget) early-exit byte estimation, keeping
 * at least the newest single turn so the timeline is never empty and backward pagination always
 * makes strict progress.
 */

export interface TimelineTailBudget {
  readonly maxItems: number;
  readonly maxBytes: number;
}

/** Default `max_turns` when callers omit it on `watchSession` / `getSnapshot` / `watchSlot` / `getSlot`. */
export const INITIAL_SNAPSHOT_DEFAULT_TURNS = 12;

/** Adaptive first-frame snapshot cap (~120 items / 256 KB estimated JSON). */
export const SNAPSHOT_TAIL_BUDGET: TimelineTailBudget = {
  maxItems: 120,
  maxBytes: 256 * 1024,
};

/** Adaptive backward pagination cap for `getTimeline` (~120 items / 512 KB estimated JSON). */
export const HISTORY_PAGE_TAIL_BUDGET: TimelineTailBudget = {
  maxItems: 120,
  maxBytes: 512 * 1024,
};

const MAX_ESTIMATE_DEPTH = 12;

/**
 * Fast JSON-size estimator with early exit once `limit` bytes are exceeded.
 * Avoids running `JSON.stringify` across multi-megabyte turns just to decide whether to trim.
 */
export function estimateJsonBytes(value: unknown, limit: number, depth = 0): number {
  if (limit <= 0) return 1;
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case "string":
      // Fast upper-bound-friendly length estimate (UTF-8 / JSON quotes); avoids full UTF-8 scan on huge strings.
      return value.length + 2;
    case "number":
      return 12;
    case "boolean":
      return 5;
    case "object": {
      if (depth >= MAX_ESTIMATE_DEPTH) return 32;
      if (Array.isArray(value)) {
        let total = 2;
        for (let i = 0; i < value.length; i += 1) {
          total += estimateJsonBytes(value[i], limit - total, depth + 1) + 1;
          if (total > limit) return total;
        }
        return total;
      }
      let total = 2;
      const obj = value as Record<string, unknown>;
      for (const key in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        const v = obj[key];
        if (v === undefined) continue;
        total += key.length + 4 + estimateJsonBytes(v, limit - total, depth + 1);
        if (total > limit) return total;
      }
      return total;
    }
    default:
      return 0;
  }
}

/**
 * Trim an ascending chronological turn array from the head so the tail fits within `budget`.
 * Always keeps at least the newest single turn when `turns.length > 0`.
 */
export function trimTurnsTailByBudget<T extends { items: readonly unknown[] }>(
  turns: readonly T[],
  hasMore: boolean,
  budget: TimelineTailBudget,
): { turns: T[]; has_more: boolean } {
  if (turns.length <= 1) {
    return { turns: turns as T[], has_more: hasMore };
  }

  let start = turns.length - 1;
  const newest = turns[start]!;
  let items = newest.items.length;
  let bytes = estimateJsonBytes(newest, budget.maxBytes + 1);

  for (let i = start - 1; i >= 0; i -= 1) {
    const candidate = turns[i]!;
    const nextItems = items + candidate.items.length;
    if (nextItems > budget.maxItems) break;

    const remainingBytes = budget.maxBytes - bytes;
    if (remainingBytes <= 0) break;

    const candidateBytes = estimateJsonBytes(candidate, remainingBytes + 1);
    if (bytes + candidateBytes > budget.maxBytes) break;

    items = nextItems;
    bytes += candidateBytes;
    start = i;
  }

  if (start > 0) {
    return {
      turns: turns.slice(start) as T[],
      has_more: true,
    };
  }
  return {
    turns: turns as T[],
    has_more: hasMore,
  };
}
