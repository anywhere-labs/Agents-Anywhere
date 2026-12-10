"use client"

import { CollapsedNavBar } from "@/components/console/collapsed-nav-bar"
import { ConsoleSidebar } from "@/components/console/console-sidebar"
import type { NavGroup } from "@/components/console/nav"
import type { SectionDestination } from "@/components/console/section-switcher"
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"

/**
 * The complete console shell: collapsible sidebar, mobile `CollapsedNavBar`,
 * optional top banner slot, and an instant content stage.
 */
export function ConsoleShell({
  sectionKey,
  brandName,
  badge,
  home,
  homeLabel,
  openNavigationLabel,
  switchLabel,
  destinations,
  nav,
  footer,
  banner,
  children,
}: {
  sectionKey: string
  brandName?: string
  badge?: string
  home: string
  homeLabel?: string
  openNavigationLabel?: string
  switchLabel?: string
  destinations?: readonly SectionDestination[]
  nav: readonly NavGroup[]
  footer?: React.ReactNode
  banner?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <SidebarProvider>
      <ConsoleSidebar
        sectionKey={sectionKey}
        brandName={brandName}
        badge={badge}
        home={home}
        homeLabel={homeLabel}
        switchLabel={switchLabel}
        destinations={destinations}
        nav={nav}
        footer={footer}
      />
      <SidebarInset className="relative min-w-0">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col pt-14 md:pt-0">
          {banner}
          <div className="min-w-0 flex-1">{children}</div>
        </div>
        {/* Render drag strip & overlay bar after the scroll body so scrolled content never masks -webkit-app-region: drag in Electron. */}
        <div
          aria-hidden="true"
          className="desktop-top-drag-strip absolute inset-x-0 top-0 z-20 h-14"
        />
        <CollapsedNavBar
          overlay
          brandName={brandName}
          openLabel={openNavigationLabel}
        />
      </SidebarInset>
    </SidebarProvider>
  )
}
