/**
 * Native AAP v0.1 adapter for OpenCode V2 (HTTP + SSE).
 *
 * `OpenCodeAgentAdapter.connect()` attaches to a live service discovered via service.json,
 * or spawns an isolated `opencode serve` process. REST is authoritative; SSE only invalidates
 * and schedules debounced resyncs. Attached services are never stopped or modified.
 */

import {
  AapError,
  AapSessionEngine,
  cap,
  type AapHandler,
  type AgentDescriptor,
  type SendResult,
  type Session,
} from "@anywhere-labs/aap";

import { OpenCodeEventStream, type OpenCodeEventStreamOptions } from "./events.js";
import {
  OpenCodeCatalogCache,
  OpenCodeClient,
  OpenCodeHttpError,
  redactSecrets,
  toAapError,
  type OcCatalog,
} from "./http-client.js";
import {
  NO_VARIANT,
  buildCapabilities,
  buildSelections,
  mapSession,
  mintOpencodeId,
  modelKey,
  normalizeDirectoryPath,
  toFileUri,
  turnIdForMessage,
} from "./mappers.js";
import {
  OpenCodeEventRouter,
  OpenCodeSessionProjection,
  OpenCodeSessionSync,
  applyOpenCodeSelections,
  handleOpenCodeInteraction,
  type OcEventHost,
  type OcOperationsHost,
  type OcSyncHost,
} from "./projection.js";
import { resolveAttachConnection, type AttachConnection } from "./service-discovery.js";
import { spawnOpenCodeServe, type SpawnOpenCodeServeOptions, type SpawnedServe } from "./launcher.js";
import {
  asArr,
  asStr,
  isOcSessionInfo,
  isRecord,
  type OcDataResponse,
  type OcListResponse,
  type OcMessage,
  type OcModelRef,
  type OcSessionInfo,
  type OpenCodeAdapterSseOptions,
  type OpenCodeAgentAdapterOptions,
} from "./types.js";

export type { OpenCodeAdapterSseOptions, OpenCodeAgentAdapterOptions };

const DEFAULT_LIST_POLL_MS = 30_000;
const DEFAULT_CATALOG_TTL_MS = 60_000;
const DEFAULT_CATALOG_MAX_ENTRIES = 8;
const ACTIVE_TTL_MS = 1_500;
const MAX_CLIENT_MSG_IDS = 1_000;
const MAX_RAW_SESSIONS = 200;

interface ListPoller {
  refs: number;
  timer: NodeJS.Timeout | undefined;
  running: boolean;
  cancelled: boolean;
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

function originOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return "http://127.0.0.1";
  }
}

function createExitChannel(): { fire: (reason: string) => void; onExit: (cb: (reason: string) => void) => () => void } {
  const callbacks = new Set<(reason: string) => void>();
  let reason: string | null = null;
  return {
    fire: (next: string) => {
      if (reason !== null) return;
      reason = next;
      for (const cb of [...callbacks]) cb(next);
    },
    onExit: (cb: (next: string) => void) => {
      if (reason !== null) {
        const fixed = reason;
        queueMicrotask(() => cb(fixed));
        return () => undefined;
      }
      callbacks.add(cb);
      return () => callbacks.delete(cb);
    },
  };
}

export class OpenCodeAgentAdapter implements AapHandler {
  private readonly opts: OpenCodeAgentAdapterOptions;
  private readonly agentId: string;
  private readonly agentTitle: string;
  private readonly defaultCwd: string;
  private readonly engine = new AapSessionEngine();
  private readonly exit = createExitChannel();
  private readonly client: OpenCodeClient;
  private readonly mode: "attached" | "spawned";
  private readonly version: string;
  private readonly pid: number;
  private readonly spawned: SpawnedServe | null;
  private readonly now: () => number;
  private readonly onStderr: (line: string) => void;
  private readonly listPollMs: number;
  private readonly projections = new Map<string, OpenCodeSessionProjection>();
  private readonly rawSessions = new Map<string, OcSessionInfo>();
  /** active watchSession consumers per session id (ref-counted; resync must survive one ending) */
  private readonly observed = new Map<string, number>();
  private readonly msgIdByClientKey = new Map<string, string>();
  private readonly pollers = new Map<string, ListPoller>();
  private readonly catalog: OpenCodeCatalogCache;
  private readonly sync: OpenCodeSessionSync;
  private readonly events: OpenCodeEventRouter;
  private readonly ops: OcOperationsHost;
  private activeCache: { at: number; promise: Promise<Set<string>> } | undefined;
  private stream: OpenCodeEventStream | undefined;
  private listWatchers = 0;
  private stopped = false;

  private constructor(
    options: OpenCodeAgentAdapterOptions,
    resolved: { mode: "attached" | "spawned"; client: OpenCodeClient; version: string; pid: number; spawned: SpawnedServe | null },
  ) {
    this.opts = options;
    this.agentId = options.agentId ?? "opencode";
    this.agentTitle = options.agentTitle ?? "OpenCode";
    this.defaultCwd = options.defaultCwd ?? process.cwd();
    this.client = resolved.client;
    this.mode = resolved.mode;
    this.version = resolved.version;
    this.pid = resolved.pid;
    this.spawned = resolved.spawned;
    this.now = options.now ?? Date.now;
    this.onStderr = options.onStderr ?? (() => undefined);
    this.listPollMs = options.listPollMs ?? DEFAULT_LIST_POLL_MS;
    this.catalog = new OpenCodeCatalogCache({
      client: this.client,
      now: () => this.now(),
      ttlMs: options.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS,
      maxEntries: options.catalogMaxEntries ?? DEFAULT_CATALOG_MAX_ENTRIES,
    });
    this.ops = {
      engine: this.engine,
      client: this.client,
      defaultCwd: this.defaultCwd,
      projectionFor: (id) => this.projectionFor(id),
      fetchSessionDetail: (id, signal) => this.fetchSessionDetail(id, signal),
      loadCatalog: (dir, signal) => this.loadCatalog(dir, signal),
      upsertSessionFromRaw: (raw, opts) => this.upsertSessionFromRaw(raw, opts),
      refreshSessionStatus: (id) => this.refreshSessionStatus(id),
    };
    const syncHost: OcSyncHost = {
      engine: this.engine,
      client: this.client,
      now: () => this.now(),
      onStderr: (line) => this.onStderr(line),
      projectionFor: (id) => this.projectionFor(id),
      withChain: (id, fn) => this.withChain(id, fn),
      fetchSessionDetail: (id, signal) => this.fetchSessionDetail(id, signal),
      getActiveSessions: (signal) => this.getActiveSessions(signal),
      upsertSessionFromRaw: (raw, opts) => this.upsertSessionFromRaw(raw, opts),
      refreshSessionStatus: (id) => this.refreshSessionStatus(id),
      loadCatalog: (dir, signal) => this.loadCatalog(dir, signal),
      refreshSessionsList: (cwd, signal) => this.refreshSessionsList(cwd, signal),
    };
    this.sync = new OpenCodeSessionSync(syncHost);
    const eventHost: OcEventHost = {
      engine: this.engine,
      now: () => this.now(),
      isActive: () => !this.stopped,
      hasSession: (id) => this.engine.hasSession(id),
      projectionFor: (id) => this.projectionFor(id),
      refreshSessionStatus: (id) => this.refreshSessionStatus(id),
      removeSessionLocal: (id) => this.removeSessionLocal(id),
      scheduleHeaderRefresh: (id) => this.sync.scheduleHeaderRefresh(id),
      scheduleLatestRefresh: (id) => this.sync.scheduleLatestRefresh(id),
      scheduleInboxRefresh: (id) => this.sync.scheduleInboxRefresh(id),
      scheduleMessageRefresh: (id, amid) => this.sync.scheduleMessageRefresh(id, amid),
      scheduleStreamFlush: (id) => this.sync.scheduleStreamFlush(id),
      scheduleListRefresh: (cwd) => this.sync.scheduleListRefresh(cwd),
      clearCatalog: () => this.catalog.clear(),
      deleteCatalog: (dir) => this.catalog.delete(dir),
      onResync: () => this.resyncObserved(),
      onStderr: (line) => this.onStderr(line),
    };
    this.events = new OpenCodeEventRouter(eventHost);
    this.publishAgentDescriptor("ready");
    this.exit.onExit((reason) => options.onExit?.(reason));
  }

  static async connect(options: OpenCodeAgentAdapterOptions = {}): Promise<OpenCodeAgentAdapter> {
    if (options.signal?.aborted) {
      throw new AapError("cancelled", `agent ${options.agentId ?? "opencode"} startup was cancelled`);
    }
    const env = options.env ?? process.env;
    const onStderr = options.onStderr ?? (() => undefined);

    let attached: AttachConnection | null = null;
    if (options.attach !== "never") {
      attached = await resolveAttachConnection({
        env,
        ...(options.readFile ? { readFile: options.readFile } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.homedir ? { homedir: options.homedir } : {}),
        ...(options.attachTimeoutMs !== undefined ? { timeoutMs: options.attachTimeoutMs } : {}),
        ...(options.serviceJsonPath ? { serviceJsonPath: options.serviceJsonPath } : {}),
      });
    }
    if (attached) {
      onStderr(`[opencode] attached to service ${originOf(attached.baseUrl)} v${attached.version} pid=${attached.pid}`);
      return new OpenCodeAgentAdapter(options, {
        mode: "attached",
        client: attached.client,
        version: attached.version,
        pid: attached.pid,
        spawned: null,
      });
    }

    if (options.spawn !== "never" && options.command?.trim()) {
      let spawned: SpawnedServe;
      try {
        spawned = await spawnOpenCodeServe({
          command: options.command.trim(),
          cwd: options.defaultCwd ?? process.cwd(),
          env,
          onStderr,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
          ...(options.tempRoot ? { tempRoot: options.tempRoot } : {}),
          ...(options.startupTimeoutMs !== undefined ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
          ...(options.randomBytes ? { randomBytes: options.randomBytes } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.killImpl ? { killImpl: options.killImpl } : {}),
        });
      } catch (err) {
        if (options.signal?.aborted || (err instanceof AapError && err.code === "cancelled")) throw err;
        throw new AapError("internal", `OpenCode native transport is unavailable: ${toAapError(err).message}`, { cause: err });
      }
      const adapter = new OpenCodeAgentAdapter(options, {
        mode: "spawned",
        client: spawned.client,
        version: spawned.version,
        pid: spawned.pid,
        spawned,
      });
      spawned.onExit((reason) => adapter.exit.fire(reason));
      onStderr(`[opencode] spawned isolated server on ${originOf(spawned.baseUrl)} v${spawned.version}`);
      return adapter;
    }

    throw new AapError(
      "internal",
      "OpenCode native transport is unavailable: no attachable service and no command to spawn",
    );
  }

  onExit(cb: (reason: string) => void): () => void {
    return this.exit.onExit(cb);
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.sync.dispose();
    for (const poller of this.pollers.values()) {
      if (poller.timer) clearTimeout(poller.timer);
    }
    this.pollers.clear();
    await this.stream?.stop().catch(() => undefined);
    if (this.mode === "spawned" && this.spawned) await this.spawned.kill().catch(() => undefined);
    this.events.clear();
  }

  // ── Agent descriptor ──────────────────────────────────────────────────────────────────────────────────────────

  getAgents: AapHandler["getAgents"] = async () => ({ agents: this.engine.getAgents() });

  watchAgents: AapHandler["watchAgents"] = (_p, ctx) => this.engine.watchAgents(ctx.signal);

  authenticate: AapHandler["authenticate"] = async () => ({ status: "authenticated" });

  inspectContext: AapHandler["inspectContext"] = (p, ctx) =>
    this.call(async () => {
      const dir = normalizeDirectoryPath(p.cwd?.trim() || this.defaultCwd);
      const catalog = await this.loadCatalog(dir, ctx.signal);
      return {
        agent: { id: this.agentId, title: this.agentTitle, ...(this.version ? { version: this.version } : {}) },
        ...(p.cwd ? { cwd: p.cwd } : {}),
        capabilities: buildCapabilities(),
        selections: buildSelections({
          agents: catalog.agents,
          models: catalog.models,
          ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
          draft: p.draft_selections ?? {},
        }),
        commands: catalog.commands,
      };
    });

  // ── Sessions ──────────────────────────────────────────────────────────────────────────────────────────────────

  getSessions: AapHandler["getSessions"] = (p, ctx) =>
    this.call(async () => {
      const query: Record<string, string | number | boolean | undefined> = {};
      if (p.cursor) {
        query.cursor = p.cursor;
      } else {
        query.order = "desc";
        query.limit = p.limit ?? 50;
      }
      if (p.cwd) query.directory = normalizeDirectoryPath(p.cwd);
      const res = await this.client.get<OcListResponse<unknown>>("/api/session", {
        query,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const active = await this.getActiveSessions().catch(() => undefined);
      const sessions: Session[] = [];
      for (const raw of asArr<unknown>(res?.data)) {
        if (!isOcSessionInfo(raw)) continue;
        sessions.push(this.upsertSessionFromRaw(raw, { active: active?.has(raw.id) }));
      }
      const next = asStr(res?.cursor?.next);
      return { sessions, ...(next ? { next_cursor: next } : {}) };
    });

  watchSessions: AapHandler["watchSessions"] = async function* (this: OpenCodeAgentAdapter, p, ctx) {
    try {
      await this.refreshSessionsList(p.cwd, ctx.signal).catch(() => undefined);
      this.streamStart();
      this.listWatchers += 1;
      const release = this.acquireListPoller(p.cwd);
      try {
        for await (const ev of this.engine.watchSessions(
          {
            ...(p.agent ? { agent: p.agent } : {}),
            ...(p.cwd ? { cwd: normalizeDirectoryPath(p.cwd) } : {}),
            ...(p.summary_only ? { summaryOnly: p.summary_only } : {}),
          },
          ctx.signal,
        )) {
          yield ev;
        }
      } finally {
        release();
        this.listWatchers = Math.max(0, this.listWatchers - 1);
      }
    } catch (err) {
      throw toAapError(err);
    }
  };

  getSession: AapHandler["getSession"] = (p, ctx) =>
    this.call(async () => {
      const raw = await this.fetchSessionDetail(p.session_id, ctx.signal);
      const active = await this.getActiveSessions().catch(() => undefined);
      this.upsertSessionFromRaw(raw, { active: active ? active.has(raw.id) : undefined });
      this.refreshSessionStatus(p.session_id);
      return { session: this.engine.getSession(p.session_id) };
    });

  createSession: AapHandler["createSession"] = (p, ctx) =>
    this.call(async () => {
      const dir = normalizeDirectoryPath(p.cwd?.trim() || this.defaultCwd);
      const catalog = await this.loadCatalog(dir, ctx.signal);
      const selections = p.selections ?? {};
      const agent = typeof selections.agent === "string" ? selections.agent : undefined;
      if (
        agent !== undefined &&
        !catalog.agents.some((a) => isRecord(a) && a.id === agent && a.hidden !== true && a.mode !== "subagent")
      ) {
        throw new AapError("invalid_argument", `未知 Agent: ${agent}`);
      }
      let model: OcModelRef | undefined;
      if (typeof selections.model === "string" && selections.model !== "") {
        const picked = catalog.models.find((m) => isRecord(m) && modelKey(m) === selections.model);
        if (!picked) throw new AapError("invalid_argument", `未知模型: ${selections.model}`);
        const variant =
          typeof selections.variant === "string" && selections.variant !== NO_VARIANT ? selections.variant : undefined;
        model = { id: asStr(picked.id), providerID: asStr(picked.providerID), ...(variant ? { variant } : {}) };
      }
      const serverId = p.client_request_id ? mintOpencodeId("ses", p.client_request_id, this.now()) : undefined;
      const body: Record<string, unknown> = {
        ...(serverId ? { id: serverId } : {}),
        ...(p.title ? { title: p.title } : {}),
        location: { directory: dir },
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
      };
      const res = await this.client.post<OcDataResponse<unknown>>("/api/session", body, {
        timeoutMs: 15_000,
        retry: Boolean(serverId),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const raw = res?.data;
      if (!isOcSessionInfo(raw)) throw new AapError("internal", "OpenCode createSession returned an invalid payload");
      this.upsertSessionFromRaw(raw, { catalog });
      let sendResult: SendResult | undefined;
      if (p.initial_send) {
        sendResult = await this.send(
          {
            session_id: raw.id,
            client_msg_id: p.initial_send.client_msg_id,
            parts: p.initial_send.parts,
            ...(p.initial_send.command ? { command: p.initial_send.command } : {}),
            ...(p.initial_send.delivery ? { delivery: p.initial_send.delivery } : {}),
          },
          ctx,
        );
      }
      return { session: this.engine.getSession(raw.id), ...(sendResult ? { send_result: sendResult } : {}) };
    });

  renameSession: AapHandler["renameSession"] = (p, ctx) =>
    this.call(async () => {
      await this.client.patch<unknown>(`/api/session/${seg(p.session_id)}`, { title: p.title }, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const raw = await this.fetchSessionDetail(p.session_id, ctx.signal);
      this.upsertSessionFromRaw(raw);
      this.refreshSessionStatus(p.session_id);
      return { session: this.engine.getSession(p.session_id) };
    });

  deleteSession: AapHandler["deleteSession"] = (p, ctx) =>
    this.call(async () => {
      await this.client.delete<unknown>(`/api/session/${seg(p.session_id)}`, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      this.removeSessionLocal(p.session_id);
      return { ok: true as const };
    });

  forkSession: AapHandler["forkSession"] = (p, ctx) =>
    this.call(async () => {
      await this.ensureRegistered(p.session_id, ctx.signal);
      let body: Record<string, unknown> = {};
      if (p.upto_turn_id !== undefined) {
        const proj = this.projectionFor(p.session_id);
        if (!proj.state.loaded) {
          await this.sync.syncFull(p.session_id, { allowCatalog: false }).catch(() => undefined);
        }
        const msgId = proj.firstMessageIdForTurn(p.upto_turn_id);
        if (!msgId) throw new AapError("unsupported_capability", `无法映射 turn ${p.upto_turn_id} 到 OpenCode 消息`);
        body = { before: msgId };
      }
      const res = await this.client.post<OcDataResponse<unknown>>(
        `/api/session/${seg(p.session_id)}/fork`,
        body,
        { timeoutMs: 25_000, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      );
      const raw = res?.data;
      if (!isOcSessionInfo(raw)) throw new AapError("internal", "OpenCode forkSession returned an invalid payload");
      if (p.title) {
        await this.client
          .patch<unknown>(`/api/session/${seg(raw.id)}`, { title: p.title }, {
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          })
          .catch((err) => this.onStderr(`[opencode] fork title update failed: ${toAapError(err).message}`));
        const fresh = await this.client
          .get<OcDataResponse<unknown>>(`/api/session/${seg(raw.id)}`, {
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          })
          .catch(() => undefined);
        if (fresh && isOcSessionInfo(fresh.data)) {
          this.upsertSessionFromRaw(fresh.data);
          return { session: this.engine.getSession(fresh.data.id) };
        }
      }
      this.upsertSessionFromRaw(raw);
      return { session: this.engine.getSession(raw.id) };
    });

  rewindSession: AapHandler["rewindSession"] = async () => {
    throw new AapError("unsupported_capability", "OpenCode 不支持回退对话（rewind）");
  };

  runSessionAction: AapHandler["runSessionAction"] = (p, ctx) =>
    this.call(async () => {
      if (p.action_id === "archive" || p.action_id === "unarchive") {
        await this.client.patch<unknown>(
          `/api/session/${seg(p.session_id)}`,
          { archived: p.action_id === "archive" },
          { ...(ctx.signal ? { signal: ctx.signal } : {}) },
        );
        const raw = await this.fetchSessionDetail(p.session_id, ctx.signal);
        this.upsertSessionFromRaw(raw);
        return { session: this.engine.getSession(p.session_id) };
      }
      if (p.action_id === "reload") {
        this.catalog.clear();
        await this.ensureRegistered(p.session_id, ctx.signal);
        await this.sync.syncFull(p.session_id, { allowCatalog: true, ...(ctx.signal ? { signal: ctx.signal } : {}) });
        return { session: this.engine.getSession(p.session_id) };
      }
      throw new AapError("unsupported_capability", `Unsupported OpenCode session action: ${p.action_id}`);
    });

  // ── Timeline & live watch ─────────────────────────────────────────────────────────────────────────────────────

  getSnapshot: AapHandler["getSnapshot"] = (p, ctx) =>
    this.call(async () => {
      await this.ensureRegistered(p.session_id, ctx.signal);
      await this.sync.syncFull(p.session_id, { allowCatalog: true, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      return this.engine.getSnapshot(p.session_id, p.max_turns, {
        ...(p.include_commands !== undefined ? { includeCommands: p.include_commands } : {}),
        ...(p.slot_kinds ? { slotKinds: p.slot_kinds } : {}),
      });
    });

  getTimeline: AapHandler["getTimeline"] = (p, ctx) =>
    this.call(async () => {
      await this.ensureRegistered(p.session_id, ctx.signal);
      const proj = this.projectionFor(p.session_id);
      if (!proj.state.loaded) {
        await this.sync.syncFull(p.session_id, { allowCatalog: false, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      }
      if (p.slot_id === undefined && p.before_turn_seq !== undefined) {
        for (let page = 0; page < 3; page += 1) {
          if (!proj.state.hasOlder || !proj.state.olderCursor) break;
          const earliest = this.engine.getTurns(p.session_id)[0]?.seq;
          if (earliest === undefined || p.before_turn_seq > earliest) break;
          const res = await this.client.get<OcListResponse<unknown>>(
            `/api/session/${seg(p.session_id)}/message`,
            { query: { cursor: proj.state.olderCursor }, ...(ctx.signal ? { signal: ctx.signal } : {}) },
          );
          const pageMessages = asArr<OcMessage>(res?.data).slice().reverse();
          const nextCursor = asStr(res?.cursor?.next) || undefined;
          proj.mergeOlderPage(pageMessages);
          proj.setOlderCursor(nextCursor, Boolean(nextCursor));
        }
      }
      const slice = this.engine.getTimeline(p);
      return p.slot_id === undefined && proj.state.hasOlder && !slice.has_more
        ? { ...slice, has_more: true }
        : slice;
    });

  watchSession: AapHandler["watchSession"] = async function* (this: OpenCodeAgentAdapter, p, ctx) {
    try {
      await this.ensureRegistered(p.session_id, ctx.signal);
    } catch (err) {
      throw toAapError(err);
    }
    this.streamStart();
    await this.sync.syncFull(p.session_id, { allowCatalog: true, ...(ctx.signal ? { signal: ctx.signal } : {}) }).catch(
      (err) => {
        this.engine.setLoadState(p.session_id, {
          state: "failed",
          error: { code: "internal", message: toAapError(err).message, retryable: true },
        });
      },
    );
    this.observed.set(p.session_id, (this.observed.get(p.session_id) ?? 0) + 1);
    try {
      for await (const ev of this.engine.watchSession(p.session_id, p.max_turns, ctx.signal, {
        ...(p.include_commands !== undefined ? { includeCommands: p.include_commands } : {}),
        ...(p.slot_kinds ? { slotKinds: p.slot_kinds } : {}),
      })) {
        yield ev;
      }
    } finally {
      const refs = (this.observed.get(p.session_id) ?? 1) - 1;
      if (refs > 0) this.observed.set(p.session_id, refs);
      else this.observed.delete(p.session_id);
    }
  };

  // ── Send / queue / interrupt ──────────────────────────────────────────────────────────────────────────────────

  send: AapHandler["send"] = (p, ctx) =>
    this.call(async () => {
      if (p.slot_id) throw new AapError("unsupported_capability", "OpenCode 不支持直接向子槽发送消息");
      await this.ensureRegistered(p.session_id, ctx.signal);
      const proj = this.projectionFor(p.session_id);
      return this.engine.deduplicateSend(p.session_id, p.client_msg_id, async () => {
        if (p.command) {
          await this.runCommand(
            {
              session_id: p.session_id,
              command_id: p.command.id,
              ...(p.command.args !== undefined ? { args: p.command.args } : {}),
            },
            ctx,
          );
          const turnId = turnIdForMessage(this.msgIdForClientMsg(p.session_id, p.client_msg_id));
          return { outcome: "started" as const, turn_id: turnId, item_id: `${turnId}#u` };
        }
        const msgId = this.msgIdForClientMsg(p.session_id, p.client_msg_id);
        const textParts: string[] = [];
        const files: Array<Record<string, unknown>> = [];
        for (const part of p.parts) {
          if (part.type === "text" || part.type === "snippet") {
            if (part.text !== "") textParts.push(part.text);
          } else if (part.type === "file_ref") {
            files.push({ uri: toFileUri(part.path), ...(part.label ? { name: part.label } : {}) });
          } else if (part.type === "attachment") {
            files.push({ uri: toFileUri(part.path), ...(part.name ? { name: part.name } : {}) });
          }
        }
        const body: Record<string, unknown> = {
          id: msgId,
          text: textParts.join("\n"),
          ...(files.length > 0 ? { files } : {}),
          metadata: { "aa.client_msg_id": p.client_msg_id },
          ...(p.delivery === "steer" || p.delivery === "queue" ? { delivery: p.delivery } : {}),
        };
        let res: OcDataResponse<unknown>;
        try {
          res = await this.client.post<OcDataResponse<unknown>>(
            `/api/session/${seg(p.session_id)}/prompt`,
            body,
            { timeoutMs: 20_000, retry: true, ...(ctx.signal ? { signal: ctx.signal } : {}) },
          );
        } catch (err) {
          if (err instanceof OpenCodeHttpError && err.status === 400) {
            this.onStderr("[opencode] prompt rejected the client-minted message id, retrying without id");
            const fallback = { ...body };
            delete fallback.id;
            res = await this.client.post<OcDataResponse<unknown>>(
              `/api/session/${seg(p.session_id)}/prompt`,
              fallback,
              { timeoutMs: 20_000, retry: false, ...(ctx.signal ? { signal: ctx.signal } : {}) },
            );
          } else {
            throw err;
          }
        }
        const data = res?.data;
        if (!isRecord(data) || !asStr(data.id)) throw new AapError("internal", "OpenCode prompt returned an invalid payload");
        const inboxId = asStr(data.id);
        proj.noteClientMessageId(inboxId, p.client_msg_id);
        this.sync.scheduleInboxRefresh(p.session_id);
        this.sync.scheduleLatestRefresh(p.session_id);
        const delivery =
          asStr(data.delivery) || (p.delivery === "queue" ? "queue" : p.delivery === "steer" ? "steer" : "");
        if (delivery === "queue") return { outcome: "queued" as const, queue_id: inboxId };
        const turnId = turnIdForMessage(inboxId);
        return {
          outcome: p.delivery === "steer" ? ("steered" as const) : ("started" as const),
          turn_id: turnId,
          item_id: `${turnId}#u`,
        };
      });
    });

  cancelQueued: AapHandler["cancelQueued"] = (p, ctx) =>
    this.call(async () => {
      await this.client.delete<unknown>(`/api/session/${seg(p.session_id)}/inbox/${seg(p.queue_id)}`, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      this.sync.scheduleInboxRefresh(p.session_id);
      return { ok: true as const };
    });

  promoteQueued: AapHandler["promoteQueued"] = (p, ctx) =>
    this.call(async () => {
      if (p.mode === "interrupt_and_send") {
        await this.client
          .post<unknown>(`/api/session/${seg(p.session_id)}/interrupt`, undefined, {
            query: { resume: "false" },
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          })
          .catch(() => undefined);
      }
      try {
        await this.client.patch<unknown>(
          `/api/session/${seg(p.session_id)}/inbox/${seg(p.queue_id)}`,
          { delivery: "steer" },
          { ...(ctx.signal ? { signal: ctx.signal } : {}) },
        );
      } catch (err) {
        if (err instanceof OpenCodeHttpError && err.status === 409) {
          throw new AapError("busy", "OpenCode 队列项当前无法提升");
        }
        throw err;
      }
      this.sync.scheduleInboxRefresh(p.session_id);
      const turnId = turnIdForMessage(p.queue_id);
      return { outcome: "steered" as const, turn_id: turnId, item_id: `${turnId}#u` };
    });

  interrupt: AapHandler["interrupt"] = (p, ctx) =>
    this.call(async () => {
      await this.client.post<unknown>(`/api/session/${seg(p.session_id)}/interrupt`, undefined, {
        query: { resume: "false" },
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const proj = this.projectionFor(p.session_id);
      proj.state.running = false;
      this.refreshSessionStatus(p.session_id);
      return { ok: true as const };
    });

  // ── Selections / commands / interactions / slots ──────────────────────────────────────────────────────────────

  setSelections: AapHandler["setSelections"] = (p, ctx) =>
    this.call(async () => {
      await this.ensureRegistered(p.session_id, ctx.signal);
      return applyOpenCodeSelections(this.ops, p, ctx.signal);
    });

  runCommand: AapHandler["runCommand"] = (p, ctx) =>
    this.call(async () => {
      try {
        await this.client.post<unknown>(
          `/api/session/${seg(p.session_id)}/command`,
          { name: p.command_id, text: p.args ?? "" },
          { ...(ctx.signal ? { signal: ctx.signal } : {}) },
        );
      } catch (err) {
        if (err instanceof OpenCodeHttpError && err.tag === "CommandExecutionError") {
          throw new AapError("internal", toAapError(err).message, { retryable: false });
        }
        throw err;
      }
      return {};
    });

  interact: AapHandler["interact"] = (p, ctx) =>
    this.call(() => handleOpenCodeInteraction(this.ops, p, ctx.signal), "interact");

  getCommands: AapHandler["getCommands"] = (p, ctx) =>
    this.call(async () => {
      await this.ensureRegistered(p.session_id, ctx.signal);
      const raw = this.rawSessions.get(p.session_id) ?? (await this.fetchSessionDetail(p.session_id, ctx.signal));
      const dir = normalizeDirectoryPath(raw.location?.directory || this.defaultCwd);
      const catalog = await this.loadCatalog(dir, ctx.signal);
      return { commands: catalog.commands };
    });

  getSlots: AapHandler["getSlots"] = (p, ctx) =>
    this.call(async () => {
      await this.ensureRegistered(p.session_id, ctx.signal);
      return { slots: this.engine.getSlots(p.session_id, p.kinds) };
    });

  watchSlots: AapHandler["watchSlots"] = async function* (this: OpenCodeAgentAdapter, p, ctx) {
    try {
      await this.ensureRegistered(p.session_id, ctx.signal);
    } catch (err) {
      throw toAapError(err);
    }
    yield* this.engine.watchSlots(p.session_id, p.kinds, ctx.signal);
  };

  getSlot: AapHandler["getSlot"] = (p, ctx) =>
    this.call(async () => {
      await this.ensureRegistered(p.session_id, ctx.signal);
      return this.engine.getSlotSnapshot(p.session_id, p.slot_id, p.max_turns);
    });

  watchSlot: AapHandler["watchSlot"] = async function* (this: OpenCodeAgentAdapter, p, ctx) {
    try {
      await this.ensureRegistered(p.session_id, ctx.signal);
    } catch (err) {
      throw toAapError(err);
    }
    yield* this.engine.watchSlot(p.session_id, p.slot_id, p.max_turns, ctx.signal);
  };

  // ── Internal helpers ──────────────────────────────────────────────────────────────────────────────────────────

  private async call<T>(fn: () => Promise<T>, context?: "interact"): Promise<T> {
    if (this.stopped) throw new AapError("cancelled", "OpenCode adapter has stopped.");
    try {
      return await fn();
    } catch (err) {
      throw toAapError(err, context);
    }
  }

  private projectionFor(sessionId: string): OpenCodeSessionProjection {
    let proj = this.projections.get(sessionId);
    if (!proj) {
      proj = new OpenCodeSessionProjection(this.engine, sessionId);
      this.projections.set(sessionId, proj);
    }
    return proj;
  }

  private withChain<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const proj = this.projectionFor(sessionId);
    const next = proj.state.chain.then(fn, fn);
    proj.state.chain = next.catch(() => undefined);
    return next;
  }

  private async ensureRegistered(sessionId: string, signal?: AbortSignal): Promise<void> {
    this.projectionFor(sessionId);
    if (this.engine.hasSession(sessionId)) return;
    const raw = await this.fetchSessionDetail(sessionId, signal);
    this.upsertSessionFromRaw(raw);
  }

  private rememberRawSession(raw: OcSessionInfo): void {
    this.rawSessions.delete(raw.id);
    this.rawSessions.set(raw.id, raw);
    while (this.rawSessions.size > MAX_RAW_SESSIONS) {
      const oldest = this.rawSessions.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.rawSessions.delete(oldest);
    }
  }

  private async fetchSessionDetail(sessionId: string, signal?: AbortSignal): Promise<OcSessionInfo> {
    const res = await this.client.get<OcDataResponse<unknown>>(`/api/session/${seg(sessionId)}`, {
      ...(signal ? { signal } : {}),
    });
    const raw = res?.data;
    if (!isOcSessionInfo(raw)) throw new AapError("not_found", `OpenCode session not found: ${sessionId}`);
    this.rememberRawSession(raw);
    return raw;
  }

  private upsertSessionFromRaw(
    raw: OcSessionInfo,
    opts: { active?: boolean | undefined; catalog?: OcCatalog | null | undefined } = {},
  ): Session {
    this.rememberRawSession(raw);
    const proj = this.projectionFor(raw.id);
    const active = (opts.active ?? false) || proj.state.running;
    const dir = raw.location?.directory ? normalizeDirectoryPath(raw.location.directory) : undefined;
    const catalog = opts.catalog !== undefined ? opts.catalog : dir ? this.catalog.peek(dir) : undefined;
    const turns = this.engine.hasSession(raw.id) ? this.engine.getTurns(raw.id).length : undefined;
    const session = mapSession(raw, {
      agentId: this.agentId,
      agentTitle: this.agentTitle,
      version: this.version,
      active,
      pendingInteractions: proj.state.pending.size,
      ...(turns !== undefined ? { turnCount: turns } : {}),
      selections: catalog
        ? buildSelections({
            session: raw,
            agents: catalog.agents,
            models: catalog.models,
            ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
          })
        : [],
      commands: catalog ? catalog.commands : [],
    });
    if (this.engine.hasSession(raw.id)) this.engine.updateSession(raw.id, () => session);
    else this.engine.registerSession(session, { epoch: String(raw.time?.created ?? 0) });
    return session;
  }

  private refreshSessionStatus(sessionId: string): void {
    if (!this.engine.hasSession(sessionId)) return;
    const proj = this.projectionFor(sessionId);
    const raw = this.rawSessions.get(sessionId);
    let next: Session["status"];
    if (proj.state.running) next = "running";
    else if (proj.state.pending.size > 0) next = "waiting_interaction";
    else {
      const idleOutcome = proj.lastIdleOutcome();
      const failed = idleOutcome !== undefined ? idleOutcome === "failed" : raw?.outcome === "failed";
      next = failed ? "error" : "idle";
    }
    const current = this.engine.getSession(sessionId);
    if (current.status !== next) {
      const updatedAt = new Date(this.now()).toISOString();
      this.engine.updateSession(sessionId, (cur) => ({ ...cur, status: next, updated_at: updatedAt }));
    }
  }

  private removeSessionLocal(sessionId: string): void {
    this.projections.delete(sessionId);
    this.rawSessions.delete(sessionId);
    this.observed.delete(sessionId);
    if (this.engine.hasSession(sessionId)) this.engine.deleteSession(sessionId);
    this.sync.clearSessionTimers(sessionId);
  }

  private getActiveSessions(signal?: AbortSignal): Promise<Set<string>> {
    if (this.activeCache && this.now() - this.activeCache.at < ACTIVE_TTL_MS) return this.activeCache.promise;
    let promise!: Promise<Set<string>>;
    promise = this.client
      .get<OcDataResponse<Record<string, unknown>>>("/api/session/active", { ...(signal ? { signal } : {}) })
      .then((res) => new Set(Object.keys(isRecord(res?.data) ? res.data : {})))
      .catch((err) => {
        if (this.activeCache?.promise === promise) this.activeCache = undefined;
        throw err;
      });
    this.activeCache = { at: this.now(), promise };
    return promise;
  }

  private async refreshSessionsList(cwd?: string, signal?: AbortSignal): Promise<void> {
    const active = await this.getActiveSessions(signal).catch(() => undefined);
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const query: Record<string, string | number | boolean | undefined> = cursor
        ? { cursor }
        : { order: "desc", limit: 100 };
      if (cwd) query.directory = normalizeDirectoryPath(cwd);
      const res = await this.client.get<OcListResponse<unknown>>("/api/session", {
        query,
        ...(signal ? { signal } : {}),
      });
      for (const raw of asArr<unknown>(res?.data)) {
        if (!isOcSessionInfo(raw)) continue;
        this.upsertSessionFromRaw(raw, { active: active?.has(raw.id) });
      }
      cursor = asStr(res?.cursor?.next) || undefined;
      if (!cursor) break;
    }
  }

  private loadCatalog(dir: string, signal?: AbortSignal): Promise<OcCatalog> {
    return this.catalog.load(dir, signal);
  }

  private msgIdForClientMsg(sessionId: string, clientMsgId: string): string {
    const key = `${sessionId}:${clientMsgId}`;
    let id = this.msgIdByClientKey.get(key);
    if (!id) {
      id = mintOpencodeId("msg", key, this.now());
      this.msgIdByClientKey.set(key, id);
      while (this.msgIdByClientKey.size > MAX_CLIENT_MSG_IDS) {
        const oldest = this.msgIdByClientKey.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.msgIdByClientKey.delete(oldest);
      }
    } else {
      // touch for LRU-ish eviction order
      this.msgIdByClientKey.delete(key);
      this.msgIdByClientKey.set(key, id);
    }
    return id;
  }

  // ── SSE lifecycle & resync ────────────────────────────────────────────────────────────────────────────────────

  private streamStart(): void {
    if (this.stopped) return;
    if (!this.stream) {
      const sse = this.opts.sse ?? {};
      const streamOpts: OpenCodeEventStreamOptions = {
        client: this.client,
        onEvent: (ev) => this.events.enqueueEvent(ev),
        onConnected: () => this.events.enqueueResync(),
        probe: () => this.probeStream(),
        reauth: () => this.reauthAttached(),
        onFatal: (reason) => this.handleFatal(reason),
        onLog: (line) => this.onStderr(`[opencode] ${redactSecrets(line, [this.client.password])}`),
        ...(sse.backoffBaseMs !== undefined ? { backoffBaseMs: sse.backoffBaseMs } : {}),
        ...(sse.backoffMaxMs !== undefined ? { backoffMaxMs: sse.backoffMaxMs } : {}),
        ...(sse.idleTimeoutMs !== undefined ? { idleTimeoutMs: sse.idleTimeoutMs } : {}),
        ...(sse.maxConsecutiveFailures !== undefined ? { maxConsecutiveFailures: sse.maxConsecutiveFailures } : {}),
      };
      this.stream = new OpenCodeEventStream(streamOpts);
    }
    this.stream.start();
  }

  private async probeStream(): Promise<"ok" | "reauth" | "down"> {
    try {
      await this.client.info();
      return "ok";
    } catch (err) {
      if (err instanceof OpenCodeHttpError && (err.status === 401 || err.status === 403)) return "reauth";
      return "down";
    }
  }

  private async reauthAttached(): Promise<boolean> {
    if (this.mode !== "attached") return false;
    const conn = await resolveAttachConnection({
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...(this.opts.readFile ? { readFile: this.opts.readFile } : {}),
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      ...(this.opts.homedir ? { homedir: this.opts.homedir } : {}),
      ...(this.opts.attachTimeoutMs !== undefined ? { timeoutMs: this.opts.attachTimeoutMs } : {}),
      ...(this.opts.serviceJsonPath ? { serviceJsonPath: this.opts.serviceJsonPath } : {}),
    });
    if (!conn) return false;
    this.client.rebind({ baseUrl: conn.baseUrl, password: conn.password });
    this.stream?.rebind(this.client);
    return true;
  }

  private handleFatal(reason: string): void {
    if (this.stopped) return;
    this.onStderr(`[opencode] ${reason}`);
    this.exit.fire(reason);
  }

  private async resyncObserved(): Promise<void> {
    if (this.stopped) return;
    if (this.listWatchers > 0) {
      await this.sync.runList(() => this.refreshSessionsList(undefined)).catch((err) =>
        this.onStderr(`[opencode] resync sessions failed: ${toAapError(err).message}`),
      );
    }
    for (const sessionId of [...this.observed.keys()]) {
      if (!this.engine.hasSession(sessionId)) continue;
      await this.sync
        .syncFull(sessionId, { allowCatalog: false })
        .catch((err) => this.onStderr(`[opencode] resync session failed: ${toAapError(err).message}`));
    }
  }

  private acquireListPoller(cwd: string | undefined): () => void {
    const key = cwd ? normalizeDirectoryPath(cwd) : "*";
    let existing = this.pollers.get(key);
    if (!existing) {
      existing = { refs: 0, timer: undefined, running: false, cancelled: false };
      this.pollers.set(key, existing);
    }
    const poller = existing;
    poller.refs += 1;
    const scheduleNext = (owner: ListPoller): void => {
      if (this.stopped || owner.cancelled || owner.refs <= 0) return;
      if (this.pollers.get(key) !== owner) return;
      if (owner.timer) clearTimeout(owner.timer);
      owner.timer = setTimeout(() => {
        owner.timer = undefined;
        void tick(owner);
      }, this.listPollMs);
      owner.timer.unref?.();
    };
    const tick = async (owner: ListPoller): Promise<void> => {
      if (this.stopped || owner.cancelled || this.pollers.get(key) !== owner || owner.refs <= 0) return;
      if (!owner.running) {
        owner.running = true;
        try {
          await this.sync.runList(() => this.refreshSessionsList(cwd ? key : undefined));
        } catch (err) {
          this.onStderr(`[opencode] list poll failed: ${toAapError(err).message}`);
        } finally {
          owner.running = false;
        }
      }
      // Only reschedule this exact live poller; a released/re-acquired poller owns its own timer.
      scheduleNext(owner);
    };
    if (poller.timer === undefined) scheduleNext(poller);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.pollers.get(key);
      if (current !== poller) return;
      poller.refs = Math.max(0, poller.refs - 1);
      if (poller.refs === 0) {
        poller.cancelled = true;
        if (poller.timer) {
          clearTimeout(poller.timer);
          poller.timer = undefined;
        }
        this.pollers.delete(key);
      }
    };
  }

  private publishAgentDescriptor(status: AgentDescriptor["status"], message?: string): void {
    const ready = status === "ready";
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: this.agentTitle,
      protocol_version: "0.1",
      status,
      ...(this.version ? { version: this.version } : {}),
      ...(message ? { error_message: message } : {}),
      auth: { status: "authenticated", methods: [] },
      capabilities: {
        create_session: cap(true, ready),
        get_sessions: cap(true, ready),
        watch_sessions: cap(true, ready),
        inspect_context: cap(true, ready),
      },
    };
    const existing = this.engine.getAgents()[0];
    if (JSON.stringify(existing) !== JSON.stringify(desc)) this.engine.upsertAgent(desc);
  }
}
