import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import { isPreviewServiceEnabled } from "@/components/workbench/settings-cloud-services"
import {
  settingsSectionFrom,
  visibleSettingsSections,
} from "@/components/workbench/settings-dialog"
import { isOfficialCloudServer } from "@/lib/cli-commands"
import { messages } from "@/lib/i18n"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Four-layer Settings IA, cross-layer wayfinding, and Apple UX copy", () => {
  it("groups Global Settings strictly into This App (offline+online) and Account & Cloud (signed-in only)", () => {
    const offlineDesktop = visibleSettingsSections({
      desktop: true,
      signedIn: false,
      driveEnabled: true,
      previewEnabled: true,
    })
    expect(offlineDesktop.map((s) => s.id)).toEqual([
      "general",
      "providers",
      "notifications",
      "advanced",
      "developer",
      "about",
    ])
    expect(offlineDesktop.every((s) => s.group === "app")).toBe(true)
    expect(offlineDesktop.some((s) => (s.id as string) === "local")).toBe(false)

    const signedInNoCloudServices = visibleSettingsSections({
      desktop: true,
      signedIn: true,
      driveEnabled: false,
      previewEnabled: false,
    })
    expect(signedInNoCloudServices.map((s) => s.group)).toEqual([
      "cloud",
      "cloud",
      "cloud",
      "cloud",
      "cloud",
      "app",
      "app",
      "app",
      "app",
      "app",
    ])
    expect(signedInNoCloudServices.filter((s) => s.group === "cloud").map((s) => s.id)).toEqual([
      "account",
      "providers",
      "orches",
      "apps",
      "syncPin",
    ])

    const settingsSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/settings-dialog.tsx"),
      "utf8"
    )
    expect(settingsSrc).not.toContain("groupBadge:")

    const signedInDriveOnly = visibleSettingsSections({
      desktop: false,
      signedIn: true,
      driveEnabled: true,
      previewEnabled: false,
    })
    expect(signedInDriveOnly.some((s) => s.id === "cloudServices" && s.group === "cloud")).toBe(true)

    const signedInPreviewOnly = visibleSettingsSections({
      desktop: false,
      signedIn: true,
      driveEnabled: false,
      previewEnabled: true,
    })
    expect(signedInPreviewOnly.some((s) => s.id === "cloudServices" && s.group === "cloud")).toBe(true)
  })

  it("maps legacy settings anchors cleanly to the reorganized sections", () => {
    expect(settingsSectionFrom("#local")).toBe("general")
    expect(settingsSectionFrom("#vault")).toBe("advanced")
    expect(settingsSectionFrom("#encryption")).toBe("advanced")
    expect(settingsSectionFrom("#drive")).toBe("cloudServices")
    expect(settingsSectionFrom("#previews")).toBe("cloudServices")
    expect(settingsSectionFrom("#about")).toBe("about")
    expect(settingsSectionFrom("#releases")).toBe("about")
    expect(settingsSectionFrom("#changelog")).toBe("about")
    expect(settingsSectionFrom("#models")).toBe("providers")
    expect(settingsSectionFrom("#assistant")).toBe("orches")
    expect(settingsSectionFrom("#mcp")).toBe("apps")
    expect(settingsSectionFrom("#pin")).toBe("syncPin")
    expect(settingsSectionFrom("#sync-pin")).toBe("syncPin")
  })

  it("computes preview service availability from user entitlements", () => {
    const baseUser = {
      id: "u1",
      email: "u@example.com",
      display_name: "U",
      role: "user",
      created_at: "2026-12-01T00:00:00Z",
      plan: null,
      active_context: null,
    }
    expect(isPreviewServiceEnabled(null)).toBe(false)
    expect(
      isPreviewServiceEnabled({
        ...baseUser,
        entitlements: { "aa.preview_allow_private": false, "aa.preview_allow_public": false },
      })
    ).toBe(false)
    expect(
      isPreviewServiceEnabled({
        ...baseUser,
        entitlements: { "aa.preview_max_active": 0 },
      })
    ).toBe(false)
    expect(
      isPreviewServiceEnabled({
        ...baseUser,
        entitlements: { "aa.preview_allow_private": true, "aa.preview_max_active": 4 },
      })
    ).toBe(true)
  })

  it("builds valid cross-layer Device Settings deep links and consumes ?settings= without hijacking", () => {
    expect(buildDeviceSettingsDeepLink("dev-mac-1", "general")).toBe("/devices/dev-mac-1?settings=general")
    expect(buildDeviceSettingsDeepLink("dev-mac-1", "encryption")).toBe("/devices/dev-mac-1?settings=encryption")
    expect(buildDeviceSettingsDeepLink("dev-mac-1", "permissions")).toBe("/devices/dev-mac-1?settings=permissions")
    expect(buildDeviceSettingsDeepLink("dev/with space", "encryption")).toBe(
      "/devices/dev%2Fwith%20space?settings=encryption"
    )

    const shellSrc = fs.readFileSync(path.join(ROOT, "components/workbench/workbench-shell.tsx"), "utf8")
    expect(shellSrc).toContain('pathname.startsWith("/devices/")')

    const devicePageSrc = fs.readFileSync(
      path.join(ROOT, "app/(workbench)/devices/[deviceId]/page.tsx"),
      "utf8"
    )
    expect(devicePageSrc).toContain("resolveDeviceSettingsDeepLink")
    expect(devicePageSrc).toContain("router.replace")
  })

  it("removes legacy Local tab and duplicate E2EE forms while keeping symmetric enrollment and local encrypted MCP", () => {
    expect(fs.existsSync(path.join(ROOT, "components/desktop/this-computer.tsx"))).toBe(false)

    const enrollSrc = fs.readFileSync(
      path.join(ROOT, "components/desktop/device-enrollment-dialog.tsx"),
      "utf8"
    )
    expect(enrollSrc).not.toContain("enrollRecommended")
    expect(enrollSrc).not.toContain("enrollSectionBenefits")
    expect(enrollSrc).not.toContain("enrollSectionProtection")
    expect(enrollSrc).not.toContain("enrollSectionTradeoffs")
    expect(enrollSrc).toContain("useState<DeviceMode | null>(null)")
    expect(enrollSrc).toContain("desktop.enrollConfirmNormal")
    expect(enrollSrc).toContain("desktop.enrollConfirmEncrypted")
    expect(enrollSrc).toContain("desktop.enrollNormalTradeoffUnofficial")
    expect(enrollSrc).toContain("isOfficialCloudServer")

    expect(isOfficialCloudServer("")).toBe(true)
    expect(isOfficialCloudServer("https://v3.agents-anywhere.com/api/control")).toBe(true)
    expect(isOfficialCloudServer("https://agents-anywhere.com")).toBe(true)
    expect(isOfficialCloudServer("http://v3.agents-anywhere.com/api/control")).toBe(false)
    expect(isOfficialCloudServer("https://selfhosted.example.com/api/control")).toBe(false)
    expect(isOfficialCloudServer("http://127.0.0.1:8787")).toBe(false)
    expect(isOfficialCloudServer("/api/control", "https://v3.agents-anywhere.com")).toBe(true)
    expect(isOfficialCloudServer("/api/control", "https://aa.corp.internal")).toBe(false)

    const deviceDialogSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/device-settings-dialog.tsx"),
      "utf8"
    )
    expect(deviceDialogSrc).toContain("!encrypted || Boolean(isLocal && bridge)")
    expect(deviceDialogSrc).toContain("devices.allowLocalMcp")
    expect(deviceDialogSrc).toContain("devices.allowCloudMcp")
    expect(deviceDialogSrc).toContain("devices.allowCloudMcpEncryptedHint")

    const providersSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/account-providers-settings.tsx"),
      "utf8"
    )
    expect(providersSrc).toContain("providers-sync-strip")
    expect(providersSrc).not.toContain("e2eePassphrase")

    const orchesSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/orches-settings.tsx"),
      "utf8"
    )
    expect(orchesSrc).toContain("DeviceSettingsSignpost")
    expect(orchesSrc).not.toContain("settings.jsExecution")
    expect(orchesSrc).not.toContain("settings.controlledMode")

    // DeviceSettingsSignpost must stack on narrow viewports (mobile/iOS embed) and keep multiDeviceHint
    // inside the text column so a long hint sentence never squeezes `min-w-0 flex-1` into 1-char vertical lines.
    const signpostSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/device-settings-signpost.tsx"),
      "utf8"
    )
    expect(signpostSrc).toContain("flex flex-col gap-3")
    expect(signpostSrc).toContain("sm:flex-row sm:items-center sm:justify-between")
    expect(signpostSrc).not.toContain("flex flex-wrap items-center justify-between")
  })

  it("enforces Apple UX Writing guardrails across user-facing copy and preserves exact macOS Keychain notice", () => {
    const zh = messages["zh-CN"]
    const en = messages.en

    // Exact macOS Keychain notice wording requested by user
    expect(zh["desktop.keychainNoticeBody"]).toBe(
      "我们为了保护你的凭证安全，将把你的密钥存储在系统的加密钥匙链中。请始终允许我们访问您的钥匙链。"
    )

    // Standard Protection must never be described as "Not encrypted" / "没有加密"
    expect(zh["e2ee.offTitle"]).toBe("标准保护")
    expect(en["e2ee.offTitle"]).toBe("Standard Protection")
    expect(zh["e2ee.offDesc"]).not.toContain("没有加密")
    expect(en["e2ee.offDesc"].toLowerCase()).not.toContain("not encrypted")

    // Factory Reset copy must calmly reassure users that installed Agents & project files are untouched
    // and avoid raw filesystem paths or scary "all AI data" phrasing.
    expect(zh["desktop.factoryResetHint"]).toContain("不影响已安装的 Agent")
    expect(zh["desktop.factoryResetHint"]).not.toContain("AI 相关")
    expect(zh["desktop.factoryResetDesc"]).toContain("Claude Code")
    expect(zh["desktop.factoryResetKeepClis"]).not.toContain("~/.claude")
    expect(en["desktop.factoryResetHint"].toLowerCase()).toContain("untouched")
    expect(en["desktop.factoryResetDesc"]).toContain("Claude Code")
    expect(en["desktop.factoryResetKeepClis"]).not.toContain("~/.claude")

    // Banned engineering jargon must not leak into everyday user-facing settings/device/preview/provider keys
    const auditedPrefixes = [
      "settings.nav.",
      "settings.scope.",
      "settings.signpost.",
      "settings.advanced.",
      "settings.cloudServices.",
      "syncPin.",
      "providers.",
      "previews.",
      "e2ee.",
      "device.",
      "devices.allowLocalMcp",
      "devices.allowCloudMcp",
      "devices.mcpToggle",
      "desktop.enroll",
      "desktop.remoteControl",
      "desktop.switch",
      "desktop.revokeClient",
      "desktop.localTrusted",
      "desktop.factoryReset",
      "notifications.webPush",
      "panel.browser",
    ]
    const bannedZh = ["没有加密", "明文", "本地优先", "显式下发", "FRP", "VAPID", "state.db", "SAS", "回环"]
    const bannedEn = ["not encrypted", "plaintext", "local-first", "frp", "vapid", "state.db", "sas", "loopback"]

    for (const [key, val] of Object.entries(zh)) {
      if (!auditedPrefixes.some((p) => key.startsWith(p))) continue
      for (const word of bannedZh) {
        expect(val, `zh-CN key "${key}" should not contain "${word}"`).not.toContain(word)
      }
    }
    for (const [key, val] of Object.entries(en)) {
      if (!auditedPrefixes.some((p) => key.startsWith(p))) continue
      for (const word of bannedEn) {
        expect(val.toLowerCase(), `en key "${key}" should not contain "${word}"`).not.toContain(word)
      }
    }

    // Hardcoded Chinese cleanup guard in conversation components
    for (const rel of [
      "components/conversation/markdown.tsx",
      "components/conversation/steps.tsx",
      "components/conversation/subagent-view.tsx",
    ]) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8")
      // Strip single-line comments and block comments before checking for CJK string literals
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
      expect(/[\u4e00-\u9fff]/.test(stripped), `${rel} should have no hardcoded CJK in code/JSX`).toBe(false)
    }
  })
})
