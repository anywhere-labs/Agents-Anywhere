import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { computeHorizontalWheelDelta } from "@/components/conversation/side-panel"
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"

describe("MessageScroller upward scroll & bottom-stick guards", () => {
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
})

describe("SidePanel tab strip horizontal wheel scrolling", () => {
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
})
