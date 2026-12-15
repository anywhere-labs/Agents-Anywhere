import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import {
  buildDesktopLoginDeepLink,
  DESKTOP_DEEP_LINK_SCHEME,
  normalizeServerUrlForCompare,
  parseDesktopLoginParams,
} from "@/lib/auth/desktop-handoff"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Web-to-Desktop Deep Link Login helpers", () => {
  it("round-trips a valid Deep Link URL and strips trailing slashes from serverUrl", () => {
    const token = "aaml_desktop_handoff_token_1234567890"
    const url = buildDesktopLoginDeepLink({
      serverUrl: "https://v3.agents-anywhere.com/api/control///",
      userId: "usr-42",
      loginToken: token,
      userLabel: "t4wefan · t4wefan@qq.com",
    })
    expect(url.startsWith(`${DESKTOP_DEEP_LINK_SCHEME}://auth/desktop-login?`)).toBe(true)

    const parsedUrl = new URL(url)
    const parsed = parseDesktopLoginParams(parsedUrl.searchParams)
    expect(parsed).toEqual({
      serverUrl: "https://v3.agents-anywhere.com/api/control",
      userId: "usr-42",
      loginToken: token,
      userLabel: "t4wefan · t4wefan@qq.com",
    })
  })

  it("rejects non-http(s) servers, missing user IDs, and short login tokens", () => {
    expect(() =>
      buildDesktopLoginDeepLink({
        serverUrl: "javascript:alert(1)",
        userId: "u1",
        loginToken: "aaml_12345678901234567890",
      })
    ).toThrow(/http\(s\)/)

    expect(
      parseDesktopLoginParams(
        new URLSearchParams({
          server: "ftp://bad.test",
          user_id: "u1",
          token: "aaml_12345678901234567890",
        })
      )
    ).toBeNull()

    expect(
      parseDesktopLoginParams(
        new URLSearchParams({
          server: "https://v3.agents-anywhere.com/api/control",
          user_id: "u1",
          token: "too-short",
        })
      )
    ).toBeNull()

    expect(
      parseDesktopLoginParams(
        new URLSearchParams({
          server: "https://v3.agents-anywhere.com/api/control",
          token: "aaml_12345678901234567890",
        })
      )
    ).toBeNull()
  })

  it("normalizes server URLs consistently for same-account comparison", () => {
    expect(normalizeServerUrlForCompare("https://V3.Agents-Anywhere.com/api/control/")).toBe(
      normalizeServerUrlForCompare("https://v3.agents-anywhere.com/api/control")
    )
    expect(normalizeServerUrlForCompare(null)).toBe("")
  })

  it("wires Web confirmation in RegisterDeviceDialog and Desktop receiver in /auth/desktop-login", () => {
    const dialogSrc = readFileSync(path.join(root, "components/workbench/register-device-dialog.tsx"), "utf8")
    const pageSrc = readFileSync(path.join(root, "app/auth/desktop-login/page.tsx"), "utf8")

    expect(dialogSrc).toContain("buildDesktopLoginDeepLink")
    expect(dialogSrc).toContain("triggerCustomProtocolUrl")
    expect(dialogSrc).toContain("confirmMobileLogin")
    expect(dialogSrc).toContain('data-add-desktop-deeplink=""')
    expect(dialogSrc).toContain('data-add-desktop-approve=""')

    expect(pageSrc).toContain("parseDesktopLoginParams")
    expect(pageSrc).toContain("loginHandoffStart")
    expect(pageSrc).toContain("confirm_switch")
    expect(pageSrc).toContain("same_account")
    expect(pageSrc).toContain('access_level === "full"')

    const qrDialogSrc = readFileSync(path.join(root, "components/workbench/mobile-login-qr-dialog.tsx"), "utf8")
    expect(qrDialogSrc).toContain('err.code === "full_access_required"')
    expect(qrDialogSrc).toContain("mobileLogin.upgradeFullAccessAction")
  })
})
