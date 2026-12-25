"use client"

// Cloud Drive limits for one account plus paginated/searchable overview of overrides & top storage accounts.
import { useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

import { AdminUserPicker } from "@/components/admin/admin-user-picker"
import { DetailList } from "@/components/console/detail-list"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { Pagination } from "@/components/console/pagination"
import { formatBytes } from "@/components/conversation/text"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import {
  deleteAdminDrivePolicy,
  fetchAdminDrivePolicy,
  listAdminDrivePolicies,
  updateAdminDrivePolicy,
  type AdminDrivePolicySummary,
  type AdminUserSearchHit,
} from "@/lib/api/control-http"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AdminDrivePolicyResponse } from "@/lib/types/v3"

const MB = 1024 * 1024
const DAY = 86400
const PAGE_SIZE = 20

export default function AdminDrivePage() {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const [userId, setUserId] = useState("")
  const [selectedUser, setSelectedUser] = useState<Pick<
    AdminUserSearchHit,
    "id" | "email" | "display_name" | "role" | "disabled"
  > | null>(null)
  const [policy, setPolicy] = useState<AdminDrivePolicyResponse | null>(null)
  const [quotaMb, setQuotaMb] = useState("")
  const [maxFileMb, setMaxFileMb] = useState("")
  const [ttlDays, setTtlDays] = useState("")
  const [busy, setBusy] = useState(false)

  const [accounts, setAccounts] = useState<AdminDrivePolicySummary[]>([])
  const [accountsTotal, setAccountsTotal] = useState(0)
  const [accountsLoading, setAccountsLoading] = useState(true)
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const [listFilterUserId, setListFilterUserId] = useState("")
  const [listFilterUser, setListFilterUser] = useState<AdminUserSearchHit | null>(null)

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const loadAccounts = useCallback(async () => {
    if (!activeAccountId || !activeServerUrl) return
    setAccountsLoading(true)
    setAccountsError(null)
    try {
      const token = await getFreshAccessToken()
      const res = await listAdminDrivePolicies(activeServerUrl, token, {
        ...(listFilterUserId ? { user_id: listFilterUserId } : {}),
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      })
      setAccounts(res.policies)
      setAccountsTotal(res.total)
    } catch (err) {
      setAccountsError(err instanceof Error ? err.message : String(err))
    } finally {
      setAccountsLoading(false)
    }
  }, [activeAccountId, activeServerUrl, getFreshAccessToken, listFilterUserId, page])

  const show = useCallback((res: AdminDrivePolicyResponse) => {
    setPolicy(res)
    setQuotaMb(res.override?.quota_bytes ? String(Math.round(res.override.quota_bytes / MB)) : "")
    setMaxFileMb(res.override?.max_file_bytes ? String(Math.round(res.override.max_file_bytes / MB)) : "")
    setTtlDays(res.override?.default_ttl_seconds ? String(Math.round(res.override.default_ttl_seconds / DAY)) : "")
  }, [])

  const run = useCallback(
    async (
      fn: (token: string, server: string, id: string) => Promise<AdminDrivePolicyResponse>,
      saved: boolean,
      explicitId?: string
    ) => {
      const targetId = (explicitId ?? userId).trim()
      if (!activeAccountId || !activeServerUrl || !targetId) return
      setBusy(true)
      try {
        show(await fn(await getFreshAccessToken(), activeServerUrl, targetId))
        if (saved) {
          toast.success(t("common.saved"))
          void loadAccounts()
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [activeAccountId, activeServerUrl, getFreshAccessToken, loadAccounts, show, t, userId]
  )

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadAccounts()
    })
    return () => {
      alive = false
    }
  }, [loadAccounts])

  // Support deep link `/admin/drive?user_id=usr_...`
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const uid = params.get("user_id")
    if (uid && activeAccountId && activeServerUrl) {
      setUserId(uid)
      void run((tok, server, id) => fetchAdminDrivePolicy(server, tok, id), false, uid)
    }
  }, [activeAccountId, activeServerUrl]) // eslint-disable-line react-hooks/exhaustive-deps

  const size = (bytes: number | null | undefined) =>
    bytes && bytes > 0 ? formatBytes(bytes) : t("common.unlimited")
  const days = (seconds: number | null | undefined) => {
    const n = Math.round((seconds ?? 0) / DAY)
    return locale === "zh-CN" ? `${n} 天` : `${n} days`
  }

  const adminDriveCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!accountsError) return []
    return [
      {
        id: "admin-drive-accounts-error",
        tone: "danger",
        icon: "danger",
        label: t("admin.drive.accountsLoadFailed"),
        technicalDetail: accountsError,
        action: {
          label: t("wb.retry"),
          loading: accountsLoading,
          onClick: () => void loadAccounts(),
        },
      },
    ]
  }, [accountsError, accountsLoading, loadAccounts, t])

  const hasStatusScope = useStatusCapsuleNotice("admin-drive", adminDriveCapsuleItems, 60)

  return (
    <PageContainer className="max-w-5xl gap-6">
      <PageHeader title={t("admin.drive.title")} description={t("admin.drive.description")} />

      <form
        className="flex min-w-0 flex-wrap items-end gap-2.5 rounded-card bg-card p-4 sm:p-6"
        onSubmit={(e) => {
          e.preventDefault()
          void run((tok, server, id) => fetchAdminDrivePolicy(server, tok, id), false)
        }}
      >
        <Field label={t("admin.drive.selectUserLabel")} className="w-full min-w-0 flex-1 sm:min-w-72">
          <AdminUserPicker
            value={userId}
            selectedUser={selectedUser}
            onChange={(hit) => {
              setSelectedUser(hit)
              const nextId = hit?.id ?? ""
              setUserId(nextId)
              if (nextId) {
                void run((tok, server, id) => fetchAdminDrivePolicy(server, tok, id), false, nextId)
              } else {
                setPolicy(null)
              }
            }}
          />
        </Field>
        <Button type="submit" variant="outline" disabled={busy || !userId.trim()}>
          {t("admin.drive.lookup")}
        </Button>
      </form>

      {policy && (
        <>
          <section className="space-y-3">
            <h2 className="text-base font-semibold tracking-tight">{t("admin.drive.effective")}</h2>
            <div className="rounded-card bg-card p-4 sm:p-6">
              <DetailList
                items={[
                  {
                    key: "quota",
                    label: t("settings.allowanceDriveQuota"),
                    value: size(policy.effective.quota_bytes),
                  },
                  {
                    key: "maxFile",
                    label: t("settings.allowanceMaxFile"),
                    value: size(policy.effective.max_file_bytes),
                  },
                  {
                    key: "ttl",
                    label: t("settings.allowanceDriveTtl"),
                    value: days(policy.effective.default_ttl_seconds),
                  },
                  {
                    key: "used",
                    label: t("admin.drive.used"),
                    value: formatBytes(policy.effective.used_bytes),
                  },
                ]}
              />
            </div>
          </section>

          <section className="space-y-3">
            <div className="space-y-1">
              <h2 className="text-base font-semibold tracking-tight">{t("admin.drive.override")}</h2>
              <p className="text-sm text-muted-foreground">{t("admin.drive.overrideHint")}</p>
            </div>
            <div className="space-y-5 rounded-card bg-card p-4 sm:p-6">
              <div className="grid gap-4 sm:grid-cols-3">
                <Field label={t("admin.drive.quotaMb")}>
                  <Input
                    type="number"
                    min={0}
                    value={quotaMb}
                    onChange={(e) => setQuotaMb(e.target.value)}
                  />
                </Field>
                <Field label={t("admin.drive.maxFileMb")}>
                  <Input
                    type="number"
                    min={0}
                    value={maxFileMb}
                    onChange={(e) => setMaxFileMb(e.target.value)}
                  />
                </Field>
                <Field label={t("admin.drive.ttlDays")}>
                  <Input
                    type="number"
                    min={0}
                    value={ttlDays}
                    onChange={(e) => setTtlDays(e.target.value)}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={busy}
                  onClick={() =>
                    void run(
                      (tok, server, id) =>
                        updateAdminDrivePolicy(server, tok, id, {
                          quota_bytes: quotaMb ? Number(quotaMb) * MB : null,
                          max_file_bytes: maxFileMb ? Number(maxFileMb) * MB : null,
                          default_ttl_seconds: ttlDays ? Number(ttlDays) * DAY : null,
                        }),
                      true
                    )
                  }
                >
                  {t("common.save")}
                </Button>
                <Button
                  variant="outline"
                  disabled={busy || !policy.override}
                  onClick={() =>
                    void run((tok, server, id) => deleteAdminDrivePolicy(server, tok, id), true)
                  }
                >
                  {t("admin.drive.reset")}
                </Button>
              </div>
            </div>
          </section>
        </>
      )}

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{t("admin.drive.accountsHeading")}</h2>
            {accountsTotal > 0 && (
              <p className="text-xs text-muted-foreground tabular-nums">
                {t("admin.drive.paginationSummary", { total: accountsTotal })}
              </p>
            )}
          </div>
          <AdminUserPicker
            value={listFilterUserId}
            selectedUser={listFilterUser}
            placeholder={t("admin.drive.filterByUser")}
            className="w-full sm:w-72"
            onChange={(hit) => {
              setListFilterUser(hit)
              setListFilterUserId(hit?.id ?? "")
              setPage(1)
            }}
          />
        </div>
        {!hasStatusScope && accountsError && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-card bg-card px-4 py-3 text-sm">
            <span className="min-w-0 flex-1 text-destructive">
              {t("admin.drive.accountsLoadFailed")} ({accountsError})
            </span>
            <Button type="button" variant="outline" size="xs" disabled={accountsLoading} onClick={() => void loadAccounts()}>
              {t("wb.retry")}
            </Button>
          </div>
        )}
        {accountsLoading && accounts.length === 0 ? (
          <p className="py-4 text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : accounts.length > 0 && (
          <div className="space-y-2">
            {accounts.map((acc) => (
              <div
                key={acc.user_id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-card bg-card px-4 py-3 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium text-foreground">
                      {acc.display_name || acc.email || acc.user_id}
                    </span>
                    {acc.override && <Badge variant="secondary">{t("admin.drive.override")}</Badge>}
                  </div>
                  <p className="truncate font-mono text-xs text-muted-foreground tabular-nums">
                    {acc.email ? `${acc.email} · ` : ""}
                    {formatBytes(acc.used_bytes)} ({acc.file_count})
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    setUserId(acc.user_id)
                    setSelectedUser({
                      id: acc.user_id,
                      email: acc.email,
                      display_name: acc.display_name ?? "",
                      role: "member",
                      disabled: false,
                    })
                    void run((tok, server, id) => fetchAdminDrivePolicy(server, tok, id), false, acc.user_id)
                  }}
                >
                  {t("admin.drive.manage")}
                </Button>
              </div>
            ))}
          </div>
        )}
        {accountsTotal > PAGE_SIZE && (
          <Pagination
            page={page}
            pageSize={PAGE_SIZE}
            total={accountsTotal}
            showTotal
            onPageChange={setPage}
            labels={{
              previous: t("admin.pagination.prev"),
              next: t("admin.pagination.next"),
              formatPage: ({ page: p, pageCount, total: count }) =>
                t("admin.pagination.summary", { page: p, pageCount, total: count }),
            }}
          />
        )}
      </section>
    </PageContainer>
  )
}
