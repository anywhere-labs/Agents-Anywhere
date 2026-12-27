/**
 * `PluginHostService` (`"pluginHost"`): Cordis v4 service supervising the isolated
 * Agent Plugin Host subprocess connected to Connector Core via `LocalRouterService`.
 */

import { Context, Service, type Disposable } from "cordis";

import {
  createWorkerPluginBridge,
  PluginHostSupervisor,
  type PluginAgentExitedEvent,
  type PluginHostSnapshot,
  type PluginRuntimeBridge,
  type PluginRuntimeClient,
  type PluginRuntimeHealthOutput,
  type PluginSummary,
} from "../../plugin-host/index.js";
import "./host-bus.js";
import "./infra-plugin.js";
import "./local-router-plugin.js";

export interface PluginHostServiceConfig {
  readonly dataDir: string;
  readonly instanceNonce: string;
  readonly enabled?: boolean;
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
  readonly entryScript?: string;
}

export class PluginHostService extends Service {
  static readonly name = "pluginHost";
  static readonly inject = ["localRouter", "storage", "hostBus"] as const;

  private readonly _config: PluginHostServiceConfig;
  private readonly _onAgentExitListeners = new Set<(event: PluginAgentExitedEvent) => void>();
  private readonly _onStateChangeListeners = new Set<(snapshot: PluginHostSnapshot) => void>();
  private _supervisor: PluginHostSupervisor | null = null;
  private _bridge: PluginRuntimeBridge | null = null;

  constructor(ctx: Context, config: PluginHostServiceConfig) {
    super(ctx, "pluginHost");
    this._config = config;
  }

  get enabled(): boolean {
    return this._config.enabled !== false;
  }

  get isRunning(): boolean {
    return this._supervisor?.isRunning ?? false;
  }

  get pid(): number | null {
    return this._supervisor?.pid ?? null;
  }

  get safeMode(): boolean {
    return this._supervisor?.safeMode ?? (this._config.initialSafeMode === true);
  }

  get snapshot(): PluginHostSnapshot {
    if (this._supervisor) return this._supervisor.snapshot;
    return {
      state: "stopped",
      pid: null,
      instanceId: `plugin-host-${this._config.instanceNonce}`,
      safeMode: this._config.initialSafeMode === true,
      restartCount: 0,
      lastError: null,
    };
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    if (!this.enabled) {
      return async () => undefined;
    }

    const instanceId = `plugin-host-${this._config.instanceNonce}`;
    const supervisor = new PluginHostSupervisor({
      router: this.ctx.localRouter.router,
      dataDir: this._config.dataDir,
      instanceId,
      logStore: this.ctx.storage.logStore,
      stateDb: this.ctx.storage.stateDb,
      ...(this._config.initialSafeMode !== undefined
        ? { initialSafeMode: this._config.initialSafeMode }
        : {}),
      loadDefaultBuiltins: this._config.loadDefaultBuiltins ?? true,
      ...(this._config.builtinPluginDirs !== undefined
        ? { builtinPluginDirs: this._config.builtinPluginDirs }
        : {}),
      ...(this._config.userPluginDirs !== undefined
        ? { userPluginDirs: this._config.userPluginDirs }
        : {}),
      ...(this._config.disabledPluginIds !== undefined
        ? { disabledPluginIds: this._config.disabledPluginIds }
        : {}),
      ...(this._config.allowBuiltinOverride !== undefined
        ? { allowBuiltinOverride: this._config.allowBuiltinOverride }
        : {}),
      ...(this._config.backoffScheduleMs !== undefined
        ? { backoffScheduleMs: this._config.backoffScheduleMs }
        : {}),
      ...(this._config.maxCrashesInWindow !== undefined
        ? { maxCrashesInWindow: this._config.maxCrashesInWindow }
        : {}),
      ...(this._config.crashWindowMs !== undefined
        ? { crashWindowMs: this._config.crashWindowMs }
        : {}),
      ...(this._config.startupTimeoutMs !== undefined
        ? { startupTimeoutMs: this._config.startupTimeoutMs }
        : {}),
      ...(this._config.entryScript !== undefined ? { entryScript: this._config.entryScript } : {}),
      onStateChange: (snapshot) => {
        if (!this.ctx.fiber.signal.aborted) {
          this.ctx.hostBus.emit("pluginHost:state_changed", snapshot);
        }
        for (const cb of this._onStateChangeListeners) {
          try {
            cb(snapshot);
          } catch {
            // isolate listener errors
          }
        }
      },
      onAgentExit: (event) => {
        if (!this.ctx.fiber.signal.aborted) {
          this.ctx.hostBus.emit("pluginHost:agent_exited", event);
        }
        for (const cb of this._onAgentExitListeners) {
          try {
            cb(event);
          } catch {
            // isolate listener errors
          }
        }
      },
    });
    this._supervisor = supervisor;

    try {
      await supervisor.start();
    } catch (err) {
      this._supervisor = null;
      await supervisor.stop().catch(() => undefined);
      throw err;
    }

    if (this.ctx.fiber.signal.aborted) {
      this._supervisor = null;
      await supervisor.stop().catch(() => undefined);
      return async () => undefined;
    }

    return async () => {
      const sup = this._supervisor;
      this._supervisor = null;
      this._bridge = null;
      this._onStateChangeListeners.clear();
      this._onAgentExitListeners.clear();
      await sup?.stop().catch(() => undefined);
    };
  }

  onAgentExit(listener: (event: PluginAgentExitedEvent) => void): () => void {
    this._onAgentExitListeners.add(listener);
    return () => {
      this._onAgentExitListeners.delete(listener);
    };
  }

  onStateChange(listener: (snapshot: PluginHostSnapshot) => void): () => void {
    this._onStateChangeListeners.add(listener);
    return () => {
      this._onStateChangeListeners.delete(listener);
    };
  }

  get bridge(): PluginRuntimeBridge {
    if (!this._supervisor) {
      throw new Error("PluginHostService is disabled or not started");
    }
    if (!this._bridge) {
      this._bridge = createWorkerPluginBridge({
        getClient: () => this.client,
        getSnapshot: () => this.snapshot,
        onAgentExit: (cb) => this.onAgentExit(cb),
        onHostStateChange: (cb) => this.onStateChange(cb),
        onSetPluginDisabled: (pluginId, disabled) => {
          this._supervisor?.setPluginDisabled(pluginId, disabled);
        },
        onExitSafeMode: () => this.exitSafeMode(),
      });
    }
    return this._bridge;
  }

  get client(): PluginRuntimeClient {
    if (!this._supervisor) {
      throw new Error("PluginHostService is disabled or not started");
    }
    return this._supervisor.client;
  }

  async health(timeoutMs?: number): Promise<PluginRuntimeHealthOutput> {
    if (!this._supervisor) {
      throw new Error("PluginHostService is disabled or not started");
    }
    return this._supervisor.health(timeoutMs);
  }

  async listPlugins(timeoutMs?: number): Promise<PluginSummary[]> {
    if (!this._supervisor) {
      throw new Error("PluginHostService is disabled or not started");
    }
    return this._supervisor.listPlugins(timeoutMs);
  }

  async restart(opts?: { safeMode?: boolean }): Promise<PluginHostSnapshot> {
    if (!this._supervisor) {
      throw new Error("PluginHostService is disabled or not started");
    }
    return this._supervisor.restart(opts);
  }

  async exitSafeMode(): Promise<PluginHostSnapshot> {
    if (!this._supervisor) {
      throw new Error("PluginHostService is disabled or not started");
    }
    return this._supervisor.exitSafeMode();
  }
}

declare module "cordis" {
  interface Context {
    pluginHost: PluginHostService;
  }
}
