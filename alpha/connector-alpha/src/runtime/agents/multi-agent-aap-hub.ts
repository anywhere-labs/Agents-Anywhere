/**
 * `MultiAgentAapHub`: one first-party AAP handler (`aap.v1.Agents` + `aap.v1.Sessions`) in front of every agent the
 * user enabled on this device.
 *
 * Domain modules under `src/runtime/agents/hub/`:
 * - `types.ts`: shared constants (`AA_EXT`), `Bus<T>`, public & internal runtime types
 * - `runtime-supervisor.ts`: process lifecycle, scanning, DSH auto-reconnect, idle sleep/wake, refresh, cwd alignment
 * - `sidecar-projector.ts`: sidecar attribution overlays, interaction index, and AAP session/snapshot/event projection
 * - `notification-router.ts`: live push notification routing, checklist progress, interaction watcher, interrupt guard
 * - `session-mutations.ts`: idempotent create/send, rename/archive/fork/rewind/actions, freshness floors, export cache
 * - `watch-streams.ts`: coalesced backpressure-safe async generators for `watchSession`, `watchSlots`, `watchSlot`
 */

import os from "node:os";
import path from "node:path";

import {
  AapError,
  CoalescingWatchQueue,
  DEFAULT_WATCH_MAX_BUFFERED_BYTES,
  DEFAULT_WATCH_MAX_BUFFERED_FRAMES,
  projectSessionSummary,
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
import {
  canonicalizePath,
  ensureSecureDirSync,
  isPathWithinDir,
  isTempCwd,
  isWorktreeCwd,
  normalizeProjectCwd,
  resolveCanonicalProjectCwd,
  resolveScratchWorkspacesDir,
} from "../../common/paths.js";
import type { SortMode } from "../../contracts/timeline-types.js";
import type { CacheDb, CachedSessionSummary } from "../../storage/cache-db.js";
import type { LogStore } from "../../storage/log-store.js";
import type { AgyAppDataDir, CustomAgentRecord, StateDb } from "../../storage/state-db.js";
import type { AgentConfigEngine } from "../agent-config/index.js";
import {
  AGENT_CATALOG,
  agentAutoTitle,
  defaultScratchDirsForAgent,
  findCatalogAgent,
  type AgentLaunchResolution,
  type AgentProtocol,
  type AgentScanEntry,
  type CatalogAgent,
} from "./agent-catalog.js";
import { createDefaultAgentHandlerFactory, resolveAgyTransport } from "./agent-process.js";
import type { CcSwitchStore } from "./cc-switch.js";
import { CodexBridgeManager } from "./codex-bridge-manager.js";
import { DSH_RECONNECT_BACKOFF_MS } from "./dsh-bridge.js";
import { HubNotificationRouter } from "./hub/notification-router.js";
import { HubRuntimeSupervisor } from "./hub/runtime-supervisor.js";
import { HubSessionMutations } from "./hub/session-mutations.js";
import { HubSidecarProjector } from "./hub/sidecar-projector.js";
import {
  AA_EXT,
  Bus,
  noop,
  type AgentCapsCache,
  type AgentRuntime,
  type AgentRuntimeInfo,
  type LegacySlotBusEvent,
  type MetaBusEvent,
  type MultiAgentAapHubOptions,
  type PendingInteractionSummary,
  type SessionNotificationEvent,
  type SessionPushEventType,
  type SessionsBusEvent,
} from "./hub/types.js";
import { streamWatchedSession, streamWatchedSlot, streamWatchedSlots } from "./hub/watch-streams.js";
import {
  filterCompatibleRememberedDraft,
  filterRememberedSelections,
  isDependentEffortSelection,
  isPermissionSelection,
  isRememberedSelectionCompatible as isRememberedSelectionCompatibleWithPrefixes,
  prioritizeManagedModelSelections as prioritizeManagedModelSelectionsWithPrefixes,
  selectionValues,
  valueFitsSelection,
  withSelectionValue,
} from "./selection-policy.js";
import type { ExportSessionContextRequest, ExportSessionContextResponse } from "./session-export.js";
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
  type MultiAgentAapHubOptions,
  type PendingInteractionSummary,
  type SessionNotificationEvent,
  type SessionPushEventType,
};

export class MultiAgentAapHub implements AapHandler {
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly dataDir: string;
  private readonly logStore: LogStore | undefined;
  private readonly catalog: readonly CatalogAgent[];
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly codexBridgeManager: CodexBridgeManager;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly resolveCaller: () => CallerIdentity | undefined;
  private readonly onProjectsChanged: (() => void) | undefined;
  private readonly now: () => number;
  private readonly watchMaxBufferedFrames: number;
  private readonly watchMaxBufferedBytes: number;
  private readonly streamThrottleMs: number;

  private readonly agentsBus = new Bus<AgentsWatchEvent>();
  private readonly sessionsBus = new Bus<SessionsBusEvent>();
  private readonly metaBus = new Bus<MetaBusEvent>();
  private readonly legacySlotBus = new Bus<LegacySlotBusEvent>();
  private readonly legacyForwardedSlotIds = new Map<string, Set<string>>();
  private readonly runtimeBus = new Bus<string>();
  private readonly lastViewJson = new Map<string, string>();
  private readonly lastSummaryViewJson = new Map<string, string>();
  private readonly lastCapsJson = new Map<string, string>();
  private readonly sessionWatchers = new Map<string, number>();

  private readonly supervisor: HubRuntimeSupervisor;
  private readonly projector: HubSidecarProjector;
  private readonly notifications: HubNotificationRouter;
  private readonly mutations: HubSessionMutations;

  /** Delegating view of active agent runtimes (preserves compatibility with white-box tests). */
  private get runtimes(): Map<string, AgentRuntime> {
    return this.supervisor.runtimes;
  }

  constructor(options: MultiAgentAapHubOptions) {
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.dataDir = options.dataDir ? normalizeProjectCwd(options.dataDir) : path.dirname(options.stateDb.dbPath);
    this.logStore = options.logStore;
    this.catalog = options.catalog ?? AGENT_CATALOG;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.codexBridgeManager =
      options.codexBridgeManager ??
      new CodexBridgeManager({
        stateDb: options.stateDb,
        log: (level, message, fields) => this.log(level, message, fields),
      });
    this.env = options.env;
    this.resolveCaller = options.resolveCaller ?? getCurrentCaller;
    this.onProjectsChanged = options.onProjectsChanged;
    this.now = options.now ?? Date.now;
    this.watchMaxBufferedFrames = Math.max(1, options.watchMaxBufferedFrames ?? DEFAULT_WATCH_MAX_BUFFERED_FRAMES);
    this.watchMaxBufferedBytes = Math.max(1, options.watchMaxBufferedBytes ?? DEFAULT_WATCH_MAX_BUFFERED_BYTES);
    this.streamThrottleMs = Math.max(0, options.streamThrottleMs ?? DEFAULT_HUB_STREAM_THROTTLE_MS);

    this.projector = new HubSidecarProjector({
      stateDb: this.stateDb,
      now: this.now,
      defaultCwd: () => this.defaultCwd(),
      agentName: (id) => this.agentName(id),
      isSleeping: () => this.supervisor.isSleeping(),
      resolveCaller: () => this.resolveCaller(),
      prioritizeManagedModelSelections: (agentId, sels) => this.prioritizeManagedModelSelections(agentId, sels),
      persistChildSession: (agentId, s) => this.persistChildSession(agentId, s),
      getLastInterruptedAt: (composite) => this.notifications.getLastInterruptedAt(composite),
      getPendingInteractions: (composite) => this.notifications.getPendingInteractions(composite),
      observeWatchEvent: (composite, ev) => this.notifications.observeWatchEvent(composite, ev),
    });

    this.notifications = new HubNotificationRouter({
      stateDb: this.stateDb,
      now: this.now,
      ...(options.progressPushThrottleMs !== undefined ? { progressPushThrottleMs: options.progressPushThrottleMs } : {}),
      ...(options.onSessionNotification ? { onSessionNotification: options.onSessionNotification } : {}),
      agentName: (id) => this.agentName(id),
      lookupLiveChildSession: (composite) => this.supervisor.lookupLiveChildSession(composite),
      getSessionWatcherCount: (composite) => this.sessionWatchers.get(composite) ?? 0,
      resolveSessionActor: (composite) => this.projector.resolveSessionActor(composite),
      hasResolvedInteraction: (composite, id) => this.projector.hasResolvedInteraction(composite, id),
      getResolvedInteractions: (composite) => this.projector.getResolvedInteractions(composite),
      getIndexedInteractionIds: (composite) => this.projector.getIndexedInteractionIds(composite),
      broadcastSession: (agentId, s) => this.broadcastSession(agentId, s),
      log: (level, message, fields) => this.log(level, message, fields),
    });

    const factory =
      options.handlerFactory ??
      createDefaultAgentHandlerFactory({
        forkParent: (agentId, childId) => this.stateDb.getNativeForkParent(agentId, childId),
        hasInteractionReceipt: (agentId, childId, id) =>
          this.projector.hasResolvedInteraction(this.composite(agentId, childId), id),
        shouldAutoTitle: (agentId, childId) =>
          this.effectiveAutoTitle(agentId) === true &&
          this.stateDb.canAutoTitleSession(this.composite(agentId, childId)),
        codexBridgeManager: this.codexBridgeManager,
      });

    this.supervisor = new HubRuntimeSupervisor({
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      logStore: this.logStore,
      catalog: this.catalog,
      agentConfig: this.agentConfig,
      ccSwitch: this.ccSwitch,
      codexBridgeManager: this.codexBridgeManager,
      factory,
      probeBinary: options.probeBinary,
      probeTool: options.probeTool,
      env: this.env,
      telemetry: options.telemetry,
      now: this.now,
      refreshIntervalMs: options.refreshIntervalMs ?? 10 * 60_000,
      refreshDebounceMs: options.refreshDebounceMs ?? 2000,
      turnEndRefreshDelayMs: options.turnEndRefreshDelayMs ?? 2000,
      tickIntervalMs: options.tickIntervalMs ?? 10_000,
      startupTimeoutMs: options.startupTimeoutMs,
      dshReconnectBackoffMs: options.dshReconnectBackoffMs ?? DSH_RECONNECT_BACKOFF_MS,
      resolveCaller: this.resolveCaller,
      defaultCwd: () => this.defaultCwd(),
      customAgent: (id) => this.customAgent(id),
      customAgents: () => this.customAgents(),
      knownAgentIds: () => this.knownAgentIds(),
      isKnownAgent: (id) => this.isKnownAgent(id),
      isEnabled: (id) => this.isEnabled(id),
      enabledAgentIds: () => this.enabledAgentIds(),
      agentName: (id) => this.agentName(id),
      agentProtocol: (id) => this.agentProtocol(id),
      effectiveAgyAppDataDir: (id) => this.effectiveAgyAppDataDir(id),
      pruneAutoScratchProjects: () => this.pruneAutoScratchProjects(),
      broadcastAgent: (rt) => this.broadcastAgent(rt),
      broadcastSession: (agentId, s) => this.broadcastSession(agentId, s),
      persistChildSession: (agentId, s, batch) => this.persistChildSession(agentId, s, batch),
      persistCaps: (rt, patch) => this.persistCaps(rt, patch),
      clearCapsDigest: (id) => this.lastCapsJson.delete(id),
      onChildSessionsEvent: (rt, ev) => this.onChildSessionsEvent(rt, ev),
      onAgentProcessDown: (agentId) => this.notifications.untrackAgent(agentId),
      onAgentDropped: (agentId, knownMeta) => {
        for (const meta of knownMeta) {
          this.lastViewJson.delete(meta.id);
          this.lastSummaryViewJson.delete(meta.id);
          this.sessionsBus.emit({ event: { type: "session_deleted", session_id: meta.id }, agentId, cwd: meta.cwd });
        }
        this.agentsBus.emit({ type: "agent_deleted", agent_id: agentId });
        this.runtimeBus.emit(agentId);
      },
      removeSessionLocal: (agentId, childId) => this.removeSessionLocal(agentId, childId),
      emitStoredSessionsForAgent: (agentId) => this.emitStoredSessionsForAgent(agentId),
      onDispose: () => this.notifications.dispose(),
      log: (level, message, fields) => this.log(level, message, fields),
    });

    this.mutations = new HubSessionMutations({
      stateDb: this.stateDb,
      cacheDb: this.cacheDb,
      dataDir: this.dataDir,
      catalog: this.catalog,
      telemetry: options.telemetry,
      now: this.now,
      ...(options.idempotencyTtlMs !== undefined ? { idempotencyTtlMs: options.idempotencyTtlMs } : {}),
      touch: () => this.supervisor.touch(),
      pickAgent: (a) => this.pickAgent(a),
      parseSessionId: (c) => this.parseSessionId(c),
      isEnabled: (id) => this.isEnabled(id),
      customAgent: (id) => this.customAgent(id),
      getRuntime: (id) => this.supervisor.getRuntime(id),
      ensureRunning: (id) => this.supervisor.ensureRunning(id),
      handlerOf: (rt) => this.supervisor.handlerOf(rt),
      needingAuth: (rt, fn) => this.supervisor.needingAuth(rt, fn),
      scoped: (c, fn) => this.scoped(c, fn),
      resolveCaller: () => this.resolveCaller(),
      resolveExplicitCwd: (raw) => this.resolveExplicitCwd(raw),
      defaultCwd: () => this.defaultCwd(),
      resolveProjectCwd: (agentId, cwd) => this.resolveProjectCwd(agentId, cwd),
      managedModelPrefixes: (agentId) => this.managedModelPrefixes(agentId),
      isRememberedSelectionCompatible: (agentId, sel, selId, val) =>
        this.isRememberedSelectionCompatible(agentId, sel, selId, val),
      normalizeSessionTimestamps: (s, floor) => this.projector.normalizeSessionTimestamps(s, floor),
      persistChildSession: (agentId, s, batch, opts) => this.persistChildSession(agentId, s, batch, opts),
      persistCaps: (rt, patch) => this.persistCaps(rt, patch),
      rememberObservedCaps: (rt, s) => this.rememberObservedCaps(rt, s),
      recordSessionActor: (c) => this.projector.recordSessionActor(c),
      recordSidecar: (c, input) => this.projector.recordSidecar(c, input),
      clearInterruptGuard: (c) => this.notifications.clearInterruptGuard(c),
      seedForkedInteractionHistory: (agentId, childId, parentId) =>
        this.notifications.seedForkedInteractionHistory(agentId, childId, parentId),
      ensureMeta: (rt, c, cid) => this.ensureMeta(rt, c, cid),
      broadcastSession: (agentId, s) => this.broadcastSession(agentId, s),
      removeSessionLocal: (agentId, cid) => this.removeSessionLocal(agentId, cid),
      notifySessionMetaChanged: (sid) => this.notifySessionMetaChanged(sid),
      mapSession: (agentId, s) => this.projector.mapSession(agentId, s),
      mapTurn: (c, t) => this.projector.mapTurn(c, t),
      viewOfMeta: (meta) => this.viewOfMeta(meta),
    });
  }

  // ── Lifecycle & Supervision Delegation ─────────────────────────────────────────────────────────────────────────

  start(): void {
    this.supervisor.start();
  }

  dispose(): Promise<void> {
    return this.supervisor.dispose();
  }

  isSleeping(): boolean {
    return this.supervisor.isSleeping();
  }

  noteActivity(): void {
    this.supervisor.noteActivity();
  }

  subscribeRuntime(listener: (agentId: string) => void): () => void {
    return this.runtimeBus.subscribe(listener);
  }

  lastScanEntries(): AgentScanEntry[] {
    return this.supervisor.lastScanEntries();
  }

  lastDescriptor(agentId: string): AgentDescriptor | undefined {
    return this.supervisor.lastDescriptor(agentId);
  }

  listRuntimeInfo(): AgentRuntimeInfo[] {
    return this.supervisor.listRuntimeInfo();
  }

  runtimeInfo(agentId: string): AgentRuntimeInfo {
    return this.supervisor.runtimeInfo(agentId);
  }

  scan(forceRefresh = false): Promise<AgentScanEntry[]> {
    return this.supervisor.scan(forceRefresh);
  }

  resolveSpec(agentId: string): Promise<AgentLaunchResolution> {
    return this.supervisor.resolveSpec(agentId);
  }

  async ensureStarted(agentId: string): Promise<void> {
    await this.supervisor.ensureRunning(agentId);
  }

  getPresenceSummary(): { runtimes: string[]; active_sessions: number; pending_approvals: number } {
    return this.supervisor.getPresenceSummary();
  }

  idleTick(): boolean {
    return this.supervisor.idleTick();
  }

  refreshTick(): void {
    this.supervisor.refreshTick();
  }

  applyAgyAppDataDir(agentId: string): void {
    this.supervisor.applyAgyAppDataDir(agentId);
  }

  onAgentSettingsChanged(
    agentId: string,
    options: { restartIfRunning?: boolean; force?: boolean } = {},
  ): Promise<{ restart_required: boolean; restarted: boolean }> {
    return this.supervisor.onAgentSettingsChanged(agentId, options);
  }

  enableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    return this.supervisor.enableAgent(agentId);
  }

  enableAgentSoon(agentId: string): Promise<AgentRuntimeInfo> {
    return this.supervisor.enableAgentSoon(agentId);
  }

  disableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    return this.supervisor.disableAgent(agentId);
  }

  dropRuntime(agentId: string): Promise<void> {
    return this.supervisor.dropRuntime(agentId);
  }

  restartAgent(agentId: string): Promise<AgentRuntimeInfo> {
    return this.supervisor.restartAgent(agentId);
  }

  refreshSessions(
    options: { agentId?: string; force?: boolean } = {},
  ): Promise<{ refreshed: string[]; skipped: Record<string, string> }> {
    return this.supervisor.refreshSessions(options);
  }

  private log(level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>): void {
    this.logStore?.log(level, "agents", message, fields);
  }

  // ── Agent Registry & Paths ─────────────────────────────────────────────────────────────────────────────────────

  private customAgent(agentId: string): CustomAgentRecord | null {
    if (findCatalogAgent(this.catalog, agentId) !== undefined) return null;
    return this.stateDb.getCustomAgent(agentId);
  }

  private customAgents(): CustomAgentRecord[] {
    const catalogIds = new Set(this.catalog.map((a) => a.id));
    return this.stateDb.listCustomAgents().filter((a) => !catalogIds.has(a.agentId));
  }

  knownAgentIds(): string[] {
    return [...this.catalog.map((a) => a.id), ...this.customAgents().map((a) => a.agentId)];
  }

  isKnownAgent(agentId: string): boolean {
    return findCatalogAgent(this.catalog, agentId) !== undefined || this.customAgent(agentId) !== null;
  }

  isEnabled(agentId: string): boolean {
    const custom = this.customAgent(agentId);
    if (custom) return custom.enabled;
    return this.stateDb.getAgentConfig(agentId)?.enabled === true;
  }

  enabledAgentIds(): string[] {
    return this.knownAgentIds().filter((id) => this.isEnabled(id));
  }

  agentName(agentId: string): string {
    return this.customAgent(agentId)?.name ?? findCatalogAgent(this.catalog, agentId)?.name ?? agentId;
  }

  agentProtocol(agentId: string): AgentProtocol {
    return this.customAgent(agentId)?.protocol ?? findCatalogAgent(this.catalog, agentId)?.protocol ?? "acp";
  }

  private defaultCwd(): string {
    return this.stateDb.getSettings().defaultCwd ?? os.homedir();
  }

  scratchRootDir(): string {
    return resolveScratchWorkspacesDir(this.dataDir);
  }

  private ensureScratchRootDir(): string {
    const dir = this.scratchRootDir();
    ensureSecureDirSync(dir);
    return dir;
  }

  defaultScratchDirs(agentId: string): string[] {
    return defaultScratchDirsForAgent(this.catalog, agentId);
  }

  effectiveScratchDirs(agentId: string): string[] {
    const custom = this.customAgent(agentId);
    if (custom) return [...custom.scratchDirs];
    const config = this.stateDb.getAgentConfig(agentId);
    if (config && config.scratchDirs !== null) return [...config.scratchDirs];
    return this.defaultScratchDirs(agentId);
  }

  effectiveAutoTitle(agentId: string): boolean | undefined {
    return agentAutoTitle(findCatalogAgent(this.catalog, agentId), this.stateDb.getAgentConfig(agentId));
  }

  effectiveAgyAppDataDir(agentId: string): AgyAppDataDir | null {
    if (agentId !== "antigravity") return null;
    return this.stateDb.getAgentConfig(agentId)?.agyAppDataDir ?? "antigravity-cli";
  }

  effectiveAgyTransport(agentId: string): "acp" | "native" | undefined {
    if (agentId !== "antigravity") return undefined;
    const cfg = this.stateDb.getAgentConfig(agentId);
    const mergedEnv = { ...(this.env ?? process.env), ...(cfg?.env ?? {}) };
    return resolveAgyTransport(mergedEnv, cfg?.agyTransport);
  }

  effectiveCodexDesktopBridge(agentId: string): boolean | undefined {
    if (agentId !== "codex") return undefined;
    return this.stateDb.getAgentConfig(agentId)?.codexDesktopBridge === true;
  }

  getCodexBridgeManager(): CodexBridgeManager {
    return this.codexBridgeManager;
  }

  effectiveAgentEnv(agentId: string): NodeJS.ProcessEnv {
    const cfg = this.stateDb.getAgentConfig(agentId);
    return { ...(this.env ?? process.env), ...(cfg?.env ?? {}) };
  }

  resolveProjectCwd(agentId: string, cwd: string): string | null {
    return resolveCanonicalProjectCwd(cwd, {
      scratchRoot: this.scratchRootDir(),
      agentScratchDirs: this.effectiveScratchDirs(agentId),
    });
  }

  isScratchCwd(agentId: string, cwd: string): boolean {
    const trimmed = cwd.trim();
    if (!trimmed) return true;
    if (isWorktreeCwd(trimmed)) return true;
    return this.resolveProjectCwd(agentId, trimmed) === null;
  }

  pruneAutoScratchProjects(): number {
    const scratchRoot = this.scratchRootDir();
    const allAgentScratchDirs = new Set<string>();
    for (const id of this.knownAgentIds()) {
      for (const dir of this.effectiveScratchDirs(id)) {
        allAgentScratchDirs.add(dir);
      }
    }
    const dirs = [...allAgentScratchDirs];
    return this.stateDb.pruneAutoProjectsMatching(
      (cwd) =>
        isPathWithinDir(cwd, scratchRoot) ||
        isTempCwd(cwd) ||
        isWorktreeCwd(cwd) ||
        dirs.some((dir) => isPathWithinDir(cwd, dir)),
    );
  }

  notifyAgentChanged(agentId: string): void {
    this.runtimeBus.emit(agentId);
  }

  invalidateSubscriptionUsage(agentId: string): void {
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }

  purgeAgentSessions(agentId: string): void {
    for (const meta of this.stateDb.listSessionsMeta({ agentId })) {
      this.stateDb.deleteSessionMeta(meta.id);
      this.projector.deleteOverlay(meta.id);
    }
    this.cacheDb.deleteAgentCachedSessions(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    this.lastCapsJson.delete(agentId);
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }

  private resolveExplicitCwd(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const expanded = trimmed.replace(/^~(?=$|[\\/])/u, () => os.homedir());
    return canonicalizePath(expanded);
  }

  // ── Child Session Events, Persistence & Broadcasting ───────────────────────────────────────────────────────────

  composite(agentId: string, childId: string): string {
    return `${agentId}:${childId}`;
  }

  parseSessionId(composite: string): { agentId: string; childId: string } {
    const idx = composite.indexOf(":");
    if (idx <= 0 || idx === composite.length - 1) throw new AapError("not_found", `Session not found: ${composite}`);
    const agentId = composite.slice(0, idx);
    const childId = composite.slice(idx + 1);
    if (!this.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Session not found: ${composite} (unknown agent ${agentId})`);
    }
    return { agentId, childId };
  }

  private onChildSessionsEvent(rt: AgentRuntime, ev: SessionsWatchEvent): void {
    if (ev.type === "sessions_snapshot") {
      const visible = ev.sessions.filter((s) => !this.stateDb.isSessionDismissed(this.composite(rt.id, s.id)));
      const next = new Map(visible.map((s) => [s.id, s] as const));
      for (const id of [...rt.childSessions.keys()]) if (!next.has(id)) rt.childSessions.delete(id);
      for (const s of visible) this.applyChildSession(rt, s, { fromSnapshot: true });
    } else if (ev.type === "session_upsert") {
      if (this.stateDb.isSessionDismissed(this.composite(rt.id, ev.session.id))) return;
      this.applyChildSession(rt, ev.session, { fromSnapshot: false });
    } else if (ev.type === "session_deleted") {
      const composite = this.composite(rt.id, ev.session_id);
      this.notifications.removeSession(composite);
      rt.childSessions.delete(ev.session_id);
      this.removeSessionLocal(rt.id, ev.session_id);
    }
  }

  private applyChildSession(rt: AgentRuntime, s: Session, opts?: { fromSnapshot?: boolean }): void {
    const before = rt.childSessions.get(s.id);
    rt.childSessions.set(s.id, s);
    const composite = this.composite(rt.id, s.id);
    const transition = this.notifications.onSessionStateUpdate(rt, before, s, opts);
    this.persistChildSession(rt.id, s);
    if (transition.wasActive && !transition.isActive) {
      if (!transition.wasRecentlyInterrupted && (this.sessionWatchers.get(composite) ?? 0) === 0) {
        this.stateDb.updateSessionMeta(composite, { unread: true });
      }
      this.supervisor.scheduleTurnEndRefresh(rt);
    }
    this.notifications.emitPostPersistTransitions(rt, before, s, transition, opts);
    this.broadcastSession(rt.id, s);
  }

  private persistChildSession(
    agentId: string,
    raw: Session,
    batch = false,
    opts?: { insertAt?: "start" | "end"; promoteAutoProject?: boolean },
  ): void {
    const composite = this.composite(agentId, raw.id);
    const floor = this.mutations.getFreshnessFloor(composite);
    const s = this.projector.normalizeSessionTimestamps(raw, floor);
    const cwd = canonicalizePath(s.cwd ?? this.defaultCwd());
    const existing = this.stateDb.getSessionMeta(composite);
    const forkedFrom = s.forked_from ? this.composite(agentId, s.forked_from.session_id) : null;
    const sameShape =
      existing !== null &&
      existing.title === s.title &&
      existing.cwd === cwd &&
      existing.updated_at === s.updated_at &&
      existing.created_at <= s.updated_at &&
      (existing.forked_from ?? null) === forkedFrom;
    if (!sameShape || opts?.insertAt === "start" || opts?.promoteAutoProject) {
      this.stateDb.upsertSessionMeta({
        id: composite,
        nativeSessionId: s.id,
        agentId,
        cwd,
        title: s.title,
        createdAt: s.created_at,
        updatedAt: s.updated_at,
        selections: selectionValues(s.selections),
        ...(forkedFrom ? { forkedFrom } : {}),
        ...(opts?.insertAt ? { insertAt: opts.insertAt } : {}),
      });
      const projectCwd = this.resolveProjectCwd(agentId, cwd);
      if (projectCwd) {
        const prevProject = this.stateDb.getProjectByCwd(projectCwd);
        const shouldInsertTop = opts?.insertAt === "start" || this.mutations.hasPendingNewProjectCwd(projectCwd);
        const ensured = this.stateDb.ensureProjectForCwd(projectCwd, undefined, {
          updatedAt: s.updated_at,
          insertAt: shouldInsertTop ? "start" : "chronological",
          bumpUpdatedAt: true,
          ...(opts?.promoteAutoProject ? { promoteAutoProject: true } : {}),
        });
        if (!prevProject || prevProject.sort_key !== ensured.sort_key) {
          this.onProjectsChanged?.();
        }
      }
    }
    if (!batch) {
      this.cacheDb.upsertCachedSession(agentId, { nativeSessionId: s.id, cwd, title: s.title, updatedAt: s.updated_at });
    }
  }

  private persistCaps(rt: AgentRuntime, patch: Partial<AgentCapsCache>): void {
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

  private rememberObservedCaps(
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
      !lockedReadOnly && observed.commands.length > 0 ? [...observed.commands] : (previous?.commands ?? []);
    const digest = JSON.stringify({ commands: nextCommands });
    if (this.lastCapsJson.get(rt.id) === digest && (!observed.capabilities || lockedReadOnly)) return;
    this.persistCaps(rt, {
      ...(!lockedReadOnly && observed.capabilities ? { session_capabilities: observed.capabilities } : {}),
      commands: nextCommands,
    });
  }

  private emitStoredSessionsForAgent(agentId: string): void {
    for (const meta of this.stateDb.listSessionsMeta({ agentId })) {
      this.notifySessionMetaChanged(meta.id);
    }
  }

  private broadcastAgent(rt: AgentRuntime): void {
    this.runtimeBus.emit(rt.id);
    if (!this.isEnabled(rt.id)) return;
    this.agentsBus.emit({ type: "agent_upsert", agent: this.projector.descriptorOf(rt) });
  }

  private allDescriptors(): AgentDescriptor[] {
    return this.enabledAgentIds().map((id) => this.projector.descriptorOf(this.supervisor.runtimeFor(id)));
  }

  private managedModelPrefixes(agentId: string): string[] {
    const enginePrefixes = this.agentConfig?.activeManagedModelPrefixes(agentId);
    if (enginePrefixes && enginePrefixes.length > 0) return enginePrefixes;
    const ccPrefix = this.ccSwitch?.activeManagedModelPrefix(agentId);
    return ccPrefix ? [ccPrefix] : [];
  }

  private isRememberedSelectionCompatible(
    agentId: string,
    sel: Pick<Selection, "id" | "role"> | undefined,
    selId: string,
    value: unknown,
  ): boolean {
    return isRememberedSelectionCompatibleWithPrefixes(this.managedModelPrefixes(agentId), sel, selId, value);
  }

  private prioritizeManagedModelSelections(agentId: string, selections: readonly Selection[]): Selection[] {
    return prioritizeManagedModelSelectionsWithPrefixes(this.managedModelPrefixes(agentId), selections);
  }

  private viewOfMeta(meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>): Session {
    const rt = this.supervisor.getRuntime(meta.agent_id);
    const live = rt?.childSessions.get(meta.native_session_id);
    return live ? this.projector.mapSession(meta.agent_id, live) : this.projector.sessionFromMeta(meta);
  }

  private broadcastSession(agentId: string, child: Session): void {
    const view = this.projector.mapSession(agentId, child);
    const json = JSON.stringify(view);
    if (this.lastViewJson.get(view.id) !== json) {
      this.lastViewJson.set(view.id, json);
      this.metaBus.emit({ composite: view.id, session: view });
    }
    const summary = projectSessionSummary(view);
    const summaryJson = this.projector.summaryDiffKey(summary);
    if (this.lastSummaryViewJson.get(view.id) !== summaryJson) {
      this.lastSummaryViewJson.set(view.id, summaryJson);
      this.sessionsBus.emit({ event: { type: "session_upsert", session: summary }, agentId, cwd: view.cwd });
    }
  }

  private removeSessionLocal(agentId: string, childId: string): void {
    const composite = this.composite(agentId, childId);
    const meta = this.stateDb.getSessionMeta(composite);
    this.stateDb.deleteSessionMeta(composite);
    this.cacheDb.deleteCachedSession(agentId, childId);
    this.projector.evictSession(composite);
    this.lastViewJson.delete(composite);
    this.lastSummaryViewJson.delete(composite);
    this.notifications.clearInterruptGuard(composite);
    this.mutations.clearFreshnessFloor(composite);
    this.legacyForwardedSlotIds.delete(composite);
    this.sessionsBus.emit({ event: { type: "session_deleted", session_id: composite }, agentId, cwd: meta?.cwd });
    this.metaBus.emit({ composite, session: null });
  }

  notifySessionMetaChanged(sessionId: string): void {
    const meta = this.stateDb.getSessionMeta(sessionId);
    if (!meta) return;
    const view = this.viewOfMeta(meta);
    const summary = projectSessionSummary(view);
    this.lastViewJson.set(view.id, JSON.stringify(view));
    const summaryJson = this.projector.summaryDiffKey(summary);
    if (this.lastSummaryViewJson.get(view.id) !== summaryJson) {
      this.lastSummaryViewJson.set(view.id, summaryJson);
      this.sessionsBus.emit({
        event: { type: "session_upsert", session: summary },
        agentId: meta.agent_id,
        cwd: view.cwd,
      });
    }
    this.metaBus.emit({ composite: view.id, session: view });
  }

  private listViews(filter: { agent?: string | undefined; cwd?: string | undefined }): Session[] {
    for (const row of this.cacheDb.listCachedSessions()) {
      if (!this.isEnabled(row.agentId)) continue;
      if (this.stateDb.isSessionDismissed(this.composite(row.agentId, row.nativeSessionId))) continue;
      if (!this.stateDb.getSessionMetaByNative(row.agentId, row.nativeSessionId)) this.persistCachedSummary(row);
    }
    const sortMode: SortMode = this.stateDb.getSettings().sortMode;
    const cwd = filter.cwd ? canonicalizePath(filter.cwd) : undefined;
    const out: Session[] = [];
    for (const meta of this.stateDb.listSessionsMeta({
      sortMode,
      ...(filter.agent ? { agentId: filter.agent } : {}),
      ...(cwd ? { cwd } : {}),
    })) {
      if (!this.isEnabled(meta.agent_id)) continue;
      out.push(projectSessionSummary(this.viewOfMeta(meta)));
    }
    return out;
  }

  private persistCachedSummary(row: CachedSessionSummary): void {
    this.stateDb.upsertSessionMeta({
      id: this.composite(row.agentId, row.nativeSessionId),
      nativeSessionId: row.nativeSessionId,
      agentId: row.agentId,
      cwd: row.cwd,
      title: row.title,
      updatedAt: row.updatedAt,
    });
    const projectCwd = this.resolveProjectCwd(row.agentId, row.cwd);
    if (projectCwd) {
      const existed = this.stateDb.getProjectByCwd(projectCwd) !== null;
      this.stateDb.ensureProjectForCwd(projectCwd, undefined, { updatedAt: row.updatedAt });
      if (!existed) this.onProjectsChanged?.();
    }
  }

  private async scoped<T>(
    composite: string,
    fn: (handler: AapHandler, childId: string, rt: AgentRuntime) => Promise<T>,
  ): Promise<T> {
    this.supervisor.touch();
    const { agentId, childId } = this.parseSessionId(composite);
    const rt = await this.supervisor.ensureRunning(agentId);
    await this.supervisor.alignSession(rt, composite, childId);
    return fn(this.supervisor.handlerOf(rt), childId, rt);
  }

  private ensureMeta(rt: AgentRuntime, composite: string, childId: string): void {
    if (this.stateDb.getSessionMeta(composite)) return;
    const s = rt.childSessions.get(childId);
    if (s) this.persistChildSession(rt.id, s);
  }

  // ── AapHandler: agents ─────────────────────────────────────────────────────────────────────────────────────────

  async getAgents(_params: Record<string, never>, _ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    this.supervisor.touch();
    return { agents: this.allDescriptors() };
  }

  async *watchAgents(_params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    const passive = !this.supervisor.touch();
    const queue = new CoalescingWatchQueue<AgentsWatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
      buildSnapshot: () => ({ type: "agents_snapshot", agents: this.allDescriptors() }),
    });
    const unsubscribe = this.agentsBus.subscribe((e) => queue.push(e));
    queue.observeAbort(ctx.signal);
    if (!passive) this.supervisor.incrementWatchers();
    try {
      queue.push({ type: "agents_snapshot", agents: this.allDescriptors() });
      for await (const ev of queue) yield ev;
    } finally {
      unsubscribe();
      queue.abort();
      if (!passive) this.supervisor.decrementWatchers();
    }
  }

  private pickAgent(agent: string | undefined): string {
    if (agent) return agent;
    const enabled = this.enabledAgentIds();
    if (enabled.length === 1) return enabled[0] as string;
    throw new AapError("invalid_argument", "agent is required when more than one agent is enabled");
  }

  async authenticate(
    params: { agent?: string; method_id: string; input?: Record<string, string> },
    ctx: CallOptions,
  ): Promise<AuthenticateResult> {
    this.supervisor.touch();
    const agentId = this.pickAgent(params.agent);
    const rt = await this.supervisor.ensureRunning(agentId);
    const result = await this.supervisor.handlerOf(rt).authenticate({ ...params, agent: agentId }, ctx);
    this.cacheDb.invalidateSubscriptionUsage(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    this.lastCapsJson.delete(agentId);
    try {
      const { agents } = await this.supervisor.handlerOf(rt).getAgents({}, {});
      const own = agents.find((a) => a.id === rt.id) ?? agents[0];
      if (own) rt.lastDescriptor = { ...own, id: rt.id };
    } catch {
      // the child's own watch delivers it
    }
    this.broadcastAgent(rt);
    return result;
  }

  async inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    this.supervisor.touch();
    const agentId = this.pickAgent(params.agent);
    if (!this.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Unknown agent: ${agentId}`, { details: { reason: "unknown_agent" } });
    }
    if (!this.isEnabled(agentId)) {
      throw new AapError("not_found", `Agent ${agentId} is not enabled on this device`, {
        details: { reason: "agent_disabled" },
      });
    }
    const rt = this.supervisor.runtimeFor(agentId);
    const cached = this.cacheDb.getAgentCaps<AgentCapsCache>(agentId);
    const cachedData =
      cached &&
      (cached.sourceFingerprint === null ||
        rt.process.fingerprint === null ||
        cached.sourceFingerprint === rt.process.fingerprint)
        ? cached.data
        : null;
    const explicitCwd = this.resolveExplicitCwd(params.cwd);
    const inspectCwd = explicitCwd ?? this.ensureScratchRootDir();
    const running = await this.supervisor.ensureRunning(agentId);
    const last = this.stateDb.getLastSessionConfig(agentId) ?? {};
    const draft = params.draft_selections ?? {};
    const managedPrefixes = this.managedModelPrefixes(agentId);
    const rememberedDraft = filterCompatibleRememberedDraft(last, draft, managedPrefixes);
    const mergedDraft: Record<string, SelectionValue> = { ...rememberedDraft, ...draft };
    const hasDraft = Object.keys(mergedDraft).length > 0;
    const base = await this.supervisor.needingAuth(running, () =>
      this.supervisor.handlerOf(running).inspectContext(
        {
          ...params,
          agent: agentId,
          cwd: inspectCwd,
          ...(hasDraft ? { draft_selections: mergedDraft } : {}),
        },
        ctx,
      ),
    );
    if (base.commands.length > 0) {
      this.persistCaps(running, {
        session_capabilities: base.capabilities,
        commands: base.commands,
      });
    }
    const selections = this.prioritizeManagedModelSelections(agentId, base.selections);
    const commands = base.commands.length > 0 ? base.commands : (cachedData?.commands ?? []);
    const modelChangedInDraft =
      draft.model !== undefined && typeof draft.model === "string" && draft.model !== last.model;
    const applied = selections.map((sel) => {
      if (sel.disabled) return sel;
      const skipRemembered =
        isPermissionSelection(sel) || (modelChangedInDraft && isDependentEffortSelection(sel, sel.id));
      const rawRemembered = skipRemembered ? undefined : (last[sel.id] as SelectionValue | undefined);
      const remembered =
        rawRemembered !== undefined && this.isRememberedSelectionCompatible(agentId, sel, sel.id, rawRemembered)
          ? rawRemembered
          : undefined;
      const wanted = (draft[sel.id] ?? remembered) as SelectionValue | undefined;
      return wanted !== undefined && valueFitsSelection(sel, wanted) ? withSelectionValue(sel, wanted) : sel;
    });
    return { ...base, agent: { ...base.agent, id: agentId }, selections: applied, commands };
  }

  // ── AapHandler: sessions ───────────────────────────────────────────────────────────────────────────────────────

  async getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    _ctx: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    this.supervisor.touch();
    const all = this.listViews({ agent: params.agent, cwd: params.cwd });
    const offset = params.cursor ? Math.max(0, Number.parseInt(params.cursor, 10) || 0) : 0;
    const limit = params.limit && params.limit > 0 ? params.limit : undefined;
    const page = limit !== undefined ? all.slice(offset, offset + limit) : all.slice(offset);
    const next = limit !== undefined && offset + limit < all.length ? String(offset + limit) : undefined;
    return { sessions: page, ...(next ? { next_cursor: next } : {}) };
  }

  async *watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    const passive = !this.supervisor.touch();
    const cwd = params.cwd ? canonicalizePath(params.cwd) : undefined;
    const queue = new CoalescingWatchQueue<SessionsWatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
      buildSnapshot: () => ({
        type: "sessions_snapshot",
        sessions: this.listViews({ agent: params.agent, cwd: params.cwd }),
      }),
    });
    const unsubscribe = this.sessionsBus.subscribe(({ event, agentId, cwd: eventCwd }) => {
      if (params.agent && agentId !== params.agent) return;
      if (cwd && event.type === "session_upsert" && (eventCwd ? canonicalizePath(eventCwd) : undefined) !== cwd) return;
      queue.push(event);
    });
    queue.observeAbort(ctx.signal);
    if (!passive) this.supervisor.incrementWatchers();
    try {
      const initial = this.listViews({ agent: params.agent, cwd: params.cwd });
      for (const s of initial) {
        if (!this.lastSummaryViewJson.has(s.id)) {
          this.lastSummaryViewJson.set(s.id, this.projector.summaryDiffKey(s));
        }
      }
      queue.push({ type: "sessions_snapshot", sessions: initial });
      for await (const ev of queue) yield ev;
    } finally {
      unsubscribe();
      queue.abort();
      if (!passive) this.supervisor.decrementWatchers();
    }
  }

  async getSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ session: Session }> {
    this.supervisor.touch();
    const { agentId, childId } = this.parseSessionId(params.session_id);
    const rt = this.supervisor.getRuntime(agentId);
    if (rt?.process.status === "running" && this.isEnabled(agentId)) {
      await this.supervisor.alignSession(rt, params.session_id, childId);
      const { session } = await this.supervisor.handlerOf(rt).getSession({ session_id: childId }, {});
      return { session: this.projector.mapSession(agentId, session) };
    }
    const meta = this.stateDb.getSessionMeta(params.session_id);
    if (!meta || !this.isEnabled(agentId)) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    if (this.isEnabled(agentId) && this.supervisor.getRuntime(agentId)?.process.status !== "starting") {
      void this.supervisor.ensureRunning(agentId).catch(noop);
    }
    return { session: this.projector.sessionFromMeta(meta) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const { response } = await this.createSessionWithDedup(params, ctx);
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

  archiveSession(params: { session_id: ID; archived: boolean; also_agent?: boolean }): Promise<{ session: Session }> {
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
      this.rememberObservedCaps(rt, snap.session);
      return this.projector.mapSnapshot(rt.id, params.session_id, snap, {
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
      const mappedTurns = slice.turns.map((t) => this.projector.mapTurn(params.session_id, t));
      const trimmed = trimTurnsTailByBudget(mappedTurns, slice.has_more, HISTORY_PAGE_TAIL_BUDGET);
      return {
        ...slice,
        turns: trimmed.turns,
        has_more: trimmed.has_more,
      };
    });
  }

  async *watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    const passive = !this.supervisor.touch();
    const composite = params.session_id;
    const { agentId, childId } = this.parseSessionId(composite);
    const rt = await this.supervisor.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.supervisor.alignSession(rt, composite, childId);
    if (ctx.signal?.aborted) return;
    const handler = this.supervisor.handlerOf(rt);

    yield* streamWatchedSession({
      passive,
      agentId,
      composite,
      childId,
      rt,
      handler,
      params,
      ctx,
      streamThrottleMs: this.streamThrottleMs,
      watchMaxBufferedFrames: this.watchMaxBufferedFrames,
      watchMaxBufferedBytes: this.watchMaxBufferedBytes,
      metaBus: this.metaBus,
      legacySlotBus: this.legacySlotBus,
      legacyForwardedSlotIds: this.legacyForwardedSlotIds,
      mapWatchEvent: (aId, comp, ev, opts) => this.projector.mapWatchEvent(aId, comp, ev, opts),
      rememberObservedCaps: (runtime, session) => this.rememberObservedCaps(runtime, session),
      onSessionWatchEnter: (comp) => {
        this.supervisor.incrementWatchers();
        this.sessionWatchers.set(comp, (this.sessionWatchers.get(comp) ?? 0) + 1);
        this.notifications.setExternalWatchActive(comp, true);
        const meta = this.stateDb.getSessionMeta(comp);
        if (meta?.unread) {
          this.stateDb.updateSessionMeta(comp, { unread: false });
          this.notifySessionMetaChanged(comp);
        }
      },
      onSessionWatchExit: (comp, runtime, cid) => {
        const n = (this.sessionWatchers.get(comp) ?? 1) - 1;
        if (n <= 0) {
          this.sessionWatchers.delete(comp);
          this.notifications.setExternalWatchActive(comp, false);
          const liveChild = runtime.childSessions.get(cid);
          if (
            this.notifications.hasSink &&
            !this.supervisor.isDisposed &&
            runtime.process.handler &&
            liveChild &&
            (liveChild.status === "running" || liveChild.status === "waiting_interaction")
          ) {
            this.notifications.trackInteractions(comp, runtime.id, cid, runtime.process.handler);
          }
        } else {
          this.sessionWatchers.set(comp, n);
        }
        this.supervisor.decrementWatchers();
      },
    });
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
    const { result } = await this.sendWithDedup(params, ctx);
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
    return this.scoped(params.session_id, (handler, childId) =>
      handler.cancelQueued({ ...params, session_id: childId }, ctx),
    );
  }

  async promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    ctx: CallOptions,
  ): Promise<SendResult> {
    return this.scoped(params.session_id, (handler, childId) =>
      handler.promoteQueued({ ...params, session_id: childId }, ctx),
    );
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    if (!params.slot_id) {
      this.notifications.markInterrupted(params.session_id);
    }
    return this.scoped(params.session_id, (handler, childId) =>
      handler.interrupt({ ...params, session_id: childId }, ctx),
    );
  }

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const res = await handler.setSelections({ ...params, session_id: childId }, ctx);
      const composite = params.session_id;
      const canonicalValues = selectionValues(res.selections);
      this.stateDb.updateSessionMeta(composite, { selections: canonicalValues });
      const last = this.stateDb.getLastSessionConfig(rt.id) ?? {};
      this.stateDb.setLastSessionConfig(
        rt.id,
        filterRememberedSelections(res.selections, { ...last, ...canonicalValues }),
      );
      return { selections: this.prioritizeManagedModelSelections(rt.id, res.selections) };
    });
  }

  async runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    return this.scoped(params.session_id, (handler, childId) =>
      handler.runCommand({ ...params, session_id: childId }, ctx),
    );
  }

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      this.notifications.clearInterruptGuard(params.session_id);
      this.projector.recordSessionActor(params.session_id);
      const res = await handler.interact({ ...params, session_id: childId }, ctx);
      if (res.resolved) {
        this.ensureMeta(rt, params.session_id, childId);
        const itemId = this.projector.getInteractionItemId(params.session_id, params.interaction_id);
        this.projector.recordSidecar(params.session_id, {
          itemKey: `interaction:${params.interaction_id}`,
          kind: "interaction",
          extra: {
            interaction_id: params.interaction_id,
            action_id: params.action_id,
            ...(itemId ? { item_id: itemId } : {}),
          },
        });
        this.notifications.markInteractionResolved(params.session_id, params.interaction_id);
        const cached = rt.childSessions.get(childId);
        if (cached) this.broadcastSession(rt.id, cached);
      }
      return res;
    });
  }

  async getCommands(params: { session_id: ID }, ctx: CallOptions): Promise<{ commands: Command[] }> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const res = await handler.getCommands({ session_id: childId }, ctx);
      if (res.commands.length > 0) {
        this.rememberObservedCaps(rt, { selections: [], commands: res.commands });
      }
      return res;
    });
  }

  async getSlots(params: { session_id: ID; kinds?: SlotKind[] }, ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    return this.scoped(params.session_id, (handler, childId) =>
      handler.getSlots({ ...params, session_id: childId }, ctx),
    );
  }

  async *watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    const passive = !this.supervisor.touch();
    const composite = params.session_id;
    const { agentId, childId } = this.parseSessionId(composite);
    const rt = await this.supervisor.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.supervisor.alignSession(rt, composite, childId);
    if (ctx.signal?.aborted) return;
    const handler = this.supervisor.handlerOf(rt);

    yield* streamWatchedSlots({
      passive,
      composite,
      childId,
      handler,
      params,
      ctx,
      watchMaxBufferedFrames: this.watchMaxBufferedFrames,
      watchMaxBufferedBytes: this.watchMaxBufferedBytes,
      legacySlotBus: this.legacySlotBus,
      onWatcherEnter: () => this.supervisor.incrementWatchers(),
      onWatcherExit: () => this.supervisor.decrementWatchers(),
    });
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): Promise<SlotSnapshot> {
    return this.scoped(params.session_id, async (handler, childId) => {
      const snap = await handler.getSlot(
        { ...params, session_id: childId, max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS },
        ctx,
      );
      return this.projector.mapSlotSnapshot(params.session_id, snap);
    });
  }

  async *watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    const passive = !this.supervisor.touch();
    const { agentId, childId } = this.parseSessionId(params.session_id);
    const rt = await this.supervisor.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.supervisor.alignSession(rt, params.session_id, childId);
    if (ctx.signal?.aborted) return;
    const handler = this.supervisor.handlerOf(rt);

    yield* streamWatchedSlot({
      passive,
      composite: params.session_id,
      childId,
      handler,
      params,
      ctx,
      streamThrottleMs: this.streamThrottleMs,
      watchMaxBufferedFrames: this.watchMaxBufferedFrames,
      watchMaxBufferedBytes: this.watchMaxBufferedBytes,
      mapSlotEvent: (comp, ev) => this.projector.mapSlotEvent(comp, ev),
      onWatcherEnter: () => this.supervisor.incrementWatchers(),
      onWatcherExit: () => this.supervisor.decrementWatchers(),
    });
  }
}
