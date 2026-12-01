import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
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
