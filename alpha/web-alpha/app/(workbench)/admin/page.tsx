"use client"

import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  ActivityIcon,
  ArrowRightIcon,
  BellIcon,
  CheckCircle2Icon,
  CloudIcon,
  DatabaseIcon,
  FlameIcon,
  GlobeIcon,
  LaptopIcon,
  LockIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldAlertIcon,
  TrendingDownIcon,
  TrendingUpIcon,
  UsersIcon,
  ZapIcon,
} from "lucide-react"

import {
  CumulativeGrowthChart,
  FleetCompositionCard,
  HourlyActivityChart,
  RetentionCohortCard,
  TopActionsCard,
  TopDriveConsumersCard,
  UsageTrendsChart,
  actionColorVar,
  formatPlatformName,
  seriesVarAt,
  type ActionRankItem,
  type DistributionSlice,
  type DriveConsumerRankItem,
  type RetentionCohortRowData,
} from "@/components/admin/analytics-charts"
import { TelemetryInsightsSection } from "@/components/admin/telemetry-insights-section"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { formatBytes } from "@/components/conversation/text"
import { Notice } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ADMIN_AUDIT, ADMIN_DEVICES, ADMIN_DRIVE, ADMIN_PREVIEWS, ADMIN_USERS } from "@/lib/admin/paths"
import {
  fetchAdminAnalyticsLive,
  fetchAdminAnalyticsTrends,
  fetchAdminTelemetryInsights,
  type AdminAnalyticsDailyPoint,
  type AdminAnalyticsLive,
  type AdminAnalyticsTrends,
  type AdminMetricDelta,
  type AdminTelemetryInsights,
  type TelemetryChannelFilter,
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
  | "drive_upload_bytes"

type GrowthMetricKey = "cumulative_users" | "cumulative_devices"

const DAY_WINDOWS = [7, 14, 30, 90] as const

const METRIC_COLOR_VARS: Record<MetricKey, string> = {
  active_users: "var(--series-1)",
  tunnels_opened: "var(--series-7)",
  new_devices: "var(--series-3)",
  new_users: "var(--series-5)",
  previews_created: "var(--series-2)",
  mcp_calls: "var(--series-4)",
  drive_uploads: "var(--series-6)",
  drive_upload_bytes: "var(--series-8)",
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

function computeDeltaPct(current: number, previous: number): number | null {
  if (previous <= 0) return null
  return Math.round(((current - previous) / previous) * 1000) / 10
}

function formatDeltaLabel(deltaPct: number | null): string | null {
  if (deltaPct === null) return null
  const sign = deltaPct > 0 ? "+" : ""
  return `${sign}${deltaPct.toFixed(1)}%`
}

function DeltaPill({ deltaPct, label }: { deltaPct: number | null; label?: string }) {
  const formatted = formatDeltaLabel(deltaPct)
  if (!formatted) return null
  const positive = (deltaPct ?? 0) > 0
  const negative = (deltaPct ?? 0) < 0
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums",
        positive && "bg-success/15 text-success",
        negative && "bg-destructive/12 text-destructive",
        !positive && !negative && "bg-muted text-muted-foreground"
      )}
    >
      {positive ? (
        <TrendingUpIcon className="size-2.5" />
      ) : negative ? (
        <TrendingDownIcon className="size-2.5" />
      ) : null}
      {label ?? formatted}
    </span>
  )
}

function StatCard({
  icon: Icon,
  label,
  value,
  sublabel,
  footnote,
  badge,
  href,
  loading,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  value: string | number
  sublabel: string
  footnote?: string
  badge?: React.ReactNode
  href?: string
  loading?: boolean
}) {
  const inner = (
    <div className="flex h-full min-w-0 flex-col justify-between gap-3 rounded-card bg-card p-4 transition-colors hover:bg-card/80 sm:p-5">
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
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="font-heading text-2xl font-semibold tracking-tight text-foreground tabular-nums">
              {value}
            </div>
            {badge}
          </div>
          <p className="text-xs leading-snug text-muted-foreground tabular-nums">{sublabel}</p>
          {footnote && (
            <p className="text-[11px] leading-snug text-muted-foreground/85 tabular-nums">
              {footnote}
            </p>
          )}
        </div>
      )}
    </div>
  )
  if (href) {
    return (
      <Link
        href={href}
        className="block min-w-0 rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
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
  const [growthMetric, setGrowthMetric] = useState<GrowthMetricKey>("cumulative_users")
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const [hoveredGrowthIdx, setHoveredGrowthIdx] = useState<number | null>(null)
  const [live, setLive] = useState<AdminAnalyticsLive | null>(null)
  const [trends, setTrends] = useState<AdminAnalyticsTrends | null>(null)
  const [telemetryChannel, setTelemetryChannel] = useState<TelemetryChannelFilter | null>(null)
  const [telemetry, setTelemetry] = useState<AdminTelemetryInsights | null>(null)
  const [telemetrySupported, setTelemetrySupported] = useState(true)
  const [telemetryLoading, setTelemetryLoading] = useState(true)
  const [loading, setLoading] = useState(true)
  const [forcingFresh, setForcingFresh] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const tz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
    } catch {
      return "UTC"
    }
  }, [])

  // Tick every 15s so the "Updated Xs ago" cache freshness label stays accurate.
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 15_000)
    return () => window.clearInterval(id)
  }, [])

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const load = useCallback(
    async (opts?: { fresh?: boolean }) => {
      if (!activeAccountId || !activeServerUrl) return
      const fresh = Boolean(opts?.fresh)
      setLoading(true)
      if (fresh) setForcingFresh(true)
      setError(null)
      try {
        const token = await getFreshAccessToken()
        const [liveRes, trendsRes] = await Promise.all([
          fetchAdminAnalyticsLive(activeServerUrl, token, { fresh }),
          fetchAdminAnalyticsTrends(activeServerUrl, token, { days, tz, fresh }),
        ])
        setLive(liveRes)
        setTrends(trendsRes)
        setNowTick(Date.now())
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
        setForcingFresh(false)
      }
    },
    [activeAccountId, activeServerUrl, days, getFreshAccessToken, tz]
  )

  const loadTelemetry = useCallback(async () => {
    if (!activeAccountId || !activeServerUrl) return
    setTelemetryLoading(true)
    try {
      const token = await getFreshAccessToken()
      const res = await fetchAdminTelemetryInsights(activeServerUrl, token, {
        days,
        channel: telemetryChannel,
      })
      if (res === null) {
        setTelemetrySupported(false)
        setTelemetry(null)
      } else {
        setTelemetrySupported(true)
        setTelemetry(res)
      }
    } catch {
      // Non-blocking: never fail the primary admin overview when telemetry cannot be fetched.
      setTelemetry(null)
    } finally {
      setTelemetryLoading(false)
    }
  }, [activeAccountId, activeServerUrl, days, getFreshAccessToken, telemetryChannel])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load])

  useEffect(() => {
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadTelemetry()
    })
    return () => {
      alive = false
    }
  }, [loadTelemetry])

  const formatAgo = useCallback(
    (iso: string | null | undefined) => {
      if (!iso) return t("admin.analytics.justNow")
      const ms = nowTick - Date.parse(iso)
      if (!Number.isFinite(ms) || ms < 5000) return t("admin.analytics.justNow")
      const secs = Math.floor(ms / 1000)
      if (secs < 60) return t("admin.analytics.secondsAgo", { count: secs })
      return t("admin.analytics.minutesAgo", { count: Math.floor(secs / 60) })
    },
    [nowTick, t]
  )

  const metrics: readonly { key: MetricKey; label: string }[] = [
    { key: "active_users", label: t("admin.analytics.metricActiveUsers") },
    { key: "tunnels_opened", label: t("admin.analytics.metricTunnels") },
    { key: "new_devices", label: t("admin.analytics.metricNewDevices") },
    { key: "new_users", label: t("admin.analytics.metricNewUsers") },
    { key: "previews_created", label: t("admin.analytics.metricPreviews") },
    { key: "mcp_calls", label: t("admin.analytics.metricMcp") },
    { key: "drive_uploads", label: t("admin.analytics.metricDrive") },
    { key: "drive_upload_bytes", label: t("admin.analytics.metricUploadBytes") },
  ]

  const isBytesMetric = metric === "drive_upload_bytes"
  const formatMetricVal = useCallback(
    (v: number) => (isBytesMetric ? formatBytes(v) : String(v)),
    [isBytesMetric]
  )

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

  const activeMetricComparison: AdminMetricDelta | null = useMemo(() => {
    if (!trends?.comparison || metric === "active_users") return null
    return trends.comparison[metric] ?? null
  }, [trends, metric])

  const growthPoints = useMemo(
    () => series.map((pt) => ({ date: pt.date, value: pt[growthMetric] })),
    [series, growthMetric]
  )
  const activeGrowthPoint =
    hoveredGrowthIdx != null && growthPoints[hoveredGrowthIdx]
      ? growthPoints[hoveredGrowthIdx]
      : growthPoints[growthPoints.length - 1] ?? null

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

  const clientPlatformSlices = useMemo<DistributionSlice[]>(() => {
    if (!live) return []
    const allPlats = live.clients_by_platform ?? {}
    const activePlats = live.active_clients_30d_by_platform ?? {}
    const keys = Array.from(new Set([...Object.keys(allPlats), ...Object.keys(activePlats)]))
    return keys
      .map((plat) => ({
        plat,
        total: allPlats[plat] ?? 0,
        active30d: activePlats[plat] ?? 0,
      }))
      .sort((a, b) => b.active30d - a.active30d || b.total - a.total)
      .map((entry, idx) => ({
        key: entry.plat,
        label: formatPlatformName(entry.plat),
        count: entry.total,
        sublabel: `${entry.active30d}/${entry.total}`,
        colorVar: seriesVarAt(idx + 2),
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
        href: `${ADMIN_AUDIT}?action=${encodeURIComponent(a.key)}`,
      }
    })
  }, [trends, t])

  const topActionsTotal = useMemo(
    () => topActionItems.reduce((sum, item) => sum + item.count, 0),
    [topActionItems]
  )

  const topDriveItems = useMemo<DriveConsumerRankItem[]>(() => {
    return (live?.top_drive_users ?? []).map((u) => ({
      userId: u.user_id,
      label: u.display_name || u.email || u.user_id,
      sublabel: u.email ? `${u.email} · ${u.user_id}` : u.user_id,
      usedBytes: u.used_bytes,
      formattedBytes: formatBytes(u.used_bytes),
      fileCount: u.file_count,
      href: `${ADMIN_DRIVE}?user_id=${encodeURIComponent(u.user_id)}`,
    }))
  }, [live])

  const retentionRows = useMemo<RetentionCohortRowData[]>(() => {
    return (trends?.retention ?? []).map((c) => ({
      cohortStart: c.cohort_start,
      cohortEnd: c.cohort_end,
      cohortSize: c.cohort_size,
      d1Rate: c.d1_rate,
      d7Rate: c.d7_rate,
      d30Rate: c.d30_rate,
    }))
  }, [trends])

  const userWowDelta = live ? computeDeltaPct(live.new_users_7d, live.new_users_prev_7d) : null
  const activationPct =
    live && live.total_users > 0
      ? Math.round((live.users_with_devices / live.total_users) * 100)
      : 0

  const cacheSourceLabel = useMemo(() => {
    const src = trends?.cache_source ?? live?.cache_source
    if (src === "prewarm") return t("admin.analytics.cachePrewarm")
    if (src === "cache" || trends?.cache_hit || live?.cache_hit) return t("admin.analytics.cacheHit")
    return t("admin.analytics.cacheLive")
  }, [live, trends, t])

  const pushReady = live?.push_queues?.ready ?? 0
  const pushDelayed = live?.push_queues?.delayed ?? 0
  const pushDead = live?.push_queues?.dead ?? 0

  const adminOverviewCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!error) return []
    return [
      {
        id: "admin-overview-error",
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

  const hasStatusScope = useStatusCapsuleNotice("admin-overview", adminOverviewCapsuleItems, 60)

  return (
    <PageContainer className="max-w-6xl gap-6">
      <PageHeader
        title={t("admin.overview.title")}
        description={t("admin.overview.description")}
        actions={
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <div className="inline-flex max-w-full items-center overflow-x-auto rounded-full bg-card p-1">
              {DAY_WINDOWS.map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => setDays(w)}
                  className={cn(
                    "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                    days === w
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {t("admin.analytics.days", { n: w })}
                </button>
              ))}
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => {
                void load()
                void loadTelemetry()
              }}
            >
              <RefreshCwIcon className={cn("size-3.5", loading && !forcingFresh && "animate-spin")} />
              {t("common.refresh")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={loading}
              onClick={() => {
                void load({ fresh: true })
                void loadTelemetry()
              }}
            >
              <ZapIcon className={cn("size-3.5", forcingFresh && "animate-pulse")} />
              {t("admin.analytics.forceRefresh")}
            </Button>
          </div>
        }
      />

      {/* Cache Freshness & Rollup Performance Strip */}
      {(live || trends) && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-2xl bg-card px-4 py-2.5 text-xs text-muted-foreground">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge
              variant={
                (trends?.cache_source ?? live?.cache_source) === "prewarm"
                  ? "secondary"
                  : "outline"
              }
              className="gap-1 font-normal"
            >
              <FlameIcon className="size-3 text-primary" />
              {cacheSourceLabel}
            </Badge>
            <span className="tabular-nums">
              {t("admin.analytics.cacheUpdatedAgo", {
                ago: formatAgo(trends?.cached_at ?? live?.cached_at),
              })}
            </span>
          </div>
          {trends && (
            <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs tabular-nums break-words">
              <DatabaseIcon className="size-3 shrink-0 text-muted-foreground/80" />
              {t("admin.analytics.rollupHint", {
                reused: trends.rollup_days_reused,
                computed: trends.rollup_days_computed,
                ms: trends.compute_ms,
              })}
            </span>
          )}
        </div>
      )}

      {!hasStatusScope && error && <Notice tone="error">{error}</Notice>}

      {/* Row 1: Primary KPI Grid */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          icon={UsersIcon}
          label={t("admin.analytics.totalUsers")}
          value={live?.total_users ?? "—"}
          badge={
            userWowDelta !== null ? (
              <DeltaPill
                deltaPct={userWowDelta}
                label={t("admin.analytics.wowDelta", {
                  delta: formatDeltaLabel(userWowDelta) ?? "",
                })}
              />
            ) : null
          }
          sublabel={
            live
              ? t("admin.analytics.activeWindow", {
                  d1: live.active_users_24h,
                  d7: live.active_users_7d,
                  d30: live.active_users_30d,
                })
              : "—"
          }
          footnote={
            live
              ? `${t("admin.analytics.stickiness")}: ${live.dau_mau_ratio.toFixed(1)}% · ${t("admin.analytics.wauMau")}: ${live.wau_mau_ratio.toFixed(1)}%`
              : undefined
          }
          href={ADMIN_USERS}
          loading={loading && !live}
        />
        <StatCard
          icon={LaptopIcon}
          label={t("admin.analytics.onlineDevices")}
          value={live?.online_devices ?? "—"}
          badge={
            live && live.total_devices > 0 ? (
              <Badge variant="outline" className="gap-1 font-mono text-[10px] font-normal">
                <LockIcon className="size-2.5 text-primary" />
                {t("admin.analytics.e2eeAdoption", { pct: live.e2ee_device_ratio.toFixed(0) })}
              </Badge>
            ) : null
          }
          sublabel={
            live
              ? t("admin.analytics.devicesBreakdown", {
                  total: live.total_devices,
                  enc: live.online_encrypted_devices,
                  norm: live.online_normal_devices,
                })
              : "—"
          }
          footnote={
            live
              ? t("admin.analytics.activatedUsers", {
                  count: live.users_with_devices,
                  pct: activationPct,
                })
              : undefined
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
          badge={
            trends?.comparison?.drive_upload_bytes?.delta_pct != null ? (
              <DeltaPill deltaPct={trends.comparison.drive_upload_bytes.delta_pct} />
            ) : null
          }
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

      {/* Row 2: Daily Activity Trends + Cumulative Growth Curve */}
      <div className="grid min-w-0 gap-4 xl:grid-cols-12">
        <section className="min-w-0 space-y-4 rounded-card bg-card p-4 sm:p-5 xl:col-span-7">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-0.5">
              <h2 className="text-sm font-semibold text-foreground">
                {t("admin.analytics.trendsTitle")}
              </h2>
              <p className="text-xs text-muted-foreground">{t("admin.analytics.trendsDesc")}</p>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums">
              <div>
                <span className="text-muted-foreground">{t("admin.analytics.periodTotal")}: </span>
                <span className="font-semibold text-foreground">
                  {formatMetricVal(periodTotal)}
                </span>
              </div>
              <div>
                <span className="text-muted-foreground">{t("admin.analytics.peakDay")}: </span>
                <span className="font-semibold text-foreground">{formatMetricVal(peakVal)}</span>
              </div>
              {activeMetricComparison?.delta_pct != null && (
                <DeltaPill
                  deltaPct={activeMetricComparison.delta_pct}
                  label={t("admin.analytics.periodDelta", {
                    days,
                    delta: formatDeltaLabel(activeMetricComparison.delta_pct) ?? "",
                  })}
                />
              )}
              {activePoint && (
                <Badge variant="secondary" className="gap-1.5 font-mono text-[11px] tabular-nums">
                  <span
                    className="size-2 rounded-full"
                    style={{ backgroundColor: METRIC_COLOR_VARS[metric] }}
                  />
                  {activePoint.date} · {formatMetricVal(activePoint.value)}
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
              formatValue={formatMetricVal}
            />
          )}
        </section>

        <section className="flex min-w-0 flex-col justify-between gap-4 rounded-card bg-card p-4 sm:p-5 xl:col-span-5">
          <div className="space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5">
                <h2 className="text-sm font-semibold text-foreground">
                  {t("admin.analytics.growthTitle")}
                </h2>
                <p className="text-xs text-muted-foreground">{t("admin.analytics.growthDesc")}</p>
              </div>
              {activeGrowthPoint && (
                <Badge variant="secondary" className="gap-1.5 font-mono text-[11px] tabular-nums">
                  <span
                    className="size-2 rounded-full"
                    style={{
                      backgroundColor:
                        growthMetric === "cumulative_users"
                          ? "var(--series-5)"
                          : "var(--series-3)",
                    }}
                  />
                  {activeGrowthPoint.date} · {activeGrowthPoint.value}
                </Badge>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {(
                [
                  ["cumulative_users", t("admin.analytics.growthUsers"), "var(--series-5)"],
                  ["cumulative_devices", t("admin.analytics.growthDevices"), "var(--series-3)"],
                ] as const
              ).map(([key, label, colorVar]) => {
                const selected = growthMetric === key
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setGrowthMetric(key)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                      selected
                        ? "bg-foreground text-background"
                        : "bg-background text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <span
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: colorVar }}
                    />
                    {label}
                  </button>
                )
              })}
            </div>
          </div>

          {loading && growthPoints.length === 0 ? (
            <Skeleton className="h-44 w-full rounded-2xl" />
          ) : growthPoints.length === 0 ? (
            <div className="flex h-44 items-center justify-center text-xs text-muted-foreground">
              {t("admin.analytics.noData")}
            </div>
          ) : (
            <CumulativeGrowthChart
              points={growthPoints}
              colorVar={
                growthMetric === "cumulative_users" ? "var(--series-5)" : "var(--series-3)"
              }
              ariaLabel={t("admin.analytics.growthTitle")}
              hoveredIdx={hoveredGrowthIdx}
              onHoverIdx={setHoveredGrowthIdx}
            />
          )}
        </section>
      </div>

      {/* Row 3: 24-Hour Peak Distribution & Weekly Retention Cohorts */}
      <div className="grid min-w-0 gap-4 lg:grid-cols-12">
        <section className="flex min-w-0 flex-col justify-between gap-4 rounded-card bg-card p-4 sm:p-5 lg:col-span-6">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">
              {t("admin.analytics.hourlyTitle")}
            </h3>
            <p className="text-xs text-muted-foreground">{t("admin.analytics.hourlyDesc")}</p>
          </div>
          {loading && !trends ? (
            <Skeleton className="h-36 w-full rounded-2xl" />
          ) : (
            <HourlyActivityChart
              hours={trends?.hourly_activity ?? []}
              emptyLabel={t("admin.analytics.hourlyEmpty")}
              ariaLabel={t("admin.analytics.hourlyTitle")}
              peakSummary={(hour, count) => t("admin.analytics.hourlyPeak", { hour, count })}
            />
          )}
        </section>

        <div className="min-w-0 lg:col-span-6">
          <RetentionCohortCard
            title={t("admin.analytics.retentionTitle")}
            description={t("admin.analytics.retentionDesc")}
            emptyLabel={error && !live ? t("admin.analytics.loadFailedData") : loading && !live ? t("common.loading") : t("admin.analytics.noData")}
            headers={{
              cohort: t("admin.analytics.retentionCohort"),
              size: t("admin.analytics.retentionSize"),
              d1: t("admin.analytics.retentionD1"),
              d7: t("admin.analytics.retentionD7"),
              d30: t("admin.analytics.retentionD30"),
            }}
            rows={retentionRows}
          />
        </div>
      </div>

      {/* Row 4: Fleet + Client Ecosystem, Top Drive Consumers & Ranked Control Actions */}
      <div className="grid min-w-0 gap-4 md:grid-cols-12">
        <div className="flex min-w-0 md:col-span-5">
          <FleetCompositionCard
            title={t("admin.analytics.fleetDistribution")}
            modeHeading={t("admin.analytics.byMode")}
            platformHeading={t("admin.analytics.byPlatform")}
            clientPlatformsHeading={t("admin.analytics.clientPlatforms")}
            versionHeading={t("admin.analytics.connectorVersions")}
            totalLabel={t("admin.analytics.fleetTotal")}
            emptyLabel={error && !live ? t("admin.analytics.loadFailedData") : loading && !live ? t("common.loading") : t("admin.analytics.noData")}
            modes={modeSlices}
            platforms={platformSlices}
            clientPlatforms={clientPlatformSlices}
            versions={versionSlices}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-4 md:col-span-7">
          {live?.drive_enabled && (
            <TopDriveConsumersCard
              title={t("admin.analytics.topDriveTitle")}
              description={t("admin.analytics.topDriveDesc")}
              emptyLabel={t("admin.analytics.topDriveEmpty")}
              items={topDriveItems}
            />
          )}
          <TopActionsCard
            title={t("admin.analytics.topActions")}
            totalSummary={t("admin.analytics.topActionsTotal", { n: topActionsTotal })}
            emptyLabel={error && !live ? t("admin.analytics.loadFailedData") : loading && !live ? t("common.loading") : t("admin.analytics.noData")}
            items={topActionItems}
          />
        </div>
      </div>

      {/* Row 5: Product Experience Insights (Anonymous Telemetry) */}
      <TelemetryInsightsSection
        data={telemetry}
        supported={telemetrySupported}
        loading={telemetryLoading}
        days={days}
        channel={telemetryChannel}
        onChannelChange={setTelemetryChannel}
      />

      {/* Row 6: Infrastructure, Push Queues & Prewarmer Health Bar */}
      <section className="flex min-w-0 flex-wrap items-center justify-between gap-4 rounded-card bg-card px-4 py-4 text-xs sm:px-5">
        <div className="flex flex-wrap items-center gap-2.5">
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
          ).map(([name, ok]) => {
            const state = !live ? (loading ? "loading" : "unknown") : ok ? "ok" : "degraded"
            return (
              <Badge
                key={name}
                variant={state === "degraded" ? "destructive" : state === "ok" ? "secondary" : "outline"}
                className="gap-1 font-normal"
              >
                {state === "ok" ? (
                  <CheckCircle2Icon className="size-3 text-success" />
                ) : state === "degraded" ? (
                  <ShieldAlertIcon className="size-3" />
                ) : null}
                {name}:{" "}
                {state === "ok"
                  ? t("admin.analytics.healthy")
                  : state === "degraded"
                    ? t("admin.analytics.degraded")
                    : state === "loading"
                      ? t("common.loading")
                      : t("admin.analytics.unknown")}
              </Badge>
            )
          })}
          <Badge
            variant={pushDead > 0 ? "destructive" : "secondary"}
            className="gap-1 font-normal tabular-nums"
          >
            <BellIcon className="size-3" />
            {t("admin.analytics.pushQueues")}:{" "}
            {t("admin.analytics.pushQueueDetail", {
              ready: pushReady,
              delayed: pushDelayed,
              dead: pushDead,
            })}
          </Badge>
          {live && (
            <Badge variant="outline" className="gap-1 font-normal">
              <FlameIcon className={cn("size-3", live.prewarm_enabled ? "text-success" : "text-muted-foreground")} />
              {live.prewarm_enabled
                ? t("admin.analytics.prewarmStatusOn")
                : t("admin.analytics.prewarmStatusOff")}
            </Badge>
          )}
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
