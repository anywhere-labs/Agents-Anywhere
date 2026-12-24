import {
  AapError,
  type AapHandler,
  type AgentDescriptor,
  type Session,
  type SessionsWatchEvent,
} from "@anywhere-labs/aap";

import type { CallerIdentity } from "../../../common/caller.js";
import { canonicalizePath } from "../../../common/paths.js";
import type { CacheDb } from "../../../storage/cache-db.js";
import type { LogStore } from "../../../storage/log-store.js";
import type { AgentConfigRecord, AgyAppDataDir, CustomAgentRecord, StateDb } from "../../../storage/state-db.js";
import type { AgentConfigEngine } from "../../agent-config/index.js";
import { classifyRuntimeErrorCode, type TelemetrySink } from "../../telemetry/telemetry-reporter.js";
import {
  findCatalogAgent,
  resolveAgentLaunchSpec,
  scanAgents,
  type AgentLaunchResolution,
  type AgentProtocol,
  type AgentScanEntry,
  type CatalogAgent,
  type ProbeBinary,
  type ProbeTool,
} from "../agent-catalog.js";
import {
  AgentProcess,
  type AgentHandlerFactory,
  type AgentProcessStatus,
} from "../agent-process.js";
import type { CcSwitchStore } from "../cc-switch.js";
import type { CodexBridgeManager } from "../codex-bridge-manager.js";
import { probeDshBridgeInstallation } from "../dsh-bridge.js";
import {
  SLOW_REFRESH_PAGE_LIMIT,
  errMessage,
  isNotFound,
  noop,
  type AgentCapsCache,
  type AgentRuntime,
  type AgentRuntimeInfo,
} from "./types.js";

export interface HubRuntimeSupervisorHost {
  stateDb: StateDb;
  cacheDb: CacheDb;
  logStore: LogStore | undefined;
  catalog: readonly CatalogAgent[];
  agentConfig: AgentConfigEngine | undefined;
  ccSwitch: CcSwitchStore | undefined;
  codexBridgeManager: CodexBridgeManager;
  factory: AgentHandlerFactory;
  probeBinary: ProbeBinary | undefined;
  probeTool: ProbeTool | undefined;
  env: NodeJS.ProcessEnv | undefined;
  telemetry: TelemetrySink | undefined;
  now: () => number;
  refreshIntervalMs: number;
  refreshDebounceMs: number;
  turnEndRefreshDelayMs: number;
  tickIntervalMs: number;
  startupTimeoutMs: number | undefined;
  dshReconnectBackoffMs: readonly number[];
  resolveCaller: () => CallerIdentity | undefined;
  defaultCwd: () => string;
  customAgent: (agentId: string) => CustomAgentRecord | null;
  customAgents: () => CustomAgentRecord[];
  knownAgentIds: () => string[];
  isKnownAgent: (agentId: string) => boolean;
  isEnabled: (agentId: string) => boolean;
  enabledAgentIds: () => string[];
  agentName: (agentId: string) => string;
  agentProtocol: (agentId: string) => AgentProtocol;
  effectiveAgyAppDataDir: (agentId: string) => AgyAppDataDir | null;
  pruneAutoScratchProjects: () => number;
  broadcastAgent: (rt: AgentRuntime) => void;
  broadcastSession: (agentId: string, child: Session) => void;
  persistChildSession: (agentId: string, raw: Session, batch?: boolean) => void;
  persistCaps: (rt: AgentRuntime, patch: Partial<AgentCapsCache>) => void;
  clearCapsDigest: (agentId: string) => void;
  onChildSessionsEvent: (rt: AgentRuntime, ev: SessionsWatchEvent) => void;
  onAgentProcessDown: (agentId: string) => void;
  onAgentDropped: (agentId: string, knownMeta: ReturnType<StateDb["listSessionsMeta"]>) => void;
  removeSessionLocal: (agentId: string, childId: string) => void;
  emitStoredSessionsForAgent: (agentId: string) => void;
  onDispose: () => void;
  log: (level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;
}

/**
 * Supervises agent process lifecycles, installation scanning, spec resolution, DSH auto-reconnect,
 * idle sleep / wake, periodic & turn-end session list refreshes, and cold-open cwd alignment.
 */
export class HubRuntimeSupervisor {
  private readonly host: HubRuntimeSupervisorHost;
  readonly runtimes = new Map<string, AgentRuntime>();

  private sleeping = false;
  private lastActivityAt: number;
  private activeWatchers = 0;
  private lastScan: AgentScanEntry[] | null = null;
  private scanInFlight: Promise<AgentScanEntry[]> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastTickAt = 0;
  private started = false;
  private disposed = false;

  constructor(host: HubRuntimeSupervisorHost) {
    this.host = host;
    this.lastActivityAt = host.now();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  isSleeping(): boolean {
    return this.sleeping;
  }

  lastScanEntries(): AgentScanEntry[] {
    return this.lastScan ?? [];
  }

  getRuntime(agentId: string): AgentRuntime | undefined {
    return this.runtimes.get(agentId);
  }

  lastDescriptor(agentId: string): AgentDescriptor | undefined {
    return this.runtimes.get(agentId)?.lastDescriptor ?? undefined;
  }

  lookupLiveChildSession(composite: string): { rt: AgentRuntime; s: Session } | null {
    const idx = composite.indexOf(":");
    if (idx <= 0 || idx === composite.length - 1) return null;
    const rt = this.runtimes.get(composite.slice(0, idx));
    const s = rt?.childSessions.get(composite.slice(idx + 1));
    if (!rt || !s) return null;
    return { rt, s };
  }

  incrementWatchers(): void {
    this.activeWatchers++;
  }

  decrementWatchers(): void {
    this.activeWatchers--;
    this.lastActivityAt = this.host.now();
  }

  private isWakeCaller(): boolean {
    return this.host.resolveCaller()?.kind !== "control_plane";
  }

  /** Client activity: keeps agents awake and wakes sleeping ones. Control-plane callers do nothing. */
  touch(): boolean {
    if (!this.isWakeCaller()) return false;
    this.lastActivityAt = this.host.now();
    if (this.sleeping) this.wake();
    return true;
  }

  noteActivity(): void {
    this.lastActivityAt = this.host.now();
    if (this.sleeping) this.wake();
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.lastActivityAt = this.host.now();
    this.host.codexBridgeManager.recoverStaleBackup();
    this.host.pruneAutoScratchProjects();
    void this.startEnabledOnBoot().catch(noop);
    if (this.host.tickIntervalMs > 0) {
      this.lastTickAt = this.host.now();
      this.timer = setInterval(() => {
        const current = this.host.now();
        const elapsed = current - this.lastTickAt;
        this.lastTickAt = current;
        // Exclude OS suspend duration from awake idle time so agents are not killed immediately on wake.
        const sleepThreshold = Math.max(this.host.tickIntervalMs * 6, 60_000);
        if (elapsed > sleepThreshold) {
          this.lastActivityAt += elapsed - this.host.tickIntervalMs;
        }
        this.idleTick();
        this.refreshTick();
      }, this.host.tickIntervalMs);
      this.timer.unref?.();
    }
  }

  private async startEnabledOnBoot(): Promise<void> {
    const enabledIds = this.host.enabledAgentIds();
    if (enabledIds.length === 0) return;
    const scan = await this.scan(false).catch(() => this.lastScan ?? []);
    if (this.disposed) return;
    const byId = new Map(scan.map((entry) => [entry.agent_id, entry]));
    for (const id of enabledIds) {
      const scanEntry = byId.get(id);
      const custom = this.host.customAgent(id);
      const config = this.host.stateDb.getAgentConfig(id);
      if (!custom && !config?.command && scanEntry && !scanEntry.installed) {
        this.host.log("info", "skipping startup of uninstalled builtin agent", { agent_id: id });
        continue;
      }
      const rt = this.runtimeFor(id);
      void this.startAgent(rt).catch(noop);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.host.onDispose();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.all(
      [...this.runtimes.values()].map(async (rt) => {
        this.cancelDshReconnect(rt);
        this.invalidateInFlightStart(rt);
        if (rt.turnEndTimer) clearTimeout(rt.turnEndTimer);
        rt.turnEndTimer = null;
        rt.watchAbort?.abort();
        await rt.process.stop().catch(noop);
      }),
    );
  }

  runtimeFor(agentId: string): AgentRuntime {
    let rt = this.runtimes.get(agentId);
    if (rt) return rt;
    const process = new AgentProcess({
      agentId,
      title: this.host.agentName(agentId),
      factory: this.host.factory,
      defaultCwd: this.host.defaultCwd(),
      logStore: this.host.logStore,
      ...(this.host.startupTimeoutMs !== undefined ? { startupTimeoutMs: this.host.startupTimeoutMs } : {}),
    });
    rt = {
      id: agentId,
      process,
      startPromise: null,
      startGeneration: 0,
      startDshAutoStart: null,
      lastDescriptor: null,
      childSessions: new Map(),
      aligned: new Set(),
      aligning: new Map(),
      watchAbort: null,
      lastRefreshAt: 0,
      refreshing: null,
      turnEndTimer: null,
      reconnectTimer: null,
      reconnectGeneration: 0,
    };
    const created = rt;
    process.onChange((p, prev) => this.onProcessChange(created, p, prev));
    this.runtimes.set(agentId, rt);
    return rt;
  }

  applyAgyAppDataDir(agentId: string): void {
    const dir = this.host.effectiveAgyAppDataDir(agentId);
    if (!dir) return;
    const rt = this.runtimes.get(agentId);
    if (rt && rt.process.status === "running") {
      rt.process.setCreateAppDataDir(dir);
    }
  }

  listRuntimeInfo(): AgentRuntimeInfo[] {
    return this.host.knownAgentIds().map((id) => this.runtimeInfo(id));
  }

  runtimeInfo(agentId: string): AgentRuntimeInfo {
    const custom = this.host.customAgent(agentId);
    const enabled = this.host.isEnabled(agentId);
    const rt = this.runtimes.get(agentId);
    const processStatus = rt?.process.status ?? "disabled";
    const starting = enabled && processStatus !== "running" && rt?.startPromise != null;
    return {
      agent_id: agentId,
      name: this.host.agentName(agentId),
      kind: custom ? "custom" : "builtin",
      protocol: this.host.agentProtocol(agentId),
      enabled,
      status: enabled ? (starting ? "starting" : processStatus) : "disabled",
      sleeping: enabled && this.sleeping,
      restart_required: rt?.process.restartRequired ?? false,
      last_error: rt?.process.lastError ?? null,
      protocol_version: rt?.process.protocolVersion ?? null,
      started_at: rt?.process.startedAt ? new Date(rt.process.startedAt).toISOString() : null,
      provider_id: null,
      session_count: enabled ? this.host.stateDb.listSessionsMeta({ agentId }).length : 0,
    };
  }

  async scan(forceRefresh = false): Promise<AgentScanEntry[]> {
    if (!forceRefresh && this.scanInFlight) {
      return this.scanInFlight;
    }
    const commandOverrides = new Map<string, string>();
    const agentConfigs = new Map<string, Pick<AgentConfigRecord, "command" | "args" | "env">>();
    for (const agent of this.host.catalog) {
      const cfg = this.host.stateDb.getAgentConfig(agent.id);
      if (cfg) {
        agentConfigs.set(agent.id, { command: cfg.command, args: cfg.args, env: cfg.env });
        const cmd = cfg.command?.trim();
        if (cmd) commandOverrides.set(agent.id, cmd);
      }
    }
    const runningAgents = new Map<string, { program?: string | null; version?: string | null }>();
    const prevById = new Map((this.lastScan ?? []).map((e) => [e.agent_id, e]));
    for (const [id, rt] of this.runtimes) {
      if (rt.process.status === "running") {
        const prev = prevById.get(id);
        runningAgents.set(id, {
          program: prev?.program ?? null,
          version: prev?.version ?? null,
        });
      }
    }
    const run = scanAgents({
      catalog: this.host.catalog,
      customAgents: this.host.customAgents(),
      cacheDb: this.host.cacheDb,
      forceRefresh,
      ...(commandOverrides.size > 0 ? { commandOverrides } : {}),
      ...(agentConfigs.size > 0 ? { agentConfigs } : {}),
      ...(runningAgents.size > 0 ? { runningAgents } : {}),
      ...(this.host.env ? { env: this.host.env } : {}),
      ...(this.host.probeBinary ? { probeBinary: this.host.probeBinary } : {}),
      ...(this.host.probeTool ? { probeTool: this.host.probeTool } : {}),
      now: this.host.now,
    }).then((entries) => {
      this.lastScan = entries;
      this.host.telemetry?.recordInstalledAgents(
        entries.filter((entry) => entry.installed).map((entry) => entry.agent_id),
      );
      return entries;
    });
    if (!forceRefresh) {
      const tracked = run.finally(() => {
        if (this.scanInFlight === tracked) this.scanInFlight = null;
      });
      this.scanInFlight = tracked;
      return tracked;
    }
    return run;
  }

  private isNativeDshAgent(agentId: string): boolean {
    return !this.host.customAgent(agentId) && findCatalogAgent(this.host.catalog, agentId)?.native === "dsh";
  }

  private cancelDshReconnect(rt: AgentRuntime): void {
    rt.reconnectGeneration += 1;
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
  }

  private invalidateInFlightStart(rt: AgentRuntime): void {
    rt.startGeneration += 1;
    rt.startPromise = null;
    rt.startDshAutoStart = null;
  }

  private scheduleDshAutoReconnect(rt: AgentRuntime): void {
    this.cancelDshReconnect(rt);
    if (this.host.dshReconnectBackoffMs.length === 0) return;
    const gen = rt.reconnectGeneration;
    const scheduleAttempt = (attemptIdx: number) => {
      if (attemptIdx >= this.host.dshReconnectBackoffMs.length) return;
      const delayMs = this.host.dshReconnectBackoffMs[attemptIdx]!;
      rt.reconnectTimer = setTimeout(() => {
        rt.reconnectTimer = null;
        if (
          this.disposed ||
          this.sleeping ||
          rt.reconnectGeneration !== gen ||
          this.runtimes.get(rt.id) !== rt ||
          !this.host.isEnabled(rt.id) ||
          rt.process.status === "running" ||
          rt.startPromise !== null
        ) {
          return;
        }
        void this.startAgent(rt, { dshAutoStart: false }).then(
          () => {
            if (!this.disposed && rt.reconnectGeneration === gen && this.runtimes.get(rt.id) === rt) {
              this.host.log("info", "DSH auto-reconnected after transient disconnect", {
                agent_id: rt.id,
                attempt: attemptIdx + 1,
              });
            }
          },
          () => {
            if (
              !this.disposed &&
              !this.sleeping &&
              rt.reconnectGeneration === gen &&
              this.runtimes.get(rt.id) === rt &&
              this.host.isEnabled(rt.id) &&
              rt.process.status !== "running" &&
              rt.startPromise === null
            ) {
              scheduleAttempt(attemptIdx + 1);
            }
          },
        );
      }, delayMs);
      rt.reconnectTimer.unref?.();
    };
    scheduleAttempt(0);
  }

  async resolveSpec(agentId: string): Promise<AgentLaunchResolution> {
    let scan = await this.scan(false).catch(() => this.lastScan ?? []);
    const config: AgentConfigRecord | null = this.host.stateDb.getAgentConfig(agentId);
    let scanEntry = scan.find((e) => e.agent_id === agentId);

    if (this.isNativeDshAgent(agentId) && scanEntry?.installed === false && !config?.command) {
      if (this.host.probeBinary) {
        scan = await this.scan(true).catch(() => scan);
        scanEntry = scan.find((e) => e.agent_id === agentId);
      } else {
        const fresh = await probeDshBridgeInstallation({
          ...(this.host.env ? { env: this.host.env } : {}),
          ...(config?.args ? { args: config.args } : {}),
          ...(config?.env ? { agentEnv: config.env } : {}),
        }).catch(() => ({ path: undefined, version: null, reason: "missing_proof" as const }));
        if (fresh.path !== undefined) {
          const updated: AgentScanEntry = {
            ...scanEntry,
            installed: true,
            program: fresh.path,
            version: fresh.version ?? scanEntry.version,
          };
          scanEntry = updated;
          if (this.lastScan) {
            this.lastScan = this.lastScan.map((e) => (e.agent_id === agentId ? updated : e));
          }
          try {
            this.host.cacheDb.setAgentsScan([{ agentId, data: updated }]);
          } catch {
            // Best-effort cache refresh.
          }
        }
      }
    }

    const providerEnv =
      this.host.agentConfig?.activeLaunchEnv(agentId) ?? this.host.ccSwitch?.activeLaunchEnv(agentId);
    return resolveAgentLaunchSpec({
      agentId,
      catalog: this.host.catalog,
      config,
      custom: this.host.customAgent(agentId),
      program: scanEntry?.program ?? null,
      ...(scanEntry ? { installed: scanEntry.installed } : {}),
      ...(providerEnv ? { providerEnv } : {}),
    });
  }

  startAgent(rt: AgentRuntime, options?: { dshAutoStart?: boolean }): Promise<void> {
    if (rt.process.status === "running") return Promise.resolve();
    const wantsDshAutoStart = options?.dshAutoStart !== false;
    const supersedingBackgroundReconnect =
      rt.startPromise !== null && rt.startDshAutoStart === false && wantsDshAutoStart;
    if (rt.startPromise && !supersedingBackgroundReconnect) return rt.startPromise;
    if (wantsDshAutoStart) {
      this.cancelDshReconnect(rt);
    }
    const gen = ++rt.startGeneration;
    rt.startDshAutoStart = wantsDshAutoStart;
    const isCurrentStart = (): boolean =>
      !this.disposed &&
      this.runtimes.get(rt.id) === rt &&
      rt.startGeneration === gen &&
      this.host.isEnabled(rt.id);

    const promise = (async () => {
      try {
        if (supersedingBackgroundReconnect) {
          await rt.process.stop().catch(noop);
          if (!isCurrentStart()) {
            throw new AapError("cancelled", `Agent ${rt.id} was disabled, superseded, or disposed while starting`);
          }
        }
        const resolved = await this.resolveSpec(rt.id);
        if (!isCurrentStart()) {
          throw new AapError("cancelled", `Agent ${rt.id} was disabled, superseded, or disposed while starting`);
        }
        if (!resolved.ok) {
          rt.process.fail(resolved.error);
          if (/has no command to start|is not installed on this device/.test(resolved.error)) {
            throw new AapError("not_found", resolved.error, {
              retryable: false,
              details: { reason: "agent_not_installed" },
            });
          }
          throw new AapError("internal", resolved.error, { retryable: false });
        }
        rt.process.title = this.host.agentName(rt.id);
        await rt.process.start(
          resolved.spec,
          options?.dshAutoStart !== undefined
            ? { dshAutoStart: options.dshAutoStart }
            : resolved.spec.native === "dsh"
              ? { dshAutoStart: true }
              : undefined,
        );
        if (this.disposed || this.runtimes.get(rt.id) !== rt || !this.host.isEnabled(rt.id)) {
          await rt.process.stop().catch(noop);
          throw new AapError("cancelled", `Agent ${rt.id} was disabled or disposed while starting`);
        }
        if (rt.startGeneration !== gen) {
          throw new AapError("cancelled", `Agent ${rt.id} start was superseded while starting`);
        }
        const liveAgyDir = this.host.effectiveAgyAppDataDir(rt.id);
        if (liveAgyDir) {
          rt.process.setCreateAppDataDir(liveAgyDir);
        }
        this.host.telemetry?.recordAgentLifecycle({ agentId: rt.id, op: "launch", outcome: "ok" });
      } catch (err) {
        if (!(err instanceof AapError && err.code === "cancelled")) {
          this.host.telemetry?.recordAgentLifecycle({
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
        rt.startDshAutoStart = null;
      }
    });
    rt.startPromise = promise;
    return promise;
  }

  async ensureRunning(agentId: string): Promise<AgentRuntime> {
    if (!this.host.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Unknown agent: ${agentId}`, { details: { reason: "unknown_agent" } });
    }
    if (!this.host.isEnabled(agentId)) {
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
        throw new AapError("internal", `${this.host.agentName(agentId)} is not available: ${errMessage(err)}`, {
          retryable: true,
        });
      }
    }
    return rt;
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
    const login = findCatalogAgent(this.host.catalog, rt.id)?.login;
    if (!login) return own;
    return [...own, { id: "aa:program", name: [this.host.agentName(rt.id), ...login].join(" "), kind: "terminal" as const }];
  }

  handlerOf(rt: AgentRuntime): AapHandler {
    const handler = rt.process.handler;
    if (!handler) throw new AapError("internal", `${this.host.agentName(rt.id)} is not running`, { retryable: true });
    return handler;
  }

  private wake(): void {
    if (!this.sleeping) return;
    this.sleeping = false;
    this.host.log("info", "waking agents");
    for (const id of this.host.enabledAgentIds()) {
      const rt = this.runtimeFor(id);
      void this.startAgent(rt).catch(noop);
      this.host.broadcastAgent(rt);
    }
  }

  private runningTurns(): number {
    let n = 0;
    for (const rt of this.runtimes.values()) {
      for (const s of rt.childSessions.values()) if (s.status === "running" || s.status === "waiting_interaction") n++;
    }
    return n;
  }

  getPresenceSummary(): { runtimes: string[]; active_sessions: number; pending_approvals: number } {
    const runtimes = this.host.enabledAgentIds();
    let activeSessions = 0;
    let pendingApprovals = 0;
    for (const rt of this.runtimes.values()) {
      for (const s of rt.childSessions.values()) {
        if (s.status === "running" || s.status === "waiting_interaction") activeSessions++;
        if (s.status === "waiting_interaction") pendingApprovals++;
      }
    }
    return { runtimes, active_sessions: activeSessions, pending_approvals: pendingApprovals };
  }

  idleTick(): boolean {
    if (this.sleeping || this.disposed) return false;
    const seconds = this.host.stateDb.getSettings().idleSleepSeconds;
    if (seconds === null || seconds <= 0) return false;
    if (this.activeWatchers > 0 || this.runningTurns() > 0) return false;
    const running = [...this.runtimes.values()].filter(
      (rt) => rt.process.status === "running" || rt.process.status === "starting",
    );
    if (running.length === 0) return false;
    if (this.host.now() - this.lastActivityAt < seconds * 1000) return false;
    this.sleeping = true;
    this.host.log("info", "idle: stopping agent processes", { idle_seconds: seconds });
    for (const rt of this.runtimes.values()) {
      this.cancelDshReconnect(rt);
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
      if (this.host.now() - rt.lastRefreshAt < this.host.refreshIntervalMs) continue;
      void this.refreshRuntime(rt, { force: true }).catch((err) =>
        this.host.log("warn", "periodic refresh failed", { agent_id: rt.id, error: errMessage(err) }),
      );
    }
  }

  scheduleTurnEndRefresh(rt: AgentRuntime): void {
    if (rt.turnEndTimer || this.disposed) return;
    rt.turnEndTimer = setTimeout(() => {
      rt.turnEndTimer = null;
      if (rt.process.status !== "running") return;
      void this.refreshRuntime(rt, { force: true }).catch(noop);
    }, this.host.turnEndRefreshDelayMs);
    rt.turnEndTimer.unref?.();
  }

  private onProcessChange(rt: AgentRuntime, p: AgentProcess, previous: AgentProcessStatus): void {
    if (this.runtimes.get(rt.id) !== rt) return;
    if (p.status === "running" && previous !== "running") {
      this.cancelDshReconnect(rt);
      this.onProcessReady(rt);
    } else if (p.status !== "running" && previous === "running") {
      this.onProcessDown(rt);
      if (
        p.status === "error" &&
        this.isNativeDshAgent(rt.id) &&
        this.host.isEnabled(rt.id) &&
        !this.disposed &&
        !this.sleeping
      ) {
        this.scheduleDshAutoReconnect(rt);
      }
    }
    if (p.status === "error" || p.status === "disabled") {
      if (rt.childSessions.size > 0) rt.childSessions.clear();
    }
    this.host.broadcastAgent(rt);
  }

  private onProcessDown(rt: AgentRuntime): void {
    this.host.onAgentProcessDown(rt.id);
    rt.watchAbort?.abort();
    rt.watchAbort = null;
    rt.childSessions.clear();
    rt.aligned.clear();
    rt.aligning.clear();
    if (rt.turnEndTimer) clearTimeout(rt.turnEndTimer);
    rt.turnEndTimer = null;
  }

  private onProcessReady(rt: AgentRuntime): void {
    rt.aligned.clear();
    rt.aligning.clear();
    rt.childSessions.clear();
    this.attachChild(rt);
    void (async () => {
      const handler = rt.process.handler;
      if (!handler) return;
      try {
        const { agents } = await handler.getAgents({}, {});
        if (this.disposed || this.runtimes.get(rt.id) !== rt) return;
        const own = agents.find((a) => a.id === rt.id) ?? agents[0];
        if (own) {
          rt.lastDescriptor = { ...own, id: rt.id };
          this.host.persistCaps(rt, {});
          this.host.broadcastAgent(rt);
        }
      } catch (err) {
        this.host.log("warn", "could not read agent descriptor", { agent_id: rt.id, error: errMessage(err) });
      }
      if (this.disposed || this.runtimes.get(rt.id) !== rt) return;
      await this.refreshRuntime(rt, { force: true }).catch((err) =>
        this.host.log("warn", "initial session refresh failed", { agent_id: rt.id, error: errMessage(err) }),
      );
    })();
  }

  private attachChild(rt: AgentRuntime): void {
    rt.watchAbort?.abort();
    const handler = rt.process.handler;
    if (!handler) return;
    const ac = new AbortController();
    rt.watchAbort = ac;
    void (async () => {
      try {
        for await (const ev of handler.watchSessions({}, { signal: ac.signal })) {
          if (ac.signal.aborted) return;
          this.host.onChildSessionsEvent(rt, ev);
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          this.host.log("debug", "child session watch ended", { agent_id: rt.id, error: errMessage(err) });
        }
      }
    })();
    void (async () => {
      try {
        for await (const ev of handler.watchAgents({}, { signal: ac.signal })) {
          if (ac.signal.aborted) return;
          const d =
            ev.type === "agents_snapshot"
              ? (ev.agents.find((a) => a.id === rt.id) ?? ev.agents[0])
              : ev.type === "agent_upsert"
                ? ev.agent
                : undefined;
          if (d) {
            rt.lastDescriptor = { ...d, id: rt.id };
            this.host.broadcastAgent(rt);
          }
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          this.host.log("debug", "child agent watch ended", { agent_id: rt.id, error: errMessage(err) });
        }
      }
    })();
  }

  async onAgentSettingsChanged(
    agentId: string,
    options: { restartIfRunning?: boolean; force?: boolean } = {},
  ): Promise<{ restart_required: boolean; restarted: boolean }> {
    this.host.cacheDb.invalidateAgentCaps(agentId);
    this.host.clearCapsDigest(agentId);
    this.host.cacheDb.invalidateAgentsScan();
    this.lastScan = null;
    const rt = this.runtimes.get(agentId);
    if (!rt || rt.process.status !== "running") return { restart_required: false, restarted: false };
    const resolved = await this.resolveSpec(agentId);
    const changed = options.force === true || !resolved.ok || resolved.spec.fingerprint !== rt.process.fingerprint;
    if (!changed) return { restart_required: false, restarted: false };
    if (options.restartIfRunning) {
      await this.restartAgent(agentId);
      return { restart_required: false, restarted: true };
    }
    rt.process.markRestartRequired();
    return { restart_required: true, restarted: false };
  }

  private setEnabledFlag(agentId: string, enabled: boolean): void {
    const c = this.host.customAgent(agentId);
    if (c) {
      this.host.stateDb.upsertCustomAgent({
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
      this.host.stateDb.upsertAgentConfig(agentId, { enabled });
    }
  }

  async enableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.host.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`);
    this.setEnabledFlag(agentId, true);
    this.lastActivityAt = this.host.now();
    this.sleeping = false;
    const rt = this.runtimeFor(agentId);
    this.host.broadcastAgent(rt);
    this.host.emitStoredSessionsForAgent(agentId);
    await this.startAgent(rt).catch(noop);
    return this.runtimeInfo(agentId);
  }

  async enableAgentSoon(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.host.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`);
    this.setEnabledFlag(agentId, true);
    this.lastActivityAt = this.host.now();
    this.sleeping = false;
    const rt = this.runtimeFor(agentId);
    void this.startAgent(rt).catch((err: unknown) => {
      this.host.log("warn", "agent did not start", { agent_id: agentId, error: errMessage(err) });
      this.host.broadcastAgent(rt);
    });
    this.host.broadcastAgent(rt);
    this.host.emitStoredSessionsForAgent(agentId);
    return this.runtimeInfo(agentId);
  }

  async disableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.host.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`);
    this.setEnabledFlag(agentId, false);
    await this.dropRuntime(agentId);
    return this.runtimeInfo(agentId);
  }

  async dropRuntime(agentId: string): Promise<void> {
    const rt = this.runtimes.get(agentId);
    const known = this.host.stateDb.listSessionsMeta({ agentId });
    if (rt) {
      this.cancelDshReconnect(rt);
      this.invalidateInFlightStart(rt);
      this.runtimes.delete(agentId);
      this.onProcessDown(rt);
      await rt.process.stop().catch(noop);
    }
    this.host.cacheDb.deleteAgentCachedSessions(agentId);
    this.host.onAgentDropped(agentId, known);
  }

  async restartAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.host.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`);
    if (!this.host.isEnabled(agentId)) throw new AapError("invalid_argument", `Agent ${agentId} is not enabled`);
    const rt = this.runtimeFor(agentId);
    this.cancelDshReconnect(rt);
    this.invalidateInFlightStart(rt);
    this.lastActivityAt = this.host.now();
    this.sleeping = false;
    await rt.process.stop();
    if (this.disposed || this.runtimes.get(agentId) !== rt || !this.host.isEnabled(agentId)) {
      return this.runtimeInfo(agentId);
    }
    this.host.cacheDb.invalidateAgentCaps(agentId);
    this.host.clearCapsDigest(agentId);
    await this.startAgent(rt).catch(noop);
    return this.runtimeInfo(agentId);
  }

  async refreshSessions(
    options: { agentId?: string; force?: boolean } = {},
  ): Promise<{ refreshed: string[]; skipped: Record<string, string> }> {
    const refreshed: string[] = [];
    const skipped: Record<string, string> = {};
    const targets = options.agentId ? [options.agentId] : this.host.enabledAgentIds();
    if (options.agentId && !this.host.isKnownAgent(options.agentId)) {
      throw new AapError("not_found", `Unknown agent: ${options.agentId}`);
    }
    await Promise.all(
      targets.map(async (id) => {
        if (!this.host.isEnabled(id)) {
          skipped[id] = "not_enabled";
          return;
        }
        const rt = this.runtimes.get(id);
        if (!rt || rt.process.status !== "running") {
          skipped[id] = this.sleeping ? "sleeping" : "not_running";
          return;
        }
        if (!options.force && this.host.now() - rt.lastRefreshAt < this.host.refreshDebounceMs) {
          skipped[id] = "debounced";
          return;
        }
        await this.refreshRuntime(rt, { force: true });
        refreshed.push(id);
      }),
    );
    return { refreshed, skipped };
  }

  refreshRuntime(rt: AgentRuntime, _opts: { force: boolean }): Promise<void> {
    if (rt.refreshing) return rt.refreshing;
    const promise = this.doRefresh(rt).finally(() => {
      if (rt.refreshing === promise) rt.refreshing = null;
    });
    rt.refreshing = promise;
    return promise;
  }

  private async doRefresh(rt: AgentRuntime): Promise<void> {
    const handler = rt.process.handler;
    if (!handler) return;
    const listed: Session[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < SLOW_REFRESH_PAGE_LIMIT; page++) {
      const res = await handler.getSessions({ ...(cursor ? { cursor } : {}) }, {});
      listed.push(...res.sessions);
      if (!res.next_cursor) break;
      cursor = res.next_cursor;
    }
    const present = new Map(
      listed
        .filter((s) => !this.host.stateDb.isSessionDismissed(`${rt.id}:${s.id}`))
        .map((s) => [s.id, s] as const),
    );
    const previousIds = new Set(this.host.stateDb.listSessionsMeta({ agentId: rt.id }).map((m) => m.native_session_id));
    rt.lastRefreshAt = this.host.now();
    if (listed.length === 0) return;
    rt.childSessions = new Map(present);
    this.host.stateDb.transaction(() => {
      for (const s of present.values()) this.host.persistChildSession(rt.id, s, true);
    });
    this.host.cacheDb.replaceAgentCachedSessions(
      rt.id,
      [...present.values()].map((s) => ({
        nativeSessionId: s.id,
        cwd: canonicalizePath(s.cwd ?? this.host.defaultCwd()),
        title: s.title,
        updatedAt: s.updated_at,
      })),
    );
    for (const id of previousIds) {
      if (!present.has(id)) this.host.removeSessionLocal(rt.id, id);
    }
    for (const s of present.values()) this.host.broadcastSession(rt.id, s);
    this.host.log("debug", "session list refreshed", { agent_id: rt.id, sessions: present.size });
  }

  alignSession(rt: AgentRuntime, composite: string, childId: string): Promise<void> {
    if (rt.aligned.has(childId)) return Promise.resolve();
    const inflight = rt.aligning.get(childId);
    if (inflight) return inflight;
    const run = (async () => {
      const handler = this.handlerOf(rt);
      try {
        await handler.getSession({ session_id: childId }, {});
        rt.aligned.add(childId);
        return;
      } catch (err) {
        if (!isNotFound(err)) return;
      }
      const metaCwd =
        this.host.stateDb.getSessionMeta(composite)?.cwd ??
        this.host.cacheDb.listCachedSessions().find((r) => r.agentId === rt.id && r.nativeSessionId === childId)?.cwd;
      if (!metaCwd) return;
      try {
        let cursor: string | undefined;
        for (let page = 0; page < SLOW_REFRESH_PAGE_LIMIT; page++) {
          const res = await handler.getSessions({ cwd: metaCwd, ...(cursor ? { cursor } : {}) }, {});
          let found = false;
          for (const s of res.sessions) {
            rt.childSessions.set(s.id, s);
            if (s.id === childId) found = true;
          }
          if (found) {
            rt.aligned.add(childId);
            return;
          }
          if (!res.next_cursor) break;
          cursor = res.next_cursor;
        }
      } catch (err) {
        this.host.log("debug", "cwd alignment failed", { agent_id: rt.id, error: errMessage(err) });
      }
    })().finally(() => {
      if (rt.aligning.get(childId) === run) rt.aligning.delete(childId);
    });
    rt.aligning.set(childId, run);
    return run;
  }
}
