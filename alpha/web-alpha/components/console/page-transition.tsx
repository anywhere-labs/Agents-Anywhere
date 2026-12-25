import { ChevronRight } from "lucide-react"

/** Transition type constants kept for call-site compatibility (page switches are instant). */
export const NAV_FORWARD = "nav-forward"
export const NAV_BACK = "nav-back"
export const NAV_STILL = "nav-still"

/** Pass-through container (page transitions disabled for instant, flicker-free route switching). */
export function PageTransition({
  children,
}: {
  arrival?: "fade" | "rise" | "enter"
  children: React.ReactNode
}) {
  return <>{children}</>
}

function defaultNavLevel(path: string) {
  if (path === "/admin" || path.startsWith("/admin/")) return 2
  if (path.startsWith("/org/")) return 1
  return 0
}

export function sectionTransitionTypes(
  pathname: string,
  href: string,
  getLevel: (path: string) => number = defaultNavLevel
) {
  const from = getLevel(pathname)
  const to = getLevel(href)
  if (from === to) return []
  return [to > from ? NAV_FORWARD : NAV_BACK]
}

export function ForwardIndicator() {
  return <ChevronRight aria-hidden className="-ml-1 text-muted-foreground" />
}
