"use client"

/**
 * Client-side live notification policy, 15s manual-interrupt noise suppression, shared-activity
 * filtering, cross-platform badge sync (Electron Dock, PWA Badging API, `document.title`), and
 * OS/Web Notification + Web Audio chime dispatch.
 *
 * Invariants:
 * - Manual Stop/Interrupt suppresses the resulting idle completion chime/toast for 15s
 *   (`MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS = 15_000`).
 * - When our Web Audio chime plays, native/browser notifications set `silent: true` to avoid
 *   double audio; missing `lastActorRole`/`lastActorUserId` from older Connectors (<= beta.7)
 *   on owned devices treats `isSharedActivitySession` as `false` for backward compatibility.
 *
 * Gotchas:
 * - `formatDocumentTitleWithBadge` strips prior `(\d+\+?) ` prefixes so counts never stack;
 *   Desktop skips mutating `document.title`; unit tests must call `resetInterruptedTrackersForTests()`.
 */

import { getDesktopBridge } from "@/lib/platform/desktop"
import type { SessionState } from "@/lib/types/v3"
import { renderNotificationIconDataUrl } from "./notification-icon"
import type { NotificationPrefs } from "./prefs"
import { playNotificationChime } from "./sound"

export type NotificationEventKind = "approval" | "complete" | "error"

const MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS = 15_000
const recentSessionInterrupts = new Map<string, number>()
const recentOrchesInterrupts = new Map<string, number>()

function sessionInterruptKey(deviceId: string, sessionId: string): string {
  return `${deviceId}::${sessionId}`
}

function pruneMap(map: Map<string, number>, now: number): void {
  if (map.size <= 100) return
  for (const [k, ts] of map) {
    if (now - ts >= MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS) map.delete(k)
  }
}

/** Remember that the user manually clicked Stop/Interrupt on an agent session so its idle transition stays silent. */
export function markSessionInterrupted(deviceId: string, sessionId: string, now = Date.now()): void {
  recentSessionInterrupts.set(sessionInterruptKey(deviceId, sessionId), now)
  pruneMap(recentSessionInterrupts, now)
}

export function clearSessionInterrupted(deviceId: string, sessionId: string): void {
  recentSessionInterrupts.delete(sessionInterruptKey(deviceId, sessionId))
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

/** Remember that the user manually stopped an Orches run so its completion transition stays silent. */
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

/** Decide whether a client-side notification (OS popup / chime) should fire for an event. */
export function shouldDeliverClientNotification(params: {
  prefs: NotificationPrefs
  kind: NotificationEventKind
  isWindowFocused: boolean
  isViewingTarget: boolean
  isSharedActivity?: boolean
}): boolean {
  const { prefs, kind, isWindowFocused, isViewingTarget, isSharedActivity } = params
  if (!prefs.enabled) return false
  if (isSharedActivity && !prefs.notifySharedActivity) return false
  if (kind === "approval" && !prefs.onApproval) return false
  if (kind === "complete" && !prefs.onComplete) return false
  if (kind === "error" && !prefs.onError) return false
  if (prefs.onlyWhenBackground && isWindowFocused && isViewingTarget) return false
  return true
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
  agent?: string | null
  agentName?: string | null
  deviceId?: string | null
  deviceColor?: string | null
  isOrches?: boolean
  onNavigate?: (route: string) => void
}): Promise<{ shown: boolean; sounded: boolean }> {
  const { title, body, route, kind, playSound, agent, agentName, deviceId, deviceColor, isOrches, onNavigate } = params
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
        // Avoid double sound when our custom Web Audio chime already played.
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
        tag: route ? `aa:${kind}:${route}` : `aa:${kind}`,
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
