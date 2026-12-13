// Web-to-Desktop Deep Link Login helpers (`dev.agentsanywhere.desktop.v3://auth/desktop-login`).
//
// Security invariant: the Deep Link carries ONLY the single-use `aaml_` login token (never access or
// refresh tokens). The local Desktop app claims it via `POST /auth/mobile-login/request` and waits
// until the signed-in Web browser tab explicitly clicks "Approve Sign-In".

export const DESKTOP_DEEP_LINK_SCHEME = "dev.agentsanywhere.desktop.v3"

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

export function buildDesktopLoginDeepLink(input: {
  serverUrl: string
  userId: string
  loginToken: string
  userLabel?: string | null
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
  return `${DESKTOP_DEEP_LINK_SCHEME}://auth/desktop-login?${params.toString()}`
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
