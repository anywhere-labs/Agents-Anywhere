"use client"

import { useCallback, useEffect, useState } from "react"
import {
  BanIcon,
  CheckCircle2Icon,
  EyeIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldIcon,
  Trash2Icon,
  UserIcon,
  UsersIcon,
} from "lucide-react"
import { toast } from "sonner"

import { AdminUserDetailDrawer } from "@/components/admin/admin-user-detail-drawer"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DataTable, type DataColumn } from "@/components/console/data-table"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { Pagination } from "@/components/console/pagination"
import { SearchInput } from "@/components/console/search-input"
import { UserAvatar } from "@/components/console/user-avatar"
import { formatBytes } from "@/components/conversation/text"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import {
  createAdminUser,
  deleteAdminUser,
  listAdminUsers,
  updateAdminUser,
  type AdminUserSortField,
  type AdminUserSummary,
} from "@/lib/api/control-http"
import { openContextMenu } from "@/lib/platform/context-menu"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

const PAGE_SIZE = 25

function formatIsoShort(raw: string | null): string {
  if (!raw) return "—"
  try {
    return new Date(raw).toLocaleString()
  } catch {
    return raw
  }
}

export default function AdminUsersPage() {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()

  const [users, setUsers] = useState<AdminUserSummary[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState("")
  const [roleFilter, setRoleFilter] = useState<string>("all")
  const [statusFilter, setStatusFilter] = useState<string>("all")
  const [sortBy, setSortBy] = useState<AdminUserSortField>("created_desc")
  const [inspectUserId, setInspectUserId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const inspect = params.get("inspect")
    if (inspect) setInspectUserId(inspect)
  }, [])

  const [deleteTarget, setDeleteTarget] = useState<AdminUserSummary | null>(null)
  const [deleting, setDeleting] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [newEmail, setNewEmail] = useState("")
  const [newName, setNewName] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [newRole, setNewRole] = useState<"member" | "admin">("member")
  const [creating, setCreating] = useState(false)

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const load = useCallback(async () => {
    if (!activeAccountId || !activeServerUrl) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const res = await listAdminUsers(activeServerUrl, token, {
        ...(query ? { q: query } : {}),
        ...(roleFilter !== "all" ? { role: roleFilter } : {}),
        ...(statusFilter === "active"
          ? { disabled: false }
          : statusFilter === "disabled"
            ? { disabled: true }
            : {}),
        sort: sortBy,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      })
      setUsers(res.users)
      setTotal(res.total)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [activeAccountId, activeServerUrl, getFreshAccessToken, page, query, roleFilter, sortBy, statusFilter])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  const handleToggleRole = async (u: AdminUserSummary) => {
    if (!activeAccount) return
    setBusyId(u.id)
    try {
      const token = await getFreshAccessToken()
      const nextRole = u.role === "admin" ? "member" : "admin"
      await updateAdminUser(activeAccount.serverUrl, token, u.id, { role: nextRole })
      toast.success(t("common.saved"))
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleToggleDisabled = async (u: AdminUserSummary) => {
    if (!activeAccount) return
    setBusyId(u.id)
    try {
      const token = await getFreshAccessToken()
      await updateAdminUser(activeAccount.serverUrl, token, u.id, { disabled: !u.disabled })
      toast.success(t("common.saved"))
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async () => {
    if (!activeAccount || !deleteTarget) return
    setDeleting(true)
    try {
      const token = await getFreshAccessToken()
      await deleteAdminUser(activeAccount.serverUrl, token, deleteTarget.id)
      setDeleteTarget(null)
      toast.success(t("common.saved"))
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setDeleting(false)
    }
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeAccount || !newEmail.trim() || newPassword.length < 8) return
    setCreating(true)
    try {
      const token = await getFreshAccessToken()
      await createAdminUser(activeAccount.serverUrl, token, {
        email: newEmail.trim(),
        display_name: newName.trim(),
        password: newPassword,
        role: newRole,
      })
      setCreateOpen(false)
      setNewEmail("")
      setNewName("")
      setNewPassword("")
      setNewRole("member")
      toast.success(t("common.saved"))
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  const myUserId = activeAccount?.user.id

  const columns: DataColumn<AdminUserSummary>[] = [
    {
      id: "user",
      header: t("admin.users.colUser"),
      cell: (u) => (
        <button
          type="button"
          onClick={() => setInspectUserId(u.id)}
          className="group flex min-w-0 max-w-[200px] items-center gap-2.5 text-left outline-none"
        >
          <UserAvatar user={u} className="size-7 text-xs" />
          <div className="min-w-0 flex-1">
            <div
              className="truncate font-medium text-foreground transition-colors group-hover:text-primary"
              title={u.display_name || u.email || u.id}
            >
              {u.display_name || u.email || u.id}
            </div>
            <div className="truncate font-mono text-xs text-muted-foreground" title={u.email ? `${u.email} · ${u.id}` : u.id}>
              {u.email ? `${u.email} · ${u.id}` : u.id}
            </div>
          </div>
        </button>
      ),
    },
    {
      id: "role",
      header: t("admin.users.colRole"),
      cell: (u) => (
        <Badge variant={u.role === "admin" ? "default" : "secondary"} className="gap-1">
          {u.role === "admin" ? <ShieldIcon className="size-3" /> : <UserIcon className="size-3" />}
          {u.role === "admin" ? t("admin.users.roleAdmin") : t("admin.users.roleMember")}
        </Badge>
      ),
    },
    {
      id: "status",
      header: t("admin.users.colStatus"),
      cell: (u) => (
        <Badge variant={u.disabled ? "destructive" : "secondary"} className="gap-1">
          {u.disabled ? <BanIcon className="size-3" /> : <CheckCircle2Icon className="size-3 text-success" />}
          {u.disabled ? t("admin.users.disabled") : t("admin.users.active")}
        </Badge>
      ),
    },
    {
      id: "devices",
      header: t("admin.users.colDevices"),
      className: "tabular-nums",
      cell: (u) => (
        <span className="font-mono text-xs">
          {u.online_device_count} / {u.device_count}
        </span>
      ),
    },
    {
      id: "drive",
      header: t("admin.users.colDrive"),
      className: "tabular-nums",
      cell: (u) => <span className="text-xs text-muted-foreground">{formatBytes(u.drive_used_bytes)}</span>,
    },
    {
      id: "lastActive",
      header: t("admin.users.colLastActive"),
      className: "tabular-nums whitespace-nowrap",
      cell: (u) => <span className="text-xs text-muted-foreground">{formatIsoShort(u.last_active_at)}</span>,
    },
    {
      id: "actions",
      header: t("admin.users.colActions"),
      className: "text-right whitespace-nowrap",
      cell: (u) => {
        const isSelf = u.id === myUserId
        const isBusy = busyId === u.id
        return (
          <div className="flex items-center justify-end gap-1">
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setInspectUserId(u.id)}
            >
              <EyeIcon className="size-3.5" />
              {t("admin.users.inspect")}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t("admin.users.colActions")}
                    disabled={isSelf || isBusy}
                  />
                }
              >
                <MoreHorizontalIcon className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => void handleToggleRole(u)}>
                  <ShieldIcon className="size-3.5" />
                  {u.role === "admin" ? t("admin.users.demote") : t("admin.users.promote")}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void handleToggleDisabled(u)}>
                  {u.disabled ? <CheckCircle2Icon className="size-3.5" /> : <BanIcon className="size-3.5" />}
                  {u.disabled ? t("admin.users.enable") : t("admin.users.disable")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => setDeleteTarget(u)}>
                  <Trash2Icon className="size-3.5" />
                  {t("common.delete")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )
      },
    },
  ]

  return (
    <PageContainer className="max-w-6xl gap-6">
      <PageHeader
        title={t("admin.users.title")}
        description={t("admin.users.desc")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
              {t("common.refresh")}
            </Button>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <PlusIcon className="size-3.5" />
              {t("admin.users.create")}
            </Button>
          </div>
        }
      />

      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <SearchInput
          label={t("admin.users.search")}
          placeholder={t("admin.users.search")}
          onSearch={(q) => {
            setQuery(q)
            setPage(1)
          }}
        />
        <DropdownSelect
          size="default"
          value={roleFilter}
          label={t("admin.users.colRole")}
          options={[
            { value: "all", label: t("admin.users.allRoles") },
            { value: "admin", label: t("admin.users.roleAdmin") },
            { value: "member", label: t("admin.users.roleMember") },
          ]}
          onChange={(val) => {
            setRoleFilter(val)
            setPage(1)
          }}
        />
        <DropdownSelect
          size="default"
          value={statusFilter}
          label={t("admin.users.colStatus")}
          options={[
            { value: "all", label: t("admin.users.allStatus") },
            { value: "active", label: t("admin.users.active") },
            { value: "disabled", label: t("admin.users.disabled") },
          ]}
          onChange={(val) => {
            setStatusFilter(val)
            setPage(1)
          }}
        />
        <DropdownSelect
          size="default"
          value={sortBy}
          label={t("admin.users.sortLabel")}
          options={[
            { value: "created_desc", label: t("admin.users.sortCreatedDesc") },
            { value: "last_active_desc", label: t("admin.users.sortLastActive") },
            { value: "devices_desc", label: t("admin.users.sortDevicesDesc") },
            { value: "drive_desc", label: t("admin.users.sortDriveDesc") },
            { value: "created_asc", label: t("admin.users.sortCreatedAsc") },
          ]}
          onChange={(val) => {
            setSortBy(val as AdminUserSortField)
            setPage(1)
          }}
        />
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-label={t("admin.users.title")}
        className="min-w-0 max-w-full overflow-x-auto rounded-card bg-card p-2"
      >
        <DataTable
          rows={users}
          columns={columns}
          rowId={(u) => u.id}
          pending={loading && users.length === 0}
          error={error}
          empty={{ icon: UsersIcon, title: t("admin.users.empty") }}
          onRowContextMenu={(u, event) => {
            const isSelf = u.id === myUserId
            const isBusy = busyId === u.id
            const copy = (val: string) =>
              void navigator.clipboard
                ?.writeText(val)
                .then(() => toast.success(t("common.copied")))
                .catch(() => toast.error(t("common.copyFailed")))
            openContextMenu(event, [
              {
                id: "inspect",
                label: t("admin.users.inspect"),
                icon: "info",
                onSelect: () => setInspectUserId(u.id),
              },
              { type: "separator" },
              {
                id: "toggle-role",
                label: u.role === "admin" ? t("admin.users.demote") : t("admin.users.promote"),
                icon: "shield",
                disabled: isSelf || isBusy,
                onSelect: () => void handleToggleRole(u),
              },
              {
                id: "toggle-disabled",
                label: u.disabled ? t("admin.users.enable") : t("admin.users.disable"),
                icon: u.disabled ? "check-circle" : "ban",
                disabled: isSelf || isBusy,
                onSelect: () => void handleToggleDisabled(u),
              },
              { type: "separator" },
              u.email
                ? {
                    id: "copy-email",
                    label: t("contextMenu.copyEmail"),
                    icon: "copy",
                    onSelect: () => {
                      if (u.email) copy(u.email)
                    },
                  }
                : null,
              {
                id: "copy-id",
                label: t("contextMenu.copyUserId"),
                icon: "copy",
                onSelect: () => copy(u.id),
              },
              { type: "separator" },
              {
                id: "delete",
                label: t("common.delete"),
                icon: "trash",
                destructive: true,
                disabled: isSelf || isBusy,
                onSelect: () => setDeleteTarget(u),
              },
            ])
          }}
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

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("admin.users.create")}</DialogTitle>
            <DialogDescription>{t("signIn.localHint")}</DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreate(e)} className="space-y-4">
            <Field label={t("signIn.emailLabel")} htmlFor="admin-create-email">
              <Input
                id="admin-create-email"
                type="email"
                required
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder="user@example.com"
              />
            </Field>
            <Field label={t("signIn.displayNameLabel")} htmlFor="admin-create-name">
              <Input
                id="admin-create-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t("signIn.displayNamePlaceholder")}
              />
            </Field>
            <Field label={t("signIn.passwordLabel")} htmlFor="admin-create-password">
              <Input
                id="admin-create-password"
                type="password"
                required
                minLength={8}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="••••••••"
              />
            </Field>
            <Field label={t("admin.users.colRole")}>
              <DropdownSelect
                size="default"
                className="w-full justify-between"
                value={newRole}
                label={t("admin.users.colRole")}
                options={[
                  { value: "member", label: t("admin.users.roleMember") },
                  { value: "admin", label: t("admin.users.roleAdmin") },
                ]}
                onChange={setNewRole}
              />
            </Field>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" disabled={creating || !newEmail.trim() || newPassword.length < 8}>
                {creating ? t("common.saving") : t("admin.users.create")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
        title={t("admin.users.deleteTitle")}
        description={t("admin.users.deleteDesc", {
          name: deleteTarget?.email || deleteTarget?.display_name || deleteTarget?.id || "",
        })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={deleting}
        onConfirm={() => void handleDelete()}
      />

      <AdminUserDetailDrawer
        userId={inspectUserId}
        onOpenChange={(open) => {
          if (!open) setInspectUserId(null)
        }}
      />
    </PageContainer>
  )
}
