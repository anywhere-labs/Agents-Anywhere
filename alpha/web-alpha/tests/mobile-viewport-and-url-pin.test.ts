import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  hasAnyScrollableAncestor,
  installSingleHistoryGuard,
  shouldPreventTouchScroll,
} from "@/components/workbench/mobile-viewport-guard"
import { isIosDevice } from "@/hooks/use-mobile"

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
  const entries: Array<{ state: unknown; url: string }> = [{ state: initialState, url: initialUrl }]

  const nativePushState = vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
    currentState = state
    if (url != null && url !== "") currentUrl = String(url)
    entries.push({ state, url: currentUrl })
  })
  const nativeReplaceState = vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
    currentState = state
    if (url != null && url !== "") currentUrl = String(url)
    entries[entries.length - 1] = { state, url: currentUrl }
  })

  const historyObj = {
    get length() {
      return entries.length
    },
    get state() {
      return currentState
    },
    pushState: nativePushState,
    replaceState: nativeReplaceState,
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
        href: parsed.href,
        origin: parsed.origin,
        pathname: parsed.pathname,
        search: parsed.search,
        hash: parsed.hash,
      }
    },
  }

  vi.stubGlobal("window", fakeWindow)

  return {
    getUrl: () => currentUrl,
    getState: () => currentState,
    getHistoryLength: () => entries.length,
    nativePushState,
    nativeReplaceState,
  }
}

/**
 * Mimics Next.js 16 App Router's `<Router>` `useEffect` patch on `window.history.pushState` /
 * `replaceState` so we can verify both mount orders (guard before Next vs guard after Next).
 */
function installMockNextRouterHistoryPatch() {
  const originalPushState = window.history.pushState.bind(window.history)
  const originalReplaceState = window.history.replaceState.bind(window.history)
  const syncedUrls: string[] = []

  const copyInternal = (data: unknown) => {
    const next = data && typeof data === "object" ? { ...(data as Record<string, unknown>) } : {}
    const cur = window.history.state as Record<string, unknown> | null
    if (cur?.__NA) next.__NA = cur.__NA
    if (cur?.__PRIVATE_NEXTJS_INTERNALS_TREE) {
      next.__PRIVATE_NEXTJS_INTERNALS_TREE = cur.__PRIVATE_NEXTJS_INTERNALS_TREE
    }
    return next
  }

  window.history.pushState = function nextPushState(data, unused, url) {
    const rec = data as Record<string, unknown> | null
    if (rec?.__NA || rec?._N) {
      return originalPushState(data, unused, url)
    }
    const merged = copyInternal(data)
    if (url) syncedUrls.push(String(url))
    return originalPushState(merged, unused, url)
  }

  window.history.replaceState = function nextReplaceState(data, unused, url) {
    const rec = data as Record<string, unknown> | null
    if (rec?.__NA || rec?._N) {
      return originalReplaceState(data, unused, url)
    }
    const merged = copyInternal(data)
    if (url) syncedUrls.push(String(url))
    return originalReplaceState(merged, unused, url)
  }

  return {
    syncedUrls,
    uninstall: () => {
      window.history.pushState = originalPushState
      window.history.replaceState = originalReplaceState
    },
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

describe("mobile/PWA single-entry history guard", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("downgrades in-app pushState to replaceState while keeping real URLs and Next.js state intact (mounted AFTER Next patch)", () => {
    const initialTree = { tree: ["", { children: ["__PAGE__"] }], renderedSearch: "" }
    const env = installFakeWindow("/", { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: initialTree })
    const nextPatch = installMockNextRouterHistoryPatch()

    let enabled = true
    const uninstall = installSingleHistoryGuard(() => enabled)

    // Next.js App Router internal navigation (e.g. Link / router.push)
    const sessionTree = { tree: ["", { children: ["sessions", "dev-1", "sess-42"] }], renderedSearch: "" }
    window.history.pushState(
      { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: sessionTree },
      "",
      "/sessions/dev-1/sess-42",
    )
    expect(env.getHistoryLength()).toBe(1)
    expect(env.getUrl()).toBe("/sessions/dev-1/sess-42")
    expect((env.getState() as Record<string, unknown>).__NA).toBe(true)
    expect((env.getState() as Record<string, unknown>).__PRIVATE_NEXTJS_INTERNALS_TREE).toEqual(sessionTree)
    expect(env.nativePushState).not.toHaveBeenCalled()
    expect(env.nativeReplaceState).toHaveBeenCalledTimes(1)

    // Multi-step drive navigation preserves real query URL without growing history depth
    window.history.pushState({ __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: ["drive"] } }, "", "/drive?path=%2FOrches")
    window.history.replaceState(
      { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: ["drive"] } },
      "",
      "/drive?path=%2FOrches&file=f1",
    )
    expect(env.getHistoryLength()).toBe(1)
    expect(env.getUrl()).toBe("/drive?path=%2FOrches&file=f1")

    // External non-Next pushState still routes through Next's replaceState wrapper so usePathname/useSearchParams stay synced
    window.history.pushState({ custom: 1 }, "", "/previews?device=dev-1")
    expect(env.getHistoryLength()).toBe(1)
    expect(env.getUrl()).toBe("/previews?device=dev-1")
    expect(nextPatch.syncedUrls).toEqual(["/previews?device=dev-1"])
    expect((env.getState() as Record<string, unknown>).__NA).toBe(true)
    expect((env.getState() as Record<string, unknown>).custom).toBe(1)

    // State-only pushState (empty/omitted URL) is also downgraded so history depth stays 1
    window.history.pushState({ __NA: true, modal: "picker" }, "")
    expect(env.getHistoryLength()).toBe(1)
    expect(env.getUrl()).toBe("/previews?device=dev-1")

    // Same-origin absolute URL is downgraded; cross-origin URL passes through untouched
    window.history.pushState({ __NA: true }, "", "https://v3.agents-anywhere.com/orches")
    expect(env.getHistoryLength()).toBe(1)
    expect(window.location.pathname).toBe("/orches")
    expect(env.nativePushState).not.toHaveBeenCalled()

    window.history.pushState({ external: true }, "", "https://idp.example.com/oauth/authorize")
    expect(env.nativePushState).toHaveBeenCalledTimes(1)

    // Disabling (e.g. resizing back to desktop viewport) immediately restores normal pushState
    enabled = false
    window.history.pushState({ __NA: true }, "", "/sessions/dev-1/sess-99")
    expect(env.getUrl()).toBe("/sessions/dev-1/sess-99")
    expect(env.nativePushState).toHaveBeenCalledTimes(2)

    uninstall()
    nextPatch.uninstall()
  })

  it("stays mount-order safe and restores native pushState on uninstall even when mounted BEFORE Next patch", () => {
    const env = installFakeWindow("/", { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: ["home"] } })

    // Guard mounts BEFORE Next's <Router> effect captures `originalPushState`
    const uninstallGuard = installSingleHistoryGuard(() => true)
    const nextPatch = installMockNextRouterHistoryPatch()

    window.history.pushState({ __NA: true }, "", "/sessions/dev-1/sess-1")
    expect(env.getHistoryLength()).toBe(1)
    expect(env.getUrl()).toBe("/sessions/dev-1/sess-1")

    // External caller still runs Next's wrapper first (syncing pathname/searchParams) then executes replaceState
    window.history.pushState({ tab: "files" }, "", "/drive?path=%2Fdocs")
    expect(env.getHistoryLength()).toBe(1)
    expect(env.getUrl()).toBe("/drive?path=%2Fdocs")
    expect(nextPatch.syncedUrls).toEqual(["/drive?path=%2Fdocs"])
    expect((env.getState() as Record<string, unknown>).__NA).toBe(true)

    // Unmounting WorkbenchShell (e.g. navigating to /sign-in or /terms) disables the inner wrapper cleanly
    uninstallGuard()
    window.history.pushState({ __NA: true }, "", "/terms")
    expect(env.getHistoryLength()).toBe(2)
    expect(env.getUrl()).toBe("/terms")

    nextPatch.uninstall()
  })

  it("identifies iOS/iPadOS WebKit devices without misclassifying desktop macOS or Windows touchscreens", () => {
    expect(isIosDevice({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5 })).toBe(true)
    expect(isIosDevice({ userAgent: "Mozilla/5.0 (iPad; CPU OS 18_3 like Mac OS X)", platform: "iPad", maxTouchPoints: 5 })).toBe(true)
    // iPadOS "Request Desktop Website" mode
    expect(isIosDevice({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5 })).toBe(true)
    // macOS desktop
    expect(isIosDevice({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 0 })).toBe(false)
    // Windows touch laptop
    expect(isIosDevice({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32", maxTouchPoints: 10 })).toBe(false)
  })

  it("removes the legacy address-bar pinning switch, preferences, and URL rewriting code", () => {
    const settingsSrc = readFileSync(path.join(rootDir, "components/workbench/settings-dialog.tsx"), "utf8")
    expect(settingsSrc).not.toContain("pinMobileAddressBar")
    expect(settingsSrc).not.toContain("useIsMobileWeb")
    expect(settingsSrc).toContain("{desktop && <DesktopStartupGroup />}")

    const shellSrc = readFileSync(path.join(rootDir, "components/workbench/workbench-shell.tsx"), "utf8")
    expect(shellSrc).toContain("MobileSingleHistoryGuard")
    expect(shellSrc).not.toContain("MobileAddressBarPinner")
    expect(shellSrc).not.toContain("pinMobileAddressBar")

    const guardSrc = readFileSync(path.join(rootDir, "components/workbench/mobile-viewport-guard.tsx"), "utf8")
    expect(guardSrc).not.toContain("__aaRealUrl")
    expect(guardSrc).not.toContain("MobileAddressBarPinner")
    expect(guardSrc).not.toContain("popstate")

    const prefsSrc = readFileSync(path.join(rootDir, "lib/workbench/local-prefs.ts"), "utf8")
    expect(prefsSrc).not.toContain("pinMobileAddressBar?: boolean")
    expect(prefsSrc).toContain("delete saved.pinMobileAddressBar")

    const zhSrc = readFileSync(path.join(rootDir, "lib/locales/zh-CN.ts"), "utf8")
    const enSrc = readFileSync(path.join(rootDir, "lib/locales/en.ts"), "utf8")
    expect(zhSrc).not.toContain("settings.pinMobileAddressBar")
    expect(enSrc).not.toContain("settings.pinMobileAddressBar")
  })

  it("hardens mobile sidebar drawer against iOS PWA tap swallowing and nested-modal leaks", () => {
    const sidebarUiSrc = readFileSync(path.join(rootDir, "components/ui/sidebar.tsx"), "utf8")
    expect(sidebarUiSrc).toContain('data-base-ui-swipe-ignore="y"')
    expect(sidebarUiSrc).toContain("usePathname()")
    expect(sidebarUiSrc).toContain("if (!isMobile) setOpenMobile(false)")

    const drawerSrc = readFileSync(path.join(rootDir, "components/ui/drawer.tsx"), "utf8")
    expect(drawerSrc).toContain("data-ending-style:pointer-events-none")

    const wbSidebarSrc = readFileSync(path.join(rootDir, "components/workbench/workbench-sidebar.tsx"), "utf8")
    const sessionRowSrc = readFileSync(
      path.join(rootDir, "components/workbench/sidebar/sidebar-session-row.tsx"),
      "utf8"
    )
    const projectItemSrc = readFileSync(
      path.join(rootDir, "components/workbench/sidebar/sidebar-project-item.tsx"),
      "utf8"
    )
    const devicesSectionSrc = readFileSync(
      path.join(rootDir, "components/workbench/sidebar/sidebar-devices-section.tsx"),
      "utf8"
    )
    const dialogsSrc = readFileSync(
      path.join(rootDir, "components/workbench/sidebar/sidebar-dialogs.tsx"),
      "utf8"
    )
    expect(sessionRowSrc).toContain("const canDragRow = !isMobile && canReorderRow")
    expect(sessionRowSrc).toContain("draggable={canDragRow}")
    expect(projectItemSrc).toContain("draggable={!isMobile && canReorderProject}")
    expect(devicesSectionSrc).toContain("const canReorderDevices = !isMobile && devices.length > 1")
    expect(devicesSectionSrc).toContain("draggable={canReorderDevices}")
    // All sidebar dialogs must be rendered as siblings outside <Sidebar> (never nested inside mobile <Drawer modal>).
    const sidebarCloseIdx = wbSidebarSrc.lastIndexOf("</Sidebar>")
    expect(sidebarCloseIdx).toBeGreaterThan(0)
    const afterSidebarClose = wbSidebarSrc.slice(sidebarCloseIdx)
    expect(afterSidebarClose).toContain("<SidebarDialogs")
    expect(dialogsSrc).toContain("<ProjectDialog")
    expect(dialogsSrc).toContain("<PairDeviceDialog")
    expect(dialogsSrc).toContain('id="sidebar-rename"')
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
