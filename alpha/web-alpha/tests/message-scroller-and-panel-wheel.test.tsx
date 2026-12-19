import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { computeHorizontalWheelDelta } from "@/components/conversation/side-panel"
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("MessageScroller upward scroll & bottom-stick guards", () => {
  const scrollerSrc = readFileSync(path.join(root, "components/ui/message-scroller.tsx"), "utf8")
  const virtualSrc = readFileSync(path.join(root, "components/conversation/virtual.tsx"), "utf8")

  it("renders viewport with overflow-anchor:none so manual contentTop anchoring never double-shifts or fights upward scrolls", () => {
    const html = renderToStaticMarkup(
      <MessageScroller>
        <MessageScrollerViewport>
          <MessageScrollerContent>
            <MessageScrollerItem data-turn-id="turn-1" scrollAnchor>
              <p>Hello</p>
            </MessageScrollerItem>
          </MessageScrollerContent>
        </MessageScrollerViewport>
      </MessageScroller>
    )
    expect(html).toContain('data-slot="message-scroller-viewport"')
    expect(html).toContain("[overflow-anchor:none]")
  })

  it("immediately disengages stickToEnd on upward wheel, touch, keyboard, and upward scrollTop deltas instead of holding a 48px snap-back trap", () => {
    expect(scrollerSrc).toContain("STICK_REENGAGE_PX = 8")
    expect(scrollerSrc).toContain("onUserScrollUpIntent")
    expect(scrollerSrc).toContain("if (e.deltaY < 0)")
    expect(scrollerSrc).toContain("scrolledUp && distanceFromBottom > 1")
    expect(scrollerSrc).toContain("scrolledDown && distanceFromBottom <= STICK_REENGAGE_PX")
    // Scroll-invariant anchor coordinates (both turn & leaf block) prevent stale rAF anchors from canceling upward scroll.
    expect(scrollerSrc).toContain("const turnContentTop = scrollTop + (")
    expect(scrollerSrc).toContain("blockContentTop: scrollTop + (")
    expect(scrollerSrc).toContain("const delta = currentContentTop - savedContentTop")
    // Immediately establish anchor on unlock instead of leaving a 1-rAF null-anchor gap.
    expect(scrollerSrc).toContain("} else if (!anchorRef.current) {")
    // Window trimmer respects disengaged stickToEnd so it never trims while the reader starts scrolling up.
    expect(virtualSrc).toContain("el.dataset.stickToEnd === 'false'")
  })
})

describe("SidePanel tab strip horizontal wheel scrolling", () => {
  const sidePanelSrc = readFileSync(path.join(root, "components/conversation/side-panel.tsx"), "utf8")

  it("maps vertical mouse wheel deltas to horizontal scroll pixels across all deltaModes", () => {
    expect(
      computeHorizontalWheelDelta({ deltaX: 0, deltaY: 100, deltaMode: 0, ctrlKey: false }, 420)
    ).toBe(100)
    expect(
      computeHorizontalWheelDelta({ deltaX: 0, deltaY: -100, deltaMode: 0, ctrlKey: false }, 420)
    ).toBe(-100)
    // Line mode (Firefox / some Windows mice): 16px per line
    expect(
      computeHorizontalWheelDelta({ deltaX: 0, deltaY: 3, deltaMode: 1, ctrlKey: false }, 420)
    ).toBe(48)
    // Page mode: viewport width (min 120px)
    expect(
      computeHorizontalWheelDelta({ deltaX: 0, deltaY: 1, deltaMode: 2, ctrlKey: false }, 420)
    ).toBe(420)
  })

  it("preserves native horizontal trackpad swipes, Shift+wheel, and pinch-zoom", () => {
    expect(
      computeHorizontalWheelDelta({ deltaX: 40, deltaY: 10, deltaMode: 0, ctrlKey: false }, 420)
    ).toBeNull()
    expect(
      computeHorizontalWheelDelta({ deltaX: -24, deltaY: 0, deltaMode: 0, ctrlKey: false }, 420)
    ).toBeNull()
    expect(
      computeHorizontalWheelDelta({ deltaX: 0, deltaY: 50, deltaMode: 0, ctrlKey: true }, 420)
    ).toBeNull()
  })

  it("attaches a non-passive wheel listener and marks overflowing tablist as desktop-no-drag", () => {
    expect(sidePanelSrc).toContain('data-slot="panel-tablist"')
    expect(sidePanelSrc).toContain('tabsOverflow && "desktop-no-drag"')
    expect(sidePanelSrc).toContain('el.addEventListener("wheel", onWheel, { passive: false })')
  })
})
