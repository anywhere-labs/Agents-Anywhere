/**
 * `MultiAgentAapHub`: one first-party AAP handler (`aap.v1.Agents` + `aap.v1.Sessions`) in front of every agent the
 * user enabled on this device.
 *
 * - Session ids are composite, `<agent_id>:<child session id>` (split on the FIRST `:`); calls are routed to the
 *   agent's own handler (an `AcpAgentAdapter` or a native AAP child) with the child id.
 * - The workbench overlay (`aa/pinned`, `aa/sort_key`, `aa/unread`) comes from `state.db` `sessions_meta`; the
 *   sidecar overlay (`aa/author_device_id`, `aa/author_label`, `aa/resolved_by`) from `session_sidecar_items`.
 *   Neither ever holds a message body. Hydrated timelines live only in the child process' memory.
 * - Session lists are stale-while-revalidate: `sessions_meta` + `cached_sessions` + what the live children know.
 *   Lists refresh when an agent is ready, after a turn ends, every 10 minutes for RUNNING agents only (a sleeping
 *   agent is never woken by it) and on request (2s debounce).
 * - Idle sleep stops the agent processes (without disabling them) when no client watches, nothing runs and the
 *   configured idle time has passed; any client activity wakes them. Control-plane callers and background timers
 *   never wake them.
 */

import os from "node:os";
import path from "node:path";

import { Context, type Fiber } from "cordis";
import {
  AapError,
  CoalescingWatchQueue,
  DEFAULT_WATCH_MAX_BUFFERED_BYTES,
  DEFAULT_WATCH_MAX_BUFFERED_FRAMES,
  cap,
  projectSessionForWatch,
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
  type Interaction,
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
  type TimelineItem,
  type TimelineSlice,
  type Turn,
  type WatchEvent,
} from "@anywhere-labs/aap";

import { getCurrentCaller, type CallerIdentity, type CallerRole } from "../../common/caller.js";
import { TtlIdempotencyCache } from "../../common/idempotency-cache.js";
import {
  allocateScratchWorkspaceSync,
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
import { compactToolDiffs } from "./compact-diff.js";
import { HiddenForks, type HiddenFork, type HiddenForkOptions } from "./hidden-forks.js";
import {
  filterCompatibleRememberedDraft,
  filterRememberedSelections,
  isCreateOnlySelectionId,
  isDependentEffortSelection,
  isModelSelection,
  isPermissionSelection,
  isRememberedSelectionCompatible as isRememberedSelectionCompatibleWithPrefixes,
  prioritizeManagedModelSelections as prioritizeManagedModelSelectionsWithPrefixes,
  selectionValues,
  valueFitsSelection,
  withSelectionValue,
} from "./selection-policy.js";
import {
  buildSessionExportResponse,
  loadSessionExportSource,
  SessionExportCache,
  type ExportSessionContextRequest,
  type ExportSessionContextResponse,
} from "./session-export.js";
import {
  HISTORY_PAGE_TAIL_BUDGET,
  INITIAL_SNAPSHOT_DEFAULT_TURNS,
  SNAPSHOT_TAIL_BUDGET,
  trimTurnsTailByBudget,
} from "./timeline-budget.js";
import type { CacheDb, CachedSessionSummary } from "../../storage/cache-db.js";
import type { LogStore } from "../../storage/log-store.js";
import type { AgentConfigRecord, AgyAppDataDir, CustomAgentRecord, StateDb } from "../../storage/state-db.js";
import {
  AGENT_CATALOG,
  defaultScratchDirsForAgent,
  agentAutoTitle,
  findCatalogAgent,
  resolveAgentLaunchSpec,
  scanAgents,
  type AgentLaunchResolution,
  type AgentProtocol,
  type AgentScanEntry,
  type CatalogAgent,
  type ProbeBinary,
  type ProbeTool,
} from "./agent-catalog.js";
import { AgentProcess, createDefaultAgentHandlerFactory, resolveAgyTransport, type AgentHandlerFactory, type AgentProcessStatus } from "./agent-process.js";
import {
  AgentDriverRegistryService,
  AgentSupervisorService,
  BuiltinAgentDriversPlugin,
} from "./drivers/index.js";
import {
  AgentWatchHandle,
  DshReconnectHandle,
  HubEventBus,
  HubSchedulerPlugin,
} from "./hub-cordis.js";
import { CodexBridgeManager } from "./codex-bridge-manager.js";
import { DSH_RECONNECT_BACKOFF_MS, probeDshBridgeInstallation } from "./dsh-bridge.js";
import type { AgentConfigEngine } from "../agent-config/index.js";
import type { CcSwitchStore } from "./cc-switch.js";
import {
  DEFAULT_HUB_STREAM_THROTTLE_MS,
  StreamEventCoalescer,
  classifySlotWatchEvent,
  classifyWatchEvent,
  coalesceAsyncStream,
} from "./stream-coalescer.js";
import {
  SessionProgressWatcher,
  type ChecklistProgressSnapshot,
} from "./session-progress-watcher.js";
import {
  SessionInteractionWatcher,
  type InteractionNotification,
  type PendingInteractionSummary,
} from "./session-interaction-watcher.js";
import {
  classifyRuntimeErrorCode,
  resolveCallerTelemetryConnection,
  type TelemetrySink,
} from "../telemetry/telemetry-reporter.js";

// ── Small utilities ──────────────────────────────────────────────────────────────────────────────────────────────

const noop = (): void => undefined;

function errMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

function isNotFound(err: unknown): boolean {
  return err instanceof AapError && err.code === "not_found";
}

/** What the client sees of a session whose agent is not running: it can be listed, but nothing acts on it yet. */
function coldCapabilities(reason: string): SessionCapabilities {
  const c = () => cap(true, false, reason);
  return {
    send: c(),
    steer: c(),
    queue: c(),
    interrupt: c(),
    rename: cap(true, true),
    delete: cap(false, false, "not_supported"),
    fork: c(),
    rewind: c(),
    set_selections: c(),
    run_command: c(),
    input_image: c(),
    input_audio: c(),
    input_file: c(),
  };
}

export { isPermissionSelection } from "./selection-policy.js";

// ── Types ────────────────────────────────────────────────────────────────────────────────────────────────────────

export const AA_EXT = {
  pinned: "aa/pinned",
  sortKey: "aa/sort_key",
  unread: "aa/unread",
  layout: "aa/layout",
  /** Moved out of the main list by the user; the conversation stays fully usable. */
  archived: "aa/archived",
  /**
   * Set by AA itself, never by a user action: a hidden conversation stays in every list it is sent to and each client
   * drops it. No event marks the change.
   */
  hidden: "aa/hidden",
  authorDeviceId: "aa/author_device_id",
  authorLabel: "aa/author_label",
  authorPlatform: "aa/author_platform",
  authorUserId: "aa/author_user_id",
  authorName: "aa/author_name",
  lastActorRole: "aa/last_actor_role",
  lastActorUserId: "aa/last_actor_user_id",
  lastInterruptedAt: "aa/last_interrupted_at",
  pendingInteractions: "aa/pending_interactions",
  resolvedBy: "aa/resolved_by",
  sleeping: "aa/sleeping",
  processStatus: "aa/process_status",
  restartRequired: "aa/restart_required",
} as const;

/** Cached in `cache.db` `agent_caps`: what is known without starting the agent. */
export interface AgentCapsCache {
  protocol_version: 1 | 2 | null;
  agent_capabilities: AgentDescriptor["capabilities"] | null;
  session_capabilities: SessionCapabilities | null;
  selections: Selection[];
  commands: InspectContextResponse["commands"];
  observed_at: string;
}

export interface AgentRuntimeInfo {
  agent_id: string;
  name: string;
  kind: "builtin" | "custom";
  protocol: AgentProtocol;
  enabled: boolean;
  status: AgentProcessStatus;
  /** Enabled, but its process was stopped by idle sleep; a client call wakes it. */
  sleeping: boolean;
  restart_required: boolean;
  last_error: string | null;
  protocol_version: number | null;
  started_at: string | null;
  provider_id: string | null;
  session_count: number;
}

export type SessionPushEventType =
  | "started"
  | "progress"
  | "approval"
  | "question"
  | "activity"
  | "error"
  | "interrupted";

export interface SessionNotificationEvent {
  eventType: SessionPushEventType;
  sessionId: string;
  agentId: string;
  agentName: string;
  title: string;
  activeWatchers: number;
  turnKey?: string;
  eventId?: string;
  interactionId?: string;
  interactionRole?: string;
  blocking?: boolean;
  interactionTitle?: string;
  actorRole?: CallerRole;
  actorUserId?: string;
  todoDone?: number;
  todoTotal?: number;
  detail?: string;
}

export type { PendingInteractionSummary };

export interface MultiAgentAapHubOptions {
  stateDb: StateDb;
  cacheDb: CacheDb;
  dataDir?: string;
  logStore?: LogStore;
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
  /** Max distinct coalesced frames buffered per slow hub watch subscriber before degrading to a fresh snapshot. */
  watchMaxBufferedFrames?: number;
  /** Max approximate buffered bytes per slow hub watch subscriber before degrading to a fresh snapshot. */
  watchMaxBufferedBytes?: number;
  /** Minimum interval (ms) between hub-coalesced streaming item/log updates (default `50`; `0` disables throttling). */
  streamThrottleMs?: number;
  /** TTL (ms) for hub-level create_session / send idempotency deduplication (default 15 minutes). */
  idempotencyTtlMs?: number;
  /** Minimum interval (ms) between throttled checklist progress notifications per session (default `2500`). */
  progressPushThrottleMs?: number;
  /** Bounded backoff schedule (ms) for transient DSH plugin-reload reconnect (default `[250, 500, 1000, 2000, 4000]`). */
  dshReconnectBackoffMs?: readonly number[];
  /** Optional injected Codex desktop bridge manager (tests inject mocks). */
  codexBridgeManager?: CodexBridgeManager;
  /** Optional host Cordis `Context` providing `"agentDrivers"` and `"agentSupervisor"` services. */
  cordis?: Context;
}

interface AgentRuntime {
  id: string;
  process: AgentProcess;
  startPromise: Promise<void> | null;
  startGeneration: number;
  startDshAutoStart: boolean | null;
  lastDescriptor: AgentDescriptor | null;
  /** The child's own sessions, by child session id. */
  childSessions: Map<string, Session>;
  /** Child session ids the child is known to have registered (cwd aligned) during this process. */
  aligned: Set<string>;
  /** In-flight alignment promises by child session id so concurrent cold-open calls do not race past alignment. */
  aligning: Map<string, Promise<void>>;
  /** Cordis child Fiber owning `watchSessions`, `watchAgents`, and `turnEndTimer` while running. */
  watchHandle: AgentWatchHandle | null;
  lastRefreshAt: number;
  refreshing: Promise<void> | null;
  /** Cordis child Fiber owning DSH exponential-backoff auto-reconnect attempts. */
  reconnectHandle: DshReconnectHandle | null;
}

interface SidecarOverlay {
  resolvedInteractions: Set<string>;
  byClientMsg: Map<
    string,
    {
      deviceId: string | null;
      label: string | null;
      platform: string | null;
      userId: string | null;
      userName: string | null;
    }
  >;
  byItem: Map<
    string,
    {
      device_id: string | null;
      label: string | null;
      platform?: string;
      user_id?: string;
      user_name?: string;
      at: string;
      action_id?: string;
    }
  >;
}

const SLOW_REFRESH_PAGE_LIMIT = 50;

// ── The hub ──────────────────────────────────────────────────────────────────────────────────────────────────────

export class MultiAgentAapHub implements AapHandler {
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly dataDir: string;
  private readonly logStore: LogStore | undefined;
  private readonly catalog: readonly CatalogAgent[];
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly factory: AgentHandlerFactory;
  private readonly hostCordis: Context | undefined;
  private readonly hubCtx: Context;
  private readonly detachFromHostCordis: (() => void) | undefined;
  private readonly builtinDriversFiber: Fiber | null = null;
  private readonly hubBus: HubEventBus;
  private readonly codexBridgeManager: CodexBridgeManager;
  private readonly probeBinary: ProbeBinary | undefined;
  private readonly probeTool: ProbeTool | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly resolveCaller: () => CallerIdentity | undefined;
  private readonly onSessionNotification: ((event: SessionNotificationEvent) => void) | undefined;
  private readonly onProjectsChanged: (() => void) | undefined;
  private readonly telemetry: TelemetrySink | undefined;
  private readonly now: () => number;
  private readonly refreshIntervalMs: number;
  private readonly refreshDebounceMs: number;
  private readonly turnEndRefreshDelayMs: number;
  private readonly tickIntervalMs: number;
  private readonly startupTimeoutMs: number | undefined;
  private readonly watchMaxBufferedFrames: number;
  private readonly watchMaxBufferedBytes: number;
  private readonly streamThrottleMs: number;
  private readonly dshReconnectBackoffMs: readonly number[];

  private readonly runtimes = new Map<string, AgentRuntime>();
  private readonly legacyForwardedSlotIds = new Map<string, Set<string>>();
  private readonly overlays = new Map<string, SidecarOverlay>();
  private readonly interactionIndex = new Map<string, Map<string, { item_id?: string }>>();
  private readonly lastViewJson = new Map<string, string>();
  private readonly lastSummaryViewJson = new Map<string, string>();
  private readonly lastCapsJson = new Map<string, string>();
  private readonly sessionWatchers = new Map<string, number>();
  private readonly recentlyInterrupted = new Map<string, number>();
  private readonly hiddenForks: HiddenForks<AgentRuntime>;
  private readonly lastInterruptedAtBySession = new Map<string, string>();
  private readonly lastActorBySession = new Map<string, { role: CallerRole; userId?: string }>();
  /** Per-session ISO timestamp floor for live created/forked/sent/restored sessions so stale adapter upserts never move them backwards. */
  private readonly sessionFreshnessFloor = new Map<string, string>();
  /** Refcounted newly targeted project cwds while `createSession`/`forkSession`/`runSessionAction` is in flight, so racing watch upserts insert at top. */
  private readonly pendingNewProjectCwds = new Map<string, number>();
  private readonly createSessionStageIdempotency: TtlIdempotencyCache<{
    childId: string;
    composite: string;
    session: Session;
  }>;
  private readonly createIdempotency: TtlIdempotencyCache<CreateSessionResponse>;
  private readonly sendIdempotency: TtlIdempotencyCache<SendResult>;
  private readonly progressWatcher: SessionProgressWatcher;
  private readonly interactionWatcher: SessionInteractionWatcher;
  private readonly turnSeqBySession = new Map<string, number>();

  private sleeping = false;
  private lastActivityAt: number;
  private activeWatchers = 0;
  private lastScan: AgentScanEntry[] | null = null;
  private scanInFlight: Promise<AgentScanEntry[]> | null = null;
  private started = false;
  private disposed = false;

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
    this.hiddenForks = new HiddenForks({
      stateDb: options.stateDb,
      composite: (agentId, childId) => this.composite(agentId, childId),
      agentName: (agentId) => this.agentName(agentId),
      takeIn: (rt, s) => this.applyChildSession(rt, s, { fromSnapshot: false }),
      takeOut: (agentId, childId) => this.removeSessionLocal(agentId, childId),
      log: (level, message, fields) => this.log(level, message, fields),
    });
    this.hostCordis = options.cordis;
    this.hubCtx = new Context();
    if (options.cordis && !options.cordis.fiber.isDisposed) {
      this.detachFromHostCordis = options.cordis.fiber.effect(
        () => () => this.hubCtx.fiber.dispose(),
        "multi-agent-aap-hub",
      );
    }
    this.hubBus = new HubEventBus(this.hubCtx);
    const driverDeps = {
      forkParent: (agentId: string, childId: string) => this.stateDb.getNativeForkParent(agentId, childId),
      hasInteractionReceipt: (agentId: string, childId: string, id: string) =>
        this.overlayOf(this.composite(agentId, childId)).resolvedInteractions.has(id),
      shouldAutoTitle: (agentId: string, childId: string) =>
        this.effectiveAutoTitle(agentId) === true && this.stateDb.canAutoTitleSession(this.composite(agentId, childId)),
      codexBridgeManager: this.codexBridgeManager,
    };
    const hostRegistry = this.hostCordis?.get("agentDrivers");
    if (this.hostCordis && hostRegistry) {
      this.builtinDriversFiber = this.hostCordis.use(BuiltinAgentDriversPlugin, driverDeps);
    }
    if (options.handlerFactory) {
      this.factory = options.handlerFactory;
    } else if (hostRegistry && this.builtinDriversFiber) {
      const innerFactory = hostRegistry.createHandlerFactory();
      const driversReady = this.builtinDriversFiber;
      const factory: AgentHandlerFactory = async (input) => {
        await driversReady;
        return innerFactory(input);
      };
      factory.resolveStartupTimeoutMs = async (spec, defaultMs) => {
        await driversReady;
        return innerFactory.resolveStartupTimeoutMs
          ? innerFactory.resolveStartupTimeoutMs(spec, defaultMs)
          : defaultMs;
      };
      this.factory = factory;
    } else {
      this.factory = createDefaultAgentHandlerFactory(driverDeps);
    }
    this.probeBinary = options.probeBinary;
    this.probeTool = options.probeTool;
    this.env = options.env;
    this.resolveCaller = options.resolveCaller ?? getCurrentCaller;
    this.onSessionNotification = options.onSessionNotification;
    this.onProjectsChanged = options.onProjectsChanged;
    this.telemetry = options.telemetry;
    this.now = options.now ?? Date.now;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 10 * 60_000;
    this.refreshDebounceMs = options.refreshDebounceMs ?? 2000;
    this.turnEndRefreshDelayMs = options.turnEndRefreshDelayMs ?? 2000;
    this.tickIntervalMs = options.tickIntervalMs ?? 10_000;
    this.startupTimeoutMs = options.startupTimeoutMs;
    this.watchMaxBufferedFrames = Math.max(1, options.watchMaxBufferedFrames ?? DEFAULT_WATCH_MAX_BUFFERED_FRAMES);
    this.watchMaxBufferedBytes = Math.max(1, options.watchMaxBufferedBytes ?? DEFAULT_WATCH_MAX_BUFFERED_BYTES);
    this.streamThrottleMs = Math.max(0, options.streamThrottleMs ?? DEFAULT_HUB_STREAM_THROTTLE_MS);
    this.dshReconnectBackoffMs = options.dshReconnectBackoffMs ?? DSH_RECONNECT_BACKOFF_MS;
    this.createSessionStageIdempotency = new TtlIdempotencyCache({
      ...(options.idempotencyTtlMs !== undefined ? { ttlMs: options.idempotencyTtlMs } : {}),
      maxEntries: 512,
      now: this.now,
    });
    this.createIdempotency = new TtlIdempotencyCache<CreateSessionResponse>({
      ...(options.idempotencyTtlMs !== undefined ? { ttlMs: options.idempotencyTtlMs } : {}),
      maxEntries: 512,
      now: this.now,
    });
    this.sendIdempotency = new TtlIdempotencyCache<SendResult>({
      ...(options.idempotencyTtlMs !== undefined ? { ttlMs: options.idempotencyTtlMs } : {}),
      maxEntries: 1024,
      now: this.now,
    });
    this.progressWatcher = new SessionProgressWatcher({
      cordis: this.hubCtx,
      ...(options.progressPushThrottleMs !== undefined ? { throttleMs: options.progressPushThrottleMs } : {}),
      now: this.now,
      onProgress: (composite, progress) => this.handleChecklistProgress(composite, progress),
      log: (level, message, fields) => this.log(level, message, fields),
    });
    this.interactionWatcher = new SessionInteractionWatcher({
      cordis: this.hubCtx,
      isResolved: (composite, interactionId) => this.overlayOf(composite).resolvedInteractions.has(interactionId),
      onInteraction: (composite, notif) => this.handleLiveInteraction(composite, notif),
      onPendingChanged: (composite) => this.handlePendingInteractionsChanged(composite),
      onFallbackApproval: (composite) => this.handleFallbackApproval(composite),
      log: (level, message, fields) => this.log(level, message, fields),
    });
    this.lastActivityAt = this.now();
  }

  /** Hub's internal Cordis `Context` owning background scheduler, agent watch Fibers, and event bus. */
  get cordisContext(): Context {
    return this.hubCtx;
  }

  /** Host Cordis driver registry (when mounted on a `ConnectorHost` Cordis `Context`). */
  get driverRegistry(): AgentDriverRegistryService | undefined {
    return this.hostCordis?.get("agentDrivers");
  }

  /** Host Cordis agent process supervisor (when mounted on a `ConnectorHost` Cordis `Context`). */
  get supervisor(): AgentSupervisorService | undefined {
    return this.hostCordis?.get("agentSupervisor");
  }

  /** Resolves once the built-in Cordis Agent Driver Plugins are active (immediate if standalone). */
  get builtinDriversReady(): Promise<void> {
    if (!this.builtinDriversFiber) return Promise.resolve();
    return Promise.resolve(this.builtinDriversFiber).then(() => undefined);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** Start every enabled (and installed, or custom-configured) agent in the background and the timers. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.lastActivityAt = this.now();
    this.codexBridgeManager.recoverStaleBackup();
    this.pruneAutoScratchProjects();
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
    const enabledIds = this.enabledAgentIds();
    if (enabledIds.length === 0) return;
    const scan = await this.scan(false).catch(() => this.lastScan ?? []);
    if (this.disposed) return;
    const byId = new Map(scan.map((entry) => [entry.agent_id, entry]));
    for (const id of enabledIds) {
      const scanEntry = byId.get(id);
      const custom = this.customAgent(id);
      const config = this.stateDb.getAgentConfig(id);
      // Do not spawn uninstalled built-in agents (e.g. legacy stale `amp.enabled = 1` on Windows
      // would otherwise run `npx -y amp-acp` and fail with "ACP connection is closed" on every boot).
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
    this.progressWatcher.dispose();
    this.interactionWatcher.dispose();
    await Promise.all(
      [...this.runtimes.values()].map(async (rt) => {
        this.cancelDshReconnect(rt);
        this.invalidateInFlightStart(rt);
        rt.watchHandle?.dispose();
        rt.watchHandle = null;
        await rt.process.stop().catch(noop);
      }),
    );
    this.detachFromHostCordis?.();
    await this.hubCtx.fiber.dispose().catch(noop);
    await this.builtinDriversFiber?.dispose().catch(noop);
    // Note: Codex Desktop Bridge runs as an independent persistent background service
    // (installed/uninstalled explicitly by the user), so Connector shutdown never stops it
    // or modifies ~/.codex/config.toml.
  }

  private log(level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>): void {
    this.logStore?.log(level, "agents", message, fields);
  }

  // ── Agent registry ─────────────────────────────────────────────────────────────────────────────────────────────

  private customAgent(agentId: string): CustomAgentRecord | null {
    // Built-in catalog entries take precedence if a legacy `custom_agents` row collides with a newer built-in ID.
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

  private runtimeFor(agentId: string): AgentRuntime {
    let rt = this.runtimes.get(agentId);
    if (rt) return rt;
    const process = new AgentProcess({
      agentId,
      title: this.agentName(agentId),
      factory: this.factory,
      defaultCwd: this.defaultCwd(),
      logStore: this.logStore,
      ...(this.supervisor ? { supervisor: this.supervisor } : {}),
      ...(this.startupTimeoutMs !== undefined ? { startupTimeoutMs: this.startupTimeoutMs } : {}),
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
      watchHandle: null,
      lastRefreshAt: 0,
      refreshing: null,
      reconnectHandle: null,
    };
    const created = rt;
    process.onChange((p, prev) => this.onProcessChange(created, p, prev));
    this.runtimes.set(agentId, rt);
    return rt;
  }

  private defaultCwd(): string {
    return this.stateDb.getSettings().defaultCwd ?? os.homedir();
  }

  /** Root directory under AA's user directory where no-project temporary conversations get their cwd. */
  scratchRootDir(): string {
    return resolveScratchWorkspacesDir(this.dataDir);
  }

  private ensureScratchRootDir(): string {
    const dir = this.scratchRootDir();
    ensureSecureDirSync(dir);
    return dir;
  }

  /** Built-in default temporary conversation subdirectories for an agent (`[]` for custom agents). */
  defaultScratchDirs(agentId: string): string[] {
    return defaultScratchDirsForAgent(this.catalog, agentId);
  }

  /** Effective temporary conversation subdirectories for an agent (custom override or built-in defaults). */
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

  /** Antigravity only: effective app data dir for newly created conversations (`null` for other agents). */
  effectiveAgyAppDataDir(agentId: string): AgyAppDataDir | null {
    if (agentId !== "antigravity") return null;
    return this.stateDb.getAgentConfig(agentId)?.agyAppDataDir ?? "antigravity-cli";
  }

  /** Antigravity only: effective transport (`"acp"` default, or `"native"` Connect RPC). */
  effectiveAgyTransport(agentId: string): "acp" | "native" | undefined {
    if (agentId !== "antigravity") return undefined;
    const cfg = this.stateDb.getAgentConfig(agentId);
    const mergedEnv = { ...(this.env ?? process.env), ...(cfg?.env ?? {}) };
    return resolveAgyTransport(mergedEnv, cfg?.agyTransport);
  }

  /** Codex only: whether experimental local Go desktop bridge integration is enabled. */
  effectiveCodexDesktopBridge(agentId: string): boolean | undefined {
    if (agentId !== "codex") return undefined;
    return this.stateDb.getAgentConfig(agentId)?.codexDesktopBridge === true;
  }

  getCodexBridgeManager(): CodexBridgeManager {
    return this.codexBridgeManager;
  }

  /** Effective merged env for an agent (used for desktop bridge / sidecar status probes). */
  effectiveAgentEnv(agentId: string): NodeJS.ProcessEnv {
    const cfg = this.stateDb.getAgentConfig(agentId);
    return { ...(this.env ?? process.env), ...(cfg?.env ?? {}) };
  }

  /** Apply a newly persisted `agyAppDataDir` to a running Antigravity adapter live without restarting it. */
  applyAgyAppDataDir(agentId: string): void {
    const dir = this.effectiveAgyAppDataDir(agentId);
    if (!dir) return;
    const rt = this.runtimes.get(agentId);
    if (rt && rt.process.status === "running") {
      rt.process.setCreateAppDataDir(dir);
    }
  }

  /**
   * Resolves a raw `cwd` into the single canonical project path it belongs to, or `null` when it is temporary/scratch.
   * Agent worktrees (`<repo>/.claude/worktrees/<name>`) resolve to their parent `<repo>`, while OS temp directories,
   * AA scratch workspaces, and agent scratch folders resolve to `null`.
   */
  resolveProjectCwd(agentId: string, cwd: string): string | null {
    return resolveCanonicalProjectCwd(cwd, {
      scratchRoot: this.scratchRootDir(),
      agentScratchDirs: this.effectiveScratchDirs(agentId),
    });
  }

  /** True if `cwd` itself should never be registered as a project (scratch workspace, temp dir, or worktree leaf). */
  isScratchCwd(agentId: string, cwd: string): boolean {
    const trimmed = cwd.trim();
    if (!trimmed) return true;
    if (isWorktreeCwd(trimmed)) return true;
    return this.resolveProjectCwd(agentId, trimmed) === null;
  }

  /**
   * Directories that only ever hold throwaway checkouts — OS temp directories and agent worktrees such as
   * `<repo>/.claude/worktrees/<name>` — so auto-discovered project rows pointing directly at them are pruned.
   */
  private isThrowawayCwd(cwd: string): boolean {
    return isTempCwd(cwd) || isWorktreeCwd(cwd);
  }

  /** Prune auto-discovered (`manual = 0`, `pinned = 0`) project rows whose cwd sits inside any scratch directory. */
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
        isPathWithinDir(cwd, scratchRoot) || this.isThrowawayCwd(cwd) || dirs.some((dir) => isPathWithinDir(cwd, dir)),
    );
  }

  /** Emit a runtime update on `aa.v3.Agents/watch` when non-process settings (such as `scratch_dirs`) change. */
  notifyAgentChanged(agentId: string): void {
    this.hubBus.emit("runtime", agentId);
  }

  private resolveExplicitCwd(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const expanded = trimmed.replace(/^~(?=$|[\\/])/u, () => os.homedir());
    return canonicalizePath(expanded);
  }

  /** Returns the latest live AAP descriptor cached for a running agent (never spawns). */
  lastDescriptor(agentId: string): AgentDescriptor | undefined {
    return this.runtimes.get(agentId)?.lastDescriptor ?? undefined;
  }

  /** Enabled agents' runtime information (for `aa.v3.Agents/list`). */
  listRuntimeInfo(): AgentRuntimeInfo[] {
    return this.knownAgentIds().map((id) => this.runtimeInfo(id));
  }

  runtimeInfo(agentId: string): AgentRuntimeInfo {
    const custom = this.customAgent(agentId);
    const enabled = this.isEnabled(agentId);
    const rt = this.runtimes.get(agentId);
    const processStatus = rt?.process.status ?? "disabled";
    // Enabled and launched, but the process has not started yet (resolving how to launch it): report the start.
    const starting = enabled && processStatus !== "running" && rt?.startPromise != null;
    return {
      agent_id: agentId,
      name: this.agentName(agentId),
      kind: custom ? "custom" : "builtin",
      protocol: this.agentProtocol(agentId),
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

  // ── Scan & launch ──────────────────────────────────────────────────────────────────────────────────────────────

  async scan(forceRefresh = false): Promise<AgentScanEntry[]> {
    if (!forceRefresh && this.scanInFlight) {
      return this.scanInFlight;
    }
    const commandOverrides = new Map<string, string>();
    const agentConfigs = new Map<string, Pick<AgentConfigRecord, "command" | "args" | "env">>();
    for (const agent of this.catalog) {
      const cfg = this.stateDb.getAgentConfig(agent.id);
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
      catalog: this.catalog,
      customAgents: this.customAgents(),
      cacheDb: this.cacheDb,
      forceRefresh,
      ...(commandOverrides.size > 0 ? { commandOverrides } : {}),
      ...(agentConfigs.size > 0 ? { agentConfigs } : {}),
      ...(runningAgents.size > 0 ? { runningAgents } : {}),
      ...(this.env ? { env: this.env } : {}),
      ...(this.probeBinary ? { probeBinary: this.probeBinary } : {}),
      ...(this.probeTool ? { probeTool: this.probeTool } : {}),
      now: this.now,
    }).then((entries) => {
      this.lastScan = entries;
      this.telemetry?.recordInstalledAgents(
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
    return !this.customAgent(agentId) && findCatalogAgent(this.catalog, agentId)?.native === "dsh";
  }

  private cancelDshReconnect(rt: AgentRuntime): void {
    rt.reconnectHandle?.dispose();
    rt.reconnectHandle = null;
  }

  private invalidateInFlightStart(rt: AgentRuntime): void {
    rt.startGeneration += 1;
    rt.startPromise = null;
    rt.startDshAutoStart = null;
  }

  private scheduleDshAutoReconnect(rt: AgentRuntime): void {
    this.cancelDshReconnect(rt);
    if (this.dshReconnectBackoffMs.length === 0 || this.disposed) return;
    rt.reconnectHandle = new DshReconnectHandle(this.hubCtx, {
      agentId: rt.id,
      backoffMs: this.dshReconnectBackoffMs,
      canAttempt: () =>
        !this.disposed &&
        !this.sleeping &&
        this.runtimes.get(rt.id) === rt &&
        this.isEnabled(rt.id) &&
        rt.process.status !== "running" &&
        rt.startPromise === null,
      attemptReconnect: () => this.startAgent(rt, { dshAutoStart: false }),
      onReconnected: (attempt) => {
        if (!this.disposed && this.runtimes.get(rt.id) === rt) {
          this.log("info", "DSH auto-reconnected after transient disconnect", {
            agent_id: rt.id,
            attempt,
          });
        }
      },
    });
  }

  async resolveSpec(agentId: string): Promise<AgentLaunchResolution> {
    let scan = await this.scan(false).catch(() => this.lastScan ?? []);
    const config: AgentConfigRecord | null = this.stateDb.getAgentConfig(agentId);
    let scanEntry = scan.find((e) => e.agent_id === agentId);

    // When cached scan says DSH is not installed (e.g. scanned during a transient plugin reload window),
    // perform a single fresh DSH discovery probe with the agent's effective args/env before failing.
    if (this.isNativeDshAgent(agentId) && scanEntry?.installed === false && !config?.command) {
      if (this.probeBinary) {
        scan = await this.scan(true).catch(() => scan);
        scanEntry = scan.find((e) => e.agent_id === agentId);
      } else {
        const fresh = await probeDshBridgeInstallation({
          ...(this.env ? { env: this.env } : {}),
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
            this.cacheDb.setAgentsScan([{ agentId, data: updated }]);
          } catch {
            // Best-effort cache refresh.
          }
        }
      }
    }

    const providerEnv =
      this.agentConfig?.activeLaunchEnv(agentId) ?? this.ccSwitch?.activeLaunchEnv(agentId);
    return resolveAgentLaunchSpec({
      agentId,
      catalog: this.catalog,
      config,
      custom: this.customAgent(agentId),
      program: scanEntry?.program ?? null,
      ...(scanEntry ? { installed: scanEntry.installed } : {}),
      ...(providerEnv ? { providerEnv } : {}),
    });
  }

  private startAgent(rt: AgentRuntime, options?: { dshAutoStart?: boolean }): Promise<void> {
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
      this.isEnabled(rt.id);

    const promise = (async () => {
      try {
        if (supersedingBackgroundReconnect) {
          // Abort any in-flight `dshAutoStart: false` process startup before launching freshly with `dshAutoStart: true`.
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
          // A program that is not on this device is the reader's to fix (install it), not a fault to retry.
          if (/has no command to start|is not installed on this device/.test(resolved.error)) {
            throw new AapError("not_found", resolved.error, { retryable: false, details: { reason: "agent_not_installed" } });
          }
          throw new AapError("internal", resolved.error, { retryable: false });
        }
        rt.process.title = this.agentName(rt.id);
        // Do NOT cache or seed AAP `selections` in the upper-layer Connector host:
        // each AAP adapter owns its own live probing/caching so stale session values never poison startup.
        await rt.process.start(
          resolved.spec,
          options?.dshAutoStart !== undefined
            ? { dshAutoStart: options.dshAutoStart }
            : resolved.spec.native === "dsh"
              ? { dshAutoStart: true }
              : undefined,
        );
        if (this.disposed || this.runtimes.get(rt.id) !== rt || !this.isEnabled(rt.id)) {
          await rt.process.stop().catch(noop);
          throw new AapError("cancelled", `Agent ${rt.id} was disabled or disposed while starting`);
        }
        if (rt.startGeneration !== gen) {
          throw new AapError("cancelled", `Agent ${rt.id} start was superseded while starting`);
        }
        const liveAgyDir = this.effectiveAgyAppDataDir(rt.id);
        if (liveAgyDir) {
          rt.process.setCreateAppDataDir(liveAgyDir);
        }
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
        rt.startDshAutoStart = null;
      }
    });
    rt.startPromise = promise;
    return promise;
  }

  /** The agent's runtime with a running process: wakes a sleeping device and (re)starts the agent when needed. */
  private async ensureRunning(agentId: string): Promise<AgentRuntime> {
    if (!this.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`, { details: { reason: "unknown_agent" } });
    if (!this.isEnabled(agentId)) {
      throw new AapError("not_found", `Agent ${agentId} is not enabled on this device`, { details: { reason: "agent_disabled" } });
    }
    const rt = this.runtimeFor(agentId);
    if (this.sleeping && this.isWakeCaller()) this.wake();
    if (rt.process.status !== "running") {
      try {
        await this.startAgent(rt);
      } catch (err) {
        if (err instanceof AapError) throw err;
        throw new AapError("internal", `${this.agentName(agentId)} is not available: ${errMessage(err)}`, { retryable: true });
      }
    }
    return rt;
  }

  /**
   * Run a call that opens a conversation. An agent that wants signing in says `unauthenticated`; clients need to know
   * how to sign in (`agent_auth_required` with the ways on offer), not just that it failed.
   */
  private async needingAuth<T>(rt: AgentRuntime, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof AapError) || err.code !== "unauthenticated") throw err;
      throw new AapError("unauthenticated", err.message, {
        retryable: false,
        details: { ...(err.details ?? {}), reason: "agent_auth_required", agent_message: err.message, auth_methods: this.signInMethods(rt) },
      });
    }
  }

  /** The ways to sign in to an agent: what it offers itself, plus its own login program in a terminal. */
  private signInMethods(rt: AgentRuntime): { id: string; name: string; description?: string; kind: "agent" | "terminal" }[] {
    const own = (rt.lastDescriptor?.auth.methods ?? []).map((m) => ({
      id: m.id,
      name: m.label,
      ...("description" in m && m.description ? { description: m.description } : {}),
      kind: "agent" as const,
    }));
    const login = findCatalogAgent(this.catalog, rt.id)?.login;
    if (!login) return own;
    return [...own, { id: "aa:program", name: [this.agentName(rt.id), ...login].join(" "), kind: "terminal" as const }];
  }

  private handlerOf(rt: AgentRuntime): AapHandler {
    const handler = rt.process.handler;
    if (!handler) throw new AapError("internal", `${this.agentName(rt.id)} is not running`, { retryable: true });
    return handler;
  }

  // ── Activity, idle sleep, wake ─────────────────────────────────────────────────────────────────────────────────

  private isWakeCaller(): boolean {
    return this.resolveCaller()?.kind !== "control_plane";
  }

  /** Client activity: keeps agents awake and wakes sleeping ones. Control-plane callers do nothing. */
  private touch(): boolean {
    if (!this.isWakeCaller()) return false;
    this.lastActivityAt = this.now();
    if (this.sleeping) this.wake();
    return true;
  }

  isSleeping(): boolean {
    return this.sleeping;
  }

  /** A client of `aa.v3.Agents` called: that is client activity (the service already refused control-plane callers). */
  noteActivity(): void {
    this.lastActivityAt = this.now();
    if (this.sleeping) this.wake();
  }

  /** Whoever changed something about an agent (status, settings, enabled): `listener(agentId)`. */
  subscribeRuntime(listener: (agentId: string) => void): () => void {
    return this.hubBus.on("runtime", listener);
  }

  /** The last scan, without scanning. */
  lastScanEntries(): AgentScanEntry[] {
    return this.lastScan ?? [];
  }

  /** Make sure the agent is running (waking the device when needed); rejects with why it cannot be. */
  async ensureStarted(agentId: string): Promise<void> {
    await this.ensureRunning(agentId);
  }

  private wake(): void {
    if (!this.sleeping) return;
    this.sleeping = false;
    this.log("info", "waking agents");
    for (const id of this.enabledAgentIds()) {
      const rt = this.runtimeFor(id);
      void this.startAgent(rt).catch(noop);
      this.broadcastAgent(rt);
    }
  }

  private runningTurns(): number {
    let n = 0;
    for (const rt of this.runtimes.values()) {
      for (const s of rt.childSessions.values()) if (s.status === "running" || s.status === "waiting_interaction") n++;
    }
    return n;
  }

  /** Lightweight in-memory summary for Presence reports; never wakes sleeping agents. */
  getPresenceSummary(): { runtimes: string[]; active_sessions: number; pending_approvals: number } {
    const runtimes = this.enabledAgentIds();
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

  /** Sleep the agents when idle long enough. Returns whether it did. Called by the timer; tests call it directly. */
  idleTick(): boolean {
    if (this.sleeping || this.disposed) return false;
    const seconds = this.stateDb.getSettings().idleSleepSeconds;
    if (seconds === null || seconds <= 0) return false;
    if (this.activeWatchers > 0 || this.runningTurns() > 0) return false;
    const running = [...this.runtimes.values()].filter((rt) => rt.process.status === "running" || rt.process.status === "starting");
    if (running.length === 0) return false;
    if (this.now() - this.lastActivityAt < seconds * 1000) return false;
    this.sleeping = true;
    this.log("info", "idle: stopping agent processes", { idle_seconds: seconds });
    for (const rt of this.runtimes.values()) {
      this.cancelDshReconnect(rt);
      this.invalidateInFlightStart(rt);
    }
    for (const rt of running) {
      void rt.process.stop().catch(noop);
    }
    return true;
  }

  /** Refresh the session lists of RUNNING agents that are due. Never wakes anything. */
  refreshTick(): void {
    if (this.sleeping || this.disposed) return;
    for (const rt of this.runtimes.values()) {
      if (rt.process.status !== "running") continue;
      if (this.now() - rt.lastRefreshAt < this.refreshIntervalMs) continue;
      void this.refreshRuntime(rt, { force: true }).catch((err) => this.log("warn", "periodic refresh failed", { agent_id: rt.id, error: errMessage(err) }));
    }
  }

  // ── Process events ─────────────────────────────────────────────────────────────────────────────────────────────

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
        this.isEnabled(rt.id) &&
        !this.disposed &&
        !this.sleeping
      ) {
        this.scheduleDshAutoReconnect(rt);
      }
    }
    if (p.status === "error" || p.status === "disabled") {
      if (rt.childSessions.size > 0) rt.childSessions.clear();
    }
    this.broadcastAgent(rt);
  }

  private onProcessDown(rt: AgentRuntime): void {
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
      try {
        const { agents } = await handler.getAgents({}, {});
        if (this.disposed || this.runtimes.get(rt.id) !== rt) return;
        const own = agents.find((a) => a.id === rt.id) ?? agents[0];
        if (own) {
          rt.lastDescriptor = { ...own, id: rt.id };
          this.persistCaps(rt, {});
          this.broadcastAgent(rt);
        }
      } catch (err) {
        this.log("warn", "could not read agent descriptor", { agent_id: rt.id, error: errMessage(err) });
      }
      if (this.disposed || this.runtimes.get(rt.id) !== rt) return;
      await this.refreshRuntime(rt, { force: true }).catch((err) =>
        this.log("warn", "initial session refresh failed", { agent_id: rt.id, error: errMessage(err) }),
      );
    })();
  }

  /** The hub's own long-lived subscriptions to a child (Cordis child Fiber; never counts as activity). */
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
        void this.refreshRuntime(rt, { force: true }).catch(noop);
      },
      onLog: (level, message, fields) => this.log(level, message, fields),
    });
  }

  private onChildSessionsEvent(rt: AgentRuntime, ev: SessionsWatchEvent): void {
    if (ev.type === "sessions_snapshot") {
      const visible = ev.sessions.filter((s) => !this.hiddenForks.hides(rt, s));
      const next = new Map(visible.map((s) => [s.id, s] as const));
      for (const id of [...rt.childSessions.keys()]) if (!next.has(id)) rt.childSessions.delete(id);
      for (const s of visible) this.applyChildSession(rt, s, { fromSnapshot: true });
    } else if (ev.type === "session_upsert") {
      if (this.hiddenForks.hides(rt, ev.session)) return;
      this.applyChildSession(rt, ev.session, { fromSnapshot: false });
    } else if (ev.type === "session_deleted") {
      if (this.hiddenForks.ignoresDeletion(rt, ev.session_id)) return;
      const composite = this.composite(rt.id, ev.session_id);
      this.progressWatcher.untrack(composite);
      this.interactionWatcher.removeSession(composite);
      this.turnSeqBySession.delete(composite);
      rt.childSessions.delete(ev.session_id);
      this.removeSessionLocal(rt.id, ev.session_id);
    }
  }

  private turnSeqOf(composite: string): number {
    let seq = this.turnSeqBySession.get(composite);
    if (seq === undefined) {
      seq = 1;
      this.turnSeqBySession.set(composite, seq);
    }
    return seq;
  }

  private bumpTurnSeq(composite: string): number {
    const next = (this.turnSeqBySession.get(composite) ?? 0) + 1;
    this.turnSeqBySession.set(composite, next);
    if (this.turnSeqBySession.size > 1000) {
      const oldest = this.turnSeqBySession.keys().next().value;
      if (oldest !== undefined) this.turnSeqBySession.delete(oldest);
    }
    return next;
  }

  private seedForkedInteractionHistory(agentId: string, childId: string, forkedFromChildId?: string): void {
    const parentChildId = forkedFromChildId ?? this.stateDb.getNativeForkParent(agentId, childId);
    if (!parentChildId) return;
    const childComposite = this.composite(agentId, childId);
    const parentComposite = this.composite(agentId, parentChildId);
    const parentIds = new Set<string>(this.interactionWatcher.getKnownInteractionIds(parentComposite));
    const parentIndexed = this.interactionIndex.get(parentComposite);
    if (parentIndexed) {
      for (const id of parentIndexed.keys()) parentIds.add(id);
    }
    for (const id of this.overlayOf(parentComposite).resolvedInteractions) {
      parentIds.add(id);
    }
    if (parentIds.size > 0) {
      this.interactionWatcher.seedKnownInteractions(childComposite, parentIds);
    }
  }

  private lookupLiveChildSession(composite: string): { rt: AgentRuntime; s: Session } | null {
    const idx = composite.indexOf(":");
    if (idx <= 0 || idx === composite.length - 1) return null;
    const rt = this.runtimes.get(composite.slice(0, idx));
    const s = rt?.childSessions.get(composite.slice(idx + 1));
    if (!rt || !s) return null;
    return { rt, s };
  }

  private handleChecklistProgress(composite: string, progress: ChecklistProgressSnapshot): void {
    if (!this.onSessionNotification || this.recentlyInterrupted.has(composite)) return;
    const found = this.lookupLiveChildSession(composite);
    if (!found) return;
    const { rt, s } = found;
    if (s.status !== "running" && s.status !== "waiting_interaction") return;
    this.emitSessionNotification(rt, s, "progress", { progress });
  }

  private handleLiveInteraction(composite: string, notif: InteractionNotification): void {
    if (!this.onSessionNotification || this.recentlyInterrupted.has(composite)) return;
    const found = this.lookupLiveChildSession(composite);
    if (!found) return;
    const { rt, s } = found;
    this.emitSessionNotification(rt, s, notif.eventType, {
      eventId: `int:${composite}:${notif.interaction.id}`,
      interactionId: notif.interaction.id,
      interactionRole: notif.interaction.role,
      blocking: notif.interaction.blocking !== false,
      interactionTitle: notif.interaction.title,
    });
  }

  private handleFallbackApproval(composite: string): void {
    if (!this.onSessionNotification || this.recentlyInterrupted.has(composite)) return;
    const found = this.lookupLiveChildSession(composite);
    if (!found) return;
    const { rt, s } = found;
    if (s.status !== "waiting_interaction") return;
    const turnSeq = this.turnSeqOf(composite);
    this.emitSessionNotification(rt, s, "approval", {
      turnKey: String(turnSeq),
      eventId: `turn:${composite}:${turnSeq}:approval`,
      blocking: true,
    });
  }

  private handlePendingInteractionsChanged(composite: string): void {
    const found = this.lookupLiveChildSession(composite);
    if (!found) return;
    this.broadcastSession(found.rt.id, found.s);
  }

  private emitSessionNotification(
    rt: AgentRuntime,
    s: Session,
    eventType: SessionPushEventType,
    extra?: {
      progress?: ChecklistProgressSnapshot;
      turnKey?: string;
      eventId?: string;
      interactionId?: string;
      interactionRole?: string;
      blocking?: boolean;
      interactionTitle?: string;
    },
  ): void {
    if (!this.onSessionNotification) return;
    const composite = this.composite(rt.id, s.id);
    const agentName = rt.lastDescriptor?.title?.trim() || this.agentName(rt.id);
    const title = s.title?.trim() || agentName;
    const activeWatchers = this.sessionWatchers.get(composite) ?? 0;
    const actor = this.resolveSessionActor(composite);
    const turnKey = extra?.turnKey ?? String(this.turnSeqOf(composite));
    const eventId =
      extra?.eventId ??
      (eventType === "progress" ? undefined : `turn:${composite}:${turnKey}:${eventType}`);
    const progress = extra?.progress;
    try {
      this.onSessionNotification({
        eventType,
        sessionId: composite,
        agentId: rt.id,
        agentName,
        title,
        activeWatchers,
        turnKey,
        ...(eventId ? { eventId } : {}),
        ...(extra?.interactionId ? { interactionId: extra.interactionId } : {}),
        ...(extra?.interactionRole ? { interactionRole: extra.interactionRole } : {}),
        ...(extra?.blocking !== undefined ? { blocking: extra.blocking } : {}),
        ...(extra?.interactionTitle ? { interactionTitle: extra.interactionTitle } : {}),
        ...(actor ? { actorRole: actor.role, ...(actor.userId ? { actorUserId: actor.userId } : {}) } : {}),
        ...(progress
          ? {
              todoDone: progress.todoDone,
              todoTotal: progress.todoTotal,
              ...(progress.detail ? { detail: progress.detail } : {}),
            }
          : {}),
      });
    } catch {
      // notification hooks must never disrupt the session hub
    }
  }

  private applyChildSession(rt: AgentRuntime, s: Session, opts?: { fromSnapshot?: boolean }): void {
    const before = rt.childSessions.get(s.id);
    rt.childSessions.set(s.id, s);
    const composite = this.composite(rt.id, s.id);
    this.seedForkedInteractionHistory(rt.id, s.id, s.forked_from?.session_id);
    const wasActive = before?.status === "running" || before?.status === "waiting_interaction";
    const isActive = s.status === "running" || s.status === "waiting_interaction";
    if (isActive) {
      if (this.onSessionNotification && rt.process.handler) {
        if ((this.sessionWatchers.get(composite) ?? 0) === 0) {
          this.interactionWatcher.track(composite, rt.id, s.id, rt.process.handler);
        }
        this.progressWatcher.track(composite, rt.id, s.id, rt.process.handler, {
          suppressInitialSnapshot: Boolean(opts?.fromSnapshot),
        });
      }
    } else {
      this.progressWatcher.untrack(composite);
      this.interactionWatcher.clearSession(composite);
    }
    if (!wasActive && isActive) {
      // A brand-new turn started (via AA or native CLI) — bump turn sequence and clear any previous manual-interrupt guard.
      const turnSeq = this.bumpTurnSeq(composite);
      this.lastInterruptedAtBySession.delete(composite);
      this.recentlyInterrupted.delete(composite);
      if (!opts?.fromSnapshot) {
        this.emitSessionNotification(rt, s, "started", {
          turnKey: String(turnSeq),
          eventId: `turn:${composite}:${turnSeq}:started`,
        });
      }
    } else if (s.status === "running" && before?.status === "waiting_interaction") {
      this.interactionWatcher.onResumedRunning(composite);
    }
    const interruptedAt = this.recentlyInterrupted.get(composite);
    const wasRecentlyInterrupted = interruptedAt !== undefined && this.now() - interruptedAt < 15_000;
    this.persistChildSession(rt.id, s);
    if (wasActive && !isActive) {
      if (interruptedAt !== undefined) {
        this.recentlyInterrupted.delete(composite);
      }
      if (!wasRecentlyInterrupted && (this.sessionWatchers.get(composite) ?? 0) === 0) {
        this.stateDb.updateSessionMeta(composite, { unread: true });
      }
      this.scheduleTurnEndRefresh(rt);
    }
    if (!opts?.fromSnapshot) {
      const turnSeq = this.turnSeqOf(composite);
      if (s.status === "waiting_interaction" && before?.status !== "waiting_interaction") {
        this.interactionWatcher.onWaitingInteractionStatus(composite);
      } else if (wasActive && !isActive && wasRecentlyInterrupted) {
        // Cross-device manual interrupt: silently dismiss iOS Live Activity without sending alert banners.
        this.emitSessionNotification(rt, s, "interrupted", {
          turnKey: String(turnSeq),
          eventId: `turn:${composite}:${turnSeq}:interrupted`,
        });
      } else if (s.status === "error" && before?.status !== "error") {
        if (!wasRecentlyInterrupted) {
          this.emitSessionNotification(rt, s, "error", {
            turnKey: String(turnSeq),
            eventId: `turn:${composite}:${turnSeq}:error`,
          });
        }
      } else if (wasActive && s.status === "idle") {
        if (!wasRecentlyInterrupted) {
          this.emitSessionNotification(rt, s, "activity", {
            turnKey: String(turnSeq),
            eventId: `turn:${composite}:${turnSeq}:activity`,
          });
        }
      }
    }
    this.broadcastSession(rt.id, s);
  }

  private scheduleTurnEndRefresh(rt: AgentRuntime): void {
    if (this.disposed) return;
    rt.watchHandle?.scheduleTurnEndRefresh();
  }

  // ── Ids ────────────────────────────────────────────────────────────────────────────────────────────────────────

  composite(agentId: string, childId: string): string {
    return `${agentId}:${childId}`;
  }

  /** Split on the FIRST ':' (child ids may contain more). */
  parseSessionId(composite: string): { agentId: string; childId: string } {
    const idx = composite.indexOf(":");
    if (idx <= 0 || idx === composite.length - 1) throw new AapError("not_found", `Session not found: ${composite}`);
    const agentId = composite.slice(0, idx);
    const childId = composite.slice(idx + 1);
    if (!this.isKnownAgent(agentId)) throw new AapError("not_found", `Session not found: ${composite} (unknown agent ${agentId})`);
    return { agentId, childId };
  }

  // ── Persistence of what the child tells ────────────────────────────────────────────────────────────────────────

  private normalizeSessionTimestamps(s: Session, floorIso?: string): Session {
    const nowStr = new Date(this.now()).toISOString();
    const rawCreated = s.created_at?.trim() || undefined;
    const rawUpdated = s.updated_at?.trim() || undefined;
    let updatedAt = rawUpdated ?? rawCreated ?? floorIso ?? nowStr;
    if (floorIso && updatedAt < floorIso) updatedAt = floorIso;
    let createdAt = rawCreated ?? updatedAt;
    if (createdAt > updatedAt) createdAt = updatedAt;
    if (createdAt === s.created_at && updatedAt === s.updated_at) return s;
    return { ...s, created_at: createdAt, updated_at: updatedAt };
  }

  private beginPendingNewProjectCreate(agentId: string, hintCwd?: string): {
    preExistingProjectCwds: Set<string>;
    release: () => void;
  } {
    const preExistingProjectCwds = new Set(this.stateDb.listProjects({ includeArchived: true }).map((p) => p.cwd));
    const projectCwd = hintCwd ? this.resolveProjectCwd(agentId, hintCwd) : null;
    const trackedCwd = projectCwd && !preExistingProjectCwds.has(projectCwd) ? projectCwd : null;
    if (trackedCwd) {
      this.pendingNewProjectCwds.set(trackedCwd, (this.pendingNewProjectCwds.get(trackedCwd) ?? 0) + 1);
    }
    let released = false;
    return {
      preExistingProjectCwds,
      release: () => {
        if (released || !trackedCwd) return;
        released = true;
        const next = (this.pendingNewProjectCwds.get(trackedCwd) ?? 1) - 1;
        if (next <= 0) this.pendingNewProjectCwds.delete(trackedCwd);
        else this.pendingNewProjectCwds.set(trackedCwd, next);
      },
    };
  }

  private persistChildSession(
    agentId: string,
    raw: Session,
    batch = false,
    opts?: { insertAt?: "start" | "end"; promoteAutoProject?: boolean },
  ): void {
    const composite = this.composite(agentId, raw.id);
    const floor = this.sessionFreshnessFloor.get(composite);
    const s = this.normalizeSessionTimestamps(raw, floor);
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
        const shouldInsertTop = opts?.insertAt === "start" || this.pendingNewProjectCwds.has(projectCwd);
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
      // Upper-layer Connector never caches `selections` across sessions or restarts; adapters own their catalogs.
      selections: [],
    };
    this.cacheDb.setAgentCaps(rt.id, next, rt.process.fingerprint);
    this.lastCapsJson.set(rt.id, JSON.stringify({ commands: next.commands }));
  }

  /**
   * Learn session capabilities and slash commands passively from hydrated sessions or live updates.
   * Selections are intentionally NOT cached here so single-session overrides never leak into future sessions.
   */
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

  /** Called by `aa.v3.Agents` when a setting or live provider config changed: caps cache and scan are stale, launch settings may need a restart. */
  async onAgentSettingsChanged(
    agentId: string,
    options: { restartIfRunning?: boolean; force?: boolean } = {},
  ): Promise<{ restart_required: boolean; restarted: boolean }> {
    this.cacheDb.invalidateAgentCaps(agentId);
    this.lastCapsJson.delete(agentId);
    this.cacheDb.invalidateAgentsScan();
    this.lastScan = null;
    const rt = this.runtimes.get(agentId);
    if (!rt || rt.process.status !== "running") return { restart_required: false, restarted: false };
    const resolved = await this.resolveSpec(agentId);
    const changed = options.force === true || !resolved.ok || resolved.spec.fingerprint !== rt.process.fingerprint;
    if (!changed) {
      if (resolved.ok) {
        await rt.process.updateSpec(resolved.spec).catch(noop);
      }
      return { restart_required: false, restarted: false };
    }
    if (options.restartIfRunning) {
      await this.restartAgent(agentId);
      return { restart_required: false, restarted: true };
    }
    rt.process.markRestartRequired();
    return { restart_required: true, restarted: false };
  }

  invalidateSubscriptionUsage(agentId: string): void {
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }

  // ── Enable / disable / restart ─────────────────────────────────────────────────────────────────────────────────

  private setEnabledFlag(agentId: string, enabled: boolean): void {
    const c = this.customAgent(agentId);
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
      this.notifySessionMetaChanged(meta.id);
    }
  }

  async enableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`);
    this.setEnabledFlag(agentId, true);
    this.lastActivityAt = this.now();
    this.sleeping = false;
    const rt = this.runtimeFor(agentId);
    this.broadcastAgent(rt);
    this.emitStoredSessionsForAgent(agentId);
    await this.startAgent(rt).catch(noop);
    return this.runtimeInfo(agentId);
  }

  /**
   * Enable now and start in the background: resolves as soon as the flag is saved and the start is under way, so a
   * client's switch answers at once (`starting` until the process runs or fails; `last_error` says why).
   */
  async enableAgentSoon(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`);
    this.setEnabledFlag(agentId, true);
    this.lastActivityAt = this.now();
    this.sleeping = false;
    const rt = this.runtimeFor(agentId);
    void this.startAgent(rt).catch((err: unknown) => {
      // The process records the failure itself (`last_error`); the log and a broadcast make it visible either way.
      this.log("warn", "agent did not start", { agent_id: agentId, error: errMessage(err) });
      this.broadcastAgent(rt);
    });
    this.broadcastAgent(rt);
    this.emitStoredSessionsForAgent(agentId);
    return this.runtimeInfo(agentId);
  }

  /** Disable: stop the process, clear the cached session list, tell the watchers its sessions are gone. */
  async disableAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`);
    this.setEnabledFlag(agentId, false);
    await this.dropRuntime(agentId);
    return this.runtimeInfo(agentId);
  }

  /** The agent is gone (disabled, or a custom agent removed): process stopped, caches cleared, watchers told. */
  async dropRuntime(agentId: string): Promise<void> {
    const rt = this.runtimes.get(agentId);
    const known = this.stateDb.listSessionsMeta({ agentId });
    if (rt) {
      this.cancelDshReconnect(rt);
      this.invalidateInFlightStart(rt);
      this.runtimes.delete(agentId);
      this.onProcessDown(rt);
      await rt.process.stop().catch(noop);
    }
    this.cacheDb.deleteAgentCachedSessions(agentId);
    for (const meta of known) {
      this.lastViewJson.delete(meta.id);
      this.lastSummaryViewJson.delete(meta.id);
      this.hubBus.emit("sessions", { event: { type: "session_deleted", session_id: meta.id }, agentId, cwd: meta.cwd });
    }
    this.hubBus.emit("agents", { type: "agent_deleted", agent_id: agentId });
    this.hubBus.emit("runtime", agentId);
  }

  /** Remove sessions of an agent for good (the custom agent was removed). */
  purgeAgentSessions(agentId: string): void {
    for (const meta of this.stateDb.listSessionsMeta({ agentId })) {
      this.stateDb.deleteSessionMeta(meta.id);
      this.overlays.delete(meta.id);
    }
    this.cacheDb.deleteAgentCachedSessions(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    this.lastCapsJson.delete(agentId);
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }

  async restartAgent(agentId: string): Promise<AgentRuntimeInfo> {
    if (!this.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`);
    if (!this.isEnabled(agentId)) throw new AapError("invalid_argument", `Agent ${agentId} is not enabled`);
    const rt = this.runtimeFor(agentId);
    this.cancelDshReconnect(rt);
    this.invalidateInFlightStart(rt);
    this.lastActivityAt = this.now();
    this.sleeping = false;
    await rt.process.stop();
    if (this.disposed || this.runtimes.get(agentId) !== rt || !this.isEnabled(agentId)) {
      return this.runtimeInfo(agentId);
    }
    this.cacheDb.invalidateAgentCaps(agentId);
    this.lastCapsJson.delete(agentId);
    await this.startAgent(rt).catch(noop);
    return this.runtimeInfo(agentId);
  }

  // ── Descriptors ────────────────────────────────────────────────────────────────────────────────────────────────

  private descriptorOf(rt: AgentRuntime): AgentDescriptor {
    const status = rt.process.status;
    const base: AgentDescriptor =
      rt.lastDescriptor ??
      ({
        id: rt.id,
        title: this.agentName(rt.id),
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
      // asleep (or not started yet): the next client call starts it
      descStatus = rt.lastDescriptor ? "ready" : "starting";
    }
    return {
      ...base,
      id: rt.id,
      title: this.agentName(rt.id),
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

  private broadcastAgent(rt: AgentRuntime): void {
    this.hubBus.emit("runtime", rt.id);
    if (!this.isEnabled(rt.id)) return;
    this.hubBus.emit("agents", { type: "agent_upsert", agent: this.descriptorOf(rt) });
  }

  private allDescriptors(): AgentDescriptor[] {
    return this.enabledAgentIds().map((id) => this.descriptorOf(this.runtimeFor(id)));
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

  // ── Session views ──────────────────────────────────────────────────────────────────────────────────────────────

  private mapSession(agentId: string, raw: Session): Session {
    const s = this.normalizeSessionTimestamps(raw);
    const composite = this.composite(agentId, s.id);
    let meta = this.stateDb.getSessionMeta(composite);
    if (!meta) {
      this.persistChildSession(agentId, s);
      meta = this.stateDb.getSessionMeta(composite);
    }
    const forkedFrom = s.forked_from ? { ...s.forked_from, session_id: this.composite(agentId, s.forked_from.session_id) } : undefined;
    const { forked_from: _drop, ...rest } = s;
    void _drop;
    const updatedAt = meta?.updated_at && meta.updated_at > s.updated_at ? meta.updated_at : s.updated_at;
    const actor = this.resolveSessionActor(composite);
    const lastInterruptedAt = this.lastInterruptedAtBySession.get(composite);
    const pendingInteractions = this.interactionWatcher.getPending(composite);
    return {
      ...rest,
      id: composite,
      cwd: meta?.cwd ?? canonicalizePath(s.cwd ?? this.defaultCwd()),
      title: meta?.title || s.title,
      updated_at: updatedAt,
      agent: { ...s.agent, id: agentId },
      native_session_id: s.native_session_id ?? s.id,
      selections: this.prioritizeManagedModelSelections(agentId, s.selections),
      capabilities: {
        ...s.capabilities,
        rename: cap(true, true),
        delete: cap(false, false, "not_supported"),
      },
      ...(forkedFrom ? { forked_from: forkedFrom } : {}),
      ext: {
        ...(s.ext ?? {}),
        [AA_EXT.pinned]: meta?.pinned ?? false,
        [AA_EXT.sortKey]: meta?.sort_key ?? "",
        [AA_EXT.unread]: meta?.unread ?? false,
        [AA_EXT.layout]: meta?.layout ?? null,
        [AA_EXT.archived]: meta?.archived ?? false,
        [AA_EXT.hidden]: meta?.hidden ?? false,
        ...(actor
          ? {
              [AA_EXT.lastActorRole]: actor.role,
              ...(actor.userId ? { [AA_EXT.lastActorUserId]: actor.userId } : {}),
            }
          : {}),
        ...(lastInterruptedAt ? { [AA_EXT.lastInterruptedAt]: lastInterruptedAt } : {}),
        ...(pendingInteractions.length > 0 ? { [AA_EXT.pendingInteractions]: pendingInteractions } : {}),
      },
    };
  }

  /** A session of an agent that is not running, from what `state.db` kept. */
  private sessionFromMeta(meta: ReturnType<StateDb["getSessionMeta"]> & object): Session {
    const agentId = meta.agent_id;
    const actor = this.resolveSessionActor(meta.id);
    return {
      id: meta.id,
      agent: { id: agentId, title: this.agentName(agentId) },
      native_session_id: meta.native_session_id,
      title: meta.title,
      cwd: meta.cwd,
      status: "idle",
      created_at: meta.created_at,
      updated_at: meta.updated_at,
      capabilities: coldCapabilities("agent_not_running"),
      selections: [],
      commands: [],
      actions: [],
      ...(meta.forked_from ? { forked_from: { session_id: meta.forked_from } } : {}),
      ext: {
        [AA_EXT.pinned]: meta.pinned,
        [AA_EXT.sortKey]: meta.sort_key,
        [AA_EXT.unread]: meta.unread,
        [AA_EXT.layout]: meta.layout,
        [AA_EXT.archived]: meta.archived,
        [AA_EXT.hidden]: meta.hidden,
        ...(actor
          ? {
              [AA_EXT.lastActorRole]: actor.role,
              ...(actor.userId ? { [AA_EXT.lastActorUserId]: actor.userId } : {}),
            }
          : {}),
      },
    };
  }

  /**
   * The agent's own id of the transcript a session goes on in now. Usually the id it was listed under, but an agent
   * may carry a conversation on in another transcript (Claude Code after compacting) and say so in
   * `native_session_id`; without the agent's word (not running, not seen yet), the id it was listed under.
   */
  currentNativeSessionId(meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>): string {
    const live = this.runtimes.get(meta.agent_id)?.childSessions.get(meta.native_session_id);
    return live?.native_session_id || meta.native_session_id;
  }

  /**
   * Sends a request the agent's adapter does not model straight to the agent, about one of its sessions (`params` is
   * given the agent's own session id): an ACP extension method, such as an agent's own side question. The session is
   * loaded in the agent first. Throws `unsupported_capability` when the agent is not spoken to over ACP.
   */
  async sessionExtRequest(composite: string, method: string, params: (nativeSessionId: string) => unknown, signal?: AbortSignal): Promise<unknown> {
    return this.scoped(composite, async (handler, childId, rt) => {
      const ext = rt.process.extRequest;
      if (!ext) throw new AapError("unsupported_capability", `${this.agentName(rt.id)} takes no requests beyond its adapter's`);
      await handler.getSnapshot({ session_id: childId }, signal ? { signal } : {});
      return ext(method, params(childId), signal);
    });
  }

  /** Runs `fn` on a hidden fork of a session that nobody sees and that is deleted afterwards (see `HiddenForks`). */
  async withHiddenFork<T>(composite: string, fn: (fork: HiddenFork) => Promise<T>, options: HiddenForkOptions = {}): Promise<T> {
    return this.scoped(composite, (handler, childId, rt) => this.hiddenForks.run(rt, handler, childId, fn, options));
  }

  private viewOfMeta(meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>): Session {
    const rt = this.runtimes.get(meta.agent_id);
    const live = rt?.childSessions.get(meta.native_session_id);
    return live ? this.mapSession(meta.agent_id, live) : this.sessionFromMeta(meta);
  }

  private summaryDiffKey(summary: Session): string {
    if (!summary.ext || !(AA_EXT.layout in summary.ext)) {
      return JSON.stringify(summary);
    }
    const { [AA_EXT.layout]: _ignoredLayout, ...restExt } = summary.ext;
    return JSON.stringify({
      ...summary,
      ...(Object.keys(restExt).length > 0 ? { ext: restExt } : { ext: undefined }),
    });
  }

  private broadcastSession(agentId: string, child: Session): void {
    const view = this.mapSession(agentId, child);
    const json = JSON.stringify(view);
    if (this.lastViewJson.get(view.id) !== json) {
      this.lastViewJson.set(view.id, json);
      this.hubBus.emit("meta", { composite: view.id, session: view });
    }
    const summary = projectSessionSummary(view);
    const summaryJson = this.summaryDiffKey(summary);
    if (this.lastSummaryViewJson.get(view.id) !== summaryJson) {
      this.lastSummaryViewJson.set(view.id, summaryJson);
      this.hubBus.emit("sessions", { event: { type: "session_upsert", session: summary }, agentId, cwd: view.cwd });
    }
  }

  private removeSessionLocal(agentId: string, childId: string): void {
    const composite = this.composite(agentId, childId);
    const meta = this.stateDb.getSessionMeta(composite);
    this.stateDb.deleteSessionMeta(composite);
    this.cacheDb.deleteCachedSession(agentId, childId);
    this.overlays.delete(composite);
    this.interactionIndex.delete(composite);
    this.lastViewJson.delete(composite);
    this.lastSummaryViewJson.delete(composite);
    this.lastInterruptedAtBySession.delete(composite);
    this.lastActorBySession.delete(composite);
    this.sessionFreshnessFloor.delete(composite);
    this.legacyForwardedSlotIds.delete(composite);
    this.hubBus.emit("sessions", { event: { type: "session_deleted", session_id: composite }, agentId, cwd: meta?.cwd });
    this.hubBus.emit("meta", { composite, session: null });
  }

  /** `aa.v3.Device` changed pinned / order / unread / layout: push the new overlay to watchers. */
  notifySessionMetaChanged(sessionId: string): void {
    const meta = this.stateDb.getSessionMeta(sessionId);
    if (!meta) return;
    const view = this.viewOfMeta(meta);
    const summary = projectSessionSummary(view);
    this.lastViewJson.set(view.id, JSON.stringify(view));
    const summaryJson = this.summaryDiffKey(summary);
    if (this.lastSummaryViewJson.get(view.id) !== summaryJson) {
      this.lastSummaryViewJson.set(view.id, summaryJson);
      this.hubBus.emit("sessions", { event: { type: "session_upsert", session: summary }, agentId: meta.agent_id, cwd: view.cwd });
    }
    this.hubBus.emit("meta", { composite: view.id, session: view });
  }

  private listViews(filter: { agent?: string | undefined; cwd?: string | undefined }): Session[] {
    // Self-heal: cached sessions `state.db` lost track of get their `sessions_meta` back (pin/order need a row).
    for (const row of this.cacheDb.listCachedSessions()) {
      if (!this.isEnabled(row.agentId)) continue;
      if (this.stateDb.isSessionDismissed(this.composite(row.agentId, row.nativeSessionId))) continue;
      if (!this.stateDb.getSessionMetaByNative(row.agentId, row.nativeSessionId)) this.persistCachedSummary(row);
    }
    const sortMode: SortMode = this.stateDb.getSettings().sortMode;
    const cwd = filter.cwd ? canonicalizePath(filter.cwd) : undefined;
    const out: Session[] = [];
    for (const meta of this.stateDb.listSessionsMeta({ sortMode, ...(filter.agent ? { agentId: filter.agent } : {}), ...(cwd ? { cwd } : {}) })) {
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

  // ── Refresh ────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Refresh session lists of running agents (`agentId` for one). Never starts a process. A refresh within the
   * debounce window of the previous one is skipped (unless `force`).
   */
  async refreshSessions(options: { agentId?: string; force?: boolean } = {}): Promise<{ refreshed: string[]; skipped: Record<string, string> }> {
    const refreshed: string[] = [];
    const skipped: Record<string, string> = {};
    const targets = options.agentId ? [options.agentId] : this.enabledAgentIds();
    if (options.agentId && !this.isKnownAgent(options.agentId)) throw new AapError("not_found", `Unknown agent: ${options.agentId}`);
    await Promise.all(
      targets.map(async (id) => {
        if (!this.isEnabled(id)) {
          skipped[id] = "not_enabled";
          return;
        }
        const rt = this.runtimes.get(id);
        if (!rt || rt.process.status !== "running") {
          skipped[id] = this.sleeping ? "sleeping" : "not_running";
          return;
        }
        if (!options.force && this.now() - rt.lastRefreshAt < this.refreshDebounceMs) {
          skipped[id] = "debounced";
          return;
        }
        await this.refreshRuntime(rt, { force: true });
        refreshed.push(id);
      }),
    );
    return { refreshed, skipped };
  }

  private refreshRuntime(rt: AgentRuntime, _opts: { force: boolean }): Promise<void> {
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
    // sessions the child's engine holds (created here, or listed earlier) count as present too
    const present = new Map(
      listed
        .filter((s) => !this.hiddenForks.hides(rt, s))
        .map((s) => [s.id, s] as const),
    );
    const previousIds = new Set(this.stateDb.listSessionsMeta({ agentId: rt.id }).map((m) => m.native_session_id));
    rt.lastRefreshAt = this.now();
    if (listed.length === 0) {
      // An agent that lists nothing may simply list per project: what is known stays until it says otherwise.
      return;
    }
    rt.childSessions = new Map(present);
    this.stateDb.transaction(() => {
      for (const s of present.values()) this.persistChildSession(rt.id, s, true);
    });
    this.cacheDb.replaceAgentCachedSessions(
      rt.id,
      [...present.values()].map((s) => ({
        nativeSessionId: s.id,
        cwd: canonicalizePath(s.cwd ?? this.defaultCwd()),
        title: s.title,
        updatedAt: s.updated_at,
      })),
    );
    for (const id of previousIds) {
      if (!present.has(id)) this.removeSessionLocal(rt.id, id);
    }
    for (const s of present.values()) this.broadcastSession(rt.id, s);
    this.log("debug", "session list refreshed", { agent_id: rt.id, sessions: present.size });
  }

  // ── Routing helpers ────────────────────────────────────────────────────────────────────────────────────────────

  /** Align the stored cwd of a session the child has not seen in this process (cold open). */
  private alignSession(rt: AgentRuntime, composite: string, childId: string): Promise<void> {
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
        this.stateDb.getSessionMeta(composite)?.cwd ??
        this.cacheDb.listCachedSessions().find((r) => r.agentId === rt.id && r.nativeSessionId === childId)?.cwd;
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
        this.log("debug", "cwd alignment failed", { agent_id: rt.id, error: errMessage(err) });
      }
    })().finally(() => {
      if (rt.aligning.get(childId) === run) rt.aligning.delete(childId);
    });
    rt.aligning.set(childId, run);
    return run;
  }

  private async scoped<T>(
    composite: string,
    fn: (handler: AapHandler, childId: string, rt: AgentRuntime) => Promise<T>,
  ): Promise<T> {
    this.touch();
    const { agentId, childId } = this.parseSessionId(composite);
    const rt = await this.ensureRunning(agentId);
    await this.alignSession(rt, composite, childId);
    return fn(this.handlerOf(rt), childId, rt);
  }

  // ── Sidecar overlay ────────────────────────────────────────────────────────────────────────────────────────────

  private overlayOf(composite: string): SidecarOverlay {
    let overlay = this.overlays.get(composite);
    if (overlay) return overlay;
    overlay = { byClientMsg: new Map(), byItem: new Map(), resolvedInteractions: new Set() };
    for (const item of this.stateDb.listSidecarItems(composite)) {
      const platform = typeof item.extra.author_platform === "string" ? item.extra.author_platform : null;
      const userId = typeof item.extra.author_user_id === "string" ? item.extra.author_user_id : null;
      const userName = typeof item.extra.author_name === "string" ? item.extra.author_name : null;
      if (item.clientMsgId) {
        overlay.byClientMsg.set(item.clientMsgId, {
          deviceId: item.authorDeviceId,
          label: item.authorLabel,
          platform,
          userId,
          userName,
        });
      }
      const itemId = item.extra.item_id;
      if (item.kind === "interaction" && typeof item.extra.interaction_id === "string") {
        overlay.resolvedInteractions.add(item.extra.interaction_id);
      }
      if (item.kind === "interaction" && typeof itemId === "string") {
        overlay.byItem.set(itemId, {
          device_id: item.authorDeviceId,
          label: item.authorLabel,
          ...(platform ? { platform } : {}),
          ...(userId ? { user_id: userId } : {}),
          ...(userName ? { user_name: userName } : {}),
          at: item.createdAt,
          ...(typeof item.extra.action_id === "string" ? { action_id: item.extra.action_id } : {}),
        });
      }
    }
    if (this.overlays.size >= 200) {
      const oldestKey = this.overlays.keys().next().value;
      if (oldestKey !== undefined) this.overlays.delete(oldestKey);
    }
    this.overlays.set(composite, overlay);
    return overlay;
  }

  private mapItem(composite: string, item: TimelineItem): TimelineItem {
    const overlay = this.overlayOf(composite);
    if (item.type === "user" && item.client_msg_id) {
      const author = overlay.byClientMsg.get(item.client_msg_id);
      if (author) {
        return {
          ...item,
          ext: {
            ...(item.ext ?? {}),
            ...(author.deviceId ? { [AA_EXT.authorDeviceId]: author.deviceId } : {}),
            ...(author.label ? { [AA_EXT.authorLabel]: author.label } : {}),
            ...(author.platform ? { [AA_EXT.authorPlatform]: author.platform } : {}),
            ...(author.userId ? { [AA_EXT.authorUserId]: author.userId } : {}),
            ...(author.userName ? { [AA_EXT.authorName]: author.userName } : {}),
          },
        };
      }
    }
    if (item.type === "tool") {
      const resolved = overlay.byItem.get(item.id);
      const compactedDiffs = compactToolDiffs(item.diffs);
      const diffsChanged = compactedDiffs !== item.diffs;
      if (!resolved && !diffsChanged) return item;
      return {
        ...item,
        ...(diffsChanged && compactedDiffs !== undefined ? { diffs: compactedDiffs } : {}),
        ...(resolved ? { ext: { ...(item.ext ?? {}), [AA_EXT.resolvedBy]: resolved } } : {}),
      };
    }
    return item;
  }

  private mapTurn(composite: string, turn: Turn): Turn {
    return { ...turn, items: turn.items.map((i) => this.mapItem(composite, i)) };
  }

  private indexInteractions(composite: string, interactions: readonly Interaction[]): void {
    const index = new Map<string, { item_id?: string }>();
    for (const i of interactions) index.set(i.id, i.item_id !== undefined ? { item_id: i.item_id } : {});
    // keep earlier entries: a late `interact` may name an interaction the latest upsert already dropped
    const previous = this.interactionIndex.get(composite);
    if (previous) {
      for (const [k, v] of previous) {
        if (index.size >= 200) break;
        if (!index.has(k)) index.set(k, v);
      }
    }
    if (!this.interactionIndex.has(composite) && this.interactionIndex.size >= 200) {
      const oldestKey = this.interactionIndex.keys().next().value;
      if (oldestKey !== undefined) this.interactionIndex.delete(oldestKey);
    }
    this.interactionIndex.set(composite, index);
  }

  private mapSnapshot(
    agentId: string,
    composite: string,
    snap: Snapshot,
    options?: { includeCommands?: boolean; slotKinds?: readonly SlotKind[] },
  ): Snapshot {
    this.indexInteractions(composite, snap.interactions);
    // Compact diffs & apply sidecar overlays BEFORE byte budgeting so compacted unified diffs
    // do not prematurely trip `SNAPSHOT_TAIL_BUDGET` on whole-file edits.
    const mappedTurns = snap.turns.map((t) => this.mapTurn(composite, t));
    const trimmed = trimTurnsTailByBudget(mappedTurns, snap.has_more, SNAPSHOT_TAIL_BUDGET);
    const kindSet = options?.slotKinds ? new Set(options.slotKinds) : null;
    const slots = kindSet ? snap.slots.filter((s) => kindSet.has(s.kind)) : snap.slots;
    return {
      ...snap,
      session: projectSessionForWatch(
        this.mapSession(agentId, snap.session),
        options?.includeCommands !== false,
      ),
      turns: trimmed.turns,
      has_more: trimmed.has_more,
      slots,
    };
  }

  private mapWatchEvent(
    agentId: string,
    composite: string,
    ev: WatchEvent,
    options?: { includeCommands?: boolean; slotKinds?: readonly SlotKind[] },
  ): WatchEvent | null {
    switch (ev.type) {
      case "snapshot":
        this.interactionWatcher.observeWatchEvent(composite, ev);
        return { type: "snapshot", snapshot: this.mapSnapshot(agentId, composite, ev.snapshot, options) };
      case "session_upsert":
        return {
          type: "session_upsert",
          session: projectSessionForWatch(
            this.mapSession(agentId, ev.session),
            options?.includeCommands !== false,
          ),
        };
      case "session_deleted":
        return { type: "session_deleted", session_id: composite };
      case "turn_upsert":
        return { ...ev, turn: this.mapTurn(composite, ev.turn) };
      case "item_upsert":
        return { ...ev, item: this.mapItem(composite, ev.item) };
      case "interactions_upsert":
        this.indexInteractions(composite, ev.interactions);
        this.interactionWatcher.observeWatchEvent(composite, ev);
        return ev;
      case "slot_summary_upsert":
        if (options?.slotKinds && !options.slotKinds.includes(ev.slot.kind)) return null;
        return ev;
      default:
        return ev;
    }
  }

  private mapSlotSnapshot(composite: string, snap: SlotSnapshot): SlotSnapshot {
    if (snap.kind === "timeline") {
      const mappedTurns = snap.turns.map((t) => this.mapTurn(composite, t));
      const trimmed = trimTurnsTailByBudget(mappedTurns, snap.has_more, SNAPSHOT_TAIL_BUDGET);
      return {
        ...snap,
        turns: trimmed.turns,
        has_more: trimmed.has_more,
      };
    }
    return snap;
  }

  private mapSlotEvent(composite: string, ev: SlotWatchEvent): SlotWatchEvent {
    switch (ev.type) {
      case "slot_snapshot":
        return { type: "slot_snapshot", snapshot: this.mapSlotSnapshot(composite, ev.snapshot) };
      case "turn_upsert":
        return { ...ev, turn: this.mapTurn(composite, ev.turn) };
      case "item_upsert":
        return { ...ev, item: this.mapItem(composite, ev.item) };
      default:
        return ev;
    }
  }

  private recordSessionActor(composite: string, caller = this.resolveCaller()): void {
    if (!caller) return;
    const role: CallerRole = caller.role === "collaborator" ? "collaborator" : "owner";
    const entry: { role: CallerRole; userId?: string } = {
      role,
      ...(caller.userId ? { userId: caller.userId } : {}),
    };
    this.lastActorBySession.delete(composite);
    this.lastActorBySession.set(composite, entry);
    if (this.lastActorBySession.size > 500) {
      const oldest = this.lastActorBySession.keys().next().value;
      if (oldest !== undefined) this.lastActorBySession.delete(oldest);
    }
  }

  private resolveSessionActor(composite: string): { role: CallerRole; userId?: string } | undefined {
    const cached = this.lastActorBySession.get(composite);
    if (cached) return cached;
    const items = this.stateDb.listSidecarItems(composite);
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const extra = items[i]?.extra;
      const rawRole = extra?.["author_role"];
      const rawUserId = extra?.["author_user_id"];
      const role: CallerRole | undefined =
        rawRole === "collaborator" || rawRole === "owner" ? rawRole : undefined;
      if (!role) continue;
      const userId = typeof rawUserId === "string" && rawUserId.trim() ? rawUserId.trim() : undefined;
      const entry = { role, ...(userId ? { userId } : {}) };
      this.lastActorBySession.set(composite, entry);
      if (this.lastActorBySession.size > 500) {
        const oldest = this.lastActorBySession.keys().next().value;
        if (oldest !== undefined) this.lastActorBySession.delete(oldest);
      }
      return entry;
    }
    return undefined;
  }

  private recordSidecar(composite: string, input: { itemKey: string; kind: string; clientMsgId?: string; extra?: Record<string, unknown> }): void {
    const caller = this.resolveCaller();
    this.recordSessionActor(composite, caller);
    if (!this.stateDb.getSessionMeta(composite)) return;
    if (input.clientMsgId && this.stateDb.findSidecarByClientMsgId(composite, input.clientMsgId)) return;
    const mergedExtra: Record<string, unknown> = {
      ...(input.extra ?? {}),
      ...(caller?.clientPlatform ? { author_platform: caller.clientPlatform } : {}),
      ...(caller ? { author_role: caller.role === "collaborator" ? "collaborator" : "owner" } : {}),
      ...(caller?.userId ? { author_user_id: caller.userId } : {}),
      ...(caller?.userDisplayName ? { author_name: caller.userDisplayName } : {}),
    };
    this.stateDb.upsertSidecarItem({
      sessionId: composite,
      itemKey: input.itemKey,
      kind: input.kind,
      authorDeviceId: caller?.clientId ?? null,
      authorLabel: caller?.label ?? null,
      ...(input.clientMsgId ? { clientMsgId: input.clientMsgId } : {}),
      ...(Object.keys(mergedExtra).length > 0 ? { extra: mergedExtra } : {}),
    });
    this.overlays.delete(composite);
  }

  // ── AapHandler: agents ─────────────────────────────────────────────────────────────────────────────────────────

  async getAgents(_params: Record<string, never>, _ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    this.touch();
    return { agents: this.allDescriptors() };
  }

  async *watchAgents(_params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    const passive = !this.touch();
    const queue = new CoalescingWatchQueue<AgentsWatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
      buildSnapshot: () => ({ type: "agents_snapshot", agents: this.allDescriptors() }),
    });
    const unsubscribe = this.hubBus.on("agents", (e) => queue.push(e));
    queue.observeAbort(ctx.signal);
    if (!passive) this.activeWatchers++;
    try {
      queue.push({ type: "agents_snapshot", agents: this.allDescriptors() });
      for await (const ev of queue) yield ev;
    } finally {
      unsubscribe();
      queue.abort();
      if (!passive) {
        this.activeWatchers--;
        this.lastActivityAt = this.now();
      }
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
    this.touch();
    const agentId = this.pickAgent(params.agent);
    const rt = await this.ensureRunning(agentId);
    const result = await this.handlerOf(rt).authenticate({ ...params, agent: agentId }, ctx);
    this.cacheDb.invalidateSubscriptionUsage(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    this.lastCapsJson.delete(agentId);
    try {
      const { agents } = await this.handlerOf(rt).getAgents({}, {});
      const own = agents.find((a) => a.id === rt.id) ?? agents[0];
      if (own) rt.lastDescriptor = { ...own, id: rt.id };
    } catch {
      // the child's own watch delivers it
    }
    this.broadcastAgent(rt);
    return result;
  }

  async inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    this.touch();
    const agentId = this.pickAgent(params.agent);
    if (!this.isKnownAgent(agentId)) throw new AapError("not_found", `Unknown agent: ${agentId}`, { details: { reason: "unknown_agent" } });
    if (!this.isEnabled(agentId)) {
      throw new AapError("not_found", `Agent ${agentId} is not enabled on this device`, { details: { reason: "agent_disabled" } });
    }
    const rt = this.runtimeFor(agentId);
    const cached = this.cacheDb.getAgentCaps<AgentCapsCache>(agentId);
    const cachedData =
      cached && (cached.sourceFingerprint === null || rt.process.fingerprint === null || cached.sourceFingerprint === rt.process.fingerprint)
        ? cached.data
        : null;
    const explicitCwd = this.resolveExplicitCwd(params.cwd);
    const inspectCwd = explicitCwd ?? this.ensureScratchRootDir();
    const running = await this.ensureRunning(agentId);
    const last = this.stateDb.getLastSessionConfig(agentId) ?? {};
    const draft = params.draft_selections ?? {};
    const managedPrefixes = this.managedModelPrefixes(agentId);
    const rememberedDraft = filterCompatibleRememberedDraft(last, draft, managedPrefixes);
    const mergedDraft: Record<string, SelectionValue> = { ...rememberedDraft, ...draft };
    const hasDraft = Object.keys(mergedDraft).length > 0;
    const base = await this.needingAuth(running, () =>
      this.handlerOf(running).inspectContext(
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
      // Permission modes always follow the agent's own authoritative settings (e.g. settings.json / config.toml)
      // unless explicitly overridden in `draft_selections`, never a stale remembered value from a previous session.
      // Similarly, when an AA-managed custom provider is active (across all its managed protocol prefixes),
      // ignore stale remembered official model IDs so they never override the active managed defaultModel.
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
    this.touch();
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
    const passive = !this.touch();
    const cwd = params.cwd ? canonicalizePath(params.cwd) : undefined;
    const queue = new CoalescingWatchQueue<SessionsWatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
      buildSnapshot: () => ({
        type: "sessions_snapshot",
        sessions: this.listViews({ agent: params.agent, cwd: params.cwd }),
      }),
    });
    const unsubscribe = this.hubBus.on("sessions", ({ event, agentId, cwd: eventCwd }) => {
      if (params.agent && agentId !== params.agent) return;
      if (cwd && event.type === "session_upsert" && (eventCwd ? canonicalizePath(eventCwd) : undefined) !== cwd) return;
      queue.push(event);
    });
    queue.observeAbort(ctx.signal);
    if (!passive) this.activeWatchers++;
    try {
      const initial = this.listViews({ agent: params.agent, cwd: params.cwd });
      for (const s of initial) {
        if (!this.lastSummaryViewJson.has(s.id)) {
          this.lastSummaryViewJson.set(s.id, this.summaryDiffKey(s));
        }
      }
      queue.push({ type: "sessions_snapshot", sessions: initial });
      for await (const ev of queue) yield ev;
    } finally {
      unsubscribe();
      queue.abort();
      if (!passive) {
        this.activeWatchers--;
        this.lastActivityAt = this.now();
      }
    }
  }

  async getSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ session: Session }> {
    this.touch();
    const { agentId, childId } = this.parseSessionId(params.session_id);
    const rt = this.runtimes.get(agentId);
    if (rt?.process.status === "running" && this.isEnabled(agentId)) {
      await this.alignSession(rt, params.session_id, childId);
      const { session } = await this.handlerOf(rt).getSession({ session_id: childId }, {});
      return { session: this.mapSession(agentId, session) };
    }
    const meta = this.stateDb.getSessionMeta(params.session_id);
    if (!meta || !this.isEnabled(agentId)) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    // the agent is asleep or starting: answer from the cache (this call wakes it)
    if (this.isEnabled(agentId) && this.runtimes.get(agentId)?.process.status !== "starting") {
      void this.ensureRunning(agentId).catch(noop);
    }
    return { session: this.sessionFromMeta(meta) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const { response } = await this.createSessionWithDedup(params, ctx);
    return response;
  }

  async createSessionWithDedup(
    params: CreateSessionRequest,
    ctx: CallOptions,
  ): Promise<{ response: CreateSessionResponse; deduplicated: boolean }> {
    this.touch();
    const agentId = this.pickAgent(params.agent);
    const requestId = params.client_request_id?.trim();
    const dedupKey = requestId ? `${agentId}\0${requestId}` : undefined;
    // Any title at creation can disable the runtime's own naming (including external AAP agents).
    const { initial_send: initialSend, agent: _agent, title, ...rest } = params;
    void _agent;

    const createStage = async (): Promise<{ childId: string; composite: string; session: Session }> => {
      const rt = await this.ensureRunning(agentId);
      const handler = this.handlerOf(rt);
      const explicit = params.selections ?? {};
      const lastConfig = this.stateDb.getLastSessionConfig(agentId) ?? {};
      const managedPrefixes = this.managedModelPrefixes(agentId);
      const compatibleRemembered = filterCompatibleRememberedDraft(lastConfig, explicit, managedPrefixes);
      // Create-only selections (e.g. Antigravity `agent` persona, WorkBuddy `workspace`) cannot be applied via
      // post-create `setSelections`; pass remembered create-only picks at creation time with clean fallback if stale.
      const createOnlyRemembered: Record<string, SelectionValue> = {};
      for (const [id, val] of Object.entries(compatibleRemembered)) {
        if (!(id in explicit) && isCreateOnlySelectionId(id)) {
          createOnlyRemembered[id] = val;
        }
      }
      const createSelections: Record<string, SelectionValue> = { ...createOnlyRemembered, ...explicit };
      const cwd = this.resolveExplicitCwd(params.cwd) ?? allocateScratchWorkspaceSync(this.dataDir, this.now);
      const pendingProject = this.beginPendingNewProjectCreate(agentId, cwd);
      let created: CreateSessionResponse;
      try {
        try {
          created = await this.needingAuth(rt, () =>
            handler.createSession({ ...rest, agent: agentId, cwd, selections: createSelections }, ctx),
          );
        } catch (err) {
          if (Object.keys(createOnlyRemembered).length === 0 || !(err instanceof AapError) || err.code !== "invalid_argument") {
            throw err;
          }
          created = await this.needingAuth(rt, () =>
            handler.createSession({ ...rest, agent: agentId, cwd, selections: explicit }, ctx),
          );
        }
      } finally {
        pendingProject.release();
      }
      const createdNow = new Date(this.now()).toISOString();
      const initialSession = this.normalizeSessionTimestamps(created.session, createdNow);
      const childId = initialSession.id;
      const composite = this.composite(agentId, childId);
      const resolvedCreatedProject = this.resolveProjectCwd(agentId, canonicalizePath(initialSession.cwd ?? cwd));
      const promoteAutoProject = Boolean(
        resolvedCreatedProject && !pendingProject.preExistingProjectCwds.has(resolvedCreatedProject),
      );
      this.sessionFreshnessFloor.set(composite, createdNow);
      this.stateDb.undismissSession(composite);
      rt.aligned.add(childId);
      rt.childSessions.set(childId, initialSession);
      this.persistChildSession(agentId, initialSession, false, { insertAt: "start", promoteAutoProject });
      this.recordSessionActor(composite);
      if (this.telemetry) {
        const catalogEntry = findCatalogAgent(this.catalog, agentId);
        const customEntry = catalogEntry ? undefined : this.customAgent(agentId);
        const transport = catalogEntry
          ? catalogEntry.native
            ? "native"
            : "acp"
          : customEntry
            ? customEntry.protocol === "aap"
              ? "native"
              : "acp"
            : "unknown";
        this.telemetry.recordSessionCreated({
          agentId,
          transport,
          connection: resolveCallerTelemetryConnection(this.resolveCaller()),
        });
      }
      // Explicit API / CLI names belong to AA. Record them before the first send, without naming the native thread.
      if (title?.trim() && this.stateDb.canAutoTitleSession(composite)) {
        this.stateDb.setSessionCustomTitle(composite, title);
      }

      // Last config of this agent on this device (model first, then dependent options like effort/thought_level), best effort:
      // permission modes are never replayed from stale history so the agent's live settings stay authoritative,
      // and stale dependent effort/thinking picks are dropped when the user explicitly chose a different model.
      let session = initialSession;
      const rememberedEntries = Object.entries(compatibleRemembered)
        .filter(([id]) => !(id in explicit) && !isCreateOnlySelectionId(id))
        .sort(([aId], [bId]) => {
          const aSel = session.selections.find((s) => s.id === aId);
          const bSel = session.selections.find((s) => s.id === bId);
          const aIsModel = isModelSelection(aSel, aId) ? 0 : 1;
          const bIsModel = isModelSelection(bSel, bId) ? 0 : 1;
          return aIsModel - bIsModel;
        });
      for (const [id, value] of rememberedEntries) {
        const sel = session.selections.find((s) => s.id === id);
        if (
          !sel ||
          sel.disabled ||
          isPermissionSelection(sel) ||
          !this.isRememberedSelectionCompatible(agentId, sel, id, value) ||
          !valueFitsSelection(sel, value)
        ) {
          continue;
        }
        try {
          const updated = await handler.setSelections({ session_id: childId, values: { [id]: value } }, ctx);
          if (updated?.selections) {
            session = { ...session, selections: updated.selections };
            rt.childSessions.set(childId, session);
          }
        } catch {
          // stale option: the agent has its own default
        }
      }
      try {
        session = this.normalizeSessionTimestamps(
          (await handler.getSession({ session_id: childId }, ctx)).session,
          createdNow,
        );
        rt.childSessions.set(childId, session);
      } catch {
        // keep what create returned
      }
      this.persistChildSession(agentId, session);
      this.stateDb.updateSessionMeta(composite, { selections: selectionValues(session.selections) });
      this.stateDb.setLastSessionConfig(
        agentId,
        filterRememberedSelections(session.selections, { ...lastConfig, ...selectionValues(session.selections) }),
      );
      this.persistCaps(rt, {
        session_capabilities: session.capabilities,
        commands: session.commands,
      });
      return { childId, composite, session };
    };

    const execute = async (): Promise<CreateSessionResponse> => {
      const stage1 = dedupKey
        ? (await this.createSessionStageIdempotency.run(dedupKey, createStage)).value
        : await createStage();
      const { childId, composite } = stage1;
      const rt = await this.ensureRunning(agentId);
      const handler = this.handlerOf(rt);
      let session = rt.childSessions.get(childId) ?? stage1.session;

      let sendResult: SendResult | undefined;
      if (initialSend) {
        const sentNow = new Date(this.now()).toISOString();
        try {
          sendResult = await this.send({ session_id: composite, ...initialSend }, ctx);
        } catch (err) {
          // Surface the already-created session while letting the send failure propagate so
          // `createIdempotency` never caches a failed response and retries reuse `stage1`.
          this.broadcastSession(agentId, session);
          throw err;
        }
        try {
          session = this.normalizeSessionTimestamps(
            (await handler.getSession({ session_id: childId }, ctx)).session,
            sentNow,
          );
        } catch {
          session = this.normalizeSessionTimestamps(session, sentNow);
        }
        rt.childSessions.set(childId, session);
        this.persistChildSession(agentId, session);
      }
      this.broadcastSession(agentId, session);
      return { session: this.mapSession(agentId, session), ...(sendResult ? { send_result: sendResult } : {}) };
    };

    if (!dedupKey) {
      return { response: await execute(), deduplicated: false };
    }
    const { value, deduplicated } = await this.createIdempotency.run(dedupKey, execute);
    return { response: value, deduplicated };
  }

  async renameSession(
    params: { session_id: ID; title: string; also_agent?: boolean },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const trimmed = params.title.trim();
    if (!trimmed) throw new AapError("invalid_argument", "Session title cannot be empty");
    const { agentId, childId } = this.parseSessionId(params.session_id);
    // `also_agent: false` renames in AA only: the device keeps its own title and AA stores a custom one.
    const alsoAgent = params.also_agent !== false;
    const applyLocalTitle = (fallbackCwd = os.homedir()): { session: Session } => {
      let meta = this.stateDb.getSessionMeta(params.session_id);
      if (!meta) {
        meta = this.stateDb.upsertSessionMeta({
          id: params.session_id,
          nativeSessionId: childId,
          agentId,
          cwd: fallbackCwd,
          title: trimmed,
        });
      }
      const updated = this.stateDb.setSessionCustomTitle(params.session_id, trimmed) ?? meta;
      const rt = this.runtimes.get(agentId);
      const live = rt?.childSessions.get(childId);
      if (rt && live) {
        rt.childSessions.set(childId, { ...live, title: trimmed });
      }
      this.notifySessionMetaChanged(params.session_id);
      return { session: this.viewOfMeta(updated) };
    };
    if (!this.isEnabled(agentId)) {
      if (!this.stateDb.getSessionMeta(params.session_id)) {
        throw new AapError("not_found", `Unknown session: ${params.session_id}`);
      }
      return applyLocalTitle();
    }
    if (!alsoAgent) return applyLocalTitle();
    try {
      return await this.scoped(params.session_id, async (handler, cid, rt) => {
        try {
          const res = await handler.renameSession({ session_id: cid, title: trimmed }, ctx);
          rt.childSessions.set(cid, res.session);
          this.persistChildSession(rt.id, res.session);
          this.stateDb.setSessionCustomTitle(params.session_id, trimmed);
          this.broadcastSession(rt.id, res.session);
          return { session: this.mapSession(rt.id, res.session) };
        } catch (err) {
          if (err instanceof AapError && (err.code === "unsupported_capability" || err.code === "not_found")) {
            const live = rt.childSessions.get(cid);
            return applyLocalTitle(live?.cwd);
          }
          throw err;
        }
      });
    } catch (err) {
      if (this.stateDb.getSessionMeta(params.session_id) && err instanceof AapError && err.code === "unsupported_capability") {
        return applyLocalTitle();
      }
      throw err;
    }
  }

  /**
   * Deleting a conversation is not something AA offers: a conversation belongs to the agent that owns it, and AA's own
   * list is a view over it. Clients hide instead by setting `hidden` on the metadata, which never touches the agent.
   */
  async deleteSession(_params: { session_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    throw new AapError("unsupported_capability", "Deleting a conversation is not supported; hide it instead.");
  }

  /**
   * Move a conversation into (or out of) the archived group. By default this only changes AA's metadata; with
   * `also_agent` the agent's own archive action runs too (when the agent advertises one).
   */
  async archiveSession(params: {
    session_id: ID;
    archived: boolean;
    also_agent?: boolean;
  }): Promise<{ session: Session }> {
    this.touch();
    const meta = this.stateDb.getSessionMeta(params.session_id);
    if (!meta) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    if (params.also_agent) {
      await (params.archived ? this.runArchiveActionOnAgent(meta) : this.runUnarchiveActionOnAgent(meta)).catch(noop);
    }
    const updated = this.stateDb.updateSessionMeta(params.session_id, { archived: params.archived });
    if (!updated) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    if (!params.archived && meta.archived) {
      this.sessionFreshnessFloor.set(params.session_id, updated.updated_at);
      const projectCwd = this.resolveProjectCwd(updated.agent_id, updated.cwd);
      if (projectCwd) {
        this.stateDb.touchProjectUpdatedAt(projectCwd, updated.updated_at);
      }
    }
    this.notifySessionMetaChanged(params.session_id);
    return { session: this.viewOfMeta(updated) };
  }

  /**
   * Run the agent's own `archive` session action when the live session advertises one. Returns whether it ran; an
   * agent that does not offer it (or is not running) is left alone and only AA's metadata changes.
   */
  private async runArchiveActionOnAgent(meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>): Promise<boolean> {
    const rt = this.runtimes.get(meta.agent_id);
    const live = rt?.childSessions.get(meta.native_session_id);
    if (!rt || !live) return false;
    const action = live.actions?.find((a) => a.id === "archive");
    if (!action || action.disabled) return false;
    await this.handlerOf(rt).runSessionAction({ session_id: meta.native_session_id, action_id: "archive" }, {});
    return true;
  }

  /** Undo the agent's own archive when restoring a conversation; agents without it are left alone. */
  private async runUnarchiveActionOnAgent(
    meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>,
  ): Promise<boolean> {
    const rt = this.runtimes.get(meta.agent_id);
    if (!rt) return false;
    await this.handlerOf(rt).runSessionAction({ session_id: meta.native_session_id, action_id: "unarchive" }, {});
    return true;
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const hintCwd = rt.childSessions.get(childId)?.cwd ?? this.stateDb.getSessionMeta(params.session_id)?.cwd;
      const pendingProject = this.beginPendingNewProjectCreate(rt.id, hintCwd);
      let res: { session: Session };
      try {
        res = await handler.forkSession({ ...params, session_id: childId }, ctx);
      } finally {
        pendingProject.release();
      }
      const createdNow = new Date(this.now()).toISOString();
      const forkedSession = this.normalizeSessionTimestamps(res.session, createdNow);
      const composite = this.composite(rt.id, forkedSession.id);
      const resolvedForkProject = this.resolveProjectCwd(rt.id, canonicalizePath(forkedSession.cwd ?? this.defaultCwd()));
      const promoteAutoProject = Boolean(
        resolvedForkProject && !pendingProject.preExistingProjectCwds.has(resolvedForkProject),
      );
      this.sessionFreshnessFloor.set(composite, createdNow);
      this.seedForkedInteractionHistory(rt.id, forkedSession.id, childId);
      rt.aligned.add(forkedSession.id);
      rt.childSessions.set(forkedSession.id, forkedSession);
      this.persistChildSession(rt.id, forkedSession, false, { insertAt: "start", promoteAutoProject });
      this.recordSessionActor(composite);
      this.broadcastSession(rt.id, forkedSession);
      return { session: this.mapSession(rt.id, forkedSession) };
    });
  }

  async rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    return this.scoped(params.session_id, async (handler, childId) => {
      const res = await handler.rewindSession({ ...params, session_id: childId }, ctx);
      this.exportCache.invalidate(params.session_id);
      return res;
    });
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const hintCwd = rt.childSessions.get(childId)?.cwd ?? this.stateDb.getSessionMeta(params.session_id)?.cwd;
      const pendingProject = this.beginPendingNewProjectCreate(rt.id, hintCwd);
      let res: RunSessionActionResponse;
      try {
        res = await handler.runSessionAction({ ...params, session_id: childId }, ctx);
      } finally {
        pendingProject.release();
      }
      if (res.deleted) {
        rt.childSessions.delete(childId);
        this.removeSessionLocal(rt.id, childId);
      }
      let createdSession: Session | undefined;
      if (res.created_session) {
        const createdNow = new Date(this.now()).toISOString();
        createdSession = this.normalizeSessionTimestamps(res.created_session, createdNow);
        const composite = this.composite(rt.id, createdSession.id);
        const resolvedCreatedProject = this.resolveProjectCwd(rt.id, canonicalizePath(createdSession.cwd ?? this.defaultCwd()));
        const promoteAutoProject = Boolean(
          resolvedCreatedProject && !pendingProject.preExistingProjectCwds.has(resolvedCreatedProject),
        );
        this.sessionFreshnessFloor.set(composite, createdNow);
        rt.aligned.add(createdSession.id);
        rt.childSessions.set(createdSession.id, createdSession);
        this.persistChildSession(rt.id, createdSession, false, { insertAt: "start", promoteAutoProject });
        this.recordSessionActor(composite);
        this.broadcastSession(rt.id, createdSession);
      }
      if (res.session) {
        rt.childSessions.set(res.session.id, res.session);
        this.persistChildSession(rt.id, res.session);
      }
      return {
        ...res,
        ...(res.session ? { session: this.mapSession(rt.id, res.session) } : {}),
        ...(createdSession ? { created_session: this.mapSession(rt.id, createdSession) } : {}),
      };
    });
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
      return this.mapSnapshot(rt.id, params.session_id, snap, {
        ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
        ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
      });
    });
  }

  private readonly exportCache = new SessionExportCache();

  async exportSessionContext(
    request: ExportSessionContextRequest,
    deviceName: string | undefined,
    ctx: CallOptions,
  ): Promise<ExportSessionContextResponse> {
    const compositeId = request.session_id;
    let source = this.exportCache.get(compositeId);
    if (!source) {
      source = await this.scoped(compositeId, (handler, childId, rt) =>
        loadSessionExportSource({
          handler,
          compositeSessionId: compositeId,
          childSessionId: childId,
          mapSession: (raw) => this.mapSession(rt.id, raw),
          mapTurn: (raw) => this.mapTurn(compositeId, raw),
          onObservedSession: (raw) => this.rememberObservedCaps(rt, raw),
          deviceName,
          ctx,
        }),
      );
      this.exportCache.set(compositeId, source);
    }
    return buildSessionExportResponse(source, request);
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    ctx: CallOptions,
  ): Promise<TimelineSlice> {
    return this.scoped(params.session_id, async (handler, childId) => {
      const slice = await handler.getTimeline({ ...params, session_id: childId }, ctx);
      const mappedTurns = slice.turns.map((t) => this.mapTurn(params.session_id, t));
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
    const passive = !this.touch();
    const composite = params.session_id;
    const { agentId, childId } = this.parseSessionId(composite);
    const rt = await this.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.alignSession(rt, composite, childId);
    if (ctx.signal?.aborted) return;
    const handler = this.handlerOf(rt);
    const includeCommands = params.include_commands !== false;
    const projection = {
      includeCommands,
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    };

    const inner = new AbortController();
    const childIter = handler
      .watchSession(
        {
          session_id: childId,
          max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS,
          ...(params.include_commands !== undefined ? { include_commands: params.include_commands } : {}),
          ...(params.slot_kinds !== undefined ? { slot_kinds: params.slot_kinds } : {}),
        },
        { signal: inner.signal },
      )
      [Symbol.asyncIterator]();

    const metaQueue = new CoalescingWatchQueue<WatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
      isTerminalEvent: (ev) => ev.type === "session_deleted",
    });
    const coalescer = new StreamEventCoalescer<WatchEvent>({
      throttleMs: this.streamThrottleMs,
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
    });
    let ready = false;
    const childState: {
      inFlight: boolean;
      done: boolean;
      result: { kind: "value"; res: IteratorResult<WatchEvent> } | { kind: "error"; err: unknown } | null;
    } = {
      inFlight: false,
      done: false,
      result: null,
    };
    let wakeLoop: (() => void) | null = null;
    let flushTimer: NodeJS.Timeout | null = null;
    const clearFlushTimer = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    };
    const notifyLoop = () => {
      const w = wakeLoop;
      wakeLoop = null;
      w?.();
    };
    const onAbort = () => {
      clearFlushTimer();
      inner.abort();
      notifyLoop();
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    if (ctx.signal?.aborted) inner.abort();

    const unsubscribe = this.hubBus.on("meta", (e) => {
      if (e.composite !== composite) return;
      const ev: WatchEvent = e.session
        ? { type: "session_upsert", session: projectSessionForWatch(e.session, includeCommands) }
        : { type: "session_deleted", session_id: composite };
      metaQueue.push(ev);
      if (ready) notifyLoop();
    });

    const ensureChildNext = () => {
      if (childState.inFlight || childState.result !== null || childState.done || inner.signal.aborted) return;
      childState.inFlight = true;
      childIter.next().then(
        (res) => {
          childState.inFlight = false;
          childState.result = { kind: "value", res };
          notifyLoop();
        },
        (err) => {
          childState.inFlight = false;
          childState.result = { kind: "error", err };
          notifyLoop();
        },
      );
    };

    if (!passive) {
      this.activeWatchers++;
      this.sessionWatchers.set(composite, (this.sessionWatchers.get(composite) ?? 0) + 1);
      // Pause hub-internal background interaction stream while an active user watchSession feeds observeWatchEvent.
      this.interactionWatcher.setExternalWatchActive(composite, true);
      // the user is looking at it: not unread
      const meta = this.stateDb.getSessionMeta(composite);
      if (meta?.unread) {
        this.stateDb.updateSessionMeta(composite, { unread: false });
        this.notifySessionMetaChanged(composite);
      }
    }
    try {
      while (!inner.signal.aborted) {
        if (ready) {
          const metaEv = metaQueue.shiftBuffered();
          if (metaEv) {
            if (metaEv.type === "session_deleted") {
              clearFlushTimer();
              coalescer.clear();
              this.legacyForwardedSlotIds.delete(composite);
              yield metaEv;
              return;
            }
            yield metaEv;
            continue;
          }
        }

        coalescer.flushDue();
        const readyEv = coalescer.shiftReady();
        if (readyEv) {
          if (!coalescer.hasPending) clearFlushTimer();
          yield readyEv;
          if (!ready) ready = true;
          if (readyEv.type === "session_deleted") {
            this.legacyForwardedSlotIds.delete(composite);
            return;
          }
          continue;
        }

        if (childState.result !== null) {
          const settled = childState.result;
          childState.result = null;
          if (settled.kind === "error") {
            if (inner.signal.aborted) return;
            clearFlushTimer();
            coalescer.flushAll();
            let pendingEv = coalescer.shiftReady();
            while (pendingEv) {
              yield pendingEv;
              if (!ready) ready = true;
              pendingEv = coalescer.shiftReady();
            }
            throw settled.err;
          }
          if (settled.res.done) {
            childState.done = true;
            clearFlushTimer();
            coalescer.flushAll();
            continue;
          }
          const ev = settled.res.value;
          if (ev.type === "snapshot") this.rememberObservedCaps(rt, ev.snapshot.session);
          else if (ev.type === "session_upsert") this.rememberObservedCaps(rt, ev.session);
          if (projection.slotKinds) {
            if (ev.type === "slot_summary_upsert" && !projection.slotKinds.includes(ev.slot.kind)) {
              let set = this.legacyForwardedSlotIds.get(composite);
              if (!set) {
                set = new Set();
                this.legacyForwardedSlotIds.set(composite, set);
              }
              set.add(ev.slot.id);
              this.hubBus.emit("legacySlot", { composite, event: { type: "slot_summary_upsert", slot: ev.slot } });
            } else if (ev.type === "slot_deleted" && this.legacyForwardedSlotIds.get(composite)?.delete(ev.slot_id)) {
              this.hubBus.emit("legacySlot", { composite, event: { type: "slot_deleted", slot_id: ev.slot_id } });
            }
          }
          const mapped = this.mapWatchEvent(agentId, composite, ev, projection);
          if (mapped) {
            coalescer.push(mapped, classifyWatchEvent(mapped));
          } else if (!ready) {
            ready = true;
          }
          continue;
        }

        if (childState.done) return;

        ensureChildNext();
        const waitMs = coalescer.msUntilFlush();
        if (waitMs !== null) {
          if (waitMs === 0) {
            coalescer.flushDue();
            continue;
          }
          clearFlushTimer();
          flushTimer = setTimeout(() => {
            flushTimer = null;
            notifyLoop();
          }, waitMs);
        } else {
          clearFlushTimer();
        }

        if (
          childState.result !== null ||
          coalescer.hasReady ||
          (ready && metaQueue.bufferedFrames > 0) ||
          inner.signal.aborted
        ) {
          continue;
        }
        await new Promise<void>((resolve) => {
          wakeLoop = resolve;
        });
      }
    } finally {
      clearFlushTimer();
      coalescer.clear();
      unsubscribe();
      metaQueue.abort();
      inner.abort();
      void childIter.return?.().catch(noop);
      ctx.signal?.removeEventListener("abort", onAbort);
      if (!passive) {
        this.activeWatchers--;
        const n = (this.sessionWatchers.get(composite) ?? 1) - 1;
        if (n <= 0) {
          this.sessionWatchers.delete(composite);
          this.interactionWatcher.setExternalWatchActive(composite, false);
          const liveChild = rt.childSessions.get(childId);
          if (
            this.onSessionNotification &&
            !this.disposed &&
            rt.process.handler &&
            liveChild &&
            (liveChild.status === "running" || liveChild.status === "waiting_interaction")
          ) {
            this.interactionWatcher.track(composite, rt.id, childId, rt.process.handler);
          }
        } else {
          this.sessionWatchers.set(composite, n);
        }
        this.lastActivityAt = this.now();
      }
    }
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

  async sendWithDedup(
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
    const dedupKey = params.client_msg_id.trim();
    const execute = (): Promise<SendResult> =>
      this.scoped(params.session_id, async (handler, childId, rt) => {
        this.recentlyInterrupted.delete(params.session_id);
        this.lastInterruptedAtBySession.delete(params.session_id);
        const sentNow = new Date(this.now()).toISOString();
        this.ensureMeta(rt, params.session_id, childId);
        // Record caller identity & source platform BEFORE `handler.send` so live `turn_upsert`/`item_upsert`
        // events emitted during send already carry `aa/author_platform` & `aa/author_label` for every watcher.
        this.recordSidecar(params.session_id, {
          itemKey: `msg:${params.client_msg_id}`,
          kind: "user_message",
          clientMsgId: params.client_msg_id,
        });
        const prevTurnCount = rt.childSessions.get(childId)?.turn_count ?? 0;
        let result: SendResult;
        try {
          result = await handler.send({ ...params, session_id: childId }, ctx);
        } catch (err) {
          this.telemetry?.recordAgentLifecycle({
            agentId: rt.id,
            op: "turn",
            outcome: "error",
            errorCode: classifyRuntimeErrorCode(err),
          });
          throw err;
        }
        this.ensureMeta(rt, params.session_id, childId);
        // Keep backend updated_at current immediately on send so recent ordering reflects user activity without waiting for turn end.
        const existing = this.stateDb.getSessionMeta(params.session_id);
        const cached = rt.childSessions.get(childId);
        if (this.telemetry) {
          const postTurnCount = cached?.turn_count ?? 0;
          const turnCount = Math.max(1, postTurnCount > prevTurnCount ? postTurnCount : prevTurnCount + 1);
          this.telemetry.recordTurnSent({
            agentId: rt.id,
            connection: resolveCallerTelemetryConnection(this.resolveCaller()),
            turnCount,
          });
          if (params.delivery === "steer") {
            this.telemetry.recordFeatureUsed("steer");
          }
        }
        const prevFloor = this.sessionFreshnessFloor.get(params.session_id);
        if (!prevFloor || sentNow > prevFloor) {
          this.sessionFreshnessFloor.set(params.session_id, sentNow);
        }
        if (existing && existing.updated_at < sentNow) {
          this.stateDb.updateSessionMeta(params.session_id, { updatedAt: sentNow });
          const projectCwd = this.resolveProjectCwd(rt.id, existing.cwd);
          if (projectCwd) {
            this.stateDb.touchProjectUpdatedAt(projectCwd, sentNow);
          }
          if (cached) {
            const bumped = this.normalizeSessionTimestamps(cached, sentNow);
            rt.childSessions.set(childId, bumped);
            this.cacheDb.upsertCachedSession(rt.id, {
              nativeSessionId: childId,
              cwd: existing.cwd,
              title: existing.title,
              updatedAt: bumped.updated_at,
            });
            this.broadcastSession(rt.id, bumped);
          }
        } else if (cached) {
          this.broadcastSession(rt.id, cached);
        }
        return result;
      });

    if (!dedupKey) {
      return { result: await execute(), deduplicated: false };
    }
    const { value, deduplicated } = await this.sendIdempotency.run(
      `${params.session_id}\0${params.slot_id ?? ""}\0${dedupKey}`,
      execute,
    );
    return { result: value, deduplicated };
  }

  private ensureMeta(rt: AgentRuntime, composite: string, childId: string): void {
    if (this.stateDb.getSessionMeta(composite)) return;
    const s = rt.childSessions.get(childId);
    if (s) this.persistChildSession(rt.id, s);
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    return this.scoped(params.session_id, (handler, childId) => handler.cancelQueued({ ...params, session_id: childId }, ctx));
  }

  async promoteQueued(params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" }, ctx: CallOptions): Promise<SendResult> {
    return this.scoped(params.session_id, (handler, childId) => handler.promoteQueued({ ...params, session_id: childId }, ctx));
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    if (!params.slot_id) {
      this.progressWatcher.untrack(params.session_id);
      const nowMs = this.now();
      this.recentlyInterrupted.set(params.session_id, nowMs);
      this.lastInterruptedAtBySession.delete(params.session_id);
      this.lastInterruptedAtBySession.set(params.session_id, new Date(nowMs).toISOString());
      if (this.lastInterruptedAtBySession.size > 500) {
        const oldest = this.lastInterruptedAtBySession.keys().next().value;
        if (oldest !== undefined) this.lastInterruptedAtBySession.delete(oldest);
      }
    }
    return this.scoped(params.session_id, (handler, childId) => handler.interrupt({ ...params, session_id: childId }, ctx));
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

  async runCommand(params: { session_id: ID; command_id: string; args?: string }, ctx: CallOptions): Promise<{ notice?: string }> {
    return this.scoped(params.session_id, (handler, childId) => handler.runCommand({ ...params, session_id: childId }, ctx));
  }

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      this.recentlyInterrupted.delete(params.session_id);
      this.lastInterruptedAtBySession.delete(params.session_id);
      this.recordSessionActor(params.session_id);
      const res = await handler.interact({ ...params, session_id: childId }, ctx);
      if (res.resolved) {
        this.ensureMeta(rt, params.session_id, childId);
        const itemId = this.interactionIndex.get(params.session_id)?.get(params.interaction_id)?.item_id;
        this.recordSidecar(params.session_id, {
          itemKey: `interaction:${params.interaction_id}`,
          kind: "interaction",
          extra: { interaction_id: params.interaction_id, action_id: params.action_id, ...(itemId ? { item_id: itemId } : {}) },
        });
        this.interactionWatcher.markResolved(params.session_id, params.interaction_id);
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
    const passive = !this.touch();
    const composite = params.session_id;
    const { agentId, childId } = this.parseSessionId(composite);
    const rt = await this.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.alignSession(rt, composite, childId);
    if (ctx.signal?.aborted) return;
    const handler = this.handlerOf(rt);
    const kindSet = params.kinds ? new Set(params.kinds) : null;

    const inner = new AbortController();
    const childIter = handler
      .watchSlots({ ...params, session_id: childId }, { signal: inner.signal })
      [Symbol.asyncIterator]();
    const legacyQueue = new CoalescingWatchQueue<SlotsWatchEvent>({
      maxBufferedFrames: this.watchMaxBufferedFrames,
      maxBufferedBytes: this.watchMaxBufferedBytes,
    });
    let ready = false;
    const childState: {
      inFlight: boolean;
      done: boolean;
      result: { kind: "value"; res: IteratorResult<SlotsWatchEvent> } | { kind: "error"; err: unknown } | null;
    } = {
      inFlight: false,
      done: false,
      result: null,
    };
    let wakeLoop: (() => void) | null = null;
    const notifyLoop = () => {
      const w = wakeLoop;
      wakeLoop = null;
      w?.();
    };
    const onAbort = () => {
      inner.abort();
      notifyLoop();
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    if (ctx.signal?.aborted) inner.abort();

    const unsubscribeLegacy = this.hubBus.on("legacySlot", (e) => {
      if (e.composite !== composite) return;
      if (e.event.type === "slot_summary_upsert" && kindSet && !kindSet.has(e.event.slot.kind)) return;
      legacyQueue.push(e.event);
      if (ready) notifyLoop();
    });

    const ensureChildNext = () => {
      if (childState.inFlight || childState.result !== null || childState.done || inner.signal.aborted) return;
      childState.inFlight = true;
      childIter.next().then(
        (res) => {
          childState.inFlight = false;
          childState.result = { kind: "value", res };
          notifyLoop();
        },
        (err) => {
          childState.inFlight = false;
          childState.result = { kind: "error", err };
          notifyLoop();
        },
      );
    };

    if (!passive) this.activeWatchers++;
    try {
      while (!inner.signal.aborted) {
        if (ready) {
          const legacyEv = legacyQueue.shiftBuffered();
          if (legacyEv) {
            yield legacyEv;
            continue;
          }
        }
        if (childState.result !== null) {
          const settled = childState.result;
          childState.result = null;
          if (settled.kind === "error") {
            if (inner.signal.aborted) return;
            throw settled.err;
          }
          if (settled.res.done) {
            childState.done = true;
            return;
          }
          if (!ready) ready = true;
          yield settled.res.value;
          continue;
        }
        if (childState.done) return;
        ensureChildNext();
        if (childState.result !== null || (ready && legacyQueue.bufferedFrames > 0) || inner.signal.aborted) {
          continue;
        }
        await new Promise<void>((resolve) => {
          wakeLoop = resolve;
        });
      }
    } finally {
      unsubscribeLegacy();
      legacyQueue.abort();
      inner.abort();
      void childIter.return?.().catch(noop);
      ctx.signal?.removeEventListener("abort", onAbort);
      if (!passive) {
        this.activeWatchers--;
        this.lastActivityAt = this.now();
      }
    }
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): Promise<SlotSnapshot> {
    return this.scoped(params.session_id, async (handler, childId) => {
      const snap = await handler.getSlot(
        { ...params, session_id: childId, max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS },
        ctx,
      );
      return this.mapSlotSnapshot(params.session_id, snap);
    });
  }

  async *watchSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): AsyncIterable<SlotWatchEvent> {
    const passive = !this.touch();
    const { agentId, childId } = this.parseSessionId(params.session_id);
    const rt = await this.ensureRunning(agentId);
    if (ctx.signal?.aborted) return;
    await this.alignSession(rt, params.session_id, childId);
    if (ctx.signal?.aborted) return;
    const handler = this.handlerOf(rt);
    if (!passive) this.activeWatchers++;
    try {
      const raw = handler.watchSlot(
        { ...params, session_id: childId, max_turns: params.max_turns ?? INITIAL_SNAPSHOT_DEFAULT_TURNS },
        ctx,
      );
      const self = this;
      const mappedSource: AsyncIterable<SlotWatchEvent> = {
        async *[Symbol.asyncIterator]() {
          for await (const ev of raw) {
            yield self.mapSlotEvent(params.session_id, ev);
          }
        },
      };
      let seenInitialSnapshot = false;
      for await (const ev of coalesceAsyncStream(mappedSource, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        throttleMs: this.streamThrottleMs,
        maxBufferedFrames: this.watchMaxBufferedFrames,
        maxBufferedBytes: this.watchMaxBufferedBytes,
        classify: (item) => {
          const directive = classifySlotWatchEvent(item, seenInitialSnapshot);
          if (item.type === "slot_snapshot" && !seenInitialSnapshot) {
            seenInitialSnapshot = true;
          }
          return directive;
        },
        isTerminal: (item) => item.type === "slot_deleted",
      })) {
        yield ev;
      }
    } finally {
      if (!passive) {
        this.activeWatchers--;
        this.lastActivityAt = this.now();
      }
    }
  }
}
