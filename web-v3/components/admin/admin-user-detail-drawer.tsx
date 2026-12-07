"use client"

import Link from "next/link"
import { useCallback, useEffect, useState } from "react"
import {
  AlertCircleIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  HardDriveIcon,
  KeyRoundIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  ScrollTextIcon,
  ShieldIcon,
  SmartphoneIcon,
} from "lucide-react"
import { toast } from "sonner"

import { formatBytes } from "@/components/conversation/text"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { ADMIN_AUDIT, ADMIN_DEVICES, ADMIN_DRIVE, ADMIN_PREVIEWS } from "@/lib/admin/paths"
import { fetchAdminUserDetail, type AdminUserDetail } from "@/lib/api/control-http"
import { useWorkbench } from "@/lib/state/workbench-context"

interface AdminUserDetailDrawerProps {
  userId: string | null
  onOpenChange: (open: boolean) => void
}

function formatIso(iso: string | null | undefined, locale: string): string {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d)
}

export function AdminUserDetailDrawer({ userId, onOpenChange }: AdminUserDetailDrawerProps) {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const serverUrl = activeAccount?.serverUrl

  const [detail, setDetail] = useState<AdminUserDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!userId || !serverUrl) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const res = await fetchAdminUserDetail(serverUrl, token, userId)
      setDetail(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.users.detailLoadFailed"))
    } finally {
      setLoading(false)
    }
  }, [userId, serverUrl, getFreshAccessToken, t])

  useEffect(() => {
    if (userId) {
      setDetail(null)
      void load()
    }
  }, [userId, load])

  const copyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id)
      toast.success(t("admin.users.detailCopiedId"))
    } catch {
      // ignore clipboard restrictions
    }
  }

  return (
    <Sheet open={userId !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full overflow-y-auto p-0 sm:max-w-lg">
        <SheetHeader className="border-b border-border/60 p-5">
          <SheetTitle className="flex items-center gap-2">
            <span>{detail?.user.display_name || detail?.user.email || t("admin.users.detailTitle")}</span>
            {detail?.user.role === "admin" && (
              <Badge variant="outline" className="gap-1 text-[11px]">
                <ShieldIcon className="size-3" />
                Admin
              </Badge>
            )}
            {detail?.user.disabled && (
              <Badge variant="destructive" className="text-[11px]">
                {t("admin.userPicker.disabledBadge")}
              </Badge>
            )}
          </SheetTitle>
          <SheetDescription className="flex flex-wrap items-center gap-2">
            {detail?.user.email && <span>{detail.user.email}</span>}
            {userId && (
              <button
                type="button"
                onClick={() => void copyId(userId)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:bg-muted/80"
              >
                {userId}
                <CopyIcon className="size-3 text-muted-foreground" />
              </button>
            )}
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-5 p-5">
          {loading ? (
            <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
              <LoaderCircleIcon className="size-4 animate-spin" />
              <span>{t("admin.users.detailLoading")}</span>
            </div>
          ) : error ? (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
              <span className="flex items-center gap-2">
                <AlertCircleIcon className="size-4 shrink-0" />
                {error}
              </span>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                {t("admin.retry")}
              </Button>
            </div>
          ) : detail ? (
            <>
              {/* Quick cross-page navigation */}
              <div className="flex flex-wrap gap-2">
                <Link
                  href={`${ADMIN_DEVICES}?user_id=${encodeURIComponent(detail.user.id)}`}
                  onClick={() => onOpenChange(false)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <LaptopIcon className="size-3.5 text-muted-foreground" />
                  {t("admin.users.jumpDevices")}
                  <ExternalLinkIcon className="size-3 text-muted-foreground" />
                </Link>
                <Link
                  href={`${ADMIN_DRIVE}?user_id=${encodeURIComponent(detail.user.id)}`}
                  onClick={() => onOpenChange(false)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <HardDriveIcon className="size-3.5 text-muted-foreground" />
                  {t("admin.users.jumpDrive")}
                  <ExternalLinkIcon className="size-3 text-muted-foreground" />
                </Link>
                <Link
                  href={`${ADMIN_PREVIEWS}?user_id=${encodeURIComponent(detail.user.id)}`}
                  onClick={() => onOpenChange(false)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <GlobeIcon className="size-3.5 text-muted-foreground" />
                  {t("admin.users.jumpPreviews")}
                  <ExternalLinkIcon className="size-3 text-muted-foreground" />
                </Link>
                <Link
                  href={`${ADMIN_AUDIT}?user_id=${encodeURIComponent(detail.user.id)}`}
                  onClick={() => onOpenChange(false)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <ScrollTextIcon className="size-3.5 text-muted-foreground" />
                  {t("admin.users.jumpAudit")}
                  <ExternalLinkIcon className="size-3 text-muted-foreground" />
                </Link>
              </div>

              {/* Resource metrics summary */}
              <div className="grid grid-cols-2 gap-2.5">
                <div className="rounded-2xl border border-border/70 bg-muted/25 p-3">
                  <div className="text-[11px] text-muted-foreground">{t("admin.nav.devices")}</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {detail.user.online_device_count} / {detail.user.device_count}
                  </div>
                </div>
                <div className="rounded-2xl border border-border/70 bg-muted/25 p-3">
                  <div className="text-[11px] text-muted-foreground">{t("admin.nav.drive")}</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {formatBytes(detail.user.drive_used_bytes)}
                  </div>
                </div>
                <div className="rounded-2xl border border-border/70 bg-muted/25 p-3">
                  <div className="text-[11px] text-muted-foreground">{t("admin.nav.previews")}</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {detail.user.active_previews}
                  </div>
                </div>
                <div className="rounded-2xl border border-border/70 bg-muted/25 p-3">
                  <div className="text-[11px] text-muted-foreground">MCP</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {detail.user.active_mcp_grants}
                  </div>
                </div>
              </div>

              {/* Timestamps */}
              <div className="grid grid-cols-2 gap-3 rounded-2xl border border-border/60 p-3.5 text-xs">
                <div>
                  <div className="text-muted-foreground">{t("admin.users.detailCreatedAt")}</div>
                  <div className="mt-0.5 font-medium tabular-nums">
                    {formatIso(detail.user.created_at, locale)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">{t("admin.users.detailLastActive")}</div>
                  <div className="mt-0.5 font-medium tabular-nums">
                    {formatIso(detail.user.last_active_at, locale)}
                  </div>
                </div>
              </div>

              {/* OAuth identities & Client platforms */}
              <section className="space-y-2">
                <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <KeyRoundIcon className="size-3.5" />
                  {t("admin.users.detailOAuth")}
                </h4>
                {detail.oauth_accounts.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t("admin.users.detailNoOAuth")}</p>
                ) : (
                  <div className="space-y-1.5">
                    {detail.oauth_accounts.map((oa) => (
                      <div
                        key={`${oa.provider}:${oa.subject}`}
                        className="flex items-center justify-between gap-2 rounded-xl border border-border/60 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="font-medium capitalize">{oa.provider}</span>
                          {oa.email && (
                            <span className="ml-2 text-muted-foreground">{oa.email}</span>
                          )}
                        </div>
                        <span className="truncate font-mono text-[11px] text-muted-foreground">
                          {oa.subject}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="space-y-2">
                <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <SmartphoneIcon className="size-3.5" />
                  {t("admin.users.detailClients")}
                </h4>
                {Object.keys(detail.client_platforms).length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t("admin.users.detailNoClients")}</p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(detail.client_platforms).map(([plat, count]) => (
                      <Badge key={plat} variant="secondary" className="gap-1.5 font-normal capitalize">
                        <span>{plat}</span>
                        <span className="font-mono tabular-nums">{count}</span>
                      </Badge>
                    ))}
                  </div>
                )}
              </section>

              {/* Policy overrides */}
              <section className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t("admin.users.detailPolicies")}
                </h4>
                <div className="grid gap-2 text-xs">
                  <div className="flex items-center justify-between rounded-xl border border-border/60 px-3 py-2">
                    <span className="text-muted-foreground">{t("admin.users.detailDriveOverride")}</span>
                    {detail.drive_policy ? (
                      <span className="font-medium tabular-nums">
                        {detail.drive_policy.quota_bytes == null
                          ? t("admin.users.detailDefaultPolicy")
                          : detail.drive_policy.quota_bytes < 0
                            ? "∞"
                            : formatBytes(detail.drive_policy.quota_bytes)}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">{t("admin.users.detailDefaultPolicy")}</span>
                    )}
                  </div>
                  <div className="flex items-center justify-between rounded-xl border border-border/60 px-3 py-2">
                    <span className="text-muted-foreground">{t("admin.users.detailPreviewOverride")}</span>
                    {detail.preview_policy ? (
                      <span className="font-medium tabular-nums">
                        max {detail.preview_policy.max_active ?? "—"} · public{" "}
                        {detail.preview_policy.allow_public === null
                          ? "—"
                          : detail.preview_policy.allow_public
                            ? "✓"
                            : "✕"}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">{t("admin.users.detailDefaultPolicy")}</span>
                    )}
                  </div>
                </div>
              </section>

              {/* Recent devices */}
              <section className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t("admin.users.detailDevices")}
                </h4>
                {detail.recent_devices.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t("admin.users.detailNoDevices")}</p>
                ) : (
                  <div className="space-y-1.5">
                    {detail.recent_devices.map((dev) => (
                      <div
                        key={dev.id}
                        className="flex items-start gap-2.5 rounded-xl border border-border/60 px-3 py-2 text-xs"
                      >
                        <span
                          className={
                            dev.presence === "online"
                              ? "mt-1.5 size-2 shrink-0 rounded-full bg-success"
                              : "mt-1.5 size-2 shrink-0 rounded-full bg-muted-foreground/40"
                          }
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5 font-medium">
                              <span className="truncate">{dev.name}</span>
                              {dev.mode_hint === "encrypted" && (
                                <LockIcon className="size-3 shrink-0 text-primary" />
                              )}
                            </div>
                            <span className="shrink-0 text-[11px] text-muted-foreground">
                              {dev.platform} · v{dev.connector_version}
                            </span>
                          </div>
                          <div className="truncate font-mono text-[11px] text-muted-foreground">
                            {dev.id}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Recent audit logs */}
              <section className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t("admin.users.detailRecentAudit")}
                </h4>
                {detail.recent_audit_logs.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t("admin.users.detailNoAudit")}</p>
                ) : (
                  <div className="space-y-1.5">
                    {detail.recent_audit_logs.map((log) => (
                      <div
                        key={log.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-border/60 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-mono text-[11px] font-medium text-foreground">
                            {log.action}
                          </div>
                          <div className="truncate text-[11px] text-muted-foreground">{log.actor}</div>
                        </div>
                        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                          {formatIso(log.created_at, locale)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  )
}
