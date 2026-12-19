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

/**
 * Reorder a visible slice (`visibleKeys`) by moving `fromIndex` to `toIndex`
 * while keeping any previously saved keys in `savedOrder` that are not currently
 * visible (e.g. offline/filtered devices) anchored in their existing relative positions.
 */
export function reorderVisibleKeys(
  savedOrder: readonly string[] | undefined,
  visibleKeys: readonly string[],
  fromIndex: number,
  toIndex: number
): string[] | null {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visibleKeys.length ||
    toIndex >= visibleKeys.length
  ) {
    return null
  }
  const movedKey = visibleKeys[fromIndex]!
  const nextVisible = [...visibleKeys]
  nextVisible.splice(fromIndex, 1)
  nextVisible.splice(toIndex, 0, movedKey)

  if (!savedOrder || savedOrder.length === 0) {
    return nextVisible
  }

  const visibleSet = new Set(visibleKeys)
  const hasHidden = savedOrder.some((k) => !visibleSet.has(k))
  if (!hasHidden) {
    return nextVisible
  }

  const baseline: string[] = []
  const seen = new Set<string>()
  for (const k of savedOrder) {
    if (!seen.has(k)) {
      seen.add(k)
      baseline.push(k)
    }
  }
  for (const k of visibleKeys) {
    if (!seen.has(k)) {
      seen.add(k)
      baseline.push(k)
    }
  }

  const withoutMoved = baseline.filter((k) => k !== movedKey)
  const nextNeighbor = nextVisible[toIndex + 1]
  const prevNeighbor = toIndex > 0 ? nextVisible[toIndex - 1] : undefined
  let insertAt: number
  if (nextNeighbor !== undefined) {
    insertAt = withoutMoved.indexOf(nextNeighbor)
    if (insertAt < 0) insertAt = withoutMoved.length
  } else if (prevNeighbor !== undefined) {
    const prevIdx = withoutMoved.indexOf(prevNeighbor)
    insertAt = prevIdx >= 0 ? prevIdx + 1 : withoutMoved.length
  } else {
    insertAt = 0
  }
  withoutMoved.splice(insertAt, 0, movedKey)
  return withoutMoved
}
