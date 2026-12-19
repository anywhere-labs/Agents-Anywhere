// Browser OAuth 2.1 / OIDC PKCE S256 client for consuming `anywhere-auth` or any standard OIDC IdP.
// AA v3 is strictly an OAuth/OIDC client — it does NOT provide IdP/OAuth provider services.

import { ControlApiError, fetchAuthConfig, fetchMe, normalizeServerUrl } from "@/lib/api/control-http"
import { resolveAppChannel, resolveDesktopDeepLinkScheme, type AppChannel } from "@/lib/channel"
import { sha256Base64Url } from "@/lib/crypto/webcrypto"
import {
  controlFetchUrl,
  ensureDesktopAllowedOrigin,
  getDesktopBridge,
  isDesktopApp,
} from "@/lib/platform/desktop"
import type { StoredAccountSession } from "@/lib/storage/idb"
import type { OidcPublicConfig } from "@/lib/types/v3"
import { SessionExpiredError } from "@/lib/auth/session"

const PENDING_OIDC_KEY = "aa.v3.oidc.pending"
const PENDING_OIDC_TTL_MS = 15 * 60_000
const AUTO_OIDC_ATTEMPT_KEY = "aa.v3.oidc.auto_attempted"
const AUTO_OIDC_COOLDOWN_MS = 30_000

interface PendingOidcFlow {
  serverUrl: string
  issuer: string
  clientId: string
  tokenEndpoint: string
  redirectUri: string
  verifier: string
  state: string
  returnTo: string
  createdAt?: number
}

function writePendingOidc(pending: PendingOidcFlow): void {
  const serialized = JSON.stringify(pending)
  try {
    localStorage.setItem(PENDING_OIDC_KEY, serialized)
    // Also remove any stale legacy sessionStorage copy.
    try {
      sessionStorage.removeItem(PENDING_OIDC_KEY)
    } catch {
      // Ignore secondary storage errors.
    }
    return
  } catch {
    // Fall back to sessionStorage when localStorage is unavailable (e.g. restricted sandbox).
  }
  sessionStorage.setItem(PENDING_OIDC_KEY, serialized)
}

function consumePendingOidc(): string | null {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(PENDING_OIDC_KEY)
    localStorage.removeItem(PENDING_OIDC_KEY)
  } catch {
    // Ignore storage errors and fall back to sessionStorage.
  }
  try {
    const sessionRaw = sessionStorage.getItem(PENDING_OIDC_KEY)
    sessionStorage.removeItem(PENDING_OIDC_KEY)
    if (!raw) raw = sessionRaw
  } catch {
    // Ignore storage errors.
  }
  return raw
}

function randomBase64Url(length = 32): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

async function pkceChallenge(verifier: string): Promise<string> {
  return sha256Base64Url(verifier)
}

export function oidcCallbackUri(opts?: {
  channel?: AppChannel
  desktopScheme?: string
}): string {
  if (isDesktopApp()) {
    const bridge = getDesktopBridge()
    const channel =
      opts?.channel ??
      resolveAppChannel({
        envChannel: process.env.NEXT_PUBLIC_AA_CHANNEL,
        hostname: typeof window !== "undefined" ? window.location.hostname : undefined,
        desktopChannel: bridge?.channel,
      })
    const scheme = resolveDesktopDeepLinkScheme({
      desktopScheme: opts?.desktopScheme ?? bridge?.deepLinkScheme,
      channel,
    })
    return `${scheme}://auth/oidc/callback`
  }
  return `${window.location.origin}/auth/oidc/callback`
}

export async function startOidcLogin(options: {
  serverUrl: string
  oidc: OidcPublicConfig
  returnTo?: string
}): Promise<string> {
  const { oidc } = options
  if (!oidc.authorization_endpoint || !oidc.token_endpoint || !oidc.client_id) {
    throw new Error("OIDC provider configuration is incomplete on control plane")
  }
  const verifier = randomBase64Url(32)
  const state = randomBase64Url(24)
  const challenge = await pkceChallenge(verifier)
  const redirectUri = oidcCallbackUri()

  const pending: PendingOidcFlow = {
    serverUrl: normalizeServerUrl(options.serverUrl),
    issuer: oidc.issuer,
    clientId: oidc.client_id,
    tokenEndpoint: oidc.token_endpoint,
    redirectUri,
    verifier,
    state,
    returnTo: options.returnTo ?? "/",
    createdAt: Date.now(),
  }
  writePendingOidc(pending)

  const params = new URLSearchParams({
    response_type: "code",
    client_id: oidc.client_id,
    redirect_uri: redirectUri,
    scope: oidc.scopes || "openid profile email offline_access entitlements",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  const sep = oidc.authorization_endpoint.includes("?") ? "&" : "?"
  return `${oidc.authorization_endpoint}${sep}${params.toString()}`
}

export async function completeOidcCallback(params: {
  code: string
  state: string
}): Promise<{ session: StoredAccountSession; returnTo: string }> {
  const raw = consumePendingOidc()
  try {
    sessionStorage.removeItem(AUTO_OIDC_ATTEMPT_KEY)
  } catch {
    // Ignore storage failures
  }
  if (!raw) throw new Error("Missing OIDC login state; please start sign-in again")

  const pending = JSON.parse(raw) as PendingOidcFlow
  if (
    typeof pending.createdAt === "number" &&
    Date.now() - pending.createdAt > PENDING_OIDC_TTL_MS
  ) {
    throw new Error("OIDC login attempt expired; please start sign-in again")
  }
  if (pending.state !== params.state) {
    throw new Error("OIDC state mismatch; possible CSRF or expired login attempt")
  }

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: pending.clientId,
    code: params.code,
    redirect_uri: pending.redirectUri,
    code_verifier: pending.verifier,
  })
  await ensureDesktopAllowedOrigin(pending.tokenEndpoint)
  const tokRes = await fetch(controlFetchUrl(pending.tokenEndpoint), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  })
  const tokJson = (await tokRes.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    id_token?: string
    expires_in?: number
    error?: string
    error_description?: string
  }
  if (!tokRes.ok || !tokJson.access_token) {
    throw new Error(
      tokJson.error_description ?? tokJson.error ?? `OIDC token exchange failed (${tokRes.status})`
    )
  }

  const user = await fetchMe(pending.serverUrl, tokJson.access_token, { force: true })
  const expiresIn = typeof tokJson.expires_in === "number" ? tokJson.expires_in : 3600
  const session: StoredAccountSession = {
    accountId: `${pending.serverUrl}::${user.id}`,
    serverUrl: pending.serverUrl,
    authMode: "oidc",
    accessToken: tokJson.access_token,
    refreshToken: tokJson.refresh_token ?? null,
    idToken: tokJson.id_token ?? null,
    tokenEndpoint: pending.tokenEndpoint,
    oidcClientId: pending.clientId,
    oidcIssuer: pending.issuer,
    expiresAt: Date.now() + expiresIn * 1000,
    user,
    lastUsedAt: Date.now(),
  }
  return { session, returnTo: pending.returnTo }
}

const TERMINAL_OIDC_REFRESH_ERRORS = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "invalid_token",
])

export async function refreshOidcSession(
  session: StoredAccountSession
): Promise<StoredAccountSession> {
  if (!session.refreshToken || !session.tokenEndpoint || !session.oidcClientId) {
    throw new SessionExpiredError("OIDC refresh token is unavailable; please sign in again")
  }
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: session.oidcClientId,
    refresh_token: session.refreshToken,
  })
  await ensureDesktopAllowedOrigin(session.tokenEndpoint)
  const res = await fetch(controlFetchUrl(session.tokenEndpoint), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  })
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    id_token?: string
    expires_in?: number
    error_description?: string
    error?: string
  }
  if (
    res.status === 401 ||
    (json.error && TERMINAL_OIDC_REFRESH_ERRORS.has(json.error))
  ) {
    // The provider no longer accepts this refresh token: only signing in again helps.
    throw new SessionExpiredError(json.error_description ?? json.error ?? undefined)
  }
  if (!res.ok || !json.access_token) {
    throw new Error(json.error_description ?? json.error ?? "OIDC token refresh failed")
  }
  // Never discard a newly rotated single-use refresh_token if `/auth/me` hits a transient 5xx/network hiccup.
  let user = session.user
  try {
    user = await fetchMe(session.serverUrl, json.access_token, { force: true })
  } catch (err) {
    if (err instanceof ControlApiError && err.status === 401) {
      throw new SessionExpiredError(err.message)
    }
  }
  return {
    ...session,
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? session.refreshToken,
    idToken: json.id_token ?? session.idToken,
    expiresAt: Date.now() + (typeof json.expires_in === "number" ? json.expires_in : 3600) * 1000,
    user,
    lastUsedAt: Date.now(),
  }
}

/**
 * When an unauthenticated Web user arrives at an authorization route (`/claim`, `/oauth/authorize`)
 * on an OIDC-backed control plane, skip the single-button `/sign-in` interstitial and jump straight
 * to the unified login provider (`account.agents-anywhere.com`).
 *
 * Uses a short-lived one-shot sessionStorage guard per `returnTo` so pressing browser Back or
 * cancelling at the IdP never causes a redirect loop — it falls back cleanly to `/sign-in`.
 */
export async function tryDirectOidcRedirect(returnTo: string): Promise<boolean> {
  if (typeof window === "undefined" || isDesktopApp()) return false
  const now = Date.now()
  try {
    const raw = sessionStorage.getItem(AUTO_OIDC_ATTEMPT_KEY)
    if (raw) {
      const prev = JSON.parse(raw) as { returnTo?: string; at?: number }
      if (prev.returnTo === returnTo && typeof prev.at === "number" && now - prev.at < AUTO_OIDC_COOLDOWN_MS) {
        return false
      }
    }
  } catch {
    // Ignore storage read errors
  }

  try {
    const serverUrl = normalizeServerUrl()
    const cfg = await fetchAuthConfig(serverUrl)
    if (cfg.auth_mode !== "oidc" || !cfg.oidc) return false
    try {
      sessionStorage.setItem(AUTO_OIDC_ATTEMPT_KEY, JSON.stringify({ returnTo, at: now }))
    } catch {
      // Ignore storage write errors
    }
    const authorizeUrl = await startOidcLogin({ serverUrl, oidc: cfg.oidc, returnTo })
    window.location.assign(authorizeUrl)
    return true
  } catch {
    return false
  }
}
