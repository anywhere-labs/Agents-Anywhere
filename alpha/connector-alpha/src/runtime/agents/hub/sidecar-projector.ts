import {
  cap,
  projectSessionForWatch,
  type AgentDescriptor,
  type Interaction,
  type Selection,
  type Session,
  type SlotKind,
  type SlotSnapshot,
  type SlotWatchEvent,
  type Snapshot,
  type TimelineItem,
  type Turn,
  type WatchEvent,
} from "@anywhere-labs/aap";

import type { CallerIdentity, CallerRole } from "../../../common/caller.js";
import { canonicalizePath } from "../../../common/paths.js";
import type { StateDb } from "../../../storage/state-db.js";
import { compactToolDiffs } from "../compact-diff.js";
import { SNAPSHOT_TAIL_BUDGET, trimTurnsTailByBudget } from "../timeline-budget.js";
import {
  AA_EXT,
  coldCapabilities,
  type AgentRuntime,
  type PendingInteractionSummary,
  type SidecarOverlay,
} from "./types.js";

export interface HubSidecarProjectorOptions {
  stateDb: StateDb;
  now: () => number;
  defaultCwd: () => string;
  agentName: (agentId: string) => string;
  isSleeping: () => boolean;
  resolveCaller: () => CallerIdentity | undefined;
  prioritizeManagedModelSelections: (agentId: string, selections: readonly Selection[]) => Selection[];
  persistChildSession: (agentId: string, session: Session) => void;
  getLastInterruptedAt: (composite: string) => string | undefined;
  getPendingInteractions: (composite: string) => readonly PendingInteractionSummary[];
  observeWatchEvent: (composite: string, ev: WatchEvent) => void;
}

/**
 * Owns sidecar attribution overlays (`aa/author_*`, `aa/resolved_by`), interaction item indexing,
 * actor history, and all AAP session / snapshot / timeline / watch-event projection.
 */
export class HubSidecarProjector {
  private readonly stateDb: StateDb;
  private readonly now: () => number;
  private readonly defaultCwd: () => string;
  private readonly agentName: (agentId: string) => string;
  private readonly isSleeping: () => boolean;
  private readonly resolveCaller: () => CallerIdentity | undefined;
  private readonly prioritizeManagedModelSelections: (agentId: string, selections: readonly Selection[]) => Selection[];
  private readonly persistChildSession: (agentId: string, session: Session) => void;
  private readonly getLastInterruptedAt: (composite: string) => string | undefined;
  private readonly getPendingInteractions: (composite: string) => readonly PendingInteractionSummary[];
  private readonly observeWatchEvent: (composite: string, ev: WatchEvent) => void;

  private readonly overlays = new Map<string, SidecarOverlay>();
  private readonly interactionIndex = new Map<string, Map<string, { item_id?: string }>>();
  private readonly lastActorBySession = new Map<string, { role: CallerRole; userId?: string }>();

  constructor(options: HubSidecarProjectorOptions) {
    this.stateDb = options.stateDb;
    this.now = options.now;
    this.defaultCwd = options.defaultCwd;
    this.agentName = options.agentName;
    this.isSleeping = options.isSleeping;
    this.resolveCaller = options.resolveCaller;
    this.prioritizeManagedModelSelections = options.prioritizeManagedModelSelections;
    this.persistChildSession = options.persistChildSession;
    this.getLastInterruptedAt = options.getLastInterruptedAt;
    this.getPendingInteractions = options.getPendingInteractions;
    this.observeWatchEvent = options.observeWatchEvent;
  }

  evictSession(composite: string): void {
    this.overlays.delete(composite);
    this.interactionIndex.delete(composite);
    this.lastActorBySession.delete(composite);
  }

  deleteOverlay(composite: string): void {
    this.overlays.delete(composite);
  }

  hasResolvedInteraction(composite: string, interactionId: string): boolean {
    return this.overlayOf(composite).resolvedInteractions.has(interactionId);
  }

  getResolvedInteractions(composite: string): ReadonlySet<string> {
    return this.overlayOf(composite).resolvedInteractions;
  }

  getIndexedInteractionIds(composite: string): Iterable<string> {
    return this.interactionIndex.get(composite)?.keys() ?? [];
  }

  getInteractionItemId(composite: string, interactionId: string): string | undefined {
    return this.interactionIndex.get(composite)?.get(interactionId)?.item_id;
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

  descriptorOf(rt: AgentRuntime): AgentDescriptor {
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
        [AA_EXT.sleeping]: this.isSleeping(),
        [AA_EXT.restartRequired]: rt.process.restartRequired,
      },
    };
  }

  overlayOf(composite: string): SidecarOverlay {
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

  recordSessionActor(composite: string, caller = this.resolveCaller()): void {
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

  resolveSessionActor(composite: string): { role: CallerRole; userId?: string } | undefined {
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

  recordSidecar(
    composite: string,
    input: { itemKey: string; kind: string; clientMsgId?: string; extra?: Record<string, unknown> },
  ): void {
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

  mapSession(agentId: string, raw: Session): Session {
    const s = this.normalizeSessionTimestamps(raw);
    const composite = `${agentId}:${s.id}`;
    let meta = this.stateDb.getSessionMeta(composite);
    if (!meta) {
      this.persistChildSession(agentId, s);
      meta = this.stateDb.getSessionMeta(composite);
    }
    const forkedFrom = s.forked_from
      ? { ...s.forked_from, session_id: `${agentId}:${s.forked_from.session_id}` }
      : undefined;
    const { forked_from: _drop, ...rest } = s;
    void _drop;
    const updatedAt = meta?.updated_at && meta.updated_at > s.updated_at ? meta.updated_at : s.updated_at;
    const actor = this.resolveSessionActor(composite);
    const lastInterruptedAt = this.getLastInterruptedAt(composite);
    const pendingInteractions = this.getPendingInteractions(composite);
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
  sessionFromMeta(meta: NonNullable<ReturnType<StateDb["getSessionMeta"]>>): Session {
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

  mapItem(composite: string, item: TimelineItem): TimelineItem {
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

  mapTurn(composite: string, turn: Turn): Turn {
    return { ...turn, items: turn.items.map((i) => this.mapItem(composite, i)) };
  }

  indexInteractions(composite: string, interactions: readonly Interaction[]): void {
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

  mapSnapshot(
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

  mapWatchEvent(
    agentId: string,
    composite: string,
    ev: WatchEvent,
    options?: { includeCommands?: boolean; slotKinds?: readonly SlotKind[] },
  ): WatchEvent | null {
    switch (ev.type) {
      case "snapshot":
        this.observeWatchEvent(composite, ev);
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
        this.observeWatchEvent(composite, ev);
        return ev;
      case "slot_summary_upsert":
        if (options?.slotKinds && !options.slotKinds.includes(ev.slot.kind)) return null;
        return ev;
      default:
        return ev;
    }
  }

  mapSlotSnapshot(composite: string, snap: SlotSnapshot): SlotSnapshot {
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

  mapSlotEvent(composite: string, ev: SlotWatchEvent): SlotWatchEvent {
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
}
