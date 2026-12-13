import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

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

  it("ships dark and light screenshots for every figure block referenced in docs", () => {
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
    expect(paths.size).toBeGreaterThanOrEqual(12)
    for (const src of paths) {
      const file = path.join(ROOT, "public", src.replace(/^\/+/, ""))
      expect(fs.existsSync(file), `missing screenshot ${src}`).toBe(true)
      expect(fs.statSync(file).size, `empty screenshot ${src}`).toBeGreaterThan(4096)
    }
  })

  it("supports offline bilingual search across settings layers, proxies, and featured agents", () => {
    expect(searchHelpContent("zh-CN", "代理").some((h) => h.href.includes("/help/proxies"))).toBe(true)
    expect(searchHelpContent("zh-CN", "WorkBuddy").some((h) => h.href.includes("/help/agents/workbuddy"))).toBe(true)
    expect(searchHelpContent("en", "proxy").some((h) => h.href.includes("/help/proxies"))).toBe(true)
    expect(searchHelpContent("en", "WorkBuddy").some((h) => h.href.includes("/help/agents/workbuddy"))).toBe(true)
    expect(searchHelpContent("zh-CN", "端到端").some((h) => h.href.includes("/help/security"))).toBe(true)
    expect(searchHelpContent("zh-CN", "DSH").some((h) => h.href.includes("/help/agents/dsh"))).toBe(true)
    expect(searchHelpContent("zh-CN", "Claude Code").some((h) => h.href.includes("/help/agents/claude"))).toBe(true)
    expect(searchHelpContent("en", "Codex").some((h) => h.href.includes("/help/agents/codex"))).toBe(true)
    expect(searchHelpContent("en", "Antigravity").some((h) => h.href.includes("/help/agents/antigravity"))).toBe(true)
    expect(searchHelpContent("zh-CN", "ACP").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
    expect(searchHelpContent("en", "AAP").some((h) => h.href.includes("/help/agents/more"))).toBe(true)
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
