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
