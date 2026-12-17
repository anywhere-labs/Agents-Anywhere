/**
 * Base-62 lexicographical fractional indexing (`sort_key`).
 * Characters are strictly ordered by ASCII byte value (`0-9 < A-Z < a-z`),
 * matching SQLite BINARY collation (`ORDER BY sort_key ASC`).
 *
 * Invariant: generated keys never end in `'0'`, guaranteeing a strictly
 * ordered midpoint always exists between any two generated keys as well as
 * before the first key or after the last key.
 */
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = ALPHABET.length;

const CHAR_INDEX = new Map<string, number>();
for (let i = 0; i < BASE; i += 1) {
  CHAR_INDEX.set(ALPHABET[i]!, i);
}

function indexOfChar(ch: string): number {
  const idx = CHAR_INDEX.get(ch);
  if (idx === undefined) {
    throw new RangeError(`Invalid fractional index character: ${JSON.stringify(ch)}`);
  }
  return idx;
}

function validateKey(key: string): void {
  if (key.length === 0) {
    throw new RangeError("Fractional index key must not be empty");
  }
  for (let i = 0; i < key.length; i += 1) {
    indexOfChar(key[i]!);
  }
}

export function midpoint(prev?: string | null, next?: string | null): string {
  const lo = prev ?? null;
  let hi = next ?? null;

  if (lo !== null) validateKey(lo);
  if (hi !== null) validateKey(hi);
  if (lo !== null && hi !== null && lo >= hi) {
    throw new RangeError(`prev (${lo}) must be strictly less than next (${hi})`);
  }

  let out = "";
  let i = 0;
  while (true) {
    const a = lo !== null && i < lo.length ? indexOfChar(lo[i]!) : 0;
    const b = hi !== null ? (i < hi.length ? indexOfChar(hi[i]!) : 0) : BASE;

    if (a === b) {
      if (hi !== null && i >= hi.length) {
        // Only possible if an externally crafted `hi` ended in '0' and matched `lo` prefix.
        throw new RangeError(`Cannot compute midpoint between ${lo} and ${hi}`);
      }
      out += ALPHABET[a]!;
      i += 1;
      continue;
    }

    if (b - a > 1) {
      const mid = Math.floor((a + b) / 2);
      out += ALPHABET[mid]!;
      return out;
    }

    // b - a === 1: fixing digit `a` makes any suffix strictly less than `hi`.
    out += ALPHABET[a]!;
    hi = null;
    i += 1;
  }
}

export function generateInitialSortKeys(count: number): string[] {
  if (count < 0 || !Number.isInteger(count)) {
    throw new RangeError(`count must be a non-negative integer, got ${count}`);
  }
  if (count === 0) return [];
  // Last character is restricted to `1..61` (never `'0'`) so every generated key preserves the
  // fractional-indexing invariant; preceding digits span full base-62 (`0..61`). Choosing the
  // smallest width with at least `2 * count + 2` slots keeps keys short (1-3 chars for tens of
  // thousands of items) and leaves room for midpoint inserts without immediate length growth.
  const lastSpan = BASE - 1;
  let width = 1;
  let totalSlots = lastSpan;
  while (totalSlots < count * 2 + 2) {
    width += 1;
    totalSlots *= BASE;
  }
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const slot = Math.floor(((i + 1) * totalSlots) / (count + 1));
    const lastDigit = (slot % lastSpan) + 1;
    let rem = Math.floor(slot / lastSpan);
    let prefix = "";
    for (let d = 0; d < width - 1; d += 1) {
      prefix = ALPHABET[rem % BASE]! + prefix;
      rem = Math.floor(rem / BASE);
    }
    keys.push(prefix + ALPHABET[lastDigit]!);
  }
  return keys;
}

/**
 * Given existing rows ordered by `sort_key ASC`, locates the `(prevKey, nextKey)` bracket where a
 * newly discovered session with `updatedAt` belongs in `updated_at DESC` order (immediately before
 * the first existing row that is strictly older than `updatedAt`).
 */
export function findChronologicalSortBracket(
  rows: ReadonlyArray<{ sort_key: string; updated_at: string }>,
  updatedAt: string,
): { prevKey: string | null; nextKey: string | null } {
  if (rows.length === 0) return { prevKey: null, nextKey: null };
  const idx = rows.findIndex((r) => r.updated_at < updatedAt);
  if (idx === -1) {
    return { prevKey: rows[rows.length - 1]!.sort_key, nextKey: null };
  }
  return {
    prevKey: idx > 0 ? rows[idx - 1]!.sort_key : null,
    nextKey: rows[idx]!.sort_key,
  };
}
