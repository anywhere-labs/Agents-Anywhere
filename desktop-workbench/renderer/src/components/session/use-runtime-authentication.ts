"use client"
import * as React from "react"
import { dashboardApi } from "@/features/dashboard/api"
import { runtimeFailureOf, type RuntimeFailure } from "@/lib/runtime-error-text"
import type { RuntimeAuthenticationView } from "@/features/dashboard/types"

/**
 * Runs the Agent's own sign-in command on the device and follows its progress.
 *
 * The command opens the browser on that device, so this only starts it, polls
 * until the authorization lands, then lets the caller retry what failed.
 */
export function useRuntimeAuthentication(
  token: string | undefined,
  connectorId: string | null | undefined,
  runtimeId: string | null | undefined,
  onSignedIn?: () => void,
) {
  const [authentication, setAuthentication] = React.useState<RuntimeAuthenticationView | null>(null)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<RuntimeFailure>()
  const signedIn = React.useRef(onSignedIn)
  signedIn.current = onSignedIn

  const target = connectorId && runtimeId ? `${connectorId}\u0000${runtimeId}` : null
  React.useEffect(() => {
    setAuthentication(null); setError(undefined); setPending(false)
  }, [target])

  const start = React.useCallback(async () => {
    if (!token || !connectorId || !runtimeId) return
    setPending(true); setError(undefined)
    try {
      const value = await dashboardApi.startConnectorRuntimeAuthentication(token, connectorId, runtimeId)
      setAuthentication(value.authentication)
    } catch (reason) {
      setError(runtimeFailureOf(reason))
    } finally {
      setPending(false)
    }
  }, [token, connectorId, runtimeId])

  React.useEffect(() => {
    if (!token || !connectorId || !runtimeId) return
    if (authentication?.state !== "waiting") return
    let closed = false, querying = false
    const timer = window.setInterval(async () => {
      if (querying) return
      querying = true
      try {
        const value = await dashboardApi.getConnectorRuntimeAuthentication(token, connectorId, runtimeId)
        if (closed) return
        setAuthentication(value.authentication)
        if (value.authentication?.state === "done") signedIn.current?.()
        if (value.authentication?.state === "failed") setError({ message: value.authentication.message ?? undefined })
      } catch (reason) {
        if (!closed) setError(runtimeFailureOf(reason))
      } finally {
        querying = false
      }
    }, 2000)
    return () => { closed = true; window.clearInterval(timer) }
  }, [token, connectorId, runtimeId, authentication?.state])

  return { authentication, pending, error, start, reset: () => { setAuthentication(null); setError(undefined) } }
}
