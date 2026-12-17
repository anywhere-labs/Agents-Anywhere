import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { textNeedsMathPlugin } from "@/components/conversation/markdown"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { segmentsOf, turnsOf } from "@/components/conversation/turns"
import { threadMemory, VirtualChunkList } from "@/components/conversation/virtual"
import { isBrowserShrinkClamp } from "@/components/mobile-embed/embed-chat-view"
import { isScrollerShrinkClamp } from "@/components/ui/message-scroller"
import { TooltipProvider } from "@/components/ui/tooltip"
import { MobileBridge } from "@/lib/mobile-embed/bridge"
import type { WebToNativeMessage } from "@/lib/mobile-embed/protocol"
import { EMPTY_TIMELINE, TimelineStore, applyWatchEvent, sameControlContent } from "@/lib/timeline/store"
import type { AssistantMessage, Control, Message, Session, UserMessage } from "@/lib/types/v3"

const PlainItem: ThreadItem = ({ id, children }) => <div data-turn-id={id}>{children}</div>

const makeSession = (id = "sess-1"): Session => ({
  id,
  device: { id: "dev-1", name: "Mac" },
  agent: "codex",
  title: "Chat Stability",
  cwd: "/tmp/demo",
  message_count: 1,
  config: [],
  created_at: "2026-12-17T00:00:00Z",
  updated_at: "2026-12-17T00:00:00Z",
})

const makeControl = (overrides: Partial<Control> = {}): Control => ({
  state: "running",
  steer: "native",
  pending: [],
  queued: [],
  ...overrides,
})

const makeUser = (id: string, seq: number, text: string, extra: Partial<UserMessage> = {}): UserMessage => ({
  id,
  seq,
  turn_id: extra.turn_id ?? id,
  role: "user",
  done: true,
  created_at: "2026-12-17T00:00:00Z",
  parts: [{ type: "text", text }],
  ...extra,
})

const makeAssistantText = (
  id: string,
  seq: number,
  text: string,
  done = true,
  turnId = "u1"
): AssistantMessage => ({
  id,
  seq,
  turn_id: turnId,
  role: "assistant",
  done,
  created_at: "2026-12-17T00:00:01Z",
  parts: [{ type: "text", text }],
})

const makeThinking = (id: string, seq: number, text: string, done: boolean, turnId = "u1"): AssistantMessage => ({
  id,
  seq,
  turn_id: turnId,
  role: "assistant",
  done,
  created_at: "2026-12-17T00:00:01Z",
  parts: [{ type: "thinking", text }],
})

const makeTool = (id: string, seq: number, title: string, done = true, turnId = "u1"): AssistantMessage => ({
  id,
  seq,
  turn_id: turnId,
  role: "assistant",
  done,
  created_at: "2026-12-17T00:00:02Z",
  parts: [
    {
      type: "tool",
      id,
      kind: "execute",
      title,
      status: done ? "completed" : "in_progress",
      input: { cmd: title },
    },
  ],
})

const makeEnv = (): ThreadEnv => ({
  me: "User",
  approvals: "inline",
  reduceMotion: false,
  imageSrc: () => "",
  answer: () => {},
  open: () => {},
  copy: () => {},
})

describe("Chat timeline jump & flicker regressions", () => {
  it("only loads the math plugin for real LaTeX delimiters, never bare shell/currency dollar signs", () => {
    expect(textNeedsMathPlugin("Run `echo $PATH` and check $HOME")).toBe(false)
    expect(textNeedsMathPlugin("Total cost is $10 and shipping is $20 today.")).toBe(false)
    expect(textNeedsMathPlugin("$ yarn test")).toBe(false)

    expect(textNeedsMathPlugin("Inline formula $x^2 + y^2 = z^2$ works.")).toBe(true)
    expect(textNeedsMathPlugin("Display:\n$$\n\\sum_{i=1}^n i\n$$")).toBe(true)
    expect(textNeedsMathPlugin("LaTeX parens \\(a + b\\) and brackets \\[c = d\\]")).toBe(true)
  })

  it("keeps optimistic steered sends inside the active turn with a stable segment key and stabilizes empty leading thinking steps", () => {
    const u1 = makeUser("u1", 1, "Build feature")
    const a1 = makeAssistantText("a1", 2, "Working on it", false, "u1")
    const optimisticSteer: UserMessage = {
      id: "msg_steer_1",
      seq: Number.MAX_SAFE_INTEGER,
      done: true,
      role: "user",
      steered: true,
      client_msg_id: "msg_steer_1",
      created_at: "2026-12-17T00:00:03Z",
      parts: [{ type: "text", text: "Also run lint" }],
    }

    const beforeEcho = turnsOf([u1, a1], [optimisticSteer]).turns
    expect(beforeEcho).toHaveLength(1)
    const beforeSteerSeg = segmentsOf(beforeEcho[0]!.items).find((s) => s.kind === "steer")
    expect(beforeSteerSeg?.key).toBe("msg_steer_1")

    const echoedSteer = makeUser("srv_item_3", 3, "Also run lint", {
      turn_id: "u1",
      steered: true,
      client_msg_id: "msg_steer_1",
    })
    const afterEcho = turnsOf([u1, a1, echoedSteer], []).turns
    expect(afterEcho).toHaveLength(1)
    const afterSteerSeg = segmentsOf(afterEcho[0]!.items).find((s) => s.kind === "steer")
    expect(afterSteerSeg?.key).toBe("msg_steer_1")

    // Leading empty thinking step finalizing from `done: false` -> `done: true` must not mutate StepGroup key.
    const runningSegs = segmentsOf([makeThinking("th_0", 2, "", false), makeTool("tl_1", 3, "yarn test", false)])
    const doneEmptySegs = segmentsOf([makeThinking("th_0", 2, "", true), makeTool("tl_1", 3, "yarn test", true)])
    expect(runningSegs).toHaveLength(1)
    expect(doneEmptySegs).toHaveLength(1)
    expect(runningSegs[0]!.key).toBe("th_0")
    expect(doneEmptySegs[0]!.key).toBe("th_0")
  })

  it("preserves >600 user-loaded older messages and unchanged object refs on same-epoch reconnect, while guarding empty loading placeholders", () => {
    const store = new TimelineStore()
    const session = makeSession("sess-long")
    const control = makeControl({ state: "idle", load: { state: "ready" } })

    // Initial tail snapshot (turns 40..49 -> 200 items, seq 400..599).
    const tail: Message[] = []
    for (let t = 40; t < 50; t++) {
      const uid = `u${t}`
      tail.push(makeUser(uid, t * 20, `Prompt ${t}`))
      for (let k = 1; k < 20; k++) {
        tail.push(makeAssistantText(`a${t}_${k}`, t * 20 + k, `Reply ${t}.${k}`, true, uid))
      }
    }
    store.apply({ type: "snapshot", session, messages: tail, has_more: true, control, aap_epoch: "ep_same" })
    expect(store.get().messages).toHaveLength(200)

    // User scrolls up and loads 550 older items (total 750 > 600 initial window).
    const older: Message[] = []
    for (let t = 12; t < 40; t++) {
      const uid = `u${t}`
      older.push(makeUser(uid, t * 20, `Prompt ${t}`))
      for (let k = 1; k < 20; k++) {
        if (older.length < 550) {
          older.push(makeAssistantText(`a${t}_${k}`, t * 20 + k, `Reply ${t}.${k}`, true, uid))
        }
      }
    }
    store.prependOlder(older, false)
    const beforeReconnect = store.get().messages
    expect(beforeReconnect).toHaveLength(750)
    expect(store.get().has_more).toBe(false)

    // Same-epoch reconnect delivers fresh tail only: older 550 items MUST NOT be truncated to 600,
    // unchanged tail messages MUST reuse exact object references, and has_more stays false.
    const freshTail = tail.map((m) => structuredClone(m))
    store.apply({
      type: "snapshot",
      session,
      messages: freshTail,
      has_more: true,
      control: makeControl({ state: "idle", load: { state: "ready" } }),
      aap_epoch: "ep_same",
    })
    const afterReconnect = store.get()
    expect(afterReconnect.messages).toHaveLength(750)
    expect(afterReconnect.has_more).toBe(false)
    expect(afterReconnect.messages[0]).toBe(beforeReconnect[0])
    expect(afterReconnect.messages[749]).toBe(beforeReconnect[749])

    // Transient empty loading placeholder snapshot during reconnect must NOT blank rendered turns.
    store.apply({
      type: "snapshot",
      session,
      messages: [],
      has_more: false,
      control: makeControl({ state: "idle", load: { state: "loading" } }),
      aap_epoch: "ep_same",
    })
    expect(store.get().messages).toHaveLength(750)
    expect(store.get().control?.load?.state).toBe("loading")

    // Genuine epoch change (e.g. rewind/reload) replaces history cleanly.
    store.apply({
      type: "snapshot",
      session,
      messages: freshTail,
      has_more: true,
      control,
      aap_epoch: "ep_new",
    })
    expect(store.get().messages).toHaveLength(200)
    expect(store.get().has_more).toBe(true)

    // Legacy snapshot payload without `aap_epoch` still works cleanly (v3 backward compatibility).
    const legacy = applyWatchEvent(EMPTY_TIMELINE, {
      type: "snapshot",
      session,
      messages: [makeUser("legacy_u", 1, "hi")],
      has_more: false,
      control,
    })
    expect(legacy.messages).toHaveLength(1)
    expect(legacy.aapEpoch).toBeUndefined()
  })

  it("deduplicates semantically identical Control updates so routine metadata ticks never break rAF streaming coalescing", () => {
    const store = new TimelineStore()
    let notifications = 0
    store.subscribe(() => {
      notifications++
    })

    const queuedFrames: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      queuedFrames.push(cb)
      return queuedFrames.length
    })
    globalThis.cancelAnimationFrame = vi.fn()

    try {
      const c1 = makeControl({
        usage: { used: 1200, size: 200_000, updated_at: "2026-12-17T00:00:01Z" },
      })
      const c2SameContentDifferentTs = makeControl({
        usage: { used: 1200, size: 200_000, updated_at: "2026-12-17T00:00:02Z" },
      })
      expect(sameControlContent(c1, c2SameContentDifferentTs)).toBe(true)

      store.applyBatched({
        type: "snapshot",
        session: makeSession(),
        messages: [makeUser("u1", 1, "hi")],
        has_more: false,
        control: c1,
      })
      expect(notifications).toBe(1)

      // Streaming chunk queues a rAF frame.
      store.applyBatched({
        type: "item",
        message: makeAssistantText("a1", 2, "Hel", false, "u1"),
      })
      expect(notifications).toBe(1)
      expect(queuedFrames).toHaveLength(1)

      // No-op control update (same semantic content, new object + timestamp) must NOT cancel rAF or force sync notify.
      store.applyBatched({ type: "control", control: c2SameContentDifferentTs })
      expect(notifications).toBe(1)
      expect(globalThis.cancelAnimationFrame).not.toHaveBeenCalled()
      expect(store.get().control).toBe(c1)

      queuedFrames.shift()!(16)
      expect(notifications).toBe(2)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
    }
  })

  it("detects shrink-clamps accurately on Desktop and Mobile (including UIKit extraBottomInset overhang)", () => {
    expect(
      isScrollerShrinkClamp({
        prevScrollHeight: 4000,
        currentScrollHeight: 3200,
        prevScrollTop: 3400,
        currentScrollTop: 2600,
        clientHeight: 600,
      })
    ).toBe(true)

    expect(
      isScrollerShrinkClamp({
        prevScrollHeight: 4000,
        currentScrollHeight: 4000,
        prevScrollTop: 3400,
        currentScrollTop: 3100,
        clientHeight: 600,
      })
    ).toBe(false)

    // iOS WKWebView with 320px keyboard contentInset.bottom overhang: maxScroll = 3200 + 320 - 800 = 2720.
    expect(
      isBrowserShrinkClamp({
        prevScrollHeight: 4000,
        currentScrollHeight: 3200,
        prevScrollTop: 3520,
        currentScrollTop: 2720,
        clientHeight: 800,
        extraBottomInset: 320,
      })
    ).toBe(true)
  })

  it("emits MobileBridge scroll_state across Android 96px and iOS 160px thresholds without per-frame spam", () => {
    const sent: WebToNativeMessage[] = []
    const bridge = new MobileBridge({
      window: null,
      transport: "android-webmsg",
      send: (msg) => sent.push(msg),
    })

    bridge.reportScrollState(true, 0)
    bridge.reportScrollState(false, 60) // tier 0 (49..96)
    bridge.reportScrollState(false, 80) // same tier 0 -> deduplicated
    bridge.reportScrollState(false, 112) // crosses 96px -> tier 1 (must emit!)
    bridge.reportScrollState(false, 140) // same tier 1 -> deduplicated
    bridge.reportScrollState(false, 180) // crosses 160px -> tier 2 (must emit!)
    bridge.reportScrollState(false, 240) // same tier 2 -> deduplicated

    const events = sent
      .filter((m): m is Extract<WebToNativeMessage, { type: "scroll_state" }> => m.type === "scroll_state")
      .map((m) => [m.at_bottom, m.distance])
    expect(events).toEqual([
      [true, 0],
      [false, 60],
      [false, 112],
      [false, 180],
    ])
    bridge.dispose()
  })

  it("keeps identical chunk/segment wrapper elements when crossing 10->11 steps and 6->7 segments", () => {
    const renderSteps = (count: number) =>
      renderToStaticMarkup(
        <VirtualChunkList
          items={Array.from({ length: count }, (_, i) => i)}
          scopeKey="steps:g1"
          chunkSize={8}
          threshold={10}
          itemEstimatePx={32}
          initialAnchor="both"
          anchorable
          stableChunks
          renderChunk={(chunk) => chunk.map((n) => <span key={n} data-step={n}>s-{n}</span>)}
        />
      )

    const html10 = renderSteps(10)
    const html11 = renderSteps(11)
    expect(html10).toContain('data-virtual-block="steps:g1:c0"')
    expect(html10).toContain('data-virtual-block="steps:g1:c1"')
    expect(html11).toContain('data-virtual-block="steps:g1:c0"')
    expect(html11).toContain('data-virtual-block="steps:g1:c1"')
    expect(html10).toContain('data-step="9"')
    expect(html11).toContain('data-step="9"')
    expect(html11).toContain('data-step="10"')

    const renderSegments = (count: number) => {
      const msgs: Message[] = [makeUser("u1", 1, "go")]
      for (let i = 0; i < count; i++) {
        msgs.push(makeAssistantText(`seg_${i}`, i + 2, `Segment ${i}`, true, "u1"))
      }
      const state = applyWatchEvent(EMPTY_TIMELINE, {
        type: "snapshot",
        session: makeSession(),
        messages: msgs,
        has_more: false,
        control: makeControl({ state: "running" }),
      })
      return renderToStaticMarkup(
        <TooltipProvider>
          <ThreadEnvContext.Provider value={makeEnv()}>
            <Thread state={state} Item={PlainItem} />
          </ThreadEnvContext.Provider>
        </TooltipProvider>
      )
    }

    const segHtml6 = renderSegments(6)
    const segHtml7 = renderSegments(7)
    for (let i = 0; i < 6; i++) {
      expect(segHtml6).toContain(`data-virtual-block="u1:seg:seg_${i}"`)
      expect(segHtml7).toContain(`data-virtual-block="u1:seg:seg_${i}"`)
    }
    expect(segHtml7).toContain('data-virtual-block="u1:seg:seg_6"')
  })

  it("invalidates cached heights on container width bucket changes while preserving manual fold toggles", () => {
    threadMemory.reset()
    threadMemory.syncContainerWidth(960)
    threadMemory.setHeight("turn-1", 420.5)
    threadMemory.setUserFold("u1", { long: true, collapsedMaxPx: 200 })
    threadMemory.setOpened("step-1", true)

    // Small width jitter within same 24px bucket keeps heights intact.
    threadMemory.syncContainerWidth(964)
    expect(threadMemory.heights.get("turn-1")).toBe(420.5)
    expect(threadMemory.userFold.get("u1")).toEqual({ long: true, collapsedMaxPx: 200 })

    // Docked side-panel resize changes width bucket -> stale heights & userFold cleared, opened preserved.
    threadMemory.syncContainerWidth(560)
    expect(threadMemory.heights.size).toBe(0)
    expect(threadMemory.userFold.size).toBe(0)
    expect(threadMemory.opened.get("step-1")).toBe(true)
    threadMemory.reset()
  })
})
