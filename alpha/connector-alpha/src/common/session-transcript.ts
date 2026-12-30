import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR_CACHE_TTL_MS = 30_000;

export interface SessionTranscriptLookup {
  /** Last-write time of the session's local transcript file, if it exists. */
  mtimeMs(sessionId: string): number | undefined;
}

function expandHome(pattern: string): string {
  if (pattern === "~") return os.homedir();
  if (pattern.startsWith("~/") || pattern.startsWith("~\\")) return path.join(os.homedir(), pattern.slice(2));
  return pattern;
}

function segmentMatcher(segment: string): (name: string) => boolean {
  if (!segment.includes("*")) return (name) => name === segment;
  const escaped = segment.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*");
  const re = new RegExp(`^${escaped}$`, "u");
  return (name) => re.test(name);
}

function expandPatternDirectories(pattern: string): string[] {
  const normalized = path.normalize(expandHome(pattern).replace(/[\\/]+/gu, path.sep));
  const parsed = path.parse(normalized);
  const root = parsed.root || path.sep;
  const segments = normalized.slice(root.length).split(path.sep).filter(Boolean);
  let current: string[] = [root];
  for (const segment of segments) {
    if (!segment.includes("*")) {
      current = current
        .map((base) => path.join(base, segment))
        .filter((candidate) => {
          try {
            return fs.statSync(candidate).isDirectory();
          } catch {
            return false;
          }
        });
      continue;
    }
    const matches = segmentMatcher(segment);
    const next: string[] = [];
    for (const base of current) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(base, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory() && matches(entry.name)) next.push(path.join(base, entry.name));
      }
    }
    current = next;
  }
  return current.filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * Resolve `<sessionId>.jsonl` transcripts inside local directories matching `patterns`.
 * Wildcards are supported per path segment (e.g. `~/.codebuddy/projects/*`). Used for ACP
 * agents without `session/list` so AA can still refresh timestamps / detect external edits.
 */
export function createSessionTranscriptLookup(
  patterns: readonly string[],
  options: { now?: () => number } = {},
): SessionTranscriptLookup {
  const now = options.now ?? Date.now;
  const validPatterns = patterns.map((p) => p.trim()).filter(Boolean);
  let dirs: string[] = [];
  let dirsExpireAt = 0;
  const resolvedPaths = new Map<string, string>();

  const directories = (): string[] => {
    const t = now();
    if (t < dirsExpireAt) return dirs;
    const next = new Set<string>();
    for (const pattern of validPatterns) {
      for (const dir of expandPatternDirectories(pattern)) next.add(dir);
    }
    dirs = [...next];
    dirsExpireAt = t + DIR_CACHE_TTL_MS;
    return dirs;
  };

  const mtimeOf = (filePath: string): number | undefined => {
    try {
      const st = fs.statSync(filePath);
      return st.isFile() ? st.mtimeMs : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    mtimeMs(sessionId: string): number | undefined {
      if (!sessionId || sessionId === "." || sessionId === ".." || /[\\/]/u.test(sessionId)) return undefined;
      const cached = resolvedPaths.get(sessionId);
      if (cached) {
        const mtime = mtimeOf(cached);
        if (mtime !== undefined) return mtime;
        resolvedPaths.delete(sessionId);
      }
      const fileName = `${sessionId}.jsonl`;
      for (const dir of directories()) {
        const candidate = path.join(dir, fileName);
        const mtime = mtimeOf(candidate);
        if (mtime !== undefined) {
          resolvedPaths.set(sessionId, candidate);
          return mtime;
        }
      }
      return undefined;
    },
  };
}
