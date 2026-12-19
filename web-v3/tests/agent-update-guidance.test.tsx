import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { AgentUpdateGuidance } from "@/components/workbench/agent-update-guidance"
import { translate } from "@/lib/i18n"
import { summarizeUpdateFailure, updateManagedByMessageKey } from "@/lib/workbench/agent-update-feedback"

describe("app-managed agent update guidance", () => {
  it("maps app-managed update sources to localized guidance", () => {
    expect(updateManagedByMessageKey("chatgpt_app")).toBe("agent.updateManagedByChatGPT")
    expect(updateManagedByMessageKey("codex_app")).toBe("agent.updateManagedByCodex")
    expect(updateManagedByMessageKey(undefined)).toBeNull()
    expect(updateManagedByMessageKey("unknown_app")).toBeNull()
    expect(translate("zh-CN", "agent.updateManagedByChatGPT")).toBe("由 ChatGPT 桌面端管理，请在 ChatGPT 应用中更新。")
    expect(translate("zh-CN", "agent.updateManagedByCodex")).toBe("由 Codex 应用管理，请在 Codex 应用中更新。")
    expect(translate("en", "agent.updateManagedByChatGPT")).toBe("Managed by the ChatGPT desktop app. Update it in ChatGPT.")
    expect(translate("en", "agent.updateManagedByCodex")).toBe("Managed by the Codex app. Update it in Codex.")
  })

  it("renders guidance only for app-managed installations", () => {
    const chatgpt = renderToStaticMarkup(<AgentUpdateGuidance info={{ update_managed_by: "chatgpt_app" }} />)
    expect(chatgpt).toContain("由 ChatGPT 桌面端管理，请在 ChatGPT 应用中更新。")
    const codex = renderToStaticMarkup(<AgentUpdateGuidance info={{ update_managed_by: "codex_app" }} />)
    expect(codex).toContain("由 Codex 应用管理，请在 Codex 应用中更新。")
    expect(renderToStaticMarkup(<AgentUpdateGuidance info={{}} />)).toBe("")
    expect(renderToStaticMarkup(<AgentUpdateGuidance info={null} />)).toBe("")
    expect(renderToStaticMarkup(<AgentUpdateGuidance info={undefined} />)).toBe("")
  })

  it("summarizes the first meaningful failure line instead of a bare exit code", () => {
    const codexOutput =
      "Error: Could not detect the Codex installation method. Please update manually: https://developers.openai.com/codex/cli/\n(exit 1)\n"
    expect(summarizeUpdateFailure({ error: null, output: codexOutput })).toBe(
      "Error: Could not detect the Codex installation method. Please update manually: https://developers.openai.com/codex/cli/"
    )
    expect(summarizeUpdateFailure({ error: "Updated executable appears corrupted", output: "npm error" })).toBe(
      "Updated executable appears corrupted"
    )
    expect(summarizeUpdateFailure({ error: "\u001b[31mError: permission denied\u001b[0m\nmore", output: "" })).toBe(
      "Error: permission denied"
    )
    expect(summarizeUpdateFailure({ error: null, output: "\n\n   \n(exit 1)\n" })).toBeNull()
    expect(summarizeUpdateFailure({ error: "", output: "" })).toBeNull()
    expect(summarizeUpdateFailure(null)).toBeNull()
    const summarized = summarizeUpdateFailure({ error: null, output: "x".repeat(260) })
    expect(summarized).toHaveLength(200)
    expect(summarized?.endsWith("…")).toBe(true)
  })

  it("wires the guidance and failure summary into the device list and settings dialog", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
    const deviceAgents = fs.readFileSync(path.join(root, "components/workbench/device-agents.tsx"), "utf8")
    const settingsDialog = fs.readFileSync(path.join(root, "components/workbench/agent-settings-dialog.tsx"), "utf8")
    expect(deviceAgents).toContain("updateManagedByMessageKey(updateInfo?.update_managed_by)")
    expect(deviceAgents).toContain("summarizeUpdateFailure(result)")
    expect(settingsDialog).toContain("<AgentUpdateGuidance info={agentUpdateInfo}")
    expect(settingsDialog).toContain("summarizeUpdateFailure(lastUpdateResult)")
  })
})
