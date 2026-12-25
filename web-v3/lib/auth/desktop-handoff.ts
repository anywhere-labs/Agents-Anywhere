// Web-to-Desktop Deep Link Login helpers (`<desktop-scheme>://auth/desktop-login`).
//
// Security invariant: the Deep Link carries ONLY the single-use `aaml_` login token (never access or
// refresh tokens). The local Desktop app claims it via `POST /auth/mobile-login/request` and waits
// until the signed-in Web browser tab explicitly clicks "Approve Sign-In".

import {
  extractHostnameFromUrl,
  resolveAppChannel,
  resolveDesktopDeepLinkScheme,
  type AppChannel,
} from "@/lib/channel"
import { getDesktopBridge } from "@/lib/platform/desktop"

export const DESKTOP_DEEP_LINK_SCHEME = resolveDesktopDeepLinkScheme()

export interface DesktopLoginHandoffParams {
  serverUrl: string
  userId: string
  loginToken: string
  userLabel: string | null
}

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

export function normalizeServerUrlForCompare(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return ""
  return trimmed.replace(/\/+$/u, "").toLowerCase()
}

export function extractServerOrigin(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    if (parsed.username || parsed.password) return null
    return parsed.origin
  } catch {
    return null
  }
}

/**
 * Returns true iff `serverUrl` shares the exact `http(s)` origin of the built-in official
 * control server URL (so `https://v3.agents-anywhere.com` and
 * `https://v3.agents-anywhere.com/api/control` both match cleanly, while any other host,
 * scheme, or port is treated as unofficial).
 */
export function isOfficialControlServer(
  serverUrl: string | null | undefined,
  officialControlUrl: string | null | undefined
): boolean {
  const targetOrigin = extractServerOrigin(serverUrl)
  const officialOrigin = extractServerOrigin(officialControlUrl)
  if (!targetOrigin || !officialOrigin) return false
  return targetOrigin === officialOrigin
}

export type DesktopLoginHandoffDecision =
  | "same_account"
  | "upgrade_same_account"
  | "confirm_switch"
  | "confirm_login"

/**
 * Classifies an incoming external `/auth/desktop-login` deep link.
 *
 * Security invariant: EVERY external launch requires explicit confirmation in Desktop
 * (`confirm_login` or `confirm_switch`), EXCEPT when Desktop is already signed in to the exact
 * same `userId` and normalized `serverUrl` (either already `full` -> `same_account`, or
 * CLI `device`-tier -> `upgrade_same_account`).
 */
export function classifyDesktopLoginHandoff(input: {
  parsed: Pick<DesktopLoginHandoffParams, "serverUrl" | "userId">
  status: {
    logged_in: boolean
    user?: { id: string } | null
    server_url?: string | null
  }
  authAccessLevel?: string | null
}): DesktopLoginHandoffDecision {
  const { parsed, status, authAccessLevel } = input
  if (status.logged_in && status.user) {
    const sameUser = status.user.id === parsed.userId
    const sameServer =
      normalizeServerUrlForCompare(status.server_url) ===
      normalizeServerUrlForCompare(parsed.serverUrl)
    if (sameUser && sameServer) {
      return authAccessLevel === "full" ? "same_account" : "upgrade_same_account"
    }
    return "confirm_switch"
  }
  return "confirm_login"
}

export function buildDesktopLoginDeepLink(input: {
  serverUrl: string
  userId: string
  loginToken: string
  userLabel?: string | null
  channel?: AppChannel
  desktopScheme?: string
}): string {
  const serverUrl = input.serverUrl.trim().replace(/\/+$/u, "")
  const userId = input.userId.trim()
  const loginToken = input.loginToken.trim()
  if (!isHttpUrl(serverUrl)) {
    throw new Error("serverUrl must be an http(s) URL")
  }
  if (!userId || userId.length > 128) {
    throw new Error("userId is required")
  }
  if (loginToken.length < 20 || loginToken.length > 256) {
    throw new Error("loginToken must be between 20 and 256 characters")
  }
  const params = new URLSearchParams()
  params.set("server", serverUrl)
  params.set("user_id", userId)
  params.set("token", loginToken)
  const label = input.userLabel?.trim()
  if (label) {
    params.set("label", label.slice(0, 128))
  }
  const bridge = getDesktopBridge()
  const browserHost = typeof window !== "undefined" ? window.location.hostname : undefined
  const serverHost = extractHostnameFromUrl(serverUrl)
  const resolvedChannel =
    input.channel ??
    resolveAppChannel({
      envChannel: process.env.NEXT_PUBLIC_AA_CHANNEL,
      hostname:
        browserHost && browserHost.toLowerCase().startsWith("alpha.")
          ? browserHost
          : (serverHost ?? browserHost),
      desktopChannel: bridge?.channel,
    })
  const scheme = resolveDesktopDeepLinkScheme({
    desktopScheme: input.desktopScheme ?? bridge?.deepLinkScheme,
    channel: resolvedChannel,
  })
  return `${scheme}://auth/desktop-login?${params.toString()}`
}

export function parseDesktopLoginParams(
  params: Pick<URLSearchParams, "get">
): DesktopLoginHandoffParams | null {
  const serverUrl = (params.get("server") ?? "").trim().replace(/\/+$/u, "")
  const userId = (params.get("user_id") ?? "").trim()
  const loginToken = (params.get("token") ?? "").trim()
  const rawLabel = (params.get("label") ?? "").trim()

  if (!isHttpUrl(serverUrl)) return null
  if (!userId || userId.length > 128) return null
  if (loginToken.length < 20 || loginToken.length > 256) return null

  return {
    serverUrl,
    userId,
    loginToken,
    userLabel: rawLabel ? rawLabel.slice(0, 128) : null,
  }
}

/**
 * Triggers a custom desktop protocol URL without navigating away from or unloading the current SPA tab.
 */
export function triggerCustomProtocolUrl(url: string): void {
  if (typeof document === "undefined") return
  const link = document.createElement("a")
  link.href = url
  link.rel = "noopener"
  link.style.display = "none"
  document.body.appendChild(link)
  link.click()
  link.remove()
}
