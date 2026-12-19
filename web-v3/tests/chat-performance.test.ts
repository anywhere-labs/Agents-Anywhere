import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"

import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { WorkbenchUiContext, type WorkbenchUi } from "@/components/workbench/workbench-ui"
import { TurnCache } from "@/components/conversation/turns"
import {
  computeContentTopDelta,
  isBrowserShrinkClamp,
  resolveAnchoredScrollTarget,
  shouldLeapBeforeSmoothScrollToEnd,
} from "@/components/mobile-embed/embed-chat-view"
import { TimelineStore } from "@/lib/timeline/store"
import type { AssistantMessage, Message, Session, UserMessage } from "@/lib/types/v3"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const noop = () => {}

function uiValue(headerBlur: boolean): WorkbenchUi {
  return {
    openPalette: noop,
    openRegisterDevice: noop,
    openAddLanDevice: noop,
    openSettings: noop,
    openSignIn: noop,
    openMobileLoginQr: noop,
    openOnboarding: noop,
    requestNormalFallbackConfirm: noop,
    orchesEnabled: true,
    orchesAssistantEnabled: false,
    orchesSheetOpen: false,
    headerBlur,
    toggleOrches: noop,
    closeOrchesSheet: noop,
    navigateAppRoute: noop,
    setFullscreenExit: noop,
  }
}

function makeSession(id = "s1"): Session {
  return {
    id,
    device: { id: "d1", name: "mac" },
    agent: "codex",
    title: "Test",
    cwd: "/tmp",
    message_count: 1,
    created_at: "2026-12-09T00:00:00.000Z",
    updated_at: "2026-12-09T00:00:00.000Z",
    config: [],
  }
}

function makeAssistant(id: string, seq: number, text: string, done: boolean, turnId = "u1"): AssistantMessage {
  return {
    id,
    seq,
    done,
    role: "assistant",
    turn_id: turnId,
    created_at: "2026-12-09T00:00:01.000Z",
    parts: [{ type: "text", text }],
  }
}

function makeUser(id: string, seq: number, text: string): UserMessage {
  return {
    id,
    seq,
    done: true,
    role: "user",
    turn_id: id,
    created_at: "2026-12-09T00:00:00.000Z",
    parts: [{ type: "text", text }],
  }
}

describe("ProgressiveBlur bottom removal and top header toggle", () => {
  it("renders zero backdrop-filter blur layers on the bottom dock with an S-curve sRGB scrim even when top headerBlur is enabled", () => {
    const html = renderToStaticMarkup(
      createElement(
        WorkbenchUiContext.Provider,
        { value: uiValue(true) },
        createElement(ProgressiveBlur, { direction: "bottom" })
      )
    )
    expect(html).toContain('data-direction="bottom"')
    expect(html).toContain('data-blur="off"')
    expect(html).toContain("height:calc(env(safe-area-inset-bottom, 0px) + 96px)")
    expect(html).not.toContain("backdrop-filter")
    expect(html).toContain("linear-gradient(to top,")
    expect(html).toContain("color-mix(in srgb, var(--background) 88.0%, transparent)")
    expect(html).toContain("color-mix(in srgb, var(--background) 92.0%, transparent)")
  })

  it("renders 3 calibrated top blur layers (0.65px fine + 2px core + 30px halo) when headerBlur is on, 2-layer compact option, and pure S-curve scrim when off", () => {
    const onHtml = renderToStaticMarkup(
      createElement(
        WorkbenchUiContext.Provider,
        { value: uiValue(true) },
        createElement(ProgressiveBlur, { direction: "top" })
      )
    )
    expect(onHtml).toContain('data-direction="top"')
    expect(onHtml).toContain('data-blur="on"')
    expect(onHtml).toContain('data-variant="regular"')
    expect(onHtml).toContain('data-layers="3"')
    expect(onHtml).toContain("height:calc(env(safe-area-inset-top, 0px) + 92px)")
    expect(onHtml.match(/data-soft-edge-layer="(fine|core|halo)"/g)).toEqual([
      'data-soft-edge-layer="fine"',
      'data-soft-edge-layer="core"',
      'data-soft-edge-layer="halo"',
    ])
    expect(onHtml).toContain("blur(0.65px)")
    expect(onHtml).toContain("blur(2px)")
    expect(onHtml).toContain("blur(30px)")
    expect(onHtml).toContain("color-mix(in srgb, var(--background) 48.0%, transparent)")
    expect(onHtml).toContain("color-mix(in srgb, var(--background) 62.0%, transparent)")

    const compactHtml = renderToStaticMarkup(
      createElement(
        WorkbenchUiContext.Provider,
        { value: uiValue(true) },
        createElement(ProgressiveBlur, { direction: "top", variant: "compact", layers: 2 })
      )
    )
    expect(compactHtml).toContain('data-variant="compact"')
    expect(compactHtml).toContain('data-layers="2"')
    expect(compactHtml).toContain("height:calc(env(safe-area-inset-top, 0px) + 80px)")
    expect(compactHtml.match(/data-soft-edge-layer="(fine|core|halo)"/g)).toEqual([
      'data-soft-edge-layer="core"',
      'data-soft-edge-layer="halo"',
    ])
    expect(compactHtml).not.toContain("blur(0.65px)")

    const offHtml = renderToStaticMarkup(
      createElement(
        WorkbenchUiContext.Provider,
        { value: uiValue(false) },
        createElement(ProgressiveBlur, { direction: "top" })
      )
    )
    expect(offHtml).toContain('data-direction="top"')
    expect(offHtml).toContain('data-blur="off"')
    expect(offHtml).toContain('data-layers="0"')
    expect(offHtml).not.toContain("backdrop-filter")
    expect(offHtml).toContain("linear-gradient(to bottom,")
    expect(offHtml).toContain("color-mix(in srgb, var(--background) 88.0%, transparent)")
    expect(offHtml).toContain("color-mix(in srgb, var(--background) 92.0%, transparent)")
  })
})

describe("TimelineStore.applyBatched streaming coalescing", () => {
  it("coalesces rapid in-flight assistant chunks into one notification per animation frame while flushing done/control synchronously", () => {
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
      // Snapshot flushes synchronously.
      store.applyBatched({
        type: "snapshot",
        session: makeSession(),
        messages: [makeUser("u1", 1, "hi")],
        has_more: false,
        control: { state: "running", steer: "native", queued: [], pending: [], answered: [] },
      })
      expect(notifications).toBe(1)

      // 5 rapid streaming chunks update store.get() immediately but schedule only 1 rAF notification.
      for (let i = 1; i <= 5; i++) {
        store.applyBatched({
          type: "message",
          message: makeAssistant("a1", 2, "chunk ".repeat(i), false),
        })
      }
      expect(store.get().messages).toHaveLength(2)
      expect((store.get().messages[1] as AssistantMessage).parts[0]).toEqual({
        type: "text",
        text: "chunk ".repeat(5),
      })
      expect(notifications).toBe(1)
      expect(queuedFrames).toHaveLength(1)

      // Frame fires -> single notification.
      queuedFrames.shift()!(16)
      expect(notifications).toBe(2)

      // Another chunk followed by completion (`done: true`) flushes synchronously and cancels pending rAF.
      store.applyBatched({
        type: "message",
        message: makeAssistant("a1", 2, "almost done", false),
      })
      expect(notifications).toBe(2)
      expect(queuedFrames).toHaveLength(1)

      store.applyBatched({
        type: "message",
        message: makeAssistant("a1", 2, "done!", true),
      })
      expect(notifications).toBe(3)
      expect(globalThis.cancelAnimationFrame).toHaveBeenCalled()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
    }
  })
})

describe("TurnCache subagent Map reference stability", () => {
  it("preserves TurnData.sub reference across streaming updates when subagent steps did not change", () => {
    const cache = new TurnCache()
    const u1 = makeUser("u1", 1, "hello")
    const subCall: AssistantMessage = {
      id: "sub-call",
      seq: 2,
      done: true,
      role: "assistant",
      turn_id: "u1",
      created_at: "2026-12-09T00:00:01.000Z",
      parts: [{ type: "subagent", id: "sub1", title: "research", status: "completed", tool_count: 1, started_at: "2026-12-09T00:00:01.000Z", parts: [] }],
    }
    const subStep: AssistantMessage = {
      id: "sub-step",
      seq: 3,
      done: true,
      role: "assistant",
      turn_id: "u1",
      subagent_id: "sub1",
      created_at: "2026-12-09T00:00:02.000Z",
      parts: [{ type: "text", text: "found it" }],
    }

    const firstMsgs: Message[] = [u1, subCall, subStep, makeAssistant("a1", 4, "par", false)]
    const secondMsgs: Message[] = [u1, subCall, subStep, makeAssistant("a1", 4, "partial text", false)]

    const t1 = cache.build(firstMsgs, [])
    const t2 = cache.build(secondMsgs, [])
    expect(t1).toHaveLength(1)
    expect(t2).toHaveLength(1)
    expect(t2[0]).not.toBe(t1[0])
    expect(t2[0]!.sub).toBe(t1[0]!.sub)

    // Also verify empty sub maps stay identical without allocating new Maps.
    const cache2 = new TurnCache()
    const e1 = cache2.build([u1, makeAssistant("a1", 2, "a", false)], [])
    const e2 = cache2.build([u1, makeAssistant("a1", 2, "ab", false)], [])
    expect(e2[0]!.sub).toBe(e1[0]!.sub)
  })
})

describe("Chat rendering performance regressions", () => {
  it("avoids unconditional offsetHeight reflows in LazyTurn and applies layout/style containment", () => {
    const virtual = readFileSync(path.join(root, "components/conversation/virtual.tsx"), "utf8")
    expect(virtual).toContain("export const LazyTurn = memo(")
    expect(virtual).toContain("[contain:layout_style]")
    expect(virtual).not.toContain("ref.current.offsetHeight")
  })

  it("splits MessageScroller state and actions contexts so ResizeObserver does not restart on scroll state flips", () => {
    const scroller = readFileSync(path.join(root, "components/ui/message-scroller.tsx"), "utf8")
    expect(scroller).toContain("MessageScrollerStateContext")
    expect(scroller).toContain("MessageScrollerActionsContext")
    expect(scroller).toContain("const mid = (lo + hi) >>> 1")
  })

  it("isolates 1s timer inside RunningStepGroupTitle and throttles incomplete Shiki code highlighting", () => {
    const steps = readFileSync(path.join(root, "components/conversation/steps.tsx"), "utf8")
    expect(steps).toContain("const RunningStepGroupTitle = memo(")
    expect(steps).not.toMatch(/function StepGroupImpl[\s\S]*?const now = useNow\(live\)/)

    const highlight = readFileSync(path.join(root, "hooks/use-highlighted-code.tsx"), "utf8")
    expect(highlight).toContain("STREAM_HIGHLIGHT_INTERVAL_MS")
  })

  it("isolates SessionPage from in-place streaming updates via useTimelineMeta and Connected subcomponents", () => {
    const page = readFileSync(path.join(root, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"), "utf8")
    expect(page).toContain("useTimelineMeta(store)")
    expect(page).toContain("store.applyBatched(ev)")
    expect(page).toContain("<ConnectedThread")
    expect(page).toContain("<ConnectedSidePanel")
    expect(page).toContain("<ConnectedApprovalDock")
  })

  it("retains at least 6 tool-heavy turns on initial snapshot instead of collapsing to 1 turn", () => {
    const store = new TimelineStore()
    const messages: Message[] = []
    let seq = 1
    // 10 coding turns × 140 items each = 1400 items (exceeds normal 600-item soft limit, below 1800 hard cap).
    for (let turn = 1; turn <= 10; turn++) {
      const uid = `u${turn}`
      messages.push(makeUser(uid, seq++, `turn ${turn}`))
      for (let step = 1; step <= 139; step++) {
        messages.push(makeAssistant(`a${turn}-${step}`, seq++, `step ${step}`, true, uid))
      }
    }
    store.apply({
      type: "snapshot",
      session: makeSession(),
      messages,
      has_more: true,
      control: { state: "idle", steer: "interrupt", pending: [], queued: [] },
    })
    const retainedUsers = store.snapshot().messages.filter((m) => m.role === "user")
    expect(retainedUsers.length).toBe(6)
    expect(retainedUsers[0]?.id).toBe("u5")
    expect(retainedUsers[5]?.id).toBe("u10")
  })

  it("keeps mobile-embed scroll anchor invariant to user upward swipes while compensating real layout shifts above", () => {
    // Anchor originally captured at scrollTop = 5000, rect.top = 120 => document contentTop = 5120.
    const savedContentTop = 5000 + 120

    // Case 1: User swipes UP 800px before ResizeObserver fires; NO content above changed height.
    // scrollTop is now 4200, node rect.top is now 920 => delta MUST be 0 (never teleport back down!).
    expect(computeContentTopDelta(savedContentTop, 4200, 920)).toBe(0)

    // Case 2: User swipes UP 800px AND a LazyBlock above hydrates +140px taller than estimated.
    // scrollTop is 4200, node document y shifted 5120 -> 5260 so rect.top is 1060 => delta MUST be +140 only.
    expect(computeContentTopDelta(savedContentTop, 4200, 1060)).toBe(140)

    const embedView = readFileSync(path.join(root, "components/mobile-embed/embed-chat-view.tsx"), "utf8")
    expect(embedView).toContain("[data-virtual-anchor]")
    expect(embedView).toContain("computeContentTopDelta(")
    expect(embedView).toContain("resolveAnchoredScrollTarget(")
  })

  it("preserves pre-load reading position on older-history prepend even during iOS negative rubber-band and block unmount", () => {
    // User pulled past top on iOS (scrollTop = -25). Oldest turn was at document y = 163.
    // 10 older turns prepended (+5000px), pushing the turn to document y = 5163 (viewport top = 5188)
    // and unmounting its inner virtual block (currentBlockViewportTop = null).
    const resolved = resolveAnchoredScrollTarget({
      currentScrollTop: -25,
      savedTurnContentTop: 163,
      currentTurnViewportTop: 5188,
      savedBlockContentTop: 220,
      currentBlockViewportTop: null,
    })
    expect(resolved).toEqual({ delta: 5000, nextScrollTop: 4975 })
  })

  it("runs ResizeObserver settle synchronously before paint, retains LazyBlock heights, and leaps before long scroll-to-bottom", () => {
    const embedView = readFileSync(path.join(root, "components/mobile-embed/embed-chat-view.tsx"), "utf8")
    const virtual = readFileSync(path.join(root, "components/conversation/virtual.tsx"), "utf8")

    // ResizeObserver must settle synchronously (not deferred to next rAF) to prevent 1-frame flash/jump.
    expect(embedView).toMatch(/new ResizeObserver\(\(\)\s*=>\s*\{\s*settle\(\)\s*\}\)/)
    // Smooth scroll-to-bottom tracks completion via scrollend + idle fallback instead of a fixed 700ms cutoff.
    expect(embedView).toContain("smoothScrollingToEndRef")
    expect(embedView).toContain('"scrollend"')
    expect(embedView).not.toContain("smoothUntilRef")
    // LazyTurn / LazyBlock must preserve subpixel precision and not wipe remembered heights on unmount.
    expect(virtual).toContain("Math.round(value * 100) / 100")
    expect(virtual).not.toContain("threadMemory.heights.delete(id)")

    // Long-distance scroll-to-bottom leaps into the bottom hydration band before gliding smoothly.
    expect(shouldLeapBeforeSmoothScrollToEnd(800, 844)).toBe(false)
    expect(shouldLeapBeforeSmoothScrollToEnd(2800, 844)).toBe(false)
    expect(shouldLeapBeforeSmoothScrollToEnd(6000, 844)).toBe(true)

    // Native iOS/Android shells render their own queue tray above the composer; embed WebView must not duplicate queued bubbles in the timeline.
    expect(embedView).toContain("showQueued={false}")
    expect(embedView).not.toMatch(/<Thread[^>]*\sshowQueued(?:\s|>)/)
  })

  it("preserves collapsible expand/collapse transitions (relying on Base UI idle initial mount) while preventing UserTurn fold flashes and reconnect blanking", () => {
    const collapsible = readFileSync(path.join(root, "components/ui/collapsible.tsx"), "utf8")
    expect(collapsible).toContain("transition-[height,opacity]")
    expect(collapsible).not.toContain("[[data-instant]_&]:transition-none")

    const steps = readFileSync(path.join(root, "components/conversation/steps.tsx"), "utf8")
    expect(steps).not.toContain("data-instant")

    const thread = readFileSync(path.join(root, "components/conversation/thread.tsx"), "utf8")
    expect(thread).toContain("threadMemory.userFold")
    expect(thread).toContain("mayNeedMobileFold")

    const markdown = readFileSync(path.join(root, "components/conversation/markdown.tsx"), "utf8")
    expect(markdown).toContain("mountedStatic")
    expect(markdown).toContain("mode={mountedStatic ? 'static' : 'streaming'}")

    const controller = readFileSync(path.join(root, "lib/mobile-embed/aap-chat-controller.ts"), "utf8")
    expect(controller).toContain("sameMessageContent")
    expect(controller).toContain('snapshot.load.state === "loading"')

    // Prepending older turns must record `recentPrependedBeforeSeq` so mobile-embed mounts the newly
    // prepended batch eagerly on frame 0 (no blank placeholder flash or 1-frame-later height jump).
    const store = new TimelineStore()
    store.apply({
      type: "snapshot",
      session: makeSession(),
      messages: [makeUser("u2", 20000, "second"), makeAssistant("a2", 20001, "reply 2", true, "u2")],
      has_more: true,
      control: { state: "idle", steer: "interrupt", pending: [], queued: [] },
    })
    store.prependOlder([makeUser("u1", 10000, "first"), makeAssistant("a1", 10001, "reply 1", true, "u1")], false)
    expect(store.snapshot().recentPrependedBeforeSeq).toBe(20000)
    expect(thread).toContain("recentPrependedBeforeSeq")
    expect(thread).toContain("eagerSegments={isRecentlyPrepended}")

    // Container-relative anchor resolution stays 100% immune to iOS top rubber-band overscroll
    // where `scrollTop` clamps to 0 while both container and turn shift downward by +90px.
    const savedOffsetInContainer = 184 - 112 // 72px (pt-4 + spinner + gap)
    const afterPrepend = resolveAnchoredScrollTarget({
      currentScrollTop: 0,
      savedTurnContentTop: savedOffsetInContainer,
      currentTurnViewportTop: 2784,
      currentContainerViewportTop: 112,
    })
    expect(afterPrepend).toEqual({ delta: 2600, nextScrollTop: 2600 })

    // Even if WKWebView reports negative scrollTop during top bounce alongside +90px shifted rects,
    // container-relative offset yields the exact prepend delta without +90px anchor corruption.
    const rubberBandPrepend = resolveAnchoredScrollTarget({
      currentScrollTop: -90,
      savedTurnContentTop: savedOffsetInContainer,
      currentTurnViewportTop: 2784 + 90,
      currentContainerViewportTop: 112 + 90,
    })
    expect(rubberBandPrepend).toEqual({ delta: 2600, nextScrollTop: 2600 })

    // Subsequent ResizeObserver settle in the same frame (after captureAnchor refreshed the
    // container-relative offset to 2672) must compute delta = 0 so it never double-adds +2600px.
    const secondSettleSameFrame = resolveAnchoredScrollTarget({
      currentScrollTop: 2600,
      savedTurnContentTop: 2784 - 112,
      currentTurnViewportTop: 2784 - 2600,
      currentContainerViewportTop: 112 - 2600,
    })
    expect(secondSettleSameFrame).toEqual({ delta: 0, nextScrollTop: 2600 })

    const embedView = readFileSync(path.join(root, "components/mobile-embed/embed-chat-view.tsx"), "utf8")
    expect(embedView).toContain("currentContainerViewportTop")
    expect(embedView).toContain("prependCooldownUntilRef")
    expect(embedView).toContain("!props.loadingOlder")
    expect(embedView).toContain("scrolledDown && curTop > 16")
    expect(embedView).not.toContain("prependGuardTargetRef")
  })

  it("prevents post-loadOlder bottom teleport when a prepended prompt folds or content shrinks above viewport", () => {
    // Reproduces the exact iOS WKWebView shrink-clamp sequence:
    // Prepend wrote scrollTop=10891 into scrollHeight=15315 (viewport=834). Before ResizeObserver
    // ran, content shrank by -6214px to scrollHeight=9101 so the browser clamped scrollTop down to
    // maxScrollTop=8267 (dist=0, bottom of page).
    expect(
      isBrowserShrinkClamp({
        prevScrollHeight: 15315,
        currentScrollHeight: 9101,
        prevScrollTop: 10891,
        currentScrollTop: 8267,
        clientHeight: 834,
      })
    ).toBe(true)

    // Normal user upward scroll (scrollHeight unchanged) must NEVER be classified as shrink-clamp.
    expect(
      isBrowserShrinkClamp({
        prevScrollHeight: 9101,
        currentScrollHeight: 9101,
        prevScrollTop: 8267,
        currentScrollTop: 7200,
        clientHeight: 834,
      })
    ).toBe(false)

    // Shrinking content when scrollTop was NOT clamped to the new bottom is not a shrink-clamp.
    expect(
      isBrowserShrinkClamp({
        prevScrollHeight: 15315,
        currentScrollHeight: 9101,
        prevScrollTop: 4000,
        currentScrollTop: 4000,
        clientHeight: 834,
      })
    ).toBe(false)

    // Compensating from the pre-clamp scrollTop (10891) instead of clamped bottom (8267) restores
    // the exact reading offset (4677, preserving distToEnd=3590) instead of stranding at bottom.
    const recovered = resolveAnchoredScrollTarget({
      currentScrollTop: 10891,
      savedTurnContentTop: 10967,
      currentTurnViewportTop: 4753 - 8267 + 98,
      currentContainerViewportTop: 98 - 8267,
    })
    expect(recovered).toEqual({ delta: -6214, nextScrollTop: 4677 })

    const thread = readFileSync(path.join(root, "components/conversation/thread.tsx"), "utf8")
    expect(thread).toContain("mobileHeuristicLong")
    expect(thread).toContain("el.style.maxHeight = `${collapsedMaxPx}px`")

    const embedView = readFileSync(path.join(root, "components/mobile-embed/embed-chat-view.tsx"), "utf8")
    expect(embedView).toContain("isBrowserShrinkClamp")
    expect(embedView).toContain("else if (!isProgrammatic && !stickRef.current && !smoothScrollingToEndRef.current && !suppressIntent)")
    expect(embedView).toContain("didPrependOlder && container && turnNode && turnNode.isConnected")
  })
})
