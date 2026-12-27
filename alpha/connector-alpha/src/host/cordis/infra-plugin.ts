/**
 * Core infrastructure Cordis v4 services for `ConnectorHost`:
 *  - `ConnectorStorageService` (`"storage"`): `StateDb`, `CacheDb`, `LogStore`
 *  - `ConnectorSecurityService` (`"security"`): `SasPairingManager`, `DeviceGate`
 *  - `AgentConfigService` (`"agentConfig"`): `AgentConfigEngine`
 *  - `TerminalRuntimeService` (`"terminals"`): `TerminalManager`
 *  - `PreviewRuntimeService` (`"previews"`): `PreviewManager`
 *  - `AgentHubService` (`"hub"`): `MultiAgentAapHub`
 *
 * Declaring explicit `inject` dependencies guarantees Cordis tears down
 * runtime services, agent processes, terminals, previews, and security gates
 * BEFORE flushing logs and closing SQLite databases.
 */

import { Context, Service, type Disposable } from "cordis";

import type { AgentHandlerFactory } from "../../runtime/agents/agent-process.js";
import "../../runtime/agents/drivers/index.js";
import {
  MultiAgentAapHub,
  type MultiAgentAapHubOptions,
} from "../../runtime/agents/multi-agent-aap-hub.js";
import { AgentConfigEngine, type AgentConfigEnvOptions } from "../../runtime/agent-config/index.js";
import { PreviewManager, type FrpcRunner, type PreviewControlApi } from "../../runtime/preview/preview-manager.js";
import { TerminalManager } from "../../runtime/terminal/terminal-manager.js";
import type { TelemetrySink } from "../../runtime/telemetry/telemetry-reporter.js";
import { DeviceGate } from "../../security/device-gate.js";
import { SasPairingManager, type SasPairingManagerOptions } from "../../security/sas-pairing.js";
import { CacheDb } from "../../storage/cache-db.js";
import type { LockHostMode } from "../../storage/lock.js";
import { LogStore } from "../../storage/log-store.js";
import { StateDb } from "../../storage/state-db.js";
import "./host-bus.js";
import "./plugin-host-plugin.js";

export interface ConnectorStorageConfig {
  readonly dataDir: string;
  readonly hostMode: LockHostMode;
}

export class ConnectorStorageService extends Service {
  static readonly name = "storage";

  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly logStore: LogStore;

  constructor(ctx: Context, config: ConnectorStorageConfig) {
    super(ctx, "storage");
    this.stateDb = new StateDb(config.dataDir);
    this.cacheDb = new CacheDb(config.dataDir);
    this.logStore = new LogStore(config.dataDir, {
      stderrEcho: config.hostMode === "cli",
      asyncWrite: true,
    });
  }

  [Service.init](): Disposable<Promise<void>> {
    return async () => {
      await this.logStore.flush().catch(() => undefined);
      try {
        this.cacheDb.close();
      } catch {
        // best-effort teardown
      }
      try {
        this.stateDb.close();
      } catch {
        // best-effort teardown
      }
    };
  }
}

export interface ConnectorSecurityConfig {
  readonly sasOptions?: Partial<SasPairingManagerOptions>;
}

export class ConnectorSecurityService extends Service {
  static readonly name = "security";
  static readonly inject = ["storage"] as const;

  readonly sas: SasPairingManager;
  readonly gate: DeviceGate;

  constructor(ctx: Context, config: ConnectorSecurityConfig = {}) {
    super(ctx, "security");
    this.sas = new SasPairingManager({
      stateDb: ctx.storage.stateDb,
      ...(config.sasOptions ?? {}),
    });
    this.gate = new DeviceGate({ stateDb: ctx.storage.stateDb });
  }

  [Service.init](): Disposable<void> {
    return () => {
      try {
        this.gate.dispose();
      } catch {
        // best-effort teardown
      }
      try {
        this.sas.dispose();
      } catch {
        // best-effort teardown
      }
    };
  }
}

export interface AgentConfigServiceConfig {
  readonly dataDir: string;
  readonly options?: Partial<Omit<AgentConfigEnvOptions, "dataDir">>;
}

export class AgentConfigService extends Service {
  static readonly name = "agentConfig";
  static readonly inject = ["storage"] as const;

  readonly engine: AgentConfigEngine;

  constructor(ctx: Context, config: AgentConfigServiceConfig) {
    super(ctx, "agentConfig");
    this.engine = new AgentConfigEngine({
      dataDir: config.dataDir,
      ...(config.options ?? {}),
    });
  }
}

export class TerminalRuntimeService extends Service {
  static readonly name = "terminals";
  static readonly inject = ["storage"] as const;

  readonly manager: TerminalManager;

  constructor(ctx: Context) {
    super(ctx, "terminals");
    this.manager = new TerminalManager();
  }

  get activeCount(): number {
    return this.manager.list().length;
  }

  list() {
    return this.manager.list();
  }

  [Service.init](): Disposable<Promise<void>> {
    return async () => {
      await this.manager.disposeAll().catch(() => undefined);
    };
  }
}

export interface PreviewRuntimeServiceConfig {
  readonly dataDir: string;
  readonly controlApi: PreviewControlApi;
  readonly getProxyUrl: (frpHost: string, frpPort: number) => Promise<string | null>;
  readonly frpcRunner?: FrpcRunner;
}

export class PreviewRuntimeService extends Service {
  static readonly name = "previews";
  static readonly inject = ["storage"] as const;

  readonly manager: PreviewManager;

  constructor(ctx: Context, config: PreviewRuntimeServiceConfig) {
    super(ctx, "previews");
    this.manager = new PreviewManager({
      controlApi: config.controlApi,
      logStore: ctx.storage.logStore,
      dataDir: config.dataDir,
      getProxyUrl: config.getProxyUrl,
      ...(config.frpcRunner ? { frpcRunner: config.frpcRunner } : {}),
    });
  }

  get activeCount(): number {
    return this.manager.list().length;
  }

  list() {
    return this.manager.list();
  }

  [Service.init](): Disposable<Promise<void>> {
    return async () => {
      await this.manager.disposeAll().catch(() => undefined);
    };
  }
}

export interface AgentHubServiceConfig {
  readonly dataDir: string;
  readonly telemetry?: TelemetrySink;
  readonly agentHandlerFactory?: AgentHandlerFactory;
  readonly hubOptions?: Partial<MultiAgentAapHubOptions>;
}

export class AgentHubService extends Service {
  static readonly name = "hub";
  static readonly inject = [
    "storage",
    "agentConfig",
    "agentDrivers",
    "agentSupervisor",
    "hostBus",
    "pluginHost",
  ] as const;

  readonly hub: MultiAgentAapHub;
  private unsubscribeRuntime: (() => void) | null = null;

  constructor(ctx: Context, config: AgentHubServiceConfig) {
    super(ctx, "hub");
    this.hub = new MultiAgentAapHub({
      stateDb: ctx.storage.stateDb,
      cacheDb: ctx.storage.cacheDb,
      dataDir: config.dataDir,
      logStore: ctx.storage.logStore,
      agentConfig: ctx.agentConfig.engine,
      cordis: ctx,
      ...(ctx.pluginHost.enabled ? { pluginBridge: ctx.pluginHost.bridge } : {}),
      onSessionNotification: (event) => {
        ctx.hostBus.emit("session:notification", event);
      },
      onSessionSendAccepted: (event) => {
        ctx.hostBus.emit("session:send_accepted", event);
      },
      onProjectsChanged: () => {
        ctx.hostBus.emit("device:projects_changed");
        ctx.hostBus.emit("projects:changed");
      },
      ...(config.telemetry ? { telemetry: config.telemetry } : {}),
      ...(config.agentHandlerFactory ? { handlerFactory: config.agentHandlerFactory } : {}),
      ...(config.hubOptions ?? {}),
    });
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    await this.hub.ready;
    return async () => {
      this.unsubscribeRuntime?.();
      this.unsubscribeRuntime = null;
      await this.hub.dispose().catch(() => undefined);
    };
  }

  /** Start background scanning/boot agents and wire runtime-presence fan-out onto `hostBus`. */
  start(): void {
    this.hub.start();
    if (this.unsubscribeRuntime) return;
    let lastPresenceRuntimes = this.hub.getPresenceSummary().runtimes.join(",");
    this.unsubscribeRuntime = this.hub.subscribeRuntime(() => {
      const nextRuntimes = this.hub.getPresenceSummary().runtimes.join(",");
      if (nextRuntimes !== lastPresenceRuntimes) {
        lastPresenceRuntimes = nextRuntimes;
        this.ctx.hostBus.emit("hub:runtime_changed");
      }
    });
  }
}

declare module "cordis" {
  interface Context {
    storage: ConnectorStorageService;
    security: ConnectorSecurityService;
    agentConfig: AgentConfigService;
    terminals: TerminalRuntimeService;
    previews: PreviewRuntimeService;
    hub: AgentHubService;
  }
}
