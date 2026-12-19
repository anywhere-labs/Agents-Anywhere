"use client"

/**
 * Client-side live notification policy, canonical event_id formatting & bounded deduplication,
 * 15s manual-interrupt noise suppression, shared-activity filtering, cross-platform badge sync
 * (Electron Dock, PWA Badging API, `document.title`), and OS/Web Notification + Web Audio chime dispatch.
 *
 * Contract SSOT: `contracts/aa-v3/notifications-and-live-activity.json`.
 *
 * Invariants:
 * - Viewing the target conversation in a focused foreground window ALWAYS suppresses banners & sound
 *   (regardless of `onlyWhenBackground`); viewing a different conversation in foreground honors
 *   `onlyWhenBackground`.
 * - Non-blocking Agent questions (`kind === "question"`) are silent by default unless `questionSound`
 *   is explicitly enabled and are never treated as blocking approvals.
 * - Distinct `eventId`s (e.g. consecutive approvals 2s apart) fire immediately with zero 4s cooldown
 *   collapse, while identical `eventId` retries are deduplicated within a bounded 10-minute TTL.
 *   Legacy events without `eventId` preserve the 4s time-window fallback.
 * - Cross-channel tag alignment: both live Web `Notification` and `public/sw.js` Web Push use
 *   `aa-ev-${eventId}` when `eventId` is present so the browser replaces/deduplicates them seamlessly.
 * - Manual Stop/Interrupt suppresses the resulting idle/error completion chime/toast for 15s
 *   (`MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS = 15_000`).
 */

import { IncrementalSha256 } from "@/lib/crypto/sha256"
import { getDesktopBridge } from "@/lib/platform/desktop"
import type { PendingInteractionSummary, PushEventType, SessionState } from "@/lib/types/v3"
import { renderNotificationIconDataUrl } from "./notification-icon"
import type { NotificationPrefs } from "./prefs"
import { playNotificationChime } from "./sound"

export type NotificationEventKind = "approval" | "question" | "complete" | "error"

export const CANONICAL_PUSH_EVENT_TYPES: readonly PushEventType[] = [
  "started",
  "progress",
  "approval",
  "question",
  "activity",
  "error",
  "interrupted",
] as const

export const LIVE_ACTIVITY_ONLY_EVENTS: ReadonlySet<PushEventType> = new Set<PushEventType>([
  "started",
  "progress",
  "interrupted",
])

export const EVENT_ID_DEDUP_TTL_MS = 10 * 60_000
export const EVENT_ID_DEDUP_MAX_ENTRIES = 500
export const LEGACY_CLIENT_DEDUP_WINDOW_MS = 4_000
const MAX_WIRE_EVENT_ID_LENGTH = 128

const MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS = 15_000
const recentSessionInterrupts = new Map<string, number>()
const recentOrchesInterrupts = new Map<string, number>()

const utf8Encoder = new TextEncoder()

function sha256HexSync(value: string): string {
  return new IncrementalSha256().update(utf8Encoder.encode(value)).digestHex()
}

function compactEventIdIfNeeded(prefix: "int" | "turn", raw: string): string {
  if (raw.length <= MAX_WIRE_EVENT_ID_LENGTH) return raw
  return `${prefix}:h:${sha256HexSync(raw).slice(0, 32)}`
}

/** Build the canonical stable `event_id` for an interaction (`int:<device_id>:<session_id>:<interaction_id>`). */
export function buildInteractionEventId(
  deviceId: string,
  sessionId: string,
  interactionId: string
): string {
  return compactEventIdIfNeeded("int", `int:${deviceId}:${sessionId}:${interactionId}`)
}

/** Build the canonical stable `event_id` for a turn event (`turn:<device_id>:<session_id>:<turn_key>:<event_type>`). */
export function buildTurnEventId(
  deviceId: string,
  sessionId: string,
  turnKey: string | number,
  eventType: PushEventType
): string {
  return compactEventIdIfNeeded("turn", `turn:${deviceId}:${sessionId}:${turnKey}:${eventType}`)
}

/**
 * Compute the canonical E2EE opaque `event_id` (`enc:<sha256_24>`) matching
 * `contracts/aa-v3/notifications-and-live-activity.json`.
 */
export function buildEncryptedEventId(deviceSalt: string, rawEventId: string): string {
  return `enc:${sha256HexSync(`${deviceSalt}:${rawEventId}`).slice(0, 24)}`
}

/**
 * Cross-channel Notification `tag` aligned 1:1 with `server-v3` Web Push and `public/sw.js`:
 * `aa-ev-${eventId}` when `eventId` is present; falls back to route/kind tag for legacy events.
 */
export function buildNotificationTag(params: {
  eventId?: string | null
  kind: NotificationEventKind
  route?: string | null
}): string {
  const cleanId = typeof params.eventId === "string" ? params.eventId.trim() : ""
  if (cleanId) {
    return `aa-ev-${cleanId}`
  }
  return params.route ? `aa:${params.kind}:${params.route}` : `aa:${params.kind}`
}

/** Map canonical 7-type push event to client alert kind (`null` for live-activity-only events). */
export function canonicalEventTypeToClientKind(eventType: PushEventType): NotificationEventKind | null {
  switch (eventType) {
    case "approval":
      return "approval"
    case "question":
      return "question"
    case "activity":
      return "complete"
    case "error":
      return "error"
    case "started":
    case "progress":
    case "interrupted":
      return null
  }
}

/**
 * Classify a live `PendingInteractionSummary` from `ext["aa/pending_interactions"]`:
 * - `blocking === false && role === "question"` -> `"question"` (non-blocking, silent by default)
 * - `blocking !== false` -> `"approval"` (blocking permission / blocking question / plan confirmation)
 * - Other non-blocking interactions -> `null` (informational only; no popup)
 */
export function classifyPendingInteraction(
  interaction: Pick<PendingInteractionSummary, "role" | "blocking">
): "approval" | "question" | null {
  if (interaction.blocking === false) {
    return interaction.role === "question" ? "question" : null
  }
  return "approval"
}

export const E2EE_PUSH_TITLE = "Agents Anywhere"
export const E2EE_LIVE_ACTIVITY_TITLE = "已加密"
export const E2EE_GENERIC_ALERTS: Readonly<Record<PushEventType, string>> = {
  started: "加密设备有新动态，请打开客户端查看。",
  progress: "加密设备有新动态，请打开客户端查看。",
  approval: "您有一条待处理的审批请求，请打开客户端查看。",
  question: "您有一条待查看的 Agent 提问，请打开客户端查看。",
  activity: "加密设备有新动态，请打开客户端查看。",
  error: "加密设备有状态提醒，请打开客户端查看。",
  interrupted: "加密设备有新动态，请打开客户端查看。",
}

/**
 * Reconstruct a zero-plaintext cloud notification notice for an E2EE device from fixed constants,
 * strictly matching `contracts/aa-v3/notifications-and-live-activity.json#e2ee_redaction`.
 */
export function buildRedactedEncryptedNotice(params: {
  deviceId: string
  eventType: PushEventType
  deviceSalt: string
  rawEventId?: string | null
}): {
  title: string
  body: string
  liveActivityTitle: string
  eventId?: string
  deepLinkScope: "device"
  url: string
} {
  const eventId = params.rawEventId
    ? buildEncryptedEventId(params.deviceSalt, params.rawEventId)
    : undefined
  return {
    title: E2EE_PUSH_TITLE,
    body: E2EE_GENERIC_ALERTS[params.eventType],
    liveActivityTitle: E2EE_LIVE_ACTIVITY_TITLE,
    ...(eventId ? { eventId } : {}),
    deepLinkScope: "device",
    url: `/devices/${encodeURIComponent(params.deviceId)}`,
  }
}

/**
 * Bounded event deduplicator supporting both stable `event_id` dedup (TTL 5–15 min, distinct IDs
 * fire immediately with no cooldown collapse) and legacy time-window fallback (default 4s) when
 * `event_id` is absent.
 */
export class EventDedupTracker {
  private readonly byEventId = new Map<string, number>()
  private readonly byFallbackKey = new Map<string, number>()
  private readonly eventIdTtlMs: number
  private readonly legacyWindowMs: number
  private readonly maxEntries: number

  constructor(opts?: {
    eventIdTtlMs?: number
    legacyWindowMs?: number
    maxEntries?: number
  }) {
    this.eventIdTtlMs = Math.max(0, opts?.eventIdTtlMs ?? EVENT_ID_DEDUP_TTL_MS)
    this.legacyWindowMs = Math.max(0, opts?.legacyWindowMs ?? LEGACY_CLIENT_DEDUP_WINDOW_MS)
    this.maxEntries = Math.max(1, opts?.maxEntries ?? EVENT_ID_DEDUP_MAX_ENTRIES)
  }

  /**
   * Claim delivery right for an event. Returns `true` if it should be delivered, `false` if duplicate.
   */
  claim(params: {
    eventId?: string | null
    fallbackKey: string
    nowMs?: number
  }): boolean {
    const now = params.nowMs ?? Date.now()
    const cleanId = typeof params.eventId === "string" ? params.eventId.trim() : ""

    if (cleanId) {
      if (this.eventIdTtlMs > 0) {
        const prev = this.byEventId.get(cleanId)
        if (prev !== undefined && now - prev < this.eventIdTtlMs) {
          return false
        }
        this.byEventId.delete(cleanId)
        this.byEventId.set(cleanId, now)
        this.prune(this.byEventId, this.eventIdTtlMs, now)
      }
      return true
    }

    if (this.legacyWindowMs > 0) {
      const prev = this.byFallbackKey.get(params.fallbackKey)
      if (prev !== undefined && now - prev < this.legacyWindowMs) {
        return false
      }
      this.byFallbackKey.delete(params.fallbackKey)
      this.byFallbackKey.set(params.fallbackKey, now)
      this.prune(this.byFallbackKey, this.legacyWindowMs, now)
    }
    return true
  }

  clear(): void {
    this.byEventId.clear()
    this.byFallbackKey.clear()
  }

  private prune(map: Map<string, number>, ttlMs: number, now: number): void {
    if (map.size <= this.maxEntries) return
    for (const [k, ts] of map) {
      if (now - ts >= ttlMs) map.delete(k)
    }
    while (map.size > this.maxEntries) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }
}

function sessionInterruptKey(deviceId: string, sessionId: string): string {
  return `${deviceId}::${sessionId}`
}

function pruneMap(map: Map<string, number>, now: number): void {
  if (map.size <= 100) return
  for (const [k, ts] of map) {
    if (now - ts >= MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS) map.delete(k)
  }
}

/** Remember that the user manually clicked Stop/Interrupt on an agent session so its idle/error transition stays silent. */
export function markSessionInterrupted(deviceId: string, sessionId: string, now = Date.now()): void {
  recentSessionInterrupts.set(sessionInterruptKey(deviceId, sessionId), now)
  pruneMap(recentSessionInterrupts, now)
}

export function clearSessionInterrupted(deviceId: string, sessionId: string): void {
  recentSessionInterrupts.delete(sessionInterruptKey(deviceId, sessionId))
}

/** Non-consuming check for whether a session is inside the 15s manual-interrupt suppression window. */
export function isSessionRecentlyInterrupted(
  deviceId: string,
  sessionId: string,
  now = Date.now()
): boolean {
  const key = sessionInterruptKey(deviceId, sessionId)
  const ts = recentSessionInterrupts.get(key)
  if (ts === undefined) return false
  if (now - ts >= MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS) {
    recentSessionInterrupts.delete(key)
    return false
  }
  return true
}

export function consumeRecentSessionInterrupt(
  deviceId: string,
  sessionId: string,
  now = Date.now()
): boolean {
  const key = sessionInterruptKey(deviceId, sessionId)
  const ts = recentSessionInterrupts.get(key)
  if (ts === undefined) return false
  recentSessionInterrupts.delete(key)
  return now - ts < MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS
}

/** Remember that the user manually stopped an Orches run so its completion/error transition stays silent. */
export function markOrchesRunInterrupted(conversationId: string, now = Date.now()): void {
  recentOrchesInterrupts.set(conversationId, now)
  pruneMap(recentOrchesInterrupts, now)
}

export function clearOrchesRunInterrupted(conversationId: string): void {
  recentOrchesInterrupts.delete(conversationId)
}

export function consumeRecentOrchesRunInterrupt(conversationId: string, now = Date.now()): boolean {
  const ts = recentOrchesInterrupts.get(conversationId)
  if (ts === undefined) return false
  recentOrchesInterrupts.delete(conversationId)
  return now - ts < MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS
}

export function resetInterruptedTrackersForTests(): void {
  recentSessionInterrupts.clear()
  recentOrchesInterrupts.clear()
}

/**
 * Returns true when a session belongs to shared or collaborator activity:
 * - The session lives on a device shared with the current user (`isSharedDevice`).
 * - A collaborator triggered the latest turn on one of the user's own devices
 *   (`lastActorRole === "collaborator"`, or a distinct `lastActorUserId`).
 *
 * Backward compatibility: older Connectors (<= beta.7) omit `lastActorRole` and
 * `lastActorUserId`; on owned devices those stay `false` so existing notifications continue working.
 */
export function isSharedActivitySession(params: {
  isSharedDevice: boolean
  lastActorRole?: "owner" | "collaborator" | null
  lastActorUserId?: string | null
  currentUserId?: string | null
}): boolean {
  if (params.isSharedDevice) return true
  if (params.lastActorRole === "collaborator") return true
  if (
    params.lastActorUserId &&
    params.currentUserId &&
    params.lastActorUserId !== params.currentUserId
  ) {
    return true
  }
  return false
}

/** Detect a user-notifiable live transition between two observed states of the same session. */
export function detectSessionTransition(
  prevState: SessionState | undefined,
  nextState: SessionState
): NotificationEventKind | null {
  if (prevState === nextState) return null
  if (nextState === "waiting") return "approval"
  if (nextState === "error") return "error"
  if ((prevState === "running" || prevState === "waiting") && nextState === "idle") {
    return "complete"
  }
  return null
}

/** Decide whether sound should play for a delivered client notification. Non-blocking questions are silent by default. */
export function shouldPlaySoundForEvent(kind: NotificationEventKind, prefs: NotificationPrefs): boolean {
  if (!prefs.sound) return false
  if (kind === "question") return prefs.questionSound === true
  return true
}

export interface ClientChannelPolicyResult {
  showBanner: boolean
  playSound: boolean
  allowSilentStatusUpdate: boolean
}

/**
 * Evaluate the canonical foreground/background & category notification policy matching
 * `contracts/aa-v3/notifications-and-live-activity.json#channel_policy_vectors`:
 * - Viewing the target conversation in a focused foreground window ALWAYS suppresses banners & sound.
 * - Viewing a DIFFERENT conversation in a focused foreground window honors `prefs.onlyWhenBackground`.
 * - Non-blocking `"question"` events are silent by default unless `prefs.questionSound` is explicitly enabled.
 * - Silent status updates (e.g. sidebar badges / timeline state) remain allowed.
 */
export function evaluateClientChannelPolicy(params: {
  prefs: NotificationPrefs
  kind: NotificationEventKind
  isWindowFocused: boolean
  isViewingTarget: boolean
  isSharedActivity?: boolean
}): ClientChannelPolicyResult {
  const { prefs, kind, isWindowFocused, isViewingTarget, isSharedActivity } = params
  const suppress: ClientChannelPolicyResult = {
    showBanner: false,
    playSound: false,
    allowSilentStatusUpdate: true,
  }
  if (!prefs.enabled) return suppress
  if (isSharedActivity && !prefs.notifySharedActivity) return suppress
  if (kind === "approval" && !prefs.onApproval) return suppress
  if (kind === "question" && !prefs.onQuestion) return suppress
  if (kind === "complete" && !prefs.onComplete) return suppress
  if (kind === "error" && !prefs.onError) return suppress

  // Foreground same-conversation: always suppress OS/browser popup (in-conversation controls only).
  if (isWindowFocused && isViewingTarget) return suppress
  // Foreground different-conversation: honor `onlyWhenBackground`.
  if (isWindowFocused && prefs.onlyWhenBackground) return suppress

  return {
    showBanner: true,
    playSound: shouldPlaySoundForEvent(kind, prefs),
    allowSilentStatusUpdate: true,
  }
}

/** Decide whether a client-side notification (OS popup / chime) should fire for an event. */
export function shouldDeliverClientNotification(params: {
  prefs: NotificationPrefs
  kind: NotificationEventKind
  isWindowFocused: boolean
  isViewingTarget: boolean
  isSharedActivity?: boolean
}): boolean {
  return evaluateClientChannelPolicy(params).showBanner
}

const BADGE_TITLE_PREFIX_RE = /^\(\d+\+?\)\s+/

/** Prefix or clear an unread count on `document.title` without stacking multiple prefixes. */
export function formatDocumentTitleWithBadge(baseTitle: string, count: number): string {
  const stripped = baseTitle.replace(BADGE_TITLE_PREFIX_RE, "")
  if (!Number.isFinite(count) || count <= 0) return stripped
  const label = count > 99 ? "99+" : String(Math.floor(count))
  return `(${label}) ${stripped}`
}

/** Sync unread/waiting badge count across Desktop Dock/taskbar, PWA App Badging API, and browser tab title. */
export function syncAppBadgeCount(count: number): void {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.min(999, Math.floor(count))) : 0

  const bridge = getDesktopBridge()
  if (bridge?.notifications?.setBadge) {
    void bridge.notifications.setBadge(safeCount).catch(() => undefined)
  }

  if (typeof navigator !== "undefined") {
    const nav = navigator as Navigator & {
      setAppBadge?: (contents?: number) => Promise<void>
      clearAppBadge?: () => Promise<void>
    }
    if (safeCount > 0 && typeof nav.setAppBadge === "function") {
      void nav.setAppBadge(safeCount).catch(() => undefined)
    } else if (safeCount === 0 && typeof nav.clearAppBadge === "function") {
      void nav.clearAppBadge().catch(() => undefined)
    }
  }

  if (typeof document !== "undefined" && !bridge) {
    const nextTitle = formatDocumentTitleWithBadge(document.title || "Agents Anywhere", safeCount)
    if (document.title !== nextTitle) {
      document.title = nextTitle
    }
  }
}

export async function deliverClientNotification(params: {
  title: string
  body?: string
  route?: string
  kind: NotificationEventKind
  playSound: boolean
  eventId?: string
  tag?: string
  agent?: string | null
  agentName?: string | null
  deviceId?: string | null
  deviceColor?: string | null
  isOrches?: boolean
  onNavigate?: (route: string) => void
}): Promise<{ shown: boolean; sounded: boolean }> {
  const {
    title,
    body,
    route,
    kind,
    playSound,
    eventId,
    tag,
    agent,
    agentName,
    deviceId,
    deviceColor,
    isOrches,
    onNavigate,
  } = params
  const resolvedTag = tag?.trim() || buildNotificationTag({ eventId, kind, route })
  const cleanEventId = eventId?.trim() || undefined

  let sounded = false
  if (playSound) {
    sounded = await playNotificationChime(kind)
  }

  const iconDataUrl = await renderNotificationIconDataUrl({
    agent,
    agentName,
    deviceId,
    deviceColor,
    isOrches,
  })

  const bridge = getDesktopBridge()
  if (bridge?.notifications?.show) {
    const shown = await bridge.notifications
      .show({
        title,
        ...(body ? { body } : {}),
        ...(route ? { route } : {}),
        ...(iconDataUrl ? { iconDataUrl } : {}),
        tag: resolvedTag,
        ...(cleanEventId ? { eventId: cleanEventId } : {}),
        // Avoid double sound when our custom Web Audio chime already played, and keep silent events muted.
        silent: sounded || !playSound,
        urgent: kind === "approval" || kind === "error",
      })
      .catch(() => false)
    return { shown, sounded }
  }

  if (typeof window !== "undefined" && typeof Notification !== "undefined" && Notification.permission === "granted") {
    try {
      const note = new Notification(title, {
        body: body ?? "",
        icon: iconDataUrl ?? "/icon-192.png",
        tag: resolvedTag,
        silent: sounded || !playSound,
      })
      note.onclick = () => {
        window.focus()
        note.close()
        if (route && onNavigate) onNavigate(route)
      }
      return { shown: true, sounded }
    } catch {
      return { shown: false, sounded }
    }
  }

  return { shown: false, sounded }
}
