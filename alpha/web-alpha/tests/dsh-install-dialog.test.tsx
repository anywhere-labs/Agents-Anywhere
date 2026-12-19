import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { Dialog } from "@/components/ui/dialog"
import {
  AgentInstallBody,
  DSH_PLUGIN_CLI_COMMAND,
  DSH_PLUGIN_PACKAGE,
  DshPluginInstallSection,
} from "@/components/workbench/agent-install-dialog"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import type { AgentEntry } from "@/lib/types/v3"

const dshEntry: AgentEntry = {
  id: "dsh",
  name: "DeepSeek Harness",
  builtin: true,
  installed: false,
  enabled: false,
  status: "disabled",
  running: 0,
  sessions: 0,
  command: "",
  args: [],
  env_keys: [],
  customized: false,
  busy: 0,
  website: "https://github.com/anywhere-labs/dsh-agent-bridge",
  install: { methods: [] },
}

const genericManualEntry: AgentEntry = {
  id: "custom-manual",
  name: "Custom Manual",
  builtin: true,
  installed: false,
  enabled: false,
  status: "disabled",
  running: 0,
  sessions: 0,
  command: "",
  args: [],
  env_keys: [],
  customized: false,
  busy: 0,
  website: "https://example.com/docs",
  install: { methods: [] },
}

describe("DSH plugin install flow in AgentInstallDialog", () => {
  it("renders DSH plugin installation guidance instead of generic manual fallback", () => {
    const html = renderToStaticMarkup(
      <Dialog open>
        <AgentInstallBody
          tunnelManager={null}
          device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
          entry={dshEntry}
          onEntry={() => undefined}
          onSearch={async () => undefined}
          onOpenTerminal={() => undefined}
          onClose={() => undefined}
        />
      </Dialog>
    )

    expect(html).toContain("安装 DeepSeek Harness")
    expect(html).toContain("通过插件连接 DeepSeek Harness")
    expect(html).toContain("安装 DeepSeek Harness 插件")
    expect(html).toContain("桌面版")
    expect(html).toContain("命令行")
    expect(html).toContain(DSH_PLUGIN_PACKAGE)
    expect(html).toContain("插件")
    expect(html).toContain("重新查找")
    expect(html).not.toContain("当前系统暂不支持一键安装")
  })

  it("renders DSH CLI command tab and not-detected feedback cleanly", () => {
    const html = renderToStaticMarkup(
      <DshPluginInstallSection
        website={dshEntry.website}
        online
        searching={false}
        notDetectedYet
        initialMode="cli"
        onSearch={() => undefined}
        onCopyCliAndOpenTerminal={() => undefined}
      />
    )

    expect(html).toContain(DSH_PLUGIN_CLI_COMMAND)
    expect(html).toContain("复制命令并打开终端")
    expect(html).toContain("暂未检测到有效插件信息")
    expect(html).toContain('role="status"')
  })

  it("preserves generic manual installation fallback for non-DSH agents without methods", () => {
    const html = renderToStaticMarkup(
      <Dialog open>
        <AgentInstallBody
          tunnelManager={null}
          device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
          entry={genericManualEntry}
          onEntry={() => undefined}
          onSearch={async () => undefined}
          onOpenTerminal={() => undefined}
          onClose={() => undefined}
        />
      </Dialog>
    )

    expect(html).toContain("手动安装")
    expect(html).toContain("当前系统暂不支持一键安装 Custom Manual")
    expect(html).not.toContain(DSH_PLUGIN_PACKAGE)
  })

  it("keeps zh-CN and en locale keys in parity for install.dsh.*", () => {
    const dshKeys = [
      "install.dsh.subtitle",
      "install.dsh.title",
      "install.dsh.intro",
      "install.dsh.tabDesktop",
      "install.dsh.tabCli",
      "install.dsh.desktopStep1",
      "install.dsh.desktopStep2",
      "install.dsh.desktopStep3",
      "install.dsh.cliStep1",
      "install.dsh.cliStep2",
      "install.dsh.copyPackage",
      "install.dsh.copyCommand",
      "install.dsh.autoDetectHint",
      "install.dsh.notDetectedYet",
    ] as const
    for (const key of dshKeys) {
      expect(zhCNV3[key]).toBeTruthy()
      expect(enV3[key]).toBeTruthy()
    }
  })
})
