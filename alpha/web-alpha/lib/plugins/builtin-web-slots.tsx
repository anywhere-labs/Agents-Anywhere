"use client"

/**
 * Built-in full-workbench static slot registrations (shared across Web & Desktop builds;
 * excluded from `AA_MOBILE_EMBED=1`).
 */

import { SidebarAdminDrillPane } from "@/components/workbench/sidebar-admin-pane"
import { getDefaultSlotRegistry, type SlotRegistry } from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "./builtin-sidepanel-slots"
import type { SidebarDrillPaneSlotProps } from "./slot-contracts"

function OrchesDrillPaneAdapter({ renderOrchesDetail }: SidebarDrillPaneSlotProps) {
  return <>{renderOrchesDetail()}</>
}

function DeviceDrillPaneAdapter({ target, renderDeviceDetail }: SidebarDrillPaneSlotProps) {
  if (target.kind !== "device") return null
  return <>{renderDeviceDetail(target.id)}</>
}

export function registerBuiltinWebSlots(registry: SlotRegistry): void {
  registerBuiltinSidePanelSlots(registry)

  registry.register({ name: "sidebar.drill.pane", key: "admin", order: 10 }, SidebarAdminDrillPane)
  registry.register({ name: "sidebar.drill.pane", key: "orches", order: 20 }, OrchesDrillPaneAdapter)
  registry.register({ name: "sidebar.drill.pane", key: "device", order: 30 }, DeviceDrillPaneAdapter)
}

let defaultWebSlotsRegistered = false

export function ensureDefaultWebSlots(): void {
  if (defaultWebSlotsRegistered) return
  defaultWebSlotsRegistered = true
  registerBuiltinWebSlots(getDefaultSlotRegistry())
}
