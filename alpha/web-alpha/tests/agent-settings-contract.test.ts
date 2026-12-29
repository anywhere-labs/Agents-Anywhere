import Ajv from "ajv"
import { describe, expect, it } from "vitest"

import { AgentSettingsResultSchema, AgentSettingsSchema, type AgentSettings } from "@/lib/generated/agents"

const legacy: AgentSettings = {
  agent_id: "echo",
  kind: "builtin",
  name: "Echo",
  protocol: "aap",
  enabled: true,
  command: null,
  args: null,
  supports_args: false,
  base_args: [],
  env_keys: [],
  scratch_dirs: [],
  default_scratch_dirs: [],
  agy_app_data_dir: null,
  updated_at: null,
  settings_schema: [{ key: "verbose", label: "Verbose", type: "boolean" }],
  settings_values: { verbose: true },
}

describe("Agent settings responses", () => {
  const ajv = new Ajv({ strict: false })
  const read = ajv.compile(AgentSettingsSchema)
  const update = ajv.compile(AgentSettingsResultSchema)

  it("accepts older responses without activation or per-field status", () => {
    expect(read(legacy)).toBe(true)
    expect(update({ settings: legacy, restart_required: true, restarted: false })).toBe(true)
  })

  it("allows a saved value to differ from the one in use and checks each status", () => {
    const settings: AgentSettings = {
      ...legacy,
      settings_schema: [{ key: "verbose", label: "Verbose", type: "boolean", activation: "restart" }],
      settings_status: { verbose: { saved: true, status: "restart", effective_value: false } },
    }
    expect(read(settings)).toBe(true)
    expect(update({ settings, restart_required: true, restarted: false })).toBe(true)
    expect(read({ ...settings, settings_status: { verbose: { saved: true, status: "invalid" } } })).toBe(false)
  })
})
