import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
  ChangelogSection,
  resolveLocalizedChangelogBody,
  resolveLocalizedChangelogTitle,
} from "@/components/workbench/changelog-section"
import { settingsSectionFrom } from "@/components/workbench/settings-dialog"
import type { CompiledChangelogEntry } from "@/lib/generated/changelog"
import {
  collectChangelogEntries,
  compareSemver,
  parseChangelogDocument,
  parseSemver,
  runGenerator,
} from "../scripts/generate-changelog.mjs"

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe("compile-time structured changelog pipeline", () => {
  it("parses and compares SemVer versions accurately including prereleases", () => {
    expect(parseSemver("3.0.0-beta.4")).toEqual({
      raw: "3.0.0-beta.4",
      major: 3,
      minor: 0,
      patch: 0,
      prerelease: ["beta", "4"],
    })
    expect(parseSemver("v3.0.0")).toBeNull()
    expect(parseSemver("not-a-version")).toBeNull()

    expect(compareSemver("3.0.0-alpha.1", "3.0.0-beta.1")).toBe(-1)
    expect(compareSemver("3.0.0-beta.3", "3.0.0-beta.10")).toBe(-1)
    expect(compareSemver("3.0.0-beta.10", "3.0.0-rc.1")).toBe(-1)
    expect(compareSemver("3.0.0-rc.1", "3.0.0")).toBe(-1)
    expect(compareSemver("3.0.0", "3.0.0")).toBe(0)
    expect(compareSemver("3.0.1", "3.0.0")).toBe(1)
  })

  it("parses optional YAML frontmatter and preserves Markdown body", () => {
    const withFm = parseChangelogDocument(
      [
        "---",
        "date: 2026-12-15",
        'title: "Remote Sign-Out & Performance"',
        "---",
        "",
        "### 功能",
        "- 新增结构化更新日志",
      ].join("\n")
    )
    expect(withFm).toEqual({
      date: "2026-12-15",
      title: "Remote Sign-Out & Performance",
      markdown: "### 功能\n- 新增结构化更新日志",
    })

    const plain = parseChangelogDocument("### 细节\n- 优化顶栏拖动")
    expect(plain).toEqual({
      date: null,
      title: null,
      markdown: "### 细节\n- 优化顶栏拖动",
    })
  })

  it("filters versions strictly <= localVersion, sorts newest-first, supports localized siblings, and detects drift", () => {
    const tmp = makeTempDir("aa-changelog-")
    try {
      const changelogDir = path.join(tmp, "changelog")
      fs.mkdirSync(path.join(changelogDir, "3.0.0-beta.4"), { recursive: true })
      fs.mkdirSync(path.join(changelogDir, "3.0.0-beta.10"), { recursive: true })
      fs.mkdirSync(path.join(changelogDir, "3.0.0"), { recursive: true })
      fs.mkdirSync(path.join(changelogDir, "3.1.0"), { recursive: true })

      fs.writeFileSync(
        path.join(changelogDir, "3.0.0-beta.4", "changelog.md"),
        "---\ndate: 2026-12-12\n---\n\n### 功能\n- beta.4\n"
      )
      fs.writeFileSync(
        path.join(changelogDir, "3.0.0-beta.10", "changelog.md"),
        "---\ndate: 2026-12-18\ntitle: 体验打磨\n---\n\n### 细节\n- beta.10\n"
      )
      fs.writeFileSync(
        path.join(changelogDir, "3.0.0-beta.10", "changelog.en.md"),
        "---\ntitle: Polish\n---\n\n### Details\n- beta.10 EN\n"
      )
      fs.writeFileSync(
        path.join(changelogDir, "3.0.0", "changelog.md"),
        "---\ndate: 2026-12-25\n---\n\n### 功能\n- 正式版\n"
      )
      fs.writeFileSync(
        path.join(changelogDir, "3.1.0", "changelog.md"),
        "---\ndate: 2027-01-05\n---\n\n### 功能\n- 未发布版本\n"
      )

      const entries = collectChangelogEntries({ changelogDir, localVersion: "3.0.0" }) as CompiledChangelogEntry[]
      expect(entries.map((e) => e.version)).toEqual(["3.0.0", "3.0.0-beta.10", "3.0.0-beta.4"])
      expect(entries[1]?.localized?.en).toBe("### Details\n- beta.10 EN")
      expect(entries[1]?.localizedTitles?.en).toBe("Polish")

      // Future version 3.1.0 must NOT be included when building 3.0.0; 3.0.0 must NOT be included when building 3.0.0-beta.10.
      const betaEntries = collectChangelogEntries({
        changelogDir,
        localVersion: "3.0.0-beta.10",
      }) as CompiledChangelogEntry[]
      expect(betaEntries.map((e) => e.version)).toEqual(["3.0.0-beta.10", "3.0.0-beta.4"])

      const outPath = path.join(tmp, "generated", "changelog.ts")
      expect(runGenerator({ changelogDir, localVersion: "3.0.0", outputPath: outPath, check: false }).status).toBe(
        "written"
      )
      expect(runGenerator({ changelogDir, localVersion: "3.0.0", outputPath: outPath, check: true }).status).toBe(
        "up-to-date"
      )

      fs.writeFileSync(outPath, "// drifted\n")
      expect(() =>
        runGenerator({ changelogDir, localVersion: "3.0.0", outputPath: outPath, check: true })
      ).toThrow(/drift detected/i)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("rejects non-SemVer version directories and missing changelog.md", () => {
    const tmp = makeTempDir("aa-changelog-bad-")
    try {
      const badDir = path.join(tmp, "bad-name")
      fs.mkdirSync(path.join(badDir, "v3.0.0"), { recursive: true })
      expect(() => collectChangelogEntries({ changelogDir: badDir, localVersion: "3.0.0" })).toThrow(
        /Invalid changelog version directory/
      )

      const missingFileDir = path.join(tmp, "missing-md")
      fs.mkdirSync(path.join(missingFileDir, "3.0.0-beta.4"), { recursive: true })
      expect(() => collectChangelogEntries({ changelogDir: missingFileDir, localVersion: "3.0.0" })).toThrow(
        /Missing required changelog\.md/
      )
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("keeps the checked-in lib/generated/changelog.ts synchronized with repo changelog/ and package.json", () => {
    const webRoot = process.cwd()
    const pkg = JSON.parse(fs.readFileSync(path.join(webRoot, "package.json"), "utf8")) as { version: string }
    const res = runGenerator({
      changelogDir: path.resolve(webRoot, "..", "changelog"),
      localVersion: pkg.version,
      outputPath: path.join(webRoot, "lib/generated/changelog.ts"),
      check: true,
    })
    expect(res.status).toBe("up-to-date")
    expect(res.localVersion).toBe(pkg.version)
  })
})

describe("Settings › ChangelogSection", () => {
  it("maps changelog, about, and releases anchors to the changelog settings section", () => {
    expect(settingsSectionFrom("changelog")).toBe("changelog")
    expect(settingsSectionFrom("#about")).toBe("changelog")
    expect(settingsSectionFrom("releases")).toBe("changelog")
  })

  it("renders a clean empty state when no version entries are compiled yet", () => {
    const html = renderToStaticMarkup(<ChangelogSection currentVersion="3.0.0-beta.3" entries={[]} />)
    expect(html).toContain("v3.0.0-beta.3")
    expect(html).toContain('data-slot="changelog-empty"')
    expect(html).toContain("暂无内置更新日志")
  })

  it("renders populated version disclosures with latest version open and localized content support", () => {
    const entries = [
      {
        version: "3.0.0-beta.4",
        date: "2026-12-15",
        title: "远程登出与体验优化",
        markdown: "### 功能\n- 支持远程登出",
        localized: { en: "### Features\n- Remote device sign-out" },
        localizedTitles: { en: "Remote Sign-Out" },
      },
      {
        version: "3.0.0-beta.3",
        date: "2026-12-10",
        title: null,
        markdown: "### 性能\n- 加速会话首屏打开",
      },
    ]

    const htmlZh = renderToStaticMarkup(<ChangelogSection currentVersion="3.0.0-beta.4" entries={entries} />)
    expect(htmlZh).toContain('data-version="3.0.0-beta.4"')
    expect(htmlZh).toContain('data-version="3.0.0-beta.3"')
    expect(htmlZh).toContain("当前版本")
    expect(htmlZh).toContain("支持远程登出")
    expect(htmlZh).toContain("2026-12-15")
    expect(htmlZh).toContain("共 2 个版本")

    expect(resolveLocalizedChangelogBody(entries[0]!, "en-US")).toBe("### Features\n- Remote device sign-out")
    expect(resolveLocalizedChangelogTitle(entries[0]!, "en-US")).toBe("Remote Sign-Out")
    expect(resolveLocalizedChangelogBody(entries[0]!, "zh-CN")).toBe("### 功能\n- 支持远程登出")
  })
})
