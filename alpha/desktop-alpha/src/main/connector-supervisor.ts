/**
 * `ConnectorSupervisor`: Electron main-process supervisor for `connector-v3` (spec §2).
 *
 * Built on Cordis v4 + `meshcall/cordis`:
 *   1. Probes `dataDir/local-admin.json` (`aa.v3.LocalAdmin/status`):
 *      - Live & compatible version -> `attached` mode (connects without spawning; NEVER kills on quit).
 *      - Live & incompatible version -> `conflict` mode (waits for user `replace` or `quit`).
 *      - Not running -> `managed` mode (`ELECTRON_RUN_AS_NODE=1` + `serve --rpc --shutdown-on-stdin-close`,
 *        parses single-line `ready` JSON on stdout; closes child stdin on quit for graceful shutdown).
 *   2. Mounts an isolated Cordis `LocalAdminSession` Fiber (`MeshCallClientService` + generated
 *      `LocalAdminRpcPlugin` + `StatusWatchPlugin` + `PairingsWatchPlugin` + `HostUpdateBridgePlugin`
 *      + `TunnelRefreshPlugin` + `LoginWatchPlugin`). Disposing the session Fiber atomically tears
 *      down every active RPC stream, timer, and the Mesh client.
 *   3. Hosts single-sign-on (`login_start(access_level="full")`, `get_access_token`, `logout`).
 */

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import * as path from "node:path";

import { Context } from "cordis";
import type { CordisRpcClient } from "meshcall/cordis";

import type {
  DeviceRemoteUpdateState,
  LanPairedClientInfo,
  LanPeerInfo,
  LanStatus,
  LocalAdminAccessToken,
  LocalAdminAuthStatus,
  LocalAdminClient,
  LocalAdminHostUpdateCommand,
  LocalAdminLanDiscoverResponse,
  LocalAdminLanPairedClientsResponse,
  LocalAdminLanPairingQr,
  LocalAdminLanPeerPairCancelResponse,
  LocalAdminLanPeerPairPollResponse,
  LocalAdminLanPeerPairStartResponse,
  LocalAdminLanPeerRemoveResponse,
  LocalAdminLanPeersResponse,
  LocalAdminLanProbeResponse,
  LocalAdminLanRevokeResponse,
  LocalAdminLocalMcpConfig,
  LocalAdminLoginCancelResponse,
  LocalAdminLoginHandoffStart,
  LocalAdminLoginStart,
  LocalAdminLoginState,
  LocalAdminLogoutResponse,
  LocalAdminMcpResponse,
  LocalAdminPairing,
  LocalAdminPairingEvent,
  LocalAdminResolvePairingResponse,
  LocalAdminStatus,
  LocalAdminTelemetryResponse,
  PairedClientsListResponse,
  RevokePairedClientResponse,
} from "../../generated/local-admin.js";
import type {
  ConflictAction,
  DesktopConflictInfo,
  DesktopLocalConnection,
  DesktopOwnershipMode,
  DesktopStateSnapshot,
  DeviceMode,
} from "../shared/bridge.js";
import {
  isActivePairing,
  isCompatibleConnectorVersion,
  isPidAlive,
  killUnresponsiveConnectorPid,
  PROBE_TIMEOUT_MS,
  probeDiscovery,
  readDiscovery,
  readLock,
  resolveEffectiveStatusDeviceName,
  shutdownExistingConnectorForReplace,
  spawnManagedConnector,
  terminateConnectorChild,
  waitForAttachedConnectorExit,
  type ConnectorSpawnError,
} from "./cordis/connector-process.js";
import {
  createLocalAdminSession,
  type ActiveLocalAdminSession,
} from "./cordis/connector-session.js";

export { isCompatibleConnectorVersion, resolveEffectiveStatusDeviceName };

export const EXPECTED_CONNECTOR_VERSION = "3.0.1";

const LOCAL_TUNNEL_TTL_SECONDS = 24 * 3600;
const LOCAL_TUNNEL_REFRESH_MARGIN_MS = 5 * 60_000;
const BACKOFF_INITIAL_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

export interface ConnectorSupervisorOptions {
  /** Entry script for `connector-v3` (`desktop-entry.mjs` or `connector-v3/dist/src/cli.js`). */
  entry: string;
  /** Fallback Electron / Node executable (`process.execPath`). */
  execPath: string;
  /**
   * Optional bundled standard Node.js runtime (`connector/bin/node-<platform>-<arch>[.exe]`).
   * Because `@lydell/node-pty` uses Node-API (`_napi_register_module_v1`, ABI-independent across
   * Node >=22 and Electron) and SQLite uses built-in `node:sqlite`, managed Connector spawns
   * directly on this standard Node binary without `ELECTRON_RUN_AS_NODE=1` whenever present.
   */
  bundledNodeBin?: string | null;
  /** Shared Connector data directory (`~/.agents-anywhere/connector-v3`). */
  dataDir: string;
  /** Environment supplier (evaluated at spawn time so login-shell PATH is included). */
  env: () => NodeJS.ProcessEnv;
  /** Optional parent Cordis Context (creates a standalone root Context when omitted). */
  cordisContext?: Context;
  /** Expected Connector version for attach compatibility (default `3.0.1`). */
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

export class ConnectorSupervisor extends EventEmitter {
  readonly options: ConnectorSupervisorOptions;
  readonly expectedVersion: string;

  readonly #ctx: Context;
  readonly #ownsContext: boolean;

  #ownership: DesktopOwnershipMode = "stopped";
  #conflict: DesktopConflictInfo | null = null;
  #status: LocalAdminStatus | null = null;
  #localConnection: DesktopLocalConnection | null = null;
  #pendingPairings: LocalAdminPairing[] = [];
  #lastError: string | null = null;

  #child: ChildProcess | null = null;
  #session: ActiveLocalAdminSession | null = null;
  #restartTimer: NodeJS.Timeout | null = null;
  #restartAttempts = 0;
  #latestHostUpdateState: DeviceRemoteUpdateState | null = null;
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
    if (options.cordisContext) {
      this.#ctx = options.cordisContext;
      this.#ownsContext = false;
    } else {
      this.#ctx = new Context();
      this.#ownsContext = true;
    }
  }

  /** Cordis v4 Context hosting this supervisor's LocalAdmin session and watch Fibers. */
  get cordis(): Context {
    return this.#ctx;
  }

  /** Currently active Cordis LocalAdmin session Fiber, if connected. */
  get activeSession(): ActiveLocalAdminSession | null {
    return this.#session;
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

  #requireAdmin(): CordisRpcClient<LocalAdminClient> {
    if (!this.#session) {
      throw new Error("Connector is not connected");
    }
    return this.#session.admin;
  }

  // ── Lifecycle: start / attach / managed / conflict / stop ──────────────────────────────────────────────────────

  async start(): Promise<DesktopStateSnapshot> {
    return this.#exclusive(async () => {
      this.#stopping = false;
      this.#clearRestartTimer();
      if ((this.#ownership === "managed" || this.#ownership === "attached") && this.#session) {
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
      if (child) await terminateConnectorChild(child);
      this.#scheduleBackoffRestart(generation);
    }
  }

  async #tryAttachExisting(generation: number): Promise<boolean> {
    const discovery = readDiscovery(this.dataDir);
    if (!discovery) return false;
    const probed = await probeDiscovery(discovery, PROBE_TIMEOUT_MS);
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

    const session = await createLocalAdminSession(this.#ctx, {
      routerUrl: discovery.router_url,
      adminToken: discovery.admin_token,
    });
    let tun: Awaited<ReturnType<LocalAdminClient["open_local_tunnel"]>>;
    try {
      if (this.#stopping || generation !== this.#generation) return true;
      tun = await session.admin.open_local_tunnel(undefined, LOCAL_TUNNEL_TTL_SECONDS, "desktop");
      if (this.#stopping || generation !== this.#generation) return true;
      this.#session = session;
    } finally {
      if (this.#session !== session) await session.dispose();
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
    void this.#syncServiceProxyBestEffort(session.admin);
    await this.#mountSessionPlugins(session, generation);
    return true;
  }

  #resolveSpawnRuntime(): { execPath: string; useElectronAsNode: boolean } {
    const bundledNode = this.options.bundledNodeBin?.trim();
    if (bundledNode && existsSync(bundledNode)) {
      return { execPath: bundledNode, useElectronAsNode: false };
    }
    return { execPath: this.options.execPath, useElectronAsNode: true };
  }

  #childEnv(useElectronAsNode: boolean): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.options.env() };
    if (useElectronAsNode) {
      env.ELECTRON_RUN_AS_NODE = "1";
    } else {
      delete env.ELECTRON_RUN_AS_NODE;
    }
    env.AA_CONNECTOR_DATA_DIR = this.dataDir;
    return env;
  }

  async #spawnManaged(generation: number): Promise<void> {
    let child: ChildProcess | null = null;
    let ready;
    const runtime = this.#resolveSpawnRuntime();
    try {
      const spawned = await spawnManagedConnector({
        execPath: runtime.execPath,
        entry: this.options.entry,
        dataDir: this.dataDir,
        env: this.#childEnv(runtime.useElectronAsNode),
        extraServeArgs: this.options.extraServeArgs,
        onChildSpawned: (spawnedChild) => {
          child = spawnedChild;
          this.#child = spawnedChild;
        },
        onChildExited: (exitedChild) => {
          if (this.#child === exitedChild) this.#child = null;
        },
        onUnexpectedExit: (_exitedChild, code, signal) => {
          if (!this.#stopping && generation === this.#generation && this.#ownership === "managed") {
            void this.#handleManagedCrash(generation, code, signal);
          }
        },
      });
      child = spawned.child;
      ready = spawned.ready;
    } catch (err) {
      const e = err as ConnectorSpawnError;
      if (child && this.#child === child) {
        this.#child = null;
        await terminateConnectorChild(child);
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
      await terminateConnectorChild(child);
      return;
    }

    const session = await createLocalAdminSession(this.#ctx, {
      routerUrl: ready.router_url,
      adminToken: ready.admin_token,
    });
    let status: LocalAdminStatus;
    try {
      status = await session.admin.status();
      if (this.#stopping || generation !== this.#generation) {
        await terminateConnectorChild(child);
        return;
      }
      if (this.#child !== child) throw new Error("Connector exited during startup");
      this.#session = session;
    } finally {
      if (this.#session !== session) await session.dispose();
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
    void this.#syncServiceProxyBestEffort(session.admin);
    await this.#mountSessionPlugins(session, generation);
  }

  async #mountSessionPlugins(
    session: ActiveLocalAdminSession,
    generation: number,
  ): Promise<void> {
    await session.startBackgroundPlugins({
      onStatus: async (st) => {
        if (this.#stopping || generation !== this.#generation) return;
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
      },
      onAttachedDisconnect: () => {
        if (!this.#stopping && generation === this.#generation && this.#ownership === "attached") {
          void this.#handleAttachedDisconnect(generation);
        }
      },
      shouldRetryWatches: () =>
        !this.#stopping && generation === this.#generation && this.#ownership === "managed",
      shouldRetryHostUpdateWatch: () =>
        !this.#stopping &&
        generation === this.#generation &&
        (this.#ownership === "managed" || this.#ownership === "attached"),
      onPairingEvent: (ev) => {
        if (this.#stopping || generation !== this.#generation) return;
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
      },
      getHostUpdateState: () =>
        this.#latestHostUpdateState ?? this.options.getHostUpdateState?.() ?? null,
      onHostUpdateCommand: this.options.onHostUpdateCommand,
      onRefreshTunnel: () => this.#refreshLocalConnectionInternal(generation),
      getLocalConnection: () => this.#localConnection,
    });
  }

  async #syncServiceProxyBestEffort(admin: CordisRpcClient<LocalAdminClient>): Promise<void> {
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
    await this.#disposeActiveSession();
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

  /**
   * Pushes Desktop's latest update state to Connector `aa.v3.LocalAdmin/report_host_update_state`
   * (immediately on status transitions, throttled to 250ms while downloading).
   */
  reportHostUpdateState(state: DeviceRemoteUpdateState): void {
    this.#latestHostUpdateState = { ...state };
    if (this.#stopping) return;
    this.#session?.reportHostUpdateState(state);
  }

  #maybeNotifyPairing(pairing: LocalAdminPairing): void {
    if (pairing.status !== "awaiting_allow" && pairing.status !== "awaiting_approval") return;
    if (this.#notifiedPairingIds.has(pairing.pairing_id)) return;
    this.#notifiedPairingIds.add(pairing.pairing_id);
    this.options.onPairingApprovalNeeded?.(pairing);
  }

  /** Re-evaluates tunnel expiry against the wall clock (e.g. after OS sleep/wake). */
  checkTunnelFreshness(): void {
    if (this.#stopping) return;
    this.#session?.checkTunnelFreshness();
  }

  async #refreshLocalConnectionInternal(generation: number): Promise<DesktopLocalConnection> {
    const admin = this.#requireAdmin();
    const tun = await admin.open_local_tunnel(undefined, LOCAL_TUNNEL_TTL_SECONDS, "desktop");
    const nextConn: DesktopLocalConnection = {
      routerUrl: tun.router_url,
      httpUrl: tun.http_url,
      credential: tun.credential,
      deviceId: tun.device_id,
      expiresAt: tun.expires_at,
    };
    if (generation !== this.#generation) {
      return nextConn;
    }
    this.#localConnection = nextConn;
    this.#emitLocalConnection();
    this.#session?.scheduleTunnelRefresh(nextConn);
    return { ...nextConn };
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
          await shutdownExistingConnectorForReplace(this.dataDir);
        } else if (conflict.kind === "unresponsive_lock" && conflict.pid) {
          await killUnresponsiveConnectorPid(
            this.dataDir,
            conflict.pid,
            this.#conflictLockNonce ?? undefined,
          );
        }
      }
      this.#stopping = false;
      this.#clearRestartTimer();
      await this.#startInternal();
      return this.getState();
    });
  }

  /**
   * Restarts the local Connector cleanly (never leaves the desktop without a Connector):
   * - In `managed` mode: stops the managed child and immediately spawns a fresh one.
   * - In `attached` mode: disconnects from the external Connector and re-probes/re-attaches
   *   (or spawns a managed Connector if the external one exited).
   */
  async restart(): Promise<DesktopStateSnapshot> {
    this.#stopping = true;
    this.#generation += 1;
    this.#clearRestartTimer();
    return this.#exclusive(async () => {
      this.#stopping = true;
      this.#generation += 1;
      this.#clearRestartTimer();
      const child = this.#child;
      this.#child = null;

      await this.#disposeActiveSession();
      if (child) {
        await terminateConnectorChild(child);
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
   * - In `attached` mode: ONLY disconnects our Cordis session/Mesh; the external Connector stays alive.
   * - In `managed` mode: closes child stdin (`--shutdown-on-stdin-close`) and waits for clean exit.
   */
  async stop(): Promise<DesktopStateSnapshot> {
    this.#stopping = true;
    this.#generation += 1;
    this.#clearRestartTimer();
    return this.#exclusive(async () => {
      this.#stopping = true;
      this.#generation += 1;
      this.#clearRestartTimer();
      const child = this.#child;
      this.#child = null;

      await this.#disposeActiveSession();
      if (child) {
        await terminateConnectorChild(child);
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
    if (this.#ownsContext) {
      await this.#ctx.fiber.dispose().catch(() => undefined);
    }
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
    this.#clearRestartTimer();
    return this.#exclusive(async () => {
      if (this.#session && this.#status?.logged_in) {
        const logoutWork = this.#session.admin.logout(true).catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 4_000);
        });
        try {
          await Promise.race([logoutWork, timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      this.#stopping = true;
      this.#generation += 1;
      this.#clearRestartTimer();
      const prevMode = this.#ownership;
      const child = this.#child;
      this.#child = null;

      await this.#disposeActiveSession();
      if (child) {
        await terminateConnectorChild(child);
      }

      if (prevMode === "attached" || existsSync(path.join(this.dataDir, "connector.lock"))) {
        await shutdownExistingConnectorForReplace(this.dataDir);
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

    await this.#disposeActiveSession();
    if (this.#stopping || generation !== this.#generation) return;

    this.#ownership = "stopped";
    this.#status = null;
    this.#localConnection = null;
    this.#pendingPairings = [];
    this.#emitLocalConnection();
    this.#emitState();

    if (this.options.autoRestart === false) return;

    await waitForAttachedConnectorExit(
      this.dataDir,
      prevPid,
      prevNonce,
      () => this.#stopping || generation !== this.#generation,
    );

    if (this.#stopping || generation !== this.#generation) return;
    await this.#exclusive(async () => {
      if (this.#stopping || generation !== this.#generation) return;
      await this.#startInternal();
    }).catch(() => undefined);
  }

  #clearRestartTimer(): void {
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
  }

  async #disposeActiveSession(): Promise<void> {
    const session = this.#session;
    this.#session = null;
    if (session) {
      await session.dispose();
    }
  }

  // ── Delegated LocalAdmin RPCs (SSO, enrollment, pairings, LAN) ─────────────────────────────────────────────────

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
    this.#session?.startLoginWatch((fresh) => {
      if (generation === this.#generation) {
        this.#status = fresh;
        this.#emitState();
      }
    });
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
    this.#session?.cancelLoginWatch();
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
    return this.#requireAdmin().get_local_mcp();
  }

  async rotateLocalMcpToken(): Promise<LocalAdminLocalMcpConfig> {
    return this.#requireAdmin().rotate_local_mcp_token();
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
    if (!this.#session) return;
    await this.#session.admin.set_service_proxy(input.mode, input.url, input.no_proxy);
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
