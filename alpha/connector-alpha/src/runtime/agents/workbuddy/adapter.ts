/**
 * First-party native AAP v0.1 adapter for WorkBuddy Desktop.
 *
 * Uses `wbipc` + independent encrypted WebSocket (`WorkBuddyChannel`) with zero Playwright/browser dependencies,
 * subscribing to live `convmsg` & `user:conversations` push channels and optionally enriching tool call input/output
 * from local `~/.workbuddy/projects/<project>/<sessionId>.jsonl`.
 */

import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AapError,
  AapSessionEngine,
  cap,
  type AapHandler,
  type AgentDescriptor,
  type CallOptions,
  type Command,
  type Interaction,
  type Selection,
  type SelectionOption,
  type SelectionValue,
  type SendResult,
  type Session,
  type SessionAction,
  type SlotKind,
  type Turn,
} from "@anywhere-labs/aap";

import { getChannelProfile, resolveChannel } from "../../../common/channel.js";
import { createRestartCheck } from "../drivers/restart-check.js";
import { WorkBuddyChannel, type WorkBuddyRemoteEvent, type WorkBuddyTransport } from "./channel.js";
import { LocalWorkBuddyJsonlStore } from "./local-jsonl.js";
import {
  WorkBuddyTimelineStore,
  applyStreamChunkToTurn,
  asObj,
  asStr,
  buildWorkBuddyCapabilities,
  cleanLabel,
  convertContentPartsToWorkBuddyBlocks,
  extractConversationCwd,
  extractRowList,
  isActiveWorkBuddyState,
  isIdleWorkBuddyState,
  isOrdinaryLocalConversation,
  isWaitingWorkBuddyState,
  mapPendingToInteraction,
  mapPlanToChecklist,
  mapQueueItemsToQueuedMessages,
  normalizeRow,
  parseHistoryPage,
  sha256Hex,
  toIsoTimestamp,
  turnIdFor,
  type MappedPendingInteraction,
  type RawRow,
} from "./model.js";

const NO_EXPERT_VALUE = "__wb_no_expert__";
const NO_WORKSPACE_VALUE = "__wb_no_folder__";
const THOUGHT_LEVEL_VALUES = ["low", "medium", "high"] as const;
const MAX_DOCUMENT_BYTES = 512 * 1024;
const CATALOG_TTL_MS = 120_000;
const SHORT_CATALOG_TTL_MS = 15_000;
const SESSION_CONFIG_TTL_MS = 30_000;
const LIST_POLL_MS = 30_000;
const ACTIVE_FALLBACK_POLL_MS = 2_500;
const IDLE_FALLBACK_POLL_MS = 8_000;
const DEFAULT_MAX_IDLE_RETAINED_RECORDS = 40;

type CatalogKey =
  | "models"
  | "customs"
  | "experts"
  | "spaces"
  | "skills"
  | "connectors"
  | "automations"
  | "files"
  | "changes"
  | "runs";

interface CatalogEntry {
  id: string;
  label: string;
  description?: string;
  custom?: boolean;
  disabled?: boolean;
  supportsReasoning?: boolean;
  supportsImages?: boolean;
  defaultEffort?: string;
  cwd?: string;
  mime?: string;
  status?: string;
  time?: number;
}

interface DocumentEntry {
  title: string;
  body?: string;
  artifactId?: string;
  changeKey?: string;
  automationId?: string;
  recordId?: string;
}

interface SessionState {
  meta: RawRow;
  config: Record<string, unknown>;
  configLoadedAt: number;
  historyLoadedAt: number;
  observed: boolean;
  createdHere: boolean;
  draftTitle: string | undefined;
  selections: Selection[];
  timeline: WorkBuddyTimelineStore;
  clientMsgIds: Map<string, string>;
  pendingInteraction: MappedPendingInteraction | null;
  streamTurns: Map<string, Turn>;
  docs: Map<string, DocumentEntry>;
  docsLoadedAt: number;
  docsGeneration: number;
  supportsImages: boolean;
}

export interface WorkBuddyAdapterOptions {
  agentId?: string;
  agentTitle?: string;
  command?: string;
  defaultCwd?: string;
  env?: NodeJS.ProcessEnv;
  targetDeviceId?: string;
  appPaths?: readonly string[];
  transport?: WorkBuddyTransport;
  onStderr?: (line: string) => void;
  onExit?: (reason: string) => void;
  listPollMs?: number;
  activePollMs?: number;
  idlePollMs?: number;
  maxIdleRetainedRecords?: number;
}

function pickLocalized(row: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const raw = row[key];
    if (typeof raw === "string" && raw.trim()) return cleanLabel(raw);
    const nested = asObj(raw);
    const lang = asStr(nested.zh) || asStr(nested["zh-CN"]) || asStr(nested.en);
    if (lang.trim()) return cleanLabel(lang);
  }
  return "";
}

function buildCommands(actions: readonly SessionAction[]): Command[] {
  const list: Command[] = [
    { id: "wb-status", name: "wb-status", title: "WorkBuddy 状态", description: "查看当前任务的模型、思考强度、权限、模式和专家", execution: "action" },
    { id: "wb-refresh", name: "wb-refresh", title: "刷新 WorkBuddy", description: "立即重新同步任务、历史、队列和配置", execution: "action" },
    { id: "wb-models", name: "wb-models", title: "搜索模型", description: "查找 WorkBuddy 可用模型", execution: "action", args: { mode: "optional", placeholder: "关键词" } },
    { id: "wb-experts", name: "wb-experts", title: "搜索专家", description: "查找 WorkBuddy 专家目录", execution: "action", args: { mode: "optional", placeholder: "关键词" } },
    { id: "wb-spaces", name: "wb-spaces", title: "搜索工作空间", description: "查找 WorkBuddy 工作空间", execution: "action", args: { mode: "optional", placeholder: "关键词" } },
    { id: "wb-skills", name: "wb-skills", title: "搜索技能", description: "查找已安装的 WorkBuddy 技能", execution: "action", args: { mode: "optional", placeholder: "关键词" } },
    { id: "wb-connectors", name: "wb-connectors", title: "搜索连接器", description: "查找 WorkBuddy 连接器", execution: "action", args: { mode: "optional", placeholder: "关键词" } },
    { id: "wb-files", name: "wb-files", title: "查看产物", description: "列出当前任务产物", execution: "action" },
    { id: "wb-changes", name: "wb-changes", title: "查看文件变更", description: "列出当前任务的文件变更清单", execution: "action" },
    { id: "wb-automations", name: "wb-automations", title: "查看定时任务", description: "列出 WorkBuddy 定时任务", execution: "action", args: { mode: "optional", placeholder: "关键词" } },
  ];
  for (const act of actions) {
    if (act.id === "pin") list.push({ id: "wb-pin", name: "wb-pin", title: "置顶任务", description: "在 WorkBuddy 置顶此任务", execution: "action" });
    if (act.id === "unpin") list.push({ id: "wb-unpin", name: "wb-unpin", title: "取消置顶", description: "在 WorkBuddy 取消置顶此任务", execution: "action" });
    if (act.id === "markRead") list.push({ id: "wb-read", name: "wb-read", title: "标为已读", description: "在 WorkBuddy 将此任务标为已读", execution: "action" });
  }
  return list;
}

export class WorkBuddyAgentAdapter implements AapHandler {
  private readonly agentId: string;
  private readonly agentTitle: string;
  private readonly transport: WorkBuddyTransport;
  private readonly engine = new AapSessionEngine();
  private readonly engineIdle = createRestartCheck(this.engine);
  private readonly localJsonl: LocalWorkBuddyJsonlStore;
  private readonly placeholderCwd: string;
  private readonly onStderr: ((line: string) => void) | undefined;
  private readonly listPollMs: number;
  private readonly activePollMs: number;
  private readonly idlePollMs: number;
  private readonly maxIdleRetainedRecords: number;

  private readonly sessions = new Map<string, SessionState>();
  private readonly sessionChains = new Map<string, Promise<unknown>>();
  private readonly catalogCache = new Map<string, { until: number; generation: number; promise: Promise<CatalogEntry[]> }>();
  private readonly workspacePathById = new Map<string, string>();
  private readonly pollers = new Map<string, { refs: number; timer: NodeJS.Timeout | undefined; wake: () => void }>();
  private readonly titleWatchers = new Map<string, NodeJS.Timeout>();

  private offEvent: (() => void) | undefined;
  private offDisconnect: (() => void) | undefined;
  private listingPromise: Promise<void> | undefined;
  private listedGeneration?: number;
  private lastListedAt = 0;
  private stopped = false;

  private constructor(transport: WorkBuddyTransport, options: WorkBuddyAdapterOptions) {
    this.transport = transport;
    this.agentId = options.agentId ?? "workbuddy";
    this.agentTitle = options.agentTitle ?? "WorkBuddy";
    this.onStderr = options.onStderr;
    this.listPollMs = options.listPollMs ?? LIST_POLL_MS;
    this.activePollMs = options.activePollMs ?? ACTIVE_FALLBACK_POLL_MS;
    this.idlePollMs = options.idlePollMs ?? IDLE_FALLBACK_POLL_MS;
    this.maxIdleRetainedRecords = Math.max(1, options.maxIdleRetainedRecords ?? DEFAULT_MAX_IDLE_RETAINED_RECORDS);
    this.localJsonl = new LocalWorkBuddyJsonlStore(transport.target.configDir, transport.target.isLocalMachine);

    const scopeTag = sha256Hex(transport.target.uid, transport.target.targetDeviceId).slice(0, 12);
    const dotDirName = getChannelProfile(resolveChannel()).dotDirName;
    this.placeholderCwd = path.join(os.homedir(), dotDirName, "workbuddy-placeholder", scopeTag);
    try {
      mkdirSync(this.placeholderCwd, { recursive: true, mode: 0o700 });
    } catch {
      // non-fatal if directory creation is restricted in sandboxed tests
    }

    this.publishAgentDescriptor("ready");
    this.offEvent = transport.onEvent((event) => this.handleRemoteEvent(event));
    this.offDisconnect = transport.onDisconnect((reason) => {
      if (this.stopped) return;
      this.listedGeneration = undefined;
      this.onStderr?.(`[workbuddy] channel disconnected: ${reason}`);
      this.publishAgentDescriptor("starting", reason);
      // Do not immediately kill the adapter: reconnect lazily on the next call or watcher tick.
    });
  }

  static async connect(options: WorkBuddyAdapterOptions = {}, signal?: AbortSignal): Promise<WorkBuddyAgentAdapter> {
    const transport =
      options.transport ??
      (await WorkBuddyChannel.connect(
        {
          ...(options.command ? { command: options.command } : {}),
          ...(options.appPaths ? { appPaths: options.appPaths } : {}),
          ...(options.env ? { env: options.env } : {}),
          ...(options.targetDeviceId ? { targetDeviceId: options.targetDeviceId } : {}),
          ...(options.onStderr ? { onStderr: options.onStderr } : {}),
        },
        signal,
      ));
    const adapter = new WorkBuddyAgentAdapter(transport, options);
    // Prime session list and model catalog eagerly so the first sidebar/composer paint is instant.
    await adapter.refreshSessionList(true, signal).catch((err) => {
      options.onStderr?.(`[workbuddy] initial list warm failed: ${String(err)}`);
    });
    return adapter;
  }

  readonly canRestart = (): boolean => {
    if (this.stopped || !this.transport.connected || this.listedGeneration !== this.transport.generation ||
        this.sessionChains.size || !this.engineIdle()) return false;
    // A live stateChange can precede the next timeline entry, which still shows the prior turn as done.
    for (const { meta } of this.sessions.values()) {
      if (!asStr(meta.state).trim() || !isIdleWorkBuddyState(meta.state)) return false;
    }
    return true;
  };

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.offEvent?.();
    this.offDisconnect?.();
    for (const poller of this.pollers.values()) {
      if (poller.timer) clearTimeout(poller.timer);
    }
    this.pollers.clear();
    for (const timer of this.titleWatchers.values()) {
      clearTimeout(timer);
    }
    this.titleWatchers.clear();
    this.catalogCache.clear();
    this.localJsonl.clear();
    await this.transport.close().catch(() => undefined);
  }

  // ── AapHandler: Agent ──────────────────────────────────────────────────────────────────────────────────────────

  getAgents: AapHandler["getAgents"] = async () => ({ agents: this.engine.getAgents() });

  watchAgents: AapHandler["watchAgents"] = (_p, ctx) => this.engine.watchAgents(ctx.signal);

  authenticate: AapHandler["authenticate"] = async (_p, ctx) => {
    await this.transport.ensureConnected(ctx.signal);
    this.publishAgentDescriptor("ready");
    return {
      status: "authenticated",
      account_label: this.transport.target.accountLabel,
    };
  };

  inspectContext: AapHandler["inspectContext"] = async (p, ctx) => {
    await this.ensureReady(ctx.signal);
    const hasExplicitCwd = Boolean(p.cwd && p.cwd.trim());
    const selections = await this.buildSelections({
      session: undefined,
      includeWorkspace: !hasExplicitCwd,
      draft: p.draft_selections ?? {},
      signal: ctx.signal,
    });
    return {
      agent: {
        id: this.agentId,
        title: this.agentTitle,
        ...(this.transport.target.appVersion ? { version: this.transport.target.appVersion } : {}),
      },
      ...(p.cwd ? { cwd: p.cwd } : {}),
      capabilities: buildWorkBuddyCapabilities({
        running: false,
        waitingInteraction: false,
        canStop: false,
        supportsImages: true,
      }),
      selections,
      commands: buildCommands([]),
    };
  };

  // ── AapHandler: Sessions ───────────────────────────────────────────────────────────────────────────────────────

  getSessions: AapHandler["getSessions"] = async (p, ctx) => {
    await this.refreshSessionList(false, ctx.signal);
    const sessions = this.engine.listSessions({
      ...(p.agent ? { agent: p.agent } : {}),
      ...(p.cwd ? { cwd: p.cwd } : {}),
      ...(p.limit ? { limit: p.limit } : {}),
      ...(p.summary_only ? { summaryOnly: p.summary_only } : {}),
    });
    return { sessions };
  };

  watchSessions: AapHandler["watchSessions"] = async function* (this: WorkBuddyAgentAdapter, p, ctx) {
    await this.refreshSessionList(false, ctx.signal).catch(() => undefined);
    const release = this.acquirePoller("__list__", () => this.listPollMs, async () => {
      await this.refreshSessionList(true);
    });
    try {
      for await (const ev of this.engine.watchSessions(
        {
          ...(p.agent ? { agent: p.agent } : {}),
          ...(p.cwd ? { cwd: p.cwd } : {}),
          ...(p.summary_only ? { summaryOnly: p.summary_only } : {}),
        },
        ctx.signal,
      )) {
        yield ev;
      }
    } finally {
      release();
    }
  };

  getSession: AapHandler["getSession"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    await this.syncSessionMetaAndConfig(state, false, ctx.signal);
    return { session: this.engine.getSession(state.meta.id) };
  };

  createSession: AapHandler["createSession"] = async (p, ctx) => {
    await this.ensureReady(ctx.signal);
    const selectionsInput = p.selections ?? {};
    const explicitCwd = p.cwd?.trim();
    const chosenWorkspaceId = typeof selectionsInput.workspace === "string" ? selectionsInput.workspace : undefined;

    if (!explicitCwd && chosenWorkspaceId && chosenWorkspaceId !== NO_WORKSPACE_VALUE && !this.workspacePathById.has(chosenWorkspaceId)) {
      await this.loadCatalog("spaces", undefined, false, ctx.signal).catch(() => []);
    }

    const createPayload: Record<string, unknown> = {};
    if (explicitCwd) {
      createPayload.cwd = explicitCwd;
    } else if (chosenWorkspaceId && chosenWorkspaceId !== NO_WORKSPACE_VALUE) {
      const spaceCwd = this.workspacePathById.get(chosenWorkspaceId);
      if (spaceCwd) createPayload.cwd = spaceCwd;
    }

    const createdRaw = await this.transport.invoke<Record<string, unknown>>(
      "wb:conversations:create",
      [createPayload],
      { timeoutMs: 25_000, signal: ctx.signal },
    );
    const info = normalizeRow(asObj(createdRaw).info ?? createdRaw);
    const configManager = asObj(asObj(createdRaw).configManager);
    const state = this.upsertSessionState(info, {
      config: configManager,
      createdHere: true,
      draftTitle: p.title?.trim() || undefined,
    });

    // Build effective initial selections so the user gets the exact model/permission/mode/thought_level/expert shown.
    const defaults = await this.buildSelections({
      session: undefined,
      includeWorkspace: false,
      draft: selectionsInput,
      signal: ctx.signal,
    });
    const toApply: Record<string, SelectionValue> = {};
    for (const sel of defaults) {
      if (["model", "permission", "mode", "thought_level", "expert"].includes(sel.id) && typeof sel.value === "string") {
        if (sel.id === "expert" && sel.value === NO_EXPERT_VALUE) continue;
        toApply[sel.id] = sel.value;
      }
    }
    for (const [key, val] of Object.entries(selectionsInput)) {
      if (key === "workspace") continue;
      toApply[key] = val;
    }

    await this.applySelectionsToSession(state, toApply, ctx.signal).catch((err) => {
      this.onStderr?.(`[workbuddy] initial selection apply warning: ${String(err)}`);
    });
    await this.syncSessionMetaAndConfig(state, true, ctx.signal).catch(() => undefined);

    let initialSendResult: SendResult | undefined;
    if (p.initial_send) {
      initialSendResult = await this.send(
        {
          session_id: state.meta.id,
          client_msg_id: p.initial_send.client_msg_id,
          parts: p.initial_send.parts,
          ...(p.initial_send.command ? { command: p.initial_send.command } : {}),
          ...(p.initial_send.delivery ? { delivery: p.initial_send.delivery } : {}),
        },
        ctx,
      );
      this.scheduleTitleFollowup(state.meta.id);
    }

    return {
      session: this.engine.getSession(state.meta.id),
      ...(initialSendResult ? { send: initialSendResult } : {}),
    };
  };

  renameSession: AapHandler["renameSession"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    const title = p.title.trim();
    if (!title || title.length > 180) {
      throw new AapError("invalid_argument", "Title must be between 1 and 180 characters.");
    }
    return this.serialized(state.meta.id, async () => {
      await this.transport.invoke("wb:conversations:rename", [state.meta.id, title], { signal: ctx.signal });
      state.meta.title = title;
      state.draftTitle = undefined;
      this.publishSessionHeader(state);
      return { session: this.engine.getSession(state.meta.id) };
    });
  };

  deleteSession: AapHandler["deleteSession"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    return this.serialized(state.meta.id, async () => {
      await this.transport.invoke("wb:conversations:delete", [state.meta.id], { signal: ctx.signal });
      this.removeSessionLocal(state.meta.id);
      return { ok: true as const };
    });
  };

  forkSession: AapHandler["forkSession"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    const forkedRaw = await this.transport.invoke<Record<string, unknown>>(
      "wb:conversations:fork",
      [state.meta.id],
      { timeoutMs: 25_000, signal: ctx.signal },
    );
    const info = normalizeRow(asObj(forkedRaw).info ?? forkedRaw);
    const forked = this.upsertSessionState(info, {
      config: asObj(asObj(forkedRaw).configManager),
      createdHere: true,
    });
    await this.syncSessionFull(forked, true, ctx.signal).catch(() => undefined);
    return { session: this.engine.getSession(forked.meta.id) };
  };

  rewindSession: AapHandler["rewindSession"] = async () => {
    throw new AapError("unsupported_capability", "WorkBuddy remote protocol does not support conversation rewind.");
  };

  runSessionAction: AapHandler["runSessionAction"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    const action = p.action_id;
    if (action === "reload") {
      this.catalogCache.clear();
      state.configLoadedAt = 0;
      state.historyLoadedAt = 0;
      state.docsLoadedAt = 0;
      await this.syncSessionFull(state, true, ctx.signal);
      return { session: this.engine.getSession(state.meta.id) };
    }
    if (!["pin", "unpin", "markRead", "archive", "unarchive"].includes(action)) {
      throw new AapError("unsupported_capability", `Unsupported WorkBuddy session action: ${action}`);
    }
    return this.serialized(state.meta.id, async () => {
      await this.transport.invoke(`wb:conversations:${action}`, [state.meta.id], { signal: ctx.signal });
      if (action === "archive") {
        this.removeSessionLocal(state.meta.id);
        return { deleted: true, notice: "已移至 WorkBuddy 归档。" };
      }
      if (action === "pin") state.meta.isPinned = true;
      else if (action === "unpin") state.meta.isPinned = false;
      else if (action === "markRead") state.meta.unread = false;
      this.publishSessionHeader(state);
      return { session: this.engine.getSession(state.meta.id) };
    });
  };

  // ── AapHandler: Timeline & Live Watch ──────────────────────────────────────────────────────────────────────────

  getSnapshot: AapHandler["getSnapshot"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    await this.syncSessionFull(state, false, ctx.signal);
    const snap = this.engine.getSnapshot(state.meta.id, p.max_turns, {
      ...(p.include_commands !== undefined ? { includeCommands: p.include_commands } : {}),
      ...(p.slot_kinds ? { slotKinds: p.slot_kinds } : {}),
    });
    return state.timeline.hasOlder && !snap.has_more ? { ...snap, has_more: true } : snap;
  };

  getTimeline: AapHandler["getTimeline"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    if (!state.observed) {
      await this.syncSessionHistory(state, false, ctx.signal);
    }
    if (p.before_turn_seq !== undefined && state.timeline.hasOlder) {
      const oldestRecord = state.timeline.records[0];
      if (oldestRecord && p.before_turn_seq <= state.timeline.baseSeq) {
        await this.serialized(state.meta.id, async () => {
          const rawPage = await this.transport.invoke(
            "wb:conversations:requests",
            [state.meta.id, { byteLength: 262_144, resultScope: "page", beforeRequestId: oldestRecord.id }],
            { readonly: true, signal: ctx.signal },
          );
          const page = parseHistoryPage(rawPage);
          const merged = state.timeline.merge(page, true);
          if (merged.dirty.length > 0) {
            const localTools = await this.localJsonl.readToolDetails(state.meta.id);
            const fallbackIso = toIsoTimestamp(state.meta.createdAt ?? state.meta.updatedAt);
            for (const turn of state.timeline.projectDirty(merged.dirty, fallbackIso, state.clientMsgIds, localTools)) {
              this.engine.upsertTurn(state.meta.id, turn, { silent: true, preserveUpdatedAt: true });
            }
          }
        });
      }
    }
    const slice = this.engine.getTimeline(p);
    return p.slot_id === undefined && state.timeline.hasOlder && !slice.has_more
      ? { ...slice, has_more: true }
      : slice;
  };

  watchSession: AapHandler["watchSession"] = async function* (this: WorkBuddyAgentAdapter, p, ctx) {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    await this.syncSessionFull(state, false, ctx.signal).catch((err) => {
      this.engine.setLoadState(state.meta.id, {
        state: "failed",
        error: {
          code: err instanceof AapError ? err.code : "internal",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        },
      });
    });

    const release = this.acquirePoller(
      `session:${state.meta.id}`,
      () => (this.isSessionActive(state) ? this.activePollMs : this.idlePollMs),
      async () => {
        if (!this.sessions.has(state.meta.id)) return;
        await this.syncSessionFull(state, true);
      },
    );
    try {
      for await (const ev of this.engine.watchSession(state.meta.id, p.max_turns, ctx.signal, {
        ...(p.include_commands !== undefined ? { includeCommands: p.include_commands } : {}),
        ...(p.slot_kinds ? { slotKinds: p.slot_kinds } : {}),
      })) {
        yield ev.type === "snapshot" && state.timeline.hasOlder && !ev.snapshot.has_more
          ? { ...ev, snapshot: { ...ev.snapshot, has_more: true } }
          : ev;
      }
    } finally {
      release();
      await this.trimIdleSessionCacheIfEligible(state).catch(() => undefined);
    }
  };

  // ── AapHandler: Send, Queue, Steer, Interrupt ──────────────────────────────────────────────────────────────────

  send: AapHandler["send"] = async (p, ctx) => {
    if (p.slot_id) {
      throw new AapError("unsupported_capability", "WorkBuddy does not support sending directly to sub-slots.");
    }
    const state = await this.ensureSession(p.session_id, ctx.signal);
    return this.engine.deduplicateSend(state.meta.id, p.client_msg_id, async () => {
      if (p.command) {
        await this.runCommand(
          { session_id: state.meta.id, command_id: p.command.id, ...(p.command.args ? { args: p.command.args } : {}) },
          ctx,
        );
        const cmdTurnId = turnIdFor(state.meta.id, p.client_msg_id);
        return {
          outcome: "started" as const,
          turn_id: cmdTurnId,
          item_id: `${cmdTurnId}_u`,
        };
      }

      const blocks = await convertContentPartsToWorkBuddyBlocks(p.parts);
      return this.serialized(state.meta.id, async () => {
        const active = this.isSessionActive(state);
        const wantsSteer = p.delivery === "steer";
        const wantsQueue = p.delivery === "queue" || (active && !wantsSteer);
        const sendOpts: Record<string, unknown> = {
          clientRequestId: p.client_msg_id,
          ...(wantsSteer ? { queueDelivery: "steer" } : wantsQueue ? { queueDelivery: "queue" } : {}),
        };

        const rawRes = await this.transport.invoke<Record<string, unknown>>(
          "wb:conversations:sendPrompt",
          [state.meta.id, blocks, sendOpts],
          { timeoutMs: 30_000, signal: ctx.signal },
        );
        const resObj = asObj(rawRes);
        const nativeReqId = asStr(asObj(resObj.request).id) || asStr(resObj.requestId) || asStr(resObj.id);
        if (nativeReqId) {
          state.clientMsgIds.set(nativeReqId, p.client_msg_id);
        }

        if (wantsQueue && !wantsSteer) {
          await this.syncSessionQueue(state, ctx.signal).catch(() => undefined);
          return {
            outcome: "queued" as const,
            queue_id: nativeReqId || p.client_msg_id,
          };
        }

        state.meta.state = "running";
        this.publishSessionHeader(state);
        this.wakePoller(`session:${state.meta.id}`);

        if (state.createdHere && (!asStr(state.meta.title).trim() || asStr(state.meta.title).trim() === state.draftTitle)) {
          this.scheduleTitleFollowup(state.meta.id);
        }

        // Sync fresh turn list so the user message and running turn appear immediately (caller already holds per-session lock).
        await this.syncSessionHistoryUnlocked(state, ctx.signal).catch(() => undefined);
        const turnId = nativeReqId
          ? turnIdFor(state.meta.id, nativeReqId)
          : state.timeline.latest
            ? turnIdFor(state.meta.id, state.timeline.latest.id)
            : turnIdFor(state.meta.id, p.client_msg_id);
        return {
          outcome: wantsSteer ? ("steered" as const) : ("started" as const),
          turn_id: turnId,
          item_id: `${turnId}_u`,
        };
      });
    });
  };

  cancelQueued: AapHandler["cancelQueued"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    return this.serialized(state.meta.id, async () => {
      await this.transport.invoke("wb:conversations:queueDelete", [state.meta.id, p.queue_id], { signal: ctx.signal });
      await this.syncSessionQueue(state, ctx.signal).catch(() => undefined);
      return { ok: true as const };
    });
  };

  promoteQueued: AapHandler["promoteQueued"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    return this.serialized(state.meta.id, async () => {
      if (p.mode === "interrupt_and_send" && this.isSessionActive(state)) {
        await this.cancelCurrentTurn(state, ctx.signal).catch(() => undefined);
      }
      await this.transport.invoke("wb:conversations:queueSendNow", [state.meta.id, p.queue_id], { signal: ctx.signal });
      await this.syncSessionQueue(state, ctx.signal).catch(() => undefined);
      this.wakePoller(`session:${state.meta.id}`);
      const turnId = turnIdFor(state.meta.id, p.queue_id);
      return {
        outcome: p.mode === "steer" ? ("steered" as const) : ("started" as const),
        turn_id: turnId,
        item_id: `${turnId}_u`,
      };
    });
  };

  interrupt: AapHandler["interrupt"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    await this.serialized(state.meta.id, async () => {
      await this.cancelCurrentTurn(state, ctx.signal);
    });
    await this.syncSessionFull(state, true, ctx.signal).catch(() => undefined);
    return { ok: true as const };
  };

  // ── AapHandler: Selections, Commands, Interactions, Slots ──────────────────────────────────────────────────────

  setSelections: AapHandler["setSelections"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    return this.serialized(state.meta.id, async () => {
      if (this.isSessionActive(state)) {
        throw new AapError("busy", "Cannot change WorkBuddy settings while a turn is running.");
      }
      await this.applySelectionsToSession(state, p.values, ctx.signal);
      await this.syncSessionMetaAndConfig(state, true, ctx.signal);
      return { selections: state.selections };
    });
  };

  runCommand: AapHandler["runCommand"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    const id = p.command_id;
    const query = (p.args ?? "").trim().toLowerCase();

    if (id === "wb-status") {
      await this.syncSessionMetaAndConfig(state, true, ctx.signal);
      const lines = [
        `目标设备：${this.transport.target.targetDeviceName}${this.transport.target.appVersion ? ` (v${this.transport.target.appVersion})` : ""}`,
        `模型：${asStr(state.config.model) || "默认"}`,
        `权限：${asStr(state.config.permissionMode) === "fullAccess" ? "完全访问" : "标准权限"}`,
        `模式：${asStr(state.config.mode) || "craft"}`,
        ...(asStr(state.config.thoughtLevel) ? [`思考强度：${asStr(state.config.thoughtLevel)}`] : []),
        ...(asStr(state.config.expertId) ? [`专家：${asStr(state.config.expertId)}`] : []),
      ];
      return { notice: lines.join("\n") };
    }
    if (id === "wb-refresh") {
      await this.runSessionAction({ session_id: state.meta.id, action_id: "reload" }, ctx);
      return { notice: "已刷新 WorkBuddy 会话与配置。" };
    }
    if (id === "wb-pin" || id === "wb-unpin" || id === "wb-read") {
      const actionId = id === "wb-pin" ? "pin" : id === "wb-unpin" ? "unpin" : "markRead";
      await this.runSessionAction({ session_id: state.meta.id, action_id: actionId }, ctx);
      return { notice: actionId === "pin" ? "已在 WorkBuddy 置顶。" : actionId === "unpin" ? "已取消置顶。" : "已标为已读。" };
    }

    const catalogMap: Partial<Record<string, { key: CatalogKey; title: string; taskScoped?: boolean }>> = {
      "wb-models": { key: "models", title: "可用模型" },
      "wb-experts": { key: "experts", title: "专家目录" },
      "wb-spaces": { key: "spaces", title: "工作空间" },
      "wb-skills": { key: "skills", title: "已安装技能" },
      "wb-connectors": { key: "connectors", title: "连接器" },
      "wb-files": { key: "files", title: "任务产物", taskScoped: true },
      "wb-changes": { key: "changes", title: "文件变更", taskScoped: true },
      "wb-automations": { key: "automations", title: "定时任务" },
    };
    const spec = catalogMap[id];
    if (!spec) {
      throw new AapError("unsupported_capability", `Unknown WorkBuddy command: ${id}`);
    }
    const items = await this.loadCatalog(spec.key, spec.taskScoped ? state.meta.id : undefined, false, ctx.signal);
    const filtered = query
      ? items.filter((item) => item.label.toLowerCase().includes(query) || (item.description ?? "").toLowerCase().includes(query) || item.id.toLowerCase().includes(query))
      : items;
    if (filtered.length === 0) {
      return { notice: `${spec.title}：没有匹配项。` };
    }
    const top = filtered.slice(0, 10).map((item) => {
      const desc = item.description ? ` — ${item.description}` : "";
      return `• ${item.label}${desc}`;
    });
    const suffix = filtered.length > 10 ? `\n…共 ${filtered.length} 项` : "";
    return { notice: `${spec.title}（${filtered.length}）：\n${top.join("\n")}${suffix}` };
  };

  interact: AapHandler["interact"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    const current = state.pendingInteraction;
    if (!current || current.interaction.id !== p.interaction_id) {
      throw new AapError("interaction_closed", "This WorkBuddy prompt is no longer active.");
    }
    if (current.desktopOnly) {
      throw new AapError("unsupported_capability", "Plugin authorization must be completed on WorkBuddy Desktop.");
    }

    return this.serialized(state.meta.id, async () => {
      const actionId = p.action_id;
      const isReject = actionId === "reject" || actionId === "cancel" || actionId === "deny";

      if (isReject) {
        await this.transport.invoke("wb:conversations:rejectPending", [state.meta.id, current.pendingId], { signal: ctx.signal });
      } else if (current.isQuestionForm) {
        const answers = p.input && typeof p.input === "object" && !Array.isArray(p.input) ? (p.input as Record<string, unknown>) : {};
        await this.transport.invoke(
          "wb:conversations:resolvePending",
          [state.meta.id, current.pendingId, { optionId: "allow", answers }],
          { signal: ctx.signal },
        );
      } else {
        await this.transport.invoke(
          "wb:conversations:resolvePending",
          [state.meta.id, current.pendingId, { optionId: actionId }],
          { signal: ctx.signal },
        );
      }

      this.clearPendingInteraction(state);
      this.wakePoller(`session:${state.meta.id}`);
      return { resolved: true };
    });
  };

  getCommands: AapHandler["getCommands"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    return { commands: this.engine.getCommands(state.meta.id) };
  };

  getSlots: AapHandler["getSlots"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    await this.ensureDocumentSlots(state, p.kinds, ctx.signal);
    return { slots: this.engine.getSlots(state.meta.id, p.kinds) };
  };

  watchSlots: AapHandler["watchSlots"] = async function* (this: WorkBuddyAgentAdapter, p, ctx) {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    await this.ensureDocumentSlots(state, p.kinds, ctx.signal).catch(() => undefined);
    yield* this.engine.watchSlots(state.meta.id, p.kinds, ctx.signal);
  };

  getSlot: AapHandler["getSlot"] = async (p, ctx) => {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    await this.ensureDocumentSlotLoaded(state, p.slot_id, ctx.signal);
    return this.engine.getSlotSnapshot(state.meta.id, p.slot_id, p.max_turns);
  };

  watchSlot: AapHandler["watchSlot"] = async function* (this: WorkBuddyAgentAdapter, p, ctx) {
    const state = await this.ensureSession(p.session_id, ctx.signal);
    await this.ensureDocumentSlotLoaded(state, p.slot_id, ctx.signal).catch(() => undefined);
    yield* this.engine.watchSlot(state.meta.id, p.slot_id, p.max_turns, ctx.signal);
  };

  // ── Internal: Sync, Realtime Events & Catalog ──────────────────────────────────────────────────────────────────

  private async ensureReady(signal?: AbortSignal): Promise<void> {
    if (this.stopped) throw new AapError("cancelled", "WorkBuddy adapter has stopped.");
    await this.transport.ensureConnected(signal);
    this.publishAgentDescriptor("ready");
  }

  private publishAgentDescriptor(status: AgentDescriptor["status"], message?: string): void {
    const ready = status === "ready";
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: this.agentTitle,
      protocol_version: "0.1",
      status,
      ...(this.transport.target.appVersion ? { version: this.transport.target.appVersion } : {}),
      ...(message ? { error_message: message } : {}),
      auth: {
        status: "authenticated",
        account_label: this.transport.target.accountLabel,
        methods: [],
      },
      capabilities: {
        create_session: cap(true, ready),
        get_sessions: cap(true, ready),
        watch_sessions: cap(true, ready),
        inspect_context: cap(true, ready),
      },
      ext: {
        "workbuddy/target": this.transport.target.targetDeviceName,
        "workbuddy/local": this.transport.target.isLocalMachine,
      },
    };
    const existing = this.engine.getAgents()[0];
    if (JSON.stringify(existing) !== JSON.stringify(desc)) {
      this.engine.upsertAgent(desc);
    }
  }

  private serialized<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionChains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.sessionChains.set(sessionId, next);
    const cleanup = () => {
      if (this.sessionChains.get(sessionId) === next) {
        this.sessionChains.delete(sessionId);
      }
    };
    next.then(cleanup, cleanup);
    return next;
  }

  private isSessionActive(state: SessionState): boolean {
    const latestState = state.observed ? (state.timeline.latest?.state ?? state.meta.state) : state.meta.state;
    return isActiveWorkBuddyState(latestState);
  }

  private async cancelCurrentTurn(state: SessionState, signal?: AbortSignal): Promise<void> {
    const latestId = state.timeline.latest?.id;
    try {
      if (latestId) {
        await this.transport.invoke("wb:conversations:cancelByUser", [state.meta.id, latestId], { signal });
      } else {
        await this.transport.invoke("wb:conversations:cancel", [state.meta.id], { signal });
      }
    } catch {
      await this.transport.invoke("wb:conversations:cancel", [state.meta.id], { signal });
    }
  }

  private async refreshSessionList(force: boolean, signal?: AbortSignal): Promise<void> {
    await this.ensureReady(signal);
    if (!force && this.listedGeneration === this.transport.generation &&
        Date.now() - this.lastListedAt < 5_000 && this.sessions.size > 0) {
      return;
    }
    if (!this.listingPromise) {
      this.listingPromise = (async () => {
        const generation = this.transport.generation;
        this.listedGeneration = undefined;
        const all = new Map<string, RawRow>();
        for (let page = 1; page <= 100; page += 1) {
          const raw = await this.transport.invoke<Record<string, unknown>>(
            "wb:conversations:list",
            [{ page, size: 100 }],
            { readonly: true, signal },
          );
          const rows = extractRowList(raw);
          const prevSize = all.size;
          for (const item of rows) {
            if (!isOrdinaryLocalConversation(item)) continue;
            const norm = normalizeRow(item);
            all.set(norm.id, norm);
          }
          const total = typeof raw?.total === "number" ? raw.total : undefined;
          if (total !== undefined && all.size >= total) break;
          if (rows.length < 100 || all.size === prevSize) break;
        }

        const liveIds = new Set<string>();
        for (const row of all.values()) {
          liveIds.add(row.id);
          this.upsertSessionState(row);
        }
        for (const existingId of [...this.sessions.keys()]) {
          if (!liveIds.has(existingId)) {
            this.removeSessionLocal(existingId);
          }
        }
        this.lastListedAt = Date.now();
        this.listedGeneration = generation;
      })().finally(() => {
        this.listingPromise = undefined;
      });
    }
    await this.listingPromise;
  }

  private upsertSessionState(
    info: RawRow,
    opts: { config?: Record<string, unknown>; createdHere?: boolean; draftTitle?: string | undefined } = {},
  ): SessionState {
    let state = this.sessions.get(info.id);
    if (!state) {
      state = {
        meta: info,
        config: opts.config ? { ...opts.config } : {},
        configLoadedAt: opts.config && Object.keys(opts.config).length > 0 ? Date.now() : 0,
        historyLoadedAt: 0,
        observed: false,
        createdHere: Boolean(opts.createdHere),
        draftTitle: opts.draftTitle,
        selections: [],
        timeline: new WorkBuddyTimelineStore(info.id),
        clientMsgIds: new Map(),
        pendingInteraction: null,
        streamTurns: new Map(),
        docs: new Map(),
        docsLoadedAt: 0,
        docsGeneration: 0,
        supportsImages: true,
      };
      this.sessions.set(info.id, state);
    } else {
      state.meta = { ...state.meta, ...info };
      if (opts.config && Object.keys(opts.config).length > 0) {
        state.config = { ...state.config, ...opts.config };
        state.configLoadedAt = Date.now();
      }
      if (opts.draftTitle !== undefined) state.draftTitle = opts.draftTitle;
    }
    this.publishSessionHeader(state);
    return state;
  }

  private removeSessionLocal(sessionId: string): void {
    const timer = this.titleWatchers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.titleWatchers.delete(sessionId);
    }
    this.sessions.delete(sessionId);
    if (this.engine.hasSession(sessionId)) {
      this.engine.deleteSession(sessionId);
    }
  }

  private buildActions(meta: RawRow): SessionAction[] {
    const actions: SessionAction[] = [
      { id: "reload", label: "刷新 WorkBuddy", kind: "button" },
      {
        id: meta.isPinned ? "unpin" : "pin",
        label: meta.isPinned ? "取消置顶" : "置顶",
        kind: "button",
      },
    ];
    if (meta.unread) {
      actions.push({ id: "markRead", label: "标为已读", kind: "button" });
    }
    actions.push({
      id: "archive",
      label: "在 WorkBuddy 归档",
      kind: "button",
      confirm: "确定把此任务移到 WorkBuddy 归档列表？",
    });
    return actions;
  }

  private publishSessionHeader(state: SessionState): void {
    const meta = state.meta;
    const latest = state.timeline.latest;
    const effectiveState = state.observed ? (latest?.state ?? meta.state) : meta.state;
    const waiting = Boolean(state.pendingInteraction) || isWaitingWorkBuddyState(effectiveState);
    const running = !waiting && isActiveWorkBuddyState(effectiveState);
    const isUnknown =
      !running &&
      !waiting &&
      !isIdleWorkBuddyState(effectiveState) &&
      !(state.createdHere && !latest && ["created", "new", "initialized"].includes(asStr(effectiveState)));

    const createdAt = toIsoTimestamp(meta.createdAt, toIsoTimestamp(meta.updatedAt ?? meta.lastActivityAt, new Date().toISOString()));
    const updatedCandidates = [
      createdAt,
      toIsoTimestamp(meta.lastActivityAt ?? meta.updatedAt, createdAt),
      ...(latest ? [toIsoTimestamp(latest.finishTimestamp ?? latest.completedAt ?? latest.timestamp, createdAt)] : []),
    ].sort();
    const updatedAt = updatedCandidates.at(-1) ?? createdAt;

    const actions = this.buildActions(meta);
    const title = asStr(meta.title).trim() || state.draftTitle || "WorkBuddy 任务";
    const cwd = extractConversationCwd(meta) ?? this.placeholderCwd;

    const session: Session = {
      id: meta.id,
      agent: { id: this.agentId, title: this.agentTitle, ...(this.transport.target.appVersion ? { version: this.transport.target.appVersion } : {}) },
      native_session_id: meta.id,
      title,
      cwd,
      created_at: createdAt,
      updated_at: updatedAt,
      status: waiting ? "waiting_interaction" : isUnknown ? "error" : running ? "running" : "idle",
      capabilities: buildWorkBuddyCapabilities({
        running,
        waitingInteraction: waiting,
        canStop: running || waiting,
        supportsImages: state.supportsImages,
      }),
      actions,
      commands: buildCommands(actions),
      selections: state.selections.map((sel) =>
        running ? { ...sel, disabled: true, disabled_reason: "任务运行中" } : sel,
      ),
      ext: {
        "workbuddy/target": this.transport.target.targetDeviceName,
        "workbuddy/local": this.transport.target.isLocalMachine,
        ...(meta.isPinned ? { "workbuddy/pinned": true } : {}),
        ...(meta.unread ? { "workbuddy/unread": true } : {}),
      },
    };

    if (!this.engine.hasSession(meta.id)) {
      this.engine.registerSession(session, { load: { state: "loading" } });
    } else {
      const current = this.engine.getSession(meta.id);
      const changed = (Object.keys(session) as Array<keyof Session>).some(
        (key) => JSON.stringify(current[key]) !== JSON.stringify(session[key]),
      );
      if (changed) {
        this.engine.updateSession(meta.id, () => session);
      }
    }
  }

  private async ensureSession(sessionId: string, signal?: AbortSignal): Promise<SessionState> {
    await this.ensureReady(signal);
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    await this.refreshSessionList(false, signal);
    const afterList = this.sessions.get(sessionId);
    if (afterList) return afterList;

    // Fallback: query single conversation directly in case it was just created outside our list cache.
    try {
      const raw = await this.transport.invoke<Record<string, unknown>>("wb:conversations:get", [sessionId], {
        readonly: true,
        signal,
      });
      const info = normalizeRow(asObj(raw).info ?? raw);
      if (!isOrdinaryLocalConversation(info)) {
        throw new AapError("not_found", `WorkBuddy session not found: ${sessionId}`);
      }
      return this.upsertSessionState(info, { config: asObj(asObj(raw).configManager) });
    } catch (err) {
      if (err instanceof AapError) throw err;
      throw new AapError("not_found", `WorkBuddy session not found: ${sessionId}`);
    }
  }

  private async syncSessionFull(state: SessionState, force: boolean, signal?: AbortSignal): Promise<void> {
    await Promise.all([
      this.syncSessionMetaAndConfig(state, force, signal),
      this.syncSessionHistory(state, force, signal),
      this.syncSessionQueue(state, signal).catch(() => undefined),
      this.syncSessionPending(state, signal).catch(() => undefined),
    ]);
  }

  private async syncSessionMetaAndConfig(state: SessionState, force: boolean, signal?: AbortSignal): Promise<void> {
    if (!force && Date.now() - state.configLoadedAt < SESSION_CONFIG_TTL_MS && state.selections.length > 0) {
      return;
    }
    const raw = await this.transport.invoke<Record<string, unknown>>("wb:conversations:get", [state.meta.id], {
      readonly: true,
      signal,
    });
    const info = asObj(raw).info ? normalizeRow(asObj(raw).info) : undefined;
    if (info) {
      state.meta = { ...state.meta, ...info };
      if (asStr(info.title).trim()) state.draftTitle = undefined;
    }
    const cfg = asObj(asObj(raw).configManager);
    const expertId = asStr(cfg.expertId) || asStr(asObj(cfg.expert).id);
    state.config = {
      ...state.config,
      ...cfg,
      ...(expertId ? { expertId } : {}),
    };
    state.configLoadedAt = Date.now();
    state.selections = await this.buildSelections({
      session: state,
      includeWorkspace: false,
      draft: {},
      signal,
    });
    this.publishSessionHeader(state);
  }

  private async syncSessionHistory(state: SessionState, force: boolean, signal?: AbortSignal): Promise<void> {
    const ttl = this.isSessionActive(state) ? 350 : 1_200;
    if (!force && state.observed && Date.now() - state.historyLoadedAt < ttl) {
      return;
    }
    await this.serialized(state.meta.id, async () => {
      await this.syncSessionHistoryUnlocked(state, signal);
    });
  }

  private async syncSessionHistoryUnlocked(state: SessionState, signal?: AbortSignal): Promise<void> {
    const raw = await this.transport.invoke(
      "wb:conversations:requests",
      [state.meta.id, { byteLength: 262_144, resultScope: "page" }],
      { readonly: true, signal },
    );
    const page = parseHistoryPage(raw);
    const merged = state.timeline.merge(page, false);
    state.historyLoadedAt = Date.now();
    const wasObserved = state.observed;
    state.observed = true;

    if (merged.reset || merged.dirty.length > 0) {
      const localTools = await this.localJsonl.readToolDetails(state.meta.id);
      const fallbackIso = toIsoTimestamp(state.meta.createdAt ?? state.meta.updatedAt);
      if (merged.reset) {
        state.streamTurns.clear();
        const allTurns = state.timeline.projectDirty(state.timeline.records, fallbackIso, state.clientMsgIds, localTools);
        this.engine.resetTimelineEpoch(state.meta.id, allTurns);
      } else {
        for (const turn of state.timeline.projectDirty(merged.dirty, fallbackIso, state.clientMsgIds, localTools)) {
          state.streamTurns.delete(turn.id);
          this.engine.upsertTurn(state.meta.id, turn, { preserveUpdatedAt: true });
        }
      }
    }
    if (!wasObserved || merged.reset || merged.dirty.length > 0) {
      this.engine.setLoadState(state.meta.id, { state: "ready" });
      this.publishSessionHeader(state);
    }
  }

  private async trimIdleSessionCacheIfEligible(state: SessionState): Promise<void> {
    const sessionId = state.meta.id;
    await this.serialized(sessionId, async () => {
      if (this.stopped || this.sessions.get(sessionId) !== state) return;
      if (this.pollers.has(`session:${sessionId}`)) return;
      const latestState = state.observed ? (state.timeline.latest?.state ?? state.meta.state) : state.meta.state;
      if (
        this.isSessionActive(state) ||
        state.pendingInteraction !== null ||
        isWaitingWorkBuddyState(latestState) ||
        state.streamTurns.size > 0 ||
        !this.engine.hasSession(sessionId) ||
        this.engine.getInteractions(sessionId).length > 0 ||
        this.engine.getQueued(sessionId).length > 0
      ) {
        return;
      }
      const droppedIds = state.timeline.trimToTail(this.maxIdleRetainedRecords);
      if (droppedIds.length > 0) {
        for (const id of droppedIds) state.clientMsgIds.delete(id);
        const retainedTurns = this.engine.getTurns(sessionId).filter((t) => t.seq >= state.timeline.baseSeq);
        this.engine.resetTimelineEpoch(sessionId, retainedTurns);
      }
      this.localJsonl.evict(sessionId);
      for (const doc of state.docs.values()) doc.body = undefined;
    });
  }

  private async syncSessionQueue(state: SessionState, signal?: AbortSignal): Promise<void> {
    const raw = await this.transport.invoke("wb:conversations:queueItems", [state.meta.id], {
      readonly: true,
      signal,
    });
    const queued = mapQueueItemsToQueuedMessages(raw);
    this.engine.setQueued(state.meta.id, queued);
  }

  private async syncSessionPending(state: SessionState, signal?: AbortSignal): Promise<void> {
    const raw = await this.transport.invoke("wb:conversations:getPendingInfo", [state.meta.id], {
      readonly: true,
      signal,
    });
    const mapped = mapPendingToInteraction(raw);
    if (!mapped) {
      this.clearPendingInteraction(state);
      return;
    }
    const prev = state.pendingInteraction;
    if (prev && prev.interaction.id !== mapped.interaction.id) {
      try {
        this.engine.closeInteraction(state.meta.id, prev.interaction.id);
      } catch {
        // already closed
      }
    }
    state.pendingInteraction = mapped;
    this.engine.putInteraction(state.meta.id, mapped.interaction);
    this.publishSessionHeader(state);
  }

  private clearPendingInteraction(state: SessionState): void {
    const prev = state.pendingInteraction;
    if (!prev) return;
    state.pendingInteraction = null;
    try {
      this.engine.closeInteraction(state.meta.id, prev.interaction.id);
    } catch {
      // ignore if already closed
    }
    this.publishSessionHeader(state);
  }

  private handleRemoteEvent(event: WorkBuddyRemoteEvent): void {
    if (this.stopped) return;
    const sid = event.conversationId ?? asStr(event.payload.conversationId);
    const kind = event.event;

    if (kind === "wb:conversation:created" || kind === "wb:conversation:infoChange") {
      const infoRaw = asObj(event.payload.info ?? event.payload);
      if (isOrdinaryLocalConversation(infoRaw)) {
        const norm = normalizeRow(infoRaw);
        const state = this.upsertSessionState(norm);
        if (asStr(norm.title).trim()) state.draftTitle = undefined;
      }
      return;
    }

    if (kind === "wb:conversation:deleted" || kind === "wb:conversation:archived") {
      if (sid) this.removeSessionLocal(sid);
      return;
    }

    if (kind === "wb:conversation:unarchived") {
      void this.refreshSessionList(true).catch(() => undefined);
      return;
    }

    if (!sid) return;
    const state = this.sessions.get(sid);
    if (!state) return;

    if (kind === "wb:conversation:pinned") {
      state.meta.isPinned = true;
      this.publishSessionHeader(state);
      return;
    }
    if (kind === "wb:conversation:unpinned") {
      state.meta.isPinned = false;
      this.publishSessionHeader(state);
      return;
    }

    if (kind === "wb:conversation:requestUpdate") {
      this.applyLiveRequestUpdate(state, event.payload);
      return;
    }

    if (kind === "wb:conversation:requestUpdateBatch") {
      const updates = Array.isArray(event.payload.updates) ? event.payload.updates : [];
      for (const item of updates) {
        this.applyLiveRequestUpdate(state, asObj(item));
      }
      return;
    }

    if (kind === "wb:conversation:stateChange") {
      const nextState = asStr(event.payload.to ?? event.payload.state ?? event.payload.finalState);
      if (nextState) {
        state.meta.state = nextState;
        this.publishSessionHeader(state);
      }
      if (isWaitingWorkBuddyState(nextState)) {
        void this.syncSessionPending(state).catch(() => undefined);
      } else if (isIdleWorkBuddyState(nextState)) {
        this.clearPendingInteraction(state);
        void this.syncSessionHistory(state, true)
          .then(() => this.trimIdleSessionCacheIfEligible(state))
          .catch(() => undefined);
        void this.syncSessionQueue(state).catch(() => undefined);
      }
      return;
    }

    if (kind === "wb:conversation:queueUpdate") {
      void this.syncSessionQueue(state).catch(() => undefined);
      return;
    }

    if (kind === "wb:conversation:planUpdate") {
      const entries = mapPlanToChecklist(event.payload);
      if (entries.length > 0 && this.engine.hasSession(sid)) {
        this.engine.upsertChecklistSlot(
          sid,
          {
            id: "plan",
            kind: "checklist",
            role: "plan",
            title: "计划",
            status: entries.every((e) => e.status === "completed") ? "completed" : "running",
            updated_at: new Date().toISOString(),
          },
          entries,
        );
      }
      return;
    }

    if (
      kind === "wb:conversation:modelChange" ||
      kind === "wb:conversation:modeChange" ||
      kind === "wb:conversation:configUpdate"
    ) {
      state.configLoadedAt = 0;
      void this.syncSessionMetaAndConfig(state, true).catch(() => undefined);
      return;
    }

    if (kind === "wb:conversation:requestsChanged" || kind === "wb:conversation:historyLoaded") {
      void this.syncSessionHistory(state, true).catch(() => undefined);
      return;
    }

    if (kind === "wb:conversation:artifactUpdate") {
      state.docsLoadedAt = 0;
      return;
    }

    if (kind === "wb:conversation:pluginRecommendationChanged") {
      void this.syncSessionPending(state).catch(() => undefined);
    }
  }

  private applyLiveRequestUpdate(state: SessionState, payload: Record<string, unknown>): void {
    const nativeReqId = asStr(payload.requestId);
    const chunk = asObj(payload.chunk);
    if (!nativeReqId || Object.keys(chunk).length === 0) return;

    const turnId = turnIdFor(state.meta.id, nativeReqId);
    let baseTurn =
      state.streamTurns.get(turnId) ??
      this.engine.getTurn(state.meta.id, turnId) ?? {
        id: turnId,
        stable_id: turnId,
        seq: state.timeline.seqOf(nativeReqId),
        status: "running" as const,
        started_at: new Date().toISOString(),
        items: [],
      };

    const updated = applyStreamChunkToTurn(baseTurn, chunk);
    if (!updated) return;

    state.streamTurns.set(turnId, updated);
    state.meta.state = "running";
    if (this.engine.hasSession(state.meta.id)) {
      this.engine.upsertTurn(state.meta.id, updated);
      this.publishSessionHeader(state);
    }
  }

  private scheduleTitleFollowup(sessionId: string): void {
    const existing = this.titleWatchers.get(sessionId);
    if (existing) clearTimeout(existing);
    let attempts = 0;
    const poll = () => {
      if (this.stopped) return;
      attempts += 1;
      const state = this.sessions.get(sessionId);
      if (!state || attempts > 8) {
        this.titleWatchers.delete(sessionId);
        return;
      }
      void this.syncSessionMetaAndConfig(state, true)
        .then(() => {
          const title = asStr(state.meta.title).trim();
          if (title && title !== state.draftTitle && title !== state.meta.id) {
            this.titleWatchers.delete(sessionId);
            return;
          }
          const next = setTimeout(poll, 4_000);
          next.unref?.();
          this.titleWatchers.set(sessionId, next);
        })
        .catch(() => {
          this.titleWatchers.delete(sessionId);
        });
    };
    const first = setTimeout(poll, 5_000);
    first.unref?.();
    this.titleWatchers.set(sessionId, first);
  }

  // ── Catalog & Selections ───────────────────────────────────────────────────────────────────────────────────────

  private async loadCatalog(
    section: CatalogKey,
    taskId?: string,
    refresh = false,
    signal?: AbortSignal,
  ): Promise<CatalogEntry[]> {
    await this.ensureReady(signal);
    const cacheKey = `${section}/${taskId ?? ""}`;
    const now = Date.now();
    const cached = this.catalogCache.get(cacheKey);
    if (!refresh && cached && cached.generation === this.transport.generation && cached.until > now) {
      return cached.promise;
    }

    const methodMap: Record<CatalogKey, { method: string; args: unknown[] }> = {
      models: { method: "wb:models:list", args: [] },
      customs: { method: "wb:models:customs", args: [] },
      experts: { method: "wb:experts:list", args: [] },
      spaces: { method: "wb:workspaces:list", args: [{}] },
      skills: { method: "wb:skills:installed", args: [{}] },
      connectors: { method: "wb:connectors:list", args: [] },
      automations: { method: "wb:automations:list", args: [{}] },
      files: { method: "wb:artifacts:list", args: [{ conversationId: taskId }] },
      changes: { method: "wb:changes:manifests", args: [{ conversationId: taskId }] },
      runs: { method: "wb:automations:listRecords", args: [{ automationId: taskId, offset: 0, limit: 25, withTotal: true }] },
    };
    const spec = methodMap[section];

    const promise = this.transport
      .invoke(spec.method, spec.args, { readonly: true, signal })
      .then((raw) => this.projectCatalog(section, extractRowList(raw)));

    const ttl = ["files", "changes", "runs"].includes(section) ? SHORT_CATALOG_TTL_MS : CATALOG_TTL_MS;
    this.catalogCache.set(cacheKey, { generation: this.transport.generation, until: now + ttl, promise });
    try {
      return await promise;
    } catch (err) {
      if (this.catalogCache.get(cacheKey)?.promise === promise) {
        this.catalogCache.delete(cacheKey);
      }
      throw err;
    }
  }

  private async availableCatalog(section: CatalogKey, taskId?: string, signal?: AbortSignal): Promise<CatalogEntry[]> {
    try {
      return await this.loadCatalog(section, taskId, false, signal);
    } catch (err) {
      if (err instanceof AapError && err.code === "unauthenticated") throw err;
      return [];
    }
  }

  private projectCatalog(section: CatalogKey, rows: readonly Record<string, unknown>[]): CatalogEntry[] {
    const out = new Map<string, CatalogEntry>();
    for (const row of rows) {
      let id = pickLocalized(row, ["id", "expertId", "artifactId", "automationId", "manifestId", "path"]);
      let label = pickLocalized(row, ["displayName", "label", "name", "title", "fileName", "skillName", "profession"]);
      const entry: CatalogEntry = { id: "", label: "" };

      if (section === "models" || section === "customs") {
        id = pickLocalized(row, ["id", "model", "key"]);
        label = pickLocalized(row, ["name", "label", "displayName"]) || id;
        entry.custom =
          row.custom === true ||
          row.trustLevel === "custom" ||
          (Array.isArray(row.tags) && row.tags.includes("custom")) ||
          /^custom(-local)?:/u.test(id);
        entry.disabled = row.disabled === true;
        entry.supportsReasoning = row.supportsReasoning === true || row.onlyReasoning === true;
        entry.supportsImages = row.supportsImages !== false && row.disabledMultimodal !== true;
        const reasoning = asObj(row.reasoning);
        if (typeof reasoning.effort === "string" && reasoning.effort.trim()) {
          entry.defaultEffort = reasoning.effort.trim();
        }
        entry.description = pickLocalized(row, ["descriptionZh", "descriptionEn", "description"]) || undefined;
      } else if (section === "spaces") {
        const cwd = [row.path, row.cwd, row.name].find((v): v is string => typeof v === "string" && v.trim() !== "");
        if (!cwd) continue;
        id = sha256Hex("workspace", cwd).slice(0, 24);
        if (!label || /[\\/]/u.test(label)) {
          label = cwd.split(/[\\/]/u).filter(Boolean).at(-1) || cwd;
        }
        entry.cwd = cwd;
        entry.description = cwd;
        this.workspacePathById.set(id, cwd);
      } else if (section === "files") {
        label = label.split(/[\\/]/u).at(-1) || "产物";
        entry.mime = pickLocalized(row, ["mimeType", "contentType"]) || undefined;
      } else if (section === "changes") {
        const changePath = asStr(row.path) || asStr(row.filePath) || label;
        id = asStr(row.id) || asStr(row.changeId) || changePath;
        label = changePath.split(/[\\/]/u).at(-1) || changePath || "变更";
        entry.description = changePath;
      } else if (section === "runs") {
        label = pickLocalized(row, ["resultTitle", "title", "summary"]) || "执行记录";
        entry.status = pickLocalized(row, ["status", "state"]) || undefined;
        const t = row.startedAt ?? row.createdAt;
        if (typeof t === "number") entry.time = t;
      } else {
        entry.description = pickLocalized(row, ["displayDescription", "description", "summary", "profession"]) || undefined;
      }

      if (!id && label) id = sha256Hex(section, label).slice(0, 24);
      if (!id) continue;
      entry.id = id;
      entry.label = label || id;
      out.set(id, entry);
    }
    return [...out.values()];
  }

  private async buildSelections(options: {
    session: SessionState | undefined;
    includeWorkspace: boolean;
    draft: Record<string, SelectionValue>;
    signal?: AbortSignal;
  }): Promise<Selection[]> {
    const { session, includeWorkspace, draft, signal } = options;
    const [models, customs, experts, spaces] = await Promise.all([
      this.availableCatalog("models", undefined, signal),
      this.availableCatalog("customs", undefined, signal),
      this.availableCatalog("experts", undefined, signal),
      includeWorkspace ? this.availableCatalog("spaces", undefined, signal) : Promise.resolve([]),
    ]);

    const selections: Selection[] = [];
    const customNames = new Map(customs.map((c) => [c.id, c.label]));
    const activeModelId =
      (session ? asStr(session.config.model) : asStr(draft.model)) ||
      models.find((m) => !m.disabled)?.id ||
      "";
    const activeModel = models.find((m) => m.id === activeModelId);
    if (session && activeModel) {
      session.supportsImages = activeModel.supportsImages !== false;
    }

    const pushSelect = (
      id: string,
      role: Selection["role"],
      label: string,
      opts: SelectionOption[],
      currentValue: string,
      placement: "primary" | "overflow",
      selectOptions?: { allowUnset?: boolean },
    ) => {
      if (opts.length === 0 && !currentValue) return;
      const list = [...opts];
      let value = currentValue;
      if (!selectOptions?.allowUnset && !session && !list.some((o) => o.value === value)) {
        value = list[0]?.value ?? "";
      }
      if (value && !list.some((o) => o.value === value)) {
        list.push({ value, label: cleanLabel(value, 120) });
      }

      selections.push({
        id,
        kind: "single",
        role,
        label,
        ...(value ? { value } : {}),
        options: list,
        placement,
      });
    };

    const modelOptions: SelectionOption[] = models
      .filter((m) => !m.disabled)
      .map((m) => {
        const isCustom = Boolean(m.custom || /^custom(-local)?:/u.test(m.id));
        const customLabel = isCustom ? customNames.get(m.id.replace(/^custom(-local)?:/u, "")) : undefined;
        return {
          value: m.id,
          label: customLabel || m.label,
          group: isCustom ? "自定义模型" : "WorkBuddy",
          ...(m.description ? { description: m.description } : {}),
        };
      });
    pushSelect("model", "model", "模型", modelOptions, activeModelId, "primary");

    const permissionVal = (session ? asStr(session.config.permissionMode) : asStr(draft.permission)) || "bypassPermissions";
    pushSelect(
      "permission",
      "permission",
      "权限",
      [
        {
          value: "bypassPermissions",
          label: "标准权限",
          tone: "default",
          description: "使用 WorkBuddy 标准任务权限，部分操作可直接执行。",
        },
        {
          value: "fullAccess",
          label: "完全访问",
          tone: "warning",
          description: "允许当前任务使用更广泛的文件与命令权限。",
        },
      ],
      permissionVal,
      "primary",
    );

    if (activeModel?.supportsReasoning || (session && asStr(session.config.thoughtLevel))) {
      // Do not fabricate or apply a default thought level when unset; report ordered stops as-is.
      const thoughtVal = session ? asStr(session.config.thoughtLevel) : asStr(draft.thought_level);
      pushSelect(
        "thought_level",
        "reasoning",
        "思考强度",
        [
          { value: "low", label: "低" },
          { value: "medium", label: "中" },
          { value: "high", label: "高" },
        ],
        thoughtVal,
        "overflow",
        { allowUnset: true },
      );
    }

    const modeVal = (session ? asStr(session.config.mode) : asStr(draft.mode)) || "craft";
    pushSelect(
      "mode",
      "mode",
      "工作模式",
      [
        { value: "craft", label: "工作模式" },
        { value: "plan", label: "计划模式" },
        { value: "ask", label: "问答模式" },
      ],
      modeVal,
      "overflow",
    );

    if (modeVal !== "ask" && modeVal !== "plan") {
      const expertOpts: SelectionOption[] = [
        { value: NO_EXPERT_VALUE, label: "不指定专家" },
        ...experts
          .filter((e) => !e.disabled)
          .map((e) => ({
            value: e.id,
            label: e.label,
            ...(e.description ? { description: e.description } : {}),
          })),
      ];
      const expertVal = (session ? asStr(session.config.expertId) : asStr(draft.expert)) || NO_EXPERT_VALUE;
      pushSelect("expert", "custom", "专家", expertOpts, expertVal, "overflow");
    }

    if (includeWorkspace && spaces.length > 0) {
      const spaceOpts: SelectionOption[] = [
        { value: NO_WORKSPACE_VALUE, label: "不指定文件夹" },
        ...spaces.map((s) => ({
          value: s.id,
          label: s.label,
          ...(s.description ? { description: s.description } : {}),
        })),
      ];
      const spaceVal = asStr(draft.workspace) || NO_WORKSPACE_VALUE;
      pushSelect("workspace", "custom", "工作空间", spaceOpts, spaceVal, "overflow");
    }

    return selections;
  }

  private async applySelectionsToSession(
    state: SessionState,
    values: Record<string, SelectionValue>,
    signal?: AbortSignal,
  ): Promise<void> {
    const order = ["mode", "model", "permission", "thought_level", "expert"] as const;
    for (const key of order) {
      const raw = values[key];
      if (typeof raw !== "string" || !raw) continue;
      if (key === "model" && raw !== asStr(state.config.model)) {
        await this.transport.invoke("wb:conversations:configSetModel", [state.meta.id, raw], { signal });
        state.config.model = raw;
      } else if (key === "permission" && raw !== asStr(state.config.permissionMode)) {
        if (!["bypassPermissions", "fullAccess"].includes(raw)) {
          throw new AapError("invalid_argument", `Invalid WorkBuddy permission mode: ${raw}`);
        }
        await this.transport.invoke("wb:conversations:configSetPermissionMode", [state.meta.id, raw], { signal });
        state.config.permissionMode = raw;
      } else if (key === "mode" && raw !== asStr(state.config.mode)) {
        if (!["craft", "plan", "ask"].includes(raw)) {
          throw new AapError("invalid_argument", `Invalid WorkBuddy mode: ${raw}`);
        }
        await this.transport.invoke("wb:conversations:configSetMode", [state.meta.id, raw], { signal });
        state.config.mode = raw;
      } else if (key === "thought_level" && raw !== asStr(state.config.thoughtLevel)) {
        if (!(THOUGHT_LEVEL_VALUES as readonly string[]).includes(raw)) {
          throw new AapError("invalid_argument", `Invalid WorkBuddy thought level: ${raw}`);
        }
        await this.transport.invoke("wb:conversations:configSetThoughtLevel", [state.meta.id, raw], { signal });
        state.config.thoughtLevel = raw;
      } else if (key === "expert") {
        const nextExpert = raw === NO_EXPERT_VALUE ? "" : raw;
        if (nextExpert !== asStr(state.config.expertId)) {
          await this.transport.invoke("wb:conversations:configSetExpert", [state.meta.id, nextExpert ? { id: nextExpert } : null], {
            signal,
          });
          state.config.expertId = nextExpert;
        }
      }
    }
  }

  // ── Document Slots ─────────────────────────────────────────────────────────────────────────────────────────────

  private async ensureDocumentSlots(state: SessionState, kinds?: readonly SlotKind[], signal?: AbortSignal): Promise<void> {
    if (kinds && !kinds.includes("document")) return;
    if (
      state.docsLoadedAt > 0 &&
      state.docsGeneration === this.transport.generation &&
      Date.now() - state.docsLoadedAt < 30_000
    ) {
      return;
    }

    const [files, changes, skills, connectors, automations] = await Promise.all([
      this.availableCatalog("files", state.meta.id, signal),
      this.availableCatalog("changes", state.meta.id, signal),
      this.availableCatalog("skills", undefined, signal),
      this.availableCatalog("connectors", undefined, signal),
      this.availableCatalog("automations", undefined, signal),
    ]);

    const next = new Map<string, DocumentEntry>();
    for (const f of files) {
      next.set(`file_${sha256Hex(state.meta.id, f.id).slice(0, 24)}`, { title: f.label, artifactId: f.id });
    }
    for (const c of changes) {
      next.set(`change_${sha256Hex(state.meta.id, c.id).slice(0, 24)}`, { title: `变更 · ${c.label}`, changeKey: c.id });
    }
    if (skills.length > 0) {
      next.set("directory_skills", {
        title: `已安装技能 · ${skills.length}`,
        body: skills.map((s) => [s.label, s.description].filter(Boolean).join(" · ")).join("\n"),
      });
    }
    if (connectors.length > 0) {
      next.set("directory_connectors", {
        title: `连接器 · ${connectors.length}`,
        body: connectors.map((c) => [c.label, c.description].filter(Boolean).join(" · ")).join("\n"),
      });
    }
    for (const a of automations) {
      next.set(`auto_${sha256Hex(state.meta.id, a.id).slice(0, 24)}`, { title: `定时任务 · ${a.label}`, automationId: a.id });
    }

    for (const oldKey of state.docs.keys()) {
      if (!next.has(oldKey)) {
        try {
          this.engine.deleteSlot(state.meta.id, oldKey);
        } catch {
          // ignore
        }
      }
    }
    state.docs = next;
    state.docsLoadedAt = Date.now();
    state.docsGeneration = this.transport.generation;

    for (const [slotId, doc] of next) {
      this.publishDocSlot(state.meta.id, slotId, doc);
    }
  }

  private async ensureDocumentSlotLoaded(state: SessionState, slotId: string, signal?: AbortSignal): Promise<void> {
    if (slotId === "plan") return;
    await this.ensureDocumentSlots(state, ["document"], signal);
    const doc = state.docs.get(slotId);
    if (!doc) throw new AapError("not_found", `Slot not found: ${slotId}`);
    if (doc.body !== undefined) return;

    if (doc.artifactId) {
      try {
        const raw = await this.transport.invoke<Record<string, unknown>>(
          "wb:artifacts:get",
          [{ artifactId: doc.artifactId }],
          { readonly: true, signal },
        );
        const content = asStr(asObj(raw).content);
        doc.body =
          content && Buffer.byteLength(content, "utf8") <= MAX_DOCUMENT_BYTES
            ? content
            : "此产物不支持纯文本预览，请在 WorkBuddy 桌面端打开原文件。";
      } catch {
        doc.body = "暂时无法读取此产物内容，请在 WorkBuddy 桌面端查看。";
      }
      this.publishDocSlot(state.meta.id, slotId, doc);
      return;
    }

    if (doc.changeKey) {
      try {
        const raw = await this.transport.invoke<Record<string, unknown>>(
          "wb:changes:detail",
          [{ conversationId: state.meta.id, path: doc.changeKey }],
          { readonly: true, signal },
        );
        const obj = asObj(raw);
        const diffText = asStr(obj.diff) || asStr(obj.patch) || asStr(obj.content) || JSON.stringify(obj, null, 2);
        doc.body = diffText.slice(0, MAX_DOCUMENT_BYTES);
      } catch {
        doc.body = "暂时无法读取该文件变更详情。";
      }
      this.publishDocSlot(state.meta.id, slotId, doc);
      return;
    }

    if (doc.automationId) {
      const runs = await this.availableCatalog("runs", doc.automationId, signal);
      doc.body =
        runs
          .map((r) => [r.time ? toIsoTimestamp(r.time) : "", r.status, r.label].filter(Boolean).join(" · "))
          .join("\n") || "暂无执行记录";
      this.publishDocSlot(state.meta.id, slotId, doc);
    }
  }

  private publishDocSlot(sessionId: string, slotId: string, doc: DocumentEntry): void {
    if (!this.engine.hasSession(sessionId)) return;
    this.engine.upsertDocumentSlot(
      sessionId,
      {
        id: slotId,
        kind: "document",
        role: "document",
        title: doc.title,
        status: "ready",
        updated_at: new Date().toISOString(),
      },
      "text/plain",
      doc.body ?? "打开以读取远端内容",
    );
  }

  // ── Poller Management ──────────────────────────────────────────────────────────────────────────────────────────

  private acquirePoller(key: string, delayMs: () => number, fn: () => Promise<void>): () => void {
    let poller = this.pollers.get(key);
    if (!poller) {
      let running = false;
      const schedule = () => {
        if (this.stopped || this.pollers.get(key) !== poller) return;
        const target = Date.now() + delayMs();
        const arm = () => {
          const rem = target - Date.now();
          if (rem <= 0) {
            void tick();
            return;
          }
          poller!.timer = setTimeout(() => {
            if (this.stopped || this.pollers.get(key) !== poller) return;
            if (Date.now() < target) {
              arm();
              return;
            }
            void tick();
          }, rem);
          poller!.timer.unref?.();
        };
        arm();
      };
      const tick = async () => {
        if (this.stopped || this.pollers.get(key) !== poller || running) return;
        running = true;
        try {
          await fn();
        } catch (err) {
          this.onStderr?.(`[workbuddy] poll ${key} failed: ${String(err)}`);
        } finally {
          running = false;
          schedule();
        }
      };
      poller = {
        refs: 0,
        timer: undefined,
        wake: () => {
          if (running || this.stopped) return;
          if (poller?.timer) clearTimeout(poller.timer);
          poller!.timer = setTimeout(() => void tick(), 250);
          poller!.timer.unref?.();
        },
      };
      this.pollers.set(key, poller);
      schedule();
    }
    poller.refs += 1;
    return () => {
      const current = this.pollers.get(key);
      if (!current) return;
      current.refs -= 1;
      if (current.refs <= 0) {
        if (current.timer) clearTimeout(current.timer);
        this.pollers.delete(key);
      }
    };
  }

  private wakePoller(key: string): void {
    this.pollers.get(key)?.wake();
  }
}
