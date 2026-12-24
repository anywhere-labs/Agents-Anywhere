/**
 * One agent process: `disabled` → `starting` → `running`, or `error` when it exits on its own.
 *
 * Internally, every live Agent process runs inside a supervised Cordis v4 child `Fiber`
 * (`AgentInstance` managed by `AgentSupervisorService`), and default launches dispatch through
 * pluggable Cordis Driver Plugins registered on `AgentDriverRegistryService` (`ctx.agentDrivers`).
 *
 * The public `AgentProcess` shell preserves the simple `start` / `stop` / `restart` contract
 * (plus `updateSpec` for native Cordis v4 in-place hot updates vs fingerprint reloads).
 */

import { Context, type Fiber } from "cordis";
import { AapError, type AapHandler } from "@anywhere-labs/aap";

import type { LogStore } from "../../storage/log-store.js";
import type { AgentLaunchSpec } from "./agent-catalog.js";
import {
  AgentDriverRegistryService,
  AgentInstance,
  AgentSupervisorService,
  BuiltinAgentDriversPlugin,
  type AgentHandle,
  type AgentHandlerFactory,
  type AgentInstanceConfig,
  type AgentProcessStatus,
  type BuiltinAgentDriverDeps,
  type InitialAgentCatalog,
} from "./drivers/index.js";

export {
  aapClientToHandler,
  resolveAgyTransport,
  resolveClaudeExecutableForSpec,
  type AgentHandle,
  type AgentHandlerFactory,
  type AgentHandlerFactoryInput,
  type AgentProcessStatus,
  type InitialAgentCatalog,
} from "./drivers/index.js";

/**
 * Production factory backed by `AgentDriverRegistryService` + `BuiltinAgentDriversPlugin`:
 * resolves native drivers (Antigravity, Claude, Codex, Pi, DSH, WorkBuddy), generic ACP, or
 * custom stdio AAP via Cordis Driver Plugins.
 */
export function createDefaultAgentHandlerFactory(
  deps: BuiltinAgentDriverDeps = {},
): AgentHandlerFactory {
  let ready: Promise<AgentHandlerFactory> | null = null;
  const ensureReady = (): Promise<AgentHandlerFactory> => {
    if (!ready) {
      ready = (async () => {
        const ctx = new Context();
        const registry = await ctx.use(AgentDriverRegistryService, {
          ...(deps.detectSystemProxy ? { detectSystemProxy: deps.detectSystemProxy } : {}),
        });
        await ctx.use(BuiltinAgentDriversPlugin, deps);
        return registry.createHandlerFactory();
      })();
    }
    return ready;
  };

  const factory: AgentHandlerFactory = async (input) => {
    const inner = await ensureReady();
    return inner(input);
  };
  factory.resolveStartupTimeoutMs = async (spec, defaultMs) => {
    const inner = await ensureReady();
    return inner.resolveStartupTimeoutMs
      ? inner.resolveStartupTimeoutMs(spec, defaultMs)
      : defaultMs;
  };
  return factory;
}

export interface AgentProcessOptions {
  agentId: string;
  title: string;
  factory: AgentHandlerFactory;
  defaultCwd: string;
  logStore?: LogStore | undefined;
  /** `initialize` and friends must finish within this (default 60s). */
  startupTimeoutMs?: number;
  /** Optional host-level Cordis `AgentSupervisorService` owning live Agent child Fibers. */
  supervisor?: AgentSupervisorService | undefined;
}

export type AgentProcessListener = (process: AgentProcess, previous: AgentProcessStatus) => void;

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.slice(0, 500);
}

export class AgentProcess {
  readonly agentId: string;
  title: string;
  status: AgentProcessStatus = "disabled";
  lastError: string | null = null;
  /** Launch settings changed since the process started; applied by `restart`. */
  restartRequired = false;
  startedAt: number | null = null;
  protocolVersion: 1 | 2 | null = null;
  /** The launch fingerprint the running process was started with. */
  fingerprint: string | null = null;

  private activeFiber: Fiber<AgentInstance> | null = null;
  private activeInstance: AgentInstance | null = null;
  private activeStartAbort: AbortController | null = null;
  private starting: Promise<void> | null = null;
  private generation = 0;
  private readonly listeners = new Set<AgentProcessListener>();
  private readonly factory: AgentHandlerFactory;
  private readonly defaultCwd: string;
  private readonly logStore: LogStore | undefined;
  private readonly startupTimeoutMs: number;
  private readonly explicitStartupTimeout: boolean;
  private readonly sharedSupervisor: AgentSupervisorService | undefined;
  private ownSupervisorPromise: Promise<AgentSupervisorService> | null = null;

  constructor(options: AgentProcessOptions) {
    this.explicitStartupTimeout = options.startupTimeoutMs !== undefined;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 60_000;
    this.agentId = options.agentId;
    this.title = options.title;
    this.factory = options.factory;
    this.defaultCwd = options.defaultCwd;
    this.logStore = options.logStore;
    this.sharedSupervisor = options.supervisor;
  }

  get handler(): AapHandler | null {
    return this.status === "running" && this.activeInstance?.handle
      ? this.activeInstance.handle.handler
      : null;
  }

  /** Active Cordis child Fiber backing this running/starting agent process, if any. */
  get fiber(): Fiber<AgentInstance> | null {
    return this.activeFiber;
  }

  onChange(listener: AgentProcessListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private ensureSupervisor(): Promise<AgentSupervisorService> {
    if (this.sharedSupervisor) return Promise.resolve(this.sharedSupervisor);
    if (!this.ownSupervisorPromise) {
      const ctx = new Context();
      this.ownSupervisorPromise = Promise.resolve(ctx.use(AgentSupervisorService));
    }
    return this.ownSupervisorPromise;
  }

  private setStatus(next: AgentProcessStatus): void {
    if (this.status === next) return;
    const previous = this.status;
    this.status = next;
    for (const l of [...this.listeners]) {
      try {
        l(this, previous);
      } catch {
        // a listener's trouble must not break the process
      }
    }
  }

  private log(level: "info" | "warn" | "error", message: string, fields?: Record<string, unknown>): void {
    this.logStore?.log(level, `agent.${this.agentId}`, message, fields);
  }

  private buildInstanceConfig(
    spec: AgentLaunchSpec,
    generation: number,
    options?: {
      initialCatalog?: InitialAgentCatalog;
      dshAutoStart?: boolean;
      startAbort?: AbortController;
      preStarted?: Promise<AgentHandle>;
    },
  ): AgentInstanceConfig {
    return {
      agentId: this.agentId,
      title: this.title,
      spec,
      defaultCwd: this.defaultCwd,
      factory: this.factory,
      startupTimeoutMs: this.startupTimeoutMs,
      explicitStartupTimeout: this.explicitStartupTimeout,
      ...(options?.initialCatalog ? { initialCatalog: options.initialCatalog } : {}),
      ...(options?.dshAutoStart !== undefined ? { dshAutoStart: options.dshAutoStart } : {}),
      ...(options?.startAbort ? { startSignal: options.startAbort.signal } : {}),
      ...(options?.preStarted ? { preStarted: options.preStarted } : {}),
      ...(options?.startAbort ? { abortPreStarted: () => options.startAbort?.abort() } : {}),
      onStderr: (line) => this.log("info", line, { stream: "stderr" }),
      onUnexpectedExit: (reason) => {
        if (generation !== this.generation) return;
        const deadFiber = this.activeFiber;
        this.activeFiber = null;
        this.activeInstance = null;
        this.lastError = reason;
        this.log("warn", "agent exited unexpectedly", { reason });
        this.setStatus("error");
        if (deadFiber) {
          void this.ensureSupervisor().then((supervisor) =>
            supervisor.disposeInstance(this.agentId, deadFiber, { silent: true }),
          );
        }
      },
      onCloseTimeout: () => {
        this.log("warn", "agent close timed out; continuing shutdown");
      },
      onCloseError: (err) => {
        this.log("warn", "agent did not close cleanly", { error: errorText(err) });
      },
    };
  }

  /** Start (no-op while starting or running). Resolves once running; rejects with why it could not. */
  start(
    spec: AgentLaunchSpec,
    options?: { initialCatalog?: InitialAgentCatalog; dshAutoStart?: boolean },
  ): Promise<void> {
    if (this.status === "running") return Promise.resolve();
    if (this.starting) return this.starting;
    const generation = ++this.generation;
    this.lastError = null;
    this.setStatus("starting");
    this.log("info", "starting agent", {
      command: spec.command,
      args: spec.args,
      protocol: spec.protocol,
      // keys only: never the values
      env_keys: Object.keys(spec.env).sort(),
    });
    const startAbort = new AbortController();
    this.activeStartAbort = startAbort;

    // When no async timeout resolver is needed, kick off `factory(...)` synchronously on tick 0
    // so an immediate `stop()` aborts the caller's signal and closes any late handle reliably.
    let preStarted: Promise<AgentHandle> | undefined;
    if (this.explicitStartupTimeout || !this.factory.resolveStartupTimeoutMs) {
      try {
        preStarted = this.factory({
          spec,
          title: this.title,
          defaultCwd: this.defaultCwd,
          ...(options?.initialCatalog ? { initialCatalog: options.initialCatalog } : {}),
          ...(options?.dshAutoStart !== undefined ? { dshAutoStart: options.dshAutoStart } : {}),
          onStderr: (line) => this.log("info", line, { stream: "stderr" }),
          signal: startAbort.signal,
        });
      } catch (syncErr) {
        preStarted = Promise.reject(syncErr);
      }
      preStarted.catch(() => undefined);
    }

    const run = (async () => {
      const supervisor = await this.ensureSupervisor();
      if (generation !== this.generation) {
        if (preStarted) {
          void preStarted
            .then((late) => late.close().catch(() => undefined))
            .catch(() => undefined);
        }
        throw new AapError("cancelled", `agent ${this.agentId} was stopped while starting`);
      }
      const fiber = supervisor.spawnInstance(
        this.buildInstanceConfig(spec, generation, {
          ...(options ?? {}),
          startAbort,
          ...(preStarted ? { preStarted } : {}),
        }),
      );
      this.activeFiber = fiber;
      let instance: AgentInstance;
      try {
        instance = await fiber;
      } catch (err) {
        if (this.activeStartAbort === startAbort) this.activeStartAbort = null;
        if (this.activeFiber === fiber) {
          this.activeFiber = null;
          this.activeInstance = null;
        }
        await supervisor.disposeInstance(this.agentId, fiber, { silent: true });
        if (generation !== this.generation) {
          throw err instanceof AapError && err.code === "cancelled"
            ? err
            : new AapError("cancelled", `agent ${this.agentId} was stopped while starting`);
        }
        this.lastError = errorText(err);
        this.log("error", "agent failed to start", { error: this.lastError });
        this.setStatus("error");
        throw err;
      }
      if (this.activeStartAbort === startAbort) this.activeStartAbort = null;
      if (generation !== this.generation) {
        if (this.activeFiber === fiber) {
          this.activeFiber = null;
          this.activeInstance = null;
        }
        await supervisor.disposeInstance(this.agentId, fiber, { silent: true });
        throw new AapError("cancelled", `agent ${this.agentId} was stopped while starting`);
      }
      this.activeInstance = instance;
      this.protocolVersion = instance.protocolVersion;
      this.fingerprint = spec.fingerprint;
      this.startedAt = instance.startedAt ?? Date.now();
      this.restartRequired = false;
      this.log("info", "agent running", { protocol_version: this.protocolVersion });
      this.setStatus("running");
    })();
    const tracked = run.finally(() => {
      if (this.starting === tracked) this.starting = null;
    });
    this.starting = tracked;
    return tracked;
  }

  /**
   * Apply a new `AgentLaunchSpec` via Cordis v4's native `fiber.update(...)` protocol:
   *  - Same launch fingerprint -> in-place hot update (e.g. Antigravity `agyAppDataDir`) without restart
   *  - Changed fingerprint -> Cordis unloads the old handle and reloads the Fiber cleanly
   *  - Not currently running -> delegates to `start(spec)`
   */
  async updateSpec(
    spec: AgentLaunchSpec,
    options?: { initialCatalog?: InitialAgentCatalog; dshAutoStart?: boolean },
  ): Promise<void> {
    const fiber = this.activeFiber;
    if (this.status !== "running" || !fiber) {
      await this.start(spec, options);
      return;
    }
    const fingerprintChanged = this.fingerprint !== spec.fingerprint;
    const generation = this.generation;
    const supervisor = await this.ensureSupervisor();
    if (fingerprintChanged) {
      this.lastError = null;
      this.setStatus("starting");
    }
    try {
      const updated = await supervisor.updateInstance(
        this.agentId,
        fiber,
        this.buildInstanceConfig(spec, generation, options),
      );
      if (generation !== this.generation || this.activeFiber !== fiber) return;
      this.activeInstance = updated;
      this.protocolVersion = updated.protocolVersion;
      this.fingerprint = spec.fingerprint;
      this.startedAt = updated.startedAt ?? this.startedAt ?? Date.now();
      this.restartRequired = false;
      if (fingerprintChanged) {
        this.log("info", "agent running", { protocol_version: this.protocolVersion });
        this.setStatus("running");
      }
    } catch (err) {
      if (this.activeFiber === fiber) {
        this.activeFiber = null;
        this.activeInstance = null;
      }
      await supervisor.disposeInstance(this.agentId, fiber, { silent: true });
      if (generation === this.generation) {
        this.lastError = errorText(err);
        this.log("error", "agent failed to update", { error: this.lastError });
        this.setStatus("error");
      }
      throw err;
    }
  }

  /** Stop the process (user disable, restart, idle sleep, shutdown). It ends `disabled`. */
  async stop(): Promise<void> {
    this.generation++;
    this.activeStartAbort?.abort();
    this.activeStartAbort = null;
    const hadHandle = Boolean(this.activeInstance?.handle);
    const fiber = this.activeFiber;
    this.activeFiber = null;
    this.activeInstance = null;
    const pending = this.starting;
    this.starting = null;
    this.startedAt = null;
    this.setStatus("disabled");
    if (fiber) {
      const supervisor = await this.ensureSupervisor();
      await supervisor.disposeInstance(this.agentId, fiber);
      if (hadHandle) {
        this.log("info", "agent stopped");
      }
    }
    if (pending) await pending.catch(() => undefined);
  }

  async restart(spec: AgentLaunchSpec): Promise<void> {
    await this.stop();
    await this.start(spec);
  }

  /** The agent cannot be started at all (no command, a CC Switch provider that is gone): no process, and this says why. */
  fail(message: string): void {
    this.generation++;
    this.activeStartAbort?.abort();
    this.activeStartAbort = null;
    const fiber = this.activeFiber;
    this.activeFiber = null;
    this.activeInstance = null;
    if (fiber) {
      void this.ensureSupervisor().then((supervisor) =>
        supervisor.disposeInstance(this.agentId, fiber, { silent: true }),
      );
    }
    this.lastError = message.slice(0, 500);
    this.log("error", "agent cannot be started", { error: this.lastError });
    this.setStatus("error");
  }

  markRestartRequired(): void {
    if (this.restartRequired) return;
    this.restartRequired = true;
    for (const l of [...this.listeners]) l(this, this.status);
  }

  /** Live-update Antigravity's conversation save directory on a running adapter without restarting. */
  setCreateAppDataDir(appDataDir: string): boolean {
    if (!this.activeInstance) return false;
    return this.activeInstance.setCreateAppDataDir(appDataDir);
  }
}
