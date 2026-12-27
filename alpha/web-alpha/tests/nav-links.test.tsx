import { readFileSync } from "node:fs"
import path from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { Markdown } from "@/components/conversation/markdown"
import { MobileBridge } from "@/lib/mobile-embed/bridge"
import {
  appNavHref,
  appNavLinkOfHref,
  appNavRouteToWebHref,
  canonicalAppNavUrl,
  dispatchAppRouteToMobileBridge,
  findAppNavUrls,
  formatCanonicalDriveRef,
  parseAppNavLink,
  type AppNavMobileBridge,
  type AppNavRoute,
} from "@/lib/nav-links"
import { decodeRouteParams, matchRouteParams } from "@/lib/platform/route-params"
import { normalizeLinkTargetUrl, resolveOpenTarget } from "@/lib/file-refs"

interface NavLinksContract {
  vectors: {
    valid: Array<{
      input: string
      expected: {
        kind: AppNavRoute["kind"]
        canonicalUrl: string
        webHref: string
        deviceId?: string
        sessionId?: string
        tab?: string
        settings?: string
        agent?: string
        cwd?: string
        path?: string
        ref?: string
        conversationId?: string
        section?: string
        slug?: string
      }
    }>
    invalid: string[]
    sessionEncoding: Array<{
      deviceId: string
      sessionId: string
      expected: string | null
    }>
  }
}

const contractPath = path.resolve(process.cwd(), "..", "contracts", "aa-v3", "nav-links.json")
const contract = JSON.parse(readFileSync(contractPath, "utf8")) as NavLinksContract

describe("SSOT nav-links contract (contracts/aa-v3/nav-links.json)", () => {
  it("parses and normalizes every valid vector identically to the shared SSOT", () => {
    expect(contract.vectors.valid.length).toBeGreaterThan(20)
    for (const vec of contract.vectors.valid) {
      const parsed = parseAppNavLink(vec.input)
      expect(parsed, `expected valid route for ${vec.input}`).not.toBeNull()
      if (!parsed) continue
      expect(parsed.kind).toBe(vec.expected.kind)
      expect(canonicalAppNavUrl(parsed)).toBe(vec.expected.canonicalUrl)
      expect(appNavRouteToWebHref(parsed)).toBe(vec.expected.webHref)
      if (vec.expected.deviceId !== undefined && "deviceId" in parsed) {
        expect(parsed.deviceId).toBe(vec.expected.deviceId)
      }
      if (vec.expected.sessionId !== undefined && parsed.kind === "session") {
        expect(parsed.sessionId).toBe(vec.expected.sessionId)
      }
      if (vec.expected.tab !== undefined && parsed.kind === "device") {
        expect(parsed.tab).toBe(vec.expected.tab)
      }
      if (vec.expected.settings !== undefined && parsed.kind === "device") {
        expect(parsed.settings).toBe(vec.expected.settings)
      }
      if (vec.expected.cwd !== undefined && parsed.kind === "new") {
        expect(parsed.cwd).toBe(vec.expected.cwd)
      }
      if (vec.expected.path !== undefined && parsed.kind === "drive") {
        expect(parsed.path).toBe(vec.expected.path)
      }
      if (vec.expected.section !== undefined && parsed.kind === "settings") {
        expect(parsed.section).toBe(vec.expected.section)
      }
      if (vec.expected.slug !== undefined && parsed.kind === "help") {
        expect(parsed.slug).toBe(vec.expected.slug)
      }

      // Synthetic href round-trip
      const href = appNavHref(parsed)
      expect(appNavLinkOfHref(href)).toEqual(parsed)
    }
  })

  it("strictly rejects every invalid/malicious vector and POSIX path", () => {
    expect(contract.vectors.invalid.length).toBeGreaterThan(25)
    for (const raw of contract.vectors.invalid) {
      expect(parseAppNavLink(raw), `expected null for ${JSON.stringify(raw)}`).toBeNull()
    }
  })

  it("preserves literal '+' characters in cwd paths instead of mangling them into spaces", () => {
    const parsed = parseAppNavLink("aa://new?device=mac&cwd=%2FUsers%2Falice%2Fc%2B%2B%2Fapp")
    expect(parsed).toEqual({
      kind: "new",
      deviceId: "mac",
      cwd: "/Users/alice/c++/app",
    })
  })

  it("parses aa://groups/<roomId> and /groups/<roomId> while rejecting /groups/accept", () => {
    const fromScheme = parseAppNavLink("aa://groups/rm_arch_9")
    expect(fromScheme).toEqual({ kind: "group", roomId: "rm_arch_9" })
    // Markdown-safe canonical encoding percent-encodes `_` as `%5F` and round-trips losslessly.
    expect(canonicalAppNavUrl(fromScheme!)).toBe("aa://groups/rm%5Farch%5F9")
    expect(parseAppNavLink(canonicalAppNavUrl(fromScheme!))).toEqual(fromScheme)
    expect(appNavRouteToWebHref(fromScheme!)).toBe("/groups/rm%5Farch%5F9")

    const dashed = parseAppNavLink("aa://groups/rm-arch-9")
    expect(dashed).toEqual({ kind: "group", roomId: "rm-arch-9" })
    expect(canonicalAppNavUrl(dashed!)).toBe("aa://groups/rm-arch-9")
    expect(appNavRouteToWebHref(dashed!)).toBe("/groups/rm-arch-9")

    const fromPath = parseAppNavLink("/groups/rm_arch_9")
    expect(fromPath).toEqual({ kind: "group", roomId: "rm_arch_9" })

    expect(parseAppNavLink("aa://groups/accept")).toBeNull()
    expect(parseAppNavLink("/groups/accept")).toBeNull()
    expect(parseAppNavLink("/groups/accept?token=secret")).toBeNull()
  })

  it("finds bare aa:// URLs in CJK/English prose without linkifying bare slash prose or invalid routes", () => {
    const text =
      "请查看（aa://sessions/mac/codex%3A123），或打开 <aa://devices/mac?tab=previews>；不要误链 /settings 或 fooaa://orches 或 aa://admin。"
    const matches = findAppNavUrls(text)
    expect(matches.map((m) => canonicalAppNavUrl(m.route))).toEqual([
      "aa://sessions/mac/codex%3A123",
      "aa://devices/mac?tab=previews",
    ])
  })

  it("rewrites app nav links in normalizeLinkTargetUrl before POSIX file refs while keeping POSIX paths as /file?", () => {
    expect(normalizeLinkTargetUrl("aa://sessions/mac/codex%3A123")).toBe(
      "/aa-nav?to=aa%3A%2F%2Fsessions%2Fmac%2Fcodex%253A123"
    )
    expect(normalizeLinkTargetUrl("/devices/mac?tab=previews")).toBe(
      "/aa-nav?to=aa%3A%2F%2Fdevices%2Fmac%3Ftab%3Dpreviews"
    )
    expect(normalizeLinkTargetUrl("/Users/alice/code/app.ts")).toBe(
      "/file?path=%2FUsers%2Falice%2Fcode%2Fapp.ts"
    )
    expect(resolveOpenTarget({ kind: "url", url: "aa://orches" }, "/work")).toEqual({
      kind: "app_route",
      route: { kind: "orches" },
    })
  })

  it("matches all shared sessionEncoding vectors and round-trips through single-decode Web & Desktop route params", () => {
    expect(contract.vectors.sessionEncoding.length).toBeGreaterThanOrEqual(8)
    for (const vec of contract.vectors.sessionEncoding) {
      if (vec.expected === null) {
        // Invalid IDs either fail encoding or fail parsing if naively constructed
        const naive = `aa://sessions/${encodeURIComponent(vec.deviceId)}/${encodeURIComponent(vec.sessionId)}`
        expect(parseAppNavLink(naive), `expected invalid session vector ${JSON.stringify(vec)}`).toBeNull()
      } else {
        const canonical = canonicalAppNavUrl({
          kind: "session",
          deviceId: vec.deviceId,
          sessionId: vec.sessionId,
        })
        expect(canonical).toBe(vec.expected)
        expect(parseAppNavLink(vec.expected)).toEqual({
          kind: "session",
          deviceId: vec.deviceId,
          sessionId: vec.sessionId,
        })
      }
    }

    // P1-2: single-decode contract across Desktop (`matchRouteParams`) and Web (`decodeRouteParams`)
    for (const [input, expectedSession] of [
      ["aa://sessions/d/abc%25", "abc%"],
      ["aa://sessions/d/%252e%252e", "%2e%2e"],
      ["aa://sessions/d/codex%3A01a289", "codex:01a289"],
    ] as const) {
      const parsed = parseAppNavLink(input)
      expect(parsed).toEqual({ kind: "session", deviceId: "d", sessionId: expectedSession })
      const webHref = appNavRouteToWebHref(parsed!)
      expect(matchRouteParams("/sessions/[deviceId]/[sessionId]", webHref)).toEqual({
        deviceId: "d",
        sessionId: expectedSession,
      })
      const [, , segDev, segSess] = webHref.split("/")
      expect(decodeRouteParams<{ deviceId: string; sessionId: string }>({ deviceId: segDev, sessionId: segSess })).toEqual({
        deviceId: "d",
        sessionId: expectedSession,
      })
    }
    // Literal `%2F` device ID never collapses to `/`
    expect(matchRouteParams("/devices/[deviceId]", appNavRouteToWebHref(parseAppNavLink("aa://devices/%252F")!))).toEqual({
      deviceId: "%2F",
    })
    // Bare malformed `%` never throws
    expect(matchRouteParams("/sessions/[deviceId]/[sessionId]", "/sessions/d/bad%E0%A4")).toEqual({
      deviceId: "d",
      sessionId: "bad%E0%A4",
    })
  })
})

describe("Markdown rendering for aa:// and allowlisted app routes", () => {
  it("renders clickable app_route buttons, leaves file/drive links untouched, and blocks disallowed aa:// routes without [blocked]", () => {
    const env: ThreadEnv = {
      me: "me",
      approvals: "inline",
      reduceMotion: true,
      imageSrc: () => "",
      answer: () => undefined,
      open: () => undefined,
      copy: () => undefined,
    }

    const md = [
      "1. [aa 审查](aa://sessions/mac/codex%3A01a289)",
      "2. [端口预览](/devices/mac?tab=previews)",
      "3. 裸链接 aa://orches 以及代码片段 `aa://settings/notifications`",
      "4. <a href=\"aa://help/agents/codex\">Codex 帮助</a>",
      "5. [本地代码](/Users/alice/code/main.ts#L12)",
      "6. [云盘报告](drive:/Exports/q3.md)",
      "7. [越权链接](aa://admin/users) 和 [路径穿越](aa://sessions/mac/..)",
    ].join("\n\n")

    const html = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={env}>
        <Markdown animate={false}>{md}</Markdown>
      </ThreadEnvContext.Provider>
    )

    // Never renders raw [blocked] badges
    expect(html).not.toContain("[blocked]")

    // Extract rendered app_route buttons and their canonical titles
    const appRouteKinds = [...html.matchAll(/data-internal-ref="app_route"[^>]*data-app-route-kind="([^"]+)"/g)].map(
      (m) => m[1]
    )
    expect(appRouteKinds).toEqual(["session", "device", "orches", "settings", "help"])

    const appRouteTitles = [
      ...html.matchAll(/<button[^>]*title="([^"]+)"[^>]*data-internal-ref="app_route"/g),
    ].map((m) => m[1].replaceAll("&amp;", "&"))
    expect(appRouteTitles).toEqual([
      "aa://sessions/mac/codex%3A01a289",
      "aa://devices/mac?tab=previews",
      "aa://orches",
      "aa://settings/notifications",
      "aa://help/agents/codex",
    ])

    // Every rendered canonical URL round-trips back to the exact OpenTarget
    expect(appRouteTitles.map((u) => resolveOpenTarget({ kind: "url", url: u }, "/work"))).toEqual([
      { kind: "app_route", route: { kind: "session", deviceId: "mac", sessionId: "codex:01a289" } },
      { kind: "app_route", route: { kind: "device", deviceId: "mac", tab: "previews" } },
      { kind: "app_route", route: { kind: "orches" } },
      { kind: "app_route", route: { kind: "settings", section: "notifications" } },
      { kind: "app_route", route: { kind: "help", slug: "agents/codex" } },
    ])

    // POSIX file link still renders as a `file` button
    const fileButtons = [...html.matchAll(/data-internal-ref="file"/g)]
    expect(fileButtons).toHaveLength(1)
    expect(html).toContain('title="/Users/alice/code/main.ts"')

    // Drive link stays a drive anchor
    expect(html).toContain('href="/drive?ref=drive%3A%2FExports%2Fq3.md"')

    // Disallowed aa:// links render quietly as plain text without any interactive href/button
    expect(html).toContain("越权链接")
    expect(html).toContain("路径穿越")
    expect(html).not.toContain("aa://admin")
    expect(html).not.toContain("aa://sessions/mac/..")
  })

  it("does not split raw HTML anchors/code or linkify prefixes of malformed bare URLs (P2-3, P2-4, P2-5)", () => {
    const env: ThreadEnv = {
      me: "me",
      approvals: "inline",
      reduceMotion: true,
      imageSrc: () => "",
      answer: () => undefined,
      open: () => undefined,
      copy: () => undefined,
    }

    const md = [
      '<a href="https://example.com">aa://orches</a>',
      '<a href="https://example.com"><aa://settings></a>',
      '<a href="https://example.com">[ref-in-a][dest]</a>',
      '<a href="https://example.com">[synth-in-a](/aa-nav?to=aa%3A%2F%2Fsettings)</a>',
      '<a href="https://example.com">[synth-ref-in-a][synth]</a>',
      "<code>aa://orches</code> and <code>[app](aa://settings)</code> and <code><aa://settings></code> and <code>[ref-in-code][dest]</code> and <code><a href=\"aa://settings\">raw-a-in-code</a></code> and <pre>aa://settings/about</pre>",
      '<a href="aa://settings/about&#9;">TabSuffix</a> and `aa://settings/about\t`',
      "Malformed backslash: aa://devices/a\\b, traversal: aa://drive/foo/.., aa://drive/foo/..; proto: aa://settings/__proto__",
      "[dest]: aa://settings",
      "[synth]: /aa-nav?to=aa%3A%2F%2Fsettings",
    ].join("\n\n")

    const html = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={env}>
        <Markdown animate={false}>{md}</Markdown>
      </ThreadEnvContext.Provider>
    )

    expect(html).not.toContain("[blocked]")
    // ZERO app_route buttons should be injected inside raw HTML anchors/code, control-char hrefs, or malformed bare tokens
    expect(html).not.toContain('data-internal-ref="app_route"')
    // Raw HTML anchors keep their text cleanly inside the single external anchor without splitting
    expect(html).toContain('href="https://example.com/"')
    expect(html).toContain(">aa://orches</a>")
    expect(html).toContain(">aa://settings</a>")
    expect(html).toContain(">ref-in-a</a>")
    expect(html).toContain(">synth-in-a</a>")
    expect(html).toContain(">synth-ref-in-a</a>")
    expect(html).toContain("raw-a-in-code")
  })

  it("renders full click targets for Markdown-safe CLI session links (including trailing dot, underscores, tildes) and balanced-paren bare Drive URLs", () => {
    const env: ThreadEnv = {
      me: "me",
      approvals: "inline",
      reduceMotion: true,
      imageSrc: () => "",
      answer: () => undefined,
      open: () => undefined,
      copy: () => undefined,
    }

    const specialSessionIds = ["a()!*'~_-.", "_temp_", "a~b~c", "x..."] as const
    const cliLinks = specialSessionIds.map((sessionId) =>
      canonicalAppNavUrl({ kind: "session", deviceId: "d", sessionId })
    )
    const md = [
      ...cliLinks.map((u, idx) => `Item ${idx + 1}: ${u}.`),
      "Hand-typed Drive file with parens: aa://drive/Documents/Review(1).pdf and parenthesized (aa://orches).",
      "Reference link outside raw HTML: [open-settings][dest].",
      "[dest]: aa://settings",
    ].join("\n\n")

    const html = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={env}>
        <Markdown animate={false}>{md}</Markdown>
      </ThreadEnvContext.Provider>
    )

    const titles = [
      ...html.matchAll(/<button[^>]*title="([^"]+)"[^>]*data-internal-ref="app_route"/g),
    ].map((m) => m[1].replaceAll("&amp;", "&"))

    expect(titles).toEqual([
      "aa://sessions/d/a%28%29%21%2A%27%7E%5F-%2E",
      "aa://sessions/d/%5Ftemp%5F",
      "aa://sessions/d/a%7Eb%7Ec",
      "aa://sessions/d/x%2E%2E%2E",
      "aa://drive/Documents/Review%281%29.pdf",
      "aa://orches",
      "aa://settings",
    ])
    // Every rendered button's canonical URL parses back to the EXACT original sessionId with zero truncation!
    expect(titles.slice(0, 4).map((u) => {
      const r = parseAppNavLink(u)
      return r?.kind === "session" ? r.sessionId : null
    })).toEqual([...specialSessionIds])
  })

  it("rejoins aa:// URLs containing www.* or user@domain segments so GFM autolink never hijacks them to external http/mailto links", () => {
    const env: ThreadEnv = {
      me: "me",
      approvals: "inline",
      reduceMotion: true,
      imageSrc: () => "",
      answer: () => undefined,
      open: () => undefined,
      copy: () => undefined,
    }

    const md = [
      "1. aa://sessions/d/www.example.com",
      "2. aa://drive/www.example.com/Reports/Q3.pdf",
      "3. aa://sessions/www.example.com/codex%3A1",
      "4. aa://drive/user@example.com/report.pdf",
      "5. Normal external link stays external: www.example.com",
      "6. Adjacent explicit links stay intact: aa://sessions/d/one[example.com](https://example.com) and aa://drive/report.pdf<https://example.com> and (aa://orches)[example.com](https://example.com)",
    ].join("\n\n")

    const html = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={env}>
        <Markdown animate={false}>{md}</Markdown>
      </ThreadEnvContext.Provider>
    )

    const titles = [
      ...html.matchAll(/<button[^>]*title="([^"]+)"[^>]*data-internal-ref="app_route"/g),
    ].map((m) => m[1].replaceAll("&amp;", "&"))

    expect(titles).toEqual([
      "aa://sessions/d/www.example.com",
      "aa://drive/www.example.com/Reports/Q3.pdf",
      "aa://sessions/www.example.com/codex%3A1",
      "aa://drive/user%40example.com/report.pdf",
      "aa://sessions/d/one",
      "aa://drive/report.pdf",
      "aa://orches",
    ])
    // None of the aa:// lines were hijacked into external `http://www.example.com/Reports/Q3.pdf` or `mailto:` links!
    expect(html).not.toContain("http://www.example.com/Reports")
    expect(html).not.toContain("http://www.example.com/codex")
    expect(html).not.toContain("mailto:user@example.com")
    // Ordinary standalone www.example.com and all 3 adjacent explicit external links stay intact
    expect(html).toContain('href="http://www.example.com/"')
    const externalHttpsLinks = [...html.matchAll(/href="https:\/\/example\.com\/"/g)]
    expect(externalHttpsLinks).toHaveLength(3)
  })

  it("canonicalizes mixed-case drive: ref scheme to lowercase drive: for mobile bridge parity (P2-6)", () => {
    const parsed = parseAppNavLink("aa://drive?ref=DRIVE%3A%2FReports%2FQ3.pdf")
    expect(parsed).toEqual({
      kind: "drive",
      path: "/",
      ref: "drive:/Reports/Q3.pdf",
    })
    const sent: unknown[] = []
    const bridge = new MobileBridge({ window: null, send: (m) => sent.push(m) })
    dispatchAppRouteToMobileBridge(bridge, parsed!)
    expect(sent).toEqual([{ v: 3, type: "nav.open_drive", ref: "drive:/Reports/Q3.pdf" }])
    // Direct bridge.navOpenDrive call with uppercase scheme also canonicalizes
    bridge.navOpenDrive("DRIVE:/Reports/Q4.pdf")
    expect(sent.at(-1)).toEqual({ v: 3, type: "nav.open_drive", ref: "drive:/Reports/Q4.pdf" })
  })
})

describe("dispatchAppRouteToMobileBridge", () => {
  it("uses legacy-compatible nav messages (including sharing/hidden & Drive ref resolution) and degrades gracefully on older mobile shells", () => {
    const bridge: AppNavMobileBridge = {
      navOpenSession: vi.fn(),
      navOpenNewSession: vi.fn(),
      navOpenDrive: vi.fn(),
      navOpenDeviceSettings: vi.fn(),
      navOpenRoute: vi.fn(),
      supportsHostCapability: vi.fn(() => true),
      uiToast: vi.fn(),
    }

    dispatchAppRouteToMobileBridge(bridge, { kind: "session", deviceId: "d1", sessionId: "codex:1" })
    expect(bridge.navOpenSession).toHaveBeenCalledWith("d1", "codex:1")

    dispatchAppRouteToMobileBridge(bridge, { kind: "new", deviceId: "d1", agent: "codex", cwd: "/work" })
    expect(bridge.navOpenNewSession).toHaveBeenCalledWith({ deviceId: "d1", agentId: "codex", cwd: "/work" })

    // P2-1: Non-root Drive paths convert to canonical `drive:/...` so mobile resolves BOTH files and folders
    dispatchAppRouteToMobileBridge(bridge, { kind: "drive", path: "/Exports/Q3 Report.pdf" })
    expect(bridge.navOpenDrive).toHaveBeenCalledWith(formatCanonicalDriveRef("/Exports/Q3 Report.pdf"))
    expect(bridge.navOpenDrive).toHaveBeenCalledWith("drive:/Exports/Q3%20Report.pdf")

    dispatchAppRouteToMobileBridge(bridge, { kind: "drive", path: "/" })
    expect(bridge.navOpenDrive).toHaveBeenCalledWith("/")

    // P2-2: All 6 device settings sections (including sharing & hidden) route via navOpenDeviceSettings
    for (const sec of ["general", "lan", "permissions", "encryption", "sharing", "hidden"] as const) {
      dispatchAppRouteToMobileBridge(bridge, { kind: "device", deviceId: "d1", settings: sec })
      expect(bridge.navOpenDeviceSettings).toHaveBeenCalledWith("d1", sec)
    }

    dispatchAppRouteToMobileBridge(bridge, { kind: "device", deviceId: "d1", tab: "previews" })
    expect(bridge.navOpenRoute).toHaveBeenCalledWith({
      kind: "device",
      deviceId: "d1",
      tab: "previews",
      canonicalUrl: "aa://devices/d1?tab=previews",
    })

    dispatchAppRouteToMobileBridge(bridge, { kind: "orches" })
    expect(bridge.navOpenRoute).toHaveBeenCalledWith({
      kind: "orches",
      canonicalUrl: "aa://orches",
    })

    dispatchAppRouteToMobileBridge(bridge, { kind: "settings", section: "notifications" })
    expect(bridge.navOpenRoute).toHaveBeenCalledWith({
      kind: "settings",
      section: "notifications",
      canonicalUrl: "aa://settings/notifications",
    })

    dispatchAppRouteToMobileBridge(bridge, { kind: "help", slug: "agents/codex" })
    expect(bridge.navOpenRoute).toHaveBeenCalledWith({
      kind: "help",
      slug: "agents/codex",
      canonicalUrl: "aa://help/agents/codex",
    })

    // P2-7: Older mobile shell sending `chrome.theme` WITHOUT `host_capabilities` degrades to a friendly toast
    const sent: unknown[] = []
    const legacyBridge = new MobileBridge({ window: null, send: (m) => sent.push(m) })
    legacyBridge.receive({
      v: 3,
      type: "chrome.theme",
      scheme: "dark",
      insets: { top: 0, bottom: 0, left: 0, right: 0 },
      font_scale: 1,
      reduce_motion: false,
      high_contrast: false,
    })
    expect(legacyBridge.supportsHostCapability("nav.open_route")).toBe(false)
    const ok = dispatchAppRouteToMobileBridge(
      legacyBridge,
      { kind: "settings", section: "notifications" },
      { unsupportedMessage: "更新应用即可直接打开此链接。" }
    )
    expect(ok).toBe(false)
    expect(sent).toEqual([{ v: 3, type: "ui.toast", message: "更新应用即可直接打开此链接。", tone: "info" }])

    // Modern mobile shell advertising `host_capabilities: ["nav.open_route"]` dispatches `nav.open_route`
    legacyBridge.receive({
      v: 3,
      type: "chrome.theme",
      scheme: "dark",
      insets: { top: 0, bottom: 0, left: 0, right: 0 },
      font_scale: 1,
      reduce_motion: false,
      high_contrast: false,
      host_capabilities: ["nav.open_route"],
    })
    expect(legacyBridge.supportsHostCapability("nav.open_route")).toBe(true)
    expect(dispatchAppRouteToMobileBridge(legacyBridge, { kind: "orches" })).toBe(true)
    expect(sent.at(-1)).toEqual({
      v: 3,
      type: "nav.open_route",
      kind: "orches",
      canonical_url: "aa://orches",
    })
  })
})
