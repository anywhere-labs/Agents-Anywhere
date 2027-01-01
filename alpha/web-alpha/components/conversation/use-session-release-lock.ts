"use client"

import { useCallback } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { useStore, type ReadonlyObservableStore, type SessionRuntimeSnapshot } from "@/lib/kernel"
import type { SessionRuntimeContextActions } from "@/lib/state/use-session-runtime"
import type { Control } from "@/lib/types/v3"

export interface SessionReleaseLockController {
  readonly canReleaseLock: boolean
  readonly releaseLockDisabled: boolean
  readonly releasingLock: boolean
  readonly releaseLock: () => void
}

/**
 * Capability-driven controller for the header's "Release conversation" action.
 * Subscribes to `releasingLock` from the session runtime store and dispatches `releaseLock()`.
 */
export function useSessionReleaseLock({
  runtime,
  control,
  transportReadOnly,
  lockedByOtherWriter,
  showError,
}: {
  runtime: {
    readonly store: ReadonlyObservableStore<SessionRuntimeSnapshot>
    readonly actions: Pick<SessionRuntimeContextActions, "releaseLock">
  }
  control: Control | null | undefined
  transportReadOnly: boolean
  lockedByOtherWriter: boolean
  showError: (err: unknown) => void
}): SessionReleaseLockController {
  const { t } = useI18n()
  const releasingLock = useStore(runtime.store, (s) => s.releasingLock)
  const canReleaseLock = Boolean(
    !transportReadOnly && !lockedByOtherWriter && control?.capabilities?.release
  )
  const releaseLockDisabled = Boolean(control?.capabilities?.release_disabled)

  const handleReleaseLock = useCallback(async () => {
    if (!canReleaseLock || releaseLockDisabled || releasingLock) return
    const res = await runtime.actions.releaseLock()
    if (res.status === "ok") toast.success(t("conv.releasedLock"))
    else if (res.status === "busy") toast.error(t("conv.releaseLockWhileRunning"))
    else if (res.status === "error") showError(res.error)
  }, [canReleaseLock, releaseLockDisabled, releasingLock, runtime.actions, showError, t])

  return {
    canReleaseLock,
    releaseLockDisabled,
    releasingLock,
    releaseLock: () => void handleReleaseLock(),
  }
}
