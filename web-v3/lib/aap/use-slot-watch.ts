"use client"

// Single React subscription hook for AAP slot streams (`watchSlot` with `getSlot` fallback),
// shared by inline SubagentStep, SubagentPanelView, and panel-new-tab SlotCard.
import { useEffect, useState } from "react"

import { mapSlotStatus } from "@/lib/aap/timeline-adapter"
import {
  applySlotWatchEvent,
  type SlotSnapshot,
  type SlotWatchEvent,
} from "@/lib/aap/web-client"

export { mapSlotStatus }

export interface SlotWatchSource {
  watchSlot?: (slotId: string, signal?: AbortSignal) => AsyncIterable<SlotWatchEvent>
  getSlot?: (slotId: string) => Promise<SlotSnapshot>
}

export interface SlotWatchState {
  snapshot: SlotSnapshot | null
  loaded: boolean
  error: string | null
  deleted: boolean
}

export function useSlotWatch({
  slotId,
  enabled = true,
  watchSlot,
  getSlot,
  resetKey,
}: {
  slotId: string
  enabled?: boolean
  watchSlot?: (slotId: string, signal?: AbortSignal) => AsyncIterable<SlotWatchEvent>
  getSlot?: (slotId: string) => Promise<SlotSnapshot>
  /** Optional extra dependency key (e.g. `${deviceId}:${sessionId}`) to reset state on context switches. */
  resetKey?: string
}): SlotWatchState {
  const activeKey = enabled && (watchSlot || getSlot) ? `${resetKey ?? ""}|${slotId}` : null
  const [state, setState] = useState<SlotWatchState & { key: string | null }>({
    key: null,
    snapshot: null,
    loaded: false,
    error: null,
    deleted: false,
  })

  useEffect(() => {
    if (!activeKey) return
    const abort = new AbortController()
    let alive = true

    const applyEvent = (ev: SlotWatchEvent) => {
      setState((prev) => {
        const base = prev.key === activeKey ? prev.snapshot : null
        if (ev.type === "slot_deleted") {
          return { key: activeKey, snapshot: null, loaded: true, error: null, deleted: true }
        }
        const nextSnap = applySlotWatchEvent(base, ev)
        return {
          key: activeKey,
          snapshot: nextSnap,
          loaded: true,
          error: null,
          deleted: false,
        }
      })
    }

    ;(async () => {
      try {
        if (watchSlot) {
          for await (const ev of watchSlot(slotId, abort.signal)) {
            if (!alive || abort.signal.aborted) break
            applyEvent(ev)
          }
        } else if (getSlot) {
          const snap = await getSlot(slotId)
          if (alive && !abort.signal.aborted) {
            applyEvent({ type: "slot_snapshot", snapshot: snap })
          }
        }
      } catch (watchErr) {
        if (!alive || abort.signal.aborted) return
        if (watchSlot && getSlot) {
          try {
            const fallback = await getSlot(slotId)
            if (alive && !abort.signal.aborted) {
              applyEvent({ type: "slot_snapshot", snapshot: fallback })
              return
            }
          } catch (getErr) {
            if (alive && !abort.signal.aborted) {
              const err = getErr ?? watchErr
              setState({
                key: activeKey,
                snapshot: null,
                loaded: true,
                error: err instanceof Error ? err.message : String(err),
                deleted: false,
              })
              return
            }
          }
        } else if (alive && !abort.signal.aborted) {
          setState({
            key: activeKey,
            snapshot: null,
            loaded: true,
            error: watchErr instanceof Error ? watchErr.message : String(watchErr),
            deleted: false,
          })
          return
        }
      } finally {
        if (alive && !abort.signal.aborted) {
          setState((prev) =>
            prev.key === activeKey
              ? { ...prev, loaded: true }
              : { key: activeKey, snapshot: null, loaded: true, error: null, deleted: false }
          )
        }
      }
    })()

    return () => {
      alive = false
      abort.abort()
    }
  }, [activeKey, getSlot, slotId, watchSlot])

  if (!activeKey) {
    return { snapshot: null, loaded: true, error: null, deleted: false }
  }
  if (state.key !== activeKey) {
    return { snapshot: null, loaded: false, error: null, deleted: false }
  }
  return {
    snapshot: state.snapshot,
    loaded: state.loaded,
    error: state.error,
    deleted: state.deleted,
  }
}
