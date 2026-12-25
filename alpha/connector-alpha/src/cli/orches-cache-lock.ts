/**
 * Cross-process mutual exclusion lock for `orches-cache.json`, protocol-compatible with
 * Go `orches-cli/internal/config/lock.go` so Go `orches` and TS `anywhere-cli orches`
 * serialize cleanly on macOS, Linux, and Windows without native addons.
 *
 * Protocol:
 * - Lock file path: `<dataDir>/orches-cache.json.lock` (mode `0600`).
 * - Atomic publication: write JSON payload to `.<lock>.<nonce>.tmp`, then `linkSync` to lock path
 *   (falling back to `openSync(..., "wx")` on filesystems lacking hardlinks).
 * - Stale lock recovery: serialized via `<lock>.reclaim` (`openSync(..., "wx")`) so concurrent
 *   reclaimers cannot unlink a peer's newly acquired live lock.
 * - Zero-CPU synchronous backoff: uses `Atomics.wait` on a private `SharedArrayBuffer` with
 *   jittered intervals bounded by a monotonic `process.hrtime.bigint()` deadline.
 * - Commit safety: callers verify `lock.stillOwned()` before atomically replacing `orches-cache.json`,
 *   and `lock.release()` only unlinks the lock file when its stored `nonce` matches.
 */

import { randomBytes, randomInt } from "node:crypto";
import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureSecureDirSync, setSecureFileModeSync } from "../common/paths.js";

export const ORCHES_CACHE_LOCK_SUFFIX = ".lock";

const DEFAULT_ACQUIRE_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MAX_HOLD_MS = 30_000;
const DEFAULT_CORRUPT_GRACE_MS = 2_000;
const DEFAULT_RECLAIM_GUARD_MAX_AGE_MS = 5_000;

export class OrchesCacheLockError extends Error {
  readonly code: "timeout" | "lock_lost";
  constructor(code: "timeout" | "lock_lost", message: string) {
    super(message);
    this.name = "OrchesCacheLockError";
    this.code = code;
  }
}

interface CacheLockRecord {
  v: 1;
  pid: number;
  hostname?: string;
  nonce: string;
  created_at_ms: number;
}

export interface OrchesCacheLockOptions {
  acquireTimeoutMs: number;
  staleLockMaxHoldMs: number;
  corruptLockGraceMs: number;
  reclaimGuardMaxAgeMs: number;
  isPidAlive: (pid: number) => boolean;
}

let defaultLockOptions: OrchesCacheLockOptions = {
  acquireTimeoutMs: DEFAULT_ACQUIRE_TIMEOUT_MS,
  staleLockMaxHoldMs: DEFAULT_STALE_MAX_HOLD_MS,
  corruptLockGraceMs: DEFAULT_CORRUPT_GRACE_MS,
  reclaimGuardMaxAgeMs: DEFAULT_RECLAIM_GUARD_MAX_AGE_MS,
  isPidAlive: defaultIsPidAlive,
};

/** Test-only hook to override default lock timings/liveness checks; returns a restore function. */
export function overrideOrchesCacheLockOptionsForTests(
  patch: Partial<OrchesCacheLockOptions>,
): () => void {
  const prev = { ...defaultLockOptions };
  defaultLockOptions = { ...defaultLockOptions, ...patch };
  return () => {
    defaultLockOptions = prev;
  };
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.ceil(ms));
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readCacheLockRecord(lockPath: string): CacheLockRecord | null {
  try {
    const raw = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<CacheLockRecord>;
    if (raw && raw.v === 1 && typeof raw.nonce === "string" && raw.nonce.trim() !== "") {
      return {
        v: 1,
        pid: typeof raw.pid === "number" ? raw.pid : 0,
        ...(typeof raw.hostname === "string" ? { hostname: raw.hostname } : {}),
        nonce: raw.nonce,
        created_at_ms: typeof raw.created_at_ms === "number" ? raw.created_at_ms : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function tryCreateLockFile(lockPath: string, payload: string, nonce: string): boolean {
  const dir = path.dirname(lockPath);
  const tmpPath = path.join(dir, `.${path.basename(lockPath)}.${nonce}.tmp`);
  let tmpCreated = false;
  try {
    const fd = openSync(tmpPath, "wx", 0o600);
    tmpCreated = true;
    try {
      writeSync(fd, payload, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
    setSecureFileModeSync(tmpPath, 0o600);
    linkSync(tmpPath, lockPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return false;
    }
    // If tmpPath creation itself failed (e.g. EACCES/EROFS/ENOTDIR), fail fast without retrying.
    if (!tmpCreated) {
      throw err;
    }
    // Fallback for filesystems without hardlink support (e.g. FAT32/exFAT/network mounts).
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, payload, undefined, "utf8");
      } finally {
        closeSync(fd);
      }
      setSecureFileModeSync(lockPath, 0o600);
      return true;
    } catch (fallbackErr) {
      if ((fallbackErr as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw fallbackErr;
    }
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

function tryReclaimStaleLock(
  lockPath: string,
  expected: CacheLockRecord | null,
  expectedStat: Stats,
  opts: OrchesCacheLockOptions,
): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  let fd: number;
  try {
    fd = openSync(reclaimPath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const st = statSync(reclaimPath);
        if (Date.now() - st.mtimeMs > opts.reclaimGuardMaxAgeMs) {
          unlinkSync(reclaimPath);
        }
      } catch {
        // ignore race
      }
    }
    return false;
  }
  closeSync(fd);

  try {
    let curStat: Stats;
    try {
      curStat = statSync(lockPath);
    } catch {
      return false;
    }
    const curRec = readCacheLockRecord(lockPath);
    if (expected) {
      if (!curRec || curRec.nonce !== expected.nonce) {
        return false;
      }
    } else {
      if (curRec) {
        return false;
      }
      if (curStat.mtimeMs !== expectedStat.mtimeMs || curStat.size !== expectedStat.size) {
        return false;
      }
    }
    try {
      unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  } finally {
    try {
      unlinkSync(reclaimPath);
    } catch {
      // ignore cleanup failure
    }
  }
}

export interface OrchesCacheLockHandle {
  readonly path: string;
  readonly nonce: string;
  stillOwned(): boolean;
  release(): void;
}

export function acquireOrchesCacheLockSync(
  cacheFilePath: string,
  overrideOpts?: Partial<OrchesCacheLockOptions>,
): OrchesCacheLockHandle {
  const opts: OrchesCacheLockOptions = { ...defaultLockOptions, ...overrideOpts };
  const dir = path.dirname(cacheFilePath);
  ensureSecureDirSync(dir);

  const lockPath = `${cacheFilePath}${ORCHES_CACHE_LOCK_SUFFIX}`;
  const nonce = randomBytes(16).toString("hex");
  const hostname = os.hostname().trim();

  const deadlineNs = process.hrtime.bigint() + BigInt(Math.max(1, opts.acquireTimeoutMs)) * 1_000_000n;
  let attempt = 0;

  while (true) {
    const rec: CacheLockRecord = {
      v: 1,
      pid: process.pid,
      ...(hostname ? { hostname } : {}),
      nonce,
      created_at_ms: Date.now(),
    };
    const payload = `${JSON.stringify(rec)}\n`;

    if (tryCreateLockFile(lockPath, payload, nonce)) {
      let released = false;
      return {
        path: lockPath,
        nonce,
        stillOwned(): boolean {
          if (released) return false;
          const cur = readCacheLockRecord(lockPath);
          return cur !== null && cur.nonce === nonce;
        },
        release(): void {
          if (released) return;
          released = true;
          const cur = readCacheLockRecord(lockPath);
          if (cur && cur.nonce === nonce) {
            try {
              unlinkSync(lockPath);
            } catch {
              // ignore cleanup race
            }
          }
        },
      };
    }

    let st: Stats | null = null;
    let missing = false;
    try {
      st = statSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        missing = true;
      }
    }
    if (missing) {
      continue;
    }
    if (st) {
      const existing = readCacheLockRecord(lockPath);
      const nowMs = Date.now();
      let stale = false;
      if (existing) {
        const ageMs = existing.created_at_ms > 0 ? nowMs - existing.created_at_ms : nowMs - st.mtimeMs;
        if (ageMs > opts.staleLockMaxHoldMs) {
          stale = true;
        } else if (
          hostname !== "" &&
          existing.hostname === hostname &&
          existing.pid > 0 &&
          !opts.isPidAlive(existing.pid)
        ) {
          stale = true;
        }
      } else if (nowMs - st.mtimeMs > opts.corruptLockGraceMs) {
        stale = true;
      }

      if (stale && tryReclaimStaleLock(lockPath, existing, st, opts)) {
        continue;
      }
    }

    const remainingNs = deadlineNs - process.hrtime.bigint();
    if (remainingNs <= 0n) {
      throw new OrchesCacheLockError("timeout", `Timed out waiting for Orches cache lock: ${lockPath}`);
    }

    attempt += 1;
    const maxBackoffMs = Math.min(30, 8 + attempt * 2);
    const jitterMs = 2 + randomInt(0, maxBackoffMs);
    const remainingMs = Number((remainingNs + 999_999n) / 1_000_000n);
    sleepSyncMs(Math.min(jitterMs, Math.max(1, remainingMs)));
  }
}

export function withOrchesCacheLockSync<T>(
  cacheFilePath: string,
  fn: (lock: OrchesCacheLockHandle) => T,
  overrideOpts?: Partial<OrchesCacheLockOptions>,
): T {
  const lock = acquireOrchesCacheLockSync(cacheFilePath, overrideOpts);
  try {
    return fn(lock);
  } finally {
    lock.release();
  }
}
