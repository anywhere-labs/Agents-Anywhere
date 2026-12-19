// Shared per-scope controller for ProgressiveBlur's top-of-list crisp-first-line reveal.
//
// Responsibilities:
// 1. Scoped + visible scroller resolution: only binds `[data-soft-edge-scroller]` nodes whose
//    nearest `[data-soft-edge-scroll-scope]` is THIS scope and that are visible (ignoring hidden
//    kept-alive tabs or nested inner scopes). Marks ONLY the single winning scroller with
//    `data-soft-edge-scroller-active="true"` so native CSS `scroll-timeline` never attaches to
//    a `display: none` sibling or creates duplicate same-name timelines in WebKit/Chrome.
// 2. Native CSS Scroll-Driven Animations guard (Chrome / WebKit / Firefox):
//    Never attaches a scroll listener. Shares ONE MutationObserver + ResizeObserver + rAF-coalesced
//    window resize listener per scope to keep `data-soft-edge-scrollable="true"|"false"` synchronized
//    on each registered blur root owned by this scope (never on the outer scope element, preventing
//    selector leakage into nested scopes). When a scrolled list shrinks to non-scrollable, swaps to
//    a short container, changes visibility across responsive breakpoints, or removes its scroller
//    attribute, resetting `data-soft-edge-scrollable` guarantees Chromium/WebKit never retain a stale
//    finished `opacity: 1` or residual `0.026`.
// 3. Pre-Baseline JS fallback (browsers without `timeline-scope` + `animation-range`):
//    Shares ONE passive `scroll` listener per scope, skips deep streaming mutations inside the
//    active scroller in O(1) without calling `getComputedStyle` or `querySelectorAll`, and
//    deduplicates `--soft-edge-reveal` writes on registered blur roots.

export const SOFT_EDGE_SCROLL_REVEAL_PX = 16

/** Computes the smooth 0..1 top-of-list reveal progress for `scrollTop` over `0..revealDistancePx`. */
export function computeSoftEdgeScrollReveal(
  scrollTop: number,
  revealDistancePx = SOFT_EDGE_SCROLL_REVEAL_PX
): number {
  if (!Number.isFinite(scrollTop) || scrollTop <= 0) return 0
  if (revealDistancePx <= 0) return 1
  return Math.min(1, Math.max(0, scrollTop / revealDistancePx))
}

export function supportsNativeScrollTimelineReveal(): boolean {
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") return false
  return (
    CSS.supports("animation-timeline", "scroll()") &&
    CSS.supports("animation-range", "0px 16px") &&
    CSS.supports("timeline-scope", "--aa-soft-edge-scroll")
  )
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
}

/**
 * Checks whether `el` is visible within `scope` (not hidden via `hidden`, `inert`, `aria-hidden`,
 * `display: none`, or `visibility: hidden` on itself or any ancestor up to `scope`).
 */
export function isSoftEdgeNodeVisible(el: HTMLElement, scope: Element): boolean {
  if (!el.isConnected) return false
  let cur: HTMLElement | null = el
  while (cur) {
    if (cur.hidden || cur.hasAttribute("inert") || cur.getAttribute("aria-hidden") === "true") {
      return false
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const cs = window.getComputedStyle(cur)
      if (cs.display === "none" || cs.visibility === "hidden") return false
    }
    if (cur === scope) break
    cur = cur.parentElement
  }
  return true
}

/**
 * Finds all `[data-soft-edge-scroller]` nodes owned directly by `scope`
 * (never crossing into nested `[data-soft-edge-scroll-scope]` subtrees).
 */
function listOwnedScrollers(scope: Element): HTMLElement[] {
  const candidates = scope.querySelectorAll<HTMLElement>("[data-soft-edge-scroller]")
  const owned: HTMLElement[] = []
  for (const candidate of candidates) {
    if (candidate.closest("[data-soft-edge-scroll-scope]") === scope) {
      owned.push(candidate)
    }
  }
  return owned
}

/**
 * Finds the active visible `[data-soft-edge-scroller]` owned directly by `scope`
 * (never stealing a scroller from a nested inner `[data-soft-edge-scroll-scope]`).
 */
export function findScopedSoftEdgeScroller(scope: Element): HTMLElement | null {
  for (const candidate of listOwnedScrollers(scope)) {
    if (isSoftEdgeNodeVisible(candidate, scope)) return candidate
  }
  return null
}

function isScrollerStillOwnedAndVisible(scroller: HTMLElement, scope: Element): boolean {
  return (
    scroller.isConnected &&
    scroller.hasAttribute("data-soft-edge-scroller") &&
    scroller.closest("[data-soft-edge-scroll-scope]") === scope &&
    isSoftEdgeNodeVisible(scroller, scope)
  )
}

function isScrollerScrollable(scroller: HTMLElement | null): boolean {
  if (!scroller) return false
  return scroller.scrollHeight > scroller.clientHeight + 0.5
}

function didChildrenChange(prev: readonly Element[], next: HTMLCollection): boolean {
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return true
  }
  return false
}

interface ScopeRevealController {
  nativeMode: boolean
  addRoot: (root: HTMLElement) => void
  removeRoot: (root: HTMLElement) => void
  destroy: () => void
}

const scopeControllers = new WeakMap<Element, ScopeRevealController>()

function createScopeRevealController(
  scope: HTMLElement,
  nativeMode: boolean
): ScopeRevealController {
  const roots = new Set<HTMLElement>()
  let activeScroller: HTMLElement | null = null
  let observedChildren: Element[] = []
  let lastScrollable: boolean | null = null
  let lastRevealStr: string | null = null
  let scrollRafId: number | null = null
  let resizeRafId: number | null = null
  let destroyed = false

  const applyRootState = (root: HTMLElement, scrollable: boolean, revealStr: string | null) => {
    root.setAttribute("data-soft-edge-scrollable", scrollable ? "true" : "false")
    if (!nativeMode) {
      root.setAttribute("data-scroll-reveal-js", "true")
      if (revealStr !== null) {
        root.style.setProperty("--soft-edge-reveal", revealStr)
      }
    }
  }

  const clearRootState = (root: HTMLElement) => {
    root.removeAttribute("data-soft-edge-scrollable")
    root.removeAttribute("data-scroll-reveal-js")
    root.style.removeProperty("--soft-edge-reveal")
  }

  const resetNativeTimelineAnimation = () => {
    if (!nativeMode) return
    // Flush `timeline-scope` and blur animations off, then restore `timeline-scope` before
    // `syncMetrics()` re-enables animations so WebKit/Chrome always resolve the new active
    // ScrollTimeline against an already-registered scope in the same frame.
    const scopeStyle = scope.style as CSSStyleDeclaration & { timelineScope?: string }
    const prevScope = scopeStyle.timelineScope ?? ""
    scopeStyle.timelineScope = "none"
    for (const root of roots) {
      root.setAttribute("data-soft-edge-scrollable", "false")
    }
    void scope.offsetHeight
    scopeStyle.timelineScope = prevScope
    void scope.offsetHeight
    lastScrollable = false
  }

  const syncMetrics = () => {
    if (destroyed) return
    const scrollable = isScrollerScrollable(activeScroller)
    let revealChanged = false
    let nextRevealStr: string | null = null
    if (!nativeMode) {
      const raw = scrollable && activeScroller ? computeSoftEdgeScrollReveal(activeScroller.scrollTop) : 0
      const effective = prefersReducedMotion() ? (raw >= 1 / SOFT_EDGE_SCROLL_REVEAL_PX ? 1 : 0) : raw
      nextRevealStr = effective === 0 ? "0" : effective === 1 ? "1" : effective.toFixed(3)
      if (nextRevealStr !== lastRevealStr) {
        lastRevealStr = nextRevealStr
        revealChanged = true
      }
    }

    const scrollableChanged = scrollable !== lastScrollable
    if (scrollableChanged) {
      lastScrollable = scrollable
    }
    if (!scrollableChanged && !revealChanged) return

    for (const root of roots) {
      if (scrollableChanged) {
        root.setAttribute("data-soft-edge-scrollable", scrollable ? "true" : "false")
      }
      if (revealChanged && nextRevealStr !== null) {
        root.style.setProperty("--soft-edge-reveal", nextRevealStr)
      }
    }
  }

  const onScroll = () => {
    if (nativeMode || destroyed || scrollRafId !== null) return
    scrollRafId = window.requestAnimationFrame(() => {
      scrollRafId = null
      if (!destroyed) syncMetrics()
    })
  }

  const ro =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          syncMetrics()
        })
      : null

  const syncObservedScrollerChildren = (scroller: HTMLElement | null) => {
    if (!ro) return
    for (const child of observedChildren) {
      ro.unobserve(child)
    }
    observedChildren = []
    if (!scroller) return
    for (const child of Array.from(scroller.children)) {
      ro.observe(child)
      observedChildren.push(child)
    }
  }

  const bindScroller = (forceRescan = false) => {
    if (destroyed) return
    if (!forceRescan && activeScroller && isScrollerStillOwnedAndVisible(activeScroller, scope)) {
      if (didChildrenChange(observedChildren, activeScroller.children)) {
        syncObservedScrollerChildren(activeScroller)
      }
      syncMetrics()
      return
    }
    const owned = listOwnedScrollers(scope)
    let next: HTMLElement | null = null
    for (const candidate of owned) {
      if (isSoftEdgeNodeVisible(candidate, scope)) {
        next = candidate
        break
      }
    }

    if (next === activeScroller) {
      if (activeScroller) {
        if (!activeScroller.hasAttribute("data-soft-edge-scroller-active")) {
          activeScroller.setAttribute("data-soft-edge-scroller-active", "true")
        }
        if (didChildrenChange(observedChildren, activeScroller.children)) {
          syncObservedScrollerChildren(activeScroller)
        }
      }
      syncMetrics()
      return
    }

    const hadPreviousScroller = activeScroller !== null
    if (activeScroller) {
      activeScroller.removeAttribute("data-soft-edge-scroller-active")
      if (!nativeMode) activeScroller.removeEventListener("scroll", onScroll)
      ro?.unobserve(activeScroller)
      syncObservedScrollerChildren(null)
    }
    activeScroller = next
    if (activeScroller) {
      activeScroller.setAttribute("data-soft-edge-scroller-active", "true")
      if (!nativeMode) activeScroller.addEventListener("scroll", onScroll, { passive: true })
      ro?.observe(activeScroller)
      syncObservedScrollerChildren(activeScroller)
    }
    if (hadPreviousScroller && activeScroller) {
      resetNativeTimelineAnimation()
    }
    syncMetrics()
  }

  const onWindowResize = () => {
    if (destroyed || resizeRafId !== null) return
    resizeRafId = window.requestAnimationFrame(() => {
      resizeRafId = null
      if (!destroyed) bindScroller(true)
    })
  }

  const mo =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          if (destroyed) return
          // Zero-layout fast path: inspect mutation targets BEFORE calling getComputedStyle().
          // Deep streaming Markdown / virtual-list updates inside the active scroller never change
          // scroller ownership or visibility, so skip them with zero computed-style reads.
          const hasConnectedScroller = activeScroller !== null && activeScroller.isConnected
          let needRescan = !hasConnectedScroller
          let directChildrenChanged = false

          if (!needRescan) {
            for (const record of records) {
              if (record.type === "attributes") {
                const attr = record.attributeName
                if (attr === "data-soft-edge-scroller-active") continue
                const targetEl = record.target instanceof HTMLElement ? record.target : null
                if (
                  activeScroller &&
                  targetEl &&
                  targetEl !== activeScroller &&
                  activeScroller.contains(targetEl) &&
                  attr !== "data-soft-edge-scroller" &&
                  attr !== "data-soft-edge-scroll-scope"
                ) {
                  continue
                }
                if (attr === "class" || attr === "style") {
                  if (!targetEl) continue
                  const touchesKnownScroller =
                    targetEl === activeScroller ||
                    targetEl.hasAttribute("data-soft-edge-scroller") ||
                    (activeScroller !== null && targetEl.contains(activeScroller)) ||
                    (targetEl.childElementCount > 0 &&
                      targetEl.querySelector("[data-soft-edge-scroller]") !== null)
                  if (!touchesKnownScroller) continue
                }
                needRescan = true
                break
              }
              if (record.type === "childList") {
                if (activeScroller && record.target === activeScroller) {
                  directChildrenChanged = true
                  continue
                }
                if (activeScroller && activeScroller.contains(record.target)) {
                  continue
                }
                needRescan = true
                break
              }
            }
          }

          if (!needRescan && !directChildrenChanged) {
            return
          }

          if (needRescan || !activeScroller || !isScrollerStillOwnedAndVisible(activeScroller, scope)) {
            bindScroller(true)
          } else if (directChildrenChanged) {
            syncObservedScrollerChildren(activeScroller)
            syncMetrics()
          }
        })
      : null

  bindScroller(true)

  if (typeof window !== "undefined") {
    window.addEventListener("resize", onWindowResize, { passive: true })
  }

  mo?.observe(scope, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "data-soft-edge-scroller",
      "data-soft-edge-scroll-scope",
      "hidden",
      "inert",
      "aria-hidden",
      "class",
      "style",
    ],
  })

  const controller: ScopeRevealController = {
    nativeMode,
    addRoot: (root) => {
      roots.add(root)
      const scrollable = lastScrollable ?? isScrollerScrollable(activeScroller)
      applyRootState(root, scrollable, lastRevealStr)
    },
    removeRoot: (root) => {
      roots.delete(root)
      clearRootState(root)
      if (roots.size === 0) {
        controller.destroy()
      }
    },
    destroy: () => {
      if (destroyed) return
      destroyed = true
      mo?.disconnect()
      ro?.disconnect()
      observedChildren = []
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onWindowResize)
        if (scrollRafId !== null) window.cancelAnimationFrame(scrollRafId)
        if (resizeRafId !== null) window.cancelAnimationFrame(resizeRafId)
      }
      scrollRafId = null
      resizeRafId = null
      if (activeScroller) {
        activeScroller.removeAttribute("data-soft-edge-scroller-active")
        if (!nativeMode) activeScroller.removeEventListener("scroll", onScroll)
      }
      for (const root of roots) {
        clearRootState(root)
      }
      roots.clear()
      activeScroller = null
      scopeControllers.delete(scope)
    },
  }

  return controller
}

/**
 * Subscribes a `ProgressiveBlur` instance to its nearest `[data-soft-edge-scroll-scope]`.
 * Multiple blur instances inside the same scope (e.g. responsive desktop + mobile bars) share
 * one observer & listener set with reference-counted cleanup, and state attributes are written
 * onto each blur root directly so nested scopes never interfere via descendant CSS selectors.
 */
export function attachSoftEdgeScrollReveal(root: HTMLElement): (() => void) | null {
  const scope = root.closest<HTMLElement>("[data-soft-edge-scroll-scope]")
  if (!scope) return null

  const nativeMode = supportsNativeScrollTimelineReveal()
  let controller = scopeControllers.get(scope)
  if (!controller || controller.nativeMode !== nativeMode) {
    controller?.destroy()
    controller = createScopeRevealController(scope, nativeMode)
    scopeControllers.set(scope, controller)
  }
  controller.addRoot(root)

  return () => {
    const current = scopeControllers.get(scope)
    current?.removeRoot(root)
  }
}
