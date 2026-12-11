"use client"

// Compile-time bundled release changelog viewer (`changelog/<version>/changelog.md`, filtered to <= local version).
// Uses native `<details>` disclosures with progressive `::details-content` height transitions so collapsed releases
// remain searchable via browser Find-in-Page and screen-reader accessible without heading-inside-summary issues.
import { ChevronRightIcon, HistoryIcon } from "lucide-react"

import { AnnouncementMarkdown } from "@/components/announcements/announcement-markdown"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import {
  COMPILED_APP_VERSION,
  COMPILED_CHANGELOG,
  type CompiledChangelogEntry,
} from "@/lib/generated/changelog"
import { cn } from "@/lib/utils"

export function resolveLocalizedChangelogBody(entry: CompiledChangelogEntry, locale: string): string {
  if (entry.localized) {
    if (entry.localized[locale]) return entry.localized[locale]
    const base = locale.split("-")[0]
    if (base && entry.localized[base]) return entry.localized[base]
  }
  return entry.markdown
}

export function resolveLocalizedChangelogTitle(entry: CompiledChangelogEntry, locale: string): string | null {
  if (entry.localizedTitles) {
    if (entry.localizedTitles[locale]) return entry.localizedTitles[locale]
    const base = locale.split("-")[0]
    if (base && entry.localizedTitles[base]) return entry.localizedTitles[base]
  }
  return entry.title
}

export function ChangelogSection({
  currentVersion = COMPILED_APP_VERSION,
  entries = COMPILED_CHANGELOG,
  embedded = false,
}: {
  currentVersion?: string
  entries?: readonly CompiledChangelogEntry[]
  /** When embedded inside Settings › About, omit the redundant top version card. */
  embedded?: boolean
}) {
  const { locale, t } = useI18n()

  return (
    <div className="space-y-4">
      {!embedded && (
        <Group description={t("settings.changelog.desc")}>
          <Card>
            <Row label={t("settings.changelog.currentVersion")}>
              <div className="flex items-center gap-2">
                <span className="font-mono text-sm font-medium text-foreground tabular-nums">
                  v{currentVersion}
                </span>
                {entries.length > 0 && (
                  <Badge variant="secondary" className="tabular-nums">
                    {t("settings.changelog.versionCount", { count: entries.length })}
                  </Badge>
                )}
              </div>
            </Row>
          </Card>
        </Group>
      )}

      {entries.length === 0 ? (
        <div
          data-slot="changelog-empty"
          className="flex flex-col items-center justify-center rounded-2xl bg-card px-6 py-10 text-center"
        >
          <HistoryIcon className="mb-3 size-6 text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium text-foreground">{t("settings.changelog.emptyTitle")}</p>
          <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-balance text-muted-foreground">
            {t("settings.changelog.emptyDesc")}
          </p>
        </div>
      ) : (
        <section aria-label={t("settings.nav.changelog")} className="space-y-3">
          {entries.map((entry, idx) => {
            const isCurrent = entry.version === currentVersion
            const body = resolveLocalizedChangelogBody(entry, locale)
            const subtitle = resolveLocalizedChangelogTitle(entry, locale)
            return (
              <details
                key={entry.version}
                open={idx === 0}
                data-slot="changelog-version"
                data-version={entry.version}
                className="aa-changelog-details group rounded-2xl bg-card ring-1 ring-border/50 transition-colors open:ring-border/80"
              >
                <summary className="flex cursor-pointer list-none items-center gap-2.5 px-4 py-3.5 select-none focus-visible:rounded-2xl focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90 motion-reduce:transition-none"
                  />
                  <span className="font-mono text-sm font-semibold tracking-tight text-foreground tabular-nums">
                    v{entry.version}
                  </span>
                  {isCurrent && (
                    <Badge variant="secondary" className="h-5 px-2 text-xs font-medium">
                      {t("settings.changelog.currentBadge")}
                    </Badge>
                  )}
                  {subtitle && (
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      {subtitle}
                    </span>
                  )}
                  {entry.date && (
                    <time
                      dateTime={entry.date}
                      className={cn(
                        "shrink-0 font-mono text-xs text-muted-foreground tabular-nums",
                        !subtitle && "ml-auto"
                      )}
                    >
                      {entry.date}
                    </time>
                  )}
                </summary>
                <div className="border-t border-border/60 px-4 py-4">
                  <div className="aa-changelog-body text-sm leading-relaxed text-foreground">
                    <AnnouncementMarkdown text={body} />
                  </div>
                </div>
              </details>
            )
          })}
        </section>
      )}
    </div>
  )
}
