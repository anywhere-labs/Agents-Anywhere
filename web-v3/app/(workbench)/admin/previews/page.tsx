"use client"

// Admin Port Previews & Per-User Policy Console (`/admin/previews`, spec §4.4 & §5).

import { useCallback, useEffect, useState } from "react"
import { GlobeIcon, LoaderCircleIcon, LockIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { PageContainer, PageHeader } from "@/components/console/page-header"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import {
  listAdminPreviewPolicies,
  listAdminPreviews,
  revokeAdminPreview,
  setAdminPreviewPolicy,
  type AdminPreviewPolicyRecord,
  type AdminPreviewRecord,
} from "@/lib/api/control-http"
import { useWorkbench } from "@/lib/state/workbench-context"

export default function AdminPreviewsPage() {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const [previews, setPreviews] = useState<AdminPreviewRecord[]>([])
  const [policies, setPolicies] = useState<AdminPreviewPolicyRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!activeAccount) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const [pRes, polRes] = await Promise.all([
        listAdminPreviews(activeAccount.serverUrl, token),
        listAdminPreviewPolicies(activeAccount.serverUrl, token),
      ])
      setPreviews(pRes.previews)
      setPolicies(polRes.policies)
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

  const handleRevoke = async (previewId: string) => {
    if (!activeAccount) return
    try {
      const token = await getFreshAccessToken()
      await revokeAdminPreview(activeAccount.serverUrl, token, previewId)
      setPreviews((prev) => prev.filter((p) => p.preview_id !== previewId))
      toast.success(t("previews.closed"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const updatePolicy = async (
    userId: string,
    patch: Partial<Omit<AdminPreviewPolicyRecord, "user_id" | "email" | "display_name">>
  ) => {
    if (!activeAccount) return
    try {
      const token = await getFreshAccessToken()
      const updated = await setAdminPreviewPolicy(activeAccount.serverUrl, token, userId, patch)
      setPolicies((prev) => prev.map((p) => (p.user_id === userId ? { ...p, ...updated } : p)))
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <PageContainer className="max-w-5xl gap-6 py-8">
        <PageHeader
          title={t("admin.previewsTitle")}
          description={t("admin.previewsDesc")}
          actions={
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
              <RefreshCwIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
              {t("common.refresh")}
            </Button>
          }
        />

        {error && (
          <p className="rounded-2xl bg-card px-4 py-3 text-sm text-destructive">{error}</p>
        )}

        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-foreground">{t("admin.activePreviews")}</h2>
          {loading && previews.length === 0 ? (
            <div className="flex items-center gap-2 rounded-card bg-card p-6 text-sm text-muted-foreground">
              <LoaderCircleIcon className="size-4 animate-spin" />
              {t("common.loading")}
            </div>
          ) : previews.length === 0 ? (
            <div className="rounded-card bg-card p-6 text-sm text-muted-foreground">
              {t("previews.empty")}
            </div>
          ) : (
            <div className="space-y-2">
              {previews.map((p) => (
                <div
                  key={p.preview_id}
                  className="flex flex-wrap items-center gap-3 rounded-card bg-card px-4 py-3 text-sm"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{p.title || p.subdomain}</span>
                      <Badge variant={p.visibility === "public" ? "destructive" : "secondary"} className="gap-1">
                        {p.visibility === "public" ? (
                          <GlobeIcon className="size-3" />
                        ) : (
                          <LockIcon className="size-3" />
                        )}
                        {p.visibility}
                      </Badge>
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {p.url} · {p.user_email ?? p.user_id}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="xs"
                    className="text-destructive hover:text-destructive"
                    onClick={() => void handleRevoke(p.preview_id)}
                  >
                    <Trash2Icon className="size-3.5" />
                    {t("previews.close")}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-foreground">{t("admin.previewPolicies")}</h2>
          {policies.length === 0 ? (
            <div className="rounded-card bg-card p-6 text-sm text-muted-foreground">
              {t("admin.noPreviewPolicies")}
            </div>
          ) : (
            <div className="space-y-2">
              {policies.map((pol) => (
                <div
                  key={pol.user_id}
                  className="flex flex-wrap items-center justify-between gap-4 rounded-card bg-card px-4 py-3 text-sm"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">
                      {pol.display_name || pol.email || pol.user_id}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">{pol.email ?? pol.user_id}</p>
                  </div>
                  <div className="flex items-center gap-4 text-xs">
                    <label className="flex items-center gap-2">
                      <span className="text-muted-foreground">{t("previews.private")}</span>
                      <Switch
                        checked={Boolean(pol.allow_private)}
                        onCheckedChange={(v) => void updatePolicy(pol.user_id, { allow_private: Boolean(v) })}
                      />
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-muted-foreground">{t("previews.public")}</span>
                      <Switch
                        checked={Boolean(pol.allow_public)}
                        onCheckedChange={(v) => void updatePolicy(pol.user_id, { allow_public: Boolean(v) })}
                      />
                    </label>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </PageContainer>
    </div>
  )
}
