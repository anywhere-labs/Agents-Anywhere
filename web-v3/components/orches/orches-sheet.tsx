"use client"

// Responsive Orches overlay sheet triggered from any non-new-conversation page (Drive, Device, Session, Settings, ⌘J):
//   - Desktop (`>= 768px`): floating rounded right drawer (`swipeDirection="right"`, Effi-style inset card)
//   - Mobile (`< 768px`): interactive bottom snap-point sheet (`[0.65, 1]`, swipe handle, virtual keyboard support)
// Non-modal so the underlying page remains visible & usable while drafting; sending a message promotes and
// navigates directly to `/orches/[id]`.
import { useState, type CSSProperties } from "react"
import type { Drawer as DrawerPrimitive } from "@base-ui/react/drawer"

import { useI18n } from "@/components/i18n-provider"
import { OrchesWorkspace } from "@/components/orches/orches-workspace"
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerVirtualKeyboardProvider,
} from "@/components/ui/drawer"
import { useIsMobile } from "@/hooks/use-mobile"

const SHEET_HALF_SNAP = 0.65
const SHEET_SNAPS: DrawerPrimitive.Root.SnapPoint[] = [SHEET_HALF_SNAP, 1]

export function OrchesSheet({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const isMobile = useIsMobile()
  const [snapPoint, setSnapPoint] = useState<DrawerPrimitive.Root.SnapPoint | null>(SHEET_HALF_SNAP)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setSnapPoint(SHEET_HALF_SNAP)
  }

  return (
    <Drawer
      key={isMobile ? "orches-mobile-sheet" : "orches-desktop-drawer"}
      open={open}
      onOpenChange={onOpenChange}
      modal={false}
      disablePointerDismissal
      swipeDirection={isMobile ? "down" : "right"}
      snapPoints={isMobile ? SHEET_SNAPS : undefined}
      snapPoint={isMobile ? snapPoint : undefined}
      onSnapPointChange={isMobile ? setSnapPoint : undefined}
      showSwipeHandle={isMobile}
    >
      <DrawerVirtualKeyboardProvider>
        <DrawerContent
          data-orches-sheet=""
          initialFocus={false}
          finalFocus={false}
          style={
            (isMobile
              ? {
                  "--drawer-content-max-height": "calc(100dvh - env(safe-area-inset-top) - 8px)",
                  "--drawer-bleed-background": "var(--color-background)",
                }
              : {
                  "--drawer-content-width": "min(460px, calc(100vw - 2rem))",
                  "--drawer-inset": "0.75rem",
                  "--drawer-bleed-background": "var(--color-background)",
                }) as unknown as CSSProperties
          }
          className={
            isMobile
              ? "border-border/80 bg-background text-sm shadow-[0_-10px_34px_rgb(0_0_0/0.14)] dark:border-border/65 dark:shadow-[0_-12px_36px_rgb(0_0_0/0.7)]"
              : "rounded-card border border-border/80 bg-background text-sm shadow-[0_18px_48px_-14px_rgb(0_0_0/0.28)] after:hidden dark:border-border/65 dark:shadow-[0_24px_60px_-16px_rgb(0_0_0/0.85)]"
          }
        >
          <DrawerTitle className="sr-only">{t("shell.quickAssistant")}</DrawerTitle>
          {open && <OrchesWorkspace mode="draft" surface="sheet" onClose={() => onOpenChange(false)} />}
        </DrawerContent>
      </DrawerVirtualKeyboardProvider>
    </Drawer>
  )
}
