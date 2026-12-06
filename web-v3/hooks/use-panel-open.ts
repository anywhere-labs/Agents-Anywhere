"use client"

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react"

export interface UsePanelOpenOptions {
  /** Default when neither localStorage nor `fallbackOpen` has a saved value. */
  initial?: boolean
  /** Authoritative fallback (e.g. saved with a session on the device) when no local entry is stored yet. */
  fallbackOpen?: boolean | null
  onChange?: (open: boolean) => void
}

const listeners = new Set<() => void>()

function emitChange() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  const onStorage = () => listener()
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage)
  }
  return () => {
    listeners.delete(listener)
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage)
    }
  }
}

export function readStoredPanelOpen(key: string): boolean | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === "true") return true
    if (raw === "false") return false
    return null
  } catch {
    return null
  }
}

export function writeStoredPanelOpen(key: string, open: boolean | null) {
  if (typeof window === "undefined") return
  try {
    if (open === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, String(open))
  } catch {
    // Private mode or storage quota: fall back to in-memory state.
  }
  emitChange()
}

export function resolvePanelOpen(
  stored: boolean | null,
  fallbackOpen?: boolean | null,
  initial = false
): boolean {
  if (stored !== null) return stored
  if (typeof fallbackOpen === "boolean") return fallbackOpen
  return initial
}

/**
 * Per-key persisted panel open state (e.g. per conversation). Reacts synchronously to `key` changes,
 * avoids SSR hydration mismatches, and falls back to `fallbackOpen` when no local override exists yet.
 */
export function usePanelOpen(key: string, options?: UsePanelOpenOptions) {
  const keyRef = useRef(key)
  const optionsRef = useRef(options)
  useEffect(() => {
    keyRef.current = key
    optionsRef.current = options
  }, [key, options])

  const stored = useSyncExternalStore(
    subscribe,
    () => readStoredPanelOpen(key),
    () => null
  )

  const open = resolvePanelOpen(stored, options?.fallbackOpen, options?.initial ?? false)

  const setOpen = useCallback((next: boolean) => {
    writeStoredPanelOpen(keyRef.current, next)
    optionsRef.current?.onChange?.(next)
  }, [])

  return [open, setOpen] as const
}
