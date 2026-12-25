"use client"

// Plain-language Product Improvement Program info modal and quiet inline trigger link:
// - Normal settings & enrollment UI renders a single toggle row with an inline `了解详情` / `Learn more` link.
// - Clicking the link opens `TelemetryInfoDialog`, explaining in plain human terms:
//   what the program is & helps with, what it collects, what it never collects, and how data is handled.

import { useState } from "react"
import { CheckIcon, MinusIcon } from "lucide-react"

import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { MessageKey } from "@/lib/i18n"
import { cn } from "@/lib/utils"

interface DisclosureItem {
  readonly titleKey: MessageKey
  readonly descKey: MessageKey
}

const COLLECTED_ITEMS: readonly DisclosureItem[] = [
  { titleKey: "telemetry.collected1Title", descKey: "telemetry.collected1Desc" },
  { titleKey: "telemetry.collected2Title", descKey: "telemetry.collected2Desc" },
  { titleKey: "telemetry.collected3Title", descKey: "telemetry.collected3Desc" },
  { titleKey: "telemetry.collected4Title", descKey: "telemetry.collected4Desc" },
]

const NEVER_COLLECTED_ITEMS: readonly DisclosureItem[] = [
  { titleKey: "telemetry.never1Title", descKey: "telemetry.never1Desc" },
  { titleKey: "telemetry.never2Title", descKey: "telemetry.never2Desc" },
  { titleKey: "telemetry.never3Title", descKey: "telemetry.never3Desc" },
]

/** Plain-language body shared by `TelemetryInfoDialog` and server-side/unit rendering. */
export function TelemetryInfoContent({
  className,
}: {
  className?: string
}) {
  const { t, locale } = useI18n()
  const sep = locale === "zh-CN" ? "：" : ": "

  return (
    <div data-slot="telemetry-info-content" className={cn("space-y-3.5 text-sm", className)}>
      <section className="space-y-1.5" data-telemetry-section="collected">
        <h3 className="text-xs font-semibold tracking-wide text-foreground">
          {t("telemetry.collectedHeading")}
        </h3>
        <ul className="space-y-1.5 text-[13px] leading-relaxed text-muted-foreground">
          {COLLECTED_ITEMS.map((item) => (
            <li key={item.titleKey} className="flex items-start gap-2">
              <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
              <span className="min-w-0">
                <strong className="font-medium text-foreground">{t(item.titleKey)}</strong>
                {sep}
                {t(item.descKey)}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section
        className="space-y-1.5 border-t border-border/60 pt-3"
        data-telemetry-section="never-collected"
      >
        <h3 className="text-xs font-semibold tracking-wide text-foreground">
          {t("telemetry.neverHeading")}
        </h3>
        <ul className="space-y-1.5 text-[13px] leading-relaxed text-muted-foreground">
          {NEVER_COLLECTED_ITEMS.map((item) => (
            <li key={item.titleKey} className="flex items-start gap-2">
              <MinusIcon
                className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/75"
                aria-hidden="true"
              />
              <span className="min-w-0">
                <strong className="font-medium text-foreground">{t(item.titleKey)}</strong>
                {sep}
                {t(item.descKey)}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section
        className="space-y-1.5 border-t border-border/60 pt-3"
        data-telemetry-section="handling"
      >
        <h3 className="text-xs font-semibold tracking-wide text-foreground">
          {t("telemetry.handlingHeading")}
        </h3>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {t("telemetry.handlingDesc")}
        </p>
      </section>
    </div>
  )
}

export function TelemetryInfoDialog({
  open,
  onOpenChange,
  onNavigatePrivacy,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onNavigatePrivacy?: () => void
}) {
  const { t } = useI18n()

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[min(88dvh,740px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[520px]"
        data-slot="telemetry-info-dialog"
      >
        <DialogHeader className="shrink-0 px-6 pt-5 pr-12 pb-2.5">
          <DialogTitle>{t("telemetry.dialogTitle")}</DialogTitle>
          <DialogDescription className="leading-relaxed">
            {t("telemetry.dialogIntro")}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-1 pb-4">
          <TelemetryInfoContent />
        </div>

        <DialogFooter className="shrink-0 flex-row items-center justify-between gap-3 border-t border-border/60 px-6 py-3.5 sm:justify-between">
          <HelpLearnMoreLink
            href="/privacy"
            label={t("telemetry.privacyLink")}
            onNavigate={() => {
              onOpenChange(false)
              onNavigatePrivacy?.()
            }}
            className="text-xs"
          />
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            {t("telemetry.gotIt")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function TelemetryLearnMoreLink({
  onNavigatePrivacy,
  className,
}: {
  onNavigatePrivacy?: () => void
  className?: string
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)

  return (
    <>
      <button
        type="button"
        data-slot="telemetry-learn-more"
        onClick={() => setOpen(true)}
        className={cn(
          "inline-flex cursor-pointer items-center rounded-sm text-xs font-medium text-foreground/80 underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          className
        )}
      >
        {t("telemetry.learnMore")}
      </button>
      <TelemetryInfoDialog
        open={open}
        onOpenChange={setOpen}
        onNavigatePrivacy={onNavigatePrivacy}
      />
    </>
  )
}
