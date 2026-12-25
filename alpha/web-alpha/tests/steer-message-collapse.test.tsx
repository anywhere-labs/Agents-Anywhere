import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { TooltipProvider } from "@/components/ui/tooltip"
import { EMPTY_TIMELINE, applyWatchEvent } from "@/lib/timeline/store"
import type { AssistantMessage, Control, Session, UserMessage } from "@/lib/types/v3"

const PlainItem: ThreadItem = ({ children }) => <div>{children}</div>

const makeSession = (): Session => ({
  id: "sess-steer-1",
  device: { id: "dev-1", name: "Local Mac" },
  agent: "codex",
  title: "Steer Collapse",
  cwd: "/tmp/demo",
  message_count: 3,
  config: [],
  created_at: "2026-12-13T00:00:00Z",
  updated_at: "2026-12-13T00:00:00Z",
})

const idleControl: Control = {
  state: "idle",
  steer: "native",
  pending: [],
  queued: [],
}

function makeEnv(overrides: Partial<ThreadEnv> = {}): ThreadEnv {
  return {
    me: "Alice",
    approvals: "inline",
    reduceMotion: false,
    imageSrc: () => "",
    answer: () => {},
    open: () => {},
    copy: () => {},
    rewind: () => {},
    ...overrides,
  }
}

function renderThread(messages: Array<UserMessage | AssistantMessage>) {
  const state = applyWatchEvent(EMPTY_TIMELINE, {
    type: "snapshot",
    session: makeSession(),
    messages,
    has_more: false,
    control: idleControl,
  })
  return renderToStaticMarkup(
    <TooltipProvider>
      <ThreadEnvContext.Provider value={makeEnv()}>
        <Thread state={state} Item={PlainItem} />
      </ThreadEnvContext.Provider>
    </TooltipProvider>
  )
}

describe("Steer user message folding", () => {
  const initialUser: UserMessage = {
    id: "u-1",
    seq: 1,
    turn_id: "turn-1",
    role: "user",
    done: true,
    created_at: "2026-12-13T00:00:00Z",
    rewindable: true,
    parts: [{ type: "text", text: "Start working on the feature" }],
  }

  const assistantStep: AssistantMessage = {
    id: "a-1",
    seq: 2,
    turn_id: "turn-1",
    role: "assistant",
    done: true,
    created_at: "2026-12-13T00:00:01Z",
    parts: [{ type: "text", text: "Working on it..." }],
  }

  it("collapses long steered user messages (> 900 chars or > 14 lines) with expand control and omits rewind", () => {
    const longSteerText = Array.from({ length: 18 }, (_, i) => `Line ${i + 1}: additional steer instructions`).join("\n")
    const steerMsg: UserMessage = {
      id: "u-steer-long",
      seq: 3,
      turn_id: "turn-1",
      role: "user",
      done: true,
      steered: true,
      rewindable: true,
      created_at: "2026-12-13T00:00:02Z",
      parts: [{ type: "text", text: longSteerText }],
    }

    const html = renderThread([initialUser, assistantStep, steerMsg])
    expect(html).toContain('data-steer="true"')
    expect(html).toContain('data-user-text-collapsed="true"')
    expect(html).toContain("max-h-64 overflow-hidden")
    expect(html).toContain(`展开全文（${longSteerText.length} 字）`)
    // Only the initial user turn has the rewind action, never the steered message.
    expect(html.match(/撤回到这条消息之前/g)?.length ?? 0).toBe(1)
  })

  it("collapses long single-line steered messages exceeding 900 characters", () => {
    const longSingleLine = "这是一条非常长的插话内容用于验证折叠阈值。".repeat(55)
    expect(longSingleLine.length).toBeGreaterThan(900)
    const steerMsg: UserMessage = {
      id: "u-steer-chars",
      seq: 3,
      turn_id: "turn-1",
      role: "user",
      done: true,
      steered: true,
      created_at: "2026-12-13T00:00:02Z",
      parts: [{ type: "text", text: longSingleLine }],
    }

    const html = renderThread([initialUser, assistantStep, steerMsg])
    expect(html).toContain('data-steer="true"')
    expect(html).toContain('data-user-text-collapsed="true"')
    expect(html).toContain(`展开全文（${longSingleLine.length} 字）`)
  })

  it("keeps short steered messages expanded with no fold button and supports attachment-only steers", () => {
    const shortSteer: UserMessage = {
      id: "u-steer-short",
      seq: 3,
      turn_id: "turn-1",
      role: "user",
      done: true,
      steered: true,
      created_at: "2026-12-13T00:00:02Z",
      parts: [{ type: "text", text: "顺便把单测也补上" }],
    }
    const attachOnlySteer: UserMessage = {
      id: "u-steer-attach",
      seq: 4,
      turn_id: "turn-1",
      role: "user",
      done: true,
      steered: true,
      created_at: "2026-12-13T00:00:03Z",
      parts: [{ type: "file", name: "spec.md", path: "/tmp/demo/spec.md", mime: "text/markdown", size: 1024 }],
    }

    const html = renderThread([initialUser, assistantStep, shortSteer, attachOnlySteer])
    expect(html).not.toContain('data-user-text-collapsed="true"')
    expect(html).not.toContain("展开全文")
    expect(html).toContain("spec.md")
    expect(html).toContain("插话")
  })
})
