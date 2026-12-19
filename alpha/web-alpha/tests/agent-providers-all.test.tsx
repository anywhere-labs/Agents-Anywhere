import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"

import {
  ProviderForm,
  fallbackProviderCapabilities,
  formatExtraModels,
  formatProviderSummary,
  parseProviderModels,
  shortFormatLabel,
} from "@/components/workbench/agent-models"

describe("agent-models provider helpers & capabilities", () => {
  it("provides accurate fallback capabilities for all 11 supported agents", () => {
    const claude = fallbackProviderCapabilities("claude")
    expect(claude.supported_formats).toEqual(["anthropic-messages"])
    expect(claude.requires_model).toBe(false)
    expect(claude.supports_multi_model).toBe(false)
    expect(claude.cc_switch_compatible).toBe(true)

    const codex = fallbackProviderCapabilities("codex")
    expect(codex.supported_formats).toEqual(["openai-responses", "openai-completions"])
    expect(codex.default_format).toBe("openai-responses")
    expect(codex.supports_multi_model).toBe(false)

    const agy = fallbackProviderCapabilities("antigravity")
    expect(agy.supported_formats).toEqual(["google-generative-ai", "openai-completions"])
    expect(agy.supports_multi_model).toBe(true)
    expect(agy.requires_model).toBe(false)

    const minimax = fallbackProviderCapabilities("minimax")
    expect(minimax.default_format).toBe("anthropic-messages")
    expect(minimax.requires_model).toBe(true)
    expect(minimax.supports_multi_model).toBe(true)
    expect(minimax.cc_switch_compatible).toBe(false)

    const copilot = fallbackProviderCapabilities("copilot")
    expect(copilot.supported_formats).toEqual(["openai-completions", "anthropic-messages"])
    expect(copilot.requires_model).toBe(true)
    expect(copilot.supports_multi_model).toBe(false)
    expect(copilot.cc_switch_compatible).toBe(false)

    const omp = fallbackProviderCapabilities("omp")
    expect(omp.supported_formats).toEqual([
      "openai-completions",
      "openai-responses",
      "anthropic-messages",
      "google-generative-ai",
    ])
    expect(omp.default_format).toBe("openai-completions")
    expect(omp.supports_multi_model).toBe(true)
    expect(omp.requires_model).toBe(true)
    expect(omp.cc_switch_compatible).toBe(false)
  })

  it("parses, formats, and summarizes multi-model lists cleanly", () => {
    expect(parseProviderModels("gpt-5.4", "claude-sonnet-4-5, gpt-5.4\no3，  gemini-2.5-pro  ")).toEqual([
      "gpt-5.4",
      "claude-sonnet-4-5",
      "o3",
      "gemini-2.5-pro",
    ])

    expect(
      formatExtraModels({
        model: "gpt-5.4",
        models: ["gpt-5.4", "o3", "claude-sonnet-4-5"],
      })
    ).toBe("o3\nclaude-sonnet-4-5")

    expect(
      formatProviderSummary({
        base_url: "https://api.example.com/v1",
        model: "gpt-5.4",
        models: ["gpt-5.4", "o3", "claude-sonnet-4-5"],
      })
    ).toBe("https://api.example.com/v1 · gpt-5.4 +2")

    expect(
      formatProviderSummary({
        base_url: "https://api.example.com/v1",
        model: "claude-sonnet-4-5",
      })
    ).toBe("https://api.example.com/v1 · claude-sonnet-4-5")

    expect(shortFormatLabel("openai-completions")).toBe("OpenAI")
    expect(shortFormatLabel("openai-responses")).toBe("Responses")
    expect(shortFormatLabel("anthropic-messages")).toBe("Anthropic")
    expect(shortFormatLabel("google-generative-ai")).toBe("Gemini")
  })

  it("renders ProviderForm controls strictly driven by agent capabilities", () => {
    // Claude: single format, optional model, no multi-model textarea
    const claudeHtml = renderToStaticMarkup(
      <ProviderForm
        provider={null}
        capabilities={fallbackProviderCapabilities("claude")}
        onClose={() => {}}
        save={async () => true}
      />
    )
    expect(claudeHtml).toContain("provider-name")
    expect(claudeHtml).not.toContain("provider-api-format")
    expect(claudeHtml).not.toContain("provider-extra-models")

    // Codex: multi-format selector, no multi-model textarea
    const codexHtml = renderToStaticMarkup(
      <ProviderForm
        provider={null}
        capabilities={fallbackProviderCapabilities("codex")}
        onClose={() => {}}
        save={async () => true}
      />
    )
    expect(codexHtml).toContain("provider-api-format")
    expect(codexHtml).toContain("OpenAI Responses")
    expect(codexHtml).not.toContain("provider-extra-models")

    // MiniMax: multi-format selector + required model + multi-model textarea
    const minimaxHtml = renderToStaticMarkup(
      <ProviderForm
        provider={{
          id: "p1",
          name: "My Relay",
          base_url: "https://relay.example.com",
          api_format: "anthropic-messages",
          model: "claude-sonnet-4-5",
          models: ["claude-sonnet-4-5", "claude-opus-4-5"],
          has_key: true,
          official: false,
          current: false,
        }}
        capabilities={fallbackProviderCapabilities("minimax")}
        onClose={() => {}}
        save={async () => true}
      />
    )
    expect(minimaxHtml).toContain("provider-api-format")
    expect(minimaxHtml).toContain("Anthropic Messages")
    expect(minimaxHtml).toContain("provider-extra-models")
    expect(minimaxHtml).toContain("claude-opus-4-5")
  })
})
