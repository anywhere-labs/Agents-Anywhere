import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import {
  extractInlineImageSrc,
  hasMeaningfulImageTextOutput,
  isPreviewableImagePath,
  resolveReadImageTarget,
} from "@/components/conversation/read-image"
import { ReadImagePreview } from "@/components/conversation/read-image-preview"
import { DetailProvider, StepRow, type StepContext } from "@/components/conversation/steps"
import { fileOf } from "@/components/conversation/text"
import type { AssistantMessage, ToolPart } from "@/lib/types/v3"

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII="
const TINY_PNG_DATA_URI = `data:image/png;base64,${TINY_PNG_B64}`

function makeTool(partial: Partial<ToolPart> & { title: string }): ToolPart {
  return {
    type: "tool",
    id: partial.id ?? "tool-1",
    title: partial.title,
    kind: partial.kind ?? "read",
    status: partial.status ?? "completed",
    ...(partial.input !== undefined ? { input: partial.input } : {}),
    ...(partial.output !== undefined ? { output: partial.output } : {}),
    ...(partial.diffs ? { diffs: partial.diffs } : {}),
    ...(partial.locations ? { locations: partial.locations } : {}),
  }
}

function makeStep(part: ToolPart): AssistantMessage & { parts: [ToolPart] } {
  return {
    id: `msg-${part.id}`,
    seq: 1,
    turn_id: "turn-1",
    role: "assistant",
    done: true,
    created_at: "2026-12-12T00:00:00Z",
    parts: [part],
  }
}

const emptyStepCtx: StepContext = {
  requestsFor: () => ({ answered: [] }),
  subagentSteps: new Map(),
}

function makeEnv(overrides: Partial<ThreadEnv> = {}): ThreadEnv {
  return {
    me: "Alice",
    approvals: "inline",
    reduceMotion: false,
    imageSrc: () => "",
    answer: () => {},
    open: () => {},
    copy: () => {},
    sessionMeta: { id: "s1", agent: "claude", cwd: "/Users/alice/project", title: "Demo" },
    ...overrides,
  }
}

describe("AI read-file inline image preview", () => {
  it("detects raster and SVG read tools across Claude, Antigravity, Codex, and MCP schemas", () => {
    expect(isPreviewableImagePath("/tmp/screenshot.PNG")).toBe(true)
    expect(isPreviewableImagePath("assets/logo.svg#L1-20")).toBe(true)
    expect(isPreviewableImagePath("src/index.ts")).toBe(false)

    const agyRead = makeTool({
      title: "read_file",
      kind: "read",
      input: { Path: "/Users/alice/shot.png" },
    })
    expect(fileOf(agyRead)).toBe("/Users/alice/shot.png")
    expect(resolveReadImageTarget(agyRead)).toEqual({
      path: "/Users/alice/shot.png",
      name: "shot.png",
      mime: "image/png",
      isSvg: false,
      inlineSrc: null,
    })

    const codexViewImage = makeTool({
      title: "view_image",
      kind: "other",
      input: { image_path: "screens/hero.webp" },
    })
    expect(resolveReadImageTarget(codexViewImage)).toEqual({
      path: "screens/hero.webp",
      name: "hero.webp",
      mime: "image/webp",
      isSvg: false,
      inlineSrc: null,
    })

    const svgRead = makeTool({
      title: "Read",
      kind: "read",
      input: { file_path: "public/icon.svg" },
      output: "<svg viewBox=\"0 0 16 16\"><circle cx=\"8\" cy=\"8\" r=\"6\" /></svg>",
    })
    expect(resolveReadImageTarget(svgRead)?.isSvg).toBe(true)

    // Non-image code reads and edits must never trigger image preview.
    expect(
      resolveReadImageTarget(makeTool({ title: "Read", kind: "read", input: { file_path: "src/app.tsx" }, output: "export {}" }))
    ).toBeNull()
    expect(
      resolveReadImageTarget(
        makeTool({
          title: "Edit",
          kind: "edit",
          input: { file_path: "public/icon.svg" },
          diffs: [{ path: "public/icon.svg", old_text: "<svg/>", new_text: "<svg><g/></svg>" }],
        })
      )
    ).toBeNull()
    expect(
      resolveReadImageTarget(
        makeTool({
          title: "Read",
          kind: "read",
          status: "failed",
          input: { file_path: "/missing/photo.png" },
          output: "ENOENT: no such file or directory",
        })
      )
    ).toBeNull()
  })

  it("safely extracts inline base64 images from MCP, Anthropic, and Device/fs_read outputs while rejecting HTTP URLs", () => {
    expect(
      extractInlineImageSrc({
        content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
      })
    ).toBe(TINY_PNG_DATA_URI)

    expect(
      extractInlineImageSrc([
        { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_B64 } },
      ])
    ).toBe(TINY_PNG_DATA_URI)

    expect(
      extractInlineImageSrc(
        JSON.stringify({ encoding: "base64", content: TINY_PNG_B64, truncated: false }),
        { fallbackMime: "image/png" }
      )
    ).toBe(TINY_PNG_DATA_URI)

    // Never trust external network URLs or script URIs inside tool output.
    expect(extractInlineImageSrc({ type: "image_url", image_url: { url: "https://evil.example/x.png" } })).toBeNull()
    expect(extractInlineImageSrc("javascript:alert(1)")).toBeNull()

    expect(hasMeaningfulImageTextOutput("[Image]")).toBe(false)
    expect(hasMeaningfulImageTextOutput(TINY_PNG_DATA_URI)).toBe(false)
    expect(hasMeaningfulImageTextOutput(`<svg viewBox="0 0 10 10"></svg>`)).toBe(true)
  })

  it("renders inline image preview inside expanded read steps, skips fetching while collapsed, and renders loading/error states distinctly", () => {
    const readPart = makeTool({
      title: "Read",
      kind: "read",
      input: { file_path: "screenshots/home.png" },
      output: "[Image]",
    })
    const step = makeStep(readPart)

    // Collapsed (normal detail mode): step is expandable and does not render the preview body yet.
    const collapsedHtml = renderToStaticMarkup(
      <ThreadEnvContext.Provider
        value={makeEnv({
          imageSrc: (p) => (p === "/Users/alice/project/screenshots/home.png" ? TINY_PNG_DATA_URI : ""),
        })}
      >
        <DetailProvider detail="normal">
          <StepRow step={step} ctx={emptyStepCtx} />
        </DetailProvider>
      </ThreadEnvContext.Provider>
    )
    expect(collapsedHtml).toContain("home.png")
    expect(collapsedHtml).not.toContain('data-slot="read-image-preview"')

    // Expanded (verbose mode): resolves relative path against session cwd and renders preview image without raw JSON/stub text.
    const expandedHtml = renderToStaticMarkup(
      <ThreadEnvContext.Provider
        value={makeEnv({
          imageSrc: (p) => (p === "/Users/alice/project/screenshots/home.png" ? TINY_PNG_DATA_URI : ""),
        })}
      >
        <DetailProvider detail="verbose">
          <StepRow step={step} ctx={emptyStepCtx} />
        </DetailProvider>
      </ThreadEnvContext.Provider>
    )
    expect(expandedHtml).toContain('data-slot="read-image-preview"')
    expect(expandedHtml).toContain(`src="${TINY_PNG_DATA_URI}"`)
    expect(expandedHtml).toContain('alt="home.png"')
    expect(expandedHtml).not.toContain("[Image]")

    // Loading state when loadImage is async and immediateSrc is absent.
    const loadingHtml = renderToStaticMarkup(
      <ThreadEnvContext.Provider
        value={makeEnv({
          loadImage: async () => TINY_PNG_DATA_URI,
        })}
      >
        <ReadImagePreview
          target={{ path: "a.png", name: "a.png", mime: "image/png", isSvg: false, inlineSrc: null }}
          output=""
          active
        />
      </ThreadEnvContext.Provider>
    )
    expect(loadingHtml).toContain('role="status"')
    expect(loadingHtml).toContain("正在加载图片")

    // Error state when neither immediateSrc nor loadImage is available (e.g. offline/unpaired).
    const errorHtml = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={makeEnv({ loadImage: undefined })}>
        <ReadImagePreview
          target={{ path: "missing.png", name: "missing.png", mime: "image/png", isSvg: false, inlineSrc: null }}
          output=""
          active
        />
      </ThreadEnvContext.Provider>
    )
    expect(errorHtml).toContain("无法预览这张图片")
    expect(errorHtml).toContain("打开文件")
  })
})
