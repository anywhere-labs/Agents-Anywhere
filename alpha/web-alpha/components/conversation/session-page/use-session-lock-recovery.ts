"use client"

/**
 * Locked-session writer takeover and provider-mismatch continuation hook for `SessionWorkspacePage`.
 * Owns single-flight silent reload polling while a session is locked by another local writer
 * (pausing when the tab is hidden), manual takeover retries, and continuing with an available provider.
 */
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { isSessionLockedByOtherWriter, LOCKED_SESSION_POLL_INTERVAL_MS } from "@/lib/aap/session-lock"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { TimelineStore } from "@/lib/timeline/store"
import type { TunnelDevice } from "@/lib/workbench/device-info"
import { sessionHref } from "@/lib/workbench/tree"

export interface UseSessionLockRecoveryParams {
  deviceId: string
  sessionId: string
  agentName: string
  cwd?: string
  tunnelManager: DeviceTunnelManager | null
  tunnelDevice: TunnelDevice | null
  store: TimelineStore
  transportReadOnly: boolean
  lockedByOtherWriter: boolean
  activeSessionRef: React.RefObject<string>
  showError: (err: unknown) => void
}

export interface UseSessionLockRecoveryResult {
  continueWithProvider: (providerId: string, providerName: string) => Promise<void>
  continuingWithProvider: boolean
  pollLockedSession: (manual: boolean) => Promise<void>
  retryingTakeover: boolean
}

export function useSessionLockRecovery({
  deviceId,
  sessionId,
  agentName,
  cwd,
  tunnelManager,
  tunnelDevice,
  store,
  transportReadOnly,
  lockedByOtherWriter,
  activeSessionRef,
  showError,
}: UseSessionLockRecoveryParams): UseSessionLockRecoveryResult {
  const router = useRouter()
  const { t } = useI18n()
  const { prependLocalSession, refreshSessions } = useWorkbench()

  const takeoverInflightRef = useRef<Promise<void> | null>(null)
  const [retryingTakeoverSessionId, setRetryingTakeoverSessionId] = useState<string | null>(null)
  const retryingTakeover = retryingTakeoverSessionId === sessionId
  const [continuingProviderSessionId, setContinuingProviderSessionId] = useState<string | null>(null)
  const continuingWithProvider = continuingProviderSessionId === sessionId

  const continueWithProvider = useCallback(
    async (providerId: string, providerName: string) => {
      if (!tunnelManager || !tunnelDevice || transportReadOnly || continuingProviderSessionId === sessionId) return
      const targetSessionId = sessionId
      setContinuingProviderSessionId(targetSessionId)
      try {
        const res = await tunnelManager.runSessionAction(
          tunnelDevice,
          targetSessionId,
          "continue_with_provider",
          providerId
        )
        if (activeSessionRef.current !== targetSessionId) return
        if (res.created_session) {
          const created = res.created_session
          const nowIso = new Date().toISOString()
          prependLocalSession({
            id: created.id,
            title: created.title,
            agent: created.agent,
            device_id: deviceId,
            cwd: created.cwd || cwd || "",
            state: "idle",
            unread: false,
            pinned: false,
            ...(created.sort_key ? { sort_key: created.sort_key } : {}),
            updated_at: created.updated_at && created.updated_at > nowIso ? created.updated_at : nowIso,
          })
          toast.success(t("conv.continuedWithProvider", { provider: providerName }))
          void refreshSessions(deviceId)
          router.push(sessionHref(deviceId, created.id))
        }
      } catch (err) {
        if (activeSessionRef.current !== targetSessionId) return
        showError(err)
      } finally {
        setContinuingProviderSessionId((prev) => (prev === targetSessionId ? null : prev))
      }
    },
    [
      activeSessionRef,
      continuingProviderSessionId,
      cwd,
      deviceId,
      prependLocalSession,
      refreshSessions,
      router,
      sessionId,
      showError,
      t,
      transportReadOnly,
      tunnelDevice,
      tunnelManager,
    ]
  )

  const pollLockedSession = useCallback(
    async (manual: boolean) => {
      if (!tunnelManager || !tunnelDevice || transportReadOnly) return
      if (takeoverInflightRef.current) {
        if (manual) await takeoverInflightRef.current
        return
      }
      const targetSessionId = sessionId
      if (manual) setRetryingTakeoverSessionId(targetSessionId)
      const task = (async () => {
        try {
          const res = await tunnelManager.reloadSession(tunnelDevice, targetSessionId, { silent: true })
          if (activeSessionRef.current !== targetSessionId) return
          if (res.session) {
            store.apply({ type: "session", session: res.session })
          }
          const stillLocked = res.session ? isSessionLockedByOtherWriter(res.session.capabilities) : true
          if (!stillLocked) {
            void refreshSessions(deviceId)
            toast.success(t("conv.takeoverSucceeded"))
          } else if (manual) {
            toast.message(t("conv.takeoverStillLocked", { agent: agentName || "Agent" }))
          }
        } catch (err) {
          if (activeSessionRef.current !== targetSessionId) return
          if (manual) showError(err)
        } finally {
          if (manual) {
            setRetryingTakeoverSessionId((prev) => (prev === targetSessionId ? null : prev))
          }
        }
      })()
      takeoverInflightRef.current = task
      try {
        await task
      } finally {
        if (takeoverInflightRef.current === task) takeoverInflightRef.current = null
      }
    },
    [
      activeSessionRef,
      agentName,
      deviceId,
      refreshSessions,
      sessionId,
      showError,
      store,
      t,
      transportReadOnly,
      tunnelDevice,
      tunnelManager,
    ]
  )

  useEffect(() => {
    if (!lockedByOtherWriter || transportReadOnly || !tunnelManager || !tunnelDevice) return
    let cancelled = false
    let timer: number | null = null

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
    }

    const schedule = () => {
      clearTimer()
      if (cancelled || document.visibilityState !== "visible") return
      timer = window.setTimeout(() => {
        timer = null
        if (cancelled || document.visibilityState !== "visible") return
        void pollLockedSession(false).finally(() => {
          if (!cancelled) schedule()
        })
      }, LOCKED_SESSION_POLL_INTERVAL_MS)
    }

    const onVisibilityChange = () => {
      if (cancelled) return
      if (document.visibilityState === "visible") {
        clearTimer()
        void pollLockedSession(false).finally(() => {
          if (!cancelled) schedule()
        })
      } else {
        clearTimer()
      }
    }

    schedule()
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      cancelled = true
      clearTimer()
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [lockedByOtherWriter, pollLockedSession, transportReadOnly, tunnelDevice, tunnelManager])

  return {
    continueWithProvider,
    continuingWithProvider,
    pollLockedSession,
    retryingTakeover,
  }
}
