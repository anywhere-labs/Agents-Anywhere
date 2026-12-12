"use client"

import { getDesktopBridge } from "@/lib/platform/desktop"
import type { SessionState } from "@/lib/types/v3"
import { renderNotificationIconDataUrl } from "./notification-icon"
import type { NotificationPrefs } from "./prefs"
import { playNotificationChime } from "./sound"

export type NotificationEventKind = "approval" | "complete" | "error"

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
}): boolean {
  const { prefs, kind, isWindowFocused, isViewingTarget } = params
  if (!prefs.enabled) return false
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
