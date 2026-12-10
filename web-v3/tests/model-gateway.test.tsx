import { afterEach, describe, expect, it, vi } from "vitest"

import { fallbackProviderCapabilities } from "@/components/workbench/agent-models"
import { buildTokensProfile, fetchTokensCatalog } from "@/lib/assistant/tokens"
import {
  applyProfileToDeviceAgent,
  buildLegacyByokMigrationPlans,
  compatibleFormatsForAgent,
  deriveOrchesModelsFromProfiles,
  endpointsToWireConfig,
  evaluateBindingDrift,
  normalizeProfileModelEntries,
  resolveBindingForAgent,
  TOKENS_PROFILE_ID,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import type { ProviderBindingInfo } from "@/lib/types/v3"

function makeMultiProtocolProfile(overrides?: Partial<ModelProviderProfile>): ModelProviderProfile {
  return {
    id: "prof-team",
    kind: "custom",
    name: "Team Relay",
    defaultApiKey: "sk-default-1",
    endpoints: [
      { format: "anthropic-messages", baseUrl: "https://relay.example.com/anthropic", enabled: true },
      { format: "openai-responses", baseUrl: "https://relay.example.com/v1", enabled: true },
      { format: "openai-completions", baseUrl: "https://relay.example.com/v1", enabled: true },
      { format: "google-generative-ai", baseUrl: "https://relay.example.com/gemini", apiKey: "sk-gemini-only", enabled: true },
    ],
    modelMode: "manual",
    models: [
      {
        id: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        formats: ["anthropic-messages"],
        reasoning: "high",
        enabled: true,
        source: "manual",
      },
      {
        id: "gpt-5.4",
        name: "GPT-5.4",
        formats: ["openai-responses", "openai-completions"],
        reasoning: "medium",
        enabled: true,
        source: "manual",
      },
      {
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        formats: ["google-generative-ai"],
        enabled: true,
        source: "manual",
      },
    ],
    updatedAt: 1000,
    syncedHash: "abc",
    encrypted: false,
    ...overrides,
  }
}

describe("Model Gateway domain logic: multi-protocol drift isolation, apply in-place, Tokens catalog & BYOK migration", () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it("isolates drift per (profile, format) and per agent capability so unrelated edits never false-positive", async () => {
    const profile = makeMultiProtocolProfile()
    const claudeCaps = fallbackProviderCapabilities("claude")
    const codexCaps = fallbackProviderCapabilities("codex")
    const piCaps = fallbackProviderCapabilities("pi")
    const agyCaps = fallbackProviderCapabilities("antigravity")

    // Apply initial bindings for Claude (follow default), Codex (pinned gpt-5.4), Pi (anthropic), Antigravity (gemini)
    const claudeInit = await resolveBindingForAgent(profile, "claude", "anthropic-messages", claudeCaps)
    const codexInit = await resolveBindingForAgent(profile, "codex", "openai-responses", codexCaps, {
      selectedModelId: "gpt-5.4",
    })
    const piInit = await resolveBindingForAgent(profile, "pi", "anthropic-messages", piCaps)
    const agyInit = await resolveBindingForAgent(profile, "antigravity", "google-generative-ai", agyCaps)

    const toBinding = (
      agentId: string,
      resolved: Awaited<ReturnType<typeof resolveBindingForAgent>>
    ): ProviderBindingInfo => ({
      agent_id: agentId,
      local_provider_id: `local-${agentId}`,
      source_provider_id: profile.id,
      source_format: resolved.format,
      applied_hash: resolved.appliedHash,
      applied_summary: resolved.appliedSummary,
      applied_at: "2026-12-10T00:00:00Z",
      is_current: true,
    })

    const claudeBinding = toBinding("claude", claudeInit)
    const codexBinding = toBinding("codex", codexInit)
    const piBinding = toBinding("pi", piInit)
    const agyBinding = toBinding("antigravity", agyInit)

    // 1. Editing OpenAI Responses endpoint URL + key marks ONLY Codex outdated — NEVER Claude, Pi, or Antigravity!
    const editedOpenAi = makeMultiProtocolProfile({
      endpoints: profile.endpoints.map((ep) =>
        ep.format === "openai-responses"
          ? { ...ep, baseUrl: "https://new-openai.example.com/v1", apiKey: "sk-rotated-openai" }
          : ep
      ),
    })
    expect((await evaluateBindingDrift(editedOpenAi, claudeBinding, claudeCaps))?.outdated).toBe(false)
    expect((await evaluateBindingDrift(editedOpenAi, piBinding, piCaps))?.outdated).toBe(false)
    expect((await evaluateBindingDrift(editedOpenAi, agyBinding, agyCaps))?.outdated).toBe(false)
    const codexDrift = await evaluateBindingDrift(editedOpenAi, codexBinding, codexCaps)
    expect(codexDrift?.outdated).toBe(true)
    expect(codexDrift?.kinds).toEqual(["url", "key"])

    // 2. Editing model display name marks Pi outdated (model_names), NEVER Claude (doesn't support display names)!
    const editedDisplayName = makeMultiProtocolProfile({
      models: profile.models.map((m) =>
        m.id === "claude-opus-4-6" ? { ...m, name: "Opus 4.6 Renamed" } : m
      ),
    })
    const piNameDrift = await evaluateBindingDrift(editedDisplayName, piBinding, piCaps)
    expect(piNameDrift?.outdated).toBe(true)
    expect(piNameDrift?.kinds).toEqual(["model_names"])
    expect((await evaluateBindingDrift(editedDisplayName, claudeBinding, claudeCaps))?.outdated).toBe(false)

    // 3. Adding a new Anthropic model while Claude follows default (`models: []`) does NOT falsely mark Claude outdated,
    //    but DOES mark multi-model Pi outdated (`models`)!
    const addedAnthropicModel = makeMultiProtocolProfile({
      models: [
        ...profile.models,
        { id: "claude-sonnet-4-6", formats: ["anthropic-messages"], enabled: true, source: "manual" },
      ],
    })
    expect((await evaluateBindingDrift(addedAnthropicModel, claudeBinding, claudeCaps))?.outdated).toBe(false)
    const piModelDrift = await evaluateBindingDrift(addedAnthropicModel, piBinding, piCaps)
    expect(piModelDrift?.outdated).toBe(true)
    expect(piModelDrift?.kinds).toEqual(["models"])

    // 4. Changing reasoning effort on Codex's pinned gpt-5.4 marks Codex outdated (`reasoning`), NEVER Antigravity!
    const editedReasoning = makeMultiProtocolProfile({
      models: profile.models.map((m) =>
        m.id === "gpt-5.4" ? { ...m, reasoning: "high" } : m
      ),
    })
    const codexReasonDrift = await evaluateBindingDrift(editedReasoning, codexBinding, codexCaps)
    expect(codexReasonDrift?.outdated).toBe(true)
    expect(codexReasonDrift?.kinds).toEqual(["reasoning"])
    expect((await evaluateBindingDrift(editedReasoning, agyBinding, agyCaps))?.outdated).toBe(false)
  })

  it("matches existing local entries by source_provider_id when renaming a Profile (no duplicate created)", async () => {
    const profile = makeMultiProtocolProfile({ name: "Renamed Gateway" })
    const saveCalls: Array<Record<string, unknown>> = []
    const mockTunnel = {
      listProviders: async () => ({
        app: "claude",
        available: true,
        providers: [
          {
            id: "local-bound-id",
            name: "Old Gateway Name",
            base_url: "https://relay.example.com/anthropic",
            has_key: true,
            official: false,
            current: true,
            source_provider_id: profile.id,
            source_format: "anthropic-messages" as const,
            applied_hash: "old-hash",
          },
        ],
        capabilities: fallbackProviderCapabilities("claude"),
      }),
      saveProvider: async (_dev: unknown, input: Record<string, unknown>) => {
        saveCalls.push(input)
        return {
          id: String(input.provider_id ?? "created-new"),
          name: String(input.name),
          has_key: true,
          official: false,
          current: true,
        }
      },
      switchProvider: async () => ({
        provider_id: "local-bound-id",
        restart_required: false,
        restarted: false,
      }),
    }

    const res = await applyProfileToDeviceAgent(
      mockTunnel as never,
      { id: "dev-1", mode_hint: "normal", presence: "online" },
      "claude",
      profile,
      { selectedModelId: "claude-opus-4-6", switchAfter: true }
    )

    expect(res.updatedExisting).toBe(true)
    expect(res.providerId).toBe("local-bound-id")
    expect(saveCalls[0]?.provider_id).toBe("local-bound-id")
    expect(saveCalls[0]?.source_provider_id).toBe(profile.id)
    expect(saveCalls[0]?.source_format).toBe("anthropic-messages")
    expect(saveCalls[0]?.model_specs).toEqual([
      { id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: "high" },
    ])
    expect(typeof saveCalls[0]?.applied_hash).toBe("string")
    expect((saveCalls[0]?.applied_summary as { key_fingerprint: string }).key_fingerprint).toHaveLength(8)
  })

  it("parses full multi-protocol Tokens Anywhere catalog and builds unified Profile with overrides", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "claude-sonnet-4-6",
              owned_by: "anthropic",
              endpoints: [
                { type: "messages", protocol: "anthropic", base_url: "https://tokens-anywhere.cn" },
                { type: "chat_completions", protocol: "openai", base_url: "https://tokens-anywhere.cn/v1" },
              ],
            },
            {
              id: "gpt-5.4",
              owned_by: "openai",
              endpoints: [
                { type: "responses", protocol: "openai-responses", base_url: "https://tokens-anywhere.cn/v1" },
                { type: "chat_completions", protocol: "openai", base_url: "https://tokens-anywhere.cn/v1" },
              ],
            },
            {
              id: "gemini-2.5-pro",
              owned_by: "google",
              endpoints: [
                { type: "gemini", protocol: "google-generative-ai", base_url: "https://tokens-anywhere.cn/gemini" },
              ],
            },
            {
              id: "text-embedding-3-large",
              owned_by: "openai",
              endpoints: [{ type: "embeddings", protocol: "openai", base_url: "https://tokens-anywhere.cn/v1" }],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    }) as typeof fetch

    const catalog = await fetchTokensCatalog("https://tokens-anywhere.cn", "sk-tok-1")
    expect(catalog.endpoints.map((e) => e.format)).toEqual([
      "anthropic-messages",
      "openai-responses",
      "openai-completions",
      "google-generative-ai",
    ])
    expect(catalog.models.map((m) => m.id)).toEqual([
      "claude-sonnet-4-6",
      "gpt-5.4",
      "gemini-2.5-pro",
    ])

    const profile = buildTokensProfile({
      status: {
        connected: true,
        key: "sk-tok-1",
        prefix: "sk-tok-1",
        connected_at: "2026-12-10T00:00:00Z",
        refreshed_at: null,
        kept: null,
        hint: null,
        tokens_url: "https://tokens-anywhere.cn",
        client_id: "aa-web",
      },
      source: "server",
      catalog,
      overrides: {
        disabled_formats: ["google-generative-ai"],
        models: {
          "claude-sonnet-4-6": { enabled: true, name: "Sonnet Fast", reasoning: "low" },
          "gpt-5.4": { enabled: false },
        },
        manual_models: [{ id: "custom-preview", name: "Preview", enabled: true, source: "manual" }],
      },
    })!

    expect(profile.id).toBe(TOKENS_PROFILE_ID)
    expect(profile.kind).toBe("tokens-anywhere")
    // Gemini endpoint was disabled by override -> Antigravity falls back to OpenAI completions!
    expect(compatibleFormatsForAgent(profile, fallbackProviderCapabilities("antigravity"))).toEqual([
      "openai-completions",
    ])
    expect(profile.models.find((m) => m.id === "claude-sonnet-4-6")).toMatchObject({
      name: "Sonnet Fast",
      reasoning: "low",
      enabled: true,
    })
    expect(profile.models.find((m) => m.id === "gpt-5.4")?.enabled).toBe(false)
    expect(profile.models.some((m) => m.id === "custom-preview" && m.source === "manual")).toBe(true)

    // Orches derives selectable models across Tokens + custom Profiles (excluding disabled and Gemini-only models)
    const orchesModels = deriveOrchesModelsFromProfiles([profile, makeMultiProtocolProfile()])
    expect(orchesModels.some((m) => m.profileId === TOKENS_PROFILE_ID && m.id === "claude-sonnet-4-6")).toBe(true)
    expect(orchesModels.some((m) => m.profileId === TOKENS_PROFILE_ID && m.id === "gpt-5.4")).toBe(false)
    expect(orchesModels.some((m) => m.id === "gemini-2.5-pro")).toBe(false)
    expect(orchesModels.some((m) => m.profileId === "prof-team" && m.id === "gpt-5.4")).toBe(true)
  })

  it("groups legacy Orches SavedByokModel entries cleanly into multi-protocol Profiles on migration", () => {
    const plans = buildLegacyByokMigrationPlans(
      [
        {
          id: "byok-1",
          name: "Claude Relay",
          format: "anthropic-messages",
          baseUrl: "https://relay.corp.internal/anthropic",
          model: "claude-opus-4-6",
          apiKey: "sk-shared-corp",
        },
        {
          id: "byok-2",
          name: "GPT Relay",
          format: "openai-responses",
          baseUrl: "https://relay.corp.internal/v1",
          model: "gpt-5.4",
          apiKey: "sk-shared-corp",
        },
        {
          id: "byok-3",
          name: "Separate Vendor",
          format: "openai-completions",
          baseUrl: "https://other.vendor.ai/v1",
          model: "deepseek-r1",
          apiKey: "sk-other",
        },
      ],
      []
    )
    expect(plans).toHaveLength(2)
    const corp = plans.find((p) => p.defaultApiKey === "sk-shared-corp")!
    expect(corp.legacyIds).toEqual(["byok-1", "byok-2"])
    expect(corp.endpoints.map((e) => e.format)).toEqual(["anthropic-messages", "openai-responses"])
    expect(corp.models.map((m) => m.id)).toEqual(["claude-opus-4-6", "gpt-5.4"])
  })

  it("serializes wire endpoints and model entries strictly matching server-v3 Pydantic schema", () => {
    const wire = endpointsToWireConfig([
      { format: "anthropic-messages", baseUrl: "https://relay.example.com/anthropic/", enabled: true },
      { format: "openai-responses", baseUrl: "https://relay.example.com/v1", enabled: false },
      { format: "google-generative-ai", baseUrl: "https://relay.example.com/gemini", apiKey: "sk-g", enabled: true },
    ])
    expect(wire).toEqual([
      { format: "anthropic-messages", base_url: "https://relay.example.com/anthropic" },
      { format: "google-generative-ai", base_url: "https://relay.example.com/gemini", api_key: "sk-g" },
    ])
    for (const ep of wire) {
      expect("enabled" in ep).toBe(false)
    }

    const legacyNormalized = normalizeProfileModelEntries([
      { id: "claude-sonnet-4-6", enabled: true, ...({ origin: "auto" } as Record<string, unknown>) },
    ])
    expect(legacyNormalized).toEqual([
      { id: "claude-sonnet-4-6", enabled: true, source: "auto" },
    ])
    expect("origin" in legacyNormalized[0]).toBe(false)
  })
})
