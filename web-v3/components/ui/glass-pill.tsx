"use client"

// iOS / macOS Liquid Glass pill chrome for grouped toolbar actions (sidebar reopen, header actions, side-panel controls)
// and floating scroll controls. Uses concentric circular geometry: 32px (`size-8`) inner buttons + 2px padding + 1px border
// = 38px capsule (`r = 19px`), matching `h-14` (56px) headers centered at y = 28px.
import type * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Shared translucent frosted glass pill surface (light: airy crystal white with soft elevation + top specular rim;
 * dark: smoked glass matching `FLOATING_SURFACE` with crisp hairline edge).
 */
export const GLASS_PILL_SURFACE =
  "border border-border/90 bg-popover/78 text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.04),0_4px_14px_-4px_rgb(0_0_0/0.12),inset_0_1px_0_rgb(255_255_255/0.85)] backdrop-blur-xl backdrop-saturate-180 dark:border-border/65 dark:bg-popover/72 dark:shadow-[0_1px_2px_rgb(0_0_0/0.4),0_6px_18px_-6px_rgb(0_0_0/0.8),inset_0_1px_0_rgb(255_255_255/0.045)]"

/**
 * Wraps one or more `size="icon-sm"` toolbar buttons inside a unified iOS-style frosted glass capsule.
 * Single-button groups naturally collapse into a 38×38 circular pill; multi-button groups share one capsule
 * with translucent per-button hover/pressed states and concentric circular hit targets.
 */
export function GlassPillGroup({
  className,
  role = "group",
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="glass-pill-group"
      role={role}
      className={cn(
        "desktop-no-drag inline-flex h-[38px] shrink-0 items-center gap-0.5 rounded-full p-0.5",
        GLASS_PILL_SURFACE,
        "[&_[data-slot=button]]:rounded-full [&_[data-slot=button]]:text-foreground/80 [&_[data-slot=button]]:transition-[background-color,color,transform] [&_[data-slot=button]]:duration-150 [&_[data-slot=button]]:hover:bg-foreground/[0.06] [&_[data-slot=button]]:hover:text-foreground [&_[data-slot=button]]:active:not-aria-[haspopup]:translate-y-0 [&_[data-slot=button]]:active:not-aria-[haspopup]:scale-[0.95] [&_[data-slot=button]]:aria-expanded:bg-foreground/[0.09] [&_[data-slot=button]]:aria-expanded:text-foreground [&_[data-slot=button]]:aria-pressed:bg-foreground/[0.09] [&_[data-slot=button]]:aria-pressed:text-foreground dark:[&_[data-slot=button]]:hover:bg-foreground/[0.1] dark:[&_[data-slot=button]]:aria-expanded:bg-foreground/[0.14] dark:[&_[data-slot=button]]:aria-pressed:bg-foreground/[0.14] motion-reduce:[&_[data-slot=button]]:transition-none motion-reduce:[&_[data-slot=button]]:active:scale-100",
        className
      )}
      {...props}
    />
  )
}
