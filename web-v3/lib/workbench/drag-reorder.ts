export type DropEdge = "before" | "after"

export interface DropTarget {
  key: string
  edge: DropEdge
}

/**
 * Determine whether the pointer sits in the upper ("before") or lower ("after")
 * half of a reorderable item's bounding box.
 */
export function computeDropEdge(
  clientY: number,
  rect: { top: number; height: number }
): DropEdge {
  if (rect.height <= 0) return "before"
  return clientY < rect.top + rect.height / 2 ? "before" : "after"
}

/**
 * Convert a (fromIndex, hoverIndex, edge) drag gesture within a contiguous
 * reorderable partition into the final destination index expected by
 * `moveProject` / `moveSession` (remove `fromIndex`, then insert at `targetIndex`).
 *
 * Returns `null` when dropping at that edge would be a no-op (dropping on self,
 * dropping "before" the next item, or dropping "after" the previous item).
 */
export function resolveDropTargetIndex(
  fromIndex: number,
  hoverIndex: number,
  edge: DropEdge
): number | null {
  if (fromIndex < 0 || hoverIndex < 0) return null
  if (fromIndex === hoverIndex) return null
  const rawSlot = edge === "before" ? hoverIndex : hoverIndex + 1
  const targetIndex = rawSlot > fromIndex ? rawSlot - 1 : rawSlot
  if (targetIndex === fromIndex) return null
  return targetIndex
}

/**
 * True when a `dragleave` event actually exited `currentTarget` rather than
 * moving onto a descendant element (prevents insertion-line flicker).
 */
export function isLeavingDragContainer(
  currentTarget: EventTarget & { contains?: (node: Node | null) => boolean },
  relatedTarget: EventTarget | null
): boolean {
  if (!relatedTarget || typeof currentTarget.contains !== "function") return true
  if (typeof Node !== "undefined" && !(relatedTarget instanceof Node)) return true
  return !currentTarget.contains(relatedTarget as Node)
}
