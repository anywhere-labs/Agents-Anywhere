import { describe, expect, it } from "vitest"

import { MCP_SCOPE_LABELS } from "@/components/workbench/settings-dialog"
import { DEFAULT_CHAT_DETAIL, DEFAULT_SUBAGENT_DETAIL } from "@/lib/workbench/local-prefs"

describe("General & Device settings defaults", () => {
  it("defaults side panel subagent step detail to verbose independently from main chat detail", () => {
    expect(DEFAULT_CHAT_DETAIL).toBe("normal")
    expect(DEFAULT_SUBAGENT_DETAIL).toBe("verbose")
  })

  it("maps approvals:answer alongside all MCP scopes so raw slugs never appear in Apps tab", () => {
    expect(MCP_SCOPE_LABELS["devices:read"]).toBe("settings.scope.devicesRead")
    expect(MCP_SCOPE_LABELS["sessions:read"]).toBe("settings.scope.sessionsRead")
    expect(MCP_SCOPE_LABELS["sessions:write"]).toBe("settings.scope.sessionsWrite")
    expect(MCP_SCOPE_LABELS["approvals:answer"]).toBe("settings.scope.approvalsAnswer")
  })
})
