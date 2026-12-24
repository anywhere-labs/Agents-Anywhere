import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { chunkItems, VirtualChunkList } from "@/components/conversation/virtual"
import { computeFixedWindowRange } from "@/components/ui/virtual-list"
import { flattenVisibleFileTree } from "@/components/workbench/file-browser"
import { LocalFolderOpenButton } from "@/components/workbench/local-file-actions"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Fixed-row window virtualizer math", () => {
  it("disables virtualization at or below threshold and windows O(viewport) rows for huge lists", () => {
    const small = computeFixedWindowRange({
      scrollTop: 0,
      viewportHeight: 600,
      count: 40,
      rowHeight: 30,
      threshold: 40,
      overscan: 16,
    })
    expect(small).toEqual({
      virtualized: false,
      startIndex: 0,
      endIndex: 40,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 1200,
    })

    const huge = computeFixedWindowRange({
      scrollTop: 30_000, // row 1000
      viewportHeight: 600, // 20 visible rows
      count: 10_000,
      rowHeight: 30,
      threshold: 40,
      overscan: 10,
    })
    expect(huge.virtualized).toBe(true)
    expect(huge.startIndex).toBe(990)
    expect(huge.endIndex).toBe(1030)
    expect(huge.endIndex - huge.startIndex).toBe(40)
    expect(huge.topSpacerPx).toBe(990 * 30)
    expect(huge.bottomSpacerPx).toBe((10_000 - 1030) * 30)
    expect(huge.topSpacerPx + (huge.endIndex - huge.startIndex) * 30 + huge.bottomSpacerPx).toBe(10_000 * 30)
  })
})

describe("FileBrowser tree flattening", () => {
  it("flattens expanded nested directories and empty placeholders in exact visual order", () => {
    const entries = [
      { name: "src", path: "/repo/src", is_dir: true, is_symlink: false, size: 0, mtime: "2026-01-01T00:00:00Z" },
      { name: "empty", path: "/repo/empty", is_dir: true, is_symlink: false, size: 0, mtime: "2026-01-01T00:00:00Z" },
      { name: "closed", path: "/repo/closed", is_dir: true, is_symlink: false, size: 0, mtime: "2026-01-01T00:00:00Z" },
      { name: "README.md", path: "/repo/README.md", is_dir: false, is_symlink: false, size: 120, mtime: "2026-01-01T00:00:00Z" },
    ]
    const expanded = new Set(["/repo/src", "/repo/empty"])
    const children = {
      "/repo/src": [
        { name: "index.ts", path: "/repo/src/index.ts", is_dir: false, is_symlink: false, size: 42, mtime: "2026-01-01T00:00:00Z" },
      ],
      "/repo/empty": [],
      "/repo/closed": [
        { name: "hidden.ts", path: "/repo/closed/hidden.ts", is_dir: false, is_symlink: false, size: 10, mtime: "2026-01-01T00:00:00Z" },
      ],
    }
    const flat = flattenVisibleFileTree(entries, expanded, children)
    expect(flat.map((r) => [r.kind, r.key, r.depth])).toEqual([
      ["entry", "/repo/src", 0],
      ["entry", "/repo/src/index.ts", 1],
      ["entry", "/repo/empty", 0],
      ["empty", "/repo/empty:__empty__", 1],
      ["entry", "/repo/closed", 0],
      ["entry", "/repo/README.md", 0],
    ])
  })
})

describe("VirtualChunkList and chunkItems", () => {
  it("splits into stable fixed-size chunks and defers off-screen middle chunks while keeping pinned items mounted", () => {
    const nums = Array.from({ length: 50 }, (_, i) => i)
    const chunks = chunkItems(nums, 8)
    expect(chunks).toHaveLength(7)
    expect(chunks[0]!.start).toBe(0)
    expect(chunks[0]!.items).toHaveLength(8)
    expect(chunks[6]!.start).toBe(48)
    expect(chunks[6]!.items).toEqual([48, 49])

    const html = renderToStaticMarkup(
      <VirtualChunkList
        items={nums}
        scopeKey="test-steps"
        chunkSize={8}
        threshold={10}
        itemEstimatePx={32}
        initialAnchor="both"
        anchorable
        isItemPinned={(n) => n === 25}
        renderChunk={(chunk) => chunk.map((n) => <span key={n} data-item={n}>item-{n}</span>)}
      />
    )
    // First 2 chunks (0..15), pinned middle chunk (24..31), and last 2 chunks (40..49) are mounted;
    // unpinned middle chunk (16..23) is deferred as a height placeholder.
    expect(html).toContain('data-virtual-list="test-steps"')
    expect(html).toContain('data-item="0"')
    expect(html).toContain('data-item="25"')
    expect(html).toContain('data-item="49"')
    expect(html).not.toContain('data-item="16"')
    expect(html).toContain('data-virtual-anchor="test-steps:c2"')
  })
})

describe("Subagent detail preference, sidebar virtualization wiring, and new-tab cwd pill", () => {
  it("renders outline pill LocalFolderOpenButton with custom file-manager label", () => {
    const html = renderToStaticMarkup(
      <LocalFolderOpenButton path="/Users/t4wefan/code/demo" variant="pill" label="在文件管理器中打开" />
    )
    expect(html).toContain("在文件管理器中打开")
    expect(html).toContain("rounded-full")
  })

  it("wires dedicated subagentDetail preference (default verbose) into SubagentPanelView and virtualizes all large sidebar lists", () => {
    const sessionPage = readFileSync(path.join(root, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"), "utf8")
    expect(sessionPage).toContain("detail={prefs.subagentDetail ?? DEFAULT_SUBAGENT_DETAIL}")

    const subagentView = readFileSync(path.join(root, "components/conversation/subagent-view.tsx"), "utf8")
    expect(subagentView).not.toContain('detail="verbose"')
    expect(subagentView).toContain('detail = "verbose"')
    expect(subagentView).toContain("detail={detail}")
    expect(subagentView).toContain("<MessageScroller isolated")
    expect(subagentView).toContain("subagent_id: undefined")

    const stepsSrc = readFileSync(path.join(root, "components/conversation/steps.tsx"), "utf8")
    expect(stepsSrc).toContain("<VirtualChunkList")
    expect(stepsSrc).toContain("threadMemory.setOpened(memoryKey, v)")

    const threadSrc = readFileSync(path.join(root, "components/conversation/thread.tsx"), "utf8")
    expect(threadSrc).toContain("<LazyBlock")

    const fileBrowserSrc = readFileSync(path.join(root, "components/workbench/file-browser.tsx"), "utf8")
    expect(fileBrowserSrc).toContain("useFixedWindowRange")
    expect(fileBrowserSrc).toContain("flattenVisibleFileTree")

    const sidePanelChangesSrc = readFileSync(path.join(root, "components/conversation/side-panel-changes.tsx"), "utf8")
    const sidePanelSlotsSrc = readFileSync(path.join(root, "lib/plugins/builtin-sidepanel-slots.tsx"), "utf8")
    expect(sidePanelChangesSrc).toContain("useFixedWindowRange")
    expect(sidePanelChangesSrc).toContain("VirtualChunkList")
    expect(sidePanelSlotsSrc).toContain("detail={s.detail}")

    const panelNewTabSrc = readFileSync(path.join(root, "components/conversation/panel-new-tab.tsx"), "utf8")
    expect(panelNewTabSrc).toContain("VirtualChunkList")
    expect(panelNewTabSrc).toContain('variant="pill"')
    expect(panelNewTabSrc).toContain('t("localFile.openInFileManager")')
    // Address bar must appear right after Recent Files and before Git / Conversation Edits / SessionOverview.
    const recentIdx = panelNewTabSrc.indexOf('t("panel.recentFiles")')
    const cwdIdx = panelNewTabSrc.indexOf('data-slot="panel-new-tab-cwd"')
    const editsIdx = panelNewTabSrc.indexOf('t("panel.conversationEdits")')
    expect(recentIdx).toBeGreaterThan(-1)
    expect(cwdIdx).toBeGreaterThan(recentIdx)
    expect(editsIdx).toBeGreaterThan(cwdIdx)

    const orchesPanelSrc = readFileSync(path.join(root, "components/orches/orches-side-panel.tsx"), "utf8")
    expect(orchesPanelSrc).toContain("VirtualChunkList")

    const leftSidebarSrc = readFileSync(path.join(root, "components/workbench/workbench-sidebar.tsx"), "utf8")
    expect(leftSidebarSrc).toContain("VirtualChunkList")
    expect(leftSidebarSrc).toContain("ScrollRootContext.Provider")
  })
})
