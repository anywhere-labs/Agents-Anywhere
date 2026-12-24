/**
 * `AgentSupervisorService` & `AgentInstance`: Cordis v4 Fiber-based
 * supervision for live Agent processes.
 *
 * Each running agent is a Cordis child `Fiber` whose lifecycle owns:
 *  - Startup cancellation & timeout via `startSignal` + `ctx.fiber.signal`
 *  - Graceful bounded `handle.close()` via Fiber effect cleanup
 *  - Native in-place hot updates via `ctx.fiber.on("update", ...)` (e.g.
 *    Antigravity `agyAppDataDir` updates in place without restarting the
 *    process, while launch-fingerprint changes delegate to `next()` to restart)
 *  - Automatic teardown of ALL live agents when the host root Fiber disposes
 */

import { Context, EventEmitter, Service, type Disposable, type Fiber } from "cordis";
import { AapError } from "@anywhere-labs/aap";

import type { AgentLaunchSpec } from "../agent-catalog.js";
import type { AgentHandle, AgentHandlerFactory, InitialAgentCatalog } from "./types.js";

export interface AgentInstanceConfig {
  readonly agentId: string;
  readonly title: string;
  readonly spec: AgentLaunchSpec;
  readonly defaultCwd: string;
  readonly factory: AgentHandlerFactory;
  readonly startupTimeoutMs: number;
  readonly explicitStartupTimeout: boolean;
  readonly initialCatalog?: InitialAgentCatalog;
  readonly dshAutoStart?: boolean;
  /** Optional external abort signal fired immediately when the supervisor disposes during startup. */
  readonly startSignal?: AbortSignal;
  /** Optional pre-started launch promise started synchronously on tick 0 by `AgentProcess.start()`. */
  readonly preStarted?: Promise<AgentHandle>;
  /** Optional callback to abort a `preStarted` launch's `AbortController` if startup times out. */
  readonly abortPreStarted?: () => void;
  readonly onStderr: (line: string) => void;
  readonly onUnexpectedExit: (reason: string) => void;
  readonly onCloseTimeout?: () => void;
  readonly onCloseError?: (err: unknown) => void;
}

export class AgentInstance {
  readonly agentId: string;
  spec: AgentLaunchSpec;
  handle: AgentHandle | null = null;
  protocolVersion: 1 | 2 | null = null;
  startedAt: number | null = null;

  private readonly ctx: Context;
  private readonly config: AgentInstanceConfig;
  private offExit: (() => void) | null = null;

  constructor(ctx: Context, config: AgentInstanceConfig) {
    this.ctx = ctx;
    this.config = config;
    this.agentId = config.agentId;
    this.spec = config.spec;
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    const cfg = this.config;
    const fiberSignal = this.ctx.fiber.signal;
    const cancelSignal = cfg.startSignal
      ? AbortSignal.any([fiberSignal, cfg.startSignal])
      : fiberSignal;

    const closePreStartedLate = () => {
      if (!cfg.preStarted) return;
      void cfg.preStarted
        .then((late) => late.close().catch(() => undefined))
        .catch(() => undefined);
    };

    if (cancelSignal.aborted) {
      cfg.abortPreStarted?.();
      closePreStartedLate();
      throw new AapError("cancelled", `agent ${cfg.agentId} was stopped while starting`);
    }

    const effectiveTimeoutMs =
      !cfg.explicitStartupTimeout && cfg.factory.resolveStartupTimeoutMs
        ? await cfg.factory.resolveStartupTimeoutMs(cfg.spec, cfg.startupTimeoutMs)
        : cfg.startupTimeoutMs;

    if (cancelSignal.aborted) {
      cfg.abortPreStarted?.();
      closePreStartedLate();
      throw new AapError("cancelled", `agent ${cfg.agentId} was stopped while starting`);
    }

    const timeoutAbort = new AbortController();
    const combinedSignal = AbortSignal.any([cancelSignal, timeoutAbort.signal]);
    const started =
      cfg.preStarted ??
      cfg.factory({
        spec: cfg.spec,
        title: cfg.title,
        defaultCwd: cfg.defaultCwd,
        ...(cfg.initialCatalog ? { initialCatalog: cfg.initialCatalog } : {}),
        ...(cfg.dshAutoStart !== undefined ? { dshAutoStart: cfg.dshAutoStart } : {}),
        onStderr: cfg.onStderr,
        signal: combinedSignal,
      });

    let timer: NodeJS.Timeout | undefined;
    let onCancelAbort: (() => void) | undefined;
    let timedOut = false;
    const raceGuard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        timeoutAbort.abort();
        cfg.abortPreStarted?.();
        reject(
          new Error(
            `${cfg.title} did not finish starting in ${Math.round(effectiveTimeoutMs / 1000)}s`,
          ),
        );
      }, effectiveTimeoutMs);
      timer.unref?.();
      onCancelAbort = () => {
        clearTimeout(timer);
        cfg.abortPreStarted?.();
        if (!timedOut) {
          reject(new AapError("cancelled", `agent ${cfg.agentId} was stopped while starting`));
        }
      };
      cancelSignal.addEventListener("abort", onCancelAbort, { once: true });
    });

    let handle: AgentHandle;
    let won = false;
    try {
      handle = await Promise.race([started, raceGuard]);
      won = true;
    } finally {
      clearTimeout(timer);
      if (onCancelAbort) cancelSignal.removeEventListener("abort", onCancelAbort);
      if (!won) {
        void started
          .then((late) => late.close().catch(() => undefined))
          .catch(() => undefined);
      }
    }

    if (cancelSignal.aborted) {
      await handle.close().catch(() => undefined);
      throw new AapError("cancelled", `agent ${cfg.agentId} was stopped while starting`);
    }

    this.handle = handle;
    this.protocolVersion = handle.protocolVersion ?? null;
    this.startedAt = Date.now();
    this.offExit = handle.onExit((reason) => {
      if (this.handle !== handle || fiberSignal.aborted) return;
      this.handle = null;
      this.offExit?.();
      this.offExit = null;
      cfg.onUnexpectedExit(reason);
    });

    // Native Cordis v4 in-place config update protocol:
    // omit `next()` to apply hot updates without restarting; call `next()` to reload the Fiber.
    this.ctx.fiber.on("update", (nextConfig: AgentInstanceConfig, next) => {
      const nextSpec = nextConfig.spec;
      if (nextSpec.fingerprint === this.spec.fingerprint) {
        if (
          nextSpec.agyAppDataDir &&
          nextSpec.agyAppDataDir !== this.spec.agyAppDataDir
        ) {
          this.setCreateAppDataDir(nextSpec.agyAppDataDir);
        }
        this.spec = nextSpec;
        return;
      }
      // Fingerprint changed -> let Cordis unload this execution and restart with the new spec.
      return next();
    });

    return async () => {
      const active = this.handle;
      this.handle = null;
      this.offExit?.();
      this.offExit = null;
      this.startedAt = null;
      if (!active) return;

      let closeTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          active.close(),
          new Promise<void>((resolve) => {
            closeTimer = setTimeout(() => {
              cfg.onCloseTimeout?.();
              resolve();
            }, 5_000);
            closeTimer.unref?.();
          }),
        ]);
      } catch (err) {
        cfg.onCloseError?.(err);
      } finally {
        if (closeTimer) clearTimeout(closeTimer);
      }
    };
  }

  setCreateAppDataDir(appDataDir: string): boolean {
    if (this.handle?.setCreateAppDataDir) {
      this.handle.setCreateAppDataDir(appDataDir);
      return true;
    }
    const handler = this.handle?.handler as { setCreateAppDataDir?: (dir: string) => void } | undefined;
    if (typeof handler?.setCreateAppDataDir === "function") {
      handler.setCreateAppDataDir(appDataDir);
      return true;
    }
    return false;
  }
}

export interface AgentSupervisorEvents {
  "agent:started"(agentId: string, instance: AgentInstance): void;
  "agent:stopped"(agentId: string): void;
  "agent:exited"(agentId: string, reason: string): void;
  "agent:failed"(agentId: string, error: unknown): void;
}

export interface AgentSupervisorService
  extends Pick<EventEmitter<AgentSupervisorEvents>, "on" | "once"> {}

interface SupervisedEntry {
  readonly fiber: Fiber<AgentInstance>;
  startAbort: AbortController;
}

/**
 * Cordis v4 `"agentSupervisor"` service tracking all live Agent child Fibers.
 * Disposing this service (e.g. on `ConnectorHost.stop()`) aborts in-flight
 * startups and tears down every running Agent Fiber cleanly.
 */
export class AgentSupervisorService extends Service {
  static readonly name = "agentSupervisor";

  private readonly entries = new Map<string, SupervisedEntry>();
  private readonly _events: EventEmitter<AgentSupervisorEvents>;

  static {
    EventEmitter.mixin(this.prototype, "_events", ["on", "once"]);
  }

  constructor(ctx: Context) {
    super(ctx, "agentSupervisor");
    this._events = new EventEmitter<AgentSupervisorEvents>(ctx, {
      label: "ctx.agentSupervisor",
    });
  }

  [Service.init](): Disposable<Promise<void>> {
    return async () => {
      const active = [...this.entries.values()];
      this.entries.clear();
      for (const entry of active) {
        entry.startAbort.abort();
      }
      await Promise.allSettled(active.map((entry) => entry.fiber.dispose()));
    };
  }

  /** Spawn a supervised Cordis child Fiber for `config.agentId`. */
  spawnInstance(config: AgentInstanceConfig): Fiber<AgentInstance> {
    const startAbort = new AbortController();
    const combinedStartSignal = config.startSignal
      ? AbortSignal.any([config.startSignal, startAbort.signal])
      : startAbort.signal;
    const wrappedConfig: AgentInstanceConfig = {
      ...config,
      startSignal: combinedStartSignal,
      onUnexpectedExit: (reason) => {
        this._events.emit("agent:exited", config.agentId, reason);
        config.onUnexpectedExit(reason);
      },
    };
    const fiber = this.ctx.use(AgentInstance, wrappedConfig);
    const entry: SupervisedEntry = { fiber, startAbort };
    this.entries.set(config.agentId, entry);
    void fiber.then(
      (inst) => {
        if (this.entries.get(config.agentId)?.fiber === fiber) {
          this._events.emit("agent:started", config.agentId, inst);
        }
      },
      (err) => {
        if (this.entries.get(config.agentId)?.fiber === fiber) {
          this._events.emit("agent:failed", config.agentId, err);
        }
      },
    );
    return fiber;
  }

  /**
   * Push a configuration update into a live Agent Fiber via Cordis v4's native
   * `fiber.update(...)` protocol, then await settlement of the active instance.
   */
  async updateInstance(
    agentId: string,
    fiber: Fiber<AgentInstance>,
    config: AgentInstanceConfig,
  ): Promise<AgentInstance> {
    const startAbort = new AbortController();
    const entry = this.entries.get(agentId);
    if (entry && entry.fiber === fiber) {
      entry.startAbort = startAbort;
    }
    const combinedStartSignal = config.startSignal
      ? AbortSignal.any([config.startSignal, startAbort.signal])
      : startAbort.signal;
    const wrappedConfig: AgentInstanceConfig = {
      ...config,
      startSignal: combinedStartSignal,
      onUnexpectedExit: (reason) => {
        this._events.emit("agent:exited", agentId, reason);
        config.onUnexpectedExit(reason);
      },
    };
    await fiber.update(wrappedConfig);
    return await fiber;
  }

  /** Abort startup (if in-flight), dispose, and untrack a supervised Agent Fiber. */
  async disposeInstance(
    agentId: string,
    fiber?: Fiber<AgentInstance>,
    options?: { silent?: boolean },
  ): Promise<void> {
    const current = this.entries.get(agentId);
    const target = fiber ?? current?.fiber;
    if (!target) return;
    let wasTracked = false;
    if (current && current.fiber === target) {
      current.startAbort.abort();
      this.entries.delete(agentId);
      wasTracked = true;
    }
    await target.dispose().catch(() => undefined);
    if (wasTracked && !options?.silent) {
      this._events.emit("agent:stopped", agentId);
    }
  }

  getFiber(agentId: string): Fiber<AgentInstance> | undefined {
    return this.entries.get(agentId)?.fiber;
  }

  listAgentIds(): string[] {
    return [...this.entries.keys()];
  }
}

declare module "cordis" {
  interface Context {
    agentSupervisor: AgentSupervisorService;
  }
}
