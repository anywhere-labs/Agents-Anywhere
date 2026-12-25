import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { AgentDesktopIntegrationCard } from "@/components/workbench/agent-desktop-integration-card"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import { messages } from "@/lib/i18n"
import { mapGeneratedAgentToEntry } from "@/lib/mesh/tunnel/mappers"
import type { AgentEntry } from "@/lib/types/v3"

const BASE_ENTRY: AgentEntry = {
  id: "antigravity",
  name: "Antigravity",
  builtin: true,
  enabled: true,
  command: "/usr/local/bin/agy",
  args: [],
  env_keys: [],
  customized: false,
  running: 1,
  busy: 0,
  installed: true,
  agy_app_data_dir: "antigravity-cli",
}

const ONLINE_DEVICE = {
  id: "dev-1",
  mode_hint: "normal" as const,
  presence: "online" as const,
}

describe("AgentDesktopIntegrationCard", () => {
  it("renders nothing for agents other than antigravity and codex", () => {
    const html = renderToStaticMarkup(
      React.createElement(AgentDesktopIntegrationCard, {
        agentId: "claude",
        tunnelManager: null,
        device: ONLINE_DEVICE,
        online: true,
        entry: { ...BASE_ENTRY, id: "claude", name: "Claude Code" },
        onUpdate: async () => null,
      })
    )
    expect(html).toBe("")
  })

  it("renders loading skeleton cleanly for antigravity and codex before RPC resolves", () => {
    const agyHtml = renderToStaticMarkup(
      React.createElement(AgentDesktopIntegrationCard, {
        agentId: "antigravity",
        tunnelManager: null,
        device: ONLINE_DEVICE,
        online: true,
        entry: BASE_ENTRY,
        onUpdate: async () => null,
      })
    )
    expect(agyHtml).toContain("桌面端联动")
    expect(agyHtml).toContain("Antigravity")
    expect(agyHtml).toContain('aria-busy="true"')

    const codexHtml = renderToStaticMarkup(
      React.createElement(AgentDesktopIntegrationCard, {
        agentId: "codex",
        tunnelManager: null,
        device: ONLINE_DEVICE,
        online: true,
        entry: { ...BASE_ENTRY, id: "codex", name: "Codex" },
        onUpdate: async () => null,
      })
    )
    expect(codexHtml).toContain("桌面端联动")
    expect(codexHtml).toContain("Codex")
    expect(codexHtml).toContain('aria-busy="true"')

    expect(messages.en["agent.desktopBridge.sectionTitle"]).toContain("Desktop integration")
    expect(messages["zh-CN"]["agent.desktopBridge.codexConfirmAction"]).toBe("安装后台服务")
    expect(messages.en["agent.desktopBridge.codexConfirmAction"]).toBe("Install Service")
    expect(messages["zh-CN"]["agent.desktopBridge.codexUninstallAction"]).toBe("卸载服务")
    expect(messages.en["agent.desktopBridge.codexUninstallAction"]).toBe("Uninstall Service")
  })

  it("maps legacy AgentInfo payloads missing optional desktop integration fields safely", () => {
    const legacyInfo = {
      agent_id: "antigravity",
      name: "Antigravity",
      kind: "builtin",
      protocol: "acp",
      protocol_version: null,
      enabled: true,
      installed: true,
      program: "/usr/local/bin/agy",
      version: "1.0.0",
      status: "running",
      sleeping: false,
      started_at: null,
      session_count: 1,
      restart_required: false,
      last_error: null,
      customized: false,
      cc_switch_supported: true,
      usage_supported: false,
      can_sign_out: true,
      provider_id: null,
      missing: null,
      website: "https://antigravity.google",
      login: null,
      install_methods: [],
      install_job: undefined,
      scratch_dirs: [],
      default_scratch_dirs: [],
      agy_app_data_dir: "antigravity-cli",
      auto_title: false,
    } as AgentsListResponseAgentInfo

    const mappedLegacy = mapGeneratedAgentToEntry(legacyInfo)
    expect(mappedLegacy.agy_transport).toBeUndefined()
    expect(mappedLegacy.codex_desktop_bridge).toBeUndefined()

    const mappedModern = mapGeneratedAgentToEntry({
      ...legacyInfo,
      agy_transport: "native",
      codex_desktop_bridge: true,
    })
    expect(mappedModern.agy_transport).toBe("native")
    expect(mappedModern.codex_desktop_bridge).toBe(true)
  })
})
