"use client"

// Single React subscription hook for AAP slot streams (`watchSlot` with automatic backoff reconnect
// and `getSlot` fallback), shared by inline SubagentStep, SubagentPanelView, and panel-new-tab SlotCard.
import { useEffect, useState } from "react"

import { mapSlotStatus } from "@/lib/aap/timeline-adapter"
import {
  applySlotWatchEvent,
  type SlotSnapshot,
  type SlotWatchEvent,
} from "@/lib/aap/web-client"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { isTerminalStreamError } from "@/lib/platform/reconnect-policy"

export { mapSlotStatus }

export interface SlotWatchSource {
  watchSlot?: (slotId: string, signal?: AbortSignal) => AsyncIterable<SlotWatchEvent>
  getSlot?: (slotId: string) => Promise<SlotSnapshot>
}

export interface SlotWatchState {
  snapshot: SlotSnapshot | null
  loaded: boolean
  error: string | null
  reconnecting: boolean
  reconnectAttempt: number
  deleted: boolean
}

const HEALTHY_STREAM_RESET_MS = 10_000

export function useSlotWatch({
  slotId,
  enabled = true,
  preserveWhileDisabled = false,
  watchSlot,
  getSlot,
  resetKey,
}: {
  slotId: string
  enabled?: boolean
  /** Keep the last received snapshot for this slot visible while `enabled` is temporarily false (e.g. hidden mounted tab). */
  preserveWhileDisabled?: boolean
  watchSlot?: (slotId: string, signal?: AbortSignal) => AsyncIterable<SlotWatchEvent>
  getSlot?: (slotId: string) => Promise<SlotSnapshot>
  /** Optional extra dependency key (e.g. `${deviceId}:${sessionId}`) to reset state on context switches. */
  resetKey?: string
}): SlotWatchState {
  const slotKey = `${resetKey ?? ""}|${slotId}`
  const activeKey = enabled && (watchSlot || getSlot) ? slotKey : null
  const [state, setState] = useState<SlotWatchState & { key: string | null }>({
    key: null,
    snapshot: null,
    loaded: false,
    error: null,
    reconnecting: false,
    reconnectAttempt: 0,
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
          return {
            key: activeKey,
            snapshot: null,
            loaded: true,
            error: null,
            reconnecting: false,
            reconnectAttempt: 0,
            deleted: true,
          }
        }
        const nextSnap = applySlotWatchEvent(base, ev)
        return {
          key: activeKey,
          snapshot: nextSnap,
          loaded: true,
          error: null,
          reconnecting: false,
          reconnectAttempt: 0,
          deleted: false,
        }
      })
    }

    ;(async () => {
      let attempt = 0
      while (alive && !abort.signal.aborted) {
        const startedAt = Date.now()
        try {
          if (watchSlot) {
            for await (const ev of watchSlot(slotId, abort.signal)) {
              if (!alive || abort.signal.aborted) break
              if (Date.now() - startedAt >= HEALTHY_STREAM_RESET_MS) {
                attempt = 0
              }
              applyEvent(ev)
              if (ev.type === "slot_deleted") return
            }
            if (!alive || abort.signal.aborted) return
            // Stream ended normally without deletion: keep existing snapshot without looping.
            setState((prev) =>
              prev.key === activeKey
                ? { ...prev, loaded: true, reconnecting: false, reconnectAttempt: 0 }
                : {
                    key: activeKey,
                    snapshot: null,
                    loaded: true,
                    error: null,
                    reconnecting: false,
                    reconnectAttempt: 0,
                    deleted: false,
                  }
            )
            return
          } else if (getSlot) {
            const snap = await getSlot(slotId)
            if (alive && !abort.signal.aborted) {
              applyEvent({ type: "slot_snapshot", snapshot: snap })
            }
            return
          } else {
            return
          }
        } catch (err) {
          if (!alive || abort.signal.aborted) return
          const msg = err instanceof Error ? err.message : String(err)

          // Older Connector without `watch_slot`: fall back cleanly to one-shot `getSlot`.
          if (watchSlot && getSlot && isMethodNotFound(err)) {
            try {
              const fallback = await getSlot(slotId)
              if (alive && !abort.signal.aborted) {
                applyEvent({ type: "slot_snapshot", snapshot: fallback })
              }
              return
            } catch (getErr) {
              if (!alive || abort.signal.aborted) return
              const getMsg = getErr instanceof Error ? getErr.message : String(getErr)
              setState((prev) => ({
                key: activeKey,
                snapshot: prev.key === activeKey ? prev.snapshot : null,
                loaded: true,
                error: getMsg,
                reconnecting: false,
                reconnectAttempt: 0,
                deleted: false,
              }))
              return
            }
          }

          if (isTerminalStreamError(err) || !watchSlot) {
            setState((prev) => ({
              key: activeKey,
              snapshot: prev.key === activeKey ? prev.snapshot : null,
              loaded: true,
              error: msg,
              reconnecting: false,
              reconnectAttempt: 0,
              deleted: false,
            }))
            return
          }

          // Transient stream failure: preserve last snapshot and auto-reconnect with jittered backoff + wake.
          if (Date.now() - startedAt >= HEALTHY_STREAM_RESET_MS) {
            attempt = 0
          }
          attempt += 1
          setState((prev) => ({
            key: activeKey,
            snapshot: prev.key === activeKey ? prev.snapshot : null,
            loaded: true,
            error: msg,
            reconnecting: true,
            reconnectAttempt: attempt,
            deleted: false,
          }))
          const outcome = await sleepAbortableWithWake(
            jitteredBackoffMs(attempt, 1000, 20_000),
            abort.signal
          )
          if (outcome === "aborted" || !alive) return
          if (outcome === "woken") attempt = 0
        }
      }
    })()

    return () => {
      alive = false
      abort.abort()
    }
  }, [activeKey, getSlot, slotId, watchSlot])

  if (!activeKey) {
    if (preserveWhileDisabled && state.key === slotKey) {
      return {
        snapshot: state.snapshot,
        loaded: state.loaded,
        error: state.error,
        reconnecting: false,
        reconnectAttempt: 0,
        deleted: state.deleted,
      }
    }
    return { snapshot: null, loaded: true, error: null, reconnecting: false, reconnectAttempt: 0, deleted: false }
  }
  if (state.key !== activeKey) {
    return { snapshot: null, loaded: false, error: null, reconnecting: false, reconnectAttempt: 0, deleted: false }
  }
  return {
    snapshot: state.snapshot,
    loaded: state.loaded,
    error: state.error,
    reconnecting: state.reconnecting,
    reconnectAttempt: state.reconnectAttempt,
    deleted: state.deleted,
  }
}
