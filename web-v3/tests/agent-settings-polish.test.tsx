import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { isBuiltInLaunchCustomized } from "@/components/workbench/agent-settings-dialog"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("AgentSettingsDialog launch customization & reset guards", () => {
  it("never marks custom agents as customized (prevents broken Reset crash)", () => {
    expect(
      isBuiltInLaunchCustomized(
        { custom: true, customized: true },
        { command: "/usr/local/bin/my-agent", args: ["--acp"], env_keys: ["API_KEY"] }
      )
    ).toBe(false)
    expect(isBuiltInLaunchCustomized({ custom: true, customized: true }, null)).toBe(false)
  })

  it("detects built-in launch overrides accurately from hydrated settings or entry", () => {
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: null, args: null, env_keys: [] }
      )
    ).toBe(false)
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: "/opt/claude", args: null, env_keys: [] }
      )
    ).toBe(true)
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: null, args: ["--verbose"], env_keys: [] }
      )
    ).toBe(true)
    expect(
      isBuiltInLaunchCustomized(
        { customized: false },
        { command: null, args: null, env_keys: ["ANTHROPIC_BASE_URL"] }
      )
    ).toBe(true)
    expect(isBuiltInLaunchCustomized({ customized: true }, null)).toBe(true)
  })

  it("ensures Launch Reset preserves gateway, CC Switch provider, and scratch_dirs", () => {
    const tunnelSrc = fs.readFileSync(path.join(ROOT, "lib/mesh/device-tunnel.ts"), "utf8")
    const resetBlock = tunnelSrc.slice(
      tunnelSrc.indexOf("if (update.reset)"),
      tunnelSrc.indexOf("latestSettings = res.settings")
    )
    expect(resetBlock).toContain("Reset only launch overrides")
    // Trailing args for gateway, provider_id, and scratch_dirs must be undefined, not null.
    const undefinedMatches = resetBlock.match(/undefined/g) ?? []
    expect(undefinedMatches.length).toBeGreaterThanOrEqual(5)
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
