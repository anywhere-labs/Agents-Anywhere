import { describe, expect, it } from "vitest"

import {
  isThoughtOption,
  isWarningModeChoice,
  modeLevel,
  partitionConfigOptions,
  resolveConfigPickerSummary,
} from "@/components/conversation/config-pickers"
import {
  createAapSessionBridgeState,
  inspectRewindAfterTurnId,
  mapAapSelectionsToConfig,
  mergeAapBridgeTimelineSlice,
  reduceAapWatchEventToUiEvents,
} from "@/lib/aap/timeline-adapter"
import type { AapSnapshot, Selection } from "@/lib/aap/web-client"
import { AapChatController } from "@/lib/mobile-embed/aap-chat-controller"
import { MobileBridge } from "@/lib/mobile-embed/bridge"
import type { ConfigOption } from "@/lib/types/v3"
import { applyDraftPick, changedPicks, withPicks } from "@/lib/workbench/prepared-agent"

function makeSnapshot(overrides: Partial<AapSnapshot> = {}): AapSnapshot {
  return {
    epoch: "ep_1",
    load: { state: "ready" },
    session: {
      id: "codex:s1",
      agent: { id: "codex", title: "Codex" },
      title: "Test",
      cwd: "/repo",
      status: "idle",
      created_at: "2026-12-19T00:00:00Z",
      updated_at: "2026-12-19T00:00:00Z",
      capabilities: {
        send: { supported: true, available: true },
        steer: { supported: true, available: true },
        queue: { supported: true, available: true },
        interrupt: { supported: true, available: false },
        rename: { supported: true, available: true },
        delete: { supported: false, available: false },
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
    },
    turns: [],
    has_more: false,
    queued: [],
    interactions: [],
    slots: [],
    ...overrides,
  }
}

describe("prepared-agent draft pick, disabled guard, and empty-string selection support", () => {
  const baseConfig: ConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      kind: "single",
      current: "claude-opus-4-6",
      options: [
        { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
        { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      ],
    },
    {
      id: "effort",
      name: "Effort",
      category: "effort",
      kind: "single",
      current: "max",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "max", name: "Max" },
      ],
    },
    {
      id: "agent",
      name: "Agent",
      category: "other",
      kind: "single",
      current: "architect",
      options: [
        { value: "", name: "Default" },
        { value: "architect", name: "Architect" },
      ],
    },
    {
      id: "workflowMode",
      name: "Workflow",
      category: "other",
      kind: "single",
      disabled: true,
      current: "plan",
      options: [
        { value: "plan", name: "Plan" },
        { value: "auto", name: "Auto" },
      ],
    },
  ]

  it("clears stale dependent effort/thinking picks when changing model", () => {
    const prev = { model: "claude-opus-4-6", effort: "max", thought_level: "xhigh", mode: "plan" }
    const next = applyDraftPick(prev, "model", "claude-sonnet-4-6", baseConfig)
    expect(next).toEqual({ model: "claude-sonnet-4-6", mode: "plan" })
  })

  it("never mutates or submits disabled selections and preserves valid empty-string choices", () => {
    const picks = { agent: "", workflowMode: "auto" }
    const shown = withPicks(baseConfig, picks)
    expect(shown.find((o) => o.id === "workflowMode")?.current).toBe("plan")
    expect(shown.find((o) => o.id === "agent")?.current).toBe("")

    const diff = changedPicks(baseConfig, shown, picks)
    expect(diff).toEqual({ agent: "" })
    expect("workflowMode" in diff).toBe(false)
  })
})

describe("timeline bridge pagination and rewind safety", () => {
  it("preserves loaded older turns across subsequent watch events and never wipes truncated windows", () => {
    const bridge = createAapSessionBridgeState()
    const device = { id: "dev_1", name: "Mac" }

    const snap = makeSnapshot({
      has_more: true,
      turns: [
        {
          id: "t2",
          seq: 2,
          status: "completed",
          started_at: "2026-12-19T00:01:00Z",
          items: [{ id: "u2", seq: 1, type: "user", parts: [{ type: "text", text: "second" }] }],
        },
      ],
    })
    reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: snap }, device)

    // Before older turn is loaded, index 0 with `has_more: true` requests boundary lookup instead of returning null.
    expect(inspectRewindAfterTurnId(bridge, "u2")).toEqual({
      status: "needs_older_boundary",
      beforeTurnSeq: 2,
    })

    // After loading older turns via `mergeAapBridgeTimelineSlice`, a subsequent `session_upsert` must NOT erase t1.
    mergeAapBridgeTimelineSlice(bridge, {
      epoch: "ep_1",
      has_more: false,
      turns: [
        {
          id: "t1",
          seq: 1,
          status: "completed",
          started_at: "2026-12-19T00:00:00Z",
          items: [{ id: "u1", seq: 1, type: "user", parts: [{ type: "text", text: "first" }] }],
        },
      ],
    })
    reduceAapWatchEventToUiEvents(
      bridge,
      { type: "session_upsert", session: { ...snap.session, title: "Renamed" } },
      device
    )

    expect(inspectRewindAfterTurnId(bridge, "u2")).toEqual({ status: "resolved", afterTurnId: "t1" })
    expect(inspectRewindAfterTurnId(bridge, "u1")).toEqual({ status: "resolved", afterTurnId: null })
    expect(inspectRewindAfterTurnId(bridge, "unknown_msg")).toEqual({ status: "missing" })
  })

  it("AapChatController resets timeline on new-epoch empty loading snapshot (0-turn rewind)", () => {
    const controller = new AapChatController(new MobileBridge())
    const snap1 = makeSnapshot({
      epoch: "ep_1",
      turns: [
        {
          id: "t1",
          seq: 1,
          status: "completed",
          started_at: "2026-12-19T00:00:00Z",
          items: [{ id: "u1", seq: 1, type: "user", parts: [{ type: "text", text: "hello" }] }],
        },
      ],
    })
    controller.applySnapshot("dev_1", "codex:s1", snap1)
    expect(controller.store.get().messages).toHaveLength(1)

    // Same-epoch loading placeholder keeps existing messages (no flash on reconnect).
    controller.applySnapshot("dev_1", "codex:s1", makeSnapshot({ epoch: "ep_1", load: { state: "loading" }, turns: [] }))
    expect(controller.store.get().messages).toHaveLength(1)

    // New-epoch empty loading snapshot (e.g. rewind to 0 turns) MUST clear old messages.
    controller.applySnapshot("dev_1", "codex:s1", makeSnapshot({ epoch: "ep_2", load: { state: "loading" }, turns: [] }))
    expect(controller.store.get().messages).toHaveLength(0)
  })
})

describe("AAP selection tone, reasoning role, and mode icon/color mapping", () => {
  it("maps role=reasoning into thought slider and preserves explicit AAP tones & short_label", () => {
    const selections: Selection[] = [
      {
        id: "model",
        kind: "single",
        role: "model",
        label: "模型",
        value: "default",
        options: [],
      },
      {
        id: "thought_level",
        kind: "single",
        role: "reasoning",
        label: "思考深度",
        value: "high",
        options: [
          { value: "low", label: "低" },
          { value: "high", label: "高", short_label: "高" },
        ],
      },
      {
        id: "permission",
        kind: "single",
        role: "permission",
        label: "权限",
        value: "bypassPermissions",
        options: [
          { value: "bypassPermissions", label: "标准权限", tone: "default" },
          { value: "fullAccess", label: "完全访问", tone: "warning" },
        ],
      },
    ]

    const config = mapAapSelectionsToConfig(selections)
    const parts = partitionConfigOptions(config)
    expect(parts.thought?.id).toBe("thought_level")
    expect(isThoughtOption(parts.thought!)).toBe(true)
    expect(parts.rest).toHaveLength(0)

    const summary = resolveConfigPickerSummary(config, "WorkBuddy", "默认模型")
    expect(summary.modelLabel).toBe("默认模型")
    expect(summary.levelText).toBe("高")

    // WorkBuddy standard `bypassPermissions` with `tone: "default"` is NOT warning/danger.
    expect(modeLevel("bypassPermissions", "default")).toBe("auto")
    expect(isWarningModeChoice({ value: "bypassPermissions", tone: "default" }, undefined, true)).toBe(false)
    expect(isWarningModeChoice({ value: "fullAccess", tone: "warning" }, undefined, true)).toBe(true)

    // Antigravity `request-review` maps to `ask` (Lock), NOT `read` (Eye).
    expect(modeLevel("request-review")).toBe("ask")
    expect(modeLevel("turbo", "danger")).toBe("all")
    expect(isWarningModeChoice({ value: "auto", tone: "warning" })).toBe(true)
  })
})
