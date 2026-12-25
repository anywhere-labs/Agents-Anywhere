import { describe, expect, it } from "vitest"

import { isBuiltInLaunchCustomized } from "@/components/workbench/agent-settings-dialog"
import { mergeAuthMethods } from "@/lib/workbench/sign-in"

describe("AgentSettingsDialog launch customization & reset guards", () => {
  it("never marks custom agents as customized (prevents broken Reset crash)", () => {
    expect(
      isBuiltInLaunchCustomized(
        { custom: true, customized: true },
        { command: "/usr/local/bin/my-agent", args: ["--acp"], supports_args: true, env_keys: ["API_KEY"] }
      )
    ).toBe(false)
    expect(isBuiltInLaunchCustomized({ custom: true, customized: true }, null)).toBe(false)
  })

  it("detects built-in launch overrides accurately from hydrated settings or entry", () => {
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: null, args: null, supports_args: true, env_keys: [] }
      )
    ).toBe(false)
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: "/opt/claude", args: null, supports_args: false, env_keys: [] }
      )
    ).toBe(true)
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: null, args: ["--verbose"], supports_args: true, env_keys: [] }
      )
    ).toBe(true)
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: null, args: ["--stale"], supports_args: false, env_keys: [] }
      )
    ).toBe(false)
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: null, args: null, supports_args: true, env_keys: ["ANTHROPIC_BASE_URL"] }
      )
    ).toBe(true)
    expect(isBuiltInLaunchCustomized({ customized: true }, null)).toBe(true)
  })

  it("deduplicates redundant ACP external_cli / terminal-login when catalog aa:program terminal login exists", () => {
    const merged = mergeAuthMethods(
      [{ id: "aa:program", name: "acp --login", kind: "terminal" }],
      [
        { id: "terminal-login", label: "Sign in via terminal", kind: "external_cli", command_hint: "agy acp --login" },
        { id: "gemini-api-key", label: "Gemini API Key", kind: "api_key", fields: [] },
      ]
    )
    expect(merged.map((m) => m.id)).toEqual(["gemini-api-key", "aa:program"])
  })
})
