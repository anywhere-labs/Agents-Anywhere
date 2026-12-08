"use client"

import Link from "next/link"
import { useCallback, useEffect, useState } from "react"
import { LaptopIcon, LockIcon, RefreshCwIcon, Trash2Icon, UnlockIcon } from "lucide-react"
import { toast } from "sonner"

import { AdminUserPicker } from "@/components/admin/admin-user-picker"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DataTable, type DataColumn } from "@/components/console/data-table"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { Pagination } from "@/components/console/pagination"
import { SearchInput } from "@/components/console/search-input"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ADMIN_USERS } from "@/lib/admin/paths"
import {
  deleteAdminDevice,
  listAdminDevices,
  type AdminDeviceSummary,
  type AdminUserSearchHit,
} from "@/lib/api/control-http"
import { openContextMenu } from "@/lib/platform/context-menu"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

const PAGE_SIZE = 25

function formatIsoShort(raw: string): string {
  try {
    return new Date(raw).toLocaleString()
  } catch {
    return raw
  }
}

export default function AdminDevicesPage() {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()

  const [devices, setDevices] = useState<AdminDeviceSummary[]>([])
  const [total, setTotal] = useState(0)
  const [onlineTotal, setOnlineTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState("")
  const [userIdFilter, setUserIdFilter] = useState("")
  const [selectedUser, setSelectedUser] = useState<AdminUserSearchHit | null>(null)
  const [presenceFilter, setPresenceFilter] = useState("all")
  const [modeFilter, setModeFilter] = useState("all")
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [unbindTarget, setUnbindTarget] = useState<AdminDeviceSummary | null>(null)
  const [unbinding, setUnbinding] = useState(false)

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const uid = params.get("user_id")
    if (uid) setUserIdFilter(uid)
  }, [])

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const load = useCallback(async () => {
    if (!activeAccountId || !activeServerUrl) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const res = await listAdminDevices(activeServerUrl, token, {
        ...(query ? { q: query } : {}),
        ...(userIdFilter ? { user_id: userIdFilter } : {}),
        ...(presenceFilter !== "all" ? { presence: presenceFilter } : {}),
        ...(modeFilter !== "all" ? { mode: modeFilter } : {}),
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      })
      setDevices(res.devices)
      setTotal(res.total)
      setOnlineTotal(res.online_total)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [activeAccountId, activeServerUrl, getFreshAccessToken, modeFilter, page, presenceFilter, query, userIdFilter])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  const confirmUnbind = async () => {
    if (!activeAccount || !unbindTarget) return
    setUnbinding(true)
    try {
      const token = await getFreshAccessToken()
      await deleteAdminDevice(activeAccount.serverUrl, token, unbindTarget.id)
      setUnbindTarget(null)
      toast.success(t("common.saved"))
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setUnbinding(false)
    }
  }

  const columns: DataColumn<AdminDeviceSummary>[] = [
    {
      id: "device",
      header: t("admin.devices.colDevice"),
      cell: (d) => (
        <div className="flex items-center gap-2.5">
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              d.presence === "online" ? "bg-success" : "bg-muted-foreground/40"
            )}
            aria-label={d.presence === "online" ? t("devices.online") : t("devices.offline")}
          />
          <div className="min-w-0 max-w-[190px]">
            <div className="truncate font-medium text-foreground" title={d.name}>
              {d.name}
            </div>
            <div className="truncate font-mono text-xs text-muted-foreground" title={d.id}>
              {d.id}
            </div>
          </div>
        </div>
      ),
    },
    {
      id: "owner",
      header: t("admin.devices.colOwner"),
      cell: (d) => (
        <Link
          href={`${ADMIN_USERS}?inspect=${encodeURIComponent(d.user_id)}`}
          className="group block min-w-0 max-w-[165px]"
        >
          <div
            className="truncate text-xs text-foreground transition-colors group-hover:text-primary"
            title={d.user_email ?? d.user_display_name ?? d.user_id}
          >
            {d.user_email ?? d.user_display_name ?? d.user_id}
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground" title={d.user_id}>
            {d.user_id}
          </div>
        </Link>
      ),
    },
    {
      id: "mode",
      header: t("admin.devices.colMode"),
      cell: (d) => (
        <Badge variant={d.mode_hint === "encrypted" ? "secondary" : "outline"} className="gap-1">
          {d.mode_hint === "encrypted" ? <LockIcon className="size-3 text-success" /> : <UnlockIcon className="size-3" />}
          {d.mode_hint === "encrypted" ? t("devices.modeEncrypted") : t("devices.modeNormal")}
        </Badge>
      ),
    },
    {
      id: "platform",
      header: t("admin.devices.colPlatform"),
      cell: (d) => (
        <span className="font-mono text-xs text-muted-foreground">
          {d.platform} · v{d.connector_version}
        </span>
      ),
    },
    {
      id: "lastSeen",
      header: t("admin.devices.colLastSeen"),
      className: "tabular-nums",
      cell: (d) => <span className="text-xs text-muted-foreground">{formatIsoShort(d.last_seen_at)}</span>,
    },
    {
      id: "actions",
      header: "",
      className: "text-right",
      cell: (d) => (
        <Button
          size="xs"
          variant="outline"
          className="text-destructive hover:text-destructive"
          onClick={() => setUnbindTarget(d)}
        >
          <Trash2Icon className="size-3.5" />
          {t("admin.devices.unbind")}
        </Button>
      ),
    },
  ]

  return (
    <PageContainer className="max-w-6xl gap-6">
      <PageHeader
        title={t("admin.devices.title")}
        description={t("admin.devices.desc")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="tabular-nums">
              {t("devices.online")}: {onlineTotal}
            </Badge>
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
              {t("common.refresh")}
            </Button>
          </div>
        }
      />

      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <SearchInput
          label={t("admin.devices.search")}
          placeholder={t("admin.devices.search")}
          onSearch={(q) => {
            setQuery(q)
            setPage(1)
          }}
        />
        <AdminUserPicker
          value={userIdFilter}
          selectedUser={selectedUser}
          placeholder={t("admin.devices.filterByUser")}
          className="w-full sm:w-64"
          onChange={(hit) => {
            setSelectedUser(hit)
            setUserIdFilter(hit?.id ?? "")
            setPage(1)
          }}
        />
        <DropdownSelect
          size="default"
          value={presenceFilter}
          label={t("admin.devices.allPresence")}
          options={[
            { value: "all", label: t("admin.devices.allPresence") },
            { value: "online", label: t("devices.online") },
            { value: "offline", label: t("devices.offline") },
          ]}
          onChange={(val) => {
            setPresenceFilter(val)
            setPage(1)
          }}
        />
        <DropdownSelect
          size="default"
          value={modeFilter}
          label={t("admin.devices.allModes")}
          options={[
            { value: "all", label: t("admin.devices.allModes") },
            { value: "encrypted", label: t("devices.modeEncrypted") },
            { value: "normal", label: t("devices.modeNormal") },
          ]}
          onChange={(val) => {
            setModeFilter(val)
            setPage(1)
          }}
        />
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-label={t("admin.devices.title")}
        className="min-w-0 max-w-full overflow-x-auto rounded-card bg-card p-2"
      >
        <DataTable
          rows={devices}
          columns={columns}
          rowId={(d) => d.id}
          pending={loading && devices.length === 0}
          error={error}
          empty={{ icon: LaptopIcon, title: t("admin.devices.empty") }}
          onRowContextMenu={(d, event) =>
            openContextMenu(event, [
              {
                id: "copy-id",
                label: t("devices.copyId"),
                icon: "copy",
                onSelect: () =>
                  void navigator.clipboard
                    ?.writeText(d.id)
                    .then(() => toast.success(t("common.copied")))
                    .catch(() => toast.error(t("common.copyFailed"))),
              },
              { type: "separator" },
              {
                id: "unbind",
                label: t("admin.devices.unbind"),
                icon: "trash",
                destructive: true,
                onSelect: () => setUnbindTarget(d),
              },
            ])
          }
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

      <ConfirmDialog
        open={Boolean(unbindTarget)}
        onOpenChange={(open) => {
          if (!open) setUnbindTarget(null)
        }}
        title={t("admin.devices.unbindTitle")}
        description={t("admin.devices.unbindDesc", { name: unbindTarget?.name ?? "" })}
        confirmLabel={t("admin.devices.unbind")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={unbinding}
        onConfirm={() => void confirmUnbind()}
      />
    </PageContainer>
  )
}
