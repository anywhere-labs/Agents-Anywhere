import type { ToolItem } from "@anywhere-labs/aap";

export type ToolDiffEntry = NonNullable<ToolItem["diffs"]>[number];

/** Minimum combined `(old_text + new_text)` size in chars before compacting into a unified diff patch. */
export const COMPACT_DIFF_MIN_BYTES = 1536;

/** Line-product threshold matching web-v3's client-side LCS bailout (keep below 400k so large files always compact). */
const CLIENT_LCS_LINE_PRODUCT_LIMIT = 350_000;

/** Default unified diff context lines surrounding each hunk. */
const DEFAULT_CONTEXT_LINES = 3;

/** Safety cap for Myers O(ND) edit distance so pathological full rewrites of giant files stay bounded. */
const MAX_MYERS_EDIT_DISTANCE = 4096;

/** Bounded memo cache for repeated snapshots / reconnects. */
const MAX_CACHE_ENTRIES = 256;

const patchCache = new Map<string, Map<string, string | null>>();
let patchCacheEntries = 0;

/** True when a diff entry already carries a unified diff patch in `new_text` with no `old_text`. */
export function isUnifiedDiffPatch(oldText: string | undefined, newText: string): boolean {
  return (
    !oldText &&
    (newText.startsWith("diff --git") || newText.startsWith("--- ") || newText.includes("\n@@ "))
  );
}

function splitDiffLines(text: string): string[] {
  if (!text) return [];
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split("\n");
}

interface EditOp {
  kind: "same" | "del" | "add";
  line: string;
}

/**
 * Myers O(ND) line diff on two slices `a` and `b`.
 * Returns `null` if the edit distance exceeds `maxD` so callers can fall back without stalling.
 */
function myersDiff(a: readonly string[], b: readonly string[], maxD: number): EditOp[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ kind: "add", line }));
  if (m === 0) return a.map((line) => ({ kind: "del", line }));

  const max = Math.min(n + m, maxD);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!;
      } else {
        x = v[k - 1 + offset]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        return backtrackMyers(trace, a, b, d, offset);
      }
    }
  }
  return null;
}

function backtrackMyers(
  trace: readonly Int32Array[],
  a: readonly string[],
  b: readonly string[],
  dFinal: number,
  offset: number,
): EditOp[] {
  const ops: EditOp[] = [];
  let x = a.length;
  let y = b.length;

  for (let d = dFinal; d > 0; d -= 1) {
    const v = trace[d]!;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!) ? k + 1 : k - 1;
    const prevX = v[prevK + offset]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      ops.push({ kind: "same", line: a[x]! });
    }
    if (x === prevX) {
      y -= 1;
      ops.push({ kind: "add", line: b[y]! });
    } else {
      x -= 1;
      ops.push({ kind: "del", line: a[x]! });
    }
  }

  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    ops.push({ kind: "same", line: a[x]! });
  }
  while (x > 0) {
    x -= 1;
    ops.push({ kind: "del", line: a[x]! });
  }
  while (y > 0) {
    y -= 1;
    ops.push({ kind: "add", line: b[y]! });
  }
  ops.reverse();
  return ops;
}

/**
 * Formats a compact unified diff patch (`--- a/<path>\n+++ b/<path>\n@@ ... @@\n...`) between
 * `oldText` and `newText`. Trims identical leading/trailing lines in O(N) before running Myers O(ND).
 */
export function buildUnifiedDiffPatch(
  filePath: string,
  oldText: string,
  newText: string,
  contextLines = DEFAULT_CONTEXT_LINES,
): string {
  const safePath = filePath.replace(/[\r\n]+/g, " ").trim() || "file";
  const a = splitDiffLines(oldText);
  const b = splitDiffLines(newText);

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  if (aMid.length === 0 && bMid.length === 0) {
    return `--- a/${safePath}\n+++ b/${safePath}\n`;
  }

  let midOps = myersDiff(aMid, bMid, MAX_MYERS_EDIT_DISTANCE);
  if (midOps === null) {
    midOps = [
      ...aMid.map((line): EditOp => ({ kind: "del", line })),
      ...bMid.map((line): EditOp => ({ kind: "add", line })),
    ];
  }

  // Reconstruct unified ops only over the region that can participate in hunks (up to `contextLines`
  // before `prefix` and after `suffix`), keeping line indices exact without materializing the full file.
  const leadCtxStart = Math.max(0, prefix - contextLines);
  const trailCtxEnd = Math.min(a.length, a.length - suffix + contextLines);

  const ops: EditOp[] = [];
  for (let i = leadCtxStart; i < prefix; i += 1) {
    ops.push({ kind: "same", line: a[i]! });
  }
  for (const op of midOps) {
    ops.push(op);
  }
  for (let i = a.length - suffix; i < trailCtxEnd; i += 1) {
    ops.push({ kind: "same", line: a[i]! });
  }

  // Locate changed op indices and group into overlapping context hunks.
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind !== "same") changeIndices.push(i);
  }
  if (changeIndices.length === 0) {
    return `--- a/${safePath}\n+++ b/${safePath}\n`;
  }

  const hunks: Array<{ start: number; end: number }> = [];
  let hunkStart = Math.max(0, changeIndices[0]! - contextLines);
  let hunkEnd = Math.min(ops.length, changeIndices[0]! + contextLines + 1);
  for (let i = 1; i < changeIndices.length; i += 1) {
    const idx = changeIndices[i]!;
    const nextStart = Math.max(0, idx - contextLines);
    if (nextStart <= hunkEnd) {
      hunkEnd = Math.min(ops.length, idx + contextLines + 1);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
      hunkStart = nextStart;
      hunkEnd = Math.min(ops.length, idx + contextLines + 1);
    }
  }
  hunks.push({ start: hunkStart, end: hunkEnd });

  // Precompute 1-based (oldLine, newLine) cursor before each op.
  const oldPos = new Int32Array(ops.length + 1);
  const newPos = new Int32Array(ops.length + 1);
  let curOld = leadCtxStart + 1;
  let curNew = leadCtxStart + 1;
  for (let i = 0; i < ops.length; i += 1) {
    oldPos[i] = curOld;
    newPos[i] = curNew;
    const k = ops[i]!.kind;
    if (k === "same") {
      curOld += 1;
      curNew += 1;
    } else if (k === "del") {
      curOld += 1;
    } else {
      curNew += 1;
    }
  }
  oldPos[ops.length] = curOld;
  newPos[ops.length] = curNew;

  const out: string[] = [`--- a/${safePath}`, `+++ b/${safePath}`];
  for (const h of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = h.start; i < h.end; i += 1) {
      const op = ops[i]!;
      if (op.kind === "same") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldPos[h.start]! - 1) : oldPos[h.start]!;
    const newStart = newCount === 0 ? Math.max(0, newPos[h.start]! - 1) : newPos[h.start]!;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }
  return out.join("\n");
}

function getCachedPatch(oldText: string, newText: string, filePath: string): string | null {
  const key = `${filePath}\0${newText}`;
  const hit = patchCache.get(oldText)?.get(key);
  if (hit !== undefined) return hit;

  const patch = buildUnifiedDiffPatch(filePath, oldText, newText);
  const rawLen = oldText.length + newText.length;
  const oldLines = splitDiffLines(oldText).length;
  const newLines = splitDiffLines(newText).length;
  const exceedsClientLcs = oldLines * newLines > CLIENT_LCS_LINE_PRODUCT_LIMIT;
  const worthCompacting = exceedsClientLcs || patch.length < rawLen * 0.85;
  const stored = worthCompacting ? patch : null;

  if (patchCacheEntries >= MAX_CACHE_ENTRIES) {
    patchCache.clear();
    patchCacheEntries = 0;
  }
  let inner = patchCache.get(oldText);
  if (!inner) {
    inner = new Map();
    patchCache.set(oldText, inner);
  }
  inner.set(key, stored);
  patchCacheEntries += 1;
  return stored;
}

/**
 * Compacts a single `ToolItem.diffs` entry when it carries a large whole-file `(old_text, new_text)` pair.
 * Newly created files (`!old_text`), small snippets, and already-patched diffs are returned untouched.
 */
export function compactToolDiffEntry(entry: ToolDiffEntry): ToolDiffEntry {
  const oldText = entry.old_text;
  const newText = entry.new_text;
  if (!oldText || isUnifiedDiffPatch(oldText, newText)) {
    return entry;
  }
  if (oldText.length + newText.length <= COMPACT_DIFF_MIN_BYTES) {
    return entry;
  }
  const patch = getCachedPatch(oldText, newText, entry.path);
  if (patch === null) return entry;
  return { path: entry.path, new_text: patch };
}

/** Compacts all eligible entries in a `ToolItem.diffs` array, returning the original array if nothing changed. */
export function compactToolDiffs(diffs: readonly ToolDiffEntry[] | undefined): ToolDiffEntry[] | undefined {
  if (!diffs || diffs.length === 0) return undefined;
  let changed = false;
  const out = diffs.map((entry) => {
    const compacted = compactToolDiffEntry(entry);
    if (compacted !== entry) changed = true;
    return compacted;
  });
  return changed ? out : (diffs as ToolDiffEntry[]);
}

/** Test helper to reset the diff compaction cache. */
export function clearCompactDiffCache(): void {
  patchCache.clear();
  patchCacheEntries = 0;
}
