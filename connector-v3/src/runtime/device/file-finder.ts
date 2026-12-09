// "@ file" completion for the composer (spec: aa.v3.Device/fs_find_files), after Claude Code's own `@` typeahead:
//   - candidates are the files of the conversation's directory: `git ls-files -co --exclude-standard` (tracked plus
//     untracked, .gitignore respected) or, outside a repository, a bounded walk; every ancestor folder is a candidate
//     too ("src/utils/");
//   - the list is cached per directory and refreshed in the background once it is a few seconds old, so typing never
//     waits for git after the first keystroke;
//   - ranking is fzf-style: matched characters score, word/path boundaries, camelCase humps and runs score more, gaps
//     cost, shorter paths win ties, and a match inside the file name beats one spread over the folders; any uppercase
//     letter in the query makes it case-sensitive;
//   - a query that looks like a path ("./", "../", "~/", "/abs", "C:\") lists that folder instead (drill-in completion).
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";

import {
  FS_SEARCH_SKIP_DIRS,
  isNotGitRepo,
  requireDirectory,
  resolveUserPath,
  runGit,
  DeviceOpsError,
} from "./device-ops.js";

export interface FileMatch {
  /** As the user would type it after "@": relative to the root with "/" separators (or as typed in path mode); folders end in "/". */
  path: string;
  abs_path: string;
  is_dir: boolean;
}

export type FileFindSource = "git" | "walk" | "dir";

export interface FsFindFilesResult {
  root: string;
  source: FileFindSource;
  entries: FileMatch[];
  /** The candidate list hit a size cap, so some files may be missing. */
  truncated: boolean;
}

export interface FsFindFilesOptions {
  maxResults?: number;
}

export const FIND_FILES_DEFAULT_RESULTS = 15;
export const FIND_FILES_MAX_RESULTS = 100;

const INDEX_MAX_FILES = 200_000;
const GIT_LS_FILES_MAX_BYTES = 64 * 1024 * 1024;
const WALK_MAX_ENTRIES = 50_000;
const WALK_MAX_DEPTH = 16;
const GIT_INDEX_FRESH_MS = 5_000;
const WALK_INDEX_FRESH_MS = 30_000;
const INDEX_CACHE_LIMIT = 8;
const PATH_MODE_MAX_LISTED = 5_000;
/** Version-control folders are never candidates, even in a walk that otherwise shows hidden entries. */
const WALK_SKIP_DIRS: ReadonlySet<string> = new Set([...FS_SEARCH_SKIP_DIRS, ".hg", ".svn", ".bzr", ".jj", ".sl"]);

// ── Fuzzy scoring (fzf / nucleo style) ───────────────────────────────────────────────────────────────────────────

const SCORE_MATCH = 16;
const BONUS_BOUNDARY = 8;
const BONUS_CAMEL = 6;
const BONUS_CONSECUTIVE = 4;
const PENALTY_GAP_START = 3;
const PENALTY_GAP_EXTENSION = 1;
const BONUS_BASENAME = 16;
const MAX_START_CANDIDATES = 8;

function isBoundaryChar(c: string | undefined): boolean {
  return c === "/" || c === "\\" || c === "-" || c === "_" || c === "." || c === " ";
}

function isLower(c: string | undefined): boolean {
  return c !== undefined && c !== c.toUpperCase() && c === c.toLowerCase();
}

function isUpper(c: string | undefined): boolean {
  return c !== undefined && c !== c.toLowerCase() && c === c.toUpperCase();
}

function positionBonus(target: string, i: number): number {
  if (i === 0) return BONUS_BOUNDARY;
  const prev = target[i - 1];
  if (isBoundaryChar(prev)) return BONUS_BOUNDARY;
  if (isLower(prev) && isUpper(target[i])) return BONUS_CAMEL;
  return 0;
}

/** Greedy left-to-right match of `q` in `t` from `start`; the matched positions or null. */
function greedyFrom(q: string, t: string, start: number): number[] | null {
  const positions: number[] = [];
  let from = start;
  for (let k = 0; k < q.length; k++) {
    const at = t.indexOf(q[k]!, from);
    if (at < 0) return null;
    positions.push(at);
    from = at + 1;
  }
  return positions;
}

function scorePositions(target: string, positions: readonly number[]): number {
  let score = 0;
  let prev = -1;
  for (let k = 0; k < positions.length; k++) {
    const at = positions[k]!;
    let s = SCORE_MATCH + positionBonus(target, at);
    if (k === 0) s += positionBonus(target, at); // the first character counts its boundary twice (fzf)
    if (prev >= 0) {
      const gap = at - prev - 1;
      if (gap === 0) s += BONUS_CONSECUTIVE;
      else s -= PENALTY_GAP_START + (gap - 1) * PENALTY_GAP_EXTENSION;
    }
    score += s;
    prev = at;
  }
  return score;
}

/**
 * Score `target` against `query` (higher is better), or null when the query is not a subsequence of it. Tries the
 * leftmost start and every boundary start of the first character, keeping the best.
 */
export function fuzzyScore(query: string, target: string): number | null {
  if (!query) return 0;
  const caseSensitive = query !== query.toLowerCase();
  const q = caseSensitive ? query : query.toLowerCase();
  const t = caseSensitive ? target : target.toLowerCase();
  const leftmost = greedyFrom(q, t, 0);
  if (!leftmost) return null;
  let best = scorePositions(target, leftmost);
  const first = q[0]!;
  let tried = 0;
  for (let i = t.indexOf(first, leftmost[0]! + 1); i >= 0 && tried < MAX_START_CANDIDATES; i = t.indexOf(first, i + 1)) {
    if (positionBonus(target, i) === 0) continue;
    tried += 1;
    const positions = greedyFrom(q, t, i);
    if (!positions) break; // later starts cannot match either
    best = Math.max(best, scorePositions(target, positions));
  }
  return best;
}

/** The score of one candidate path ("src/app.ts", or "src/" for a folder), or null when it does not match. */
export function scoreCandidate(query: string, candidate: string): number | null {
  const whole = fuzzyScore(query, candidate);
  if (whole === null) return null;
  let score = whole;
  if (!query.includes("/")) {
    const trimmed = candidate.endsWith("/") ? candidate.slice(0, -1) : candidate;
    const base = trimmed.slice(trimmed.lastIndexOf("/") + 1);
    const inName = base === candidate ? whole : fuzzyScore(query, base);
    if (inName !== null) score = Math.max(score, inName + BONUS_BASENAME);
  }
  return score + Math.max(0, 32 - candidate.length / 4);
}

/** The best `limit` candidates for `query`: score, then shorter, then alphabetical. */
export function rankCandidates(query: string, candidates: readonly string[], limit: number): string[] {
  const top: { path: string; score: number }[] = [];
  const worse = (a: { path: string; score: number }, b: { path: string; score: number }) =>
    a.score !== b.score
      ? a.score < b.score
      : a.path.length !== b.path.length
        ? a.path.length > b.path.length
        : a.path > b.path;
  for (const candidate of candidates) {
    const score = scoreCandidate(query, candidate);
    if (score === null) continue;
    const item = { path: candidate, score };
    if (top.length >= limit && !worse(top[top.length - 1]!, item)) continue;
    let lo = 0;
    let hi = top.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (worse(top[mid]!, item)) hi = mid;
      else lo = mid + 1;
    }
    top.splice(lo, 0, item);
    if (top.length > limit) top.pop();
  }
  return top.map((x) => x.path);
}

// ── Candidate index ──────────────────────────────────────────────────────────────────────────────────────────────

interface FileIndex {
  root: string;
  source: "git" | "walk";
  /** Relative "/"-separated paths; folders end in "/". */
  paths: string[];
  truncated: boolean;
  builtAt: number;
}

interface IndexSlot {
  index?: FileIndex;
  building?: Promise<FileIndex>;
}

const indexCache = new Map<string, IndexSlot>();

/** Forget every cached candidate list (tests; nothing else needs to). */
export function clearFileIndexCache(): void {
  indexCache.clear();
}

async function listGitFiles(root: string): Promise<{ files: string[]; truncated: boolean } | null> {
  let run;
  try {
    run = await runGit(root, ["ls-files", "-z", "-co", "--exclude-standard"], GIT_LS_FILES_MAX_BYTES);
  } catch (err) {
    if (err instanceof DeviceOpsError && err.code === "git_unavailable") return null;
    throw err;
  }
  if (isNotGitRepo(run) || run.code !== 0) return null;
  const parts = run.stdout.toString("utf8").split("\0");
  // A capped read ends mid-path: drop the partial last record.
  if (run.truncated) parts.pop();
  const files = parts.filter((p) => p.length > 0);
  const truncated = run.truncated || files.length > INDEX_MAX_FILES;
  return { files: truncated ? files.slice(0, INDEX_MAX_FILES) : files, truncated };
}

async function walkFiles(root: string): Promise<{ files: string[]; dirs: string[]; truncated: boolean }> {
  const files: string[] = [];
  const dirs: string[] = [];
  let seen = 0;
  let truncated = false;
  const queue: { abs: string; rel: string; depth: number }[] = [{ abs: root, rel: "", depth: 0 }];
  for (let head = 0; head < queue.length && !truncated; head++) {
    const { abs, rel, depth } = queue[head]!;
    let dirents: Dirent[];
    try {
      dirents = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      if (seen >= WALK_MAX_ENTRIES) {
        truncated = true;
        break;
      }
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (WALK_SKIP_DIRS.has(d.name)) continue;
        seen += 1;
        dirs.push(`${childRel}/`);
        if (depth < WALK_MAX_DEPTH) queue.push({ abs: path.join(abs, d.name), rel: childRel, depth: depth + 1 });
      } else {
        seen += 1;
        files.push(childRel);
      }
    }
  }
  return { files, dirs, truncated };
}

/** Every folder above the given files, as "a/", "a/b/". */
function ancestorDirs(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    let slash = file.indexOf("/");
    while (slash > 0) {
      dirs.add(file.slice(0, slash + 1));
      slash = file.indexOf("/", slash + 1);
    }
  }
  return [...dirs];
}

async function buildIndex(root: string): Promise<FileIndex> {
  const git = await listGitFiles(root);
  if (git) {
    return {
      root,
      source: "git",
      paths: [...ancestorDirs(git.files), ...git.files],
      truncated: git.truncated,
      builtAt: Date.now(),
    };
  }
  const walked = await walkFiles(root);
  return {
    root,
    source: "walk",
    paths: [...walked.dirs, ...walked.files],
    truncated: walked.truncated,
    builtAt: Date.now(),
  };
}

function startBuild(root: string, slot: IndexSlot): Promise<FileIndex> {
  const building = buildIndex(root)
    .then((index) => {
      slot.index = index;
      return index;
    })
    .finally(() => {
      if (slot.building === building) slot.building = undefined;
    });
  slot.building = building;
  // A background refresh nobody awaits must not surface as an unhandled rejection.
  building.catch(() => undefined);
  return building;
}

/** The cached list for `root` (stale-while-revalidate after the first build). */
async function getIndex(root: string): Promise<FileIndex> {
  let slot = indexCache.get(root);
  if (slot) {
    indexCache.delete(root); // re-insert: most recently used last
  } else {
    slot = {};
  }
  indexCache.set(root, slot);
  while (indexCache.size > INDEX_CACHE_LIMIT) {
    const oldest = indexCache.keys().next().value;
    if (oldest === undefined) break;
    indexCache.delete(oldest);
  }
  const index = slot.index;
  if (index) {
    const freshFor = index.source === "git" ? GIT_INDEX_FRESH_MS : WALK_INDEX_FRESH_MS;
    if (Date.now() - index.builtAt > freshFor && !slot.building) startBuild(root, slot);
    return index;
  }
  return slot.building ?? startBuild(root, slot);
}

// ── Queries ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** A query that names a folder to drill into rather than something to fuzzy-find. */
export function isPathLikeQuery(query: string): boolean {
  return (
    query === "~" ||
    query === "." ||
    query === ".." ||
    query.startsWith("/") ||
    query.startsWith("~/") ||
    query.startsWith("./") ||
    query.startsWith("../") ||
    query.startsWith("~\\") ||
    query.startsWith(".\\") ||
    query.startsWith("..\\") ||
    /^[A-Za-z]:[\\/]/.test(query)
  );
}

async function listForPathQuery(root: string, query: string, limit: number): Promise<FileMatch[]> {
  const cut = Math.max(query.lastIndexOf("/"), query.lastIndexOf("\\"));
  const typedDir = cut >= 0 ? query.slice(0, cut + 1) : `${query}/`;
  const prefix = cut >= 0 ? query.slice(cut + 1) : "";
  const dir = typedDir.startsWith("~") ? resolveUserPath(typedDir) : path.resolve(root, typedDir);
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const caseSensitive = prefix !== prefix.toLowerCase();
  const wanted = caseSensitive ? prefix : prefix.toLowerCase();
  const showHidden = prefix.startsWith(".");
  const picked: { name: string; isDir: boolean }[] = [];
  for (const d of dirents.slice(0, PATH_MODE_MAX_LISTED)) {
    if (!showHidden && d.name.startsWith(".")) continue;
    const name = caseSensitive ? d.name : d.name.toLowerCase();
    if (!name.startsWith(wanted)) continue;
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) {
      isDir = await fs
        .stat(path.join(dir, d.name))
        .then((s) => s.isDirectory())
        .catch(() => false);
    }
    picked.push({ name: d.name, isDir });
  }
  picked.sort((a, b) =>
    a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
  return picked.slice(0, limit).map((p) => ({
    path: `${typedDir}${p.name}${p.isDir ? "/" : ""}`,
    abs_path: path.join(dir, p.name),
    is_dir: p.isDir,
  }));
}

function toMatch(root: string, rel: string): FileMatch {
  const isDir = rel.endsWith("/");
  const bare = isDir ? rel.slice(0, -1) : rel;
  return { path: rel, abs_path: path.join(root, ...bare.split("/")), is_dir: isDir };
}

/**
 * Files and folders under `cwd` for an "@" mention: fuzzy-ranked paths for a plain query, the top level of `cwd` for an
 * empty one, and a folder listing for a path-like one ("./src/", "~/", "/etc/").
 */
export async function fsFindFiles(
  cwd: string,
  query: string,
  opts: FsFindFilesOptions = {},
): Promise<FsFindFilesResult> {
  const limit = Math.min(opts.maxResults ?? FIND_FILES_DEFAULT_RESULTS, FIND_FILES_MAX_RESULTS);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new DeviceOpsError("invalid_argument", "maxResults must be a positive integer");
  }
  const root = await requireDirectory(cwd);
  const q = query.trim();

  if (isPathLikeQuery(q)) {
    return { root, source: "dir", entries: await listForPathQuery(root, q, limit), truncated: false };
  }

  const index = await getIndex(root);
  const normalized = q.replace(/\\/g, "/");
  let picked: string[];
  if (!normalized || (normalized.endsWith("/") && index.paths.includes(normalized))) {
    // Just "@" lists the top level; a picked folder ("@src/utils/") lists what is directly inside it. Folders first.
    picked = index.paths
      .filter((p) => {
        if (normalized && (!p.startsWith(normalized) || p === normalized)) return false;
        const rest = p.slice(normalized.length);
        const slash = rest.indexOf("/");
        return slash < 0 || slash === rest.length - 1;
      })
      .sort((a, b) => {
        const ad = a.endsWith("/");
        const bd = b.endsWith("/");
        return ad !== bd ? (ad ? -1 : 1) : a.localeCompare(b, undefined, { sensitivity: "base" });
      })
      .slice(0, limit);
  } else {
    picked = rankCandidates(normalized, index.paths, limit);
  }
  return {
    root,
    source: index.source,
    entries: picked.map((rel) => toMatch(root, rel)),
    truncated: index.truncated,
  };
}
