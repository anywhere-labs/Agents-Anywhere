/**
 * `ConnectorSupervisor`: thin Electron main-process supervisor for `connector-v3` (spec §2).
 *
 * Replaces legacy `admin.sock` polling, `connector.log` scraping, `qrcode`, and restart-to-register
 * with a pure MeshCall `LocalAdminClient` over the local `meshcall-router`:
 *   1. Probes `dataDir/local-admin.json` (`aa.v3.LocalAdmin/status`):
 *      - Live & compatible version -> `attached` mode (connects without spawning; NEVER kills on quit).
 *      - Live & incompatible version -> `conflict` mode (waits for user `replace` or `quit`).
 *      - Not running -> `managed` mode (`ELECTRON_RUN_AS_NODE=1` + `serve --rpc --shutdown-on-stdin-close`,
 *        parses single-line `ready` JSON on stdout; closes child stdin on quit for graceful shutdown).
 *   2. Streams `watch_status` (drives tray + UI + automatic `onLocalConnection` tunnel refresh when
 *      `active_device_id` changes on enrollment/logout/unbind) and `watch_pairings` (drives SAS
 *      approval popups & native OS notifications).
 *   3. Hosts single-sign-on (`login_start(access_level="full")`, `get_access_token`, `logout`).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Mesh, Router } from "meshcall";

import {
  LocalAdminClient,
  type DeviceRemoteUpdateState,
  type LanPairedClientInfo,
  type LanPeerInfo,
  type LanStatus,
  type LocalAdminAccessToken,
  type LocalAdminAuthStatus,
  type LocalAdminHostUpdateCommand,
  type LocalAdminLanDiscoverResponse,
  type LocalAdminLanPairedClientsResponse,
  type LocalAdminLanPairingQr,
  type LocalAdminLanPeerPairCancelResponse,
  type LocalAdminLanPeerPairPollResponse,
  type LocalAdminLanPeerPairStartResponse,
  type LocalAdminLanPeerRemoveResponse,
  type LocalAdminLanPeersResponse,
  type LocalAdminLanProbeResponse,
  type LocalAdminLanRevokeResponse,
  type LocalAdminLocalMcpConfig,
  type LocalAdminLoginCancelResponse,
  type LocalAdminLoginHandoffStart,
  type LocalAdminLoginStart,
  type LocalAdminLoginState,
  type LocalAdminLogoutResponse,
  type LocalAdminMcpResponse,
  type LocalAdminPairing,
  type LocalAdminPairingEvent,
  type LocalAdminResolvePairingResponse,
  type LocalAdminStatus,
  type LocalAdminTelemetryResponse,
  type PairedClientsListResponse,
  type RevokePairedClientResponse,
} from "../../generated/local-admin.js";
import type {
  ConflictAction,
  DesktopConflictInfo,
  DesktopLocalConnection,
  DesktopOwnershipMode,
  DesktopStateSnapshot,
  DeviceMode,
} from "../shared/bridge.js";

export const EXPECTED_CONNECTOR_VERSION = "3.0.0-beta.11";

const LOCAL_TUNNEL_TTL_SECONDS = 24 * 3600;
const LOCAL_TUNNEL_REFRESH_MARGIN_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 1_500;
const READY_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 8_000;
const BACKOFF_INITIAL_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

interface LocalAdminDiscoveryFile {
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

interface ConnectorLockFile {
  v: 1;
  pid: number;
  started_at: string;
  instance_nonce: string;
  connector_version?: string;
}

interface ConnectorReadyPayload {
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

export interface ConnectorSupervisorOptions {
  /** Entry script for `connector-v3` (`desktop-entry.mjs` or `connector-v3/dist/src/cli.js`). */
  entry: string;
  /** Node / Electron executable (`process.execPath`). */
  execPath: string;
  /** Shared Connector data directory (`~/.agents-anywhere/connector-v3`). */
  dataDir: string;
  /** Environment supplier (evaluated at spawn time so login-shell PATH is included). */
  env: () => NodeJS.ProcessEnv;
  /** Expected Connector version for attach compatibility (default `3.0.0-beta.11`). */
  expectedVersion?: string;
  /** Extra CLI arguments appended to `serve --rpc --shutdown-on-stdin-close`. */
  extraServeArgs?: string[];
  /** Automatically respawn crashed managed child with exponential backoff (default true). */
  autoRestart?: boolean;
  /** Invoked when a live incompatible Connector or wedged lock requires user decision. */
  onConflict?: (conflict: DesktopConflictInfo) => void;
  /** Invoked once per new `awaiting_approval` SAS pairing (for native notifications / window raise). */
  onPairingApprovalNeeded?: (pairing: LocalAdminPairing) => void;
  /** Invoked when SAS brute-force lockout is triggered on this device. */
  onPairingLockout?: (event: Extract<LocalAdminPairingEvent, { type: "lockout" }>) => void;
  /** Invoked when user chooses `"quit"` during conflict resolution. */
  onQuitRequested?: () => void;
  /** Invoked to open the browser during `loginStart` when `openBrowser !== false`. */
  openExternal?: (url: string) => Promise<void> | void;
  /** Optional fallback server URL when `loginStart` is called without an explicit `serverUrl`. */
  getDefaultServerUrl?: () => string;
  /** Optional supplier for Desktop's Agents Anywhere service proxy config, synced to Connector on connect. */
  getServiceProxy?: () => {
    mode: "system" | "direct" | "custom";
    url: string | null;
    no_proxy: string | null;
  };
  /** Optional supplier for Desktop's current update state, reported to Connector for remote owner control. */
  getHostUpdateState?: () => DeviceRemoteUpdateState | null;
  /** Invoked when a remote device owner sends a Desktop update command (`check` | `start` | `cancel` | `install`). */
  onHostUpdateCommand?: (command: LocalAdminHostUpdateCommand) => void | Promise<void>;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseSemver(version: string): ParsedSemver | null {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version.trim());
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

function isPidAlive(pid: number): boolean {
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

function readDiscovery(dataDir: string): LocalAdminDiscoveryFile | null {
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

function readLock(dataDir: string): ConnectorLockFile | null {
  const raw = readJsonFile<Partial<ConnectorLockFile>>(path.join(dataDir, "connector.lock"));
  if (raw && raw.v === 1 && typeof raw.pid === "number" && typeof raw.instance_nonce === "string") {
    return raw as ConnectorLockFile;
  }
  return null;
}

function isActivePairing(p: LocalAdminPairing): boolean {
  return p.status === "awaiting_allow" || p.status === "pending_reveal" || p.status === "awaiting_approval";
}

function parseStderrStructuredError(stderr: string): Record<string, unknown> | null {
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

export class ConnectorSupervisor extends EventEmitter {
  readonly options: ConnectorSupervisorOptions;
  readonly expectedVersion: string;

  #ownership: DesktopOwnershipMode = "stopped";
  #conflict: DesktopConflictInfo | null = null;
  #status: LocalAdminStatus | null = null;
  #localConnection: DesktopLocalConnection | null = null;
  #pendingPairings: LocalAdminPairing[] = [];
  #lastError: string | null = null;

  #child: ChildProcess | null = null;
  #adminMesh: Mesh | null = null;
  #localAdmin: LocalAdminClient | null = null;
  #watchAbort: AbortController | null = null;
  #loginWatchAbort: AbortController | null = null;
  #refreshTimer: NodeJS.Timeout | null = null;
  #refreshRetryAttempts = 0;
  #restartTimer: NodeJS.Timeout | null = null;
  #restartAttempts = 0;
  #hostUpdateThrottleTimer: NodeJS.Timeout | null = null;
  #hostUpdateLastSentAtMs = 0;
  #pendingHostUpdateState: DeviceRemoteUpdateState | null = null;
  #lastReportedHostUpdateStatus: DeviceRemoteUpdateState["status"] | null = null;
  #conflictLockNonce: string | null = null;
  #attachedPid: number | null = null;
  #attachedNonce: string | null = null;

  #generation = 0;
  #stopping = false;
  #notifiedPairingIds = new Set<string>();
  #lastObservedDeviceId: string | null | undefined = undefined;
  #mutex: Promise<unknown> = Promise.resolve();

  constructor(options: ConnectorSupervisorOptions) {
    super();
    this.options = options;
    this.expectedVersion = options.expectedVersion ?? EXPECTED_CONNECTOR_VERSION;
  }

  get dataDir(): string {
    return this.options.dataDir;
  }

  getState(): DesktopStateSnapshot {
    return {
      ownership: this.#ownership,
      conflict: this.#conflict ? { ...this.#conflict } : null,
      status: this.#status
        ? {
            ...this.#status,
            device_name: resolveEffectiveStatusDeviceName(this.#status.device_name),
          }
        : null,
      localConnection: this.#localConnection ? { ...this.#localConnection } : null,
      pendingPairings: this.#pendingPairings.map((p) => ({ ...p })),
      lastError: this.#lastError,
      dataDir: this.dataDir,
    };
  }

  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#mutex.then(fn, fn);
    this.#mutex = run.catch(() => undefined);
    return run;
  }

  #emitState(): void {
    this.emit("state", this.getState());
  }

  #emitLocalConnection(): void {
    this.emit("localConnection", this.#localConnection ? { ...this.#localConnection } : null);
  }

  #requireAdmin(): LocalAdminClient {
    if (!this.#localAdmin) {
      throw new Error("Connector is not connected");
    }
    return this.#localAdmin;
  }

  async #probeDiscovery(discovery: LocalAdminDiscoveryFile, timeoutMs = PROBE_TIMEOUT_MS): Promise<LocalAdminStatus | null> {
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
      timer.unref?.();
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

  // ── Lifecycle: start / attach / managed / conflict / stop ──────────────────────────────────────────────────────

  async start(): Promise<DesktopStateSnapshot> {
    return this.#exclusive(async () => {
      this.#stopping = false;
      this.#clearTimers();
      if ((this.#ownership === "managed" || this.#ownership === "attached") && this.#adminMesh) {
        return this.getState();
      }
      await this.#startInternal();
      return this.getState();
    });
  }

  async #startInternal(): Promise<void> {
    const generation = ++this.#generation;
    this.#ownership = "starting";
    this.#conflict = null;
    this.#lastError = null;
    this.#emitState();

    try {
      const attachedOrConflicted = await this.#tryAttachExisting(generation);
      if (attachedOrConflicted || this.#stopping || generation !== this.#generation) return;
      await this.#spawnManaged(generation);
    } catch (err) {
      if (this.#stopping || generation !== this.#generation) return;
      const child = this.#child;
      this.#child = null;
      this.#ownership = "error";
      this.#lastError = err instanceof Error ? err.message : String(err);
      this.#emitState();
      if (child) await this.#terminateChild(child);
      this.#scheduleBackoffRestart(generation);
    }
  }

  async #tryAttachExisting(generation: number): Promise<boolean> {
    const discovery = readDiscovery(this.dataDir);
    if (!discovery) return false;
    const probed = await this.#probeDiscovery(discovery, PROBE_TIMEOUT_MS);
    if (!probed) return false;
    if (this.#stopping || generation !== this.#generation) return true;

    if (!isCompatibleConnectorVersion(probed.connector_version, this.expectedVersion)) {
      const conflict: DesktopConflictInfo = {
        kind: "incompatible_version",
        pid: probed.pid,
        foundVersion: probed.connector_version,
        expectedVersion: this.expectedVersion,
        dataDir: this.dataDir,
        message: `运行中的外部 Connector 版本（${probed.connector_version}）与当前 Desktop（${this.expectedVersion}）不兼容`,
      };
      this.#ownership = "conflict";
      this.#conflict = conflict;
      this.#status = null;
      this.#localConnection = null;
      this.#emitLocalConnection();
      this.#emitState();
      this.options.onConflict?.(conflict);
      return true;
    }

    const mesh = new Mesh(new Router(discovery.router_url), {
      token: discovery.admin_token,
      retry: false,
    });
    const admin = new LocalAdminClient(mesh);
    let tun: Awaited<ReturnType<LocalAdminClient["open_local_tunnel"]>>;
    try {
      await mesh.connect();
      if (this.#stopping || generation !== this.#generation) return true;
      tun = await admin.open_local_tunnel(undefined, LOCAL_TUNNEL_TTL_SECONDS, "desktop");
      if (this.#stopping || generation !== this.#generation) return true;
      this.#adminMesh = mesh;
      this.#localAdmin = admin;
    } finally {
      if (this.#adminMesh !== mesh) await mesh.close().catch(() => undefined);
    }

    this.#ownership = "attached";
    this.#conflict = null;
    this.#attachedPid = probed.pid;
    this.#attachedNonce = discovery.instance_nonce;
    this.#status = probed;
    this.#lastObservedDeviceId = probed.device_id;
    this.#lastError = null;
    this.#localConnection = {
      routerUrl: tun.router_url,
      httpUrl: tun.http_url,
      credential: tun.credential,
      deviceId: tun.device_id,
      expiresAt: tun.expires_at,
    };
    this.#emitLocalConnection();
    this.#emitState();
    void this.#syncServiceProxyBestEffort(admin);
    this.#startWatchLoops(generation);
    this.#scheduleTunnelRefresh(generation);
    return true;
  }

  #childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.options.env() };
    env.ELECTRON_RUN_AS_NODE = "1";
    env.AA_CONNECTOR_DATA_DIR = this.dataDir;
    return env;
  }

  async #spawnManaged(generation: number): Promise<void> {
    const args = [
      this.options.entry,
      "serve",
      "--rpc",
      "--shutdown-on-stdin-close",
      "--data-dir",
      this.dataDir,
      ...(this.options.extraServeArgs ?? []),
    ];

    const child = spawn(this.options.execPath, args, {
      env: this.#childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child = child;

    let stderrBuf = "";
    let stdoutBuf = "";
    let settled = false;
    let resolveReady!: (payload: ConnectorReadyPayload) => void;
    let rejectReady!: (err: Error & { exitCode?: number | null; structured?: Record<string, unknown> | null }) => void;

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
      if (this.#child === child) this.#child = null;
      if (!settled) {
        settled = true;
        const structured = parseStderrStructuredError(stderrBuf);
        const msg =
          typeof structured?.message === "string"
            ? structured.message
            : stderrBuf.trim() || `Connector exited before ready (code=${code}, signal=${signal})`;
        const err = new Error(msg) as Error & {
          exitCode?: number | null;
          structured?: Record<string, unknown> | null;
        };
        err.exitCode = code;
        err.structured = structured;
        rejectReady(err);
        return;
      }

      // Unexpected crash after ready while in managed mode.
      if (!this.#stopping && generation === this.#generation && this.#ownership === "managed") {
        void this.#handleManagedCrash(generation, code, signal);
      }
    });

    let ready: ConnectorReadyPayload;
    const readyTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectReady(new Error(`Timed out after ${READY_TIMEOUT_MS}ms waiting for Connector ready`));
      }
    }, READY_TIMEOUT_MS);

    try {
      ready = await readyPromise.finally(() => clearTimeout(readyTimer));
    } catch (err) {
      const e = err as Error & { exitCode?: number | null; structured?: Record<string, unknown> | null };
      if (this.#child === child) {
        this.#child = null;
        await this.#terminateChild(child);
      }
      if (this.#stopping || generation !== this.#generation) return;

      // Race: an external Connector just started (exit code 4 = already_running) -> attach to it!
      if (e.exitCode === 4 || e.structured?.code === "already_running") {
        const attached = await this.#tryAttachExisting(generation);
        if (attached) return;
      }

      // Wedged / unresponsive Connector lock (exit code 5) -> ask user, never silently kill.
      if (e.exitCode === 5 || e.structured?.code === "lock_held_unresponsive") {
        const lock = readLock(this.dataDir);
        const pid = typeof e.structured?.pid === "number" ? e.structured.pid : lock?.pid;
        this.#conflictLockNonce = lock?.instance_nonce ?? null;
        const conflict: DesktopConflictInfo = {
          kind: "unresponsive_lock",
          ...(pid !== undefined ? { pid } : {}),
          expectedVersion: this.expectedVersion,
          dataDir: this.dataDir,
          message:
            typeof e.structured?.message === "string"
              ? e.structured.message
              : `旧 Connector 进程${pid ? `（PID ${pid}）` : ""}持有锁但无响应`,
        };
        this.#ownership = "conflict";
        this.#conflict = conflict;
        this.#lastError = conflict.message;
        this.#emitState();
        this.options.onConflict?.(conflict);
        return;
      }

      throw err;
    }

    if (this.#stopping || generation !== this.#generation) {
      await this.#terminateChild(child);
      return;
    }

    const mesh = new Mesh(new Router(ready.router_url), {
      token: ready.admin_token,
      retry: false,
    });
    const admin = new LocalAdminClient(mesh);
    let status: LocalAdminStatus;
    try {
      await mesh.connect();
      status = await admin.status();
      if (this.#stopping || generation !== this.#generation) {
        await this.#terminateChild(child);
        return;
      }
      if (this.#child !== child) throw new Error("Connector exited during startup");
      this.#adminMesh = mesh;
      this.#localAdmin = admin;
    } finally {
      if (this.#adminMesh !== mesh) await mesh.close().catch(() => undefined);
    }

    this.#ownership = "managed";
    this.#conflict = null;
    this.#attachedPid = null;
    this.#attachedNonce = null;
    this.#status = status;
    this.#lastObservedDeviceId = status.device_id;
    this.#lastError = null;
    this.#restartAttempts = 0;
    this.#localConnection = {
      routerUrl: ready.router_url,
      httpUrl: ready.http_url,
      credential: ready.local_tunnel.credential,
      deviceId: ready.local_tunnel.device_id,
      expiresAt: ready.local_tunnel.expires_at,
    };
    this.#emitLocalConnection();
    this.#emitState();
    void this.#syncServiceProxyBestEffort(admin);
    this.#startWatchLoops(generation);
    this.#scheduleTunnelRefresh(generation);
  }

  async #syncServiceProxyBestEffort(admin: LocalAdminClient): Promise<void> {
    const proxy = this.options.getServiceProxy?.();
    if (!proxy) return;
    try {
      await admin.set_service_proxy(proxy.mode, proxy.url, proxy.no_proxy);
    } catch {
      // Best-effort sync (older attached connectors or transient disconnect).
    }
  }

  async #handleManagedCrash(
    generation: number,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.#stopping || generation !== this.#generation) return;
    await this.#teardownStreamsAndMesh();
    this.#localConnection = null;
    this.#status = null;
    this.#pendingPairings = [];
    this.#ownership = "error";
    this.#lastError = `Managed Connector exited unexpectedly (code=${code}, signal=${signal})`;
    this.#emitLocalConnection();
    this.#emitState();
    this.#scheduleBackoffRestart(generation);
  }

  #scheduleBackoffRestart(generation: number): void {
    if (this.options.autoRestart === false || this.#stopping || this.#restartTimer) return;
    const delayMs = Math.min(BACKOFF_INITIAL_MS * 2 ** this.#restartAttempts, BACKOFF_MAX_MS);
    this.#restartAttempts += 1;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (this.#stopping || generation !== this.#generation) return;
      void this.#exclusive(async () => {
        if (this.#stopping || generation !== this.#generation) return;
        await this.#startInternal();
      }).catch(() => undefined);
    }, delayMs);
    this.#restartTimer.unref();
  }

  // ── Watch loops & automatic tunnel refresh ─────────────────────────────────────────────────────────────────────

  #startWatchLoops(generation: number): void {
    this.#watchAbort?.abort();
    const abort = new AbortController();
    this.#watchAbort = abort;
    void this.#runStatusWatch(generation, abort.signal);
    void this.#runPairingsWatch(generation, abort.signal);
    void this.#runHostUpdateCommandsWatch(generation, abort.signal);
  }

  /**
   * Pushes Desktop's latest update state to Connector `aa.v3.LocalAdmin/report_host_update_state`
   * (immediately on status transitions, throttled to 250ms while downloading).
   */
  reportHostUpdateState(state: DeviceRemoteUpdateState): void {
    this.#pendingHostUpdateState = { ...state };
    const statusChanged = this.#lastReportedHostUpdateStatus !== state.status;
    const now = Date.now();
    const minIntervalMs = state.status === "downloading" ? 250 : 0;
    const elapsed = now - this.#hostUpdateLastSentAtMs;

    if (statusChanged || elapsed >= minIntervalMs) {
      if (this.#hostUpdateThrottleTimer) {
        clearTimeout(this.#hostUpdateThrottleTimer);
        this.#hostUpdateThrottleTimer = null;
      }
      void this.#flushHostUpdateState();
      return;
    }

    if (!this.#hostUpdateThrottleTimer) {
      this.#hostUpdateThrottleTimer = setTimeout(() => {
        this.#hostUpdateThrottleTimer = null;
        void this.#flushHostUpdateState();
      }, Math.max(20, minIntervalMs - elapsed));
      this.#hostUpdateThrottleTimer.unref();
    }
  }

  async #flushHostUpdateState(): Promise<void> {
    const admin = this.#localAdmin;
    const state = this.#pendingHostUpdateState;
    if (!admin || !state || this.#stopping) return;
    this.#hostUpdateLastSentAtMs = Date.now();
    this.#lastReportedHostUpdateStatus = state.status;
    try {
      await admin.report_host_update_state(state);
    } catch {
      // Best-effort sync (e.g. older attached connector or transient reconnect).
    }
  }

  async #runHostUpdateCommandsWatch(generation: number, signal: AbortSignal): Promise<void> {
    if (!this.options.getHostUpdateState && !this.options.onHostUpdateCommand) return;
    let retryAttempt = 0;
    while (!signal.aborted && !this.#stopping && generation === this.#generation) {
      const admin = this.#localAdmin;
      if (!admin) return;
      let receivedAny = false;
      try {
        const stream = admin.watch_host_update_commands({ signal });
        // Push initial host update state right after opening the command stream so Connector
        // marks this device as remote-update capable immediately.
        const initialState = this.options.getHostUpdateState?.();
        if (initialState) {
          this.#pendingHostUpdateState = { ...initialState };
          this.#lastReportedHostUpdateStatus = null;
          void this.#flushHostUpdateState();
        }
        for await (const cmd of stream) {
          if (signal.aborted || generation !== this.#generation) return;
          receivedAny = true;
          retryAttempt = 0;
          void Promise.resolve(this.options.onHostUpdateCommand?.(cmd)).catch(() => undefined);
        }
      } catch {
        if (signal.aborted || this.#stopping || generation !== this.#generation) return;
      }

      if (this.#ownership !== "managed" && this.#ownership !== "attached") return;
      retryAttempt = receivedAny ? 1 : retryAttempt + 1;
      const backoffMs = Math.min(15_000, 1_000 * 2 ** Math.min(retryAttempt - 1, 4));
      await delay(backoffMs, undefined, { signal }).catch(() => undefined);
    }
  }

  async #runStatusWatch(generation: number, signal: AbortSignal): Promise<void> {
    let retryAttempt = 0;
    while (!signal.aborted && !this.#stopping && generation === this.#generation) {
      const admin = this.#localAdmin;
      if (!admin) return;
      let receivedAny = false;
      try {
        for await (const st of admin.watch_status({ signal })) {
          if (signal.aborted || generation !== this.#generation) return;
          receivedAny = true;
          retryAttempt = 0;
          const prevDeviceId = this.#lastObservedDeviceId;
          this.#status = st;
          this.#lastObservedDeviceId = st.device_id;

          const instanceChanged =
            (st.device_id !== null && this.#localConnection?.deviceId !== st.device_id) ||
            (st.device_id === null && prevDeviceId !== undefined && prevDeviceId !== null);
          const expiringSoon =
            !this.#localConnection ||
            Date.parse(this.#localConnection.expiresAt) - Date.now() <= LOCAL_TUNNEL_REFRESH_MARGIN_MS;

          if (instanceChanged || expiringSoon) {
            await this.#refreshLocalConnectionInternal(generation).catch(() => undefined);
          }
          this.#emitState();
        }
      } catch {
        if (signal.aborted || this.#stopping || generation !== this.#generation) return;
      }

      // If an external Connector shut down while attached (e.g. DSH plugin yielding its embedded
      // Connector to Desktop), wait cleanly for its lock to release and take over as `managed`.
      if (!signal.aborted && !this.#stopping && generation === this.#generation && this.#ownership === "attached") {
        void this.#handleAttachedDisconnect(generation);
        return;
      }

      // In managed mode, transient stream errors must reconnect with backoff instead of dying permanently.
      if (this.#ownership !== "managed") return;
      retryAttempt = receivedAny ? 1 : retryAttempt + 1;
      const backoffMs = Math.min(15_000, 1_000 * 2 ** Math.min(retryAttempt - 1, 4));
      await delay(backoffMs, undefined, { signal }).catch(() => undefined);
    }
  }

  async #runPairingsWatch(generation: number, signal: AbortSignal): Promise<void> {
    let retryAttempt = 0;
    while (!signal.aborted && !this.#stopping && generation === this.#generation) {
      const admin = this.#localAdmin;
      if (!admin) return;
      let receivedAny = false;
      try {
        for await (const ev of admin.watch_pairings({ signal })) {
          if (signal.aborted || generation !== this.#generation) return;
          receivedAny = true;
          retryAttempt = 0;
          if (ev.type === "snapshot" && ev.pairings) {
            this.#pendingPairings = ev.pairings.filter(isActivePairing);
            const activeIds = new Set(this.#pendingPairings.map((p) => p.pairing_id));
            for (const id of [...this.#notifiedPairingIds]) {
              if (!activeIds.has(id)) this.#notifiedPairingIds.delete(id);
            }
            for (const p of this.#pendingPairings) this.#maybeNotifyPairing(p);
          } else if (ev.type === "pairing_updated" && ev.pairing) {
            const updated = ev.pairing;
            const rest = this.#pendingPairings.filter((p) => p.pairing_id !== updated.pairing_id);
            if (isActivePairing(updated)) {
              this.#pendingPairings = [...rest, updated];
            } else {
              this.#pendingPairings = rest;
              this.#notifiedPairingIds.delete(updated.pairing_id);
            }
            this.#maybeNotifyPairing(updated);
          } else if (ev.type === "lockout") {
            this.options.onPairingLockout?.(ev);
          }
          this.emit("pairingEvent", ev);
          this.#emitState();
        }
      } catch {
        if (signal.aborted || this.#stopping || generation !== this.#generation) return;
      }
      if (this.#ownership !== "managed") return;
      retryAttempt = receivedAny ? 1 : retryAttempt + 1;
      const backoffMs = Math.min(15_000, 1_000 * 2 ** Math.min(retryAttempt - 1, 4));
      await delay(backoffMs, undefined, { signal }).catch(() => undefined);
    }
  }

  #maybeNotifyPairing(pairing: LocalAdminPairing): void {
    if (pairing.status !== "awaiting_allow" && pairing.status !== "awaiting_approval") return;
    if (this.#notifiedPairingIds.has(pairing.pairing_id)) return;
    this.#notifiedPairingIds.add(pairing.pairing_id);
    this.options.onPairingApprovalNeeded?.(pairing);
  }

  #scheduleTunnelRefresh(generation: number): void {
    if (this.#refreshTimer) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = null;
    }
    const conn = this.#localConnection;
    if (!conn || this.#stopping || generation !== this.#generation) return;
    const targetWallMs = Date.parse(conn.expiresAt) - LOCAL_TUNNEL_REFRESH_MARGIN_MS;
    const msUntilRefresh = Math.max(10_000, targetWallMs - Date.now());
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      if (this.#stopping || generation !== this.#generation) return;
      // Re-check wall clock on timer fire (setTimeout is monotonic; OS sleep/clock skew can fire early).
      const remaining = targetWallMs - Date.now();
      if (remaining > 1_000) {
        this.#scheduleTunnelRefresh(generation);
        return;
      }
      void this.#refreshLocalConnectionInternal(generation).catch(() => {
        if (this.#stopping || generation !== this.#generation) return;
        this.#refreshRetryAttempts += 1;
        const retryMs = Math.min(BACKOFF_MAX_MS, BACKOFF_INITIAL_MS * 2 ** Math.min(this.#refreshRetryAttempts - 1, 5));
        this.#refreshTimer = setTimeout(() => {
          this.#refreshTimer = null;
          if (!this.#stopping && generation === this.#generation) {
            this.#scheduleTunnelRefresh(generation);
          }
        }, retryMs);
        this.#refreshTimer.unref();
      });
    }, Math.min(msUntilRefresh, 2_147_000_000));
    this.#refreshTimer.unref();
  }

  /** Re-evaluates tunnel expiry against the wall clock (e.g. after OS sleep/wake). */
  checkTunnelFreshness(): void {
    if (this.#stopping || !this.#localConnection || !this.#localAdmin) return;
    const generation = this.#generation;
    const targetWallMs = Date.parse(this.#localConnection.expiresAt) - LOCAL_TUNNEL_REFRESH_MARGIN_MS;
    if (!Number.isFinite(targetWallMs) || Date.now() >= targetWallMs) {
      void this.#refreshLocalConnectionInternal(generation).catch(() => {
        if (!this.#stopping && generation === this.#generation) {
          this.#scheduleTunnelRefresh(generation);
        }
      });
    } else {
      this.#scheduleTunnelRefresh(generation);
    }
  }

  async #refreshLocalConnectionInternal(generation: number): Promise<DesktopLocalConnection> {
    const admin = this.#requireAdmin();
    const tun = await admin.open_local_tunnel(undefined, LOCAL_TUNNEL_TTL_SECONDS, "desktop");
    if (generation !== this.#generation) {
      return {
        routerUrl: tun.router_url,
        httpUrl: tun.http_url,
        credential: tun.credential,
        deviceId: tun.device_id,
        expiresAt: tun.expires_at,
      };
    }
    this.#refreshRetryAttempts = 0;
    this.#localConnection = {
      routerUrl: tun.router_url,
      httpUrl: tun.http_url,
      credential: tun.credential,
      deviceId: tun.device_id,
      expiresAt: tun.expires_at,
    };
    this.#emitLocalConnection();
    this.#scheduleTunnelRefresh(generation);
    return { ...this.#localConnection };
  }

  async refreshLocalConnection(): Promise<DesktopLocalConnection> {
    return this.#refreshLocalConnectionInternal(this.#generation);
  }

  // ── Conflict resolution & stop ─────────────────────────────────────────────────────────────────────────────────

  async resolveConflict(action: ConflictAction): Promise<DesktopStateSnapshot> {
    if (action === "quit") {
      this.options.onQuitRequested?.();
      return this.getState();
    }
    return this.#exclusive(async () => {
      const conflict = this.#conflict;
      if (action === "replace" && conflict) {
        if (conflict.kind === "incompatible_version") {
          await this.#shutdownExistingForReplace();
        } else if (conflict.kind === "unresponsive_lock" && conflict.pid) {
          await this.#killUnresponsivePid(conflict.pid, this.#conflictLockNonce ?? undefined);
        }
      }
      this.#stopping = false;
      this.#clearTimers();
      await this.#startInternal();
      return this.getState();
    });
  }

  async #shutdownExistingForReplace(): Promise<void> {
    const discovery = readDiscovery(this.dataDir);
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
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    const lPath = path.join(this.dataDir, "connector.lock");
    while (Date.now() < deadline) {
      if (!existsSync(lPath)) return;
      const cur = readLock(this.dataDir);
      if (!cur || cur.instance_nonce !== oldNonce) return;
      if (oldPid !== process.pid && !isPidAlive(oldPid)) return;
      await delay(50);
    }
  }

  async #killUnresponsivePid(pid: number, expectedNonce?: string): Promise<void> {
    if (pid === process.pid || !isPidAlive(pid)) return;
    // Re-read connector.lock to prevent PID-reuse races if the stale process exited while the dialog was open.
    const currentLock = readLock(this.dataDir);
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
    const stillHeld = readLock(this.dataDir);
    if (!stillHeld || stillHeld.pid !== pid || (expectedNonce && stillHeld.instance_nonce !== expectedNonce)) {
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

  /**
   * Restarts the local Connector cleanly (never leaves the desktop without a Connector):
   * - In `managed` mode: stops the managed child and immediately spawns a fresh one.
   * - In `attached` mode: disconnects from the external Connector and re-probes/re-attaches
   *   (or spawns a managed Connector if the external one exited).
   */
  async restart(): Promise<DesktopStateSnapshot> {
    // Preempt any in-flight start wait immediately before entering the mutex.
    this.#stopping = true;
    this.#generation += 1;
    this.#clearTimers();
    return this.#exclusive(async () => {
      this.#stopping = true;
      this.#generation += 1;
      this.#clearTimers();
      const child = this.#child;
      this.#child = null;

      await this.#teardownStreamsAndMesh();
      if (child) {
        await this.#terminateChild(child);
      }

      this.#stopping = false;
      this.#restartAttempts = 0;
      this.#conflict = null;
      this.#status = null;
      this.#localConnection = null;
      this.#pendingPairings = [];
      this.#lastError = null;
      this.#lastObservedDeviceId = undefined;
      this.#emitLocalConnection();

      await this.#startInternal();
      return this.getState();
    });
  }

  /**
   * Internal teardown used on app quit and tests (not exposed as a user-facing stop action):
   * - In `attached` mode: ONLY disconnects our Mesh; the external Connector stays alive.
   * - In `managed` mode: closes child stdin (`--shutdown-on-stdin-close`) and waits for clean exit.
   */
  async stop(): Promise<DesktopStateSnapshot> {
    // Preempt any in-flight startup immediately so stop() does not wait behind a 20s spawn timeout.
    this.#stopping = true;
    this.#generation += 1;
    this.#clearTimers();
    return this.#exclusive(async () => {
      this.#stopping = true;
      this.#generation += 1;
      this.#clearTimers();
      const child = this.#child;
      this.#child = null;

      await this.#teardownStreamsAndMesh();
      if (child) {
        await this.#terminateChild(child);
      }

      this.#ownership = "stopped";
      this.#conflict = null;
      this.#attachedPid = null;
      this.#attachedNonce = null;
      this.#status = null;
      this.#localConnection = null;
      this.#pendingPairings = [];
      this.#lastError = null;
      this.#lastObservedDeviceId = undefined;
      this.#emitLocalConnection();
      this.#emitState();
      return this.getState();
    });
  }

  async stopForQuit(): Promise<void> {
    await this.stop();
  }

  /**
   * Stops the local Connector completely for Factory Reset so every SQLite/lock file handle
   * on `dataDir` is released before deletion (macOS & Windows safe):
   * 1. Best-effort `logout(unbind: true)` (bounded 4s) if currently logged in.
   * 2. Stops managed child OR shuts down an attached external Connector via `LocalAdmin/shutdown`.
   * 3. Verifies no live process still holds `connector.lock` on `dataDir`, refusing to proceed
   *    if a stubborn external process cannot be stopped (prevents half-reset state).
   */
  async stopForFactoryReset(): Promise<void> {
    this.#stopping = true;
    this.#generation += 1;
    this.#clearTimers();
    return this.#exclusive(async () => {
      // Best-effort remote unbind before tearing down local state.
      if (this.#localAdmin && this.#status?.logged_in) {
        const logoutWork = this.#localAdmin.logout(true).catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 4_000);
          timer.unref?.();
        });
        try {
          await Promise.race([logoutWork, timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      this.#stopping = true;
      this.#generation += 1;
      this.#clearTimers();
      const prevMode = this.#ownership;
      const child = this.#child;
      this.#child = null;

      await this.#teardownStreamsAndMesh();
      if (child) {
        await this.#terminateChild(child);
      }

      // If attached to an external Connector (or a lock still exists), request clean LocalAdmin shutdown.
      if (prevMode === "attached" || existsSync(path.join(this.dataDir, "connector.lock"))) {
        await this.#shutdownExistingForReplace();
      }

      const remainingLock = readLock(this.dataDir);
      if (remainingLock && remainingLock.pid !== process.pid && isPidAlive(remainingLock.pid)) {
        throw new Error(
          `A local Connector process (PID ${remainingLock.pid}) is still running and holding ${this.dataDir}. Close it first and try again.`,
        );
      }

      this.#ownership = "stopped";
      this.#conflict = null;
      this.#attachedPid = null;
      this.#attachedNonce = null;
      this.#status = null;
      this.#localConnection = null;
      this.#pendingPairings = [];
      this.#lastError = null;
      this.#lastObservedDeviceId = undefined;
      this.#emitLocalConnection();
      this.#emitState();
    });
  }

  async #handleAttachedDisconnect(generation: number): Promise<void> {
    const prevPid = this.#attachedPid;
    const prevNonce = this.#attachedNonce;
    this.#attachedPid = null;
    this.#attachedNonce = null;

    await this.#teardownStreamsAndMesh();
    if (this.#stopping || generation !== this.#generation) return;

    this.#ownership = "stopped";
    this.#status = null;
    this.#localConnection = null;
    this.#pendingPairings = [];
    this.#emitLocalConnection();
    this.#emitState();

    if (this.options.autoRestart === false) return;

    // Wait briefly for a gracefully shutting-down external Connector to release `connector.lock`
    // so taking over does not race into a spurious `lock_held_unresponsive` conflict prompt.
    if (prevNonce !== null || prevPid !== null) {
      const deadline = Date.now() + STOP_TIMEOUT_MS;
      const lockPath = path.join(this.dataDir, "connector.lock");
      while (!this.#stopping && generation === this.#generation && Date.now() < deadline) {
        if (!existsSync(lockPath)) break;
        const lock = readLock(this.dataDir);
        if (!lock || (prevNonce && lock.instance_nonce !== prevNonce)) break;
        if (prevPid !== null && prevPid !== process.pid && !isPidAlive(prevPid)) break;
        const discovery = readDiscovery(this.dataDir);
        if (discovery) {
          const alive = await this.#probeDiscovery(discovery, 400);
          if (alive) break;
        }
        await delay(50);
      }
    }

    if (this.#stopping || generation !== this.#generation) return;
    await this.#exclusive(async () => {
      if (this.#stopping || generation !== this.#generation) return;
      await this.#startInternal();
    }).catch(() => undefined);
  }

  #clearTimers(): void {
    if (this.#refreshTimer) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = null;
    }
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
    if (this.#hostUpdateThrottleTimer) {
      clearTimeout(this.#hostUpdateThrottleTimer);
      this.#hostUpdateThrottleTimer = null;
    }
  }

  async #teardownStreamsAndMesh(): Promise<void> {
    this.#watchAbort?.abort();
    this.#watchAbort = null;
    this.#loginWatchAbort?.abort();
    this.#loginWatchAbort = null;
    const mesh = this.#adminMesh;
    this.#adminMesh = null;
    this.#localAdmin = null;
    if (mesh) await mesh.close().catch(() => undefined);
  }

  async #terminateChild(child: ChildProcess): Promise<void> {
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
        timer.unref?.();
        child.once("exit", onExit);
      });
    };

    // Preferred graceful path: close stdin (`--shutdown-on-stdin-close`).
    try {
      child.stdin?.end();
    } catch {
      // ignore broken pipe
    }
    if (await waitExit(STOP_TIMEOUT_MS)) return;
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    if (await waitExit(2_000)) return;
    // Escalate to SIGKILL on process tree (Windows taskkill /T /F or POSIX group/pid kill).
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

  // ── Delegated LocalAdmin RPCs (SSO, enrollment, pairings) ──────────────────────────────────────────────────────

  async authStatus(): Promise<LocalAdminAuthStatus> {
    return this.#requireAdmin().auth_status();
  }

  async loginStart(input?: {
    serverUrl?: string;
    openBrowser?: boolean;
    watch?: boolean;
  }): Promise<LocalAdminLoginStart> {
    const admin = this.#requireAdmin();
    const serverUrl = input?.serverUrl?.trim() || this.options.getDefaultServerUrl?.().trim() || undefined;
    const started = await admin.login_start(serverUrl, "full");
    if (input?.openBrowser !== false && this.options.openExternal) {
      const target = started.verification_uri_complete ?? started.verification_uri;
      if (/^https?:\/\//u.test(target)) {
        await Promise.resolve(this.options.openExternal(target)).catch(() => undefined);
      }
    }
    if (input?.watch !== false) {
      this.#startLoginWatch(this.#generation);
    }
    return started;
  }

  async loginHandoffStart(input: {
    serverUrl: string;
    userId: string;
    loginToken: string;
    watch?: boolean;
  }): Promise<LocalAdminLoginHandoffStart> {
    const admin = this.#requireAdmin();
    const started = await admin.login_handoff_start(
      input.serverUrl.trim(),
      input.userId.trim(),
      input.loginToken.trim(),
    );
    if (input.watch !== false) {
      this.#startLoginWatch(this.#generation);
    }
    return started;
  }

  #startLoginWatch(generation: number): void {
    this.#loginWatchAbort?.abort();
    const abort = new AbortController();
    this.#loginWatchAbort = abort;
    const admin = this.#localAdmin;
    if (!admin) return;
    void (async () => {
      try {
        for await (const state of admin.login_watch({ signal: abort.signal })) {
          if (abort.signal.aborted || generation !== this.#generation) return;
          if (state.status === "approved") {
            const fresh = await admin.status().catch(() => null);
            if (fresh && generation === this.#generation) {
              this.#status = fresh;
              this.#emitState();
            }
            return;
          }
          if (state.status === "denied" || state.status === "expired" || state.status === "none") {
            return;
          }
        }
      } catch {
        // ignore cancel/close
      }
    })();
  }

  async loginPoll(): Promise<LocalAdminLoginState> {
    const admin = this.#requireAdmin();
    const res = await admin.login_poll();
    if (res.status === "approved") {
      this.#status = await admin.status();
      this.#emitState();
    }
    return res;
  }

  async loginCancel(): Promise<LocalAdminLoginCancelResponse> {
    this.#loginWatchAbort?.abort();
    this.#loginWatchAbort = null;
    const admin = this.#requireAdmin();
    const res = await admin.login_cancel();
    const fresh = await admin.status().catch(() => null);
    if (fresh) {
      this.#status = fresh;
      this.#emitState();
    }
    return res;
  }

  async getAccessToken(minValiditySeconds?: number): Promise<LocalAdminAccessToken> {
    return this.#requireAdmin().get_access_token(minValiditySeconds);
  }

  async logout(options?: { unbind?: boolean }): Promise<LocalAdminLogoutResponse> {
    const admin = this.#requireAdmin();
    const res = await admin.logout(options?.unbind ?? false, { timeoutMs: 45_000 });
    this.#status = await admin.status();
    this.#lastObservedDeviceId = this.#status.device_id;
    await this.#refreshLocalConnectionInternal(this.#generation).catch(() => undefined);
    this.#emitState();
    return res;
  }

  async enrollOnline(mode: DeviceMode): Promise<LocalAdminStatus> {
    const admin = this.#requireAdmin();
    const st = await admin.online(mode, { timeoutMs: 45_000 });
    this.#status = st;
    this.#lastObservedDeviceId = st.device_id;
    await this.#refreshLocalConnectionInternal(this.#generation);
    this.#emitState();
    return st;
  }

  async goOnline(): Promise<LocalAdminStatus> {
    const admin = this.#requireAdmin();
    const st = await admin.online(undefined, { timeoutMs: 45_000 });
    this.#status = st;
    this.#lastObservedDeviceId = st.device_id;
    if (st.device_id && this.#localConnection?.deviceId !== st.device_id) {
      await this.#refreshLocalConnectionInternal(this.#generation);
    }
    this.#emitState();
    return st;
  }

  async goOffline(): Promise<LocalAdminStatus> {
    const admin = this.#requireAdmin();
    const st = await admin.offline({ timeoutMs: 45_000 });
    this.#status = st;
    this.#emitState();
    return st;
  }

  async switchMode(mode: DeviceMode): Promise<LocalAdminStatus> {
    const admin = this.#requireAdmin();
    const st = await admin.switch_mode(mode, { timeoutMs: 45_000 });
    this.#status = st;
    this.#emitState();
    return st;
  }

  async setMcp(allow: boolean): Promise<LocalAdminMcpResponse> {
    const admin = this.#requireAdmin();
    const res = await admin.set_mcp(allow);
    this.#status = await admin.status();
    this.#emitState();
    return res;
  }

  async setMcpPolicy(policy: {
    allowLocalMcp?: boolean;
    allowCloudMcp?: boolean;
  }): Promise<LocalAdminMcpResponse> {
    const admin = this.#requireAdmin();
    const res = await admin.set_mcp_policy(policy.allowLocalMcp, policy.allowCloudMcp);
    this.#status = await admin.status();
    this.#emitState();
    return res;
  }

  async getLocalMcp(): Promise<LocalAdminLocalMcpConfig> {
    const admin = this.#requireAdmin();
    return admin.get_local_mcp();
  }

  async rotateLocalMcpToken(): Promise<LocalAdminLocalMcpConfig> {
    const admin = this.#requireAdmin();
    return admin.rotate_local_mcp_token();
  }

  async listPairings(includeTerminal = false): Promise<LocalAdminPairing[]> {
    const res = await this.#requireAdmin().list_pairings(includeTerminal);
    return res.pairings;
  }

  async resolvePairing(input: {
    pairingId: string;
    decision: "allow" | "approve" | "reject";
    sasCode?: string;
  }): Promise<LocalAdminResolvePairingResponse> {
    return this.#requireAdmin().resolve_pairing(input.pairingId, input.decision, input.sasCode);
  }

  async listClients(): Promise<PairedClientsListResponse> {
    return this.#requireAdmin().list_clients();
  }

  async revokeClient(clientPubKey: string): Promise<RevokePairedClientResponse> {
    return this.#requireAdmin().revoke_client(clientPubKey);
  }

  async setServiceProxy(input: {
    mode: "system" | "direct" | "custom";
    url: string | null;
    no_proxy: string | null;
  }): Promise<void> {
    if (!this.#localAdmin) return;
    await this.#localAdmin.set_service_proxy(input.mode, input.url, input.no_proxy);
  }

  async setTelemetry(enabled: boolean): Promise<LocalAdminTelemetryResponse> {
    const admin = this.#requireAdmin();
    const res = await admin.set_telemetry(enabled);
    this.#status = await admin.status();
    this.#emitState();
    return res;
  }

  // ── Independent LAN / VPN service & outbound LAN peers ──

  async getLanStatus(): Promise<LanStatus> {
    return this.#requireAdmin().lan_status();
  }

  async updateLanSettings(patch: {
    enabled?: boolean;
    port?: number;
    bind_mode?: "all" | "selected";
    selected_interfaces?: string[];
    custom_endpoints?: string[];
    mdns_enabled?: boolean;
    allow_jump_relay?: boolean;
    allow_being_relayed?: boolean;
  }): Promise<LanStatus> {
    const admin = this.#requireAdmin();
    const res = await admin.lan_update_settings(
      patch.enabled,
      patch.port,
      patch.bind_mode,
      patch.selected_interfaces,
      patch.custom_endpoints,
      patch.mdns_enabled,
      patch.allow_jump_relay,
      patch.allow_being_relayed,
    );
    this.#status = await admin.status();
    this.#emitState();
    return res;
  }

  async createLanPairingQr(ttlSeconds?: number): Promise<LocalAdminLanPairingQr> {
    return this.#requireAdmin().lan_create_pairing_qr(ttlSeconds);
  }

  async listLanPairedClients(): Promise<LocalAdminLanPairedClientsResponse> {
    return this.#requireAdmin().lan_list_paired_clients();
  }

  async updateLanPairedClient(input: {
    client_pub_key: string;
    allow_relay_through?: boolean;
    client_label?: string;
  }): Promise<LanPairedClientInfo> {
    return this.#requireAdmin().lan_update_paired_client(
      input.client_pub_key,
      input.allow_relay_through,
      input.client_label,
    );
  }

  async revokeLanPairedClient(clientPubKey: string): Promise<LocalAdminLanRevokeResponse> {
    return this.#requireAdmin().lan_revoke_paired_client(clientPubKey);
  }

  async discoverLanDevices(input?: {
    timeout_ms?: number;
    known_device_ids?: string[];
  }): Promise<LocalAdminLanDiscoverResponse> {
    return this.#requireAdmin().lan_discover(input?.timeout_ms, input?.known_device_ids, {
      timeoutMs: 12_000,
    });
  }

  async probeLanEndpoints(input: {
    endpoints: string[];
    expected_device_id?: string;
    expected_e2e_public_key?: string;
  }): Promise<LocalAdminLanProbeResponse> {
    return this.#requireAdmin().lan_probe(
      input.endpoints,
      input.expected_device_id,
      input.expected_e2e_public_key,
      { timeoutMs: 10_000 },
    );
  }

  async startLanPeerPairing(input: {
    uri?: string;
    endpoints?: string[];
    client_label?: string;
    allow_relay?: boolean;
    known_device_ids?: string[];
  }): Promise<LocalAdminLanPeerPairStartResponse> {
    return this.#requireAdmin().lan_peer_pair_start(
      input.uri,
      input.endpoints,
      input.client_label,
      input.allow_relay,
      input.known_device_ids,
      { timeoutMs: 15_000 },
    );
  }

  async pollLanPeerPairing(pairingId: string): Promise<LocalAdminLanPeerPairPollResponse> {
    return this.#requireAdmin().lan_peer_pair_poll(pairingId, { timeoutMs: 10_000 });
  }

  async cancelLanPeerPairing(pairingId: string): Promise<LocalAdminLanPeerPairCancelResponse> {
    return this.#requireAdmin().lan_peer_pair_cancel(pairingId);
  }

  async listLanPeers(): Promise<LocalAdminLanPeersResponse> {
    return this.#requireAdmin().lan_peer_list();
  }

  async updateLanPeer(input: {
    peer_device_id: string;
    allow_relay?: boolean;
    pinned_endpoint?: string | null;
    custom_endpoints?: string[];
    name?: string;
  }): Promise<LanPeerInfo> {
    return this.#requireAdmin().lan_peer_update(
      input.peer_device_id,
      input.allow_relay,
      input.pinned_endpoint,
      input.custom_endpoints,
      input.name,
    );
  }

  async removeLanPeer(peerDeviceId: string): Promise<LocalAdminLanPeerRemoveResponse> {
    return this.#requireAdmin().lan_peer_remove(peerDeviceId);
  }

  async reconnectLanPeer(peerDeviceId: string): Promise<LanPeerInfo> {
    return this.#requireAdmin().lan_peer_reconnect(peerDeviceId, { timeoutMs: 15_000 });
  }
}
