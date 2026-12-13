import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { Dialog } from "@/components/ui/dialog"
import { AgentInstallBody, WorkBuddySetupSection } from "@/components/workbench/agent-install-dialog"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import type { AgentEntry } from "@/lib/types/v3"

const workBuddyEntry: AgentEntry = {
  id: "workbuddy",
  name: "WorkBuddy",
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
  website: "https://www.workbuddy.cn",
  install: { methods: [] },
}

describe("WorkBuddy setup flow in AgentInstallDialog", () => {
  it("renders WorkBuddy desktop setup guidance instead of generic manual fallback", () => {
    const html = renderToStaticMarkup(
      <Dialog open>
        <AgentInstallBody
          tunnelManager={null}
          device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
          entry={workBuddyEntry}
          onEntry={() => undefined}
          onSearch={async () => undefined}
          onOpenTerminal={() => undefined}
          onClose={() => undefined}
        />
      </Dialog>
    )

    expect(html).toContain("安装 WorkBuddy")
    expect(html).toContain("连接本机的 WorkBuddy 桌面版")
    expect(html).toContain("准备 WorkBuddy 桌面版")
    expect(html).toContain("前往官网下载")
    expect(html).toContain("重新查找")
    expect(html).not.toContain("当前系统暂不支持一键安装")
    // Keep user-facing setup copy free of internal transport/protocol jargon.
    expect(html.toLowerCase()).not.toContain("wbipc")
    expect(html.toLowerCase()).not.toContain("edge-sync")
  })

  it("renders not-detected status notice cleanly", () => {
    const html = renderToStaticMarkup(
      <WorkBuddySetupSection
        website={workBuddyEntry.website}
        online
        searching={false}
        notDetectedYet
        onSearch={() => undefined}
      />
    )

    expect(html).toContain("暂未检测到正在运行的 WorkBuddy 桌面版")
    expect(html).toContain('role="status"')
  })

  it("keeps zh-CN and en locale keys in parity for install.workbuddy.*", () => {
    const keys = [
      "install.workbuddy.subtitle",
      "install.workbuddy.title",
      "install.workbuddy.intro",
      "install.workbuddy.step1",
      "install.workbuddy.step2",
      "install.workbuddy.step3",
      "install.workbuddy.download",
      "install.workbuddy.autoDetectHint",
      "install.workbuddy.notDetectedYet",
    ] as const
    for (const key of keys) {
      expect(zhCNV3[key]).toBeTruthy()
      expect(enV3[key]).toBeTruthy()
    }
  })
})
