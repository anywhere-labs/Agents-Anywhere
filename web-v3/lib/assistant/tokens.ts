// Tokens Anywhere OAuth 2.0 PKCE S256 client + single-account managed Key reuse.
// Matches `anywhere-tokenhub/docs/oauth-web-apps.md` and `server-v3 /assistant/tokens`.

import {
  deleteAssistantTokens,
  fetchAssistantTokens,
  putAssistantTokens,
} from "@/lib/api/control-http"
import { controlFetchUrl, desktopBridge, ensureDesktopAllowedOrigin, isDesktopApp } from "@/lib/platform/desktop"
import type { AssistantModelPref } from "@/lib/storage/idb"

export type ModelFormat = AssistantModelPref["format"]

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

async function sha256Base64Url(input: string): Promise<string> {
  if (!crypto.subtle) {
    throw new Error("PKCE requires HTTPS or localhost")
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))
  let binary = ""
  const bytes = new Uint8Array(digest)
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function tokensCallbackUri(): string {
  if (isDesktopApp()) {
    return "agents-anywhere://oauth/tokens/callback"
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

/** Open the Tokens Anywhere authorize URL: uses OS browser explicitly on Desktop, top-level navigation on Web. */
export async function launchTokensAuthorize(url: string): Promise<void> {
  const bridge = desktopBridge()
  if (bridge) {
    await bridge.openExternal(url)
    return
  }
  window.location.assign(url)
}

async function revokeAtTokens(tokensUrl: string, clientId: string, token: string): Promise<void> {
  try {
    const url = `${tokensUrl}/api/v1/oauth/revoke`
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

  const keyUrl = `${pending.tokensUrl}/api/v1/keys/managed`
  await ensureDesktopAllowedOrigin(keyUrl)
  const keyRes = await fetch(controlFetchUrl(keyUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokData.access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ app: pending.clientId }),
  })
  const keyData = (await keyRes.json().catch(() => ({}))) as { secret?: string }
  if (keyRes.status === 409) {
    if (tokData.refresh_token) await revokeAtTokens(pending.tokensUrl, pending.clientId, tokData.refresh_token)
    throw new Error("Tokens managed key limit (50) reached; remove unused keys in Tokens")
  }
  if (!keyRes.ok || !keyData.secret) {
    if (tokData.refresh_token) await revokeAtTokens(pending.tokensUrl, pending.clientId, tokData.refresh_token)
    throw new Error(`Failed to fetch managed key from Tokens (${keyRes.status})`)
  }

  let saved
  try {
    saved = await putAssistantTokens(params.serverUrl, params.userAccessToken, {
      key: keyData.secret,
      refresh: tokData.refresh_token ?? null,
    })
  } catch (err) {
    if (tokData.refresh_token) await revokeAtTokens(pending.tokensUrl, pending.clientId, tokData.refresh_token)
    throw err
  }
  if (saved.kept && tokData.refresh_token) {
    // Another browser connected first; revoke the duplicate grant we just created.
    await revokeAtTokens(pending.tokensUrl, pending.clientId, tokData.refresh_token)
  }
  return {
    key: saved.key ?? keyData.secret,
    tokensUrl: pending.tokensUrl,
    kept: Boolean(saved.kept),
    returnTo: pending.returnTo,
  }
}

export async function loadAccountTokens(serverUrl: string, userToken: string) {
  return fetchAssistantTokens(serverUrl, userToken)
}

export async function disconnectAccountTokens(
  serverUrl: string,
  userToken: string,
  staleKey?: string
) {
  let keyHash: string | undefined
  if (staleKey) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(staleKey))
    keyHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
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

export async function fetchTokensModels(
  tokensUrl: string,
  apiKey: string
): Promise<TokensModelItem[]> {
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
  return (data.data ?? [])
    .map(pickTokensModel)
    .filter((item): item is TokensModelItem => item !== null)
}

export function pickDefaultTokensModel(models: TokensModelItem[]): TokensModelItem | undefined {
  const match = (re: RegExp) =>
    models
      .filter((m) => re.test(m.id))
      .sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0]
  return match(/^claude-sonnet-\d/) ?? match(/^claude-/) ?? models[0]
}
