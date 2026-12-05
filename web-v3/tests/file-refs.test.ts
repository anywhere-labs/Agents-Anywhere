import { describe, expect, it } from "vitest"
import { fileRefHref, fileRefOfHref, fileRefOfUrl, remarkFileRefs } from "@/lib/file-refs"

describe("file:// references in replies", () => {
  it("reads an absolute path and a line fragment", () => {
    expect(fileRefOfUrl("file:///Users/a/b.ts")).toEqual({ path: "/Users/a/b.ts" })
    expect(fileRefOfUrl("file:///Users/a/b.ts#L455")).toEqual({ path: "/Users/a/b.ts", line: 455 })
    expect(fileRefOfUrl("file:///Users/a/b.ts#L12-L20")).toEqual({ path: "/Users/a/b.ts", line: 12 })
    expect(fileRefOfUrl("file://localhost/Users/a/b.ts#L7")).toEqual({ path: "/Users/a/b.ts", line: 7 })
  })

  it("decodes the path and leaves other links alone", () => {
    expect(fileRefOfUrl("file:///Users/a/My%20Notes/x.md")).toEqual({ path: "/Users/a/My Notes/x.md" })
    expect(fileRefOfUrl("https://example.com/x.ts")).toBeNull()
    expect(fileRefOfUrl("drive:/a.md")).toBeNull()
    expect(fileRefOfUrl("file://")).toBeNull()
  })

  it("round-trips through the app's own href", () => {
    const href = fileRefHref("/Users/a/b.ts", 455)
    expect(href).toBe("/file?path=%2FUsers%2Fa%2Fb.ts&line=455")
    expect(fileRefOfHref(href)).toEqual({ path: "/Users/a/b.ts", line: 455 })
    expect(fileRefOfHref("/drive?ref=drive%3A%2Fa.md")).toBeNull()
  })

  it("rewrites file links in a Markdown tree, and only links", () => {
    const tree: any = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "link", url: "file:///Users/a/b.ts#L9", children: [{ type: "text", value: "b.ts" }] },
            { type: "text", value: " and " },
            { type: "link", url: "https://example.com", children: [{ type: "text", value: "example" }] },
          ],
        },
      ],
    }
    remarkFileRefs()(tree)
    const [link, , other] = tree.children[0].children
    expect(link.url).toBe("/file?path=%2FUsers%2Fa%2Fb.ts&line=9")
    expect(link.children).toEqual([{ type: "text", value: "b.ts" }])
    expect(other.url).toBe("https://example.com")
  })
})
