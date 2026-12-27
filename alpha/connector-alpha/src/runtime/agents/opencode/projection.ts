/**
 * Per-session timeline projection on top of an in-memory `AapSessionEngine`.
 *
 * OpenCode has no server-side turn/snapshot/timeline endpoint, so turns are synthesized
 * deterministically from the ordered session messages:
 *  - a `user` message opens a new turn;
 *  - an `idle` message closes the current turn (and belongs to it);
 *  - anything after an `idle` opens another turn.
 * Turn IDs are `t_<firstMessageId>`; turn seq starts at `baseSeq` (= 1_000_000_000) + index and
 * stays stable when older pages are prepended (baseSeq decreases by the number of prepended turns).
 */

import {
  AapError,
  type AapSessionEngine,
  type Interaction,
  type Selection,
  type SelectionValue,
  type Session,
  type TimelineItem,
  type Turn,
} from "@anywhere-labs/aap";

import { toAapError, type OcCatalog, type OpenCodeClient } from "./http-client.js";
import {
  BASE_TURN_SEQ, buildSelections, mapFormAnswerToReply, mapFormToInteraction, mapInboxToQueued,
  mapMessageToItems, mapPermissionToInteraction, modelKey, normalizeDirectoryPath, NO_VARIANT,
  PERMISSION_ACTION_DECISIONS, turnIdForMessage,
} from "./mappers.js";
import {
  asArr, asNum, asStr, isOcMessage, isRecord,
  type OcDataResponse, type OcEvent, type OcFormField, type OcFormInfo, type OcInboxItem,
  type OcListResponse, type OcMessage, type OcModelInfo, type OcModelRef, type OcPermissionRequest,
  type OcSessionInfo,
} from "./types.js";

export interface OcSessionProjection {
  sessionId: string;
  messages: Map<string, OcMessage>;
  order: string[];
  baseSeq: number;
  olderCursor?: string;
  hasOlder: boolean;
  running: boolean;
  pending: Set<string>;
  clientMsgIdByMsgId: Map<string, string>;
  streaming: Map<string, { text: string; reasoning: string }>;
  lastTurnsJson: Map<string, string>;
  chain: Promise<unknown>;
  loaded: boolean;
}

export function createSessionProjection(sessionId: string): OcSessionProjection {
  return {
    sessionId,
    messages: new Map(),
    order: [],
    baseSeq: BASE_TURN_SEQ,
    hasOlder: false,
    running: false,
    pending: new Set(),
    clientMsgIdByMsgId: new Map(),
    streaming: new Map(),
    lastTurnsJson: new Map(),
    chain: Promise.resolve(),
    loaded: false,
  };
}

function messageCreated(msg: OcMessage): number {
  const time = isRecord(msg.time) ? msg.time : undefined;
  const created = time ? asNum(time.created) : undefined;
  return created ?? 0;
}

function isoOfMessage(msg: OcMessage): string {
  const ms = messageCreated(msg);
  if (ms <= 0) return new Date(0).toISOString();
  const date = new Date(ms);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : new Date(0).toISOString();
}

function sortMessages(messages: ReadonlyMap<string, OcMessage>, order: string[]): string[] {
  const position = new Map<string, number>();
  order.forEach((id, index) => position.set(id, index));
  return [...order].sort((a, b) => {
    const ma = messages.get(a);
    const mb = messages.get(b);
    const ca = ma ? messageCreated(ma) : 0;
    const cb = mb ? messageCreated(mb) : 0;
    if (ca !== cb) return ca - cb;
    return (position.get(a) ?? 0) - (position.get(b) ?? 0);
  });
}

function groupMessages(messages: readonly OcMessage[]): OcMessage[][] {
  const groups: OcMessage[][] = [];
  let current: OcMessage[] = [];
  const close = () => {
    if (current.length > 0) {
      groups.push(current);
      current = [];
    }
  };
  for (const msg of messages) {
    const type = asStr(msg.type);
    if (type === "user") close();
    if (type === "idle" && current.length === 0) continue;
    current.push(msg);
    if (type === "idle") close();
  }
  close();
  return groups;
}

function extractTurnError(group: readonly OcMessage[], idleMsg: OcMessage | undefined): Turn["error"] | undefined {
  const candidates: unknown[] = [];
  if (idleMsg && isRecord(idleMsg.error)) candidates.push(idleMsg.error);
  for (const msg of group) {
    if (msg !== idleMsg && isRecord(msg.error)) candidates.push(msg.error);
  }
  for (const raw of candidates) {
    if (!isRecord(raw)) continue;
    const code = raw.code === undefined ? "internal" : String(raw.code);
    return { code, message: asStr(raw.message), retryable: false };
  }
  return undefined;
}

export interface BuildTurnsOptions {
  baseSeq: number;
  running: boolean;
  clientMsgIds?: ReadonlyMap<string, string> | undefined;
}

/** Deterministically synthesizes AAP turns from ascending OpenCode messages. */
export function buildTurns(messages: readonly OcMessage[], opts: BuildTurnsOptions): Turn[] {
  const groups = groupMessages(messages);
  const turns: Turn[] = [];
  for (let gi = 0; gi < groups.length; gi += 1) {
    const group = groups[gi]!;
    const first = group[0]!;
    const id = turnIdForMessage(asStr(first.id));
    const seq = opts.baseSeq + gi;
    const items: TimelineItem[] = [];
    let nextItemSeq = 0;
    for (const msg of group) {
      const serverMsgId = asStr(msg.id);
      const clientMsgId = opts.clientMsgIds?.get(serverMsgId);
      const mapped = mapMessageToItems(msg, nextItemSeq, clientMsgId ? { clientMsgId } : {});
      for (const item of mapped) {
        items.push(item);
        if (item.seq + 1 > nextItemSeq) nextItemSeq = item.seq + 1;
      }
    }
    const idleMsg = [...group].reverse().find((m) => asStr(m.type) === "idle");
    const isLast = gi === groups.length - 1;
    let status: Turn["status"];
    if (idleMsg) {
      const outcome = asStr(idleMsg.outcome);
      status = outcome === "failed" ? "error" : outcome === "interrupted" ? "interrupted" : "completed";
    } else {
      status = opts.running && isLast ? "running" : "completed";
    }
    const error = extractTurnError(group, idleMsg);
    turns.push({
      id,
      stable_id: id,
      seq,
      status,
      started_at: isoOfMessage(first),
      ...(idleMsg ? { ended_at: isoOfMessage(idleMsg) } : {}),
      ...(error ? { error } : {}),
      items,
    });
  }
  return turns;
}

export class OpenCodeSessionProjection {
  readonly state: OcSessionProjection;
  private readonly engine: AapSessionEngine;
  private lastTurnIds: string[] = [];
  private readonly streamSeq = new Map<string, number>();

  constructor(engine: AapSessionEngine, sessionId: string) {
    this.engine = engine;
    this.state = createSessionProjection(sessionId);
  }

  get sessionId(): string {
    return this.state.sessionId;
  }

  /** Ordered messages (ascending). */
  list(): OcMessage[] {
    const out: OcMessage[] = [];
    for (const id of this.state.order) {
      const msg = this.state.messages.get(id);
      if (msg) out.push(msg);
    }
    return out;
  }

  lastMessage(): OcMessage | undefined {
    const id = this.state.order.at(-1);
    return id ? this.state.messages.get(id) : undefined;
  }

  lastMessageType(): string {
    return asStr(this.lastMessage()?.type);
  }

  lastIdleOutcome(): string | undefined {
    const last = this.lastMessage();
    return last && asStr(last.type) === "idle" ? asStr(last.outcome) || undefined : undefined;
  }

  setOlderCursor(cursor: string | undefined, hasOlder: boolean): void {
    this.state.olderCursor = cursor;
    this.state.hasOlder = hasOlder;
  }

  noteClientMessageId(serverMessageId: string, clientMsgId: string): void {
    if (serverMessageId && clientMsgId) this.state.clientMsgIdByMsgId.set(serverMessageId, clientMsgId);
  }

  turns(): Turn[] {
    return buildTurns(this.list(), {
      baseSeq: this.state.baseSeq,
      running: this.state.running,
      clientMsgIds: this.state.clientMsgIdByMsgId,
    });
  }

  private clearTransient(): void {
    this.state.streaming.clear();
    this.streamSeq.clear();
  }

  private replaceAll(messages: readonly OcMessage[]): void {
    const map = new Map<string, OcMessage>();
    const order: string[] = [];
    for (const msg of messages) {
      if (!isRecord(msg)) continue;
      const id = asStr(msg.id);
      if (!id) continue;
      if (!map.has(id)) order.push(id);
      map.set(id, msg);
    }
    this.state.messages = map;
    this.state.order = sortMessages(map, order);
    this.state.baseSeq = BASE_TURN_SEQ;
    this.state.olderCursor = undefined;
    this.state.hasOlder = false;
    this.state.lastTurnsJson.clear();
    this.lastTurnIds = [];
    this.clearTransient();
  }

  private rebuildWithEpochReset(): { turns: Turn[]; upserted: Turn[]; reset: true } {
    const turns = this.turns();
    this.engine.resetTimelineEpoch(this.state.sessionId, turns);
    this.lastTurnIds = turns.map((t) => t.id);
    this.state.olderCursor = undefined;
    this.state.hasOlder = false;
    this.state.lastTurnsJson.clear();
    for (const turn of turns) this.state.lastTurnsJson.set(turn.id, JSON.stringify(turn));
    this.clearTransient();
    return { turns, upserted: turns, reset: true };
  }

  /** Rebuilds turns from current messages and pushes only changed turns into the engine. */
  rebuild(): { turns: Turn[]; upserted: Turn[]; reset: boolean } {
    const turns = this.turns();
    const ids = turns.map((t) => t.id);
    const oldIds = this.lastTurnIds;
    if (oldIds.length > 0) {
      const offset = ids.length - oldIds.length;
      const prefixHolds = offset >= 0 && oldIds.every((id, index) => ids[index] === id);
      const suffixHolds = offset >= 0 && oldIds.every((id, index) => ids[offset + index] === id);
      if (!prefixHolds && !suffixHolds) return this.rebuildWithEpochReset();
    }
    const upserted: Turn[] = [];
    for (const turn of turns) {
      const json = JSON.stringify(turn);
      if (this.state.lastTurnsJson.get(turn.id) === json) continue;
      this.engine.upsertTurn(this.state.sessionId, turn, { preserveUpdatedAt: true });
      this.state.lastTurnsJson.set(turn.id, json);
      upserted.push(turn);
    }
    this.lastTurnIds = ids;
    return { turns, upserted, reset: false };
  }

  /**
   * Merges the newest message page (ascending). Detects divergence (known messages inside
   * the fetched window disappeared) and re-hydrates the engine timeline with a new epoch.
   */
  mergeLatestPage(page: readonly OcMessage[]): { changed: boolean; reset: boolean; upserted: Turn[] } {
    const clean = page.filter((m) => isRecord(m) && asStr(m.id) !== "" && asStr(m.type) !== "");
    if (this.state.order.length === 0) {
      this.replaceAll(clean);
      const res = this.rebuild();
      return { changed: clean.length > 0, reset: false, upserted: res.upserted };
    }
    const pageIds = new Set(clean.map((m) => asStr(m.id)));
    const timestamps = clean.map(messageCreated);
    const minCreated = timestamps.length > 0 ? Math.min(...timestamps) : undefined;
    let disappeared = false;
    if (minCreated !== undefined) {
      for (const id of this.state.order) {
        if (pageIds.has(id)) continue;
        const existing = this.state.messages.get(id);
        // Strictly newer than the window's oldest entry: same-millisecond messages at the
        // pagination boundary are legitimately outside the page, not disappeared.
        if (existing && messageCreated(existing) > minCreated) {
          disappeared = true;
          break;
        }
      }
    }
    if (disappeared) {
      this.replaceAll(clean);
      const res = this.rebuildWithEpochReset();
      return { changed: true, reset: true, upserted: res.upserted };
    }
    const candidateOrder = [...this.state.order];
    let changed = false;
    for (const msg of clean) {
      const id = asStr(msg.id);
      const previous = this.state.messages.get(id);
      if (!previous) {
        this.state.messages.set(id, msg);
        candidateOrder.push(id);
        changed = true;
      } else if (JSON.stringify(previous) !== JSON.stringify(msg)) {
        this.state.messages.set(id, msg);
        changed = true;
      }
    }
    this.state.order = sortMessages(this.state.messages, candidateOrder);
    const res = this.rebuild();
    return { changed: changed || res.upserted.length > 0, reset: res.reset, upserted: res.upserted };
  }

  /**
   * Prepends an older message page (ascending). Existing turn seq values stay unchanged by
   * lowering `baseSeq` by the number of newly prepended turns.
   */
  mergeOlderPage(page: readonly OcMessage[]): { added: number; upserted: Turn[]; reset: boolean } {
    const clean = page.filter((m) => isRecord(m) && asStr(m.id) !== "" && asStr(m.type) !== "");
    const prependIds: string[] = [];
    for (const msg of clean) {
      const id = asStr(msg.id);
      if (this.state.messages.has(id)) continue;
      this.state.messages.set(id, msg);
      prependIds.push(id);
    }
    if (prependIds.length === 0) return { added: 0, upserted: [], reset: false };
    const previousOrder = [...this.state.order];
    this.state.order = sortMessages(this.state.messages, [...prependIds, ...previousOrder]);
    const oldFirstId = this.lastTurnIds[0];
    if (!oldFirstId) {
      const res = this.rebuild();
      return { added: prependIds.length, upserted: res.upserted, reset: res.reset };
    }
    const probe = this.turns();
    const oldFirstIndex = probe.findIndex((turn) => turn.id === oldFirstId);
    if (oldFirstIndex < 0) {
      const res = this.rebuildWithEpochReset();
      return { added: prependIds.length, upserted: res.upserted, reset: true };
    }
    if (oldFirstIndex > 0) {
      if (oldFirstIndex >= this.state.baseSeq) {
        throw new AapError("internal", "OpenCode timeline sequence underflow.");
      }
      this.state.baseSeq -= oldFirstIndex;
    }
    const res = this.rebuild();
    return { added: prependIds.length, upserted: res.upserted, reset: res.reset };
  }

  /** Merges a single authoritative message (e.g. after `message/:messageID` refresh) and syncs turns. */
  mergeMessage(msg: OcMessage): Turn[] {
    if (!isRecord(msg)) return [];
    const id = asStr(msg.id);
    if (!id || !asStr(msg.type)) return [];
    if (!this.state.messages.has(id)) {
      this.state.messages.set(id, msg);
      this.state.order = sortMessages(this.state.messages, [...this.state.order, id]);
    } else {
      this.state.messages.set(id, msg);
    }
    return this.rebuild().upserted;
  }

  applyStreamDelta(
    kind: "text" | "reasoning",
    assistantMessageID: string,
    delta: string,
  ): { text: string; reasoning: string } {
    const buf = this.state.streaming.get(assistantMessageID) ?? { text: "", reasoning: "" };
    if (kind === "text") buf.text += delta;
    else buf.reasoning += delta;
    this.state.streaming.set(assistantMessageID, buf);
    return buf;
  }

  /** Overwrites a streaming buffer with the authoritative text carried by `*.ended`. */
  setStreamText(
    kind: "text" | "reasoning",
    assistantMessageID: string,
    value: string,
  ): { text: string; reasoning: string } {
    const buf = this.state.streaming.get(assistantMessageID) ?? { text: "", reasoning: "" };
    if (kind === "text") buf.text = value;
    else buf.reasoning = value;
    this.state.streaming.set(assistantMessageID, buf);
    return buf;
  }

  clearStreaming(assistantMessageID?: string): void {
    if (assistantMessageID === undefined) {
      this.clearTransient();
      return;
    }
    this.state.streaming.delete(assistantMessageID);
    this.streamSeq.delete(`${assistantMessageID}#stream-text`);
    this.streamSeq.delete(`${assistantMessageID}#stream-reasoning`);
  }

  /**
   * Upserts optimistic streaming items (`<assistantMessageID>#stream-text|#stream-reasoning`)
   * into the given running turn, keeping a stable item seq across flushes.
   */
  flushStreaming(turnId: string): TimelineItem[] {
    const sid = this.state.sessionId;
    const turn = this.engine.getTurn(sid, turnId);
    if (!turn) return [];
    let nextSeq = turn.items.reduce((max, item) => Math.max(max, item.seq + 1), 0);
    for (const seq of this.streamSeq.values()) nextSeq = Math.max(nextSeq, seq + 1);
    const out: TimelineItem[] = [];
    for (const [assistantMessageID, buf] of this.state.streaming) {
      const upsert = (itemId: string, build: (seq: number) => TimelineItem) => {
        let seq = this.streamSeq.get(itemId);
        if (seq === undefined) {
          seq = nextSeq;
          nextSeq += 1;
          this.streamSeq.set(itemId, seq);
        }
        const item = build(seq);
        this.engine.upsertItem(sid, turnId, item);
        out.push(item);
      };
      if (buf.reasoning) {
        upsert(`${assistantMessageID}#stream-reasoning`, (seq) => ({
          type: "thinking",
          id: `${assistantMessageID}#stream-reasoning`,
          seq,
          text: buf.reasoning,
        }));
      }
      if (buf.text) {
        upsert(`${assistantMessageID}#stream-text`, (seq) => ({
          type: "message",
          id: `${assistantMessageID}#stream-text`,
          seq,
          parts: [{ type: "text", text: buf.text }],
        }));
      }
    }
    return out;
  }

  /** Finds the turn that owns a user message (`<messageId>#u`), used for fork/upto_turn_id. */
  turnIdForUserMessage(messageId: string): string | undefined {
    const itemId = `${messageId}#u`;
    for (const turn of this.engine.getTurns(this.state.sessionId)) {
      if (turn.items.some((item) => item.id === itemId && item.type === "user")) return turn.id;
    }
    return undefined;
  }

  /** Resolves a turn ID back to the first OpenCode message ID (for `fork before=`). */
  firstMessageIdForTurn(turnId: string): string | undefined {
    const turn =
      this.engine.getTurn(this.state.sessionId, turnId) ?? this.turns().find((candidate) => candidate.id === turnId);
    if (!turn) return undefined;
    if (turnId.startsWith("t_")) return turnId.slice(2);
    const first = turn.items[0];
    return first ? first.id.split("#")[0] : undefined;
  }

  latestRunningTurnId(): string | undefined {
    const turns = this.engine.getTurns(this.state.sessionId);
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]!.status === "running") return turns[i]!.id;
    }
    return undefined;
  }
}

// ── Catalog cache, full sync, debounced refreshes, event routing, operations ─────────────────────────────────────

const LATEST_MESSAGE_LIMIT = 50;
const INITIAL_MESSAGE_LIMIT = 200;

function enc(value: string): string {
  return encodeURIComponent(value);
}

function safePutInteraction(engine: AapSessionEngine, sessionId: string, interaction: Interaction): boolean {
  try {
    engine.putInteraction(sessionId, interaction);
    return true;
  } catch (err) {
    if (err instanceof AapError && err.code === "invalid_argument") return false;
    throw err;
  }
}

export interface OcSyncHost {
  readonly engine: AapSessionEngine;
  readonly client: OpenCodeClient;
  now(): number;
  onStderr(line: string): void;
  projectionFor(sessionId: string): OpenCodeSessionProjection;
  withChain<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  fetchSessionDetail(sessionId: string, signal?: AbortSignal): Promise<OcSessionInfo>;
  getActiveSessions(signal?: AbortSignal): Promise<Set<string>>;
  upsertSessionFromRaw(
    raw: OcSessionInfo,
    opts?: { active?: boolean | undefined; catalog?: OcCatalog | null | undefined },
  ): Session;
  refreshSessionStatus(sessionId: string): void;
  loadCatalog(dir: string, signal?: AbortSignal): Promise<OcCatalog>;
  refreshSessionsList(cwd?: string, signal?: AbortSignal): Promise<void>;
}

/** Debounced REST refreshes and authoritative full session sync for one adapter instance. */
export class OpenCodeSessionSync {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private listChain: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(private readonly host: OcSyncHost) {}

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
  }

  clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  clearSessionTimers(sessionId: string): void {
    for (const key of [...this.timers.keys()]) {
      if (key.endsWith(`:${sessionId}`) || key.includes(`:${sessionId}:`)) {
        const timer = this.timers.get(key);
        if (timer) clearTimeout(timer);
        this.timers.delete(key);
      }
    }
  }

  runList(task: () => Promise<void>): Promise<void> {
    const next = this.listChain.then(task, task);
    this.listChain = next.catch(() => undefined);
    return next;
  }

  syncFull(sessionId: string, opts: { allowCatalog: boolean; signal?: AbortSignal }): Promise<void> {
    return this.host.withChain(sessionId, () => this.syncFullUnlocked(sessionId, opts));
  }

  scheduleRefresh(key: string, delayMs: number, fn: () => void): void {
    if (this.disposed) return;
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (!this.disposed) fn();
    }, delayMs);
    this.timers.set(key, timer);
  }

  scheduleListRefresh(cwd: string | undefined): void {
    this.scheduleRefresh(`list:${cwd ?? "*"}`, 300, () => {
      void this.runList(() => this.host.refreshSessionsList(cwd)).catch((err) => {
        this.host.onStderr(`[opencode] refresh sessions failed: ${toAapError(err).message}`);
      });
    });
  }

  scheduleHeaderRefresh(sessionId: string): void {
    this.scheduleRefresh(`header:${sessionId}`, 100, () => {
      void this.host
        .withChain(sessionId, async () => {
          if (!this.host.engine.hasSession(sessionId)) return;
          const raw = await this.host.fetchSessionDetail(sessionId);
          if (!this.host.engine.hasSession(sessionId)) return;
          this.host.upsertSessionFromRaw(raw);
          this.host.refreshSessionStatus(sessionId);
        })
        .catch((err) => this.host.onStderr(`[opencode] refresh session failed: ${toAapError(err).message}`));
    });
  }

  scheduleLatestRefresh(sessionId: string): void {
    this.scheduleRefresh(`latest:${sessionId}`, 120, () => {
      void this.host
        .withChain(sessionId, async () => {
          if (!this.host.engine.hasSession(sessionId)) return;
          const proj = this.host.projectionFor(sessionId);
          const res = await this.host.client.get<OcListResponse<unknown>>(
            `/api/session/${enc(sessionId)}/message`,
            { query: { limit: LATEST_MESSAGE_LIMIT, order: "desc" } },
          );
          proj.mergeLatestPage(asArr<OcMessage>(res?.data).slice().reverse());
          if (proj.lastMessageType() === "idle") proj.state.running = false;
          proj.rebuild();
          this.host.refreshSessionStatus(sessionId);
        })
        .catch((err) => this.host.onStderr(`[opencode] refresh latest failed: ${toAapError(err).message}`));
    });
  }

  scheduleInboxRefresh(sessionId: string): void {
    this.scheduleRefresh(`inbox:${sessionId}`, 100, () => {
      void this.host
        .withChain(sessionId, async () => {
          if (!this.host.engine.hasSession(sessionId)) return;
          await this.syncInboxUnlocked(sessionId);
        })
        .catch((err) => this.host.onStderr(`[opencode] refresh inbox failed: ${toAapError(err).message}`));
    });
  }

  scheduleMessageRefresh(sessionId: string, assistantMessageID: string): void {
    this.scheduleRefresh(`message:${sessionId}:${assistantMessageID}`, 50, () => {
      void this.host.withChain(sessionId, async () => {
        const proj = this.host.projectionFor(sessionId);
        try {
          const res = await this.host.client.get<OcDataResponse<unknown>>(
            `/api/session/${enc(sessionId)}/message/${enc(assistantMessageID)}`,
          );
          if (!isOcMessage(res?.data)) return;
          proj.mergeMessage(res.data);
          proj.clearStreaming(assistantMessageID);
          this.host.refreshSessionStatus(sessionId);
        } catch (err) {
          this.host.onStderr(`[opencode] message refresh failed: ${toAapError(err).message}`);
        }
      });
    });
  }

  scheduleStreamFlush(sessionId: string): void {
    this.scheduleRefresh(`stream:${sessionId}`, 80, () => {
      void this.host
        .withChain(sessionId, async () => {
          if (!this.host.engine.hasSession(sessionId)) return;
          const proj = this.host.projectionFor(sessionId);
          const turnId = proj.latestRunningTurnId();
          if (!turnId) {
            this.scheduleLatestRefresh(sessionId);
            return;
          }
          proj.flushStreaming(turnId);
        })
        .catch((err) => this.host.onStderr(`[opencode] stream flush failed: ${toAapError(err).message}`));
    });
  }

  private async syncInboxUnlocked(sessionId: string, signal?: AbortSignal): Promise<void> {
    const res = await this.host.client.get<OcDataResponse<unknown>>(`/api/session/${enc(sessionId)}/inbox`, {
      ...(signal ? { signal } : {}),
    });
    if (!this.host.engine.hasSession(sessionId)) return;
    this.host.engine.setQueued(sessionId, mapInboxToQueued(asArr<OcInboxItem>(res?.data)));
  }

  private async syncFullUnlocked(sessionId: string, opts: { allowCatalog: boolean; signal?: AbortSignal }): Promise<void> {
    const host = this.host;
    const signal = opts.signal;
    const proj = host.projectionFor(sessionId);
    const raw = await host.fetchSessionDetail(sessionId, signal);
    const active = await host.getActiveSessions(signal).catch(() => new Set<string>());
    const pageRes = await host.client.get<OcListResponse<unknown>>(`/api/session/${enc(sessionId)}/message`, {
      query: { limit: INITIAL_MESSAGE_LIMIT, order: "desc" },
      ...(signal ? { signal } : {}),
    });
    const page = asArr<OcMessage>(pageRes?.data).slice().reverse();
    const nextCursor = asStr(pageRes?.cursor?.next) || undefined;
    proj.mergeLatestPage(page);
    proj.setOlderCursor(nextCursor, Boolean(nextCursor));
    const tail = proj.lastMessage();
    proj.state.running = active.has(sessionId) || (tail !== undefined && asStr(tail.type) !== "idle");
    proj.rebuild();
    host.upsertSessionFromRaw(raw);
    await this.syncInboxUnlocked(sessionId, signal);
    // Snapshot BEFORE the REST round-trip: only entries that existed before the fetch and are
    // absent from its response may be closed. Items added by SSE while the request was in flight
    // must survive this sync (otherwise we close a brand-new approval and poison its id).
    const pendingBefore = new Set(proj.state.pending);
    const [permRes, formRes] = await Promise.all([
      host.client.get<OcDataResponse<unknown>>(`/api/session/${enc(sessionId)}/permission`, {
        ...(signal ? { signal } : {}),
      }),
      host.client.get<OcDataResponse<unknown>>(`/api/session/${enc(sessionId)}/form`, {
        ...(signal ? { signal } : {}),
      }),
    ]);
    const nextPending = new Set<string>();
    const createdAt = new Date(host.now()).toISOString();
    for (const item of asArr<unknown>(permRes?.data)) {
      if (!isRecord(item) || !asStr(item.id)) continue;
      const request = item as unknown as OcPermissionRequest;
      if (safePutInteraction(host.engine, sessionId, mapPermissionToInteraction(request, createdAt))) {
        nextPending.add(`perm:${request.id}`);
      }
    }
    for (const item of asArr<unknown>(formRes?.data)) {
      if (!isRecord(item) || !asStr(item.id)) continue;
      // 2.6.7 Form.Info has no state field; the list is authoritative for pending forms. A stale
      // entry that was already closed locally is skipped by safePutInteraction instead of failing sync.
      const form = item as unknown as OcFormInfo;
      if (safePutInteraction(host.engine, sessionId, mapFormToInteraction(form, createdAt))) {
        nextPending.add(`form:${form.id}`);
      }
    }
    for (const previous of pendingBefore) {
      if (nextPending.has(previous)) continue;
      try {
        host.engine.closeInteraction(sessionId, previous);
      } catch {
        // already closed
      }
    }
    for (const key of proj.state.pending) {
      if (!pendingBefore.has(key)) nextPending.add(key);
    }
    proj.state.pending = nextPending;
    if (opts.allowCatalog && raw.location?.directory) {
      const dir = normalizeDirectoryPath(raw.location.directory);
      await host.loadCatalog(dir, signal).catch(() => undefined);
    }
    host.upsertSessionFromRaw(raw);
    host.refreshSessionStatus(sessionId);
    proj.state.loaded = true;
    host.engine.setLoadState(sessionId, { state: "ready" });
  }
}

export interface OcEventHost {
  readonly engine: AapSessionEngine;
  now(): number;
  isActive(): boolean;
  hasSession(sessionId: string): boolean;
  projectionFor(sessionId: string): OpenCodeSessionProjection;
  refreshSessionStatus(sessionId: string): void;
  removeSessionLocal(sessionId: string): void;
  scheduleHeaderRefresh(sessionId: string): void;
  scheduleLatestRefresh(sessionId: string): void;
  scheduleInboxRefresh(sessionId: string): void;
  scheduleMessageRefresh(sessionId: string, assistantMessageID: string): void;
  scheduleStreamFlush(sessionId: string): void;
  scheduleListRefresh(cwd: string | undefined): void;
  clearCatalog(): void;
  deleteCatalog(directory: string): void;
  onResync(): Promise<void>;
  onStderr(line: string): void;
}

/** Serializes SSE-driven work so events queued during a reconnect resync run after the resync. */
export class OpenCodeEventRouter {
  private queue: Array<OcEvent | { kind: "resync" }> = [];
  private pump: Promise<void> | undefined;

  constructor(private readonly host: OcEventHost) {}

  enqueueEvent(ev: OcEvent): void {
    this.queue.push(ev);
    this.drain();
  }

  enqueueResync(): void {
    this.queue.push({ kind: "resync" });
    this.drain();
  }

  clear(): void {
    this.queue = [];
  }

  private drain(): void {
    if (this.pump) return;
    this.pump = (async () => {
      try {
        while (this.queue.length > 0 && this.host.isActive()) {
          const item = this.queue.shift()!;
          try {
            if ((item as { kind?: string }).kind === "resync" && !("type" in item)) {
              await this.host.onResync();
            } else {
              await dispatchOpenCodeEvent(this.host, item as OcEvent);
            }
          } catch (err) {
            this.host.onStderr(`[opencode] event handling failed: ${toAapError(err).message}`);
          }
        }
      } finally {
        this.pump = undefined;
        if (this.queue.length > 0 && this.host.isActive()) this.drain();
      }
    })();
  }
}

/** Applies one OpenCode SSE event to local projections/engine (no location-scoped fan-out). */
export async function dispatchOpenCodeEvent(host: OcEventHost, ev: OcEvent): Promise<void> {
  const type = asStr(ev.type);
  if (!type || type === "server.connected") return;
  const data = isRecord(ev.data) ? ev.data : {};
  if (type === "location.shutdown") {
    const dir = asStr(data.directory) || asStr(ev.location?.directory);
    if (dir) {
      host.deleteCatalog(dir);
      host.deleteCatalog(normalizeDirectoryPath(dir));
    }
    return;
  }
  if (type === "agent.updated" || type === "model.updated") {
    host.clearCatalog();
    return;
  }
  const sessionId =
    asStr(data.sessionID) ||
    asStr(data.sessionId) ||
    (type === "form.created" && isRecord(data.form) ? asStr(data.form.sessionID) : "");
  if (type === "session.created") {
    host.scheduleListRefresh(undefined);
    if (!sessionId || !host.hasSession(sessionId)) return;
  }
  if (!sessionId) return;
  if (type === "session.deleted") {
    host.removeSessionLocal(sessionId);
    return;
  }
  if (!host.hasSession(sessionId)) return;
  const proj = host.projectionFor(sessionId);

  switch (type) {
    case "session.renamed":
    case "session.archived":
    case "session.unarchived":
    case "session.metadata.updated":
    case "session.agent.selected":
    case "session.model.selected":
    case "session.moved":
    case "session.usage.updated":
    case "session.forked":
      host.scheduleHeaderRefresh(sessionId);
      return;
    case "session.execution.started":
    case "session.step.started":
      proj.state.running = true;
      host.refreshSessionStatus(sessionId);
      proj.rebuild();
      return;
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted": {
      const outcome = type.slice("session.execution.".length);
      proj.state.running = false;
      const next: Session["status"] =
        outcome === "failed" ? "error" : proj.state.pending.size > 0 ? "waiting_interaction" : "idle";
      host.engine.updateSession(sessionId, (cur) => ({
        ...cur,
        status: next,
        updated_at: new Date(host.now()).toISOString(),
      }));
      host.scheduleLatestRefresh(sessionId);
      host.scheduleInboxRefresh(sessionId);
      return;
    }
    case "session.text.delta":
    case "session.reasoning.delta": {
      const amid = asStr(data.assistantMessageID);
      if (!amid || typeof data.delta !== "string") return;
      proj.applyStreamDelta(type.includes("reasoning") ? "reasoning" : "text", amid, data.delta);
      host.scheduleStreamFlush(sessionId);
      return;
    }
    case "session.text.ended":
    case "session.reasoning.ended": {
      const amid = asStr(data.assistantMessageID);
      if (!amid) return;
      if (typeof data.text === "string") {
        proj.setStreamText(type.includes("reasoning") ? "reasoning" : "text", amid, data.text);
      }
      host.scheduleMessageRefresh(sessionId, amid);
      return;
    }
    case "session.tool.called":
    case "session.tool.progress":
    case "session.tool.success":
    case "session.tool.failed":
    case "session.tool.durable":
    case "session.tool.input.started":
    case "session.tool.input.delta":
    case "session.tool.input.ended":
    case "session.step.first-token":
    case "session.step.streamed":
    case "session.step.ended":
    case "session.step.failed":
    case "session.compaction.started":
    case "session.compaction.ended":
    case "session.compaction.failed":
    case "session.shell.started":
    case "session.shell.ended":
    case "session.retry.scheduled":
    case "session.synthetic":
    case "session.skill.activated":
    case "session.idle":
    case "session.status":
      host.scheduleLatestRefresh(sessionId);
      return;
    case "session.inbox.enqueued":
    case "session.inbox.delivered":
    case "session.inbox.cancelled":
    case "session.inbox.delivery.changed":
      host.scheduleInboxRefresh(sessionId);
      return;
    case "permission.asked": {
      const request = data as unknown as OcPermissionRequest;
      if (!asStr(request.id)) return;
      if (
        !safePutInteraction(
          host.engine,
          sessionId,
          mapPermissionToInteraction(request, new Date(host.now()).toISOString()),
        )
      ) {
        return;
      }
      proj.state.pending.add(`perm:${request.id}`);
      host.refreshSessionStatus(sessionId);
      return;
    }
    case "permission.replied": {
      const requestId = asStr(data.requestID) || asStr(data.id);
      if (!requestId) return;
      proj.state.pending.delete(`perm:${requestId}`);
      try {
        host.engine.closeInteraction(sessionId, `perm:${requestId}`);
      } catch {
        // already closed
      }
      host.refreshSessionStatus(sessionId);
      return;
    }
    case "form.created": {
      const form = (isRecord(data.form) ? data.form : data) as unknown as OcFormInfo;
      const formId = asStr(form.id);
      if (!formId) return;
      if (!safePutInteraction(host.engine, sessionId, mapFormToInteraction(form, new Date(host.now()).toISOString()))) {
        return;
      }
      proj.state.pending.add(`form:${formId}`);
      host.refreshSessionStatus(sessionId);
      return;
    }
    case "form.replied":
    case "form.cancelled": {
      const formId = asStr(data.id) || asStr(data.formID);
      if (!formId) return;
      proj.state.pending.delete(`form:${formId}`);
      try {
        host.engine.closeInteraction(sessionId, `form:${formId}`);
      } catch {
        // already closed
      }
      host.refreshSessionStatus(sessionId);
      return;
    }
    default:
      return;
  }
}

export interface OcOperationsHost {
  readonly engine: AapSessionEngine;
  readonly client: OpenCodeClient;
  readonly defaultCwd: string;
  projectionFor(sessionId: string): OpenCodeSessionProjection;
  fetchSessionDetail(sessionId: string, signal?: AbortSignal): Promise<OcSessionInfo>;
  loadCatalog(dir: string, signal?: AbortSignal): Promise<OcCatalog>;
  upsertSessionFromRaw(raw: OcSessionInfo, opts?: { catalog?: OcCatalog | null | undefined }): Session;
  refreshSessionStatus(sessionId: string): void;
}

/** `setSelections`: validates + posts agent/model/variant switches in order and returns rebuilt selections. */
export async function applyOpenCodeSelections(
  host: OcOperationsHost,
  p: { session_id: string; values: Record<string, SelectionValue> },
  signal?: AbortSignal,
): Promise<{ selections: Selection[] }> {
  const allowed = new Set(["agent", "model", "variant"]);
  for (const key of Object.keys(p.values)) {
    if (!allowed.has(key)) throw new AapError("invalid_argument", `未知选择项: ${key}`);
  }
  let current = await host.fetchSessionDetail(p.session_id, signal);
  const dir = normalizeDirectoryPath(current.location?.directory || host.defaultCwd);
  const catalog = await host.loadCatalog(dir, signal);
  try {
    const agentValue = p.values.agent;
    if (agentValue !== undefined) {
      if (typeof agentValue !== "string") throw new AapError("invalid_argument", "agent 选择项必须是字符串");
      const allowedAgents = catalog.agents
        .filter((a) => isRecord(a) && a.hidden !== true && a.mode !== "subagent")
        .map((a) => asStr(a.id));
      if (!allowedAgents.includes(agentValue)) {
        throw new AapError("invalid_argument", `未知 Agent: ${agentValue}`);
      }
      if (current.agent !== agentValue) {
        await host.client.post<unknown>(
          `/api/session/${enc(p.session_id)}/agent`,
          { agent: agentValue },
          { ...(signal ? { signal } : {}) },
        );
      }
    }
    const modelValue = p.values.model;
    let selectedModel: OcModelInfo | undefined;
    if (modelValue !== undefined) {
      if (typeof modelValue !== "string") throw new AapError("invalid_argument", "model 选择项必须是字符串");
      selectedModel = catalog.models.find((m) => isRecord(m) && modelKey(m) === modelValue);
      if (!selectedModel) throw new AapError("invalid_argument", `未知模型: ${modelValue}`);
      const existingVariant = current.model?.variant;
      const nextModel: OcModelRef = {
        id: asStr(selectedModel.id),
        providerID: asStr(selectedModel.providerID),
        ...(existingVariant ? { variant: existingVariant } : {}),
      };
      if (modelKey(current.model) !== modelValue) {
        await host.client.post<unknown>(
          `/api/session/${enc(p.session_id)}/model`,
          { model: nextModel },
          { ...(signal ? { signal } : {}) },
        );
        current = { ...current, model: nextModel };
      }
    }
    const variantValue = p.values.variant;
    if (variantValue !== undefined) {
      if (typeof variantValue !== "string") throw new AapError("invalid_argument", "variant 选择项必须是字符串");
      const baseModel = current.model;
      if (!baseModel?.id || !baseModel.providerID) {
        throw new AapError("invalid_argument", "当前会话没有可用的模型");
      }
      const modelInfo =
        selectedModel ?? catalog.models.find((m) => isRecord(m) && modelKey(m) === modelKey(baseModel));
      let variant: string | undefined;
      if (variantValue !== NO_VARIANT) {
        const variants = asArr<{ id?: unknown }>(modelInfo?.variants).map((v) => asStr(v?.id));
        if (!variants.includes(variantValue)) {
          throw new AapError("invalid_argument", `模型不支持推理强度: ${variantValue}`);
        }
        variant = variantValue;
      }
      const nextModel: OcModelRef = {
        id: baseModel.id,
        providerID: baseModel.providerID,
        ...(variant ? { variant } : {}),
      };
      await host.client.post<unknown>(
        `/api/session/${enc(p.session_id)}/model`,
        { model: nextModel },
        { ...(signal ? { signal } : {}) },
      );
    }
  } catch (err) {
    await host
      .fetchSessionDetail(p.session_id, signal)
      .then((raw) => host.upsertSessionFromRaw(raw, { catalog }))
      .catch(() => undefined);
    throw err;
  }
  const fresh = await host.fetchSessionDetail(p.session_id, signal);
  host.upsertSessionFromRaw(fresh, { catalog });
  host.refreshSessionStatus(p.session_id);
  return {
    selections: buildSelections({
      session: fresh,
      agents: catalog.agents,
      models: catalog.models,
      ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
    }),
  };
}

/** `interact`: resolves permission approvals and form submissions/cancellations against OpenCode. */
export async function handleOpenCodeInteraction(
  host: OcOperationsHost,
  p: { session_id: string; interaction_id: string; action_id: string; input?: unknown },
  signal?: AbortSignal,
): Promise<{ resolved: boolean }> {
  if (!host.engine.hasSession(p.session_id)) throw new AapError("interaction_closed", "该交互已关闭");
  const interaction = host.engine.getInteraction(p.session_id, p.interaction_id);
  if (!interaction) throw new AapError("interaction_closed", "该交互已关闭");
  const proj = host.projectionFor(p.session_id);
  if (p.interaction_id.startsWith("perm:")) {
    const requestId = p.interaction_id.slice("perm:".length);
    const decision = Object.hasOwn(PERMISSION_ACTION_DECISIONS, p.action_id)
      ? PERMISSION_ACTION_DECISIONS[p.action_id]
      : undefined;
    if (!decision) {
      throw new AapError("invalid_argument", `未知审批动作: ${p.action_id}`);
    }
    const message = isRecord(p.input) && typeof p.input.message === "string" ? p.input.message : undefined;
    await host.client.post<unknown>(
      `/api/session/${enc(p.session_id)}/permission/${enc(requestId)}/reply`,
      { decision, ...(message ? { message } : {}) },
      { ...(signal ? { signal } : {}) },
    );
    proj.state.pending.delete(`perm:${requestId}`);
    try {
      host.engine.closeInteraction(p.session_id, p.interaction_id);
    } catch {
      // already closed
    }
    host.refreshSessionStatus(p.session_id);
    return { resolved: true };
  }
  if (p.interaction_id.startsWith("form:")) {
    const formId = p.interaction_id.slice("form:".length);
    if (p.action_id.startsWith("open:")) {
      throw new AapError("unsupported_capability", "open_url 动作请在客户端打开链接");
    }
    if (p.action_id === "submit") {
      if (!isRecord(p.input)) throw new AapError("invalid_argument", "表单提交需要对象 input");
      const detailRes = await host.client.get<OcDataResponse<unknown>>(
        `/api/session/${enc(p.session_id)}/form/${enc(formId)}`,
        { ...(signal ? { signal } : {}) },
      );
      const fields = isRecord(detailRes?.data) ? asArr<OcFormField>(detailRes.data.fields) : [];
      const answer = mapFormAnswerToReply(fields, p.input);
      await host.client.post<unknown>(
        `/api/session/${enc(p.session_id)}/form/${enc(formId)}/reply`,
        { answer },
        { ...(signal ? { signal } : {}) },
      );
    } else if (p.action_id === "cancel") {
      const message = isRecord(p.input) && typeof p.input.message === "string" ? p.input.message : undefined;
      await host.client.delete<unknown>(`/api/session/${enc(p.session_id)}/form/${enc(formId)}`, {
        ...(message ? { query: { message } } : {}),
        ...(signal ? { signal } : {}),
      });
    } else {
      throw new AapError("invalid_argument", `未知表单动作: ${p.action_id}`);
    }
    proj.state.pending.delete(`form:${formId}`);
    try {
      host.engine.closeInteraction(p.session_id, p.interaction_id);
    } catch {
      // already closed
    }
    host.refreshSessionStatus(p.session_id);
    return { resolved: true };
  }
  throw new AapError("not_found", `未知交互: ${p.interaction_id}`);
}
