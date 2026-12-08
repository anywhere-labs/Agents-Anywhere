"use client"

import { useCallback, useEffect, useState } from "react"
import { RefreshCwIcon, ScrollTextIcon } from "lucide-react"

import { AdminUserPicker } from "@/components/admin/admin-user-picker"
import { DataTable, type DataColumn } from "@/components/console/data-table"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { Pagination } from "@/components/console/pagination"
import { SearchInput } from "@/components/console/search-input"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  listAdminAuditLogs,
  type AdminAuditLogEntry,
  type AdminUserSearchHit,
} from "@/lib/api/control-http"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

const PAGE_SIZE = 30

function formatIsoShort(raw: string): string {
  try {
    return new Date(raw).toLocaleString()
  } catch {
    return raw
  }
}

export default function AdminAuditPage() {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()

  const [logs, setLogs] = useState<AdminAuditLogEntry[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [actionFilter, setActionFilter] = useState("")
  const [initialAction, setInitialAction] = useState("")
  const [userFilter, setUserFilter] = useState("")
  const [selectedUser, setSelectedUser] = useState<AdminUserSearchHit | null>(null)
  const [textQuery, setTextQuery] = useState("")
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const uid = params.get("user_id")
    const act = params.get("action")
    if (uid) setUserFilter(uid)
    if (act) {
      setActionFilter(act)
      setInitialAction(act)
    }
  }, [])

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const load = useCallback(async () => {
    if (!activeAccountId || !activeServerUrl) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const res = await listAdminAuditLogs(activeServerUrl, token, {
        ...(actionFilter ? { action: actionFilter } : {}),
        ...(userFilter ? { user_id: userFilter } : {}),
        ...(textQuery ? { q: textQuery } : {}),
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      })
      setLogs(res.logs)
      setTotal(res.total)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [actionFilter, activeAccountId, activeServerUrl, getFreshAccessToken, page, textQuery, userFilter])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  const columns: DataColumn<AdminAuditLogEntry>[] = [
    {
      id: "time",
      header: t("admin.audit.colTime"),
      className: "whitespace-nowrap tabular-nums",
      cell: (row) => <span className="text-xs text-muted-foreground">{formatIsoShort(row.created_at)}</span>,
    },
    {
      id: "action",
      header: t("admin.audit.colAction"),
      cell: (row) => (
        <Badge
          variant={row.action.startsWith("admin.") ? "default" : "secondary"}
          className="font-mono text-[11px]"
        >
          {row.action}
        </Badge>
      ),
    },
    {
      id: "actor",
      header: t("admin.audit.colActor"),
      cell: (row) => {
        const isAdminActor = row.actor.startsWith("admin:")
        return (
          <div className="min-w-0 max-w-[170px]">
            <div className="truncate font-mono text-xs text-foreground" title={row.actor}>
              {row.actor}
            </div>
            {!isAdminActor && row.user_email && (
              <div className="truncate text-[11px] text-muted-foreground" title={row.user_email}>
                {row.user_email}
              </div>
            )}
          </div>
        )
      },
    },
    {
      id: "target",
      header: t("admin.audit.colTarget"),
      cell: (row) => {
        const target =
          row.device_id ?? row.session_id ?? (row.actor.startsWith("admin:") ? row.user_email ?? row.user_id : null)
        return (
          <span className="block max-w-[140px] truncate font-mono text-xs text-muted-foreground" title={target ?? undefined}>
            {target ?? "—"}
          </span>
        )
      },
    },
    {
      id: "details",
      header: t("admin.audit.colDetails"),
      cell: (row) => {
        const entries = Object.entries(row.metadata).slice(0, 4)
        if (entries.length === 0) return <span className="text-xs text-muted-foreground">—</span>
        return (
          <div className="flex max-w-[200px] flex-wrap gap-1">
            {entries.map(([k, v]) => (
              <span
                key={k}
                className="max-w-[196px] truncate rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                title={`${k}=${String(v)}`}
              >
                {k}={String(v)}
              </span>
            ))}
          </div>
        )
      },
    },
  ]

  return (
    <PageContainer className="max-w-6xl gap-6">
      <PageHeader
        title={t("admin.audit.title")}
        description={t("admin.audit.desc")}
        actions={
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            {t("common.refresh")}
          </Button>
        }
      />

      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <AdminUserPicker
          value={userFilter}
          selectedUser={selectedUser}
          placeholder={t("admin.audit.filterByUser")}
          className="w-full sm:w-64"
          onChange={(hit) => {
            setSelectedUser(hit)
            setUserFilter(hit?.id ?? "")
            setPage(1)
          }}
        />
        <SearchInput
          key={initialAction ? `act-${initialAction}` : "act-default"}
          label={t("admin.audit.actionFilter")}
          placeholder={t("admin.audit.actionFilter")}
          defaultValue={initialAction}
          className="sm:w-56"
          onSearch={(val) => {
            setActionFilter(val)
            setPage(1)
          }}
        />
        <SearchInput
          label={t("admin.audit.searchFreeText")}
          placeholder={t("admin.audit.searchFreeText")}
          className="sm:w-60"
          onSearch={(val) => {
            setTextQuery(val)
            setPage(1)
          }}
        />
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-label={t("admin.audit.title")}
        className="min-w-0 max-w-full overflow-x-auto rounded-card bg-card p-2"
      >
        <DataTable
          rows={logs}
          columns={columns}
          rowId={(r) => r.id}
          pending={loading && logs.length === 0}
          error={error}
          empty={{ icon: ScrollTextIcon, title: t("admin.audit.empty") }}
        />
      </div>

      <Pagination
        page={page}
        pageSize={PAGE_SIZE}
        total={total}
        showTotal
        onPageChange={setPage}
        labels={{
          previous: t("admin.pagination.prev"),
          next: t("admin.pagination.next"),
          formatPage: ({ page: p, pageCount, total: count }) =>
            t("admin.pagination.summary", { page: p, pageCount, total: count }),
        }}
      />
    </PageContainer>
  )
}
