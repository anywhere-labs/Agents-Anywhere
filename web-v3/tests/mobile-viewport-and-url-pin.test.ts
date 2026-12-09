import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  PINNED_ADDRESS_BAR_URL,
  PINNED_REAL_URL_STATE_KEY,
  hasAnyScrollableAncestor,
  installAddressBarPinGuard,
  pinAddressBarUrl,
  readPinnedRealUrl,
  restoreAddressBarUrl,
  shouldPreventTouchScroll,
} from "@/components/workbench/mobile-viewport-guard"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

interface FakeEl {
  nodeType: number
  parentElement: FakeEl | null
  overflowX: string
  overflowY: string
  clientHeight: number
  scrollHeight: number
  scrollTop: number
  clientWidth: number
  scrollWidth: number
  scrollLeft: number
  exempt?: boolean
  closest: (selector: string) => FakeEl | null
}

function makeEl(
  opts: Partial<Omit<FakeEl, "nodeType" | "closest">> = {},
): FakeEl {
  const el: FakeEl = {
    nodeType: 1,
    parentElement: opts.parentElement ?? null,
    overflowX: opts.overflowX ?? "visible",
    overflowY: opts.overflowY ?? "visible",
    clientHeight: opts.clientHeight ?? 0,
    scrollHeight: opts.scrollHeight ?? 0,
    scrollTop: opts.scrollTop ?? 0,
    clientWidth: opts.clientWidth ?? 0,
    scrollWidth: opts.scrollWidth ?? 0,
    scrollLeft: opts.scrollLeft ?? 0,
    exempt: opts.exempt,
    closest: () => {
      let cur: FakeEl | null = el
      while (cur) {
        if (cur.exempt) return cur
        cur = cur.parentElement
      }
      return null
    },
  }
  return el
}

function installFakeWindow(initialUrl = "/", initialState: unknown = null) {
  let currentUrl = initialUrl
  let currentState = initialState
  const nativeCalls: Array<{ state: unknown; url: string }> = []

  const historyObj = {
    get state() {
      return currentState
    },
    pushState: vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
      currentState = state
      if (url != null && url !== "") currentUrl = String(url)
    }),
    replaceState: vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
      currentState = state
      if (url != null && url !== "") currentUrl = String(url)
    }),
  }

  class FakeHistory {
    replaceState(state: unknown, _unused: string, url?: string | URL | null) {
      currentState = state
      if (url != null) currentUrl = String(url)
      nativeCalls.push({ state, url: currentUrl })
    }
  }

  const fakeWindow = {
    getComputedStyle: (el: FakeEl) => ({
      overflowX: el.overflowX,
      overflowY: el.overflowY,
    }),
    history: historyObj,
    get location() {
      const parsed = new URL(currentUrl, "https://v3.agents-anywhere.com")
      return {
        pathname: parsed.pathname,
        search: parsed.search,
        hash: parsed.hash,
      }
    },
  }

  vi.stubGlobal("window", fakeWindow)
  vi.stubGlobal("History", FakeHistory)

  return {
    getUrl: () => currentUrl,
    getState: () => currentState,
    nativeCalls,
    patchedSpy: historyObj.replaceState,
  }
}

describe("mobile touch scroll guard (under-1-page bounce & boundary lock)", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("blocks touch scrolling on an under-1-page chat so iOS never rubber-bands the whole page", () => {
    installFakeWindow()
    const shell = makeEl()
    const scroller = makeEl({
      parentElement: shell,
      overflowY: "auto",
      clientHeight: 600,
      scrollHeight: 420,
      scrollTop: 0,
    })
    const msg = makeEl({ parentElement: scroller })

    expect(hasAnyScrollableAncestor(msg as unknown as EventTarget, shell as unknown as HTMLElement)).toBe(false)
    expect(
      shouldPreventTouchScroll({
        target: msg as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: 24,
      }),
    ).toBe(true)
    expect(
      shouldPreventTouchScroll({
        target: msg as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: -24,
      }),
    ).toBe(true)
  })

  it("blocks touch scrolling on non-scrollable chrome (headers, empty space)", () => {
    installFakeWindow()
    const shell = makeEl()
    const header = makeEl({ parentElement: shell })
    const title = makeEl({ parentElement: header })

    expect(
      shouldPreventTouchScroll({
        target: title as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: 12,
      }),
    ).toBe(true)
    expect(
      shouldPreventTouchScroll({
        target: title as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: -12,
      }),
    ).toBe(true)
  })

  it("allows inward scrolling inside an overflowing chat and blocks outward boundary pulls", () => {
    installFakeWindow()
    const shell = makeEl()
    const scroller = makeEl({
      parentElement: shell,
      overflowY: "auto",
      clientHeight: 600,
      scrollHeight: 1800,
      scrollTop: 300,
    })
    const msg = makeEl({ parentElement: scroller })

    // Mid-scroll: both up and down allowed
    expect(
      shouldPreventTouchScroll({
        target: msg as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: 20,
      }),
    ).toBe(false)
    expect(
      shouldPreventTouchScroll({
        target: msg as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: -20,
      }),
    ).toBe(false)

    // Pinned at top: pulling down (dy > 0) blocked, dragging up (dy < 0) allowed
    scroller.scrollTop = 0
    expect(
      shouldPreventTouchScroll({
        target: msg as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: 20,
      }),
    ).toBe(true)
    expect(
      shouldPreventTouchScroll({
        target: msg as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: -20,
      }),
    ).toBe(false)

    // Pinned at bottom: dragging up (dy < 0) blocked, pulling down (dy > 0) allowed
    scroller.scrollTop = 1200
    expect(
      shouldPreventTouchScroll({
        target: msg as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: -20,
      }),
    ).toBe(true)
    expect(
      shouldPreventTouchScroll({
        target: msg as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: 20,
      }),
    ).toBe(false)
  })

  it("allows horizontal scrolling on overflowing horizontal strips/code blocks", () => {
    installFakeWindow()
    const shell = makeEl()
    const pre = makeEl({
      parentElement: shell,
      overflowX: "auto",
      clientWidth: 320,
      scrollWidth: 900,
      scrollLeft: 100,
    })
    const code = makeEl({ parentElement: pre })

    expect(
      shouldPreventTouchScroll({
        target: code as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: -30,
        dy: 2,
      }),
    ).toBe(false)
    expect(
      shouldPreventTouchScroll({
        target: code as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 30,
        dy: 2,
      }),
    ).toBe(false)
  })

  it("never interferes with pinch-zoom, swipeable drawers, dialogs, xterm, or sliders", () => {
    installFakeWindow()
    const shell = makeEl()
    const drawer = makeEl({ parentElement: shell, exempt: true })
    const drawerChild = makeEl({ parentElement: drawer })

    expect(
      shouldPreventTouchScroll({
        target: drawerChild as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: 40,
      }),
    ).toBe(false)
    expect(
      shouldPreventTouchScroll({
        target: shell as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: 40,
        isMultiTouch: true,
      }),
    ).toBe(false)
    expect(
      shouldPreventTouchScroll({
        target: shell as unknown as EventTarget,
        root: shell as unknown as HTMLElement,
        dx: 0,
        dy: 40,
        isZoomed: true,
      }),
    ).toBe(false)
  })
})

describe("mobile/PWA address bar URL pinning", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("pins the browser URL to / via native History.prototype.replaceState without invoking Next.js monkey-patch", () => {
    const nextState = { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: ["", { children: ["sessions"] }] }
    const env = installFakeWindow("/sessions/dev-1/sess-42", nextState)

    pinAddressBarUrl("/sessions/dev-1/sess-42", "")
    expect(env.patchedSpy).not.toHaveBeenCalled()
    expect(env.getUrl()).toBe(PINNED_ADDRESS_BAR_URL)
    expect((env.getState() as Record<string, unknown>).__NA).toBe(true)
    expect((env.getState() as Record<string, unknown>).__PRIVATE_NEXTJS_INTERNALS_TREE).toEqual(
      nextState.__PRIVATE_NEXTJS_INTERNALS_TREE,
    )
    expect(readPinnedRealUrl(env.getState())).toBe("/sessions/dev-1/sess-42")

    // Idempotent second call does not spam replaceState
    const callsAfterPin = env.nativeCalls.length
    pinAddressBarUrl("/sessions/dev-1/sess-42", "")
    expect(env.nativeCalls.length).toBe(callsAfterPin)

    // Turning the setting off restores the real URL cleanly and removes the marker key
    restoreAddressBarUrl("/sessions/dev-1/sess-42", "")
    expect(env.patchedSpy).not.toHaveBeenCalled()
    expect(env.getUrl()).toBe("/sessions/dev-1/sess-42")
    expect(PINNED_REAL_URL_STATE_KEY in (env.getState() as Record<string, unknown>)).toBe(false)
    expect((env.getState() as Record<string, unknown>).__NA).toBe(true)
  })

  it("preserves query parameters in history state when pinning and restores them on toggle-off", () => {
    const env = installFakeWindow("/drive?path=%2FOrches", { __NA: true })
    pinAddressBarUrl("/drive", "path=%2FOrches")
    expect(env.getUrl()).toBe("/")
    expect(readPinnedRealUrl(env.getState())).toBe("/drive?path=%2FOrches")

    restoreAddressBarUrl("/drive", "path=%2FOrches")
    expect(env.getUrl()).toBe("/drive?path=%2FOrches")
  })

  it("intercepts Next.js pushState/replaceState so multi-step drive preview redirects never unpin /", () => {
    const env = installFakeWindow("/sessions/dev-1/sess-42", { __NA: true })
    pinAddressBarUrl("/sessions/dev-1/sess-42", "")
    expect(env.getUrl()).toBe("/")

    let enabled = true
    const uninstall = installAddressBarPinGuard(() => enabled)

    // Next.js pushes `/drive?ref=drive:/report.pdf` then replaces with `/drive?path=%2F&file=f1`
    window.history.pushState({ __NA: true, tree: ["drive"] }, "", "/drive?ref=drive%3A%2Freport.pdf")
    expect(env.getUrl()).toBe("/")
    expect(readPinnedRealUrl(env.getState())).toBe("/drive?ref=drive%3A%2Freport.pdf")

    window.history.replaceState({ __NA: true, tree: ["drive"] }, "", "/drive?path=%2F&file=f1")
    expect(env.getUrl()).toBe("/")
    expect(readPinnedRealUrl(env.getState())).toBe("/drive?path=%2F&file=f1")

    // Empty URL calls keep existing pinned real URL untouched
    window.history.replaceState(window.history.state, "", "")
    expect(env.getUrl()).toBe("/")
    expect(readPinnedRealUrl(env.getState())).toBe("/drive?path=%2F&file=f1")

    // Non-Next external caller updates Next wrapper first then immediately re-pins to `/`
    window.history.pushState({ custom: 1 }, "", "/previews?device=dev-1")
    expect(env.getUrl()).toBe("/")
    expect(readPinnedRealUrl(env.getState())).toBe("/previews?device=dev-1")

    // When disabled, history writes pass through untouched
    enabled = false
    window.history.replaceState({ __NA: true }, "", "/sessions/dev-1/sess-42")
    expect(env.getUrl()).toBe("/sessions/dev-1/sess-42")

    uninstall()
  })
})

describe("PWA manifest & viewport configuration", () => {
  it("declares standalone PWA metadata and resizes-content mobile viewport", () => {
    const manifest = JSON.parse(readFileSync(path.join(rootDir, "public/site.webmanifest"), "utf8"))
    expect(manifest.id).toBe("/")
    expect(manifest.start_url).toBe("/")
    expect(manifest.scope).toBe("/")
    expect(manifest.display).toBe("standalone")

    const layout = readFileSync(path.join(rootDir, "app/layout.tsx"), "utf8")
    expect(layout).toContain('viewportFit: "cover"')
    expect(layout).toContain('interactiveWidget: "resizes-content"')
    expect(layout).toContain("appleWebApp:")
  })
})
