"use client"

// The large dialog settings use (设置, an agent's settings, a device's settings): its own section list on the left,
// the open section on the right with its title and a close button, an optional footer under the section (a save
// button). Phones get it full screen: the section list first, a section opens as its own page with a back button.
import { useEffect, useRef } from "react"
import type * as React from "react"
import { ArrowLeftIcon, ChevronRightIcon, XIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { useIsMobile } from "@/hooks/use-mobile"
import { getMobileBridge, isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { cn } from "@/lib/utils"

export interface SplitSection<Id extends string> {
  id: Id
  label: string
  Icon: React.ComponentType<{ className?: string }>
  /** Optional scope group id; contiguous sections sharing a group render under one quiet heading. */
  group?: string
  groupLabel?: string
  groupBadge?: string
}

export function SplitDialog<Id extends string>({
  open,
  onOpenChange,
  title,
  heading,
  description,
  sections,
  section,
  onSection,
  navFooter,
  footer,
  inline = false,
  hideInlineHeader = false,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The dialog's name (above the section list; on phones the list page's title). */
  title: string
  /** Shown instead of the plain title above the section list (an agent's icon and name). */
  heading?: React.ReactNode
  /** For screen readers. */
  description: string
  sections: readonly SplitSection<Id>[]
  /** null: phones show the section list (wider screens the first section). */
  section: Id | null
  onSection: (section: Id | null) => void
  /** Optional footer pinned at the bottom of the left navigation rail (e.g. jump to this device's settings). */
  navFooter?: React.ReactNode
  footer?: React.ReactNode
  /** Render inline directly inside a native sheet WebView without portal/close chrome. */
  inline?: boolean
  /** Suppress the inline Web back-header when native NavigationStack owns the title, back button, and swipe-back. */
  hideInlineHeader?: boolean
  /** The open section's content. */
  children: React.ReactNode
}) {
  const { t } = useI18n()
  const phone = useIsMobile()
  const nativeEmbed = isNativeMobileBridgeActive()
  const scrollRef = useRef<HTMLDivElement>(null)
  const shown = sections.find((s) => s.id === section) ?? sections[0]
  const showList = (phone || inline) && section === null

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
  }, [open, section, showList])

  // Notify native host when a full-screen SplitDialog (e.g. AgentSettingsDialog / AgentInstallDialog)
  // covers the page so floating native Liquid Glass top buttons hide cleanly without colliding with header/close.
  useEffect(() => {
    if (!nativeEmbed || inline || !open) return
    return getMobileBridge().acquireChromeModal()
  }, [inline, nativeEmbed, open])

  const nav = (
    <nav aria-label={title} className={cn("flex flex-col gap-0.5", phone ? "px-4 pt-4 pb-8" : navFooter ? "px-3 pb-2" : "px-3 pb-4")}>
      {sections.map(({ id, label, Icon, group, groupLabel, groupBadge }, idx) => {
        const current = !phone && shown?.id === id
        const prevGroup = idx > 0 ? sections[idx - 1]?.group : undefined
        const showGroupHeader = Boolean(group && groupLabel && group !== prevGroup)
        return (
          <div key={id} className="contents">
            {showGroupHeader && (
              <div
                data-slot="split-dialog-group"
                data-group={group}
                className={cn(
                  "flex items-center justify-between gap-2 px-3 pb-1.5",
                  idx === 0 ? "pt-0.5" : "mt-2.5 border-t border-border/60 pt-3"
                )}
              >
                <span className="text-[11px] font-medium tracking-wide text-muted-foreground">
                  {groupLabel}
                </span>
                {groupBadge && (
                  <span className="shrink-0 rounded-full bg-secondary/80 px-2 py-0.5 text-[10px] font-normal text-muted-foreground">
                    {groupBadge}
                  </span>
                )}
              </div>
            )}
            <button
              type="button"
              aria-current={current ? "page" : undefined}
              onClick={() => onSection(id)}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-full text-left text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                phone ? "h-12 px-3" : "h-9 px-3",
                current ? "bg-surface-hover font-medium text-foreground" : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              )}
            >
              <Icon className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {phone && <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />}
            </button>
          </div>
        )
      })}
    </nav>
  )

  const close = (
    <DialogClose render={<Button variant="ghost" size="icon-sm" aria-label={t("common.close")} />}>
      <XIcon />
    </DialogClose>
  )

  if (inline) {
    if (!open) return null
    return (
      <div
        data-split-dialog="true"
        data-inline-sheet="true"
        className="flex min-h-full w-full min-w-0 flex-col bg-background text-foreground"
      >
        {!showList && !hideInlineHeader && (
          <header className="sticky top-0 z-10 flex min-h-12 shrink-0 items-center gap-1 border-b border-border/60 bg-background/95 px-2 py-1.5 backdrop-blur">
            <Button variant="ghost" size="icon-sm" aria-label={t("common.back")} onClick={() => onSection(null)}>
              <ArrowLeftIcon />
            </Button>
            <h2 className="flex-1 truncate text-base font-semibold">{shown?.label}</h2>
          </header>
        )}
        <div ref={scrollRef} data-slot="split-dialog-scroll" className="min-w-0 flex-1">
          {showList ? (
            nav
          ) : (
            <div className="px-4 pt-3 pb-[max(2.5rem,var(--aa-inset-bottom,env(safe-area-inset-bottom)))]">{children}</div>
          )}
        </div>
        {!showList && footer && (
          <div className="sticky bottom-0 z-10 shrink-0 border-t border-border bg-background/95 px-4 pt-3 pb-[max(0.75rem,var(--aa-inset-bottom,env(safe-area-inset-bottom)))] backdrop-blur">
            {footer}
          </div>
        )}
      </div>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        data-split-dialog="true"
        data-phone-fullscreen={phone ? "true" : undefined}
        className={cn(
          "flex gap-0 overflow-hidden p-0",
          phone
            ? "top-0 left-0 h-[var(--aa-vvh,100dvh)] w-full max-w-none translate-x-0 translate-y-0 rounded-none sm:max-w-none"
            : "h-[min(620px,calc(100dvh-7rem))] w-[calc(100%-3rem)] max-w-[56rem] sm:max-w-[56rem]"
        )}
      >
        <DialogDescription className="sr-only">{description}</DialogDescription>
        {phone ? (
          <div
            className="flex min-w-0 flex-1 flex-col"
            style={{
              paddingTop: nativeEmbed
                ? "var(--aa-safe-top, env(safe-area-inset-top))"
                : "env(safe-area-inset-top)",
            }}
          >
            <header className="flex min-h-14 shrink-0 items-center gap-1 px-2 py-2">
              {showList ? (
                <DialogTitle className="min-w-0 flex-1 truncate px-2 text-base font-semibold">{heading ?? title}</DialogTitle>
              ) : (
                <>
                  <Button variant="ghost" size="icon-sm" aria-label={t("common.back")} onClick={() => onSection(null)}>
                    <ArrowLeftIcon />
                  </Button>
                  <DialogTitle className="flex-1 truncate text-base font-semibold">{shown?.label}</DialogTitle>
                </>
              )}
              {close}
            </header>
            <div ref={scrollRef} data-slot="split-dialog-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
              {showList ? (
                <>
                  {nav}
                  {navFooter && <div className="border-t border-border/60 px-4 py-3">{navFooter}</div>}
                </>
              ) : (
                <div className="px-4 pt-2 pb-[max(2rem,var(--aa-inset-bottom,env(safe-area-inset-bottom)))]">{children}</div>
              )}
            </div>
            {!showList && footer && (
              <div className="shrink-0 border-t border-border px-4 pt-3 pb-[max(0.75rem,var(--aa-inset-bottom,env(safe-area-inset-bottom)))]">{footer}</div>
            )}
          </div>
        ) : (
          <>
            <aside className="flex w-56 shrink-0 flex-col bg-card">
              <DialogTitle className="min-w-0 shrink-0 px-6 pt-5 pb-3 text-base font-semibold">{heading ?? title}</DialogTitle>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{nav}</div>
              {navFooter && (
                <div data-slot="split-dialog-nav-footer" className="shrink-0 border-t border-border/60 px-3 py-2.5">
                  {navFooter}
                </div>
              )}
            </aside>
            <div className="flex min-w-0 flex-1 flex-col">
              <header className="flex h-16 shrink-0 items-center gap-2 pr-4 pl-8">
                <h2 className="flex-1 truncate text-base font-semibold">{shown?.label}</h2>
                {close}
              </header>
              <div ref={scrollRef} data-slot="split-dialog-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges]">
                <div className="mx-auto w-full max-w-2xl px-8 pb-10">{children}</div>
              </div>
              {footer && <div className="shrink-0 border-t border-border px-8 py-3">{footer}</div>}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
