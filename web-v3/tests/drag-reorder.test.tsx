import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { DropInsertionLine } from "@/components/ui/drop-insertion-line"
import {
  computeDropEdge,
  isLeavingDragContainer,
  reorderVisibleKeys,
  resolveDropTargetIndex,
  type DropEdge,
} from "@/lib/workbench/drag-reorder"
import { buildSidebarSections, sortWorkbenchDevices } from "@/lib/workbench/tree"
import type { SessionSummary } from "@/lib/types/v3"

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

  it("reorders interleaved cross-device keys and preserves hidden keys in place", () => {
    const visible = [
      "mac:/Agents-Anywhere",
      "mac:/t4wefan",
      "mac:/Agents-Anywhere-android-v3",
      "win:/t4wefan",
      "mac:/Agents-Anywhere-android-v3-up",
    ]
    // Dragging Mac project below Windows project (both "after win:/t4wefan" and "before mac:/android-v3-up" resolve to targetIdx 3)
    expect(resolveDropTargetIndex(2, 3, "after")).toBe(3)
    expect(resolveDropTargetIndex(2, 4, "before")).toBe(3)
    const moved = reorderVisibleKeys([], visible, 2, 3)
    expect(moved).toEqual([
      "mac:/Agents-Anywhere",
      "mac:/t4wefan",
      "win:/t4wefan",
      "mac:/Agents-Anywhere-android-v3",
      "mac:/Agents-Anywhere-android-v3-up",
    ])

    // Reordering a filtered subset keeps hidden keys anchored in their relative slot
    const filteredVisible = [
      "mac:/Agents-Anywhere",
      "mac:/t4wefan",
      "mac:/Agents-Anywhere-android-v3",
      "mac:/Agents-Anywhere-android-v3-up",
    ]
    const movedFiltered = reorderVisibleKeys(moved!, filteredVisible, 3, 2)
    expect(movedFiltered).toEqual([
      "mac:/Agents-Anywhere",
      "mac:/t4wefan",
      "win:/t4wefan",
      "mac:/Agents-Anywhere-android-v3-up",
      "mac:/Agents-Anywhere-android-v3",
    ])
  })

  it("sorts working devices lexicographically by default and honors manual deviceOrder", () => {
    const raw = [
      { id: "dev-win", name: "windows" },
      { id: "dev-mac", name: "mac" },
      { id: "dev-box10", name: "Box-10" },
      { id: "dev-box2", name: "box-2" },
    ]
    expect(sortWorkbenchDevices(raw).map((d) => d.id)).toEqual([
      "dev-box2",
      "dev-box10",
      "dev-mac",
      "dev-win",
    ])

    // Manual order pins ranked devices first; newly discovered unranked devices follow lexicographically
    expect(sortWorkbenchDevices(raw, ["dev-win", "dev-mac"]).map((d) => d.id)).toEqual([
      "dev-win",
      "dev-mac",
      "dev-box2",
      "dev-box10",
    ])
  })

  it("applies cross-device projectOrder in multi-device sidebar while preserving single-device manual sort_key", () => {
    const devices = [
      { id: "mac", name: "mac", presence: "online" as const },
      { id: "win", name: "windows", presence: "online" as const },
    ]
    const mkSession = (id: string, deviceId: string, cwd: string, updatedAt: string): SessionSummary => ({
      id,
      device_id: deviceId,
      agent: "codex",
      cwd,
      title: id,
      state: "idle",
      unread: false,
      pinned: false,
      sort_key: "",
      updated_at: updatedAt,
    })
    const sessions = [
      mkSession("s1", "mac", "/repo/a", "2026-12-14T10:00:00Z"),
      mkSession("s2", "mac", "/repo/b", "2026-12-14T09:00:00Z"),
      mkSession("s3", "win", "/repo/w", "2026-12-14T08:00:00Z"),
      mkSession("s4", "mac", "/repo/c", "2026-12-14T07:00:00Z"),
    ]

    const defaultSections = buildSidebarSections({
      devices,
      sessions,
      deviceProjectsMap: {},
    })
    expect(defaultSections.regularProjects.map((p) => p.key)).toEqual([
      "mac:/repo/a",
      "mac:/repo/b",
      "win:/repo/w",
      "mac:/repo/c",
    ])

    // Moving mac:/repo/b right below win:/repo/w and above mac:/repo/c sticks across multi-device render
    const customOrder = ["mac:/repo/a", "win:/repo/w", "mac:/repo/b", "mac:/repo/c"]
    const reordered = buildSidebarSections({
      devices,
      sessions,
      deviceProjectsMap: {},
      projectOrder: customOrder,
    })
    expect(reordered.regularProjects.map((p) => p.key)).toEqual(customOrder)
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
