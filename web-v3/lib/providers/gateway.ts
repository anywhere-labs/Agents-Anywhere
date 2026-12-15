// Model Gateway domain model, per-(profile, format) drift tracking, native apply helper,
// and client-side upstream model discovery.

import { sha256HexOfBytes } from "@/lib/crypto/sha256"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { controlFetchUrl, ensureDesktopAllowedOrigin } from "@/lib/platform/desktop"
import type { LocalAccountProvider, SavedByokModel } from "@/lib/storage/idb"
import type {
  AppliedBindingSummary,
  DeviceRecord,
  ModelProvider,
  ProfileEndpointConfig,
  ProfileModelEntry,
  ProfileModelMode,
  ProviderApiFormat,
  ProviderBindingInfo,
  ProviderCapabilities,
  ProviderModelSpec,
  ReasoningEffort,
  TokensModelOverrides,
} from "@/lib/types/v3"

export const TOKENS_PROFILE_ID = "tokens-anywhere"

export const ALL_PROVIDER_FORMATS: readonly ProviderApiFormat[] = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
]

export const ORCHES_COMPATIBLE_FORMATS: readonly ProviderApiFormat[] = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
]

export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]

export const EMPTY_TOKENS_OVERRIDES: TokensModelOverrides = {
  models: {},
  disabled_formats: [],
  manual_models: [],
}

/** Agents whose native config writes per-model display names (`provider-formats.ts` / `cc-switch.ts`). */
export const AGENTS_SUPPORTING_MODEL_NAME = new Set<string>(["pi", "omp", "opencode", "kilo", "qwen"])

/** Agents whose native config writes default reasoning/thinking effort. */
export const AGENTS_SUPPORTING_REASONING = new Set<string>([
  "claude",
  "codex",
  "pi",
  "omp",
  "opencode",
  "kilo",
  "minimax",
])

export interface ProfileEndpoint {
  format: ProviderApiFormat
  baseUrl: string
  /** Optional dedicated API key for this protocol (empty/undefined shares `defaultApiKey`). */
  apiKey?: string
  enabled: boolean
}

export interface TokensProfileMeta {
  tokensUrl: string
  siteHost: string
  source: "server" | "local"
  connectedAt: string | null
  refreshedAt: string | null
  availableSites: string[]
  clientId: string
  overrides: TokensModelOverrides
}

export interface ModelProviderProfile {
  id: string
  kind: "tokens-anywhere" | "custom"
  name: string
  defaultApiKey: string
  endpoints: ProfileEndpoint[]
  modelMode: ProfileModelMode
  models: ProfileModelEntry[]
  modelsFetchedAt?: number
  updatedAt: number
  syncedHash: string | null
  encrypted: boolean
  tokensMeta?: TokensProfileMeta
}

export type DriftChangeKind = "name" | "url" | "key" | "models" | "model_names" | "reasoning"

export interface BindingDriftResult {
  outdated: boolean
  kinds: DriftChangeKind[]
  expectedSummary: AppliedBindingSummary
  expectedHash: string
}

export interface ResolvedBindingPayload {
  name: string
  baseUrl: string
  apiKey: string
  format: ProviderApiFormat
  model: string
  models: string[]
  modelSpecs: ProviderModelSpec[]
  appliedHash: string
  appliedSummary: AppliedBindingSummary
}

export interface OrchesSelectableModel {
  key: string
  profileId: string
  profileName: string
  profileKind: ModelProviderProfile["kind"]
  id: string
  name: string
  format: "anthropic-messages" | "openai-responses" | "openai-completions"
  baseUrl: string
  apiKey: string
  reasoning?: ReasoningEffort | null
}

const NOT_CHAT_MODEL_RE =
  /embed|rerank|tts|whisper|transcribe|dall-e|image|audio|realtime|moderation|auto-review|computer-use|babbage|davinci/i

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "")
}

export function effectiveApiKey(
  profile: Pick<ModelProviderProfile, "defaultApiKey">,
  endpoint: Pick<ProfileEndpoint, "apiKey">
): string {
  return (endpoint.apiKey?.trim() || profile.defaultApiKey.trim())
}

export function activeEndpoints(profile: Pick<ModelProviderProfile, "endpoints">): ProfileEndpoint[] {
  return profile.endpoints.filter((ep) => ep.enabled !== false && Boolean(ep.baseUrl.trim()))
}

export function findEndpointForFormat(
  profile: Pick<ModelProviderProfile, "endpoints">,
  format: ProviderApiFormat
): ProfileEndpoint | undefined {
  return activeEndpoints(profile).find((ep) => ep.format === format)
}

/**
 * Return enabled protocol formats of `profile` supported by an agent,
 * ordered by the agent's preferred `default_format` first, then `supported_formats` order.
 */
export function compatibleFormatsForAgent(
  profile: Pick<ModelProviderProfile, "endpoints">,
  caps: ProviderCapabilities
): ProviderApiFormat[] {
  const enabledSet = new Set(activeEndpoints(profile).map((ep) => ep.format))
  const ordered = [
    caps.default_format,
    ...caps.supported_formats.filter((f) => f !== caps.default_format),
  ]
  return ordered.filter((f) => enabledSet.has(f))
}

/**
 * Return enabled models in `profile` compatible with `format`.
 * When `model.formats` is omitted or empty, the model is treated as compatible with all active endpoints.
 */
export function enabledModelsForFormat(
  profile: Pick<ModelProviderProfile, "models">,
  format: ProviderApiFormat
): ProfileModelEntry[] {
  return profile.models.filter(
    (m) =>
      m.enabled !== false &&
      Boolean(m.id.trim()) &&
      (!m.formats || m.formats.length === 0 || m.formats.includes(format))
  )
}

export function normalizeProfileModelEntries(entries: readonly ProfileModelEntry[]): ProfileModelEntry[] {
  const seen = new Set<string>()
  const out: ProfileModelEntry[] = []
  for (const raw of entries) {
    const id = raw.id?.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = raw.name?.trim()
    const formats = raw.formats
      ? Array.from(new Set(raw.formats.filter((f): f is ProviderApiFormat => ALL_PROVIDER_FORMATS.includes(f))))
      : undefined
    const reasoning =
      raw.reasoning && REASONING_EFFORTS.includes(raw.reasoning) ? raw.reasoning : undefined
    const source =
      raw.source ??
      ((raw as { origin?: "auto" | "manual" }).origin === "auto" ||
      (raw as { origin?: "auto" | "manual" }).origin === "manual"
        ? (raw as { origin?: "auto" | "manual" }).origin
        : undefined)
    out.push({
      id,
      ...(name ? { name } : {}),
      ...(formats && formats.length > 0 ? { formats } : {}),
      ...(reasoning ? { reasoning } : {}),
      enabled: raw.enabled !== false,
      ...(source ? { source } : {}),
    })
  }
  return out
}

export function normalizeProfileEndpoints(endpoints: readonly ProfileEndpoint[]): ProfileEndpoint[] {
  const byFormat = new Map<ProviderApiFormat, ProfileEndpoint>()
  for (const ep of endpoints) {
    if (!ALL_PROVIDER_FORMATS.includes(ep.format)) continue
    const baseUrl = normalizeBaseUrl(ep.baseUrl)
    const apiKey = ep.apiKey?.trim() || undefined
    byFormat.set(ep.format, {
      format: ep.format,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      enabled: ep.enabled !== false,
    })
  }
  return ALL_PROVIDER_FORMATS.map((fmt) => byFormat.get(fmt)).filter(
    (ep): ep is ProfileEndpoint => ep !== undefined
  )
}

export function profileHostSummary(profile: Pick<ModelProviderProfile, "endpoints" | "tokensMeta">): string {
  if (profile.tokensMeta?.siteHost) return profile.tokensMeta.siteHost
  const hosts: string[] = []
  for (const ep of activeEndpoints(profile)) {
    let host = ep.baseUrl
    try {
      host = new URL(ep.baseUrl).host
    } catch {
      host = ep.baseUrl.replace(/^https?:\/\//i, "").split("/")[0] || ep.baseUrl
    }
    if (host && !hosts.includes(host)) hosts.push(host)
  }
  if (hosts.length === 0) return ""
  if (hosts.length === 1) return hosts[0]
  return `${hosts[0]} +${hosts.length - 1}`
}

export function formatShortLabel(format: ProviderApiFormat): string {
  switch (format) {
    case "anthropic-messages":
      return "Anthropic"
    case "openai-responses":
      return "Responses"
    case "openai-completions":
      return "Chat"
    case "google-generative-ai":
      return "Gemini"
  }
}

export function formatFullLabel(format: ProviderApiFormat): string {
  switch (format) {
    case "anthropic-messages":
      return "Anthropic Messages"
    case "openai-responses":
      return "OpenAI Responses"
    case "openai-completions":
      return "OpenAI Chat Completions"
    case "google-generative-ai":
      return "Google Gemini"
  }
}

export function localAccountProviderToProfile(record: LocalAccountProvider): ModelProviderProfile {
  const rawEndpoints: ProfileEndpoint[] =
    record.endpoints && record.endpoints.length > 0
      ? record.endpoints.map((ep) => ({
          format: ep.format,
          baseUrl: normalizeBaseUrl(ep.baseUrl),
          ...(ep.apiKey?.trim() ? { apiKey: ep.apiKey.trim() } : {}),
          enabled: ep.enabled !== false,
        }))
      : record.baseUrl.trim()
        ? [
            {
              format: record.apiFormat,
              baseUrl: normalizeBaseUrl(record.baseUrl),
              enabled: true,
            },
          ]
        : []

  const endpoints = normalizeProfileEndpoints(rawEndpoints)
  const rawModels: ProfileModelEntry[] =
    record.modelEntries !== undefined
      ? record.modelEntries
      : (record.models.length > 0 ? record.models : record.model ? [record.model] : []).map((id) => ({
          id,
          enabled: true,
          source: "manual" as const,
        }))

  return {
    id: record.id,
    kind: "custom",
    name: record.name,
    defaultApiKey: record.apiKey,
    endpoints,
    modelMode: record.modelMode ?? "manual",
    models: normalizeProfileModelEntries(rawModels),
    ...(record.modelsFetchedAt ? { modelsFetchedAt: record.modelsFetchedAt } : {}),
    updatedAt: record.updatedAt,
    syncedHash: record.syncedHash,
    encrypted: record.encrypted,
  }
}

export function endpointsToWireConfig(endpoints: readonly ProfileEndpoint[]): ProfileEndpointConfig[] {
  return normalizeProfileEndpoints(endpoints)
    .filter((ep) => ep.enabled !== false && Boolean(ep.baseUrl))
    .map((ep) => ({
      format: ep.format,
      base_url: ep.baseUrl,
      ...(ep.apiKey?.trim() ? { api_key: ep.apiKey.trim() } : {}),
    }))
}

export async function keyFingerprint(apiKey: string): Promise<string> {
  const clean = apiKey.trim()
  if (!clean) return ""
  const bytes = new TextEncoder().encode(clean)
  const hex = await sha256HexOfBytes(bytes)
  return hex.slice(0, 8)
}

function sortedRecord<T>(rec: Record<string, T> | undefined): Record<string, T> | undefined {
  if (!rec) return undefined
  const keys = Object.keys(rec).sort()
  if (keys.length === 0) return undefined
  const out: Record<string, T> = {}
  for (const k of keys) out[k] = rec[k]
  return out
}

export async function computeAppliedSummaryHash(summary: AppliedBindingSummary): Promise<string> {
  const canonical = {
    name: summary.name.trim(),
    base_url: normalizeBaseUrl(summary.base_url),
    key_fingerprint: summary.key_fingerprint,
    format: summary.format,
    models: summary.models.map((m) => m.trim()).filter(Boolean),
    model_names: sortedRecord(summary.model_names) ?? {},
    model_reasoning: sortedRecord(summary.model_reasoning) ?? {},
  }
  const bytes = new TextEncoder().encode(JSON.stringify(canonical))
  const hex = await sha256HexOfBytes(bytes)
  return hex.slice(0, 32)
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameOptionalRecord(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined
): boolean {
  const aKeys = Object.keys(a ?? {}).sort()
  const bKeys = Object.keys(b ?? {}).sort()
  if (!sameStringArray(aKeys, bKeys)) return false
  for (const k of aKeys) {
    if (a?.[k] !== b?.[k]) return false
  }
  return true
}

/**
 * Resolve the exact native write payload, sanitized summary, and deterministic binding hash
 * for applying `profile` onto a specific `(agentId, format)`.
 *
 * Scoped strictly to `format` and the agent's supported fields so editing an unrelated protocol
 * or unsupported metadata (e.g. reasoning on an agent without reasoning support) never produces false drift.
 */
export async function resolveBindingForAgent(
  profile: ModelProviderProfile,
  agentId: string,
  format: ProviderApiFormat,
  caps: ProviderCapabilities,
  options?: {
    selectedModelId?: string
    existingBinding?: ProviderBindingInfo | null
  }
): Promise<ResolvedBindingPayload> {
  const endpoint = findEndpointForFormat(profile, format)
  if (!endpoint) {
    throw new Error(`Profile "${profile.name}" does not have an enabled ${format} endpoint`)
  }
  const apiKey = effectiveApiKey(profile, endpoint)
  const baseUrl = normalizeBaseUrl(endpoint.baseUrl)
  const name = profile.name.trim()
  const available = enabledModelsForFormat(profile, format)

  let chosenEntries: ProfileModelEntry[] = []
  if (caps.supports_multi_model) {
    const preferredPrimary =
      options?.selectedModelId?.trim() ||
      options?.existingBinding?.applied_summary.models[0]?.trim() ||
      ""
    if (preferredPrimary && available.some((m) => m.id === preferredPrimary)) {
      chosenEntries = [
        available.find((m) => m.id === preferredPrimary)!,
        ...available.filter((m) => m.id !== preferredPrimary),
      ]
    } else {
      chosenEntries = [...available]
    }
  } else {
    let chosenId = ""
    if (options?.selectedModelId !== undefined) {
      chosenId = options.selectedModelId.trim()
    } else if (options?.existingBinding) {
      const prevModel = options.existingBinding.applied_summary.models[0]?.trim() ?? ""
      if (!prevModel) {
        chosenId = caps.requires_model ? (available[0]?.id ?? "") : ""
      } else if (available.some((m) => m.id === prevModel)) {
        chosenId = prevModel
      } else {
        chosenId = available[0]?.id ?? ""
      }
    } else {
      chosenId = caps.requires_model ? (available[0]?.id ?? "") : ""
    }
    if (chosenId) {
      const found = available.find((m) => m.id === chosenId)
      chosenEntries = [found ?? { id: chosenId, enabled: true }]
    }
  }

  const models = chosenEntries.map((m) => m.id)
  const modelSpecs: ProviderModelSpec[] = chosenEntries.map((m) => ({
    id: m.id,
    ...(m.name?.trim() ? { name: m.name.trim() } : {}),
    ...(m.reasoning ? { reasoning: m.reasoning } : {}),
  }))

  const supportsName = AGENTS_SUPPORTING_MODEL_NAME.has(agentId)
  const supportsReasoning = AGENTS_SUPPORTING_REASONING.has(agentId)

  const modelNames: Record<string, string> = {}
  const modelReasoning: Record<string, ReasoningEffort> = {}
  if (supportsName) {
    for (const m of chosenEntries) {
      const trimmedName = m.name?.trim()
      if (trimmedName && trimmedName !== m.id) {
        modelNames[m.id] = trimmedName
      }
    }
  }
  if (supportsReasoning) {
    for (const m of chosenEntries) {
      if (m.reasoning) {
        modelReasoning[m.id] = m.reasoning
      }
    }
  }

  const fp = await keyFingerprint(apiKey)
  const appliedSummary: AppliedBindingSummary = {
    name,
    base_url: baseUrl,
    key_fingerprint: fp,
    format,
    models,
    ...(Object.keys(modelNames).length > 0 ? { model_names: modelNames } : {}),
    ...(Object.keys(modelReasoning).length > 0 ? { model_reasoning: modelReasoning } : {}),
  }
  const appliedHash = await computeAppliedSummaryHash(appliedSummary)

  return {
    name,
    baseUrl,
    apiKey,
    format,
    model: models[0] ?? "",
    models,
    modelSpecs,
    appliedHash,
    appliedSummary,
  }
}

export function diffBindingSummary(
  applied: AppliedBindingSummary,
  expected: AppliedBindingSummary,
  agentId: string
): DriftChangeKind[] {
  const kinds: DriftChangeKind[] = []
  if (applied.name.trim() !== expected.name.trim()) kinds.push("name")
  if (normalizeBaseUrl(applied.base_url) !== normalizeBaseUrl(expected.base_url)) kinds.push("url")
  if (applied.key_fingerprint !== expected.key_fingerprint) kinds.push("key")
  if (applied.format !== expected.format || !sameStringArray(applied.models, expected.models)) {
    kinds.push("models")
  }
  if (
    AGENTS_SUPPORTING_MODEL_NAME.has(agentId) &&
    !sameOptionalRecord(applied.model_names, expected.model_names)
  ) {
    kinds.push("model_names")
  }
  if (
    AGENTS_SUPPORTING_REASONING.has(agentId) &&
    !sameOptionalRecord(applied.model_reasoning, expected.model_reasoning)
  ) {
    kinds.push("reasoning")
  }
  return kinds
}

/**
 * Evaluate whether an existing device binding has drifted relative to the current Profile.
 * Never flags drift if the bound format's endpoint was disabled/removed? Actually if the bound
 * format is disabled/removed on the profile, returns `outdated: false` (caller handles incompatible format).
 */
export async function evaluateBindingDrift(
  profile: ModelProviderProfile,
  binding: ProviderBindingInfo,
  caps: ProviderCapabilities
): Promise<BindingDriftResult | null> {
  if (!findEndpointForFormat(profile, binding.source_format)) {
    return null
  }
  const resolved = await resolveBindingForAgent(profile, binding.agent_id, binding.source_format, caps, {
    existingBinding: binding,
  })
  const kinds = diffBindingSummary(binding.applied_summary, resolved.appliedSummary, binding.agent_id)
  const outdated = kinds.length > 0 || binding.applied_hash !== resolved.appliedHash
  return {
    outdated,
    kinds,
    expectedSummary: resolved.appliedSummary,
    expectedHash: resolved.appliedHash,
  }
}

export interface ApplyProfileAgentResult {
  agentId: string
  providerId: string
  format: ProviderApiFormat
  updatedExisting: boolean
  switched: boolean
  appliedHash: string
  appliedSummary: AppliedBindingSummary
}

/**
 * Apply (create or update in-place) a unified ModelProviderProfile onto one agent of an online device.
 * Matches existing local entry by:
 *   1. Explicit `existingLocalProviderId` (from binding list)
 *   2. Bound `(source_provider_id === profile.id && source_format === format)`
 *   3. Bound `source_provider_id === profile.id`
 *   4. Non-official entry with case-insensitive matching `name`
 */
export async function applyProfileToDeviceAgent(
  tunnelManager: DeviceTunnelManager,
  device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
  agentId: string,
  profile: ModelProviderProfile,
  options: {
    format?: ProviderApiFormat
    selectedModelId?: string
    switchAfter?: boolean
    existingLocalProviderId?: string
    existingBinding?: ProviderBindingInfo | null
    fallbackCapabilities?: ProviderCapabilities
    existingProviders?: readonly ModelProvider[]
  } = {}
): Promise<ApplyProfileAgentResult> {
  let caps = options.fallbackCapabilities
  let providers = options.existingProviders
  if (!caps || (!options.existingLocalProviderId && !providers)) {
    const listed = await tunnelManager.listProviders(device, agentId)
    caps = listed.capabilities ?? caps
    providers = listed.providers
  }
  if (!caps) {
    throw new Error(`Unable to determine provider capabilities for ${agentId}`)
  }

  const compatible = compatibleFormatsForAgent(profile, caps)
  const format = options.format ?? options.existingBinding?.source_format ?? compatible[0]
  if (!format || !caps.supported_formats.includes(format)) {
    throw new Error(`Profile "${profile.name}" has no compatible endpoint for ${agentId}`)
  }

  const resolved = await resolveBindingForAgent(profile, agentId, format, caps, {
    selectedModelId: options.selectedModelId,
    existingBinding: options.existingBinding,
  })
  if (caps.requires_model && resolved.models.length === 0) {
    throw new Error(`${agentId} requires at least one model ID`)
  }
  if (!resolved.apiKey) {
    throw new Error(`Profile "${profile.name}" is missing an API key`)
  }

  const normalizedName = resolved.name.toLowerCase()
  const matchedExistingId =
    options.existingLocalProviderId ??
    providers?.find(
      (p) => !p.official && p.source_provider_id === profile.id && p.source_format === format
    )?.id ??
    providers?.find((p) => !p.official && p.source_provider_id === profile.id)?.id ??
    providers?.find((p) => !p.official && p.name.trim().toLowerCase() === normalizedName)?.id

  const saved = await tunnelManager.saveProvider(device, {
    id: agentId,
    ...(matchedExistingId ? { provider_id: matchedExistingId } : {}),
    name: resolved.name,
    base_url: resolved.baseUrl,
    api_key: resolved.apiKey,
    api_format: resolved.format,
    model: resolved.model,
    ...(caps.supports_multi_model ? { models: resolved.models } : {}),
    model_specs: resolved.modelSpecs,
    source_provider_id: profile.id,
    source_format: resolved.format,
    applied_hash: resolved.appliedHash,
    applied_summary: resolved.appliedSummary,
  })

  let switched = false
  if (options.switchAfter) {
    await tunnelManager.switchProvider(device, agentId, saved.id, true)
    switched = true
  }

  return {
    agentId,
    providerId: saved.id,
    format: resolved.format,
    updatedExisting: Boolean(matchedExistingId),
    switched,
    appliedHash: resolved.appliedHash,
    appliedSummary: resolved.appliedSummary,
  }
}

// ---------------------------------------------------------------------------
// Upstream model directory probe (client-side, Desktop zero-CORS via proxy)
// ---------------------------------------------------------------------------

export interface EndpointProbeResult {
  format: ProviderApiFormat
  ok: boolean
  count: number
  errorKind?: "auth" | "cors_or_network" | "http" | "parse"
  errorMessage?: string
}

export interface ProbeProfileModelsResult {
  models: ProfileModelEntry[]
  fetchedAt: number
  endpointResults: EndpointProbeResult[]
  discoveredCount: number
}

function buildModelsListUrl(format: ProviderApiFormat, rawBaseUrl: string, apiKey: string): string {
  const base = normalizeBaseUrl(rawBaseUrl)
  if (format === "google-generative-ai") {
    const path = /\/v\d+(?:beta\d*)?$/i.test(base) ? `${base}/models` : `${base}/v1beta/models`
    const sep = path.includes("?") ? "&" : "?"
    return `${path}${sep}key=${encodeURIComponent(apiKey)}`
  }
  return /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`
}

function extractModelIdsFromResponse(
  format: ProviderApiFormat,
  body: unknown
): Array<{ id: string; displayName?: string }> {
  if (!body || typeof body !== "object") return []
  const rec = body as Record<string, unknown>
  if (format === "google-generative-ai" && Array.isArray(rec.models)) {
    const out: Array<{ id: string; displayName?: string }> = []
    for (const item of rec.models) {
      if (!item || typeof item !== "object") continue
      const m = item as Record<string, unknown>
      const rawName = typeof m.name === "string" ? m.name.trim() : ""
      const id = rawName.replace(/^models\//i, "")
      if (!id || NOT_CHAT_MODEL_RE.test(id)) continue
      const displayName =
        typeof m.displayName === "string" && m.displayName.trim() ? m.displayName.trim() : undefined
      out.push({ id, ...(displayName ? { displayName } : {}) })
    }
    return out
  }
  const list = Array.isArray(rec.data) ? rec.data : Array.isArray(rec.models) ? rec.models : []
  const out: Array<{ id: string; displayName?: string }> = []
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim()
      if (id && !NOT_CHAT_MODEL_RE.test(id)) out.push({ id })
      continue
    }
    if (!item || typeof item !== "object") continue
    const m = item as Record<string, unknown>
    const id = typeof m.id === "string" ? m.id.trim() : ""
    if (!id || NOT_CHAT_MODEL_RE.test(id)) continue
    const displayName =
      typeof m.display_name === "string" && m.display_name.trim()
        ? m.display_name.trim()
        : typeof m.name === "string" && m.name.trim() && m.name.trim() !== id
          ? m.name.trim()
          : undefined
    out.push({ id, ...(displayName ? { displayName } : {}) })
  }
  return out
}

export async function probeCustomProfileModels(
  profile: Pick<ModelProviderProfile, "defaultApiKey" | "endpoints" | "models">,
  signal?: AbortSignal
): Promise<ProbeProfileModelsResult> {
  const enabledEps = activeEndpoints(profile)
  const discoveredFormats = new Map<string, Set<ProviderApiFormat>>()
  const discoveredNames = new Map<string, string>()
  const discoveredOrder: string[] = []
  const endpointResults: EndpointProbeResult[] = []

  await Promise.all(
    enabledEps.map(async (ep) => {
      const apiKey = effectiveApiKey(profile, ep)
      if (!apiKey) {
        endpointResults.push({
          format: ep.format,
          ok: false,
          count: 0,
          errorKind: "auth",
          errorMessage: "API key is empty",
        })
        return
      }
      const url = buildModelsListUrl(ep.format, ep.baseUrl, apiKey)
      try {
        await ensureDesktopAllowedOrigin(url)
        const headers: Record<string, string> = { Accept: "application/json" }
        if (ep.format === "anthropic-messages") {
          headers["x-api-key"] = apiKey
          headers["anthropic-version"] = "2023-06-01"
        } else if (ep.format !== "google-generative-ai") {
          headers.Authorization = `Bearer ${apiKey}`
        }
        const res = await fetch(controlFetchUrl(url), { method: "GET", headers, signal })
        if (res.status === 401 || res.status === 403) {
          endpointResults.push({
            format: ep.format,
            ok: false,
            count: 0,
            errorKind: "auth",
            errorMessage: `HTTP ${res.status}`,
          })
          return
        }
        if (!res.ok) {
          endpointResults.push({
            format: ep.format,
            ok: false,
            count: 0,
            errorKind: "http",
            errorMessage: `HTTP ${res.status}`,
          })
          return
        }
        const json = await res.json().catch(() => null)
        if (!json) {
          endpointResults.push({
            format: ep.format,
            ok: false,
            count: 0,
            errorKind: "parse",
            errorMessage: "Invalid JSON response",
          })
          return
        }
        const found = extractModelIdsFromResponse(ep.format, json)
        for (const item of found) {
          if (!discoveredFormats.has(item.id)) {
            discoveredFormats.set(item.id, new Set())
            discoveredOrder.push(item.id)
          }
          discoveredFormats.get(item.id)!.add(ep.format)
          if (item.displayName && !discoveredNames.has(item.id)) {
            discoveredNames.set(item.id, item.displayName)
          }
        }
        endpointResults.push({ format: ep.format, ok: true, count: found.length })
      } catch (err) {
        const isAbort = err instanceof Error && err.name === "AbortError"
        if (isAbort) throw err
        endpointResults.push({
          format: ep.format,
          ok: false,
          count: 0,
          errorKind: "cors_or_network",
          errorMessage: err instanceof Error ? err.message : String(err),
        })
      }
    })
  )

  const existingById = new Map(profile.models.map((m) => [m.id, m]))
  const merged: ProfileModelEntry[] = []
  const seen = new Set<string>()

  for (const id of discoveredOrder) {
    seen.add(id)
    const prev = existingById.get(id)
    const formats = Array.from(discoveredFormats.get(id) ?? [])
    const name = prev?.name?.trim() || discoveredNames.get(id)
    merged.push({
      id,
      ...(name ? { name } : {}),
      ...(formats.length > 0 ? { formats } : {}),
      ...(prev?.reasoning ? { reasoning: prev.reasoning } : {}),
      enabled: prev ? prev.enabled !== false : true,
      source: "auto",
    })
  }

  // Always preserve user-added manual entries (even if absent from upstream discovery).
  for (const prev of profile.models) {
    if (seen.has(prev.id)) continue
    if (prev.source === "manual" || !discoveredOrder.length) {
      seen.add(prev.id)
      merged.push(prev)
    }
  }

  return {
    models: normalizeProfileModelEntries(merged),
    fetchedAt: Date.now(),
    endpointResults,
    discoveredCount: discoveredOrder.length,
  }
}

// ---------------------------------------------------------------------------
// Orches Browser Assistant unified model catalog derivation
// ---------------------------------------------------------------------------

function preferredOrchesFormat(
  modelId: string,
  available: readonly ("anthropic-messages" | "openai-responses" | "openai-completions")[]
): "anthropic-messages" | "openai-responses" | "openai-completions" {
  const lower = modelId.toLowerCase()
  const prefer: readonly ("anthropic-messages" | "openai-responses" | "openai-completions")[] =
    /^(claude|deepseek)/.test(lower)
      ? ["anthropic-messages", "openai-completions", "openai-responses"]
      : /^(gpt|o\d|codex|chatgpt)/.test(lower)
        ? ["openai-responses", "openai-completions", "anthropic-messages"]
        : ["openai-completions", "anthropic-messages", "openai-responses"]
  for (const fmt of prefer) {
    if (available.includes(fmt)) return fmt
  }
  return available[0]
}

export interface MigratedByokPlan {
  legacyIds: string[]
  name: string
  defaultApiKey: string
  endpoints: ProfileEndpoint[]
  models: ProfileModelEntry[]
}

/**
 * Group legacy Orches `SavedByokModel[]` entries into clean schema-v2 Profile creation plans
 * so existing BYOK users seamlessly transition into the unified Model Gateway without losing keys or models.
 */
export function buildLegacyByokMigrationPlans(
  legacyModels: readonly SavedByokModel[],
  existingProfiles: readonly ModelProviderProfile[]
): MigratedByokPlan[] {
  if (legacyModels.length === 0) return []

  const existingSignatures = new Set<string>()
  for (const p of existingProfiles) {
    if (p.kind !== "custom") continue
    for (const ep of activeEndpoints(p)) {
      const key = effectiveApiKey(p, ep)
      for (const m of p.models) {
        existingSignatures.add(`${ep.format}::${normalizeBaseUrl(ep.baseUrl)}::${key}::${m.id}`)
      }
    }
  }

  const groups = new Map<string, SavedByokModel[]>()
  for (const item of legacyModels) {
    const baseUrl = normalizeBaseUrl(item.baseUrl)
    const model = item.model.trim()
    const apiKey = item.apiKey.trim()
    if (!baseUrl || !model) continue
    const sig = `${item.format}::${baseUrl}::${apiKey}::${model}`
    if (existingSignatures.has(sig)) continue

    let host = baseUrl
    try {
      host = new URL(baseUrl).host
    } catch {
      // keep normalized baseUrl
    }
    const groupKey = apiKey ? `${host}::${apiKey}` : `${item.format}::${baseUrl}`
    const list = groups.get(groupKey) ?? []
    list.push({ ...item, baseUrl, model, apiKey })
    groups.set(groupKey, list)
  }

  const plans: MigratedByokPlan[] = []
  for (const items of groups.values()) {
    const first = items[0]!
    const epByFormat = new Map<ProviderApiFormat, ProfileEndpoint>()
    const modelFormats = new Map<string, Set<ProviderApiFormat>>()
    const modelNames = new Map<string, string>()

    for (const item of items) {
      if (!epByFormat.has(item.format)) {
        epByFormat.set(item.format, {
          format: item.format,
          baseUrl: item.baseUrl,
          enabled: true,
        })
      }
      const set = modelFormats.get(item.model) ?? new Set<ProviderApiFormat>()
      set.add(item.format)
      modelFormats.set(item.model, set)
      const trimmedName = item.name.trim()
      if (trimmedName && trimmedName !== item.model && !modelNames.has(item.model)) {
        modelNames.set(item.model, trimmedName)
      }
    }

    let fallbackHost = first.baseUrl
    try {
      fallbackHost = new URL(first.baseUrl).host
    } catch {
      // keep raw
    }
    const profileName =
      items.length === 1
        ? (first.name.trim() || fallbackHost || first.model).slice(0, 120)
        : (fallbackHost || first.name.trim() || "Custom Provider").slice(0, 120)

    const endpoints = normalizeProfileEndpoints(Array.from(epByFormat.values()))
    const models: ProfileModelEntry[] = Array.from(modelFormats.entries()).map(([id, fmts]) => ({
      id,
      ...(modelNames.has(id) ? { name: modelNames.get(id) } : {}),
      formats: Array.from(fmts),
      enabled: true,
      source: "manual",
    }))

    plans.push({
      legacyIds: items.map((i) => i.id),
      name: profileName,
      defaultApiKey: first.apiKey,
      endpoints,
      models,
    })
  }
  return plans
}

export function deriveOrchesModelsFromProfiles(
  profiles: readonly ModelProviderProfile[]
): OrchesSelectableModel[] {
  const out: OrchesSelectableModel[] = []
  for (const profile of profiles) {
    const eps = activeEndpoints(profile).filter(
      (ep): ep is ProfileEndpoint & { format: "anthropic-messages" | "openai-responses" | "openai-completions" } =>
        ep.format === "anthropic-messages" ||
        ep.format === "openai-responses" ||
        ep.format === "openai-completions"
    )
    if (eps.length === 0) continue
    const epByFormat = new Map(eps.map((ep) => [ep.format, ep]))

    for (const model of profile.models) {
      if (model.enabled === false || !model.id.trim()) continue
      const candidateFormats = eps
        .map((ep) => ep.format)
        .filter((fmt) => !model.formats || model.formats.length === 0 || model.formats.includes(fmt))
      if (candidateFormats.length === 0) continue
      const chosenFormat = preferredOrchesFormat(model.id, candidateFormats)
      const ep = epByFormat.get(chosenFormat)
      if (!ep) continue
      const apiKey = effectiveApiKey(profile, ep)
      if (!apiKey) continue
      out.push({
        key: `${profile.id}::${model.id}`,
        profileId: profile.id,
        profileName: profile.name,
        profileKind: profile.kind,
        id: model.id,
        name: model.name?.trim() || model.id,
        format: chosenFormat,
        baseUrl: normalizeBaseUrl(ep.baseUrl),
        apiKey,
        ...(model.reasoning ? { reasoning: model.reasoning } : {}),
      })
    }
  }
  return out
}
