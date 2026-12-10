"use client"

// Compile-time alias target for `@/lib/state/assistant-context` under `AA_MOBILE_EMBED=1`.
// `AgentModels` calls `useOptionalAssistant()`, which returns `null` when Orches is absent.
// Keeping this stub prevents Turbopack from pulling QuickJS-WASM or Pi-Agent-Core into `out-mobile/`.

export const DRAFT_RUN_ID = "__draft__"

export function useOptionalAssistant(): null {
  return null
}

export function useAssistant(): never {
  throw new Error("Orches assistant is not enabled in the mobile embed bundle")
}
