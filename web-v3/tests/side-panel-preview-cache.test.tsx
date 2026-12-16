import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { ReadImagePreview } from "@/components/conversation/read-image-preview"
import { SubagentPanelView } from "@/components/conversation/subagent-view"
import { clearDrivePreviewCache } from "@/components/drive/drive-preview"
import { FilePreview } from "@/components/workbench/file-browser"
import {
  clearAttachmentPreviews,
  getDeviceImageRevision,
  invalidateDeviceImage,
  invalidateDeviceImages,
  loadDeviceImage,
  rememberPreview,
  sentPreview,
  subscribeDeviceImageInvalidation,
} from "@/lib/attachments/previews"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { ReadFileResult } from "@/lib/types/v3"
import { appendCacheBustQuery, FilePreviewCache } from "@/lib/workbench/file-preview-utils"

function makeReadResult(content: string, overrides: Partial<ReadFileResult> = {}): ReadFileResult {
  return {
    path: "/repo/chart.png",
    size: content.length,
    offset: 0,
    bytes_read: content.length,
    eof: true,
    encoding: "base64",
    content,
    mtime: "2026-12-16T00:00:00Z",
    ...overrides,
  }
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
    sessionMeta: { id: "s1", agent: "claude", cwd: "/repo", title: "Demo" },
    ...overrides,
  }
}

afterEach(() => {
  clearAttachmentPreviews()
  clearDrivePreviewCache()
  vi.restoreAllMocks()
})

describe("FilePreviewCache invalidation helpers", () => {
  it("evicts entries by device without affecting other devices and keeps byteSize accurate", () => {
    const cache = new FilePreviewCache(10_000, 16)
    cache.set("dev-a", "/repo/a.png", makeReadResult("AAAA", { path: "/repo/a.png" }))
    cache.set("dev-a", "/repo/b.md", makeReadResult("BBBBBB", { path: "/repo/b.md" }))
    cache.set("dev-b", "/repo/a.png", makeReadResult("CC", { path: "/repo/a.png" }))

    const removed = cache.deleteDevice("dev-a")
    expect(removed).toBe(2)
    expect(cache.size).toBe(1)
    expect(cache.get("dev-a", "/repo/a.png")).toBeUndefined()
    expect(cache.get("dev-a", "/repo/b.md")).toBeUndefined()
    expect(cache.get("dev-b", "/repo/a.png")?.result.content).toBe("CC")
    expect(cache.byteSize).toBe(4)
  })

  it("evicts POSIX and Windows directory subtrees while preserving sibling directories", () => {
    const cache = new FilePreviewCache(10_000, 16)
    cache.set("dev-a", "/repo/docs/img/arch.png", makeReadResult("1111"))
    cache.set("dev-a", "/repo/docs/README.md", makeReadResult("2222"))
    cache.set("dev-a", "/repo/docs-extra/other.png", makeReadResult("3333"))
    cache.set("dev-a", "D:\\proj\\assets\\logo.png", makeReadResult("4444"))
    cache.set("dev-a", "D:\\proj\\src\\index.ts", makeReadResult("5555"))

    expect(cache.deletePrefix("dev-a", "/repo/docs/")).toBe(2)
    expect(cache.get("dev-a", "/repo/docs/img/arch.png")).toBeUndefined()
    expect(cache.get("dev-a", "/repo/docs/README.md")).toBeUndefined()
    expect(cache.get("dev-a", "/repo/docs-extra/other.png")).toBeDefined()

    expect(cache.deletePrefix("dev-a", "D:\\proj\\assets")).toBe(1)
    expect(cache.get("dev-a", "D:\\proj\\assets\\logo.png")).toBeUndefined()
    expect(cache.get("dev-a", "D:\\proj\\src\\index.ts")).toBeDefined()
  })
})

describe("appendCacheBustQuery", () => {
  it("adds v and optional reload=1 to HTTP and native mobile device-file URLs while skipping blob/data URLs", () => {
    expect(
      appendCacheBustQuery("aa-app://device-file/dev1?path=%2Frepo%2Fa.png&mime=image%2Fpng", 3, {
        reloadFlag: true,
      })
    ).toBe("aa-app://device-file/dev1?path=%2Frepo%2Fa.png&mime=image%2Fpng&v=3&reload=1")

    expect(appendCacheBustQuery("https://example.com/chart.png?size=2x#hero", 5)).toBe(
      "https://example.com/chart.png?size=2x&v=5#hero"
    )

    expect(appendCacheBustQuery("blob:http://localhost:3001/abc-123", 2)).toBe("blob:http://localhost:3001/abc-123")
    expect(appendCacheBustQuery("data:image/png;base64,AAAA", 2)).toBe("data:image/png;base64,AAAA")
  })
})

describe("attachment & device image cache invalidation (previews.ts)", () => {
  it("force-reloads both sentPreviews and deviceImages on { force: true } and revokes stale URLs", async () => {
    let seq = 0
    const revoked: string[] = []
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:fresh-${++seq}`)
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((u) => {
      revoked.push(u)
    })

    let version = 1
    const readFile = vi.fn(async () =>
      makeReadResult(Buffer.from(`img-v${version}`).toString("base64"), {
        mtime: `2026-12-16T00:00:0${version}Z`,
      })
    )
    const manager = { readFile } as unknown as DeviceTunnelManager
    const dev = { id: "dev-1", mode_hint: "normal" as const, presence: "online" as const }

    // Local sent thumbnail wins on normal load
    rememberPreview("/repo/shot.png", "blob:local-sent-1")
    expect(await loadDeviceImage(manager, dev, "/repo/shot.png", "image/png")).toBe("blob:local-sent-1")
    expect(readFile).toHaveBeenCalledTimes(0)

    // Forced reload must evict sentPreview and fetch fresh bytes from device
    const url1 = await loadDeviceImage(manager, dev, "/repo/shot.png", "image/png", { force: true })
    expect(url1).toBe("blob:fresh-1")
    expect(sentPreview("/repo/shot.png")).toBeUndefined()
    expect(revoked).toContain("blob:local-sent-1")
    expect(readFile).toHaveBeenCalledTimes(1)

    // Normal subsequent load hits cache
    expect(await loadDeviceImage(manager, dev, "/repo/shot.png", "image/png")).toBe("blob:fresh-1")
    expect(readFile).toHaveBeenCalledTimes(1)

    // File overwritten on disk -> forced reload bypasses cache and fetches v2
    version = 2
    const url2 = await loadDeviceImage(manager, dev, "/repo/shot.png", "image/png", { force: true })
    expect(url2).toBe("blob:fresh-2")
    expect(readFile).toHaveBeenCalledTimes(2)
    await Promise.resolve()
    expect(revoked).toContain("blob:fresh-1")
  })

  it("invalidateDeviceImage and invalidateDeviceImages notify subscribers and scope revisions accurately", async () => {
    let seq = 0
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:scoped-${++seq}`)
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})

    const readFile = vi.fn(async (_dev: unknown, filePath: string) =>
      makeReadResult(Buffer.from(filePath).toString("base64"), { path: filePath })
    )
    const manager = { readFile } as unknown as DeviceTunnelManager
    const devA = { id: "dev-a", mode_hint: "normal" as const, presence: "online" as const }
    const devB = { id: "dev-b", mode_hint: "normal" as const, presence: "online" as const }

    await loadDeviceImage(manager, devA, "/repo/docs/a.png", "image/png")
    await loadDeviceImage(manager, devB, "/repo/docs/a.png", "image/png")
    await loadDeviceImage(manager, devA, "/repo/src/b.png", "image/png")
    expect(readFile).toHaveBeenCalledTimes(3)

    const listener = vi.fn()
    const unsubscribe = subscribeDeviceImageInvalidation(listener)

    const revBeforeA = getDeviceImageRevision("/repo/docs/a.png")
    const revBeforeB = getDeviceImageRevision("/repo/src/b.png")

    // Single-path invalidation on dev-a evicts only dev-a:/repo/docs/a.png
    invalidateDeviceImage("dev-a", "/repo/docs/a.png")
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getDeviceImageRevision("/repo/docs/a.png")).toBeGreaterThan(revBeforeA)
    expect(getDeviceImageRevision("/repo/src/b.png")).toBe(revBeforeB)

    // dev-b keeps its cached entry; dev-a re-fetches
    await loadDeviceImage(manager, devB, "/repo/docs/a.png", "image/png")
    expect(readFile).toHaveBeenCalledTimes(3)
    await loadDeviceImage(manager, devA, "/repo/docs/a.png", "image/png")
    expect(readFile).toHaveBeenCalledTimes(4)

    // Prefix invalidation on /repo/docs bumps revision for paths under /repo/docs only
    const revBeforeDocsChild = getDeviceImageRevision("/repo/docs/new.png")
    const revBeforeSrc = getDeviceImageRevision("/repo/src/b.png")
    invalidateDeviceImages("dev-a", "/repo/docs/")
    expect(listener).toHaveBeenCalledTimes(2)
    expect(getDeviceImageRevision("/repo/docs/new.png")).toBeGreaterThan(revBeforeDocsChild)
    expect(getDeviceImageRevision("/repo/src/b.png")).toBe(revBeforeSrc)

    // Whole-device invalidation bumps revision for all paths and evicts dev-a:/repo/src/b.png
    invalidateDeviceImages("dev-a")
    expect(listener).toHaveBeenCalledTimes(3)
    expect(getDeviceImageRevision("/repo/src/b.png")).toBeGreaterThan(revBeforeSrc)
    await loadDeviceImage(manager, devA, "/repo/src/b.png", "image/png")
    expect(readFile).toHaveBeenCalledTimes(5)

    unsubscribe()
  })
})

describe("Side-panel & inline image refresh controls (SSR)", () => {
  it("renders a manual refresh button on device ReadImagePreview and appends cacheBust when imageRefreshEpoch > 0", () => {
    const seenOpts: Array<{ cacheBust?: string | number } | undefined> = []
    const env = makeEnv({
      imageRefreshEpoch: 2,
      imageSrc: (p, mime, _name, opts) => {
        seenOpts.push(opts)
        const q = new URLSearchParams({ path: p, mime })
        if (opts?.cacheBust) {
          q.set("v", String(opts.cacheBust))
          q.set("reload", "1")
        }
        return `aa-app://device-file/dev1?${q.toString()}`
      },
    })

    const html = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={env}>
        <ReadImagePreview
          active
          output=""
          target={{
            path: "screens/shot.png",
            name: "shot.png",
            mime: "image/png",
            isSvg: false,
            inlineSrc: null,
          }}
        />
      </ThreadEnvContext.Provider>
    )

    expect(seenOpts[0]).toEqual({ cacheBust: 2 })
    expect(html).toContain("v=2&amp;reload=1")
    expect(html).toMatch(/aria-label="(Refresh|刷新)"/)

    // Inline base64 images have no device path to re-fetch, so no refresh button should appear
    const inlineHtml = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={makeEnv()}>
        <ReadImagePreview
          active
          output=""
          target={{
            path: "",
            name: "inline.png",
            mime: "image/png",
            isSvg: false,
            inlineSrc: "data:image/png;base64,AAAA",
          }}
        />
      </ThreadEnvContext.Provider>
    )
    expect(inlineHtml).not.toMatch(/aria-label="(Refresh|刷新)"/)
  })

  it("renders a manual refresh button in SubagentPanelView and FilePreview headers", () => {
    const subagentHtml = renderToStaticMarkup(
      <SubagentPanelView
        tunnelManager={null}
        device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
        sessionId="s1"
        subagentId="sub-1"
        title="Image Inspector"
        messages={[]}
        threadEnv={makeEnv()}
      />
    )
    expect(subagentHtml).toMatch(/aria-label="(Refresh|刷新)"/)

    const previewHtml = renderToStaticMarkup(
      <FilePreview
        tunnelManager={null}
        device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
        path="/repo/photo.png"
        cwd="/repo"
      />
    )
    expect(previewHtml).toMatch(/aria-label="(Refresh|刷新)"/)
  })
})
