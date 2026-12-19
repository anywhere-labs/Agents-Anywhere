import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { isBuiltInLaunchCustomized } from "@/components/workbench/agent-settings-dialog"
import { mergeAuthMethods } from "@/lib/workbench/sign-in"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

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

  it("ensures Launch Reset preserves CC Switch provider and scratch_dirs", () => {
    const tunnelSrc = fs.readFileSync(path.join(ROOT, "lib/mesh/device-tunnel.ts"), "utf8")
    const resetBlock = tunnelSrc.slice(
      tunnelSrc.indexOf("if (update.reset)"),
      tunnelSrc.indexOf("latestSettings = res.settings")
    )
    expect(resetBlock).toContain("Reset only launch overrides")
    // Trailing args for scratch_dirs must be undefined, not null.
    const undefinedMatches = resetBlock.match(/undefined/g) ?? []
    expect(undefinedMatches.length).toBeGreaterThanOrEqual(3)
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

  it("ensures AgentSignInDialog uses DropdownSelect (no raw <select>) and has empty-state fallback", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/workbench/agent-sign-in-dialog.tsx"), "utf8")
    expect(src).not.toContain("<select")
    expect(src).toContain("DropdownSelect")
    expect(src).toContain('t("agentSignIn.empty")')
  })

  it("ensures AgentModels handles offline states without infinite skeletons", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/workbench/agent-models.tsx"), "utf8")
    expect(src).toContain("!online && !usage")
    expect(src).toContain("!online && !list")
    expect(src).not.toContain('"API Key"')
    expect(src).toContain('t("models.apiKey")')
    expect(src).toContain('t("models.poweredBy"')
  })
})
