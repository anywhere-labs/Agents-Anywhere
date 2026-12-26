// Tokens Anywhere OAuth 2.0 client:
//   - RFC 8628 Device Authorization Grant (`aa-desktop`) for Desktop / offline local connection
//   - OAuth 2.0 PKCE S256 + single-account managed Key reuse via `server-v3 /assistant/tokens`
// Matches `anywhere-tokenhub/docs/oauth-provider-design.md` & `oauth-web-apps.md`.

import {
  ControlApiError,
  deleteAssistantTokens,
  fetchAssistantTokens,
  fetchAssistantTokensBalance,
  putAssistantTokens,
  putAssistantTokensOverrides,
} from "@/lib/api/control-http"
import { resolveAppChannel, resolveDesktopDeepLinkScheme, type AppChannel } from "@/lib/channel"
import { sha256HexOfBytes } from "@/lib/crypto/sha256"
import { sha256Base64Url } from "@/lib/crypto/webcrypto"
import { getMobileBridge, isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import {
  controlFetchUrl,
  desktopBridge,
  ensureDesktopAllowedOrigin,
  getDesktopBridge,
  isDesktopApp,
} from "@/lib/platform/desktop"
import {
  ALL_PROVIDER_FORMATS,
  normalizeBaseUrl,
  normalizeProfileModelEntries,
  TOKENS_PROFILE_ID,
  type ModelProviderProfile,
  type ProfileEndpoint,
} from "@/lib/providers/gateway"
import type { AssistantModelPref } from "@/lib/storage/idb"
import type {
  AssistantTokensBalanceView,
  AssistantTokensView,
  ProfileModelEntry,
  ProviderApiFormat,
  TokensModelOverrides,
} from "@/lib/types/v3"

export type ModelFormat = AssistantModelPref["format"]

export type TokensRegion = "cn" | "com" | "custom"

export const TOKENS_SITES = {
  cn: "https://tokens-anywhere.cn",
  com: "https://tokens-anywhere.com",
} as const

export const DEFAULT_DEVICE_CLIENT_ID = "aa-desktop"
export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"

export function normalizeTokensOrigin(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("Tokens Anywhere URL is required")
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error("Invalid Tokens Anywhere URL")
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Tokens Anywhere URL must use http or https")
  }
  return parsed.origin
}

export function detectTokensRegion(tokensUrl: string | null | undefined): TokensRegion {
  if (!tokensUrl) return "cn"
  const clean = tokensUrl.trim().replace(/\/+$/, "").toLowerCase()
  if (clean === TOKENS_SITES.cn) return "cn"
  if (clean === TOKENS_SITES.com) return "com"
  return "custom"
}

export function tokensHostLabel(tokensUrl: string | null | undefined): string {
  if (!tokensUrl) return ""
  try {
    return new URL(tokensUrl).host
  } catch {
    return tokensUrl.replace(/^https?:\/\//i, "").replace(/\/+$/, "")
  }
}

export function tokensBillingUrl(tokensUrl: string | null | undefined): string {
  const base = (tokensUrl?.trim() || TOKENS_SITES.cn).replace(/\/+$/, "")
  return `${base}/console/settings/billing/`
}

export function formatTokensUsdBalance(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const num = Number(raw)
  if (!Number.isFinite(num)) return null
  if (num === 0) return "$0.00"
  if (Math.abs(num) < 0.01) return `$${num.toFixed(4)}`
  return `$${num.toFixed(2)}`
}

/** Return the deduplicated list of Tokens Anywhere site origins advertised by the control plane. */
export function resolveAvailableTokensSites(
  status: { tokens_url?: string | null; available_sites?: string[] | null } | null | undefined
): string[] {
  const out: string[] = []
  const add = (raw: string | null | undefined) => {
    if (!raw) return
    const clean = raw.trim().replace(/\/+$/, "")
    if (!clean) return
    if (!out.includes(clean)) out.push(clean)
  }
  for (const s of status?.available_sites ?? []) add(s)
  if (out.length === 0) add(status?.tokens_url)
  return out
}

export interface TokensDeviceSession {
  tokensUrl: string
  clientId: string
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresAt: number
  intervalSec: number
}

export type TokensDevicePollResult =
  | { status: "pending"; intervalSec: number }
  | { status: "approved"; accessToken: string; refreshToken: string | null; expiresIn: number }
  | { status: "denied" }
  | { status: "expired" }

export interface TokensModelItem {
  id: string
  ownedBy: string
  format: ModelFormat
  baseUrl: string
  name: string
}

export class TokensAuthError extends Error {
  readonly status: number
  constructor(message: string, status = 401) {
    super(message)
    this.name = "TokensAuthError"
    this.status = status
  }
}

const PENDING_TOKENS_KEY = "aa.v3.tokens.pending"
const PENDING_TOKENS_TTL_MS = 15 * 60 * 1000

interface PendingTokensFlow {
  tokensUrl: string
  clientId: string
  verifier: string
  state: string
  redirectUri: string
  returnTo: string
  createdAt?: number
}

function writePendingFlow(pending: PendingTokensFlow): void {
  const serialized = JSON.stringify(pending)
  try {
    window.localStorage.setItem(PENDING_TOKENS_KEY, serialized)
  } catch {
    // Fallback to sessionStorage if localStorage is blocked (e.g. private browsing quota).
    window.sessionStorage.setItem(PENDING_TOKENS_KEY, serialized)
  }
}

function consumePendingFlow(): PendingTokensFlow | null {
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(PENDING_TOKENS_KEY)
    window.localStorage.removeItem(PENDING_TOKENS_KEY)
  } catch {
    // ignore
  }
  try {
    const sess = window.sessionStorage.getItem(PENDING_TOKENS_KEY)
    window.sessionStorage.removeItem(PENDING_TOKENS_KEY)
    if (!raw) raw = sess
  } catch {
    // ignore
  }
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as PendingTokensFlow
    if (
      typeof parsed.createdAt === "number" &&
      Date.now() - parsed.createdAt > PENDING_TOKENS_TTL_MS
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function randomBase64Url(numBytes = 32): string {
  const bytes = new Uint8Array(numBytes)
  crypto.getRandomValues(bytes)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

// Uses `sha256Base64Url` from `@/lib/crypto/webcrypto` so PKCE S256 works on insecure HTTP origins too.

export function tokensCallbackUri(opts?: {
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
    return `${scheme}://oauth/tokens/callback`
  }
  return `${window.location.origin}/oauth/tokens/callback`
}

export async function startTokensConnect(options: {
  tokensUrl: string
  clientId: string
  returnTo?: string
}): Promise<string> {
  const tokensUrl = options.tokensUrl.replace(/\/+$/, "")
  const verifier = randomBase64Url(32)
  const state = randomBase64Url(24)
  const challenge = await sha256Base64Url(verifier)
  const redirectUri = tokensCallbackUri()

  const pending: PendingTokensFlow = {
    tokensUrl,
    clientId: options.clientId,
    verifier,
    state,
    redirectUri,
    returnTo: options.returnTo ?? "/orches?settings=orches",
    createdAt: Date.now(),
  }
  writePendingFlow(pending)

  const q = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: redirectUri,
    scope: "user",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  return `${tokensUrl}/oauth/authorize/?${q.toString()}`
}

/** Open the Tokens Anywhere authorize URL: OS browser on Desktop, native Safari/Custom Tabs on mobile, top-level navigation on Web. */
export async function launchTokensAuthorize(url: string): Promise<void> {
  const bridge = desktopBridge()
  if (bridge) {
    await bridge.openExternal(url)
    return
  }
  if (isNativeMobileBridgeActive()) {
    getMobileBridge().navOpenLink(url)
    return
  }
  window.location.assign(url)
}

export async function revokeTokensGrant(tokensUrl: string, clientId: string, token: string): Promise<void> {
  try {
    const base = tokensUrl.replace(/\/+$/, "")
    const url = `${base}/api/v1/oauth/revoke`
    await ensureDesktopAllowedOrigin(url)
    await fetch(controlFetchUrl(url), {
      method: "POST",
      body: new URLSearchParams({ token, client_id: clientId }),
    })
  } catch {
    // RFC 7009 best-effort revocation
  }
}

/**
 * Start an RFC 8628 Device Authorization Grant against a Tokens Anywhere site (`.cn`, `.com`, or custom).
 * Used directly by Desktop v3 via the `/api/remote` proxy (works offline from AA cloud).
 */
export async function startTokensDeviceFlow(options: {
  tokensUrl: string
  clientId?: string
  signal?: AbortSignal
}): Promise<TokensDeviceSession> {
  const tokensUrl = normalizeTokensOrigin(options.tokensUrl)
  const clientId = (options.clientId ?? DEFAULT_DEVICE_CLIENT_ID).trim() || DEFAULT_DEVICE_CLIENT_ID
  const url = `${tokensUrl}/api/v1/oauth/device`
  await ensureDesktopAllowedOrigin(url)
  const res = await fetch(controlFetchUrl(url), {
    method: "POST",
    body: new URLSearchParams({
      client_id: clientId,
      scope: "user",
    }),
    signal: options.signal,
  })
  const data = (await res.json().catch(() => ({}))) as {
    device_code?: string
    user_code?: string
    verification_uri?: string
    verification_uri_complete?: string
    expires_in?: number
    interval?: number
    error?: string
    error_description?: string
  }
  if (!res.ok || !data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error(
      data.error_description ?? data.error ?? `Failed to start Tokens device authorization (${res.status})`
    )
  }
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 600
  const intervalSec = typeof data.interval === "number" && data.interval >= 1 ? data.interval : 3
  return {
    tokensUrl,
    clientId,
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete:
      data.verification_uri_complete || `${data.verification_uri}?user_code=${encodeURIComponent(data.user_code)}`,
    expiresAt: Date.now() + expiresIn * 1000,
    intervalSec,
  }
}

/** Perform one RFC 8628 poll against `/api/v1/oauth/token`. */
export async function pollTokensDeviceOnce(
  session: TokensDeviceSession,
  signal?: AbortSignal
): Promise<TokensDevicePollResult> {
  if (Date.now() >= session.expiresAt) {
    return { status: "expired" }
  }
  const url = `${session.tokensUrl}/api/v1/oauth/token`
  await ensureDesktopAllowedOrigin(url)
  const res = await fetch(controlFetchUrl(url), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: DEVICE_CODE_GRANT_TYPE,
      client_id: session.clientId,
      device_code: session.deviceCode,
    }),
    signal,
  })
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    error?: string
    error_description?: string
  }
  if (res.ok && data.access_token) {
    return {
      status: "approved",
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresIn: typeof data.expires_in === "number" ? data.expires_in : 3600,
    }
  }
  switch (data.error) {
    case "authorization_pending":
      return { status: "pending", intervalSec: session.intervalSec }
    case "slow_down":
      return { status: "pending", intervalSec: Math.min(60, session.intervalSec + 5) }
    case "access_denied":
      return { status: "denied" }
    case "expired_token":
    case "invalid_grant":
      return { status: "expired" }
    default:
      throw new Error(
        data.error_description ?? data.error ?? `Tokens device authorization poll failed (${res.status})`
      )
  }
}

/** Fetch (or create idempotently) the OAuth grant's managed API key from Tokens Anywhere. */
export async function fetchManagedTokensKey(
  tokensUrl: string,
  clientId: string,
  accessToken: string,
  signal?: AbortSignal
): Promise<string> {
  const base = tokensUrl.replace(/\/+$/, "")
  const keyUrl = `${base}/api/v1/keys/managed`
  await ensureDesktopAllowedOrigin(keyUrl)
  const keyRes = await fetch(controlFetchUrl(keyUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ app: clientId }),
    signal,
  })
  const keyData = (await keyRes.json().catch(() => ({}))) as {
    secret?: string
    message?: string
    error?: string
  }
  if (keyRes.status === 401 || keyRes.status === 403) {
    throw new TokensAuthError(
      keyData.message ?? keyData.error ?? `Tokens access token rejected (${keyRes.status})`,
      keyRes.status
    )
  }
  if (keyRes.status === 409) {
    throw new Error("Tokens managed key limit (50) reached; remove unused keys in Tokens")
  }
  if (!keyRes.ok || !keyData.secret) {
    throw new Error(keyData.message ?? `Failed to fetch managed key from Tokens (${keyRes.status})`)
  }
  return keyData.secret
}

const inflightRefreshes = new Map<
  string,
  Promise<{ accessToken: string; refreshToken: string | null }>
>()

/**
 * Serialized single-flight refresh token rotation (RFC 9700 / oauth-web-apps §7).
 * Concurrent calls for the same site + client share one refresh request so rotation never triggers reuse revocation.
 */
export async function refreshLocalTokensGrant(
  tokensUrl: string,
  clientId: string,
  refreshToken: string
): Promise<{ accessToken: string; refreshToken: string | null }> {
  const base = tokensUrl.replace(/\/+$/, "")
  const flightKey = `${base}::${clientId}`
  const existing = inflightRefreshes.get(flightKey)
  if (existing) return existing

  const promise = (async () => {
    const url = `${base}/api/v1/oauth/token`
    await ensureDesktopAllowedOrigin(url)
    const res = await fetch(controlFetchUrl(url), {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
      }),
    })
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string
      refresh_token?: string
      error?: string
      error_description?: string
    }
    if (res.status === 401 || data.error === "invalid_grant" || data.error === "invalid_client") {
      throw new TokensAuthError(
        data.error_description ?? data.error ?? `Tokens grant expired or revoked (${res.status})`,
        res.status
      )
    }
    if (!res.ok || !data.access_token) {
      throw new Error(
        data.error_description ?? data.error ?? `Failed to refresh Tokens grant (${res.status})`
      )
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
    }
  })()

  inflightRefreshes.set(flightKey, promise)
  try {
    return await promise
  } finally {
    if (inflightRefreshes.get(flightKey) === promise) {
      inflightRefreshes.delete(flightKey)
    }
  }
}

/**
 * Exchange Tokens authorization code -> request managed key -> store in `server-v3 /assistant/tokens`.
 * If another browser connected first (`kept: true`), automatically revokes the redundant grant!
 */
export async function completeTokensCallback(params: {
  code: string
  state: string
  iss?: string | null
  serverUrl: string
  userAccessToken: string
}): Promise<{ key: string; tokensUrl: string; kept: boolean; returnTo: string }> {
  const pending = consumePendingFlow()
  if (!pending) throw new Error("Missing or expired Tokens authorization state; please reconnect")

  if (pending.state !== params.state) {
    throw new Error("Tokens OAuth state mismatch")
  }
  if (params.iss && params.iss.replace(/\/+$/, "") !== pending.tokensUrl) {
    throw new Error("Tokens OAuth issuer mismatch")
  }

  const tokUrl = `${pending.tokensUrl}/api/v1/oauth/token`
  await ensureDesktopAllowedOrigin(tokUrl)
  const tokRes = await fetch(controlFetchUrl(tokUrl), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: pending.clientId,
      code: params.code,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.verifier,
    }),
  })
  const tokData = (await tokRes.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    error?: string
    error_description?: string
  }
  if (!tokRes.ok || !tokData.access_token) {
    throw new Error(
      tokData.error_description ?? tokData.error ?? `Tokens exchange failed (${tokRes.status})`
    )
  }

  let secretKey: string
  try {
    secretKey = await fetchManagedTokensKey(pending.tokensUrl, pending.clientId, tokData.access_token)
  } catch (err) {
    if (tokData.refresh_token) await revokeTokensGrant(pending.tokensUrl, pending.clientId, tokData.refresh_token)
    throw err
  }

  let saved
  try {
    saved = await putAssistantTokens(params.serverUrl, params.userAccessToken, {
      key: secretKey,
      refresh: tokData.refresh_token ?? null,
      tokens_url: pending.tokensUrl,
    })
  } catch (err) {
    if (tokData.refresh_token) await revokeTokensGrant(pending.tokensUrl, pending.clientId, tokData.refresh_token)
    throw err
  }
  if (saved.kept && tokData.refresh_token) {
    // Another browser connected first; revoke the duplicate grant we just created.
    await revokeTokensGrant(pending.tokensUrl, pending.clientId, tokData.refresh_token)
  }
  return {
    key: saved.key ?? secretKey,
    tokensUrl: pending.tokensUrl,
    kept: Boolean(saved.kept),
    returnTo: pending.returnTo,
  }
}

export async function loadAccountTokens(serverUrl: string, userToken: string) {
  return fetchAssistantTokens(serverUrl, userToken)
}

/**
 * Fetch the signed-in Tokens Anywhere balance through `server-v3 /assistant/tokens/balance`.
 * Tolerates 404/405 cleanly for backward compatibility with older `server-v3` deployments.
 */
export async function loadAccountTokensBalance(
  serverUrl: string,
  userToken: string
): Promise<AssistantTokensBalanceView | null> {
  try {
    return await fetchAssistantTokensBalance(serverUrl, userToken)
  } catch (err) {
    if (err instanceof ControlApiError && (err.status === 404 || err.status === 405)) {
      return null
    }
    throw err
  }
}

/**
 * Fetch Tokens Anywhere balance directly via an OAuth access token (used by Desktop offline/local
 * connections through `/api/remote`).
 */
export async function fetchTokensBalanceWithAccessToken(
  tokensUrl: string,
  accessToken: string
): Promise<AssistantTokensBalanceView> {
  const base = tokensUrl.replace(/\/+$/, "")
  const url = `${base}/api/v1/balance`
  await ensureDesktopAllowedOrigin(url)
  const res = await fetch(controlFetchUrl(url), {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  })
  if (res.status === 401 || res.status === 403) {
    throw new TokensAuthError(`Tokens access token rejected (${res.status})`, res.status)
  }
  const data = (await res.json().catch(() => ({}))) as {
    balance?: string | number
    held?: string | number
    available?: string | number
    bonus?: string | number
  }
  if (!res.ok) {
    return {
      connected: true,
      currency: "USD",
      tokens_url: base,
      billing_url: tokensBillingUrl(base),
      reason: "upstream_unavailable",
    }
  }
  return {
    connected: true,
    balance: data.balance != null ? String(data.balance) : null,
    held: data.held != null ? String(data.held) : null,
    available: data.available != null ? String(data.available) : null,
    bonus: data.bonus != null ? String(data.bonus) : null,
    currency: "USD",
    tokens_url: base,
    billing_url: tokensBillingUrl(base),
  }
}

export async function saveAccountTokensOverrides(
  serverUrl: string,
  userToken: string,
  overrides: TokensModelOverrides
) {
  return putAssistantTokensOverrides(serverUrl, userToken, overrides)
}

export async function disconnectAccountTokens(
  serverUrl: string,
  userToken: string,
  staleKey?: string
) {
  let keyHash: string | undefined
  if (staleKey) {
    keyHash = await sha256HexOfBytes(new TextEncoder().encode(staleKey))
  }
  return deleteAssistantTokens(serverUrl, userToken, keyHash)
}

const NOT_CHAT_RE =
  /embed|rerank|tts|whisper|transcribe|dall-e|image|audio|realtime|moderation|auto-review|computer-use/i

const PRETTY_WORDS: Record<string, string> = {
  deepseek: "DeepSeek",
  gemini: "Gemini",
  claude: "Claude",
  gpt: "GPT",
  qwen: "Qwen",
  glm: "GLM",
  kimi: "Kimi",
  grok: "Grok",
  llama: "Llama",
  minimax: "MiniMax",
  o1: "o1",
  o3: "o3",
  o4: "o4",
}

export function prettyModelName(id: string): string {
  const parts = id
    .replace(/^models\//, "")
    .replace(/^[a-z-]+\//, "")
    .split(/[-_]/)
    .filter(Boolean)
  const out: string[] = []
  for (const p of parts) {
    const known = PRETTY_WORDS[p.toLowerCase()]
    if (known) out.push(known)
    else if (/^v\d/i.test(p)) out.push(p.toUpperCase())
    else if (/^\d/.test(p) && out.at(-1) === "GPT") out[out.length - 1] = `GPT-${p}`
    else if (/^\d+$/.test(p) && /^\d+$/.test(out.at(-1) ?? "")) out[out.length - 1] += `.${p}`
    else if (/^\d/.test(p)) out.push(p)
    else out.push(p[0].toUpperCase() + p.slice(1))
  }
  return out.join(" ") || id
}

interface RawTokensModel {
  id: string
  owned_by?: string
  endpoints?: { type: string; protocol: string; base_url: string }[]
}

export interface TokensCatalogResult {
  endpoints: ProfileEndpoint[]
  models: ProfileModelEntry[]
  legacyItems: TokensModelItem[]
  fetchedAt: number
}

function mapTokensEndpointType(type: string | undefined, protocol: string | undefined): ProviderApiFormat | null {
  const t = (type ?? "").toLowerCase()
  const p = (protocol ?? "").toLowerCase()
  if (t === "messages" || p === "anthropic" || p === "anthropic-messages") return "anthropic-messages"
  if (t === "responses" || p === "openai-responses") return "openai-responses"
  if (t === "chat_completions" || p === "openai" || p === "openai-completions") return "openai-completions"
  if (
    t === "gemini" ||
    t === "google_genai" ||
    t === "generate_content" ||
    p === "gemini" ||
    p === "google-generative-ai" ||
    p === "google_genai"
  ) {
    return "google-generative-ai"
  }
  return null
}

function pickTokensModel(m: RawTokensModel): TokensModelItem | null {
  if (NOT_CHAT_RE.test(m.id)) return null
  const eps = m.endpoints ?? []
  const find = (type: string) => eps.find((e) => e.type === type)
  const owner = (m.owned_by ?? "").toLowerCase()
  const id = m.id.toLowerCase()
  const order: [string, ModelFormat][] =
    owner === "anthropic" || owner === "deepseek" || /^(claude|deepseek)/.test(id)
      ? [
          ["messages", "anthropic-messages"],
          ["chat_completions", "openai-completions"],
          ["responses", "openai-responses"],
        ]
      : owner === "openai" || /^(gpt|o\d|codex|chatgpt)/.test(id)
        ? [
            ["responses", "openai-responses"],
            ["chat_completions", "openai-completions"],
            ["messages", "anthropic-messages"],
          ]
        : [
            ["chat_completions", "openai-completions"],
            ["messages", "anthropic-messages"],
            ["responses", "openai-responses"],
          ]
  for (const [type, format] of order) {
    const ep = find(type)
    if (ep) {
      return {
        id: m.id,
        ownedBy: m.owned_by ?? "",
        format,
        baseUrl: ep.base_url,
        name: prettyModelName(m.id),
      }
    }
  }
  return null
}

/**
 * Fetch the full multi-protocol Tokens Anywhere catalog (`/v1/models?protocol=any`),
 * preserving EVERY advertised protocol endpoint (Anthropic Messages, OpenAI Responses,
 * OpenAI Chat Completions, Google Gemini) and each model's full `formats[]` set.
 */
export async function fetchTokensCatalog(
  tokensUrl: string,
  apiKey: string
): Promise<TokensCatalogResult> {
  const base = tokensUrl.replace(/\/+$/, "")
  const url = `${base}/v1/models?protocol=any`
  await ensureDesktopAllowedOrigin(url)
  const res = await fetch(controlFetchUrl(url), {
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  if (res.status === 401 || res.status === 403) {
    throw new TokensAuthError(
      `Tokens key is invalid or revoked (${res.status}); please reconnect`,
      res.status
    )
  }
  const data = (await res.json().catch(() => ({}))) as { data?: RawTokensModel[] }
  if (!res.ok) throw new Error(`Failed to list Tokens models (${res.status})`)

  const rawList = data.data ?? []
  const endpointByFormat = new Map<ProviderApiFormat, string>()
  const models: ProfileModelEntry[] = []
  const legacyItems: TokensModelItem[] = []
  const seenIds = new Set<string>()

  for (const raw of rawList) {
    if (!raw.id || NOT_CHAT_RE.test(raw.id) || seenIds.has(raw.id)) continue
    const formats: ProviderApiFormat[] = []
    for (const ep of raw.endpoints ?? []) {
      const fmt = mapTokensEndpointType(ep.type, ep.protocol)
      if (!fmt || !ep.base_url?.trim()) continue
      const cleanUrl = normalizeBaseUrl(ep.base_url)
      if (!endpointByFormat.has(fmt)) endpointByFormat.set(fmt, cleanUrl)
      if (!formats.includes(fmt)) formats.push(fmt)
    }
    if (formats.length === 0) continue
    seenIds.add(raw.id)
    models.push({
      id: raw.id,
      name: prettyModelName(raw.id),
      formats,
      enabled: true,
      source: "auto",
    })
    const legacy = pickTokensModel(raw)
    if (legacy) legacyItems.push(legacy)
  }

  const endpoints: ProfileEndpoint[] = ALL_PROVIDER_FORMATS.filter((fmt) =>
    endpointByFormat.has(fmt)
  ).map((fmt) => ({
    format: fmt,
    baseUrl: endpointByFormat.get(fmt)!,
    enabled: true,
  }))

  return {
    endpoints,
    models: normalizeProfileModelEntries(models),
    legacyItems,
    fetchedAt: Date.now(),
  }
}

export async function fetchTokensModels(
  tokensUrl: string,
  apiKey: string
): Promise<TokensModelItem[]> {
  const catalog = await fetchTokensCatalog(tokensUrl, apiKey)
  return catalog.legacyItems
}

/**
 * Assemble the unified first-class `ModelProviderProfile` for a connected Tokens Anywhere account,
 * merging discovered endpoints/models with synced user `model_overrides`.
 */
export function buildTokensProfile(params: {
  status: AssistantTokensView
  source: "server" | "local"
  catalog: TokensCatalogResult | null
  overrides?: TokensModelOverrides | null
  legacyModelConfigs?: Record<string, { enabled?: boolean; thinking?: AssistantModelPref["thinking"] }>
}): ModelProviderProfile | null {
  const { status, source, catalog, legacyModelConfigs } = params
  if (!status.connected || !status.key) return null

  const overrides: TokensModelOverrides = {
    models: { ...(params.overrides?.models ?? {}) },
    disabled_formats: [...(params.overrides?.disabled_formats ?? [])],
    manual_models: [...(params.overrides?.manual_models ?? [])],
    ...(params.overrides?.updated_at !== undefined ? { updated_at: params.overrides.updated_at } : {}),
  }

  // Fallback endpoints if catalog hasn't loaded yet (or failed): advertise standard Tokens endpoints
  const origin = normalizeBaseUrl(status.tokens_url)
  const discoveredEndpoints: ProfileEndpoint[] =
    catalog && catalog.endpoints.length > 0
      ? catalog.endpoints
      : [
          { format: "anthropic-messages", baseUrl: origin, enabled: true },
          { format: "openai-responses", baseUrl: `${origin}/v1`, enabled: true },
          { format: "openai-completions", baseUrl: `${origin}/v1`, enabled: true },
        ]

  const disabledSet = new Set<ProviderApiFormat>(overrides.disabled_formats)
  const endpoints: ProfileEndpoint[] = discoveredEndpoints.map((ep) => ({
    ...ep,
    enabled: !disabledSet.has(ep.format),
  }))

  const mergedModels: ProfileModelEntry[] = []
  const seen = new Set<string>()
  for (const m of catalog?.models ?? []) {
    seen.add(m.id)
    const ov = overrides.models[m.id]
    const legacy = legacyModelConfigs?.[m.id]
    const enabled = ov?.enabled !== undefined ? ov.enabled : legacy?.enabled !== undefined ? legacy.enabled : true
    const name = ov?.name?.trim() || m.name
    const reasoning =
      ov?.reasoning !== undefined
        ? ov.reasoning ?? undefined
        : legacy?.thinking
          ? legacy.thinking
          : m.reasoning
    mergedModels.push({
      ...m,
      ...(name ? { name } : {}),
      ...(reasoning ? { reasoning } : {}),
      enabled,
      source: "auto",
    })
  }

  for (const manual of overrides.manual_models) {
    const id = manual.id?.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    mergedModels.push({
      ...manual,
      id,
      enabled: manual.enabled !== false,
      source: "manual",
    })
  }

  const connectedMs = status.connected_at ? Date.parse(status.connected_at) : Date.now()
  const updatedMs = Math.max(
    Number.isFinite(connectedMs) ? connectedMs : Date.now(),
    overrides.updated_at ?? 0,
    catalog?.fetchedAt ?? 0
  )

  return {
    id: TOKENS_PROFILE_ID,
    kind: "tokens-anywhere",
    name: "Tokens Anywhere",
    defaultApiKey: status.key,
    endpoints,
    modelMode: "auto",
    models: normalizeProfileModelEntries(mergedModels),
    ...(catalog?.fetchedAt ? { modelsFetchedAt: catalog.fetchedAt } : {}),
    updatedAt: updatedMs,
    syncedHash: source === "server" ? "tokens-managed" : null,
    encrypted: false,
    tokensMeta: {
      tokensUrl: status.tokens_url,
      siteHost: tokensHostLabel(status.tokens_url),
      source,
      connectedAt: status.connected_at,
      refreshedAt: status.refreshed_at,
      availableSites: resolveAvailableTokensSites(status),
      clientId: status.client_id,
      overrides,
    },
  }
}

export const REASONING_MODEL_RE =
  /claude|o1|o3|o4|gpt-[56]|deepseek-(r|v4|flash)|gemini-(2\.5|[34])|kimi-k3|glm-5|minimax-m[34]/i

export function isReasoningCapableModel(modelId: string): boolean {
  return REASONING_MODEL_RE.test(modelId)
}

export function defaultThinkingForModel(modelId: string): AssistantModelPref["thinking"] {
  return isReasoningCapableModel(modelId) ? "medium" : "off"
}

export function pickDefaultTokensModel(models: TokensModelItem[]): TokensModelItem | undefined {
  const match = (re: RegExp) =>
    models
      .filter((m) => re.test(m.id))
      .sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0]
  return (
    match(/^claude-fable-/) ??
    match(/^claude-sonnet-\d/) ??
    match(/^claude-/) ??
    match(/^deepseek-/) ??
    models[0]
  )
}
