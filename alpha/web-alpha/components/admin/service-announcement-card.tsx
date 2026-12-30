"use client"

import { useCallback, useEffect, useState } from "react"
import { RefreshCwIcon, SaveIcon } from "lucide-react"
import { toast } from "sonner"

import { AnnouncementMarkdown } from "@/components/announcements/announcement-markdown"
import { Notice } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  fetchAdminSystemSettings,
  updateAdminSystemSettings,
  type AdminAnnouncementSettings,
} from "@/lib/api/control-http"
import { intlLocale, type Locale } from "@/lib/i18n"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

const MAX_ANNOUNCEMENT_CHARS = 20_000

function formatPublishedTime(iso: string, locale: Locale): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date)
}

/**
 * Admin console card for editing and previewing the site-wide Markdown announcement (aligned with AA v2).
 */
export function ServiceAnnouncementCard() {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()

  const [saved, setSaved] = useState<AdminAnnouncementSettings | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [markdown, setMarkdown] = useState("")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const load = useCallback(async () => {
    if (!activeAccountId || !activeServerUrl) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const settings = await fetchAdminSystemSettings(activeServerUrl, token)
      setSaved(settings.announcement)
      setEnabled(settings.announcement.enabled)
      setMarkdown(settings.announcement.markdown)
    } catch (err) {
      setError(err instanceof Error ? err.message : t("announcement.admin.loadFailed"))
    } finally {
      setLoading(false)
    }
  }, [activeAccountId, activeServerUrl, getFreshAccessToken, t])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  const invalid = enabled && !markdown.trim()
  const dirty = saved !== null && (enabled !== saved.enabled || markdown !== saved.markdown)

  const save = async () => {
    if (!activeAccount || !saved || !dirty || invalid || saving) return
    setSaving(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const updated = await updateAdminSystemSettings(activeAccount.serverUrl, token, {
        announcement: {
          enabled,
          markdown,
          published_at: saved.published_at,
        },
      })
      setSaved(updated.announcement)
      setEnabled(updated.announcement.enabled)
      setMarkdown(updated.announcement.markdown)
      toast.success(t("announcement.admin.saved"))
    } catch (err) {
      const message = err instanceof Error ? err.message : t("announcement.admin.saveFailed")
      setError(message)
      toast.error(message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="min-w-0 space-y-6 rounded-card bg-card p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t("announcement.admin.title")}</h2>
          <p className="text-sm text-muted-foreground">{t("announcement.admin.description")}</p>
        </div>
        <Button variant="outline" size="sm" disabled={loading || saving} onClick={() => void load()}>
          <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          {t("common.refresh")}
        </Button>
      </div>

      {error && <Notice tone="error">{error}</Notice>}

      {loading && !saved ? (
        <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <span>{t("common.loading")}</span>
        </div>
      ) : saved ? (
        <div className="space-y-5">
          <div className="flex items-center justify-between gap-4 border-b border-border pb-4">
            <div className="space-y-0.5">
              <label htmlFor="announcement-enabled" className="text-sm font-medium text-foreground">
                {t("announcement.admin.enabled")}
              </label>
              <p className="text-xs text-muted-foreground">{t("announcement.admin.enabledHint")}</p>
            </div>
            <Switch
              id="announcement-enabled"
              checked={enabled}
              disabled={saving}
              onCheckedChange={setEnabled}
              aria-label={t("announcement.admin.enabled")}
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="announcement-markdown" className="text-sm font-medium text-foreground">
                {t("announcement.admin.content")}
              </label>
              <span className="text-xs tabular-nums text-muted-foreground">
                {markdown.length} / {MAX_ANNOUNCEMENT_CHARS}
              </span>
            </div>
            <Textarea
              id="announcement-markdown"
              rows={9}
              maxLength={MAX_ANNOUNCEMENT_CHARS}
              disabled={saving}
              aria-invalid={invalid}
              aria-describedby="announcement-content-hint"
              value={markdown}
              onChange={(event) => setMarkdown(event.target.value)}
              placeholder={t("announcement.admin.placeholder")}
              className="min-h-44 max-h-80 font-mono text-sm"
            />
            <p
              id="announcement-content-hint"
              className={cn("text-xs", invalid ? "text-destructive" : "text-muted-foreground")}
            >
              {invalid ? t("announcement.admin.contentRequired") : t("announcement.admin.contentHint")}
            </p>
          </div>

          {markdown.trim() && (
            <div className="space-y-2">
              <p className="text-sm font-medium text-foreground">{t("announcement.admin.preview")}</p>
              <div className="max-h-72 overflow-y-auto rounded-2xl border border-border bg-background p-4 text-sm leading-relaxed wrap-anywhere">
                <AnnouncementMarkdown text={markdown} />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <p className="text-xs text-muted-foreground">
              {saved.published_at
                ? t("announcement.admin.publishedAt", {
                    time: formatPublishedTime(saved.published_at, locale),
                  })
                : t("announcement.admin.notPublished")}
            </p>
            <Button type="button" size="sm" disabled={loading || saving || !dirty || invalid} onClick={() => void save()}>
              {saving ? <Spinner className="size-3.5 text-primary-foreground" /> : <SaveIcon className="size-3.5" />}
              {saving ? t("common.saving") : t("announcement.admin.save")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            {t("announcement.admin.retry")}
          </Button>
        </div>
      )}
    </section>
  )
}
