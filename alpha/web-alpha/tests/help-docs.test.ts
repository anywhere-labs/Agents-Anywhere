import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
  buildAbsoluteHelpUrl,
  extractWebOriginFromAuthConfig,
} from "@/components/help/help-learn-more-link"
import { HelpRichText } from "@/components/help/help-page"
import { getAllHelpArticles, searchHelpContent } from "@/lib/help"
import { HELP_PAGES } from "@/lib/help/nav"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Help Center documentation completeness & contracts", () => {
  it("keeps full bilingual parity across all Help pages, sections, and block structures", () => {
    const zh = getAllHelpArticles("zh-CN")
    const en = getAllHelpArticles("en")

    expect(Object.keys(zh).sort()).toEqual(HELP_PAGES.map((p) => p.id).sort())
    expect(Object.keys(en).sort()).toEqual(HELP_PAGES.map((p) => p.id).sort())

    for (const page of HELP_PAGES) {
      const aZh = zh[page.id]
      const aEn = en[page.id]
      expect(aZh.title.trim().length, `${page.id} zh title`).toBeGreaterThan(0)
      expect(aEn.title.trim().length, `${page.id} en title`).toBeGreaterThan(0)
      expect(aZh.sections.map((s) => s.id), `${page.id} section ids`).toEqual(
        aEn.sections.map((s) => s.id)
      )
      for (let i = 0; i < aZh.sections.length; i += 1) {
        expect(
          aZh.sections[i]!.blocks.map((b) => b.type),
          `${page.id}#${aZh.sections[i]!.id} block types`
        ).toEqual(aEn.sections[i]!.blocks.map((b) => b.type))
      }
    }
  })

  it("maps every Help navigation route to a real static Next.js page file", () => {
    for (const page of HELP_PAGES) {
      const rel = page.href.replace(/^\/+/, "")
      const pageFile = path.join(ROOT, "app", rel, "page.tsx")
      expect(fs.existsSync(pageFile), `missing ${pageFile}`).toBe(true)
    }
  })

  it("ships unique, non-empty dark and light screenshots for every figure block referenced in docs", () => {
    const zh = getAllHelpArticles("zh-CN")
    const en = getAllHelpArticles("en")
    const paths = new Set<string>()
    for (const article of [...Object.values(zh), ...Object.values(en)]) {
      for (const section of article.sections) {
        for (const block of section.blocks) {
          if (block.type === "figure") {
            paths.add(block.srcDark)
            paths.add(block.srcLight)
          }
        }
      }
    }
    expect(paths.size).toBeGreaterThanOrEqual(16)
    const digests = new Map<string, string>()
    for (const src of paths) {
      const file = path.join(ROOT, "public", src.replace(/^\/+/, ""))
      expect(fs.existsSync(file), `missing screenshot ${src}`).toBe(true)
      const buf = fs.readFileSync(file)
      expect(buf.byteLength, `empty screenshot ${src}`).toBeGreaterThan(4096)
      const sha = crypto.createHash("sha256").update(buf).digest("hex")
      expect(digests.has(sha), `duplicate screenshot bytes: ${src} === ${digests.get(sha)}`).toBe(false)
      digests.set(sha, src)
    }
  })

  it("supports offline bilingual search across settings layers, proxies, credentials, mobile, and featured agents", () => {
    expect(searchHelpContent("zh-CN", "代理").some((h) => h.href.includes("/help/proxies"))).toBe(true)
    expect(searchHelpContent("zh-CN", "WorkBuddy").some((h) => h.href.includes("/help/agents/workbuddy"))).toBe(true)
    expect(searchHelpContent("en", "proxy").some((h) => h.href.includes("/help/proxies"))).toBe(true)
    expect(searchHelpContent("en", "WorkBuddy").some((h) => h.href.includes("/help/agents/workbuddy"))).toBe(true)
    expect(searchHelpContent("zh-CN", "端到端").some((h) => h.href.includes("/help/security"))).toBe(true)
    expect(searchHelpContent("zh-CN", "谁能看到").some((h) => h.href.includes("/help/security/boundary"))).toBe(true)
    expect(searchHelpContent("en", "who can see").some((h) => h.href.includes("/help/security/boundary"))).toBe(true)
    expect(searchHelpContent("zh-CN", "DSH").some((h) => h.href.includes("/help/agents/dsh"))).toBe(true)
    expect(searchHelpContent("zh-CN", "Claude Code").some((h) => h.href.includes("/help/agents/claude"))).toBe(true)
    expect(searchHelpContent("en", "Codex").some((h) => h.href.includes("/help/agents/codex"))).toBe(true)
    expect(searchHelpContent("en", "Antigravity").some((h) => h.href.includes("/help/agents/antigravity"))).toBe(true)
    expect(searchHelpContent("zh-CN", "ACP").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("en", "AAP").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("zh-CN", "Kilo Code").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("en", "Goose").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("zh-CN", "CodeBuddy").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("en", "codebuddy").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("zh-CN", "Oh My Pi").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("en", "omp").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("zh-CN", "ZCode").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("en", "ZCode").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("zh-CN", "模型凭据").some((h) => h.href.includes("/help/credentials"))).toBe(true)
    expect(searchHelpContent("en", "Apply to Devices").some((h) => h.href.includes("/help/credentials"))).toBe(true)
    expect(searchHelpContent("zh-CN", "灵动岛").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("en", "Dynamic Island").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("zh-CN", "重试接管").some((h) => h.href.includes("/help/agents/codex"))).toBe(true)
    expect(searchHelpContent("zh-CN", "远程应用更新").some((h) => h.href.includes("/help/settings"))).toBe(true)
    expect(searchHelpContent("zh-CN", "本地直连").some((h) => h.href.includes("/help/local-direct"))).toBe(true)
    expect(searchHelpContent("en", "Local Direct").some((h) => h.href.includes("/help/local-direct"))).toBe(true)
    expect(searchHelpContent("zh-CN", "Oh My Pi").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("en", "Oh My Pi").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("zh-CN", "AES-256-GCM").some((h) => h.href.includes("/help/security"))).toBe(true)
    expect(searchHelpContent("en", "AES-256-GCM").some((h) => h.href.includes("/help/security"))).toBe(true)
    expect(searchHelpContent("zh-CN", "非官方服务").some((h) => h.href.includes("/help/security/boundary"))).toBe(true)
    expect(searchHelpContent("en", "unofficial server").some((h) => h.href.includes("/help/security/boundary"))).toBe(true)
    expect(searchHelpContent("zh-CN", "Ctrl+Shift+V").some((h) => h.href.includes("/help/workspace"))).toBe(true)
    expect(searchHelpContent("en", "Shift+Insert").some((h) => h.href.includes("/help/workspace"))).toBe(true)
    expect(searchHelpContent("zh-CN", "10 MB").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("en", "copy table").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("zh-CN", "已加密").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("en", "Encrypted").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("zh-CN", "旧版").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("zh-CN", "TestFlight").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("en", "TestFlight").some((h) => h.href.includes("/help/mobile"))).toBe(true)
    expect(searchHelpContent("en", "invalid QR").some((h) => h.href.includes("/help/mobile"))).toBe(true)
  })

  it("keeps Settings HelpLearnMoreLink anchors valid and avoids known stale paths or jargon", () => {
    const zh = getAllHelpArticles("zh-CN")
    const en = getAllHelpArticles("en")
    const pageByHref = new Map(HELP_PAGES.map((p) => [p.href, p.id]))

    const settingsFiles = [
      "components/desktop/device-enrollment-dialog.tsx",
      "components/desktop/desktop-service-proxy-group.tsx",
      "components/workbench/device-settings-dialog.tsx",
      "components/workbench/device-lan-settings.tsx",
      "components/workbench/settings-sync-pin.tsx",
      "components/workbench/agent-settings-dialog.tsx",
      "components/workbench/device-share-panel.tsx",
      "components/workbench/account-providers-settings.tsx",
      "components/workbench/mobile-login-qr-dialog.tsx",
    ]

    let anchorCount = 0
    for (const rel of settingsFiles) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8")
      const matches = [...src.matchAll(/<HelpLearnMoreLink[^>]*href="([^"]+)"/g)]
      expect(matches.length, `expected HelpLearnMoreLink in ${rel}`).toBeGreaterThanOrEqual(1)
      for (const m of matches) {
        anchorCount += 1
        const [pathname, hash] = m[1]!.split("#")
        const pageId = pageByHref.get(pathname!)
        expect(pageId, `unknown help route ${m[1]} in ${rel}`).toBeDefined()
        if (hash) {
          expect(
            zh[pageId!].sections.some((s) => s.id === hash),
            `missing zh anchor #${hash} on ${pathname} (referenced in ${rel})`
          ).toBe(true)
          expect(
            en[pageId!].sections.some((s) => s.id === hash),
            `missing en anchor #${hash} on ${pathname} (referenced in ${rel})`
          ).toBe(true)
        }
      }
    }
    expect(anchorCount).toBeGreaterThanOrEqual(10)

    // Guard against regressed copy / wrong Orches toggle location / factual drift.
    const zhSrc = fs.readFileSync(path.join(ROOT, "lib/help/content-zh.ts"), "utf8")
    const enSrc = fs.readFileSync(path.join(ROOT, "lib/help/content-en.ts"), "utf8")
    const agentsEnSrc = fs.readFileSync(path.join(ROOT, "lib/help/content-agents-en.ts"), "utf8")
    expect(zhSrc).not.toContain("零知识")
    expect(enSrc.toLowerCase()).not.toContain("zero-knowledge")
    expect(zhSrc).not.toContain("ChaCha20-Poly1305")
    expect(enSrc).not.toContain("ChaCha20-Poly1305")
    expect(enSrc).not.toContain("Models & Usage")
    expect(agentsEnSrc).not.toContain("Models & Usage")
    expect(zhSrc).toContain("设置（⌘,）› 此应用 › 开发者选项")
    expect(enSrc).toContain("Settings (⌘,) › This App › Developer")

    // Enforce apple-ux-writing discipline on user-facing Help copy (excluding collapsible technical disclosures).
    const bannedUserCopyZh = [
      "二级编辑页",
      "首次接管",
      "不可覆盖的原始快照",
      "显式下发",
      "写锁冲突",
      "只写不回显",
      "app-server",
      "Noise_IK",
      "X25519",
      "Crockford",
      "state.db",
      "IndexedDB",
      "明文模式",
      "没有加密",
    ]
    const bannedUserCopyEn = [
      "no stacked modal",
      "first takeover",
      "immutable backup",
      "write lock",
      "write-only environment",
      "app-server",
      "Noise_IK",
      "X25519",
      "Crockford",
      "state.db",
      "IndexedDB",
    ]

    const collectPublicText = (article: (typeof zh)[keyof typeof zh]): string => {
      const parts = [article.title, article.description]
      for (const sec of article.sections) {
        parts.push(sec.title)
        for (const block of sec.blocks) {
          if (block.type === "disclosure") continue
          switch (block.type) {
            case "prose":
              parts.push(block.text)
              break
            case "bullets":
              parts.push(...block.items)
              break
            case "steps":
              for (const item of block.items) parts.push(item.title, item.body)
              break
            case "table":
              parts.push(...block.head, ...block.rows.flat())
              break
            case "callout":
              if (block.title) parts.push(block.title)
              parts.push(block.text)
              break
            case "cards":
              for (const item of block.items) parts.push(item.title, item.body)
              break
            case "faq":
              for (const item of block.items) parts.push(item.question, item.answer)
              break
            case "agentList":
              for (const item of block.items) parts.push(item.name, item.summary)
              break
            case "figure":
              parts.push(block.alt, block.caption ?? "")
              break
            case "code":
              parts.push(block.label ?? "", block.code)
              break
          }
        }
      }
      return parts.join("\n")
    }

    for (const page of HELP_PAGES) {
      const zhText = collectPublicText(zh[page.id])
      const enText = collectPublicText(en[page.id])
      for (const term of bannedUserCopyZh) {
        expect(zhText, `banned zh UX jargon "${term}" in ${page.id}`).not.toContain(term)
      }
      for (const term of bannedUserCopyEn) {
        expect(enText.toLowerCase(), `banned en UX jargon "${term}" in ${page.id}`).not.toContain(
          term.toLowerCase()
        )
      }
    }

    // Verify all internal /help/... markdown links inside Help articles resolve to valid pages & anchors.
    const helpLinkRe = /\]\((\/help[^)]*)\)/g
    for (const locale of ["zh-CN", "en"] as const) {
      const articles = locale === "zh-CN" ? zh : en
      for (const page of HELP_PAGES) {
        const raw = JSON.stringify(articles[page.id])
        for (const match of raw.matchAll(helpLinkRe)) {
          const [pathname, hash] = match[1]!.split("#")
          const targetId = pageByHref.get(pathname!)
          expect(targetId, `broken internal link ${match[1]} in ${locale}:${page.id}`).toBeDefined()
          if (hash) {
            expect(
              articles[targetId!].sections.some((s) => s.id === hash),
              `missing anchor #${hash} in ${locale}:${targetId} (linked from ${page.id})`
            ).toBe(true)
          }
        }
      }
    }
  })

  it("resolves mobile Help Center webOrigin cleanly from auth config", () => {
    expect(
      extractWebOriginFromAuthConfig({
        auth_mode: "local",
        needs_bootstrap: false,
        registration_open: false,
        oauth_enabled: false,
        oauth_provider_label: null,
        oidc: null,
        web_origin: "https://app.example.com/",
        server_time: "2026-12-14T00:00:00Z",
      })
    ).toBe("https://app.example.com")

    expect(
      extractWebOriginFromAuthConfig({
        auth_mode: "local",
        needs_bootstrap: false,
        registration_open: false,
        oauth_enabled: false,
        oauth_provider_label: null,
        oidc: null,
        terms_url: "https://aa.example.com/terms",
        server_time: "2026-12-14T00:00:00Z",
      })
    ).toBe("https://aa.example.com")

    expect(buildAbsoluteHelpUrl("https://app.example.com/", "/help/security#pairing")).toBe(
      "https://app.example.com/help/security#pairing"
    )
  })

  it("renders nested inline code inside bold labels without raw backticks", () => {
    const html = renderToStaticMarkup(
      createElement(HelpRichText, {
        text: "**CLI 目录（`antigravity-cli`）** 与 **桌面端目录（`antigravity`）**",
      })
    )
    expect(html).toContain("<strong")
    expect(html).toContain("<code")
    expect(html).toContain(">antigravity-cli</code>")
    expect(html).toContain(">antigravity</code>")
    expect(html).not.toContain("`")
  })

  it("wires Help entry links in sidebar bottom-left menus, sign-in page, sign-in dialog, and ⌘K palette", () => {
    const sidebar = fs.readFileSync(path.join(ROOT, "components/workbench/workbench-sidebar.tsx"), "utf8")
    const signInPage = fs.readFileSync(path.join(ROOT, "app/sign-in/page.tsx"), "utf8")
    const signInDialog = fs.readFileSync(path.join(ROOT, "components/workbench/sign-in-dialog.tsx"), "utf8")
    const palette = fs.readFileSync(path.join(ROOT, "components/workbench/command-palette.tsx"), "utf8")

    // Both offline and signed-in sidebar footers expose the Help menu item.
    expect(sidebar.match(/data-sidebar-help=""/g)?.length).toBe(2)
    expect(signInPage).toContain('href="/help"')
    expect(signInDialog).toContain('href="/help"')
    expect(palette).toContain('router.push("/help")')
  })
})
