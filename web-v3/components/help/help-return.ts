import { useSyncExternalStore } from "react"

const RETURN_KEY = "aa:help-return"

function isSafeInternalPath(path: string | null | undefined): path is string {
  if (!path || !path.startsWith("/") || path.startsWith("//")) return false
  if (path === "/help" || path.startsWith("/help/")) return false
  return true
}

/**
 * Remember the app route the visitor left when opening Help (e.g. `/`, `/sessions/...`, `/sign-in`),
 * so the Help header leads right back there instead of dropping them at a generic destination.
 */
export function rememberHelpReturnPath(path: string) {
  if (typeof window === "undefined") return
  if (!isSafeInternalPath(path)) return
  try {
    window.sessionStorage.setItem(RETURN_KEY, path)
  } catch {
    // Ignore storage quota or restricted-context failures.
  }
}

export function useHelpReturnPath(): string | null {
  const stored = useSyncExternalStore(
    () => () => {},
    () => {
      try {
        return window.sessionStorage.getItem(RETURN_KEY)
      } catch {
        return null
      }
    },
    () => null
  )
  return isSafeInternalPath(stored) ? stored : null
}
