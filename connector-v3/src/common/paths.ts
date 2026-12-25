import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_APP_CHANNEL,
  getChannelProfile,
  resolveChannel,
  type ResolveChannelOptions,
} from "./channel.js";

const IS_POSIX = process.platform !== "win32";

function sameResolvedPath(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === "win32" ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

export function resolveDataDir(
  explicitDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { alpha?: boolean; channel?: string },
): string {
  if (explicitDir?.trim()) {
    return path.resolve(explicitDir.trim());
  }
  const activeChannel = resolveChannel({
    ...(opts?.alpha !== undefined ? { alpha: opts.alpha } : {}),
    ...(opts?.channel !== undefined ? { channel: opts.channel } : {}),
    env,
  });
  if (activeChannel === "alpha" && env.AA_ALPHA_CONNECTOR_DATA_DIR?.trim()) {
    return path.resolve(env.AA_ALPHA_CONNECTOR_DATA_DIR.trim());
  }
  const envDir = env.AA_CONNECTOR_DATA_DIR?.trim();
  if (envDir) {
    const oppositeChannel = activeChannel === "alpha" ? "release" : "alpha";
    const oppositeDefaultDir = path.join(
      os.homedir(),
      getChannelProfile(oppositeChannel).dotDirName,
      "connector-v3",
    );
    if (!sameResolvedPath(envDir, oppositeDefaultDir)) {
      return path.resolve(envDir);
    }
  }
  const profile = getChannelProfile(activeChannel);
  return path.join(os.homedir(), profile.dotDirName, "connector-v3");
}

export function ensureSecureDirSync(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (IS_POSIX) {
    chmodSync(dirPath, 0o700);
  }
}

export function setSecureFileModeSync(filePath: string, mode = 0o600): void {
  if (IS_POSIX) {
    chmodSync(filePath, mode);
  }
}

export function writeAtomicFileSync(
  filePath: string,
  data: string | Uint8Array,
  mode = 0o600,
): void {
  ensureSecureDirSync(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${randomBytes(8).toString("hex")}`;
  const fd = openSync(tmpPath, "wx", mode);
  try {
    const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    writeSync(fd, buffer);
    fsyncSync(fd);
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore close failure
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
  closeSync(fd);
  setSecureFileModeSync(tmpPath, mode);
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

const WINDOWS_DRIVE_ONLY_RE = /^[A-Za-z]:$/;
const WINDOWS_DRIVE_PREFIX_RE = /^([A-Za-z]):([\\/])/;
const WINDOWS_URI_DRIVE_RE = /^[\\/]([A-Za-z]:(?:[\\/]|$).*)$/;

export function normalizeProjectCwd(cwd: string, platform: NodeJS.Platform = process.platform): string {
  let input = cwd.trim();
  if (platform === "win32") {
    const uriDrive = WINDOWS_URI_DRIVE_RE.exec(input);
    if (uriDrive) {
      input = uriDrive[1]!;
    }
    if (WINDOWS_DRIVE_ONLY_RE.test(input)) {
      input = `${input[0]!.toUpperCase()}:\\`;
    } else {
      const m = WINDOWS_DRIVE_PREFIX_RE.exec(input);
      if (m) input = `${m[1]!.toUpperCase()}:${m[2]}${input.slice(3)}`;
    }
  }
  const pathImpl = platform === "win32" ? path.win32 : path;
  const resolved = pathImpl.resolve(input);
  const root = pathImpl.parse(resolved).root;
  let normalized = resolved;
  if (normalized.length > root.length && (normalized.endsWith("/") || normalized.endsWith("\\"))) {
    normalized = normalized.slice(0, -1);
  }
  if (platform === "win32") {
    const m = WINDOWS_DRIVE_PREFIX_RE.exec(normalized);
    if (m) normalized = `${m[1]!.toUpperCase()}:${m[2]}${normalized.slice(3)}`;
  }
  return normalized;
}

/**
 * Canonicalize a filesystem path using `realpathSync` on the path or its deepest existing ancestor,
 * ensuring symlinks (including macOS `/tmp` -> `/private/tmp` and symlinked workspaces) resolve consistently.
 */
export function canonicalizePath(targetPath: string): string {
  const normalized = normalizeProjectCwd(targetPath);
  try {
    return normalizeProjectCwd(realpathSync(normalized));
  } catch {
    // Resolve the deepest existing ancestor so macOS /tmp -> /private/tmp stays consistent even before creation.
    const trailing: string[] = [];
    let current = normalized;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return normalized;
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        const real = realpathSync(current);
        return normalizeProjectCwd(path.join(real, ...trailing));
      } catch {
        // continue walking up
      }
    }
  }
}

/**
 * Root directory for Agents Anywhere's own temporary (no-project) conversation workspaces:
 * - Default production `dataDir` (`~/.agents-anywhere/connector-v3`) -> `~/.agents-anywhere/workspaces`
 * - Custom / isolated `dataDir` (e.g. `/tmp/aa-e2e-...`) -> `<dataDir>/workspaces`
 */
export function resolveScratchWorkspacesDir(dataDir: string): string {
  const canonical = canonicalizePath(dataDir);
  if (path.basename(canonical) === "connector-v3") {
    return normalizeProjectCwd(path.join(path.dirname(canonical), "workspaces"));
  }
  return normalizeProjectCwd(path.join(canonical, "workspaces"));
}

/** Create and return a fresh isolated working directory for a no-project temporary conversation. */
export function allocateScratchWorkspaceSync(dataDir: string, now: () => number = Date.now): string {
  const root = resolveScratchWorkspacesDir(dataDir);
  const d = new Date(now());
  const dateFolder = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const dir = path.join(root, dateFolder, randomBytes(4).toString("hex"));
  ensureSecureDirSync(dir);
  return canonicalizePath(dir);
}

/**
 * Resolve a configured scratch subdirectory (`~/...` or absolute path).
 * Rejects empty strings, filesystem root (`/`), and the home directory itself (`~`) so real projects are never
 * accidentally swallowed into temporary conversations.
 */
export function resolveScratchDir(raw: string, homeDir: string = os.homedir()): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new RangeError("Scratch directory path cannot be empty");
  }
  const expanded = trimmed.replace(/^~(?=$|[\\/])/u, () => homeDir);
  const resolved = canonicalizePath(expanded);
  const root = normalizeProjectCwd(path.parse(resolved).root);
  const canonicalHome = canonicalizePath(homeDir);
  const normalizedHome = normalizeProjectCwd(homeDir);
  const cmp = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (cmp(resolved, root) || cmp(resolved, canonicalHome) || cmp(resolved, normalizedHome)) {
    throw new RangeError("Scratch directory must be a subdirectory, not root or home directory");
  }
  return resolved;
}

function normalizeComparisonPath(p: string): string {
  const replaced = p.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  const macNormalized = replaced.replace(/^\/private\/(tmp|var)(?=\/|$)/, "/$1");
  return process.platform === "win32" ? macNormalized.toLowerCase() : macNormalized;
}

/** Boundary-safe containment check: true if `targetPath` equals `parentDir` or sits inside it. */
export function isPathWithinDir(targetPath: string, parentDir: string): boolean {
  const target = normalizeComparisonPath(targetPath);
  const parent = normalizeComparisonPath(parentDir);
  if (!target || !parent || parent === "/") return false;
  return target === parent || target.startsWith(`${parent}/`);
}

const WORKTREE_PATH_RE = /^(.*)\/\.[a-z0-9-]+\/worktrees\/[^/]+(?:\/.*)?$/i;

/** True when `cwd` sits inside an agent git worktree such as `<repo>/.claude/worktrees/<name>`. */
export function isWorktreeCwd(cwd: string): boolean {
  return /(?:^|\/)\.[a-z0-9-]+\/worktrees(?:\/|$)/i.test(cwd.replace(/\\/g, "/"));
}

/** Rewrite agent worktree paths (`<repo>/.claude/worktrees/<name>`) back to `<repo>`, preserving drive/separator style. */
export function rewriteWorktreeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  const slash = trimmed.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  const match = WORKTREE_PATH_RE.exec(slash);
  if (match?.[1]) {
    const useBackslash = /^[A-Za-z]:\\/.test(trimmed) && !trimmed.includes("/");
    return useBackslash ? match[1].replace(/\//g, "\\") : match[1];
  }
  if (trimmed === "/" || /^[A-Za-z]:[\\/]?$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

/**
 * True when `cwd` sits inside any OS temp directory (`os.tmpdir()`, POSIX `/tmp`, `/var/tmp`,
 * macOS `/private/var/folders`, or Windows `%TEMP%` under `AppData\Local\Temp`).
 */
export function isTempCwd(cwd: string): boolean {
  const trimmed = cwd.trim();
  if (!trimmed) return true;
  if (isPathWithinDir(trimmed, os.tmpdir())) return true;
  const norm = normalizeComparisonPath(trimmed);
  if (!norm || norm === "/") return true;
  return (
    norm === "/tmp" ||
    norm.startsWith("/tmp/") ||
    norm === "/var/tmp" ||
    norm.startsWith("/var/tmp/") ||
    norm === "/var/folders" ||
    norm.startsWith("/var/folders/") ||
    /\/appdata\/local\/temp(?:\/|$)/i.test(norm)
  );
}

/**
 * Single source of truth for classifying any `cwd` into its canonical project path or `null` (temporary/scratch).
 */
export function resolveCanonicalProjectCwd(
  cwd: string,
  options: { scratchRoot?: string; agentScratchDirs?: readonly string[] } = {},
): string | null {
  const trimmed = cwd.trim();
  if (!trimmed) return null;
  const project = rewriteWorktreeCwd(trimmed);
  if (!project) return null;
  if (
    options.scratchRoot &&
    (isPathWithinDir(trimmed, options.scratchRoot) || isPathWithinDir(project, options.scratchRoot))
  ) {
    return null;
  }
  if (isTempCwd(trimmed) || isTempCwd(project)) return null;
  if (
    options.agentScratchDirs?.some((dir) => isPathWithinDir(trimmed, dir) || isPathWithinDir(project, dir))
  ) {
    return null;
  }
  return canonicalizePath(project);
}

export const DEFAULT_CLOUD_SERVER_URL = getChannelProfile(DEFAULT_APP_CHANNEL).defaultCloudServerUrl;

export function resolveDefaultCloudServerUrl(opts?: ResolveChannelOptions): string {
  return getChannelProfile(resolveChannel(opts)).defaultCloudServerUrl;
}

const OFFICIAL_CLOUD_HOSTS = new Set([
  "v3.agents-anywhere.com",
  "alpha.agents-anywhere.com",
  "agents-anywhere.com",
]);

export function canonicalizeServerUrl(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

/**
 * Normalizes a human-supplied `--server` URL:
 * - Bare hostnames (`v3.agents-anywhere.com`, `aa.company.com`) get `https://` (`http://` for loopback).
 * - Official cloud hosts without a path automatically resolve to `/api/control`.
 * - Explicit paths (e.g. `https://my.host/api/control`, `https://aa.example.test`) are preserved verbatim.
 */
export function normalizeCliServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed);
  const candidate = hasScheme
    ? trimmed
    : /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/iu.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    const host = parsed.host.toLowerCase();
    if (cleanPath === "" && OFFICIAL_CLOUD_HOSTS.has(parsed.hostname.toLowerCase())) {
      return `${parsed.protocol.toLowerCase()}//${host}/api/control`;
    }
    return `${parsed.protocol.toLowerCase()}//${host}${cleanPath}`;
  } catch {
    return canonicalizeServerUrl(trimmed);
  }
}

/**
 * If `serverUrl` is a bare origin (`https://my.host` with no path), returns `${origin}/api/control`
 * as a secondary probe candidate for self-hosted reverse-proxied deployments; otherwise `null`.
 */
export function bareOriginControlFallback(serverUrl: string): string | null {
  try {
    const parsed = new URL(serverUrl);
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    if (cleanPath !== "") return null;
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}/api/control`;
  } catch {
    return null;
  }
}

/** Strips `/api/control` suffix when showing a server URL to a human. */
export function displayServerUrl(serverUrl: string): string {
  return serverUrl.replace(/\/api\/control\/?$/iu, "");
}

export function computeProfileId(serverUrl: string, userId: string): string {
  const canonicalUrl = canonicalizeServerUrl(serverUrl);
  return createHash("sha256").update(`${canonicalUrl}\n${userId.trim()}`, "utf8").digest("hex");
}
