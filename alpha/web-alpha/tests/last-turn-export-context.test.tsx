import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { TooltipProvider } from "@/components/ui/tooltip"
import { messages } from "@/lib/i18n"
import { MobileBridge } from "@/lib/mobile-embed/bridge"
import type { WebToNativeMessage } from "@/lib/mobile-embed/protocol"
import type { TimelineState } from "@/lib/timeline/store"
import type { AssistantMessage, Session, UserMessage } from "@/lib/types/v3"

const PlainItem: ThreadItem = ({ id, children }) => <div data-item-id={id}>{children}</div>

const SESSION: Session = {
  id: "claude:s-export-1",
  agent: "claude",
  title: "Last Turn Export Context Test",
  device: { id: "dev_1", name: "Mac Studio" },
  cwd: "/workspace/demo",
  created_at: "2026-12-21T00:00:00Z",
  updated_at: "2026-12-21T00:02:00Z",
  message_count: 4,
  config: [],
}

function makeUser(id: string, seq: number, text: string): UserMessage {
  return {
    id,
    seq,
    role: "user",
    done: true,
    parts: [{ type: "text", text }],
    created_at: "2026-12-21T00:00:00Z",
  }
}

function makeAssistantText(id: string, seq: number, turnId: string, text: string, done = true): AssistantMessage {
  return {
    id,
    seq,
    role: "assistant",
    turn_id: turnId,
    parts: [{ type: "text", text }],
    created_at: "2026-12-21T00:00:05Z",
    done,
  }
}

function makeAssistantToolOnly(id: string, seq: number, turnId: string): AssistantMessage {
  return {
    id,
    seq,
    role: "assistant",
    turn_id: turnId,
    parts: [
      {
        type: "tool",
        id: "tc_1",
        title: "Read README.md",
        kind: "read",
        status: "completed",
        input: { path: "README.md" },
        output: "ok",
      },
    ],
    created_at: "2026-12-21T00:00:05Z",
    done: true,
  }
}

function makeEnv(overrides: Partial<ThreadEnv> = {}): ThreadEnv {
  return {
    me: "You",
    whoIs: () => "You",
    approvals: "inline",
    reduceMotion: true,
    imageSrc: () => "",
    answer: () => {},
    open: () => {},
    copy: () => {},
    fork: () => {},
    exportContext: () => {},
    ...overrides,
  }
}

function renderThread(state: TimelineState, env: ThreadEnv): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <ThreadEnvContext.Provider value={env}>
        <Thread state={state} Item={PlainItem} />
      </ThreadEnvContext.Provider>
    </TooltipProvider>
  )
}

function sectionFor(html: string, itemId: string): string {
  const marker = `data-item-id="${itemId}"`
  const start = html.indexOf(marker)
  expect(start, `missing rendered turn ${itemId}`).toBeGreaterThanOrEqual(0)
  const next = html.indexOf('data-item-id="', start + marker.length)
  return next >= 0 ? html.slice(start, next) : html.slice(start)
}

const EXPORT_LABEL = messages["zh-CN"]["conv.exportContext"]
const COPY_LABEL = messages["zh-CN"]["conv.copy"]
const FORK_LABEL = messages["zh-CN"]["conv.forkHere"]

describe("Last-turn Export Context footer action", () => {
  it("renders Export Context only in the last completed turn footer after Copy and Fork", () => {
    const state: TimelineState = {
      session: SESSION,
      messages: [
        makeUser("u1", 1, "第一轮提问"),
        makeAssistantText("a1", 2, "u1", "第一轮回复"),
        makeUser("u2", 3, "第二轮提问"),
        makeAssistantText("a2", 4, "u2", "第二轮回复"),
      ],
      has_more: false,
      control: { state: "idle", steer: "none", pending: [], queued: [] },
      outgoing: [],
      requests: {},
      loadingOlder: false,
      epoch: 1,
      recentPrependedBeforeSeq: undefined,
    }

    const html = renderThread(state, makeEnv())
    const firstTurn = sectionFor(html, "u1")
    const lastTurn = sectionFor(html, "u2")

    // Earlier turn has Copy + Fork, NOT Export Context.
    expect(firstTurn).toContain(`aria-label="${COPY_LABEL}"`)
    expect(firstTurn).toContain(`aria-label="${FORK_LABEL}"`)
    expect(firstTurn).not.toContain(`aria-label="${EXPORT_LABEL}"`)

    // Last completed turn has Copy, Fork, then Export Context.
    const copyIdx = lastTurn.indexOf(`aria-label="${COPY_LABEL}"`)
    const forkIdx = lastTurn.indexOf(`aria-label="${FORK_LABEL}"`)
    const exportIdx = lastTurn.indexOf(`aria-label="${EXPORT_LABEL}"`)
    expect(copyIdx).toBeGreaterThan(-1)
    expect(forkIdx).toBeGreaterThan(copyIdx)
    expect(exportIdx).toBeGreaterThan(forkIdx)
    expect(html.split(`aria-label="${EXPORT_LABEL}"`).length - 1).toBe(1)
  })

  it("hides Export Context while the last turn is still running", () => {
    const state: TimelineState = {
      session: SESSION,
      messages: [
        makeUser("u1", 1, "第一轮"),
        makeAssistantText("a1", 2, "u1", "已完成"),
        makeUser("u2", 3, "第二轮"),
        makeAssistantText("a2", 4, "u2", "正在输出中…", false),
      ],
      has_more: false,
      control: { state: "running", steer: "native", pending: [], queued: [] },
      outgoing: [],
      requests: {},
      loadingOlder: false,
      epoch: 1,
      recentPrependedBeforeSeq: undefined,
    }

    const html = renderThread(state, makeEnv())
    expect(html).not.toContain(`aria-label="${EXPORT_LABEL}"`)
  })

  it("renders Export Context on a tool-only completed last turn with no assistant text", () => {
    const state: TimelineState = {
      session: SESSION,
      messages: [
        makeUser("u1", 1, "检查一下 README"),
        makeAssistantToolOnly("a1", 2, "u1"),
      ],
      has_more: false,
      control: { state: "idle", steer: "none", pending: [], queued: [] },
      outgoing: [],
      requests: {},
      loadingOlder: false,
      epoch: 1,
      recentPrependedBeforeSeq: undefined,
    }

    const html = renderThread(state, makeEnv())
    const lastTurn = sectionFor(html, "u1")
    const assistantFooterIdx = lastTurn.lastIndexOf('data-slot="message-footer"')
    expect(assistantFooterIdx).toBeGreaterThan(-1)
    const assistantFooter = lastTurn.slice(assistantFooterIdx)
    expect(assistantFooter).toContain(`aria-label="${EXPORT_LABEL}"`)
    expect(assistantFooter).not.toContain(`aria-label="${COPY_LABEL}"`)
  })

  it("omits Export Context when ThreadEnv.exportContext is not provided (subagent / Orches / legacy mobile)", () => {
    const state: TimelineState = {
      session: SESSION,
      messages: [
        makeUser("u1", 1, "你好"),
        makeAssistantText("a1", 2, "u1", "你好！"),
      ],
      has_more: false,
      control: { state: "idle", steer: "none", pending: [], queued: [] },
      outgoing: [],
      requests: {},
      loadingOlder: false,
      epoch: 1,
      recentPrependedBeforeSeq: undefined,
    }

    const html = renderThread(state, makeEnv({ exportContext: undefined }))
    expect(html).not.toContain(`aria-label="${EXPORT_LABEL}"`)
  })
})

describe("MobileBridge nav.export_context strict opt-in capability", () => {
  it("stays disabled on legacy/unknown hosts and activates only when host_capabilities advertises nav.export_context", () => {
    const sent: WebToNativeMessage[] = []
    const bridge = new MobileBridge({
      window: null,
      transport: "ios",
      send: (msg) => sent.push(msg),
    })

    // Before chrome.theme arrives, strict opt-in check MUST be false so older shells never flash a dead button.
    expect(bridge.hasHostCapability("nav.export_context")).toBe(false)

    // Ready handshake advertises nav.export_context to native hosts.
    bridge.sendReady()
    expect(sent[0]).toMatchObject({
      v: 3,
      type: "ready",
      capabilities: expect.arrayContaining(["nav.export_context"]),
    })

    // Older host (or HarmonyOS) sends chrome.theme without nav.export_context -> stays false.
    bridge.receive({
      v: 3,
      type: "chrome.theme",
      scheme: "dark",
      insets: { top: 44, bottom: 34, left: 0, right: 0 },
      font_scale: 1,
      reduce_motion: false,
      high_contrast: false,
      host_capabilities: ["chrome.gesture_lock", "nav.download_file"],
    })
    expect(bridge.hasHostCapability("nav.export_context")).toBe(false)

    // Updated iOS/Android host advertises nav.export_context -> becomes true and emits nav.export_context.
    bridge.receive({
      v: 3,
      type: "chrome.theme",
      scheme: "dark",
      insets: { top: 44, bottom: 34, left: 0, right: 0 },
      font_scale: 1,
      reduce_motion: false,
      high_contrast: false,
      host_capabilities: ["chrome.gesture_lock", "nav.download_file", "nav.export_context"],
    })
    expect(bridge.hasHostCapability("nav.export_context")).toBe(true)

    bridge.navExportContext("dev_1", "claude:s-export-1")
    expect(sent.at(-1)).toEqual({
      v: 3,
      type: "nav.export_context",
      device_id: "dev_1",
      session_id: "claude:s-export-1",
    })
    bridge.dispose()
  })
})
