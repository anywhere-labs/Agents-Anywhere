"use client"

import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  ActivityIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  CloudIcon,
  GlobeIcon,
  LaptopIcon,
  LockIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldAlertIcon,
  UsersIcon,
} from "lucide-react"

import { PageContainer, PageHeader } from "@/components/console/page-header"
import { formatBytes } from "@/components/conversation/text"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ADMIN_DEVICES, ADMIN_DRIVE, ADMIN_PREVIEWS, ADMIN_USERS } from "@/lib/admin/paths"
import {
  fetchAdminAnalyticsLive,
  fetchAdminAnalyticsTrends,
  type AdminAnalyticsDailyPoint,
  type AdminAnalyticsLive,
  type AdminAnalyticsTrends,
} from "@/lib/api/control-http"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

type MetricKey =
  | "active_users"
  | "tunnels_opened"
  | "new_devices"
  | "new_users"
  | "previews_created"
  | "mcp_calls"
  | "drive_uploads"

const DAY_WINDOWS = [7, 14, 30, 90] as const

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const mins = Math.floor((seconds % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

function formatShortDate(isoDate: string): string {
  const parts = isoDate.split("-")
  if (parts.length !== 3) return isoDate
  return `${parts[1]}/${parts[2]}`
}

function StatCard({
  icon: Icon,
  label,
  value,
  sublabel,
  href,
  loading,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  value: string | number
  sublabel: string
  href?: string
  loading?: boolean
}) {
  const inner = (
    <div className="flex h-full flex-col justify-between gap-3 rounded-card bg-card p-5 transition-colors hover:bg-card/80">
      <div className="flex items-center justify-between gap-2 text-muted-foreground">
        <span className="text-xs font-medium">{label}</span>
        <Icon className="size-4 shrink-0" />
      </div>
      {loading ? (
        <div className="space-y-2">
          <Skeleton className="h-7 w-20" />
          <Skeleton className="h-3.5 w-36" />
        </div>
      ) : (
        <div className="space-y-1">
          <div className="font-heading text-2xl font-semibold tracking-tight tabular-nums text-foreground">
            {value}
          </div>
          <p className="text-xs leading-snug text-muted-foreground tabular-nums">{sublabel}</p>
        </div>
      )}
    </div>
  )
  if (href) {
    return (
      <Link href={href} className="block rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {inner}
      </Link>
    )
  }
  return inner
}

function BreakdownBars({
  items,
}: {
  items: { label: string; count: number; accent?: string }[]
}) {
  const total = items.reduce((sum, item) => sum + item.count, 0)
  return (
    <div className="space-y-2.5">
      {items.map((item) => {
        const pct = total > 0 ? Math.max(2, Math.round((item.count / total) * 100)) : 0
        return (
          <div key={item.label} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium text-foreground">{item.label}</span>
              <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                {item.count} ({total > 0 ? Math.round((item.count / total) * 100) : 0}%)
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn("h-full rounded-full transition-[width] duration-300", item.accent ?? "bg-primary")}
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}

function BreakdownCard({
  title,
  items,
  groups,
  emptyLabel,
}: {
  title: string
  items?: { label: string; count: number; accent?: string }[]
  groups?: { heading: string; items: { label: string; count: number; accent?: string }[] }[]
  emptyLabel: string
}) {
  const activeGroups = groups
    ? groups.filter((g) => g.items.reduce((s, i) => s + i.count, 0) > 0)
    : null
  const hasItems = activeGroups
    ? activeGroups.length > 0
    : Boolean(items && items.reduce((sum, item) => sum + item.count, 0) > 0)

  return (
    <section className="flex flex-col gap-3 rounded-card bg-card p-5">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      {!hasItems ? (
        <p className="py-6 text-center text-xs text-muted-foreground">{emptyLabel}</p>
      ) : activeGroups ? (
        <div className="space-y-4">
          {activeGroups.map((g) => (
            <div key={g.heading} className="space-y-2">
              <p className="text-[11px] font-medium text-muted-foreground">{g.heading}</p>
              <BreakdownBars items={g.items} />
            </div>
          ))}
        </div>
      ) : (
        <BreakdownBars items={items ?? []} />
      )}
    </section>
  )
}

export default function AdminOverviewPage() {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()

  const [days, setDays] = useState<(typeof DAY_WINDOWS)[number]>(30)
  const [metric, setMetric] = useState<MetricKey>("active_users")
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const [live, setLive] = useState<AdminAnalyticsLive | null>(null)
  const [trends, setTrends] = useState<AdminAnalyticsTrends | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const tz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
    } catch {
      return "UTC"
    }
  }, [])

  const load = useCallback(async () => {
    if (!activeAccount) return
    setLoading(true)
    setError(null)
    try {
      const token = await getFreshAccessToken()
      const [liveRes, trendsRes] = await Promise.all([
        fetchAdminAnalyticsLive(activeAccount.serverUrl, token),
        fetchAdminAnalyticsTrends(activeAccount.serverUrl, token, { days, tz }),
      ])
      setLive(liveRes)
      setTrends(trendsRes)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [activeAccount, days, getFreshAccessToken, tz])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  const metrics: readonly { key: MetricKey; label: string }[] = [
    { key: "active_users", label: t("admin.analytics.metricActiveUsers") },
    { key: "tunnels_opened", label: t("admin.analytics.metricTunnels") },
    { key: "new_devices", label: t("admin.analytics.metricNewDevices") },
    { key: "new_users", label: t("admin.analytics.metricNewUsers") },
    { key: "previews_created", label: t("admin.analytics.metricPreviews") },
    { key: "mcp_calls", label: t("admin.analytics.metricMcp") },
    { key: "drive_uploads", label: t("admin.analytics.metricDrive") },
  ]

  const series: AdminAnalyticsDailyPoint[] = trends?.series ?? []
  const values = series.map((p) => p[metric])
  const maxVal = Math.max(1, ...values)
  const periodTotal = values.reduce((acc, v) => acc + v, 0)
  const peakVal = values.length > 0 ? Math.max(...values) : 0
  const activePoint = hoveredIdx != null && series[hoveredIdx] ? series[hoveredIdx] : series[series.length - 1] ?? null

  const fleetGroups = useMemo(() => {
    if (!live) return []
    const modeItems: { label: string; count: number; accent?: string }[] = []
    if (live.devices_by_mode.encrypted) {
      modeItems.push({ label: t("devices.modeEncrypted"), count: live.devices_by_mode.encrypted, accent: "bg-success" })
    }
    if (live.devices_by_mode.normal) {
      modeItems.push({ label: t("devices.modeNormal"), count: live.devices_by_mode.normal, accent: "bg-primary" })
    }
    const platformItems = Object.entries(live.devices_by_platform).map(([plat, cnt]) => ({
      label: plat,
      count: cnt,
      accent: "bg-foreground/60",
    }))
    return [
      { heading: t("admin.analytics.byMode"), items: modeItems },
      { heading: t("admin.analytics.byPlatform"), items: platformItems },
    ]
  }, [live, t])

  return (
    <PageContainer className="max-w-6xl gap-6">
      <PageHeader
        title={t("admin.overview.title")}
        description={t("admin.overview.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center rounded-full bg-card p-1">
              {DAY_WINDOWS.map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => setDays(w)}
                  className={cn(
                    "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                    days === w
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {t("admin.analytics.days", { n: w })}
                </button>
              ))}
            </div>
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
              {t("common.refresh")}
            </Button>
          </div>
        }
      />

      {error && (
        <div className="rounded-card border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* Primary KPI Grid */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          icon={UsersIcon}
          label={t("admin.analytics.totalUsers")}
          value={live?.total_users ?? "—"}
          sublabel={
            live
              ? t("admin.analytics.activeWindow", {
                  d1: live.active_users_24h,
                  d7: live.active_users_7d,
                  d30: live.active_users_30d,
                })
              : "—"
          }
          href={ADMIN_USERS}
          loading={loading && !live}
        />
        <StatCard
          icon={LaptopIcon}
          label={t("admin.analytics.onlineDevices")}
          value={live?.online_devices ?? "—"}
          sublabel={
            live
              ? t("admin.analytics.devicesBreakdown", {
                  total: live.total_devices,
                  enc: live.online_encrypted_devices,
                  norm: live.online_normal_devices,
                })
              : "—"
          }
          href={ADMIN_DEVICES}
          loading={loading && !live}
        />
        <StatCard
          icon={GlobeIcon}
          label={t("admin.analytics.activeServices")}
          value={live ? live.active_previews + live.active_mcp_grants : "—"}
          sublabel={
            live
              ? t("admin.analytics.servicesBreakdown", {
                  previews: live.active_previews,
                  mcp: live.active_mcp_grants,
                  orches: live.assistant_conversations,
                })
              : "—"
          }
          href={ADMIN_PREVIEWS}
          loading={loading && !live}
        />
        <StatCard
          icon={CloudIcon}
          label={t("admin.analytics.driveUsage")}
          value={live ? formatBytes(live.drive_used_bytes) : "—"}
          sublabel={
            live
              ? t("admin.analytics.driveBreakdown", {
                  files: live.drive_total_files,
                  e2ee: live.assistant_e2ee_users,
                })
              : "—"
          }
          href={ADMIN_DRIVE}
          loading={loading && !live}
        />
      </div>

      {/* Interactive Daily Trends Chart */}
      <section className="space-y-4 rounded-card bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-foreground">{t("admin.analytics.trendsTitle")}</h2>
            <p className="text-xs text-muted-foreground">{t("admin.analytics.trendsDesc")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs tabular-nums">
            <div>
              <span className="text-muted-foreground">{t("admin.analytics.periodTotal")}: </span>
              <span className="font-semibold text-foreground">{periodTotal}</span>
            </div>
            <div>
              <span className="text-muted-foreground">{t("admin.analytics.peakDay")}: </span>
              <span className="font-semibold text-foreground">{peakVal}</span>
            </div>
            {activePoint && (
              <Badge variant="secondary" className="font-mono text-[11px] tabular-nums">
                {activePoint.date} · {activePoint[metric]}
              </Badge>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {metrics.map((m) => (
            <button
              key={m.key}
              type="button"
              onClick={() => setMetric(m.key)}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                metric === m.key
                  ? "bg-foreground text-background"
                  : "bg-background text-muted-foreground hover:text-foreground"
              )}
            >
              {m.label}
            </button>
          ))}
        </div>

        {loading && series.length === 0 ? (
          <Skeleton className="h-44 w-full rounded-xl" />
        ) : series.length === 0 ? (
          <div className="flex h-44 items-center justify-center text-xs text-muted-foreground">
            {t("admin.analytics.noData")}
          </div>
        ) : (
          <div className="space-y-2">
            <div
              className="flex h-44 items-end gap-1 rounded-xl bg-background px-3 pt-4 pb-2"
              role="img"
              aria-label={t("admin.analytics.trendsTitle")}
              onMouseLeave={() => setHoveredIdx(null)}
            >
              {series.map((pt, idx) => {
                const v = pt[metric]
                const heightPct = v === 0 ? 3 : Math.max(6, Math.round((v / maxVal) * 100))
                const isHighlighted = hoveredIdx === idx
                return (
                  <button
                    key={pt.date}
                    type="button"
                    aria-label={`${pt.date}: ${v}`}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onFocus={() => setHoveredIdx(idx)}
                    className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end focus-visible:outline-none"
                  >
                    <span
                      className={cn(
                        "w-full rounded-t-sm transition-all",
                        v === 0
                          ? "bg-muted/70"
                          : isHighlighted
                            ? "bg-primary"
                            : "bg-primary/70 group-hover:bg-primary"
                      )}
                      style={{ height: `${heightPct}%` }}
                    />
                  </button>
                )
              })}
            </div>
            <div className="flex items-center justify-between px-1 font-mono text-[11px] text-muted-foreground tabular-nums">
              <span>{formatShortDate(series[0]?.date ?? "")}</span>
              {series.length > 2 && (
                <span>{formatShortDate(series[Math.floor(series.length / 2)]?.date ?? "")}</span>
              )}
              <span>{formatShortDate(series[series.length - 1]?.date ?? "")}</span>
            </div>
          </div>
        )}
      </section>

      {/* Breakdown & Fleet Insights */}
      <div className="grid gap-4 lg:grid-cols-3">
        <BreakdownCard
          title={t("admin.analytics.fleetDistribution")}
          groups={fleetGroups}
          emptyLabel={t("admin.analytics.noData")}
        />
        <BreakdownCard
          title={t("admin.analytics.connectorVersions")}
          items={(trends?.connector_versions ?? []).map((v) => ({
            label: v.key,
            count: v.count,
            accent: "bg-primary/80",
          }))}
          emptyLabel={t("admin.analytics.noData")}
        />
        <BreakdownCard
          title={t("admin.analytics.topActions")}
          items={(trends?.top_actions ?? []).slice(0, 6).map((a) => ({
            label: a.key,
            count: a.count,
            accent: "bg-foreground/70",
          }))}
          emptyLabel={t("admin.analytics.noData")}
        />
      </div>

      {/* Infrastructure Health Bar */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-card bg-card px-5 py-4 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex items-center gap-1.5 font-semibold text-foreground">
            <ServerIcon className="size-3.5 text-muted-foreground" />
            {t("admin.analytics.systemHealth")}
          </span>
          {(
            [
              ["Database", live?.postgres_ok],
              ["Redis", live?.redis_ok],
              ["MeshCall", live?.meshcall_routers_ok],
            ] as const
          ).map(([name, ok]) => (
            <Badge
              key={name}
              variant={ok ? "secondary" : "destructive"}
              className="gap-1 font-normal"
            >
              {ok ? (
                <CheckCircle2Icon className="size-3 text-success" />
              ) : (
                <ShieldAlertIcon className="size-3" />
              )}
              {name}: {ok ? t("admin.analytics.healthy") : t("admin.analytics.degraded")}
            </Badge>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-4 text-muted-foreground tabular-nums">
          <span className="flex items-center gap-1">
            <ActivityIcon className="size-3.5" />
            {t("admin.analytics.uptime")}: {live ? formatUptime(live.uptime_seconds) : "—"}
          </span>
          <span className="flex items-center gap-1 font-mono">
            <LockIcon className="size-3" />
            v{live?.version ?? "3.0.0"} · {live?.auth_mode ?? "—"}
          </span>
          <Button variant="ghost" size="xs" render={<Link href={ADMIN_USERS} />} nativeButton={false}>
            {t("admin.nav.users")}
            <ArrowRightIcon className="size-3" />
          </Button>
        </div>
      </section>
    </PageContainer>
  )
}
