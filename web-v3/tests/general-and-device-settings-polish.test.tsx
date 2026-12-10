import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { MCP_SCOPE_LABELS } from "@/components/workbench/settings-dialog"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("General & Device settings polish contracts", () => {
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

  it("groups General settings semantically, wraps segmented pills, and adds Switch aria-labels", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/workbench/settings-dialog.tsx"), "utf8")
    expect(src).toContain('t("settings.group.appearance")')
    expect(src).toContain('t("settings.group.conversation")')
    expect(src).toContain('t("settings.group.system")')
    expect(src).toContain("flex max-w-full flex-wrap")
    expect(src).toContain("focus-visible:ring-2")
    expect(src).toContain('aria-label={t("settings.headerBlur")}')
    expect(src).toContain('aria-label={t("settings.autoReorderSessionOnSend")}')
    expect(src).toContain('aria-label={t("settings.autoReorderProjectOnSend")}')
    expect(src).toContain("pending={confirmBusy}")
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
