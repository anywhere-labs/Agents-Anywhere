"use client"

import type * as React from "react"
import { PanelLeftIcon } from "lucide-react"

import { BrandWordmark } from "@/components/brand-wordmark"
import { Button } from "@/components/ui/button"
import { GlassPillGroup } from "@/components/ui/glass-pill"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { useSidebar } from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"

/**
 * The top bar shown on narrow screens while the sidebar is folded away.
 * The sidebar trigger sits in its own frosted glass pill; the brand wordmark
 * sits beside it with no hover or selected highlight.
 */
export function CollapsedNavBar({
  brand,
  brandName,
  openLabel = "Open navigation",
  actions,
  overlay = false,
  className,
}: {
  brand?: React.ReactNode
  brandName?: string
  openLabel?: string
  actions?: React.ReactNode
  /** Float over scrolling content with a progressive gradient blur behind the bar. */
  overlay?: boolean
  className?: string
}) {
  const { toggleSidebar } = useSidebar()

  return (
    <header
      data-slot="collapsed-nav-bar"
      className={cn(
        "pt-[env(safe-area-inset-top,0px)] max-md:touch-none md:hidden",
        overlay ? "pointer-events-none absolute inset-x-0 top-0 z-30" : "relative z-30 shrink-0",
        className
      )}
    >
      {overlay && <ProgressiveBlur direction="top" />}
      <div className="desktop-drag desktop-mac-collapsed-clearance desktop-win-header-end pointer-events-auto relative flex h-14 items-center gap-2 px-3">
        <GlassPillGroup aria-label={openLabel} className="desktop-no-drag">
          <Button
            variant="ghost"
            size="icon-sm"
            data-sidebar="trigger"
            aria-label={openLabel}
            onClick={toggleSidebar}
          >
            <PanelLeftIcon className="size-4" />
          </Button>
        </GlassPillGroup>
        <div className="min-w-0 flex-1 pl-0.5">
          {brand ?? <BrandWordmark size="sm" name={brandName} />}
        </div>
        {actions && <div className="desktop-no-drag shrink-0">{actions}</div>}
      </div>
    </header>
  )
}
