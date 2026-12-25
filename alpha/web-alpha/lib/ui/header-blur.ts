/**
 * Resolve whether the top progressive `backdrop-filter` blur layers should render.
 * On Desktop, automatically turns off progressive blur while the OS window is unfocused
 * (falling back to the lightweight opacity scrim) to cut background GPU compositing cost.
 */
export function resolveEffectiveHeaderBlur(input: {
  preferenceEnabled: boolean
  isDesktop: boolean
  windowFocused: boolean
}): boolean {
  if (!input.preferenceEnabled) return false
  if (input.isDesktop && !input.windowFocused) return false
  return true
}
