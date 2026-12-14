"use client"

// Headless workbench notification observer:
// - Watches live session transitions across all connected devices (`approval`, `complete`, `error`)
// - Watches Orches assistant runs for tool confirmation, turn completion, and failures
// - Synchronizes Dock / taskbar / PWA App Badging / tab title unread counts
// - Listens for Service Worker notification-click navigation messages and keeps Web Push subscriptions synced

import { useEffect, useMemo, useRef } from "react"
import { usePathname, useRouter } from "next/navigation"

import { useI18n } from "@/components/i18n-provider"
import { fetchPushPreferences, fetchWebPushVapidKey } from "@/lib/api/control-http"
import {
  consumeRecentOrchesRunInterrupt,
  consumeRecentSessionInterrupt,
  deliverClientNotification,
  detectSessionTransition,
  isSharedActivitySession,
  shouldDeliverClientNotification,
  syncAppBadgeCount,
  type NotificationEventKind,
} from "@/lib/notifications/dispatcher"
import { resolveNotificationPrefs } from "@/lib/notifications/prefs"
import {
  isWebPushSupported,
  subscribeWebPush,
  SW_NAVIGATE_MESSAGE_TYPE,
} from "@/lib/notifications/web-push"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { clientLabel } from "@/lib/terminal/label"
import { isSharedDevice, type SessionState } from "@/lib/types/v3"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { agentLabel, sessionHref, sessionKey } from "@/lib/workbench/tree"

const CLIENT_DEDUP_WINDOW_MS = 4_000

function isWindowActivelyFocused(): boolean {
  if (typeof document === "undefined") return false
  return document.visibilityState === "visible" && document.hasFocus()
}

function isSafeRelativeRoute(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  const trimmed = raw.trim()
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false
  if (trimmed.includes("\\") || trimmed.includes("\0")) return false
  return true
}

export function NotificationMonitor() {
  const { t } = useI18n()
  const router = useRouter()
  const pathname = usePathname()
  const {
    ready,
    activeAccount,
    clientIdentity,
    devices,
    preferences,
    sessions,
    getFreshAccessToken,
  } = useWorkbench()
  const { conversations, runsById } = useAssistant()

  const accountId = activeAccount?.accountId ?? null
  const serverUrl = activeAccount?.serverUrl ?? null
  const clientId = clientIdentity?.clientId ?? null
  const currentUserId = activeAccount?.user.id ?? null
  const [localPrefs, setLocalPrefs] = useLocalPrefs(accountId)
  const prefs = useMemo(() => resolveNotificationPrefs(localPrefs), [localPrefs])

  // Hydrate account-wide shared/collaborator notification preference once per account+server
  // so changes made on mobile or another desktop sync here automatically.
  const pushPrefHydratedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!ready || !accountId || !serverUrl) return
    const syncKey = `${accountId}:${serverUrl}`
    if (pushPrefHydratedKeyRef.current === syncKey) return
    pushPrefHydratedKeyRef.current = syncKey
    let cancelled = false
    void (async () => {
      try {
        const token = await getFreshAccessToken()
        const remote = await fetchPushPreferences(serverUrl, token)
        if (!cancelled && remote) {
          setLocalPrefs({ notifySharedActivity: remote.notify_shared_activity })
        }
      } catch {
        if (!cancelled && pushPrefHydratedKeyRef.current === syncKey) {
          pushPrefHydratedKeyRef.current = null
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [accountId, getFreshAccessToken, ready, serverUrl, setLocalPrefs])

  const pathnameRef = useRef(pathname)
  useEffect(() => {
    pathnameRef.current = pathname
  }, [pathname])

  const deviceMetaById = useMemo(() => {
    const map = new Map<string, { name: string; color?: string | null; shared: boolean }>()
    for (const dev of devices) {
      map.set(dev.id, {
        name: dev.name,
        color: dev.color ?? preferences.deviceColors?.[dev.id] ?? null,
        shared: isSharedDevice(dev),
      })
    }
    return map
  }, [devices, preferences.deviceColors])

  // Track last observed session states per account so initial hydration never floods notifications.
  const prevAccountRef = useRef<string | null | undefined>(undefined)
  const sessionStatesRef = useRef<Map<string, SessionState>>(new Map())
  const seededDevicesRef = useRef<Set<string>>(new Set())
  const recentDeliveredRef = useRef<Map<string, number>>(new Map())

  const shouldEmitDeduped = (dedupKey: string): boolean => {
    const now = Date.now()
    const last = recentDeliveredRef.current.get(dedupKey)
    if (last !== undefined && now - last < CLIENT_DEDUP_WINDOW_MS) {
      return false
    }
    recentDeliveredRef.current.set(dedupKey, now)
    if (recentDeliveredRef.current.size > 120) {
      for (const [k, ts] of recentDeliveredRef.current) {
        if (now - ts >= CLIENT_DEDUP_WINDOW_MS) recentDeliveredRef.current.delete(k)
      }
    }
    return true
  }

  // 1) Observe live session transitions across connected devices.
  useEffect(() => {
    if (!ready) return

    // Account switch: clear previous baseline so the newly loaded account hydrates silently.
    if (prevAccountRef.current !== accountId) {
      prevAccountRef.current = accountId
      sessionStatesRef.current.clear()
      seededDevicesRef.current.clear()
    }

    const nextStates = new Map<string, SessionState>()
    const newlySeenDevices = new Set<string>()
    const events: Array<{
      kind: NotificationEventKind
      key: string
      title: string
      body: string
      route: string
      agent: string
      agentName: string
      deviceId: string
      deviceColor: string | null
      isSharedActivity: boolean
    }> = []

    for (const session of sessions) {
      const key = sessionKey(session)
      nextStates.set(key, session.state)

      if (!seededDevicesRef.current.has(session.device_id)) {
        newlySeenDevices.add(session.device_id)
        continue
      }

      const prevState = sessionStatesRef.current.get(key)
      const kind = detectSessionTransition(prevState, session.state)
      if (!kind) continue

      // Never pop a completion/error notification when the turn ended because the user manually clicked Stop.
      if (kind === "complete" || kind === "error") {
        const locallyInterrupted = consumeRecentSessionInterrupt(session.device_id, session.id)
        const remotelyInterrupted = Boolean(session.last_interrupted_at)
        if (locallyInterrupted || remotelyInterrupted) continue
      }

      const resolvedAgentName = agentLabel(session.agent)
      const sessionTitle = session.title.trim() || resolvedAgentName || session.agent || "Session"
      const devMeta = deviceMetaById.get(session.device_id)
      const deviceName = devMeta?.name ?? ""
      const bodyParts = [resolvedAgentName || session.agent, deviceName].filter(Boolean)
      const titleKey =
        kind === "approval"
          ? "notifications.event.approvalTitle"
          : kind === "error"
            ? "notifications.event.errorTitle"
            : "notifications.event.completeTitle"

      events.push({
        kind,
        key,
        title: t(titleKey, { title: sessionTitle }),
        body: bodyParts.join(" · "),
        route: sessionHref(session.device_id, session.id),
        agent: session.agent,
        agentName: resolvedAgentName,
        deviceId: session.device_id,
        deviceColor: devMeta?.color ?? null,
        isSharedActivity: isSharedActivitySession({
          isSharedDevice: Boolean(devMeta?.shared),
          lastActorRole: session.last_actor_role,
          lastActorUserId: session.last_actor_user_id,
          currentUserId,
        }),
      })
    }

    for (const devId of newlySeenDevices) {
      seededDevicesRef.current.add(devId)
    }
    sessionStatesRef.current = nextStates

    if (events.length === 0) return

    const focused = isWindowActivelyFocused()
    const currentPath = pathnameRef.current || "/"

    for (const ev of events) {
      const isViewingTarget = currentPath === ev.route
      if (
        !shouldDeliverClientNotification({
          prefs,
          kind: ev.kind,
          isWindowFocused: focused,
          isViewingTarget,
          isSharedActivity: ev.isSharedActivity,
        })
      ) {
        continue
      }
      if (!shouldEmitDeduped(`session:${ev.key}:${ev.kind}`)) continue
      void deliverClientNotification({
        title: ev.title,
        body: ev.body,
        route: ev.route,
        kind: ev.kind,
        playSound: prefs.sound,
        agent: ev.agent,
        agentName: ev.agentName,
        deviceId: ev.deviceId,
        deviceColor: ev.deviceColor,
        onNavigate: (route) => router.push(route),
      })
    }
  }, [accountId, currentUserId, deviceMetaById, prefs, ready, router, sessions, t])

  // 2) Observe Orches assistant run transitions (pending tool confirm, completion, error).
  const prevOrchesRunsRef = useRef<
    Map<string, { running: boolean; confirmId: string | null; error: string | null }>
  >(new Map())

  useEffect(() => {
    if (!ready) return
    const nextMap = new Map<string, { running: boolean; confirmId: string | null; error: string | null }>()
    const titleById = new Map(conversations.map((c) => [c.id, c.title]))
    const focused = isWindowActivelyFocused()
    const currentPath = pathnameRef.current || "/"

    for (const [convId, run] of Object.entries(runsById)) {
      const confirmId = run.pendingConfirm?.id ?? null
      const error = run.error ?? null
      nextMap.set(convId, { running: run.running, confirmId, error })

      const prev = prevOrchesRunsRef.current.get(convId)
      let kind: NotificationEventKind | null = null
      if (confirmId && prev?.confirmId !== confirmId) {
        kind = "approval"
      } else if (error && prev?.error !== error) {
        kind = "error"
      } else if (prev?.running && !run.running && !error) {
        kind = "complete"
      }
      if (!kind) continue
      if ((kind === "complete" || kind === "error") && consumeRecentOrchesRunInterrupt(convId)) {
        continue
      }

      const route = convId === "__draft__" ? "/orches" : `/orches/${encodeURIComponent(convId)}`
      const isViewingTarget =
        currentPath === route || (convId === "__draft__" && currentPath === "/orches")

      if (
        !shouldDeliverClientNotification({
          prefs,
          kind,
          isWindowFocused: focused,
          isViewingTarget,
        })
      ) {
        continue
      }
      if (!shouldEmitDeduped(`orches:${convId}:${kind}:${confirmId ?? ""}`)) continue

      const convTitle = titleById.get(convId)?.trim() || "Orches"
      const titleKey =
        kind === "approval"
          ? "notifications.event.approvalTitle"
          : kind === "error"
            ? "notifications.event.errorTitle"
            : "notifications.event.completeTitle"

      void deliverClientNotification({
        title: t(titleKey, { title: convTitle }),
        body: t("notifications.event.orchesBody"),
        route,
        kind,
        playSound: prefs.sound,
        isOrches: true,
        onNavigate: (dest) => router.push(dest),
      })
    }

    prevOrchesRunsRef.current = nextMap
  }, [conversations, prefs, ready, router, runsById, t])

  // 3) Sync unread & pending-approval badge count (Dock / taskbar / PWA badge / document.title).
  const badgeCount = useMemo(() => {
    if (!prefs.enabled) return 0
    let count = 0
    for (const s of sessions) {
      if (s.state !== "waiting" && !s.unread) continue
      if (!prefs.notifySharedActivity) {
        const devMeta = deviceMetaById.get(s.device_id)
        if (
          isSharedActivitySession({
            isSharedDevice: Boolean(devMeta?.shared),
            lastActorRole: s.last_actor_role,
            lastActorUserId: s.last_actor_user_id,
            currentUserId,
          })
        ) {
          continue
        }
      }
      count += 1
    }
    for (const run of Object.values(runsById)) {
      if (run.pendingConfirm) count += 1
    }
    return count
  }, [currentUserId, deviceMetaById, prefs.enabled, prefs.notifySharedActivity, runsById, sessions])

  useEffect(() => {
    syncAppBadgeCount(badgeCount)
  }, [badgeCount])

  useEffect(() => {
    return () => {
      syncAppBadgeCount(0)
    }
  }, [])

  // 4) Navigate cleanly in-app when the user clicks a Service Worker Web Push notification.
  useEffect(() => {
    if (isDesktopApp() || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown } | null
      if (data?.type !== SW_NAVIGATE_MESSAGE_TYPE) return
      if (isSafeRelativeRoute(data.url)) {
        router.push(data.url)
      }
    }
    navigator.serviceWorker.addEventListener("message", onMessage)
    return () => {
      navigator.serviceWorker.removeEventListener("message", onMessage)
    }
  }, [router])

  // 5) Keep an opted-in Web Push subscription synced with the active server & account.
  const webPushSyncedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!ready || !prefs.enabled || !prefs.webPushEnabled) return
    if (!serverUrl || !accountId || !clientId || !isWebPushSupported()) return
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return

    const syncKey = `${accountId}:${serverUrl}:${clientId}`
    if (webPushSyncedKeyRef.current === syncKey) return
    webPushSyncedKeyRef.current = syncKey

    let cancelled = false
    void (async () => {
      try {
        const vapid = await fetchWebPushVapidKey(serverUrl)
        if (cancelled || !vapid.enabled || !vapid.public_key) return
        const token = await getFreshAccessToken()
        if (cancelled) return
        await subscribeWebPush({
          serverUrl,
          token,
          clientId,
          label: clientLabel(typeof navigator === "undefined" ? "" : navigator.userAgent),
          vapidPublicKey: vapid.public_key,
        })
      } catch {
        // Silent best-effort resync; Settings › Notifications surfaces explicit errors.
        if (!cancelled && webPushSyncedKeyRef.current === syncKey) {
          webPushSyncedKeyRef.current = null
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [accountId, clientId, getFreshAccessToken, prefs.enabled, prefs.webPushEnabled, ready, serverUrl])

  return null
}
