import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { DetailsMessageCount } from "@/components/conversation/session-workspace-parts"
import { AgentDesktopIntegrationCard } from "@/components/workbench/agent-desktop-integration-card"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import { messages } from "@/lib/i18n"
import { mapGeneratedAgentToEntry } from "@/lib/mesh/tunnel/mappers"
import { TimelineStore } from "@/lib/timeline/store"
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
    expect(agyHtml).toContain("实验性协议")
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
    expect(codexHtml).not.toContain("实验性协议")
    expect(codexHtml).toContain("桌面端联动")
    expect(codexHtml).toContain("Codex")
    expect(codexHtml).toContain('aria-busy="true"')

    expect(messages["zh-CN"]["agent.desktopBridge.agyProtocolTitle"]).toBe("实验性协议")
    expect(messages.en["agent.desktopBridge.agyProtocolTitle"]).toBe("Experimental protocol")
    expect(messages["zh-CN"]["agent.desktopBridge.agyProtocolToggleLabel"]).toBe("使用原生 AAP 协议")
    expect(messages.en["agent.desktopBridge.agyProtocolToggleLabel"]).toBe("Use native AAP protocol")
    expect(messages["zh-CN"]["agent.desktopBridge.agyDesktopToggleLabel"]).toBe("启用桌面端联动")
    expect(messages.en["agent.desktopBridge.agyDesktopToggleLabel"]).toBe("Enable desktop integration")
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
    expect(mappedLegacy.agy_desktop_integration).toBeUndefined()
    expect(mappedLegacy.codex_desktop_bridge).toBeUndefined()

    const mappedModern = mapGeneratedAgentToEntry({
      ...legacyInfo,
      agy_transport: "native",
      agy_desktop_integration: true,
      codex_desktop_bridge: true,
    })
    expect(mappedModern.agy_transport).toBe("native")
    expect(mappedModern.agy_desktop_integration).toBe(true)
    expect(mappedModern.codex_desktop_bridge).toBe(true)
  })

  it("DetailsMessageCount uses max of sessionCount and distinct loaded turns", () => {
    const store = new TimelineStore()
    store.apply({
      type: "snapshot",
      session: {
        id: "antigravity:s1",
        device: { id: "dev-1", name: "Studio Mac" },
        agent: "antigravity",
        title: "Long chat",
        cwd: "/tmp",
        created_at: "2026-12-25T10:00:00Z",
        updated_at: "2026-12-25T10:05:00Z",
        message_count: 2,
        config: [],
      },
      control: { state: "idle", steer: "native", pending: [], answered: [], queued: [] },
      messages: [
        { id: "m1", seq: 1, done: true, role: "user", turn_id: "history_0", created_at: "2026-12-25T10:00:00Z", parts: [{ type: "text", text: "1" }] },
        { id: "m2", seq: 2, done: true, role: "assistant", turn_id: "history_0", created_at: "2026-12-25T10:00:01Z", parts: [{ type: "text", text: "a" }] },
        { id: "m3", seq: 3, done: true, role: "user", turn_id: "history_2", created_at: "2026-12-25T10:01:00Z", parts: [{ type: "text", text: "2" }] },
        { id: "m4", seq: 4, done: true, role: "user", turn_id: "turn_3", created_at: "2026-12-25T10:02:00Z", parts: [{ type: "text", text: "3" }] },
      ],
      has_more: true,
    })

    // Older connector reports 2, but 3 distinct turns are loaded -> renders 3.
    expect(
      renderToStaticMarkup(React.createElement(DetailsMessageCount, { store, sessionCount: 2 }))
    ).toBe("3")
    // Modern connector reports 68 while only 3 turns are loaded -> renders 68.
    expect(
      renderToStaticMarkup(React.createElement(DetailsMessageCount, { store, sessionCount: 68 }))
    ).toBe("68")
  })
})
