import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
  INITIAL_STREAM_ANIMATE_MAX_CHARS,
  InitialSnapshotIdsContext,
  Markdown,
  shouldSuppressStreamAnimationOnMount,
} from "@/components/conversation/markdown"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { TooltipProvider } from "@/components/ui/tooltip"
import { EMPTY_TIMELINE, applyWatchEvent } from "@/lib/timeline/store"
import type { AssistantMessage, Control, Session } from "@/lib/types/v3"

const PlainItem: ThreadItem = ({ children }) => <div>{children}</div>

const makeSession = (id: string): Session => ({
  id,
  device: { id: "dev-1", name: "Local Mac" },
  agent: "codex",
  title: "Running session",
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

const makeStreamingAssistant = (id: string, seq: number, text: string): AssistantMessage => ({
  id,
  seq,
  turn_id: `turn-${id}`,
  role: "assistant",
  done: false,
  created_at: "2026-12-10T00:00:00Z",
  parts: [{ type: "text", text }],
})

describe("Suppress streaming fade-in animation on first-screen / bulk running sessions", () => {
  it("records initial snapshot message IDs per session and preserves them across live updates", () => {
    const m1 = makeStreamingAssistant("msg-1", 1, "已生成了一大段内容")
    const s1 = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session: makeSession("sess-1"),
      messages: [m1],
      has_more: false,
      control: runningControl,
    })
    expect(s1.initialMessageIds?.has("msg-1")).toBe(true)

    // Subsequent live message in the same session is NOT marked as initial snapshot.
    const m2 = makeStreamingAssistant("msg-2", 2, "新消息")
    const s2 = applyWatchEvent(s1, { type: "message", message: m2 })
    expect(s2.initialMessageIds?.has("msg-1")).toBe(true)
    expect(s2.initialMessageIds?.has("msg-2")).toBe(false)

    // Switching to another session resets initialMessageIds to the new session's first snapshot.
    const m3 = makeStreamingAssistant("msg-3", 1, "另一个正在运行的会话")
    const s3 = applyWatchEvent(s2, {
      type: "snapshot",
      session: makeSession("sess-2"),
      messages: [m3],
      has_more: false,
      control: runningControl,
    })
    expect(s3.initialMessageIds?.has("msg-1")).toBe(false)
    expect(s3.initialMessageIds?.has("msg-3")).toBe(true)
  })

  it("suppresses Streamdown word animation when mounting with substantial pre-existing text or animate=false", () => {
    expect(
      shouldSuppressStreamAnimationOnMount({
        streaming: true,
        initialLength: INITIAL_STREAM_ANIMATE_MAX_CHARS + 1,
      })
    ).toBe(true)
    expect(
      shouldSuppressStreamAnimationOnMount({
        streaming: true,
        initialLength: 20,
        animate: false,
      })
    ).toBe(true)
    expect(
      shouldSuppressStreamAnimationOnMount({
        streaming: true,
        initialLength: 20,
        animate: true,
      })
    ).toBe(false)

    const longRunningText = "这是一段在切换进会话前就已经输出完成的长回复文本。".repeat(20)
    const longHtml = renderToStaticMarkup(<Markdown streaming>{longRunningText}</Markdown>)
    expect(longHtml).toContain("这是一段在切换进会话前就已经输出完成的长回复文本")
    expect(longHtml).not.toContain("data-sd-animate")

    // A short brand-new live streaming chunk still receives Streamdown's smooth animation.
    const liveHtml = renderToStaticMarkup(<Markdown streaming>你好世界</Markdown>)
    expect(liveHtml).toContain("data-sd-animate")

    // Explicit animate={false} suppresses even short initial snapshot text.
    const shortSnapshotHtml = renderToStaticMarkup(
      <Markdown streaming animate={false}>
        你好世界
      </Markdown>
    )
    expect(shortSnapshotHtml).not.toContain("data-sd-animate")
  })

  it("renders first-screen running messages inside Thread without Streamdown fade-in spans, while animating brand-new messages", () => {
    const initialMsg = makeStreamingAssistant("msg-initial", 1, "首屏运行中回复")
    const freshMsg = makeStreamingAssistant("msg-fresh", 2, "后续新消息")

    const snapshotOnly = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session: makeSession("sess-1"),
      messages: [initialMsg],
      has_more: false,
      control: runningControl,
    })
    const firstScreenHtml = renderToStaticMarkup(
      <TooltipProvider>
        <Thread state={snapshotOnly} Item={PlainItem} />
      </TooltipProvider>
    )
    expect(firstScreenHtml).toContain("首屏运行中回复")
    expect(firstScreenHtml).not.toContain("data-sd-animate")

    const withFresh = applyWatchEvent(snapshotOnly, { type: "message", message: freshMsg })
    const afterFreshHtml = renderToStaticMarkup(
      <TooltipProvider>
        <InitialSnapshotIdsContext.Provider value={withFresh.initialMessageIds}>
          <Thread state={withFresh} Item={PlainItem} />
        </InitialSnapshotIdsContext.Provider>
      </TooltipProvider>
    )
    expect(afterFreshHtml).toContain("data-sd-animate")
  })
})
