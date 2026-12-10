"use client"

import {
  deleteWebPushSubscription,
  putWebPushSubscription,
  type WebPushSubscriptionInput,
} from "@/lib/api/control-http"
import { isDesktopApp } from "@/lib/platform/desktop"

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

export async function subscribeWebPush(params: {
  serverUrl: string
  token: string
  clientId: string
  label?: string
  vapidPublicKey: string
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

  await putWebPushSubscription(params.serverUrl, params.token, {
    client_id: params.clientId,
    label: params.label,
    subscription: serialized,
  })
  return subscription
}

export async function unsubscribeWebPush(params: {
  serverUrl: string | null
  token: string | null
  clientId: string | null
}): Promise<void> {
  const existing = await getActiveWebPushSubscription()
  if (existing) {
    await existing.unsubscribe().catch(() => undefined)
  }
  if (params.serverUrl && params.token && params.clientId) {
    await deleteWebPushSubscription(params.serverUrl, params.token, params.clientId).catch(() => undefined)
  }
}
