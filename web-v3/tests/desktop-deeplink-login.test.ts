import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import {
  buildDesktopLoginDeepLink,
  classifyDesktopLoginHandoff,
  DESKTOP_DEEP_LINK_SCHEME,
  extractServerOrigin,
  isOfficialControlServer,
  normalizeServerUrlForCompare,
  parseDesktopLoginParams,
} from "@/lib/auth/desktop-handoff"
import { resolveDesktopUpdateIndicatorModel } from "@/components/desktop/desktop-update-provider"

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

  it("normalizes server URLs and distinguishes official vs unofficial control servers by origin", () => {
    expect(normalizeServerUrlForCompare("https://V3.Agents-Anywhere.com/api/control/")).toBe(
      normalizeServerUrlForCompare("https://v3.agents-anywhere.com/api/control")
    )
    expect(normalizeServerUrlForCompare(null)).toBe("")

    expect(extractServerOrigin("https://v3.agents-anywhere.com/api/control")).toBe(
      "https://v3.agents-anywhere.com"
    )
    expect(extractServerOrigin("https://user:pass@v3.agents-anywhere.com")).toBeNull()
    expect(extractServerOrigin("javascript:alert(1)")).toBeNull()

    expect(
      isOfficialControlServer(
        "https://v3.agents-anywhere.com/api/control",
        "https://v3.agents-anywhere.com/api/control"
      )
    ).toBe(true)
    expect(
      isOfficialControlServer(
        "https://v3.agents-anywhere.com",
        "https://v3.agents-anywhere.com/api/control"
      )
    ).toBe(true)
    expect(
      isOfficialControlServer(
        "https://evil.example.test/api/control",
        "https://v3.agents-anywhere.com/api/control"
      )
    ).toBe(false)
    expect(
      isOfficialControlServer(
        "https://v3.agents-anywhere.com:8443/api/control",
        "https://v3.agents-anywhere.com/api/control"
      )
    ).toBe(false)
    expect(isOfficialControlServer("https://v3.agents-anywhere.com/api/control", "")).toBe(false)
  })

  it("forces confirmation for all external launches except exact same logged-in user and server", () => {
    const parsedOfficial = {
      serverUrl: "https://v3.agents-anywhere.com/api/control",
      userId: "usr-42",
    }
    const parsedUnofficial = {
      serverUrl: "https://selfhost.example.test/api/control",
      userId: "usr-42",
    }

    // Logged out / offline / fresh install MUST always stop at confirmation first.
    expect(
      classifyDesktopLoginHandoff({
        parsed: parsedOfficial,
        status: { logged_in: false, user: null, server_url: null },
      })
    ).toBe("confirm_login")
    expect(
      classifyDesktopLoginHandoff({
        parsed: parsedUnofficial,
        status: { logged_in: false, user: null, server_url: null },
      })
    ).toBe("confirm_login")

    // Signed in as a different account or server MUST stop at switch confirmation.
    expect(
      classifyDesktopLoginHandoff({
        parsed: parsedOfficial,
        status: {
          logged_in: true,
          user: { id: "usr-other" },
          server_url: "https://v3.agents-anywhere.com/api/control",
        },
        authAccessLevel: "full",
      })
    ).toBe("confirm_switch")
    expect(
      classifyDesktopLoginHandoff({
        parsed: parsedUnofficial,
        status: {
          logged_in: true,
          user: { id: "usr-42" },
          server_url: "https://v3.agents-anywhere.com/api/control",
        },
        authAccessLevel: "full",
      })
    ).toBe("confirm_switch")

    // Exact same signed-in user + server with full access -> same_account.
    expect(
      classifyDesktopLoginHandoff({
        parsed: parsedOfficial,
        status: {
          logged_in: true,
          user: { id: "usr-42" },
          server_url: "https://v3.agents-anywhere.com/api/control/",
        },
        authAccessLevel: "full",
      })
    ).toBe("same_account")

    // Exact same signed-in user + server with CLI device-tier access -> sole auto-upgrade exception.
    expect(
      classifyDesktopLoginHandoff({
        parsed: parsedOfficial,
        status: {
          logged_in: true,
          user: { id: "usr-42" },
          server_url: "https://v3.agents-anywhere.com/api/control",
        },
        authAccessLevel: "device",
      })
    ).toBe("upgrade_same_account")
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
    expect(pageSrc).toContain("classifyDesktopLoginHandoff")
    expect(pageSrc).toContain("isOfficialControlServer")
    expect(pageSrc).toContain("loginHandoffStart")
    expect(pageSrc).toContain("confirm_login")
    expect(pageSrc).toContain("confirm_switch")
    expect(pageSrc).toContain("same_account")
    expect(pageSrc).toContain('access_level === "full"')
    expect(pageSrc).toContain('data-desktop-handoff-unofficial-badge=""')
    expect(pageSrc).toContain('data-desktop-handoff-server=""')
    expect(pageSrc).toContain('data-desktop-handoff-unofficial-notice=""')
    expect(pageSrc).not.toMatch(/\bamber-\d+/)
    expect(pageSrc).not.toMatch(/text-\[\d+px\]/)
    expect(pageSrc.match(/data-desktop-handoff-unofficial-badge=""/g)?.length).toBe(1)

    const qrHookSrc = readFileSync(path.join(root, "components/workbench/use-mobile-login-qr.ts"), "utf8")
    expect(qrHookSrc).toContain('err.code === "full_access_required"')

    const qrDialogSrc = readFileSync(path.join(root, "components/workbench/mobile-login-qr-dialog.tsx"), "utf8")
    expect(qrDialogSrc).toContain("useMobileLoginQr")
    expect(qrDialogSrc).toContain("mobileLogin.upgradeFullAccessAction")

    const mobilePageSrc = readFileSync(path.join(root, "components/workbench/mobile-connect-page.tsx"), "utf8")
    expect(mobilePageSrc).toContain("openMobileLoginQr")
    expect(mobilePageSrc).toContain("MobileDownloadQrDialog")

    const mobileDownloadDialogSrc = readFileSync(
      path.join(root, "components/workbench/mobile-download-qr-dialog.tsx"),
      "utf8"
    )
    expect(mobileDownloadDialogSrc).toContain("officialDownloadPageUrl")

    const updateProviderSrc = readFileSync(
      path.join(root, "components/desktop/desktop-update-provider.tsx"),
      "utf8"
    )
    expect(updateProviderSrc).toContain('data-update-unofficial-source=""')
    expect(updateProviderSrc).toContain('data-unofficial-update-trust-dialog=""')
    expect(updateProviderSrc).toContain("trustUnofficialOrigin")
    expect(updateProviderSrc).not.toMatch(/\bamber-\d+/)
    expect(updateProviderSrc).not.toMatch(/text-\[\d+px\]/)

    // Backward compatibility: legacy DesktopUpdateState payloads without new optional fields still work.
    expect(
      resolveDesktopUpdateIndicatorModel({
        revision: 1,
        currentVersion: "3.0.0-beta.8",
        latestVersion: "3.0.0-beta.9",
        releaseNotes: null,
        releaseDate: null,
        status: "available",
        mode: "auto",
        source: "feed",
        canAutoInstall: true,
        autoDownload: true,
        allowPrerelease: true,
        ignored: false,
        dialogOpen: false,
        progressPercent: null,
        downloadedBytes: 0,
        totalBytes: null,
        bytesPerSecond: null,
        lastCheckedAt: null,
        error: null,
        errorDetail: null,
      })
    ).toEqual({
      phase: "available",
      version: "3.0.0-beta.9",
      progressPercent: null,
    })
  })
})
