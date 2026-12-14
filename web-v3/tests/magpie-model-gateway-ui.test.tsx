import { describe, expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { ErrorCode, MeshCallError } from "meshcall/web"

import { AgentModels } from "@/components/workbench/agent-models"
import {
  formatTokensUsdBalance,
  loadAccountTokensBalance,
  tokensBillingUrl,
} from "@/lib/assistant/tokens"
import type {
  MagpieModelEntry,
  MagpieProviderSummary,
} from "@/lib/generated/agents"
import type { ModelProviderProfile } from "@/lib/providers/gateway"
import {
  AA_MAGPIE_TOKENS_PROVIDER_ID,
  buildAaMagpieProviderId,
  compareProfileWithMagpieProviders,
  isMagpieSupportedAgent,
  isMagpieUnsupportedError,
  MAGPIE_SUPPORTED_AGENT_IDS,
  magpieProtocolToProviderFormat,
  partitionMagpieModels,
  pickBestMagpieModelForAgent,
  profileToMagpieSyncInput,
  providerFormatToMagpieProtocol,
} from "@/lib/providers/magpie"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import type { AgentEntry, DeviceRecord } from "@/lib/types/v3"

const SAMPLE_TOKENS_PROFILE: ModelProviderProfile = {
  id: "tokens-anywhere",
  kind: "tokens-anywhere",
  name: "Tokens Anywhere",
  defaultApiKey: "sk-ta-demo-123456",
  endpoints: [
    { format: "anthropic-messages", baseUrl: "https://tokens-anywhere.cn", enabled: true },
    { format: "openai-responses", baseUrl: "https://tokens-anywhere.cn/v1", enabled: true },
    { format: "openai-completions", baseUrl: "https://tokens-anywhere.cn/v1", enabled: true },
    { format: "google-generative-ai", baseUrl: "https://tokens-anywhere.cn/gemini", enabled: false },
  ],
  modelMode: "auto",
  models: [
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", enabled: true, source: "auto" },
    { id: "gpt-5.4", name: "GPT-5.4", enabled: true, source: "auto" },
    { id: "disabled-model", name: "Disabled", enabled: false, source: "auto" },
  ],
  updatedAt: 1_700_000_000_000,
  syncedHash: "tokens-managed",
  encrypted: false,
}

const SAMPLE_CUSTOM_PROFILE: ModelProviderProfile = {
  id: "prof-team-relay",
  kind: "custom",
  name: "Team Relay",
  defaultApiKey: "sk-default-key",
  endpoints: [
    { format: "anthropic-messages", baseUrl: "https://relay.example.com/anthropic/", enabled: true },
    {
      format: "google-generative-ai",
      baseUrl: "https://relay.example.com/gemini",
      apiKey: "sk-gemini-dedicated",
      enabled: true,
    },
  ],
  modelMode: "manual",
  models: [
    { id: "claude-opus-4-6", enabled: true, source: "manual" },
    { id: "gemini-2.5-pro", enabled: true, source: "manual" },
  ],
  updatedAt: 1_700_000_000_000,
  syncedHash: null,
  encrypted: false,
}

const SAMPLE_MODELS: MagpieModelEntry[] = [
  {
    id: "aa-tokens-anywhere/claude-sonnet-4-6",
    provider_id: "aa-tokens-anywhere",
    display_name: "Claude Sonnet 4.6",
    label: "Claude Sonnet 4.6",
    native_endpoints: ["/v1/messages"],
    native_match: true,
    context_length: 200_000,
    reasoning: true,
    reasoning_levels: ["low", "medium", "high"],
  },
  {
    id: "aa-tokens-anywhere/gpt-5.4",
    provider_id: "aa-tokens-anywhere",
    display_name: "GPT-5.4",
    label: "GPT-5.4",
    native_endpoints: ["/v1/responses"],
    native_match: false,
    context_length: 256_000,
    reasoning: true,
    reasoning_levels: ["medium", "high"],
  },
  {
    id: "local-openrouter/deepseek-v3",
    provider_id: "local-openrouter",
    display_name: "DeepSeek V3",
    label: "DeepSeek V3",
    native_endpoints: ["/v1/chat/completions"],
    native_match: false,
    context_length: 128_000,
    reasoning: false,
    reasoning_levels: [],
  },
]

const SAMPLE_PROVIDERS: MagpieProviderSummary[] = [
  {
    id: AA_MAGPIE_TOKENS_PROVIDER_ID,
    name: "Tokens Anywhere",
    preset: null,
    managed_by_aa: true,
    has_key: true,
    key_fingerprint: "abcd1234",
    protocols: ["anthropic", "responses", "chat"],
    endpoints: {
      anthropic: "https://tokens-anywhere.cn",
      responses: "https://tokens-anywhere.cn/v1",
      chat: "https://tokens-anywhere.cn/v1",
      gemini: null,
    },
    models: ["claude-sonnet-4-6", "gpt-5.4"],
    off: false,
    searches: true,
  },
]

const ONLINE_OWNED_DEVICE: DeviceRecord = {
  id: "dev_mac_1",
  name: "MacBook Pro",
  platform: "macos",
  connector_version: "3.0.0-beta.8",
  mode_hint: "normal",
  presence: "online",
  created_at: "2026-12-01T00:00:00Z",
  last_seen_at: "2026-12-15T00:00:00Z",
  is_local: true,
  ownership: "owned",
}

describe("Magpie Model Gateway helpers, Tokens balance & UI rename", () => {
  it("supports the exact 15 built-in agents and excludes kilo/amp/auggie", () => {
    expect(MAGPIE_SUPPORTED_AGENT_IDS).toHaveLength(15)
    expect(isMagpieSupportedAgent("claude")).toBe(true)
    expect(isMagpieSupportedAgent("codex")).toBe(true)
    expect(isMagpieSupportedAgent("antigravity")).toBe(true)
    expect(isMagpieSupportedAgent("dsh")).toBe(true)
    expect(isMagpieSupportedAgent("workbuddy")).toBe(true)
    expect(isMagpieSupportedAgent("codebuddy")).toBe(true)
    expect(isMagpieSupportedAgent("qoder")).toBe(true)
    expect(isMagpieSupportedAgent("goose")).toBe(true)
    expect(isMagpieSupportedAgent("kilo")).toBe(false)
    expect(isMagpieSupportedAgent("amp")).toBe(false)
    expect(isMagpieSupportedAgent("auggie")).toBe(false)
  })

  it("maps all 4 protocol formats bidirectionally and converts multi-protocol profiles losslessly", () => {
    expect(providerFormatToMagpieProtocol("anthropic-messages")).toBe("anthropic")
    expect(providerFormatToMagpieProtocol("openai-responses")).toBe("responses")
    expect(providerFormatToMagpieProtocol("openai-completions")).toBe("chat")
    expect(providerFormatToMagpieProtocol("google-generative-ai")).toBe("gemini")
    expect(magpieProtocolToProviderFormat("anthropic")).toBe("anthropic-messages")
    expect(magpieProtocolToProviderFormat("responses")).toBe("openai-responses")
    expect(magpieProtocolToProviderFormat("chat")).toBe("openai-completions")
    expect(magpieProtocolToProviderFormat("gemini")).toBe("google-generative-ai")

    expect(buildAaMagpieProviderId("tokens-anywhere")).toBe("aa-tokens-anywhere")
    expect(buildAaMagpieProviderId("My Custom Relay!")).toBe("aa-my-custom-relay")

    const tokensPayload = profileToMagpieSyncInput(SAMPLE_TOKENS_PROFILE)
    expect(tokensPayload.magpie_provider_id).toBe("aa-tokens-anywhere")
    expect(tokensPayload.searches).toBe(true)
    expect(tokensPayload.endpoints).toEqual([
      { protocol: "anthropic", base_url: "https://tokens-anywhere.cn" },
      { protocol: "responses", base_url: "https://tokens-anywhere.cn/v1" },
      { protocol: "chat", base_url: "https://tokens-anywhere.cn/v1" },
    ])
    expect(tokensPayload.models).toEqual(["claude-sonnet-4-6", "gpt-5.4"])

    const customPayload = profileToMagpieSyncInput(SAMPLE_CUSTOM_PROFILE)
    expect(customPayload.searches).toBe(false)
    expect(customPayload.default_api_key).toBe("sk-default-key")
    expect(customPayload.endpoints).toEqual([
      { protocol: "anthropic", base_url: "https://relay.example.com/anthropic" },
      { protocol: "gemini", base_url: "https://relay.example.com/gemini", api_key: "sk-gemini-dedicated" },
    ])
  })

  it("detects exact sync match vs drift against live Magpie providers", () => {
    expect(compareProfileWithMagpieProviders(SAMPLE_TOKENS_PROFILE, SAMPLE_PROVIDERS)).toMatchObject({
      synced: true,
      needsUpdate: false,
    })

    // Unsynced custom provider
    expect(compareProfileWithMagpieProviders(SAMPLE_CUSTOM_PROFILE, SAMPLE_PROVIDERS)).toMatchObject({
      synced: false,
      needsUpdate: false,
      provider: null,
    })

    // Editing models flags needsUpdate
    const editedModels: ModelProviderProfile = {
      ...SAMPLE_TOKENS_PROFILE,
      models: [...SAMPLE_TOKENS_PROFILE.models, { id: "claude-opus-4-6", enabled: true, source: "auto" }],
    }
    expect(compareProfileWithMagpieProviders(editedModels, SAMPLE_PROVIDERS)).toMatchObject({
      synced: true,
      needsUpdate: true,
    })

    // Editing endpoint URL flags needsUpdate
    const editedUrl: ModelProviderProfile = {
      ...SAMPLE_TOKENS_PROFILE,
      endpoints: SAMPLE_TOKENS_PROFILE.endpoints.map((ep) =>
        ep.format === "anthropic-messages" ? { ...ep, baseUrl: "https://tokens-anywhere.com" } : ep
      ),
    }
    expect(compareProfileWithMagpieProviders(editedUrl, SAMPLE_PROVIDERS)).toMatchObject({
      synced: true,
      needsUpdate: true,
    })
  })

  it("partitions native vs cross-protocol models and picks flagship default for 1-click sign-in", () => {
    const { nativeModels, otherModels } = partitionMagpieModels(SAMPLE_MODELS)
    expect(nativeModels.map((m) => m.id)).toEqual(["aa-tokens-anywhere/claude-sonnet-4-6"])
    expect(otherModels.map((m) => m.id)).toEqual([
      "aa-tokens-anywhere/gpt-5.4",
      "local-openrouter/deepseek-v3",
    ])
    expect(pickBestMagpieModelForAgent(SAMPLE_MODELS, AA_MAGPIE_TOKENS_PROVIDER_ID)?.id).toBe(
      "aa-tokens-anywhere/claude-sonnet-4-6"
    )
    // Falls back to non-preferred native model when preferred provider has none
    expect(pickBestMagpieModelForAgent(SAMPLE_MODELS, "aa-other")?.id).toBe(
      "aa-tokens-anywhere/claude-sonnet-4-6"
    )
  })

  it("formats Tokens USD balances cleanly and tolerates 404/405 on older server-v3", async () => {
    expect(formatTokensUsdBalance("24.250000")).toBe("$24.25")
    expect(formatTokensUsdBalance("0.000000")).toBe("$0.00")
    expect(formatTokensUsdBalance("0.004200")).toBe("$0.0042")
    expect(formatTokensUsdBalance(null)).toBeNull()
    expect(formatTokensUsdBalance("not-a-number")).toBeNull()
    expect(tokensBillingUrl("https://tokens-anywhere.cn/")).toBe(
      "https://tokens-anywhere.cn/console/settings/billing/"
    )

    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 })
    ) as unknown as typeof fetch
    try {
      expect(await loadAccountTokensBalance("https://aa.example.com", "tok_test")).toBeNull()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it("detects pre-Magpie Connector method_not_found / UNIMPLEMENTED errors for graceful fallback", () => {
    expect(
      isMagpieUnsupportedError(
        new MeshCallError(ErrorCode.METHOD_NOT_FOUND, "Unknown method aa.v3.Agents.magpie_status")
      )
    ).toBe(true)
    expect(isMagpieUnsupportedError(new Error("UNIMPLEMENTED: magpie_status"))).toBe(true)
    expect(isMagpieUnsupportedError(new Error("network offline"))).toBe(false)
  })

  it("renames user-facing locale strings cleanly to Model Gateway / 模型网关", () => {
    expect(zhCNV3["settings.nav.providers"]).toBe("模型网关")
    expect(zhCNV3["providers.poolTitle"]).toBe("模型网关")
    expect(zhCNV3["agentSignIn.sectionCredentials"]).toBe("模型网关")
    expect(enV3["settings.nav.providers"]).toBe("Model Gateway")
    expect(enV3["providers.poolTitle"]).toBe("Model Gateway")
    expect(enV3["agentSignIn.sectionCredentials"]).toBe("Model Gateway")
  })

  it("renders AgentModels cleanly for Magpie-supported agents without crashing SSR", () => {
    const html = renderToStaticMarkup(
      <AgentModels
        tunnelManager={null}
        device={ONLINE_OWNED_DEVICE}
        agentId="workbuddy"
        name="WorkBuddy"
        entry={
          {
            id: "workbuddy",
            name: "WorkBuddy",
            protocol: "aap",
            enabled: true,
            installed: true,
            status: "running",
            running: 1,
          } as AgentEntry
        }
        online={false}
      />
    )
    expect(html.length).toBeGreaterThan(0)
  })
})
