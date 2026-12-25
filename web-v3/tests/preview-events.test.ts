import { describe, expect, it } from "vitest"

import type { PreviewListResponsePreviewInfo as PreviewInfo } from "@/lib/generated/previews"
import {
  applyPreviewWatchEvent,
  createPreviewWatchState,
} from "@/lib/workbench/preview-events"

function makePreview(id: string, overrides: Partial<PreviewInfo> = {}): PreviewInfo {
  return {
    preview_id: id,
    url: `https://${id}.preview.example`,
    subdomain: id,
    local_host: "127.0.0.1",
    local_port: 3000,
    visibility: "private",
    status: "active",
    title: `App ${id}`,
    created_at: "2026-12-19T00:00:00Z",
    expires_at: "2026-12-20T00:00:00Z",
    ...overrides,
  }
}

describe("applyPreviewWatchEvent tombstone guard (P2-5)", () => {
  it("ignores stale updated and error events arriving after closed in both prepend and in_place strategies", () => {
    for (const updateStrategy of ["prepend", "in_place"] as const) {
      const p1 = makePreview("prev-1", { local_port: 3000 })
      const p2 = makePreview("prev-2", { local_port: 5173 })

      let state = createPreviewWatchState()
      state = applyPreviewWatchEvent(state, { type: "snapshot", previews: [p1, p2] }, { updateStrategy })
      expect(state.previews.map((p) => p.preview_id)).toEqual(["prev-1", "prev-2"])

      // Close prev-1.
      state = applyPreviewWatchEvent(state, { type: "closed", preview_id: "prev-1" }, { updateStrategy })
      expect(state.previews.map((p) => p.preview_id)).toEqual(["prev-2"])

      // Out-of-order stale `updated` event for prev-1 MUST NOT re-insert it!
      state = applyPreviewWatchEvent(
        state,
        { type: "updated", preview: { ...p1, visibility: "public" } },
        { updateStrategy }
      )
      expect(state.previews.map((p) => p.preview_id)).toEqual(["prev-2"])

      // Out-of-order stale `error` event for prev-1 (with or without full preview) MUST NOT re-insert it!
      state = applyPreviewWatchEvent(
        state,
        { type: "error", preview_id: "prev-1", preview: { ...p1, status: "error", error: "late" } },
        { updateStrategy }
      )
      expect(state.previews.map((p) => p.preview_id)).toEqual(["prev-2"])
    }
  })

  it("clears closed tombstone on a new opened event or a fresh authoritative snapshot without that id", () => {
    const p1 = makePreview("prev-1")
    let state = createPreviewWatchState([p1])

    state = applyPreviewWatchEvent(state, { type: "closed", preview_id: "prev-1" })
    expect(state.closedIds.has("prev-1")).toBe(true)
    expect(state.previews).toHaveLength(0)

    // A new `opened` event with the same preview_id clears the tombstone and inserts cleanly.
    const reopened = makePreview("prev-1", { title: "Reopened" })
    state = applyPreviewWatchEvent(state, { type: "opened", preview: reopened })
    expect(state.closedIds.has("prev-1")).toBe(false)
    expect(state.previews).toEqual([reopened])

    // Close again, then receive a full snapshot without it -> tombstone cleared cleanly.
    state = applyPreviewWatchEvent(state, { type: "closed", preview_id: "prev-1" })
    expect(state.closedIds.has("prev-1")).toBe(true)
    state = applyPreviewWatchEvent(state, { type: "snapshot", previews: [] })
    expect(state.closedIds.has("prev-1")).toBe(false)
    expect(state.previews).toHaveLength(0)
  })

  it("treats an updated event carrying status='closed' as a close tombstone", () => {
    const p1 = makePreview("prev-1")
    let state = createPreviewWatchState([p1])

    state = applyPreviewWatchEvent(state, {
      type: "updated",
      preview: { ...p1, status: "closed" },
    })
    expect(state.previews).toHaveLength(0)
    expect(state.closedIds.has("prev-1")).toBe(true)

    // Subsequent stale active update is ignored.
    state = applyPreviewWatchEvent(state, {
      type: "updated",
      preview: { ...p1, status: "active" },
    })
    expect(state.previews).toHaveLength(0)
  })
})
