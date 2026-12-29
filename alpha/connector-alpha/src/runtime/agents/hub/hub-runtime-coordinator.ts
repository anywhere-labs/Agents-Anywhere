/**
 * `HubRuntimeCoordinator`: single-flight agent startup, idle sleep/wake, manifest-driven
 * `AgentReconnectHandle`, process lifecycle hooks, observed capability caching, and agent
 * descriptors for `MultiAgentAapHub`.
 *
 * Delegates isolated Plugin Host transport, `runtime_epoch` tombstones, Worker recovery, and
 * `RuntimeSessionHints` syncing to `HubPluginBridge` (`hub-plugin-bridge.ts`).
 */

import type { Context } from "cordis";
import {
  AapError,
  cap,
  type AapHandler,
  type AgentDescriptor,
  type InspectContextResponse,
  type Selection,
  type SessionCapabilities,
  type SessionsWatchEvent,
} from "@anywhere-labs/aap";

import type { CallerIdentity } from "../../../common/caller.js";
import type { PluginRuntimeBridge } from "../../../plugin-host/bridge.js";
import type { RuntimeSessionHintsPatch } from "../../../plugin-sdk/index.js";
import type { CacheDb } from "../../../storage/cache-db.js";
import type { LogStore } from "../../../storage/log-store.js";
import type { StateDb } from "../../../storage/state-db.js";
import {
  classifyRuntimeErrorCode,
  type TelemetrySink,
} from "../../telemetry/telemetry-reporter.js";
import {
  AgentProcess,
  type AgentHandlerFactory,
  type AgentProcessStatus,
} from "../agent-process.js";
import type { AgentDriverRegistryService } from "../drivers/registry.js";
import type { AgentSupervisorService } from "../drivers/agent-supervisor.js";
import {
  AgentReconnectHandle,
  AgentWatchHandle,
  HubSchedulerPlugin,
  type HubEventBus,
} from "../hub-cordis.js";
import type { SessionInteractionWatcher } from "../session-interaction-watcher.js";
import type { SessionProgressWatcher } from "../session-progress-watcher.js";
import type { HubCatalogRegistry, ResolvedHubLaunchPlan } from "./hub-catalog-registry.js";
import { observedBusy, RuntimeActivation, type AgentChange } from "./hub-activation.js";
import { HubPluginBridge } from "./hub-plugin-bridge.js";
import type { HubSessionOverlay } from "./hub-session-overlay.js";
import {
  AA_EXT,
  errMessage,
  noop,
  type AgentCapsCache,
  type AgentRuntime,
  type AgentRuntimeInfo,
} from "./hub-types.js";

export interface HubRuntimeCoordinatorOptions {
  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly logStore?: LogStore;
  readonly hostCordis?: Context;
  readonly hubCtx: Context;
  readonly hubBus: HubEventBus;
  readonly catalogRegistry: HubCatalogRegistry;
  readonly overlay: HubSessionOverlay;
  readonly progressWatcher: SessionProgressWatcher;
  readonly interactionWatcher: SessionInteractionWatcher;
  readonly getBridge: () => PluginRuntimeBridge;
  readonly hasLiveBridge: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly injectedHandlerFactory?: AgentHandlerFactory;
  readonly resolveCaller: () => CallerIdentity | undefined;
  readonly defaultCwd: () => string;
  readonly onChildSessionsEvent: (rt: AgentRuntime, ev: SessionsWatchEvent) => void;
  readonly onRefreshRuntime: (rt: AgentRuntime, opts: { force: boolean }) => Promise<void>;
  readonly onNotifySessionMetaChanged: (sessionId: string) => void;
  readonly onDeleteSessionViewCaches: (sessionId: string) => void;
  readonly onPruneAutoScratchProjects: () => void;
  readonly telemetry?: TelemetrySink;
  readonly now: () => number;
  readonly refreshIntervalMs: number;
  readonly turnEndRefreshDelayMs: number;
  readonly tickIntervalMs: number;
  readonly startupTimeoutMs?: number;
  readonly reconnectBackoffOverrideMs?: readonly number[];
  readonly log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    fields?: Record<string, unknown>,
  ) => void;
}

export class HubRuntimeCoordinator {
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly logStore: LogStore | undefined;
  private readonly hostCordis: Context | undefined;
  private readonly hubCtx: Context;
  private readonly hubBus: HubEventBus;
  private readonly catalogRegistry: HubCatalogRegistry;
  private readonly progressWatcher: SessionProgressWatcher;
  private readonly interactionWatcher: SessionInteractionWatcher;
  private readonly resolveCaller: () => CallerIdentity | undefined;
  private readonly defaultCwdFn: () => string;
  private readonly onChildSessionsEvent: (rt: AgentRuntime, ev: SessionsWatchEvent) => void;
  private readonly onRefreshRuntime: (rt: AgentRuntime, opts: { force: boolean }) => Promise<void>;
  private readonly onNotifySessionMetaChanged: (sessionId: string) => void;
  private readonly onDeleteSessionViewCaches: (sessionId: string) => void;
  private readonly onPruneAutoScratchProjects: () => void;
  private readonly telemetry: TelemetrySink | undefined;
  private readonly now: () => number;
  private readonly refreshIntervalMs: number;
  private readonly turnEndRefreshDelayMs: number;
  private readonly tickIntervalMs: number;
  private readonly startupTimeoutMs: number | undefined;
  private readonly reconnectBackoffOverrideMs: readonly number[] | undefined;
  private readonly log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    fields?: Record<string, unknown>,
  ) => void;

  readonly runtimes = new Map<string, AgentRuntime>();
  readonly lastCapsJson = new Map<string, string>();
  private readonly pendingPlanByAgent = new Map<string, ResolvedHubLaunchPlan>();
  private readonly pluginBridgeAdapter: HubPluginBridge;
  private readonly factory: AgentHandlerFactory;

  private sleeping = false;
  private lastActivityAt: number;
  activeWatchers = 0;
  private started = false;
  private disposed = false;

  constructor(options: HubRuntimeCoordinatorOptions) {
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.logStore = options.logStore;
    this.hostCordis = options.hostCordis;
    this.hubCtx = options.hubCtx;
    this.hubBus = options.hubBus;
    this.catalogRegistry = options.catalogRegistry;
    this.progressWatcher = options.progressWatcher;
    this.interactionWatcher = options.interactionWatcher;
    this.resolveCaller = options.resolveCaller;
    this.defaultCwdFn = options.defaultCwd;
    this.onChildSessionsEvent = options.onChildSessionsEvent;
    this.onRefreshRuntime = options.onRefreshRuntime;
    this.onNotifySessionMetaChanged = options.onNotifySessionMetaChanged;
    this.onDeleteSessionViewCaches = options.onDeleteSessionViewCaches;
    this.onPruneAutoScratchProjects = options.onPruneAutoScratchProjects;
    this.telemetry = options.telemetry;
    this.now = options.now;
    this.refreshIntervalMs = options.refreshIntervalMs;
    this.turnEndRefreshDelayMs = options.turnEndRefreshDelayMs;
    this.tickIntervalMs = options.tickIntervalMs;
    this.startupTimeoutMs = options.startupTimeoutMs;
    this.reconnectBackoffOverrideMs = options.reconnectBackoffOverrideMs;
    this.log = options.log;
    this.lastActivityAt = this.now();

    this.pluginBridgeAdapter = new HubPluginBridge({
      stateDb: this.stateDb,
      ...(this.hostCordis ? { hostCordis: this.hostCordis } : {}),
      catalogRegistry: this.catalogRegistry,
      overlay: options.overlay,
      runtimes: this.runtimes,
      pendingPlanByAgent: this.pendingPlanByAgent,
      getBridge: options.getBridge,
      hasLiveBridge: options.hasLiveBridge,
      ...(options.env ? { env: options.env } : {}),
      ...(options.injectedHandlerFactory
        ? { injectedHandlerFactory: options.injectedHandlerFactory }
        : {}),
      isDisposed: () => this.disposed,
      isSleeping: () => this.sleeping,
      runtimeFor: (agentId) => this.runtimeFor(agentId),
      broadcastAgent: (rt) => this.broadcastAgent(rt),
      startAgent: (rt) => this.startAgent(rt),
      invalidateInFlightStart: (rt) => this.invalidateInFlightStart(rt),
      log: this.log,
    });
    this.factory = this.pluginBridgeAdapter.buildUnifiedHandlerFactory();
  }

  get driverRegistry(): AgentDriverRegistryService | undefined {
    return this.hostCordis?.get("agentDrivers");
  }

  get supervisor(): AgentSupervisorService | undefined {
    return this.hostCordis?.get("agentSupervisor");
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  isSleeping(): boolean {
    return this.sleeping;
  }

  noteLastActivityNow(): void {
    this.lastActivityAt = this.now();
  }

  pushSessionHintsPatch(agentId: string, patch: RuntimeSessionHintsPatch): void {
    this.pluginBridgeAdapter.pushSessionHintsPatch(agentId, patch);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────────────────────────────────────────

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.lastActivityAt = this.now();
    this.onPruneAutoScratchProjects();
    void this.startEnabledOnBoot().catch(noop);
    if (this.tickIntervalMs > 0) {
      this.hubCtx.use(HubSchedulerPlugin, {
        tickIntervalMs: this.tickIntervalMs,
        now: this.now,
        onClockSuspendJump: (suspendedMs) => {
          this.lastActivityAt += suspendedMs;
        },
        onTick: () => {
          this.idleTick();
          this.refreshTick();
        },
      });
    }
  }

  private async startEnabledOnBoot(): Promise<void> {
    const enabledIds = this.catalogRegistry.enabledAgentIds();
    if (enabledIds.length === 0) return;
    const scan = await this.scan(false).catch(() => this.catalogRegistry.lastScanEntries());
    if (this.disposed) return;
    const byId = new Map(scan.map((entry) => [entry.agent_id, entry]));
    for (const id of enabledIds) {
      const scanEntry = byId.get(id);
      const custom = this.catalogRegistry.customAgent(id);
      const config = this.stateDb.getAgentConfig(id);
      if (!custom && !config?.command && scanEntry && !scanEntry.installed) {
        this.log("info", "skipping startup of uninstalled builtin agent", { agent_id: id });
        continue;
      }
      const rt = this.runtimeFor(id);
      void this.startAgent(rt).catch(noop);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.pluginBridgeAdapter.dispose();
    await Promise.all(
      [...this.runtimes.values()].map(async (rt) => {
        this.cancelReconnect(rt);
        this.invalidateInFlightStart(rt);
        rt.watchHandle?.dispose();
        rt.watchHandle = null;
        await rt.process.stop().catch(noop);
      }),
    );
  }

  // ── Runtime state ──────────────────────────────────────────────────────────────────────────────────────────────

  runtimeFor(agentId: string): AgentRuntime {
    let rt = this.runtimes.get(agentId);
    if (rt) return rt;
    const proc = new AgentProcess({
      agentId,
      title: this.catalogRegistry.agentName(agentId),
      factory: this.factory,
      defaultCwd: this.defaultCwdFn(),
      logStore: this.logStore,
      ...(this.supervisor ? { supervisor: this.supervisor } : {}),
      ...(this.startupTimeoutMs !== undefined ? { startupTimeoutMs: this.startupTimeoutMs } : {}),
    });
    rt = {
      id: agentId,
      process: proc,
      activation: new RuntimeActivation(),
      submissions: 0,
      submissionRevision: 0,
      startPromise: null,
      startGeneration: 0,
      startLaunchMode: null,
      lastDescriptor: null,
      childSessions: new Map(),
      aligned: new Set(),
      aligning: new Map(),
      watchHandle: null,
      lastRefreshAt: 0,
      refreshing: null,
      reconnectHandle: null,
      backedByPluginBridge: false,
      activeRuntimeEpoch: null,
      forcePluginExit: null,
    };
    const created = rt;
    proc.onChange((p, prev) => this.onProcessChange(created, p, prev));
    this.runtimes.set(agentId, rt);
    return rt;
  }

  lastDescriptor(agentId: string): AgentDescriptor | undefined {
    return this.runtimes.get(agentId)?.lastDescriptor ?? undefined;
  }

  listRuntimeInfo(): AgentRuntimeInfo[] {
    return this.catalogRegistry.knownAgentIds().map((id) => this.runtimeInfo(id));
  }

  runtimeInfo(agentId: string): AgentRuntimeInfo {
    const custom = this.catalogRegistry.customAgent(agentId);
    const enabled = this.catalogRegistry.isEnabled(agentId);
    const rt = this.runtimes.get(agentId);
    const processStatus = rt?.process.status ?? "disabled";
    const starting = enabled && processStatus !== "running" && rt?.startPromise != null;
    return {
      agent_id: agentId,
      name: this.catalogRegistry.agentName(agentId),
      kind: custom ? "custom" : "builtin",
      protocol: this.catalogRegistry.agentProtocol(agentId),
      enabled,
      status: enabled ? (starting ? "starting" : processStatus) : "disabled",
      sleeping: enabled && this.sleeping,
      restart_required: rt?.process.restartRequired ?? false,
      last_error: rt?.process.lastError ?? null,
      protocol_version: rt?.process.protocolVersion ?? null,
      started_at: rt?.process.startedAt ? new Date(rt.process.startedAt).toISOString() : null,
      provider_id: null,
      session_count: enabled ? this.stateDb.listSessionsMeta({ agentId }).length : 0,
    };
  }

  scan(forceRefresh = false) {
    const runningAgents = new Map<string, { program?: string | null; version?: string | null }>();
    const prevById = new Map(this.catalogRegistry.lastScanEntries().map((e) => [e.agent_id, e]));
    for (const [id, rt] of this.runtimes) {
      if (rt.process.status === "running") {
        const prev = prevById.get(id);
        runningAgents.set(id, {
          program: prev?.program ?? null,
          version: prev?.version ?? null,
        });
      }
    }
    return this.catalogRegistry.scan(forceRefresh, runningAgents);
  }

  // ── Auto-reconnect (100% manifest.lifecycleHints driven) ───────────────────────────────────────────────────────

  private reconnectBackoffFor(agentId: string): readonly number[] | null {
    if (this.catalogRegistry.customAgent(agentId)) return null;
    const hint = this.catalogRegistry.manifestOf(agentId)?.lifecycleHints?.autoReconnect;
    if (!hint) return null;
    return this.reconnectBackoffOverrideMs ?? hint.backoffMs;
  }

  private cancelReconnect(rt: AgentRuntime): void {
    rt.reconnectHandle?.dispose();
    rt.reconnectHandle = null;
  }

  private invalidateInFlightStart(rt: AgentRuntime): void {
    rt.startGeneration += 1;
    rt.startPromise = null;
    rt.startLaunchMode = null;
  }

  private scheduleAutoReconnect(rt: AgentRuntime): void {
    this.cancelReconnect(rt);
    const backoffMs = this.reconnectBackoffFor(rt.id);
    if (!backoffMs || backoffMs.length === 0 || this.disposed) return;
    rt.reconnectHandle = new AgentReconnectHandle(this.hubCtx, {
      agentId: rt.id,
      backoffMs,
      canAttempt: () =>
        !this.disposed &&
        !this.sleeping &&
        this.runtimes.get(rt.id) === rt &&
        this.catalogRegistry.isEnabled(rt.id) &&
        rt.process.status !== "running" &&
        rt.startPromise === null,
      attemptReconnect: () => this.startAgent(rt, { launchMode: "background_reconnect" }),
      onReconnected: (attempt) => {
        if (!this.disposed && this.runtimes.get(rt.id) === rt) {
          this.log("info", "agent auto-reconnected after transient disconnect", {
            agent_id: rt.id,
            attempt,
          });
        }
      },
    });
  }

  // ── Start / ensureRunning ──────────────────────────────────────────────────────────────────────────────────────

  startAgent(
    rt: AgentRuntime,
    options?: { launchMode?: "interactive" | "background_reconnect" },
  ): Promise<void> {
    if (this.updating.has(rt.id)) return Promise.reject(new AapError("cancelled", "Agent is updating", { retryable: true }));
    if (rt.process.status === "running") return Promise.resolve();
    const launchMode = options?.launchMode ?? "interactive";
    const supersedingBackgroundReconnect =
      rt.startPromise !== null &&
      rt.startLaunchMode === "background_reconnect" &&
      launchMode === "interactive";
    if (rt.startPromise && !supersedingBackgroundReconnect) return rt.startPromise;
    if (launchMode === "interactive") {
      this.cancelReconnect(rt);
    }
    const gen = ++rt.startGeneration;
    rt.startLaunchMode = launchMode;
    const isCurrentStart = (): boolean =>
      !this.disposed &&
      this.runtimes.get(rt.id) === rt &&
      rt.startGeneration === gen &&
      this.catalogRegistry.isEnabled(rt.id);

    const promise = (async () => {
      try {
        if (supersedingBackgroundReconnect) {
          await rt.process.stop().catch(noop);
          if (!isCurrentStart()) {
            throw new AapError(
              "cancelled",
              `Agent ${rt.id} was disabled, superseded, or disposed while starting`,
            );
          }
        }
        const plan = await this.catalogRegistry.resolveLaunchPlan(rt.id);
        if (!isCurrentStart()) {
          throw new AapError(
            "cancelled",
            `Agent ${rt.id} was disabled, superseded, or disposed while starting`,
          );
        }
        if (!plan.ok) {
          rt.process.fail(plan.error);
          if (/has no command to start|is not installed on this device/.test(plan.error)) {
            throw new AapError("not_found", plan.error, {
              retryable: false,
              details: { reason: "agent_not_installed" },
            });
          }
          throw new AapError("internal", plan.error, { retryable: false });
        }
        rt.process.title = this.catalogRegistry.agentName(rt.id);
        this.pendingPlanByAgent.set(rt.id, plan);
        try {
          await rt.process.start(
            plan.legacySpec,
            launchMode === "background_reconnect"
              ? { dshAutoStart: false }
              : this.reconnectBackoffFor(rt.id)
                ? { dshAutoStart: true }
                : undefined,
          );
        } finally {
          if (this.pendingPlanByAgent.get(rt.id) === plan) {
            this.pendingPlanByAgent.delete(rt.id);
          }
        }
        if (this.disposed || this.runtimes.get(rt.id) !== rt || !this.catalogRegistry.isEnabled(rt.id)) {
          await rt.process.stop().catch(noop);
          throw new AapError("cancelled", `Agent ${rt.id} was disabled or disposed while starting`);
        }
        if (rt.startGeneration !== gen) {
          throw new AapError("cancelled", `Agent ${rt.id} start was superseded while starting`);
        }
        rt.activation = new RuntimeActivation(plan.settings, this.catalogRegistry.manifestOf(rt.id)?.settingsSchema);
        this.telemetry?.recordAgentLifecycle({ agentId: rt.id, op: "launch", outcome: "ok" });
      } catch (err) {
        if (!(err instanceof AapError && err.code === "cancelled")) {
          this.telemetry?.recordAgentLifecycle({
            agentId: rt.id,
            op: "launch",
            outcome: "error",
            errorCode: classifyRuntimeErrorCode(err),
          });
        }
        throw err;
      }
    })().finally(() => {
      if (rt.startPromise === promise) {
        rt.startPromise = null;
        rt.startLaunchMode = null;
      }
    });
    rt.startPromise = promise;
    return promise;
  }

  async ensureRunning(agentId: string): Promise<AgentRuntime> {
    if (this.updating.has(agentId)) throw new AapError("cancelled", "Agent is updating", { retryable: true });
    if (!this.catalogRegistry.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Unknown agent: ${agentId}`, {
        details: { reason: "unknown_agent" },
      });
    }
    if (!this.catalogRegistry.isEnabled(agentId)) {
      throw new AapError("not_found", `Agent ${agentId} is not enabled on this device`, {
        details: { reason: "agent_disabled" },
      });
    }
    const rt = this.runtimeFor(agentId);
    if (this.sleeping && this.isWakeCaller()) this.wake();
    if (rt.process.status !== "running") {
      try {
        await this.startAgent(rt);
      } catch (err) {
        if (err instanceof AapError) throw err;
        throw new AapError(
          "internal",
          `${this.catalogRegistry.agentName(agentId)} is not available: ${errMessage(err)}`,
          { retryable: true },
        );
      }
    }
    return rt;
  }

  handlerOf(rt: AgentRuntime): AapHandler {
    const handler = rt.process.handler;
    if (!handler) {
      throw new AapError("internal", `${this.catalogRegistry.agentName(rt.id)} is not running`, {
        retryable: true,
      });
    }
    return handler;
  }

  async needingAuth<T>(rt: AgentRuntime, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof AapError) || err.code !== "unauthenticated") throw err;
      throw new AapError("unauthenticated", err.message, {
        retryable: false,
        details: {
          ...(err.details ?? {}),
          reason: "agent_auth_required",
          agent_message: err.message,
          auth_methods: this.signInMethods(rt),
        },
      });
    }
  }

  private signInMethods(
    rt: AgentRuntime,
  ): { id: string; name: string; description?: string; kind: "agent" | "terminal" }[] {
    const own = (rt.lastDescriptor?.auth.methods ?? []).map((m) => ({
      id: m.id,
      name: m.label,
      ...("description" in m && m.description ? { description: m.description } : {}),
      kind: "agent" as const,
    }));
    const login = this.catalogRegistry.manifestOf(rt.id)?.loginArgs;
    if (!login) return own;
    return [
      ...own,
      {
        id: "aa:program",
        name: [this.catalogRegistry.agentName(rt.id), ...login].join(" "),
        kind: "terminal" as const,
      },
    ];
  }

  // ── Activity / idle sleep / wake ───────────────────────────────────────────────────────────────────────────────

  private isWakeCaller(): boolean {
    return this.resolveCaller()?.kind !== "control_plane";
  }

  touch(): boolean {
    if (!this.isWakeCaller()) return false;
    this.lastActivityAt = this.now();
    if (this.sleeping) this.wake();
    return true;
  }

  noteActivity(): void {
    this.lastActivityAt = this.now();
    if (this.sleeping) this.wake();
  }

  private wake(): void {
    if (!this.sleeping) return;
    this.sleeping = false;
    this.log("info", "waking agents");
    for (const id of this.catalogRegistry.enabledAgentIds()) {
      const rt = this.runtimeFor(id);
      void this.startAgent(rt).catch(noop);
      this.broadcastAgent(rt);
    }
  }

  private runningTurns(): number {
    let n = 0;
    for (const rt of this.runtimes.values()) {
      for (const s of rt.childSessions.values()) {
        if (s.status === "running" || s.status === "waiting_interaction") n++;
      }
    }
    return n;
  }

  getPresenceSummary(): { runtimes: string[]; active_sessions: number; pending_approvals: number } {
    const runtimes = this.catalogRegistry.enabledAgentIds();
    let activeSessions = 0;
    let pendingApprovals = 0;
    for (const rt of this.runtimes.values()) {
      for (const s of rt.childSessions.values()) {
        if (s.status === "running" || s.status === "waiting_interaction") activeSessions++;
        if (s.status === "waiting_interaction") pendingApprovals++;
      }
    }
    return {
      runtimes,
      active_sessions: activeSessions,
      pending_approvals: pendingApprovals,
    };
  }

  idleTick(): boolean {
    if (this.sleeping || this.disposed) return false;
    const seconds = this.stateDb.getSettings().idleSleepSeconds;
    if (seconds === null || seconds <= 0) return false;
    if (this.activeWatchers > 0 || this.runningTurns() > 0) return false;
    if ([...this.runtimes.values()].some((rt) => rt.submissions || rt.activation.automatic)) return false;
    const running = [...this.runtimes.values()].filter(
      (rt) => rt.process.status === "running" || rt.process.status === "starting",
    );
    if (running.length === 0) return false;
    if (this.now() - this.lastActivityAt < seconds * 1000) return false;
    this.sleeping = true;
    this.log("info", "idle: stopping agent processes", { idle_seconds: seconds });
    for (const rt of this.runtimes.values()) {
      this.cancelReconnect(rt);
      this.invalidateInFlightStart(rt);
    }
    for (const rt of running) {
      void rt.process.stop().catch(noop);
    }
    return true;
  }

  refreshTick(): void {
    if (this.sleeping || this.disposed) return;
    for (const rt of this.runtimes.values()) {
      if (rt.process.status !== "running") continue;
      if (rt.activation.automatic && !this.writes.has(rt.id)) {
        void this.withAgentWrite(rt.id, () => this.restartWhenSafe(rt)).catch(noop);
      }
      if (this.now() - rt.lastRefreshAt < this.refreshIntervalMs) continue;
      void this.onRefreshRuntime(rt, { force: true }).catch((err) =>
        this.log("warn", "periodic refresh failed", { agent_id: rt.id, error: errMessage(err) }),
      );
    }
  }

  // ── Process change hooks ───────────────────────────────────────────────────────────────────────────────────────

  private onProcessChange(rt: AgentRuntime, p: AgentProcess, previous: AgentProcessStatus): void {
    if (this.runtimes.get(rt.id) !== rt) return;
    if (p.status === "running" && previous !== "running") {
      this.cancelReconnect(rt);
      this.onProcessReady(rt);
    } else if (p.status !== "running" && previous === "running") {
      this.onProcessDown(rt);
      if (
        p.status === "error" &&
        this.reconnectBackoffFor(rt.id) !== null &&
        this.catalogRegistry.isEnabled(rt.id) &&
        !this.disposed &&
        !this.sleeping
      ) {
        this.scheduleAutoReconnect(rt);
      }
    }
    if (p.status === "error" || p.status === "disabled") {
      if (rt.childSessions.size > 0) rt.childSessions.clear();
    }
    this.broadcastAgent(rt);
  }

  private onProcessDown(rt: AgentRuntime): void {
    // Detach an outstanding list even if the old adapter never settles it.
    rt.refreshing = null;
    this.progressWatcher.untrackAgent(rt.id);
    this.interactionWatcher.untrackAgent(rt.id);
    rt.watchHandle?.dispose();
    rt.watchHandle = null;
    rt.childSessions.clear();
    rt.aligned.clear();
    rt.aligning.clear();
  }

  private onProcessReady(rt: AgentRuntime): void {
    rt.aligned.clear();
    rt.aligning.clear();
    rt.childSessions.clear();
    this.attachChild(rt);
    void (async () => {
      const handler = rt.process.handler;
      if (!handler) return;
      const generation = rt.startGeneration;
      const isCurrent = () =>
        !this.disposed && this.runtimes.get(rt.id) === rt &&
        rt.startGeneration === generation && rt.process.handler === handler;
      try {
        const { agents } = await handler.getAgents({}, {});
        if (!isCurrent()) return;
        const own = agents.find((a) => a.id === rt.id) ?? agents[0];
        if (own) {
          rt.lastDescriptor = { ...own, id: rt.id };
          this.persistCaps(rt, {});
          this.broadcastAgent(rt);
        }
      } catch (err) {
        this.log("warn", "could not read agent descriptor", {
          agent_id: rt.id,
          error: errMessage(err),
        });
      }
      if (!isCurrent()) return;
      await this.onRefreshRuntime(rt, { force: true }).catch((err) =>
        this.log("warn", "initial session refresh failed", {
          agent_id: rt.id,
          error: errMessage(err),
        }),
      );
    })();
  }

  private attachChild(rt: AgentRuntime): void {
    rt.watchHandle?.dispose();
    rt.watchHandle = null;
    const handler = rt.process.handler;
    if (!handler || this.disposed) return;
    rt.watchHandle = new AgentWatchHandle(this.hubCtx, {
      agentId: rt.id,
      handler,
      turnEndRefreshDelayMs: this.turnEndRefreshDelayMs,
      onSessionsEvent: (ev) => this.onChildSessionsEvent(rt, ev),
      onAgentDescriptor: (d) => {
        rt.lastDescriptor = { ...d, id: rt.id };
        this.broadcastAgent(rt);
      },
      onTurnEndRefresh: () => {
        if (rt.process.status !== "running") return;
        void this.onRefreshRuntime(rt, { force: true }).catch(noop);
      },
      onLog: (level, message, fields) => this.log(level, message, fields),
    });
  }

  // ── Caps & Settings Change ─────────────────────────────────────────────────────────────────────────────────────

  persistCaps(rt: AgentRuntime, patch: Partial<AgentCapsCache>): void {
    const previous = this.cacheDb.getAgentCaps<AgentCapsCache>(rt.id)?.data;
    const next: AgentCapsCache = {
      protocol_version: rt.process.protocolVersion,
      agent_capabilities: rt.lastDescriptor?.capabilities ?? previous?.agent_capabilities ?? null,
      session_capabilities: previous?.session_capabilities ?? null,
      commands: previous?.commands ?? [],
      observed_at: new Date(this.now()).toISOString(),
      ...patch,
      selections: [],
    };
    this.cacheDb.setAgentCaps(rt.id, next, rt.process.fingerprint);
    this.lastCapsJson.set(rt.id, JSON.stringify({ commands: next.commands }));
  }

  rememberObservedCaps(
    rt: AgentRuntime,
    observed: {
      capabilities?: SessionCapabilities;
      selections: readonly Selection[];
      commands: readonly InspectContextResponse["commands"][number][];
    },
  ): void {
    if (observed.commands.length === 0 && !observed.capabilities) return;
    const previous = this.cacheDb.getAgentCaps<AgentCapsCache>(rt.id)?.data;
    const lockedReadOnly =
      observed.capabilities?.send?.available === false &&
      (observed.capabilities.send.reason === "locked_by_other_writer" ||
        observed.capabilities.send.reason === "model_provider_not_configured");
    const nextCommands =
      !lockedReadOnly && observed.commands.length > 0
        ? [...observed.commands]
        : (previous?.commands ?? []);
    const digest = JSON.stringify({ commands: nextCommands });
    if (this.lastCapsJson.get(rt.id) === digest && (!observed.capabilities || lockedReadOnly)) return;
    this.persistCaps(rt, {
      ...(!lockedReadOnly && observed.capabilities
        ? { session_capabilities: observed.capabilities }
        : {}),
      commands: nextCommands,
    });
  }

  private readonly writes = new Map<string, { tail: Promise<unknown>; owner?: RuntimeActivation }>();

  /** Order the actual write and its live notification together, including retries after errors. */
  async withAgentWrite<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    const queue = this.writes.get(agentId) ?? { tail: Promise.resolve() };
    const run = async () => {
      const rt = this.runtimes.get(agentId);
      if (rt?.startPromise) await rt.startPromise.catch(noop);
      // A manual restart or Worker recovery can replace the owner while a driver is writing.
      queue.owner = this.runtimes.get(agentId)?.activation;
      return work();
    };
    const next = queue.tail.then(run, run);
    queue.tail = next;
    this.writes.set(agentId, queue);
    try {
      return await next;
    } finally {
      if (queue.tail === next) this.writes.delete(agentId);
    }
  }

  async duringSubmission<T>(agentId: string, submit: () => Promise<T>): Promise<T> {
    const rt = this.runtimeFor(agentId);
    rt.submissions++;
    rt.submissionRevision++;
    try {
      return await submit();
    } finally {
      rt.submissions--;
    }
  }

  private readonly updating = new Set<string>();

  /** Reserve the stop and swap together. A new send cannot relaunch the old binary in between. */
  async pauseForUpdate(agentId: string): Promise<() => void> {
    const rt = this.runtimes.get(agentId);
    const busy = () => new AapError("cancelled", "Cannot safely stop this agent for update. Retry when idle.", {
      retryable: true, details: { reason: "agent_busy" },
    });
    const reserve = async () => {
      if (this.updating.has(agentId) || rt?.startPromise || rt?.submissions) throw busy();
      this.updating.add(agentId);
      const release = () => { this.updating.delete(agentId); };
      try {
        if (rt) {
          this.cancelReconnect(rt);
          await rt.process.stop();
        }
        return release;
      } catch (error) {
        release();
        throw error;
      }
    };
    if (!rt || rt.process.status !== "running") return reserve();
    const release = await this.ifSafeToStop(rt, "update", reserve);
    if (!release) throw busy();
    return release;
  }

  private async ifSafeToStop<T>(
    rt: AgentRuntime, reason: "update" | "automatic", stop: () => Promise<T>,
  ): Promise<T | undefined> {
    const state = rt.activation;
    const blocked = () => observedBusy(rt) || (reason === "automatic" && !state.automatic);
    if (blocked()) return;
    const revision = rt.submissionRevision;
    if (!await rt.process.canRestart().catch(() => false) || revision !== rt.submissionRevision) return;
    if (this.disposed || this.sleeping || this.updating.has(rt.id) || this.runtimes.get(rt.id) !== rt ||
        rt.activation !== state || blocked() || rt.process.status !== "running") return;
    // Enter stop synchronously with the final submission/epoch check.
    return stop();
  }

  private async restartWhenSafe(rt: AgentRuntime): Promise<boolean> {
    const state = rt.activation;
    if (!state.automatic) return false;
    const info = await this.ifSafeToStop(rt, "automatic", () => this.restartAgent(rt.id));
    return info?.status === "running" && rt.activation !== state;
  }

  async onAgentSettingsChanged(
    agentId: string,
    options: AgentChange = {},
  ): Promise<{ restart_required: boolean; restarted: boolean }> {
    const rt = this.runtimes.get(agentId);
    const current = () => ({ restart_required: this.runtimes.get(agentId)?.process.restartRequired ?? false, restarted: false });
    const queue = this.writes.get(agentId);
    if (queue && queue.owner !== rt?.activation) {
      throw new AapError("cancelled", "Agent restarted during the change. Retry the update.", { retryable: true });
    }
    if (options.change?.activation === "unchanged") return current();
    this.cacheDb.invalidateAgentCaps(agentId);
    this.lastCapsJson.delete(agentId);
    // A driver already evaluated its own write. Only host launch fields need a new executable scan.
    const checkLaunch = options.checkLaunch ?? !options.change;
    if (checkLaunch) this.catalogRegistry.invalidateScanCache();

    if (!rt || rt.process.status !== "running") return current();
    const state = rt.activation;
    const auto = options.restartIfRunning === true && rt.process.supportsRestartCheck;
    if (options.settingsDelta) {
      const desired = this.catalogRegistry.effectivePluginSettings(agentId);
      const delta = state.changed(options.settingsDelta, desired);
      // Host-owned titles go through session hints, outside the plugin's batch result.
      const manifest = this.catalogRegistry.manifestOf(agentId);
      // Sync an explicit title preference even when reverting after a failed plugin hook.
      const hints = manifest?.defaultAutoTitle !== undefined && Object.hasOwn(options.settingsDelta, "auto_title")
        ? { autoTitleEnabled: desired.auto_title === true } : undefined;
      if (hints) delete delta.auto_title;
      const keys = Object.keys(delta);
      if (keys.length || hints) {
        try {
          const result = await this.pluginBridgeAdapter.applyRuntimeSettings(agentId, delta, hints);
          if (rt.activation !== state || rt.process.status !== "running") return current();
          if (hints) state.settings(["auto_title"], desired, { activation: "applied", restartRequired: false }, false);
          if (keys.length) state.settings(keys, desired, result, auto, manifest?.settingsSchema);
        } catch {
          if (rt.activation === state && rt.process.status === "running") state.failed(hints ? [...keys, "auto_title"] : keys);
          throw new AapError("internal", "Settings were saved but the running agent could not apply them. Retry the update.", {
            retryable: true, details: { reason: "settings_activation_failed" },
          });
        }
      }
    }
    if (options.change) state.record(options.change.keys, options.change.activation, auto);
    if (options.force) state.record(["model"], "restart", auto);

    if (checkLaunch) {
      const resolved = await this.catalogRegistry.resolveLaunchPlan(agentId);
      if (rt.activation !== state || rt.process.status !== "running") return current();
      state.launch(!resolved.ok || resolved.fingerprint !== rt.process.fingerprint, auto);
    }
    rt.process.setRestartRequired(state.required);
    if (auto && await this.restartWhenSafe(rt)) return { restart_required: false, restarted: true };
    return current();
  }

  // ── Enable / disable / restart ─────────────────────────────────────────────────────────────────────────────────

  private setEnabledFlag(agentId: string, enabled: boolean): void {
    const c = this.catalogRegistry.customAgent(agentId);
    if (c) {
      this.stateDb.upsertCustomAgent({
        agentId: c.agentId,
        name: c.name,
        protocol: c.protocol,
        command: c.command,
        args: c.args,
        env: c.env,
        gateway: c.gateway,
        providerId: c.providerId,
        enabled,
      });
    } else {
      this.stateDb.upsertAgentConfig(agentId, { enabled });
    }
  }

  private emitStoredSessionsForAgent(agentId: string): void {
    for (const meta of this.stateDb.listSessionsMeta({ agentId })) {
      this.onNotifySessionMetaChanged(meta.id);
    }
  }

  async enableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.catalogRegistry.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Unknown agent: ${agentId}`);
    }
    this.setEnabledFlag(agentId, true);
    this.lastActivityAt = this.now();
    this.sleeping = false;
    const rt = this.runtimeFor(agentId);
    this.broadcastAgent(rt);
    this.emitStoredSessionsForAgent(agentId);
    await this.startAgent(rt).catch(noop);
    return this.runtimeInfo(agentId);
  }

  async enableAgentSoon(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.catalogRegistry.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Unknown agent: ${agentId}`);
    }
    this.setEnabledFlag(agentId, true);
    this.lastActivityAt = this.now();
    this.sleeping = false;
    const rt = this.runtimeFor(agentId);
    void this.startAgent(rt).catch((err: unknown) => {
      this.log("warn", "agent did not start", { agent_id: agentId, error: errMessage(err) });
      this.broadcastAgent(rt);
    });
    this.broadcastAgent(rt);
    this.emitStoredSessionsForAgent(agentId);
    return this.runtimeInfo(agentId);
  }

  async disableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.catalogRegistry.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Unknown agent: ${agentId}`);
    }
    this.setEnabledFlag(agentId, false);
    await this.dropRuntime(agentId);
    return this.runtimeInfo(agentId);
  }

  async dropRuntime(agentId: string): Promise<void> {
    this.pluginBridgeAdapter.clearPendingRecovery(agentId);
    const rt = this.runtimes.get(agentId);
    const known = this.stateDb.listSessionsMeta({ agentId });
    if (rt) {
      this.cancelReconnect(rt);
      this.invalidateInFlightStart(rt);
      this.runtimes.delete(agentId);
      this.onProcessDown(rt);
      await rt.process.stop().catch(noop);
    }
    this.cacheDb.deleteAgentCachedSessions(agentId);
    for (const meta of known) {
      this.onDeleteSessionViewCaches(meta.id);
      this.hubBus.emit("sessions", {
        event: { type: "session_deleted", session_id: meta.id },
        agentId,
        cwd: meta.cwd,
      });
    }
    this.hubBus.emit("agents", { type: "agent_deleted", agent_id: agentId });
    this.hubBus.emit("runtime", agentId);
  }

  async restartAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (this.updating.has(agentId)) throw new AapError("cancelled", "Agent is updating", { retryable: true });
    if (!this.catalogRegistry.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Unknown agent: ${agentId}`);
    }
    if (!this.catalogRegistry.isEnabled(agentId)) {
      throw new AapError("invalid_argument", `Agent ${agentId} is not enabled`);
    }
    const rt = this.runtimeFor(agentId);
    this.cancelReconnect(rt);
    this.invalidateInFlightStart(rt);
    this.lastActivityAt = this.now();
    this.sleeping = false;
    await rt.process.stop();
    if (this.disposed || this.runtimes.get(agentId) !== rt || !this.catalogRegistry.isEnabled(agentId)) {
      return this.runtimeInfo(agentId);
    }
    this.cacheDb.invalidateAgentCaps(agentId);
    this.lastCapsJson.delete(agentId);
    await this.startAgent(rt).catch(noop);
    return this.runtimeInfo(agentId);
  }

  // ── Descriptors ────────────────────────────────────────────────────────────────────────────────────────────────

  descriptorOf(rt: AgentRuntime): AgentDescriptor {
    const status = rt.process.status;
    const base: AgentDescriptor =
      rt.lastDescriptor ??
      ({
        id: rt.id,
        title: this.catalogRegistry.agentName(rt.id),
        protocol_version: "0.1",
        status: "starting",
        auth: { status: "unauthenticated", methods: [] },
        capabilities: {
          create_session: cap(true, false, "agent_not_running"),
          get_sessions: cap(true, true),
          watch_sessions: cap(true, true),
          inspect_context: cap(true, true),
        },
      } as AgentDescriptor);
    let descStatus: AgentDescriptor["status"] = base.status;
    let errorMessage = base.error_message;
    if (status === "starting") descStatus = "starting";
    else if (status === "error") {
      descStatus = "error";
      errorMessage = rt.process.lastError ?? "agent failed";
    } else if (status === "disabled") {
      descStatus = rt.lastDescriptor ? "ready" : "starting";
    }
    return {
      ...base,
      id: rt.id,
      title: this.catalogRegistry.agentName(rt.id),
      status: descStatus,
      ...(errorMessage !== undefined ? { error_message: errorMessage } : {}),
      ext: {
        ...(base.ext ?? {}),
        [AA_EXT.processStatus]: status,
        [AA_EXT.sleeping]: this.sleeping,
        [AA_EXT.restartRequired]: rt.process.restartRequired,
      },
    };
  }

  broadcastAgent(rt: AgentRuntime): void {
    this.hubBus.emit("runtime", rt.id);
    if (!this.catalogRegistry.isEnabled(rt.id)) return;
    this.hubBus.emit("agents", { type: "agent_upsert", agent: this.descriptorOf(rt) });
  }

  allDescriptors(): AgentDescriptor[] {
    return this.catalogRegistry.enabledAgentIds().map((id) => this.descriptorOf(this.runtimeFor(id)));
  }
}
