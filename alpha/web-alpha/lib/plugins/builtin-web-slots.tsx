"use client"

/**
 * Built-in full-workbench static slot registrations (shared across Web & Desktop builds;
 * excluded from `AA_MOBILE_EMBED=1`).
 *
 * Every registered drill pane and top-nav item is completely self-contained with declarative
 * routing metadata (`matchRoute` / `isAvailable`) and zero render-callback adapters.
 */

import { SidebarAdminDrillPane } from "@/components/workbench/sidebar-admin-pane"
import { SidebarDeviceDrillPane } from "@/components/workbench/sidebar-device-pane"
import {
  SidebarDriveTopItem,
  SidebarMobileConnectTopItem,
  SidebarNewChatTopItem,
  SidebarOrchesTopItem,
} from "@/components/workbench/sidebar-nav-top-items"
import { SidebarOrchesDrillPane } from "@/components/workbench/sidebar-orches-pane"
import { getDefaultSlotRegistry, type SlotRegistry } from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "./builtin-sidepanel-slots"

export function registerBuiltinWebSlots(registry: SlotRegistry): void {
  registerBuiltinSidePanelSlots(registry)

  // 1. Left Sidebar drill-down panes (declarative route matching & availability)
  registry.register(
    {
      name: "sidebar.drill.pane",
      key: "admin",
      order: 10,
      meta: {
        matchRoute: ({ pathname }) =>
          pathname === "/admin" || pathname.startsWith("/admin/") ? { kind: "admin" } : null,
        isAvailable: (_target, { isAdmin, onAdminRoute }) => isAdmin || onAdminRoute,
      },
    },
    SidebarAdminDrillPane,
  )
  registry.register(
    {
      name: "sidebar.drill.pane",
      key: "orches",
      order: 20,
      meta: {
        matchRoute: ({ pathname, orchesAssistantEnabled, assistantPrimary }) => {
          const isOrches =
            pathname === "/orches" || pathname.startsWith("/orches/") || pathname === "/assistant"
          return orchesAssistantEnabled && !assistantPrimary && isOrches ? { kind: "orches" } : null
        },
        isAvailable: (_target, { orchesAssistantEnabled, assistantPrimary }) =>
          orchesAssistantEnabled && !assistantPrimary,
      },
    },
    SidebarOrchesDrillPane,
  )
  registry.register(
    {
      name: "sidebar.drill.pane",
      key: "device",
      order: 30,
      meta: {
        matchRoute: ({ pathname, prevTarget, assistantPrimary, devices, isIsolatedDrill }) => {
          const m = /^\/(?:sessions|devices)\/([^/]+)/.exec(pathname)
          const devId = m ? decodeURIComponent(m[1]) : null
          if (assistantPrimary) {
            return devId
              ? { kind: "device", id: devId }
              : prevTarget?.kind === "device"
                ? prevTarget
                : null
          }
          if (devId) {
            const routeDev = devices.find((d) => d.id === devId)
            return !routeDev || isIsolatedDrill(routeDev) ? { kind: "device", id: devId } : null
          }
          if (pathname === "/new") {
            return prevTarget?.kind === "device" ? prevTarget : null
          }
          return null
        },
        isAvailable: (target, { devices, assistantPrimary, isIsolatedDrill }) => {
          if (!target.id) return false
          const dev = devices.find((d) => d.id === target.id)
          if (!dev) return false
          return assistantPrimary || isIsolatedDrill(dev)
        },
      },
    },
    SidebarDeviceDrillPane,
  )

  // 2. Left Sidebar top navigation actions (open list ordered by `order`)
  registry.register(
    { name: "sidebar.nav.top", id: "new-conversation", order: 10 },
    SidebarNewChatTopItem,
  )
  registry.register({ name: "sidebar.nav.top", id: "orches", order: 20 }, SidebarOrchesTopItem)
  registry.register({ name: "sidebar.nav.top", id: "drive", order: 30 }, SidebarDriveTopItem)
  registry.register(
    { name: "sidebar.nav.top", id: "mobile-connect", order: 40 },
    SidebarMobileConnectTopItem,
  )
}

let defaultWebSlotsRegistered = false

export function ensureDefaultWebSlots(): void {
  if (defaultWebSlotsRegistered) return
  defaultWebSlotsRegistered = true
  registerBuiltinWebSlots(getDefaultSlotRegistry())
}
