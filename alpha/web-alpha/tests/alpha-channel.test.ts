import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it } from "vitest"

import { AlphaChannelBanner } from "@/components/workbench/alpha-channel-banner"
import { SettingsAboutSection } from "@/components/workbench/settings-about"
import type { ServerHealthResponse } from "@/lib/api/control-http"
import { tokensCallbackUri } from "@/lib/assistant/tokens"
import { buildDesktopLoginDeepLink } from "@/lib/auth/desktop-handoff"
import { oidcCallbackUri } from "@/lib/auth/oidc"
import {
  ALPHA_CLOUD_SERVER_URL,
  ALPHA_DESKTOP_DEEP_LINK_SCHEME,
  DEFAULT_CLOUD_SERVER_URL,
  DEFAULT_DESKTOP_DEEP_LINK_SCHEME,
  DEFAULT_WEB_CHANNEL,
  resolveAppChannel,
  resolveDefaultCloudServerUrl,
  resolveDesktopDeepLinkScheme,
} from "@/lib/channel"
import { formatCliLoginCommand, isOfficialCloudServer } from "@/lib/cli-commands"
import { APP_CONFIG, channel as configChannel } from "@/lib/config"
import { messages } from "@/lib/i18n"
import { isSafeOAuthRedirectUri } from "@/lib/oauth/consent"
import type { DesktopBridge } from "@/lib/platform/desktop"
import type { AuthConfigResponse } from "@/lib/types/v3"
import {
  collectChangelogEntries,
  isChangelogVersionIncluded,
  resolveChangelogDir,
} from "../scripts/generate-changelog.mjs"
import { resolveConnectorClientsDir } from "../scripts/sync-contracts.mjs"

const originalWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = originalWindow
  }
})

function stubWindow(opts: {
  origin?: string
  hostname?: string
  aaDesktop?: Partial<DesktopBridge>
}): void {
  const origin = opts.origin ?? "https://v3.agents-anywhere.com"
  const hostname = opts.hostname ?? new URL(origin).hostname
  ;(globalThis as { window?: unknown }).window = {
    location: { origin, hostname },
    ...(opts.aaDesktop ? { aaDesktop: opts.aaDesktop } : {}),
  }
}

describe("channel identity helpers", () => {
  it("preserves build-channel defaults and detects alpha from any explicit signal", () => {
    expect(["release", "alpha"]).toContain(DEFAULT_WEB_CHANNEL)
    expect(configChannel).toBe(DEFAULT_WEB_CHANNEL)
    expect(APP_CONFIG.channel).toBe(DEFAULT_WEB_CHANNEL)
    expect(APP_CONFIG.cloudServerUrl).toBe(DEFAULT_CLOUD_SERVER_URL)

    expect(resolveAppChannel()).toBe(DEFAULT_WEB_CHANNEL)
    expect(resolveAppChannel({ hostname: "v3.agents-anywhere.com" })).toBe(DEFAULT_WEB_CHANNEL)
    expect(resolveAppChannel({ hostname: "my-alpha.example.test" })).toBe(DEFAULT_WEB_CHANNEL)

    expect(resolveAppChannel({ desktopChannel: "alpha" })).toBe("alpha")
    expect(resolveAppChannel({ envChannel: "alpha" })).toBe("alpha")
    expect(resolveAppChannel({ envChannel: " ALPHA " })).toBe("alpha")
    expect(resolveAppChannel({ serverChannel: "alpha" })).toBe("alpha")
    expect(resolveAppChannel({ hostname: "alpha.agents-anywhere.com" })).toBe("alpha")
    expect(resolveAppChannel({ hostname: "alpha.example.test" })).toBe("alpha")
  })

  it("resolves desktop deep-link scheme and default cloud server URL per channel", () => {
    expect(resolveDesktopDeepLinkScheme()).toBe(DEFAULT_DESKTOP_DEEP_LINK_SCHEME)
    expect(resolveDesktopDeepLinkScheme({ channel: "release" })).toBe(
      "dev.agentsanywhere.desktop.v3"
    )
    expect(resolveDesktopDeepLinkScheme({ channel: "alpha" })).toBe(
      ALPHA_DESKTOP_DEEP_LINK_SCHEME
    )
    expect(
      resolveDesktopDeepLinkScheme({
        desktopScheme: "dev.agentsanywhere.desktop.v3.custom://ignored",
        channel: "release",
      })
    ).toBe("dev.agentsanywhere.desktop.v3.custom")

    expect(resolveDefaultCloudServerUrl()).toBe(DEFAULT_CLOUD_SERVER_URL)
    expect(resolveDefaultCloudServerUrl({ channel: "release" })).toBe(
      "https://v3.agents-anywhere.com/api/control"
    )
    expect(resolveDefaultCloudServerUrl({ channel: "alpha" })).toBe(ALPHA_CLOUD_SERVER_URL)
    expect(
      resolveDefaultCloudServerUrl({
        envUrl: "https://selfhosted.example.test/api/control///",
        channel: "alpha",
      })
    ).toBe("https://selfhosted.example.test/api/control")
  })
})

describe("deep link and OAuth callback URIs in Release vs Alpha", () => {
  it("switches oidcCallbackUri and tokensCallbackUri cleanly for Desktop Release, Alpha, and Web", () => {
    // Web browser
    stubWindow({ origin: "https://alpha.agents-anywhere.com" })
    expect(oidcCallbackUri()).toBe("https://alpha.agents-anywhere.com/auth/oidc/callback")
    expect(tokensCallbackUri()).toBe("https://alpha.agents-anywhere.com/oauth/tokens/callback")

    // Legacy Desktop build (no channel or deepLinkScheme fields on DesktopBridge)
    stubWindow({
      origin: "app://aa",
      hostname: "aa",
      aaDesktop: { version: "3.0.0-beta.11", platform: "darwin" },
    })
    expect(oidcCallbackUri()).toBe(`${DEFAULT_DESKTOP_DEEP_LINK_SCHEME}://auth/oidc/callback`)
    expect(tokensCallbackUri()).toBe(`${DEFAULT_DESKTOP_DEEP_LINK_SCHEME}://oauth/tokens/callback`)
    expect(oidcCallbackUri({ channel: "release" })).toBe(
      "dev.agentsanywhere.desktop.v3://auth/oidc/callback"
    )
    expect(tokensCallbackUri({ channel: "release" })).toBe(
      "dev.agentsanywhere.desktop.v3://oauth/tokens/callback"
    )

    // Alpha Desktop build announcing channel: "alpha"
    stubWindow({
      origin: "app://aa",
      hostname: "aa",
      aaDesktop: { version: "3.0.0-alpha.1", platform: "darwin", channel: "alpha" },
    })
    expect(oidcCallbackUri()).toBe("dev.agentsanywhere.desktop.v3.alpha://auth/oidc/callback")
    expect(tokensCallbackUri()).toBe("dev.agentsanywhere.desktop.v3.alpha://oauth/tokens/callback")

    // Alpha Desktop build announcing explicit deepLinkScheme
    stubWindow({
      origin: "app://aa",
      hostname: "aa",
      aaDesktop: {
        version: "3.0.0-alpha.1",
        platform: "darwin",
        channel: "alpha",
        appName: "Agents Anywhere Alpha",
        deepLinkScheme: "dev.agentsanywhere.desktop.v3.alpha",
      },
    })
    expect(oidcCallbackUri()).toBe("dev.agentsanywhere.desktop.v3.alpha://auth/oidc/callback")
    expect(tokensCallbackUri()).toBe("dev.agentsanywhere.desktop.v3.alpha://oauth/tokens/callback")
  })

  it("builds desktop login deep links with release or alpha scheme accurately", () => {
    const token = "aaml_desktop_handoff_token_1234567890"

    const releaseUrl = buildDesktopLoginDeepLink({
      serverUrl: "https://v3.agents-anywhere.com/api/control",
      userId: "usr-1",
      loginToken: token,
      channel: "release",
    })
    expect(releaseUrl.startsWith("dev.agentsanywhere.desktop.v3://auth/desktop-login?")).toBe(true)

    const defaultUrl = buildDesktopLoginDeepLink({
      serverUrl: "https://v3.agents-anywhere.com/api/control",
      userId: "usr-1",
      loginToken: token,
    })
    expect(
      defaultUrl.startsWith(`${DEFAULT_DESKTOP_DEEP_LINK_SCHEME}://auth/desktop-login?`)
    ).toBe(true)

    const alphaByServer = buildDesktopLoginDeepLink({
      serverUrl: "https://alpha.agents-anywhere.com/api/control",
      userId: "usr-1",
      loginToken: token,
    })
    expect(
      alphaByServer.startsWith("dev.agentsanywhere.desktop.v3.alpha://auth/desktop-login?")
    ).toBe(true)

    const alphaByChannel = buildDesktopLoginDeepLink({
      serverUrl: "https://selfhosted.example.test/api/control",
      userId: "usr-1",
      loginToken: token,
      channel: "alpha",
    })
    expect(
      alphaByChannel.startsWith("dev.agentsanywhere.desktop.v3.alpha://auth/desktop-login?")
    ).toBe(true)
  })
})

describe("OAuth redirect validation and CLI command formatting for Alpha", () => {
  it("accepts agents-anywhere, agents-anywhere-alpha, and reverse-DNS alpha schemes while rejecting unsafe URIs", () => {
    expect(isSafeOAuthRedirectUri("agents-anywhere://auth/callback")).toBe(true)
    expect(isSafeOAuthRedirectUri("agents-anywhere-alpha://auth/callback")).toBe(true)
    expect(isSafeOAuthRedirectUri("dev.agentsanywhere.desktop.v3://auth/oidc/callback")).toBe(true)
    expect(
      isSafeOAuthRedirectUri("dev.agentsanywhere.desktop.v3.alpha://auth/oidc/callback")
    ).toBe(true)
    expect(isSafeOAuthRedirectUri("https://alpha.agents-anywhere.com/auth/oidc/callback")).toBe(
      true
    )

    expect(isSafeOAuthRedirectUri("http://alpha.agents-anywhere.com/auth/oidc/callback")).toBe(
      false
    )
    expect(isSafeOAuthRedirectUri("javascript:alert(1)")).toBe(false)
    expect(isSafeOAuthRedirectUri("agents-anywhere-alpha:callback")).toBe(false)
    expect(isSafeOAuthRedirectUri("agents-anywhere-alpha://")).toBe(false)
  })

  it("treats alpha.agents-anywhere.com as official cloud and formats --alpha CLI login commands", () => {
    expect(isOfficialCloudServer("https://alpha.agents-anywhere.com/api/control")).toBe(true)
    expect(isOfficialCloudServer("https://alpha.agents-anywhere.com")).toBe(true)
    expect(isOfficialCloudServer("/api/control", "https://alpha.agents-anywhere.com")).toBe(true)
    expect(isOfficialCloudServer("http://alpha.agents-anywhere.com/api/control")).toBe(false)

    expect(formatCliLoginCommand("anywhere-cli", null, { channel: "alpha" })).toBe(
      "anywhere-cli login --alpha"
    )
    expect(formatCliLoginCommand("orches", "", { channel: "alpha" })).toBe("orches login --alpha")
    expect(
      formatCliLoginCommand("anywhere-cli", "https://alpha.agents-anywhere.com/api/control")
    ).toBe("anywhere-cli login --alpha")
    expect(formatCliLoginCommand("orches", "https://alpha.agents-anywhere.com/")).toBe(
      "orches login --alpha"
    )
    expect(
      formatCliLoginCommand("anywhere-cli", "https://aa.company.local/api/control", {
        channel: "alpha",
      })
    ).toBe("anywhere-cli login --alpha --server https://aa.company.local")
    expect(
      formatCliLoginCommand("anywhere-cli", "https://alpha.agents-anywhere.com:8443/api/control", {
        channel: "release",
      })
    ).toBe("anywhere-cli login --server https://alpha.agents-anywhere.com:8443")
    expect(
      formatCliLoginCommand("anywhere-cli", "https://alpha.agents-anywhere.com:8443/api/control", {
        channel: "alpha",
      })
    ).toBe("anywhere-cli login --alpha --server https://alpha.agents-anywhere.com:8443")
  })
})

describe("backward-compatible control plane response parsing", () => {
  it("handles ServerHealthResponse and AuthConfigResponse with or without optional channel", () => {
    const legacyHealth = JSON.parse(
      '{"status":"ok","previews_enabled":true}'
    ) as ServerHealthResponse
    expect(resolveAppChannel({ serverChannel: legacyHealth.channel })).toBe(DEFAULT_WEB_CHANNEL)

    const alphaHealth = JSON.parse(
      '{"status":"ok","channel":"alpha","previews_enabled":false}'
    ) as ServerHealthResponse
    expect(resolveAppChannel({ serverChannel: alphaHealth.channel })).toBe("alpha")

    const legacyAuthCfg = JSON.parse(
      '{"auth_mode":"local","needs_bootstrap":false,"registration_open":true,"oauth_enabled":false,"oauth_provider_label":null,"oidc":null,"server_time":"2026-12-19T16:00:00Z"}'
    ) as AuthConfigResponse
    expect(legacyAuthCfg.channel).toBeUndefined()
    expect(resolveAppChannel({ serverChannel: legacyAuthCfg.channel })).toBe(DEFAULT_WEB_CHANNEL)

    const alphaAuthCfg = JSON.parse(
      '{"auth_mode":"oidc","channel":"alpha","needs_bootstrap":false,"registration_open":false,"oauth_enabled":true,"oauth_provider_label":"Agents Anywhere","oidc":null,"server_time":"2026-12-19T16:00:00Z"}'
    ) as AuthConfigResponse
    expect(alphaAuthCfg.channel).toBe("alpha")
    expect(resolveAppChannel({ serverChannel: alphaAuthCfg.channel })).toBe("alpha")
  })
})

describe("Alpha UI indicators and copy parity", () => {
  it("keeps exact bilingual Apple UX Writing copy", () => {
    expect(messages["zh-CN"]["channel.alphaNotice"]).toBe(
      "Alpha 测试版 · 仅供测试，不承诺稳定性与可用性"
    )
    expect(messages.en["channel.alphaNotice"]).toBe(
      "Alpha · For testing only; stability and availability are not guaranteed"
    )
  })

  it("renders zero Alpha UI in release mode and crisp non-blocking indicators in alpha mode", () => {
    const releaseBanner = renderToStaticMarkup(
      React.createElement(AlphaChannelBanner, { channelOverride: "release" })
    )
    expect(releaseBanner).toBe("")

    const alphaBanner = renderToStaticMarkup(
      React.createElement(AlphaChannelBanner, { channelOverride: "alpha" })
    )
    expect(alphaBanner).toContain('data-slot="alpha-channel-banner"')
    expect(alphaBanner).toContain('role="status"')
    expect(alphaBanner).toContain("Alpha 测试版 · 仅供测试，不承诺稳定性与可用性")

    const releaseAbout = renderToStaticMarkup(
      React.createElement(SettingsAboutSection, {
        onClose: () => undefined,
        channelOverride: "release",
      })
    )
    expect(releaseAbout).not.toContain('data-slot="alpha-channel-badge"')
    expect(releaseAbout).not.toContain('data-slot="alpha-channel-about-notice"')

    const alphaAbout = renderToStaticMarkup(
      React.createElement(SettingsAboutSection, {
        onClose: () => undefined,
        channelOverride: "alpha",
      })
    )
    expect(alphaAbout).toContain('data-slot="alpha-channel-badge"')
    expect(alphaAbout).toContain('data-slot="alpha-channel-about-notice"')
    expect(alphaAbout).toContain("Alpha 测试版 · 仅供测试，不承诺稳定性与可用性")
  })
})

describe("sibling-directory auto-detection and alpha changelog filtering", () => {
  it("auto-detects connector-alpha and repo changelog/ when nested under alpha/web-alpha/", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-alpha-scripts-"))
    try {
      const repoChangelog = path.join(tmp, "changelog")
      const alphaWebRoot = path.join(tmp, "alpha", "web-alpha")
      const alphaConnectorClients = path.join(
        tmp,
        "alpha",
        "connector-alpha",
        "generated",
        "clients"
      )
      const stableWebRoot = path.join(tmp, "web-v3")
      const stableConnectorClients = path.join(tmp, "connector-v3", "generated", "clients")

      fs.mkdirSync(repoChangelog, { recursive: true })
      fs.mkdirSync(alphaWebRoot, { recursive: true })
      fs.mkdirSync(alphaConnectorClients, { recursive: true })
      fs.mkdirSync(stableWebRoot, { recursive: true })
      fs.mkdirSync(stableConnectorClients, { recursive: true })

      expect(resolveConnectorClientsDir(stableWebRoot)).toBe(stableConnectorClients)
      expect(resolveConnectorClientsDir(alphaWebRoot)).toBe(alphaConnectorClients)
      expect(resolveChangelogDir(stableWebRoot)).toBe(repoChangelog)
      expect(resolveChangelogDir(alphaWebRoot)).toBe(repoChangelog)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("includes same-core beta entries for 3.0.0-alpha.* without leaking future releases", () => {
    expect(isChangelogVersionIncluded("3.0.0-beta.11", "3.0.0-alpha.1")).toBe(true)
    expect(isChangelogVersionIncluded("3.0.0-alpha.1", "3.0.0-alpha.1")).toBe(true)
    expect(isChangelogVersionIncluded("3.0.0-alpha.2", "3.0.0-alpha.1")).toBe(false)
    expect(isChangelogVersionIncluded("3.0.0", "3.0.0-alpha.1")).toBe(false)
    expect(isChangelogVersionIncluded("3.1.0", "3.0.0-alpha.1")).toBe(false)
    expect(isChangelogVersionIncluded("2.9.0", "3.0.0-alpha.1")).toBe(true)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-alpha-changelog-"))
    try {
      const changelogDir = path.join(tmp, "changelog")
      for (const ver of ["3.0.0-alpha.1", "3.0.0-alpha.2", "3.0.0-beta.4", "3.0.0-beta.10", "3.0.0", "3.1.0"]) {
        fs.mkdirSync(path.join(changelogDir, ver), { recursive: true })
        fs.writeFileSync(path.join(changelogDir, ver, "changelog.md"), `### Changes\n- ${ver}\n`)
      }

      const alphaEntries = collectChangelogEntries({
        changelogDir,
        localVersion: "3.0.0-alpha.1",
      })
      expect(alphaEntries.map((e) => e.version)).toEqual([
        "3.0.0-beta.10",
        "3.0.0-beta.4",
        "3.0.0-alpha.1",
      ])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
