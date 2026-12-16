/**
 * Single-writer data-dir lock (`connector.lock`) and `local-admin.json` discovery publisher
 * guaranteeing at most one Connector `serve` process owns `<dataDir>`.
 *
 * Invariants:
 * - Atomic publish: writes temp JSON with `openSync(..., "wx", 0o600)` + `fsyncSync`, then links via
 *   `linkSync` (falling back to direct `O_EXCL` on filesystems lacking hardlinks).
 * - 5-step contention protocol: live `LocalAdmin/status` probe (1500ms) -> corrupt lock 50ms recheck
 *   -> dead PID reclaim -> cold-start grace poll (10s) -> OS process-table check (`ps`/`tasklist`) to
 *   separate PID reuse from a wedged Connector (`EXIT_LOCK_UNRESPONSIVE = 5`).
 * - TOCTOU-safe reclaim & release: `reclaimStaleLock` re-verifies `instance_nonce` / file stat before
 *   atomic rename+unlink; `release()` only unlinks files whose `instance_nonce` matches itself.
 *
 * Gotchas:
 * - `desktop-v3` and `orches-cli` rely on `local-admin.json` schema and semantic exit codes
 *   (`EXIT_ALREADY_RUNNING = 4`, `EXIT_LOCK_UNRESPONSIVE = 5`).
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { EXIT_ALREADY_RUNNING, EXIT_LOCK_UNRESPONSIVE } from "../common/caller.js";
import {
  ensureSecureDirSync,
  setSecureFileModeSync,
  writeAtomicFileSync,
} from "../common/paths.js";

const execFileAsync = promisify(execFile);

export type LockHostMode = "cli" | "rpc";

export interface ConnectorLockFile {
  v: 1;
  pid: number;
  started_at: string;
  instance_nonce: string;
  mode: LockHostMode;
  connector_version: string;
}

export interface LocalAdminDiscovery {
  v: 1;
  pid: number;
  instance_nonce: string;
  mode: LockHostMode;
  connector_version: string;
  router_url: string;
  http_url?: string;
  admin_token: string;
  data_dir: string;
  updated_at: string;
}

export interface LocalAdminProbeResult {
  pid: number;
  instance_nonce?: string;
  mode?: LockHostMode;
  connector_version?: string;
  router_url?: string;
  data_dir?: string;
}

export type ConnectorLockConflictCode = "already_running" | "lock_held_unresponsive";

export class ConnectorLockError extends Error {
  readonly code: ConnectorLockConflictCode;
  readonly exitCode: number;
  readonly pid?: number;
  readonly mode?: LockHostMode;
  readonly routerUrl?: string;
  readonly dataDir: string;
  readonly connectorVersion?: string;

  constructor(params: {
    code: ConnectorLockConflictCode;
    message: string;
    exitCode: number;
    dataDir: string;
    pid?: number;
    mode?: LockHostMode;
    routerUrl?: string;
    connectorVersion?: string;
  }) {
    super(params.message);
    this.name = "ConnectorLockError";
    this.code = params.code;
    this.exitCode = params.exitCode;
    this.dataDir = params.dataDir;
    this.pid = params.pid;
    this.mode = params.mode;
    this.routerUrl = params.routerUrl;
    this.connectorVersion = params.connectorVersion;
  }

  toStructuredError(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      data_dir: this.dataDir,
      ...(this.pid !== undefined ? { pid: this.pid } : {}),
      ...(this.mode !== undefined ? { mode: this.mode } : {}),
      ...(this.routerUrl !== undefined ? { router_url: this.routerUrl } : {}),
      ...(this.connectorVersion !== undefined ? { connector_version: this.connectorVersion } : {}),
    };
  }
}

export interface AcquireLockOptions {
  dataDir: string;
  mode: LockHostMode;
  connectorVersion: string;
  /** Short-timeout (1.5s) probe against `aa.v3.LocalAdmin/status`. */
  probeLocalAdmin?: (
    discovery: LocalAdminDiscovery,
    timeoutMs: number,
  ) => Promise<LocalAdminProbeResult | null>;
  /** Override OS liveness check in unit tests. */
  isPidAlive?: (pid: number) => boolean;
  /** Inspect OS process table to distinguish PID reuse from a wedged Connector. */
  isConnectorProcess?: (pid: number) => Promise<boolean>;
  startupGraceMs?: number;
  probeTimeoutMs?: number;
  pollIntervalMs?: number;
}

const DEFAULT_STARTUP_GRACE_MS = 10_000;
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_POLL_INTERVAL_MS = 200;

export function lockFilePath(dataDir: string): string {
  return path.join(dataDir, "connector.lock");
}

export function localAdminFilePath(dataDir: string): string {
  return path.join(dataDir, "local-admin.json");
}

export function readLockFile(dataDir: string): ConnectorLockFile | null {
  try {
    const raw = JSON.parse(readFileSync(lockFilePath(dataDir), "utf8")) as Partial<ConnectorLockFile>;
    if (
      raw.v === 1 &&
      typeof raw.pid === "number" &&
      typeof raw.started_at === "string" &&
      typeof raw.instance_nonce === "string"
    ) {
      return raw as ConnectorLockFile;
    }
    return null;
  } catch {
    return null;
  }
}

export function readLocalAdminDiscovery(dataDir: string): LocalAdminDiscovery | null {
  try {
    const raw = JSON.parse(
      readFileSync(localAdminFilePath(dataDir), "utf8"),
    ) as Partial<LocalAdminDiscovery>;
    if (
      raw.v === 1 &&
      typeof raw.router_url === "string" &&
      typeof raw.admin_token === "string" &&
      typeof raw.instance_nonce === "string"
    ) {
      return raw as LocalAdminDiscovery;
    }
    return null;
  } catch {
    return null;
  }
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists under another user.
    return code === "EPERM";
  }
}

export async function defaultIsConnectorProcess(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "tasklist",
        ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        { timeout: 1_500 },
      );
      return /node\.exe|electron\.exe|anywhere-cli|aa-connector/i.test(stdout);
    }
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], {
      timeout: 1_500,
    });
    const cmd = stdout.trim();
    if (!cmd) return false;
    return /anywhere-cli|aa-connector|connector-v3|desktop-entry\.mjs|serve\s+--rpc/i.test(cmd);
  } catch {
    // If inspection fails while PID is alive, err on the safe side and treat as stuck Connector.
    return true;
  }
}

function tryAtomicCreateLock(filePath: string, payload: ConnectorLockFile): boolean {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp.${payload.instance_nonce}`;
  let tmpCreated = false;
  try {
    const fd = openSync(tmpPath, "wx", 0o600);
    tmpCreated = true;
    try {
      writeSync(fd, serialized, undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    setSecureFileModeSync(tmpPath, 0o600);
    linkSync(tmpPath, filePath);
    setSecureFileModeSync(filePath, 0o600);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return false;
    }
    if (
      code === "EXDEV" ||
      code === "EPERM" ||
      code === "ENOSYS" ||
      code === "ENOTSUP" ||
      code === "EROFS"
    ) {
      // Fallback for filesystems that do not support hardlinks (e.g. FAT32/exFAT/network mounts).
      try {
        const fd = openSync(filePath, "wx", 0o600);
        try {
          writeSync(fd, serialized, undefined, "utf8");
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        setSecureFileModeSync(filePath, 0o600);
        return true;
      } catch (fallbackErr) {
        if ((fallbackErr as NodeJS.ErrnoException).code === "EEXIST") {
          return false;
        }
        throw fallbackErr;
      }
    }
    throw err;
  } finally {
    if (tmpCreated) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

interface LockFileSnapshot {
  lock: ConnectorLockFile | null;
  ino?: number;
  mtimeMs?: number;
  size?: number;
}

function readLockSnapshot(dataDir: string): LockFileSnapshot {
  const lPath = lockFilePath(dataDir);
  let st: ReturnType<typeof statSync> | null = null;
  try {
    st = statSync(lPath);
  } catch {
    return { lock: null };
  }
  const lock = readLockFile(dataDir);
  return {
    lock,
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

function reclaimStaleLock(
  dataDir: string,
  filePath: string,
  myNonce: string,
  expected: LockFileSnapshot,
): boolean {
  // Re-verify the lock file still represents the exact stale/corrupt file we inspected
  // so two concurrent reclaimers cannot rename away each other's newly created live lock.
  const current = readLockSnapshot(dataDir);
  if (expected.lock) {
    if (!current.lock || current.lock.instance_nonce !== expected.lock.instance_nonce) {
      return false;
    }
  } else {
    if (current.lock) {
      return false;
    }
    if (
      expected.ino !== undefined &&
      (current.ino !== expected.ino ||
        current.mtimeMs !== expected.mtimeMs ||
        current.size !== expected.size)
    ) {
      return false;
    }
  }

  const stalePath = `${filePath}.stale.${myNonce}`;
  try {
    renameSync(filePath, stalePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
  try {
    unlinkSync(stalePath);
  } catch {
    // ignore cleanup failure
  }
  return true;
}

export class ConnectorLock {
  readonly dataDir: string;
  readonly instanceNonce: string;
  readonly lockPath: string;
  readonly adminPath: string;
  readonly mode: LockHostMode;
  readonly connectorVersion: string;
  private released = false;

  private constructor(params: {
    dataDir: string;
    instanceNonce: string;
    mode: LockHostMode;
    connectorVersion: string;
  }) {
    this.dataDir = params.dataDir;
    this.instanceNonce = params.instanceNonce;
    this.lockPath = lockFilePath(params.dataDir);
    this.adminPath = localAdminFilePath(params.dataDir);
    this.mode = params.mode;
    this.connectorVersion = params.connectorVersion;
  }

  static async acquire(options: AcquireLockOptions): Promise<ConnectorLock> {
    ensureSecureDirSync(options.dataDir);
    const lPath = lockFilePath(options.dataDir);
    const myNonce = randomBytes(16).toString("hex");
    const startupGraceMs = options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
    const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    const isConnectorProcess = options.isConnectorProcess ?? defaultIsConnectorProcess;

    const myPayload: ConnectorLockFile = {
      v: 1,
      pid: process.pid,
      started_at: new Date().toISOString(),
      instance_nonce: myNonce,
      mode: options.mode,
      connector_version: options.connectorVersion,
    };

    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (tryAtomicCreateLock(lPath, myPayload)) {
        return new ConnectorLock({
          dataDir: options.dataDir,
          instanceNonce: myNonce,
          mode: options.mode,
          connectorVersion: options.connectorVersion,
        });
      }

      // Step 2: Prefer live LocalAdmin/status probe before checking PID.
      let existingSnap = readLockSnapshot(options.dataDir);
      let existingLock = existingSnap.lock;
      const discovery = readLocalAdminDiscovery(options.dataDir);
      if (discovery && options.probeLocalAdmin) {
        const probe = await options.probeLocalAdmin(discovery, probeTimeoutMs).catch(() => null);
        if (probe) {
          throw new ConnectorLockError({
            code: "already_running",
            exitCode: EXIT_ALREADY_RUNNING,
            message: `Another Connector is already running (pid ${probe.pid}) for ${options.dataDir}`,
            dataDir: options.dataDir,
            pid: probe.pid,
            mode: probe.mode ?? discovery.mode,
            routerUrl: probe.router_url ?? discovery.router_url,
            connectorVersion: probe.connector_version ?? discovery.connector_version,
          });
        }
      }

      // Unreadable / corrupt lock file: wait briefly once in case an older writer is mid-flush,
      // then reclaim atomically only if the exact same unreadable file is still present.
      if (!existingLock) {
        if (existingSnap.size === 0) {
          await delay(50);
          existingSnap = readLockSnapshot(options.dataDir);
          existingLock = existingSnap.lock;
        }
        if (!existingLock) {
          reclaimStaleLock(options.dataDir, lPath, myNonce, existingSnap);
          continue;
        }
      }

      // Step 3a: Dead PID -> stale lock, reclaim via atomic rename.
      if (!isPidAlive(existingLock.pid)) {
        reclaimStaleLock(options.dataDir, lPath, myNonce, existingSnap);
        continue;
      }

      // Step 3b: Cold-start grace window -> poll for peer's LocalAdmin readiness.
      const startedMs = Date.parse(existingLock.started_at);
      const deadline = Number.isFinite(startedMs) ? startedMs + startupGraceMs : 0;
      while (Date.now() < deadline) {
        await delay(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
        const latestLock = readLockFile(options.dataDir);
        if (!latestLock || latestLock.instance_nonce !== existingLock.instance_nonce) {
          break;
        }
        if (!isPidAlive(latestLock.pid)) {
          break;
        }
        const latestDiscovery = readLocalAdminDiscovery(options.dataDir);
        if (latestDiscovery && options.probeLocalAdmin) {
          const probe = await options
            .probeLocalAdmin(latestDiscovery, probeTimeoutMs)
            .catch(() => null);
          if (probe) {
            throw new ConnectorLockError({
              code: "already_running",
              exitCode: EXIT_ALREADY_RUNNING,
              message: `Another Connector is already running (pid ${probe.pid}) for ${options.dataDir}`,
              dataDir: options.dataDir,
              pid: probe.pid,
              mode: probe.mode ?? latestDiscovery.mode,
              routerUrl: probe.router_url ?? latestDiscovery.router_url,
              connectorVersion: probe.connector_version ?? latestDiscovery.connector_version,
            });
          }
        }
      }

      // Re-check after grace window.
      const postGraceSnap = readLockSnapshot(options.dataDir);
      const postGraceLock = postGraceSnap.lock;
      if (!postGraceLock || !isPidAlive(postGraceLock.pid)) {
        reclaimStaleLock(options.dataDir, lPath, myNonce, postGraceSnap);
        continue;
      }

      // Step 3c: Alive past grace window -> check OS PID reuse vs wedged Connector.
      const stillConnector = await isConnectorProcess(postGraceLock.pid);
      if (!stillConnector) {
        reclaimStaleLock(options.dataDir, lPath, myNonce, postGraceSnap);
        continue;
      }

      throw new ConnectorLockError({
        code: "lock_held_unresponsive",
        exitCode: EXIT_LOCK_UNRESPONSIVE,
        message: `Connector lock is held by unresponsive process pid ${postGraceLock.pid} for ${options.dataDir}`,
        dataDir: options.dataDir,
        pid: postGraceLock.pid,
        mode: postGraceLock.mode,
        connectorVersion: postGraceLock.connector_version,
      });
    }

    throw new ConnectorLockError({
      code: "lock_held_unresponsive",
      exitCode: EXIT_LOCK_UNRESPONSIVE,
      message: `Failed to acquire connector.lock after repeated retries for ${options.dataDir}`,
      dataDir: options.dataDir,
    });
  }

  writeLocalAdminDiscovery(params: {
    routerUrl: string;
    httpUrl?: string;
    adminToken: string;
  }): LocalAdminDiscovery {
    const discovery: LocalAdminDiscovery = {
      v: 1,
      pid: process.pid,
      instance_nonce: this.instanceNonce,
      mode: this.mode,
      connector_version: this.connectorVersion,
      router_url: params.routerUrl,
      ...(params.httpUrl ? { http_url: params.httpUrl } : {}),
      admin_token: params.adminToken,
      data_dir: this.dataDir,
      updated_at: new Date().toISOString(),
    };
    writeAtomicFileSync(this.adminPath, `${JSON.stringify(discovery, null, 2)}\n`, 0o600);
    return discovery;
  }

  release(): void {
    if (this.released) return;
    this.released = true;

    const currentAdmin = readLocalAdminDiscovery(this.dataDir);
    if (currentAdmin && currentAdmin.instance_nonce === this.instanceNonce) {
      try {
        unlinkSync(this.adminPath);
      } catch {
        // ignore
      }
    }

    const currentLock = readLockFile(this.dataDir);
    if (currentLock && currentLock.instance_nonce === this.instanceNonce) {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // ignore
      }
    }
  }
}
