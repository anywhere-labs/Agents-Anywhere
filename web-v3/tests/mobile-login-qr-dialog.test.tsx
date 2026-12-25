import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { messages } from "@/lib/i18n"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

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

  it("nests MobileDownloadQrDialog inside MobileLoginQrDialog and shares it with MobileConnectPage", () => {
    const loginDialogSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/mobile-login-qr-dialog.tsx"),
      "utf8"
    )
    const downloadDialogSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/mobile-download-qr-dialog.tsx"),
      "utf8"
    )
    const connectPageSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/mobile-connect-page.tsx"),
      "utf8"
    )

    // Nested inside DialogContent so DialogDepthContext elevates the 2nd dialog cleanly.
    const contentCloseIdx = loginDialogSrc.lastIndexOf("</DialogContent>")
    const nestedDownloadIdx = loginDialogSrc.indexOf("<MobileDownloadQrDialog")
    expect(nestedDownloadIdx).toBeGreaterThan(-1)
    expect(contentCloseIdx).toBeGreaterThan(nestedDownloadIdx)
    expect(loginDialogSrc).toContain('variant="upgrade"')
    expect(loginDialogSrc).toContain("mobileLogin.upgradeNoticeTitle")
    expect(loginDialogSrc).toContain("mobileLogin.downloadLatestAction")
    expect(loginDialogSrc).toContain("/help/mobile#troubleshooting")
    expect(loginDialogSrc).toContain("setDownloadDialogOpen(false)")

    // Shared download dialog renders system camera badge and "I've downloaded" CTA for upgrade flow.
    expect(downloadDialogSrc).toContain("mobileConnect.systemCameraBadge")
    expect(downloadDialogSrc).toContain("mobileLogin.downloadedAction")
    expect(downloadDialogSrc).toContain("officialDownloadPageUrl")

    // MobileConnectPage reuses MobileDownloadQrDialog instead of duplicating QR dialog markup.
    expect(connectPageSrc).toContain("<MobileDownloadQrDialog")
    expect(connectPageSrc).toContain('variant="download"')
  })
})
