/**
 * `HubSessionMutations`: session lifecycle & turn mutation operations for `MultiAgentAapHub`
 * (`inspectContext`, `createSessionWithDedup`, `sendWithDedup`, `renameSession`, `archiveSession`,
 * `forkSession`, `rewindSession`, `runSessionAction`, `setSelections`, `interact`, `exportSessionContext`).
 */

import os from "node:os";

import {
  AapError,
  cap,
  type AapHandler,
  type CallOptions,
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
} from "@anywhere-labs/aap";

import type { CallerIdentity } from "../../../common/caller.js";
import { TtlIdempotencyCache } from "../../../common/idempotency-cache.js";
import { allocateScratchWorkspaceSync, canonicalizePath } from "../../../common/paths.js";
import type { SessionSendAcceptedEvent } from "../../../host/chat-activity-reporter.js";
import type { CacheDb } from "../../../storage/cache-db.js";
import type { StateDb } from "../../../storage/state-db.js";
import {
  classifyRuntimeErrorCode,
  resolveCallerTelemetryConnection,
  type TelemetrySink,
} from "../../telemetry/telemetry-reporter.js";
import {
  filterCompatibleRememberedDraft,
  filterRememberedSelections,
  isCreateOnlySelectionId,
  isDependentEffortSelection,
  isModelSelection,
  isPermissionSelection,
  selectionValues,
  valueFitsSelection,
  withSelectionValue,
} from "../selection-policy.js";
import {
  buildSessionExportResponse,
  loadSessionExportSource,
  type ExportSessionContextRequest,
  type ExportSessionContextResponse,
} from "../session-export.js";
import type { SessionInteractionWatcher } from "../session-interaction-watcher.js";
import { ChatInteractions } from "./chat-interactions.js";
import type { HubCatalogRegistry } from "./hub-catalog-registry.js";
import type { HubRuntimeCoordinator } from "./hub-runtime-coordinator.js";
import type { HubSessionIndex } from "./hub-session-index.js";
import type { HubSessionOverlay } from "./hub-session-overlay.js";
import { coldCapabilities, noop, type AgentCapsCache, type AgentRuntime } from "./hub-types.js";
import { canOfferLoader, loadChoice, parseLoad, rejectLoadField, visibleOptions } from "./model-loader.js";

export type HubScopedRunner = <T>(
  composite: ID,
  fn: (handler: AapHandler, childId: ID, rt: AgentRuntime) => Promise<T>,
) => Promise<T>;

export interface HubSessionMutationsOptions {
  readonly stateDb: StateDb;
  readonly cacheDb: CacheDb;
  readonly dataDir: string;
  readonly catalogRegistry: HubCatalogRegistry;
  readonly runtimeCoordinator: HubRuntimeCoordinator;
  readonly sessionIndex: HubSessionIndex;
  readonly overlay: HubSessionOverlay;
  readonly interactionWatcher: SessionInteractionWatcher;
  readonly resolveCaller: () => CallerIdentity | undefined;
  readonly onSessionSendAccepted?: (event: SessionSendAcceptedEvent) => void;
  readonly telemetry?: TelemetrySink;
  readonly now: () => number;
  readonly idempotencyTtlMs?: number;
  readonly pickAgent: (agent: string | undefined) => string;
  readonly scoped: HubScopedRunner;
}

export class HubSessionMutations {
  private readonly chatInteractions = new ChatInteractions();
  private readonly stateDb: StateDb;
  private readonly cacheDb: CacheDb;
  private readonly dataDir: string;
  private readonly catalogRegistry: HubCatalogRegistry;
  private readonly runtimeCoordinator: HubRuntimeCoordinator;
  private readonly sessionIndex: HubSessionIndex;
  private readonly overlay: HubSessionOverlay;
  private readonly interactionWatcher: SessionInteractionWatcher;
  private readonly resolveCaller: () => CallerIdentity | undefined;
  private readonly onSessionSendAccepted: ((event: SessionSendAcceptedEvent) => void) | undefined;
  private readonly telemetry: TelemetrySink | undefined;
  private readonly now: () => number;
  private readonly pickAgent: (agent: string | undefined) => string;
  private readonly scoped: HubScopedRunner;

  private readonly createSessionStageIdempotency: TtlIdempotencyCache<{
    childId: string;
    composite: string;
    session: Session;
  }>;
  private readonly createIdempotency: TtlIdempotencyCache<CreateSessionResponse>;
  private readonly sendIdempotency: TtlIdempotencyCache<SendResult>;

  constructor(options: HubSessionMutationsOptions) {
    this.stateDb = options.stateDb;
    this.cacheDb = options.cacheDb;
    this.dataDir = options.dataDir;
    this.catalogRegistry = options.catalogRegistry;
    this.runtimeCoordinator = options.runtimeCoordinator;
    this.sessionIndex = options.sessionIndex;
    this.overlay = options.overlay;
    this.interactionWatcher = options.interactionWatcher;
    this.resolveCaller = options.resolveCaller;
    this.onSessionSendAccepted = options.onSessionSendAccepted;
    this.telemetry = options.telemetry;
    this.now = options.now;
    this.pickAgent = options.pickAgent;
    this.scoped = options.scoped;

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
  }

  async inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    this.runtimeCoordinator.touch();
    const agentId = this.pickAgent(params.agent);
    if (!this.catalogRegistry.isKnownAgent(agentId)) {
      throw new AapError("not_found", `Unknown agent: ${agentId}`, { details: { reason: "unknown_agent" } });
    }
    if (!this.catalogRegistry.isEnabled(agentId)) {
      throw new AapError("not_found", `Agent ${agentId} is not enabled on this device`, {
        details: { reason: "agent_disabled" },
      });
    }
    const rt = this.runtimeCoordinator.runtimeFor(agentId);
    const cached = this.cacheDb.getAgentCaps<AgentCapsCache>(agentId);
    const cachedData =
      cached &&
      (cached.sourceFingerprint === null ||
        rt.process.fingerprint === null ||
        cached.sourceFingerprint === rt.process.fingerprint)
        ? cached.data
        : null;
    const explicitCwd = this.sessionIndex.resolveExplicitCwd(params.cwd);
    const mode = this.runtimeCoordinator.startupMode(agentId);
    const offer = mode !== "auto" && canOfferLoader(this.resolveCaller());
    const { draft_selections: input, ...context } = params;
    const { load, action, values } = parseLoad(agentId, input, offer);
    if (ctx.signal?.aborted) throw new AapError("cancelled", "Context request cancelled");
    const preview = (failed = false): InspectContextResponse => ({
      agent: { id: agentId, title: this.catalogRegistry.agentName(agentId) },
      ...(explicitCwd ? { cwd: explicitCwd } : {}),
      capabilities: { ...coldCapabilities("agent_not_running"), send: cap(true, true) },
      commands: cachedData?.commands ?? [],
      selections: offer ? [loadChoice(agentId, mode === "attach", this.runtimeCoordinator.useEnglishModelLabels,
        failed ? action : undefined)] : [],
    });
    if (mode !== "auto" && !load && !rt.startPromise &&
        (rt.process.status === "disabled" || rt.process.status === "error")) return preview();
    const onFailure = (err: unknown): null => {
      if (!load || ctx.signal?.aborted || (err instanceof AapError &&
          !["internal", "unavailable", "deadline_exceeded"].includes(err.code))) throw err;
      return null;
    };
    const inspectCwd = explicitCwd ?? this.sessionIndex.ensureScratchRootDir();
    const running = await this.runtimeCoordinator.ensureRunning(agentId).catch(onFailure);
    if (!running) return preview(true);
    const last = this.stateDb.getLastSessionConfig(agentId) ?? {};
    const draft = values ?? {};
    const managedPrefixes = this.overlay.managedModelPrefixes(agentId);
    const rememberedDraft = filterCompatibleRememberedDraft(last, draft, managedPrefixes);
    const mergedDraft: Record<string, SelectionValue> = { ...rememberedDraft, ...draft };
    const hasDraft = Object.keys(mergedDraft).length > 0;
    const base = await this.runtimeCoordinator.needingAuth(running, () =>
      this.runtimeCoordinator.handlerOf(running).inspectContext(
        {
          ...context,
          agent: agentId,
          cwd: inspectCwd,
          ...(hasDraft ? { draft_selections: mergedDraft } : {}),
        },
        ctx,
      ),
    ).catch(onFailure);
    if (!base) return preview(true);
    if (base.commands.length > 0) {
      this.runtimeCoordinator.persistCaps(running, {
        session_capabilities: base.capabilities,
        commands: base.commands,
      });
    }
    const selections = this.overlay.prioritizeManagedModelSelections(agentId, base.selections);
    const commands = base.commands.length > 0 ? base.commands : (cachedData?.commands ?? []);
    const modelChangedInDraft =
      draft.model !== undefined && typeof draft.model === "string" && draft.model !== last.model;
    const applied = selections.map((sel) => {
      if (sel.disabled) return sel;
      const skipRemembered =
        isPermissionSelection(sel) || (modelChangedInDraft && isDependentEffortSelection(sel, sel.id));
      const rawRemembered = skipRemembered ? undefined : (last[sel.id] as SelectionValue | undefined);
      const remembered =
        rawRemembered !== undefined &&
        this.overlay.isRememberedSelectionCompatible(agentId, sel, sel.id, rawRemembered)
          ? rawRemembered
          : undefined;
      const wanted = (draft[sel.id] ?? remembered) as SelectionValue | undefined;
      return wanted !== undefined && valueFitsSelection(sel, wanted) ? withSelectionValue(sel, wanted) : sel;
    });
    const shown = offer ? visibleOptions(applied, draft, load) : applied;
    if (load && !shown.some(s => isModelSelection(s, s.id) && s.options?.length)) return preview(true);
    return { ...base, agent: { ...base.agent, id: agentId }, selections: shown, commands };
  }

  async createSessionWithDedup(
    params: CreateSessionRequest,
    ctx: CallOptions,
  ): Promise<{ response: CreateSessionResponse; deduplicated: boolean }> {
    this.runtimeCoordinator.touch();
    const agentId = this.pickAgent(params.agent);
    const pick = parseLoad(agentId, params.selections,
      this.runtimeCoordinator.startupMode(agentId) !== "auto" && canOfferLoader(this.resolveCaller()));
    if (pick.action === "idle") params = { ...params, selections: pick.values };
    else rejectLoadField(params.selections);
    const requestId = params.client_request_id?.trim();
    const dedupKey = requestId ? `${agentId}\0${requestId}` : undefined;
    const { initial_send: initialSend, agent: _agent, title, ...rest } = params;
    void _agent;

    const createStage = async (): Promise<{ childId: string; composite: string; session: Session }> => {
      const rt = await this.runtimeCoordinator.ensureRunning(agentId);
      const handler = this.runtimeCoordinator.handlerOf(rt);
      const explicit = params.selections ?? {};
      const lastConfig = this.stateDb.getLastSessionConfig(agentId) ?? {};
      const managedPrefixes = this.overlay.managedModelPrefixes(agentId);
      const compatibleRemembered = filterCompatibleRememberedDraft(lastConfig, explicit, managedPrefixes);
      const createOnlyRemembered: Record<string, SelectionValue> = {};
      for (const [id, val] of Object.entries(compatibleRemembered)) {
        if (!(id in explicit) && isCreateOnlySelectionId(id)) {
          createOnlyRemembered[id] = val;
        }
      }
      const createSelections: Record<string, SelectionValue> = { ...createOnlyRemembered, ...explicit };
      const cwd =
        this.sessionIndex.resolveExplicitCwd(params.cwd) ??
        allocateScratchWorkspaceSync(this.dataDir, this.now);
      const pendingProject = this.sessionIndex.beginPendingNewProjectCreate(agentId, cwd);
      let created: CreateSessionResponse;
      try {
        try {
          created = await this.runtimeCoordinator.needingAuth(rt, () =>
            handler.createSession({ ...rest, agent: agentId, cwd, selections: createSelections }, ctx),
          );
        } catch (err) {
          if (
            Object.keys(createOnlyRemembered).length === 0 ||
            !(err instanceof AapError) ||
            err.code !== "invalid_argument"
          ) {
            throw err;
          }
          created = await this.runtimeCoordinator.needingAuth(rt, () =>
            handler.createSession({ ...rest, agent: agentId, cwd, selections: explicit }, ctx),
          );
        }
      } finally {
        pendingProject.release();
      }
      const createdNow = new Date(this.now()).toISOString();
      const initialSession = this.sessionIndex.normalizeSessionTimestamps(created.session, createdNow);
      const childId = initialSession.id;
      const composite = this.sessionIndex.composite(agentId, childId);
      const resolvedCreatedProject = this.sessionIndex.resolveProjectCwd(
        agentId,
        canonicalizePath(initialSession.cwd ?? cwd),
      );
      const promoteAutoProject = Boolean(
        resolvedCreatedProject && !pendingProject.preExistingProjectCwds.has(resolvedCreatedProject),
      );
      this.overlay.sessionFreshnessFloor.set(composite, createdNow);
      this.stateDb.undismissSession(composite);
      rt.aligned.add(childId);
      rt.childSessions.set(childId, initialSession);
      this.sessionIndex.persistChildSession(agentId, initialSession, false, {
        insertAt: "start",
        promoteAutoProject,
      });
      this.overlay.recordSessionActor(composite);
      if (this.telemetry) {
        const protocol = this.catalogRegistry.agentProtocol(agentId);
        const transport = protocol === "aap" ? "native" : "acp";
        this.telemetry.recordSessionCreated({
          agentId,
          transport,
          connection: resolveCallerTelemetryConnection(this.resolveCaller()),
        });
      }
      if (title?.trim() && this.stateDb.canAutoTitleSession(composite)) {
        this.stateDb.setSessionCustomTitle(composite, title);
        this.runtimeCoordinator.pushSessionHintsPatch(agentId, { removeAutoTitleAllowed: [childId] });
      }

      let session = initialSession;
      const rememberedEntries = Object.entries(compatibleRemembered)
        .filter(([id]) => !(id in explicit) && !isCreateOnlySelectionId(id))
        .sort(([aId], [bId]) => {
          const aSel = session.selections.find((s) => s.id === aId);
          const bSel = session.selections.find((s) => s.id === bId);
          return (isModelSelection(aSel, aId) ? 0 : 1) - (isModelSelection(bSel, bId) ? 0 : 1);
        });
      for (const [id, value] of rememberedEntries) {
        const sel = session.selections.find((s) => s.id === id);
        if (
          !sel ||
          sel.disabled ||
          isPermissionSelection(sel) ||
          !this.overlay.isRememberedSelectionCompatible(agentId, sel, id, value) ||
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
          // stale option: keep default
        }
      }
      try {
        session = this.sessionIndex.normalizeSessionTimestamps(
          (await handler.getSession({ session_id: childId }, ctx)).session,
          createdNow,
        );
        rt.childSessions.set(childId, session);
      } catch {
        // keep create result
      }
      this.sessionIndex.persistChildSession(agentId, session);
      this.stateDb.updateSessionMeta(composite, { selections: selectionValues(session.selections) });
      this.stateDb.setLastSessionConfig(
        agentId,
        filterRememberedSelections(session.selections, { ...lastConfig, ...selectionValues(session.selections) }),
      );
      this.runtimeCoordinator.persistCaps(rt, {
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
      const rt = await this.runtimeCoordinator.ensureRunning(agentId);
      const handler = this.runtimeCoordinator.handlerOf(rt);
      let session = rt.childSessions.get(childId) ?? stage1.session;

      let sendResult: SendResult | undefined;
      if (initialSend) {
        const sentNow = new Date(this.now()).toISOString();
        try {
          sendResult = (await this.sendWithDedup({ session_id: composite, ...initialSend }, ctx)).result;
        } catch (err) {
          this.sessionIndex.broadcastSession(agentId, session);
          throw err;
        }
        try {
          session = this.sessionIndex.normalizeSessionTimestamps(
            (await handler.getSession({ session_id: childId }, ctx)).session,
            sentNow,
          );
        } catch {
          session = this.sessionIndex.normalizeSessionTimestamps(session, sentNow);
        }
        rt.childSessions.set(childId, session);
        this.sessionIndex.persistChildSession(agentId, session);
      }
      this.sessionIndex.broadcastSession(agentId, session);
      return {
        session: this.sessionIndex.mapSession(agentId, session),
        ...(sendResult ? { send_result: sendResult } : {}),
      };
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
      this.scoped(params.session_id, async (handler, childId, rt) => {
        this.overlay.clearInterrupted(params.session_id);
        const sentNow = new Date(this.now()).toISOString();
        this.sessionIndex.ensureMeta(rt, params.session_id, childId);
        this.overlay.recordSidecar(params.session_id, {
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
        if (!params.slot_id && this.onSessionSendAccepted) {
          const caller = this.resolveCaller();
          const actorRole = caller?.role === "collaborator" ? "collaborator" : "owner";
          try {
            this.onSessionSendAccepted({
              sessionId: params.session_id,
              clientMsgId: params.client_msg_id.trim(),
              occurredAt: sentNow,
              ...(params.client_msg_id.startsWith("chat_msg_") ? {
                chatTurn: {
                  result,
                  onInteract: this.chatInteractions.forSession(params.session_id),
                  watch: (signal: AbortSignal) => handler.watchSession(
                    {session_id: childId, max_turns: 1, include_commands: false}, {signal},
                  ),
                },
              } : {}),
              ...(caller?.userId ? { actorUserId: caller.userId } : {}),
              actorRole,
            });
          } catch {
            // Isolate background chat-activity reporting from send delivery.
          }
        }
        rt.refreshing?.changed.add(childId);
        this.sessionIndex.ensureMeta(rt, params.session_id, childId);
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
          if (params.delivery === "steer") this.telemetry.recordFeatureUsed("steer");
        }
        const prevFloor = this.overlay.sessionFreshnessFloor.get(params.session_id);
        if (!prevFloor || sentNow > prevFloor) {
          this.overlay.sessionFreshnessFloor.set(params.session_id, sentNow);
        }
        if (existing && existing.updated_at < sentNow) {
          this.stateDb.updateSessionMeta(params.session_id, { updatedAt: sentNow });
          const projectCwd = this.sessionIndex.resolveProjectCwd(rt.id, existing.cwd);
          if (projectCwd) this.stateDb.touchProjectUpdatedAt(projectCwd, sentNow);
          if (cached) {
            const bumped = this.sessionIndex.normalizeSessionTimestamps(cached, sentNow);
            rt.childSessions.set(childId, bumped);
            this.cacheDb.upsertCachedSession(rt.id, {
              nativeSessionId: childId,
              cwd: existing.cwd,
              title: existing.title,
              updatedAt: bumped.updated_at,
            });
            this.sessionIndex.broadcastSession(rt.id, bumped);
          }
        } else if (cached) {
          this.sessionIndex.broadcastSession(rt.id, cached);
        }
        return result;
      });

    if (!dedupKey) return { result: await execute(), deduplicated: false };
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
    const { agentId, childId } = this.sessionIndex.parseSessionId(params.session_id);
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
      this.runtimeCoordinator.pushSessionHintsPatch(agentId, { removeAutoTitleAllowed: [childId] });
      const rt = this.runtimeCoordinator.runtimes.get(agentId);
      const live = rt?.childSessions.get(childId);
      if (rt && live) {
        rt.childSessions.set(childId, { ...live, title: trimmed });
      }
      this.sessionIndex.notifySessionMetaChanged(params.session_id);
      return { session: this.sessionIndex.viewOfMeta(updated) };
    };
    if (!this.catalogRegistry.isEnabled(agentId)) {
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
          this.sessionIndex.persistChildSession(rt.id, res.session);
          this.stateDb.setSessionCustomTitle(params.session_id, trimmed);
          this.runtimeCoordinator.pushSessionHintsPatch(rt.id, { removeAutoTitleAllowed: [cid] });
          this.sessionIndex.broadcastSession(rt.id, res.session);
          return { session: this.sessionIndex.mapSession(rt.id, res.session) };
        } catch (err) {
          if (err instanceof AapError && (err.code === "unsupported_capability" || err.code === "not_found")) {
            return applyLocalTitle(rt.childSessions.get(cid)?.cwd);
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

  async archiveSession(params: {
    session_id: ID;
    archived: boolean;
    also_agent?: boolean;
  }): Promise<{ session: Session }> {
    this.runtimeCoordinator.touch();
    const meta = this.stateDb.getSessionMeta(params.session_id);
    if (!meta) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    if (params.also_agent) {
      const rt = this.runtimeCoordinator.runtimes.get(meta.agent_id);
      if (rt) {
        if (params.archived) {
          const live = rt.childSessions.get(meta.native_session_id);
          const action = live?.actions?.find((a) => a.id === "archive");
          if (action && !action.disabled) {
            await this.runtimeCoordinator
              .handlerOf(rt)
              .runSessionAction({ session_id: meta.native_session_id, action_id: "archive" }, {})
              .catch(noop);
          }
        } else {
          await this.runtimeCoordinator
            .handlerOf(rt)
            .runSessionAction({ session_id: meta.native_session_id, action_id: "unarchive" }, {})
            .catch(noop);
        }
      }
    }
    const updated = this.stateDb.updateSessionMeta(params.session_id, { archived: params.archived });
    if (!updated) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    if (!params.archived && meta.archived) {
      this.overlay.sessionFreshnessFloor.set(params.session_id, updated.updated_at);
      const projectCwd = this.sessionIndex.resolveProjectCwd(updated.agent_id, updated.cwd);
      if (projectCwd) {
        this.stateDb.touchProjectUpdatedAt(projectCwd, updated.updated_at);
      }
    }
    this.sessionIndex.notifySessionMetaChanged(params.session_id);
    return { session: this.sessionIndex.viewOfMeta(updated) };
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const hintCwd = rt.childSessions.get(childId)?.cwd ?? this.stateDb.getSessionMeta(params.session_id)?.cwd;
      const pendingProject = this.sessionIndex.beginPendingNewProjectCreate(rt.id, hintCwd);
      let res: { session: Session };
      try {
        res = await handler.forkSession({ ...params, session_id: childId }, ctx);
      } finally {
        pendingProject.release();
      }
      const createdNow = new Date(this.now()).toISOString();
      const forkedSession = this.sessionIndex.normalizeSessionTimestamps(res.session, createdNow);
      const composite = this.sessionIndex.composite(rt.id, forkedSession.id);
      const resolvedForkProject = this.sessionIndex.resolveProjectCwd(
        rt.id,
        canonicalizePath(forkedSession.cwd ?? this.sessionIndex.defaultCwd()),
      );
      const promoteAutoProject = Boolean(
        resolvedForkProject && !pendingProject.preExistingProjectCwds.has(resolvedForkProject),
      );
      this.overlay.sessionFreshnessFloor.set(composite, createdNow);
      this.overlay.seedForkedInteractionHistory(rt.id, forkedSession.id, childId);
      rt.aligned.add(forkedSession.id);
      rt.childSessions.set(forkedSession.id, forkedSession);
      this.sessionIndex.persistChildSession(rt.id, forkedSession, false, {
        insertAt: "start",
        promoteAutoProject,
      });
      this.runtimeCoordinator.pushSessionHintsPatch(rt.id, {
        forkParentsSet: { [forkedSession.id]: childId },
      });
      this.overlay.recordSessionActor(composite);
      this.sessionIndex.broadcastSession(rt.id, forkedSession);
      return { session: this.sessionIndex.mapSession(rt.id, forkedSession) };
    });
  }

  async rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    return this.scoped(params.session_id, async (handler, childId) => {
      const res = await handler.rewindSession({ ...params, session_id: childId }, ctx);
      this.overlay.exportCache.invalidate(params.session_id);
      return res;
    });
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const hintCwd = rt.childSessions.get(childId)?.cwd ?? this.stateDb.getSessionMeta(params.session_id)?.cwd;
      const pendingProject = this.sessionIndex.beginPendingNewProjectCreate(rt.id, hintCwd);
      let res: RunSessionActionResponse;
      try {
        res = await handler.runSessionAction({ ...params, session_id: childId }, ctx);
      } finally {
        pendingProject.release();
      }
      if (res.deleted) {
        rt.childSessions.delete(childId);
        this.sessionIndex.removeSessionLocal(rt.id, childId);
      }
      let createdSession: Session | undefined;
      if (res.created_session) {
        const createdNow = new Date(this.now()).toISOString();
        createdSession = this.sessionIndex.normalizeSessionTimestamps(res.created_session, createdNow);
        const composite = this.sessionIndex.composite(rt.id, createdSession.id);
        const resolvedCreatedProject = this.sessionIndex.resolveProjectCwd(
          rt.id,
          canonicalizePath(createdSession.cwd ?? this.sessionIndex.defaultCwd()),
        );
        const promoteAutoProject = Boolean(
          resolvedCreatedProject && !pendingProject.preExistingProjectCwds.has(resolvedCreatedProject),
        );
        this.overlay.sessionFreshnessFloor.set(composite, createdNow);
        rt.aligned.add(createdSession.id);
        rt.childSessions.set(createdSession.id, createdSession);
        this.sessionIndex.persistChildSession(rt.id, createdSession, false, {
          insertAt: "start",
          promoteAutoProject,
        });
        this.overlay.recordSessionActor(composite);
        this.sessionIndex.broadcastSession(rt.id, createdSession);
      }
      if (res.session) {
        rt.childSessions.set(res.session.id, res.session);
        this.sessionIndex.persistChildSession(rt.id, res.session);
      }
      return {
        ...res,
        ...(res.session ? { session: this.sessionIndex.mapSession(rt.id, res.session) } : {}),
        ...(createdSession ? { created_session: this.sessionIndex.mapSession(rt.id, createdSession) } : {}),
      };
    });
  }

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    rejectLoadField(params.values);
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      const res = await handler.setSelections({ ...params, session_id: childId }, ctx);
      rt.refreshing?.changed.add(childId);
      const canonicalValues = selectionValues(res.selections);
      this.stateDb.updateSessionMeta(params.session_id, { selections: canonicalValues });
      const last = this.stateDb.getLastSessionConfig(rt.id) ?? {};
      this.stateDb.setLastSessionConfig(
        rt.id,
        filterRememberedSelections(res.selections, { ...last, ...canonicalValues }),
      );
      return { selections: this.overlay.prioritizeManagedModelSelections(rt.id, res.selections) };
    });
  }

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    return this.scoped(params.session_id, async (handler, childId, rt) => {
      this.overlay.clearInterrupted(params.session_id);
      this.overlay.recordSessionActor(params.session_id);
      const res = await this.chatInteractions.interact(params.session_id, params.interaction_id, () =>
        handler.interact({ ...params, session_id: childId }, ctx),
      );
      if (res.resolved) {
        this.sessionIndex.ensureMeta(rt, params.session_id, childId);
        const itemId = this.overlay.interactionIndex.get(params.session_id)?.get(params.interaction_id)?.item_id;
        this.overlay.recordSidecar(params.session_id, {
          itemKey: `interaction:${params.interaction_id}`,
          kind: "interaction",
          extra: {
            interaction_id: params.interaction_id,
            action_id: params.action_id,
            ...(itemId ? { item_id: itemId } : {}),
          },
        });
        this.interactionWatcher.markResolved(params.session_id, params.interaction_id);
        this.runtimeCoordinator.pushSessionHintsPatch(rt.id, {
          resolvedInteractionsAdd: { [childId]: [params.interaction_id] },
        });
        const cached = rt.childSessions.get(childId);
        if (cached) this.sessionIndex.broadcastSession(rt.id, cached);
      }
      return res;
    });
  }

  async exportSessionContext(
    request: ExportSessionContextRequest,
    deviceName: string | undefined,
    ctx: CallOptions,
  ): Promise<ExportSessionContextResponse> {
    const compositeId = request.session_id;
    let source = this.overlay.exportCache.get(compositeId);
    if (!source) {
      source = await this.scoped(compositeId, (handler, childId, rt) =>
        loadSessionExportSource({
          handler,
          compositeSessionId: compositeId,
          childSessionId: childId,
          mapSession: (raw) => this.sessionIndex.mapSession(rt.id, raw),
          mapTurn: (raw) => this.overlay.mapTurn(compositeId, raw),
          onObservedSession: (raw) => this.runtimeCoordinator.rememberObservedCaps(rt, raw),
          deviceName,
          ctx,
        }),
      );
      this.overlay.exportCache.set(compositeId, source);
    }
    return buildSessionExportResponse(source, request);
  }
}
