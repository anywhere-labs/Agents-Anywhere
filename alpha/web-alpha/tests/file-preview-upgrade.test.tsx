import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { drivePreviewKind } from "@/components/drive/drive-preview"
import { TransferRow } from "@/components/drive/drive-uploads"
import { CodeFileViewer, HighlightedText } from "@/components/workbench/code-file-viewer"
import { FileFallbackActionCard } from "@/components/workbench/file-browser"
import {
  CsvTableViewer,
  HTML_PREVIEW_SANDBOX_SCRIPTS,
  HTML_PREVIEW_SANDBOX_STATIC,
  HtmlFileViewer,
  ImageFileViewer,
  JsonTreeViewer,
  PdfFileViewer,
  PdfOpenAction,
} from "@/components/workbench/media-file-viewers"
import {
  clampImageZoom,
  computeFocalRatio,
  computeScrollCorrection,
  measureTouchPair,
  stepImageZoom,
  wheelDeltaToScaleFactor,
} from "@/lib/workbench/image-zoom"
import { classifyPreviewFile, HTML_EXT, languageForPath, mimeOfPath } from "@/lib/workbench/file-lang"
import {
  DOWNLOAD_MAX_BYTES,
  exceedsDirectDownload,
  FilePreviewCache,
  findLineMatches,
  IMAGE_PDF_PREVIEW_MAX_BYTES,
  MEDIA_PREVIEW_MAX_BYTES,
  parseDelimitedTable,
  resolveRelativeDevicePath,
  shouldHighlightCode,
  tryParseJsonPreview,
} from "@/lib/workbench/file-preview-utils"
import { addFileTab, type PanelTabSpec } from "@/lib/workbench/panel-tabs"
import type { ReadFileResult } from "@/lib/types/v3"

function makeReadResult(content: string, overrides: Partial<ReadFileResult> = {}): ReadFileResult {
  return {
    path: "/repo/a.ts",
    size: content.length,
    offset: 0,
    bytes_read: content.length,
    eof: true,
    encoding: "utf8",
    content,
    mtime: "2026-12-10T00:00:00Z",
    ...overrides,
  }
}

describe("file-lang classification & languages", () => {
  it("classifies SVG separately from raster images and recognizes media, csv, json, and binaries", () => {
    expect(classifyPreviewFile("/a/logo.svg")).toBe("svg")
    expect(classifyPreviewFile("/a/photo.PNG")).toBe("image")
    expect(classifyPreviewFile("/a/doc.pdf")).toBe("pdf")
    expect(classifyPreviewFile("/a/voice.mp3")).toBe("audio")
    expect(classifyPreviewFile("/a/demo.mp4")).toBe("video")
    expect(classifyPreviewFile("/a/data.csv")).toBe("csv")
    expect(classifyPreviewFile("/a/data.tsv")).toBe("csv")
    expect(classifyPreviewFile("/a/config.json")).toBe("json")
    expect(classifyPreviewFile("/a/README.md")).toBe("markdown")
    expect(classifyPreviewFile("/a/index.html")).toBe("html")
    expect(classifyPreviewFile("/a/report.HTM")).toBe("html")
    expect(HTML_EXT.test("/a/demo.html")).toBe(true)
    expect(languageForPath("/a/index.html")).toBe("html")
    expect(mimeOfPath("/a/index.htm")).toBe("text/html")
    expect(classifyPreviewFile("/a/archive.zip")).toBe("binary")
    expect(classifyPreviewFile("/a/app.tsx")).toBe("code")
  })

  it("maps extended languages and dotfiles cleanly", () => {
    expect(languageForPath("/a/icon.svg")).toBe("xml")
    expect(languageForPath("/a/.env.local")).toBe("dotenv")
    expect(languageForPath("/a/Dockerfile.prod")).toBe("dockerfile")
    expect(languageForPath("/a/schema.prisma")).toBe("prisma")
    expect(languageForPath("/a/service.proto")).toBe("proto")
    expect(mimeOfPath("/a/icon.svg")).toBe("image/svg+xml")
    expect(mimeOfPath("/a/clip.webm")).toBe("video/webm")
    expect(mimeOfPath("/a/song.mp3")).toBe("audio/mpeg")
  })
})

describe("FilePreviewCache (byte-budgeted LRU)", () => {
  it("evicts oldest entries once byte budget is exceeded and validates mtime/size matches", () => {
    const cache = new FilePreviewCache(1000, 10)
    const a = makeReadResult("a".repeat(200), { path: "/a.ts", mtime: "t1" }) // 400 bytes UTF-16
    const b = makeReadResult("b".repeat(200), { path: "/b.ts", mtime: "t2" }) // 400 bytes
    const c = makeReadResult("c".repeat(200), { path: "/c.ts", mtime: "t3" }) // 400 bytes -> evicts a

    cache.set("d1", "/a.ts", a)
    cache.set("d1", "/b.ts", b)
    expect(cache.size).toBe(2)
    // Touch /a.ts so /b.ts becomes oldest
    expect(cache.getMatching("d1", "/a.ts", "t1", 200)).toBe(a)
    expect(cache.getMatching("d1", "/a.ts", "stale-mtime", 200)).toBeUndefined()

    cache.set("d1", "/c.ts", c)
    expect(cache.size).toBe(2)
    expect(cache.get("d1", "/b.ts")).toBeUndefined()
    expect(cache.get("d1", "/a.ts")?.result).toBe(a)
    expect(cache.get("d1", "/c.ts")?.result).toBe(c)
    expect(cache.byteSize).toBeLessThanOrEqual(1000)
  })
})

describe("code syntax guards, search, CSV/JSON & relative Markdown paths", () => {
  it("blocks highlighting on excessive line counts, huge files, and minified single lines", () => {
    expect(shouldHighlightCode("const x = 1\nconst y = 2")).toEqual({ allowed: true })
    expect(shouldHighlightCode("a\n".repeat(2005))).toEqual({ allowed: false, reason: "too_many_lines" })
    expect(shouldHighlightCode("x".repeat(250_005))).toEqual({ allowed: false, reason: "too_large" })
    expect(shouldHighlightCode("x".repeat(2500))).toEqual({ allowed: false, reason: "long_line" })
  })

  it("finds case-insensitive matches across lines", () => {
    const res = findLineMatches(["Alpha beta", "no hit", "BETA and beta"], "beta")
    expect(res.totalHits).toBe(3)
    expect(res.matches).toEqual([
      { lineIndex: 0, ranges: [[6, 10]] },
      { lineIndex: 2, ranges: [[0, 4], [9, 13]] },
    ])
  })

  it("parses RFC 4180 CSV with quoted commas and escaped quotes", () => {
    const csv = 'name,note,score\n"Alice, A","said ""hi""",95\nBob,ok,88\n'
    const parsed = parseDelimitedTable(csv, ",")
    expect(parsed.headers).toEqual(["name", "note", "score"])
    expect(parsed.rows).toEqual([
      ["Alice, A", 'said "hi"', "95"],
      ["Bob", "ok", "88"],
    ])
    expect(parsed.truncatedRows).toBe(false)
  })

  it("parses valid JSON and resolves relative Markdown image paths on POSIX and Windows", () => {
    const parsed = tryParseJsonPreview('{"ok":true,"items":[1,2]}')
    expect(parsed?.value).toEqual({ ok: true, items: [1, 2] })
    expect(parsed?.formatted).toContain('\n  "ok": true')
    expect(tryParseJsonPreview("{invalid")).toBeNull()

    expect(resolveRelativeDevicePath("/Users/a/docs/README.md", "./img/arch.png")).toBe("/Users/a/docs/img/arch.png")
    expect(resolveRelativeDevicePath("/Users/a/docs/README.md", "../assets/logo.svg")).toBe("/Users/a/assets/logo.svg")
    expect(resolveRelativeDevicePath("D:\\repo\\docs\\guide.md", "../img/demo.webp")).toBe("D:\\repo\\img\\demo.webp")
    expect(resolveRelativeDevicePath("/Users/a/README.md", "https://example.com/a.png")).toBeNull()
  })
})

describe("panel-tabs line jump preservation", () => {
  it("stores line and bumps lineNonce when re-opening an existing file tab at a new line", () => {
    const initial: PanelTabSpec[] = [{ id: "blank:home", kind: "blank" }]
    const first = addFileTab(initial, "blank:home", "/repo/src/app.ts", () => "tab:1", 42)
    expect(first.active).toBe("tab:1")
    expect(first.tabs[1]).toMatchObject({ kind: "file", path: "/repo/src/app.ts", line: 42, lineNonce: 1 })

    const second = addFileTab(first.tabs, "tab:1", "/repo/src/app.ts", () => "tab:2", 180)
    expect(second.tabs).toHaveLength(2)
    expect(second.active).toBe("tab:1")
    expect(second.tabs[1]).toMatchObject({ path: "/repo/src/app.ts", line: 180, lineNonce: 2 })
  })
})

describe("SSR rendering smoke for upgraded preview viewers", () => {
  it("renders CodeFileViewer with line numbers, target line highlight, search bar, and load-more footer", () => {
    const html = renderToStaticMarkup(
      <CodeFileViewer
        text={"const a = 1\nconst b = 2\nconst c = 3"}
        path="/repo/app.ts"
        targetLine={2}
        searchOpen
        eof={false}
        loadedBytes={1024 * 1024}
        totalBytes={3 * 1024 * 1024}
        onLoadMore={() => undefined}
      />
    )
    expect(html).toContain('data-line="2"')
    expect(html).toContain('data-highlighted-line="true"')
    expect(html).toContain('data-slot="code-preview-find-bar"')
    expect(html).toMatch(/继续加载|Load more/)
  })

  it("renders virtualized CodeFileViewer without mounting all 5,000 rows", () => {
    const bigText = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join("\n")
    const html = renderToStaticMarkup(<CodeFileViewer text={bigText} path="/repo/big.log" />)
    expect(html).toContain('data-line="1"')
    expect(html).not.toContain('data-line="4999"')
    expect(html).toMatch(/大文件已关闭语法高亮|Syntax highlighting paused/)
  })

  it("renders ImageFileViewer, CsvTableViewer, JsonTreeViewer, and guarded HighlightedText cleanly", () => {
    const imgHtml = renderToStaticMarkup(<ImageFileViewer blobUrl="blob:test" name="logo.svg" path="/a/logo.svg" />)
    expect(imgHtml).toContain('src="blob:test"')
    expect(imgHtml).toContain('data-slot="image-viewer-stage"')
    expect(imgHtml).toContain("data-base-ui-swipe-ignore")
    expect(imgHtml).toContain("touch-action:pan-x pan-y")

    const csvHtml = renderToStaticMarkup(<CsvTableViewer text={"a,b\n1,2\n3,4"} path="/a/data.csv" />)
    expect(csvHtml).toContain("<table")
    expect(csvHtml).toContain("sticky top-0")

    const jsonHtml = renderToStaticMarkup(<JsonTreeViewer value={{ name: "aa", count: 3 }} />)
    expect(jsonHtml).toContain("name")
    expect(jsonHtml).toContain("&quot;aa&quot;")

    const plainHtml = renderToStaticMarkup(<HighlightedText text={"x".repeat(3000)} path="/a/min.js" />)
    expect(plainHtml).toContain("data-slot=\"code-block\"")
  })

  it("enforces 10 MiB direct RPC download & inline media caps via exceedsDirectDownload", () => {
    expect(DOWNLOAD_MAX_BYTES).toBe(10 * 1024 * 1024)
    expect(IMAGE_PDF_PREVIEW_MAX_BYTES).toBe(DOWNLOAD_MAX_BYTES)
    expect(MEDIA_PREVIEW_MAX_BYTES).toBe(DOWNLOAD_MAX_BYTES)
    expect(exceedsDirectDownload(null)).toBe(false)
    expect(exceedsDirectDownload(undefined)).toBe(false)
    expect(exceedsDirectDownload(Number.NaN)).toBe(false)
    expect(exceedsDirectDownload(0)).toBe(false)
    expect(exceedsDirectDownload(10 * 1024 * 1024)).toBe(false)
    expect(exceedsDirectDownload(10 * 1024 * 1024 + 1)).toBe(true)
  })

  it("replaces Download with Save to Cloud Drive in FileFallbackActionCard when file exceeds 10 MiB", () => {
    const oversizedDriveOn = renderToStaticMarkup(
      <FileFallbackActionCard
        path="/Users/demo/Agents-Anywhere.dmg"
        name="Agents-Anywhere.dmg"
        size={627 * 1024 * 1024}
        reason="binary"
        driveEnabled
        onDownload={() => undefined}
        onSaveToDrive={() => undefined}
      />
    )
    expect(oversizedDriveOn).toContain("Agents-Anywhere.dmg")
    expect(oversizedDriveOn).toContain("627 MB")
    expect(oversizedDriveOn).toContain("10 MB")
    expect(oversizedDriveOn).toMatch(/转存到云盘|Save to Cloud Drive/)
    expect(oversizedDriveOn).not.toMatch(/>\s*(下载|Download)\s*</)

    const oversizedSaving = renderToStaticMarkup(
      <FileFallbackActionCard
        path="/Users/demo/Agents-Anywhere.dmg"
        name="Agents-Anywhere.dmg"
        size={627 * 1024 * 1024}
        reason="binary"
        driveEnabled
        savingToDrive
        onDownload={() => undefined}
        onSaveToDrive={() => undefined}
      />
    )
    expect(oversizedSaving).toContain("animate-spin")
    expect(oversizedSaving).toMatch(/正在转存|Saving…/)

    const oversizedDriveOff = renderToStaticMarkup(
      <FileFallbackActionCard
        path="/Users/demo/Agents-Anywhere.dmg"
        name="Agents-Anywhere.dmg"
        size={627 * 1024 * 1024}
        reason="too_large"
        previewLimit={10 * 1024 * 1024}
        driveEnabled={false}
        onDownload={() => undefined}
      />
    )
    expect(oversizedDriveOff).toContain("10 MB")
    expect(oversizedDriveOff).not.toContain("<button")

    const smallBinary = renderToStaticMarkup(
      <FileFallbackActionCard
        path="/Users/demo/archive.zip"
        name="archive.zip"
        size={3 * 1024 * 1024}
        reason="binary"
        driveEnabled
        onDownload={() => undefined}
        onSaveToDrive={() => undefined}
      />
    )
    expect(smallBinary).toMatch(/下载|Download/)
    expect(smallBinary).toMatch(/上传到云盘|Upload to Cloud Drive/)
  })

  it("renders direct-stream device uploads in TransferRow with indeterminate progress and real file size", () => {
    const uploadingHtml = renderToStaticMarkup(
      <ul>
        <TransferRow
          task={{
            id: "drv_tx_1",
            name: "Agents-Anywhere.dmg",
            folder: "/",
            size: 627 * 1024 * 1024,
            transferred: 0,
            status: "uploading",
            sourceKind: "device",
            sourceDeviceId: "dev_1",
            sourceDeviceName: "MacBook Pro",
            sourcePath: "/Users/demo/Agents-Anywhere.dmg",
            directStream: true,
            createdAt: Date.now(),
          }}
          onCancel={() => undefined}
          onRetry={() => undefined}
          onDismiss={() => undefined}
          onOpenFile={() => undefined}
        />
      </ul>
    )
    expect(uploadingHtml).toContain('role="progressbar"')
    expect(uploadingHtml).toContain("627 MB")
    expect(uploadingHtml).toMatch(/正在从设备直传云盘|Streaming from device/)
    expect(uploadingHtml).not.toContain("0 B /")
    expect(uploadingHtml).not.toContain("0%")

    const hashingHtml = renderToStaticMarkup(
      <ul>
        <TransferRow
          task={{
            id: "drv_tx_2",
            name: "video.mp4",
            folder: "/",
            size: 120 * 1024 * 1024,
            transferred: 0,
            status: "reading",
            sourceKind: "device",
            sourceDeviceId: "dev_1",
            sourceDeviceName: "MacBook Pro",
            sourcePath: "/Users/demo/video.mp4",
            directStream: true,
            createdAt: Date.now(),
          }}
          onCancel={() => undefined}
          onRetry={() => undefined}
          onDismiss={() => undefined}
          onOpenFile={() => undefined}
        />
      </ul>
    )
    expect(hashingHtml).toContain('role="progressbar"')
    expect(hashingHtml).toMatch(/正在设备上准备文件|Preparing file on device/)
  })

  it("renders HtmlFileViewer inside an isolated opaque-origin sandbox without allow-same-origin", () => {
    expect(HTML_PREVIEW_SANDBOX_SCRIPTS).toContain("allow-scripts")
    expect(HTML_PREVIEW_SANDBOX_SCRIPTS).not.toContain("allow-same-origin")
    expect(HTML_PREVIEW_SANDBOX_SCRIPTS).not.toContain("allow-top-navigation")
    expect(HTML_PREVIEW_SANDBOX_SCRIPTS).not.toContain("allow-modals")
    expect(HTML_PREVIEW_SANDBOX_STATIC).toBe("")

    const html = renderToStaticMarkup(
      <HtmlFileViewer
        content="<h1>Hello</h1><script>window.__ran=1</script>"
        name="demo.html"
        localPath="/Users/demo/demo.html"
        isLocalDesktop={false}
        eof={false}
        loadedBytes={1024 * 1024}
        totalBytes={2 * 1024 * 1024}
        onLoadMore={() => undefined}
      />
    )
    expect(html).toContain('data-slot="html-file-viewer"')
    expect(html).toContain(`sandbox="${HTML_PREVIEW_SANDBOX_SCRIPTS}"`)
    expect(html).toContain('referrerPolicy="no-referrer"')
    // Give the unstyled page its own light canvas even under a dark workbench.
    expect(html).toContain("[color-scheme:light]")
    expect(html).toContain("[background-color:Canvas]")
    expect(html).toContain("srcDoc=")
    expect(html).not.toMatch(/在浏览器中打开|Open in browser/)
    expect(html).toMatch(/继续加载|Load more/)

    const localHtml = renderToStaticMarkup(
      <HtmlFileViewer
        content="<h1>Local</h1>"
        name="local.html"
        localPath="/Users/demo/local.html"
        isLocalDesktop
      />
    )
    expect(localHtml).toMatch(/在浏览器中打开|Open in browser/)
  })

  it("renders PdfFileViewer with inline blob iframe and classifies Drive HTML & PDF rows cleanly", () => {
    const pdfHtml = renderToStaticMarkup(
      <PdfFileViewer blobUrl="blob:test-pdf" name="spec.pdf" />
    )
    expect(pdfHtml).toContain('data-slot="pdf-file-viewer"')
    expect(pdfHtml).toContain('src="blob:test-pdf"')
    expect(pdfHtml).not.toContain("<button")
    expect(pdfHtml).not.toContain("rounded-2xl")
    const action = renderToStaticMarkup(<PdfOpenAction blobUrl="blob:test-pdf" name="spec.pdf" />)
    expect(action).toMatch(/新标签页打开 PDF|Open PDF in new tab/)

    const makeDriveRow = (name: string, mime: string, size = 4096, encrypted = false) => ({
      kind: "file" as const,
      id: "drv_1",
      name,
      path: `/${name}`,
      ref: `drive:/${name}`,
      managed: false,
      size,
      modifiedAt: "2026-12-10T00:00:00Z",
      expiresAt: "2026-12-17T00:00:00Z",
      encrypted,
      nameHidden: false,
      file: {
        id: "drv_1",
        purpose: "transfer" as const,
        status: "ready" as const,
        size_bytes: size,
        sha256: "0".repeat(64),
        etag: null,
        filename: name,
        mime_type: mime,
        vfs_path: null,
        path: `/${name}`,
        name,
        parent_path: "/",
        ref: `drive:/${name}`,
        managed: false,
        encryption_mode: encrypted ? ("account_dek" as const) : ("none" as const),
        encryption_nonce: null,
        encryption_key_version: null,
        encrypted_meta: null,
        source_device_id: null,
        ttl_seconds: 604800,
        created_at: "2026-12-10T00:00:00Z",
        completed_at: "2026-12-10T00:00:00Z",
        expires_at: "2026-12-17T00:00:00Z",
      },
    })
    expect(drivePreviewKind(makeDriveRow("page.html", "text/html"))).toBe("html")
    expect(drivePreviewKind(makeDriveRow("page.htm", "application/octet-stream"))).toBe("html")
    expect(drivePreviewKind(makeDriveRow("big.html", "text/html", 2 * 1024 * 1024))).toBe("tooLarge")
    expect(drivePreviewKind(makeDriveRow("secret.html", "text/html", 1024, true))).toBe("encrypted")
    expect(drivePreviewKind(makeDriveRow("spec.pdf", "application/pdf", 5 * 1024 * 1024))).toBe("pdf")
  })
})

describe("image preview trackpad & touch pinch zoom math", () => {
  it("tracks small trackpad wheel deltas continuously and normalizes coarse mouse wheel ticks", () => {
    const gentleOut = wheelDeltaToScaleFactor(-4, 0)
    expect(gentleOut).toBeGreaterThan(1.03)
    expect(gentleOut).toBeLessThan(1.05)

    const gentleIn = wheelDeltaToScaleFactor(4, 0)
    expect(gentleIn).toBeLessThan(0.97)
    expect(gentleIn).toBeGreaterThan(0.95)
    expect(gentleOut * gentleIn).toBeCloseTo(1, 6)

    // Discrete mouse wheel tick (~100px or 3 lines) steps cleanly ~25% without exploding.
    const mouseStep = wheelDeltaToScaleFactor(-120, 0)
    expect(mouseStep).toBeGreaterThan(1.2)
    expect(mouseStep).toBeLessThan(1.3)
    const lineStep = wheelDeltaToScaleFactor(4, 1) // 64px in line mode
    expect(lineStep).toBeLessThan(0.85)
    expect(lineStep).toBeGreaterThan(0.75)
  })

  it("handles fitScale smaller than 25% without jumping upward when zooming out", () => {
    const fitScale = 0.18 // e.g., 2400px image fitted into a ~430px right sidebar
    const zoomedOut = stepImageZoom(fitScale, "out", fitScale)
    expect(zoomedOut).toBeLessThan(fitScale)
    expect(zoomedOut).toBeGreaterThanOrEqual(0.05)

    const zoomedIn = stepImageZoom(fitScale, "in", fitScale)
    expect(zoomedIn).toBeGreaterThan(fitScale)
    expect(zoomedIn).toBeLessThanOrEqual(0.3)

    expect(clampImageZoom(0.01, fitScale)).toBeCloseTo(0.09, 4)
    expect(clampImageZoom(99, fitScale)).toBe(8)
  })

  it("computes two-finger pinch distance/midpoint and exact focal-point scroll corrections", () => {
    const start = measureTouchPair({ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 })
    const spread = measureTouchPair({ clientX: 60, clientY: 210 }, { clientX: 260, clientY: 210 })
    expect(start.distance).toBe(100)
    expect(start.midX).toBe(150)
    expect(spread.distance).toBe(200)
    expect(spread.midX).toBe(160)
    expect(spread.midY).toBe(210)

    const focal = computeFocalRatio(150, 200, { left: 50, top: 100, width: 200, height: 200 })
    expect(focal).toEqual({ u: 0.5, v: 0.5 })
    // After 2x zoom (width 200 -> 400 at same left=50, top=100), point (0.5, 0.5) moves to (250, 300).
    // Anchoring it at the moved midpoint (160, 210) requires scrolling (+90, +90).
    const correction = computeScrollCorrection(
      { u: focal!.u, v: focal!.v, targetX: spread.midX, targetY: spread.midY },
      { left: 50, top: 100, width: 400, height: 400 },
    )
    expect(correction).toEqual({ dx: 90, dy: 90 })
  })
})
