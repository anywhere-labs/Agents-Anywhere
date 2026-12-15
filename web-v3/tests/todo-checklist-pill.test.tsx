import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
  ChecklistEntriesList,
  ConversationFloatingBottomRow,
  readChecklistSlotProgress,
  selectPrimaryChecklistSlot,
} from "@/components/conversation/todo-pill"
import { formatNaturalToolSummary, parseTodoStepsFromTool } from "@/components/conversation/tool-summary"
import type { ChecklistEntry, SlotSnapshot, SlotSummary } from "@/lib/aap/web-client"
import type { ToolPart } from "@/lib/types/v3"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Checklist slot selection and progress resolution", () => {
  const now = "2026-12-10T00:00:00Z"

  it("prefers the todos checklist slot over other checklist slots and ignores non-checklist slots", () => {
    const slots: SlotSummary[] = [
      { id: "sub_1", kind: "timeline", role: "subagent", title: "Sub", status: "completed", updated_at: now },
      { id: "plan_default", kind: "checklist", role: "plan", title: "Plan", status: "ready", updated_at: "2026-12-10T01:00:00Z" },
      { id: "todos", kind: "checklist", role: "plan", title: "Todos", status: "running", updated_at: now },
    ]
    expect(selectPrimaryChecklistSlot(slots)?.id).toBe("todos")
    expect(selectPrimaryChecklistSlot(slots.slice(0, 2))?.id).toBe("plan_default")
    expect(selectPrimaryChecklistSlot([slots[0]!])).toBeNull()
  })

  it("reads progress from live snapshot first, then ext counters, then summary string", () => {
    const slot: SlotSummary = {
      id: "todos",
      kind: "checklist",
      role: "plan",
      title: "Todos",
      status: "running",
      summary: "1/3",
      updated_at: now,
      ext: {
        "aap/checklist_done": 2,
        "aap/checklist_total": 4,
        "aap/checklist_active": "Wire UI",
      },
    }
    expect(readChecklistSlotProgress(slot)).toEqual({
      done: 2,
      total: 4,
      hasInProgress: true,
      hasFailed: false,
      activeText: "Wire UI",
    })

    const snap: SlotSnapshot = {
      kind: "checklist",
      slot: { ...slot, kind: "checklist" },
      entries: [
        { id: "1", text: "A", status: "completed" },
        { id: "2", text: "B", status: "completed" },
        { id: "3", text: "C", status: "failed" },
      ],
    }
    expect(readChecklistSlotProgress(slot, snap)).toEqual({
      done: 2,
      total: 3,
      hasInProgress: false,
      hasFailed: true,
    })

    const summaryOnly: SlotSummary = {
      id: "plan_default",
      kind: "checklist",
      role: "plan",
      title: "Plan",
      status: "completed",
      summary: "3/3",
      updated_at: now,
    }
    expect(readChecklistSlotProgress(summaryOnly)).toEqual({
      done: 3,
      total: 3,
      hasInProgress: false,
      hasFailed: false,
    })
  })
})

describe("Compact timeline summary for update_steps and TodoWrite", () => {
  it("parses AGY update_steps (array and JSON string) and formats compact natural summary", () => {
    const agyPart: ToolPart = {
      type: "tool",
      id: "call_1",
      title: "Run update_steps",
      kind: "other",
      status: "completed",
      input: {
        steps: [
          { status: "done", title: "Step 1" },
          { status: "done", title: "Step 2" },
          { status: "in_progress", title: "Step 3" },
          { status: "failed", title: "Step 4" },
          { status: "skipped", title: "Step 5" },
        ],
      },
    }
    const entries = parseTodoStepsFromTool(agyPart)
    expect(entries).toEqual([
      { id: "step_1", text: "Step 1", status: "completed" },
      { id: "step_2", text: "Step 2", status: "completed" },
      { id: "step_3", text: "Step 3", status: "in_progress" },
      { id: "step_4", text: "Step 4", status: "failed" },
      { id: "step_5", text: "Step 5", status: "skipped" },
    ])
    expect(formatNaturalToolSummary(agyPart, "done", "OK", "zh-CN")).toEqual({
      headline: "更新任务步骤",
      detail: "2/5",
      groupCategory: "other",
    })
    expect(formatNaturalToolSummary(agyPart, "running", "", "en")).toEqual({
      headline: "Updating task steps",
      detail: "2/5",
      groupCategory: "other",
    })

    // Transcript JSON-encoded string form
    const jsonStringPart: ToolPart = {
      ...agyPart,
      title: "update_steps",
      input: { steps: JSON.stringify([{ status: "done", title: "Only step" }]) },
    }
    expect(parseTodoStepsFromTool(jsonStringPart)).toEqual([
      { id: "step_1", text: "Only step", status: "completed" },
    ])
  })

  it("parses Claude TodoWrite / Update todos cleanly", () => {
    const claudePart: ToolPart = {
      type: "tool",
      id: "tool_todo_1",
      title: "Update todos",
      kind: "other",
      status: "completed",
      input: {
        todos: [
          { content: "Inspect codebase", status: "completed" },
          { content: "Implement pill", activeForm: "Implementing pill", status: "in_progress" },
          { content: "Ship PR", status: "pending" },
        ],
      },
    }
    expect(parseTodoStepsFromTool(claudePart)).toEqual([
      { id: "step_1", text: "Inspect codebase", status: "completed" },
      { id: "step_2", text: "Implementing pill", status: "in_progress" },
      { id: "step_3", text: "Ship PR", status: "pending" },
    ])
    expect(formatNaturalToolSummary(claudePart, "done", "", "zh-CN")).toEqual({
      headline: "更新任务步骤",
      detail: "1/3",
      groupCategory: "other",
    })
  })
})

describe("ConversationFloatingBottomRow and ChecklistEntriesList rendering", () => {
  const running = {
    id: "todos",
    kind: "checklist",
    role: "plan",
    title: "Todos",
    status: "running",
    updated_at: "2026-12-10T00:00:00Z",
  } as const

  function renderRow(slot: SlotSummary) {
    return renderToStaticMarkup(
      <ConversationFloatingBottomRow
        slots={[slot]}
        tunnelManager={null}
        device={null}
        sessionId="s1"
        scrollButton={<button>scroll</button>}
      />
    )
  }

  it("keeps a running legacy checklist expandable without inventing progress", () => {
    for (const summary of [undefined, "Preparing", "1/??"]) {
      const slot = { ...running, summary }
      const html = renderRow(slot)
      expect(html).toContain('data-slot="todo-pill-trigger"')
      expect(html).toContain(">待办<")
      expect(html).not.toContain("待办 0/0")
    }
    expect(renderRow({ ...running, status: "ready" })).not.toContain('data-slot="todo-pill-trigger"')
    expect(renderRow({ ...running, summary: "0 / 3" })).toContain("待办 0/3")
  })

  it("hides explicit empty checklists even if still running, leaving the scroll button intact", () => {
    for (const slot of [
      { ...running, summary: "0 / 0" },
      { ...running, ext: { "aap/checklist_total": 0, "aap/checklist_done": 0 } },
      { ...running, ext: { "aap/checklist_total": 0 }, summary: "1/2" },
    ]) {
      const html = renderRow(slot)
      expect(html).not.toContain('data-slot="todo-pill-trigger"')
      expect(html).toContain(">scroll<")
    }
  })

  it("distinguishes missing counts from loaded empty entries and discards stale details", () => {
    const empty: SlotSnapshot = { kind: "checklist", slot: running, entries: [] }
    expect(readChecklistSlotProgress(running).total).toBeNull()
    expect(readChecklistSlotProgress(running, empty).total).toBe(0)
    const updated = { ...running, summary: "1/3", updated_at: "2026-12-10T00:00:01Z" }
    expect(readChecklistSlotProgress(updated, empty)).toMatchObject({ done: 1, total: 3 })
    expect(readChecklistSlotProgress({ ...running, id: "other", summary: "0/2" }, empty).total).toBe(2)
  })

  it("renders collapsed Todo n/n pill by default alongside scroll button and renders all 5 statuses cleanly", () => {
    const slot: SlotSummary = {
      id: "todos",
      kind: "checklist",
      role: "plan",
      title: "Todos",
      status: "running",
      summary: "2/4",
      updated_at: "2026-12-10T00:00:00Z",
      ext: {
        "aap/checklist_done": 2,
        "aap/checklist_total": 4,
        "aap/checklist_active": "Building UI",
      },
    }
    const html = renderToStaticMarkup(
      <ConversationFloatingBottomRow
        slots={[slot]}
        tunnelManager={null}
        device={null}
        sessionId="antigravity:s1"
        scrollButton={<button type="button" data-test="scroll-btn">scroll</button>}
      />
    )
    expect(html).toContain("@container/todo")
    expect(html).toContain('data-slot="todo-pill-trigger"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("待办 2/4")
    expect(html).toContain('data-test="scroll-btn"')
    expect(html).not.toContain('role="region"')

    const idleHtml = renderToStaticMarkup(
      <ConversationFloatingBottomRow
        slots={[slot]}
        sessionRunning={false}
        tunnelManager={null}
        device={null}
        sessionId="antigravity:s1"
        scrollButton={<button type="button" data-test="scroll-btn">scroll</button>}
      />
    )
    expect(idleHtml).not.toContain('data-slot="todo-pill-trigger"')
    expect(idleHtml).toContain('data-test="scroll-btn"')

    // When every step in the checklist is completed, hide the pill even while the session is still running.
    const allDoneSlot: SlotSummary = {
      ...slot,
      status: "completed",
      summary: "4/4",
      ext: {
        "aap/checklist_done": 4,
        "aap/checklist_total": 4,
      },
    }
    const allDoneHtml = renderToStaticMarkup(
      <ConversationFloatingBottomRow
        slots={[allDoneSlot]}
        sessionRunning={true}
        tunnelManager={null}
        device={null}
        sessionId="antigravity:s1"
        scrollButton={<button type="button" data-test="scroll-btn">scroll</button>}
      />
    )
    expect(allDoneHtml).not.toContain('data-slot="todo-pill-trigger"')
    expect(allDoneHtml).toContain('data-test="scroll-btn"')

    // If any step failed, keep the pill visible even when counters reach total.
    const failedSlot: SlotSummary = {
      ...slot,
      status: "failed",
      summary: "3/4",
      ext: {
        "aap/checklist_done": 3,
        "aap/checklist_total": 4,
        "aap/checklist_failed": true,
      },
    }
    const failedHtml = renderToStaticMarkup(
      <ConversationFloatingBottomRow
        slots={[failedSlot]}
        sessionRunning={true}
        tunnelManager={null}
        device={null}
        sessionId="antigravity:s1"
        scrollButton={<button type="button" data-test="scroll-btn">scroll</button>}
      />
    )
    expect(failedHtml).toContain('data-slot="todo-pill-trigger"')
    expect(failedHtml).toContain("待办 3/4")

    const entries: ChecklistEntry[] = [
      { id: "1", text: "Done step", status: "completed" },
      { id: "2", text: "Active step", status: "in_progress" },
      { id: "3", text: "Failed step", status: "failed" },
      { id: "4", text: "Skipped step", status: "skipped" },
      { id: "5", text: "Pending step", status: "pending" },
    ]
    const listHtml = renderToStaticMarkup(<ChecklistEntriesList entries={entries} />)
    for (const e of entries) {
      expect(listHtml).toContain(e.text)
    }
    expect(listHtml).toContain("text-success")
    expect(listHtml).toContain("text-destructive")
  })

  it("wires sessionRunning into ConversationFloatingBottomRow, moves panel taskLogs to the bottom, and keeps tab close buttons always visible", () => {
    const tunnel = readFileSync(path.join(root, "lib/mesh/device-tunnel.ts"), "utf8")
    expect(tunnel).toContain('slot_kinds: ["timeline", "checklist"]')

    const page = readFileSync(path.join(root, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"), "utf8")
    expect(page).toContain("<ConversationFloatingBottomRow")
    expect(page).toContain("sessionRunning={running}")
    expect(page).toContain('<MessageScrollerButton direction="end" inline />')

    const panelNewTab = readFileSync(path.join(root, "components/conversation/panel-new-tab.tsx"), "utf8")
    expect(panelNewTab.indexOf('t("panel.conversationEdits")')).toBeLessThan(
      panelNewTab.indexOf("<SessionOverview")
    )
    expect(panelNewTab.indexOf('t("panel.background")')).toBeLessThan(
      panelNewTab.indexOf('t("panel.taskLogs")')
    )

    for (const rel of ["components/conversation/side-panel.tsx", "components/orches/orches-side-panel.tsx"]) {
      const src = readFileSync(path.join(root, rel), "utf8")
      expect(src).toContain('data-slot="panel-tabbar"')
      expect(src).toContain("scroll-pl-3 scroll-pr-24 pl-3 pr-24")
      expect(src).toContain("opacity-70 group-hover/tab:opacity-100")
      expect(src).not.toContain('opacity-0 group-hover/tab:opacity-100')
    }
  })
})
