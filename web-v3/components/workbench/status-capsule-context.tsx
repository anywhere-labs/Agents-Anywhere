"use client"

// Scoped registry for floating StatusCapsule notices.
// - WorkbenchShell wraps the main pane in `<StatusCapsuleScope>` so GlobalStatusCapsule merges
//   workbench-level connectivity notices with active page notices (Device, New Conversation, Orches, Admin)
//   into a single centered floating pill without overlapping.
// - SidePanel wraps its body in a nested `<StatusCapsuleScope>` + `<ScopedStatusCapsule>` so side-panel
//   notices float cleanly beneath the panel tab strip without interfering with the conversation column.
import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"

import { StatusCapsule, type StatusCapsuleItem } from "@/components/workbench/status-capsule"

const DEFAULT_PRIORITY = 50

interface SourceEntry {
  priority: number
  order: number
  signature: string
  items: StatusCapsuleItem[]
}

function itemPriorityRank(item: StatusCapsuleItem): number {
  if (item.icon === "offline") return 40
  if (item.icon === "reconnecting") return 35
  if (item.tone === "danger" || item.icon === "danger") return 30
  if (item.tone === "warning" || item.icon === "warning") return 20
  if (item.icon === "approval") return 15
  if (item.tone === "info") return 10
  return 0
}

export function statusCapsuleItemsSignature(items: readonly StatusCapsuleItem[]): string {
  if (items.length === 0) return ""
  return items
    .map((item) =>
      [
        item.id,
        item.tone,
        item.icon ?? "",
        item.label,
        item.badge ?? "",
        item.detail ?? "",
        item.technicalDetail ?? "",
        item.action?.label ?? "",
        item.action?.loading ? "1" : "0",
        item.secondaryAction?.label ?? "",
        item.secondaryAction?.loading ? "1" : "0",
        item.directAction ? "1" : "0",
      ].join("\u001f")
    )
    .join("\u001e")
}

export class StatusCapsuleRegistry {
  private entries = new Map<string, SourceEntry>()
  private listeners = new Set<() => void>()
  private snapshot: StatusCapsuleItem[] = []
  private nextOrder = 0

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): StatusCapsuleItem[] => this.snapshot

  set(sourceId: string, items: StatusCapsuleItem[], priority = DEFAULT_PRIORITY): void {
    if (items.length === 0) {
      this.remove(sourceId)
      return
    }
    const signature = statusCapsuleItemsSignature(items)
    const prev = this.entries.get(sourceId)
    if (prev && prev.signature === signature && prev.priority === priority) {
      // Refresh callbacks in place without churning subscribers or triggering re-renders.
      prev.items = items
      return
    }
    this.entries.set(sourceId, {
      priority,
      order: prev ? prev.order : ++this.nextOrder,
      signature,
      items,
    })
    this.rebuild()
  }

  remove(sourceId: string): void {
    if (!this.entries.delete(sourceId)) return
    this.rebuild()
  }

  private rebuild(): void {
    const flattened: Array<{
      sourceId: string
      item: StatusCapsuleItem
      priority: number
      rank: number
      order: number
      idx: number
    }> = []
    for (const [sourceId, entry] of this.entries.entries()) {
      entry.items.forEach((item, idx) => {
        flattened.push({
          sourceId,
          item,
          priority: entry.priority,
          rank: itemPriorityRank(item),
          order: entry.order,
          idx,
        })
      })
    }
    flattened.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority
      if (b.rank !== a.rank) return b.rank - a.rank
      if (a.order !== b.order) return a.order - b.order
      return a.idx - b.idx
    })
    const seen = new Set<string>()
    const next: StatusCapsuleItem[] = []
    for (const row of flattened) {
      if (seen.has(row.item.id)) continue
      seen.add(row.item.id)
      const { sourceId, idx, item } = row
      next.push({
        ...item,
        ...(item.directAction
          ? { directAction: () => this.entries.get(sourceId)?.items[idx]?.directAction?.() }
          : {}),
        ...(item.action
          ? {
              action: {
                ...item.action,
                onClick: () => this.entries.get(sourceId)?.items[idx]?.action?.onClick(),
              },
            }
          : {}),
        ...(item.secondaryAction
          ? {
              secondaryAction: {
                ...item.secondaryAction,
                onClick: () => this.entries.get(sourceId)?.items[idx]?.secondaryAction?.onClick(),
              },
            }
          : {}),
      })
    }
    this.snapshot = next
    for (const l of this.listeners) l()
  }
}

const EMPTY_ITEMS: StatusCapsuleItem[] = []
const NOOP_SUBSCRIBE = () => () => {}

const StatusCapsuleContext = createContext<StatusCapsuleRegistry | null>(null)

export function StatusCapsuleScope({ children }: { children: ReactNode }) {
  const [registry] = useState(() => new StatusCapsuleRegistry())
  return <StatusCapsuleContext.Provider value={registry}>{children}</StatusCapsuleContext.Provider>
}

/**
 * Publish one or more notices to the nearest `<StatusCapsuleScope>`.
 * Returns `true` when a scope is mounted (so callers can hide redundant inline fallbacks),
 * or `false` when rendered standalone outside any scope (e.g. inside a modal or unit test).
 */
export function useStatusCapsuleNotice(
  sourceId: string,
  items: StatusCapsuleItem[],
  priority = DEFAULT_PRIORITY
): boolean {
  const registry = useContext(StatusCapsuleContext)
  useEffect(() => {
    if (!registry) return
    registry.set(sourceId, items, priority)
  })

  useEffect(() => {
    if (!registry) return
    return () => {
      registry.remove(sourceId)
    }
  }, [registry, sourceId])

  return registry !== null
}

export function useStatusCapsuleItems(): StatusCapsuleItem[] {
  const registry = useContext(StatusCapsuleContext)
  return useSyncExternalStore(
    registry ? registry.subscribe : NOOP_SUBSCRIBE,
    registry ? registry.getSnapshot : () => EMPTY_ITEMS,
    () => EMPTY_ITEMS
  )
}

export function ScopedStatusCapsule({ className }: { className?: string }) {
  const items = useStatusCapsuleItems()
  if (items.length === 0) return null
  return <StatusCapsule items={items} className={className} />
}
