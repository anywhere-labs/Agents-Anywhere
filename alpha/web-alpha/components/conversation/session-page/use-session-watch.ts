"use client"

/**
 * Live session stream lifecycle hook for `SessionWorkspacePage`.
 * Owns `threadMemory` scope reset/release, `tunnelManager.watchSession` reconnect loop with
 * backoff/wake, terminal vs retryable error classification, unread mark-read sync, and the
 * 600ms fallback summary refresh when live watch metadata diverges from the sidebar summary.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"

import { threadMemory } from "@/components/conversation/virtual"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { SleepOutcome } from "@/lib/platform/network-wake"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { TimelineStore } from "@/lib/timeline/store"
import type { Control, SessionSummary, WatchEvent } from "@/lib/types/v3"
import type { TunnelDevice } from "@/lib/workbench/device-info"

import { classifyWatchError, type SessionConnectError } from "./types"

const HEALTHY_WATCH_RESET_MS = 10_000

export interface UseSessionWatchParams {
  deviceId: string
  sessionId: string
  paired: boolean
  offline: boolean
  tunnelDevice: TunnelDevice | null
  tunnelManager: DeviceTunnelManager | null
  store: TimelineStore
  onEvent: (ev: WatchEvent) => void
  waitForRetry: (attempt: number, signal: AbortSignal) => Promise<SleepOutcome>
  summary: SessionSummary | null
  liveState?: Control["state"]
  liveTitle?: string
  liveBlockingCount: number
  title: string
}

export interface UseSessionWatchResult {
  connectError: SessionConnectError | null
  connecting: boolean
  setConnecting: (connecting: boolean) => void
  reconnecting: boolean
  reconnectAttempt: number
  retryNonce: number
  bumpRetryNonce: () => void
}

export function useSessionWatch({
  deviceId,
  sessionId,
  paired,
  offline,
  tunnelDevice,
  tunnelManager,
  store,
  onEvent,
  waitForRetry,
  summary,
  liveState,
  liveTitle,
  liveBlockingCount,
  title,
}: UseSessionWatchParams): UseSessionWatchResult {
  const { patchLocalSessionMeta, refreshSessions } = useWorkbench()
  const [connectError, setConnectError] = useState<SessionConnectError | null>(null)
  const [connecting, setConnecting] = useState(true)
  const [reconnecting, setReconnecting] = useState(false)
  const [reconnectAttempt, setReconnectAttempt] = useState(0)
  const [retryNonce, setRetryNonce] = useState(0)

  const bumpRetryNonce = useCallback(() => {
    setRetryNonce((n) => n + 1)
  }, [])

  // Keep latest injected callbacks in refs so inline arrows from the caller never restart the watch loop.
  const onEventRef = useRef(onEvent)
  const waitForRetryRef = useRef(waitForRetry)
  useLayoutEffect(() => {
    onEventRef.current = onEvent
    waitForRetryRef.current = waitForRetry
  }, [onEvent, waitForRetry])

  // Reset remembered turn/block heights synchronously in `useLayoutEffect` scoped to the new
  // session so departing turns' unmount snapshots can never pollute the incoming session.
  // Passive cleanup releases memory ONLY if this session still owns `activeScope` (PathKeyed-safe).
  useLayoutEffect(() => {
    threadMemory.reset(`${deviceId}:${sessionId}`)
    return () => {
      store.reset()
    }
  }, [deviceId, sessionId, store])

  useEffect(() => {
    const scope = `${deviceId}:${sessionId}`
    return () => {
      threadMemory.releaseScope(scope)
    }
  }, [deviceId, sessionId])

  // Live watch over the device tunnel (normal or Noise_IK E2EE). A dropped stream is watched again with backoff
  // (the protocol is snapshot-then-replace, so a re-watch is the whole reconnect); pairing problems stop it.
  useEffect(() => {
    const abort = new AbortController()
    ;(async () => {
      await Promise.resolve()
      if (abort.signal.aborted) return
      setConnectError(null)
      setReconnecting(false)
      setReconnectAttempt(0)
      if (!tunnelManager) {
        setConnecting(true)
        return
      }
      if (!tunnelDevice || tunnelDevice.presence === "offline") {
        setConnecting(false)
        return
      }
      setConnecting(true)
      let attempt = 0
      let everConnected = false
      while (!abort.signal.aborted) {
        const streamStartedAt = Date.now()
        try {
          if (attempt > 0 || everConnected) {
            setReconnecting(true)
          }
          let connected = false
          for await (const ev of tunnelManager.watchSession(tunnelDevice, sessionId, abort.signal)) {
            if (abort.signal.aborted) break
            everConnected = true
            if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
              attempt = 0
            }
            if (!connected) {
              connected = true
              setConnecting(false)
              setReconnecting(false)
              setReconnectAttempt(0)
              setConnectError(null)
            }
            onEventRef.current(ev)
          }
          store.flush()
        } catch (err) {
          store.flush()
          if (abort.signal.aborted) return
          setConnecting(false)
          const classified = classifyWatchError(err)
          if (classified.terminal) {
            setReconnecting(false)
            setReconnectAttempt(0)
            setConnectError(classified)
            return
          }
          setConnectError(classified)
        }
        if (abort.signal.aborted) return
        setReconnecting(true)
        if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
          attempt = 0
        }
        attempt++
        setReconnectAttempt(attempt)
        const outcome = await waitForRetryRef.current(attempt, abort.signal)
        if (outcome === "aborted") return
        if (outcome === "woken") {
          attempt = 0
          setReconnectAttempt(0)
        }
      }
    })()
    return () => {
      abort.abort()
      store.cancelBatch()
    }
  }, [paired, retryNonce, sessionId, store, tunnelDevice, tunnelManager])

  // Mark unread sessions as read on Connector once opened while online.
  const markedReadRef = useRef<string | null>(null)
  useEffect(() => {
    const key = `${deviceId}:${sessionId}`
    if (!summary?.unread || !tunnelManager || !tunnelDevice || offline) return
    if (markedReadRef.current === key) return
    markedReadRef.current = key
    patchLocalSessionMeta(deviceId, sessionId, { unread: false })
    void tunnelManager
      .markSessionRead(tunnelDevice, sessionId, false)
      .catch(() => {
        if (markedReadRef.current === key) markedReadRef.current = null
        void refreshSessions(deviceId)
      })
  }, [deviceId, offline, patchLocalSessionMeta, refreshSessions, sessionId, summary?.unread, tunnelDevice, tunnelManager])

  // Fall back to a single-device refresh only if `watch_sessions` hasn't caught up after 600ms.
  const summaryState = summary?.state
  const summaryTitle = summary?.title
  const summarySyncRef = useRef<{ state?: string; title?: string; hasSummary: boolean }>({
    state: summaryState,
    title: summaryTitle,
    hasSummary: Boolean(summary),
  })
  useEffect(() => {
    summarySyncRef.current = { state: summaryState, title: summaryTitle, hasSummary: Boolean(summary) }
  }, [summary, summaryState, summaryTitle])

  useEffect(() => {
    if (!liveState) return
    const effectiveLiveState = liveBlockingCount > 0 ? "waiting" : liveState
    if (
      summary &&
      effectiveLiveState === summaryState &&
      (!liveTitle || title === summaryTitle)
    ) {
      return
    }
    const timer = window.setTimeout(() => {
      const latest = summarySyncRef.current
      if (
        latest.hasSummary &&
        effectiveLiveState === latest.state &&
        (!liveTitle || title === latest.title)
      ) {
        return
      }
      void refreshSessions(deviceId)
    }, 600)
    return () => window.clearTimeout(timer)
  }, [deviceId, liveBlockingCount, liveState, liveTitle, refreshSessions, summary, summaryState, summaryTitle, title])

  return {
    connectError,
    connecting,
    setConnecting,
    reconnecting,
    reconnectAttempt,
    retryNonce,
    bumpRetryNonce,
  }
}
