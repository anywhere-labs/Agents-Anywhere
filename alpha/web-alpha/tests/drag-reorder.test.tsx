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
import { buildSidebarSections, prependCreatedProjectToOrder, sortWorkbenchDevices } from "@/lib/workbench/tree"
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

    // Newly created / discovered project not yet in saved cross-device projectOrder floats to the VERY TOP!
    const withNewProject = buildSidebarSections({
      devices,
      sessions: [
        ...sessions,
        mkSession("s5", "mac", "/repo/brand-new", "2026-12-14T11:00:00Z"),
      ],
      deviceProjectsMap: {},
      projectOrder: customOrder,
    })
    expect(withNewProject.regularProjects.map((p) => p.key)).toEqual([
      "mac:/repo/brand-new",
      ...customOrder,
    ])

    // When an older unranked project already exists alongside customOrder, creating a new project
    // via prependCreatedProjectToOrder snapshots visible keys first so the brand-new project is strictly #1.
    const olderUnranked = mkSession("s-older-win", "win", "/repo/older-unranked", "2026-11-01T00:00:00Z")
    const beforeCreate = buildSidebarSections({
      devices,
      sessions: [...sessions, olderUnranked],
      deviceProjectsMap: {},
      projectOrder: customOrder,
    })
    const nextOrder = prependCreatedProjectToOrder(
      customOrder,
      beforeCreate.regularProjects.map((p) => p.key),
      "mac:/repo/fresh-manual"
    )
    const afterCreate = buildSidebarSections({
      devices,
      sessions: [
        ...sessions,
        olderUnranked,
        mkSession("s-fresh-manual", "mac", "/repo/fresh-manual", "2026-12-14T12:00:00Z"),
      ],
      deviceProjectsMap: {},
      projectOrder: nextOrder,
    })
    expect(afterCreate.regularProjects.map((p) => p.key)).toEqual([
      "mac:/repo/fresh-manual",
      "win:/repo/older-unranked",
      ...customOrder,
    ])

    // Even if the user had filtered the sidebar to a single device (where Mac's local order differs
    // from cross-device savedOrder), prependCreatedProjectToOrder preserves savedOrder's exact relative
    // order while keeping newly created Mac D strictly #1 ahead of any unranked Win E!
    const savedCrossOrder = ["win:/repo/b", "mac:/repo/a", "mac:/repo/c"]
    const unfilteredRegular = ["win:/repo/e", "win:/repo/b", "mac:/repo/a", "mac:/repo/c"]
    const preserved = prependCreatedProjectToOrder(savedCrossOrder, unfilteredRegular, "mac:/repo/d")
    expect(preserved).toEqual([
      "mac:/repo/d",
      "win:/repo/e",
      "win:/repo/b",
      "mac:/repo/a",
      "mac:/repo/c",
    ])
  })

  it("keeps ranked sort_key records above legacy empty-sort_key records, honors sort_key on pinnedSessions/pinnedProjects in recent mode, and tie-breaks running projects by updated_at", () => {
    const devices = [{ id: "mac", name: "mac", presence: "online" as const }]
    const mkSession = (
      id: string,
      cwd: string,
      updatedAt: string,
      extra?: Partial<SessionSummary>
    ): SessionSummary => ({
      id,
      device_id: "mac",
      agent: "codex",
      cwd,
      title: id,
      state: "idle",
      unread: false,
      pinned: false,
      sort_key: "",
      updated_at: updatedAt,
      ...extra,
    })

    // 1) Manual mode: ranked items with valid sort_key precede legacy/unranked empty-sort_key records,
    // and newly created items with smaller top sort_keys ("F" < "a0") sit at #1.
    const manual = buildSidebarSections({
      devices,
      sessions: [
        mkSession("s-old", "/repo/existing", "2026-12-14T08:00:00Z", { sort_key: "a0" }),
        mkSession("s-new-top", "/repo/existing", "2026-12-14T10:00:00Z", { sort_key: "F" }),
        mkSession("s-legacy-no-key", "/repo/existing", "2026-01-01T00:00:00Z", { sort_key: "" }),
        mkSession("s-legacy-proj", "/repo/legacy-unrecorded", "2026-01-01T00:00:00Z", { sort_key: "" }),
      ],
      deviceProjectsMap: {
        mac: [
          {
            id: "p-existing",
            cwd: "/repo/existing",
            name: "existing",
            pinned: false,
            sort_key: "a0",
            archived: false,
            manual: true,
            created_at: "2026-12-14T08:00:00Z",
            updated_at: "2026-12-14T08:00:00Z",
          },
          {
            id: "p-new-top",
            cwd: "/repo/new-top",
            name: "new-top",
            pinned: false,
            sort_key: "F",
            archived: false,
            manual: true,
            created_at: "2026-12-14T11:00:00Z",
            updated_at: "2026-12-14T11:00:00Z",
          },
        ],
      },
      deviceSortModes: { mac: "manual" },
    })
    expect(manual.regularProjects.map((p) => p.cwd)).toEqual([
      "/repo/new-top",
      "/repo/existing",
      "/repo/legacy-unrecorded",
    ])
    expect(manual.regularProjects[1]?.sessions.map((s) => s.id)).toEqual([
      "s-new-top",
      "s-old",
      "s-legacy-no-key",
    ])

    // 2) Recent mode: pinned projects AND pinnedSessions honor sort_key ASC, and multiple running projects break ties by updated_at DESC.
    const recent = buildSidebarSections({
      devices,
      sessions: [
        mkSession("s-pin-old-pinned", "/repo/pin1", "2026-12-14T12:00:00Z", { pinned: true, sort_key: "V" }),
        mkSession("s-pin-new-pinned", "/repo/pin1", "2026-12-14T07:00:00Z", { pinned: true, sort_key: "F" }),
        mkSession("s-run-old", "/repo/aaa-old-running", "2026-12-14T08:00:00Z", { state: "running" }),
        mkSession("s-run-new", "/repo/zzz-new-running", "2026-12-14T12:00:00Z", { state: "running" }),
      ],
      deviceProjectsMap: {
        mac: [
          {
            id: "p-pin-2",
            cwd: "/repo/pin2",
            name: "Pin 2",
            pinned: true,
            sort_key: "b0",
            archived: false,
            manual: true,
            created_at: "2026-12-14T12:00:00Z",
            updated_at: "2026-12-14T12:00:00Z",
          },
          {
            id: "p-pin-1",
            cwd: "/repo/pin1",
            name: "Pin 1",
            pinned: true,
            sort_key: "a0",
            archived: false,
            manual: true,
            created_at: "2026-12-14T07:00:00Z",
            updated_at: "2026-12-14T07:00:00Z",
          },
        ],
      },
      deviceSortModes: { mac: "recent" },
    })
    expect(recent.pinnedProjects.map((p) => p.id)).toEqual(["p-pin-1", "p-pin-2"])
    expect(recent.pinnedSessions.map((s) => s.id)).toEqual(["s-pin-new-pinned", "s-pin-old-pinned"])
    expect(recent.regularProjects.map((p) => p.cwd)).toEqual([
      "/repo/zzz-new-running",
      "/repo/aaa-old-running",
    ])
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
