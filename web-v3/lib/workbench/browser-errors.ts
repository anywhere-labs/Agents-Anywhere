/**
 * Classify Electron / Chromium `did-fail-load` and `loadURL` errors into structured,
 * calm browser-native error states (matching Chrome/Safari/Arc error pages rather than raw red alerts).
 */

export type BrowserErrorKind =
  | "local_port_refused"
  | "connection_refused"
  | "name_not_resolved"
  | "timed_out"
  | "offline"
  | "cert_error"
  | "generic"

export interface ParsedBrowserError {
  kind: BrowserErrorKind
  /** Clean Chromium network error token, e.g. `ERR_CONNECTION_REFUSED`. */
  code: string | null
  /** Target host[:port] for human-readable messaging. */
  host: string
  /** Explicit port string if present (or inferred default for local URLs). */
  port: string | null
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  return (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean === "127.0.0.1" ||
    clean === "::1" ||
    clean === "0.0.0.0" ||
    clean.startsWith("127.")
  )
}

function extractErrorCode(raw: string): string | null {
  const match = raw.match(/\b(ERR_[A-Z0-9_]+)\b/)
  return match?.[1] ?? null
}

function extractNumericCode(raw: string): number | null {
  const match = raw.match(/\((-?\d+)\)/)
  if (!match) return null
  const num = Number.parseInt(match[1]!, 10)
  return Number.isFinite(num) ? num : null
}

function parseUrlHost(rawUrl: string): { host: string; hostname: string; port: string | null } {
  try {
    const parsed = new URL(rawUrl)
    return {
      host: parsed.host || rawUrl,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "https:" ? "443" : parsed.protocol === "http:" ? "80" : null),
    }
  } catch {
    return { host: rawUrl, hostname: "", port: null }
  }
}

export function classifyBrowserError(rawError: string, targetUrl: string): ParsedBrowserError {
  const code = extractErrorCode(rawError)
  const numeric = extractNumericCode(rawError)
  const { host, hostname, port } = parseUrlHost(targetUrl)
  const local = hostname ? isLoopbackHost(hostname) : false

  if (code === "ERR_CONNECTION_REFUSED" || numeric === -102) {
    return {
      kind: local ? "local_port_refused" : "connection_refused",
      code: code ?? "ERR_CONNECTION_REFUSED",
      host,
      port,
    }
  }

  if (
    code === "ERR_NAME_NOT_RESOLVED" ||
    code === "ERR_NAME_RESOLUTION_FAILED" ||
    numeric === -105 ||
    numeric === -137
  ) {
    return {
      kind: "name_not_resolved",
      code: code ?? "ERR_NAME_NOT_RESOLVED",
      host,
      port,
    }
  }

  if (
    code === "ERR_CONNECTION_TIMED_OUT" ||
    code === "ERR_TIMED_OUT" ||
    numeric === -118 ||
    numeric === -7
  ) {
    return {
      kind: "timed_out",
      code: code ?? "ERR_CONNECTION_TIMED_OUT",
      host,
      port,
    }
  }

  if (code === "ERR_INTERNET_DISCONNECTED" || numeric === -106) {
    return {
      kind: "offline",
      code: code ?? "ERR_INTERNET_DISCONNECTED",
      host,
      port,
    }
  }

  if (
    (code && (code.startsWith("ERR_CERT_") || code.startsWith("ERR_SSL_"))) ||
    (numeric !== null && numeric <= -200 && numeric >= -219)
  ) {
    return {
      kind: "cert_error",
      code: code ?? "ERR_CERT_INVALID",
      host,
      port,
    }
  }

  return {
    kind: "generic",
    code,
    host,
    port,
  }
}
