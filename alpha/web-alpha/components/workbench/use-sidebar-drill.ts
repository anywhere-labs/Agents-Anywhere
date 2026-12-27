"use client"

import { useCallback, useState } from "react"
import { useSlotEntries, useSlotRegistry } from "@/lib/kernel"
import type { SidebarDrillRouteContext, SidebarDrillTarget } from "@/lib/plugins/slot-contracts"

// Retain the outgoing pane for the sidebar slide. An explicit Back stays on the home
// pane until navigation or a change to the route's presentation preference.
export function useSidebarDrill(context: Omit<SidebarDrillRouteContext, "prevTarget">) {
  const registry = useSlotRegistry()
  const entries = useSlotEntries("sidebar.drill.pane")
  const { pathname, groupsDrill } = context
  const match = (prevTarget: SidebarDrillTarget | null) => {
    for (const entry of entries) {
      const target = entry.meta.matchRoute({ ...context, prevTarget })
      if (target) return target
    }
    return null
  }
  const [drill, setDrill] = useState(() => {
    const target = match(null)
    return { target, retained: target, pathname, groupsDrill }
  })
  if (drill.pathname !== pathname || drill.groupsDrill !== groupsDrill) {
    const target = match(drill.target)
    setDrill({ target, retained: target ?? drill.retained, pathname, groupsDrill })
  }

  const valid = (target: SidebarDrillTarget | null) => {
    if (!target) return null
    const entry = registry.getKeyed("sidebar.drill.pane", target.kind)
    return entry?.meta.isAvailable(target, { ...context, prevTarget: target }) ? target : null
  }
  const openDrill = useCallback((target: SidebarDrillTarget | null) => {
    setDrill((prev) => ({ ...prev, target, retained: target ?? prev.retained }))
  }, [])
  const activeTarget = valid(drill.target)
  return { openDrill, activeTarget, renderedTarget: activeTarget ?? valid(drill.retained) }
}
