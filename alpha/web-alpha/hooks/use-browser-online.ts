"use client"

import { useEffect, useSyncExternalStore } from "react"

import { emitNetworkWake } from "@/lib/platform/network-wake"

function subscribe(callback: () => void): () => void {
  if (typeof window === "undefined") return () => undefined
  window.addEventListener("online", callback)
  window.addEventListener("offline", callback)
  return () => {
    window.removeEventListener("online", callback)
    window.removeEventListener("offline", callback)
  }
}

function getSnapshot(): boolean {
  if (typeof navigator === "undefined") return true
  return navigator.onLine !== false
}

function getServerSnapshot(): boolean {
  return true
}

/** Reactive wrapper around `navigator.onLine` (SSR-safe). */
export function useBrowserOnline(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}

/**
 * Emits `NETWORK_WAKE_EVENT` when a mobile/desktop tab returns from BFCache (`pageshow`),
 * returns to foreground (`visibilitychange`), or regains network (`online`).
 */
export function useForegroundWake(onWake?: () => void): void {
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return
    const trigger = () => {
      emitNetworkWake()
      onWake?.()
    }
    const onVisibility = () => {
      if (document.visibilityState === "visible") trigger()
    }
    const onPageShow = (ev: PageTransitionEvent) => {
      if (ev.persisted) trigger()
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pageshow", onPageShow)
    window.addEventListener("online", trigger)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pageshow", onPageShow)
      window.removeEventListener("online", trigger)
    }
  }, [onWake])
}
