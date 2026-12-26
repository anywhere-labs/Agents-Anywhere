/**
 * Cordis v4 primitives backing `MultiAgentAapHub`:
 *  - `HubEventBus`: single typed Cordis `EventEmitter` replacing 5 manual `Bus<T>` classes
 *  - `AgentWatchInstance` / `AgentWatchHandle`: single-lifecycle Cordis child Fiber owning a
 *    running agent's `watchSessions` + `watchAgents` streams and debounced `turnEndTimer`
 *  - `AgentReconnectInstance` / `AgentReconnectHandle`: single-lifecycle Cordis child Fiber owning
 *    manifest-driven transient disconnect exponential-backoff reconnect attempts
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
    const signal = this.ctx.fiber.signal;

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
      if (this.turnEndTimer) {
        clearTimeout(this.turnEndTimer);
        this.turnEndTimer = null;
      }
    };
  }

  scheduleTurnEndRefresh(): void {
    if (this.turnEndTimer || this.disposed || this.ctx.fiber.signal.aborted) return;
    this.turnEndTimer = setTimeout(() => {
      this.turnEndTimer = null;
      if (this.disposed || this.ctx.fiber.signal.aborted) return;
      this.config.onTurnEndRefresh();
    }, this.config.turnEndRefreshDelayMs);
    this.turnEndTimer.unref?.();
  }
}

/**
 * Thin handle referencing a single `AgentWatchInstance` child Fiber.
 * Owns zero duplicate timers or `AbortController`s — all lifecycle & cancellation live
 * strictly inside `AgentWatchInstance` and `fiber.signal`.
 */
export class AgentWatchHandle {
  readonly fiber: Fiber<AgentWatchInstance>;
  private instance: AgentWatchInstance | null = null;
  private pendingTurnEndRefresh = false;
  private disposed = false;

  constructor(ctx: Context, config: AgentWatchPluginConfig) {
    this.fiber = ctx.use(AgentWatchInstance, config);
    void this.fiber.then(
      (inst) => {
        if (this.disposed) return;
        this.instance = inst;
        if (this.pendingTurnEndRefresh) {
          this.pendingTurnEndRefresh = false;
          inst.scheduleTurnEndRefresh();
        }
      },
      () => undefined,
    );
  }

  scheduleTurnEndRefresh(): void {
    if (this.disposed) return;
    if (this.instance) {
      this.instance.scheduleTurnEndRefresh();
      return;
    }
    this.pendingTurnEndRefresh = true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingTurnEndRefresh = false;
    this.instance = null;
    void this.fiber.dispose().catch(() => undefined);
  }
}

export interface AgentReconnectPluginConfig {
  readonly agentId: string;
  readonly backoffMs: readonly number[];
  readonly canAttempt: () => boolean;
  readonly attemptReconnect: () => Promise<void>;
  readonly onReconnected: (attempt: number) => void;
}

export class AgentReconnectInstance {
  private readonly ctx: Context;
  private readonly config: AgentReconnectPluginConfig;
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(ctx: Context, config: AgentReconnectPluginConfig) {
    this.ctx = ctx;
    this.config = config;
  }

  [Service.init](): Disposable<void> {
    const cfg = this.config;
    const signal = this.ctx.fiber.signal;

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
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    };
  }
}

export class AgentReconnectHandle {
  readonly fiber: Fiber<AgentReconnectInstance>;
  private disposed = false;

  constructor(ctx: Context, config: AgentReconnectPluginConfig) {
    this.fiber = ctx.use(AgentReconnectInstance, config);
    void this.fiber.then(() => undefined, () => undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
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
