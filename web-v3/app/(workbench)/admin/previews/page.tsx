"use client"

// Admin Port Previews & Per-User Policy Console (`/admin/previews`, inside `AdminLayout`, spec §4.4 & §5).
import { useCallback, useEffect, useMemo, useState } from "react"
import { GlobeIcon, LoaderCircleIcon, LockIcon, PlusIcon, RefreshCwIcon, SaveIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { AdminUserPicker } from "@/components/admin/admin-user-picker"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { DropdownSelect } from "@/components/dropdown-select"
import { Notice } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import {
  listAdminPreviewPolicies,
  listAdminPreviews,
  revokeAdminPreview,
  setAdminPreviewPolicy,
  type AdminPreviewPolicyRecord,
  type AdminPreviewRecord,
  type AdminUserSearchHit,
} from "@/lib/api/control-http"
import { openContextMenu } from "@/lib/platform/context-menu"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { resolvePreviewOpenUrl } from "@/lib/workbench/preview-auth"

type TriValue = "inherit" | "allow" | "deny"

function boolToTri(val: boolean | null | undefined): TriValue {
  if (val === true) return "allow"
  if (val === false) return "deny"
  return "inherit"
}

function triToBool(val: TriValue): boolean | null {
  if (val === "allow") return true
  if (val === "deny") return false
  return null
}

function PolicyRow({
  policy,
  onSave,
}: {
  policy: AdminPreviewPolicyRecord
  onSave: (
    userId: string,
    patch: {
      allow_private: boolean | null
      allow_public: boolean | null
      max_active: number | null
      max_ttl_minutes: number | null
    }
  ) => Promise<void>
}) {
  const { t } = useI18n()
  const [allowPrivate, setAllowPrivate] = useState<TriValue>(boolToTri(policy.allow_private))
  const [allowPublic, setAllowPublic] = useState<TriValue>(boolToTri(policy.allow_public))
  const [maxActive, setMaxActive] = useState(policy.max_active != null ? String(policy.max_active) : "")
  const [maxTtl, setMaxTtl] = useState(policy.max_ttl_minutes != null ? String(policy.max_ttl_minutes) : "")
  const [saving, setSaving] = useState(false)

  const triOptions: readonly { value: TriValue; label: string }[] = [
    { value: "inherit", label: t("admin.previews.inherit") },
    { value: "allow", label: t("admin.previews.allow") },
    { value: "deny", label: t("admin.previews.deny") },
  ]

  const dirty =
    allowPrivate !== boolToTri(policy.allow_private) ||
    allowPublic !== boolToTri(policy.allow_public) ||
    maxActive !== (policy.max_active != null ? String(policy.max_active) : "") ||
    maxTtl !== (policy.max_ttl_minutes != null ? String(policy.max_ttl_minutes) : "")

  const save = async () => {
    setSaving(true)
    try {
      const parsedActive = maxActive.trim() ? Number.parseInt(maxActive.trim(), 10) : null
      const parsedTtl = maxTtl.trim() ? Number.parseInt(maxTtl.trim(), 10) : null
      await onSave(policy.user_id, {
        allow_private: triToBool(allowPrivate),
        allow_public: triToBool(allowPublic),
        max_active: parsedActive != null && Number.isFinite(parsedActive) && parsedActive >= 0 ? parsedActive : null,
        max_ttl_minutes: parsedTtl != null && Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : null,
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3 rounded-card bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate font-medium text-foreground">
            {policy.display_name || policy.email || policy.user_id}
          </p>
          <p className="truncate font-mono text-xs text-muted-foreground">{policy.email ?? policy.user_id}</p>
        </div>
        <Button size="xs" variant={dirty ? "default" : "outline"} disabled={!dirty || saving} onClick={() => void save()}>
          <SaveIcon className="size-3.5" />
          {saving ? t("common.saving") : t("common.save")}
        </Button>
      </div>
      <div className="grid min-w-0 gap-3 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0 space-y-1">
          <span className="block text-xs text-muted-foreground">{t("previews.private")}</span>
          <DropdownSelect
            size="default"
            className="w-full justify-between"
            value={allowPrivate}
            options={triOptions}
            label={t("previews.private")}
            onChange={setAllowPrivate}
          />
        </div>
        <div className="space-y-1">
          <span className="block text-xs text-muted-foreground">{t("previews.public")}</span>
          <DropdownSelect
            size="default"
            className="w-full justify-between"
            value={allowPublic}
            options={triOptions}
            label={t("previews.public")}
            onChange={setAllowPublic}
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground" htmlFor={`max-active-${policy.user_id}`}>
            {t("admin.previews.maxActive")}
          </label>
          <Input
            id={`max-active-${policy.user_id}`}
            type="number"
            min={0}
            value={maxActive}
            onChange={(e) => setMaxActive(e.target.value)}
            placeholder={t("admin.previews.inherit")}
            className="h-9 tabular-nums"
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground" htmlFor={`max-ttl-${policy.user_id}`}>
            {t("admin.previews.maxTtlMinutes")}
          </label>
          <Input
            id={`max-ttl-${policy.user_id}`}
            type="number"
            min={1}
            value={maxTtl}
            onChange={(e) => setMaxTtl(e.target.value)}
            placeholder={t("admin.previews.inherit")}
            className="h-9 tabular-nums"
          />
        </div>
      </div>
    </div>
  )
}

export default function AdminPreviewsPage() {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const [previews, setPreviews] = useState<AdminPreviewRecord[]>([])
  const [policies, setPolicies] = useState<AdminPreviewPolicyRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<AdminPreviewRecord | null>(null)
  const [revoking, setRevoking] = useState(false)
  const [filterUserId, setFilterUserId] = useState("")
  const [filterUser, setFilterUser] = useState<AdminUserSearchHit | null>(null)
  const [newUserId, setNewUserId] = useState("")
  const [newUserHit, setNewUserHit] = useState<AdminUserSearchHit | null>(null)

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const uid = params.get("user_id")
    if (uid) setFilterUserId(uid)
  }, [])

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const load = useCallback(async () => {
    if (!activeAccountId || !activeServerUrl) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const filterParam = filterUserId ? { user_id: filterUserId } : undefined
      const [pRes, polRes] = await Promise.all([
        listAdminPreviews(activeServerUrl, token, filterParam),
        listAdminPreviewPolicies(activeServerUrl, token, filterParam),
      ])
      setPreviews(pRes.previews)
      setPolicies(polRes.policies)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [activeAccountId, activeServerUrl, filterUserId, getFreshAccessToken])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  const confirmRevoke = async () => {
    if (!activeAccount || !revokeTarget) return
    setRevoking(true)
    try {
      const token = await getFreshAccessToken()
      await revokeAdminPreview(activeAccount.serverUrl, token, revokeTarget.preview_id)
      setPreviews((prev) => prev.filter((p) => p.preview_id !== revokeTarget.preview_id))
      setRevokeTarget(null)
      toast.success(t("previews.closed"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRevoking(false)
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
      setPolicies((prev) => {
        const exists = prev.some((p) => p.user_id === userId)
        return exists
          ? prev.map((p) => (p.user_id === userId ? { ...p, ...updated } : p))
          : [{ ...updated, user_id: userId }, ...prev]
      })
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleAddUserPolicy = (e: React.FormEvent) => {
    e.preventDefault()
    const uid = newUserId.trim()
    if (!uid) return
    if (!policies.some((p) => p.user_id === uid)) {
      setPolicies((prev) => [
        {
          user_id: uid,
          email: newUserHit?.email ?? null,
          display_name: newUserHit?.display_name ?? null,
          allow_private: null,
          allow_public: null,
          max_active: null,
          max_ttl_minutes: null,
        },
        ...prev,
      ])
    }
    setNewUserId("")
    setNewUserHit(null)
  }

  const adminPreviewsCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!error) return []
    return [
      {
        id: "admin-previews-error",
        tone: "danger",
        icon: "danger",
        label: t("devices.previewsLoadFailed"),
        technicalDetail: error,
        action: {
          label: t("wb.retry"),
          loading,
          onClick: () => void load(),
        },
      },
    ]
  }, [error, load, loading, t])

  const hasStatusScope = useStatusCapsuleNotice("admin-previews", adminPreviewsCapsuleItems, 60)

  return (
    <PageContainer className="max-w-5xl gap-8">
      <PageHeader
        title={t("admin.previewsTitle")}
        description={t("admin.previewsDesc")}
        actions={
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <AdminUserPicker
              value={filterUserId}
              selectedUser={filterUser}
              placeholder={t("admin.previews.filterByUser")}
              className="w-full sm:w-64"
              onChange={(hit) => {
                setFilterUser(hit)
                setFilterUserId(hit?.id ?? "")
              }}
            />
            <Button variant="outline" size="default" disabled={loading} onClick={() => void load()}>
              <RefreshCwIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
              {t("common.refresh")}
            </Button>
          </div>
        }
      />

      {!hasStatusScope && error && <Notice tone="error">{error}</Notice>}

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-foreground">{t("admin.activePreviews")}</h2>
        {loading && previews.length === 0 ? (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <LoaderCircleIcon className="size-4 animate-spin" />
            {t("common.loading")}
          </div>
        ) : error && previews.length === 0 ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 py-4 text-sm text-muted-foreground">
            <span>{t("devices.previewsLoadFailed")}</span>
            <Button type="button" variant="outline" size="xs" onClick={() => void load()}>
              <RefreshCwIcon className="size-3.5" />
              {t("wb.retry")}
            </Button>
          </div>
        ) : previews.length === 0 ? (
          <p className="py-6 text-sm text-muted-foreground">{t("admin.previews.emptyAll")}</p>
        ) : (
          <div className="space-y-2">
            {previews.map((p) => (
              <div
                key={p.preview_id}
                onContextMenu={(e) =>
                  openContextMenu(e, [
                    {
                      id: "visit",
                      label: t("previews.visit"),
                      icon: "external-link",
                      onSelect: () => {
                        void (async () => {
                          try {
                            const targetUrl = await resolvePreviewOpenUrl({
                              preview: {
                                preview_id: p.preview_id,
                                url: p.url,
                                visibility: p.visibility,
                              },
                              serverUrl: activeAccount?.serverUrl,
                              getFreshAccessToken,
                            })
                            const bridge = getDesktopBridge()
                            if (bridge) void bridge.openExternal(targetUrl)
                            else window.open(targetUrl, "_blank", "noopener,noreferrer")
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : String(err))
                          }
                        })()
                      },
                    },
                    {
                      id: "copy-url",
                      label: t("panel.copyUrl"),
                      icon: "link",
                      onSelect: () =>
                        void navigator.clipboard
                          ?.writeText(p.url)
                          .then(() => toast.success(t("common.copied")))
                          .catch(() => toast.error(t("common.copyFailed"))),
                    },
                    { type: "separator" },
                    {
                      id: "revoke",
                      label: t("previews.close"),
                      icon: "trash",
                      destructive: true,
                      onSelect: () => setRevokeTarget(p),
                    },
                  ])
                }
                className="flex flex-wrap items-center gap-3 rounded-card bg-card px-4 py-3 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{p.title || p.subdomain}</span>
                    <Badge variant={p.visibility === "public" ? "destructive" : "secondary"} className="gap-1">
                      {p.visibility === "public" ? <GlobeIcon className="size-3" /> : <LockIcon className="size-3" />}
                      {p.visibility === "public" ? t("previews.public") : t("previews.private")}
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
                  onClick={() => setRevokeTarget(p)}
                >
                  <Trash2Icon className="size-3.5" />
                  {t("previews.close")}
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">{t("admin.previewPolicies")}</h2>
          <form onSubmit={handleAddUserPolicy} className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <AdminUserPicker
              value={newUserId}
              selectedUser={newUserHit}
              placeholder={t("admin.previews.selectUserLabel")}
              className="w-full sm:w-64"
              onChange={(hit) => {
                setNewUserHit(hit)
                setNewUserId(hit?.id ?? "")
              }}
            />
            <Button type="submit" variant="outline" size="default" disabled={!newUserId.trim()}>
              <PlusIcon className="size-3.5" />
              {t("admin.previews.addPolicyTitle")}
            </Button>
          </form>
        </div>

        {loading && policies.length === 0 ? (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <LoaderCircleIcon className="size-4 animate-spin" />
            {t("common.loading")}
          </div>
        ) : error && policies.length === 0 ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 py-4 text-sm text-muted-foreground">
            <span>{t("devices.previewsLoadFailed")}</span>
            <Button type="button" variant="outline" size="xs" onClick={() => void load()}>
              <RefreshCwIcon className="size-3.5" />
              {t("wb.retry")}
            </Button>
          </div>
        ) : policies.length === 0 ? (
          <p className="py-6 text-sm text-muted-foreground">{t("admin.noPreviewPolicies")}</p>
        ) : (
          <div className="space-y-2.5">
            {policies.map((pol) => (
              <PolicyRow
                key={`${pol.user_id}:${pol.allow_private}:${pol.allow_public}:${pol.max_active}:${pol.max_ttl_minutes}`}
                policy={pol}
                onSave={updatePolicy}
              />
            ))}
          </div>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null)
        }}
        title={t("admin.previews.revokeConfirmTitle", {
          name: revokeTarget?.title || revokeTarget?.subdomain || "",
        })}
        description={t("admin.previews.revokeConfirmDesc")}
        confirmLabel={t("previews.close")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={revoking}
        onConfirm={() => void confirmRevoke()}
      />
    </PageContainer>
  )
}
