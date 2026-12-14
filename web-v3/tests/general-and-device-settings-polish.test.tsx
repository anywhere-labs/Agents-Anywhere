import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { MCP_SCOPE_LABELS } from "@/components/workbench/settings-dialog"
import { DEFAULT_CHAT_DETAIL, DEFAULT_SUBAGENT_DETAIL } from "@/lib/workbench/local-prefs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("General & Device settings polish contracts", () => {
  it("defaults side panel subagent step detail to verbose independently from main chat detail", () => {
    expect(DEFAULT_CHAT_DETAIL).toBe("normal")
    expect(DEFAULT_SUBAGENT_DETAIL).toBe("verbose")

    const settingsSrc = fs.readFileSync(path.join(ROOT, "components/workbench/settings-dialog.tsx"), "utf8")
    expect(settingsSrc).toContain('t("settings.subagentDetail")')
    expect(settingsSrc).toContain('t("settings.subagentDetailDesc")')
    expect(settingsSrc).toContain("setLocalPrefs({ subagentDetail: id })")

    const sessionPageSrc = fs.readFileSync(
      path.join(ROOT, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"),
      "utf8"
    )
    expect(sessionPageSrc).toContain("detail={prefs.subagentDetail ?? DEFAULT_SUBAGENT_DETAIL}")
    expect(sessionPageSrc).toContain("detail={prefs.detail ?? DEFAULT_CHAT_DETAIL}")

    const sidePanelSrc = fs.readFileSync(path.join(ROOT, "components/conversation/side-panel.tsx"), "utf8")
    expect(sidePanelSrc).toContain('detail = "verbose"')

    const subagentViewSrc = fs.readFileSync(path.join(ROOT, "components/conversation/subagent-view.tsx"), "utf8")
    expect(subagentViewSrc).toContain('detail = "verbose"')

    const embedPanelSrc = fs.readFileSync(path.join(ROOT, "components/mobile-embed/embed-panel-view.tsx"), "utf8")
    expect(embedPanelSrc).toContain("detail={localPrefs.subagentDetail ?? DEFAULT_SUBAGENT_DETAIL}")
  })
  it("maps approvals:answer alongside all MCP scopes so raw slugs never appear in Apps tab", () => {
    expect(MCP_SCOPE_LABELS["devices:read"]).toBe("settings.scope.devicesRead")
    expect(MCP_SCOPE_LABELS["sessions:read"]).toBe("settings.scope.sessionsRead")
    expect(MCP_SCOPE_LABELS["sessions:write"]).toBe("settings.scope.sessionsWrite")
    expect(MCP_SCOPE_LABELS["approvals:answer"]).toBe("settings.scope.approvalsAnswer")
  })

  it("resets scroll position when switching sections in SplitDialog", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/workbench/split-dialog.tsx"), "utf8")
    expect(src).toContain("scrollRef.current.scrollTop = 0")
    expect(src).toContain("min-h-14")
  })

  it("groups General & Advanced settings semantically, wraps segmented pills, and adds Switch aria-labels", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/workbench/settings-dialog.tsx"), "utf8")
    expect(src).toContain('t("settings.group.appearance")')
    expect(src).toContain('t("settings.group.conversation")')
    expect(src).toContain('t("settings.advanced.interfaceTitle")')
    expect(src).toContain("flex max-w-full flex-wrap")
    expect(src).toContain("focus-visible:ring-2")
    expect(src).toContain('aria-label={t("settings.headerBlur")}')
    expect(src).toContain('aria-label={t("settings.autoReorderSessionOnSend")}')
    expect(src).toContain('aria-label={t("settings.autoReorderProjectOnSend")}')
    expect(src).toContain("pending={confirmBusy}")
    // Regression guard: SEND_WHILE_RUNNING_OPTIONS labels are MessageKeys and must be translated via t(label).
    expect(src).toMatch(/SEND_WHILE_RUNNING_OPTIONS\.map[\s\S]*?\{t\(label\)\}/)

    const parts = fs.readFileSync(path.join(ROOT, "components/workbench/settings-parts.tsx"), "utf8")
    expect(parts).toContain("min-w-[min(12rem,100%)]")

    const onboarding = fs.readFileSync(path.join(ROOT, "components/workbench/onboarding-dialog.tsx"), "utf8")
    expect(onboarding).not.toContain("{activeAccount.serverUrl}")

    const enroll = fs.readFileSync(path.join(ROOT, "components/desktop/device-enrollment-dialog.tsx"), "utf8")
    expect(enroll).toContain("skipIdentityRow = false")
    expect(enroll).toContain("!skipIdentityRow && localDeviceId")
    expect(enroll).toContain("DeviceColorSwatchGroup")
    expect(enroll).toContain("desktop.enrollIdentityLabel")
  })

  it("keeps DeviceSettingsDialog offline/loading states explicit and shows formatted key fingerprints", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/workbench/device-settings-dialog.tsx"), "utf8")
    expect(src).toContain('t("device.settingsOffline")')
    expect(src).toContain("formatKeyFingerprint")
    expect(src).toContain("maxLength={120}")
    expect(src).toContain('e.key === "Escape"')
    expect(src).toContain("pending={unpinning}")
    expect(src).toContain("pending={revoking}")
  })

  it("fixes CopyableValue alignment, update progress padding, and Changelog design discipline", () => {
    const copyable = fs.readFileSync(path.join(ROOT, "components/console/copyable-value.tsx"), "utf8")
    expect(copyable).toContain("justify-between")
    expect(copyable).toContain("flex-1")

    const update = fs.readFileSync(path.join(ROOT, "components/desktop/desktop-update-provider.tsx"), "utf8")
    expect(update).not.toContain('className="px-4 pb-3.5"')

    const changelog = fs.readFileSync(path.join(ROOT, "components/workbench/changelog-section.tsx"), "utf8")
    expect(changelog).not.toContain("text-[11px]")
    expect(changelog).not.toContain("rounded-full bg-secondary")
  })
})
