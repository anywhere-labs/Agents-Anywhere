import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import type { Message } from "@/lib/types/v3"
import {
  discardContextHandoff,
  peekContextHandoff,
  stashContextHandoff,
} from "@/lib/workbench/context-handoff"
import {
  buildExportContext,
  buildExportFileName,
  buildExportTurnStops,
  DEFAULT_EXPORT_CONTEXT_OPTIONS,
  defaultExportStopIndex,
  estimateTokens,
  resolveTurnRange,
} from "@/lib/workbench/export-context"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function sampleMessages(): Message[] {
  return [
    {
      id: "u1",
      seq: 1,
      done: true,
      role: "user",
      turn_id: "t1",
      created_at: "2026-12-10T00:00:00Z",
      parts: [
        { type: "file", path: "/repo/app/src/index.ts", name: "index.ts", mime: "text/plain", size: 120, isFileRef: true },
        { type: "text", text: "帮我看一下 index.ts 里的报错" },
      ],
    },
    {
      id: "th1",
      seq: 2,
      done: true,
      role: "assistant",
      turn_id: "t1",
      created_at: "2026-12-10T00:00:01Z",
      parts: [{ type: "thinking", text: "先读取 src/index.ts 检查导入和类型定义。" }],
    },
    {
      id: "tool_read",
      seq: 3,
      done: true,
      role: "assistant",
      turn_id: "t1",
      created_at: "2026-12-10T00:00:02Z",
      parts: [
        {
          type: "tool",
          id: "tc_read",
          title: "Read src/index.ts",
          kind: "read",
          status: "completed",
          locations: [{ path: "src/index.ts", line: 12 }],
          input: { path: "src/index.ts" },
          output: "export const answer = 42\n".repeat(40),
        },
      ],
    },
    {
      id: "tool_exec",
      seq: 4,
      done: true,
      role: "assistant",
      turn_id: "t1",
      created_at: "2026-12-10T00:00:03Z",
      parts: [
        {
          type: "tool",
          id: "tc_exec",
          title: "yarn test",
          kind: "execute",
          status: "completed",
          input: { command: "yarn test" },
          output: "42 passed",
        },
      ],
    },
    {
      id: "a1",
      seq: 5,
      done: true,
      role: "assistant",
      turn_id: "t1",
      created_at: "2026-12-10T00:00:04Z",
      parts: [{ type: "text", text: "已经定位到问题并跑过测试。" }],
    },
    {
      id: "u2",
      seq: 6,
      done: true,
      role: "user",
      turn_id: "t2",
      created_at: "2026-12-10T00:01:00Z",
      parts: [{ type: "text", text: "请把修复应用上去" }],
    },
    {
      id: "tool_edit",
      seq: 7,
      done: true,
      role: "assistant",
      turn_id: "t2",
      created_at: "2026-12-10T00:01:02Z",
      parts: [
        {
          type: "tool",
          id: "tc_edit",
          title: "Edit src/index.ts",
          kind: "edit",
          status: "completed",
          diffs: [{ path: "src/index.ts", old_text: "const a = 1", new_text: "const a = 2" }],
        },
      ],
    },
    {
      id: "sub1",
      seq: 8,
      done: true,
      role: "assistant",
      turn_id: "t2",
      created_at: "2026-12-10T00:01:03Z",
      parts: [
        {
          type: "subagent",
          id: "slot_sub_1",
          title: "Verify build",
          agent_type: "research",
          status: "completed",
          started_at: "2026-12-10T00:01:03Z",
          result: "Build succeeded cleanly.",
          tool_count: 1,
          parts: [],
        },
      ],
    },
    {
      id: "a2",
      seq: 9,
      done: true,
      role: "assistant",
      turn_id: "t2",
      created_at: "2026-12-10T00:01:05Z",
      parts: [{ type: "text", text: "已修改完毕，构建通过。" }],
    },
  ]
}

describe("Export context builder & handoff store", () => {
  it("estimates mixed CJK and ASCII token counts reasonably", () => {
    expect(estimateTokens("")).toBe(0)
    expect(estimateTokens("hello world test")).toBe(4)
    // 15 CJK chars / 1.5 = 10 tokens
    expect(estimateTokens("这是一段用于测试估算的中文文本")).toBe(10)
  })

  it("sanitizes filenames safely for markdown export", () => {
    expect(buildExportFileName("Fix: API / Auth? <v3>", "ses_1")).toBe("handoff-Fix-API-Auth-v3.md")
    expect(buildExportFileName("   ", "ses_abc")).toBe("handoff-ses_abc.md")
  })

  it("defaults to conversation + modified file paths (no diffs) + tool count summary, and supports turnRange, summary, and full modes", () => {
    const msgs = sampleMessages()
    const meta = {
      title: "修复 index 报错",
      sessionId: "ses_demo",
      agentName: "Claude Code",
      deviceName: "MacBook",
      cwd: "/repo/app",
      branch: "main",
      exportedAt: "2026-12-10T00:05:00Z",
    }

    // Default options: all turns, thinking/plans off, tools in compact mode (modified files + tool counts only)
    const def = buildExportContext(msgs, meta, DEFAULT_EXPORT_CONTEXT_OPTIONS)
    expect(def.totalTurns).toBe(2)
    expect(def.includedTurns).toBe(2)
    expect(def.rangeStart).toBe(1)
    expect(def.rangeEnd).toBe(2)
    expect(def.modifiedFiles).toEqual(["src/index.ts"])
    expect(def.availableThinkingCount).toBe(1)
    expect(def.availableToolCounts).toEqual({
      read_search: 1,
      edit: 1,
      execute: 1,
      web_other: 0,
      subagent: 1,
    })
    expect(def.markdown).toContain("# Conversation Context: 修复 index 报错")
    expect(def.markdown).toContain("[file_ref] `/repo/app/src/index.ts`")
    expect(def.markdown).toContain("- **Modified files**: `src/index.ts`")
    expect(def.markdown).toContain("- **Tools used**: 1 read/search, 1 shell command")
    expect(def.markdown).toContain("- **Tools used**: 1 file edit, 1 subagent")
    // Default compact mode excludes per-call titles, tool inputs/outputs, diffs, and thinking
    expect(def.markdown).not.toContain("[tool:read] **Read src/index.ts**")
    expect(def.markdown).not.toContain("[tool:execute] **yarn test**")
    expect(def.markdown).not.toContain("[subagent] **Verify build**")
    expect(def.markdown).not.toContain("const a = 2")
    expect(def.markdown).not.toContain("先读取 src/index.ts")
    expect(def.markdown).not.toContain("export const answer = 42")

    // Arbitrary inclusive turnRange [1, 1] slices Turn 1 only and clamps safely
    const firstOnly = buildExportContext(msgs, meta, {
      ...DEFAULT_EXPORT_CONTEXT_OPTIONS,
      turnRange: [1, 1],
    })
    expect(firstOnly.includedTurns).toBe(1)
    expect(firstOnly.rangeStart).toBe(1)
    expect(firstOnly.rangeEnd).toBe(1)
    expect(firstOnly.markdown).toContain("Turns Included**: 1–1 (1 / 2)")
    expect(firstOnly.markdown).toContain("## Turn 1")
    expect(firstOnly.markdown).not.toContain("## Turn 2")
    expect(resolveTurnRange(10, { turnRange: [8, 3], maxTurns: null })).toEqual({ start: 3, end: 8 })
    expect(resolveTurnRange(4, { turnRange: [0, 99], maxTurns: null })).toEqual({ start: 1, end: 4 })

    // Summary mode restores per-call tool titles without diffs/outputs
    const summaryMode = buildExportContext(msgs, meta, {
      ...DEFAULT_EXPORT_CONTEXT_OPTIONS,
      toolDetail: "summary",
    })
    expect(summaryMode.markdown).toContain("[tool:read] **Read src/index.ts**")
    expect(summaryMode.markdown).toContain("[tool:execute] **yarn test**")
    expect(summaryMode.markdown).toContain("[subagent] **Verify build**")
    expect(summaryMode.markdown).not.toContain("export const answer = 42")

    // Limit to last 1 turn via legacy maxTurns, disable metadata & tools completely
    const compact = buildExportContext(msgs, meta, {
      ...DEFAULT_EXPORT_CONTEXT_OPTIONS,
      maxTurns: 1,
      includeMetadata: false,
      includeTools: false,
    })
    expect(compact.totalTurns).toBe(2)
    expect(compact.includedTurns).toBe(1)
    expect(compact.rangeStart).toBe(2)
    expect(compact.rangeEnd).toBe(2)
    expect(compact.toolCount).toBe(0)
    expect(compact.markdown).not.toContain("## Turn 1")
    expect(compact.markdown).toContain("## Turn 2")
    expect(compact.markdown).toContain("请把修复应用上去")
    expect(compact.markdown).not.toContain("**Modified files**")
    expect(compact.markdown).not.toContain("**Tools used**")
    expect(compact.markdown).not.toContain("[tool:edit]")
    expect(compact.markdown).not.toContain("[subagent]")

    // Full tool detail with truncation + filtered to read_search & edit only + thinking on
    const detailed = buildExportContext(msgs, meta, {
      ...DEFAULT_EXPORT_CONTEXT_OPTIONS,
      includeThinking: true,
      toolDetail: "full",
      maxToolChars: 120,
      toolCategories: {
        read_search: true,
        edit: true,
        execute: false,
        web_other: false,
        subagent: false,
      },
    })
    expect(detailed.markdown).toContain("#### Thinking")
    expect(detailed.markdown).toContain("先读取 src/index.ts")
    expect(detailed.markdown).toContain("truncated")
    expect(detailed.markdown).toContain("const a = 2")
    expect(detailed.markdown).not.toContain("yarn test")
    expect(detailed.markdown).not.toContain("Verify build")
  })

  it("stashes, peeks, and discards context handoff payloads safely", () => {
    const file = new File(["# Context\nhello"], "handoff-test.md", { type: "text/markdown" })
    const id = stashContextHandoff({
      file,
      prompt: "Please continue",
      sourceTitle: "Test",
    })
    expect(id.startsWith("ho_")).toBe(true)
    // Peek is idempotent (StrictMode safe)
    expect(peekContextHandoff(id)?.file.name).toBe("handoff-test.md")
    expect(peekContextHandoff(id)?.prompt).toBe("Please continue")
    discardContextHandoff(id)
    expect(peekContextHandoff(id)).toBeNull()
  })

  it("matches contracts/aa-v3/export-context-stops.json SSOT stop vectors and ~50% midpoint defaults", () => {
    const ssotPath = path.resolve(root, "..", "contracts/aa-v3/export-context-stops.json")
    const ssot = JSON.parse(readFileSync(ssotPath, "utf8")) as {
      vectors: Array<{ total_turns: number; stops: number[]; default_stop_index: number }>
    }
    for (const vec of ssot.vectors) {
      const stops = buildExportTurnStops(vec.total_turns)
      expect(stops, `stops for total_turns=${vec.total_turns}`).toEqual(vec.stops)
      expect(stops.length).toBeLessThanOrEqual(8)
      expect(defaultExportStopIndex(stops), `default_stop_index for total_turns=${vec.total_turns}`).toBe(
        vec.default_stop_index
      )
    }
  })

  it("wires exportContext menu item, backend RPC dialog, NewConversation handoff, and locales", () => {
    const header = readFileSync(path.join(root, "components/conversation/conversation-header.tsx"), "utf8")
    expect(header).toContain("actions.exportContext")
    expect(header).toContain('t("conv.exportContext")')

    const sessionPage = readFileSync(
      path.join(root, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"),
      "utf8"
    )
    expect(sessionPage).toContain("<ExportContextDialog")
    expect(sessionPage).toContain("exportSessionContext")
    expect(sessionPage).toContain("stashContextHandoff")
    expect(sessionPage).toContain('nextParams.set("handoff", handoffId)')

    const newConv = readFileSync(path.join(root, "components/workbench/new-conversation.tsx"), "utf8")
    expect(newConv).toContain('search.get("handoff")')
    expect(newConv).toContain("peekContextHandoff")
    expect(newConv).toContain("drafts.add([payload.file])")
    expect(newConv).toContain("inject={inject}")

    const dialogSrc = readFileSync(
      path.join(root, "components/conversation/export-context-dialog.tsx"),
      "utf8"
    )
    expect(dialogSrc).toContain("<TurnRangeSlider")
    expect(dialogSrc).toContain('data-slot="export-advanced-dialog"')
    expect(dialogSrc).toContain('data-slot="export-unsupported-state"')
    expect(dialogSrc).not.toContain("loadAllHistory")
    expect(dialogSrc).not.toContain('size="sm" checked')
    expect(dialogSrc).not.toContain("text-[11px]")

    const zh = readFileSync(path.join(root, "lib/locales/zh-CN-workbench.ts"), "utf8")
    const en = readFileSync(path.join(root, "lib/locales/en-workbench.ts"), "utf8")
    for (const key of [
      "conv.exportContext",
      "exportContext.title",
      "exportContext.statsSummary",
      "exportContext.advancedTitle",
      "exportContext.toolDetailCompact",
      "exportContext.unsupportedTitle",
      "exportContext.unsupportedDesc",
      "exportContext.loading",
      "exportContext.empty",
      "exportContext.copy",
      "exportContext.handoff",
      "exportContext.handoffPrompt",
    ]) {
      expect(zh, `zh-CN missing ${key}`).toContain(`"${key}"`)
      expect(en, `en missing ${key}`).toContain(`"${key}"`)
    }
  })
})
