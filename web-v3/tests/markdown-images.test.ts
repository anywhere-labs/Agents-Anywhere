import remarkParse from "remark-parse"
import remarkRehype from "remark-rehype"
import { unified } from "unified"
import { describe, expect, it } from "vitest"

import { markdownRehypePlugins, markdownRemarkPlugins } from "@/lib/markdown-plugins"
import { resolveRelativeDevicePath } from "@/lib/workbench/file-preview-utils"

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

describe("Markdown image pipeline (remark + rehype sanitize/harden)", () => {
  it("renders local file://, Windows, POSIX, relative, data:image, protocol-relative, and drive:/ images without [Image blocked]", async () => {
    const samples = [
      {
        md: "![三傻大闹宝莱坞](file:///D:/WorkSpace/DSH/posters/16847.jpg)",
        expectedSrc: "/file?path=D%3A%2FWorkSpace%2FDSH%2Fposters%2F16847.jpg",
      },
      {
        md: "![三傻大闹宝莱坞](D:\\WorkSpace\\DSH\\posters\\16847.jpg)",
        expectedSrc: "/file?path=D%3A%5CWorkSpace%5CDSH%5Cposters%5C16847.jpg",
      },
      {
        md: "![三傻大闹宝莱坞](posters/16847.jpg)",
        expectedSrc: "/file?path=posters%2F16847.jpg",
      },
      {
        md: "![三傻大闹宝莱坞](./posters/16847.jpg)",
        expectedSrc: "/file?path=posters%2F16847.jpg",
      },
      {
        md: "![inline](data:image/png;base64,iVBORw0KGgo=)",
        expectedSrc: "data:image/png;base64,iVBORw0KGgo=",
      },
      {
        md: "![cdn](//img1.doubanio.com/view/photo/s_ratio_poster/public/p579729551.jpg)",
        expectedSrc: "https://img1.doubanio.com/view/photo/s_ratio_poster/public/p579729551.jpg",
      },
      {
        md: "![drive poster](drive:/posters/16847.jpg)",
        expectedSrc: "/drive?ref=drive%3A%2Fposters%2F16847.jpg",
      },
      {
        md: '<img src="file:///D:/WorkSpace/DSH/posters/16847.jpg" alt="html poster" />',
        expectedSrc: "/file?path=D%3A%2FWorkSpace%2FDSH%2Fposters%2F16847.jpg",
      },
    ]

    for (const { md, expectedSrc } of samples) {
      const html = await renderMarkdownToHtml(md)
      expect(html, `unexpected [Image blocked] for: ${md}`).not.toContain("[Image blocked")
      expect(html, `missing expected src for: ${md}`).toContain(`src="${expectedSrc}"`)
    }
  })

  it("tags images nested inside links with data-in-link so linked badges stay valid anchors", async () => {
    const html = await renderMarkdownToHtml(
      "[![Build](https://img.shields.io/badge/build-passing-green)](https://github.com/anywhere-labs/Agents-Anywhere)"
    )
    expect(html).toContain('data-in-link="true"')
    expect(html).toContain('src="https://img.shields.io/badge/build-passing-green"')
  })

  it("continues to block unsafe data:text/html, javascript:, and inline event handlers", async () => {
    const badDataImg = await renderMarkdownToHtml("![xss](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)")
    expect(badDataImg).not.toContain("data:text/html")

    const badDataLink = await renderMarkdownToHtml("[click](data:text/html,<script>alert(1)</script>)")
    expect(badDataLink).not.toContain("data:text/html")

    const badJsImg = await renderMarkdownToHtml("![xss](javascript:alert(1))")
    expect(badJsImg).not.toContain("javascript:")

    const badHtmlOnError = await renderMarkdownToHtml('<img src="https://example.com/a.png" onerror="alert(1)" />')
    expect(badHtmlOnError).not.toContain("onerror")
    expect(badHtmlOnError).toContain('src="https://example.com/a.png"')
  })

  it("unwraps /file?path=... hrefs inside resolveRelativeDevicePath for DeviceMarkdownPreview", () => {
    expect(resolveRelativeDevicePath("/repo/docs/README.md", "/file?path=images%2Farch.png")).toBe(
      "/repo/docs/images/arch.png"
    )
    expect(resolveRelativeDevicePath("/repo/docs/README.md", "/file?path=images%2Fphoto%20%231.png")).toBe(
      "/repo/docs/images/photo #1.png"
    )
    expect(
      resolveRelativeDevicePath(
        "D:\\WorkSpace\\DSH\\README.md",
        "/file?path=posters%2F16847.jpg"
      )
    ).toBe("D:\\WorkSpace\\DSH\\posters\\16847.jpg")
    expect(
      resolveRelativeDevicePath(
        "D:\\WorkSpace\\DSH\\README.md",
        "/file?path=D%3A%2FWorkSpace%2FDSH%2Fposters%2F16847.jpg"
      )
    ).toBe("D:/WorkSpace/DSH/posters/16847.jpg")
  })
})
