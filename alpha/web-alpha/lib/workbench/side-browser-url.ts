/**
 * Pure URL normalization and loopback inspection helpers for the Side Browser
 * (shared across Desktop native WebContentsView and Web iframe modes).
 */

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"])
const PORT_SHORTHAND_RE = /^:(\d{1,5})(\/.*)?$/u
const HOST_PORT_RE =
  /^(localhost|127\.0\.0\.1|\[::1\]|(?:\d{1,3}\.){3}\d{1,3})(:\d{1,5})?(\/.*)?$/iu
const DOMAIN_LIKE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?(\/.*)?$/iu
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/iu

export function normalizeSideBrowserUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error("URL must not be empty")
  }
  if (trimmed === "about:blank") return "about:blank"

  let candidate = trimmed
  const portMatch = PORT_SHORTHAND_RE.exec(trimmed)
  if (portMatch) {
    const port = Number(portMatch[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port: ${portMatch[1]}`)
    }
    candidate = `http://127.0.0.1:${port}${portMatch[2] ?? ""}`
  } else if (HOST_PORT_RE.test(trimmed)) {
    candidate = `http://${trimmed}`
  } else if (!SCHEME_RE.test(trimmed)) {
    if (DOMAIN_LIKE_RE.test(trimmed)) {
      candidate = `https://${trimmed}`
    } else {
      throw new Error("Enter a valid http(s) URL, domain, or :port")
    }
  }

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`)
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Protocol ${parsed.protocol} is not allowed in the side browser`)
  }
  if (!parsed.hostname) {
    throw new Error(`URL must include a hostname: ${trimmed}`)
  }
  return parsed.toString()
}

export function extractLoopbackPort(url: string): { host: string; port: number } | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    const host = parsed.hostname.toLowerCase()
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]" && host !== "::1") {
      return null
    }
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "https:"
        ? 443
        : 80
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host: "127.0.0.1", port }
  } catch {
    return null
  }
}

export function displayBrowserHost(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

const EPHEMERAL_PREVIEW_AUTH_PARAMS = ["aa_preview_code", "aa_preview_token", "_aa_auth"]

/**
 * Sanitize a browser URL before persisting or syncing it across devices:
 * - Only `http:` / `https:` URLs are synced (`about:blank` or invalid strings return `undefined`).
 * - Strips single-use preview auth query parameters (`aa_preview_code`, `aa_preview_token`, `_aa_auth`).
 * - Unwraps transient `/__aa/auth?code=...&next=...` gateway redirects back to the clean destination path.
 */
export function stripEphemeralPreviewAuth(raw: string | undefined | null): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed === "about:blank") return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    if (parsed.pathname === "/__aa/auth") {
      const nextParam = parsed.searchParams.get("next")
      const cleanNext = nextParam && nextParam.startsWith("/") ? nextParam : "/"
      return new URL(cleanNext, parsed.origin).toString()
    }
    for (const key of EPHEMERAL_PREVIEW_AUTH_PARAMS) {
      parsed.searchParams.delete(key)
    }
    return parsed.toString()
  } catch {
    return undefined
  }
}

/**
 * Combine an active FRP preview origin (`https://<sub.preview...>`) with the pathname, query,
 * and hash from a synced loopback (or preview) URL so remote clients land on the exact route.
 */
export function buildPreviewUrlWithPath(
  previewBaseUrl: string,
  sourceUrl?: string | null
): { displayUrl: string; nextPath: string } {
  let nextPath = "/"
  if (sourceUrl) {
    try {
      const parsed = new URL(sourceUrl)
      const combined = `${parsed.pathname || "/"}${parsed.search}${parsed.hash}`
      if (combined.startsWith("/") && !combined.startsWith("/__aa/auth")) {
        nextPath = combined
      }
    } catch {
      // Fall back to "/"
    }
  }
  try {
    const displayUrl = new URL(nextPath, previewBaseUrl).toString()
    return { displayUrl, nextPath }
  } catch {
    return { displayUrl: previewBaseUrl, nextPath: "/" }
  }
}

/** Find an active (non-closed) FRP preview whose origin matches `url`, preserving its `nextPath`. */
export function findMatchingPreviewForUrl<
  T extends { url: string; status?: string },
>(url: string, previews: readonly T[]): { preview: T; nextPath: string } | null {
  try {
    const target = new URL(url)
    for (const preview of previews) {
      if (preview.status === "closed") continue
      try {
        if (new URL(preview.url).origin === target.origin) {
          const { nextPath } = buildPreviewUrlWithPath(preview.url, url)
          return { preview, nextPath }
        }
      } catch {
        // Ignore malformed preview entry
      }
    }
    return null
  } catch {
    return null
  }
}
