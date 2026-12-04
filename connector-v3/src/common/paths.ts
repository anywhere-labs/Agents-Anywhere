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

const IS_POSIX = process.platform !== "win32";

export function resolveDataDir(explicitDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidate = explicitDir?.trim() || env.AA_CONNECTOR_DATA_DIR?.trim();
  if (candidate) {
    return path.resolve(candidate);
  }
  return path.join(os.homedir(), ".agents-anywhere", "connector-v3");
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
  renameSync(tmpPath, filePath);
}

export function normalizeProjectCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  const root = path.parse(resolved).root;
  if (resolved.length > root.length && (resolved.endsWith("/") || resolved.endsWith("\\"))) {
    return resolved.slice(0, -1);
  }
  return resolved;
}

function canonicalizeIfExists(targetPath: string): string {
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
  const canonical = canonicalizeIfExists(dataDir);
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
  return canonicalizeIfExists(dir);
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
  const resolved = canonicalizeIfExists(expanded);
  const root = normalizeProjectCwd(path.parse(resolved).root);
  const canonicalHome = canonicalizeIfExists(homeDir);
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

export function computeProfileId(serverUrl: string, userId: string): string {
  const canonicalUrl = canonicalizeServerUrl(serverUrl);
  return createHash("sha256").update(`${canonicalUrl}\n${userId.trim()}`, "utf8").digest("hex");
}
