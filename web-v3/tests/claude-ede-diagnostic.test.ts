import { describe, expect, it } from "vitest"

import {
  isClaudeEdeInterruptedMessage,
  mapAapSnapshotToControl,
  mapAapTurnsToMessages,
  sanitizeTurnErrorMessage,
} from "@/lib/aap/timeline-adapter"
import type { AapSnapshot, AapTurn } from "@/lib/aap/web-client"

const RAW_EDE = "[ede_diagnostic]\nresult_type=user\nlast_content_type=n/a\nstop_reason=tool_use"

describe("Claude [ede_diagnostic] suppression", () => {
  it("recognizes pure [ede_diagnostic] user/tool_use interruption payloads", () => {
    expect(isClaudeEdeInterruptedMessage(RAW_EDE)).toBe(true)
    expect(
      isClaudeEdeInterruptedMessage(
        "API rate limit exceeded\n[ede_diagnostic]\nresult_type=user\nstop_reason=tool_use"
      )
    ).toBe(false)
    expect(
      isClaudeEdeInterruptedMessage(
        "[ede_diagnostic]\nresult_type=assistant\nlast_content_type=text\nstop_reason=end_turn"
      )
    ).toBe(false)
  })

  it("strips internal [ede_diagnostic] blocks from mixed error messages", () => {
    expect(
      sanitizeTurnErrorMessage(
        "Request failed (429)\n[ede_diagnostic]\nresult_type=assistant\nlast_content_type=text\nstop_reason=end_turn"
      )
    ).toBe("Request failed (429)")
    expect(sanitizeTurnErrorMessage(RAW_EDE)).toBeUndefined()
  })

  it("maps legacy [ede_diagnostic] error turns cleanly to idle + interrupted without surfacing a red error bubble", () => {
    const turn: AapTurn = {
      id: "t1",
      seq: 1,
      status: "error",
      started_at: "2026-12-15T15:30:00Z",
      ended_at: "2026-12-15T15:31:00Z",
      error: {
        code: "error_during_execution",
        message: RAW_EDE,
        retryable: false,
      },
      items: [
        {
          id: "u1",
          seq: 1,
          type: "user",
          parts: [{ type: "text", text: "check status" }],
        },
        {
          id: "tool1",
          seq: 2,
          type: "tool",
          title: "Bash",
          kind: "execute",
          status: "failed",
          output: "The user doesn't want to proceed with this tool use.",
        },
      ],
    }

    const snapshot: AapSnapshot = {
      session: {
        id: "claude:sess-1",
        agent_id: "claude",
        cwd: "/repo",
        title: "Test",
        status: "idle",
        created_at: "2026-12-15T15:30:00Z",
        updated_at: "2026-12-15T15:31:00Z",
        selections: [],
        capabilities: {},
      },
      turns: [turn],
      interactions: [],
      queued: [],
      slots: [],
      commands: [],
      load: { state: "ready" },
      seq: 10,
      has_more: false,
    } as unknown as AapSnapshot

    const { control } = mapAapSnapshotToControl(snapshot)
    expect(control.state).toBe("idle")
    expect(control.error).toBeUndefined()

    const messages = mapAapTurnsToMessages([turn], snapshot)
    const assistantMsg = messages.find((m) => m.role === "assistant")
    expect(assistantMsg?.role).toBe("assistant")
    expect(assistantMsg && "interrupted" in assistantMsg ? assistantMsg.interrupted : false).toBe(true)
  })
})
