/**
 * Pure process, lock-file, discovery-file, and version-compatibility helpers for `ConnectorSupervisor`.
 *
 * Kept Electron-free so they can be unit- and integration-tested headlessly under Node.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Mesh, Router } from "meshcall";

import {
  LocalAdminClient,
  type LocalAdminPairing,
  type LocalAdminStatus,
} from "../../../generated/local-admin.js";
import type { DeviceMode } from "../../shared/bridge.js";

export const PROBE_TIMEOUT_MS = 1_500;
export const READY_TIMEOUT_MS = 20_000;
export const STOP_TIMEOUT_MS = 8_000;

export interface LocalAdminDiscoveryFile {
  v: 1;
  pid: number;
  instance_nonce: string;
  mode: "cli" | "rpc";
  connector_version: string;
  router_url: string;
  http_url?: string;
  admin_token: string;
  data_dir: string;
}

export interface ConnectorLockFile {
  v: 1;
  pid: number;
  started_at: string;
  instance_nonce: string;
  connector_version?: string;
}

export interface ConnectorReadyPayload {
  v: 1;
  event: "ready";
  router_url: string;
  http_url: string | null;
  admin_token: string;
  local_tunnel: { credential: string; device_id: string; expires_at: string };
  logged_in: boolean;
  online: boolean;
  mode: DeviceMode | null;
  e2e_public_key: string | null;
  connector_version: string;
  data_dir: string;
}

export interface ConnectorSpawnError extends Error {
  exitCode?: number | null;
  structured?: Record<string, unknown> | null;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseSemver(version: string): ParsedSemver | null {
  const match =
    /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(
      version.trim(),
    );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] ? Number(match[3]) : 0,
    prerelease: match[4] ?? null,
  };
}

/**
 * Compatible iff both parse as semver with matching `major.minor` AND:
 * - both are stable releases (`3.0.x` <-> `3.0.y`), OR
 * - `found` is a stable release with `patch >= expected.patch` (`3.0.4` satisfies `3.0.0-alpha.1`), OR
 * - both are prereleases with the exact same `patch` and prerelease tag (`3.0.0-beta.7 === 3.0.0-beta.7`).
 * Distinct prereleases (e.g. `3.0.0-beta.6` vs `3.0.0-beta.7`) are NEVER treated as compatible so Desktop
 * does not silently attach to a stale pre-release Connector missing newer RPCs/policies.
 */
export function isCompatibleConnectorVersion(found: string, expected: string): boolean {
  const f = parseSemver(found);
  const e = parseSemver(expected);
  if (!f || !e) return found.trim() === expected.trim();
  if (f.major !== e.major || f.minor !== e.minor) return false;
  if (!f.prerelease && !e.prerelease) return true;
  if (f.prerelease && !e.prerelease) return false;
  if (!f.prerelease && e.prerelease) return f.patch >= e.patch;
  return f.patch === e.patch && f.prerelease === e.prerelease;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readDiscovery(dataDir: string): LocalAdminDiscoveryFile | null {
  const raw = readJsonFile<Partial<LocalAdminDiscoveryFile>>(path.join(dataDir, "local-admin.json"));
  if (
    raw &&
    raw.v === 1 &&
    typeof raw.router_url === "string" &&
    typeof raw.admin_token === "string" &&
    typeof raw.instance_nonce === "string"
  ) {
    return raw as LocalAdminDiscoveryFile;
  }
  return null;
}

export function readLock(dataDir: string): ConnectorLockFile | null {
  const raw = readJsonFile<Partial<ConnectorLockFile>>(path.join(dataDir, "connector.lock"));
  if (raw && raw.v === 1 && typeof raw.pid === "number" && typeof raw.instance_nonce === "string") {
    return raw as ConnectorLockFile;
  }
  return null;
}

export function isActivePairing(p: LocalAdminPairing): boolean {
  return (
    p.status === "awaiting_allow" ||
    p.status === "pending_reveal" ||
    p.status === "awaiting_approval"
  );
}

export function parseStderrStructuredError(stderr: string): Record<string, unknown> | null {
  const lines = stderr.trim().split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as { ok?: boolean; error?: Record<string, unknown> };
      if (parsed && parsed.ok === false && parsed.error && typeof parsed.error === "object") {
        return parsed.error;
      }
    } catch {
      // ignore non-json line
    }
  }
  return null;
}

const PLACEHOLDER_DEVICE_NAMES = new Set(["this computer", "这台电脑", "此电脑"]);

export function resolveEffectiveStatusDeviceName(
  raw: string | null | undefined,
  fallbackHostname: string = os.hostname(),
): string {
  const trimmed = raw?.trim();
  if (trimmed && !PLACEHOLDER_DEVICE_NAMES.has(trimmed.toLowerCase())) {
    return trimmed;
  }
  const host = fallbackHostname.trim().replace(/\.local$/iu, "").trim();
  return host || fallbackHostname.trim() || "device";
}

/**
 * Probes an existing Connector discovery file via a short-lived `LocalAdminClient.status()` call.
 * Note: the timeout timer is intentionally NOT `.unref()`ed (it is cleared in `finally`) so
 * Node 22 event-loop liveness checks never report premature unresolved promises under test.
 */
export async function probeDiscovery(
  discovery: LocalAdminDiscoveryFile,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<LocalAdminStatus | null> {
  let mesh: Mesh | undefined;
  let finished = false;
  const work = (async () => {
    const connected = await Mesh.connect(new Router(discovery.router_url), {
      token: discovery.admin_token,
      retry: false,
    });
    if (finished) {
      await connected.close().catch(() => undefined);
      return null;
    }
    mesh = connected;
    const client = new LocalAdminClient(connected);
    return await client.status({ timeoutMs });
  })();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([work.catch(() => null), timeout]);
  } finally {
    finished = true;
    if (timer) clearTimeout(timer);
    void work.catch(() => undefined);
    if (mesh) await mesh.close().catch(() => undefined);
  }
}

export interface SpawnManagedConnectorOptions {
  execPath: string;
  entry: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  extraServeArgs?: string[];
  readyTimeoutMs?: number;
  /** Registered right when the child spawns so supervisor tracks it even before ready. */
  onChildSpawned?: (child: ChildProcess) => void;
  /** Called if the child exits (after ready) unexpectedly. */
  onUnexpectedExit?: (
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void;
  /** Called whenever the child process exits (both before and after ready) to clear references. */
  onChildExited?: (child: ChildProcess) => void;
}

export async function spawnManagedConnector(
  options: SpawnManagedConnectorOptions,
): Promise<{ child: ChildProcess; ready: ConnectorReadyPayload }> {
  const args = [
    options.entry,
    "serve",
    "--rpc",
    "--shutdown-on-stdin-close",
    "--data-dir",
    options.dataDir,
    ...(options.extraServeArgs ?? []),
  ];

  const child = spawn(options.execPath, args, {
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  options.onChildSpawned?.(child);

  let stderrBuf = "";
  let stdoutBuf = "";
  let settled = false;
  let resolveReady!: (payload: ConnectorReadyPayload) => void;
  let rejectReady!: (err: ConnectorSpawnError) => void;

  const readyPromise = new Promise<ConnectorReadyPayload>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < 32_768) stderrBuf += chunk.toString("utf8");
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    if (settled) return;
    stdoutBuf += chunk.toString("utf8");
    const nl = stdoutBuf.indexOf("\n");
    if (nl < 0) return;
    const line = stdoutBuf.slice(0, nl).trim();
    if (!line) return;
    settled = true;
    try {
      const parsed = JSON.parse(line) as ConnectorReadyPayload;
      if (parsed.v !== 1 || parsed.event !== "ready" || typeof parsed.router_url !== "string") {
        rejectReady(new Error(`Unexpected ready payload from Connector: ${line}`));
      } else {
        resolveReady(parsed);
      }
    } catch (err) {
      rejectReady(new Error(`Failed to parse Connector ready JSON: ${String(err)}`));
    }
  });

  child.once("error", (err) => {
    if (!settled) {
      settled = true;
      rejectReady(err);
    }
  });

  child.once("exit", (code, signal) => {
    options.onChildExited?.(child);
    if (!settled) {
      settled = true;
      const structured = parseStderrStructuredError(stderrBuf);
      const msg =
        typeof structured?.message === "string"
          ? structured.message
          : stderrBuf.trim() || `Connector exited before ready (code=${code}, signal=${signal})`;
      const err = new Error(msg) as ConnectorSpawnError;
      err.exitCode = code;
      err.structured = structured;
      rejectReady(err);
      return;
    }

    options.onUnexpectedExit?.(child, code, signal);
  });

  const timeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const readyTimer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectReady(new Error(`Timed out after ${timeoutMs}ms waiting for Connector ready`));
    }
  }, timeoutMs);

  const ready = await readyPromise.finally(() => clearTimeout(readyTimer));
  return { child, ready };
}

/**
 * Gracefully terminates a managed Connector child:
 *   1. Closes child stdin (`--shutdown-on-stdin-close`) and waits up to `stopTimeoutMs`.
 *   2. Escalates to `SIGTERM` (2s).
 *   3. Escalates to process-tree `SIGKILL` (or Windows `taskkill /T /F`).
 */
export async function terminateConnectorChild(
  child: ChildProcess,
  stopTimeoutMs = STOP_TIMEOUT_MS,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const waitExit = async (ms: number): Promise<boolean> => {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    return await new Promise<boolean>((resolve) => {
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolve(false);
      }, ms);
      child.once("exit", onExit);
    });
  };

  try {
    child.stdin?.end();
  } catch {
    // ignore broken pipe
  }
  if (await waitExit(stopTimeoutMs)) return;

  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  if (await waitExit(2_000)) return;

  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      });
      killer.unref?.();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  } else {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      // not a process group leader
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  await waitExit(1_000);
}

/** Sends `LocalAdmin/shutdown("desktop_replace")` and waits for lock release / PID exit. */
export async function shutdownExistingConnectorForReplace(
  dataDir: string,
  stopTimeoutMs = STOP_TIMEOUT_MS,
): Promise<void> {
  const discovery = readDiscovery(dataDir);
  if (!discovery) return;
  const oldPid = discovery.pid;
  const oldNonce = discovery.instance_nonce;
  let mesh: Mesh | undefined;
  try {
    mesh = await Mesh.connect(new Router(discovery.router_url), {
      token: discovery.admin_token,
      retry: false,
    });
    await new LocalAdminClient(mesh).shutdown("desktop_replace");
  } catch {
    // fall through to lock check
  } finally {
    if (mesh) await mesh.close().catch(() => undefined);
  }
  const deadline = Date.now() + stopTimeoutMs;
  const lockPath = path.join(dataDir, "connector.lock");
  while (Date.now() < deadline) {
    if (!existsSync(lockPath)) return;
    const cur = readLock(dataDir);
    if (!cur || cur.instance_nonce !== oldNonce) return;
    if (oldPid !== process.pid && !isPidAlive(oldPid)) return;
    await delay(50);
  }
}

/** Kills a confirmed-unresponsive Connector PID (re-checking lock nonce against PID reuse). */
export async function killUnresponsiveConnectorPid(
  dataDir: string,
  pid: number,
  expectedNonce?: string,
): Promise<void> {
  if (pid === process.pid || !isPidAlive(pid)) return;
  const currentLock = readLock(dataDir);
  if (!currentLock || currentLock.pid !== pid) return;
  if (expectedNonce && currentLock.instance_nonce !== expectedNonce) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const softDeadline = Date.now() + 3_000;
  while (Date.now() < softDeadline) {
    if (!isPidAlive(pid)) return;
    await delay(50);
  }
  const stillHeld = readLock(dataDir);
  if (
    !stillHeld ||
    stillHeld.pid !== pid ||
    (expectedNonce && stillHeld.instance_nonce !== expectedNonce)
  ) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
  const hardDeadline = Date.now() + 2_000;
  while (Date.now() < hardDeadline) {
    if (!isPidAlive(pid)) return;
    await delay(50);
  }
}

/** Waits briefly for a gracefully shutting-down external Connector to release `connector.lock`. */
export async function waitForAttachedConnectorExit(
  dataDir: string,
  prevPid: number | null,
  prevNonce: string | null,
  isCancelled: () => boolean,
  stopTimeoutMs = STOP_TIMEOUT_MS,
): Promise<void> {
  if (prevNonce === null && prevPid === null) return;
  const deadline = Date.now() + stopTimeoutMs;
  const lockPath = path.join(dataDir, "connector.lock");
  while (!isCancelled() && Date.now() < deadline) {
    if (!existsSync(lockPath)) break;
    const lock = readLock(dataDir);
    if (!lock || (prevNonce && lock.instance_nonce !== prevNonce)) break;
    if (prevPid !== null && prevPid !== process.pid && !isPidAlive(prevPid)) break;
    const discovery = readDiscovery(dataDir);
    if (discovery) {
      const alive = await probeDiscovery(discovery, 400);
      if (alive) break;
    }
    await delay(50);
  }
}
