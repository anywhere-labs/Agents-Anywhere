import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { panelStatusCapsuleClass, SidePanel, type PanelTabSpec } from "@/components/conversation/side-panel"
import { SlotRegistry, SlotRegistryContext } from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"
import { FilePreview } from "@/components/workbench/file-browser"
import { resolveMarkdownLinkTarget, resolveOpenTarget } from "@/lib/file-refs"
import { resolveRelativeDevicePath } from "@/lib/workbench/file-preview-utils"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("resolveOpenTarget (relative, Windows, POSIX, file://, and external URLs)", () => {
  it("resolves Windows relative file and url targets against Windows session cwd", () => {
    expect(
      resolveOpenTarget({ kind: "file", path: "docs/回归测试文档.md", line: 12 }, "D:\\proj")
    ).toEqual({
      kind: "file",
      path: "D:\\proj\\docs\\回归测试文档.md",
      line: 12,
    })

    expect(
      resolveOpenTarget({ kind: "url", url: "docs/回归测试文档.md#L42" }, "D:\\proj")
    ).toEqual({
      kind: "file",
      path: "D:\\proj\\docs\\回归测试文档.md",
      line: 42,
    })

    expect(
      resolveOpenTarget(
        { kind: "url", url: "/file?path=docs%2F%E5%9B%9E%E5%BD%92%E6%B5%8B%E8%AF%95%E6%96%87%E6%A1%A3.md&line=7" },
        "D:\\proj"
      )
    ).toEqual({
      kind: "file",
      path: "D:\\proj\\docs\\回归测试文档.md",
      line: 7,
    })
  })

  it("resolves POSIX relative paths, file:// URIs, Windows drive paths, and UNC shares", () => {
    expect(resolveOpenTarget({ kind: "file", path: "./a/b.md" }, "/repo")).toEqual({
      kind: "file",
      path: "/repo/a/b.md",
    })

    expect(resolveOpenTarget({ kind: "url", url: "./a/b.md#L18" }, "/repo")).toEqual({
      kind: "file",
      path: "/repo/a/b.md",
      line: 18,
    })

    expect(
      resolveOpenTarget(
        { kind: "url", url: "file:///D:/proj/docs/%E5%9B%9E%E5%BD%92.md#L15" },
        "D:\\proj"
      )
    ).toEqual({
      kind: "file",
      path: "D:/proj/docs/回归.md",
      line: 15,
    })

    expect(
      resolveOpenTarget({ kind: "url", url: "file:///Users/me/repo/README.md#L9" }, "/other")
    ).toEqual({
      kind: "file",
      path: "/Users/me/repo/README.md",
      line: 9,
    })

    expect(resolveOpenTarget({ kind: "url", url: "D:\\proj\\src\\main.ts#L5" }, "D:\\proj")).toEqual({
      kind: "file",
      path: "D:\\proj\\src\\main.ts",
      line: 5,
    })

    expect(
      resolveOpenTarget({ kind: "url", url: "\\\\fileserver\\share\\report.md" }, "D:\\proj")
    ).toEqual({
      kind: "file",
      path: "\\\\fileserver\\share\\report.md",
    })
  })

  it("keeps external web, mailto, hash, protocol-relative, and drive targets untouched", () => {
    expect(resolveOpenTarget({ kind: "url", url: "https://example.com/docs" }, "/repo")).toEqual({
      kind: "url",
      url: "https://example.com/docs",
    })
    expect(resolveOpenTarget({ kind: "url", url: "mailto:hi@example.com" }, "/repo")).toEqual({
      kind: "url",
      url: "mailto:hi@example.com",
    })
    expect(resolveOpenTarget({ kind: "url", url: "//cdn.example.com/app.js" }, "/repo")).toEqual({
      kind: "url",
      url: "//cdn.example.com/app.js",
    })
    expect(resolveOpenTarget({ kind: "url", url: "#section-1" }, "/repo")).toEqual({
      kind: "url",
      url: "#section-1",
    })
    expect(resolveOpenTarget({ kind: "drive", ref: "drive:/reports/q1.pdf" }, "/repo")).toEqual({
      kind: "drive",
      ref: "drive:/reports/q1.pdf",
    })
  })
})

describe("resolveMarkdownLinkTarget (DeviceMarkdownPreview internal links)", () => {
  it("resolves ./ and ../ relative to the current Markdown file directory on Windows and POSIX", () => {
    expect(
      resolveMarkdownLinkTarget(
        { kind: "file", path: "./sibling.md" },
        "D:\\proj\\docs\\回归测试文档.md",
        "D:\\proj",
        resolveRelativeDevicePath
      )
    ).toEqual({
      kind: "file",
      path: "D:\\proj\\docs\\sibling.md",
    })

    expect(
      resolveMarkdownLinkTarget(
        { kind: "file", path: "../README.md", line: 3 },
        "D:\\proj\\docs\\回归测试文档.md",
        "D:\\proj",
        resolveRelativeDevicePath
      )
    ).toEqual({
      kind: "file",
      path: "D:\\proj\\README.md",
      line: 3,
    })

    expect(
      resolveMarkdownLinkTarget(
        { kind: "url", url: "./nested/guide.md#L10" },
        "/repo/docs/index.md",
        "/repo",
        resolveRelativeDevicePath
      )
    ).toEqual({
      kind: "file",
      path: "/repo/docs/nested/guide.md",
      line: 10,
    })

    expect(
      resolveMarkdownLinkTarget(
        { kind: "file", path: "../CHANGELOG.md" },
        "/repo/docs/index.md",
        "/repo",
        resolveRelativeDevicePath
      )
    ).toEqual({
      kind: "file",
      path: "/repo/CHANGELOG.md",
    })
  })

  it("resolves bare relative paths against cwd while providing docRelativePath when the doc sits in a subfolder", () => {
    expect(
      resolveMarkdownLinkTarget(
        { kind: "file", path: "src/app.ts" },
        "D:\\proj\\docs\\回归测试文档.md",
        "D:\\proj",
        resolveRelativeDevicePath
      )
    ).toEqual({
      kind: "file",
      path: "D:\\proj\\src\\app.ts",
      docRelativePath: "D:\\proj\\docs\\src\\app.ts",
    })

    // Without cwd (e.g. Device > Files), bare relative links fall back to the Markdown file's directory.
    expect(
      resolveMarkdownLinkTarget(
        { kind: "file", path: "sibling.md" },
        "/repo/docs/guide.md",
        undefined,
        resolveRelativeDevicePath
      )
    ).toEqual({
      kind: "file",
      path: "/repo/docs/sibling.md",
    })
  })
})

describe("FilePreview historical relative-path self-healing and SidePanel status capsule clearance", () => {
  it("resolves a persisted relative-path tab against Windows cwd during render", () => {
    const html = renderToStaticMarkup(
      <FilePreview
        tunnelManager={null}
        device={null}
        path="docs/回归测试文档.md"
        cwd="D:\proj"
        flush
      />
    )
    expect(html).toContain("回归测试文档.md")
    expect(html).toContain('title="D:\\proj\\docs\\回归测试文档.md"')
    expect(html).toContain(">docs<")
  })

  it("offsets SidePanel ScopedStatusCapsule below sub-headers for file, files, browser, and subagent views", () => {
    expect(panelStatusCapsuleClass("file")).toBe("top-[3.25rem]")
    expect(panelStatusCapsuleClass("files")).toBe("top-12")
    expect(panelStatusCapsuleClass("browser")).toBe("top-14")
    expect(panelStatusCapsuleClass("subagent")).toBe("top-16")
    expect(panelStatusCapsuleClass("terminal")).toBe("top-2")
    expect(panelStatusCapsuleClass("diff")).toBe("top-2")
    expect(panelStatusCapsuleClass("blank")).toBe("top-2")
    expect(panelStatusCapsuleClass(null)).toBe("top-2")

    const localRegistry = new SlotRegistry()
    registerBuiltinSidePanelSlots(localRegistry)
    const tabs: PanelTabSpec[] = [{ id: "tab:1", kind: "file", path: "docs/回归测试文档.md" }]
    const html = renderToStaticMarkup(
      <SlotRegistryContext.Provider value={localRegistry}>
        <SidePanel
          tunnelManager={null}
          device={null}
          sessionId="sess-1"
          cwd="D:\proj"
          messages={[]}
          control={null}
          tabs={tabs}
          activeId="tab:1"
          onActivate={() => {}}
          onCloseTab={() => {}}
          onNewTab={() => {}}
          onOpenView={() => {}}
          onOpenPath={() => {}}
          onOpenSubagent={() => {}}
          onTerminal={() => {}}
          onClose={() => {}}
        />
      </SlotRegistryContext.Provider>
    )
    expect(html).toContain('title="D:\\proj\\docs\\回归测试文档.md"')
    expect(html).toContain("回归测试文档.md")
  })

  it("wires mobile-embed chat, panel, file preview, and drive views with the full relative-path and tab fixes", () => {
    const chatSrc = readFileSync(path.join(root, "components/mobile-embed/embed-chat-view.tsx"), "utf8")
    expect(chatSrc).toContain("resolveOpenTarget(target, sessionMetaCwd)")
    expect(chatSrc).toContain("resolveDevicePath(path, sessionMetaCwd)")

    const panelSrc = readFileSync(path.join(root, "components/mobile-embed/embed-panel-view.tsx"), "utf8")
    expect(panelSrc).toContain("sessionCwdRef.current = { key: panelSessionKey, cwd: nextCwd }")
    expect(panelSrc).toContain("const resolved = resolveDevicePath(fileRef ? fileRef.path : route.path, getActiveSessionCwd())")
    expect(panelSrc).toContain("if (isNativeExternalDocumentPath(resolved))")
    expect(panelSrc).toContain("resolveOpenTarget(target, getActiveSessionCwd())")
    expect(panelSrc).toContain("cwdPending={cwdPending}")

    const fileBrowserSrc = readFileSync(path.join(root, "components/workbench/file-browser.tsx"), "utf8")
    expect(fileBrowserSrc).toContain("const effectivePath = useMemo(() => resolveDevicePath(path, cwd), [cwd, path])")
    expect(fileBrowserSrc).toContain("const waitingForCwd = Boolean(cwdPending && effectivePath && !isAbsoluteDevicePath(effectivePath))")
    expect(fileBrowserSrc).toContain("if (!tunnelManager || !device || !effectivePath || waitingForCwd) return")

    const driveSrc = readFileSync(path.join(root, "components/mobile-embed/embed-drive-view.tsx"), "utf8")
    expect(driveSrc).toContain("setOpenFileId(null)")
    expect(driveSrc).toContain("setTab(next)")

    const sidePanelSrc = readFileSync(path.join(root, "components/conversation/side-panel.tsx"), "utf8")
    expect(sidePanelSrc).toContain("panelStatusCapsuleClass(activeTab?.kind, slotRegistry)")
    expect(sidePanelSrc).toContain("<ScopedStatusCapsule className={activeCapsuleClass} />")
  })
})
