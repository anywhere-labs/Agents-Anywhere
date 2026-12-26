// Live filtering for the folder picker's path box: split what the user typed into "directory to browse" + "name
// query", then rank that directory's folders against the query in five tiers (exact, prefix, word start, substring,
// in-order characters). Pure helpers so the dialog stays thin and the ranking is unit-tested.

export type DirMatchTier = 0 | 1 | 2 | 3 | 4

/** What the dialog should do with the current input. */
export type TypedPathFilter =
  | { kind: "all" }
  | { kind: "filter"; query: string }
  | { kind: "load"; dir: string; query: string }

function isSeparator(ch: string | undefined): boolean {
  return ch === "/" || ch === "\\"
}

/** Splits at the last `/` or `\`: `/Users/mt/pro` -> `{ dir: "/Users/mt", query: "pro" }`. `dir` is null without a
 *  separator (the text only filters the folder on screen). Roots keep their separator (`/`, `C:\`). */
export function splitTypedPath(typed: string): { dir: string | null; query: string } {
  let idx = -1
  for (let i = typed.length - 1; i >= 0; i--) {
    if (isSeparator(typed[i])) {
      idx = i
      break
    }
  }
  if (idx < 0) return { dir: null, query: typed }
  const query = typed.slice(idx + 1)
  let head = typed.slice(0, idx)
  // Collapse repeated separators before the split point (`/Users//pro`).
  while (head.length > 0 && isSeparator(head[head.length - 1])) head = head.slice(0, -1)
  let dir: string
  if (head === "") dir = typed[idx]
  else if (/^[A-Za-z]:$/.test(head)) dir = `${head}${typed[idx]}`
  else dir = head
  return { dir, query }
}

function normalizeDir(path: string): string {
  let p = path.trim()
  while (p.length > 1 && isSeparator(p[p.length - 1]) && !/^[A-Za-z]:[\\/]$/.test(p)) p = p.slice(0, -1)
  if (/^[A-Za-z]:/.test(p)) return p.replace(/\//g, "\\").toLowerCase()
  return p
}

/** Same directory, ignoring trailing separators; Windows paths compare case-insensitively with either separator. */
export function sameDirPath(a: string, b: string): boolean {
  return normalizeDir(a) === normalizeDir(b)
}

/** Decides between showing everything, filtering the current listing, or loading another directory first.
 *  `requestedDir` is the raw path the current listing was asked for (e.g. `~`), so `~/pro` doesn't reload forever. */
export function resolveTypedFilter(
  typed: string,
  listingPath: string | null | undefined,
  requestedDir?: string | null
): TypedPathFilter {
  const text = typed.trim()
  if (!listingPath || text === "") return { kind: "all" }
  const isCurrent = (p: string) => sameDirPath(p, listingPath) || Boolean(requestedDir && sameDirPath(p, requestedDir))
  if (isCurrent(text)) return { kind: "all" }
  const { dir, query } = splitTypedPath(text)
  if (dir === null || isCurrent(dir)) return query ? { kind: "filter", query } : { kind: "all" }
  return { kind: "load", dir, query }
}

function isWordStart(name: string, i: number): boolean {
  if (i === 0) return true
  const prev = name[i - 1]
  const cur = name[i]
  if (prev === "-" || prev === "_" || prev === "." || prev === " ") return true
  // camelCase boundary: `myAndroid` -> `Android`.
  return /[a-z0-9]/.test(prev) && /[A-Z]/.test(cur)
}

/** Case-insensitive match of a folder name against the query; null when it doesn't match at all. Lower tier and
 *  earlier `pos` rank first. */
export function matchDirName(name: string, query: string): { tier: DirMatchTier; pos: number } | null {
  const q = query.toLowerCase()
  if (!q) return { tier: 0, pos: 0 }
  const n = name.toLowerCase()
  if (n === q) return { tier: 0, pos: 0 }
  if (n.startsWith(q)) return { tier: 1, pos: 0 }
  for (let i = 1; i <= n.length - q.length; i++) {
    if (isWordStart(name, i) && n.startsWith(q, i)) return { tier: 2, pos: i }
  }
  const sub = n.indexOf(q)
  if (sub >= 0) return { tier: 3, pos: sub }
  let first = -1
  let qi = 0
  for (let i = 0; i < n.length && qi < q.length; i++) {
    if (n[i] === q[qi]) {
      if (first < 0) first = i
      qi++
    }
  }
  return qi === q.length ? { tier: 4, pos: first } : null
}

/** Keeps only matching folders, ordered by tier, match position, shorter name, then name. Empty query keeps all. */
export function rankDirEntries<T extends { name: string }>(entries: readonly T[], query: string): T[] {
  if (!query) return [...entries]
  const scored: { entry: T; tier: DirMatchTier; pos: number }[] = []
  for (const entry of entries) {
    const m = matchDirName(entry.name, query)
    if (m) scored.push({ entry, ...m })
  }
  scored.sort(
    (a, b) =>
      a.tier - b.tier ||
      a.pos - b.pos ||
      a.entry.name.length - b.entry.name.length ||
      a.entry.name.localeCompare(b.entry.name)
  )
  return scored.map((s) => s.entry)
}

/** The folder whose name is exactly the query (case-sensitive first, else a unique case-insensitive hit). */
export function findExactDirEntry<T extends { name: string }>(entries: readonly T[], query: string): T | null {
  if (!query) return null
  const exact = entries.find((e) => e.name === query)
  if (exact) return exact
  const lower = query.toLowerCase()
  const loose = entries.filter((e) => e.name.toLowerCase() === lower)
  return loose.length === 1 ? loose[0] : null
}
