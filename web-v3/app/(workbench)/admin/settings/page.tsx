"use client"

import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import { ArrowRightIcon, MegaphoneIcon, RefreshCwIcon, SaveIcon } from "lucide-react"
import { toast } from "sonner"

import { DetailList } from "@/components/console/detail-list"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { Notice } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { ADMIN_ANNOUNCEMENTS } from "@/lib/admin/paths"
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

  const hydrate = (s: AdminSystemSettings) => {
    setSettings(s)
    setRegistrationOpen(s.registration_open)
    setPreviewEnabled(s.preview_enabled)
    setPreviewPublicEnabled(s.preview_public_enabled)
  }

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const load = useCallback(async () => {
    if (!activeAccountId || !activeServerUrl) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const [sRes, svcRes] = await Promise.all([
        fetchAdminSystemSettings(activeServerUrl, token),
        fetchAdminServiceInfo(activeServerUrl, token),
      ])
      hydrate(sRes)
      setServiceInfo(svcRes)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [activeAccountId, activeServerUrl, getFreshAccessToken])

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
      previewPublicEnabled !== settings.preview_public_enabled)

  const save = async () => {
    if (!activeAccount || !settings) return
    setSaving(true)
    try {
      const token = await getFreshAccessToken()
      const updated = await updateAdminSystemSettings(activeAccount.serverUrl, token, {
        registration_open: registrationOpen,
        preview_enabled: previewEnabled,
        preview_public_enabled: previewPublicEnabled,
      })
      hydrate(updated)
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const adminSettingsCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!error) return []
    return [
      {
        id: "admin-settings-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.loadFailed"),
        technicalDetail: error,
        action: {
          label: t("wb.retry"),
          loading,
          onClick: () => void load(),
        },
      },
    ]
  }, [error, load, loading, t])

  const hasStatusScope = useStatusCapsuleNotice("admin-settings", adminSettingsCapsuleItems, 60)

  return (
    <PageContainer className="max-w-5xl gap-6">
      <PageHeader
        title={t("admin.settings.title")}
        description={t("admin.settings.desc")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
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

      {!hasStatusScope && error && <Notice tone="error">{error}</Notice>}

      {/* Feature switches */}
      <section className="min-w-0 space-y-4 rounded-card bg-card p-4 sm:p-6">
        <h2 className="text-sm font-semibold text-foreground">{t("admin.settings.runtimeTitle")}</h2>
        {!settings ? (
          loading ? (
            <p className="py-4 text-sm text-muted-foreground">{t("common.loading")}</p>
          ) : (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm">
              <span className="text-muted-foreground">{t("admin.settings.loadFailedHint")}</span>
              <Button type="button" variant="outline" size="xs" onClick={() => void load()}>
                <RefreshCwIcon className="size-3.5" />
                {t("wb.retry")}
              </Button>
            </div>
          )
        ) : (
          <div className="divide-y divide-border">
            <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
              <div className="space-y-0.5">
                <p className="text-sm font-medium text-foreground">{t("admin.settings.registrationOpen")}</p>
                <p className="text-xs text-muted-foreground">{t("admin.settings.registrationOpenDesc")}</p>
              </div>
              <Switch
                checked={registrationOpen}
                disabled={settings.auth_mode === "oidc"}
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
        )}
      </section>

      {/* Site-wide announcement shortcut */}
      {settings && (
        <section className="flex min-w-0 flex-wrap items-center justify-between gap-4 rounded-card bg-card p-4 sm:p-6">
          <div className="flex min-w-0 items-start gap-3">
            <MegaphoneIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-foreground">{t("admin.settings.announcementTitle")}</h2>
              <p className="text-xs text-muted-foreground">
                {settings.announcement.enabled
                  ? t("announcement.admin.statusEnabled")
                  : t("announcement.admin.statusDisabled")}
              </p>
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={<Link href={ADMIN_ANNOUNCEMENTS} />}
          >
            {t("announcement.admin.manage")}
            <ArrowRightIcon className="size-3.5" />
          </Button>
        </section>
      )}

      {/* Service info */}
      {serviceInfo && (
        <section className="min-w-0 space-y-3 rounded-card bg-card p-4 sm:p-6">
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
