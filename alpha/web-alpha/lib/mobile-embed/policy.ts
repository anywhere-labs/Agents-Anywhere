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
import type { SignInMethod } from "@/lib/types/v3"

export { HOST_CAPABILITY_HIDE_MODEL_CREDENTIALS, isModelCredentialsRestricted }

/**
 * Returns `false` when `hideModelCredentials` is active and the sign-in method collects an API key
 * or any secret text input (used for App Store Guideline 3.1.1 compliance on iOS).
 */
export function isSignInMethodAllowed(
  method: Pick<SignInMethod, "authKind" | "fields">,
  hideModelCredentials: boolean
): boolean {
  if (!hideModelCredentials) return true
  if (method.authKind === "api_key") return false
  if (method.fields?.some((f) => f.input.type === "text" && f.input.secret)) return false
  return true
}

export function filterAllowedSignInMethods<T extends Pick<SignInMethod, "authKind" | "fields">>(
  methods: readonly T[],
  hideModelCredentials: boolean
): T[] {
  return hideModelCredentials ? methods.filter((m) => isSignInMethodAllowed(m, true)) : [...methods]
}

/**
 * Single source of truth for whether an agent exposes a Sign-In / Configure action button.
 * When `hideModelCredentials` is true and `signInMethods` was populated yet filtered down to 0
 * allowed methods (e.g. API-key-only agents), prevents an undifferentiated `authStatus.can_sign_in`
 * from opening a dead-end empty sign-in modal.
 */
export function canShowAgentSignIn(params: {
  signInMethods?: readonly Pick<SignInMethod, "authKind" | "fields">[] | null
  canSignInFromAuthStatus?: boolean
  supportsModelGateway?: boolean
  hideModelCredentials: boolean
}): boolean {
  const raw = params.signInMethods ?? []
  const allowed = filterAllowedSignInMethods(raw, params.hideModelCredentials)
  if (allowed.length > 0) return true
  if (!params.hideModelCredentials && params.supportsModelGateway) return true
  if (params.hideModelCredentials && raw.length > 0) return false
  return Boolean(params.canSignInFromAuthStatus)
}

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
