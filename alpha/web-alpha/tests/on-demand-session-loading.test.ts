import { describe, expect, it } from "vitest"

import { computeToolDiffRows, diffCounts, isCreatedDiff, isUnifiedDiffPatch } from "@/components/conversation/diff"
import {
  createAapSessionBridgeState,
  reduceAapWatchEventToUiEvents,
} from "@/lib/aap/timeline-adapter"
import {
  applySlotsWatchEvent,
  type AapSnapshot,
  type SlotSummary,
} from "@/lib/aap/web-client"
import { buildExportContext, DEFAULT_EXPORT_CONTEXT_OPTIONS } from "@/lib/workbench/export-context"
import type { Message } from "@/lib/types/v3"

const BASE_CAPS = {
  send: { supported: true, available: true },
  steer: { supported: true, available: true },
  queue: { supported: true, available: true },
  interrupt: { supported: true, available: true },
  rename: { supported: true, available: true },
  delete: { supported: false, available: false },
  fork: { supported: true, available: true },
  rewind: { supported: false, available: false },
  set_selections: { supported: true, available: true },
  run_command: { supported: true, available: true },
  input_image: { supported: true, available: true },
  input_audio: { supported: false, available: false },
  input_file: { supported: true, available: true },
}

describe("on-demand session loading and compacted unified diffs", () => {
  it("distinguishes unified diff edits from newly created files in isCreatedDiff", () => {
    const editPatch = [
      "--- a/CHANGELOG.md",
      "+++ b/CHANGELOG.md",
      "@@ -10,3 +10,4 @@",
      " line 10",
      "+added line",
      " line 11",
    ].join("\n")

    expect(isUnifiedDiffPatch(undefined, editPatch)).toBe(true)
    expect(isCreatedDiff(undefined, editPatch)).toBe(false)
    expect(diffCounts(computeToolDiffRows(undefined, editPatch))).toEqual({ additions: 1, deletions: 0 })

    const newFilePatch = [
      "--- /dev/null",
      "+++ b/src/new-file.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1",
      "+export const b = 2",
    ].join("\n")
    expect(isCreatedDiff(undefined, newFilePatch)).toBe(true)

    // Classic pairs
    expect(isCreatedDiff(undefined, "export const x = 1\n")).toBe(true)
    expect(isCreatedDiff("export const x = 1\n", "export const x = 2\n")).toBe(false)
  })

  it("preserves compact capability from session.capabilities when session.commands is lazily omitted", () => {
    const now = "2026-12-10T00:00:00Z"
    const snapshot: AapSnapshot = {
      session: {
        id: "antigravity:s1",
        agent: { id: "antigravity", title: "Antigravity" },
        title: "Test",
        cwd: "/repo",
        status: "idle",
        created_at: now,
        updated_at: now,
        capabilities: {
          ...BASE_CAPS,
          compact: { supported: true, available: true },
          compact_instructions: { supported: true, available: true },
        },
        selections: [],
        commands: [],
        actions: [],
      },
      load: { state: "ready" },
      epoch: "ep_1",
      turns: [],
      has_more: false,
      queued: [],
      interactions: [],
      slots: [],
    }

    const bridge = createAapSessionBridgeState()
    const events = reduceAapWatchEventToUiEvents(
      bridge,
      { type: "snapshot", snapshot },
      { id: "dev-1", name: "Mac" }
    )
    const snapEv = events.find((e) => e.type === "snapshot")
    expect(snapEv?.type).toBe("snapshot")
    if (snapEv?.type === "snapshot") {
      expect(snapEv.control.capabilities?.compact).toBe(true)
      expect(snapEv.control.capabilities?.compact_instructions).toBe(true)
    }

    // Mid-turn disabling compact propagates via session_upsert even when commands remains []
    const upsertEvents = reduceAapWatchEventToUiEvents(
      bridge,
      {
        type: "session_upsert",
        session: {
          ...snapshot.session,
          capabilities: {
            ...BASE_CAPS,
            compact: { supported: true, available: false },
            compact_instructions: { supported: true, available: false },
          },
        },
      },
      { id: "dev-1", name: "Mac" }
    )
    const ctrlEv = upsertEvents.find((e) => e.type === "control")
    expect(ctrlEv?.type).toBe("control")
    if (ctrlEv?.type === "control") {
      expect(ctrlEv.control.capabilities?.compact).toBe(false)
      expect(ctrlEv.control.capabilities?.compact_instructions).toBe(false)
    }
  })

  it("applies SlotsWatchEvent snapshots, upserts, and deletions cleanly", () => {
    const now = "2026-12-10T00:00:00Z"
    const s1: SlotSummary = {
      id: "task-1",
      kind: "log",
      role: "command",
      title: "task-1",
      status: "running",
      updated_at: now,
    }
    const s2: SlotSummary = {
      id: "doc-1",
      kind: "document",
      role: "artifact",
      title: "plan.md",
      status: "ready",
      updated_at: now,
    }
    let slots = applySlotsWatchEvent([], { type: "slots_snapshot", slots: [s1] })
    expect(slots.map((s) => s.id)).toEqual(["task-1"])

    slots = applySlotsWatchEvent(slots, {
      type: "slot_summary_upsert",
      slot: { ...s1, status: "completed" },
    })
    expect(slots[0]?.status).toBe("completed")

    slots = applySlotsWatchEvent(slots, { type: "slot_summary_upsert", slot: s2 })
    expect(slots.map((s) => s.id)).toEqual(["task-1", "doc-1"])

    slots = applySlotsWatchEvent(slots, { type: "slot_deleted", slot_id: "task-1" })
    expect(slots.map((s) => s.id)).toEqual(["doc-1"])
  })

  it("exports unified diff patches directly without redundant before/after headers", () => {
    const patch = "--- a/foo.ts\n+++ b/foo.ts\n@@ -1,2 +1,2 @@\n-old\n+new"
    const messages: Message[] = [
      {
        id: "m1",
        seq: 1,
        role: "user",
        done: true,
        created_at: "2026-12-10T00:00:00Z",
        parts: [{ type: "text", text: "Fix foo.ts" }],
      },
      {
        id: "m2",
        seq: 2,
        turn_id: "t1",
        role: "assistant",
        done: true,
        created_at: "2026-12-10T00:00:01Z",
        parts: [
          {
            type: "tool",
            id: "t1",
            title: "edit_file",
            kind: "edit",
            status: "completed",
            diffs: [{ path: "foo.ts", new_text: patch }],
          },
        ],
      },
    ]
    const { markdown: md } = buildExportContext(
      messages,
      { sessionId: "s1", title: "Test" },
      {
        ...DEFAULT_EXPORT_CONTEXT_OPTIONS,
        includeMetadata: false,
        includeTools: true,
        toolDetail: "full",
      }
    )
    expect(md).toContain("--- a/foo.ts\n+++ b/foo.ts\n@@ -1,2 +1,2 @@")
    expect(md).not.toContain("@@ after @@")
  })
})
