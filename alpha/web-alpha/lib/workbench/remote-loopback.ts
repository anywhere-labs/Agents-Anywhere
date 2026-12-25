// Helpers for intercepting loopback (`localhost` / `127.0.0.1` / `[::1]`) links clicked
// inside a remote device's conversation or Markdown preview and offering private port forwarding.

import { fetchServerHealth, type ServerHealthResponse } from "@/lib/api/control-http"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { PreviewInfo } from "@/lib/mesh/device-tunnel"
import { extractLoopbackPort } from "@/lib/workbench/side-browser-url"

export interface RemoteLoopbackLink {
  url: string
  host: string
  port: number
}

/**
 * Return parsed loopback info when a clicked URL points to a local port on a *remote* online device
 * with an active cloud account (otherwise `null` so the caller opens the URL normally).
 */
export function matchRemoteLoopbackLink(params: {
  url: string
  isLocalDevice: boolean
  deviceOnline: boolean
  signedIn: boolean
  hasTunnel: boolean
}): RemoteLoopbackLink | null {
  if (params.isLocalDevice || !params.deviceOnline || !params.signedIn || !params.hasTunnel) {
    return null
  }
  const parsed = extractLoopbackPort(params.url)
  if (!parsed) return null
  return { url: params.url, host: parsed.host, port: parsed.port }
}

/**
 * Combine a port preview's public/private base URL with the pathname, query, and hash from the
 * originally clicked loopback URL (e.g. `http://localhost:3000/dashboard?tab=1#top`).
 */
export function mergePreviewUrlWithSourcePath(previewUrl: string, sourceUrl: string): {
  displayUrl: string
  nextPath: string
} {
  try {
    const base = new URL(previewUrl)
    const src = new URL(sourceUrl)
    const nextPath = `${src.pathname || "/"}${src.search}${src.hash}`
    return {
      displayUrl: new URL(nextPath, base.origin).toString(),
      nextPath,
    }
  } catch {
    return { displayUrl: previewUrl, nextPath: "/" }
  }
}

/** Find a reusable non-closed, non-error preview already forwarding `port` on the device. */
export function findActivePreviewForPort(
  previews: readonly PreviewInfo[],
  port: number
): PreviewInfo | null {
  for (const p of previews) {
    if (p.local_port === port && p.status !== "closed" && p.status !== "error") {
      return p
    }
  }
  return null
}

/** True when a control-plane / Connector error explicitly says Port Previews are disabled on this server. */
export function isPreviewsUnavailableError(err: unknown): boolean {
  const info = inspectRpcError(err)
  if (
    info.code === "previews_unavailable" ||
    info.reason === "previews_unavailable" ||
    info.code === "unimplemented" ||
    info.code === "method_not_found"
  ) {
    return true
  }
  return /previews?_unavailable|port previews are not enabled|previews.*not enabled|frp.*not configured/i.test(
    info.message
  )
}

// Per-server-origin cache of whether `/healthz` advertised `previews_enabled`.
// `true` = explicitly enabled; `false` = explicitly disabled (or `openPreview` returned previews_unavailable);
// `null` = older server without `previews_enabled` field (optimistically allow probing via `listPreviews`).
const serverPreviewsCache = new Map<string, boolean | null>()

function normalizeServerKey(serverUrl: string): string {
  return serverUrl.trim().replace(/\/+$/, "")
}

export function markServerPreviewsUnavailable(serverUrl: string | null | undefined): void {
  if (!serverUrl) return
  serverPreviewsCache.set(normalizeServerKey(serverUrl), false)
}

export function resetServerPreviewsCache(): void {
  serverPreviewsCache.clear()
}

/**
 * Probe `${serverUrl}/healthz` once per origin (via `control-http` so Desktop allowlist and
 * Mobile Embed `aa.native/3` `http.request` transports work seamlessly) to check whether the
 * server has Port Previews enabled.
 * Returns:
 * - `false` when the server explicitly reports `previews_enabled: false` (skip the port-forward prompt);
 * - `true` when explicitly enabled or when an older server omits the field (caller falls back gracefully on RPC error).
 */
export async function checkServerPreviewsAvailable(
  serverUrl: string | null | undefined,
  healthFetcher: (serverUrl: string, signal?: AbortSignal) => Promise<ServerHealthResponse> = fetchServerHealth
): Promise<boolean> {
  if (!serverUrl || !serverUrl.trim()) return false
  const key = normalizeServerKey(serverUrl)
  if (serverPreviewsCache.has(key)) {
    return serverPreviewsCache.get(key) !== false
  }
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    try {
      const data = await healthFetcher(key, controller.signal)
      if (typeof data?.previews_enabled === "boolean") {
        serverPreviewsCache.set(key, data.previews_enabled)
        return data.previews_enabled
      }
      serverPreviewsCache.set(key, null)
      return true
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // Transient network error: don't cache permanently so later clicks can still retry.
    return true
  }
}
