import remarkParse from "remark-parse"
import remarkRehype from "remark-rehype"
import { unified } from "unified"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { parseCarouselSlides } from "@/components/conversation/markdown-carousel"
import { markdownRehypePlugins, markdownRemarkPlugins } from "@/lib/markdown-plugins"
import {
  checkServerPreviewsAvailable,
  findActivePreviewForPort,
  isPreviewsUnavailableError,
  markServerPreviewsUnavailable,
  matchRemoteLoopbackLink,
  mergePreviewUrlWithSourcePath,
  resetServerPreviewsCache,
} from "@/lib/workbench/remote-loopback"
import type { PreviewInfo } from "@/lib/mesh/device-tunnel"

interface HastNode {
  type: string
  value?: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

function serializeHast(node: HastNode): string {
  if (node.type === "text") return node.value ?? ""
  if (node.type === "root") return (node.children ?? []).map(serializeHast).join("")
  if (node.type === "element" && node.tagName) {
    const attrs = Object.entries(node.properties ?? {})
      .filter(([, value]) => value !== undefined && value !== false && value !== null)
      .map(([key, value]) => {
        const attrName = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
        const attrVal = Array.isArray(value) ? value.join(" ") : String(value)
        return `${attrName}="${attrVal.replace(/"/g, "&quot;")}"`
      })
      .join(" ")
    const open = attrs ? `<${node.tagName} ${attrs}>` : `<${node.tagName}>`
    const inner = (node.children ?? []).map(serializeHast).join("")
    return `${open}${inner}</${node.tagName}>`
  }
  return (node.children ?? []).map(serializeHast).join("")
}

async function renderMarkdownToHtml(md: string): Promise<string> {
  const processor = unified()
    .use(remarkParse)
    .use(markdownRemarkPlugins)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(markdownRehypePlugins)
  const tree = processor.parse(md)
  const hast = (await processor.run(tree)) as unknown as HastNode
  return serializeHast(hast)
}

describe("Markdown link unblocking (eliminates false [blocked] indicators)", () => {
  it("preserves CJK and Unicode #anchor links without turning them into [blocked]", async () => {
    const md = [
      "## 多版本 Android System WebView 兼容性测试",
      "",
      "详见 [兼容测试](#多版本-android-system-webview-兼容性测试) 与 [Overview](#overview-section)。",
    ].join("\n")

    const html = await renderMarkdownToHtml(md)
    expect(html).not.toContain("[blocked]")
    expect(html).toContain('href="#%E5%A4%9A%E7%89%88%E6%9C%AC-android-system-webview-%E5%85%BC%E5%AE%B9%E6%80%A7%E6%B5%8B%E8%AF%95"')
    expect(html).toContain('href="#overview-section"')
  })

  it("converts bare <a id/name> HTML anchor targets without href into <span id> instead of [blocked]", async () => {
    const md = '<a id="readme-top"></a>\n<a name="legacy-sec"></a>\n\n# Heading'
    const html = await renderMarkdownToHtml(md)
    expect(html).not.toContain("[blocked]")
    expect(html).toContain('id="user-content-readme-top"')
    expect(html).toContain('id="user-content-legacy-sec"')
    expect(html).toContain("<span ")
  })

  it("normalizes raw HTML relative, file://, drive:/, and protocol-relative links without [blocked]", async () => {
    const samples = [
      {
        md: '<a href="docs/guide.md">Guide</a>',
        expectedHref: "/file?path=docs%2Fguide.md",
      },
      {
        md: '<a href="file:///Users/dev/project/README.md#L12">README</a>',
        expectedHref: "/file?path=%2FUsers%2Fdev%2Fproject%2FREADME.md&line=12",
      },
      {
        md: '<a href="drive:/reports/summary.pdf">Summary</a>',
        expectedHref: "/drive?ref=drive%3A%2Freports%2Fsummary.pdf",
      },
      {
        md: '<a href="//example.com/docs">CDN</a>',
        expectedHref: "https://example.com/docs",
      },
      {
        md: '[Space URL](<https://example.com/hello world/doc.html>)',
        expectedHref: "https://example.com/hello%20world/doc.html",
      },
      {
        md: '<a href="https://example.com/hello world/doc.html">HTML Space URL</a>',
        expectedHref: "https://example.com/hello%20world/doc.html",
      },
    ]

    for (const { md, expectedHref } of samples) {
      const html = await renderMarkdownToHtml(md)
      expect(html, `unexpected [blocked] for ${md}`).not.toContain("[blocked]")
      expect(html, `missing expected href for ${md}`).toContain(`href="${expectedHref}"`)
    }
  })

  it("still blocks unsafe javascript:/data: links as clean text-only without raw [blocked] badges", async () => {
    const jsLink = await renderMarkdownToHtml("[run](javascript:alert(1))")
    expect(jsLink).not.toContain("javascript:")
    expect(jsLink).not.toContain("href=")
    expect(jsLink).not.toContain("[blocked]")
    expect(jsLink).toContain("run")

    const dataLink = await renderMarkdownToHtml('[evil](data:text/html,<script>alert(1)</script>)')
    expect(dataLink).not.toContain("data:text/html")
    expect(dataLink).not.toContain("href=")
    expect(dataLink).not.toContain("[blocked]")
  })
})

describe("parseCarouselSlides", () => {
  it("splits top-level <!-- slide --> markers into trimmed slides", () => {
    const raw = [
      "![Before](before.png)",
      "<!-- slide -->",
      "![After](after.png)",
      "<!--   SLIDE   -->",
      "### Notes\nAll crisp.",
    ].join("\n")

    expect(parseCarouselSlides(raw)).toEqual([
      "![Before](before.png)",
      "![After](after.png)",
      "### Notes\nAll crisp.",
    ])
  })

  it("does not split on <!-- slide --> nested inside a fenced code block", () => {
    const raw = [
      "First slide",
      "```html",
      "<!-- slide -->",
      "<div>example</div>",
      "```",
      "<!-- slide -->",
      "Second slide",
    ].join("\n")

    const slides = parseCarouselSlides(raw)
    expect(slides).toHaveLength(2)
    expect(slides[0]).toContain("<!-- slide -->")
    expect(slides[0]).toContain("<div>example</div>")
    expect(slides[1]).toBe("Second slide")
  })

  it("handles single slide and empty input cleanly", () => {
    expect(parseCarouselSlides("   ")).toEqual([])
    expect(parseCarouselSlides("Only one slide")).toEqual(["Only one slide"])
  })
})

describe("remote-loopback port preview helpers", () => {
  beforeEach(() => {
    resetServerPreviewsCache()
  })

  it("matches loopback links only on remote online signed-in devices with a tunnel", () => {
    expect(
      matchRemoteLoopbackLink({
        url: "http://localhost:3000/dashboard?tab=1#top",
        isLocalDevice: false,
        deviceOnline: true,
        signedIn: true,
        hasTunnel: true,
      })
    ).toEqual({
      url: "http://localhost:3000/dashboard?tab=1#top",
      host: "127.0.0.1",
      port: 3000,
    })

    expect(
      matchRemoteLoopbackLink({
        url: "http://[::1]:5173/app",
        isLocalDevice: false,
        deviceOnline: true,
        signedIn: true,
        hasTunnel: true,
      })
    ).toEqual({
      url: "http://[::1]:5173/app",
      host: "127.0.0.1",
      port: 5173,
    })

    // Local device, offline device, unsigned in, or public HTTPS URL must NOT trigger the prompt.
    expect(
      matchRemoteLoopbackLink({
        url: "http://localhost:3000",
        isLocalDevice: true,
        deviceOnline: true,
        signedIn: true,
        hasTunnel: true,
      })
    ).toBeNull()
    expect(
      matchRemoteLoopbackLink({
        url: "http://localhost:3000",
        isLocalDevice: false,
        deviceOnline: false,
        signedIn: true,
        hasTunnel: true,
      })
    ).toBeNull()
    expect(
      matchRemoteLoopbackLink({
        url: "https://example.com/docs",
        isLocalDevice: false,
        deviceOnline: true,
        signedIn: true,
        hasTunnel: true,
      })
    ).toBeNull()
  })

  it("merges preview base URL with source pathname, query, and hash", () => {
    expect(
      mergePreviewUrlWithSourcePath(
        "https://abc123.preview.agents-anywhere.com/",
        "http://localhost:3000/reports/2026?lang=zh#summary"
      )
    ).toEqual({
      displayUrl: "https://abc123.preview.agents-anywhere.com/reports/2026?lang=zh#summary",
      nextPath: "/reports/2026?lang=zh#summary",
    })
  })

  it("finds active reusable preview for a port and ignores closed/error entries", () => {
    const previews: PreviewInfo[] = [
      {
        preview_id: "p1",
        subdomain: "p1",
        url: "https://p1.example.com",
        local_port: 3000,
        local_host: "127.0.0.1",
        title: "Web",
        visibility: "private",
        status: "closed",
        created_at: "2026-12-18T00:00:00Z",
        expires_at: "2026-12-19T00:00:00Z",
      },
      {
        preview_id: "p2",
        subdomain: "p2",
        url: "https://p2.example.com",
        local_port: 3000,
        local_host: "127.0.0.1",
        title: "Web",
        visibility: "private",
        status: "error",
        created_at: "2026-12-18T00:00:00Z",
        expires_at: "2026-12-19T00:00:00Z",
      },
      {
        preview_id: "p3",
        subdomain: "p3",
        url: "https://p3.example.com",
        local_port: 3000,
        local_host: "127.0.0.1",
        title: "Web",
        visibility: "private",
        status: "active",
        created_at: "2026-12-18T00:00:00Z",
        expires_at: "2026-12-19T00:00:00Z",
      },
    ]
    expect(findActivePreviewForPort(previews, 3000)?.preview_id).toBe("p3")
    expect(findActivePreviewForPort(previews, 8080)).toBeNull()
  })

  it("caches /healthz previews_enabled responses, allows older servers omitting it, and retries transient failures", async () => {
    const disabledFetch = vi.fn(async () => ({ status: "ok", previews_enabled: false }))
    expect(await checkServerPreviewsAvailable("https://selfhost.example.com", disabledFetch)).toBe(false)
    expect(await checkServerPreviewsAvailable("https://selfhost.example.com/", disabledFetch)).toBe(false)
    expect(disabledFetch).toHaveBeenCalledTimes(1)

    const legacyFetch = vi.fn(async () => ({ status: "ok" }))
    expect(await checkServerPreviewsAvailable("https://legacy.example.com", legacyFetch)).toBe(true)
    expect(await checkServerPreviewsAvailable("https://legacy.example.com", legacyFetch)).toBe(true)
    expect(legacyFetch).toHaveBeenCalledTimes(1)

    // Marking unavailable after RPC failure suppresses subsequent prompts for that origin.
    markServerPreviewsUnavailable("https://legacy.example.com")
    expect(await checkServerPreviewsAvailable("https://legacy.example.com", legacyFetch)).toBe(false)

    // Transient network error returns true optimistically without permanently caching.
    let attempt = 0
    const flakyFetch = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error("network down")
      return { status: "ok", previews_enabled: false }
    })
    expect(await checkServerPreviewsAvailable("https://flaky.example.com", flakyFetch)).toBe(true)
    expect(await checkServerPreviewsAvailable("https://flaky.example.com", flakyFetch)).toBe(false)
    expect(flakyFetch).toHaveBeenCalledTimes(2)
  })

  it("detects previews_unavailable errors accurately", () => {
    expect(isPreviewsUnavailableError({ code: "previews_unavailable", message: "disabled" })).toBe(true)
    expect(isPreviewsUnavailableError(new Error("Port previews are not enabled on this server"))).toBe(true)
    expect(isPreviewsUnavailableError(new Error("connection reset"))).toBe(false)
  })
})
