import type { Context } from "cordis";
import type { AapHandler, Interaction, WatchEvent } from "@anywhere-labs/aap";

export const DEFAULT_APPROVAL_FALLBACK_DELAY_MS = 40;
const MAX_KNOWN_INTERACTION_SESSIONS = 500;
const MAX_KNOWN_IDS_PER_SESSION = 500;

export interface PendingInteractionSummary {
  id: string;
  role: string;
  blocking: boolean;
  title: string;
  created_at: string;
}

export interface InteractionNotification {
  eventType: "approval" | "question";
  interaction: Interaction;
  summary: PendingInteractionSummary;
}

/**
 * Classifies a live AAP `Interaction` into the canonical notification event type:
 * - `blocking === false && role === "question"` -> `"question"` (non-blocking agent question)
 * - `blocking !== false` -> `"approval"` (blocking permission / blocking question / blocking plan review)
 * - Other non-blocking interactions -> `null` (informational only; no push alert).
 */
export function classifyInteractionEvent(interaction: Pick<Interaction, "role" | "blocking">): "approval" | "question" | null {
  if (interaction.blocking === false) {
    return interaction.role === "question" ? "question" : null;
  }
  return "approval";
}

export function toPendingInteractionSummary(interaction: Interaction): PendingInteractionSummary {
  return {
    id: interaction.id,
    role: interaction.role,
    blocking: interaction.blocking !== false,
    title: interaction.title,
    created_at: interaction.created_at,
  };
}

function pendingSignature(list: readonly PendingInteractionSummary[]): string {
  return JSON.stringify(list);
}

interface TrackedSession {
  agentId: string;
  abort: AbortController;
  disposeEffect?: (() => void) | undefined;
  hydrated: boolean;
  endedEmpty: boolean;
  approvalEmittedForWait: boolean;
  fallbackTimer: NodeJS.Timeout | null;
}

export interface SessionInteractionWatcherOptions {
  /** Optional Cordis `Context`: binds tracked session streams & fallback timers to the Cordis Fiber tree. */
  cordis?: Context;
  /** Returns true when `interactionId` already has a persisted resolution receipt on `composite`. */
  isResolved: (composite: string, interactionId: string) => boolean;
  /** Invoked for each brand-new live interaction (never on snapshot hydration, replay, or forked inheritance). */
  onInteraction: (composite: string, notif: InteractionNotification) => void;
  /** Invoked whenever `ext["aa/pending_interactions"]` changes for a session. */
  onPendingChanged: (composite: string, pending: readonly PendingInteractionSummary[]) => void;
  /** Invoked when a legacy adapter transitions to `waiting_interaction` without emitting `interactions_upsert`. */
  onFallbackApproval?: (composite: string) => void;
  /** Grace window (ms) waiting for `interactions_upsert` on a live stream before falling back to status-based approval. */
  fallbackDelayMs?: number;
  log?: (level: "debug" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

/**
 * Hub-internal watcher for active sessions' live `interactions` streams.
 *
 * - Never counts as a client watcher (does not affect `activeWatchers`, unread state, or idle sleep).
 * - Seeds `seenInteractionIds` from initial `snapshot` frames (and forked parent sessions) without alerting.
 * - Emits distinct notifications for consecutive blocking approvals AND non-blocking questions.
 * - Maintains `PendingInteractionSummary[]` for `Session.ext["aa/pending_interactions"]`.
 */
export class SessionInteractionWatcher {
  private readonly cordis: Context | undefined;
  private readonly isResolved: (composite: string, interactionId: string) => boolean;
  private readonly onInteraction: (composite: string, notif: InteractionNotification) => void;
  private readonly onPendingChanged: (composite: string, pending: readonly PendingInteractionSummary[]) => void;
  private readonly onFallbackApproval?: (composite: string) => void;
  private readonly fallbackDelayMs: number;
  private readonly log?: (level: "debug" | "warn", message: string, fields?: Record<string, unknown>) => void;

  private readonly tracked = new Map<string, TrackedSession>();
  private readonly externalWatchers = new Set<string>();
  private readonly externalApprovalEmitted = new Set<string>();
  private readonly externalFallbackTimers = new Map<string, NodeJS.Timeout>();
  private readonly seenIds = new Map<string, Set<string>>();
  private readonly pendingBySession = new Map<string, PendingInteractionSummary[]>();

  constructor(options: SessionInteractionWatcherOptions) {
    this.cordis = options.cordis;
    this.isResolved = options.isResolved;
    this.onInteraction = options.onInteraction;
    this.onPendingChanged = options.onPendingChanged;
    this.onFallbackApproval = options.onFallbackApproval;
    this.fallbackDelayMs = Math.max(0, options.fallbackDelayMs ?? DEFAULT_APPROVAL_FALLBACK_DELAY_MS);
    this.log = options.log;
    if (this.cordis && !this.cordis.fiber.isDisposed) {
      this.cordis.fiber.effect(() => {
        return () => {
          this.dispose();
        };
      }, "interaction-watcher");
    }
  }

  private seenSetOf(composite: string): Set<string> {
    let set = this.seenIds.get(composite);
    if (set) return set;
    set = new Set<string>();
    if (this.seenIds.size >= MAX_KNOWN_INTERACTION_SESSIONS) {
      const oldest = this.seenIds.keys().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    this.seenIds.set(composite, set);
    return set;
  }

  private rememberSeenId(composite: string, id: string): void {
    const set = this.seenSetOf(composite);
    set.add(id);
    if (set.size > MAX_KNOWN_IDS_PER_SESSION) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  seedKnownInteractions(composite: string, ids: Iterable<string>): void {
    for (const id of ids) {
      if (id) this.rememberSeenId(composite, id);
    }
  }

  getKnownInteractionIds(composite: string): ReadonlySet<string> {
    return this.seenIds.get(composite) ?? new Set<string>();
  }

  getPending(composite: string): readonly PendingInteractionSummary[] {
    return this.pendingBySession.get(composite) ?? [];
  }

  track(composite: string, agentId: string, childSessionId: string, handler: AapHandler): void {
    if (this.tracked.has(composite)) return;
    const ac = new AbortController();
    const entry: TrackedSession = {
      agentId,
      abort: ac,
      hydrated: false,
      endedEmpty: false,
      approvalEmittedForWait: false,
      fallbackTimer: null,
    };
    this.tracked.set(composite, entry);
    if (this.cordis && !this.cordis.fiber.isDisposed) {
      entry.disposeEffect = this.cordis.fiber.effect(() => {
        return () => {
          if (this.tracked.get(composite) === entry) {
            this.tracked.delete(composite);
          }
          if (entry.fallbackTimer) {
            clearTimeout(entry.fallbackTimer);
            entry.fallbackTimer = null;
          }
          entry.abort.abort();
        };
      }, `interaction-watcher(${composite})`);
    }

    void (async () => {
      let yieldedAny = false;
      try {
        for await (const ev of handler.watchSession(
          { session_id: childSessionId, max_turns: 0, include_commands: false },
          { signal: ac.signal },
        )) {
          if (ac.signal.aborted || this.tracked.get(composite) !== entry) return;
          yieldedAny = true;
          this.observeWatchEvent(composite, ev);
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          this.log?.("debug", "interaction watch ended", {
            agent_id: agentId,
            session_id: composite,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (!yieldedAny) {
          entry.endedEmpty = true;
        }
        if (entry.fallbackTimer && !ac.signal.aborted && !entry.approvalEmittedForWait) {
          clearTimeout(entry.fallbackTimer);
          entry.fallbackTimer = null;
          entry.approvalEmittedForWait = true;
          this.emitFallbackSafe(composite);
        }
        if (this.tracked.get(composite) === entry) {
          if (entry.fallbackTimer) clearTimeout(entry.fallbackTimer);
          entry.fallbackTimer = null;
          this.tracked.delete(composite);
          const detach = entry.disposeEffect;
          entry.disposeEffect = undefined;
          detach?.();
        }
      }
    })();
  }

  /**
   * Ingests `snapshot` / `interactions_upsert` from either the hub-internal watcher OR a user `watchSession`.
   * Hydration (`snapshot`) seeds `seenIds` and updates `pending` WITHOUT firing notifications.
   */
  observeWatchEvent(composite: string, ev: WatchEvent): void {
    const entry = this.tracked.get(composite);
    if (ev.type === "snapshot") {
      if (entry) entry.hydrated = true;
      const active: PendingInteractionSummary[] = [];
      for (const interaction of ev.snapshot.interactions) {
        this.rememberSeenId(composite, interaction.id);
        if (!this.isResolved(composite, interaction.id)) {
          active.push(toPendingInteractionSummary(interaction));
        }
      }
      this.setPending(composite, active);
      return;
    }

    if (ev.type === "interactions_upsert") {
      if (entry) entry.hydrated = true;
      const seen = this.seenSetOf(composite);
      const active: PendingInteractionSummary[] = [];
      const toNotify: InteractionNotification[] = [];

      for (const interaction of ev.interactions) {
        if (this.isResolved(composite, interaction.id)) {
          this.rememberSeenId(composite, interaction.id);
          continue;
        }
        const summary = toPendingInteractionSummary(interaction);
        active.push(summary);
        if (seen.has(interaction.id)) continue;
        this.rememberSeenId(composite, interaction.id);
        const eventType = classifyInteractionEvent(interaction);
        if (eventType) {
          toNotify.push({ eventType, interaction, summary });
        }
      }

      this.setPending(composite, active);

      for (const notif of toNotify) {
        if (notif.eventType === "approval") {
          if (entry) {
            entry.approvalEmittedForWait = true;
            if (entry.fallbackTimer) {
              clearTimeout(entry.fallbackTimer);
              entry.fallbackTimer = null;
            }
          }
          if (this.externalWatchers.has(composite)) {
            this.externalApprovalEmitted.add(composite);
            const extTimer = this.externalFallbackTimers.get(composite);
            if (extTimer) {
              clearTimeout(extTimer);
              this.externalFallbackTimers.delete(composite);
            }
          }
        }
        this.emitInteractionSafe(composite, notif);
      }
    }
  }

  setExternalWatchActive(composite: string, active: boolean): void {
    if (active) {
      this.externalWatchers.add(composite);
      this.untrack(composite);
    } else {
      this.externalWatchers.delete(composite);
      this.externalApprovalEmitted.delete(composite);
      const extTimer = this.externalFallbackTimers.get(composite);
      if (extTimer) {
        clearTimeout(extTimer);
        this.externalFallbackTimers.delete(composite);
      }
    }
  }

  /**
   * Called when `session_upsert` transitions into `waiting_interaction`.
   * Coordinates with `interactions_upsert` so rich interaction notifications fire once and legacy
   * adapters without `interactions_upsert` still emit a fallback `approval` notification.
   */
  onWaitingInteractionStatus(composite: string): void {
    if (this.externalWatchers.has(composite)) {
      if (this.externalApprovalEmitted.has(composite) || this.externalFallbackTimers.has(composite)) {
        return;
      }
      if (this.fallbackDelayMs <= 0) {
        this.externalApprovalEmitted.add(composite);
        this.emitFallbackSafe(composite);
        return;
      }
      const timer = setTimeout(() => {
        this.externalFallbackTimers.delete(composite);
        if (!this.externalWatchers.has(composite) || this.externalApprovalEmitted.has(composite)) return;
        this.externalApprovalEmitted.add(composite);
        this.emitFallbackSafe(composite);
      }, this.fallbackDelayMs);
      this.externalFallbackTimers.set(composite, timer);
      return;
    }
    const entry = this.tracked.get(composite);
    if (!entry || entry.endedEmpty) {
      this.emitFallbackSafe(composite);
      return;
    }
    if (entry.approvalEmittedForWait) {
      return;
    }
    if (entry.fallbackTimer) {
      return;
    }
    if (this.fallbackDelayMs <= 0) {
      entry.approvalEmittedForWait = true;
      this.emitFallbackSafe(composite);
      return;
    }
    entry.fallbackTimer = setTimeout(() => {
      entry.fallbackTimer = null;
      if (entry.abort.signal.aborted || this.tracked.get(composite) !== entry) return;
      if (entry.approvalEmittedForWait) return;
      entry.approvalEmittedForWait = true;
      this.emitFallbackSafe(composite);
    }, this.fallbackDelayMs);
  }

  /** Called when a session transitions back from `waiting_interaction` to `running` within the same turn. */
  onResumedRunning(composite: string): void {
    this.externalApprovalEmitted.delete(composite);
    const extTimer = this.externalFallbackTimers.get(composite);
    if (extTimer) {
      clearTimeout(extTimer);
      this.externalFallbackTimers.delete(composite);
    }
    const entry = this.tracked.get(composite);
    if (!entry) return;
    entry.approvalEmittedForWait = false;
    if (entry.fallbackTimer) {
      clearTimeout(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
  }

  markResolved(composite: string, interactionId: string): void {
    this.rememberSeenId(composite, interactionId);
    const current = this.pendingBySession.get(composite);
    if (!current || current.length === 0) return;
    const next = current.filter((item) => item.id !== interactionId);
    if (next.length !== current.length) {
      this.setPending(composite, next);
    }
  }

  clearSession(composite: string): void {
    this.untrack(composite);
    if (this.pendingBySession.has(composite)) {
      this.pendingBySession.delete(composite);
      this.emitPendingChangedSafe(composite, []);
    }
  }

  removeSession(composite: string): void {
    this.clearSession(composite);
    this.seenIds.delete(composite);
  }

  untrack(composite: string): void {
    const entry = this.tracked.get(composite);
    if (!entry) return;
    this.tracked.delete(composite);
    if (entry.fallbackTimer) {
      clearTimeout(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
    entry.abort.abort();
    const detach = entry.disposeEffect;
    entry.disposeEffect = undefined;
    detach?.();
  }

  untrackAgent(agentId: string): void {
    for (const [composite, entry] of [...this.tracked.entries()]) {
      if (entry.agentId === agentId) {
        this.untrack(composite);
      }
    }
  }

  dispose(): void {
    for (const composite of [...this.tracked.keys()]) {
      this.untrack(composite);
    }
    for (const timer of this.externalFallbackTimers.values()) {
      clearTimeout(timer);
    }
    this.externalFallbackTimers.clear();
    this.externalWatchers.clear();
    this.externalApprovalEmitted.clear();
    this.pendingBySession.clear();
  }

  private setPending(composite: string, next: PendingInteractionSummary[]): void {
    const prev = this.pendingBySession.get(composite) ?? [];
    if (pendingSignature(prev) === pendingSignature(next)) return;
    if (next.length === 0) {
      this.pendingBySession.delete(composite);
    } else {
      this.pendingBySession.set(composite, next);
    }
    this.emitPendingChangedSafe(composite, next);
  }

  private emitInteractionSafe(composite: string, notif: InteractionNotification): void {
    try {
      this.onInteraction(composite, notif);
    } catch {
      // Interaction notification hooks must never disrupt the session hub.
    }
  }

  private emitPendingChangedSafe(composite: string, pending: readonly PendingInteractionSummary[]): void {
    try {
      this.onPendingChanged(composite, pending);
    } catch {
      // Pending summary hooks must never disrupt the session hub.
    }
  }

  private emitFallbackSafe(composite: string): void {
    if (!this.onFallbackApproval) return;
    try {
      this.onFallbackApproval(composite);
    } catch {
      // Fallback approval hooks must never disrupt the session hub.
    }
  }
}
