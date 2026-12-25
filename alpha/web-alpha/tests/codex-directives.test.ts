import { describe, expect, it } from "vitest"

import {
  CODEX_DIRECTIVE_FENCE_LANG,
  citationDisplayName,
  formatCitationLocator,
  parseCodexCitationHref,
  parseCodexDirectiveBlock,
  parseCodexFollowupHref,
  preprocessCodexDirectives,
} from "@/lib/codex-directives"
import { fileRefOfHref, remarkFileRefs } from "@/lib/file-refs"

function extractBlockDirectives(preprocessed: string) {
  const re = new RegExp(`\`\`\`\`${CODEX_DIRECTIVE_FENCE_LANG}\\n([^\\n]+)\\n\`\`\`\``, "g")
  const out: ReturnType<typeof parseCodexDirectiveBlock>[] = []
  for (const m of preprocessed.matchAll(re)) {
    out.push(parseCodexDirectiveBlock(m[1]))
  }
  return out
}

describe("Codex desktop markdown directives", () => {
  it("renders standalone output :codex-file-citation with Unicode & spaces as a block directive", () => {
    const md = [
      "这是 MAA 的可编辑 Word 版，第 7 条已核对，与此前的修订版 PDF 一致。",
      "",
      ':codex-file-citation{path="/Users/EDY/Desktop/FLICK AI/output/变更交易文件 2026-12-01/20261201 - 第7条修订版.docx" purpose="output"}',
    ].join("\n")

    const out = preprocessCodexDirectives(md)
    expect(out).not.toContain(":codex-file-citation")
    const blocks = extractBlockDirectives(out)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toEqual({
      kind: "file-citation",
      path: "/Users/EDY/Desktop/FLICK AI/output/变更交易文件 2026-12-01/20261201 - 第7条修订版.docx",
      purpose: "output",
    })
    expect(citationDisplayName(blocks[0]! as Parameters<typeof citationDisplayName>[0])).toBe(
      "20261201 - 第7条修订版.docx"
    )
  })

  it("rewrites inline source :codex-file-citation with workbook/page locators to internal citation href", () => {
    const md =
      'Revenue falls in :codex-file-citation{path="/abs/path/book.xlsx" purpose="source" artifact_kind="workbook" sheet="Revenue Model" range="C27"} and :codex-file-citation{path="/abs/review.docx" purpose="source" artifact_kind="document" page_number="4"}.'
    const out = preprocessCodexDirectives(md)
    expect(out).not.toContain(":codex-file-citation")

    const hrefs = [...out.matchAll(/\]\((\/codex-citation\?[^)]+)\)/g)].map((m) => m[1])
    expect(hrefs).toHaveLength(2)

    const xlsx = parseCodexCitationHref(hrefs[0])
    expect(xlsx).toEqual({
      kind: "file-citation",
      path: "/abs/path/book.xlsx",
      purpose: "source",
      artifactKind: "workbook",
      sheet: "Revenue Model",
      range: "C27",
    })
    expect(formatCitationLocator(xlsx!, true)).toBe("Revenue Model!C27")

    const docx = parseCodexCitationHref(hrefs[1])
    expect(docx).toEqual({
      kind: "file-citation",
      path: "/abs/review.docx",
      purpose: "source",
      artifactKind: "document",
      pageNumber: "4",
    })
    expect(formatCitationLocator(docx!, true)).toBe("第 4 页")
    expect(formatCitationLocator(docx!, false)).toBe("p. 4")
  })

  it("rewrites :codex-followup list items with escaped quotes and URLs", () => {
    const md =
      '- :codex-followup[Export as PDF]{prompt="Export the \\"final\\" report from https://example.com/a_b_c"}'
    const out = preprocessCodexDirectives(md)
    expect(out).not.toContain(":codex-followup")
    const match = /\[Export as PDF\]\((\/codex-followup\?[^)]+)\)/.exec(out)
    expect(match).not.toBeNull()
    expect(parseCodexFollowupHref(match![1])).toEqual({
      prompt: 'Export the "final" report from https://example.com/a_b_c',
    })
  })

  it("parses ::code-comment, ::created-thread, ::artifact-template, ::browser-complete, and ::codex-inline-vis", () => {
    const md = [
      '::code-comment{title="[P2] Off-by-one" body="Loop reads past `items[n]` when {len} == 0." file="/path/to/foo.ts" start=10 end=11 priority=2}',
      '::created-thread{threadId="thr_01abc"}',
      '::artifact-template{skill_name="standup-template" skill_directory="/Users/a/.codex/skills/standup" display_name="Standup" artifact_kind="document"}',
      '::browser-complete{title="Checked live site"}',
      '::codex-inline-vis{title="Latency chart"}',
    ].join("\n\n")

    const out = preprocessCodexDirectives(md)
    const blocks = extractBlockDirectives(out)
    expect(blocks).toEqual([
      {
        kind: "code-comment",
        title: "[P2] Off-by-one",
        body: "Loop reads past `items[n]` when {len} == 0.",
        file: "/path/to/foo.ts",
        start: 10,
        end: 11,
        priority: 2,
      },
      {
        kind: "created-thread",
        threadId: "thr_01abc",
      },
      {
        kind: "artifact-template",
        skillName: "standup-template",
        skillDirectory: "/Users/a/.codex/skills/standup",
        displayName: "Standup",
        artifactKind: "document",
      },
      {
        kind: "browser-complete",
        title: "Checked live site",
      },
      {
        kind: "inline-vis",
        title: "Latency chart",
      },
    ])
  })

  it("never rewrites directives inside fenced code blocks or inline code spans", () => {
    const md = [
      "Use `:codex-file-citation{path=\"/a/b.docx\" purpose=\"output\"}` directly.",
      "",
      "```text",
      ':codex-file-citation{path="/a/b.docx" purpose="output"}',
      '::code-comment{title="x" body="y" file="/z.ts"}',
      "```",
    ].join("\n")

    const out = preprocessCodexDirectives(md)
    expect(out).toBe(md)
  })

  it("suppresses incomplete trailing directives while streaming but preserves malformed text once finished", () => {
    const partial = 'Done.\n\n:codex-file-citation{path="/Users/a/output/re'
    expect(preprocessCodexDirectives(partial, { streaming: true })).toBe("Done.\n\n")
    expect(preprocessCodexDirectives(partial, { streaming: false })).toBe(partial)
  })

  it("keeps /codex-* links intact in remarkFileRefs and rewrites codex://review links", () => {
    const tree = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "link", url: "/codex-citation?path=%2Fa.docx", children: [{ type: "text", value: "a.docx" }] },
            { type: "link", url: "/codex-followup?prompt=hi", children: [{ type: "text", value: "Hi" }] },
            {
              type: "link",
              url: "codex://review?pr=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F1&path=src%2Fapp.ts&line=42&side=right",
              children: [{ type: "text", value: "app.ts:42" }],
            },
          ],
        },
      ],
    }
    remarkFileRefs()(tree)
    const links = tree.children[0].children
    expect(links[0].url).toBe("/codex-citation?path=%2Fa.docx")
    expect(links[1].url).toBe("/codex-followup?prompt=hi")
    expect(fileRefOfHref(links[2].url!)).toEqual({ path: "src/app.ts", line: 42 })
  })
})
