import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { FileFallbackActionCard } from "@/components/workbench/file-browser"
import { LocalFileOpenButton, LocalFolderOpenButton } from "@/components/workbench/local-file-actions"
import { translate, type MessageKey, type Vars } from "@/lib/i18n"
import {
  buildLocalPathContextEntries,
  clearLocalOpenWithCache,
  fileManagerOpenLabel,
  fileManagerRevealLabel,
  isDesktopLocalTarget,
  isUsableLocalPath,
  openLocalPathContextMenu,
  runOpenLocalPath,
  runOpenLocalWith,
  runShowLocalInFolder,
} from "@/lib/platform/local-file-actions"

const tZh = (key: MessageKey, vars?: Vars) => translate("zh-CN", key, vars)
const tEn = (key: MessageKey, vars?: Vars) => translate("en", key, vars)

const originalWindow = globalThis.window

function installDesktopBridge(overrides: Record<string, unknown> = {}) {
  const files = {
    getPathForFile: vi.fn(() => null),
    statPath: vi.fn(async () => null),
    openPath: vi.fn(async () => ({ ok: true })),
    showInFolder: vi.fn(async () => ({ ok: true })),
    listOpenWithApps: vi.fn(async () => [
      { name: "Cursor", path: "/Applications/Cursor.app", isDefault: true },
      { name: "Visual Studio Code", path: "/Applications/Visual Studio Code.app", isDefault: false },
    ]),
    openWith: vi.fn(async () => ({ ok: true })),
    ...((overrides.files as Record<string, unknown> | undefined) ?? {}),
  }
  const showContextMenu = vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => null)
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      aaDesktop: {
        version: "3.0.0-beta.3",
        platform: "darwin",
        showContextMenu,
        ...overrides,
        files,
      },
    },
  })
  return { files, showContextMenu }
}

function clearDesktopBridge() {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: originalWindow,
  })
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

describe("local-file-actions", () => {
  beforeEach(() => {
    clearLocalOpenWithCache()
    clearDesktopBridge()
  })

  afterEach(() => {
    clearLocalOpenWithCache()
    clearDesktopBridge()
  })

  it("gates desktop local target strictly to Desktop + local device", () => {
    // Plain browser / SSR -> never local
    expect(isDesktopLocalTarget({ device: { id: "dev-local", is_local: true } })).toBe(false)

    installDesktopBridge()
    expect(isDesktopLocalTarget({ device: { id: "dev-local", is_local: true } })).toBe(true)
    expect(
      isDesktopLocalTarget({
        device: { id: "dev-remote", is_local: false },
        isLocalDevice: (id) => id === "dev-local",
      }),
    ).toBe(false)
    expect(
      isDesktopLocalTarget({
        deviceId: "dev-local",
        isLocalDevice: (id) => id === "dev-local",
      }),
    ).toBe(true)
  })

  it("validates usable local paths and rejects Windows synthetic drives root", () => {
    installDesktopBridge({ platform: "darwin" })
    expect(isUsableLocalPath("/Users/alice/project")).toBe(true)
    expect(isUsableLocalPath("relative/file.ts")).toBe(false)
    expect(isUsableLocalPath("")).toBe(false)

    installDesktopBridge({ platform: "win32" })
    expect(isUsableLocalPath("C:\\Users\\alice\\project")).toBe(true)
    expect(isUsableLocalPath("/")).toBe(false)
  })

  it("resolves OS-specific file manager labels for macOS, Windows, and Linux", () => {
    expect(fileManagerOpenLabel(tZh, "darwin")).toBe("在访达中打开")
    expect(fileManagerRevealLabel(tZh, "darwin")).toBe("在访达中显示")
    expect(fileManagerOpenLabel(tZh, "win32")).toBe("在文件资源管理器中打开")
    expect(fileManagerRevealLabel(tZh, "win32")).toBe("在文件资源管理器中显示")
    expect(fileManagerOpenLabel(tEn, "linux")).toBe("Open in File Manager")
    expect(fileManagerRevealLabel(tEn, "linux")).toBe("Show in File Manager")
  })

  it("builds file and folder native context menu entries with Finder deduplicated on folders", () => {
    installDesktopBridge({ platform: "darwin" })
    const fileEntries = buildLocalPathContextEntries(
      "/Users/alice/app.ts",
      "file",
      [
        { name: "Cursor", path: "/Applications/Cursor.app", isDefault: true },
        { name: "Visual Studio Code", path: "/Applications/Visual Studio Code.app", isDefault: false },
      ],
      tZh,
    )
    expect(fileEntries.map((e) => (e && "id" in e ? e.id : null))).toEqual([
      "local-open-default",
      "local-open-with",
      "local-reveal-in-folder",
    ])
    const openWith = fileEntries[1]
    expect(
      openWith && "submenu" in openWith ? openWith.submenu?.map((s) => (s && "label" in s ? s.label : "sep")) : [],
    ).toEqual(["Cursor（默认）", "sep", "Visual Studio Code", "sep", "选择其他应用…"])

    const folderEntries = buildLocalPathContextEntries(
      "/Users/alice/repo",
      "folder",
      [
        { name: "访达", path: "/System/Library/CoreServices/Finder.app", isDefault: true },
        { name: "Cursor", path: "/Applications/Cursor.app", isDefault: false },
      ],
      tZh,
    )
    expect(folderEntries.map((e) => (e && "id" in e ? e.id : null))).toEqual([
      "local-open-folder-fm",
      "local-open-with",
    ])
    const folderSub = folderEntries[1]
    expect(
      folderSub && "submenu" in folderSub ? folderSub.submenu?.map((s) => (s && "label" in s ? s.label : "sep")) : [],
    ).toEqual(["Cursor", "sep", "选择其他应用…"])
  })

  it("async-populates native Open With submenu on local Desktop context menu and dispatches selection", async () => {
    const { files, showContextMenu } = installDesktopBridge({ platform: "darwin" })
    showContextMenu.mockResolvedValueOnce("local-open-with-app:/Applications/Visual Studio Code.app")

    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    const fakeEvent = {
      clientX: 120,
      clientY: 200,
      preventDefault,
      stopPropagation,
    } as unknown as MouseEvent

    const handled = openLocalPathContextMenu(fakeEvent, {
      path: "/Users/alice/readme.md",
      kind: "file",
      isLocal: true,
      t: tZh,
      buildEntries: (localEntries) => [
        { id: "open", label: "打开文件", onSelect: vi.fn() },
        { type: "separator" },
        ...localEntries,
      ],
    })

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)

    await flushMicrotasks()

    expect(showContextMenu).toHaveBeenCalledTimes(1)
    expect(files.openWith).toHaveBeenCalledWith(
      "/Users/alice/readme.md",
      "/Applications/Visual Studio Code.app",
    )
  })

  it("invokes openPath, showInFolder, and openWith helpers cleanly", async () => {
    const { files } = installDesktopBridge({ platform: "darwin" })
    expect(await runOpenLocalPath("/Users/alice/repo", tZh)).toBe(true)
    expect(files.openPath).toHaveBeenCalledWith("/Users/alice/repo")

    expect(await runShowLocalInFolder("/Users/alice/repo/a.ts", tZh)).toBe(true)
    expect(files.showInFolder).toHaveBeenCalledWith("/Users/alice/repo/a.ts")

    expect(await runOpenLocalWith("/Users/alice/repo/a.ts", null, tZh)).toBe(true)
    expect(files.openWith).toHaveBeenCalledWith("/Users/alice/repo/a.ts", null)
  })

  it("renders local Open With controls on local Desktop fallback cards and hides them on remote devices", () => {
    installDesktopBridge({ platform: "darwin" })
    const localHtml = renderToStaticMarkup(
      <div>
        <LocalFolderOpenButton path="/Users/alice/repo" />
        <LocalFileOpenButton path="/Users/alice/archive.zip" variant="outline" />
        <FileFallbackActionCard
          path="/Users/alice/archive.zip"
          name="archive.zip"
          size={20 * 1024 * 1024}
          reason="binary"
          driveEnabled={false}
          isLocalDesktop={true}
          onDownload={vi.fn()}
        />
      </div>,
    )
    expect(localHtml).toContain("在访达中打开")
    expect(localHtml).toContain("使用默认应用打开")
    expect(localHtml).toContain("打开方式")

    const remoteHtml = renderToStaticMarkup(
      <FileFallbackActionCard
        path="/Users/alice/archive.zip"
        name="archive.zip"
        size={20 * 1024 * 1024}
        reason="binary"
        driveEnabled={false}
        isLocalDesktop={false}
        onDownload={vi.fn()}
      />,
    )
    expect(remoteHtml).not.toContain("使用默认应用打开")
    expect(remoteHtml).not.toContain("打开方式")
  })
})
