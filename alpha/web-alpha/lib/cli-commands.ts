import { resolveAppChannel, type AppChannel } from "@/lib/channel"

const OFFICIAL_CLOUD_HOSTS = new Set(["v3.agents-anywhere.com", "agents-anywhere.com"])
const ALPHA_CLOUD_HOSTS = new Set(["alpha.agents-anywhere.com"])

/**
 * Returns true when `serverUrl` points to an official HTTPS `agents-anywhere.com` service
 * (including `alpha.agents-anywhere.com`), or is empty (defaults to the official cloud control plane).
 */
export function isOfficialCloudServer(serverUrl?: string | null, origin?: string): boolean {
  const trimmed = (serverUrl ?? "").trim()
  if (!trimmed) return true
  try {
    const parsed = trimmed.startsWith("/") && origin ? new URL(trimmed, origin) : new URL(trimmed)
    if (parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase()
    return host === "agents-anywhere.com" || host.endsWith(".agents-anywhere.com")
  } catch {
    return false
  }
}

/**
 * Formats `anywhere-cli login` or `orches login` cleanly for human copy/paste:
 * - Official release cloud (`https://v3.agents-anywhere.com/api/control` or bare origin) omits `--server`.
 * - Alpha channel or official Alpha cloud (`https://alpha.agents-anywhere.com`) uses `--alpha` cleanly.
 * - Self-hosted servers strip `/api/control` so humans copy `--server https://my.host` (with `--alpha` when in Alpha channel).
 */
export function formatCliLoginCommand(
  binary: "anywhere-cli" | "orches",
  serverUrl?: string | null,
  opts?: { channel?: AppChannel }
): string {
  const channel =
    opts?.channel ??
    resolveAppChannel({
      envChannel: process.env.NEXT_PUBLIC_AA_CHANNEL,
      hostname: typeof window !== "undefined" ? window.location.hostname : undefined,
    })
  const trimmed = (serverUrl ?? "").trim()
  if (!trimmed) {
    return channel === "alpha" ? `${binary} login --alpha` : `${binary} login`
  }
  const cleaned = trimmed.replace(/\/api\/control\/?$/i, "").replace(/\/+$/, "")
  try {
    const parsed = new URL(cleaned)
    const isRoot = parsed.pathname === "" || parsed.pathname === "/"
    const host = parsed.hostname.toLowerCase()
    if (parsed.protocol === "https:" && !parsed.port && isRoot && ALPHA_CLOUD_HOSTS.has(host)) {
      return `${binary} login --alpha`
    }
    if (channel !== "alpha" && isRoot && OFFICIAL_CLOUD_HOSTS.has(host)) {
      return `${binary} login`
    }
  } catch {
    // Keep cleaned string when non-URL value is passed
  }
  return channel === "alpha"
    ? `${binary} login --alpha --server ${cleaned}`
    : `${binary} login --server ${cleaned}`
}
