// Files opened from a conversation, so its new-tab page can list them again. Browser-local (per account key in
// localStorage) and per conversation: the layout saved on the device keeps the open tabs, this keeps what was
// opened recently even after its tab was closed.

const MAX_RECENT_FILES = 8

const storageKey = (deviceId: string, sessionId: string) => `aa-v3.recent-files.${deviceId}.${sessionId}`

export interface RecentFile {
  path: string
  at: number
}

export function readRecentFiles(deviceId: string, sessionId: string): RecentFile[] {
  if (typeof window === "undefined") return []
  try {
    const raw = window.localStorage.getItem(storageKey(deviceId, sessionId))
    const parsed = raw ? (JSON.parse(raw) as unknown) : null
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (v): v is RecentFile => Boolean(v) && typeof (v as RecentFile).path === "string" && (v as RecentFile).path !== ""
      )
      .slice(0, MAX_RECENT_FILES)
  } catch {
    return []
  }
}

export function pushRecentFile(deviceId: string, sessionId: string, path: string): void {
  if (typeof window === "undefined" || !path) return
  const rest = readRecentFiles(deviceId, sessionId).filter((f) => f.path !== path)
  const next = [{ path, at: Date.now() }, ...rest].slice(0, MAX_RECENT_FILES)
  try {
    window.localStorage.setItem(storageKey(deviceId, sessionId), JSON.stringify(next))
  } catch {
    // Quota or a disabled storage: the list is a convenience, not state that must survive.
  }
}
