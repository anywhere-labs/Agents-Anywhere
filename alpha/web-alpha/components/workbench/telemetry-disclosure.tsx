"use client"

// Reusable transparent collect & redact disclosure for the Product Improvement Program:
// - `mode="full"`: renders the balanced 2-column collect / never-collect list directly (Device & App Settings).
// - `mode="collapsible"`: wraps the exact same list in a native `<details>` + `<summary>` disclosure
//   with progressive `details::details-content` animation (Device Enrollment Dialog).

import { CheckIcon, ChevronRightIcon, XIcon } from "lucide-react"

import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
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
  { titleKey: "telemetry.never4Title", descKey: "telemetry.never4Desc" },
]

function DisclosureBody({
  onNavigatePrivacy,
  surface = "nested",
}: {
  onNavigatePrivacy?: () => void
  surface?: "nested" | "subtle"
}) {
  const { t, locale } = useI18n()
  const sep = locale === "zh-CN" ? "：" : ": "
  const columnClass = cn(
    "flex min-w-0 flex-col gap-2.5 rounded-xl p-3",
    surface === "nested" ? "bg-background/70 ring-1 ring-border/50" : "bg-card/80 ring-1 ring-border/50"
  )

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className={columnClass} data-telemetry-column="collected">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <CheckIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
            <span>{t("telemetry.collectedHeading")}</span>
          </div>
          <ul className="space-y-2 text-xs leading-relaxed text-muted-foreground">
            {COLLECTED_ITEMS.map((item) => (
              <li key={item.titleKey} className="flex items-start gap-1.5">
                <CheckIcon className="mt-0.5 size-3 shrink-0 text-success/80" aria-hidden="true" />
                <span className="min-w-0">
                  <strong className="font-medium text-foreground">{t(item.titleKey)}</strong>
                  {sep}
                  {t(item.descKey)}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className={columnClass} data-telemetry-column="never-collected">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <XIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{t("telemetry.neverHeading")}</span>
          </div>
          <ul className="space-y-2 text-xs leading-relaxed text-muted-foreground">
            {NEVER_COLLECTED_ITEMS.map((item) => (
              <li key={item.titleKey} className="flex items-start gap-1.5">
                <XIcon className="mt-0.5 size-3 shrink-0 text-muted-foreground/80" aria-hidden="true" />
                <span className="min-w-0">
                  <strong className="font-medium text-foreground">{t(item.titleKey)}</strong>
                  {sep}
                  {t(item.descKey)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="text-xs text-muted-foreground">
        <HelpLearnMoreLink
          href="/privacy"
          label={t("telemetry.privacyLink")}
          onNavigate={onNavigatePrivacy}
          className="text-xs"
        />
      </div>
    </div>
  )
}

export function TelemetryDisclosure({
  mode,
  onNavigatePrivacy,
  className,
  contentClassName,
}: {
  mode: "full" | "collapsible"
  onNavigatePrivacy?: () => void
  className?: string
  contentClassName?: string
}) {
  const { t } = useI18n()

  if (mode === "collapsible") {
    return (
      <details
        data-slot="telemetry-disclosure"
        className={cn("aa-telemetry-details group", className)}
      >
        <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-md py-1 text-xs font-medium text-muted-foreground transition-colors select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            className="size-3.5 shrink-0 transition-transform duration-200 group-open:rotate-90 motion-reduce:transition-none"
            aria-hidden="true"
          />
          <span>{t("telemetry.disclosureToggle")}</span>
        </summary>
        <div className={cn("pt-2.5", contentClassName)}>
          <DisclosureBody onNavigatePrivacy={onNavigatePrivacy} surface="subtle" />
        </div>
      </details>
    )
  }

  return (
    <div data-slot="telemetry-disclosure" className={cn("pt-1", className)}>
      <DisclosureBody onNavigatePrivacy={onNavigatePrivacy} surface="nested" />
    </div>
  )
}
