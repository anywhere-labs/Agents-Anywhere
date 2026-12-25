"use client"

// Interactive iOS-style bottom sheet for mobile side panels (ported from Effi's `assistant/shell.tsx`):
// slides up to half height (60%), drags smoothly between half and full height by its grab handle or
// non-scrolling top strip, swipes down to dismiss, and stays non-modal so the conversation above
// remains scrollable and usable while inspected side-by-side at half height.
import { useState, type CSSProperties, type ReactNode } from "react"
import type { Drawer as DrawerPrimitive } from "@base-ui/react/drawer"

import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerVirtualKeyboardProvider,
} from "@/components/ui/drawer"

const HALF_SNAP = 0.6
const PANEL_SNAPS: DrawerPrimitive.Root.SnapPoint[] = [HALF_SNAP, 1]

export function MobilePanelSheet({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  children: ReactNode
}) {
  const [snapPoint, setSnapPoint] = useState<DrawerPrimitive.Root.SnapPoint | null>(HALF_SNAP)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setSnapPoint(HALF_SNAP)
  }

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      modal={false}
      disablePointerDismissal
      swipeDirection="down"
      snapPoints={PANEL_SNAPS}
      snapPoint={snapPoint}
      onSnapPointChange={setSnapPoint}
      showSwipeHandle
    >
      <DrawerVirtualKeyboardProvider>
        <DrawerContent
          initialFocus={false}
          finalFocus={false}
          style={
            {
              "--drawer-content-max-height": "calc(var(--aa-vvh, 100dvh) - env(safe-area-inset-top) - 8px)",
              "--drawer-bleed-background": "var(--color-background)",
            } as CSSProperties
          }
          className="border-border/80 bg-background text-sm shadow-[0_-10px_34px_rgb(0_0_0/0.14)] dark:border-border/65 dark:shadow-[0_-12px_36px_rgb(0_0_0/0.7)]"
        >
          <DrawerTitle className="sr-only">{title}</DrawerTitle>
          {children}
        </DrawerContent>
      </DrawerVirtualKeyboardProvider>
    </Drawer>
  )
}
