/**
 * Framework-free session notification observer for `web-v3` (`NotificationMonitor`).
 *
 * Responsibilities:
 * - Silently seeds initial device snapshots, reconnect hydrations, history replays, and forked sessions
 *   so already-existing or inherited interactions NEVER trigger duplicate alerts.
 * - Inspects additive `SessionSummary.pending_interactions` (`ext["aa/pending_interactions"]`) to emit:
 *   - Distinct `"approval"` alerts for consecutive blocking approvals (`eventId = int:<dev>:<sess>:<id>`)
 *   - Silent-by-default `"question"` alerts for non-blocking Agent questions (`blocking === false && role === "question"`)
 * - Falls back cleanly to state-transition `"approval"` (without `eventId`, using 4s legacy cooldown)
 *   for older Connectors that omit `ext["aa/pending_interactions"]`.
 * - Suppresses `"complete"` and `"error"` transitions following manual Stop/Interrupt (`interrupted` /
 *   `last_interrupted_at` / local 15s guard) until the session enters `"running"` again.
 */

import type { SessionState, SessionSummary } from "@/lib/types/v3"
import {
  buildInteractionEventId,
  classifyPendingInteraction,
  detectSessionTransition,
  EventDedupTracker,
  isSessionRecentlyInterrupted,
  type NotificationEventKind,
} from "./dispatcher"

const MAX_SEEN_IDS_PER_DEVICE = 500
const MAX_TRACKED_DEVICES = 128

export type SnapshotObserveSource =
  | "live"
  | "snapshot_hydrate"
  | "history_replay"
  | "fork_inherited"

export interface ObservedSessionAlert {
  kind: NotificationEventKind
  session: SessionSummary
  /** Stable canonical event_id when derived from an interaction (`int:<dev>:<sess>:<id>`), undefined for legacy fallback. */
  eventId?: string
  /** Fallback dedup key when `eventId` is absent. */
  fallbackKey: string
  interactionId?: string
  interactionTitle?: string
  blocking?: boolean
}

export class SessionNotificationObserver {
  private readonly dedup: EventDedupTracker
  private readonly sessionStates = new Map<string, SessionState>()
  private readonly seededDevices = new Set<string>()
  /** Bounded set of seen interaction IDs per device (catches reconnect replays AND forked inheritance). */
  private readonly seenInteractionsByDevice = new Map<string, Set<string>>()
  /** Sessions whose current turn was manually interrupted; cleared once the session runs again. */
  private readonly interruptedSessions = new Set<string>()
  private accountKey: string | null | undefined = undefined

  constructor(opts?: {
    eventIdTtlMs?: number
    legacyWindowMs?: number
    maxEntries?: number
  }) {
    this.dedup = new EventDedupTracker(opts)
  }

  private rememberInteraction(deviceId: string, interactionId: string): void {
    if (!interactionId) return
    let set = this.seenInteractionsByDevice.get(deviceId)
    if (!set) {
      set = new Set<string>()
      if (this.seenInteractionsByDevice.size >= MAX_TRACKED_DEVICES) {
        const oldestDev = this.seenInteractionsByDevice.keys().next().value
        if (oldestDev !== undefined) this.seenInteractionsByDevice.delete(oldestDev)
      }
      this.seenInteractionsByDevice.set(deviceId, set)
    }
    set.add(interactionId)
    if (set.size > MAX_SEEN_IDS_PER_DEVICE) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
  }

  private hasSeenInteraction(deviceId: string, interactionId: string): boolean {
    return this.seenInteractionsByDevice.get(deviceId)?.has(interactionId) === true
  }

  private sessionKey(deviceId: string, sessionId: string): string {
    return `${deviceId}::${sessionId}`
  }

  /** Reset baselines on account switch so the newly loaded account hydrates silently. */
  resetForAccount(accountId: string | null): void {
    if (this.accountKey === accountId) return
    this.accountKey = accountId
    this.sessionStates.clear()
    this.seededDevices.clear()
    this.seenInteractionsByDevice.clear()
    this.interruptedSessions.clear()
    this.dedup.clear()
  }

  /**
   * Mark a device as disconnected so its next snapshot upon reconnect re-seeds states silently
   * (while retaining `seenInteractionsByDevice` so already-handled interactions never re-alert).
   */
  markDeviceDisconnected(deviceId: string): void {
    this.seededDevices.delete(deviceId)
    const prefix = `${deviceId}::`
    for (const key of this.sessionStates.keys()) {
      if (key.startsWith(prefix)) this.sessionStates.delete(key)
    }
  }

  /** Explicitly mark a session's active turn as manually interrupted (suppresses subsequent idle/error alerts). */
  markTurnInterrupted(deviceId: string, sessionId: string): void {
    this.interruptedSessions.add(this.sessionKey(deviceId, sessionId))
  }

  /** Explicitly seed interaction IDs (e.g. from fork inheritance or history replay) without alerting. */
  seedInteractionIds(deviceId: string, interactionIds: Iterable<string>): void {
    for (const id of interactionIds) {
      this.rememberInteraction(deviceId, id)
    }
  }

  /** Claim a non-session alert (e.g. Orches) using the same dedup tracker. */
  claimAlert(params: { eventId?: string | null; fallbackKey: string; nowMs?: number }): boolean {
    return this.dedup.claim(params)
  }

  /**
   * Observe a list of `SessionSummary` snapshots and return deduplicated live alerts to consider
   * delivering via channel policy.
   */
  observe(
    sessions: readonly SessionSummary[],
    opts?: {
      accountId?: string | null
      source?: SnapshotObserveSource
      nowMs?: number
    }
  ): ObservedSessionAlert[] {
    const nowMs = opts?.nowMs ?? Date.now()
    const source: SnapshotObserveSource = opts?.source ?? "live"
    if (opts && "accountId" in opts) {
      this.resetForAccount(opts.accountId ?? null)
    }

    const silentSeedOnly = source !== "live"
    const nextStates = new Map<string, SessionState>()
    const newlySeenDevices = new Set<string>()
    const alerts: ObservedSessionAlert[] = []

    for (const session of sessions) {
      const key = this.sessionKey(session.device_id, session.id)
      nextStates.set(key, session.state)

      const pending = session.pending_interactions ?? []

      // Seed silently on first snapshot per device, reconnect hydration, history replay, or forked inheritance.
      if (silentSeedOnly || !this.seededDevices.has(session.device_id)) {
        newlySeenDevices.add(session.device_id)
        for (const item of pending) {
          this.rememberInteraction(session.device_id, item.id)
        }
        if (session.last_interrupted_at) {
          this.interruptedSessions.add(key)
        }
        continue
      }

      const prevState = this.sessionStates.get(key)

      // New turn started -> clear any prior manual-interrupt suppression for this session.
      if (session.state === "running" && !session.last_interrupted_at) {
        this.interruptedSessions.delete(key)
      }
      if (session.last_interrupted_at) {
        this.interruptedSessions.add(key)
      }

      // 1) Inspect live `ext["aa/pending_interactions"]` first for distinct approvals & non-blocking questions.
      let emittedApprovalFromPending = false
      for (const item of pending) {
        if (this.hasSeenInteraction(session.device_id, item.id)) continue
        this.rememberInteraction(session.device_id, item.id)

        const interactionKind = classifyPendingInteraction(item)
        if (!interactionKind) continue

        const eventId = buildInteractionEventId(session.device_id, session.id, item.id)
        const fallbackKey = `session:${key}:${interactionKind}`
        if (interactionKind === "approval") {
          emittedApprovalFromPending = true
        }
        if (!this.dedup.claim({ eventId, fallbackKey, nowMs })) {
          continue
        }
        alerts.push({
          kind: interactionKind,
          session,
          eventId,
          fallbackKey,
          interactionId: item.id,
          interactionTitle: item.title,
          blocking: item.blocking,
        })
      }

      // 2) Inspect session state transitions (`waiting` legacy fallback, `complete`, `error`).
      const transitionKind = detectSessionTransition(prevState, session.state)
      if (!transitionKind) continue

      if (transitionKind === "approval") {
        // Avoid double-firing when `pending_interactions` already covers this wait state.
        if (emittedApprovalFromPending || pending.some((p) => p.blocking !== false)) {
          continue
        }
        const fallbackKey = `session:${key}:approval`
        if (!this.dedup.claim({ eventId: null, fallbackKey, nowMs })) {
          continue
        }
        alerts.push({
          kind: "approval",
          session,
          fallbackKey,
          blocking: true,
        })
        continue
      }

      // Never fire `complete` or `error` when the turn was manually interrupted.
      if (transitionKind === "complete" || transitionKind === "error") {
        const locallyInterrupted = isSessionRecentlyInterrupted(session.device_id, session.id, nowMs)
        const remotelyInterrupted = Boolean(session.last_interrupted_at)
        const alreadyInterrupted = this.interruptedSessions.has(key)
        if (locallyInterrupted || remotelyInterrupted || alreadyInterrupted) {
          this.interruptedSessions.add(key)
          continue
        }

        const fallbackKey = `session:${key}:${transitionKind}`
        if (!this.dedup.claim({ eventId: null, fallbackKey, nowMs })) {
          continue
        }
        alerts.push({
          kind: transitionKind,
          session,
          fallbackKey,
        })
      }
    }

    for (const devId of newlySeenDevices) {
      this.seededDevices.add(devId)
    }
    this.sessionStates.clear()
    for (const [k, v] of nextStates) {
      this.sessionStates.set(k, v)
    }

    return alerts
  }
}
