import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { Markdown } from "@/components/conversation/markdown"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DEFAULT_LOCALE, translate } from "@/lib/i18n"
import { EMPTY_TIMELINE, SNAPSHOT_RUNNING_SUPPRESS_MIN_CHARS, applyWatchEvent } from "@/lib/timeline/store"
import type { AssistantMessage, Control, Session } from "@/lib/types/v3"

const PlainItem: ThreadItem = ({ children }) => <div>{children}</div>

const makeSession = (id: string): Session => ({
  id,
  device: { id: "dev-1", name: "Local Mac" },
  agent: "codex",
  title: "Session",
  cwd: "/tmp/demo",
  message_count: 1,
  config: [],
  created_at: "2026-12-10T00:00:00Z",
  updated_at: "2026-12-10T00:00:00Z",
})

const runningControl: Control = {
  state: "running",
  steer: "native",
  pending: [],
  queued: [],
}

const idleControl: Control = {
  state: "idle",
  steer: "native",
  pending: [],
  queued: [],
}

const makeStreamingAssistant = (id: string, seq: number, text: string, done = false): AssistantMessage => ({
  id,
  seq,
  turn_id: `turn-${id}`,
  role: "assistant",
  done,
  created_at: "2026-12-10T00:00:00Z",
  parts: [{ type: "text", text }],
})

const makeStreamingThinking = (id: string, seq: number, text: string, done = false): AssistantMessage => ({
  id,
  seq,
  turn_id: `turn-${id}`,
  role: "assistant",
  done,
  created_at: "2026-12-10T00:00:00Z",
  parts: [{ type: "thinking", text }],
})

it("keeps the working indicator between messages while only a non-blocking question is open", () => {
  const working = translate(DEFAULT_LOCALE, "conv.working")
  const render = (blocking: boolean) => {
    const state = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session: makeSession("sess-running"),
      messages: [makeStreamingAssistant("q", 1, "Which language?", true)],
      has_more: false,
      control: {
        ...runningControl,
        pending: [{ request_id: "req", message_id: "q", tool_call_id: "q", title: "Language", options: [], blocking }],
      },
    })
    return renderToStaticMarkup(<TooltipProvider><Thread state={state} Item={PlainItem} /></TooltipProvider>)
  }
  expect(render(false)).toContain(working)
  expect(render(true)).not.toContain(working)
})

describe("Suppress streaming fade-in ONLY when restoring an already-running session with bulk output", () => {
  const bulkText = "这是一段在切换进会话前就已经输出完成的长回复文本。".repeat(20)

  it("marks only substantial in-progress messages from a running session's initial snapshot", () => {
    expect(bulkText.length).toBeGreaterThanOrEqual(SNAPSHOT_RUNNING_SUPPRESS_MIN_CHARS)

    // 1. Restoring a running session with bulk pre-existing output suppresses THAT message.
    const bulkMsg = makeStreamingAssistant("msg-bulk", 1, bulkText)
    const restored = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session: makeSession("sess-running"),
      messages: [bulkMsg],
      has_more: false,
      control: runningControl,
    })
    expect(restored.initialMessageIds?.has("msg-bulk")).toBe(true)

    // 2. Subsequent live messages / thinking steps in that session are NOT suppressed.
    const liveThinking = makeStreamingThinking("think-live", 2, bulkText)
    const afterLive = applyWatchEvent(restored, { type: "message", message: liveThinking })
    expect(afterLive.initialMessageIds?.has("think-live")).toBe(false)

    // 3. Newly created conversation (snapshot has tiny fresh text < threshold) keeps animation enabled.
    const newSession = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session: makeSession("sess-new"),
      messages: [makeStreamingAssistant("msg-fresh", 1, "好的，我先看看")],
      has_more: false,
      control: runningControl,
    })
    expect(newSession.initialMessageIds).toBeUndefined()

    // 4. Opening an idle conversation never populates initialMessageIds.
    const idleSession = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session: makeSession("sess-idle"),
      messages: [makeStreamingAssistant("msg-done", 1, bulkText, true)],
      has_more: false,
      control: idleControl,
    })
    expect(idleSession.initialMessageIds).toBeUndefined()

    // 5. Restoring a running session that first emits an empty `loading` snapshot still suppresses bulk
    //    messages when the hydrated `ready` snapshot arrives, while a later reconnect does NOT re-suppress live items.
    const loadingPlaceholder = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session: makeSession("sess-loading"),
      messages: [],
      has_more: false,
      control: { ...runningControl, load: { state: "loading" } },
    })
    expect(loadingPlaceholder.initialLoadPending).toBe(true)
    const hydrated = applyWatchEvent(loadingPlaceholder, {
      type: "snapshot",
      session: makeSession("sess-loading"),
      messages: [makeStreamingAssistant("msg-hydrated", 1, bulkText)],
      has_more: false,
      control: { ...runningControl, load: { state: "ready" } },
    })
    expect(hydrated.initialLoadPending).toBeUndefined()
    expect(hydrated.initialMessageIds?.has("msg-hydrated")).toBe(true)

    const reconnected = applyWatchEvent(hydrated, {
      type: "snapshot",
      session: makeSession("sess-loading"),
      messages: [
        makeStreamingAssistant("msg-hydrated", 1, bulkText, true),
        makeStreamingThinking("think-after-reconnect", 2, bulkText, false),
      ],
      has_more: false,
      control: { ...runningControl, load: { state: "ready" } },
    })
    expect(reconnected.initialMessageIds?.has("think-after-reconnect")).toBe(false)
  })

  it("preserves Streamdown fade-in animation for live thinking/reply blocks of any size, and suppresses only restored bulk snapshot messages", () => {
    // Live thinking block with >120 chars still animates smoothly!
    const liveThinkingHtml = renderToStaticMarkup(
      <Markdown streaming size="compact">
        {bulkText}
      </Markdown>
    )
    expect(liveThinkingHtml).toContain("data-sd-animate")

    // Restored running session bulk message renders immediately without fade-in spans.
    const restored = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session: makeSession("sess-running"),
      messages: [makeStreamingAssistant("msg-bulk", 1, bulkText)],
      has_more: false,
      control: runningControl,
    })
    const restoredHtml = renderToStaticMarkup(
      <TooltipProvider>
        <Thread state={restored} Item={PlainItem} />
      </TooltipProvider>
    )
    expect(restoredHtml).toContain("这是一段在切换进会话前就已经输出完成的长回复文本")
    expect(restoredHtml).not.toContain("data-sd-animate")

    // Live thinking block arriving after restore still animates!
    const withLiveThinking = applyWatchEvent(restored, {
      type: "message",
      message: makeStreamingThinking("think-live", 2, "正在分析代码结构并制定修改方案，准备检查相关文件。".repeat(5)),
    })
    const liveHtml = renderToStaticMarkup(
      <TooltipProvider>
        <Thread state={withLiveThinking} Item={PlainItem} />
      </TooltipProvider>
    )
    expect(liveHtml).toContain("data-sd-animate")
  })
})
