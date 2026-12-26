/**
 * `HubSessionOverlay`: sidecar attribution overlays, resolved interaction tracking,
 * remembered selection compatibility/prioritization, diff compaction, and tail-budget
 * trimming for `MultiAgentAapHub`.
 */

import {
  projectSessionForWatch,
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
import type { StateDb } from "../../../storage/state-db.js";
import type { AgentConfigEngine } from "../../agent-config/index.js";
import type { CcSwitchStore } from "../cc-switch.js";
import { compactToolDiffs } from "../compact-diff.js";
import {
  isRememberedSelectionCompatible as isRememberedSelectionCompatibleWithPrefixes,
  prioritizeManagedModelSelections as prioritizeManagedModelSelectionsWithPrefixes,
} from "../selection-policy.js";
import { SessionExportCache } from "../session-export.js";
import type { SessionInteractionWatcher } from "../session-interaction-watcher.js";
import { SNAPSHOT_TAIL_BUDGET, trimTurnsTailByBudget } from "../timeline-budget.js";
import { AA_EXT, type SidecarOverlay } from "./hub-types.js";

export interface HubSessionOverlayOptions {
  readonly stateDb: StateDb;
  readonly agentConfig?: AgentConfigEngine;
  readonly ccSwitch?: CcSwitchStore;
  readonly resolveCaller: () => CallerIdentity | undefined;
  readonly interactionWatcher: SessionInteractionWatcher;
  readonly mapSession: (agentId: string, raw: Session) => Session;
}

export class HubSessionOverlay {
  private readonly stateDb: StateDb;
  private readonly agentConfig: AgentConfigEngine | undefined;
  private readonly ccSwitch: CcSwitchStore | undefined;
  private readonly resolveCaller: () => CallerIdentity | undefined;
  private readonly interactionWatcher: SessionInteractionWatcher;
  private readonly mapSessionFn: (agentId: string, raw: Session) => Session;

  readonly overlays = new Map<string, SidecarOverlay>();
  readonly interactionIndex = new Map<string, Map<string, { item_id?: string }>>();
  readonly lastActorBySession = new Map<string, { role: CallerRole; userId?: string }>();
  readonly recentlyInterrupted = new Map<string, number>();
  readonly lastInterruptedAtBySession = new Map<string, string>();
  readonly turnSeqBySession = new Map<string, number>();
  readonly sessionFreshnessFloor = new Map<string, string>();
  readonly legacyForwardedSlotIds = new Map<string, Set<string>>();
  readonly exportCache = new SessionExportCache();

  constructor(options: HubSessionOverlayOptions) {
    this.stateDb = options.stateDb;
    this.agentConfig = options.agentConfig;
    this.ccSwitch = options.ccSwitch;
    this.resolveCaller = options.resolveCaller;
    this.interactionWatcher = options.interactionWatcher;
    this.mapSessionFn = options.mapSession;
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

  /** Collect all known resolved interaction IDs per native session ID for an agent's initial hints snapshot. */
  collectResolvedInteractionsForAgent(agentId: string): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const meta of this.stateDb.listSessionsMeta({ agentId })) {
      const resolved = this.overlayOf(meta.id).resolvedInteractions;
      if (resolved.size > 0) {
        out[meta.native_session_id] = [...resolved];
      }
    }
    return out;
  }

  turnSeqOf(composite: string): number {
    let seq = this.turnSeqBySession.get(composite);
    if (seq === undefined) {
      seq = 1;
      this.turnSeqBySession.set(composite, seq);
    }
    return seq;
  }

  bumpTurnSeq(composite: string): number {
    const next = (this.turnSeqBySession.get(composite) ?? 0) + 1;
    this.turnSeqBySession.set(composite, next);
    if (this.turnSeqBySession.size > 1000) {
      const oldest = this.turnSeqBySession.keys().next().value;
      if (oldest !== undefined) this.turnSeqBySession.delete(oldest);
    }
    return next;
  }

  seedForkedInteractionHistory(
    agentId: string,
    childId: string,
    forkedFromChildId?: string,
  ): void {
    const parentChildId = forkedFromChildId ?? this.stateDb.getNativeForkParent(agentId, childId);
    if (!parentChildId) return;
    const childComposite = `${agentId}:${childId}`;
    const parentComposite = `${agentId}:${parentChildId}`;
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

  managedModelPrefixes(agentId: string): string[] {
    const enginePrefixes = this.agentConfig?.activeManagedModelPrefixes(agentId);
    if (enginePrefixes && enginePrefixes.length > 0) return enginePrefixes;
    const ccPrefix = this.ccSwitch?.activeManagedModelPrefix(agentId);
    return ccPrefix ? [ccPrefix] : [];
  }

  isRememberedSelectionCompatible(
    agentId: string,
    sel: Pick<Selection, "id" | "role"> | undefined,
    selId: string,
    value: unknown,
  ): boolean {
    return isRememberedSelectionCompatibleWithPrefixes(this.managedModelPrefixes(agentId), sel, selId, value);
  }

  prioritizeManagedModelSelections(agentId: string, selections: readonly Selection[]): Selection[] {
    return prioritizeManagedModelSelectionsWithPrefixes(this.managedModelPrefixes(agentId), selections);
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
    const mappedTurns = snap.turns.map((t) => this.mapTurn(composite, t));
    const trimmed = trimTurnsTailByBudget(mappedTurns, snap.has_more, SNAPSHOT_TAIL_BUDGET);
    const kindSet = options?.slotKinds ? new Set(options.slotKinds) : null;
    const slots = kindSet ? snap.slots.filter((s) => kindSet.has(s.kind)) : snap.slots;
    return {
      ...snap,
      session: projectSessionForWatch(
        this.mapSessionFn(agentId, snap.session),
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
        this.interactionWatcher.observeWatchEvent(composite, ev);
        return { type: "snapshot", snapshot: this.mapSnapshot(agentId, composite, ev.snapshot, options) };
      case "session_upsert":
        return {
          type: "session_upsert",
          session: projectSessionForWatch(
            this.mapSessionFn(agentId, ev.session),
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

  markInterrupted(composite: string, nowMs: number): void {
    this.recentlyInterrupted.set(composite, nowMs);
    this.lastInterruptedAtBySession.delete(composite);
    this.lastInterruptedAtBySession.set(composite, new Date(nowMs).toISOString());
    if (this.lastInterruptedAtBySession.size > 500) {
      const oldest = this.lastInterruptedAtBySession.keys().next().value;
      if (oldest !== undefined) this.lastInterruptedAtBySession.delete(oldest);
    }
  }

  clearInterrupted(composite: string): void {
    this.recentlyInterrupted.delete(composite);
    this.lastInterruptedAtBySession.delete(composite);
  }

  deleteSessionState(composite: string): void {
    this.overlays.delete(composite);
    this.interactionIndex.delete(composite);
    this.lastInterruptedAtBySession.delete(composite);
    this.lastActorBySession.delete(composite);
    this.sessionFreshnessFloor.delete(composite);
    this.legacyForwardedSlotIds.delete(composite);
    this.turnSeqBySession.delete(composite);
  }
}
