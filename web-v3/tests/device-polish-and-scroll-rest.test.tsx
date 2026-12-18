import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ConversationSkeleton } from "@/components/conversation/conversation-skeleton"
import { MIN_SCROLLABLE_OVERFLOW_PX, shouldAutoFillOlderHistory } from "@/lib/timeline/auto-fill"
import { createScrollRestMonitor, type ScrollRestState } from "@/lib/timeline/scroll-settle"
import { TimelineStore } from "@/lib/timeline/store"
import type { Control, Message, Session, UserMessage } from "@/lib/types/v3"

class MockScroller extends EventTarget {
  scrollTop = 0
}

function makeControl(): Control {
  return {
    state: "idle",
    steer: "native",
    pending: [],
    queued: [],
    load: { state: "ready" },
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
    created_at: "2026-12-18T00:00:00Z",
    updated_at: "2026-12-18T00:00:00Z",
    config: [],
  }
}

function makeUser(seq: number, text = `msg-${seq}`): UserMessage {
  return {
    id: `u-${seq}`,
    seq,
    done: true,
    role: "user",
    turn_id: `u-${seq}`,
    created_at: `2026-12-18T00:00:${String(seq).padStart(2, "0")}Z`,
    parts: [{ type: "text", text }],
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("createScrollRestMonitor", () => {
  it("resolves immediately when the scroller is already at rest", async () => {
    const el = new MockScroller()
    el.scrollTop = 120
    const monitor = createScrollRestMonitor(el as unknown as HTMLElement, {
      supportsScrollEnd: true,
    })
    expect(monitor.isAtRest()).toBe(true)
    await expect(monitor.waitUntilRest()).resolves.toBeUndefined()
    monitor.dispose()
  })

  it("defers commit during native scroll movement until scrollend fires", async () => {
    const el = new MockScroller()
    el.scrollTop = 80
    const states: ScrollRestState[] = []
    const monitor = createScrollRestMonitor(el as unknown as HTMLElement, {
      supportsScrollEnd: true,
      onStateChange: (s) => states.push(s),
    })

    el.dispatchEvent(new Event("scroll"))
    expect(monitor.isAtRest()).toBe(false)

    let resolved = false
    const waitPromise = monitor.waitUntilRest().then(() => {
      resolved = true
    })
    await Promise.resolve()
    expect(resolved).toBe(false)

    el.dispatchEvent(new Event("scrollend"))
    await waitPromise
    expect(resolved).toBe(true)
    expect(monitor.isAtRest()).toBe(true)
    expect(states[0]?.movingOrHeld).toBe(true)
    expect(states.at(-1)?.movingOrHeld).toBe(false)
    monitor.dispose()
  })

  it("falls back to idle debounce when native scrollend is unavailable (legacy Safari)", async () => {
    vi.useFakeTimers()
    const el = new MockScroller()
    el.scrollTop = 40
    const monitor = createScrollRestMonitor(el as unknown as HTMLElement, {
      supportsScrollEnd: false,
      fallbackIdleMs: 120,
    })

    el.dispatchEvent(new Event("scroll"))
    let resolved = false
    const p = monitor.waitUntilRest().then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(110)
    expect(resolved).toBe(false)

    await vi.advanceTimersByTimeAsync(20)
    await p
    expect(resolved).toBe(true)
    monitor.dispose()
  })

  it("tracks top rubber-band overscroll (holdingTop) and waits until bounce settles back to >= 0", async () => {
    vi.useFakeTimers()
    const el = new MockScroller()
    el.scrollTop = 20
    const states: ScrollRestState[] = []
    const monitor = createScrollRestMonitor(el as unknown as HTMLElement, {
      supportsScrollEnd: true,
      overscrollQuietMs: 60,
      onStateChange: (s) => states.push(s),
    })

    // User pulls into negative top overscroll.
    el.scrollTop = -28
    el.dispatchEvent(new Event("scroll"))
    expect(monitor.getState().holdingTop).toBe(true)
    expect(monitor.isAtRest()).toBe(false)

    let resolved = false
    const p = monitor.waitUntilRest().then(() => {
      resolved = true
    })

    // scrollend while still negative must NOT release yet.
    el.dispatchEvent(new Event("scrollend"))
    await vi.advanceTimersByTimeAsync(50)
    expect(resolved).toBe(false)

    // Bounce returns to scrollTop = 0 and scrollend fires; waits overscrollQuietMs (60ms) before resolving.
    el.scrollTop = 0
    el.dispatchEvent(new Event("scrollend"))
    await vi.advanceTimersByTimeAsync(40)
    expect(resolved).toBe(false)

    await vi.advanceTimersByTimeAsync(30)
    await p
    expect(resolved).toBe(true)
    expect(monitor.getState().holdingTop).toBe(false)
    expect(states.some((s) => s.holdingTop)).toBe(true)
    monitor.dispose()
  })

  it("keeps pointerHeld true across pointercancel during touch-scroll handoff until touchend", async () => {
    vi.useFakeTimers()
    const fakeWin = new EventTarget()
    vi.stubGlobal("window", fakeWin)
    try {
      const el = new MockScroller()
      el.scrollTop = 240
      const monitor = createScrollRestMonitor(el as unknown as HTMLElement, {
        supportsScrollEnd: true,
        fallbackIdleMs: 120,
      })

      // Mobile browsers emit pointerdown + touchstart, then pointercancel once native scroll takes over.
      el.dispatchEvent(new Event("pointerdown"))
      el.dispatchEvent(new Event("touchstart"))
      expect(monitor.getState().pointerHeld).toBe(true)
      expect(monitor.isAtRest()).toBe(false)

      el.dispatchEvent(new Event("scroll"))
      fakeWin.dispatchEvent(new Event("pointercancel"))
      // Finger is still held on the glass even after pointercancel and even if scroll momentarily stops.
      el.dispatchEvent(new Event("scrollend"))
      await vi.advanceTimersByTimeAsync(500)
      expect(monitor.getState().pointerHeld).toBe(true)
      expect(monitor.isAtRest()).toBe(false)

      let resolved = false
      const waitPromise = monitor.waitUntilRest().then(() => {
        resolved = true
      })
      await Promise.resolve()
      expect(resolved).toBe(false)

      // Multi-touch: lifting one finger while another remains down must not release yet.
      const partialTouchEnd = Object.assign(new Event("touchend"), { touches: [{}] })
      fakeWin.dispatchEvent(partialTouchEnd)
      await Promise.resolve()
      expect(monitor.getState().pointerHeld).toBe(true)
      expect(resolved).toBe(false)

      // Lifting the final finger releases pointerHeld and settles waiters.
      fakeWin.dispatchEvent(new Event("touchend"))
      await waitPromise
      expect(monitor.getState().pointerHeld).toBe(false)
      expect(monitor.isAtRest()).toBe(true)
      expect(resolved).toBe(true)
      monitor.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("TimelineStore.loadOlder rest-deferred commit", () => {
  it("fetches immediately, waits for waitBeforeCommit, then calls onBeforeCommit right before prepend", async () => {
    const store = new TimelineStore()
    store.apply({
      type: "snapshot",
      session: makeSession(),
      messages: [makeUser(10), makeUser(11)],
      has_more: true,
      control: makeControl(),
    })

    const order: string[] = []
    let releaseRest!: () => void
    const restGate = new Promise<void>((resolve) => {
      releaseRest = resolve
    })

    const loading = store.loadOlder(
      async (beforeSeq) => {
        order.push(`fetch:${beforeSeq}`)
        return { messages: [makeUser(8), makeUser(9)] as Message[], has_more: false }
      },
      {
        waitBeforeCommit: async () => {
          order.push("wait-start")
          await restGate
          order.push("wait-end")
        },
        onBeforeCommit: () => {
          order.push(`before-commit:${store.snapshot().messages.length}`)
        },
      }
    )

    // Fetch resolves immediately while still waiting on scroll rest; timeline must not mutate yet.
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(["fetch:10", "wait-start"])
    expect(store.snapshot().messages.map((m) => m.seq)).toEqual([10, 11])
    expect(store.snapshot().loadingOlder).toBe(true)

    releaseRest()
    await loading

    expect(order).toEqual(["fetch:10", "wait-start", "wait-end", "before-commit:2"])
    expect(store.snapshot().messages.map((m) => m.seq)).toEqual([8, 9, 10, 11])
    expect(store.snapshot().has_more).toBe(false)
    expect(store.snapshot().loadingOlder).toBe(false)
  })

  it("drops stale fetched older turns if the session resets while awaiting scroll rest", async () => {
    const store = new TimelineStore()
    store.apply({
      type: "snapshot",
      session: makeSession("s1"),
      messages: [makeUser(10)],
      has_more: true,
      control: makeControl(),
    })

    let releaseRest!: () => void
    const restGate = new Promise<void>((resolve) => {
      releaseRest = resolve
    })
    const onBeforeCommit = vi.fn()

    const loading = store.loadOlder(
      async () => ({ messages: [makeUser(5)], has_more: false }),
      {
        waitBeforeCommit: () => restGate,
        onBeforeCommit,
      }
    )

    await Promise.resolve()
    // Switch to another session while still waiting for rest.
    store.reset()
    store.apply({
      type: "snapshot",
      session: makeSession("s2"),
      messages: [makeUser(100)],
      has_more: false,
      control: makeControl(),
    })

    releaseRest()
    await loading

    expect(onBeforeCommit).not.toHaveBeenCalled()
    expect(store.snapshot().messages.map((m) => m.seq)).toEqual([100])
  })
})

describe("Conversation initial pre-fill & skeleton", () => {
  it("requires at least 240px of scrollable overflow above one viewport before stopping initial auto-fill", () => {
    expect(MIN_SCROLLABLE_OVERFLOW_PX).toBe(240)
    // Barely taller than viewport (+120px) still triggers one more older page fetch.
    expect(
      shouldAutoFillOlderHistory({
        hasMore: true,
        loadingOlder: false,
        connecting: false,
        historyLoading: false,
        offline: false,
        hasConnectError: false,
        attempts: 0,
        stopped: false,
        clientHeight: 800,
        scrollHeight: 920,
      })
    ).toBe(true)

    // Once overflow reaches >= 240px, initial auto-fill stops cleanly.
    expect(
      shouldAutoFillOlderHistory({
        hasMore: true,
        loadingOlder: false,
        connecting: false,
        historyLoading: false,
        offline: false,
        hasConnectError: false,
        attempts: 1,
        stopped: false,
        clientHeight: 800,
        scrollHeight: 1040,
      })
    ).toBe(false)
  })

  it("renders ConversationSkeleton calmly with user + assistant placeholder structure", () => {
    const html = renderToStaticMarkup(<ConversationSkeleton />)
    expect(html).toContain('data-slot="conversation-skeleton"')
    expect(html).toContain('role="status"')
    expect(html).toContain("animate-pulse")
  })
})
