const OFFICIAL_CLOUD_HOSTS = new Set(["v3.agents-anywhere.com", "agents-anywhere.com"])

/**
 * Returns true when `serverUrl` points to an official HTTPS `agents-anywhere.com` service
 * (or is empty, which defaults to the official cloud control plane).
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
 * Formats `aa-connector login` or `orches login` cleanly for human copy/paste:
 * - Official cloud server (`https://v3.agents-anywhere.com/api/control` or bare origin) omits `--server`.
 * - Self-hosted servers strip `/api/control` so humans copy `--server https://my.host`.
 */
export function formatCliLoginCommand(
  binary: "aa-connector" | "orches",
  serverUrl?: string | null
): string {
  const trimmed = (serverUrl ?? "").trim()
  if (!trimmed) return `${binary} login`
  const cleaned = trimmed.replace(/\/api\/control\/?$/i, "").replace(/\/+$/, "")
  try {
    const parsed = new URL(cleaned)
    const isRoot = parsed.pathname === "" || parsed.pathname === "/"
    if (isRoot && OFFICIAL_CLOUD_HOSTS.has(parsed.hostname.toLowerCase())) {
      return `${binary} login`
    }
  } catch {
    // Keep cleaned string when non-URL value is passed
  }
  return `${binary} login --server ${cleaned}`
}
