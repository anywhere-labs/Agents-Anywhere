// @vitest-environment happy-dom
import { cleanup, render, renderHook, screen, fireEvent, act, waitFor } from "@testing-library/react"
import { describe, it, vi, expect, afterEach, beforeEach } from "vitest"
import * as previews from "@/lib/attachments/previews"
import { useWorkspace } from "@/components/conversation/changes/use-workspace"
import { change, isFresh } from "@/lib/workbench/change-files"
import type { Message } from "@/lib/types/v3"
import { ChangesTab, conversationEdits } from "@/components/conversation/side-panel-changes"
import { setLocale } from "@/components/i18n-provider"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { parseUnifiedDiff } from "@/lib/workbench/unified-diff"
import { DOWNLOAD_MAX_BYTES, sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"

let width = 480
vi.mock("@/hooks/use-element-width", () => ({ useElementWidth: () => [undefined, width] }))
const device = { id: "mac", presence: "online", mode_hint: "normal" } as const
const base = { device, cwd: "/repo", messages: [], active: true }
const head = "diff --git a/src/phase.ts b/src/phase.ts\n"
const staged = head + "@@ -4 +4 @@\n-const age = 29.53\n+const age = 29.53059\n"
const work = head + "@@ -2 +2 @@\n-old\n+new\n@@ -18 +19 @@\n-floor(x)\n+round(x)\n"
const second = "diff --git a/old.css b/old.css\ndeleted file mode 100644\n@@ -1 +0,0 @@\n-removed\n"
const chat = parseUnifiedDiff(head + "@@ -9 +9,3 @@\n-a\n+b\n+c\n+d\n")
const status = {
  is_repo: true,
  branch: "review",
  staged: ["src/phase.ts"],
  modified: ["src/phase.ts", "old.css"],
  untracked: ["test.ts"],
  conflicted: [],
}
function api(overrides: Record<string, unknown> = {}) {
  return {
    gitStatus: vi.fn(async () => status),
    gitDiff: vi.fn(async (_: unknown, __: string, opts: { staged: boolean }) => ({
      is_repo: true,
      diff: opts.staged ? staged : work + second,
    })),
    ...overrides,
  } as unknown as DeviceTunnelManager
}
const clean = () =>
  api({
    gitStatus: async () => ({ is_repo: true, clean: true, branch: "main" }),
    gitDiff: async () => ({ diff: "" }),
  })
const button = (name: string) => screen.getByRole("button", { name })
const click = (name: string) => fireEvent.click(button(name))
const open = async (path: string, index = 0) => fireEvent.click((await screen.findAllByTitle(path))[index])
const ready = () => screen.findByText("review")
beforeEach(() => {
  width = 480
  setLocale("zh-CN")
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("file review interactions", () => {
  it("follows the first edit before interaction and avoids compact styling before measurement", async () => {
    width = 0
    const props = { ...base, tunnelManager: api() }
    const { rerender, container } = render(<ChangesTab {...props} />)
    await ready()
    rerender(<ChangesTab {...props} edits={chat} />)
    expect(button("本次对话").getAttribute("aria-pressed")).toBe("true")
    await open("src/phase.ts")
    expect(container.querySelector("section")?.textContent).toContain("+3")
    expect(container.querySelector("[data-line-number]")?.children).toHaveLength(3)
    width = 320
    rerender(<ChangesTab {...props} edits={chat} />)
    expect(container.querySelector("section")?.textContent).not.toContain("+3")
    expect(container.querySelector("[data-line-number]")?.children).toHaveLength(2)
  })
  it.each(["tree", "group", "search", "refresh"])(
    "keeps workspace %s interaction when the first tool edit arrives",
    async (action) => {
      const props = { ...base, tunnelManager: api() }
      const { rerender } = render(<ChangesTab {...props} />)
      await ready()
      const group = screen.getByRole("button", { name: /已暂存/ })
      if (action === "tree") click("目录树")
      if (action === "group") fireEvent.click(group)
      if (action === "search") fireEvent.keyDown(group, { key: "/" })
      if (action === "refresh") click("刷新改动")
      rerender(<ChangesTab {...props} edits={chat} />)
      expect(screen.getByText("review")).toBeTruthy()
      if (action === "group") expect(group.getAttribute("aria-expanded")).toBe("false")
      if (action === "search") expect(screen.getByLabelText("搜索改动的文件")).toBeTruthy()
      if (action === "tree") expect(button("列表")).toBeTruthy()
      await waitFor(() =>
        expect(props.tunnelManager.gitStatus).toHaveBeenCalledTimes(action === "refresh" ? 2 : 1)
      )
    }
  )
  it("lets Escape dismiss the comparison popover before returning to the list", async () => {
    render(<ChangesTab {...base} tunnelManager={api()} />)
    await open("src/phase.ts", 1)
    const trigger = button("切换比较范围")
    fireEvent.click(trigger)
    await screen.findByText("HEAD → 暂存区")
    expect(trigger.hasAttribute("data-popup-open")).toBe(true)
    fireEvent.keyDown(trigger, { key: "Escape" })
    expect(button("返回改动")).toBeTruthy()
    await waitFor(() => expect(trigger.hasAttribute("data-popup-open")).toBe(false))
    fireEvent.keyDown(trigger, { key: "Escape" })
    expect(screen.queryByRole("button", { name: "返回改动" })).toBeNull()
  })
  it.each([3, 200])("keeps a common split seam with wrapping off for %i rows", async (length) => {
    width = 924
    const edits = parseUnifiedDiff(
      head + "@@ -1 +1 @@\n-" + "x".repeat(350) + "\n+short\n" + " same\n".repeat(length)
    )
    const { container } = render(<ChangesTab {...base} tunnelManager={clean()} edits={edits} />)
    await open("src/phase.ts")
    if (length < 150) {
      fireEvent.click(screen.getByRole("button", { name: "文件操作 · phase.ts" }))
      fireEvent.click(await screen.findByText("关闭自动换行"))
    }
    const rows = container.querySelectorAll<HTMLElement>("[data-diff-row]")
    expect(rows.length).toBeGreaterThan(1)
    if (length > 150) expect(rows.length).toBeLessThan(length)
    for (const row of rows) {
      expect(row.classList.contains("min-w-max")).toBe(false)
      expect(row.classList.contains("grid-cols-2")).toBe(true)
      expect(row.classList.contains("w-full")).toBe(true)
      expect(row.children).toHaveLength(2)
    }
    expect(rows[0].querySelectorAll(".overflow-x-auto")).toHaveLength(2)
    click("行内查看")
    const group = container.querySelector("[data-slot=diff-code]")!.firstElementChild!
    expect(group.className).toContain("min-w-full")
    expect(group.className).toContain("w-max")
    expect(group.querySelectorAll("[data-diff-row].min-w-max")).toHaveLength(0)
  })
  it("keeps edit history after creation and supports split review of modified renames", async () => {
    const tool: Message = {
      role: "assistant",
      id: "t1",
      seq: 1,
      turn_id: "1",
      created_at: "2026-12-28",
      done: true,
      parts: [
        {
          type: "tool",
          id: "edit",
          title: "Edit",
          kind: "edit",
          status: "completed",
          diffs: [
            { path: "draft.txt", new_text: "first" },
            { path: "draft.txt", old_text: "first", new_text: "last" },
          ],
        },
      ],
    }
    const edits = conversationEdits([tool])
    expect(edits[0]).toMatchObject({ status: "added", deletions: 1 })
    expect(isFresh(change(edits[0], "chat"))).toBe(false)
    const rename =
      "diff --git a/old.ts b/renamed.ts\nrename from old.ts\nrename to renamed.ts\n--- a/old.ts\n+++ b/renamed.ts\n@@ -1 +1 @@\n-old\n+new\n"
    const props = {
      ...base,
      tunnelManager: api({
        gitStatus: async () => ({ ...status, staged: ["renamed.ts"], modified: [], untracked: [] }),
        gitDiff: async (_: unknown, __: string, o: { staged: boolean }) => ({ diff: o.staged ? rename : "" }),
      }),
      messages: [tool],
    }
    const { container, rerender } = render(<ChangesTab {...props} />)
    await open("draft.txt")
    expect(screen.getAllByText("编辑记录")).toHaveLength(2)
    const signs = screen.getAllByText("+", { selector: "[data-diff-row] span" })
    expect(signs).toHaveLength(2)
    const addition = signs[1].closest("button")!.parentElement!
    expect(addition.textContent).toContain("last")
    expect(addition.className).toContain("bg-success/10")
    width = 924
    rerender(<ChangesTab {...props} />)
    click("行内查看")
    click("返回改动")
    click("工作区")
    await open("renamed.ts")
    expect(container.querySelector("[data-diff-row].grid-cols-2")).toBeTruthy()
    click("行内查看")
    expect(button("并排查看")).toBeTruthy()
  })
  it("keeps conversation totals separate and switches comparisons in place", async () => {
    const manager = api()
    render(<ChangesTab {...base} tunnelManager={manager} edits={chat} onOpenPath={vi.fn()} />)
    expect(button("本次对话").getAttribute("aria-pressed")).toBe("true")
    expect(screen.getAllByText("+3")).toHaveLength(2)
    click("工作区")
    await ready()
    expect(screen.getByText("3 个文件")).toBeTruthy()
    expect(screen.getByText("old.css").className).toContain("line-through")
    expect(screen.queryByText("+3")).toBeNull()
    await open("src/phase.ts", 1)
    click("切换比较范围")
    fireEvent.click(await screen.findByText("HEAD → 暂存区"))
    await screen.findByText(/已暂存 · src/)
    expect(screen.queryByRole("button", { name: "下一处" })).toBeNull()
    fireEvent.click(screen.getAllByRole("button", { name: "选择第 4 行" }).at(-1)!)
    expect(screen.queryByText("在文件中查看")).toBeNull()
    click("取消选择")
    click("切换比较范围")
    fireEvent.click(await screen.findByText("Agent 在对话中做的修改"))
    await screen.findByText(/本次对话 · src/)
    click("选择第 10 行")
    expect(screen.queryByText("在文件中查看")).toBeNull()
    click("返回改动")
    expect(button("本次对话").getAttribute("aria-pressed")).toBe("true")
  })
  it("preserves tree, search, scroll and collapse state, ignores IME and outside shortcuts", async () => {
    render(
      <>
        <input aria-label="outside" />
        <ChangesTab {...base} tunnelManager={api()} />
      </>
    )
    await ready()
    const group = screen.getByRole("button", { name: /已暂存/ })
    const container = group.closest(".overflow-y-auto")!
    fireEvent.click(group)
    click("目录树")
    expect(button("src")).toBeTruthy()
    container.scrollTop = 37
    await open("src/phase.ts")
    click("返回改动")
    expect(container.scrollTop).toBe(37)
    expect(group.getAttribute("aria-expanded")).toBe("false")
    fireEvent.keyDown(screen.getByLabelText("outside"), { key: "/" })
    fireEvent.keyDown(group, { key: "/", isComposing: true })
    expect(screen.queryByLabelText("搜索改动的文件")).toBeNull()
    fireEvent.keyDown(group, { key: "/" })
    const input = screen.getByLabelText("搜索改动的文件")
    fireEvent.change(input, { target: { value: "src/PHASE" } })
    expect(screen.getByText("匹配 1 个文件")).toBeTruthy()
    expect(screen.getAllByTitle("src/phase.ts")).toHaveLength(2)
    expect(screen.getAllByText("phase", { selector: "mark" })).toHaveLength(2)
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(screen.queryByText(/已暂存 ·/)).toBeNull()
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.keyDown(button("返回改动"), { key: "Escape" })
    expect(screen.getByDisplayValue("src/PHASE")).toBe(input)
    fireEvent.keyDown(input, { key: "Escape" })
    expect(group.getAttribute("aria-expanded")).toBe("false")
  })
  it("switches layouts with one active path + source, navigates hunks and only opens current lines", async () => {
    const onOpenPath = vi.fn()
    const props = { ...base, tunnelManager: api(), onOpenPath }
    const { rerender, container } = render(<ChangesTab {...props} />)
    await open("src/phase.ts", 1)
    expect(screen.getByText("省略 16 行")).toBeTruthy()
    click("下一处")
    expect(container.querySelector("footer")?.textContent).toContain("2 / 2")
    width = 924
    rerender(<ChangesTab {...props} />)
    expect(screen.getByText("暂存区")).toBeTruthy()
    click("行内查看")
    click("并排查看")
    width = 1152
    rerender(<ChangesTab {...props} />)
    expect(container.querySelectorAll('button[aria-current="true"]')).toHaveLength(1)
    expect(screen.getAllByTitle("src/phase.ts")[1].getAttribute("aria-current")).toBe("true")
    click("选择第 18 行")
    expect(screen.queryByText("在文件中查看")).toBeNull()
    click("取消选择")
    width = 390
    rerender(<ChangesTab {...props} />)
    expect(container.querySelector("footer")?.textContent).toContain("2 / 2")
    click("选择第 19 行")
    click("在文件中查看")
    expect(onOpenPath).toHaveBeenCalledWith("/repo/src/phase.ts", 19)
    click("取消选择")
    click("下一个文件")
    expect(screen.getByText("old.css", { selector: "section span.truncate" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "打开文件" })).toBeNull()
  })
})

describe("worktree states and cancellation", () => {
  it("invalidates caches on return after a hidden completion and clears busy after abort", async () => {
    const invalidate = vi.spyOn(sharedFilePreviewCache, "deletePrefix")
    const images = vi.spyOn(previews, "invalidateDeviceImages")
    const pending = Promise.withResolvers<typeof status>()
    const gitStatus = vi
      .fn(async () => status)
      .mockResolvedValueOnce(status)
      .mockReturnValueOnce(pending.promise)
    const tunnelManager = api({ gitStatus })
    const { result, rerender } = renderHook(
      ({ active, sessionStatus }: { active: boolean; sessionStatus: "running" | "idle" }) =>
        useWorkspace({ device, tunnelManager, cwd: "/repo", active, sessionStatus }),
      { initialProps: { active: true, sessionStatus: "running" as "running" | "idle" } }
    )
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))
    rerender({ active: false, sessionStatus: "running" })
    rerender({ active: false, sessionStatus: "idle" })
    await act(async () => {})
    expect(gitStatus).toHaveBeenCalledTimes(1)
    expect(invalidate).not.toHaveBeenCalled()
    expect(images).not.toHaveBeenCalled()
    rerender({ active: true, sessionStatus: "idle" })
    await waitFor(() => expect(result.current.busy).toBe(true))
    expect(result.current.reloading).toBe(true)
    expect(invalidate).toHaveBeenCalledWith("mac", "/repo")
    expect(images).toHaveBeenCalledWith("mac", "/repo")
    rerender({ active: false, sessionStatus: "idle" })
    expect(result.current.busy).toBe(false)
    await act(async () => pending.resolve({ ...status, branch: "stale" }))
    expect(result.current.state).toMatchObject({ branch: "review" })
    rerender({ active: true, sessionStatus: "idle" })
    expect(result.current.busy).toBe(false)
    await waitFor(() => expect(result.current.reloading).toBe(false))
    expect(gitStatus).toHaveBeenCalledTimes(3)
    expect(invalidate).toHaveBeenCalledTimes(1)
  })
  it("recognizes Git errors in RPC details, retries and refreshes on completion but not a heartbeat", async () => {
    const gitStatus = vi
      .fn(async () => status)
      .mockRejectedValueOnce(
        Object.assign(Error("git executable not found on PATH"), {
          code: "unavailable",
          details: { reason: "git_unavailable" },
        })
      )
    const props = { ...base, tunnelManager: api({ gitStatus }) }
    const { rerender } = render(<ChangesTab {...props} sessionStatus="running" />)
    await screen.findByText("请确认工作设备已安装 Git。")
    click("重试")
    await ready()
    rerender(<ChangesTab {...props} device={{ ...device }} sessionStatus="running" />)
    expect(gitStatus).toHaveBeenCalledTimes(2)
    rerender(<ChangesTab {...props} sessionStatus="idle" />)
    await waitFor(() => expect(gitStatus).toHaveBeenCalledTimes(3))
  })

  it("distinguishes clean, no folder, offline, conflict and incomplete data", async () => {
    const { rerender } = render(<ChangesTab {...base} tunnelManager={clean()} edits={chat} />)
    click("工作区")
    fireEvent.click(await screen.findByText("查看本次对话的改动"))
    expect(screen.getByText("1 个文件")).toBeTruthy()
    const manager = api({
      gitStatus: async () => ({ ...status, conflicted: ["x.ts"] }),
      gitDiff: vi.fn(async () => ({ diff: "", truncated: true })),
    })
    rerender(<ChangesTab {...base} cwd={undefined} tunnelManager={manager} />)
    expect(screen.getByText("本次对话未指定工作目录")).toBeTruthy()
    rerender(<ChangesTab {...base} device={{ ...device, presence: "offline" }} tunnelManager={manager} />)
    expect(screen.getByText("设备离线。")).toBeTruthy()
    expect(manager.gitDiff).not.toHaveBeenCalled()
    rerender(<ChangesTab {...base} tunnelManager={manager} />)
    await screen.findByText("仅显示部分改动")
    expect(screen.queryByText("工作区没有改动")).toBeNull()
    await open("x.ts")
    expect(screen.getByText(/文件有冲突/)).toBeTruthy()
  })
  it("only changes roots by request and never associates worktree edits with the main checkout", async () => {
    const onMissingCwd = vi.fn()
    const gitStatus = vi.fn(async (_: unknown, path: string) => {
      if (path !== "/repo") throw Error("ENOENT: no such file or directory")
      return status
    })
    const cwd = "/repo/.claude/worktrees/topic"
    render(
      <ChangesTab
        {...base}
        tunnelManager={api({ gitStatus })}
        edits={chat}
        cwd={cwd}
        onMissingCwd={onMissingCwd}
      />
    )
    click("工作区")
    await screen.findByText("找不到工作树")
    expect(onMissingCwd).toHaveBeenCalledWith(cwd)
    expect(gitStatus).toHaveBeenCalledTimes(1)
    click("查看主仓库")
    expect(screen.queryByText("找不到工作树")).toBeNull()
    expect(screen.getByText("加载中…")).toBeTruthy()
    await ready()
    await open("src/phase.ts", 1)
    click("切换比较范围")
    await screen.findByText("HEAD → 暂存区")
    expect(screen.queryByText("Agent 在对话中做的修改")).toBeNull()
  })
  it("cancels obsolete status and both patches across refresh, folder and inactive tab", async () => {
    const pending = Promise.withResolvers<typeof status>()
    const signals: AbortSignal[] = []
    const gitStatus = vi.fn(async (_: unknown, cwd: string, o: { signal: AbortSignal }) => {
      signals.push(o.signal)
      if (cwd === "/old") return pending.promise
      return status
    })
    const gitDiff = vi.fn(async (_: unknown, __: string, o: { signal: AbortSignal }) => {
      signals.push(o.signal)
      return new Promise(() => {})
    })
    const manager = api({ gitStatus, gitDiff })
    const { rerender } = render(<ChangesTab {...base} tunnelManager={manager} cwd="/old" />)
    await waitFor(() => expect(gitStatus).toHaveBeenCalledTimes(1))
    rerender(<ChangesTab {...base} tunnelManager={manager} />)
    await waitFor(() => expect(gitDiff).toHaveBeenCalledTimes(2))
    expect(signals[0].aborted).toBe(true)
    await act(async () => pending.resolve(status))
    expect(gitDiff).toHaveBeenCalledTimes(2)
    rerender(<ChangesTab {...base} tunnelManager={manager} reloadNonce={1} />)
    await waitFor(() => expect(gitDiff).toHaveBeenCalledTimes(4))
    expect(signals.slice(0, 4).every((s) => s.aborted)).toBe(true)
    rerender(<ChangesTab {...base} tunnelManager={manager} active={false} reloadNonce={1} />)
    expect(signals.every((s) => s.aborted)).toBe(true)
  })
})
function untracked(paths: string[], overrides: Record<string, unknown> = {}) {
  return api({
    gitStatus: async () => ({ is_repo: true, untracked: paths, branch: "review" }),
    gitDiff: async () => ({ diff: "" }),
    statFile: vi.fn(async () => ({ size: 3, is_dir: false, mtime: "2026-12-28" })),
    ...overrides,
  })
}
function text(content: string) {
  return {
    content,
    size: content.length,
    mtime: "2026-12-28",
    offset: 0,
    bytes_read: content.length,
    eof: true,
    encoding: "utf8",
  }
}

describe("untracked files", () => {
  it("lets an untracked text file toggle wrapping without rereading it", async () => {
    const manager = untracked(["notes.txt"], { readFile: vi.fn(async () => text("a long line")) })
    render(<ChangesTab {...base} tunnelManager={manager} />)
    await open("notes.txt")
    const line = await screen.findByText("a long line")
    expect(line.className).toContain("whitespace-pre-wrap")
    click("文件操作 · notes.txt")
    fireEvent.click(await screen.findByText("关闭自动换行"))
    expect(line.classList.contains("whitespace-pre")).toBe(true)
    expect(manager.readFile).toHaveBeenCalledTimes(1)
  })
  it("bounds the number of rows even for small newline-heavy text files", async () => {
    const manager = untracked(["empty-lines.txt"], { readFile: async () => text("\n".repeat(50001)) })
    render(<ChangesTab {...base} tunnelManager={manager} />)
    await open("empty-lines.txt")
    await screen.findByText("文件行数过多，无法在这里预览。")
    expect(button("下载")).toBeTruthy()
  })

  it("stats and reads only the selected file, virtualizes large files, skips Shiki and opens a current line", async () => {
    const onOpenPath = vi.fn()
    const manager = untracked(["test.ts", "notes.md"], {
      readFile: vi.fn(async () => text("let age=0\n".repeat(2400))),
    })
    const { container } = render(<ChangesTab {...base} tunnelManager={manager} onOpenPath={onOpenPath} />)
    await ready()
    expect(manager.statFile).not.toHaveBeenCalled()
    expect(manager.readFile).not.toHaveBeenCalled()
    await open("test.ts")
    await screen.findByText("2400 行")
    expect(manager.statFile).toHaveBeenCalledWith(device, "/repo/test.ts", false, {
      signal: expect.any(AbortSignal),
    })
    expect(manager.readFile).toHaveBeenCalledTimes(1)
    expect(container.querySelectorAll("[data-diff-row]").length).toBeLessThan(100)
    expect(container.querySelector('[style*="shiki"]')).toBeNull()
    click("选择第 2 行")
    click("在文件中查看")
    expect(onOpenPath).toHaveBeenCalledWith("/repo/test.ts", 2)
  })
  it("does not transfer known binaries or oversized files before the download action", async () => {
    const manager = untracked(["file.bin", "big.png"], {
      statFile: vi.fn(async (_: unknown, p: string) => ({
        size: p.endsWith(".png") ? DOWNLOAD_MAX_BYTES + 1 : 100,
        mtime: "2026-12-28",
      })),
      readFile: vi.fn(),
    })
    render(<ChangesTab {...base} tunnelManager={manager} />)
    await open("file.bin")
    await screen.findByRole("button", { name: "下载" })
    click("下一个文件")
    await screen.findByText(/PNG ·/)
    expect(screen.queryByRole("button", { name: "下载" })).toBeNull()
    expect(manager.readFile).not.toHaveBeenCalled()
  })
  it("assembles image chunks, releases the URL on switch and cancels pending reads on close", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:moon")
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const pending = Promise.withResolvers<ReturnType<typeof text>>()
    const readFile = vi.fn(async (_: unknown, p: string, o: { offsetBytes?: number; signal: AbortSignal }) => {
      if (p.endsWith(".ts")) return pending.promise
      const last = o.offsetBytes === 2
      return {
        ...text("abc"),
        encoding: "base64",
        bytes_read: last ? 1 : 2,
        eof: last,
        content: last ? "Yw==" : "YWI=",
        offset: o.offsetBytes,
      }
    })
    const manager = untracked(["pic.jpg", "code.ts"], { readFile })
    const { container } = render(<ChangesTab {...base} tunnelManager={manager} />)
    await open("pic.jpg")
    await waitFor(() =>
      expect(container.querySelector("[data-slot=image-viewer-stage] img")?.getAttribute("src")).toBe("blob:moon")
    )
    expect((create.mock.calls[0][0] as Blob).size).toBe(3)
    click("下一个文件")
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3))
    expect(revoke).toHaveBeenCalledWith("blob:moon")
    click("返回改动")
    expect(readFile.mock.calls[2][2].signal.aborted).toBe(true)
    await act(async () => pending.resolve(text("stale")))
    expect(screen.queryByText("stale")).toBeNull()
  })
  it("aborts stat before a new file or refresh and does not continue a stale read", async () => {
    const pending = Promise.withResolvers<{ size: number }>()
    const statFile = vi.fn((_: unknown, __: string, ___: boolean, o: { signal: AbortSignal }) => {
      o.signal.throwIfAborted()
      return pending.promise
    })
    const manager = untracked(["a.ts", "b.ts"], { statFile, readFile: vi.fn(async () => text("loaded")) })
    const { rerender } = render(<ChangesTab {...base} tunnelManager={manager} />)
    await open("a.ts")
    click("下一个文件")
    expect(statFile.mock.calls[0][3].signal.aborted).toBe(true)
    rerender(<ChangesTab {...base} tunnelManager={manager} reloadNonce={2} />)
    expect(statFile.mock.calls[1][3].signal.aborted).toBe(true)
    await act(async () => pending.resolve({ size: 6 }))
    await screen.findByText("loaded")
    expect(manager.readFile).toHaveBeenCalledTimes(1)
  })
})
