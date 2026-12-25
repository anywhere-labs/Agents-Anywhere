// Pure helpers for the MCP OAuth 2.1 consent page (`app/oauth/authorize`).
//
// External MCP clients (Claude, Cursor, …) open `<web>/oauth/authorize?...` in the browser, either
// directly from the server's `authorization_endpoint` metadata or through the control plane's 302.
// Nothing here talks to the network: parsing, sign-in round-trips and redirect URLs only.

import type { McpConsentScopeView, McpScope } from "@/lib/types/v3"

export const CONSENT_PATH = "/oauth/authorize"

export const MAX_OAUTH_REDIRECT_URI_LENGTH = 2048

const LOOPBACK_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

const FORBIDDEN_OAUTH_REDIRECT_SCHEMES = new Set([
  "javascript",
  "data",
  "vbscript",
  "file",
  "blob",
  "about",
  "filesystem",
  "view-source",
  "jar",
  "mailto",
  "tel",
  "ftp",
  "ws",
  "wss",
])

const ALLOWED_NATIVE_OAUTH_REDIRECT_SCHEMES = new Set([
  "agents-anywhere",
  "agents-anywhere-alpha",
  "cursor",
  "vscode",
  "vscode-insiders",
  "windsurf",
  "claude",
  "zed",
  "kiro",
  "trae",
  "antigravity",
  "raycast",
  "cherry-studio",
])

// RFC 8252 §7.1 private-use reverse-DNS URI scheme (contains at least one dot, no empty labels).
const REVERSE_DNS_SCHEME_RE = /^[a-z][a-z0-9+-]*(?:\.[a-z0-9+-]+)+$/
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const UNSAFE_URI_CHAR_RE = /[\u0000-\u0020\u007f\s]/u
const HIERARCHICAL_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/

/**
 * Validate an MCP OAuth 2.1 / RFC 8252 redirect URI (defense-in-depth parity with server-v3).
 *
 * Allows `https://` with a valid host and no userinfo, `http://` strictly on loopback hosts
 * (`localhost`, `127.0.0.1`, `[::1]`) with no userinfo, and allowlisted or reverse-DNS native
 * custom schemes using hierarchical `scheme://...` syntax.
 */
export function isSafeOAuthRedirectUri(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_OAUTH_REDIRECT_URI_LENGTH) {
    return false
  }
  if (UNSAFE_URI_CHAR_RE.test(raw) || raw.includes("#")) {
    return false
  }
  const match = HIERARCHICAL_SCHEME_RE.exec(raw)
  if (!match) return false

  const scheme = match[1].toLowerCase()
  const remainder = match[2]
  if (FORBIDDEN_OAUTH_REDIRECT_SCHEMES.has(scheme)) {
    return false
  }

  const rawAuthority = remainder.split(/[/?]/, 1)[0] ?? ""

  if (scheme === "https" || scheme === "http") {
    if (!rawAuthority || rawAuthority.includes("@") || rawAuthority.includes("\\")) {
      return false
    }
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return false
    }
    if (url.protocol !== `${scheme}:`) return false
    if (url.username || url.password) return false
    const hostname = url.hostname.toLowerCase()
    if (!hostname) return false

    if (scheme === "http") {
      if (!LOOPBACK_HTTP_HOSTS.has(hostname)) return false
      if (rawAuthority.startsWith("[")) {
        const endBracket = rawAuthority.indexOf("]")
        if (endBracket < 0) return false
        const rawHost = rawAuthority.slice(0, endBracket + 1).toLowerCase()
        if (rawHost !== "[::1]") return false
      } else {
        const rawHost = rawAuthority.split(":", 1)[0].toLowerCase()
        if (rawHost !== "localhost" && rawHost !== "127.0.0.1") return false
      }
      return true
    }

    if (hostname.startsWith("[") && hostname.endsWith("]")) {
      return true
    }
    return HOSTNAME_RE.test(hostname)
  }

  if (!ALLOWED_NATIVE_OAUTH_REDIRECT_SCHEMES.has(scheme) && !REVERSE_DNS_SCHEME_RE.test(scheme)) {
    return false
  }
  if (rawAuthority.includes("\\")) return false
  if (!remainder || (!rawAuthority && !remainder.replace(/^\/+/, ""))) {
    return false
  }
  try {
    new URL(raw)
    return true
  } catch {
    return false
  }
}

export interface AuthorizeRequest {
  clientId: string
  redirectUri: string
  scopes: string[]
  state: string | null
  codeChallenge: string
  codeChallengeMethod: "S256"
}

export type AuthorizeRequestError =
  | "missing_client_id"
  | "missing_redirect_uri"
  | "invalid_redirect_uri"
  | "unsupported_response_type"
  | "missing_code_challenge"
  | "unsupported_code_challenge_method"

export type ParsedAuthorizeRequest =
  | { ok: true; request: AuthorizeRequest }
  | { ok: false; error: AuthorizeRequestError }

/** Parse and sanity-check the authorization request query (the server re-validates everything). */
export function parseAuthorizeQuery(params: URLSearchParams): ParsedAuthorizeRequest {
  const clientId = params.get("client_id")?.trim() ?? ""
  if (!clientId) return { ok: false, error: "missing_client_id" }
  const redirectUri = params.get("redirect_uri") ?? ""
  if (!redirectUri.trim()) return { ok: false, error: "missing_redirect_uri" }
  if (!isSafeOAuthRedirectUri(redirectUri)) return { ok: false, error: "invalid_redirect_uri" }
  const responseType = params.get("response_type")
  if (responseType !== null && responseType !== "code") {
    return { ok: false, error: "unsupported_response_type" }
  }
  // OAuth 2.1 makes PKCE mandatory and the control plane only accepts S256.
  const codeChallenge = params.get("code_challenge")?.trim() ?? ""
  if (!codeChallenge) return { ok: false, error: "missing_code_challenge" }
  const method = params.get("code_challenge_method") ?? "S256"
  if (method !== "S256") return { ok: false, error: "unsupported_code_challenge_method" }

  const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean)
  const state = params.get("state")
  return {
    ok: true,
    request: {
      clientId,
      redirectUri,
      scopes: [...new Set(scopes)],
      state: state === null || state === "" ? null : state,
      codeChallenge,
      codeChallengeMethod: "S256",
    },
  }
}

/**
 * Only same-origin absolute paths may be used as a post-sign-in destination
 * (rejects `https://…`, protocol-relative `//host` and `/\host`).
 */
export function safeNextPath(next: string | null | undefined): string | null {
  if (!next || !next.startsWith("/")) return null
  if (next.startsWith("//") || next.startsWith("/\\")) return null
  return next
}

/** `/sign-in` link that brings the user back to the exact consent URL afterwards. */
export function buildSignInHref(returnTo: string, options: { addAccount?: boolean } = {}): string {
  const params = new URLSearchParams()
  if (options.addAccount) params.set("add", "1")
  params.set("next", returnTo)
  return `/sign-in?${params.toString()}`
}

function appendQuery(redirectUri: string, query: Record<string, string>): string {
  try {
    const url = new URL(redirectUri)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    return url.toString()
  } catch {
    const hashIndex = redirectUri.indexOf("#")
    const base = hashIndex >= 0 ? redirectUri.slice(0, hashIndex) : redirectUri
    const sep = base.includes("?") ? "&" : "?"
    return `${base}${sep}${new URLSearchParams(query).toString()}`
  }
}

/**
 * RFC 6749 §4.1.2.1 `access_denied` response. Only call this with a redirect URI the server has
 * already confirmed is registered for the client (i.e. after a successful consent preview).
 */
export function buildDenyRedirect(redirectUri: string, state: string | null): string {
  const query: Record<string, string> = { error: "access_denied" }
  if (state !== null) query.state = state
  return appendQuery(redirectUri, query)
}

/** Short, recognisable label for where the client will receive the code. */
export function redirectHostLabel(redirectUri: string): string {
  try {
    const url = new URL(redirectUri)
    if (url.protocol === "http:" || url.protocol === "https:") return url.host
    // Custom schemes (`cursor://…`, `vscode://…`): show scheme plus host or path.
    const rest = url.host || url.pathname.replace(/^\/+/, "").split("/")[0] || ""
    return rest ? `${url.protocol}//${rest}` : url.protocol
  } catch {
    return redirectUri
  }
}

/**
 * Scopes offered on the consent screen: the ones the client asked for, or every scope when it asked
 * for none it knows about (the server then falls back to its defaults). The user can narrow the
 * request but is never offered more than the client requested.
 */
export function visibleScopes(
  scopes: McpConsentScopeView[],
  requested: readonly string[]
): McpConsentScopeView[] {
  const known = scopes.filter((s) => requested.includes(s.scope))
  return known.length > 0 ? known : scopes
}

/** Initial switch state: whatever the server marks `default_checked` (never `approvals:answer`). */
export function defaultSelectedScopes(scopes: McpConsentScopeView[]): McpScope[] {
  return scopes.filter((s) => s.default_checked && !s.high_risk).map((s) => s.scope)
}

export function canApprove(selection: { scopes: readonly string[]; deviceIds: readonly string[] }): boolean {
  // An empty device list would grant every normal device (including future ones), so the consent
  // page always requires an explicit choice.
  return selection.scopes.length > 0 && selection.deviceIds.length > 0
}
