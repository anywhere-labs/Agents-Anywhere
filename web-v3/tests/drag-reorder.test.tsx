import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { DropInsertionLine } from "@/components/ui/drop-insertion-line"
import {
  computeDropEdge,
  isLeavingDragContainer,
  resolveDropTargetIndex,
  type DropEdge,
} from "@/lib/workbench/drag-reorder"

describe("drag-reorder helpers", () => {
  it("computes before/after drop edges from pointer Y and target rect", () => {
    const rect = { top: 100, height: 40 }
    expect(computeDropEdge(100, rect)).toBe("before")
    expect(computeDropEdge(119.9, rect)).toBe("before")
    expect(computeDropEdge(120, rect)).toBe("after")
    expect(computeDropEdge(139, rect)).toBe("after")
    expect(computeDropEdge(100, { top: 100, height: 0 })).toBe("before")
  })

  it("returns null for invalid indices and no-op edges", () => {
    expect(resolveDropTargetIndex(-1, 1, "before")).toBeNull()
    expect(resolveDropTargetIndex(1, -1, "after")).toBeNull()
    expect(resolveDropTargetIndex(1, 1, "before")).toBeNull()
    expect(resolveDropTargetIndex(1, 1, "after")).toBeNull()
    // Dropping before the immediately following item keeps current order.
    expect(resolveDropTargetIndex(1, 2, "before")).toBeNull()
    // Dropping after the immediately preceding item keeps current order.
    expect(resolveDropTargetIndex(2, 1, "after")).toBeNull()
  })

  it("matches exact final placement for every (from, hover, edge) combination", () => {
    const items = ["A", "B", "C", "D"]
    const edges: DropEdge[] = ["before", "after"]

    for (let from = 0; from < items.length; from++) {
      for (let hover = 0; hover < items.length; hover++) {
        for (const edge of edges) {
          const targetIdx = resolveDropTargetIndex(from, hover, edge)
          if (targetIdx === null) {
            // Confirm this gesture truly represents no change in order.
            const isNoOp =
              from === hover ||
              (edge === "before" && hover === from + 1) ||
              (edge === "after" && hover === from - 1)
            expect(isNoOp).toBe(true)
            continue
          }
          // Mirror moveProject / moveSession splice semantics.
          const moved = items[from]!
          const anchor = items[hover]!
          const without = items.filter((_, i) => i !== from)
          const insertAt = Math.min(targetIdx, without.length)
          const result = [...without.slice(0, insertAt), moved, ...without.slice(insertAt)]
          const movedPos = result.indexOf(moved)
          const anchorPos = result.indexOf(anchor)
          if (edge === "before") {
            expect(movedPos).toBe(anchorPos - 1)
          } else {
            expect(movedPos).toBe(anchorPos + 1)
          }
        }
      }
    }
  })

  it("ignores dragleave transitions onto child nodes", () => {
    const child = {} as Node
    const outside = {} as Node
    const container = {
      contains: (node: Node | null) => node === child,
    } as unknown as EventTarget & { contains: (node: Node | null) => boolean }

    expect(isLeavingDragContainer(container, child)).toBe(false)
    expect(isLeavingDragContainer(container, outside)).toBe(true)
    expect(isLeavingDragContainer(container, null)).toBe(true)
  })
})

describe("DropInsertionLine", () => {
  it("renders nothing when edge is null", () => {
    expect(renderToStaticMarkup(<DropInsertionLine edge={null} />)).toBe("")
  })

  it("renders top and bottom horizontal indicator markers with placement and surface tokens", () => {
    const beforeHtml = renderToStaticMarkup(
      <DropInsertionLine edge="before" placement="compact" surface="sidebar" />
    )
    expect(beforeHtml).toContain('data-slot="drop-insertion-line"')
    expect(beforeHtml).toContain('data-edge="before"')
    expect(beforeHtml).toContain('aria-hidden="true"')
    expect(beforeHtml).toContain("-top-px")
    expect(beforeHtml).toContain("bg-sidebar")
    expect(beforeHtml).toContain("bg-primary")

    const afterHtml = renderToStaticMarkup(
      <DropInsertionLine edge="after" placement="section" surface="background" />
    )
    expect(afterHtml).toContain('data-edge="after"')
    expect(afterHtml).toContain("-bottom-1")
    expect(afterHtml).toContain("bg-background")
  })
})
