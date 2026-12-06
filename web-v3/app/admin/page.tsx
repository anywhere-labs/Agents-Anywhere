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

import {
  FleetCompositionCard,
  TopActionsCard,
  UsageTrendsChart,
  actionColorVar,
  formatPlatformName,
  seriesVarAt,
  type ActionRankItem,
  type DistributionSlice,
} from "@/components/admin/analytics-charts"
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
import type { MessageKey } from "@/lib/i18n"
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

const METRIC_COLOR_VARS: Record<MetricKey, string> = {
  active_users: "var(--series-1)",
  tunnels_opened: "var(--series-7)",
  new_devices: "var(--series-3)",
  new_users: "var(--series-5)",
  previews_created: "var(--series-2)",
  mcp_calls: "var(--series-4)",
  drive_uploads: "var(--series-6)",
}

const KNOWN_ACTION_LABEL_KEYS: Record<string, MessageKey> = {
  "tunnel.open": "admin.analytics.action.tunnel.open",
  "tunnel.revoke": "admin.analytics.action.tunnel.revoke",
  "auth.login": "admin.analytics.action.auth.login",
  "auth.register": "admin.analytics.action.auth.register",
  "auth.device.claim": "admin.analytics.action.auth.device.claim",
  "auth.refresh": "admin.analytics.action.auth.refresh",
  "device.register": "admin.analytics.action.device.register",
  "device.update": "admin.analytics.action.device.update",
  "device.delete": "admin.analytics.action.device.delete",
  "device.presence": "admin.analytics.action.device.presence",
  "device.pairing_start": "admin.analytics.action.device.pairing_start",
  "preview.create": "admin.analytics.action.preview.create",
  "preview.close": "admin.analytics.action.preview.close",
  "admin.user.create": "admin.analytics.action.admin.user.create",
  "admin.user.update": "admin.analytics.action.admin.user.update",
  "admin.user.delete": "admin.analytics.action.admin.user.delete",
  "admin.settings.update": "admin.analytics.action.admin.settings.update",
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const mins = Math.floor((seconds % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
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

  const series: AdminAnalyticsDailyPoint[] = useMemo(() => trends?.series ?? [], [trends])
  const chartPoints = useMemo(
    () => series.map((pt) => ({ date: pt.date, value: pt[metric] })),
    [series, metric]
  )
  const values = chartPoints.map((p) => p.value)
  const periodTotal = values.reduce((acc, v) => acc + v, 0)
  const peakVal = values.length > 0 ? Math.max(...values) : 0
  const activePoint =
    hoveredIdx != null && chartPoints[hoveredIdx]
      ? chartPoints[hoveredIdx]
      : chartPoints[chartPoints.length - 1] ?? null

  const modeSlices = useMemo<DistributionSlice[]>(() => {
    if (!live) return []
    const items: DistributionSlice[] = []
    if (live.devices_by_mode.encrypted) {
      items.push({
        key: "encrypted",
        label: t("devices.modeEncrypted"),
        count: live.devices_by_mode.encrypted,
        colorVar: "var(--series-3)",
        kind: "encrypted",
      })
    }
    if (live.devices_by_mode.normal) {
      items.push({
        key: "normal",
        label: t("devices.modeNormal"),
        count: live.devices_by_mode.normal,
        colorVar: "var(--series-1)",
        kind: "normal",
      })
    }
    return items
  }, [live, t])

  const platformSlices = useMemo<DistributionSlice[]>(() => {
    if (!live) return []
    return Object.entries(live.devices_by_platform)
      .sort((a, b) => b[1] - a[1])
      .map(([plat, cnt], idx) => ({
        key: plat,
        label: formatPlatformName(plat),
        count: cnt,
        colorVar: seriesVarAt(idx),
      }))
  }, [live])

  const versionSlices = useMemo<DistributionSlice[]>(() => {
    return (trends?.connector_versions ?? []).slice(0, 6).map((v, idx) => ({
      key: v.key,
      label: v.key.startsWith("v") ? v.key : `v${v.key}`,
      count: v.count,
      colorVar: seriesVarAt(idx + 1),
    }))
  }, [trends])

  const topActionItems = useMemo<ActionRankItem[]>(() => {
    return (trends?.top_actions ?? []).slice(0, 7).map((a) => {
      const key = KNOWN_ACTION_LABEL_KEYS[a.key]
      return {
        action: a.key,
        label: key ? t(key) : a.key,
        count: a.count,
        colorVar: actionColorVar(a.key),
      }
    })
  }, [trends, t])

  const topActionsTotal = useMemo(
    () => topActionItems.reduce((sum, item) => sum + item.count, 0),
    [topActionItems]
  )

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
              <Badge variant="secondary" className="gap-1.5 font-mono text-[11px] tabular-nums">
                <span
                  className="size-2 rounded-full"
                  style={{ backgroundColor: METRIC_COLOR_VARS[metric] }}
                />
                {activePoint.date} · {activePoint.value}
              </Badge>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {metrics.map((m) => {
            const selected = metric === m.key
            return (
              <button
                key={m.key}
                type="button"
                onClick={() => setMetric(m.key)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                  selected
                    ? "bg-foreground text-background"
                    : "bg-background text-muted-foreground hover:text-foreground"
                )}
              >
                <span
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: METRIC_COLOR_VARS[m.key] }}
                />
                {m.label}
              </button>
            )
          })}
        </div>

        {loading && chartPoints.length === 0 ? (
          <Skeleton className="h-48 w-full rounded-2xl" />
        ) : chartPoints.length === 0 ? (
          <div className="flex h-48 items-center justify-center text-xs text-muted-foreground">
            {t("admin.analytics.noData")}
          </div>
        ) : (
          <UsageTrendsChart
            points={chartPoints}
            colorVar={METRIC_COLOR_VARS[metric]}
            ariaLabel={t("admin.analytics.trendsTitle")}
            hoveredIdx={hoveredIdx}
            onHoverIdx={setHoveredIdx}
          />
        )}
      </section>

      {/* Balanced 2-Column Bento: Fleet Composition (Donut + Strips) & Ranked Control Actions */}
      <div className="grid gap-4 md:grid-cols-12">
        <div className="flex md:col-span-5">
          <FleetCompositionCard
            title={t("admin.analytics.fleetDistribution")}
            modeHeading={t("admin.analytics.byMode")}
            platformHeading={t("admin.analytics.byPlatform")}
            versionHeading={t("admin.analytics.connectorVersions")}
            totalLabel={t("admin.analytics.fleetTotal")}
            emptyLabel={t("admin.analytics.noData")}
            modes={modeSlices}
            platforms={platformSlices}
            versions={versionSlices}
          />
        </div>
        <div className="flex md:col-span-7">
          <TopActionsCard
            title={t("admin.analytics.topActions")}
            totalSummary={t("admin.analytics.topActionsTotal", { n: topActionsTotal })}
            emptyLabel={t("admin.analytics.noData")}
            items={topActionItems}
          />
        </div>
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
