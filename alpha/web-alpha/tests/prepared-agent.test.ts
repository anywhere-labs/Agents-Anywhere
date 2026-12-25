import { describe, expect, it } from "vitest"

import { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { ConfigOption, PreparedAgent } from "@/lib/types/v3"
import {
  changedPicks,
  mergePreparedFailure,
  mergePreparedSuccess,
  serializeDraftSelections,
  withPicks,
} from "@/lib/workbench/prepared-agent"

const OPUS_CONFIG: ConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    current: "claude-opus-4-6",
    options: [
      { value: "claude-opus-4-6", name: "Opus 4.6" },
      { value: "claude-sonnet-4-6", name: "Sonnet 4.6" },
      { value: "claude-haiku-4-5", name: "Haiku 4.5" },
    ],
  },
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    current: "max",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  },
  {
    id: "mode",
    name: "Permissions",
    category: "mode",
    current: "default",
    options: [
      { value: "default", name: "Ask" },
      { value: "acceptEdits", name: "Accept edits" },
    ],
  },
]

const SONNET_CONFIG: ConfigOption[] = [
  { ...OPUS_CONFIG[0]!, current: "claude-sonnet-4-6" },
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    current: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  OPUS_CONFIG[2]!,
]

const HAIKU_CONFIG: ConfigOption[] = [
  { ...OPUS_CONFIG[0]!, current: "claude-haiku-4-5" },
  OPUS_CONFIG[2]!,
]

function makePrepared(config: ConfigOption[]): PreparedAgent {
  return {
    prepared_id: "prep_1",
    agent: "claude",
    cwd: "/repo",
    config,
    commands: [],
    expires_at: "2099-01-01T00:00:00.000Z",
  }
}

describe("pre-session draft selection recomputation", () => {
  it("serializes draft selections deterministically regardless of key order", () => {
    expect(serializeDraftSelections(undefined)).toBe("")
    expect(serializeDraftSelections(null)).toBe("")
    expect(serializeDraftSelections({})).toBe("")
    expect(serializeDraftSelections({ model: "a", effort: "high" })).toBe(
      serializeDraftSelections({ effort: "high", model: "a" })
    )
    expect(serializeDraftSelections({ model: "a", tools: ["web", "code"], fast: true })).toBe(
      '[["fast",true],["model","a"],["tools",["web","code"]]]'
    )
  })

  it("preserves baselineConfig across draft_selections refreshes and resets on baseKey change", () => {
    const initial = mergePreparedSuccess(null, "dev|claude|/a#0", "", makePrepared(OPUS_CONFIG))
    expect(initial.status).toBe("ready")
    expect(initial.baselineConfig).toEqual(OPUS_CONFIG)

    const refreshed = mergePreparedSuccess(
      initial,
      "dev|claude|/a#0",
      serializeDraftSelections({ model: "claude-sonnet-4-6" }),
      makePrepared(SONNET_CONFIG)
    )
    expect(refreshed.status).toBe("ready")
    if (refreshed.status === "ready") {
      expect(refreshed.prepared.config).toEqual(SONNET_CONFIG)
    }
    expect(refreshed.baselineConfig).toEqual(OPUS_CONFIG)

    const differentCwd = mergePreparedSuccess(
      refreshed,
      "dev|claude|/b#0",
      serializeDraftSelections({ model: "claude-sonnet-4-6" }),
      makePrepared(SONNET_CONFIG)
    )
    expect(differentCwd.baselineConfig).toEqual(SONNET_CONFIG)
  })

  it("retains ready state when a background draft_selections refresh fails transiently", () => {
    const ready = mergePreparedSuccess(null, "dev|claude|/a#0", "", makePrepared(OPUS_CONFIG))
    const afterTransientError = mergePreparedFailure(ready, {
      baseKey: "dev|claude|/a#0",
      draftKey: serializeDraftSelections({ model: "claude-sonnet-4-6" }),
      status: "failed",
      reason: "timeout",
      message: "deadline exceeded",
      signIn: null,
    })
    expect(afterTransientError).toBe(ready)

    const failureOnFreshBaseKey = mergePreparedFailure(ready, {
      baseKey: "dev|claude|/b#0",
      draftKey: "",
      status: "failed",
      reason: "timeout",
      message: "deadline exceeded",
      signIn: null,
    })
    expect(failureOnFreshBaseKey.status).toBe("failed")
  })

  it("recomputes effort when switching models across clamping, disappearing, and appearing options", () => {
    // 1. Opus (effort=max) -> Sonnet (effort clamped to high): emits both model and clamped effort.
    const sonnetShown = withPicks(SONNET_CONFIG, { model: "claude-sonnet-4-6" })
    expect(changedPicks(OPUS_CONFIG, sonnetShown, { model: "claude-sonnet-4-6" })).toEqual({
      model: "claude-sonnet-4-6",
      effort: "high",
    })

    // 2. User had explicitly picked effort=max on Opus, then switched to Sonnet (max invalid):
    // withPicks ignores invalid "max", shown falls back to "high", changedPicks sends valid "high".
    const staleEffortPicks = { model: "claude-sonnet-4-6", effort: "max" }
    const sonnetAfterStaleEffort = withPicks(SONNET_CONFIG, staleEffortPicks)
    expect(sonnetAfterStaleEffort.find((o) => o.id === "effort")?.current).toBe("high")
    expect(changedPicks(OPUS_CONFIG, sonnetAfterStaleEffort, staleEffortPicks)).toEqual({
      model: "claude-sonnet-4-6",
      effort: "high",
    })

    // 3. Opus -> Haiku (no effort option): omits effort cleanly.
    const haikuShown = withPicks(HAIKU_CONFIG, { model: "claude-haiku-4-5" })
    expect(changedPicks(OPUS_CONFIG, haikuShown, { model: "claude-haiku-4-5" })).toEqual({
      model: "claude-haiku-4-5",
    })

    // 4. Haiku (no effort in baseline) -> Opus (effort appears dynamically): emits both model and effort.
    const opusFromHaiku = withPicks(OPUS_CONFIG, { model: "claude-opus-4-6" })
    expect(changedPicks(HAIKU_CONFIG, opusFromHaiku, { model: "claude-opus-4-6" })).toEqual({
      model: "claude-opus-4-6",
      effort: "max",
    })

    // 5. After cwd switch with explicit model pick, baseline already reflects the drafted model:
    // explicit pick is still emitted so createSession does not revert to the agent default.
    const afterCwdSwitchShown = withPicks(SONNET_CONFIG, { model: "claude-sonnet-4-6" })
    expect(changedPicks(SONNET_CONFIG, afterCwdSwitchShown, { model: "claude-sonnet-4-6" })).toEqual({
      model: "claude-sonnet-4-6",
    })
  })

  it("forwards draft_selections from DeviceTunnelManager.prepareSession to aap.v1.Agents/inspect_context", async () => {
    const calls: Array<{ service: string; method: string; params: unknown }> = []
    const fakeMesh = {
      unary: async (service: string, method: string, params: unknown) => {
        calls.push({ service, method, params })
        const draft = (params as { draft_selections?: Record<string, unknown> }).draft_selections
        const model = typeof draft?.model === "string" ? draft.model : "claude-opus-4-6"
        return {
          agent: { id: "claude", title: "Claude Code" },
          capabilities: {},
          commands: [],
          selections:
            model === "claude-haiku-4-5"
              ? [
                  {
                    id: "model",
                    kind: "single",
                    role: "model",
                    label: "Model",
                    value: "claude-haiku-4-5",
                    options: [
                      { value: "claude-opus-4-6", label: "Opus 4.6" },
                      { value: "claude-haiku-4-5", label: "Haiku 4.5" },
                    ],
                  },
                ]
              : [
                  {
                    id: "model",
                    kind: "single",
                    role: "model",
                    label: "Model",
                    value: "claude-opus-4-6",
                    options: [
                      { value: "claude-opus-4-6", label: "Opus 4.6" },
                      { value: "claude-haiku-4-5", label: "Haiku 4.5" },
                    ],
                  },
                  {
                    id: "effort",
                    kind: "single",
                    role: "effort",
                    label: "Effort",
                    value: "high",
                    options: [
                      { value: "low", label: "Low" },
                      { value: "high", label: "High" },
                    ],
                  },
                ],
        }
      },
      close: async () => undefined,
    }

    const manager = new DeviceTunnelManager("acct_test", null)
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set("dev_1", {
      deviceId: "dev_1",
      mode: "normal",
      tunnelId: "tun_1",
      expiresAtMs: Date.now() + 3600_000,
      mesh: fakeMesh,
    })

    const device = { id: "dev_1", mode_hint: "normal" as const, presence: "online" as const }
    const initial = await manager.prepareSession(device, { agent: "claude", cwd: "/repo" })
    expect(calls[0]).toEqual({
      service: "aap.v1.Agents",
      method: "inspect_context",
      params: { agent: "claude", cwd: "/repo" },
    })
    expect(initial.config.map((c) => c.id)).toEqual(["model", "effort"])

    const switched = await manager.prepareSession(device, {
      agent: "claude",
      cwd: "/repo",
      draft_selections: { model: "claude-haiku-4-5" },
    })
    expect(calls[1]).toEqual({
      service: "aap.v1.Agents",
      method: "inspect_context",
      params: {
        agent: "claude",
        cwd: "/repo",
        draft_selections: { model: "claude-haiku-4-5" },
      },
    })
    expect(switched.config.map((c) => c.id)).toEqual(["model"])
  })
})
