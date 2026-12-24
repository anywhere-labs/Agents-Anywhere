/**
 * Cordis v4 primitives backing `MultiAgentAapHub`:
 *  - `HubEventBus`: single typed Cordis `EventEmitter` replacing 5 manual `Bus<T>` classes
 *  - `AgentWatchPlugin` / `AgentWatchHandle`: Cordis child Fiber owning a running agent's
 *    `watchSessions` + `watchAgents` streams and debounced `turnEndTimer`
 *  - `DshReconnectPlugin` / `DshReconnectHandle`: Cordis child Fiber owning DSH transient
 *    disconnect exponential-backoff reconnect attempts
 *  - `HubSchedulerPlugin`: Cordis Fiber owning the periodic `idleTick` + `refreshTick` interval
 */

import { Context, EventEmitter, Service, type Disposable, type Fiber } from "cordis";
import type {
  AapHandler,
  AgentDescriptor,
  AgentsWatchEvent,
  Session,
  SessionsWatchEvent,
  SlotsWatchEvent,
} from "@anywhere-labs/aap";

export interface SessionsBusEvent {
  event: SessionsWatchEvent;
  agentId: string;
  cwd: string | undefined;
}

export interface MetaBusEvent {
  composite: string;
  /** `null`: the session is gone. */
  session: Session | null;
}

export interface LegacySlotBusEvent {
  composite: string;
  event: Extract<SlotsWatchEvent, { type: "slot_summary_upsert" | "slot_deleted" }>;
}

export interface HubBusEvents {
  agents(event: AgentsWatchEvent): void;
  sessions(event: SessionsBusEvent): void;
  meta(event: MetaBusEvent): void;
  legacySlot(event: LegacySlotBusEvent): void;
  runtime(agentId: string): void;
}

/**
 * Cordis v4 typed event bus for `MultiAgentAapHub`.
 * Replaces the 5 legacy `Bus<T>` instances while preserving listener fault isolation
 * and automatic Fiber teardown on unload.
 */
export class HubEventBus {
  private readonly events: EventEmitter<HubBusEvents>;

  constructor(ctx: Context) {
    this.events = new EventEmitter<HubBusEvents>(ctx, { label: "hub.bus" });
  }

  on<K extends keyof HubBusEvents>(name: K, listener: HubBusEvents[K]): () => void {
    const dispose = this.events.on(name, listener);
    return () => {
      dispose();
    };
  }

  emit<K extends keyof HubBusEvents>(name: K, ...args: Parameters<HubBusEvents[K]>): void {
    try {
      this.events.emit(name, ...args);
    } catch {
      // Isolate misbehaving subscribers so hub state updates never fail.
    }
  }
}

export interface AgentWatchPluginConfig {
  readonly agentId: string;
  readonly handler: AapHandler;
  readonly turnEndRefreshDelayMs: number;
  readonly abortController: AbortController;
  readonly onSessionsEvent: (ev: SessionsWatchEvent) => void;
  readonly onAgentDescriptor: (descriptor: AgentDescriptor) => void;
  readonly onTurnEndRefresh: () => void;
  readonly onLog: (level: "debug", message: string, fields: Record<string, unknown>) => void;
}

export class AgentWatchInstance {
  private readonly ctx: Context;
  private readonly config: AgentWatchPluginConfig;
  private turnEndTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(ctx: Context, config: AgentWatchPluginConfig) {
    this.ctx = ctx;
    this.config = config;
  }

  [Service.init](): Disposable<void> {
    const cfg = this.config;
    const signal = AbortSignal.any([this.ctx.fiber.signal, cfg.abortController.signal]);

    const runWatch = async () => {
      try {
        for await (const ev of cfg.handler.watchSessions({}, { signal })) {
          if (signal.aborted || this.disposed) return;
          cfg.onSessionsEvent(ev);
        }
      } catch (err) {
        if (!signal.aborted && !this.disposed) {
          cfg.onLog("debug", "child session watch ended", {
            agent_id: cfg.agentId,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          });
        }
      }
    };

    const runAgentWatch = async () => {
      try {
        for await (const ev of cfg.handler.watchAgents({}, { signal })) {
          if (signal.aborted || this.disposed) return;
          const d =
            ev.type === "agents_snapshot"
              ? (ev.agents.find((a) => a.id === cfg.agentId) ?? ev.agents[0])
              : ev.type === "agent_upsert"
                ? ev.agent
                : undefined;
          if (d) {
            cfg.onAgentDescriptor(d);
          }
        }
      } catch (err) {
        if (!signal.aborted && !this.disposed) {
          cfg.onLog("debug", "child agent watch ended", {
            agent_id: cfg.agentId,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          });
        }
      }
    };

    void runWatch();
    void runAgentWatch();

    return () => {
      this.disposed = true;
      cfg.abortController.abort();
      if (this.turnEndTimer) {
        clearTimeout(this.turnEndTimer);
        this.turnEndTimer = null;
      }
    };
  }

  scheduleTurnEndRefresh(): void {
    if (this.turnEndTimer || this.disposed || this.config.abortController.signal.aborted) return;
    this.turnEndTimer = setTimeout(() => {
      this.turnEndTimer = null;
      if (this.disposed || this.config.abortController.signal.aborted) return;
      this.config.onTurnEndRefresh();
    }, this.config.turnEndRefreshDelayMs);
    this.turnEndTimer.unref?.();
  }
}

/**
 * Synchronous handle wrapping an `AgentWatchInstance` child Fiber so callers can
 * trigger `scheduleTurnEndRefresh()` or `dispose()` synchronously even on tick 0.
 */
export class AgentWatchHandle {
  readonly fiber: Fiber<AgentWatchInstance>;
  private readonly abortController: AbortController;
  private readonly turnEndRefreshDelayMs: number;
  private readonly onTurnEndRefresh: () => void;
  private pendingTimer: NodeJS.Timeout | null = null;
  private instance: AgentWatchInstance | null = null;
  private disposed = false;

  constructor(
    ctx: Context,
    config: Omit<AgentWatchPluginConfig, "abortController">,
  ) {
    this.abortController = new AbortController();
    this.turnEndRefreshDelayMs = config.turnEndRefreshDelayMs;
    this.onTurnEndRefresh = config.onTurnEndRefresh;
    this.fiber = ctx.use(AgentWatchInstance, {
      ...config,
      abortController: this.abortController,
    });
    void this.fiber.then(
      (inst) => {
        if (!this.disposed) {
          this.instance = inst;
        }
      },
      () => undefined,
    );
  }

  scheduleTurnEndRefresh(): void {
    if (this.disposed || this.abortController.signal.aborted) return;
    if (this.instance) {
      this.instance.scheduleTurnEndRefresh();
      return;
    }
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      if (this.disposed || this.abortController.signal.aborted) return;
      this.onTurnEndRefresh();
    }, this.turnEndRefreshDelayMs);
    this.pendingTimer.unref?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.instance = null;
    this.abortController.abort();
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    void this.fiber.dispose().catch(() => undefined);
  }
}

export interface DshReconnectPluginConfig {
  readonly agentId: string;
  readonly backoffMs: readonly number[];
  readonly abortController: AbortController;
  readonly canAttempt: () => boolean;
  readonly attemptReconnect: () => Promise<void>;
  readonly onReconnected: (attempt: number) => void;
}

export class DshReconnectInstance {
  private readonly ctx: Context;
  private readonly config: DshReconnectPluginConfig;
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(ctx: Context, config: DshReconnectPluginConfig) {
    this.ctx = ctx;
    this.config = config;
  }

  [Service.init](): Disposable<void> {
    const cfg = this.config;
    const signal = AbortSignal.any([this.ctx.fiber.signal, cfg.abortController.signal]);

    const scheduleAttempt = (attemptIdx: number) => {
      if (this.disposed || signal.aborted || attemptIdx >= cfg.backoffMs.length) return;
      const delayMs = cfg.backoffMs[attemptIdx]!;
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.disposed || signal.aborted || !cfg.canAttempt()) return;
        void cfg.attemptReconnect().then(
          () => {
            if (!this.disposed && !signal.aborted) {
              cfg.onReconnected(attemptIdx + 1);
            }
          },
          () => {
            if (!this.disposed && !signal.aborted && cfg.canAttempt()) {
              scheduleAttempt(attemptIdx + 1);
            }
          },
        );
      }, delayMs);
      this.timer.unref?.();
    };

    scheduleAttempt(0);

    return () => {
      this.disposed = true;
      cfg.abortController.abort();
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    };
  }
}

export class DshReconnectHandle {
  readonly fiber: Fiber<DshReconnectInstance>;
  private readonly abortController: AbortController;
  private disposed = false;

  constructor(ctx: Context, config: Omit<DshReconnectPluginConfig, "abortController">) {
    this.abortController = new AbortController();
    this.fiber = ctx.use(DshReconnectInstance, {
      ...config,
      abortController: this.abortController,
    });
    void this.fiber.then(() => undefined, () => undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortController.abort();
    void this.fiber.dispose().catch(() => undefined);
  }
}

export interface HubSchedulerPluginConfig {
  readonly tickIntervalMs: number;
  readonly now: () => number;
  readonly onClockSuspendJump: (suspendedMs: number) => void;
  readonly onTick: () => void;
}

/**
 * Cordis v4 plugin running the Hub's periodic idle-sleep & session-refresh tick,
 * with OS-suspend wall-clock jump compensation and automatic Fiber teardown.
 */
export const HubSchedulerPlugin = {
  name: "hub-scheduler",
  apply(ctx: Context, config: HubSchedulerPluginConfig) {
    if (config.tickIntervalMs <= 0) return;
    let lastTickAt = config.now();
    const timer = setInterval(() => {
      const current = config.now();
      const elapsed = current - lastTickAt;
      lastTickAt = current;
      const sleepThreshold = Math.max(config.tickIntervalMs * 6, 60_000);
      if (elapsed > sleepThreshold) {
        config.onClockSuspendJump(elapsed - config.tickIntervalMs);
      }
      config.onTick();
    }, config.tickIntervalMs);
    timer.unref?.();

    return () => {
      clearInterval(timer);
    };
  },
};
