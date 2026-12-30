/**
 * `HubSessionIndex`: composite session IDs, manifest-driven scratch/worktree project
 * ownership, SWR session list merging, refresh, cold-open cwd alignment, and live
 * session notification orchestration for `MultiAgentAapHub`.
 */

import os from "node:os";

import {
  AapError,
  cap,
  projectSessionSummary,
  type AapHandler,
  type Session,
  type SessionsWatchEvent,
} from "@anywhere-labs/aap";

import { createSessionTranscriptLookup, type SessionTranscriptLookup } from "../../../common/session-transcript.js";
import {
  canonicalizePath,
  ensureSecureDirSync,
  isPathWithinDir,
  isTempCwd,
  isWorktreeCwd,
  resolveCanonicalProjectCwd,
  resolveScratchWorkspacesDir,
} from "../../../common/paths.js";
import type { SortMode } from "../../../contracts/timeline-types.js";
import type { RuntimeSessionHintsPatch } from "../../../plugin-sdk/index.js";
import type { CacheDb, CachedSessionSummary } from "../../../storage/cache-db.js";
import type { StateDb } from "../../../storage/state-db.js";
import type { HubEventBus } from "../hub-cordis.js";
import type {
  InteractionNotification,
  SessionInteractionWatcher,
} from "../session-interaction-watcher.js";
import type {
  ChecklistProgressSnapshot,
  SessionProgressWatcher,
} from "../session-progress-watcher.js";
import { selectionValues } from "../selection-policy.js";
import type { HubCatalogRegistry } from "./hub-catalog-registry.js";
import type { HubSessionOverlay } from "./hub-session-overlay.js";
import {
  AA_EXT,
  SLOW_REFRESH_PAGE_LIMIT,
  coldCapabilities,
  errMessage,
  type AgentRuntime,
  type SessionNotificationEvent,
  type SessionPushEventType,
  type SessionRefresh,
} from "./hub-types.js";

function isNotFound(err: unknown): boolean {
  return err instanceof AapError && err.code === "not_found";
}

export interface HubSessionIndexOptions {
  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly dataDir: string;
  readonly catalogRegistry: HubCatalogRegistry;
  readonly overlay: HubSessionOverlay;
  readonly hubBus: HubEventBus;
  readonly progressWatcher: SessionProgressWatcher;
  readonly interactionWatcher: SessionInteractionWatcher;
  readonly sessionWatchers: Map<string, number>;
  readonly getRuntime: (agentId: string) => AgentRuntime | undefined;
  readonly isSleeping: () => boolean;
  readonly isDisposed: () => boolean;
  readonly now: () => number;
  readonly refreshDebounceMs: number;
  readonly onSessionNotification?: (event: SessionNotificationEvent) => void;
  readonly onProjectsChanged?: () => void;
  readonly onHintsPatch: (agentId: string, patch: RuntimeSessionHintsPatch) => void;
  readonly log: (level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;
}

export class HubSessionIndex {
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly dataDir: string;
  private readonly catalogRegistry: HubCatalogRegistry;
  private readonly overlay: HubSessionOverlay;
  private readonly hubBus: HubEventBus;
  private readonly progressWatcher: SessionProgressWatcher;
  private readonly interactionWatcher: SessionInteractionWatcher;
  private readonly sessionWatchers: Map<string, number>;
  private readonly getRuntime: (agentId: string) => AgentRuntime | undefined;
  private readonly isSleeping: () => boolean;
  private readonly isDisposed: () => boolean;
  private readonly now: () => number;
  private readonly refreshDebounceMs: number;
  private readonly onSessionNotification: ((event: SessionNotificationEvent) => void) | undefined;
  private readonly onProjectsChanged: (() => void) | undefined;
  private readonly onHintsPatch: (agentId: string, patch: RuntimeSessionHintsPatch) => void;
  private readonly log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    fields?: Record<string, unknown>,
  ) => void;

  readonly lastViewJson = new Map<string, string>();
  readonly lastSummaryViewJson = new Map<string, string>();
  private readonly pendingNewProjectCwds = new Map<string, number>();
  private readonly transcriptLookups = new Map<string, { key: string; lookup: SessionTranscriptLookup }>();

  constructor(options: HubSessionIndexOptions) {
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.dataDir = options.dataDir;
    this.catalogRegistry = options.catalogRegistry;
    this.overlay = options.overlay;
    this.hubBus = options.hubBus;
    this.progressWatcher = options.progressWatcher;
    this.interactionWatcher = options.interactionWatcher;
    this.sessionWatchers = options.sessionWatchers;
    this.getRuntime = options.getRuntime;
    this.isSleeping = options.isSleeping;
    this.isDisposed = options.isDisposed;
    this.now = options.now;
    this.refreshDebounceMs = options.refreshDebounceMs;
    this.onSessionNotification = options.onSessionNotification;
    this.onProjectsChanged = options.onProjectsChanged;
    this.onHintsPatch = options.onHintsPatch;
    this.log = options.log;
  }

  defaultCwd(): string {
    return this.stateDb.getSettings().defaultCwd ?? os.homedir();
  }

  scratchRootDir(): string {
    return resolveScratchWorkspacesDir(this.dataDir);
  }

  ensureScratchRootDir(): string {
    const dir = this.scratchRootDir();
    ensureSecureDirSync(dir);
    return dir;
  }

  resolveExplicitCwd(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const expanded = trimmed.replace(/^~(?=$|[\\/])/u, () => os.homedir());
    return canonicalizePath(expanded);
  }

  resolveProjectCwd(agentId: string, cwd: string): string | null {
    return resolveCanonicalProjectCwd(cwd, {
      scratchRoot: this.scratchRootDir(),
      agentScratchDirs: this.catalogRegistry.effectiveScratchDirs(agentId),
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
    for (const id of this.catalogRegistry.knownAgentIds()) {
      for (const dir of this.catalogRegistry.effectiveScratchDirs(id)) {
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

  composite(agentId: string, childId: string): string {
    return `${agentId}:${childId}`;
  }

  parseSessionId(composite: string): { agentId: string; childId: string } {
    const idx = composite.indexOf(":");
    if (idx <= 0 || idx === composite.length - 1) {
      throw new AapError("not_found", `Session not found: ${composite}`);
    }
    const agentId = composite.slice(0, idx);
    const childId = composite.slice(idx + 1);
    if (!this.catalogRegistry.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Session not found: ${composite} (unknown agent ${agentId})`);
    }
    return { agentId, childId };
  }

  normalizeSessionTimestamps(s: Session, floorIso?: string): Session {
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

  beginPendingNewProjectCreate(agentId: string, hintCwd?: string): {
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

  persistChildSession(
    agentId: string,
    raw: Session,
    batch = false,
    opts?: { insertAt?: "start" | "end"; promoteAutoProject?: boolean },
  ): void {
    if (!batch) this.getRuntime(agentId)?.refreshing?.changed.add(raw.id);
    const composite = this.composite(agentId, raw.id);
    const floor = this.overlay.sessionFreshnessFloor.get(composite);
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
      // Push incremental RuntimeSessionHints updates when a new trackable session or fork parent is discovered.
      if (!existing) {
        const hintsPatch: RuntimeSessionHintsPatch = {
          ...(this.stateDb.canAutoTitleSession(composite) ? { addAutoTitleAllowed: [s.id] } : {}),
          ...(s.forked_from ? { forkParentsSet: { [s.id]: s.forked_from.session_id } } : {}),
        };
        if (hintsPatch.addAutoTitleAllowed || hintsPatch.forkParentsSet) {
          this.onHintsPatch(agentId, hintsPatch);
        }
      } else if ((existing.forked_from ?? null) !== forkedFrom && s.forked_from) {
        this.onHintsPatch(agentId, { forkParentsSet: { [s.id]: s.forked_from.session_id } });
      }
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
      this.cacheDb.upsertCachedSession(agentId, {
        nativeSessionId: s.id,
        cwd,
        title: s.title,
        updatedAt: s.updated_at,
      });
    }
  }

  ensureMeta(rt: AgentRuntime, composite: string, childId: string): void {
    if (this.stateDb.getSessionMeta(composite)) return;
    const s = rt.childSessions.get(childId);
    if (s) this.persistChildSession(rt.id, s);
  }

  mapSession(agentId: string, raw: Session): Session {
    const s = this.normalizeSessionTimestamps(raw);
    const composite = this.composite(agentId, s.id);
    let meta = this.stateDb.getSessionMeta(composite);
    if (!meta) {
      this.persistChildSession(agentId, s);
      meta = this.stateDb.getSessionMeta(composite);
    }
    const forkedFrom = s.forked_from
      ? { ...s.forked_from, session_id: this.composite(agentId, s.forked_from.session_id) }
      : undefined;
    const { forked_from: _drop, ...rest } = s;
    void _drop;
    const updatedAt = meta?.updated_at && meta.updated_at > s.updated_at ? meta.updated_at : s.updated_at;
    const actor = this.overlay.resolveSessionActor(composite);
    const lastInterruptedAt = this.overlay.lastInterruptedAtBySession.get(composite);
    const pendingInteractions = this.interactionWatcher.getPending(composite);
    return {
      ...rest,
      id: composite,
      cwd: meta?.cwd ?? canonicalizePath(s.cwd ?? this.defaultCwd()),
      title: meta?.title || s.title,
      updated_at: updatedAt,
      agent: { ...s.agent, id: agentId },
      native_session_id: s.native_session_id ?? s.id,
      selections: this.overlay.prioritizeManagedModelSelections(agentId, s.selections),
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

  sessionFromMeta(meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>): Session {
    const agentId = meta.agent_id;
    const actor = this.overlay.resolveSessionActor(meta.id);
    return {
      id: meta.id,
      agent: { id: agentId, title: this.catalogRegistry.agentName(agentId) },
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

  viewOfMeta(meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>): Session {
    const rt = this.getRuntime(meta.agent_id);
    const live = rt?.childSessions.get(meta.native_session_id);
    return live ? this.mapSession(meta.agent_id, live) : this.sessionFromMeta(meta);
  }

  summaryDiffKey(summary: Session): string {
    if (!summary.ext || !(AA_EXT.layout in summary.ext)) {
      return JSON.stringify(summary);
    }
    const { [AA_EXT.layout]: _ignoredLayout, ...restExt } = summary.ext;
    return JSON.stringify({
      ...summary,
      ...(Object.keys(restExt).length > 0 ? { ext: restExt } : { ext: undefined }),
    });
  }

  broadcastSession(agentId: string, child: Session): void {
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
      this.hubBus.emit("sessions", {
        event: { type: "session_upsert", session: summary },
        agentId,
        cwd: view.cwd,
      });
    }
  }

  removeSessionLocal(agentId: string, childId: string): void {
    this.getRuntime(agentId)?.refreshing?.changed.add(childId);
    const composite = this.composite(agentId, childId);
    const meta = this.stateDb.getSessionMeta(composite);
    this.stateDb.deleteSessionMeta(composite);
    this.cacheDb.deleteCachedSession(agentId, childId);
    this.overlay.deleteSessionState(composite);
    this.lastViewJson.delete(composite);
    this.lastSummaryViewJson.delete(composite);
    this.onHintsPatch(agentId, {
      removeAutoTitleAllowed: [childId],
      resolvedInteractionsClear: [childId],
    });
    this.hubBus.emit("sessions", {
      event: { type: "session_deleted", session_id: composite },
      agentId,
      cwd: meta?.cwd,
    });
    this.hubBus.emit("meta", { composite, session: null });
  }

  notifySessionMetaChanged(sessionId: string): void {
    const meta = this.stateDb.getSessionMeta(sessionId);
    if (!meta) return;
    this.getRuntime(meta.agent_id)?.refreshing?.changed.add(meta.native_session_id);
    // Sync auto-title allowlist hint when custom_title changes via `aa.v3.Device` or `renameSession`.
    if (this.stateDb.canAutoTitleSession(sessionId)) {
      this.onHintsPatch(meta.agent_id, { addAutoTitleAllowed: [meta.native_session_id] });
    } else {
      this.onHintsPatch(meta.agent_id, { removeAutoTitleAllowed: [meta.native_session_id] });
    }
    const view = this.viewOfMeta(meta);
    const summary = projectSessionSummary(view);
    this.lastViewJson.set(view.id, JSON.stringify(view));
    const summaryJson = this.summaryDiffKey(summary);
    if (this.lastSummaryViewJson.get(view.id) !== summaryJson) {
      this.lastSummaryViewJson.set(view.id, summaryJson);
      this.hubBus.emit("sessions", {
        event: { type: "session_upsert", session: summary },
        agentId: meta.agent_id,
        cwd: view.cwd,
      });
    }
    this.hubBus.emit("meta", { composite: view.id, session: view });
  }

  private transcriptLookup(agentId: string): SessionTranscriptLookup | undefined {
    const dirs = this.catalogRegistry.sessionTranscriptDirs(agentId);
    if (!dirs?.length) return undefined;
    const key = dirs.join("\0");
    const cached = this.transcriptLookups.get(agentId);
    if (cached?.key === key) return cached.lookup;
    const lookup = createSessionTranscriptLookup(dirs);
    this.transcriptLookups.set(agentId, { key, lookup });
    return lookup;
  }

  /**
   * ACP agents without `session/list` (e.g. CodeBuddy `--acp`) cannot refresh `updated_at` through
   * the protocol. Advance known sessions from their local transcript mtime so lists keep sorting
   * and timestamps don't freeze at the first-loaded value.
   */
  private applyLocalTranscriptFreshness(
    meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>,
    notify: boolean,
  ): NonNullable<ReturnType<StateDb["getSessionMeta"]>> {
    const lookup = this.transcriptLookup(meta.agent_id);
    if (!lookup) return meta;
    const mtimeMs = lookup.mtimeMs(meta.native_session_id);
    if (mtimeMs === undefined) return meta;
    const updatedAt = new Date(mtimeMs).toISOString();
    if (updatedAt <= meta.updated_at) return meta;
    const touched = this.stateDb.touchSessionUpdatedAt(meta.id, updatedAt);
    if (!touched) return meta;
    this.cacheDb.upsertCachedSession(meta.agent_id, {
      nativeSessionId: touched.native_session_id,
      cwd: touched.cwd,
      title: touched.title,
      updatedAt: touched.updated_at,
    });
    if (notify) this.notifySessionMetaChanged(meta.id);
    return touched;
  }

  private refreshLocalSessionTranscripts(agentId: string, notify: boolean): void {
    for (const meta of this.stateDb.listSessionsMeta({ agentId })) {
      this.applyLocalTranscriptFreshness(meta, notify);
    }
  }

  listViews(filter: { agent?: string | undefined; cwd?: string | undefined }): Session[] {
    for (const row of this.cacheDb.listCachedSessions()) {
      if (!this.catalogRegistry.isEnabled(row.agentId)) continue;
      if (this.stateDb.isSessionDismissed(this.composite(row.agentId, row.nativeSessionId))) continue;
      if (!this.stateDb.getSessionMetaByNative(row.agentId, row.nativeSessionId)) {
        this.persistCachedSummary(row);
      }
    }
    const sortMode: SortMode = this.stateDb.getSettings().sortMode;
    const cwd = filter.cwd ? canonicalizePath(filter.cwd) : undefined;
    const out: Session[] = [];
    for (const meta of this.stateDb.listSessionsMeta({
      sortMode,
      ...(filter.agent ? { agentId: filter.agent } : {}),
      ...(cwd ? { cwd } : {}),
    })) {
      if (!this.catalogRegistry.isEnabled(meta.agent_id)) continue;
      out.push(projectSessionSummary(this.viewOfMeta(this.applyLocalTranscriptFreshness(meta, false))));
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

  async refreshSessions(
    options: { agentId?: string; force?: boolean } = {},
  ): Promise<{ refreshed: string[]; skipped: Record<string, string> }> {
    const refreshed: string[] = [];
    const skipped: Record<string, string> = {};
    const targets = options.agentId ? [options.agentId] : this.catalogRegistry.enabledAgentIds();
    if (options.agentId && !this.catalogRegistry.isKnownAgent(options.agentId)) {
      throw new AapError("not_found", `Unknown agent: ${options.agentId}`);
    }
    await Promise.all(
      targets.map(async (id) => {
        if (!this.catalogRegistry.isEnabled(id)) {
          skipped[id] = "not_enabled";
          return;
        }
        const rt = this.getRuntime(id);
        if (!rt || rt.process.status !== "running") {
          skipped[id] = this.isSleeping() ? "sleeping" : "not_running";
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

  refreshRuntime(rt: AgentRuntime, _opts: { force: boolean }): Promise<void> {
    if (rt.refreshing) return rt.refreshing.promise;
    // Publish the flight before calling an adapter, including one that emits synchronously.
    const refresh: SessionRefresh = {
      changed: new Set(),
      promise: Promise.resolve()
        .then(() => this.doRefresh(rt, refresh))
        .finally(() => {
          if (rt.refreshing === refresh) rt.refreshing = null;
        }),
    };
    rt.refreshing = refresh;
    return refresh.promise;
  }

  private async doRefresh(rt: AgentRuntime, refresh: SessionRefresh): Promise<void> {
    const handler = rt.process.handler;
    const isCurrent = () =>
      rt.refreshing === refresh && rt.process.handler === handler &&
      this.getRuntime(rt.id) === rt && !this.isDisposed();
    if (!handler || !isCurrent()) return;
    const { changed } = refresh;
    const previousIds = this.stateDb.listSessionsMeta({ agentId: rt.id }).map((m) => m.native_session_id);
    const listed = new Map<string, Session>();
    let cursor: string | undefined;
    for (let page = 0; page < SLOW_REFRESH_PAGE_LIMIT; page++) {
      const res = await handler.getSessions({ ...(cursor ? { cursor } : {}) }, {});
      if (!isCurrent()) return;
      for (const s of res.sessions) listed.set(s.id, s);
      cursor = res.next_cursor;
      if (!cursor) break;
    }
    rt.lastRefreshAt = this.now();
    // Some adapters only list by cwd. An empty global listing cannot establish deletion.
    if (!listed.size) {
      this.refreshLocalSessionTranscripts(rt.id, true);
      return;
    }
    // Without `session/list` (CodeBuddy `--acp`), the engine only knows sessions loaded in this runtime;
    // missing rows must not delete persisted sessions.
    const complete = !cursor && this.catalogRegistry.hasAuthoritativeSessionList(rt.id);

    // A watch or local mutation can supersede any page, even with identical timestamps.
    // Keep its live value (or deletion) in all three stores and emit no stale event.
    for (const id of listed.keys()) {
      if (changed.has(id) || this.stateDb.isSessionDismissed(this.composite(rt.id, id))) listed.delete(id);
    }
    const missing = (id: string) => !changed.has(id) && !listed.has(id);
    if (complete) {
      for (const id of rt.childSessions.keys()) if (missing(id)) rt.childSessions.delete(id);
    }
    this.stateDb.transaction(() => {
      for (const s of listed.values()) {
        rt.childSessions.set(s.id, s);
        this.persistChildSession(rt.id, s, true);
      }
    });
    this.cacheDb.replaceAgentCachedSessions(
      rt.id,
      [...listed.values()].map((s) => ({
        nativeSessionId: s.id,
        cwd: canonicalizePath(s.cwd ?? this.defaultCwd()),
        title: s.title,
        updatedAt: s.updated_at,
      })),
      { preserveUnlisted: complete ? changed : "all" },
    );
    if (complete) {
      for (const id of previousIds) if (missing(id)) this.removeSessionLocal(rt.id, id);
    }
    this.refreshLocalSessionTranscripts(rt.id, true);
    for (const s of listed.values()) this.broadcastSession(rt.id, s);
    this.log("debug", "session list refreshed", { agent_id: rt.id, sessions: listed.size, partial: !complete });
  }

  alignSession(
    rt: AgentRuntime,
    composite: string,
    childId: string,
    handlerOf: (rt: AgentRuntime) => AapHandler,
    signal?: AbortSignal,
  ): Promise<void> {
    if (rt.aligned.has(childId)) return Promise.resolve();
    if (signal?.aborted) return Promise.resolve();
    const waitAbortable = (promise: Promise<void>): Promise<void> => {
      if (!signal) return promise;
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    };
    const inflight = rt.aligning.get(childId);
    if (inflight) return waitAbortable(inflight);
    const run = (async () => {
      const handler = handlerOf(rt);
      try {
        await handler.getSession({ session_id: childId }, signal ? { signal } : {});
        rt.aligned.add(childId);
        return;
      } catch (err) {
        if (signal?.aborted || !isNotFound(err)) return;
      }
      const metaCwd =
        this.stateDb.getSessionMeta(composite)?.cwd ??
        this.cacheDb.listCachedSessions().find((r) => r.agentId === rt.id && r.nativeSessionId === childId)?.cwd;
      if (!metaCwd) return;
      try {
        let cursor: string | undefined;
        for (let page = 0; page < SLOW_REFRESH_PAGE_LIMIT; page++) {
          if (signal?.aborted) return;
          const res = await handler.getSessions(
            { cwd: metaCwd, ...(cursor ? { cursor } : {}) },
            signal ? { signal } : {},
          );
          let found = false;
          for (const s of res.sessions) {
            rt.refreshing?.changed.add(s.id);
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
        if (!signal?.aborted) {
          this.log("debug", "cwd alignment failed", { agent_id: rt.id, error: errMessage(err) });
        }
      }
    })().finally(() => {
      if (rt.aligning.get(childId) === run) rt.aligning.delete(childId);
    });
    rt.aligning.set(childId, run);
    return waitAbortable(run);
  }

  onChildSessionsEvent(rt: AgentRuntime, ev: SessionsWatchEvent): void {
    if (ev.type === "sessions_snapshot") {
      const visible = ev.sessions.filter(
        (s) => !this.stateDb.isSessionDismissed(this.composite(rt.id, s.id)),
      );
      const next = new Map(visible.map((s) => [s.id, s] as const));
      for (const id of rt.childSessions.keys()) {
        if (next.has(id)) continue;
        rt.refreshing?.changed.add(id);
        rt.childSessions.delete(id);
      }
      for (const s of visible) this.applyChildSession(rt, s, { fromSnapshot: true });
    } else if (ev.type === "session_upsert") {
      if (this.stateDb.isSessionDismissed(this.composite(rt.id, ev.session.id))) return;
      this.applyChildSession(rt, ev.session, { fromSnapshot: false });
    } else if (ev.type === "session_deleted") {
      const composite = this.composite(rt.id, ev.session_id);
      this.progressWatcher.untrack(composite);
      this.interactionWatcher.removeSession(composite);
      rt.childSessions.delete(ev.session_id);
      this.removeSessionLocal(rt.id, ev.session_id);
    }
  }

  private lookupLiveChildSession(composite: string): { rt: AgentRuntime; s: Session } | null {
    const idx = composite.indexOf(":");
    if (idx <= 0 || idx === composite.length - 1) return null;
    const rt = this.getRuntime(composite.slice(0, idx));
    const s = rt?.childSessions.get(composite.slice(idx + 1));
    if (!rt || !s) return null;
    return { rt, s };
  }

  handleChecklistProgress(composite: string, progress: ChecklistProgressSnapshot): void {
    if (!this.onSessionNotification || this.overlay.recentlyInterrupted.has(composite)) return;
    const found = this.lookupLiveChildSession(composite);
    if (!found) return;
    if (found.s.status !== "running" && found.s.status !== "waiting_interaction") return;
    this.emitSessionNotification(found.rt, found.s, "progress", { progress });
  }

  handleLiveInteraction(composite: string, notif: InteractionNotification): void {
    if (!this.onSessionNotification || this.overlay.recentlyInterrupted.has(composite)) return;
    const found = this.lookupLiveChildSession(composite);
    if (!found) return;
    this.emitSessionNotification(found.rt, found.s, notif.eventType, {
      eventId: `int:${composite}:${notif.interaction.id}`,
      interactionId: notif.interaction.id,
      interactionRole: notif.interaction.role,
      blocking: notif.interaction.blocking !== false,
      interactionTitle: notif.interaction.title,
    });
  }

  handleFallbackApproval(composite: string): void {
    if (!this.onSessionNotification || this.overlay.recentlyInterrupted.has(composite)) return;
    const found = this.lookupLiveChildSession(composite);
    if (!found || found.s.status !== "waiting_interaction") return;
    const turnSeq = this.overlay.turnSeqOf(composite);
    this.emitSessionNotification(found.rt, found.s, "approval", {
      turnKey: String(turnSeq),
      eventId: `turn:${composite}:${turnSeq}:approval`,
      blocking: true,
    });
  }

  handlePendingInteractionsChanged(composite: string): void {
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
    const agentName = rt.lastDescriptor?.title?.trim() || this.catalogRegistry.agentName(rt.id);
    const title = s.title?.trim() || agentName;
    const activeWatchers = this.sessionWatchers.get(composite) ?? 0;
    const actor = this.overlay.resolveSessionActor(composite);
    const turnKey = extra?.turnKey ?? String(this.overlay.turnSeqOf(composite));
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
    this.overlay.seedForkedInteractionHistory(rt.id, s.id, s.forked_from?.session_id);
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
      const turnSeq = this.overlay.bumpTurnSeq(composite);
      this.overlay.clearInterrupted(composite);
      if (!opts?.fromSnapshot) {
        this.emitSessionNotification(rt, s, "started", {
          turnKey: String(turnSeq),
          eventId: `turn:${composite}:${turnSeq}:started`,
        });
      }
    } else if (s.status === "running" && before?.status === "waiting_interaction") {
      this.interactionWatcher.onResumedRunning(composite);
    }
    const interruptedAt = this.overlay.recentlyInterrupted.get(composite);
    const wasRecentlyInterrupted = interruptedAt !== undefined && this.now() - interruptedAt < 15_000;
    this.persistChildSession(rt.id, s);
    if (wasActive && !isActive) {
      if (interruptedAt !== undefined) {
        this.overlay.recentlyInterrupted.delete(composite);
      }
      if (!wasRecentlyInterrupted && (this.sessionWatchers.get(composite) ?? 0) === 0) {
        this.stateDb.updateSessionMeta(composite, { unread: true });
      }
      if (!this.isDisposed()) {
        rt.watchHandle?.scheduleTurnEndRefresh();
      }
    }
    if (!opts?.fromSnapshot) {
      const turnSeq = this.overlay.turnSeqOf(composite);
      if (s.status === "waiting_interaction" && before?.status !== "waiting_interaction") {
        this.interactionWatcher.onWaitingInteractionStatus(composite);
      } else if (wasActive && !isActive && wasRecentlyInterrupted) {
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

  purgeAgentSessions(agentId: string): void {
    for (const meta of this.stateDb.listSessionsMeta({ agentId })) {
      this.stateDb.deleteSessionMeta(meta.id);
      this.overlay.deleteSessionState(meta.id);
    }
    this.cacheDb.deleteAgentCachedSessions(agentId);
    this.cacheDb.invalidateAgentCaps(agentId);
    this.cacheDb.invalidateSubscriptionUsage(agentId);
  }
}
