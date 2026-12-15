import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { AgentModels } from "@/components/workbench/agent-models"
import { VendorModelFilterPanel, summarizeVisibleVendors } from "@/components/workbench/vendor-model-filter"
import { formatTokensUsdBalance } from "@/lib/assistant/tokens"
import { translate } from "@/lib/i18n"
import type { ModelProviderProfile } from "@/lib/providers/gateway"
import {
  cleanModelDisplayName,
  defaultVisibleBareModelIdsForAgent,
  detectModelVendor,
  groupModelsByVendor,
  isAgentConfigUnsupportedError,
  isNativeConfigurableAgent,
  profileToApplyConfigInput,
  recommendModelFromProfileForAgent,
} from "@/lib/providers/vendor-models"
import type { AgentEntry } from "@/lib/types/v3"

const SAMPLE_PROFILE: ModelProviderProfile = {
  id: "tokens-anywhere",
  kind: "tokens-anywhere",
  name: "Tokens Anywhere",
  defaultApiKey: "sk-tokens-demo",
  modelMode: "auto",
  updatedAt: Date.now(),
  syncedHash: null,
  encrypted: false,
  endpoints: [
    { format: "anthropic-messages", baseUrl: "https://tokens-anywhere.com/anthropic/", enabled: true },
    { format: "openai-responses", baseUrl: "https://tokens-anywhere.com/openai/v1/", enabled: true },
    { format: "openai-completions", baseUrl: "https://tokens-anywhere.com/v1", enabled: true },
    { format: "google-generative-ai", baseUrl: "https://tokens-anywhere.com/gemini", enabled: true },
  ],
  models: [
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", enabled: true },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", enabled: true, reasoning: "high" },
    { id: "claude-sonnet-4-8", name: "Claude Sonnet 4.8", enabled: true },
    { id: "gpt-5.4-mini", name: "GPT-5.4 Mini", enabled: true },
    { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", enabled: true },
    { id: "gemini-3-flash", name: "Gemini 3 Flash", enabled: true },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", enabled: true },
    { id: "deepseek-v3.2", name: "DeepSeek V3.2", enabled: true },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", enabled: true },
    { id: "disabled-model", name: "Hidden", enabled: false },
  ],
}

describe("native agent-config vendor-models helpers", () => {
  it("detects vendors accurately and cleans legacy prefixes without breaking human display names", () => {
    expect(detectModelVendor("claude-opus-5-5")).toBe("anthropic")
    expect(detectModelVendor("gpt-6.3-astra")).toBe("openai")
    expect(detectModelVendor("gemini-4-carbon")).toBe("google")
    expect(detectModelVendor("deepseek-v3.2")).toBe("deepseek")
    expect(detectModelVendor("kimi-k3.1-pro")).toBe("moonshot")
    expect(detectModelVendor("minimax-m4")).toBe("minimax")
    expect(detectModelVendor("qwen3-coder")).toBe("qwen")
    expect(detectModelVendor("glm-5")).toBe("zhipu")

    expect(cleanModelDisplayName("aa-tokens-anywhere/claude-opus-5-5")).toBe("claude-opus-5-5")
    expect(cleanModelDisplayName("aa-tokens-anywhere~MiniMax-M4")).toBe("MiniMax-M4")
    expect(cleanModelDisplayName("custom_provider:magpie/gpt-6.3-astra")).toBe("gpt-6.3-astra")
    expect(cleanModelDisplayName("Claude Opus 5.5 · routing group")).toBe("Claude Opus 5.5")
    expect(cleanModelDisplayName("Claude Opus 5.5")).toBe("Claude Opus 5.5")
  })

  it("recommends the highest numeric flagship within each agent's native vendor", () => {
    expect(recommendModelFromProfileForAgent(SAMPLE_PROFILE, "claude").modelId).toBe("claude-opus-5-5")
    expect(recommendModelFromProfileForAgent(SAMPLE_PROFILE, "codex").modelId).toBe("gpt-6.3-astra")
    expect(recommendModelFromProfileForAgent(SAMPLE_PROFILE, "gemini").modelId).toBe("gemini-4-carbon")
    expect(recommendModelFromProfileForAgent(SAMPLE_PROFILE, "kimi").modelId).toBe("kimi-k3.1-pro")
    // General multi-model agent picks overall highest flagship
    expect(recommendModelFromProfileForAgent(SAMPLE_PROFILE, "pi").modelId).toBe("claude-opus-5-5")
  })

  it("defaults dedicated family agents to native vendor models and general agents to all models", () => {
    const models = SAMPLE_PROFILE.models.filter((m) => m.enabled !== false)
    expect(defaultVisibleBareModelIdsForAgent("claude", models, true)).toEqual([
      "claude-haiku-4-5",
      "claude-opus-5-5",
      "claude-sonnet-4-8",
    ])
    expect(defaultVisibleBareModelIdsForAgent("codex", models, true)).toEqual([
      "gpt-5.4-mini",
      "gpt-6.3-astra",
    ])
    expect(defaultVisibleBareModelIdsForAgent("opencode", models, true).length).toBe(models.length)
  })

  it("distinguishes writable native agents from read-only account-based agents", () => {
    for (const id of [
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
    ]) {
      expect(isNativeConfigurableAgent(id)).toBe(true)
    }
    for (const id of ["dsh", "cursor", "workbuddy", "codebuddy", "qoder", "amp", "auggie"]) {
      expect(isNativeConfigurableAgent(id)).toBe(false)
    }
  })

  it("builds clean native apply_agent_config payloads with selected models and normalized URLs", () => {
    const payload = profileToApplyConfigInput(SAMPLE_PROFILE, {
      selectedModelIds: ["claude-opus-5-5", "gpt-6.3-astra"],
      defaultModel: "claude-opus-5-5",
    })
    expect(payload.profile_id).toBe("tokens-anywhere")
    expect(payload.api_key).toBe("sk-tokens-demo")
    expect(payload.endpoints[0]?.base_url).toBe("https://tokens-anywhere.com/anthropic")
    expect(payload.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "gpt-6.3-astra"])
    expect(payload.models[0]?.name).toBe("Claude Opus 5.5")
    expect(payload.models[0]?.reasoning).toBe("high")
    expect(payload.default_model).toBe("claude-opus-5-5")
  })

  it("detects pre-native-engine beta.7 Connector method_not_found errors cleanly", () => {
    expect(isAgentConfigUnsupportedError(new Error("Unknown method aa.v3.Agents.list_agent_configs"))).toBe(true)
    expect(isAgentConfigUnsupportedError({ code: "UNIMPLEMENTED", message: "unimplemented" })).toBe(true)
    expect(isAgentConfigUnsupportedError(new Error("permission denied"))).toBe(false)
  })

  it("formats Tokens Anywhere USD balances cleanly", () => {
    expect(formatTokensUsdBalance("960.49")).toBe("$960.49")
    expect(formatTokensUsdBalance("0")).toBe("$0.00")
    expect(formatTokensUsdBalance(null)).toBeNull()
  })
})

describe("native agent-config UI components & locales", () => {
  it("renders VendorModelFilterPanel with vendor chips and summary helpers", () => {
    const models = [
      { id: "claude-opus-5-5", displayName: "Claude Opus 5.5" },
      { id: "gpt-6.3-astra", displayName: "GPT-6.3 Astra" },
      { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
    ]
    const groups = groupModelsByVendor(models)
    expect(groups.map((g) => g.vendor)).toEqual(["anthropic", "openai", "google"])

    const selected = new Set(["claude-opus-5-5"])
    const summary = summarizeVisibleVendors(models, selected, true, (key, vars) =>
      translate("zh-CN", key, vars)
    )
    expect(summary).toContain("Anthropic")

    const html = renderToStaticMarkup(
      <VendorModelFilterPanel
        agentId="pi"
        models={models}
        selectedIds={selected}
        onChange={() => undefined}
      />
    )
    expect(html).toContain("Anthropic")
    expect(html).toContain("OpenAI")
    expect(html).toContain("Google")
  })

  it("renders AgentModels with NativeAgentConfigGroup for native-configurable agents without errors", () => {
    const entry: AgentEntry = {
      id: "claude",
      name: "Claude Code",
      builtin: true,
      command: "claude",
      args: [],
      env_keys: [],
      installed: true,
      enabled: true,
      running: 0,
      busy: 0,
      protocol: "aap",
      status: "disabled",
      sleeping: false,
      restart_required: false,
      program: "claude",
      version: "2.0.0",
      website: "https://claude.ai",
      sign_in: [],
      customized: false,
      usage: false,
      cc_switch: { available: true },
    }
    const html = renderToStaticMarkup(
      <AgentModels
        tunnelManager={null}
        device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
        agentId="claude"
        name="Claude Code"
        entry={entry}
        online={false}
      />
    )
    expect(html.length).toBeGreaterThan(0)
  })

  it("keeps zh-CN and en native gateway & anywhere-cli locale keys in sync", () => {
    const requiredKeys = [
      "gateway.nativeDirectFooter",
      "gateway.proxyWarningBanner",
      "gateway.proxyRestoreAllAction",
      "gateway.applyMatrixDesc",
      "gateway.modeOfficialAuth",
      "gateway.modeExternalProxy",
      "gateway.restoreOriginalAction",
      "gateway.vendorFilterSectionTitle",
    ] as const
    for (const k of requiredKeys) {
      expect(translate("zh-CN", k)).toBeTruthy()
      expect(translate("en", k)).toBeTruthy()
    }
    expect(translate("zh-CN", "orches.installCardDesc")).toContain("anywhere-cli")
    expect(translate("zh-CN", "orches.installCardDesc")).not.toContain("aa-connector")
    expect(translate("en", "orches.installCardDesc")).toContain("anywhere-cli")
    expect(translate("en", "orches.installCardDesc")).not.toContain("aa-connector")
  })
})
