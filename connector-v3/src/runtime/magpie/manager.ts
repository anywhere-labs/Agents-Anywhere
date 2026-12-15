import { execFile, spawn, type ChildProcess } from "node:child_process";
import os from "node:os";

import type { LogStore } from "../../storage/log-store.js";
import {
  compareDottedVersions,
  findMagpieBinary,
  installManagedMagpie,
  probeMagpieVersion,
  type MagpieBinaryLocation,
  type MagpieBinarySource,
  type MagpieInstallOptions,
  type MagpieInstallProgress,
  type MagpieInstallResult,
} from "./binary.js";
import {
  addrToHttpBaseUrl,
  listMagpieProviders,
  parseMagpieLsOutput,
  probeAgentMagpieWiring,
  readMagpieListeningFile,
  removeAaMagpieProvider,
  resolveMagpieConfigDir,
  resolveMagpieGatewayAddr,
  upsertAaMagpieProvider,
  type MagpieAgentConfigProbe,
  type MagpieProviderSummary,
  type SyncAaProviderInput,
} from "./config-store.js";
import {
  buildMagpieEnv,
  isNativeModelForAgent,
  MAGPIE_PINNED_VERSION,
  MAGPIE_SUPPORTED_AA_AGENT_IDS,
  magpieProfileForAgent,
} from "./constants.js";

export type MagpieOwnershipMode = "stopped" | "attached" | "starting" | "managed" | "error";

export interface MagpieStatusSnapshot {
  installed: boolean;
  binary_path: string | null;
  binary_source: MagpieBinarySource | null;
  version: string | null;
  pinned_version: string;
  update_available: boolean;
  running: boolean;
  ownership: MagpieOwnershipMode;
  role: string | null;
  pid: number | null;
  gateway_url: string;
  last_error: string | null;
  installing: boolean;
  install_progress: MagpieInstallProgress | null;
  supported_agents: string[];
}

export interface MagpieModelEntry {
  id: string;
  provider_id: string;
  display_name: string;
  label: string;
  native_endpoints: string[];
  native_match: boolean;
  context_length: number | null;
  reasoning: boolean;
  reasoning_levels: string[];
}

export interface MagpieAgentState {
  agent_id: string;
  supported: boolean;
  magpie_agent_id: string | null;
  supports_model_selection: boolean;
  wired: boolean;
  active_model: string | null;
  active_provider_id: string | null;
}

export interface MagpieAuthHint {
  wired: boolean;
  gateway_running: boolean;
  authenticated: boolean;
  account_label: string | null;
  active_model: string | null;
  active_provider_id: string | null;
}

export interface MagpieGatewayManagerOptions {
  /** Override binary path (tests / explicit env). */
  binaryOverride?: string | null;
  /** Override managed install path (tests). */
  managedBinPath?: string;
  /** Override home dir for agent config probing (tests). */
  homeDir?: string;
  /** Override Magpie config dir (default `$XDG_CONFIG_HOME/magpie` or `~/.config/magpie`). */
  configDir?: string;
  /** Override Magpie cache dir (tests). */
  cacheDir?: string;
  /** Override gateway address (`host:port`, default from `MAGPIE_ADDR` / `gateway.json` / `127.0.0.1:3425`). */
  gatewayAddr?: string;
  /** Override Mirror base URL for downloads. */
  mirrorBaseUrl?: string | null;
  /** Override fetch implementation (proxy / tests). */
  fetchImpl?: typeof fetch;
  /** Override base env (tests). */
  env?: NodeJS.ProcessEnv;
  /** Override platform/arch (tests). */
  platform?: NodeJS.Platform;
  arch?: string;
  /** Startup readiness timeout (ms). */
  startTimeoutMs?: number;
  /** Graceful SIGTERM wait before SIGKILL (ms). */
  stopTimeoutMs?: number;
  /** Optional log store. */
  logStore?: LogStore;
  /** Notified whenever managed ownership changes (e.g. for `LocalAdmin/status`). */
  onOwnershipChanged?: (ownership: MagpieOwnershipMode) => void;
}

interface HelloResponse {
  name?: string;
  version?: string;
}

interface MagpieCliStatusJson {
  running?: boolean;
  url?: string;
  addr?: string;
  role?: string;
  pid?: number;
  version?: string;
}

const MAX_CRASH_RESTARTS_IN_WINDOW = 3;
const CRASH_WINDOW_MS = 60_000;
const CLI_TIMEOUT_MS = 20_000;

export class MagpieGatewayManager {
  private readonly options: MagpieGatewayManagerOptions;
  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;

  private ownership: MagpieOwnershipMode = "stopped";
  private child: ChildProcess | null = null;
  private managedPid: number | null = null;
  private lastError: string | null = null;
  private disposed = false;
  private stopping = false;

  private startPromise: Promise<MagpieStatusSnapshot> | null = null;
  private installPromise: Promise<MagpieInstallResult> | null = null;
  private installProgress: MagpieInstallProgress | null = null;

  private versionCache: { path: string; version: string | null } | null = null;
  private crashTimestamps: number[] = [];
  private restartTimer: NodeJS.Timeout | null = null;

  constructor(options: MagpieGatewayManagerOptions = {}) {
    this.options = options;
    this.homeDir = options.homeDir ?? os.homedir();
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
  }

  get configDir(): string {
    if (this.options.configDir) return this.options.configDir;
    return resolveMagpieConfigDir({ homeDir: this.homeDir, env: this.options.env });
  }

  get gatewayAddr(): string {
    return resolveMagpieGatewayAddr({
      configDir: this.configDir,
      env: this.options.env,
      ...(this.options.gatewayAddr ? { overrideAddr: this.options.gatewayAddr } : {}),
    });
  }

  get gatewayUrl(): string {
    return addrToHttpBaseUrl(this.gatewayAddr);
  }

  /** True iff this Connector instance is actively supervising a child `magpie serve` process. */
  isManagedRunning(): boolean {
    return this.ownership === "managed" && this.child !== null && this.child.exitCode === null;
  }

  private setOwnership(next: MagpieOwnershipMode): void {
    if (this.ownership === next) return;
    this.ownership = next;
    try {
      this.options.onOwnershipChanged?.(next);
    } catch {
      // Never let a listener break supervisor transitions.
    }
  }

  private log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void {
    const logger = this.options.logStore;
    if (!logger) return;
    logger[level]("magpie", msg, fields);
  }

  private childEnv(opts: { disableAccountDiscovery?: boolean } = {}): NodeJS.ProcessEnv {
    // When options.configDir is explicitly overridden (e.g. tests), pass its parent as XDG_CONFIG_HOME
    // only if its basename is "magpie"; otherwise leave XDG_CONFIG_HOME from env.
    let configHome = this.options.env?.XDG_CONFIG_HOME;
    if (this.options.configDir) {
      const normalized = this.options.configDir.replace(/[/\\]+$/, "");
      if (normalized.endsWith("/magpie") || normalized.endsWith("\\magpie")) {
        configHome = normalized.slice(0, -"/magpie".length);
      }
    }
    return buildMagpieEnv({
      baseEnv: this.options.env,
      homeDir: this.homeDir,
      ...(configHome ? { configHome } : {}),
      ...(this.options.cacheDir ? { cacheHome: this.options.cacheDir } : {}),
      ...(this.options.gatewayAddr ? { gatewayAddr: this.options.gatewayAddr } : {}),
      disableAccountDiscovery: opts.disableAccountDiscovery ?? true,
      disableStats: true,
    });
  }

  private findBinary(): MagpieBinaryLocation | null {
    return findMagpieBinary({
      binaryOverride: this.options.binaryOverride,
      managedPath: this.options.managedBinPath,
      homeDir: this.homeDir,
      platform: this.platform,
      env: this.options.env,
    });
  }

  private async resolveVersion(binPath: string): Promise<string | null> {
    if (this.versionCache && this.versionCache.path === binPath) {
      return this.versionCache.version;
    }
    const ver = await probeMagpieVersion(binPath, { env: this.childEnv() });
    this.versionCache = { path: binPath, version: ver };
    return ver;
  }

  private execCli(
    binPath: string,
    args: string[],
    options: { timeoutMs?: number; disableAccountDiscovery?: boolean } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS;
    const env = this.childEnv({ disableAccountDiscovery: options.disableAccountDiscovery ?? true });
    return new Promise((resolve) => {
      execFile(
        binPath,
        args,
        { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
            return;
          }
          const code = typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1;
          resolve({
            exitCode: code,
            stdout: String(stdout ?? ""),
            stderr: String(stderr || err.message || ""),
          });
        },
      );
    });
  }

  private async probeHttpHello(timeoutMs = 1_200): Promise<HelloResponse | null> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const res = await fetchImpl(`${this.gatewayUrl}/api/hello`, {
        method: "GET",
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as HelloResponse | null;
      if (body && body.name === "magpie") {
        return body;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async probeStatusViaCli(binPath: string): Promise<MagpieCliStatusJson | null> {
    const res = await this.execCli(binPath, ["status", "--json"], { timeoutMs: 4_000 });
    if (res.exitCode !== 0 || !res.stdout.trim()) return null;
    try {
      const parsed = JSON.parse(res.stdout) as MagpieCliStatusJson;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Returns a complete live snapshot of Magpie binary installation, gateway running state,
   * ownership (`managed` vs `attached` vs `stopped`), and install progress.
   */
  async status(): Promise<MagpieStatusSnapshot> {
    const loc = this.findBinary();
    const version = loc ? await this.resolveVersion(loc.path) : null;
    const hello = await this.probeHttpHello(1_200);
    const listening = readMagpieListeningFile(this.configDir);

    let running = hello !== null;
    let role: string | null = listening?.role ?? null;
    let pid: number | null = typeof listening?.pid === "number" ? listening.pid : null;
    let liveVersion = hello?.version ?? listening?.version ?? version;

    // If HTTP hello failed while a binary is installed, double check `magpie status --json`
    // only if gateway.json suggests a non-default port.
    if (!running && loc && listening?.addr) {
      const cliSt = await this.probeStatusViaCli(loc.path);
      if (cliSt?.running) {
        running = true;
        role = cliSt.role ?? role;
        pid = typeof cliSt.pid === "number" ? cliSt.pid : pid;
        liveVersion = cliSt.version ?? liveVersion;
      }
    }

    if (running) {
      if (this.isManagedRunning()) {
        pid = this.managedPid ?? pid;
        role = role ?? "serve";
      } else if (this.ownership !== "starting") {
        this.setOwnership("attached");
      }
    } else if (this.ownership === "attached" || (this.ownership === "managed" && !this.isManagedRunning())) {
      this.setOwnership("stopped");
    }

    const updateAvailable = Boolean(
      loc &&
        loc.source === "managed" &&
        version &&
        compareDottedVersions(version, MAGPIE_PINNED_VERSION) < 0,
    );

    return {
      installed: loc !== null,
      binary_path: loc?.path ?? null,
      binary_source: loc?.source ?? null,
      version: liveVersion ?? version,
      pinned_version: MAGPIE_PINNED_VERSION,
      update_available: updateAvailable,
      running,
      ownership: this.ownership,
      role: running ? role : null,
      pid: running ? pid : null,
      gateway_url: this.gatewayUrl,
      last_error: this.lastError,
      installing: this.installPromise !== null,
      install_progress: this.installProgress,
      supported_agents: [...MAGPIE_SUPPORTED_AA_AGENT_IDS],
    };
  }

  /**
   * Downloads and installs (or updates) AA's managed Magpie CLI binary with SHA-256 verification.
   * Single-flight: concurrent calls share the same download.
   */
  async install(overrides: Partial<MagpieInstallOptions> = {}): Promise<MagpieInstallResult> {
    if (this.installPromise) return this.installPromise;

    const run = (async () => {
      try {
        this.lastError = null;
        const result = await installManagedMagpie({
          ...(this.options.managedBinPath ? { destPath: this.options.managedBinPath } : {}),
          ...(this.options.mirrorBaseUrl !== undefined ? { mirrorBaseUrl: this.options.mirrorBaseUrl } : {}),
          ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
          platform: this.platform,
          arch: this.arch,
          ...overrides,
          onProgress: (progress) => {
            this.installProgress = progress;
            overrides.onProgress?.(progress);
          },
        });
        this.versionCache = { path: result.path, version: result.version };
        this.log("info", "Installed verified managed Magpie binary", {
          path: result.path,
          version: result.version,
          source: result.downloadSource,
        });
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        this.log("error", "Failed to install managed Magpie binary", { error: msg });
        throw err;
      } finally {
        this.installProgress = null;
        this.installPromise = null;
      }
    })();

    this.installPromise = run;
    return run;
  }

  /**
   * Ensures a Magpie gateway is serving on `gatewayUrl`:
   * - If an external Magpie (Desktop / tray / daemon / serve) is already running, enters `attached` mode.
   * - If this Connector already supervises a live `magpie serve`, returns immediately.
   * - Otherwise spawns `magpie serve` in `managed` mode and waits until `/api/hello` responds 200.
   */
  async ensureRunning(): Promise<MagpieStatusSnapshot> {
    if (this.disposed) {
      throw new Error("MagpieGatewayManager has been stopped");
    }
    if (this.startPromise) return this.startPromise;

    const run = (async () => {
      // 1. Check if a gateway is already answering (e.g. user's Magpie Desktop or managed child).
      const alreadyUp = await this.probeHttpHello(1_000);
      if (alreadyUp) {
        if (!this.isManagedRunning()) {
          this.setOwnership("attached");
        }
        this.lastError = null;
        return this.status();
      }

      // 2. Locate binary (never auto-download silently without explicit install call).
      const loc = this.findBinary();
      if (!loc) {
        this.setOwnership("stopped");
        throw new Error("magpie_not_installed: Model gateway engine (Magpie) is not installed on this computer.");
      }

      // 3. Spawn `magpie serve` in managed mode.
      this.setOwnership("starting");
      this.lastError = null;
      this.stopping = false;

      const env = this.childEnv({ disableAccountDiscovery: true });
      const child = spawn(loc.path, ["serve"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;
      this.managedPid = child.pid ?? null;

      let stderrTail = "";
      const captureTail = (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
      };
      child.stderr?.on("data", captureTail);
      child.stdout?.on("data", captureTail);

      let exitedEarly = false;
      let exitDetail = "";
      const exitPromise = new Promise<void>((resolve) => {
        child.once("exit", (code, signal) => {
          exitedEarly = true;
          exitDetail = `code=${code ?? "null"} signal=${signal ?? "null"}`;
          resolve();
        });
        child.once("error", (err) => {
          exitedEarly = true;
          exitDetail = err.message;
          resolve();
        });
      });

      const deadline = Date.now() + (this.options.startTimeoutMs ?? 12_000);
      let ready = false;
      while (Date.now() < deadline && !exitedEarly && !this.disposed && !this.stopping) {
        const hello = await this.probeHttpHello(500);
        if (hello) {
          ready = true;
          break;
        }
        await Promise.race([
          exitPromise,
          new Promise<void>((r) => {
            const t = setTimeout(r, 200);
            t.unref();
          }),
        ]);
      }

      if (!ready) {
        // Perhaps another Magpie won the port race right as we spawned!
        const raceWinner = await this.probeHttpHello(600);
        if (raceWinner) {
          this.child = null;
          this.managedPid = null;
          this.setOwnership("attached");
          this.lastError = null;
          return this.status();
        }
        if (child.exitCode === null) {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        this.child = null;
        this.managedPid = null;
        const errMsg = `Magpie gateway failed to start (${exitDetail || "startup timeout"})${
          stderrTail.trim() ? `: ${stderrTail.trim().slice(-300)}` : ""
        }`;
        this.lastError = errMsg;
        this.setOwnership("error");
        this.log("error", errMsg);
        throw new Error(errMsg);
      }

      this.setOwnership("managed");
      this.log("info", "Managed Magpie gateway started", {
        pid: this.managedPid,
        url: this.gatewayUrl,
        binary: loc.path,
      });

      // Attach crash watchdog for the live child process.
      child.once("exit", (code, signal) => {
        if (this.child === child) {
          this.child = null;
          this.managedPid = null;
        }
        if (this.disposed || this.stopping) {
          this.setOwnership("stopped");
          return;
        }
        void this.handleUnexpectedChildExit(code, signal, stderrTail);
      });

      return this.status();
    })().finally(() => {
      this.startPromise = null;
    });

    this.startPromise = run;
    return run;
  }

  private async handleUnexpectedChildExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
  ): Promise<void> {
    // Check if an external Magpie Desktop / daemon took over the port.
    const external = await this.probeHttpHello(800);
    if (external) {
      this.lastError = null;
      this.setOwnership("attached");
      this.log("info", "Managed Magpie exited; attached to external Magpie gateway");
      return;
    }

    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < CRASH_WINDOW_MS);
    this.crashTimestamps.push(now);

    if (this.crashTimestamps.length > MAX_CRASH_RESTARTS_IN_WINDOW) {
      const msg = `Managed Magpie exited repeatedly (code=${code ?? "null"}, signal=${signal ?? "null"})${
        stderrTail.trim() ? `: ${stderrTail.trim().slice(-240)}` : ""
      }`;
      this.lastError = msg;
      this.setOwnership("error");
      this.log("error", msg);
      return;
    }

    const delayMs = 1_000 * this.crashTimestamps.length;
    this.setOwnership("stopped");
    this.log("warn", "Managed Magpie exited unexpectedly; scheduling restart", {
      code,
      signal,
      delayMs,
    });
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.disposed || this.stopping) return;
      void this.ensureRunning().catch((err) => {
        this.log("error", "Magpie watchdog restart failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, delayMs);
    this.restartTimer.unref();
  }

  /**
   * Stops the Connector-managed `magpie serve` child (SIGTERM with bounded wait, then SIGKILL).
   * Never stops an external `attached` Magpie process (e.g. user's Magpie Desktop).
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.managedPid = null;

    if (!child || child.exitCode !== null) {
      if (this.ownership === "managed" || this.ownership === "starting") {
        this.setOwnership("stopped");
      }
      return;
    }

    const timeoutMs = this.options.stopTimeoutMs ?? 1_500;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        resolve();
      };
      child.once("exit", done);
      child.once("error", done);

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, timeoutMs);
      killTimer.unref();

      const giveUpTimer = setTimeout(done, timeoutMs + 500);
      giveUpTimer.unref();

      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });

    this.setOwnership("stopped");
  }

  /** Final disposal on ConnectorHost shutdown. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  /**
   * Called in background when Connector boots: if Magpie is installed and at least one
   * supported agent is already wired to Magpie, ensures the gateway is running so existing
   * setups work immediately after restart. Does nothing when no agent is wired.
   */
  async autoStartIfWired(): Promise<boolean> {
    if (this.disposed) return false;
    const loc = this.findBinary();
    if (!loc) return false;
    const anyWired = MAGPIE_SUPPORTED_AA_AGENT_IDS.some(
      (id) => probeAgentMagpieWiring(id, { homeDir: this.homeDir, env: this.options.env, gatewayUrl: this.gatewayUrl }).wired,
    );
    if (!anyWired) return false;
    try {
      await this.ensureRunning();
      return true;
    } catch (err) {
      this.log("warn", "Auto-start Magpie for wired agents failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  // ── Provider & Model Operations ─────────────────────────────────────────────────────────────────

  /** Lists all providers in `~/.config/magpie/providers.json` (both AA-managed and user's own, never keys). */
  listProviders(): MagpieProviderSummary[] {
    return listMagpieProviders(this.configDir);
  }

  /**
   * Atomically upserts an AA-owned provider (`aa-*`) into `~/.config/magpie/providers.json`
   * (zero secrets in argv, preserving user providers) and triggers Magpie catalog sync when installed.
   */
  async syncProvider(input: SyncAaProviderInput): Promise<MagpieProviderSummary> {
    const summary = await upsertAaMagpieProvider(this.configDir, input);

    // Trigger Magpie's internal `agent.SyncCatalog()` (purely local, no key in argv) so
    // wired agents immediately pick up added/updated models.
    const loc = this.findBinary();
    if (loc) {
      const subcmd = summary.off ? "off" : "on";
      await this.execCli(loc.path, ["provider", subcmd, summary.id], { timeoutMs: 8_000 }).catch(() => undefined);
    }

    return summary;
  }

  /** Removes an AA-owned provider (`aa-*`) from Magpie. Refuses to touch user-owned providers. */
  async removeProvider(magpieProviderId: string): Promise<{ provider_id: string; removed: boolean }> {
    const loc = this.findBinary();
    if (loc && magpieProviderId.startsWith("aa-")) {
      const res = await this.execCli(loc.path, ["provider", "rm", magpieProviderId], { timeoutMs: 8_000 });
      if (res.exitCode === 0) {
        return { provider_id: magpieProviderId, removed: true };
      }
    }
    const removed = await removeAaMagpieProvider(this.configDir, magpieProviderId);
    return { provider_id: magpieProviderId, removed };
  }

  /**
   * Lists models exposed by the Magpie gateway, annotated with `native_match` for `agentId`.
   * Prefers live `GET <gatewayUrl>/v1/models` and falls back to `providers.json` when stopped.
   */
  async listModels(agentId?: string | null): Promise<MagpieModelEntry[]> {
    const entries: MagpieModelEntry[] = [];
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;

    let fetchedLive = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    timer.unref();
    try {
      const res = await fetchImpl(`${this.gatewayUrl}/v1/models`, {
        method: "GET",
        signal: controller.signal,
      });
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as {
          data?: Array<{
            id?: string;
            owned_by?: string;
            display_name?: string;
            magpie_label?: string;
            native_endpoints?: string[];
            context_length?: number;
            reasoning?: boolean;
            reasoning_levels?: string[];
          }>;
        } | null;
        if (Array.isArray(body?.data)) {
          fetchedLive = true;
          for (const item of body.data) {
            if (!item?.id) continue;
            const slash = item.id.indexOf("/");
            const providerId = item.owned_by || (slash > 0 ? item.id.slice(0, slash) : "magpie");
            const bareName = slash > 0 ? item.id.slice(slash + 1) : item.id;
            const nativeEndpoints = Array.isArray(item.native_endpoints)
              ? item.native_endpoints.filter((e): e is string => typeof e === "string")
              : [];
            entries.push({
              id: item.id,
              provider_id: providerId,
              display_name: item.display_name || bareName,
              label: item.magpie_label || item.display_name || item.id,
              native_endpoints: nativeEndpoints,
              native_match: agentId ? isNativeModelForAgent(agentId, item.id, nativeEndpoints) : true,
              context_length: typeof item.context_length === "number" ? item.context_length : null,
              reasoning: Boolean(item.reasoning),
              reasoning_levels: Array.isArray(item.reasoning_levels)
                ? item.reasoning_levels.filter((r): r is string => typeof r === "string")
                : [],
            });
          }
        }
      }
    } catch {
      // Gateway not running yet; fall back to providers.json below.
    } finally {
      clearTimeout(timer);
    }

    if (!fetchedLive) {
      for (const p of this.listProviders()) {
        if (p.off) continue;
        const nativeEndpoints: string[] = [];
        if (p.endpoints.chat) nativeEndpoints.push("/v1/chat/completions");
        if (p.endpoints.responses) nativeEndpoints.push("/v1/responses");
        if (p.endpoints.anthropic) nativeEndpoints.push("/v1/messages");
        if (p.endpoints.gemini) nativeEndpoints.push("/v1beta/models");

        for (const m of p.models) {
          const fullId = m.includes("/") ? m : `${p.id}/${m}`;
          entries.push({
            id: fullId,
            provider_id: p.id,
            display_name: m,
            label: `${m} · ${p.name}`,
            native_endpoints: nativeEndpoints,
            native_match: agentId ? isNativeModelForAgent(agentId, fullId, nativeEndpoints) : true,
            context_length: null,
            reasoning: false,
            reasoning_levels: [],
          });
        }
      }
    }

    if (agentId) {
      // Sort native-matching models ahead of cross-protocol models while preserving relative order.
      entries.sort((a, b) => Number(b.native_match) - Number(a.native_match));
    }

    return entries;
  }

  // ── Agent Wiring & Auth Integration ─────────────────────────────────────────────────────────────

  /**
   * Inspects Magpie wiring state across all 15 supported AA agents.
   * Uses fast native config probing enriched by `magpie ls` when the binary is installed.
   */
  async listAgentStates(): Promise<MagpieAgentState[]> {
    const loc = this.findBinary();
    let lsMap: Map<string, { activeModel: string | null }> | null = null;
    if (loc) {
      const res = await this.execCli(loc.path, ["ls"], { timeoutMs: 6_000 });
      if (res.exitCode === 0 && res.stdout) {
        lsMap = parseMagpieLsOutput(res.stdout);
      }
    }

    return MAGPIE_SUPPORTED_AA_AGENT_IDS.map((aaId) => {
      const profile = magpieProfileForAgent(aaId)!;
      const probe: MagpieAgentConfigProbe = probeAgentMagpieWiring(aaId, {
        homeDir: this.homeDir,
        env: this.options.env,
        gatewayUrl: this.gatewayUrl,
      });
      const lsEntry = lsMap?.get(aaId);
      const activeModel = probe.active_model ?? lsEntry?.activeModel ?? null;
      const activeProviderId =
        probe.active_provider_id ??
        (activeModel && activeModel.includes("/") ? activeModel.slice(0, activeModel.indexOf("/")) : null);
      return {
        agent_id: aaId,
        supported: true,
        magpie_agent_id: profile.magpieId,
        supports_model_selection: profile.supportsModelSelection,
        wired: probe.wired || Boolean(activeModel && activeModel.includes("/")),
        active_model: activeModel,
        active_provider_id: activeProviderId,
      };
    });
  }

  /**
   * Wires an agent to a Magpie model (`<provider>/<model>`, or `"magpie"` for WorkBuddy),
   * or restores it back to official/pre-Magpie state (`modelRef === null` or `"default"`).
   */
  async setAgentModel(
    agentId: string,
    modelRef: string | null,
  ): Promise<{ agent: MagpieAgentState; gateway_running: boolean; restart_required: boolean }> {
    const profile = magpieProfileForAgent(agentId);
    if (!profile) {
      throw new Error(
        `unsupported_agent: Agent '${agentId}' is not supported by the Magpie model gateway (supported: ${MAGPIE_SUPPORTED_AA_AGENT_IDS.join(", ")}).`,
      );
    }

    const loc = this.findBinary();
    if (!loc) {
      throw new Error("magpie_not_installed: Model gateway engine (Magpie) is not installed on this computer.");
    }

    const resetting = modelRef === null || modelRef.trim() === "" || modelRef.trim().toLowerCase() === "default";
    let gatewayRunning = false;

    if (!resetting) {
      const st = await this.ensureRunning();
      gatewayRunning = st.running;
    } else {
      gatewayRunning = (await this.probeHttpHello(600)) !== null;
    }

    const targetArg = resetting
      ? "default"
      : profile.supportsModelSelection
        ? modelRef!.trim()
        : "magpie";

    const res = await this.execCli(loc.path, [profile.magpieId, targetArg], { timeoutMs: 15_000 });
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim();
      throw new Error(`magpie ${profile.magpieId} ${targetArg} failed (exit ${res.exitCode}): ${detail || "unknown error"}`);
    }

    const probe = probeAgentMagpieWiring(agentId, {
      homeDir: this.homeDir,
      env: this.options.env,
      gatewayUrl: this.gatewayUrl,
    });
    const activeModel = resetting ? null : (probe.active_model ?? (profile.supportsModelSelection ? targetArg : "magpie"));
    const activeProviderId =
      resetting
        ? null
        : (probe.active_provider_id ??
          (activeModel && activeModel.includes("/") ? activeModel.slice(0, activeModel.indexOf("/")) : null));

    return {
      agent: {
        agent_id: agentId,
        supported: true,
        magpie_agent_id: profile.magpieId,
        supports_model_selection: profile.supportsModelSelection,
        wired: !resetting && (probe.wired || Boolean(activeModel)),
        active_model: activeModel,
        active_provider_id: activeProviderId,
      },
      gateway_running: gatewayRunning,
      restart_required: true,
    };
  }

  /**
   * Process launch env vars needed when spawning an agent wired to Magpie.
   * Currently injects `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL` for `antigravity` (`agy`).
   */
  activeLaunchEnv(agentId: string): Record<string, string> | undefined {
    const profile = magpieProfileForAgent(agentId);
    if (!profile?.needsGatewayLaunchEnv) return undefined;
    const probe = probeAgentMagpieWiring(agentId, {
      homeDir: this.homeDir,
      env: this.options.env,
      gatewayUrl: this.gatewayUrl,
    });
    if (!probe.wired) return undefined;
    return {
      GEMINI_API_KEY: "magpie-agy",
      GOOGLE_GEMINI_BASE_URL: this.gatewayUrl,
    };
  }

  /**
   * Read-only auth hint used by `agent-auth.ts` to recognize agents wired to a running
   * Magpie model gateway as authenticated without touching Keychain.
   */
  async readAuthHint(agentId: string): Promise<MagpieAuthHint> {
    const profile = magpieProfileForAgent(agentId);
    if (!profile) {
      return {
        wired: false,
        gateway_running: false,
        authenticated: false,
        account_label: null,
        active_model: null,
        active_provider_id: null,
      };
    }

    const probe = probeAgentMagpieWiring(agentId, {
      homeDir: this.homeDir,
      env: this.options.env,
      gatewayUrl: this.gatewayUrl,
    });
    if (!probe.wired) {
      return {
        wired: false,
        gateway_running: false,
        authenticated: false,
        account_label: null,
        active_model: null,
        active_provider_id: null,
      };
    }

    const hello = await this.probeHttpHello(800);
    const gatewayRunning = hello !== null;
    const providers = this.listProviders();
    const matchedProvider = probe.active_provider_id
      ? providers.find((p) => p.id === probe.active_provider_id)
      : providers.find((p) => !p.off && p.has_key);

    // An agent wired to Magpie is ready to run iff the gateway is actually alive and either
    // its target provider is enabled (or gateway serves models for user's own Magpie setup).
    const providerUsable = matchedProvider ? !matchedProvider.off : providers.some((p) => !p.off);
    const authenticated = gatewayRunning && providerUsable;

    return {
      wired: true,
      gateway_running: gatewayRunning,
      authenticated,
      account_label: matchedProvider ? `${matchedProvider.name} (Magpie)` : "Magpie",
      active_model: probe.active_model,
      active_provider_id: probe.active_provider_id,
    };
  }
}
