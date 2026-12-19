import { describe, expect, it } from "vitest"
import { DeadlineExceededError, ErrorCode, MeshCallError } from "meshcall/web"

import { isAllowedOption, isDeclineAction, inferPermissionKind } from "@/lib/aap/interactions"
import { buildAapContentParts, findMatchingCommand, parseSlashCommandLine } from "@/lib/aap/parts"
import {
  createAapSessionBridgeState,
  mapAapTurnsToMessages,
  reduceAapWatchEventToUiEvents,
} from "@/lib/aap/timeline-adapter"
import {
  AapClientError,
  applySlotWatchEvent,
  type AapSession,
  type AapSnapshot,
  type AapTurn,
  type SlotSnapshot,
} from "@/lib/aap/web-client"
import { isDeadlineExceeded, isMethodNotFound } from "@/lib/errors/rpc-error"
import { applyWatchEvent, EMPTY_TIMELINE } from "@/lib/timeline/store"
import { computeToolDiffRows, diffCounts } from "@/components/conversation/diff"
import { isModeOption } from "@/components/conversation/config-pickers"
import { turnsOf } from "@/components/conversation/turns"
import { changedPicks, withPicks } from "@/lib/workbench/prepared-agent"
import { guardImeFormEnter, isImeComposing } from "@/lib/ui/ime"
import type { ConfigOption } from "@/lib/types/v3"

const BASE_SESSION: AapSession = {
  id: "sess_1",
  title: "Test",
  agent: { id: "claude", title: "Claude Code" },
  cwd: "/tmp/proj",
  status: "idle",
  capabilities: {
    send: { supported: true, available: true },
    steer: { supported: true, available: true },
    queue: { supported: true, available: true },
    interrupt: { supported: true, available: true },
    rename: { supported: true, available: true },
    delete: { supported: true, available: true },
    fork: { supported: true, available: true },
    rewind: { supported: true, available: true },
    set_selections: { supported: true, available: true },
    run_command: { supported: true, available: true },
    input_image: { supported: true, available: true },
    input_audio: { supported: false, available: false },
    input_file: { supported: true, available: true },
  },
  selections: [],
  commands: [],
  actions: [],
  created_at: "2026-12-06T00:00:00Z",
  updated_at: "2026-12-06T00:00:00Z",
}

describe("Batch 1: AAP timeline turn pairing & steered messages", () => {
  it("pairs AAP UserMessage (id=item.id, turn_id=turn.id) with AssistantMessage (turn_id=turn.id)", () => {
    const turn: AapTurn = {
      id: "turn_abc",
      seq: 1,
      status: "completed",
      started_at: "2026-12-06T00:00:00Z",
      ended_at: "2026-12-06T00:00:05Z",
      items: [
        {
          id: "u_item_1",
          seq: 1,
          type: "user",
          parts: [{ type: "text", text: "hello" }],
        },
        {
          id: "u_item_2",
          seq: 2,
          type: "user",
          parts: [{ type: "text", text: "steer follow-up" }],
        },
        {
          id: "m_item_3",
          seq: 3,
          type: "message",
          parts: [{ type: "text", text: "world" }],
        },
      ],
    }

    const messages = mapAapTurnsToMessages([turn], { session: BASE_SESSION, slots: [] })
    expect(messages).toHaveLength(3)
    expect(messages[0].role === "user" && messages[0].turn_id).toBe("turn_abc")
    expect(messages[0].role === "user" && messages[0].steered).toBeUndefined()
    expect(messages[1].role === "user" && messages[1].steered).toBe(true)

    const { turns } = turnsOf(messages, [])
    expect(turns).toHaveLength(1)
    expect(turns[0].user?.id).toBe("u_item_1")
    expect(turns[0].user?.rewindable).toBe(true)
    expect(turns[0].items).toHaveLength(2)
    expect(turns[0].items[0].role).toBe("user")
    expect(turns[0].items[1].role).toBe("assistant")
  })
})

describe("Batch 1: Approval interactions & remembered requests", () => {
  it("recognizes decline / reject / cancel variants and never defaults denied approvals to allowed", () => {
    expect(inferPermissionKind("decline")).toBe("reject_once")
    expect(inferPermissionKind("reject_once")).toBe("reject_once")
    expect(inferPermissionKind("deny_always")).toBe("reject_always")
    expect(isDeclineAction("decline")).toBe(true)
    expect(isDeclineAction("reject_once")).toBe(true)
    expect(isDeclineAction("allow_once")).toBe(false)
    expect(isAllowedOption(undefined, "reject")).toBe(false)
    expect(isAllowedOption(undefined, "deny_once")).toBe(false)
    expect(isAllowedOption(undefined, "allow")).toBe(true)
  })

  it("indexes pending requests by both request_id and tool_call_id in TimelineStore", () => {
    const next = applyWatchEvent(EMPTY_TIMELINE, {
      type: "control",
      control: {
        state: "running",
        steer: "native",
        queued: [],
        pending: [
          {
            request_id: "inter_99",
            message_id: "tool_42",
            tool_call_id: "tool_42",
            title: "Run rm -rf",
            options: [
              { id: "allow_once", name: "Allow", kind: "allow_once" },
              { id: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        ],
      },
    })
    expect(next.requests["inter_99"]?.request_id).toBe("inter_99")
    expect(next.requests["tool_42"]?.request_id).toBe("inter_99")
  })
})

describe("Batch 1: RPC error preservation", () => {
  it("detects DeadlineExceededError and METHOD_NOT_FOUND through AapClientError", () => {
    expect(isDeadlineExceeded(new DeadlineExceededError("timeout"))).toBe(true)
    expect(
      isDeadlineExceeded(
        new AapClientError("internal", "timeout", {
          retryable: true,
          meshCode: ErrorCode.DEADLINE_EXCEEDED,
        })
      )
    ).toBe(true)
    expect(
      isMethodNotFound(
        new AapClientError("internal", "not found", {
          meshCode: ErrorCode.METHOD_NOT_FOUND,
        })
      )
    ).toBe(true)
    expect(
      isMethodNotFound(new MeshCallError(ErrorCode.METHOD_NOT_FOUND, "missing"))
    ).toBe(true)
  })
})

describe("Batch 1: Slot watch reducer & tool-linked subagent re-emission", () => {
  it("re-emits tool items linked via slot.parent_item_id on slot_summary_upsert and slot_deleted", () => {
    const bridge = createAapSessionBridgeState()
    const snapshot: AapSnapshot = {
      session: BASE_SESSION,
      load: { state: "ready" },
      epoch: "ep1",
      turns: [
        {
          id: "t1",
          seq: 1,
          status: "running",
          started_at: "2026-12-06T00:00:00Z",
          items: [
            {
              id: "tool_task_1",
              seq: 1,
              type: "tool",
              kind: "other",
              title: "Agent",
              status: "in_progress",
            },
          ],
        },
      ],
      has_more: false,
      queued: [],
      interactions: [],
      slots: [
        {
          id: "slot_sub_1",
          kind: "timeline",
          role: "subagent",
          title: "Explore repo",
          status: "running",
          parent_item_id: "tool_task_1",
          updated_at: "2026-12-06T00:00:01Z",
        },
      ],
    }

    reduceAapWatchEventToUiEvents(
      bridge,
      { type: "snapshot", snapshot },
      { id: "dev1", name: "Mac" }
    )

    const upsertEvents = reduceAapWatchEventToUiEvents(
      bridge,
      {
        type: "slot_summary_upsert",
        slot: {
          id: "slot_sub_1",
          kind: "timeline",
          role: "subagent",
          title: "Explore repo",
          status: "completed",
          summary: "Done",
          parent_item_id: "tool_task_1",
          updated_at: "2026-12-06T00:00:05Z",
        },
      },
      { id: "dev1", name: "Mac" }
    )
    const itemEv = upsertEvents.find((e) => e.type === "item")
    expect(itemEv?.type).toBe("item")
    if (itemEv?.type === "item" && itemEv.message.role === "assistant") {
      expect(itemEv.message.parts[0].type).toBe("subagent")
      if (itemEv.message.parts[0].type === "subagent") {
        expect(itemEv.message.parts[0].status).toBe("completed")
      }
    }

    const deleteEvents = reduceAapWatchEventToUiEvents(
      bridge,
      { type: "slot_deleted", slot_id: "slot_sub_1" },
      { id: "dev1", name: "Mac" }
    )
    expect(deleteEvents.some((e) => e.type === "item")).toBe(true)
  })

  it("reduces SlotWatchEvent updates including summary, turns, items, and deletion", () => {
    const initial: SlotSnapshot = {
      kind: "timeline",
      slot: {
        id: "s1",
        kind: "timeline",
        role: "subagent",
        title: "Worker",
        status: "running",
        updated_at: "2026-12-06T00:00:00Z",
      },
      epoch: "ep1",
      turns: [],
      has_more: false,
    }
    let state = applySlotWatchEvent(null, { type: "slot_snapshot", snapshot: initial })
    state = applySlotWatchEvent(state, {
      type: "slot_summary_upsert",
      slot: { ...initial.slot, status: "completed", summary: "Finished" },
    })
    expect(state?.slot.status).toBe("completed")
    expect(state?.slot.summary).toBe("Finished")

    state = applySlotWatchEvent(state, {
      type: "turn_upsert",
      epoch: "ep1",
      turn: {
        id: "t1",
        seq: 1,
        status: "completed",
        started_at: "2026-12-06T00:00:00Z",
        items: [{ id: "i1", seq: 1, type: "message", parts: [{ type: "text", text: "hi" }] }],
      },
    })
    expect(state?.kind === "timeline" && state.turns).toHaveLength(1)

    state = applySlotWatchEvent(state, { type: "slot_deleted", slot_id: "s1" })
    expect(state).toBeNull()
  })
})

describe("Batch 1: Selections, parts, diff & IME helpers", () => {
  it("preserves multi and toggle selections in withPicks/changedPicks and recognizes permission mode", () => {
    const config: ConfigOption[] = [
      {
        id: "permission",
        name: "Permission",
        category: "permission",
        kind: "single",
        current: "ask",
        options: [
          { value: "ask", name: "Ask" },
          { value: "auto", name: "Auto" },
        ],
      },
      {
        id: "tools",
        name: "Tools",
        kind: "multi",
        current: "web",
        values: ["web"],
        options: [
          { value: "web", name: "Web" },
          { value: "code", name: "Code" },
        ],
      },
      {
        id: "fast",
        name: "Fast",
        kind: "toggle",
        current: "false",
        options: [
          { value: "true", name: "On" },
          { value: "false", name: "Off" },
        ],
      },
    ]

    expect(isModeOption(config[0])).toBe(true)
    const shown = withPicks(config, { tools: ["web", "code", "invalid"], fast: true })
    expect(shown[1].values).toEqual(["web", "code"])
    expect(shown[2].current).toBe("true")
    expect(changedPicks(config, shown)).toEqual({
      tools: ["web", "code"],
      fast: true,
    })
  })

  it("builds AAP content parts & parses slash commands consistently", () => {
    const parts = buildAapContentParts({
      content: "check this",
      file_refs: [{ path: "/repo/a.ts", label: "a.ts" }],
      attachments: [{ path: "/tmp/img.png", mime: "image/png", name: "img.png", size: 12 }],
    })
    expect(parts.map((p) => p.type)).toEqual(["text", "file_ref", "attachment"])
    expect(parseSlashCommandLine("  /review   src/a.ts ")).toEqual({
      name: "review",
      args: "src/a.ts",
    })
    const matched = findMatchingCommand([{ name: "review" }], "/REVIEW pr 1")
    expect(matched?.args).toBe("pr 1")
  })

  it("counts unified diff additions/deletions accurately in computeToolDiffRows", () => {
    const patch = [
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,2 +1,2 @@",
      "-const a = 1",
      "+const a = 2",
      " const b = 3",
    ].join("\n")
    const counts = diffCounts(computeToolDiffRows(undefined, patch))
    expect(counts).toEqual({ additions: 1, deletions: 1 })
  })

  it("guards IME composition on Enter inside forms", () => {
    let prevented = false
    const fakeEvent = {
      key: "Enter",
      nativeEvent: { isComposing: false, keyCode: 229 } as KeyboardEvent,
      preventDefault: () => {
        prevented = true
      },
    } as unknown as React.KeyboardEvent
    expect(isImeComposing(fakeEvent)).toBe(true)
    expect(guardImeFormEnter(fakeEvent)).toBe(true)
    expect(prevented).toBe(true)
  })
})
