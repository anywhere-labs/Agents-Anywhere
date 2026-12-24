import os from "node:os";

import {
  AapError,
  type AapHandler,
  type CallOptions,
  type CommandInvocation,
  type ContentPart,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ID,
  type RunSessionActionResponse,
  type Selection,
  type SelectionValue,
  type SendResult,
  type Session,
  type Turn,
} from "@anywhere-labs/aap";

import type { CallerIdentity } from "../../../common/caller.js";
import { TtlIdempotencyCache } from "../../../common/idempotency-cache.js";
import { allocateScratchWorkspaceSync, canonicalizePath } from "../../../common/paths.js";
import type { CacheDb } from "../../../storage/cache-db.js";
import type { CustomAgentRecord, StateDb } from "../../../storage/state-db.js";
import {
  classifyRuntimeErrorCode,
  resolveCallerTelemetryConnection,
  type TelemetrySink,
} from "../../telemetry/telemetry-reporter.js";
import { findCatalogAgent, type CatalogAgent } from "../agent-catalog.js";
import {
  filterCompatibleRememberedDraft,
  filterRememberedSelections,
  isCreateOnlySelectionId,
  isModelSelection,
  isPermissionSelection,
  selectionValues,
  valueFitsSelection,
} from "../selection-policy.js";
import {
  buildSessionExportResponse,
  loadSessionExportSource,
  SessionExportCache,
  type ExportSessionContextRequest,
  type ExportSessionContextResponse,
} from "../session-export.js";
import { noop, type AgentCapsCache, type AgentRuntime } from "./types.js";

export interface HubSessionMutationsHost {
  stateDb: StateDb;
  cacheDb: CacheDb;
  dataDir: string;
  catalog: readonly CatalogAgent[];
  telemetry: TelemetrySink | undefined;
  now: () => number;
  idempotencyTtlMs?: number;
  touch: () => boolean;
  pickAgent: (agent: string | undefined) => string;
  parseSessionId: (composite: string) => { agentId: string; childId: string };
  isEnabled: (agentId: string) => boolean;
  customAgent: (agentId: string) => CustomAgentRecord | null;
  getRuntime: (agentId: string) => AgentRuntime | undefined;
  ensureRunning: (agentId: string) => Promise<AgentRuntime>;
  handlerOf: (rt: AgentRuntime) => AapHandler;
  needingAuth: <T>(rt: AgentRuntime, call: () => Promise<T>) => Promise<T>;
  scoped: <T>(
    composite: string,
    fn: (handler: AapHandler, childId: string, rt: AgentRuntime) => Promise<T>,
  ) => Promise<T>;
  resolveCaller: () => CallerIdentity | undefined;
  resolveExplicitCwd: (raw?: string) => string | undefined;
  defaultCwd: () => string;
  resolveProjectCwd: (agentId: string, cwd: string) => string | null;
  managedModelPrefixes: (agentId: string) => string[];
  isRememberedSelectionCompatible: (
    agentId: string,
    sel: Pick<Selection, "id" | "role"> | undefined,
    selId: string,
    value: unknown,
  ) => boolean;
  normalizeSessionTimestamps: (s: Session, floorIso?: string) => Session;
  persistChildSession: (
    agentId: string,
    raw: Session,
    batch?: boolean,
    opts?: { insertAt?: "start" | "end"; promoteAutoProject?: boolean },
  ) => void;
  persistCaps: (rt: AgentRuntime, patch: Partial<AgentCapsCache>) => void;
  rememberObservedCaps: (rt: AgentRuntime, observed: Session) => void;
  recordSessionActor: (composite: string) => void;
  recordSidecar: (
    composite: string,
    input: { itemKey: string; kind: string; clientMsgId?: string; extra?: Record<string, unknown> },
  ) => void;
  clearInterruptGuard: (composite: string) => void;
  seedForkedInteractionHistory: (agentId: string, childId: string, forkedFromChildId?: string) => void;
  ensureMeta: (rt: AgentRuntime, composite: string, childId: string) => void;
  broadcastSession: (agentId: string, child: Session) => void;
  removeSessionLocal: (agentId: string, childId: string) => void;
  notifySessionMetaChanged: (sessionId: string) => void;
  mapSession: (agentId: string, raw: Session) => Session;
  mapTurn: (composite: string, turn: Turn) => Turn;
  viewOfMeta: (meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>) => Session;
}

/**
 * Owns session creation/send idempotency caches, freshness timestamp floors, in-flight new-project
 * refcounts, export caching, and all session write mutations (`create`, `send`, `rename`, `archive`,
 * `fork`, `rewind`, `runSessionAction`, `exportSessionContext`).
 */
export class HubSessionMutations {
  private readonly host: HubSessionMutationsHost;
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
  private readonly exportCache = new SessionExportCache();

  constructor(host: HubSessionMutationsHost) {
    this.host = host;
    this.createSessionStageIdempotency = new TtlIdempotencyCache({
      ...(host.idempotencyTtlMs !== undefined ? { ttlMs: host.idempotencyTtlMs } : {}),
      maxEntries: 512,
      now: host.now,
    });
    this.createIdempotency = new TtlIdempotencyCache<CreateSessionResponse>({
      ...(host.idempotencyTtlMs !== undefined ? { ttlMs: host.idempotencyTtlMs } : {}),
      maxEntries: 512,
      now: host.now,
    });
    this.sendIdempotency = new TtlIdempotencyCache<SendResult>({
      ...(host.idempotencyTtlMs !== undefined ? { ttlMs: host.idempotencyTtlMs } : {}),
      maxEntries: 1024,
      now: host.now,
    });
  }

  getFreshnessFloor(composite: string): string | undefined {
    return this.sessionFreshnessFloor.get(composite);
  }

  clearFreshnessFloor(composite: string): void {
    this.sessionFreshnessFloor.delete(composite);
  }

  hasPendingNewProjectCwd(projectCwd: string): boolean {
    return this.pendingNewProjectCwds.has(projectCwd);
  }

  private beginPendingNewProjectCreate(agentId: string, hintCwd?: string): {
    preExistingProjectCwds: Set<string>;
    release: () => void;
  } {
    const preExistingProjectCwds = new Set(this.host.stateDb.listProjects({ includeArchived: true }).map((p) => p.cwd));
    const projectCwd = hintCwd ? this.host.resolveProjectCwd(agentId, hintCwd) : null;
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

  async createSessionWithDedup(
    params: CreateSessionRequest,
    ctx: CallOptions,
  ): Promise<{ response: CreateSessionResponse; deduplicated: boolean }> {
    this.host.touch();
    const agentId = this.host.pickAgent(params.agent);
    const requestId = params.client_request_id?.trim();
    const dedupKey = requestId ? `${agentId}\0${requestId}` : undefined;
    // Any title at creation can disable the runtime's own naming (including external AAP agents).
    const { initial_send: initialSend, agent: _agent, title, ...rest } = params;
    void _agent;

    const createStage = async (): Promise<{ childId: string; composite: string; session: Session }> => {
      const rt = await this.host.ensureRunning(agentId);
      const handler = this.host.handlerOf(rt);
      const explicit = params.selections ?? {};
      const lastConfig = this.host.stateDb.getLastSessionConfig(agentId) ?? {};
      const managedPrefixes = this.host.managedModelPrefixes(agentId);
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
      const cwd = this.host.resolveExplicitCwd(params.cwd) ?? allocateScratchWorkspaceSync(this.host.dataDir, this.host.now);
      const pendingProject = this.beginPendingNewProjectCreate(agentId, cwd);
      let created: CreateSessionResponse;
      try {
        try {
          created = await this.host.needingAuth(rt, () =>
            handler.createSession({ ...rest, agent: agentId, cwd, selections: createSelections }, ctx),
          );
        } catch (err) {
          if (Object.keys(createOnlyRemembered).length === 0 || !(err instanceof AapError) || err.code !== "invalid_argument") {
            throw err;
          }
          created = await this.host.needingAuth(rt, () =>
            handler.createSession({ ...rest, agent: agentId, cwd, selections: explicit }, ctx),
          );
        }
      } finally {
        pendingProject.release();
      }
      const createdNow = new Date(this.host.now()).toISOString();
      const initialSession = this.host.normalizeSessionTimestamps(created.session, createdNow);
      const childId = initialSession.id;
      const composite = `${agentId}:${childId}`;
      const resolvedCreatedProject = this.host.resolveProjectCwd(agentId, canonicalizePath(initialSession.cwd ?? cwd));
      const promoteAutoProject = Boolean(
        resolvedCreatedProject && !pendingProject.preExistingProjectCwds.has(resolvedCreatedProject),
      );
      this.sessionFreshnessFloor.set(composite, createdNow);
      this.host.stateDb.undismissSession(composite);
      rt.aligned.add(childId);
      rt.childSessions.set(childId, initialSession);
      this.host.persistChildSession(agentId, initialSession, false, { insertAt: "start", promoteAutoProject });
      this.host.recordSessionActor(composite);
      if (this.host.telemetry) {
        const catalogEntry = findCatalogAgent(this.host.catalog, agentId);
        const customEntry = catalogEntry ? undefined : this.host.customAgent(agentId);
        const transport = catalogEntry
          ? catalogEntry.native
            ? "native"
            : "acp"
          : customEntry
            ? customEntry.protocol === "aap"
              ? "native"
              : "acp"
            : "unknown";
        this.host.telemetry.recordSessionCreated({
          agentId,
          transport,
          connection: resolveCallerTelemetryConnection(this.host.resolveCaller()),
        });
      }
      // Explicit API / CLI names belong to AA. Record them before the first send, without naming the native thread.
      if (title?.trim() && this.host.stateDb.canAutoTitleSession(composite)) {
        this.host.stateDb.setSessionCustomTitle(composite, title);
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
          !this.host.isRememberedSelectionCompatible(agentId, sel, id, value) ||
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
        session = this.host.normalizeSessionTimestamps(
          (await handler.getSession({ session_id: childId }, ctx)).session,
          createdNow,
        );
        rt.childSessions.set(childId, session);
      } catch {
        // keep what create returned
      }
      this.host.persistChildSession(agentId, session);
      this.host.stateDb.updateSessionMeta(composite, { selections: selectionValues(session.selections) });
      this.host.stateDb.setLastSessionConfig(
        agentId,
        filterRememberedSelections(session.selections, { ...lastConfig, ...selectionValues(session.selections) }),
      );
      this.host.persistCaps(rt, {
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
      const rt = await this.host.ensureRunning(agentId);
      const handler = this.host.handlerOf(rt);
      let session = rt.childSessions.get(childId) ?? stage1.session;

      let sendResult: SendResult | undefined;
      if (initialSend) {
        const sentNow = new Date(this.host.now()).toISOString();
        try {
          sendResult = (await this.sendWithDedup({ session_id: composite, ...initialSend }, ctx)).result;
        } catch (err) {
          // Surface the already-created session while letting the send failure propagate so
          // `createIdempotency` never caches a failed response and retries reuse `stage1`.
          this.host.broadcastSession(agentId, session);
          throw err;
        }
        try {
          session = this.host.normalizeSessionTimestamps(
            (await handler.getSession({ session_id: childId }, ctx)).session,
            sentNow,
          );
        } catch {
          session = this.host.normalizeSessionTimestamps(session, sentNow);
        }
        rt.childSessions.set(childId, session);
        this.host.persistChildSession(agentId, session);
      }
      this.host.broadcastSession(agentId, session);
      return { session: this.host.mapSession(agentId, session), ...(sendResult ? { send_result: sendResult } : {}) };
    };

    if (!dedupKey) {
      return { response: await execute(), deduplicated: false };
    }
    const { value, deduplicated } = await this.createIdempotency.run(dedupKey, execute);
    return { response: value, deduplicated };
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
      this.host.scoped(params.session_id, async (handler, childId, rt) => {
        this.host.clearInterruptGuard(params.session_id);
        const sentNow = new Date(this.host.now()).toISOString();
        this.host.ensureMeta(rt, params.session_id, childId);
        // Record caller identity & source platform BEFORE `handler.send` so live `turn_upsert`/`item_upsert`
        // events emitted during send already carry `aa/author_platform` & `aa/author_label` for every watcher.
        this.host.recordSidecar(params.session_id, {
          itemKey: `msg:${params.client_msg_id}`,
          kind: "user_message",
          clientMsgId: params.client_msg_id,
        });
        const prevTurnCount = rt.childSessions.get(childId)?.turn_count ?? 0;
        let result: SendResult;
        try {
          result = await handler.send({ ...params, session_id: childId }, ctx);
        } catch (err) {
          this.host.telemetry?.recordAgentLifecycle({
            agentId: rt.id,
            op: "turn",
            outcome: "error",
            errorCode: classifyRuntimeErrorCode(err),
          });
          throw err;
        }
        this.host.ensureMeta(rt, params.session_id, childId);
        // Keep backend updated_at current immediately on send so recent ordering reflects user activity without waiting for turn end.
        const existing = this.host.stateDb.getSessionMeta(params.session_id);
        const cached = rt.childSessions.get(childId);
        if (this.host.telemetry) {
          const postTurnCount = cached?.turn_count ?? 0;
          const turnCount = Math.max(1, postTurnCount > prevTurnCount ? postTurnCount : prevTurnCount + 1);
          this.host.telemetry.recordTurnSent({
            agentId: rt.id,
            connection: resolveCallerTelemetryConnection(this.host.resolveCaller()),
            turnCount,
          });
          if (params.delivery === "steer") {
            this.host.telemetry.recordFeatureUsed("steer");
          }
        }
        const prevFloor = this.sessionFreshnessFloor.get(params.session_id);
        if (!prevFloor || sentNow > prevFloor) {
          this.sessionFreshnessFloor.set(params.session_id, sentNow);
        }
        if (existing && existing.updated_at < sentNow) {
          this.host.stateDb.updateSessionMeta(params.session_id, { updatedAt: sentNow });
          const projectCwd = this.host.resolveProjectCwd(rt.id, existing.cwd);
          if (projectCwd) {
            this.host.stateDb.touchProjectUpdatedAt(projectCwd, sentNow);
          }
          if (cached) {
            const bumped = this.host.normalizeSessionTimestamps(cached, sentNow);
            rt.childSessions.set(childId, bumped);
            this.host.cacheDb.upsertCachedSession(rt.id, {
              nativeSessionId: childId,
              cwd: existing.cwd,
              title: existing.title,
              updatedAt: bumped.updated_at,
            });
            this.host.broadcastSession(rt.id, bumped);
          }
        } else if (cached) {
          this.host.broadcastSession(rt.id, cached);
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

  async renameSession(
    params: { session_id: ID; title: string; also_agent?: boolean },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const trimmed = params.title.trim();
    if (!trimmed) throw new AapError("invalid_argument", "Session title cannot be empty");
    const { agentId, childId } = this.host.parseSessionId(params.session_id);
    // `also_agent: false` renames in AA only: the device keeps its own title and AA stores a custom one.
    const alsoAgent = params.also_agent !== false;
    const applyLocalTitle = (fallbackCwd = os.homedir()): { session: Session } => {
      let meta = this.host.stateDb.getSessionMeta(params.session_id);
      if (!meta) {
        meta = this.host.stateDb.upsertSessionMeta({
          id: params.session_id,
          nativeSessionId: childId,
          agentId,
          cwd: fallbackCwd,
          title: trimmed,
        });
      }
      const updated = this.host.stateDb.setSessionCustomTitle(params.session_id, trimmed) ?? meta;
      const rt = this.host.getRuntime(agentId);
      const live = rt?.childSessions.get(childId);
      if (rt && live) {
        rt.childSessions.set(childId, { ...live, title: trimmed });
      }
      this.host.notifySessionMetaChanged(params.session_id);
      return { session: this.host.viewOfMeta(updated) };
    };
    if (!this.host.isEnabled(agentId)) {
      if (!this.host.stateDb.getSessionMeta(params.session_id)) {
        throw new AapError("not_found", `Unknown session: ${params.session_id}`);
      }
      return applyLocalTitle();
    }
    if (!alsoAgent) return applyLocalTitle();
    try {
      return await this.host.scoped(params.session_id, async (handler, cid, rt) => {
        try {
          const res = await handler.renameSession({ session_id: cid, title: trimmed }, ctx);
          rt.childSessions.set(cid, res.session);
          this.host.persistChildSession(rt.id, res.session);
          this.host.stateDb.setSessionCustomTitle(params.session_id, trimmed);
          this.host.broadcastSession(rt.id, res.session);
          return { session: this.host.mapSession(rt.id, res.session) };
        } catch (err) {
          if (err instanceof AapError && (err.code === "unsupported_capability" || err.code === "not_found")) {
            const live = rt.childSessions.get(cid);
            return applyLocalTitle(live?.cwd);
          }
          throw err;
        }
      });
    } catch (err) {
      if (this.host.stateDb.getSessionMeta(params.session_id) && err instanceof AapError && err.code === "unsupported_capability") {
        return applyLocalTitle();
      }
      throw err;
    }
  }

  async archiveSession(params: {
    session_id: ID;
    archived: boolean;
    also_agent?: boolean;
  }): Promise<{ session: Session }> {
    this.host.touch();
    const meta = this.host.stateDb.getSessionMeta(params.session_id);
    if (!meta) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    if (params.also_agent) {
      await (params.archived ? this.runArchiveActionOnAgent(meta) : this.runUnarchiveActionOnAgent(meta)).catch(noop);
    }
    const updated = this.host.stateDb.updateSessionMeta(params.session_id, { archived: params.archived });
    if (!updated) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    if (!params.archived && meta.archived) {
      this.sessionFreshnessFloor.set(params.session_id, updated.updated_at);
      const projectCwd = this.host.resolveProjectCwd(updated.agent_id, updated.cwd);
      if (projectCwd) {
        this.host.stateDb.touchProjectUpdatedAt(projectCwd, updated.updated_at);
      }
    }
    this.host.notifySessionMetaChanged(params.session_id);
    return { session: this.host.viewOfMeta(updated) };
  }

  private async runArchiveActionOnAgent(meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>): Promise<boolean> {
    const rt = this.host.getRuntime(meta.agent_id);
    const live = rt?.childSessions.get(meta.native_session_id);
    if (!rt || !live) return false;
    const action = live.actions?.find((a) => a.id === "archive");
    if (!action || action.disabled) return false;
    await this.host.handlerOf(rt).runSessionAction({ session_id: meta.native_session_id, action_id: "archive" }, {});
    return true;
  }

  private async runUnarchiveActionOnAgent(
    meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>,
  ): Promise<boolean> {
    const rt = this.host.getRuntime(meta.agent_id);
    if (!rt) return false;
    await this.host.handlerOf(rt).runSessionAction({ session_id: meta.native_session_id, action_id: "unarchive" }, {});
    return true;
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    return this.host.scoped(params.session_id, async (handler, childId, rt) => {
      const hintCwd = rt.childSessions.get(childId)?.cwd ?? this.host.stateDb.getSessionMeta(params.session_id)?.cwd;
      const pendingProject = this.beginPendingNewProjectCreate(rt.id, hintCwd);
      let res: { session: Session };
      try {
        res = await handler.forkSession({ ...params, session_id: childId }, ctx);
      } finally {
        pendingProject.release();
      }
      const createdNow = new Date(this.host.now()).toISOString();
      const forkedSession = this.host.normalizeSessionTimestamps(res.session, createdNow);
      const composite = `${rt.id}:${forkedSession.id}`;
      const resolvedForkProject = this.host.resolveProjectCwd(
        rt.id,
        canonicalizePath(forkedSession.cwd ?? this.host.defaultCwd()),
      );
      const promoteAutoProject = Boolean(
        resolvedForkProject && !pendingProject.preExistingProjectCwds.has(resolvedForkProject),
      );
      this.sessionFreshnessFloor.set(composite, createdNow);
      this.host.seedForkedInteractionHistory(rt.id, forkedSession.id, childId);
      rt.aligned.add(forkedSession.id);
      rt.childSessions.set(forkedSession.id, forkedSession);
      this.host.persistChildSession(rt.id, forkedSession, false, { insertAt: "start", promoteAutoProject });
      this.host.recordSessionActor(composite);
      this.host.broadcastSession(rt.id, forkedSession);
      return { session: this.host.mapSession(rt.id, forkedSession) };
    });
  }

  async rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    return this.host.scoped(params.session_id, async (handler, childId) => {
      const res = await handler.rewindSession({ ...params, session_id: childId }, ctx);
      this.exportCache.invalidate(params.session_id);
      return res;
    });
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    return this.host.scoped(params.session_id, async (handler, childId, rt) => {
      const hintCwd = rt.childSessions.get(childId)?.cwd ?? this.host.stateDb.getSessionMeta(params.session_id)?.cwd;
      const pendingProject = this.beginPendingNewProjectCreate(rt.id, hintCwd);
      let res: RunSessionActionResponse;
      try {
        res = await handler.runSessionAction({ ...params, session_id: childId }, ctx);
      } finally {
        pendingProject.release();
      }
      if (res.deleted) {
        rt.childSessions.delete(childId);
        this.host.removeSessionLocal(rt.id, childId);
      }
      let createdSession: Session | undefined;
      if (res.created_session) {
        const createdNow = new Date(this.host.now()).toISOString();
        createdSession = this.host.normalizeSessionTimestamps(res.created_session, createdNow);
        const composite = `${rt.id}:${createdSession.id}`;
        const resolvedCreatedProject = this.host.resolveProjectCwd(
          rt.id,
          canonicalizePath(createdSession.cwd ?? this.host.defaultCwd()),
        );
        const promoteAutoProject = Boolean(
          resolvedCreatedProject && !pendingProject.preExistingProjectCwds.has(resolvedCreatedProject),
        );
        this.sessionFreshnessFloor.set(composite, createdNow);
        rt.aligned.add(createdSession.id);
        rt.childSessions.set(createdSession.id, createdSession);
        this.host.persistChildSession(rt.id, createdSession, false, { insertAt: "start", promoteAutoProject });
        this.host.recordSessionActor(composite);
        this.host.broadcastSession(rt.id, createdSession);
      }
      if (res.session) {
        rt.childSessions.set(res.session.id, res.session);
        this.host.persistChildSession(rt.id, res.session);
      }
      return {
        ...res,
        ...(res.session ? { session: this.host.mapSession(rt.id, res.session) } : {}),
        ...(createdSession ? { created_session: this.host.mapSession(rt.id, createdSession) } : {}),
      };
    });
  }

  async exportSessionContext(
    request: ExportSessionContextRequest,
    deviceName: string | undefined,
    ctx: CallOptions,
  ): Promise<ExportSessionContextResponse> {
    const compositeId = request.session_id;
    let source = this.exportCache.get(compositeId);
    if (!source) {
      source = await this.host.scoped(compositeId, (handler, childId, rt) =>
        loadSessionExportSource({
          handler,
          compositeSessionId: compositeId,
          childSessionId: childId,
          mapSession: (raw) => this.host.mapSession(rt.id, raw),
          mapTurn: (raw) => this.host.mapTurn(compositeId, raw),
          onObservedSession: (raw) => this.host.rememberObservedCaps(rt, raw),
          deviceName,
          ctx,
        }),
      );
      this.exportCache.set(compositeId, source);
    }
    return buildSessionExportResponse(source, request);
  }
}
