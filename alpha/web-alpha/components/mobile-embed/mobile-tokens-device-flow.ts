// RFC 8628 server-proxied Tokens Anywhere Device Authorization runner for `AA_MOBILE_EMBED=1`.
// Drives `POST /assistant/tokens/device/start` + `POST /assistant/tokens/device/poll` over
// `control-http.ts` (`http.request` bridge) and opens `verification_uri_complete` via native
// `nav.open_link` (SFSafariViewController on iOS, Chrome Custom Tabs on Android, system browser on HarmonyOS).

import {
  ControlApiError,
  pollAssistantTokensDevice,
  startAssistantTokensDevice,
} from "@/lib/api/control-http"
import { createHostProvidersClient } from "@/lib/api/host-http-client"
import type { HostHttpService } from "@/lib/kernel"
import {
  DEFAULT_DEVICE_CLIENT_ID,
  launchTokensAuthorize,
  loadAccountTokens,
} from "@/lib/providers/tokens"
import type { TokensDeviceFlowState } from "@/lib/state/account-providers-context"
import type { AssistantTokensView } from "@/lib/types/v3"

/**
 * Wall-clock-safe sleep for RFC 8628 device polling inside mobile WebViews.
 * Re-arms if `setTimeout` fires early relative to `targetAtMs`, and wakes immediately when the
 * WebView returns to foreground (`visibilitychange` / `focus`) after OS background throttling.
 */
export function sleepUntilPollOrWake(
  targetAtMs: number,
  expiresAtMs: number,
  signal: AbortSignal,
  nowFn: () => number = Date.now
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  const wakeDeadline = Math.min(targetAtMs, expiresAtMs)
  if (nowFn() >= wakeDeadline) return Promise.resolve(true)

  return new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let settled = false

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      signal.removeEventListener("abort", onAbort)
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onForeground)
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onForeground)
      }
    }

    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(ok)
    }

    const onAbort = () => finish(false)

    const arm = () => {
      if (settled || signal.aborted) return
      const now = nowFn()
      if (now >= wakeDeadline) {
        finish(true)
        return
      }
      if (timer !== null) {
        clearTimeout(timer)
      }
      timer = setTimeout(() => {
        timer = null
        arm()
      }, Math.max(10, wakeDeadline - now))
    }

    const onForeground = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      arm()
    }

    signal.addEventListener("abort", onAbort, { once: true })
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onForeground)
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onForeground)
    }
    arm()
  })
}

export type MobileTokensDeviceOutcome =
  | { kind: "approved"; tokens: AssistantTokensView }
  | { kind: "denied" }
  | { kind: "expired" }
  | { kind: "server_upgrade_required" }
  | { kind: "error"; message: string }
  | { kind: "aborted" }

export interface RunMobileTokensDeviceFlowOptions {
  /** Preferred host-agnostic control HTTP service (`useHostHttp()`). */
  hostHttp?: HostHttpService
  /** Legacy fallback for standalone callers/tests without a mounted `HostHttpService`. */
  serverUrl?: string
  tokensUrl: string
  clientId?: string
  signal: AbortSignal
  /** Legacy fallback paired with `serverUrl` when `hostHttp` is not supplied. */
  getFreshAccessToken?: () => Promise<string>
  onStateChange: (state: TokensDeviceFlowState | null) => void
  openAuthorizeUrl?: (url: string) => Promise<void>
  sleepFn?: (targetAtMs: number, expiresAtMs: number, signal: AbortSignal) => Promise<boolean>
  nowFn?: () => number
}

export async function runMobileTokensDeviceFlow(
  opts: RunMobileTokensDeviceFlowOptions
): Promise<MobileTokensDeviceOutcome> {
  const {
    hostHttp,
    serverUrl = "/api/control",
    signal,
    getFreshAccessToken,
    onStateChange,
    openAuthorizeUrl = launchTokensAuthorize,
    sleepFn = sleepUntilPollOrWake,
    nowFn = Date.now,
  } = opts
  const providersClient = hostHttp ? createHostProvidersClient(hostHttp) : null
  const requestedUrl = opts.tokensUrl.trim()

  onStateChange({
    tokensUrl: requestedUrl,
    clientId: opts.clientId?.trim() || DEFAULT_DEVICE_CLIENT_ID,
    userCode: "",
    verificationUri: "",
    verificationUriComplete: "",
    expiresAt: nowFn() + 600_000,
    status: "starting",
  })

  let session
  try {
    if (providersClient) {
      session = await providersClient.startTokensDevice(
        { tokens_url: requestedUrl || null },
        signal
      )
    } else {
      const token = await (getFreshAccessToken ? getFreshAccessToken() : Promise.resolve(""))
      session = await startAssistantTokensDevice(
        serverUrl,
        token,
        { tokens_url: requestedUrl || null },
        signal
      )
    }
  } catch (err) {
    if (signal.aborted) return { kind: "aborted" }
    onStateChange(null)
    if (err instanceof ControlApiError && (err.status === 404 || err.status === 405)) {
      return { kind: "server_upgrade_required" }
    }
    return { kind: "error", message: err instanceof Error ? err.message : String(err) }
  }

  if (signal.aborted) return { kind: "aborted" }
  const expiresAt = nowFn() + Math.max(30, session.expires_in) * 1000
  let intervalSec = Math.max(1, session.interval || 3)

  const waitingState: TokensDeviceFlowState = {
    tokensUrl: session.tokens_url,
    clientId: session.client_id,
    userCode: session.user_code,
    verificationUri: session.verification_uri,
    verificationUriComplete: session.verification_uri_complete,
    expiresAt,
    status: "waiting",
  }
  onStateChange(waitingState)

  // Open the verification page with user_code prefilled via native Safari / Chrome Custom Tabs.
  void openAuthorizeUrl(session.verification_uri_complete).catch(() => undefined)

  let lastPollAt = nowFn()
  try {
    while (!signal.aborted) {
      if (nowFn() >= expiresAt) {
        onStateChange(null)
        return { kind: "expired" }
      }
      const nextPollAt = lastPollAt + intervalSec * 1000
      const woke = await sleepFn(nextPollAt, expiresAt, signal)
      if (!woke || signal.aborted) return { kind: "aborted" }
      if (nowFn() >= expiresAt) {
        onStateChange(null)
        return { kind: "expired" }
      }

      let pollRes
      try {
        if (providersClient) {
          pollRes = await providersClient.pollTokensDevice(
            {
              tokens_url: session.tokens_url,
              device_code: session.device_code,
              interval: intervalSec,
            },
            signal
          )
        } else {
          const freshToken = await (getFreshAccessToken ? getFreshAccessToken() : Promise.resolve(""))
          pollRes = await pollAssistantTokensDevice(
            serverUrl,
            freshToken,
            {
              tokens_url: session.tokens_url,
              device_code: session.device_code,
              interval: intervalSec,
            },
            signal
          )
        }
        lastPollAt = nowFn()
      } catch (err) {
        if (signal.aborted) return { kind: "aborted" }
        lastPollAt = nowFn()
        if (err instanceof ControlApiError) {
          if (err.status === 404 || err.status === 405) {
            onStateChange(null)
            return { kind: "server_upgrade_required" }
          }
          if (err.status === 401 || err.status === 403 || err.status === 409 || err.status === 422) {
            onStateChange(null)
            return { kind: "error", message: err.message }
          }
        }
        // Tolerate brief transient network / upstream blips until code expires.
        intervalSec = Math.min(30, intervalSec + 2)
        continue
      }

      if (pollRes.status === "pending") {
        if (typeof pollRes.interval === "number" && pollRes.interval >= 1) {
          intervalSec = pollRes.interval
        }
        continue
      }
      if (pollRes.status === "denied") {
        onStateChange(null)
        return { kind: "denied" }
      }
      if (pollRes.status === "expired") {
        onStateChange(null)
        return { kind: "expired" }
      }

      // Approved! `server-v3` has already exchanged the managed key and encrypted/persisted it.
      onStateChange({ ...waitingState, status: "exchanging" })
      const connectedView =
        pollRes.tokens ??
        (providersClient
          ? await providersClient.fetchTokens(signal)
          : await loadAccountTokens(
              serverUrl,
              await (getFreshAccessToken ? getFreshAccessToken() : Promise.resolve(""))
            ))
      if (signal.aborted) return { kind: "aborted" }

      onStateChange(null)
      return { kind: "approved", tokens: connectedView }
    }
    return { kind: "aborted" }
  } catch (err) {
    if (signal.aborted) return { kind: "aborted" }
    onStateChange(null)
    return { kind: "error", message: err instanceof Error ? err.message : String(err) }
  }
}
