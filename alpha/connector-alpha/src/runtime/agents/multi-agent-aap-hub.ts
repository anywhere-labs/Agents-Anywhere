/**
 * `MultiAgentAapHub`: one first-party AAP handler (`aap.v1.Agents` + `aap.v1.Sessions`) in front
 * of every agent enabled on this device, routing all agent discovery, launch, hot-update, and AAP
 * traffic through `PluginRuntimeBridge` (the isolated Cordis Agent Plugin Host).
 *
 * Delegated sub-modules under `src/runtime/agents/hub/`:
 *  - `HubCatalogRegistry` (`hub-catalog-registry.ts`): dynamic plugin manifests, SWR scan, launch plan
 *  - `HubPluginBridge` (`hub-plugin-bridge.ts`): Plugin Host transport, `runtime_epoch` tombstones, Worker recovery
 *  - `HubRuntimeCoordinator` (`hub-runtime-coordinator.ts`): single-flight lifecycle, idle sleep, auto-reconnect
 *  - `HubSessionIndex` (`hub-session-index.ts`): composite IDs, SWR session merging, scratch/worktree projects
 *  - `HubSessionOverlay` (`hub-session-overlay.ts`): sidecar overlays, remembered selections, diff/tail budgets
 *  - `HubSessionStreams` (`hub-session-streams.ts`): coalesced watch pipelines & backpressure
 *  - `HubSessionMutations` (`hub-session-mutations.ts`): context inspection, dedup create/send, session mutations
 */

import path from "node:path";

import { Context } from "cordis";
import {
  AapError,
  DEFAULT_WATCH_MAX_BUFFERED_BYTES,
  DEFAULT_WATCH_MAX_BUFFERED_FRAMES,
  type AapHandler,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type AuthenticateResult,
  type CallOptions,
  type Command,
  type CommandInvocation,
  type ContentPart,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ID,
  type InspectContextRequest,
  type InspectContextResponse,
  type RunSessionActionResponse,
  type Selection,
  type SelectionValue,
  type SendResult,
  type Session,
  type SessionCapabilities,
  type SessionsWatchEvent,
  type SlotKind,
  type SlotSnapshot,
  type SlotSummary,
  type SlotsWatchEvent,
  type SlotWatchEvent,
  type Snapshot,
  type TimelineSlice,
  type WatchEvent,
} from "@anywhere-labs/aap";

import { getCurrentCaller, type CallerIdentity } from "../../common/caller.js";
import type { ProxyConfig } from "../../common/network-proxy.js";
import { normalizeProjectCwd } from "../../common/paths.js";
import type { SessionSendAcceptedEvent } from "../../host/chat-activity-reporter.js";
import {
  createInProcessPluginBridge,
  type PluginRuntimeBridge,
} from "../../plugin-host/bridge.js";
import type { AgentPluginManifest, McpScopeKind, McpServerConfigEntry } from "../../plugin-sdk/index.js";
import type { CacheDb } from "../../storage/cache-db.js";
import type { LogStore } from "../../storage/log-store.js";
import type { StateDb } from "../../storage/state-db.js";
import type { AgentConfigEngine } from "../agent-config/index.js";
import type { TelemetrySink } from "../telemetry/telemetry-reporter.js";
import type {
  AgentLaunchResolution,
  AgentProtocol,
  AgentScanEntry,
  CatalogAgent,
  ProbeBinary,
  ProbeTool,
} from "./agent-catalog.js";
import type { AgentHandlerFactory } from "./agent-process.js";
import type { CcSwitchStore } from "./cc-switch.js";
import type { AgentDriverRegistryService, AgentSupervisorService } from "./drivers/index.js";
import { HubEventBus } from "./hub-cordis.js";
import { activationOf, type AgentChange } from "./hub/hub-activation.js";
import { HubCatalogRegistry } from "./hub/hub-catalog-registry.js";
import { HubRuntimeCoordinator } from "./hub/hub-runtime-coordinator.js";
import { HubSessionIndex } from "./hub/hub-session-index.js";
import { HubSessionMutations } from "./hub/hub-session-mutations.js";
import { HubSessionOverlay } from "./hub/hub-session-overlay.js";
import { HubSessionStreams } from "./hub/hub-session-streams.js";
import {
  AA_EXT,
  noop,
  type AgentCapsCache,
  type AgentRuntime,
  type AgentRuntimeInfo,
  type SessionNotificationEvent,
  type SessionPushEventType,
} from "./hub/hub-types.js";
import type {
  ExportSessionContextRequest,
  ExportSessionContextResponse,
} from "./session-export.js";
import {
  SessionInteractionWatcher,
  type PendingInteractionSummary,
} from "./session-interaction-watcher.js";
import { SessionProgressWatcher } from "./session-progress-watcher.js";
import { DEFAULT_HUB_STREAM_THROTTLE_MS } from "./stream-coalescer.js";
import {
  HISTORY_PAGE_TAIL_BUDGET,
  INITIAL_SNAPSHOT_DEFAULT_TURNS,
  trimTurnsTailByBudget,
} from "./timeline-budget.js";

export { isPermissionSelection } from "./selection-policy.js";
export {
  AA_EXT,
  type AgentCapsCache,
  type AgentRuntimeInfo,
  type SessionNotificationEvent,
  type SessionPushEventType,
};
export type { PendingInteractionSummary };

export interface MultiAgentAapHubOptions {
  stateDb: StateDb;
  cacheDb: CacheDb;
  dataDir?: string;
  logStore?: LogStore;
  /** Unified Plugin Host bridge (production injects `ctx.pluginHost.bridge`). */
  pluginBridge?: PluginRuntimeBridge;
  /** Optional synthetic catalog for isolated unit tests. */
  catalog?: readonly CatalogAgent[];
  agentConfig?: AgentConfigEngine;
  ccSwitch?: CcSwitchStore;
  /** How agents are started (tests inject an adapter over in-memory streams). */
  handlerFactory?: AgentHandlerFactory;
  probeBinary?: ProbeBinary;
  probeTool?: ProbeTool;
  env?: NodeJS.ProcessEnv;
  /** Who is calling (for sidecar attribution and "does this wake the agents"). Default: the caller ALS. */
  resolveCaller?: () => CallerIdentity | undefined;
  /** Invoked on live session transitions (approval waiting, turn completion, runtime error). */
  onSessionNotification?: (event: SessionNotificationEvent) => void;
  /** Invoked when a session `send` is accepted by an agent runtime (content-free metadata only). */
  onSessionSendAccepted?: (event: SessionSendAcceptedEvent) => void;
  /** Invoked when a session auto-registers a new project in `state.db`. */
  onProjectsChanged?: () => void;
  /** Optional anonymized telemetry sink for installed agents, session/turn counts, and launch outcomes. */
  telemetry?: TelemetrySink;
  now?: () => number;
  /** Default 10 minutes. */
  refreshIntervalMs?: number;
  /** Default 2s. */
  refreshDebounceMs?: number;
  /** After a turn ends, the agent's session list is refreshed after this long (default 2s). */
  turnEndRefreshDelayMs?: number;
  /** How often idle sleep and the periodic refresh are checked (default 10s). `0` leaves ticks to the caller. */
  tickIntervalMs?: number;
  startupTimeoutMs?: number;
  watchMaxBufferedFrames?: number;
  watchMaxBufferedBytes?: number;
  streamThrottleMs?: number;
  idempotencyTtlMs?: number;
  progressPushThrottleMs?: number;
  /** Optional backoff schedule override for tests verifying manifest-driven auto-reconnect. */
  dshReconnectBackoffMs?: readonly number[];
  /** Optional host Cordis `Context` providing `"agentDrivers"` and `"agentSupervisor"` services. */
  cordis?: Context;
}

export class MultiAgentAapHub implements AapHandler {
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly dataDir: string;
  private readonly logStore: LogStore | undefined;
  private readonly hubCtx: Context;
  private readonly detachFromHostCordis: (() => void) | undefined;
  private readonly hubBus: HubEventBus;
  private readonly resolveCaller: () => CallerIdentity | undefined;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv | undefined;

  private readonly externalBridge: PluginRuntimeBridge | undefined;
  private ownInProcessBridge: PluginRuntimeBridge | null = null;

  private readonly sessionWatchers = new Map<string, number>();
  private readonly progressWatcher: SessionProgressWatcher;
  private readonly interactionWatcher: SessionInteractionWatcher;
  private readonly catalogRegistry: HubCatalogRegistry;
  private readonly overlay: HubSessionOverlay;
  private readonly sessionIndex: HubSessionIndex;
  private readonly runtimeCoordinator: HubRuntimeCoordinator;
  private readonly streams: HubSessionStreams;
  private readonly mutations: HubSessionMutations;

  constructor(options: MultiAgentAapHubOptions) {
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.dataDir = options.dataDir
      ? normalizeProjectCwd(options.dataDir)
      : path.dirname(options.stateDb.dbPath);
    this.logStore = options.logStore;
    this.env = options.env;
    this.externalBridge = options.pluginBridge;
    this.resolveCaller = options.resolveCaller ?? getCurrentCaller;
    this.now = options.now ?? Date.now;

    const watchMaxBufferedFrames = Math.max(
      1,
      options.watchMaxBufferedFrames ?? DEFAULT_WATCH_MAX_BUFFERED_FRAMES,
    );
    const watchMaxBufferedBytes = Math.max(
      1,
      options.watchMaxBufferedBytes ?? DEFAULT_WATCH_MAX_BUFFERED_BYTES,
    );
    const streamThrottleMs = Math.max(0, options.streamThrottleMs ?? DEFAULT_HUB_STREAM_THROTTLE_MS);

    this.hubCtx = new Context();
    if (options.cordis && !options.cordis.fiber.isDisposed) {
      this.detachFromHostCordis = options.cordis.fiber.effect(
        () => () => this.hubCtx.fiber.dispose(),
        "multi-agent-aap-hub",
      );
    }
    this.hubBus = new HubEventBus(this.hubCtx);

    const log = (
      level: "debug" | "info" | "warn" | "error",
      message: string,
      fields?: Record<string, unknown>,
    ) => {
      this.logStore?.log(level, "agents", message, fields);
    };

    this.progressWatcher = new SessionProgressWatcher({
      cordis: this.hubCtx,
      ...(options.progressPushThrottleMs !== undefined
        ? { throttleMs: options.progressPushThrottleMs }
        : {}),
      now: this.now,
      onProgress: (composite, progress) =>
        this.sessionIndex.handleChecklistProgress(composite, progress),
      log,
    });
    this.interactionWatcher = new SessionInteractionWatcher({
      cordis: this.hubCtx,
      isResolved: (composite, interactionId) =>
        this.overlay.overlayOf(composite).resolvedInteractions.has(interactionId),
      onInteraction: (composite, notif) =>
        this.sessionIndex.handleLiveInteraction(composite, notif),
      onPendingChanged: (composite) => this.sessionIndex.handlePendingInteractionsChanged(composite),
      onFallbackApproval: (composite) => this.sessionIndex.handleFallbackApproval(composite),
      log,
    });

    const getBridge = () => this.pluginBridge;
    this.catalogRegistry = new HubCatalogRegistry({
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      getBridge,
      hasLiveBridge: Boolean(this.externalBridge),
      ...(options.catalog ? { explicitCatalog: options.catalog } : {}),
      ...(options.agentConfig ? { agentConfig: options.agentConfig } : {}),
      ...(options.ccSwitch ? { ccSwitch: options.ccSwitch } : {}),
      ...(options.probeBinary ? { probeBinary: options.probeBinary } : {}),
      ...(options.probeTool ? { probeTool: options.probeTool } : {}),
      ...(options.env ? { env: options.env } : {}),
      now: this.now,
      ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    });

    this.overlay = new HubSessionOverlay({
      stateDb: this.stateDb,
      ...(options.agentConfig ? { agentConfig: options.agentConfig } : {}),
      ...(options.ccSwitch ? { ccSwitch: options.ccSwitch } : {}),
      resolveCaller: this.resolveCaller,
      interactionWatcher: this.interactionWatcher,
      mapSession: (agentId, raw) => this.sessionIndex.mapSession(agentId, raw),
    });

    this.sessionIndex = new HubSessionIndex({
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      dataDir: this.dataDir,
      catalogRegistry: this.catalogRegistry,
      overlay: this.overlay,
      hubBus: this.hubBus,
      progressWatcher: this.progressWatcher,
      interactionWatcher: this.interactionWatcher,
      sessionWatchers: this.sessionWatchers,
      getRuntime: (agentId) => this.runtimeCoordinator.runtimes.get(agentId),
      isSleeping: () => this.runtimeCoordinator.isSleeping(),
      isDisposed: () => this.runtimeCoordinator.isDisposed(),
      now: this.now,
      refreshDebounceMs: options.refreshDebounceMs ?? 2000,
      ...(options.onSessionNotification ? { onSessionNotification: options.onSessionNotification } : {}),
      ...(options.onProjectsChanged ? { onProjectsChanged: options.onProjectsChanged } : {}),
      onHintsPatch: (agentId, patch) => this.runtimeCoordinator.pushSessionHintsPatch(agentId, patch),
      log,
    });

    this.runtimeCoordinator = new HubRuntimeCoordinator({
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      ...(this.logStore ? { logStore: this.logStore } : {}),
      ...(options.cordis ? { hostCordis: options.cordis } : {}),
      hubCtx: this.hubCtx,
      hubBus: this.hubBus,
      catalogRegistry: this.catalogRegistry,
      overlay: this.overlay,
      progressWatcher: this.progressWatcher,
      interactionWatcher: this.interactionWatcher,
      getBridge,
      hasLiveBridge: Boolean(this.externalBridge),
      ...(options.env ? { env: options.env } : {}),
      ...(options.handlerFactory ? { injectedHandlerFactory: options.handlerFactory } : {}),
      resolveCaller: this.resolveCaller,
      defaultCwd: () => this.sessionIndex.defaultCwd(),
      onChildSessionsEvent: (rt, ev) => this.sessionIndex.onChildSessionsEvent(rt, ev),
      onRefreshRuntime: (rt, opts) => this.sessionIndex.refreshRuntime(rt, opts),
      onNotifySessionMetaChanged: (sid) => this.sessionIndex.notifySessionMetaChanged(sid),
      onDeleteSessionViewCaches: (sid) => {
        this.sessionIndex.lastViewJson.delete(sid);
        this.sessionIndex.lastSummaryViewJson.delete(sid);
      },
      onPruneAutoScratchProjects: () => {
        this.sessionIndex.pruneAutoScratchProjects();
      },
      ...(options.telemetry ? { telemetry: options.telemetry } : {}),
      now: this.now,
      refreshIntervalMs: options.refreshIntervalMs ?? 10 * 60_000,
      turnEndRefreshDelayMs: options.turnEndRefreshDelayMs ?? 2000,
      tickIntervalMs: options.tickIntervalMs ?? 10_000,
      ...(options.startupTimeoutMs !== undefined ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
      ...(options.dshReconnectBackoffMs ? { reconnectBackoffOverrideMs: options.dshReconnectBackoffMs } : {}),
      log,
    });

    this.streams = new HubSessionStreams({
      stateDb: this.stateDb,
      hubBus: this.hubBus,
      runtimeCoordinator: this.runtimeCoordinator,
      sessionIndex: this.sessionIndex,
      overlay: this.overlay,
      interactionWatcher: this.interactionWatcher,
      sessionWatchers: this.sessionWatchers,
      ...(options.onSessionNotification ? { onSessionNotification: options.onSessionNotification } : {}),
      watchMaxBufferedFrames,
      watchMaxBufferedBytes,
      streamThrottleMs,
    });

    this.mutations = new HubSessionMutations({
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      dataDir: this.dataDir,
      catalogRegistry: this.catalogRegistry,
      runtimeCoordinator: this.runtimeCoordinator,
      sessionIndex: this.sessionIndex,
      overlay: this.overlay,
      interactionWatcher: this.interactionWatcher,
      resolveCaller: this.resolveCaller,
      ...(options.onSessionSendAccepted ? { onSessionSendAccepted: options.onSessionSendAccepted } : {}),
      ...(options.telemetry ? { telemetry: options.telemetry } : {}),
      now: this.now,
      ...(options.idempotencyTtlMs !== undefined ? { idempotencyTtlMs: options.idempotencyTtlMs } : {}),
      pickAgent: (agent) => this.pickAgent(agent),
      scoped: (composite, fn) => this.scoped(composite, fn),
    });
  }

  // ── Core accessors & bridge ────────────────────────────────────────────────────────────────────────────────────

  get pluginBridge(): PluginRuntimeBridge {
    if (this.externalBridge) return this.externalBridge;
    if (!this.ownInProcessBridge) {
      this.ownInProcessBridge = createInProcessPluginBridge({
        dataDir: this.dataDir,
        stateDb: this.stateDb,
        ...(this.env ? { env: this.env } : {}),
      });
    }
    return this.ownInProcessBridge;
  }

  /** Non-initializing snapshot of the live Plugin Host (returns `null` if no bridge has been mounted). */
  peekPluginHostSnapshot() {
    return this.externalBridge?.getHostSnapshot() ?? this.ownInProcessBridge?.getHostSnapshot() ?? null;
  }

  get cordisContext(): Context {
    return this.hubCtx;
  }

  get driverRegistry(): AgentDriverRegistryService | undefined {
    return this.runtimeCoordinator.driverRegistry;
  }

  get supervisor(): AgentSupervisorService | undefined {
    return this.runtimeCoordinator.supervisor;
  }

  /** @internal Live agent runtime table exposed for unit test inspection. */
  get runtimes(): Map<string, AgentRuntime> {
    return this.runtimeCoordinator.runtimes;
  }

  /** @internal Observed capability cache helper exposed for unit test verification. */
  rememberObservedCaps(
    rt: AgentRuntime,
    observed: {
      capabilities?: SessionCapabilities;
      selections: readonly Selection[];
      commands: readonly InspectContextResponse["commands"][number][];
    },
  ): void {
    this.runtimeCoordinator.rememberObservedCaps(rt, observed);
  }

  /** Resolves once the initial dynamic catalog has been fetched from the live Plugin Host. */
  get ready(): Promise<void> {
    if (!this.externalBridge) return Promise.resolve();
    return this.catalogRegistry.refreshCatalog();
  }

  /** Alias retained for callers awaiting hub startup readiness. */
  get builtinDriversReady(): Promise<void> {
    return this.ready;
  }

  // ── Lifecycle & Catalog delegation ─────────────────────────────────────────────────────────────────────────────

  start(): void {
    this.runtimeCoordinator.start();
  }

  async dispose(): Promise<void> {
    this.detachFromHostCordis?.();
    await this.runtimeCoordinator.dispose();
    if (this.ownInProcessBridge) {
      await this.ownInProcessBridge.dispose().catch(noop);
      this.ownInProcessBridge = null;
    }
    await this.hubCtx.fiber.dispose();
  }

  manifestOf(agentId: string): AgentPluginManifest | undefined {
    return this.catalogRegistry.manifestOf(agentId);
  }

  listManifests(): AgentPluginManifest[] {
    return this.catalogRegistry.listManifests();
  }

  knownAgentIds(): string[] {
    return this.catalogRegistry.knownAgentIds();
  }

  isKnownAgent(agentId: string): boolean {
    return this.catalogRegistry.isKnownAgent(agentId);
  }

  isEnabled(agentId: string): boolean {
    return this.catalogRegistry.isEnabled(agentId);
  }

  enabledAgentIds(): string[] {
    return this.catalogRegistry.enabledAgentIds();
  }

  agentName(agentId: string): string {
    return this.catalogRegistry.agentName(agentId);
  }

  agentProtocol(agentId: string): AgentProtocol {
    return this.catalogRegistry.agentProtocol(agentId);
  }

  supportsArgs(agentId: string): boolean {
    return this.catalogRegistry.supportsArgs(agentId);
  }

  baseArgs(agentId: string): string[] {
    return this.catalogRegistry.baseArgs(agentId);
  }

  canSignOut(agentId: string): boolean {
    return this.catalogRegistry.canSignOut(agentId);
  }

  supportsUsage(agentId: string): boolean {
    return this.catalogRegistry.supportsUsage(agentId);
  }

  scratchRootDir(): string {
    return this.sessionIndex.scratchRootDir();
  }

  defaultScratchDirs(agentId: string): string[] {
    return this.catalogRegistry.defaultScratchDirs(agentId);
  }

  effectiveScratchDirs(agentId: string): string[] {
    return this.catalogRegistry.effectiveScratchDirs(agentId);
  }

  effectiveAutoTitle(agentId: string): boolean | undefined {
    return this.catalogRegistry.effectiveAutoTitle(agentId);
  }

  effectiveAgentEnv(agentId: string): NodeJS.ProcessEnv {
    return this.catalogRegistry.effectiveAgentEnv(agentId);
  }

  effectivePluginSettings(agentId: string): Record<string, unknown> {
    return this.catalogRegistry.effectivePluginSettings(agentId);
  }

  effectiveProxy(agentId: string): ProxyConfig {
    return this.catalogRegistry.effectiveProxy(agentId);
  }

  resolveProgramForLogin(agentId: string, env?: NodeJS.ProcessEnv): string {
    return this.catalogRegistry.resolveProgramForLogin(agentId, env);
  }

  resolveProjectCwd(agentId: string, cwd: string): string | null {
    return this.sessionIndex.resolveProjectCwd(agentId, cwd);
  }

  isScratchCwd(agentId: string, cwd: string): boolean {
    return this.sessionIndex.isScratchCwd(agentId, cwd);
  }

  pruneAutoScratchProjects(): number {
    return this.sessionIndex.pruneAutoScratchProjects();
  }

  notifyAgentChanged(agentId: string): void {
    this.hubBus.emit("runtime", agentId);
  }

  notifyCatalogChanged(): void {
    this.hubBus.emit("runtime", "__catalog_changed__");
  }

  async refreshPluginCatalog(): Promise<{ added: string[]; removed: string[] }> {
    const prevIds = new Set(this.catalogRegistry.listManifests().map((m) => m.id));
    await this.catalogRegistry.refreshCatalog();
    const nextIds = new Set(this.catalogRegistry.listManifests().map((m) => m.id));
    const added = [...nextIds].filter((id) => !prevIds.has(id));
    const removed = [...prevIds].filter((id) => !nextIds.has(id));
    for (const id of removed) {
      await this.dropRuntime(id).catch(noop);
    }
    this.catalogRegistry.invalidateScanCache();
    this.notifyCatalogChanged();
    return { added, removed };
  }

  lastDescriptor(agentId: string): AgentDescriptor | undefined {
    return this.runtimeCoordinator.lastDescriptor(agentId);
  }

  listRuntimeInfo(): AgentRuntimeInfo[] {
    return this.runtimeCoordinator.listRuntimeInfo();
  }

  runtimeInfo(agentId: string): AgentRuntimeInfo {
    return this.runtimeCoordinator.runtimeInfo(agentId);
  }

  scan(forceRefresh = false): Promise<AgentScanEntry[]> {
    return this.runtimeCoordinator.scan(forceRefresh);
  }

  async resolveSpec(agentId: string): Promise<AgentLaunchResolution> {
    const plan = await this.catalogRegistry.resolveLaunchPlan(agentId);
    if (!plan.ok) return plan;
    return { ok: true, spec: plan.legacySpec };
  }

  isSleeping(): boolean {
    return this.runtimeCoordinator.isSleeping();
  }

  noteActivity(): void {
    this.runtimeCoordinator.noteActivity();
  }

  subscribeRuntime(listener: (agentId: string) => void): () => void {
    return this.hubBus.on("runtime", listener);
  }

  lastScanEntries(): AgentScanEntry[] {
    return this.catalogRegistry.lastScanEntries();
  }

  async ensureStarted(agentId: string): Promise<void> {
    await this.runtimeCoordinator.ensureRunning(agentId);
  }

  getPresenceSummary(): { runtimes: string[]; active_sessions: number; pending_approvals: number } {
    return this.runtimeCoordinator.getPresenceSummary();
  }

  idleTick(): boolean {
    return this.runtimeCoordinator.idleTick();
  }

  refreshTick(): void {
    this.runtimeCoordinator.refreshTick();
  }

  composite(agentId: string, childId: string): string {
    return this.sessionIndex.composite(agentId, childId);
  }

  parseSessionId(composite: string): { agentId: string; childId: string } {
    return this.sessionIndex.parseSessionId(composite);
  }

  withAgentWrite<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return this.runtimeCoordinator.withAgentWrite(agentId, work);
  }

  pauseForUpdate(agentId: string) {
    return this.runtimeCoordinator.pauseForUpdate(agentId);
  }

  async finishAgentOperation(
    agentId: string, operation: "sign-in" | "install" | "update", ok: boolean,
  ): Promise<{ restarted: boolean; restart_required: boolean; restart_error?: string }> {
    const rt = this.runtimes.get(agentId);
    const running = rt?.process.status === "running";
    const result = this.manifestOf(agentId)
      ? await this.pluginBridge.finishAgentOperation(
          agentId, operation, this.catalogRegistry.platform, ok, rt?.activeRuntimeEpoch ?? null,
        )
      : {};
    if (!ok) return { restarted: false, restart_required: this.runtimeInfo(agentId).restart_required };
    const login = operation === "sign-in";
    const outcome = await this.onAgentSettingsChanged(agentId, {
      // Legacy login and install never automatically stopped an active process.
      restartIfRunning: operation === "update",
      change: { keys: [login ? "auth" : "binary"], activation: activationOf(result, login ? "applied" : "restart") },
    });
    if (running && !outcome.restarted && rt?.process.status === "error") {
      return { ...outcome, restart_error: "Failed to restart updated agent" };
    }
    return outcome;
  }

  /** Host-internal MCP sync. A driver owns the file format and reports activation after persistence. */
  async updateAgentMcp(
    agentId: string,
    target: { scope: McpScopeKind; cwd?: string; restartIfRunning?: boolean },
    operation: { servers: readonly McpServerConfigEntry[] } | { remove: string },
  ) {
    return this.withAgentWrite(agentId, async () => {
      if (!this.manifestOf(agentId)?.capabilities?.supportsMcp) {
        throw new AapError("unsupported_capability", "Agent does not support MCP configuration");
      }
      if (target.scope === "project" && !target.cwd) {
        throw new AapError("invalid_argument", "Project MCP configuration needs a working directory");
      }
      const { scope, restartIfRunning } = target;
      const cwd = scope === "project" ? target.cwd : undefined;
      const env = Object.fromEntries(Object.entries(this.effectiveAgentEnv(agentId))
        .filter((pair): pair is [string, string] => pair[1] !== undefined));
      const bridge = this.pluginBridge;
      const expectedEpoch = this.runtimes.get(agentId)?.activeRuntimeEpoch ?? null;
      await bridge.ready;
      const options = { cwd, env, expectedEpoch };
      const ids = "servers" in operation
        ? (await bridge.diffMcp(agentId, operation.servers, scope, options))
            .filter((item) => item.action !== "unchanged").map((item) => item.serverId)
        : [operation.remove];
      const result = "servers" in operation
        ? await bridge.applyMcp(agentId, operation.servers, scope, options)
        : await bridge.removeMcp(agentId, operation.remove, scope, options);
      const activation = activationOf(result, "changed" in result && result.changed === 0 ? "unchanged" : "restart");
      // Diff is advisory. The write may discover drift, even when the preview was empty.
      // With no identifiable servers keep a scope-wide reason until the next restart.
      const affected = ids.length || activation !== "restart" ? ids : [null];
      const keys = affected.map(id => JSON.stringify(["mcp", scope, cwd, id]));
      const outcome = await this.onAgentSettingsChanged(agentId, { restartIfRunning, change: { keys, activation } });
      return { ...result, ...outcome };
    });
  }

  onAgentSettingsChanged(
    agentId: string,
    options?: AgentChange,
  ): Promise<{ restart_required: boolean; restarted: boolean }> {
    return this.runtimeCoordinator.onAgentSettingsChanged(agentId, options);
  }

  invalidateSubscriptionUsage(agentId: string): void {
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }

  enableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    return this.runtimeCoordinator.enableAgent(agentId);
  }

  enableAgentSoon(agentId: string): Promise<AgentRuntimeInfo> {
    return this.runtimeCoordinator.enableAgentSoon(agentId);
  }

  disableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    return this.runtimeCoordinator.disableAgent(agentId);
  }

  dropRuntime(agentId: string): Promise<void> {
    return this.runtimeCoordinator.dropRuntime(agentId);
  }

  purgeAgentSessions(agentId: string): void {
    this.sessionIndex.purgeAgentSessions(agentId);
    this.overlay.exportCache.invalidate();
  }

  restartAgent(agentId: string): Promise<AgentRuntimeInfo> {
    return this.runtimeCoordinator.restartAgent(agentId);
  }

  notifySessionMetaChanged(sessionId: string): void {
    this.sessionIndex.notifySessionMetaChanged(sessionId);
  }

  refreshSessions(
    options: { agentId?: string; force?: boolean } = {},
  ): Promise<{ refreshed: string[]; skipped: Record<string, string> }> {
    return this.sessionIndex.refreshSessions(options);
  }

  // ── Scoped routing helper ──────────────────────────────────────────────────────────────────────────────────────

  private async scoped<T>(
    composite: ID,
    fn: (handler: AapHandler, childId: ID, rt: AgentRuntime) => Promise<T>,
  ): Promise<T> {
    this.runtimeCoordinator.touch();
    const { agentId, childId } = this.sessionIndex.parseSessionId(composite);
    const rt = await this.runtimeCoordinator.ensureRunning(agentId);
    await this.sessionIndex.alignSession(rt, composite, childId, (r) =>
      this.runtimeCoordinator.handlerOf(r),
    );
    return this.runtimeCoordinator.needingAuth(rt, () =>
      fn(this.runtimeCoordinator.handlerOf(rt), childId, rt),
    );
  }

  private pickAgent(agent: string | undefined): string {
    if (agent) return agent;
    const enabled = this.catalogRegistry.enabledAgentIds();
    if (enabled.length === 0) throw new AapError("not_found", "No agents are enabled on this device");
    if (enabled.length === 1) return enabled[0]!;
    throw new AapError("invalid_argument", "agent is required when more than one agent is enabled");
  }

  // ── AapHandler: 27 protocol routes ─────────────────────────────────────────────────────────────────────────────

  async getAgents(_params: Record<string, never>, _ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    this.runtimeCoordinator.touch();
    return { agents: this.runtimeCoordinator.allDescriptors() };
  }

  watchAgents(params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.streams.watchAgents(params, ctx);
  }

  async authenticate(
    params: { agent?: string; method_id: string; input?: Record<string, string> },
    ctx: CallOptions,
  ): Promise<AuthenticateResult> {
    this.runtimeCoordinator.touch();
    const agentId = this.pickAgent(params.agent);
    const rt = await this.runtimeCoordinator.ensureRunning(agentId);
    const owner = rt.activation;
    const result = await this.runtimeCoordinator.duringSubmission(agentId, () =>
      this.runtimeCoordinator.handlerOf(rt).authenticate({ ...params, agent: agentId }, ctx));
    if (result.status === "authenticated" && params.method_id !== "logout") {
      await this.withAgentWrite(agentId, async () => {
        if (this.runtimes.get(agentId)?.activation !== owner) {
          throw new AapError("cancelled", "Agent changed during sign-in", { retryable: true });
        }
        await this.finishAgentOperation(agentId, "sign-in", true);
      });
    }
    this.cacheDb.invalidateSubscriptionUsage(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    this.runtimeCoordinator.lastCapsJson.delete(agentId);
    try {
      const { agents } = await this.runtimeCoordinator.handlerOf(rt).getAgents({}, {});
      const own = agents.find((a) => a.id === rt.id) ?? agents[0];
      if (own) rt.lastDescriptor = { ...own, id: rt.id };
    } catch {
      // the child's own watch delivers it
    }
    this.runtimeCoordinator.broadcastAgent(rt);
    return result;
  }

  inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    return this.mutations.inspectContext(params, ctx);
  }

  async getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    _ctx: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    this.runtimeCoordinator.touch();
    const all = this.sessionIndex.listViews({ agent: params.agent, cwd: params.cwd });
    const offset = params.cursor ? Math.max(0, Number.parseInt(params.cursor, 10) || 0) : 0;
    const limit = params.limit && params.limit > 0 ? params.limit : undefined;
    const page = limit !== undefined ? all.slice(offset, offset + limit) : all.slice(offset);
    const next = limit !== undefined && offset + limit < all.length ? String(offset + limit) : undefined;
    return { sessions: page, ...(next ? { next_cursor: next } : {}) };
  }

  watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    return this.streams.watchSessions(params, ctx);
  }

  async getSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ session: Session }> {
    this.runtimeCoordinator.touch();
    const { agentId, childId } = this.sessionIndex.parseSessionId(params.session_id);
    const rt = this.runtimeCoordinator.runtimes.get(agentId);
    if (rt?.process.status === "running" && this.catalogRegistry.isEnabled(agentId)) {
      await this.sessionIndex.alignSession(rt, params.session_id, childId, (r) =>
        this.runtimeCoordinator.handlerOf(r),
      );
      const { session } = await this.runtimeCoordinator.handlerOf(rt).getSession({ session_id: childId }, {});
      return { session: this.sessionIndex.mapSession(agentId, session) };
    }
    const meta = this.stateDb.getSessionMeta(params.session_id);
    if (!meta || !this.catalogRegistry.isEnabled(agentId)) {
      throw new AapError("not_found", `Session not found: ${params.session_id}`);
    }
    if (
      this.catalogRegistry.isEnabled(agentId) &&
      this.runtimeCoordinator.runtimes.get(agentId)?.process.status !== "starting"
    ) {
      void this.runtimeCoordinator.ensureRunning(agentId).catch(noop);
    }
    return { session: this.sessionIndex.sessionFromMeta(meta) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const { response } = await this.mutations.createSessionWithDedup(params, ctx);
    return response;
  }

  createSessionWithDedup(
    params: CreateSessionRequest,
    ctx: CallOptions,
  ): Promise<{ response: CreateSessionResponse; deduplicated: boolean }> {
    return this.mutations.createSessionWithDedup(params, ctx);
  }

  renameSession(
    params: { session_id: ID; title: string; also_agent?: boolean },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    return this.mutations.renameSession(params, ctx);
  }

  async deleteSession(_params: { session_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    throw new AapError("unsupported_capability", "Deleting a conversation is not supported; hide it instead.");
  }

  archiveSession(params: {
    session_id: ID;
    archived: boolean;
    also_agent?: boolean;
  }): Promise<{ session: Session }> {
    return this.mutations.archiveSession(params);
  }

  forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    return this.mutations.forkSession(params, ctx);
  }

  rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    return this.mutations.rewindSession(params, ctx);
  }

  runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    return this.mutations.runSessionAction(params, ctx);
  }

  async getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): Promise<Snapshot> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const snap = await handler.getSnapshot(
        {
          ...params,
          session_id: childId,
          max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS,
        },
        ctx,
      );
      this.runtimeCoordinator.rememberObservedCaps(rt, snap.session);
      return this.overlay.mapSnapshot(rt.id, params.session_id, snap, {
        ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
        ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
      });
    });
  }

  exportSessionContext(
    request: ExportSessionContextRequest,
    deviceName: string | undefined,
    ctx: CallOptions,
  ): Promise<ExportSessionContextResponse> {
    return this.mutations.exportSessionContext(request, deviceName, ctx);
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    ctx: CallOptions,
  ): Promise<TimelineSlice> {
    return this.scoped(params.session_id, async (handler, childId) => {
      const slice = await handler.getTimeline({ ...params, session_id: childId }, ctx);
      const mappedTurns = slice.turns.map((t) => this.overlay.mapTurn(params.session_id, t));
      const trimmed = trimTurnsTailByBudget(mappedTurns, slice.has_more, HISTORY_PAGE_TAIL_BUDGET);
      return { ...slice, turns: trimmed.turns, has_more: trimmed.has_more };
    });
  }

  watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    return this.streams.watchSession(params, ctx);
  }

  async send(
    params: {
      session_id: ID;
      slot_id?: ID;
      client_msg_id: string;
      parts: ContentPart[];
      command?: CommandInvocation;
      delivery?: "auto" | "steer" | "queue";
    },
    ctx: CallOptions,
  ): Promise<SendResult> {
    const { result } = await this.mutations.sendWithDedup(params, ctx);
    return result;
  }

  sendWithDedup(
    params: {
      session_id: ID;
      slot_id?: ID;
      client_msg_id: string;
      parts: ContentPart[];
      command?: CommandInvocation;
      delivery?: "auto" | "steer" | "queue";
    },
    ctx: CallOptions,
  ): Promise<{ result: SendResult; deduplicated: boolean }> {
    return this.mutations.sendWithDedup(params, ctx);
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    return this.scoped(params.session_id, (h, cid) => h.cancelQueued({ ...params, session_id: cid }, ctx));
  }

  async promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    ctx: CallOptions,
  ): Promise<SendResult> {
    return this.scoped(params.session_id, (h, cid) => h.promoteQueued({ ...params, session_id: cid }, ctx));
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    if (!params.slot_id) {
      this.progressWatcher.untrack(params.session_id);
      this.overlay.markInterrupted(params.session_id, this.now());
    }
    return this.scoped(params.session_id, (h, cid) => h.interrupt({ ...params, session_id: cid }, ctx));
  }

  setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    return this.mutations.setSelections(params, ctx);
  }

  async runCommand(params: { session_id: ID; command_id: string; args?: string }, ctx: CallOptions): Promise<{ notice?: string }> {
    return this.scoped(params.session_id, (h, cid) => h.runCommand({ ...params, session_id: cid }, ctx));
  }

  interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    return this.mutations.interact(params, ctx);
  }

  async getCommands(params: { session_id: ID }, ctx: CallOptions): Promise<{ commands: Command[] }> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const res = await handler.getCommands({ session_id: childId }, ctx);
      if (res.commands.length > 0) {
        this.runtimeCoordinator.rememberObservedCaps(rt, { selections: [], commands: res.commands });
      }
      return res;
    });
  }

  async getSlots(params: { session_id: ID; kinds?: SlotKind[] }, ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    return this.scoped(params.session_id, (h, cid) => h.getSlots({ ...params, session_id: cid }, ctx));
  }

  watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    return this.streams.watchSlots(params, ctx);
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): Promise<SlotSnapshot> {
    return this.scoped(params.session_id, async (handler, childId) => {
      const snap = await handler.getSlot(
        { ...params, session_id: childId, max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS },
        ctx,
      );
      return this.overlay.mapSlotSnapshot(params.session_id, snap);
    });
  }

  watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    return this.streams.watchSlot(params, ctx);
  }
}
