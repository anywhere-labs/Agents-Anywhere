// Centralized release-channel identity for `web-v3`.
//
// In `alpha/web-alpha/`, only `DEFAULT_WEB_CHANNEL` flips to `"alpha"`; all other modules
// derive channel behavior, default cloud endpoints, and desktop deep-link schemes from here.

export type AppChannel = "release" | "alpha"

export const DEFAULT_WEB_CHANNEL: "release" | "alpha" = "alpha"
export const RELEASE_CLOUD_SERVER_URL = "https://v3.agents-anywhere.com/api/control"
export const DEFAULT_CLOUD_SERVER_URL = "https://alpha.agents-anywhere.com/api/control"
export const ALPHA_CLOUD_SERVER_URL = "https://alpha.agents-anywhere.com/api/control"
export const RELEASE_DESKTOP_DEEP_LINK_SCHEME = "dev.agentsanywhere.desktop.v3"
export const DEFAULT_DESKTOP_DEEP_LINK_SCHEME = "dev.agentsanywhere.desktop.v3.alpha"
export const ALPHA_DESKTOP_DEEP_LINK_SCHEME = "dev.agentsanywhere.desktop.v3.alpha"

function normalizeChannel(raw: string | null | undefined): AppChannel | null {
  const cleaned = (raw ?? "").trim().toLowerCase()
  if (cleaned === "alpha") return "alpha"
  if (cleaned === "release") return "release"
  return null
}

function isAlphaHostname(hostname: string | null | undefined): boolean {
  const cleaned = (hostname ?? "").trim().toLowerCase()
  if (!cleaned) return false
  return cleaned === "alpha.agents-anywhere.com" || cleaned.startsWith("alpha.")
}

export function extractHostnameFromUrl(raw: string | null | undefined): string | undefined {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return undefined
  try {
    return new URL(trimmed).hostname.toLowerCase() || undefined
  } catch {
    return undefined
  }
}

export function resolveAppChannel(opts?: {
  envChannel?: string | null
  hostname?: string | null
  desktopChannel?: string | null
  serverChannel?: string | null
}): "release" | "alpha" {
  if (
    normalizeChannel(opts?.desktopChannel) === "alpha" ||
    normalizeChannel(opts?.envChannel) === "alpha" ||
    normalizeChannel(opts?.serverChannel) === "alpha" ||
    DEFAULT_WEB_CHANNEL === "alpha" ||
    isAlphaHostname(opts?.hostname)
  ) {
    return "alpha"
  }
  return "release"
}

export function resolveDesktopDeepLinkScheme(opts?: {
  desktopScheme?: string | null
  channel?: "release" | "alpha" | null
}): string {
  const explicit = (opts?.desktopScheme ?? "")
    .trim()
    .replace(/:\/\/.*$/, "")
    .replace(/:+$/, "")
  if (explicit) return explicit
  const channel = opts?.channel ?? DEFAULT_WEB_CHANNEL
  return channel === "alpha" ? ALPHA_DESKTOP_DEEP_LINK_SCHEME : RELEASE_DESKTOP_DEEP_LINK_SCHEME
}

export function resolveDefaultCloudServerUrl(opts?: {
  envUrl?: string | null
  channel?: "release" | "alpha" | null
}): string {
  const explicit = (opts?.envUrl ?? "").trim().replace(/\/+$/, "")
  if (explicit) return explicit
  const channel = opts?.channel ?? DEFAULT_WEB_CHANNEL
  return channel === "alpha" ? ALPHA_CLOUD_SERVER_URL : RELEASE_CLOUD_SERVER_URL
}

export function resolveClientAppChannel(opts?: {
  serverUrl?: string | null
  serverChannel?: AppChannel | null
  desktopChannel?: string | null
  channelOverride?: AppChannel
}): AppChannel {
  if (opts?.channelOverride) return opts.channelOverride
  const desktopChannel =
    opts?.desktopChannel ??
    (typeof window !== "undefined"
      ? (window as { aaDesktop?: { channel?: string } }).aaDesktop?.channel
      : undefined)
  const browserHostname = typeof window !== "undefined" ? window.location.hostname : undefined
  const serverHostname = extractHostnameFromUrl(opts?.serverUrl)
  if (
    resolveAppChannel({
      envChannel: process.env.NEXT_PUBLIC_AA_CHANNEL,
      hostname: browserHostname,
      desktopChannel,
      serverChannel: opts?.serverChannel,
    }) === "alpha"
  ) {
    return "alpha"
  }
  if (serverHostname && resolveAppChannel({ hostname: serverHostname }) === "alpha") {
    return "alpha"
  }
  return "release"
}
