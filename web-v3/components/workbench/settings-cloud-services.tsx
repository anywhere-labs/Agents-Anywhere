"use client"

// Settings › Account & Cloud › Cloud Services:
// Combines Cloud Drive usage/entry and Port Previews permissions/quotas/entry in one concise view.

import Link from "next/link"
import { ArrowRightIcon, CloudIcon, RadioIcon } from "lucide-react"

import { DetailList, type DetailItem } from "@/components/console/detail-list"
import { DriveUsage } from "@/components/drive/drive-usage"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Card, Group, Note } from "@/components/workbench/settings-parts"
import type { UserPreviewSummary } from "@/lib/api/control-http"
import type { DriveQuotaView, UserView } from "@/lib/types/v3"

export function isPreviewServiceEnabled(user: UserView | null | undefined): boolean {
  if (!user) return false
  const ent = user.entitlements ?? {}
  const allowPrivate = ent["aa.preview_allow_private"]
  const allowPublic = ent["aa.preview_allow_public"]
  const maxActive = ent["aa.preview_max_active"]
  if (allowPrivate === false && allowPublic === false) return false
  if (typeof maxActive === "number" && maxActive <= 0) return false
  return true
}

export function SettingsCloudServices({
  driveEnabled,
  previewEnabled,
  driveQuota,
  driveError,
  previews,
  previewsError,
  loading,
  user,
  onRetry,
  onClose,
}: {
  driveEnabled: boolean
  previewEnabled: boolean
  driveQuota: DriveQuotaView | null
  driveError: string | null
  previews: readonly UserPreviewSummary[] | null
  previewsError: string | null
  loading: boolean
  user: UserView | null
  onRetry: () => void
  onClose: () => void
}) {
  const { t, locale } = useI18n()

  const ent = user?.entitlements ?? {}
  const allowPrivate = ent["aa.preview_allow_private"] !== false
  const allowPublic = ent["aa.preview_allow_public"] === true
  const maxActive = typeof ent["aa.preview_max_active"] === "number" ? ent["aa.preview_max_active"] : null
  const maxTtlMinutes =
    typeof ent["aa.preview_max_ttl_minutes"] === "number" ? ent["aa.preview_max_ttl_minutes"] : null

  const previewDetails: DetailItem[] = []
  if (previews !== null) {
    previewDetails.push({
      key: "active",
      label: t("settings.cloudServices.previewsActive"),
      value:
        maxActive && maxActive > 0
          ? `${previews.length} / ${maxActive}`
          : String(previews.length),
    })
  } else if (maxActive && maxActive > 0) {
    previewDetails.push({
      key: "maxActive",
      label: t("settings.cloudServices.previewsMaxActive"),
      value: String(maxActive),
    })
  }
  previewDetails.push({
    key: "access",
    label: t("settings.cloudServices.previewsAccess"),
    value: allowPublic
      ? t("settings.cloudServices.previewsAccessBoth")
      : allowPrivate
        ? t("settings.cloudServices.previewsAccessPrivate")
        : t("settings.cloudServices.previewsAccessNone"),
  })
  if (maxTtlMinutes && maxTtlMinutes > 0) {
    const hours = maxTtlMinutes / 60
    const durationText =
      maxTtlMinutes >= 60 && maxTtlMinutes % 60 === 0
        ? locale === "zh-CN"
          ? `${hours} 小时`
          : `${hours} ${hours === 1 ? "hour" : "hours"}`
        : locale === "zh-CN"
          ? `${maxTtlMinutes} 分钟`
          : `${maxTtlMinutes} min`
    previewDetails.push({
      key: "ttl",
      label: t("settings.cloudServices.previewsMaxDuration"),
      value: durationText,
    })
  }

  return (
    <div className="space-y-6">
      {driveEnabled && (
        <Group title={t("settings.cloudServices.driveTitle")} description={t("settings.driveDesc")}>
          <Card>
            {driveError && !driveQuota ? (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                <span className="min-w-0 flex-1 text-destructive">
                  {t("settings.driveLoadFailed")}
                </span>
                <Button type="button" variant="outline" size="xs" disabled={loading} onClick={onRetry}>
                  {t("wb.retry")}
                </Button>
              </div>
            ) : loading && !driveQuota ? (
              <div role="status" aria-busy="true" className="space-y-3 py-3.5">
                <span className="sr-only">{t("common.loading")}</span>
                <div aria-hidden="true" className="flex items-center justify-between gap-4">
                  <Skeleton className="h-4 w-28 rounded-full bg-foreground/10" />
                  <Skeleton className="h-8 w-24 rounded-full bg-foreground/10" />
                </div>
                <Skeleton aria-hidden="true" className="h-2 w-full rounded-full bg-foreground/10" />
              </div>
            ) : !driveQuota?.enabled ? (
              <Note>{t("settings.driveDisabled")}</Note>
            ) : (
              <div className="space-y-3 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <CloudIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span>{t("settings.driveUsedLabel")}</span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    render={<Link href="/drive" onClick={onClose} />}
                    nativeButton={false}
                  >
                    {t("settings.openDrive")}
                    <ArrowRightIcon data-icon="inline-end" className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
                <DriveUsage quota={driveQuota} />
              </div>
            )}
          </Card>
        </Group>
      )}

      {previewEnabled && (
        <Group
          title={t("settings.cloudServices.previewsTitle")}
          description={t("settings.cloudServices.previewsDesc")}
        >
          <Card>
            <div className="space-y-3 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <RadioIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                  <span>{t("settings.cloudServices.previewsCardTitle")}</span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  render={<Link href="/previews" onClick={onClose} />}
                  nativeButton={false}
                >
                  {t("settings.cloudServices.managePreviews")}
                  <ArrowRightIcon data-icon="inline-end" className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
              {previewsError && previews === null ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <span className="min-w-0 flex-1 text-destructive">
                    {t("settings.cloudServices.previewsLoadFailed")}
                  </span>
                  <Button type="button" variant="outline" size="xs" disabled={loading} onClick={onRetry}>
                    {t("wb.retry")}
                  </Button>
                </div>
              ) : (
                <DetailList items={previewDetails} />
              )}
            </div>
          </Card>
        </Group>
      )}
    </div>
  )
}
