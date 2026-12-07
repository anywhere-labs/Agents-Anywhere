import { describe, expect, it } from "vitest"

import { stepsSummary } from "@/components/conversation/steps"
import {
  classifyToolForStepGroup,
  formatApprovalTitle,
  formatNaturalToolSummary,
} from "@/components/conversation/tool-summary"
import { requiresToolConfirmation } from "@/lib/assistant/mcp-client"
import type { ToolPart } from "@/lib/types/v3"

function makeTool(partial: Partial<ToolPart> & { title: string }): ToolPart {
  return {
    type: "tool",
    id: partial.id ?? "tc-1",
    title: partial.title,
    kind: partial.kind ?? "other",
    status: partial.status ?? "completed",
    ...(partial.input !== undefined ? { input: partial.input } : {}),
    ...(partial.output !== undefined ? { output: partial.output } : {}),
    ...(partial.diffs ? { diffs: partial.diffs } : {}),
    ...(partial.locations ? { locations: partial.locations } : {}),
  }
}

describe("Natural-language tool summaries", () => {
  it("formats AA MCP discovery and session reads in natural zh-CN and en without leaking raw tool names or key=value params", () => {
    const listSessions = makeTool({
      title: "list_sessions",
      input: { agent: "claude", cwd: "/Users/dev/code/Agents-Anywhere", limit: 20, offset: 0 },
      output: JSON.stringify({ sessions: new Array(12).fill({}), total: 48 }),
    })
    const zh = formatNaturalToolSummary(listSessions, "done", String(listSessions.output), "zh-CN")
    expect(zh?.headline).toBe("查看了 Claude 对话列表")
    expect(zh?.detail).toBe("Agents-Anywhere · 12/48 条")
    expect(zh?.detail).not.toContain("agent=")
    expect(zh?.detail).not.toContain("limit=")

    const en = formatNaturalToolSummary(listSessions, "done", String(listSessions.output), "en")
    expect(en?.headline).toBe("Checked Claude sessions")
    expect(en?.detail).toBe("Agents-Anywhere · 12 of 48")

    const readSession = makeTool({
      title: "read_session",
      input: { device_id: "dev_1", session_id: "codex:abc", max_turns: 6, include_tool_details: false },
      output: JSON.stringify({
        session: { id: "codex:abc", title: "修复登录鉴权", agent: "codex", read_only: true, read_only_reason: "locked_by_other_writer" },
        turns: [{ seq: 1 }, { seq: 2 }],
      }),
    })
    const readZh = formatNaturalToolSummary(readSession, "done", String(readSession.output), "zh-CN")
    expect(readZh?.headline).toBe("读取了对话「修复登录鉴权」")
    expect(readZh?.detail).toBe("2 轮 · 只读")
    expect(readZh?.headline).not.toContain("read_session")
    expect(readZh?.detail).not.toContain("session_id=")
    expect(readZh?.detail).not.toContain("max_turns=")
  })

  it("formats wait_session, create_session, send_message, stop_session, answer_approval, and js_run cleanly", () => {
    const waitPart = makeTool({
      title: "wait_session",
      input: { device_id: "dev_1", session_id: "codex:1", timeout_seconds: 30 },
      output: JSON.stringify({
        settled: true,
        timed_out: false,
        status: "idle",
        elapsed_ms: 8200,
        session: { title: "构建排查", agent: "codex" },
      }),
    })
    const waitZh = formatNaturalToolSummary(waitPart, "done", String(waitPart.output), "zh-CN")
    expect(waitZh?.headline).toBe("等待对话「构建排查」响应")
    expect(waitZh?.detail).toBe("已完成 · 8 秒")

    const sendPart = makeTool({
      title: "send_message",
      input: { device_id: "dev_1", session_id: "claude:42", text: "帮我跑一下单测看看哪里挂了" },
    })
    const sendZh = formatNaturalToolSummary(sendPart, "running", "", "zh-CN")
    expect(sendZh?.headline).toBe("正在向 Claude 对话发送消息")
    expect(sendZh?.detail).toBe("「帮我跑一下单测看看哪里挂了」")

    const approvePart = makeTool({
      title: "answer_approval",
      input: { session_id: "codex:1", approval_id: "a1", action_id: "allow_once" },
    })
    expect(formatNaturalToolSummary(approvePart, "done", "", "zh-CN")?.headline).toBe("批准了操作请求")

    const jsPart = makeTool({
      title: "js_run",
      kind: "execute",
      input: { code: "const x = 1;\nconst y = 2;\nreturn x + y;" },
    })
    const jsZh = formatNaturalToolSummary(jsPart, "done", "3", "zh-CN")
    expect(jsZh?.headline).toBe("运行了脚本")
    expect(jsZh?.detail).toBe("3 行脚本")
    expect(jsZh?.detail).not.toContain("const x")
  })

  it("humanizes external MCP tools and hides pagination/id noise", () => {
    const ext = makeTool({
      title: "github__create_issue",
      input: { repo: "anywhere-labs/aa", title: "Fix OAuth callback", limit: 10 },
    })
    const zh = formatNaturalToolSummary(ext, "done", "", "zh-CN")
    expect(zh?.headline).toBe("创建了 Issue")
    expect(zh?.detail).toBe("GitHub · 「Fix OAuth callback」")
    expect(zh?.detail).not.toContain("limit=")
    expect(zh?.detail).not.toContain("title=")

    const en = formatNaturalToolSummary(ext, "done", "", "en")
    expect(en?.headline).toBe("Created issue")
    expect(en?.detail).toBe("GitHub · “Fix OAuth callback”")
  })

  it("leaves native coding-agent file and shell tools untouched", () => {
    const shell = makeTool({
      title: "Bash",
      kind: "execute",
      input: { command: "git status" },
    })
    expect(formatNaturalToolSummary(shell, "done", "", "zh-CN")).toBeNull()

    const fileRead = makeTool({
      title: "Read",
      kind: "read",
      input: { path: "/repo/src/index.ts" },
    })
    expect(formatNaturalToolSummary(fileRead, "done", "", "zh-CN")).toBeNull()
  })

  it("groups MCP orchestration calls accurately in collapsed StepGroup summary instead of saying files/commands", () => {
    const tools: ToolPart[] = [
      makeTool({ title: "list_devices" }),
      makeTool({ title: "list_projects" }),
      makeTool({ title: "list_sessions" }),
      makeTool({ title: "read_session" }),
      makeTool({ title: "send_message" }),
      makeTool({ title: "wait_session" }),
    ]
    expect(classifyToolForStepGroup(tools[0]!)).toBe("orchestrate_read")
    expect(classifyToolForStepGroup(tools[4]!)).toBe("orchestrate_write")

    const zhSummary = stepsSummary(tools, false, 0, "zh-CN")
    expect(zhSummary).toBe("查询了 5 项状态，调度了 1 次对话")
    expect(zhSummary).not.toContain("文件")
    expect(zhSummary).not.toContain("命令")

    const enSummary = stepsSummary(tools, false, 0, "en")
    expect(enSummary).toBe("Checked 5 items, Ran 1 session action")
  })

  it("formats ApprovalDock titles in natural language for Orches write confirmations", () => {
    const sendTool = makeTool({
      title: "send_message",
      input: { session_id: "codex:1", text: "运行全量测试" },
    })
    expect(formatApprovalTitle(sendTool, "send_message", "zh-CN")).toBe("向 Codex 对话发送消息 · 「运行全量测试」")
    expect(formatApprovalTitle(sendTool, "send_message", "en")).toBe("Message Codex · “运行全量测试”")

    const writeTool = makeTool({
      title: "vfs_write",
      kind: "edit",
      input: { path: "/workspace/report.md", content: "# Report" },
      locations: [{ path: "/workspace/report.md" }],
    })
    expect(formatApprovalTitle(writeTool, "vfs_write", "zh-CN")).toBe("写入文件 report.md")
    // Does not overwrite custom non-raw titles from device agents.
    expect(formatApprovalTitle(sendTool, "Run dangerous command", "zh-CN")).toBe("Run dangerous command")
  })

  it("formats device files, Cloud Drive, one-shot shell, and persistent terminal MCP tools naturally and enforces confirmation policy", () => {
    const readFileTool = makeTool({ title: "read_file", input: { device_id: "d1", path: "D:\\qwq\\probe.json" } })
    expect(formatNaturalToolSummary(readFileTool, "done", '{"is_binary":false}', "zh-CN")).toMatchObject({
      headline: "读取了设备文件",
      detail: "probe.json",
      groupCategory: "read",
    })

    const writeFileTool = makeTool({ title: "write_file", input: { device_id: "d1", path: "/repo/a.ts", content: "x" } })
    expect(formatNaturalToolSummary(writeFileTool, "waiting", "", "zh-CN")).toMatchObject({
      headline: "请求写入设备文件",
      detail: "a.ts",
      groupCategory: "edit",
    })
    expect(formatApprovalTitle(writeFileTool, "write_file", "zh-CN")).toBe("写入设备文件 · a.ts")

    const saveDriveTool = makeTool({
      title: "save_to_drive",
      input: { device_id: "d1", file_path: "/repo/report.pdf", drive_folder: "/Exports" },
    })
    expect(formatNaturalToolSummary(saveDriveTool, "done", '{"file":{"ref":"drive:/Exports/report.pdf"}}', "zh-CN")).toMatchObject({
      headline: "转存了文件到云盘",
      detail: "report.pdf · /Exports",
      groupCategory: "orchestrate_write",
    })

    const shellTool = makeTool({ title: "run_shell", input: { device_id: "d1", command: "yarn test" } })
    expect(formatNaturalToolSummary(shellTool, "running", "", "zh-CN")).toMatchObject({
      headline: "正在运行终端命令",
      detail: "yarn test",
      detailMono: true,
      groupCategory: "execute",
    })

    const openTermTool = makeTool({ title: "open_terminal", input: { device_id: "d1", title: "Dev Server" } })
    expect(formatNaturalToolSummary(openTermTool, "done", "", "en")).toMatchObject({
      headline: "Opened interactive terminal",
      detail: "Dev Server",
      groupCategory: "execute",
    })

    const ctrlCTool = makeTool({ title: "terminal_write", input: { device_id: "d1", terminal_id: "t1", data: "\u0003" } })
    expect(formatNaturalToolSummary(ctrlCTool, "done", "", "zh-CN")).toMatchObject({
      headline: "向终端发送了输入",
      detail: "Ctrl+C",
      groupCategory: "execute",
    })

    // Read-only tools skip confirmation; write/drive/shell/terminal mutators require confirmation.
    for (const ro of ["list_files", "search_files", "read_file", "list_drive_files", "list_terminals", "terminal_read"]) {
      expect(requiresToolConfirmation({ name: ro, source: "aa" })).toBe(false)
    }
    for (const rw of ["write_file", "save_to_drive", "run_shell", "open_terminal", "terminal_write", "close_terminal"]) {
      expect(requiresToolConfirmation({ name: rw, source: "aa" })).toBe(true)
    }
  })
})
