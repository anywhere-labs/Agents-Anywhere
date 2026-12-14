import { describe, expect, it } from "vitest"
import {
  fileRefHref,
  fileRefOfHref,
  fileRefOfUrl,
  normalizeImageTargetUrl,
  remarkFileRefs,
} from "@/lib/file-refs"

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

  it("sends relative and absolute paths to the panel too, but never web, mail or in-page links", () => {
    const tree: any = {
      type: "root",
      children: [
        { type: "link", url: "docs/README.md", children: [{ type: "text", value: "docs" }] },
        { type: "link", url: "./x/y.ts#L4", children: [{ type: "text", value: "y" }] },
        { type: "link", url: "/abs/z.md", children: [{ type: "text", value: "z" }] },
        { type: "link", url: "#section", children: [{ type: "text", value: "s" }] },
        { type: "link", url: "https://example.com", children: [{ type: "text", value: "w" }] },
        { type: "link", url: "mailto:a@b.c", children: [{ type: "text", value: "m" }] },
      ],
    }
    remarkFileRefs()(tree)
    const urls = tree.children.map((n: any) => n.url)
    expect(urls).toEqual([
      "/file?path=docs%2FREADME.md",
      "/file?path=x%2Fy.ts&line=4",
      "/file?path=%2Fabs%2Fz.md",
      "#section",
      "https://example.com",
      "mailto:a@b.c",
    ])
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

  it("handles Windows file:// URIs, encoded colons, UNC links, and bare Windows paths", () => {
    expect(fileRefOfUrl("file:///D:/qwq/DSHPLU/probe_results.json")).toEqual({
      path: "D:/qwq/DSHPLU/probe_results.json",
    })
    expect(fileRefOfUrl("file://localhost/D:/qwq/a.ts#L12-L18")).toEqual({
      path: "D:/qwq/a.ts",
      line: 12,
    })
    expect(fileRefOfUrl("file:///D%3A/qwq/My%20File.md#L3")).toEqual({
      path: "D:/qwq/My File.md",
      line: 3,
    })
    expect(fileRefOfUrl("file://D:/qwq/a.json")).toEqual({
      path: "D:/qwq/a.json",
    })
    expect(fileRefOfUrl("file://fileserver/share/report.pdf")).toEqual({
      path: "//fileserver/share/report.pdf",
    })
    expect(fileRefOfHref("/file?path=%2FD%3A%2Fqwq%2Fprobe_results.json&line=4")).toEqual({
      path: "D:/qwq/probe_results.json",
      line: 4,
    })

    const tree: any = {
      type: "root",
      children: [
        { type: "link", url: "file:///D:/qwq/DSHPLU/probe_results.json", children: [{ type: "text", value: "a" }] },
        { type: "link", url: "D:/qwq/a.ts#L5", children: [{ type: "text", value: "b" }] },
        { type: "link", url: "D:\\qwq\\b.ts", children: [{ type: "text", value: "c" }] },
        { type: "link", url: ".\\rel\\c.ts", children: [{ type: "text", value: "d" }] },
        { type: "link", url: "\\\\server\\share\\d.txt", children: [{ type: "text", value: "e" }] },
        { type: "link", url: "//example.com/cdn.js", children: [{ type: "text", value: "f" }] },
      ],
    }
    remarkFileRefs()(tree)
    expect(tree.children.map((n: any) => n.url)).toEqual([
      "/file?path=D%3A%2Fqwq%2FDSHPLU%2Fprobe_results.json",
      "/file?path=D%3A%2Fqwq%2Fa.ts&line=5",
      "/file?path=D%3A%5Cqwq%5Cb.ts",
      "/file?path=rel%5Cc.ts",
      "/file?path=%5C%5Cserver%5Cshare%5Cd.txt",
      "//example.com/cdn.js",
    ])
  })

  it("rewrites Markdown image targets (file://, Windows/POSIX/relative paths, protocol-relative URLs) while preserving web/data/drive schemes", () => {
    expect(normalizeImageTargetUrl("file:///D:/WorkSpace/DSH/posters/16847.jpg")).toBe(
      "/file?path=D%3A%2FWorkSpace%2FDSH%2Fposters%2F16847.jpg"
    )
    expect(normalizeImageTargetUrl("D:\\WorkSpace\\DSH\\posters\\16847.jpg")).toBe(
      "/file?path=D%3A%5CWorkSpace%5CDSH%5Cposters%5C16847.jpg"
    )
    expect(normalizeImageTargetUrl("posters/16847.jpg")).toBe("/file?path=posters%2F16847.jpg")
    expect(normalizeImageTargetUrl("//img1.doubanio.com/view/photo/16847.jpg")).toBe(
      "https://img1.doubanio.com/view/photo/16847.jpg"
    )
    expect(normalizeImageTargetUrl("https://img1.doubanio.com/a.jpg")).toBeNull()
    expect(normalizeImageTargetUrl("data:image/png;base64,AAAA")).toBeNull()
    expect(normalizeImageTargetUrl("drive:/posters/16847.jpg")).toBeNull()

    const tree: any = {
      type: "root",
      children: [
        { type: "image", url: "file:///D:/WorkSpace/DSH/posters/16847.jpg", alt: "三傻大闹宝莱坞" },
        { type: "image", url: "posters/16847.jpg", alt: "poster" },
        { type: "image", url: "//img1.doubanio.com/a.jpg", alt: "cdn" },
        { type: "image", url: "https://example.com/ok.png", alt: "ok" },
        { type: "image", url: "data:image/png;base64,iVBORw0KGgo=", alt: "inline" },
        { type: "image", url: "drive:/posters/16847.jpg", alt: "drive" },
      ],
    }
    remarkFileRefs()(tree)
    expect(tree.children.map((n: any) => n.url)).toEqual([
      "/file?path=D%3A%2FWorkSpace%2FDSH%2Fposters%2F16847.jpg",
      "/file?path=posters%2F16847.jpg",
      "https://img1.doubanio.com/a.jpg",
      "https://example.com/ok.png",
      "data:image/png;base64,iVBORw0KGgo=",
      "drive:/posters/16847.jpg",
    ])
  })
})
