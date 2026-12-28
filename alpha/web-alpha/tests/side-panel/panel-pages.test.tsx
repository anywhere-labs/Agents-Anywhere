// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableCSSFileLoading":false,"handleDisabledFileLoadingAsSuccess":true}}
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setLocale } from "@/components/i18n-provider"
import { SlotCard } from "@/components/conversation/panel-session-slots"
import { SidePanel } from "@/components/conversation/side-panel"
import { PanelNewTab } from "@/components/conversation/panel-new-tab"
import { PanelPorts, portRows } from "@/components/conversation/panel-ports"
import { FileBrowser, FilePreview, FileFallbackActionCard } from "@/components/workbench/file-browser"
import { panelProgress, latestPlan, isLocalPage, nestedFileQuery } from "@/lib/workbench/panel-files"
import * as nativeUi from "@/lib/mobile-embed/native-ui"
import { buildLocalPage } from "@/lib/workbench/local-page"
import type { Control, Message, ReadFileResult } from "@/lib/types/v3"
import type { DeviceTunnelManager, PreviewInfo } from "@/lib/mesh/device-tunnel"
import { SlotRegistry, SlotRegistryContext } from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"

beforeEach(() => setLocale("en"))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const device = { id: "panel-test", mode_hint: "normal", presence: "online" } as const
const edit = { path: "docs/test.HTML", status: "modified" as const, additions: 7, deletions: 2, lines: [] }
const control: Control = { state: "idle", steer: "native", pending: [], queued: [] }
const msg: Message = {
  role: "assistant",
  seq: 1,
  id: "m",
  turn_id: "turn",
  done: true,
  created_at: "2025-05-06",
  parts: [
    {
      type: "plan",
      entries: [
        { content: "Read copy", status: "completed" },
        { content: "Check on phone", status: "in_progress" },
      ],
    },
  ],
}
const entry = (name: string) => ({
  name,
  path: "/repo/" + name,
  is_symlink: false,
  is_dir: false,
  size: 9,
  mtime: null,
})
function read(path: string, content: string): ReadFileResult {
  return {
    path,
    content,
    offset: 0,
    bytes_read: content.length,
    eof: true,
    encoding: "utf8",
    mtime: "2025-05-06",
    size: content.length,
  }
}
const manager = (methods: Partial<Record<keyof DeviceTunnelManager, unknown>>) =>
  methods as unknown as DeviceTunnelManager
function preview(path: string, text: string, targetLine?: number) {
  const open = vi.fn()
  const tm = manager({
    statFile: async () => ({ size: text.length, mtime: "2025-05-06" }),
    readFile: async () => read(path, text),
  })
  const result = render(
    <FilePreview
      tunnelManager={tm}
      device={device}
      path={path}
      cwd="/repo"
      flush
      onFolder={open}
      targetLine={targetLine}
    />
  )
  return { ...result, open }
}

describe("new conversation tab", () => {
  it("promotes a changed output only when settled, never invents a plan, excludes duplicates and deleted files", () => {
    const recent = [
      { path: "/repo/docs/test.HTML", at: 2 },
      { path: "main.ts", at: 1 },
    ]
    expect(latestPlan([])).toEqual([])
    const plan = latestPlan([msg])
    expect(panelProgress(plan, control, [edit], recent).output).toBeUndefined()
    expect(panelProgress([], null, [edit], recent).output).toBeUndefined()
    expect(panelProgress([], control, [edit], recent, "/repo", true).output).toBeUndefined()
    expect(panelProgress([], control, [{ ...edit, status: "deleted" }], recent).output).toBeUndefined()
    expect(panelProgress([], control, [edit], recent, "/repo")).toMatchObject({
      output: edit.path,
      rest: [recent[1]],
    })
  })
  it("discloses plan, child and background output in place, then collapses history when finished", () => {
    const registry = new SlotRegistry()
    registerBuiltinSidePanelSlots(registry)
    const agent = vi.fn()
    const renderTab = (done: boolean) => {
      const status = done ? "completed" : "running"
      return (
        <SlotRegistryContext.Provider value={registry}>
          <PanelNewTab
            device={device}
            sessionId="active"
            cwd="/repo"
            tunnelManager={null}
            messages={done ? [] : [msg]}
            tabs={[]}
            currentTabId="blank"
            activeTabId="blank"
            edits={[edit]}
            onOpen={vi.fn()}
            onOpenPath={vi.fn()}
            onCloseTab={vi.fn()}
            onActivateTab={vi.fn()}
            onOpenSubagent={agent}
            control={{
              ...control,
              state: done ? "idle" : "running",
              slots: [
                {
                  kind: "timeline",
                  status,
                  updated_at: "2025-05-06",
                  role: "subagent",
                  id: "child1",
                  title: "Review",
                  summary: "Comparing IME states",
                },
              ],
              background: [
                {
                  id: "job",
                  kind: "shell",
                  started_at: "2025-05-06",
                  status,
                  title: "Build",
                  output_tail: "Stage A\n8/12",
                },
              ],
            }}
          />
        </SlotRegistryContext.Provider>
      )
    }
    const view = render(renderTab(false))
    expect(screen.queryByText("Read copy")).toBeNull()
    fireEvent.click(screen.getByText("Check on phone"))
    expect(screen.getByText("Read copy")).toBeTruthy()
    fireEvent.click(screen.getByText("Review"))
    expect(screen.getByText("Comparing IME states")).toBeTruthy()
    fireEvent.click(screen.getByText("Open subagent chat"))
    expect(agent).toHaveBeenCalledWith("child1", "Review")
    fireEvent.click(screen.getByText("Build"))
    expect(screen.getByText(/Stage A/)).toBeTruthy()
    expect(screen.queryByText("Stop")).toBeNull()
    view.rerender(renderTab(true))
    expect(screen.queryByText("Build")).toBeNull()
    fireEvent.click(screen.getByText("Task history"))
    expect(screen.getByText("Build")).toBeTruthy()
  })
  it("opens search with /, ignores IME and editing targets, accepts port shorthand, and returns to empty state", () => {
    const open = vi.fn()
    render(
      <>
        <textarea />
        <PanelNewTab
          device={device}
          sessionId="empty"
          cwd="/repo"
          tunnelManager={null}
          messages={[]}
          control={null}
          tabs={[]}
          currentTabId="blank"
          activeTabId="blank"
          onOpen={vi.fn()}
          onOpenPath={vi.fn()}
          onCloseTab={vi.fn()}
          onActivateTab={vi.fn()}
          onOpenBrowserUrl={open}
        />
      </>
    )
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "/" })
    fireEvent.keyDown(window, { key: "/", isComposing: true })
    expect(screen.getByText("repo")).toBeTruthy()
    fireEvent.keyDown(window, { key: "/" })
    const input = screen.getByPlaceholderText("Find a file or enter a URL")
    fireEvent.change(input, { target: { value: ":5173" } })
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    expect(open).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: "Enter" })
    expect(open).toHaveBeenCalledWith(":5173")
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.getByText("repo")).toBeTruthy()
  })
})

describe("browser and local resources", () => {
  it("coalesces equivalent loopbacks, retains public status, and only forwards after confirmation", () => {
    const port = { host: "localhost", port: 5173, bind_address: "127.0.0.1", process_name: "vite", pid: null }
    const existing = {
      local_host: "127.0.0.1",
      local_port: 5173,
      preview_id: "p",
      visibility: "public",
      status: "active",
      url: "https://example.org",
    } as PreviewInfo
    const forward = vi.fn(),
      visit = vi.fn()
    const ports = portRows([port, { ...port, host: "::1" }, { ...port, port: 8000 }], [existing])
    expect(ports.size).toBe(2)
    render(
      <PanelPorts
        rows={ports}
        busy={false}
        available
        forward={forward}
        visit={visit}
        close={vi.fn()}
        external={vi.fn()}
      />
    )
    fireEvent.click(screen.getByText("5173"))
    expect(visit).toHaveBeenCalledWith(existing)
    fireEvent.click(screen.getByText("8000"))
    expect(forward).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText("Start and open"))
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ port: 8000 }))
  })
  it("only reads listed, bounded, non-symlink siblings and falls back on missing resources", async () => {
    const load = vi.fn(async (path: string) =>
      read(path, path.endsWith(".css") ? "body{background:url(./tile.png)}" : "asset")
    )
    const html =
      '<title>Calendar</title><base href="https://example.org/"><link rel="stylesheet" href="a.css"><script src="./week.js"></script><img src="../bad.jpg"><img src="big.jpg"><img src="link.png"><img src="%2e%2e%2fbad.jpg">'
    const result = await buildLocalPage(
      html,
      "/repo/demo.htm",
      {
        list: async () => ({
          path: "/repo",
          parent: "/",
          truncated: false,
          entries: [
            entry("a.css"),
            entry("week.js"),
            entry("tile.png"),
            { ...entry("big.jpg"), size: 30e6 },
            { ...entry("link.png"), is_symlink: true },
          ],
        }),
        read: load,
      },
      new AbortController().signal
    )
    expect(load.mock.calls.map(([path]) => path).sort()).toEqual([
      "/repo/a.css",
      "/repo/tile.png",
      "/repo/week.js",
    ])
    expect(result).toMatchObject({ title: "Calendar", missing: true })
    expect(result.src).toContain("data:text/javascript;base64")
    expect(result.src).toContain("Content-Security-Policy")
    expect(result.src).not.toContain("<base ")
  })
  it("preserves root attributes, trims local references and leaves valid CSS for missing resources", async () => {
    const html = `<!doctype html><html class="dark" lang="zh-CN" data-theme="night">
      <head><style>@font-face{src:url(font.woff2) format("woff2")}body{cursor:url(missing.png), auto}</style></head>
      <body><img src="   data:image/png;base64,AA==  "><a href=" #jump">Jump</a></body></html>`
    const result = await buildLocalPage(
      html,
      "/repo/index.html",
      {
        list: async () => ({ path: "/repo", parent: "/", truncated: false, entries: [] }),
        read: vi.fn(),
      },
      new AbortController().signal
    )
    expect(result.src).toContain('<html class="dark" lang="zh-CN" data-theme="night">')
    expect(result.src).toContain('src:url("about:invalid") format("woff2")')
    expect(result.src).toContain('cursor:url("about:invalid"), auto')
    expect(result.src).toContain('src="data:image/png;base64,AA=="')
    expect(result.src).toContain("#jump")
  })
  it("propagates cancellation during the last asset read instead of returning a partial page", async () => {
    const abort = new AbortController()
    const error = new DOMException("Cancelled", "AbortError")
    const page = buildLocalPage(
      '<img src="test.png">',
      "/repo/abort.html",
      {
        list: async () => ({ path: "/repo", parent: "/", truncated: false, entries: [entry("test.png")] }),
        read: async () => {
          abort.abort(error)
          throw error
        },
      },
      abort.signal
    )
    await expect(page).rejects.toBe(error)
  })
  it("offers the source when the local document cannot be built", async () => {
    vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementationOnce(() => {
      throw new Error("unavailable")
    })
    const { container } = preview("/repo/error.html", "<body>hello</body>")
    expect(await screen.findByText(/Can’t preview this page/)).toBeTruthy()
    expect(container.querySelector("iframe")).toBeNull()
    fireEvent.click(screen.getByText("Source"))
    expect(container.querySelector("[data-line]")).toBeTruthy()
  })
  it("keeps the local page and its assets mounted when cancelling edits", async () => {
    const path = "/repo/edit.html"
    const content = '<title>Original</title><img src="icon.png">'
    const listDirs = vi.fn(async () => ({ path: "/repo", entries: [entry("icon.png")] }))
    const readFile = vi.fn(async (_device: unknown, p: string) => read(p, p === path ? content : "icon"))
    const tm = manager({
      listDirs,
      readFile,
      statFile: async () => ({ size: content.length, mtime: "2025-05-06" }),
    })
    const { container } = render(
      <FilePreview path={path} device={device} tunnelManager={tm} onFolder={vi.fn()} flush />
    )
    const frame = await screen.findByTitle("Original")
    fireEvent.click(screen.getByLabelText("More actions"))
    fireEvent.click(await screen.findByText("Edit"))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "discarded" } })
    expect(container.querySelector("iframe")).toBe(frame)
    fireEvent.click(screen.getByText("Cancel"))
    expect(await screen.findByTitle("Original")).toBe(frame)
    expect(listDirs).toHaveBeenCalledTimes(1)
    expect(readFile.mock.calls.map(([, p]) => p)).toEqual([path, "/repo/icon.png"])
  })
  it("only claims Find with focus in the file view and no modal or editable target", async () => {
    const { container } = preview("/repo/find.ts", "const find = true")
    const button = await screen.findByLabelText("Find in file")
    const outside = document.createElement("button")
    container.append(outside)
    outside.focus()
    expect(fireEvent.keyDown(outside, { key: "f", ctrlKey: true })).toBe(true)
    const modal = document.createElement("div")
    modal.setAttribute("role", "dialog")
    modal.setAttribute("aria-modal", "true")
    container.append(modal)
    const modalButton = document.createElement("button")
    modal.append(modalButton)
    modalButton.focus()
    expect(fireEvent.keyDown(modalButton, { key: "f", ctrlKey: true })).toBe(true)
    button.focus()
    expect(fireEvent.keyDown(button, { key: "f", metaKey: true })).toBe(true)
    modal.remove()
    const editor = document.createElement("div")
    editor.setAttribute("contenteditable", "plaintext-only")
    editor.tabIndex = 0
    button.parentElement!.append(editor)
    editor.focus()
    expect(fireEvent.keyDown(editor, { key: "f", ctrlKey: true })).toBe(true)
    expect(container.querySelector('[data-slot="code-preview-find-bar"]')).toBeNull()
    button.focus()
    expect(fireEvent.keyDown(button, { key: "f", metaKey: true })).toBe(false)
    expect(container.querySelector('[data-slot="code-preview-find-bar"]')).toBeTruthy()
  })
  it("preserves the sandbox DOM through source and phone width changes", async () => {
    expect(isLocalPage("SITE.HTM")).toBe(true)
    const { container } = preview("/repo/test.htm", "<title>Preview title</title><button>Try</button>")
    const iframe = await screen.findByTitle("Preview title")
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts")
    fireEvent.click(screen.getByLabelText("Phone width"))
    expect(iframe.className).toContain("max-w-[390px]")
    fireEvent.click(screen.getByText("Source"))
    expect(container.querySelector("[data-line]")).toBeTruthy()
    fireEvent.click(screen.getByText("Preview"))
    expect(container.querySelector("iframe")).toBe(iframe)
  })
})

describe("file pages", () => {
  it.each([
    ["csv", "a,b\n1,2", "Table"],
    ["json", '{"x":1}', "Structure"],
    ["svg", "<svg></svg>", "Preview"],
  ])("switches %s to source", async (ext, content, mode) => {
    const { container } = preview("/repo/a." + ext, content)
    expect(await screen.findByText(mode)).toBeTruthy()
    fireEvent.click(screen.getByText("Source"))
    expect(container.querySelector("[data-line]")).toBeTruthy()
  })
  it("opens the parent folder, keeps the cited line pinned during find, and leaves IME Escape alone", async () => {
    const { container, open } = preview("/repo/pkg/main.ts", "function run(){}\nrun()", 2)
    fireEvent.click(await screen.findByText("pkg"))
    expect(open).toHaveBeenCalledWith("/repo/pkg")
    fireEvent.click(await screen.findByLabelText("Find in file"))
    const input = screen.getByRole("textbox")
    fireEvent.change(input, { target: { value: "run" } })
    fireEvent.keyDown(input, { key: "Escape", isComposing: true })
    expect(screen.getByRole("textbox")).toBe(input)
    fireEvent.keyDown(input, { key: "Escape" })
    expect(container.querySelector('[data-line="2"]')?.getAttribute("data-highlighted-line")).toBe("true")
  })
  it.each([
    [true, 22, "Open with default app"],
    [false, 10, "Download"],
    [false, 11, "Save to Cloud Drive"],
  ])("selects one primary fallback for local=%s size=%s", (local, size, label) => {
    const { container } = render(
      <FileFallbackActionCard
        path="/repo/book.zip"
        name="book.zip"
        reason="binary"
        size={size * 1024 * 1024}
        isLocalDesktop={local}
        mtime="bad date"
        driveEnabled
        onDownload={vi.fn()}
        onSaveToDrive={vi.fn()}
      />
    )
    const primary = container.querySelectorAll("button.bg-foreground")
    expect(primary).toHaveLength(1)
    expect(primary[0].textContent).toBe(label)
    expect(container.textContent).not.toContain("Invalid Date")
    if (size > 10) expect(screen.queryByText("Download")).toBeNull()
  })
  it("consumes a folder request once, preserves navigation across heartbeats and resets search on a repeat", async () => {
    const listDirs = vi.fn(async (_device: unknown, path: string) => ({
      path,
      parent: "/repo",
      entries: [entry(path === "/repo/docs" ? "inside.ts" : "outside.ts")],
    }))
    const tm = manager({ listDirs })
    const tree = (nonce: number, target = device) => (
      <FileBrowser
        device={target}
        tunnelManager={tm}
        initialPath="/repo"
        folderRequest={{ path: "/repo/docs", nonce }}
        inPanel
        layout="stack"
        flush
      />
    )
    const view = render(tree(1))
    expect(await screen.findByText("inside.ts")).toBeTruthy()
    fireEvent.click(screen.getByLabelText("/repo"))
    expect(await screen.findByText("outside.ts")).toBeTruthy()
    view.rerender(tree(1, { ...device }))
    await Promise.resolve()
    expect(listDirs.mock.calls.map(([, path]) => path)).toEqual(["/repo/docs", "/repo"])
    expect(screen.getByText("outside.ts")).toBeTruthy()
    view.rerender(tree(2))
    expect(await screen.findByText("inside.ts")).toBeTruthy()
    fireEvent.click(screen.getByLabelText("Find a file"))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "query" } })
    view.rerender(tree(3))
    expect(screen.queryByRole("textbox")).toBeNull()
    await waitFor(() => expect(listDirs).toHaveBeenCalledTimes(4))
    expect(screen.getByText("inside.ts")).toBeTruthy()
  })
  it("retries an empty path search by name inside its subdirectory on older devices", async () => {
    const searchFiles = vi
      .fn()
      .mockResolvedValueOnce({ entries: [] })
      .mockResolvedValueOnce({
        entries: [{ ...entry("test.ts"), path: "test.ts" }],
        truncated: false,
      })
    const go = vi.fn()
    const tm = manager({ listDirs: async () => ({ path: "/repo", entries: [] }), searchFiles })
    render(
      <FileBrowser
        device={device}
        tunnelManager={tm}
        initialPath="/repo"
        inPanel
        onOpenFile={go}
        layout="stack"
        flush
      />
    )
    fireEvent.click(await screen.findByLabelText("Find a file"))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "docs/test" } })
    fireEvent.click(await screen.findByTitle("/repo/docs/test.ts"))
    expect(searchFiles.mock.calls).toEqual([
      [device, "/repo", "docs/test"],
      [device, "/repo/docs", "test"],
    ])
    expect(go).toHaveBeenCalledWith("/repo/docs/test.ts")
    expect(nestedFileQuery("C:\\repo", "src\\app")).toEqual({ folder: "C:\\repo\\src", name: "app" })
    for (const query of ["file.ts", "../outside", "docs/../test", "C:/src/app", "/tmp/test", "~/test"])
      expect(nestedFileQuery("/repo", query)).toBeUndefined()
  })
  it("shows Git labels in the tree and path matches on one line without diff controls", async () => {
    const go = vi.fn()
    const searchFiles = vi.fn(async () => ({
      entries: [{ ...entry("test.HTML"), path: "/repo/docs/test.HTML" }, entry("docs/specs/tes-t.ts")],
      truncated: false,
    }))
    const tm = manager({
      listDirs: async () => ({ path: "/repo", entries: [entry("readme.ts")] }),
      gitStatus: async () => ({ modified: ["readme.ts"] }),
      searchFiles,
    })
    render(
      <FileBrowser
        device={device}
        tunnelManager={tm}
        initialPath="/repo"
        inPanel
        selectedPath="readme.ts"
        onOpenFile={go}
        layout="stack"
        flush
      />
    )
    expect((await screen.findByText("readme.ts")).closest("[data-active]")).toBeTruthy()
    expect(await screen.findByText("Modified")).toBeTruthy()
    expect(screen.queryByLabelText("Show changes in this chat")).toBeNull()
    fireEvent.click(screen.getByLabelText("Find a file"))
    const field = screen.getByRole("textbox")
    fireEvent.change(field, { target: { value: "docs/test" } })
    const match = await screen.findByTitle("/repo/docs/test.HTML")
    expect(searchFiles).toHaveBeenCalledTimes(1)
    expect(searchFiles).toHaveBeenCalledWith(device, "/repo", "docs/test")
    expect(within(match).getByText("test").className).toContain("font-semibold")
    expect(within(match).getByText("docs").className).toContain("font-semibold")
    expect(match.textContent).not.toMatch(/[+−]\d/)
    const fuzzy = screen.getByTitle("/repo/docs/specs/tes-t.ts")
    expect(within(fuzzy).getByText("tes").className).toContain("font-semibold")
    fireEvent.click(match)
    expect(go).toHaveBeenCalledWith("/repo/docs/test.HTML")
    fireEvent.keyDown(field, { key: "Escape" })
    expect(screen.getByText("readme.ts")).toBeTruthy()
  })
})

describe("host actions and viewer ownership", () => {
  it("only subscribes after opening a log, and stops through the advertised slot capability", async () => {
    const stopSlot = vi.fn(async () => undefined)
    const watchSlot = vi.fn((_device: unknown, _session: string, _slot: string, signal: AbortSignal) => ({
      async *[Symbol.asyncIterator]() {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
      },
    }))
    const tm = manager({ watchSlot, stopSlot })
    const log = (available: boolean) => (
      <SlotCard
        device={device}
        sessionId="chat"
        tunnelManager={tm}
        active
        slot={{
          id: "task",
          status: "running",
          title: "Run checks",
          kind: "log",
          role: "command",
          updated_at: "2026-12-20",
          capabilities: { interrupt: { available, supported: true } },
        }}
      />
    )
    const view = render(log(false))
    expect(watchSlot).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText("Run checks"))
    await waitFor(() => expect(watchSlot).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("Stop")).toBeNull()
    view.rerender(log(true))
    fireEvent.click(screen.getByText("Stop"))
    await waitFor(() => expect(stopSlot).toHaveBeenCalledWith(device, "chat", "task"))
    fireEvent.click(screen.getByText("Run checks"))
    expect(watchSlot.mock.calls[0][3].aborted).toBe(true)
  })
  it("keeps the disabled download label short and explains the size limit separately", async () => {
    const tm = manager({
      statFile: async () => ({ size: 20 * 1024 * 1024, mtime: "2025-05-06", kind: "file" }),
    })
    render(
      <FilePreview device={device} path="/repo/archive.zip" tunnelManager={tm} onFolder={vi.fn()} flush />
    )
    await screen.findByText(/exceeds the direct download limit/)
    fireEvent.click(screen.getByLabelText("More actions"))
    const download = await screen.findByRole("button", { name: "Download" })
    expect(download.hasAttribute("disabled")).toBe(true)
    expect(download.title).toContain("direct download limit")
  })
  it("keeps PDF open and download in the host header only", async () => {
    // Mount off-document to check the host header without navigating the test browser to a PDF.
    const path = "/repo/guide.pdf"
    const data = { ...read(path, btoa("%PDF")), encoding: "base64" }
    const tm = manager({ statFile: async () => ({ size: 4, mtime: data.mtime }), readFile: async () => data })
    const { container } = render(
      <FilePreview device={device} path={path} tunnelManager={tm} onFolder={vi.fn()} flush />,
      { container: document.createElement("div") }
    )
    const frame = await within(container).findByTitle("guide.pdf")
    const header = within(container).getByLabelText("File location").parentElement!
    expect(frame.tagName).toBe("IFRAME")
    expect(container.querySelectorAll('[data-slot="pdf-file-viewer"]')).toHaveLength(1)
    expect(within(header).getByLabelText("Open PDF in new tab")).toBeTruthy()
    expect(within(header).getByLabelText("Download")).toBeTruthy()
    expect(frame.parentElement?.querySelector("button")).toBeNull()
    vi.spyOn(nativeUi, "isNativeMobileBridgeActive").mockReturnValue(true)
    const open = vi.spyOn(nativeUi, "nativeOpenFile").mockImplementation(() => {})
    fireEvent.click(within(header).getByLabelText("Open PDF in new tab"))
    expect(open).toHaveBeenCalledWith(device.id, path)
  })
  it("dispatches a registered viewer without replacing the built-in toolbar", async () => {
    const registry = new SlotRegistry()
    registry.register({ name: "file.viewer", key: "code" }, ({ content, path }) => (
      <div>{path + "=" + content}</div>
    ))
    const path = "/repo/custom.ts"
    const tm = manager({
      statFile: async () => ({ size: 5, mtime: "2025-05-06" }),
      readFile: async () => read(path, "hello"),
    })
    render(
      <SlotRegistryContext.Provider value={registry}>
        <FilePreview tunnelManager={tm} device={device} path={path} cwd="/repo" onFolder={vi.fn()} flush />
      </SlotRegistryContext.Provider>
    )
    expect(await screen.findByText("/repo/custom.ts=hello")).toBeTruthy()
    expect(screen.getByLabelText("File location")).toBeTruthy()
  })
})

describe("shared SidePanel shell", () => {
  it("routes file-backed HTML to the browser outlet, but renders custom group tabs independently", () => {
    const registry = new SlotRegistry()
    registerBuiltinSidePanelSlots(registry)
    const entry = registry.getKeyed("sidepanel.view", "browser")!
    registry.register(
      { name: "sidepanel.view", key: "browser", meta: entry.meta, priority: 1 },
      ({ tab }) => <span data-testid="local-browser">{tab.path}</span>
    )
    const props = {
      sessionId: "test",
      device,
      tunnelManager: null,
      cwd: "/repo",
      messages: [],
      control: null,
      onOpenPath: vi.fn(),
      onOpenView: vi.fn(),
      onActivate: vi.fn(),
      onClose: vi.fn(),
      onNewTab: vi.fn(),
      onCloseTab: vi.fn(),
      onTerminal: vi.fn(),
      onOpenSubagent: vi.fn(),
    }
    const panel = (group: boolean) => (
      <SlotRegistryContext.Provider value={registry}>
        <SidePanel
          {...props}
          activeId="tab"
          tabs={
            group
              ? [{ id: "tab", kind: "blank", title: "Group settings" }]
              : [{ id: "tab", kind: "file", path: "docs/site.HTM" }]
          }
          customTabs={
            group
              ? {
                  icon: () => null,
                  render: (id, active) => (active ? <span>Group content {id}</span> : null),
                }
              : undefined
          }
        />
      </SlotRegistryContext.Provider>
    )
    const view = render(panel(false))
    expect(screen.getByTestId("local-browser").textContent).toBe("docs/site.HTM")
    const bar = view.container.querySelector('[data-slot="panel-tabbar"]')
    expect(bar).toBeTruthy()
    view.rerender(panel(true))
    expect(view.container.querySelector('[data-slot="panel-tabbar"]')).toBe(bar)
    expect(screen.getByText("Group settings")).toBeTruthy()
    expect(screen.getByText("Group content tab")).toBeTruthy()
    expect(screen.queryByTestId("local-browser")).toBeNull()
    expect(screen.queryByText("Find a file or enter a URL")).toBeNull()
  })
})
