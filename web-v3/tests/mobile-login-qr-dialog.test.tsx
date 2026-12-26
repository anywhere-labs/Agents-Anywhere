import { describe, expect, it } from "vitest"

import { messages } from "@/lib/i18n"

describe("Mobile QR login 3.0.0+ requirement & nested system-camera download dialog", () => {
  it("explicitly requires 3.0.0+ and guides system-camera download in both zh-CN and en", () => {
    const zh = messages["zh-CN"]
    const en = messages.en

    expect(zh["mobileLogin.dialogDesc"]).toContain("3.0.0")
    expect(zh["mobileLogin.postEnrollDesc"]).toContain("3.0.0")
    expect(zh["mobileLogin.upgradeNoticeBody"]).toContain("3.0.0")
    expect(zh["mobileLogin.upgradeNoticeBody"]).toContain("v2")
    expect(zh["mobileLogin.troubleshootingLink"]).toBeTruthy()
    expect(zh["mobileLogin.downloadLatestAction"]).toContain("3.0.0")
    expect(zh["mobileLogin.downloadDialogDesc"]).toContain("系统")
    expect(zh["mobileLogin.downloadedAction"]).toBe("我已下载")
    expect(zh["mobileConnect.systemCameraBadge"]).toContain("系统相机")
    expect(zh["mobileConnect.downloadDialogDesc"]).toContain("3.0.0")

    expect(en["mobileLogin.dialogDesc"]).toContain("3.0.0")
    expect(en["mobileLogin.postEnrollDesc"]).toContain("3.0.0")
    expect(en["mobileLogin.upgradeNoticeBody"]).toContain("3.0.0")
    expect(en["mobileLogin.upgradeNoticeBody"]).toMatch(/\bv2\b/i)
    expect(en["mobileLogin.troubleshootingLink"]).toBeTruthy()
    expect(en["mobileLogin.downloadLatestAction"]).toContain("3.0.0")
    expect(en["mobileLogin.downloadDialogDesc"]).toMatch(/camera/i)
    expect(en["mobileLogin.downloadedAction"]).toBeTruthy()
    expect(en["mobileConnect.systemCameraBadge"]).toMatch(/camera/i)
    expect(en["mobileConnect.downloadDialogDesc"]).toContain("3.0.0")
  })
})
