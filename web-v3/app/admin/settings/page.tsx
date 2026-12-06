"use client"

import { useCallback, useEffect, useState } from "react"
import { RefreshCwIcon, SaveIcon } from "lucide-react"
import { toast } from "sonner"

import { DetailList } from "@/components/console/detail-list"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  fetchAdminServiceInfo,
  fetchAdminSystemSettings,
  updateAdminSystemSettings,
  type AdminServiceInfo,
  type AdminSystemSettings,
} from "@/lib/api/control-http"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

export default function AdminSettingsPage() {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()

  const [settings, setSettings] = useState<AdminSystemSettings | null>(null)
  const [serviceInfo, setServiceInfo] = useState<AdminServiceInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [registrationOpen, setRegistrationOpen] = useState(true)
  const [previewEnabled, setPreviewEnabled] = useState(false)
  const [previewPublicEnabled, setPreviewPublicEnabled] = useState(false)
  const [annEnabled, setAnnEnabled] = useState(false)
  const [annMarkdown, setAnnMarkdown] = useState("")

  const hydrate = (s: AdminSystemSettings) => {
    setSettings(s)
    setRegistrationOpen(s.registration_open)
    setPreviewEnabled(s.preview_enabled)
    setPreviewPublicEnabled(s.preview_public_enabled)
    setAnnEnabled(s.announcement.enabled)
    setAnnMarkdown(s.announcement.markdown)
  }

  const load = useCallback(async () => {
    if (!activeAccount) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const [sRes, svcRes] = await Promise.all([
        fetchAdminSystemSettings(activeAccount.serverUrl, token),
        fetchAdminServiceInfo(activeAccount.serverUrl, token),
      ])
      hydrate(sRes)
      setServiceInfo(svcRes)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [activeAccount, getFreshAccessToken])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  const dirty =
    settings !== null &&
    (registrationOpen !== settings.registration_open ||
      previewEnabled !== settings.preview_enabled ||
      previewPublicEnabled !== settings.preview_public_enabled ||
      annEnabled !== settings.announcement.enabled ||
      annMarkdown !== settings.announcement.markdown)

  const save = async () => {
    if (!activeAccount || !settings) return
    setSaving(true)
    try {
      const token = await getFreshAccessToken()
      const updated = await updateAdminSystemSettings(activeAccount.serverUrl, token, {
        registration_open: registrationOpen,
        preview_enabled: previewEnabled,
        preview_public_enabled: previewPublicEnabled,
        announcement: {
          enabled: annEnabled,
          markdown: annMarkdown,
          published_at: settings.announcement.published_at,
        },
      })
      hydrate(updated)
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <PageContainer className="max-w-5xl gap-6">
      <PageHeader
        title={t("admin.settings.title")}
        description={t("admin.settings.desc")}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
              {t("common.refresh")}
            </Button>
            <Button size="sm" disabled={!dirty || saving} onClick={() => void save()}>
              <SaveIcon className="size-3.5" />
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        }
      />

      {error && (
        <div className="rounded-card border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* Feature switches */}
      <section className="space-y-4 rounded-card bg-card p-6">
        <h2 className="text-sm font-semibold text-foreground">{t("admin.settings.runtimeTitle")}</h2>
        <div className="divide-y divide-border">
          <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-foreground">{t("admin.settings.registrationOpen")}</p>
              <p className="text-xs text-muted-foreground">{t("admin.settings.registrationOpenDesc")}</p>
            </div>
            <Switch
              checked={registrationOpen}
              disabled={settings?.auth_mode === "oidc"}
              onCheckedChange={setRegistrationOpen}
              aria-label={t("admin.settings.registrationOpen")}
            />
          </div>
          <div className="flex items-center justify-between gap-4 py-3">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-foreground">{t("admin.settings.previewEnabled")}</p>
              <p className="text-xs text-muted-foreground">{t("admin.settings.previewEnabledDesc")}</p>
            </div>
            <Switch
              checked={previewEnabled}
              onCheckedChange={setPreviewEnabled}
              aria-label={t("admin.settings.previewEnabled")}
            />
          </div>
          <div className="flex items-center justify-between gap-4 py-3 last:pb-0">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-foreground">{t("admin.settings.previewPublicEnabled")}</p>
              <p className="text-xs text-muted-foreground">{t("admin.settings.previewPublicEnabledDesc")}</p>
            </div>
            <Switch
              checked={previewPublicEnabled}
              disabled={!previewEnabled}
              onCheckedChange={setPreviewPublicEnabled}
              aria-label={t("admin.settings.previewPublicEnabled")}
            />
          </div>
        </div>
      </section>

      {/* Site-wide announcement */}
      <section className="space-y-4 rounded-card bg-card p-6">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-foreground">{t("admin.settings.announcementTitle")}</h2>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{t("admin.settings.announcementEnabled")}</span>
            <Switch
              checked={annEnabled}
              onCheckedChange={setAnnEnabled}
              aria-label={t("admin.settings.announcementEnabled")}
            />
          </div>
        </div>
        <Textarea
          rows={4}
          value={annMarkdown}
          onChange={(e) => setAnnMarkdown(e.target.value)}
          placeholder={t("admin.settings.announcementPlaceholder")}
        />
      </section>

      {/* Service info */}
      {serviceInfo && (
        <section className="space-y-3 rounded-card bg-card p-6">
          <h2 className="text-sm font-semibold text-foreground">{t("admin.settings.serviceInfoTitle")}</h2>
          <DetailList
            items={[
              { key: "ver", label: t("admin.settings.version"), value: `v${serviceInfo.version}` },
              { key: "auth", label: t("admin.settings.authMode"), value: serviceInfo.auth_mode },
              {
                key: "db",
                label: t("admin.settings.database"),
                value: `${serviceInfo.database_dialect} (${serviceInfo.database_target})`,
              },
              {
                key: "routers",
                label: t("admin.settings.routers"),
                value: serviceInfo.router_ids.length > 0 ? serviceInfo.router_ids.join(", ") : "—",
              },
              { key: "started", label: t("admin.settings.startedAt"), value: serviceInfo.started_at },
            ]}
          />
        </section>
      )}
    </PageContainer>
  )
}
