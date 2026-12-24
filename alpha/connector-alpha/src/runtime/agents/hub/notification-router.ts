import type { AapHandler, Session, WatchEvent } from "@anywhere-labs/aap";

import type { CallerRole } from "../../../common/caller.js";
import type { StateDb } from "../../../storage/state-db.js";
import {
  SessionInteractionWatcher,
  type InteractionNotification,
  type PendingInteractionSummary,
} from "../session-interaction-watcher.js";
import {
  SessionProgressWatcher,
  type ChecklistProgressSnapshot,
} from "../session-progress-watcher.js";
import type { AgentRuntime, SessionNotificationEvent, SessionPushEventType } from "./types.js";

export interface HubNotificationRouterOptions {
  stateDb: StateDb;
  now: () => number;
  progressPushThrottleMs?: number;
  onSessionNotification?: (event: SessionNotificationEvent) => void;
  agentName: (agentId: string) => string;
  lookupLiveChildSession: (composite: string) => { rt: AgentRuntime; s: Session } | null;
  getSessionWatcherCount: (composite: string) => number;
  resolveSessionActor: (composite: string) => { role: CallerRole; userId?: string } | undefined;
  hasResolvedInteraction: (composite: string, interactionId: string) => boolean;
  getResolvedInteractions: (composite: string) => ReadonlySet<string>;
  getIndexedInteractionIds: (composite: string) => Iterable<string>;
  broadcastSession: (agentId: string, child: Session) => void;
  log: (level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;
}

/**
 * Coordinates live session push notifications, checklist progress tracking, pending-interaction watching,
 * forked-interaction dedup seeding, turn sequencing, and 15s manual-interrupt suppression across the hub.
 */
export class HubNotificationRouter {
  private readonly stateDb: StateDb;
  private readonly now: () => number;
  private readonly onSessionNotification: ((event: SessionNotificationEvent) => void) | undefined;
  private readonly agentName: (agentId: string) => string;
  private readonly lookupLiveChildSession: (composite: string) => { rt: AgentRuntime; s: Session } | null;
  private readonly getSessionWatcherCount: (composite: string) => number;
  private readonly resolveSessionActor: (composite: string) => { role: CallerRole; userId?: string } | undefined;
  private readonly getResolvedInteractions: (composite: string) => ReadonlySet<string>;
  private readonly getIndexedInteractionIds: (composite: string) => Iterable<string>;
  private readonly broadcastSession: (agentId: string, child: Session) => void;

  private readonly progressWatcher: SessionProgressWatcher;
  private readonly interactionWatcher: SessionInteractionWatcher;
  private readonly turnSeqBySession = new Map<string, number>();
  private readonly recentlyInterrupted = new Map<string, number>();
  private readonly lastInterruptedAtBySession = new Map<string, string>();

  constructor(options: HubNotificationRouterOptions) {
    this.stateDb = options.stateDb;
    this.now = options.now;
    this.onSessionNotification = options.onSessionNotification;
    this.agentName = options.agentName;
    this.lookupLiveChildSession = options.lookupLiveChildSession;
    this.getSessionWatcherCount = options.getSessionWatcherCount;
    this.resolveSessionActor = options.resolveSessionActor;
    this.getResolvedInteractions = options.getResolvedInteractions;
    this.getIndexedInteractionIds = options.getIndexedInteractionIds;
    this.broadcastSession = options.broadcastSession;

    this.progressWatcher = new SessionProgressWatcher({
      ...(options.progressPushThrottleMs !== undefined ? { throttleMs: options.progressPushThrottleMs } : {}),
      now: this.now,
      onProgress: (composite, progress) => this.handleChecklistProgress(composite, progress),
      log: options.log,
    });
    this.interactionWatcher = new SessionInteractionWatcher({
      isResolved: (composite, interactionId) => options.hasResolvedInteraction(composite, interactionId),
      onInteraction: (composite, notif) => this.handleLiveInteraction(composite, notif),
      onPendingChanged: (composite) => this.handlePendingInteractionsChanged(composite),
      onFallbackApproval: (composite) => this.handleFallbackApproval(composite),
      log: options.log,
    });
  }

  get hasSink(): boolean {
    return this.onSessionNotification !== undefined;
  }

  dispose(): void {
    this.progressWatcher.dispose();
    this.interactionWatcher.dispose();
  }

  untrackAgent(agentId: string): void {
    this.progressWatcher.untrackAgent(agentId);
    this.interactionWatcher.untrackAgent(agentId);
  }

  removeSession(composite: string): void {
    this.progressWatcher.untrack(composite);
    this.interactionWatcher.removeSession(composite);
    this.turnSeqBySession.delete(composite);
    this.recentlyInterrupted.delete(composite);
    this.lastInterruptedAtBySession.delete(composite);
  }

  getLastInterruptedAt(composite: string): string | undefined {
    return this.lastInterruptedAtBySession.get(composite);
  }

  getPendingInteractions(composite: string): readonly PendingInteractionSummary[] {
    return this.interactionWatcher.getPending(composite);
  }

  observeWatchEvent(composite: string, ev: WatchEvent): void {
    this.interactionWatcher.observeWatchEvent(composite, ev);
  }

  setExternalWatchActive(composite: string, active: boolean): void {
    this.interactionWatcher.setExternalWatchActive(composite, active);
  }

  trackInteractions(composite: string, agentId: string, childId: string, handler: AapHandler): void {
    this.interactionWatcher.track(composite, agentId, childId, handler);
  }

  markInteractionResolved(composite: string, interactionId: string): void {
    this.interactionWatcher.markResolved(composite, interactionId);
  }

  markInterrupted(composite: string): void {
    this.progressWatcher.untrack(composite);
    const nowMs = this.now();
    this.recentlyInterrupted.set(composite, nowMs);
    this.lastInterruptedAtBySession.delete(composite);
    this.lastInterruptedAtBySession.set(composite, new Date(nowMs).toISOString());
    if (this.lastInterruptedAtBySession.size > 500) {
      const oldest = this.lastInterruptedAtBySession.keys().next().value;
      if (oldest !== undefined) this.lastInterruptedAtBySession.delete(oldest);
    }
  }

  clearInterruptGuard(composite: string): void {
    this.recentlyInterrupted.delete(composite);
    this.lastInterruptedAtBySession.delete(composite);
  }

  seedForkedInteractionHistory(agentId: string, childId: string, forkedFromChildId?: string): void {
    const parentChildId = forkedFromChildId ?? this.stateDb.getNativeForkParent(agentId, childId);
    if (!parentChildId) return;
    const childComposite = `${agentId}:${childId}`;
    const parentComposite = `${agentId}:${parentChildId}`;
    const parentIds = new Set<string>(this.interactionWatcher.getKnownInteractionIds(parentComposite));
    for (const id of this.getIndexedInteractionIds(parentComposite)) parentIds.add(id);
    for (const id of this.getResolvedInteractions(parentComposite)) parentIds.add(id);
    if (parentIds.size > 0) {
      this.interactionWatcher.seedKnownInteractions(childComposite, parentIds);
    }
  }

  /**
   * Processes a live child session update's notification & watcher lifecycle transitions.
   * Returns `{ wasActive, isActive, wasRecentlyInterrupted }` so the hub can update unread/refresh state cleanly.
   */
  onSessionStateUpdate(
    rt: AgentRuntime,
    before: Session | undefined,
    after: Session,
    opts?: { fromSnapshot?: boolean },
  ): { wasActive: boolean; isActive: boolean; wasRecentlyInterrupted: boolean } {
    const composite = `${rt.id}:${after.id}`;
    this.seedForkedInteractionHistory(rt.id, after.id, after.forked_from?.session_id);
    const wasActive = before?.status === "running" || before?.status === "waiting_interaction";
    const isActive = after.status === "running" || after.status === "waiting_interaction";

    if (isActive) {
      if (this.onSessionNotification && rt.process.handler) {
        if (this.getSessionWatcherCount(composite) === 0) {
          this.interactionWatcher.track(composite, rt.id, after.id, rt.process.handler);
        }
        this.progressWatcher.track(composite, rt.id, after.id, rt.process.handler, {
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
        this.emitSessionNotification(rt, after, "started", {
          turnKey: String(turnSeq),
          eventId: `turn:${composite}:${turnSeq}:started`,
        });
      }
    } else if (after.status === "running" && before?.status === "waiting_interaction") {
      this.interactionWatcher.onResumedRunning(composite);
    }

    const interruptedAt = this.recentlyInterrupted.get(composite);
    const wasRecentlyInterrupted = interruptedAt !== undefined && this.now() - interruptedAt < 15_000;
    if (wasActive && !isActive && interruptedAt !== undefined) {
      this.recentlyInterrupted.delete(composite);
    }

    return { wasActive, isActive, wasRecentlyInterrupted };
  }

  emitPostPersistTransitions(
    rt: AgentRuntime,
    before: Session | undefined,
    after: Session,
    transition: { wasActive: boolean; isActive: boolean; wasRecentlyInterrupted: boolean },
    opts?: { fromSnapshot?: boolean },
  ): void {
    if (opts?.fromSnapshot) return;
    const composite = `${rt.id}:${after.id}`;
    const turnSeq = this.turnSeqOf(composite);
    if (after.status === "waiting_interaction" && before?.status !== "waiting_interaction") {
      this.interactionWatcher.onWaitingInteractionStatus(composite);
    } else if (transition.wasActive && !transition.isActive && transition.wasRecentlyInterrupted) {
      // Cross-device manual interrupt: silently dismiss iOS Live Activity without sending alert banners.
      this.emitSessionNotification(rt, after, "interrupted", {
        turnKey: String(turnSeq),
        eventId: `turn:${composite}:${turnSeq}:interrupted`,
      });
    } else if (after.status === "error" && before?.status !== "error") {
      if (!transition.wasRecentlyInterrupted) {
        this.emitSessionNotification(rt, after, "error", {
          turnKey: String(turnSeq),
          eventId: `turn:${composite}:${turnSeq}:error`,
        });
      }
    } else if (transition.wasActive && after.status === "idle") {
      if (!transition.wasRecentlyInterrupted) {
        this.emitSessionNotification(rt, after, "activity", {
          turnKey: String(turnSeq),
          eventId: `turn:${composite}:${turnSeq}:activity`,
        });
      }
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
    const composite = `${rt.id}:${s.id}`;
    const agentName = rt.lastDescriptor?.title?.trim() || this.agentName(rt.id);
    const title = s.title?.trim() || agentName;
    const activeWatchers = this.getSessionWatcherCount(composite);
    const actor = this.resolveSessionActor(composite);
    const turnKey = extra?.turnKey ?? String(this.turnSeqOf(composite));
    const eventId =
      extra?.eventId ?? (eventType === "progress" ? undefined : `turn:${composite}:${turnKey}:${eventType}`);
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
}
