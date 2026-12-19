// Shared watch-event reducer for FRP port previews (`device-previews-panel.tsx` & `side-browser-view.tsx`, P2-5).
//
// Invariants:
// - Tracks closed `preview_id` tombstones within the current watch session so an out-of-order
//   `closed -> updated` (or `closed -> error`) sequence NEVER re-inserts a closed preview.
// - A new `opened` event for the same `preview_id` clears its tombstone.
// - A full authoritative `snapshot` clears tombstones for any preview not present in the snapshot
//   (and accepts live previews present in the snapshot, while still excluding `status === "closed"`).

import type {
  PreviewEvent,
  PreviewListResponsePreviewInfo as PreviewInfo,
} from "@/lib/generated/previews"

export interface PreviewWatchState {
  previews: PreviewInfo[]
  closedIds: ReadonlySet<string>
}

export interface ApplyPreviewEventOptions {
  /**
   * How `updated` / `error` (with full `preview`) positions an existing item:
   * - `"prepend"` moves the updated preview to the front (DevicePreviewsPanel).
   * - `"in_place"` replaces an existing preview in-place and prepends only if absent (SideBrowserView).
   */
  updateStrategy?: "prepend" | "in_place"
}

export function createPreviewWatchState(initial: PreviewInfo[] = []): PreviewWatchState {
  return {
    previews: initial.filter((p) => p.status !== "closed"),
    closedIds: new Set(),
  }
}

function upsertPreview(
  prev: PreviewInfo[],
  preview: PreviewInfo,
  strategy: "prepend" | "in_place"
): PreviewInfo[] {
  if (strategy === "in_place") {
    const idx = prev.findIndex((p) => p.preview_id === preview.preview_id)
    if (idx < 0) return [preview, ...prev]
    const next = prev.slice()
    next[idx] = preview
    return next
  }
  return [preview, ...prev.filter((p) => p.preview_id !== preview.preview_id)]
}

/**
 * Pure reducer for `aa.v3.Previews/watch` events and local open/update/close transitions.
 */
export function applyPreviewWatchEvent(
  state: PreviewWatchState,
  ev: PreviewEvent,
  options?: ApplyPreviewEventOptions
): PreviewWatchState {
  const strategy = options?.updateStrategy ?? "prepend"

  if (ev.type === "snapshot" && ev.previews) {
    const live = ev.previews.filter((p) => p.status !== "closed")
    const closedFromSnap = ev.previews.filter((p) => p.status === "closed")
    // Full snapshot supersedes prior watch-session tombstones for IDs already absent from the snapshot.
    const nextClosed = new Set<string>()
    for (const item of closedFromSnap) {
      nextClosed.add(item.preview_id)
    }
    return {
      previews: live,
      closedIds: nextClosed,
    }
  }

  if (ev.type === "opened" && ev.preview) {
    if (ev.preview.status === "closed") {
      const nextClosed = new Set(state.closedIds)
      nextClosed.add(ev.preview.preview_id)
      return {
        previews: state.previews.filter((p) => p.preview_id !== ev.preview!.preview_id),
        closedIds: nextClosed,
      }
    }
    let nextClosed = state.closedIds
    if (nextClosed.has(ev.preview.preview_id)) {
      const copy = new Set(nextClosed)
      copy.delete(ev.preview.preview_id)
      nextClosed = copy
    }
    return {
      previews: upsertPreview(state.previews, ev.preview, strategy),
      closedIds: nextClosed,
    }
  }

  if (ev.type === "closed") {
    const id = ev.preview_id ?? ev.preview?.preview_id
    if (!id) return state
    const nextClosed = new Set(state.closedIds)
    nextClosed.add(id)
    const nextPreviews = state.previews.filter((p) => p.preview_id !== id)
    if (nextPreviews.length === state.previews.length && state.closedIds.has(id)) {
      return state
    }
    return {
      previews: nextPreviews,
      closedIds: nextClosed,
    }
  }

  if (ev.type === "updated" && ev.preview) {
    const id = ev.preview.preview_id
    if (state.closedIds.has(id)) {
      return state
    }
    if (ev.preview.status === "closed") {
      const nextClosed = new Set(state.closedIds)
      nextClosed.add(id)
      return {
        previews: state.previews.filter((p) => p.preview_id !== id),
        closedIds: nextClosed,
      }
    }
    return {
      previews: upsertPreview(state.previews, ev.preview, strategy),
      closedIds: state.closedIds,
    }
  }

  if (ev.type === "error") {
    const id = ev.preview?.preview_id ?? ev.preview_id
    if (!id || state.closedIds.has(id)) {
      return state
    }
    if (ev.preview) {
      if (ev.preview.status === "closed") {
        const nextClosed = new Set(state.closedIds)
        nextClosed.add(id)
        return {
          previews: state.previews.filter((p) => p.preview_id !== id),
          closedIds: nextClosed,
        }
      }
      return {
        previews: upsertPreview(state.previews, ev.preview, strategy),
        closedIds: state.closedIds,
      }
    }
    let changed = false
    const nextPreviews = state.previews.map((p) => {
      if (p.preview_id !== id) return p
      changed = true
      return { ...p, status: "error" as const, error: ev.error || "Preview error" }
    })
    return changed ? { previews: nextPreviews, closedIds: state.closedIds } : state
  }

  return state
}
