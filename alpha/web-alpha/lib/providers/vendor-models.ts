// First-party Model Vendor classification, native-vendor flagship matching,
// clean display-name normalization, and native `apply_agent_config` payload builders.
// Zero external daemon / zero Magpie dependency.

import { inspectRpcError, isMethodNotFound } from "@/lib/errors/rpc-error"
import type {
  AgentConfigModelSpec,
  ProfileEndpointInput,
} from "@/lib/generated/agents"
import {
  activeEndpoints,
  normalizeBaseUrl,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import type { ProviderApiFormat } from "@/lib/types/v3"

export type ModelVendorId =
  | "anthropic"
  | "openai"
  | "google"
  | "deepseek"
  | "moonshot"
  | "minimax"
  | "qwen"
  | "zhipu"
  | "other"

export const MODEL_VENDOR_ORDER: readonly ModelVendorId[] = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "moonshot",
  "minimax",
  "qwen",
  "zhipu",
  "other",
]

export const MODEL_VENDOR_LABELS: Readonly<Record<ModelVendorId, { zh: string; en: string }>> = {
  anthropic: { zh: "Anthropic", en: "Anthropic" },
  openai: { zh: "OpenAI", en: "OpenAI" },
  google: { zh: "Google", en: "Google" },
  deepseek: { zh: "DeepSeek", en: "DeepSeek" },
  moonshot: { zh: "Kimi / Moonshot", en: "Kimi / Moonshot" },
  minimax: { zh: "MiniMax", en: "MiniMax" },
  qwen: { zh: "通义千问 (Qwen)", en: "Qwen" },
  zhipu: { zh: "智谱 (GLM)", en: "Zhipu (GLM)" },
  other: { zh: "其他厂商", en: "Other" },
}

export function vendorDisplayLabel(vendor: ModelVendorId, isZh: boolean): string {
  const entry = MODEL_VENDOR_LABELS[vendor] ?? MODEL_VENDOR_LABELS.other
  return isZh ? entry.zh : entry.en
}

/** Agents whose native config files AA can write directly (zero local proxy). */
export const NATIVE_CONFIGURABLE_AGENT_IDS: readonly string[] = [
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "pi",
  "omp",
  "opencode",
  "kilo",
  "kimi",
  "qwen",
  "goose",
  "minimax",
  "copilot",
]

const NATIVE_CONFIGURABLE_SET = new Set<string>(NATIVE_CONFIGURABLE_AGENT_IDS)

export function isNativeConfigurableAgent(agentId: string): boolean {
  return NATIVE_CONFIGURABLE_SET.has(agentId)
}

/**
 * Returns true when an RPC error indicates the connected device runs an older `beta.7` Connector
 * without `aa.v3.Agents/list_agent_configs` / `apply_agent_config` methods.
 */
export function isAgentConfigUnsupportedError(err: unknown): boolean {
  if (isMethodNotFound(err)) return true
  const info = inspectRpcError(err)
  const code = (info.meshCode ?? info.code ?? "").toLowerCase()
  if (code === "unimplemented" || code === "method_not_found") return true
  return /unknown method|method_not_found|unimplemented/i.test(info.message)
}

export function stripModelProviderPrefix(modelId: string): string {
  const withoutWrapper = modelId
    .trim()
    .replace(/^custom_provider:magpie\//i, "")
    .replace(/^custom_provider:[^/]+\//i, "")
    .replace(/^magpie\//i, "")
    .replace(/^auto\//i, "")
    .replace(/^group\//i, "")
  const slash = withoutWrapper.indexOf("/")
  if (slash >= 0) return withoutWrapper.slice(slash + 1)
  const tilde = withoutWrapper.indexOf("~")
  if (tilde >= 0) return withoutWrapper.slice(tilde + 1)
  return withoutWrapper
}

/** Classifies a bare or prefixed model ID into its upstream vendor. */
export function detectModelVendor(modelId: string): ModelVendorId {
  const bare = stripModelProviderPrefix(modelId).toLowerCase()
  if (/^claude\b|anthropic\/claude/.test(bare)) return "anthropic"
  if (/^gpt-|^o[1-9]\b|^codex|openai\/(gpt-|o[1-9]|codex)/.test(bare)) return "openai"
  if (/^gemini|google\/gemini/.test(bare)) return "google"
  if (/^deepseek/.test(bare)) return "deepseek"
  if (/^kimi|^moonshot/.test(bare)) return "moonshot"
  if (/^minimax|^abab/.test(bare)) return "minimax"
  if (/^qwen|^qwq/.test(bare)) return "qwen"
  if (/^glm[-_]|^chatglm|zhipu/.test(bare)) return "zhipu"
  return "other"
}

const AGENT_NATIVE_VENDORS: Readonly<Record<string, readonly ModelVendorId[]>> = {
  claude: ["anthropic"],
  codex: ["openai"],
  gemini: ["google"],
  antigravity: ["google"],
  dsh: ["deepseek"],
  kimi: ["moonshot"],
  minimax: ["minimax"],
  qwen: ["qwen"],
}

const GENERAL_VENDOR_PRIORITY: Readonly<Record<ModelVendorId, number>> = {
  anthropic: 90,
  openai: 80,
  google: 70,
  deepseek: 60,
  moonshot: 50,
  minimax: 45,
  qwen: 40,
  zhipu: 35,
  other: 10,
}

export function nativeVendorsForAgent(agentId: string): readonly ModelVendorId[] | null {
  return AGENT_NATIVE_VENDORS[agentId] ?? null
}

export function isDedicatedFamilyAgent(agentId: string): boolean {
  return nativeVendorsForAgent(agentId) !== null
}

export interface VendorModelGroup<T extends { id: string }> {
  vendor: ModelVendorId
  models: T[]
}

export function groupModelsByVendor<T extends { id: string }>(
  models: readonly T[]
): VendorModelGroup<T>[] {
  const map = new Map<ModelVendorId, T[]>()
  for (const m of models) {
    const v = detectModelVendor(m.id)
    const bucket = map.get(v)
    if (bucket) bucket.push(m)
    else map.set(v, [m])
  }
  const groups: VendorModelGroup<T>[] = []
  for (const v of MODEL_VENDOR_ORDER) {
    const list = map.get(v)
    if (list && list.length > 0) groups.push({ vendor: v, models: list })
  }
  return groups
}

export function defaultVisibleBareModelIdsForAgent(
  agentId: string,
  models: readonly { id: string }[],
  filterNativeModels = true
): string[] {
  const allIds = models.map((m) => stripModelProviderPrefix(m.id)).filter(Boolean)
  if (!filterNativeModels) return allIds
  const native = nativeVendorsForAgent(agentId)
  if (!native || native.length === 0) return allIds
  const nativeSet = new Set<ModelVendorId>(native)
  const filtered = allIds.filter((id) => nativeSet.has(detectModelVendor(id)))
  return filtered.length > 0 ? filtered : allIds
}

function extractNumericVersion(bareLower: string): number {
  const stripped = bareLower.replace(/\b20\d{6}\b/g, "").replace(/\b20\d{2}-\d{2}-\d{2}\b/g, "")
  const patterns = [
    /(?:claude-(?:opus|sonnet|haiku)|gpt|gemini|deepseek-[rv]?|kimi-k|minimax-m|qwen|glm)[-_]?(\d+)(?:[.-](\d+))?/,
    /\bo(\d+)(?:[.-](\d+))?/,
    /(?:^|[-_])v?(\d+)(?:[.-](\d+))?(?=$|[-_])/,
  ]
  for (const re of patterns) {
    const m = re.exec(stripped)
    if (m) {
      const major = Number.parseInt(m[1]!, 10)
      const minor = m[2] ? Number.parseInt(m[2], 10) : 0
      if (Number.isFinite(major)) return major * 100 + (Number.isFinite(minor) ? minor : 0)
    }
  }
  return 0
}

function flagshipTierScore(bareLower: string): { tier: number; subtier: number } {
  if (/embed|tts|whisper|dall-e|image|audio|moderation|rerank/.test(bareLower)) {
    return { tier: 0, subtier: 0 }
  }
  if (/haiku|mini|nano|lite|micro|small|fast/.test(bareLower)) {
    return { tier: 1, subtier: 0 }
  }
  if (/flash/.test(bareLower)) {
    return { tier: 1.5, subtier: 0 }
  }
  if (/opus/.test(bareLower)) return { tier: 3, subtier: 3 }
  if (/sonnet/.test(bareLower)) return { tier: 3, subtier: 2 }
  if (/astra|carbon|pro|max|ultra|reasoner|thinking/.test(bareLower)) return { tier: 3, subtier: 2 }
  if (/sol|argon|codex|coder/.test(bareLower)) return { tier: 3, subtier: 1 }
  return { tier: 2.5, subtier: 0 }
}

export interface ProfileAgentModelRecommendation {
  modelId: string | null
  displayName: string | null
  nativeMatch: boolean
  sortedModels: Array<{ id: string; displayName: string; nativeMatch: boolean }>
}

export function recommendModelFromProfileForAgent(
  profile: ModelProviderProfile,
  agentId: string
): ProfileAgentModelRecommendation {
  const enabled = profile.models.filter((m) => m.enabled !== false && m.id.trim().length > 0)
  if (enabled.length === 0) {
    return { modelId: null, displayName: null, nativeMatch: false, sortedModels: [] }
  }
  const native = nativeVendorsForAgent(agentId)
  const nativeSet = native ? new Set<ModelVendorId>(native) : null

  const candidates = enabled.map((m) => {
    const id = m.id.trim()
    const vendor = detectModelVendor(id)
    return {
      id,
      displayName: cleanModelDisplayName(m.name?.trim() || id),
      vendor,
      nativeMatch: nativeSet ? nativeSet.has(vendor) : true,
    }
  })

  candidates.sort((a, b) => {
    if (a.nativeMatch !== b.nativeMatch) return a.nativeMatch ? -1 : 1
    const aTier = flagshipTierScore(a.id.toLowerCase())
    const bTier = flagshipTierScore(b.id.toLowerCase())
    if (aTier.tier !== bTier.tier) return bTier.tier - aTier.tier
    if (!nativeSet) {
      const fa = GENERAL_VENDOR_PRIORITY[a.vendor] ?? 0
      const fb = GENERAL_VENDOR_PRIORITY[b.vendor] ?? 0
      if (fa !== fb) return fb - fa
    }
    const aVer = extractNumericVersion(a.id.toLowerCase())
    const bVer = extractNumericVersion(b.id.toLowerCase())
    if (aVer !== bVer) return bVer - aVer
    if (aTier.subtier !== bTier.subtier) return bTier.subtier - aTier.subtier
    return a.displayName.localeCompare(b.displayName)
  })

  const top = candidates[0]!
  return {
    modelId: top.id,
    displayName: top.displayName,
    nativeMatch: top.nativeMatch,
    sortedModels: candidates.map(({ id, displayName, nativeMatch }) => ({
      id,
      displayName,
      nativeMatch,
    })),
  }
}

/** Strips any raw routing/provider prefixes if an agent echoes a raw model ID. */
export function cleanModelDisplayName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return trimmed
  if (/\s/.test(trimmed)) {
    return trimmed.replace(/\s*·\s*routing group\s*$/i, "").trim()
  }
  let cleaned = trimmed
    .replace(/^custom_provider:magpie\//i, "")
    .replace(/^custom_provider:[^/]+\//i, "")
    .replace(/^magpie\//i, "")
    .replace(/^auto\//i, "")
    .replace(/^group\//i, "")
  if (/^aa-[a-z0-9._-]+\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^aa-[a-z0-9._-]+\//i, "")
  } else if (/^aa-[a-z0-9._-]+~/i.test(cleaned)) {
    cleaned = cleaned.replace(/^aa-[a-z0-9._-]+~/i, "")
  }
  return cleaned
}

export interface NativeApplyConfigPayload {
  profile_id: string
  profile_name: string
  api_key: string | null
  api_format?: ProviderApiFormat | null
  endpoints: ProfileEndpointInput[]
  models: AgentConfigModelSpec[]
  default_model?: string | null
  model_ids?: string[] | null
  best_only?: boolean
}

/**
 * Converts a `ModelProviderProfile` (Tokens Anywhere or Custom) plus optional per-agent
 * selected model IDs & default model into a typed `apply_agent_config` RPC payload.
 */
export function profileToApplyConfigInput(
  profile: ModelProviderProfile,
  options: {
    selectedModelIds?: readonly string[] | ReadonlySet<string> | null
    defaultModel?: string | null
    apiFormat?: ProviderApiFormat | null
    bestOnly?: boolean
  } = {}
): NativeApplyConfigPayload {
  const defaultKey = profile.defaultApiKey.trim()
  const endpoints: ProfileEndpointInput[] = activeEndpoints(profile).map((ep) => {
    const epKey = ep.apiKey?.trim()
    return {
      format: ep.format,
      base_url: normalizeBaseUrl(ep.baseUrl),
      ...(epKey && epKey !== defaultKey ? { api_key: epKey } : {}),
      enabled: true,
    }
  })

  const selectedSet = options.selectedModelIds
    ? new Set(Array.from(options.selectedModelIds).map((id) => id.trim()).filter(Boolean))
    : null

  const models: AgentConfigModelSpec[] = []
  const seen = new Set<string>()
  for (const m of profile.models) {
    if (m.enabled === false) continue
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    if (selectedSet && !selectedSet.has(id)) continue
    seen.add(id)
    const cleanName = m.name?.trim() ? cleanModelDisplayName(m.name.trim()) : undefined
    models.push({
      id,
      ...(cleanName && cleanName !== id ? { name: cleanName } : {}),
      ...(m.reasoning ? { reasoning: m.reasoning } : {}),
      ...(m.formats && m.formats.length === 1 ? { format: m.formats[0] } : {}),
    })
  }

  return {
    profile_id: profile.id,
    profile_name: profile.name.trim() || profile.id,
    api_key: defaultKey || null,
    ...(options.apiFormat ? { api_format: options.apiFormat } : {}),
    endpoints,
    models,
    ...(options.defaultModel ? { default_model: options.defaultModel } : {}),
    ...(options.bestOnly ? { best_only: true } : {}),
  }
}
