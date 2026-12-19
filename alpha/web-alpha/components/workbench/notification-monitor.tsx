"use client"

// Headless workbench notification observer:
// - Watches live session transitions & `ext["aa/pending_interactions"]` across all connected devices
//   (`approval`, non-blocking silent-by-default `question`, `complete`, `error`)
// - Watches Orches assistant runs for tool confirmation, turn completion, and failures
// - Respects Desktop `mainWindow` focus (including embedded `sideBrowser` WebContentsView)
// - Synchronizes Dock / taskbar / PWA App Badging / tab title unread counts
// - Listens for Service Worker notification-click navigation messages and keeps Web Push subscriptions synced

import { useEffect, useMemo, useRef } from "react"
import { usePathname, useRouter } from "next/navigation"

import { useI18n } from "@/components/i18n-provider"
import { fetchPushPreferences, fetchWebPushVapidKey } from "@/lib/api/control-http"
import {
  consumeRecentOrchesRunInterrupt,
  deliverClientNotification,
  evaluateClientChannelPolicy,
  isSharedActivitySession,
  syncAppBadgeCount,
  type NotificationEventKind,
} from "@/lib/notifications/dispatcher"
import { pushPreferencesToLocalPatch, resolveNotificationPrefs } from "@/lib/notifications/prefs"
import { SessionNotificationObserver } from "@/lib/notifications/session-observer"
import {
  isWebPushSupported,
  subscribeWebPush,
  SW_NAVIGATE_MESSAGE_TYPE,
} from "@/lib/notifications/web-push"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import { clientLabel } from "@/lib/terminal/label"
import { isSharedDevice } from "@/lib/types/v3"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { agentLabel, sessionHref } from "@/lib/workbench/tree"

function normalizeRouteForMatch(raw: string): string {
  const pathOnly = raw.split(/[?#]/, 1)[0] ?? ""
  return pathOnly
    .split("/")
    .map((seg) => {
      try {
        return decodeURIComponent(seg)
      } catch {
        return seg
      }
    })
    .join("/")
}

function routesMatch(currentPath: string, targetRoute: string): boolean {
  if (currentPath === targetRoute) return true
  const normCurrent = normalizeRouteForMatch(currentPath)
  const normTarget = normalizeRouteForMatch(targetRoute)
  return Boolean(normTarget) && normCurrent === normTarget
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

  // Track native Desktop window focus (including when embedded `sideBrowser` WebContentsView has focus).
  const desktopWindowFocusedRef = useRef<boolean | null>(null)
  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge?.notifications) return
    let active = true
    if (bridge.notifications.isWindowFocused) {
      void bridge.notifications
        .isWindowFocused()
        .then((focused) => {
          if (active) desktopWindowFocusedRef.current = Boolean(focused)
        })
        .catch(() => undefined)
    }
    const off = bridge.notifications.onWindowFocusChange?.((focused) => {
      desktopWindowFocusedRef.current = Boolean(focused)
    })
    return () => {
      active = false
      off?.()
    }
  }, [])

  const isWindowActivelyFocused = (): boolean => {
    if (typeof document === "undefined") return false
    if (desktopWindowFocusedRef.current !== null) {
      return document.visibilityState !== "hidden" && desktopWindowFocusedRef.current
    }
    return document.visibilityState === "visible" && document.hasFocus()
  }

  // Hydrate account-wide synced notification preferences once per account+server
  // so category/sound/shared changes made on mobile or another desktop sync here automatically.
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
          const patch = pushPreferencesToLocalPatch(remote)
          if (Object.keys(patch).length > 0) {
            setLocalPrefs(patch)
          }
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

  const observerRef = useRef<SessionNotificationObserver | null>(null)
  const getObserver = () => {
    if (observerRef.current === null) {
      observerRef.current = new SessionNotificationObserver()
    }
    return observerRef.current
  }

  // Mark disconnected devices so reconnect snapshots re-seed states silently without re-popping.
  const prevOnlineDevicesRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const onlineNow = new Set<string>()
    for (const dev of devices) {
      if (dev.presence === "online") onlineNow.add(dev.id)
    }
    for (const prevId of prevOnlineDevicesRef.current) {
      if (!onlineNow.has(prevId)) {
        observerRef.current?.markDeviceDisconnected(prevId)
      }
    }
    prevOnlineDevicesRef.current = onlineNow
  }, [devices])

  // 1) Observe live session transitions & pending interactions across connected devices.
  useEffect(() => {
    if (!ready) return
    const observer = getObserver()
    const alerts = observer.observe(sessions, { accountId })
    if (alerts.length === 0) return

    const focused = isWindowActivelyFocused()
    const currentPath = pathnameRef.current || "/"

    for (const alert of alerts) {
      const { session, kind, eventId, interactionTitle } = alert
      const resolvedAgentName = agentLabel(session.agent)
      const baseSessionTitle = session.title.trim() || resolvedAgentName || session.agent || "Session"
      const cleanInteraction = interactionTitle?.trim() || ""
      const displaySubject =
        (kind === "approval" || kind === "question") && cleanInteraction
          ? `${baseSessionTitle} · ${cleanInteraction}`
          : baseSessionTitle
      const devMeta = deviceMetaById.get(session.device_id)
      const deviceName = devMeta?.name ?? ""
      const bodyParts = [resolvedAgentName || session.agent, deviceName].filter(Boolean)
      const route = sessionHref(session.device_id, session.id)
      const isViewingTarget = routesMatch(currentPath, route)
      const sharedActivity = isSharedActivitySession({
        isSharedDevice: Boolean(devMeta?.shared),
        lastActorRole: session.last_actor_role,
        lastActorUserId: session.last_actor_user_id,
        currentUserId,
      })

      const decision = evaluateClientChannelPolicy({
        prefs,
        kind,
        isWindowFocused: focused,
        isViewingTarget,
        isSharedActivity: sharedActivity,
      })
      if (!decision.showBanner) continue

      const titleKey =
        kind === "approval"
          ? "notifications.event.approvalTitle"
          : kind === "question"
            ? "notifications.event.questionTitle"
            : kind === "error"
              ? "notifications.event.errorTitle"
              : "notifications.event.completeTitle"

      void deliverClientNotification({
        title: t(titleKey, { title: displaySubject }),
        body: bodyParts.join(" · "),
        route,
        kind,
        playSound: decision.playSound,
        ...(eventId ? { eventId } : {}),
        agent: session.agent,
        agentName: resolvedAgentName,
        deviceId: session.device_id,
        deviceColor: devMeta?.color ?? null,
        onNavigate: (dest) => router.push(dest),
      })
    }
  }, [accountId, currentUserId, deviceMetaById, prefs, ready, router, sessions, t])

  // 2) Observe Orches assistant run transitions (pending tool confirm, completion, error).
  const prevOrchesRunsRef = useRef<
    Map<string, { running: boolean; confirmId: string | null; error: string | null }>
  >(new Map())

  useEffect(() => {
    if (!ready) return
    const observer = getObserver()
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
        routesMatch(currentPath, route) || (convId === "__draft__" && currentPath === "/orches")

      const decision = evaluateClientChannelPolicy({
        prefs,
        kind,
        isWindowFocused: focused,
        isViewingTarget,
      })
      if (!decision.showBanner) continue

      const eventId = confirmId ? `orches:${convId}:${confirmId}` : undefined
      const fallbackKey = `orches:${convId}:${kind}:${confirmId ?? ""}`
      if (!observer.claimAlert({ eventId, fallbackKey })) continue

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
        playSound: decision.playSound,
        ...(eventId ? { eventId } : {}),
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

  // 5) Keep an opted-in Web Push subscription synced independently of local live notifications.
  const webPushSyncedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!ready || !prefs.webPushEnabled) return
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
  }, [accountId, clientId, getFreshAccessToken, prefs.webPushEnabled, ready, serverUrl])

  return null
}
