// Magpie Model Gateway client helpers (v3):
//   - 15 supported built-in agents (excluding kilo / amp / auggie)
//   - Deterministic `aa-*` Magpie provider ID derivation matching Connector v3
//   - ModelProviderProfile -> `magpie_sync_provider` payload builder
//   - Sync drift comparison against live Magpie providers
//   - Native-first model partitioning & default flagship selection

import { inspectRpcError, isMethodNotFound } from "@/lib/errors/rpc-error"
import type {
  MagpieModelEntry,
  MagpieProviderSummary,
  MagpieSyncEndpointInput,
} from "@/lib/generated/agents"
import {
  activeEndpoints,
  normalizeBaseUrl,
  TOKENS_PROFILE_ID,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import type { ProviderApiFormat } from "@/lib/types/v3"

export type MagpieProtocol = "chat" | "responses" | "anthropic" | "gemini"

export const AA_MAGPIE_PROVIDER_PREFIX = "aa-"
export const AA_MAGPIE_TOKENS_PROVIDER_ID = "aa-tokens-anywhere"

/**
 * The 15 built-in agents whose native configs are managed by the Magpie Model Gateway.
 * Intentionally excludes `kilo` (unsupported by Magpie), `amp`, and `auggie` (own cloud login).
 */
export const MAGPIE_SUPPORTED_AGENT_IDS: readonly string[] = [
  "claude",
  "codex",
  "antigravity",
  "dsh",
  "opencode",
  "pi",
  "cursor",
  "kimi",
  "minimax",
  "copilot",
  "qwen",
  "goose",
  "workbuddy",
  "qoder",
  "codebuddy",
]

const MAGPIE_SUPPORTED_AGENT_SET = new Set<string>(MAGPIE_SUPPORTED_AGENT_IDS)

export function isMagpieSupportedAgent(agentId: string): boolean {
  return MAGPIE_SUPPORTED_AGENT_SET.has(agentId)
}

/**
 * Returns true when an RPC error indicates the connected device runs an older Connector
 * without `aa.v3.Agents/magpie_*` methods (triggers clean legacy CC Switch fallback).
 */
export function isMagpieUnsupportedError(err: unknown): boolean {
  if (isMethodNotFound(err)) return true
  const info = inspectRpcError(err)
  const code = (info.meshCode ?? info.code ?? "").toLowerCase()
  if (code === "unimplemented" || code === "method_not_found") return true
  return /unknown method|method_not_found|unimplemented/i.test(info.message)
}

export function providerFormatToMagpieProtocol(format: ProviderApiFormat): MagpieProtocol {
  switch (format) {
    case "anthropic-messages":
      return "anthropic"
    case "openai-responses":
      return "responses"
    case "openai-completions":
      return "chat"
    case "google-generative-ai":
      return "gemini"
  }
}

export function magpieProtocolToProviderFormat(protocol: MagpieProtocol): ProviderApiFormat {
  switch (protocol) {
    case "anthropic":
      return "anthropic-messages"
    case "responses":
      return "openai-responses"
    case "chat":
      return "openai-completions"
    case "gemini":
      return "google-generative-ai"
  }
}

/**
 * Mirrors `connector-v3/src/runtime/magpie/constants.ts#buildAaMagpieProviderId` byte-for-byte
 * so AA can match saved profiles to synced `aa-*` entries on any device.
 */
export function buildAaMagpieProviderId(sourceProfileId: string): string {
  if (sourceProfileId === TOKENS_PROFILE_ID || sourceProfileId === AA_MAGPIE_TOKENS_PROVIDER_ID) {
    return AA_MAGPIE_TOKENS_PROVIDER_ID
  }
  const trimmed = sourceProfileId.trim().toLowerCase()
  if (trimmed.startsWith(AA_MAGPIE_PROVIDER_PREFIX) && /^[a-z0-9-]+$/.test(trimmed)) {
    return trimmed.slice(0, 64)
  }
  const slug = trimmed
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56)
  return `${AA_MAGPIE_PROVIDER_PREFIX}${slug || "custom"}`
}

export interface MagpieSyncProviderPayload {
  source_provider_id: string
  magpie_provider_id: string
  name: string
  default_api_key: string | null
  endpoints: MagpieSyncEndpointInput[]
  models: string[]
  searches: boolean
  off: boolean
}

/**
 * Convert an AA `ModelProviderProfile` (Tokens Anywhere or Custom) into a single atomic
 * `magpie_sync_provider` payload carrying all enabled protocol endpoints and models.
 */
export function profileToMagpieSyncInput(profile: ModelProviderProfile): MagpieSyncProviderPayload {
  const defaultKey = profile.defaultApiKey.trim()
  const endpoints: MagpieSyncEndpointInput[] = []
  const seenProtos = new Set<MagpieProtocol>()

  for (const ep of activeEndpoints(profile)) {
    const protocol = providerFormatToMagpieProtocol(ep.format)
    if (seenProtos.has(protocol)) continue
    seenProtos.add(protocol)
    const epKey = ep.apiKey?.trim()
    endpoints.push({
      protocol,
      base_url: normalizeBaseUrl(ep.baseUrl),
      ...(epKey && epKey !== defaultKey ? { api_key: epKey } : {}),
    })
  }

  const models: string[] = []
  const seenModels = new Set<string>()
  for (const m of profile.models) {
    if (m.enabled === false) continue
    const id = m.id.trim()
    if (!id || seenModels.has(id)) continue
    seenModels.add(id)
    models.push(id)
  }

  return {
    source_provider_id: profile.id,
    magpie_provider_id: buildAaMagpieProviderId(profile.id),
    name: profile.name.trim() || (profile.kind === "tokens-anywhere" ? "Tokens Anywhere" : profile.id),
    default_api_key: defaultKey || null,
    endpoints,
    models,
    searches: profile.kind === "tokens-anywhere",
    off: false,
  }
}

export interface MagpieProfileSyncState {
  synced: boolean
  needsUpdate: boolean
  provider: MagpieProviderSummary | null
}

/**
 * Compare an AA `ModelProviderProfile` against a device's current Magpie providers
 * to detect whether it is already synced or has local edits pending re-sync.
 */
export function compareProfileWithMagpieProviders(
  profile: ModelProviderProfile,
  providers: readonly MagpieProviderSummary[]
): MagpieProfileSyncState {
  const targetId = buildAaMagpieProviderId(profile.id)
  const existing = providers.find((p) => p.id === targetId) ?? null
  if (!existing) {
    return { synced: false, needsUpdate: false, provider: null }
  }
  const desired = profileToMagpieSyncInput(profile)
  let needsUpdate = false

  if (existing.name !== desired.name) needsUpdate = true
  if (existing.off) needsUpdate = true
  if (desired.default_api_key && !existing.has_key) needsUpdate = true

  // Check endpoint URLs
  const desiredUrlByProto = new Map<MagpieProtocol, string>(
    desired.endpoints.map((ep) => [ep.protocol, normalizeBaseUrl(ep.base_url)])
  )
  for (const proto of ["chat", "responses", "anthropic", "gemini"] as const) {
    const want = desiredUrlByProto.get(proto) ?? null
    const have = existing.endpoints[proto] ? normalizeBaseUrl(existing.endpoints[proto]!) : null
    if (want !== have) {
      needsUpdate = true
      break
    }
  }

  // Check enabled models list when desired specifies models
  if (!needsUpdate && desired.models.length > 0) {
    const haveSet = new Set(existing.models)
    if (haveSet.size !== desired.models.length || desired.models.some((m) => !haveSet.has(m))) {
      needsUpdate = true
    }
  }

  return { synced: true, needsUpdate, provider: existing }
}

export function partitionMagpieModels(models: readonly MagpieModelEntry[]): {
  nativeModels: MagpieModelEntry[]
  otherModels: MagpieModelEntry[]
} {
  const nativeModels: MagpieModelEntry[] = []
  const otherModels: MagpieModelEntry[] = []
  for (const m of models) {
    if (m.native_match) nativeModels.push(m)
    else otherModels.push(m)
  }
  return { nativeModels, otherModels }
}

const PREFERRED_MODEL_PATTERNS: readonly RegExp[] = [
  /claude-sonnet-4/i,
  /claude-opus-4/i,
  /claude-3[-.]7|claude-3[-.]5-sonnet/i,
  /gpt-5/i,
  /gpt-4\.1|gpt-4o/i,
  /gemini-2\.5-pro|gemini-2\.5-flash/i,
  /deepseek-chat|deepseek-v/i,
  /kimi-k/i,
  /minimax-m/i,
  /qwen3|qwen-2\.5-coder/i,
]

function rankModelPriority(model: MagpieModelEntry): number {
  const slash = model.id.indexOf("/")
  const bare = slash >= 0 ? model.id.slice(slash + 1) : model.id
  for (let i = 0; i < PREFERRED_MODEL_PATTERNS.length; i++) {
    if (PREFERRED_MODEL_PATTERNS[i].test(bare)) return i
  }
  return PREFERRED_MODEL_PATTERNS.length
}

/**
 * Pick the best default Magpie model ref (`<provider>/<model>`) for 1-click onboarding/sign-in.
 * Strongly prefers `preferredProviderId` + `native_match === true` + flagship model order.
 */
export function pickBestMagpieModelForAgent(
  models: readonly MagpieModelEntry[],
  preferredProviderId?: string | null
): MagpieModelEntry | null {
  if (models.length === 0) return null
  const scoreBucket = (m: MagpieModelEntry): number => {
    const matchesProvider = preferredProviderId ? m.provider_id === preferredProviderId : true
    if (matchesProvider && m.native_match) return 0
    if (matchesProvider) return 1
    if (m.native_match) return 2
    return 3
  }
  const sorted = [...models].sort((a, b) => {
    const bucketDiff = scoreBucket(a) - scoreBucket(b)
    if (bucketDiff !== 0) return bucketDiff
    const rankDiff = rankModelPriority(a) - rankModelPriority(b)
    if (rankDiff !== 0) return rankDiff
    return a.display_name.localeCompare(b.display_name)
  })
  return sorted[0] ?? null
}
