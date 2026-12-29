/**
 * `PluginHostSupervisor`: supervises the isolated Agent Plugin Host subprocess,
 * mounts `aa.plugin.v1.Host` on Connector Core's `LocalRouterHost`, handles
 * exponential-backoff crash recovery, and automatically degrades to Safe Mode
 * on repeated crashes without disrupting Core's Mesh/Terminal/Device services.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { killChildProcessTree } from "@anywhere-labs/aap/adapters";
import { InvalidArgumentError, Mesh, MeshCallError, Router, type RunningServer } from "meshcall";

import type { LocalRouterHost } from "../host/local-router-host.js";
import type { LogStore } from "../storage/log-store.js";
import type { StateDb } from "../storage/state-db.js";
import { PluginRuntimeClient } from "./client.js";
import {
  PluginHostControlService,
  type PluginAgentExitedEvent,
  type PluginHostBootstrapMessage,
  type PluginHostReadyMessage,
  type PluginLogLevel,
  type PluginRuntimeHealthOutput,
  type PluginSummary,
} from "./protocol.js";

export type PluginHostLifecycleState =
  | "stopped"
  | "starting"
  | "running"
  | "restarting"
  | "failed";

export interface PluginHostSnapshot {
  readonly state: PluginHostLifecycleState;
  readonly pid: number | null;
  readonly instanceId: string;
  readonly safeMode: boolean;
  readonly restartCount: number;
  readonly lastError: string | null;
}

export interface PluginHostSupervisorOptions {
  readonly router: LocalRouterHost;
  readonly dataDir: string;
  readonly instanceId: string;
  readonly coreHostInstanceId?: string;
  readonly logStore?: LogStore;
  readonly stateDb?: StateDb;
  readonly initialSafeMode?: boolean;
  readonly loadDefaultBuiltins?: boolean;
  readonly builtinPluginDirs?: readonly string[];
  readonly userPluginDirs?: readonly string[];
  readonly disabledPluginIds?: readonly string[];
  readonly allowBuiltinOverride?: boolean;
  readonly backoffScheduleMs?: readonly number[];
  readonly maxCrashesInWindow?: number;
  readonly crashWindowMs?: number;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly entryScript?: string;
  readonly onStateChange?: (snapshot: PluginHostSnapshot) => void;
  readonly onAgentExit?: (event: PluginAgentExitedEvent) => void;
}

const DEFAULT_BACKOFF_SCHEDULE_MS = [500, 2_000, 5_000, 15_000] as const;
const DEFAULT_MAX_CRASHES_IN_WINDOW = 5;
const DEFAULT_CRASH_WINDOW_MS = 60_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 6_000;
export const PLUGIN_KV_MAX_KEYS = 64;
export const PLUGIN_KV_MAX_TOTAL_BYTES = 256 * 1024;
export const DISABLED_PLUGINS_KV_KEY = "disabled_plugin_ids";

function resolveDefaultWorkerEntryScript(): string {
  const envOverride = process.env.AA_PLUGIN_HOST_ENTRY?.trim();
  if (envOverride) return envOverride;
  const candidates = [
    fileURLToPath(new URL("./worker-entry.js", import.meta.url)),
    fileURLToPath(new URL("./plugin-host-worker.mjs", import.meta.url)),
    fileURLToPath(new URL("./plugin-host/worker-entry.js", import.meta.url)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

/**
 * Minimal clean environment passed to the isolated Plugin Host subprocess:
 * intentionally omits cloud tokens, router admin passwords, API keys, and arbitrary host secrets
 * while preserving essential runtime binary/config path variables and enterprise TLS CA bundles.
 */
export function buildWorkerEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allowKeys = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SystemRoot",
    "SystemDrive",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "PROGRAMDATA",
    "LANG",
    "LC_ALL",
    "TZ",
    // Enterprise TLS trust stores so in-Worker fetch() (usage / update checks) honors custom CAs
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // Non-secret Agents Anywhere & built-in agent binary/config location overrides
    "AA_CHANNEL",
    "AA_CODEX_BRIDGE_BIN",
    "AA_BUNDLED_NODE_BIN",
    "AA_NODE_BIN",
    "AA_FRPC_BIN",
    "AA_AGY_TRANSPORT",
    "CLAUDE_CODE_EXECUTABLE",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "CODEX_PATH",
    "PI_EXECUTABLE",
    "PI_CODING_AGENT_DIR",
    "PI_CONFIG_DIR",
    "DSH_AGENT_BRIDGE_HOME",
    "AGY_LANGUAGE_SERVER",
    "AGY_GEMINI_DIR",
  ] as const;
  for (const key of allowKeys) {
    const val = source[key];
    if (val !== undefined) env[key] = val;
  }
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  return env;
}

export class PluginHostSupervisor {
  private readonly _options: PluginHostSupervisorOptions;
  private readonly _entryScript: string;
  private readonly _backoffMs: readonly number[];
  private readonly _maxCrashesInWindow: number;
  private readonly _crashWindowMs: number;
  private readonly _startupTimeoutMs: number;
  private readonly _shutdownTimeoutMs: number;

  private _coreMesh: Mesh | null = null;
  private _coreServing: RunningServer | null = null;
  private readonly _client: PluginRuntimeClient;
  private readonly _fallbackKv = new Map<string, string>();
  private readonly _disabledPluginIds = new Set<string>();
  private readonly _userPluginDirs: readonly string[];
  private readonly _onAgentExitListeners = new Set<(event: PluginAgentExitedEvent) => void>();
  private _child: ChildProcess | null = null;
  private _restartTimer: NodeJS.Timeout | null = null;

  private _state: PluginHostLifecycleState = "stopped";
  private _safeMode: boolean;
  private _restartCount = 0;
  private _consecutiveCrashes = 0;
  private _crashTimestamps: number[] = [];
  private _lastError: string | null = null;
  private _stopping = false;
  private _started = false;
  private _generation = 0;

  constructor(options: PluginHostSupervisorOptions) {
    this._options = options;
    this._entryScript = options.entryScript ?? resolveDefaultWorkerEntryScript();
    this._backoffMs = options.backoffScheduleMs ?? DEFAULT_BACKOFF_SCHEDULE_MS;
    this._maxCrashesInWindow = options.maxCrashesInWindow ?? DEFAULT_MAX_CRASHES_IN_WINDOW;
    this._crashWindowMs = options.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS;
    this._startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this._shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this._safeMode = options.initialSafeMode === true;
    this._userPluginDirs = options.userPluginDirs ?? [path.join(options.dataDir, "plugins")];
    for (const id of options.disabledPluginIds ?? []) {
      const normalized = id.trim().toLowerCase();
      if (normalized) this._disabledPluginIds.add(normalized);
    }
    const persistedDisabled = options.stateDb?.getKv<unknown>(DISABLED_PLUGINS_KV_KEY);
    if (Array.isArray(persistedDisabled)) {
      for (const id of persistedDisabled) {
        if (typeof id === "string" && id.trim()) {
          this._disabledPluginIds.add(id.trim().toLowerCase());
        }
      }
    }
    this._client = new PluginRuntimeClient(() => this._requireCoreMesh(), options.instanceId);
  }

  getDisabledPluginIds(): string[] {
    return [...this._disabledPluginIds].sort();
  }

  setPluginDisabled(pluginId: string, disabled: boolean): void {
    const id = pluginId.trim().toLowerCase();
    if (!id) return;
    if (disabled) this._disabledPluginIds.add(id);
    else this._disabledPluginIds.delete(id);
    if (this._options.stateDb) {
      this._options.stateDb.setKv(DISABLED_PLUGINS_KV_KEY, this.getDisabledPluginIds());
    }
  }

  async exitSafeMode(): Promise<PluginHostSnapshot> {
    return this.restart({ safeMode: false });
  }

  get client(): PluginRuntimeClient {
    return this._client;
  }

  onAgentExit(listener: (event: PluginAgentExitedEvent) => void): () => void {
    this._onAgentExitListeners.add(listener);
    return () => {
      this._onAgentExitListeners.delete(listener);
    };
  }

  get instanceId(): string {
    return this._options.instanceId;
  }

  get pid(): number | null {
    return this._child?.pid ?? null;
  }

  get safeMode(): boolean {
    return this._safeMode;
  }

  get isRunning(): boolean {
    return this._state === "running" && this._child !== null && this._child.exitCode === null;
  }

  get snapshot(): PluginHostSnapshot {
    return {
      state: this._state,
      pid: this.pid,
      instanceId: this._options.instanceId,
      safeMode: this._safeMode,
      restartCount: this._restartCount,
      lastError: this._lastError,
    };
  }

  async start(): Promise<PluginHostSnapshot> {
    if (this._started && this.isRunning) {
      return this.snapshot;
    }
    this._stopping = false;
    this._started = true;
    await this._ensureCoreHostMounted();
    await this._spawnAndWaitReady();
    return this.snapshot;
  }

  async restart(opts?: { safeMode?: boolean }): Promise<PluginHostSnapshot> {
    if (this._stopping) {
      throw new Error("PluginHostSupervisor is stopping");
    }
    this._clearRestartTimer();
    if (opts?.safeMode !== undefined) {
      this._safeMode = opts.safeMode;
    }
    this._generation += 1;
    await this._terminateChild();
    await this._ensureCoreHostMounted();
    this._crashTimestamps = [];
    this._consecutiveCrashes = 0;
    await this._spawnAndWaitReady();
    return this.snapshot;
  }

  async health(timeoutMs = 5_000): Promise<PluginRuntimeHealthOutput> {
    return this._client.health(timeoutMs);
  }

  async listPlugins(timeoutMs = 5_000): Promise<PluginSummary[]> {
    return this._client.listPlugins(timeoutMs);
  }

  async stop(): Promise<void> {
    this._stopping = true;
    this._started = false;
    this._generation += 1;
    this._clearRestartTimer();
    await this._terminateChild();
    const serving = this._coreServing;
    const mesh = this._coreMesh;
    this._coreServing = null;
    this._coreMesh = null;
    await serving?.close({ drain: false }).catch(() => undefined);
    await mesh?.close().catch(() => undefined);
    this._setState("stopped", null);
  }

  private async _ensureCoreHostMounted(): Promise<void> {
    if (this._coreMesh && this._coreServing) return;
    const coreInstanceId =
      this._options.coreHostInstanceId ?? `plugin-core-${this._options.instanceId}`;
    const mesh = new Mesh(new Router(this._options.router.url), {
      credentials: this._options.router.localServerCredentials(),
    });
    const scopedKvKey = (pluginId: string, key: string): string => {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(pluginId)) {
        throw new InvalidArgumentError(`Invalid plugin_id "${pluginId}" for plugin KV`, {
          details: { field: "plugin_id", reason: "invalid_plugin_id" },
        });
      }
      return `plugin_kv:${pluginId}:${key}`;
    };
    const hostService = new PluginHostControlService({
      onManifestChange: (manifest) => this._client.notifyManifestChange(manifest),
      isSafeMode: () => this._safeMode,
      onEmitLog: (pluginId, level, message, fields) => {
        this._recordLog(level, `[plugin:${pluginId}] ${message}`, fields);
      },
      onAgentExited: (event) => {
        try {
          this._options.onAgentExit?.(event);
        } catch {
          // isolate listener errors
        }
        for (const cb of this._onAgentExitListeners) {
          try {
            cb(event);
          } catch {
            // isolate listener errors
          }
        }
      },
      getPluginKv: (pluginId, key) => {
        const k = scopedKvKey(pluginId, key);
        if (this._options.stateDb) {
          const val = this._options.stateDb.getKv<string>(k);
          return typeof val === "string" ? val : null;
        }
        return this._fallbackKv.get(k) ?? null;
      },
      setPluginKv: (pluginId, key, value) => {
        const k = scopedKvKey(pluginId, key);
        const prefix = `plugin_kv:${pluginId}:`;
        if (value === null) {
          if (this._options.stateDb) {
            this._options.stateDb.deleteKv(k);
          } else {
            this._fallbackKv.delete(k);
          }
          return;
        }

        // Enforce per-plugin KV quotas (max keys & max total UTF-8 bytes)
        let existingKeys = 0;
        let hasKey = false;
        let otherBytes = 0;
        if (this._options.stateDb) {
          for (const entry of this._options.stateDb.listKvByPrefix(prefix)) {
            existingKeys += 1;
            if (entry.key === k) {
              hasKey = true;
            } else {
              otherBytes += Buffer.byteLength(entry.key, "utf8") + Buffer.byteLength(entry.valueJson, "utf8");
            }
          }
        } else {
          for (const [ek, ev] of this._fallbackKv.entries()) {
            if (!ek.startsWith(prefix)) continue;
            existingKeys += 1;
            if (ek === k) {
              hasKey = true;
            } else {
              otherBytes += Buffer.byteLength(ek, "utf8") + Buffer.byteLength(JSON.stringify(ev), "utf8");
            }
          }
        }

        const nextKeys = hasKey ? existingKeys : existingKeys + 1;
        if (nextKeys > PLUGIN_KV_MAX_KEYS) {
          throw new MeshCallError(
            "resource_exhausted",
            `Plugin "${pluginId}" exceeded KV key quota (${PLUGIN_KV_MAX_KEYS} keys max)`,
            {
              retryable: false,
              details: { reason: "plugin_kv_quota_exceeded", max_keys: PLUGIN_KV_MAX_KEYS },
            },
          );
        }
        const newEntryBytes = Buffer.byteLength(k, "utf8") + Buffer.byteLength(JSON.stringify(value), "utf8");
        if (otherBytes + newEntryBytes > PLUGIN_KV_MAX_TOTAL_BYTES) {
          throw new MeshCallError(
            "resource_exhausted",
            `Plugin "${pluginId}" exceeded KV byte quota (${PLUGIN_KV_MAX_TOTAL_BYTES} bytes max)`,
            {
              retryable: false,
              details: { reason: "plugin_kv_quota_exceeded", max_bytes: PLUGIN_KV_MAX_TOTAL_BYTES },
            },
          );
        }

        if (this._options.stateDb) {
          this._options.stateDb.setKv(k, value);
        } else {
          this._fallbackKv.set(k, value);
        }
      },
    });
    mesh.mount(hostService, {
      instanceId: coreInstanceId,
      accessLog: false,
      strict: true,
    });
    try {
      const serving = await mesh.startServing({
        instanceId: coreInstanceId,
        accessLog: false,
        strict: true,
      });
      this._coreMesh = mesh;
      this._coreServing = serving;
    } catch (err) {
      await mesh.close().catch(() => undefined);
      throw err;
    }
  }

  private async _spawnAndWaitReady(): Promise<void> {
    const gen = ++this._generation;
    this._setState(this._restartCount > 0 ? "restarting" : "starting", this._lastError);

    const auth = this._options.router.pluginHostBootstrapAuth();
    const bootstrap: PluginHostBootstrapMessage = {
      v: 1,
      // The same Router instance ID serves successive Workers. Keep their runtime
      // epochs disjoint so an outstanding request or exit cannot target a new handle.
      runtime_epoch_base: (gen - 1) * 2 ** 32,
      router_url: this._options.router.url,
      username: auth.username,
      password: auth.password,
      instance_id: this._options.instanceId,
      safe_mode: this._safeMode,
      data_dir: this._options.dataDir,
      load_default_builtins: this._options.loadDefaultBuiltins ?? false,
      ...(this._options.builtinPluginDirs ? { builtin_plugin_dirs: this._options.builtinPluginDirs } : {}),
      user_plugin_dirs: this._userPluginDirs,
      disabled_plugin_ids: this.getDisabledPluginIds(),
      ...(this._options.allowBuiltinOverride !== undefined
        ? { allow_builtin_override: this._options.allowBuiltinOverride }
        : {}),
    };

    const pluginsWorkDir = path.join(this._options.dataDir, "plugins");
    mkdirSync(pluginsWorkDir, { recursive: true });

    const child = spawn(process.execPath, [this._entryScript], {
      cwd: pluginsWorkDir,
      env: buildWorkerEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // On POSIX, place the worker in its own process group so timeout SIGKILL tears down the
      // entire worker + child/grandchild process tree with zero orphan leakage.
      ...(process.platform !== "win32" ? { detached: true } : {}),
    });
    this._child = child;

    let stderrTail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2048);
    });

    const readyPromise = new Promise<PluginHostReadyMessage>((resolve, reject) => {
      let stdoutBuf = "";
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        child.stdout?.off("data", onStdout);
        child.off("exit", onEarlyExit);
        child.off("error", onSpawnError);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(
          new Error(
            `Plugin Host did not become ready within ${this._startupTimeoutMs}ms${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
          ),
        );
      }, this._startupTimeoutMs);
      timer.unref?.();

      const onStdout = (chunk: Buffer | string) => {
        stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let nl = stdoutBuf.indexOf("\n");
        while (nl !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          nl = stdoutBuf.indexOf("\n");
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as Partial<PluginHostReadyMessage>;
            if (parsed.v === 1 && parsed.event === "ready" && typeof parsed.pid === "number") {
              settled = true;
              cleanup();
              resolve(parsed as PluginHostReadyMessage);
              return;
            }
          } catch {
            // Ignore non-JSON diagnostic lines on stdout during startup.
          }
        }
      };

      const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const detail = stderrTail.trim();
        fail(
          new Error(
            `Plugin Host exited during startup (code=${code}, signal=${signal})${detail ? `: ${detail}` : ""}`,
          ),
        );
      };

      const onSpawnError = (err: Error) => {
        fail(err);
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", onStdout);
      child.once("exit", onEarlyExit);
      child.once("error", onSpawnError);
    });

    // Deliver credentials strictly over stdin without closing the stream (stdin EOF acts as parent-death guard).
    child.stdin?.write(`${JSON.stringify(bootstrap)}\n`);

    try {
      await readyPromise;
    } catch (err) {
      if (this._child === child) {
        this._child = null;
      }
      await this._killProcess(child);
      if (gen === this._generation && !this._stopping) {
        this._lastError = err instanceof Error ? err.message : String(err);
      }
      throw err;
    }

    if (gen !== this._generation || this._stopping) {
      await this._killProcess(child);
      return;
    }

    this._consecutiveCrashes = 0;
    this._setState("running", null);

    child.once("exit", (code, signal) => {
      if (this._child === child) {
        this._child = null;
      }
      if (this._stopping || gen !== this._generation) return;
      const reason = `Plugin Host exited unexpectedly (code=${code}, signal=${signal})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ""}`;
      this._handleCrash(reason);
    });
  }

  private _handleCrash(reason: string): void {
    const now = Date.now();
    this._crashTimestamps = this._crashTimestamps.filter((ts) => now - ts <= this._crashWindowMs);
    this._crashTimestamps.push(now);
    this._consecutiveCrashes += 1;
    this._restartCount += 1;
    this._lastError = reason;

    this._recordLog("warn", reason, {
      safe_mode: this._safeMode,
      crashes_in_window: this._crashTimestamps.length,
      restart_count: this._restartCount,
    });

    if (this._crashTimestamps.length >= this._maxCrashesInWindow) {
      if (!this._safeMode) {
        this._safeMode = true;
        this._crashTimestamps = [];
        this._consecutiveCrashes = 1;
        this._recordLog(
          "warn",
          "Plugin Host exceeded crash threshold; switching automatically to Safe Mode (user plugins disabled)",
          { threshold: this._maxCrashesInWindow, window_ms: this._crashWindowMs },
        );
      } else {
        this._recordLog(
          "error",
          "Plugin Host exceeded crash threshold even in Safe Mode; halting automatic restarts",
          { threshold: this._maxCrashesInWindow, window_ms: this._crashWindowMs },
        );
        this._setState("failed", reason);
        return;
      }
    }

    const delayIdx = Math.min(this._consecutiveCrashes - 1, this._backoffMs.length - 1);
    const delayMs = this._backoffMs[Math.max(0, delayIdx)] ?? 500;
    this._setState("restarting", reason);

    this._clearRestartTimer();
    const scheduledGen = this._generation;
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this._stopping || scheduledGen !== this._generation) return;
      if (!this._options.router.isRunning) {
        this._setState("failed", "LocalRouterHost stopped while restarting Plugin Host");
        return;
      }
      this._spawnAndWaitReady().catch((err) => {
        if (this._stopping) return;
        const msg = err instanceof Error ? err.message : String(err);
        this._handleCrash(msg);
      });
    }, delayMs);
    this._restartTimer.unref?.();
  }

  private async _terminateChild(): Promise<void> {
    const child = this._child;
    this._child = null;
    if (!child) return;
    await this._killProcess(child);
  }

  private async _killProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        child.off("exit", done);
        child.off("close", done);
        resolve();
      };
      child.once("exit", done);
      child.once("close", done);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              // group already exited
            }
          }
          killChildProcessTree(child, { signal: "SIGKILL" });
        } catch {
          // already gone
        }
        done();
      }, this._shutdownTimeoutMs);
      killTimer.unref?.();
    });
  }

  private _clearRestartTimer(): void {
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
  }

  private _setState(state: PluginHostLifecycleState, lastError: string | null): void {
    this._state = state;
    this._lastError = lastError;
    try {
      this._options.onStateChange?.(this.snapshot);
    } catch {
      // isolate listener errors
    }
  }

  private _requireCoreMesh(): Mesh {
    if (!this._coreMesh) {
      throw new Error("PluginHostSupervisor is not started");
    }
    return this._coreMesh;
  }

  private _recordLog(
    level: PluginLogLevel,
    message: string,
    fields?: Record<string, unknown>,
  ): void {
    if (!this._options.logStore) return;
    try {
      this._options.logStore.log(level, "plugin-host", message, fields);
    } catch {
      // Ignore late log writes after teardown removes a temporary dataDir.
    }
  }
}
