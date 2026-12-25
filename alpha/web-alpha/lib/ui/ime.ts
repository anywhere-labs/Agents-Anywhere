// Single source of truth for IME-safe keyboard handling across inputs, textareas, and forms.
// Uses Strategy 1 (isComposing || keyCode === 229) to cover Chrome, Firefox, Electron, and Safari
// (WebKit bug 165004 where compositionend fires before the confirming Enter keydown).
import type * as React from "react"

type KeyEventLike =
  | KeyboardEvent
  | React.KeyboardEvent
  | { nativeEvent?: KeyboardEvent; isComposing?: boolean; keyCode?: number }

export function isImeComposing(event: KeyEventLike): boolean {
  const native =
    "nativeEvent" in event && event.nativeEvent ? event.nativeEvent : (event as KeyboardEvent)
  return Boolean(native.isComposing || native.keyCode === 229)
}

/**
 * Guard a custom `onKeyDown` inside a `<form>` so confirming an IME candidate with Enter
 * neither triggers custom handling nor leaks into implicit form submission.
 * Returns `true` when the caller should return early.
 */
export function guardImeFormEnter(event: React.KeyboardEvent): boolean {
  if (!isImeComposing(event)) return false
  if (event.key === "Enter") {
    event.preventDefault()
  }
  return true
}
