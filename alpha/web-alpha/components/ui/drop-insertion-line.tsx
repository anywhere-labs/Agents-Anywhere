import { cn } from "@/lib/utils"
import type { DropEdge } from "@/lib/workbench/drag-reorder"

export type DropInsertionPlacement = "flush" | "compact" | "spaced" | "section"

export interface DropInsertionLineProps {
  edge: DropEdge | null
  /** Vertical offset tuned to the parent list's spacing so the line sits cleanly in the gap. */
  placement?: DropInsertionPlacement
  /** Surface behind the hollow leading ring so it cuts cleanly through the bar. */
  surface?: "background" | "sidebar"
  className?: string
}

const EDGE_POSITION: Record<DropInsertionPlacement, Record<DropEdge, string>> = {
  flush: {
    before: "top-0 -translate-y-1/2",
    after: "bottom-0 translate-y-1/2",
  },
  compact: {
    before: "-top-px -translate-y-1/2",
    after: "-bottom-px translate-y-1/2",
  },
  spaced: {
    before: "-top-1 -translate-y-1/2",
    after: "-bottom-1 translate-y-1/2",
  },
  section: {
    before: "top-1 -translate-y-1/2",
    after: "-bottom-1 translate-y-1/2",
  },
}

/**
 * Horizontal insertion marker rendered on the top ("before") or bottom ("after")
 * boundary of a reorderable item during drag-and-drop.
 *
 * The parent item must establish a positioning context (`relative`).
 */
export function DropInsertionLine({
  edge,
  placement = "compact",
  surface = "background",
  className,
}: DropInsertionLineProps) {
  if (!edge) return null
  return (
    <div
      aria-hidden="true"
      data-slot="drop-insertion-line"
      data-edge={edge}
      className={cn(
        "pointer-events-none absolute inset-x-1.5 z-20 flex items-center",
        EDGE_POSITION[placement][edge],
        className
      )}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full border-2 border-primary forced-colors:border-[Highlight]",
          surface === "sidebar" ? "bg-sidebar" : "bg-background"
        )}
      />
      <span className="-ml-px h-0.5 flex-1 rounded-r-full bg-primary forced-colors:bg-[Highlight]" />
    </div>
  )
}
