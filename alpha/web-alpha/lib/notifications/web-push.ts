"use client"

import {
  deleteWebPushSubscription,
  normalizeServerUrl,
  putWebPushSubscription,
  type WebPushSubscriptionInput,
} from "@/lib/api/control-http"
import {
  authorizeWebPushBinding,
  clearAllWebPushBindings,
  hasRemainingAccountWithWebPush,
  revokeWebPushBindings,
} from "@/lib/notifications/web-push-auth"
import { isDesktopApp } from "@/lib/platform/desktop"
import { vault } from "@/lib/storage/idb"

export const SERVICE_WORKER_URL = "/sw.js"
export const SW_NAVIGATE_MESSAGE_TYPE = "aa-notification-navigate"

export type BrowserNotificationPermission = "default" | "granted" | "denied" | "unsupported"

export function getBrowserNotificationPermission(): BrowserNotificationPermission {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported"
  }
  return Notification.permission
}

export async function requestBrowserNotificationPermission(): Promise<BrowserNotificationPermission> {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported"
  }
  try {
    return await Notification.requestPermission()
  } catch {
    return Notification.permission
  }
}

export function isWebPushSupported(): boolean {
  if (typeof window === "undefined" || isDesktopApp()) return false
  return (
    window.isSecureContext === true &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  )
}

export function isIosSafariNotStandalone(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false
  const ua = navigator.userAgent || ""
  const isIos = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  if (!isIos) return false
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  return !standalone
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const cleaned = base64String.trim()
  const padding = "=".repeat((4 - (cleaned.length % 4)) % 4)
  const base64 = (cleaned + padding).replace(/-/g, "+").replace(/_/g, "/")
  const raw = atob(base64)
  const buffer = new ArrayBuffer(raw.length)
  const output = new Uint8Array(buffer)
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i)
  }
  return output
}

function serializeSubscription(sub: PushSubscription): WebPushSubscriptionInput | null {
  const json = typeof sub.toJSON === "function" ? sub.toJSON() : null
  const endpoint = json?.endpoint ?? sub.endpoint
  const p256dh = json?.keys?.p256dh
  const auth = json?.keys?.auth
  if (!endpoint || !p256dh || !auth) return null
  return {
    endpoint,
    keys: { p256dh, auth },
  }
}

export async function registerNotificationServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!isWebPushSupported()) return null
  const existing = await navigator.serviceWorker.getRegistration("/")
  if (existing) return existing
  const registration = await navigator.serviceWorker.register(SERVICE_WORKER_URL, {
    scope: "/",
  })
  return registration
}

export async function getActiveWebPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null
  try {
    const reg = await navigator.serviceWorker.getRegistration("/")
    if (!reg) return null
    return await reg.pushManager.getSubscription()
  } catch {
    return null
  }
}

async function resolveWebPushAccountMeta(params: {
  serverUrl: string
  token: string
  accountId?: string | null
  userId?: string | null
}): Promise<{ accountId: string | null; userId: string | null; trackedInVault: boolean }> {
  const explicitAccountId = params.accountId?.trim() || null
  const explicitUserId = params.userId?.trim() || null
  const normalizedServer = normalizeServerUrl(params.serverUrl)
  const storedAccounts = await vault.listAccounts().catch(() => [])

  if (explicitAccountId) {
    const matched = storedAccounts.find((a) => a.accountId === explicitAccountId) ?? null
    const inferredUserId =
      explicitUserId ||
      matched?.user?.id?.trim() ||
      (explicitAccountId.includes("::") ? explicitAccountId.split("::").slice(1).join("::") : null)
    return {
      accountId: explicitAccountId,
      userId: inferredUserId || null,
      trackedInVault: Boolean(matched),
    }
  }

  const activeId = await vault.getActiveAccountId().catch(() => null)
  const active = activeId ? storedAccounts.find((a) => a.accountId === activeId) ?? null : null
  const candidate =
    (active && normalizeServerUrl(active.serverUrl) === normalizedServer ? active : null) ??
    storedAccounts.find(
      (a) => normalizeServerUrl(a.serverUrl) === normalizedServer && a.accessToken === params.token
    ) ??
    storedAccounts.find((a) => normalizeServerUrl(a.serverUrl) === normalizedServer) ??
    active

  if (!candidate) {
    return {
      accountId: null,
      userId: explicitUserId,
      trackedInVault: false,
    }
  }
  return {
    accountId: candidate.accountId,
    userId: explicitUserId || candidate.user?.id?.trim() || null,
    trackedInVault: true,
  }
}

export async function subscribeWebPush(params: {
  serverUrl: string
  token: string
  clientId: string
  label?: string
  vapidPublicKey: string
  accountId?: string | null
  userId?: string | null
}): Promise<PushSubscription> {
  if (!isWebPushSupported()) {
    throw new Error("Web Push is not supported in this browser context")
  }
  const perm =
    Notification.permission === "granted"
      ? "granted"
      : await requestBrowserNotificationPermission()
  if (perm !== "granted") {
    throw new Error("Notification permission was not granted")
  }

  const reg = await registerNotificationServiceWorker()
  if (!reg) {
    throw new Error("Could not register notification service worker")
  }
  await navigator.serviceWorker.ready

  let subscription = await reg.pushManager.getSubscription()
  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(params.vapidPublicKey),
    })
  }

  const serialized = serializeSubscription(subscription)
  if (!serialized) {
    throw new Error("Browser PushSubscription is missing encryption keys")
  }

  const meta = await resolveWebPushAccountMeta({
    serverUrl: params.serverUrl,
    token: params.token,
    accountId: params.accountId,
    userId: params.userId,
  })

  const res = await putWebPushSubscription(params.serverUrl, params.token, {
    client_id: params.clientId,
    label: params.label,
    subscription: serialized,
  })

  // Guard against sign-out racing with an in-flight Web Push registration: if the account was
  // removed from the vault while `PUT /push/subscription` was in flight, immediately undo it.
  if (meta.trackedInVault && meta.accountId) {
    const currentAccounts = await vault.listAccounts().catch(() => [])
    const stillSignedIn = currentAccounts.some((a) => a.accountId === meta.accountId)
    if (!stillSignedIn) {
      const revoked = await revokeWebPushBindings([meta.accountId]).catch(() => ({
        removed: [],
        remaining: [],
      }))
      if (
        !hasRemainingAccountWithWebPush({
          remainingAccounts: currentAccounts,
          remainingBindings: revoked.remaining,
        })
      ) {
        await subscription.unsubscribe().catch(() => undefined)
      }
      await deleteWebPushSubscription(params.serverUrl, params.token, params.clientId, {
        subscriptionVersion: res.subscription_version ?? null,
      }).catch(() => undefined)
      return subscription
    }
  }

  if (meta.accountId && meta.userId) {
    await authorizeWebPushBinding({
      accountId: meta.accountId,
      userId: meta.userId,
      serverUrl: normalizeServerUrl(params.serverUrl),
      clientId: params.clientId,
      endpoint: serialized.endpoint,
      subscriptionVersion: res.subscription_version ?? null,
    }).catch(() => undefined)
  }

  return subscription
}

export async function unsubscribeWebPush(params: {
  serverUrl: string | null
  token: string | null
  clientId: string | null
  accountId?: string | null
  remainingAccounts?: ReadonlyArray<{ accountId: string }>
}): Promise<void> {
  let capturedVersion: string | null = null
  let keepBrowserPush = false

  if (params.accountId) {
    const { removed, remaining } = await revokeWebPushBindings([params.accountId]).catch(() => ({
      removed: [],
      remaining: [],
    }))
    capturedVersion = removed[0]?.subscriptionVersion ?? null
    if (params.remainingAccounts) {
      keepBrowserPush = hasRemainingAccountWithWebPush({
        remainingAccounts: params.remainingAccounts,
        remainingBindings: remaining,
      })
    } else {
      keepBrowserPush = remaining.length > 0
    }
  } else {
    const { removed } = await clearAllWebPushBindings().catch(() => ({ removed: [] }))
    capturedVersion = removed[0]?.subscriptionVersion ?? null
  }

  if (!keepBrowserPush) {
    const existing = await getActiveWebPushSubscription()
    if (existing) {
      await existing.unsubscribe().catch(() => undefined)
    }
  }
  if (params.serverUrl && params.token && params.clientId) {
    await deleteWebPushSubscription(params.serverUrl, params.token, params.clientId, {
      subscriptionVersion: capturedVersion,
    }).catch(() => undefined)
  }
}
