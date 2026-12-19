"use client"

// Lightweight invisible monitor mounted inside `WorkbenchShell` to:
//   1. Keep the client telemetry reporter synchronized with Desktop Connector / Web preference & server URL.
//   2. Emit the deduped `client.active` heartbeat (once per session / 6h).
//   3. Report unhandled window errors using allowlisted module + error_code categories only (never message text).

import { useEffect, useSyncExternalStore } from "react"

import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import {
  classifyErrorCode,
  configureClientTelemetry,
  inferClientErrorModule,
  readWebTelemetryEnabled,
  resolveEffectiveTelemetryEnabled,
  subscribeWebTelemetryEnabled,
  trackClientActive,
  trackClientError,
} from "@/lib/telemetry/client-telemetry"

const getWebEnabledServerSnapshot = () => true

export function ClientTelemetryMonitor() {
  const { activeAccount, desktopState, preferences } = useWorkbench()
  const desktop = isDesktopApp()
  const webEnabled = useSyncExternalStore(
    subscribeWebTelemetryEnabled,
    () => readWebTelemetryEnabled(),
    getWebEnabledServerSnapshot
  )

  const serverUrl =
    activeAccount?.serverUrl ??
    desktopState?.status?.server_url ??
    preferences.defaultServerUrl ??
    null
  const telemetryEnabledFlag = desktopState?.status?.telemetry_enabled
  const telemetryEnvDisabledFlag = desktopState?.status?.telemetry_env_disabled

  const enabled = resolveEffectiveTelemetryEnabled({
    isDesktop: desktop,
    desktopStatus: desktop
      ? {
          telemetry_enabled: telemetryEnabledFlag,
          telemetry_env_disabled: telemetryEnvDisabledFlag,
        }
      : null,
    webEnabled,
  })

  useEffect(() => {
    configureClientTelemetry({
      serverUrl,
      enabled,
      platform: desktop ? "desktop" : "web",
    })
    if (enabled && serverUrl) {
      trackClientActive()
    }
  }, [desktop, enabled, serverUrl])

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return
    const onError = (event: ErrorEvent) => {
      const err = event.error
      const code = classifyErrorCode(err)
      trackClientError(
        inferClientErrorModule(err),
        code === "unknown" ? "unhandled_exception" : code
      )
    }
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason
      const code = classifyErrorCode(reason)
      trackClientError(
        inferClientErrorModule(reason),
        code === "unknown" ? "unhandled_exception" : code
      )
    }
    window.addEventListener("error", onError)
    window.addEventListener("unhandledrejection", onUnhandledRejection)
    return () => {
      window.removeEventListener("error", onError)
      window.removeEventListener("unhandledrejection", onUnhandledRejection)
    }
  }, [enabled])

  return null
}
