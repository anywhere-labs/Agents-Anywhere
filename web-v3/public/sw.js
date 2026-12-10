/* Agents Anywhere v3 Service Worker — offline Web Push delivery & notification click navigation.
 *
 * Intentionally does NOT register a `fetch` handler so Next.js static assets, API calls, and app
 * updates are never trapped behind a stale cache.
 */

self.addEventListener("install", () => {
  self.skipWaiting()
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})

function safeRelativeUrl(raw) {
  if (typeof raw !== "string") return "/"
  const trimmed = raw.trim()
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//")) return "/"
  if (trimmed.includes("\\") || trimmed.includes("\0")) return "/"
  return trimmed
}

self.addEventListener("push", (event) => {
  let payload = {
    title: "Agents Anywhere",
    body: "",
    event_type: "activity",
    url: "/",
    tag: "aa-notification",
    encrypted: false,
  }

  if (event.data) {
    try {
      const parsed = event.data.json()
      if (parsed && typeof parsed === "object") {
        payload = { ...payload, ...parsed }
      }
    } catch {
      try {
        const text = event.data.text()
        if (text) payload.body = text
      } catch {
        // Ignore unreadable push body and show generic title.
      }
    }
  }

  const targetUrl = safeRelativeUrl(payload.url)
  const eventType = typeof payload.event_type === "string" ? payload.event_type : "activity"
  const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : "Agents Anywhere"
  const body = typeof payload.body === "string" ? payload.body.trim() : ""
  const tag = typeof payload.tag === "string" && payload.tag.trim() ? payload.tag.trim() : `aa-${eventType}`

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      })

      // Suppress duplicate OS push when a focused visible tab is already open on the target view.
      const focusedSameView = windowClients.some((client) => {
        if (!client.focused || client.visibilityState !== "visible") return false
        try {
          const clientPath = new URL(client.url).pathname
          if (targetUrl === "/") return true
          return clientPath === targetUrl
        } catch {
          return false
        }
      })
      if (focusedSameView) return

      await self.registration.showNotification(title, {
        body,
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        tag,
        renotify: eventType === "approval" || eventType === "error",
        requireInteraction: eventType === "approval",
        data: {
          url: targetUrl,
          event_type: eventType,
        },
      })
    })()
  )
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  const targetUrl = safeRelativeUrl(event.notification?.data?.url)

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      })

      for (const client of windowClients) {
        try {
          if ("focus" in client) {
            await client.focus()
          }
          client.postMessage({ type: "aa-notification-navigate", url: targetUrl })
          return
        } catch {
          // Fall through to try next client or open a new window.
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl)
      }
    })()
  )
})
