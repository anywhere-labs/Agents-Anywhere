"use client"

// Host policy helpers & SSR-safe React hooks for `aa.native/3` capability restrictions.
// Keeps `lib/mobile-embed/bridge.ts` within its line ceiling and avoids circular imports.

import { useSyncExternalStore } from "react"

import {
  getMobileBridge,
  HOST_CAPABILITY_HIDE_MODEL_CREDENTIALS,
  isModelCredentialsRestricted,
  isNativeMobileBridgeActive,
} from "@/lib/mobile-embed/bridge"

export { HOST_CAPABILITY_HIDE_MODEL_CREDENTIALS, isModelCredentialsRestricted }

function subscribeModelCredentialsPolicy(onStoreChange: () => void): () => void {
  const cleanups: Array<() => void> = []
  if (isNativeMobileBridgeActive()) {
    const bridge = getMobileBridge()
    cleanups.push(bridge.on("hello", onStoreChange))
    cleanups.push(bridge.on("chrome.theme", onStoreChange))
  }
  if (
    typeof MutationObserver !== "undefined" &&
    typeof document !== "undefined" &&
    document.documentElement
  ) {
    const observer = new MutationObserver(onStoreChange)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-aa-hide-model-credentials"],
    })
    cleanups.push(() => observer.disconnect())
  }
  return () => {
    for (const stop of cleanups) stop()
  }
}

/**
 * React hook subscribing to both `<html data-aa-hide-model-credentials="true">` (injected by iOS
 * `WKWebView` at document-start for zero first-frame flash) and runtime `hello` / `chrome.theme`
 * `host_capabilities`. Always returns `false` during SSR (`getServerSnapshot`) for zero hydration mismatch.
 */
export function useModelCredentialsRestricted(): boolean {
  return useSyncExternalStore(
    subscribeModelCredentialsPolicy,
    isModelCredentialsRestricted,
    () => false
  )
}
