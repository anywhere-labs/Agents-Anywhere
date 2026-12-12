// Static export (`AA_DESKTOP_EXPORT=1` or `AA_MOBILE_EMBED=1`, see `next.config.ts`): dynamic routes are
// pre-rendered once for a placeholder param so Next.js `output: "export"` succeeds cleanly.

export const desktopExport = process.env.NEXT_PUBLIC_AA_DESKTOP_EXPORT === "1"
export const mobileEmbedExport = process.env.NEXT_PUBLIC_AA_MOBILE_EMBED === "1"
export const staticExport = desktopExport || mobileEmbedExport

/** Param value static exports pre-render dynamic routes for. */
export const DESKTOP_EXPORT_PLACEHOLDER = "_"

/** Static params for a dynamic route: the placeholder in static exports, none (all on demand) otherwise. */
export function exportPlaceholderParams<K extends string>(...keys: K[]): Record<K, string>[] {
  if (!staticExport) return []
  return [Object.fromEntries(keys.map((k) => [k, DESKTOP_EXPORT_PLACEHOLDER])) as Record<K, string>]
}
