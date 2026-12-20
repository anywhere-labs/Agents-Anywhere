"use client"

// Admin Dashboard — Product Experience Insights (anonymous telemetry & diagnostics).
// Renders channel-filtered anonymous environment, Android WebView milestone breakdown,
// built-in Agent ecosystem footprint, core feature ranking, connection success/latency buckets,
// Agent lifecycle reliability, and client error modules. Gracefully handles 404 on older servers.

import { useMemo } from "react"
import {
  ActivityIcon,
  AlertTriangleIcon,
  BotIcon,
  CpuIcon,
  GlobeIcon,
  LayersIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  SparklesIcon,
  WifiIcon,
} from "lucide-react"

import { formatPlatformName, seriesVarAt } from "@/components/admin/analytics-charts"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import type {
  AdminTelemetryInsights,
  TelemetryChannelFilter,
} from "@/lib/api/control-http"
import type { MessageKey } from "@/lib/i18n"
import { cn } from "@/lib/utils"

const CHANNEL_FILTERS: readonly {
  id: TelemetryChannelFilter | null
  labelKey: MessageKey
}[] = [
  { id: null, labelKey: "admin.telemetry.channelAll" },
  { id: "release", labelKey: "admin.telemetry.channelRelease" },
  { id: "beta", labelKey: "admin.telemetry.channelBeta" },
  { id: "alpha", labelKey: "admin.telemetry.channelAlpha" },
]

const LATENCY_BUCKET_ORDER = ["<300ms", "300ms-1s", "1-3s", ">3s"] as const
const LATENCY_BUCKET_COLORS: Record<(typeof LATENCY_BUCKET_ORDER)[number], string> = {
  "<300ms": "var(--series-3)",
  "300ms-1s": "var(--series-1)",
  "1-3s": "var(--series-2)",
  ">3s": "var(--series-8)",
}

const KNOWN_FEATURE_LABEL_KEYS: Record<string, MessageKey> = {
  terminal: "admin.telemetry.feature.terminal",
  files: "admin.telemetry.feature.files",
  git_diff: "admin.telemetry.feature.git_diff",
  side_browser: "admin.telemetry.feature.side_browser",
  port_preview: "admin.telemetry.feature.port_preview",
  rewind: "admin.telemetry.feature.rewind",
  fork: "admin.telemetry.feature.fork",
  steer: "admin.telemetry.feature.steer",
  export_context: "admin.telemetry.feature.export_context",
  mentions: "admin.telemetry.feature.mentions",
  voice_input: "admin.telemetry.feature.voice_input",
  attachments: "admin.telemetry.feature.attachments",
  orches_local: "admin.telemetry.feature.orches_local",
  orches_cloud: "admin.telemetry.feature.orches_cloud",
  push_notifications: "admin.telemetry.feature.push_notifications",
  live_activity: "admin.telemetry.feature.live_activity",
  lan_pairing: "admin.telemetry.feature.lan_pairing",
  device_share: "admin.telemetry.feature.device_share",
}

const KNOWN_CONNECTION_LABEL_KEYS: Record<string, MessageKey> = {
  cloud: "admin.telemetry.conn.cloud",
  lan: "admin.telemetry.conn.lan",
  lan_relay: "admin.telemetry.conn.lan_relay",
  local: "admin.telemetry.conn.local",
}

const KNOWN_LIFECYCLE_OP_KEYS: Record<string, MessageKey> = {
  install: "admin.telemetry.op.install",
  update: "admin.telemetry.op.update",
  launch: "admin.telemetry.op.launch",
  turn: "admin.telemetry.op.turn",
}

const KNOWN_AGENT_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  dsh: "DSH",
  pi: "Pi",
  workbuddy: "WorkBuddy",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  cursor: "Cursor",
  kiro: "Kiro",
  qwen: "Qwen Code",
  auggie: "Auggie",
  amp: "Amp",
  goose: "Goose",
  kimi: "Kimi CLI",
  copilot: "GitHub Copilot",
  codebuddy: "CodeBuddy",
  doubao: "Doubao",
  qoder: "Qoder",
  custom: "Custom",
}

function formatAgentDisplayName(agentId: string): string {
  return KNOWN_AGENT_DISPLAY_NAMES[agentId.toLowerCase()] ?? agentId
}

export function parseWebViewMajorNumber(rawKey: string): number | null {
  const match = /^[Mm]?(\d{1,4})$/.exec(rawKey.trim())
  if (!match) return null
  const num = Number(match[1])
  return Number.isFinite(num) && num > 0 ? num : null
}

function formatWebViewLabel(rawKey: string): string {
  const major = parseWebViewMajorNumber(rawKey)
  return major !== null ? `M${major}` : rawKey
}

function webViewMilestoneKind(major: number | null): "legacy" | "ime" | "overscroll" | "other" {
  if (major === null) return "other"
  if (major <= 138) return "legacy"
  if (major <= 143) return "ime"
  return "overscroll"
}

export function summarizeTelemetryKpis(data: AdminTelemetryInsights | null) {
  if (!data) {
    return {
      activeDevices: 0,
      totalEvents: 0,
      installedAgentsCount: 0,
      activeAgentsCount: 0,
      connectionOk: 0,
      connectionTotal: 0,
      connectionRatePct: null as number | null,
    }
  }
  const installedBuiltin = new Set(
    data.agents_installed
      .filter((a) => a.key !== "custom" && (a.devices > 0 || a.events > 0))
      .map((a) => a.key)
  )
  const activeBuiltin = new Set(
    data.agents_active
      .filter((a) => a.agent_id !== "custom" && (a.sessions > 0 || a.turns > 0 || a.devices > 0))
      .map((a) => a.agent_id)
  )
  let connectionOk = 0
  let connectionTotal = 0
  for (const conn of data.connections) {
    connectionOk += conn.ok_count
    connectionTotal += conn.ok_count + conn.error_count
  }
  const connectionRatePct =
    connectionTotal > 0 ? Math.round((connectionOk / connectionTotal) * 1000) / 10 : null

  return {
    activeDevices: data.active_anon_devices,
    totalEvents: data.total_events,
    installedAgentsCount: installedBuiltin.size,
    activeAgentsCount: activeBuiltin.size,
    connectionOk,
    connectionTotal,
    connectionRatePct,
  }
}

export function TelemetryInsightsSection({
  data,
  supported,
  loading,
  days,
  channel,
  onChannelChange,
}: {
  data: AdminTelemetryInsights | null
  supported: boolean
  loading: boolean
  days: number
  channel: TelemetryChannelFilter | null
  onChannelChange: (channel: TelemetryChannelFilter | null) => void
}) {
  const { t } = useI18n()

  const kpis = useMemo(() => summarizeTelemetryKpis(data), [data])

  const channelCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const entry of data?.by_channel ?? []) {
      map.set(entry.key, entry.count)
    }
    return map
  }, [data?.by_channel])

  // Group app_versions by platform
  const versionsByPlatform = useMemo(() => {
    const groups = new Map<
      string,
      {
        platform: string
        totalDevices: number
        items: { version: string; devices: number; events: number }[]
      }
    >()
    for (const item of data?.app_versions ?? []) {
      const platform = item.platform || "unknown"
      let group = groups.get(platform)
      if (!group) {
        group = { platform, totalDevices: 0, items: [] }
        groups.set(platform, group)
      }
      group.totalDevices += item.devices
      group.items.push({ version: item.key, devices: item.devices, events: item.events })
    }
    const list = Array.from(groups.values())
    for (const group of list) {
      group.items.sort((a, b) => b.devices - a.devices || b.events - a.events)
    }
    list.sort((a, b) => b.totalDevices - a.totalDevices)
    return list
  }, [data?.app_versions])

  // Android WebView milestones & sorted items
  const webviewBreakdown = useMemo(() => {
    const raw = data?.android_webviews ?? []
    const items = raw
      .map((item) => {
        const major = parseWebViewMajorNumber(item.key)
        return {
          key: item.key,
          label: formatWebViewLabel(item.key),
          major,
          milestone: webViewMilestoneKind(major),
          devices: item.devices,
          events: item.events,
          isHighlighted: major === 133 || major === 139 || (major !== null && major >= 144),
        }
      })
      .sort((a, b) => b.devices - a.devices || (b.major ?? 0) - (a.major ?? 0))

    const totalDevices = items.reduce((sum, item) => sum + item.devices, 0)
    let legacy = 0
    let ime = 0
    let overscroll = 0
    for (const item of items) {
      if (item.milestone === "legacy") legacy += item.devices
      else if (item.milestone === "ime") ime += item.devices
      else if (item.milestone === "overscroll") overscroll += item.devices
    }
    return { items, totalDevices, legacy, ime, overscroll }
  }, [data?.android_webviews])

  // Merge built-in Agent installed & active stats
  const agentEcosystemRows = useMemo(() => {
    const map = new Map<
      string,
      {
        agentId: string
        installedDevices: number
        sessions: number
        turns: number
        activeDevices: number
      }
    >()
    for (const item of data?.agents_installed ?? []) {
      map.set(item.key, {
        agentId: item.key,
        installedDevices: item.devices,
        sessions: 0,
        turns: 0,
        activeDevices: 0,
      })
    }
    for (const item of data?.agents_active ?? []) {
      const existing = map.get(item.agent_id)
      if (existing) {
        existing.sessions = item.sessions
        existing.turns = item.turns
        existing.activeDevices = item.devices
      } else {
        map.set(item.agent_id, {
          agentId: item.agent_id,
          installedDevices: 0,
          sessions: item.sessions,
          turns: item.turns,
          activeDevices: item.devices,
        })
      }
    }
    return Array.from(map.values()).sort(
      (a, b) =>
        b.turns - a.turns ||
        b.sessions - a.sessions ||
        b.installedDevices - a.installedDevices
    )
  }, [data?.agents_active, data?.agents_installed])

  const featureItems = useMemo(() => {
    const sorted = [...(data?.features ?? [])].sort(
      (a, b) => b.events - a.events || b.devices - a.devices
    )
    const maxEvents = sorted[0]?.events ?? 1
    return sorted.slice(0, 12).map((item, idx) => {
      const labelKey = KNOWN_FEATURE_LABEL_KEYS[item.key]
      return {
        key: item.key,
        label: labelKey ? t(labelKey) : item.key,
        events: item.events,
        devices: item.devices,
        pct: Math.max(4, Math.round((item.events / Math.max(1, maxEvents)) * 100)),
        colorVar: seriesVarAt(idx),
      }
    })
  }, [data?.features, t])

  const lifecycleRows = useMemo(() => {
    return [...(data?.agent_lifecycle ?? [])]
      .sort((a, b) => b.ok_count + b.error_count - (a.ok_count + a.error_count))
      .slice(0, 12)
  }, [data?.agent_lifecycle])

  const clientErrorRows = useMemo(() => {
    return [...(data?.client_errors ?? [])]
      .sort((a, b) => b.events - a.events || b.devices - a.devices)
      .slice(0, 10)
  }, [data?.client_errors])

  if (!supported && !loading) {
    return (
      <section
        data-slot="admin-telemetry-section"
        className="rounded-card bg-card px-4 py-4 text-xs text-muted-foreground sm:px-5"
      >
        <div className="flex items-center gap-2">
          <SparklesIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="font-medium text-foreground">{t("admin.telemetry.title")}</span>
          <span>·</span>
          <span>{t("admin.telemetry.unsupported")}</span>
        </div>
      </section>
    )
  }

  return (
    <section data-slot="admin-telemetry-section" className="space-y-4">
      {/* Header & Channel Filter Pills */}
      <div className="flex flex-wrap items-start justify-between gap-3 pt-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <SparklesIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {t("admin.telemetry.title")}
            </h2>
          </div>
          <p className="text-xs text-muted-foreground">{t("admin.telemetry.description")}</p>
        </div>

        <div
          role="group"
          aria-label={t("admin.telemetry.title")}
          className="inline-flex max-w-full items-center overflow-x-auto rounded-full bg-card p-1"
        >
          {CHANNEL_FILTERS.map((opt) => {
            const active = channel === opt.id
            const count = opt.id ? channelCounts.get(opt.id) : undefined
            return (
              <button
                key={opt.id ?? "all"}
                type="button"
                aria-pressed={active}
                onClick={() => onChannelChange(opt.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  active
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span>{t(opt.labelKey)}</span>
                {count !== undefined && count > 0 && (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {count}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </div>

      {/* KPI Row */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <TelemetryKpiCard
          icon={CpuIcon}
          label={t("admin.telemetry.kpiActiveDevices")}
          value={data ? kpis.activeDevices : "—"}
          sublabel={t("admin.telemetry.kpiActiveDevicesSub", { days })}
          loading={loading && !data}
        />
        <TelemetryKpiCard
          icon={ActivityIcon}
          label={t("admin.telemetry.kpiTotalEvents")}
          value={data ? kpis.totalEvents : "—"}
          sublabel={t("admin.telemetry.kpiTotalEventsSub", { days })}
          loading={loading && !data}
        />
        <TelemetryKpiCard
          icon={BotIcon}
          label={t("admin.telemetry.kpiBuiltinAgents")}
          value={data ? kpis.installedAgentsCount : "—"}
          sublabel={t("admin.telemetry.kpiBuiltinAgentsSub", {
            installed: kpis.installedAgentsCount,
            active: kpis.activeAgentsCount,
          })}
          loading={loading && !data}
        />
        <TelemetryKpiCard
          icon={ShieldCheckIcon}
          label={t("admin.telemetry.kpiConnectionSuccess")}
          value={
            data
              ? kpis.connectionRatePct !== null
                ? `${kpis.connectionRatePct.toFixed(1)}%`
                : "—"
              : "—"
          }
          sublabel={t("admin.telemetry.kpiConnectionSuccessSub", {
            ok: kpis.connectionOk,
            total: kpis.connectionTotal,
          })}
          loading={loading && !data}
        />
      </div>

      {/* Row A: Client Versions by Platform + Android WebView Distribution */}
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-12">
        <div className="flex min-w-0 flex-col gap-4 rounded-card bg-card p-4 sm:p-5 lg:col-span-7">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <LayersIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-foreground">
                {t("admin.telemetry.clientVersionsTitle")}
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("admin.telemetry.clientVersionsDesc")}
            </p>
          </div>

          {loading && !data ? (
            <Skeleton className="h-36 w-full rounded-2xl" />
          ) : versionsByPlatform.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t("admin.telemetry.noData")}
            </p>
          ) : (
            <div className="space-y-3.5">
              {versionsByPlatform.map((group) => (
                <div key={group.platform} className="space-y-2 rounded-xl bg-background/60 p-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">
                      {formatPlatformName(group.platform)}
                    </span>
                    <span className="font-mono text-muted-foreground tabular-nums">
                      {t("admin.telemetry.devicesCount", { count: group.totalDevices })}
                    </span>
                  </div>
                  <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-surface-raised">
                    {group.items.slice(0, 6).map((item, idx) => {
                      const pct =
                        group.totalDevices > 0
                          ? (item.devices / group.totalDevices) * 100
                          : 0
                      return (
                        <div
                          key={item.version}
                          className="h-full first:rounded-l-full last:rounded-r-full"
                          style={{
                            width: `${Math.max(4, pct)}%`,
                            backgroundColor: seriesVarAt(idx),
                          }}
                        />
                      )
                    })}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {group.items.slice(0, 6).map((item, idx) => {
                      const pct =
                        group.totalDevices > 0
                          ? Math.round((item.devices / group.totalDevices) * 100)
                          : 0
                      return (
                        <span
                          key={item.version}
                          className="inline-flex items-center gap-1.5 rounded-full bg-card px-2.5 py-0.5 text-xs tabular-nums"
                        >
                          <span
                            className="size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: seriesVarAt(idx) }}
                          />
                          <span className="font-mono text-foreground">{item.version}</span>
                          <span className="text-muted-foreground">
                            {item.devices} ({pct}%)
                          </span>
                        </span>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-4 rounded-card bg-card p-4 sm:p-5 lg:col-span-5">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <SmartphoneIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-foreground">
                {t("admin.telemetry.webviewTitle")}
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">{t("admin.telemetry.webviewDesc")}</p>
          </div>

          {loading && !data ? (
            <Skeleton className="h-36 w-full rounded-2xl" />
          ) : webviewBreakdown.items.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t("admin.telemetry.noData")}
            </p>
          ) : (
            <div className="space-y-3.5">
              {/* Milestone summary strip (<=M138 / M139-143 / M144+) */}
              <div className="grid grid-cols-3 gap-2">
                {[
                  {
                    id: "legacy",
                    label: t("admin.telemetry.webviewMilestoneLegacy"),
                    count: webviewBreakdown.legacy,
                    tone: "text-warning",
                  },
                  {
                    id: "ime",
                    label: t("admin.telemetry.webviewMilestoneIme"),
                    count: webviewBreakdown.ime,
                    tone: "text-foreground",
                  },
                  {
                    id: "overscroll",
                    label: t("admin.telemetry.webviewMilestoneOverscroll"),
                    count: webviewBreakdown.overscroll,
                    tone: "text-success",
                  },
                ].map((bucket) => {
                  const pct =
                    webviewBreakdown.totalDevices > 0
                      ? Math.round((bucket.count / webviewBreakdown.totalDevices) * 100)
                      : 0
                  return (
                    <div
                      key={bucket.id}
                      className="min-w-0 rounded-xl bg-background/60 px-2.5 py-2 text-xs tabular-nums"
                    >
                      <div className={cn("font-mono text-sm font-semibold", bucket.tone)}>
                        {pct}%
                      </div>
                      <div className="mt-0.5 text-[11px] leading-tight whitespace-nowrap text-muted-foreground">
                        {bucket.label}
                      </div>
                    </div>
                  )
                })}
              </div>

              <div className="space-y-2">
                {webviewBreakdown.items.slice(0, 8).map((item, idx) => {
                  const pct =
                    webviewBreakdown.totalDevices > 0
                      ? Math.round((item.devices / webviewBreakdown.totalDevices) * 100)
                      : 0
                  const barColor =
                    item.milestone === "legacy"
                      ? "var(--series-2)"
                      : item.milestone === "overscroll"
                        ? "var(--series-3)"
                        : seriesVarAt(idx)
                  return (
                    <div key={item.key} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono font-medium text-foreground">
                            {item.label}
                          </span>
                          {item.isHighlighted && (
                            <Badge variant="outline" className="h-4 px-1.5 font-mono text-xs font-normal">
                              {item.milestone === "legacy"
                                ? "≤138"
                                : item.milestone === "ime"
                                  ? "IME"
                                  : "144+"}
                            </Badge>
                          )}
                        </div>
                        <span className="font-mono text-muted-foreground">
                          {item.devices} · {pct}%
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-raised">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.max(4, pct)}%`,
                            backgroundColor: barColor,
                          }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Row B: Built-in Agent Ecosystem + Top Features */}
      <div className="grid min-w-0 gap-4 lg:grid-cols-12">
        <div className="flex min-w-0 flex-col gap-3 rounded-card bg-card p-4 sm:p-5 lg:col-span-7">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <BotIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-foreground">
                {t("admin.telemetry.agentsTitle")}
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">{t("admin.telemetry.agentsDesc")}</p>
          </div>

          {loading && !data ? (
            <Skeleton className="h-44 w-full rounded-2xl" />
          ) : agentEcosystemRows.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t("admin.telemetry.noData")}
            </p>
          ) : (
            <div className="min-w-0 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border/60 text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">{t("admin.telemetry.agentColName")}</th>
                    <th className="px-2 py-2 text-right font-medium">
                      {t("admin.telemetry.agentColInstalled")}
                    </th>
                    <th className="px-2 py-2 text-right font-medium">
                      {t("admin.telemetry.agentColSessions")}
                    </th>
                    <th className="px-2 py-2 text-right font-medium">
                      {t("admin.telemetry.agentColTurns")}
                    </th>
                    <th className="py-2 pl-2 text-right font-medium">
                      {t("admin.telemetry.agentColActiveDevices")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40 tabular-nums">
                  {agentEcosystemRows.slice(0, 12).map((row, idx) => (
                    <tr key={row.agentId} className="hover:bg-background/40">
                      <td
                        className="py-2 pr-3 font-medium text-foreground"
                        data-agent-id={row.agentId}
                      >
                        <span className="inline-flex items-center gap-2">
                          <span
                            className="size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: seriesVarAt(idx) }}
                          />
                          {formatAgentDisplayName(row.agentId)}
                        </span>
                      </td>
                      <td className="px-2 py-2 text-right font-mono text-muted-foreground">
                        {row.installedDevices}
                      </td>
                      <td className="px-2 py-2 text-right font-mono text-foreground">
                        {row.sessions}
                      </td>
                      <td className="px-2 py-2 text-right font-mono font-semibold text-foreground">
                        {row.turns}
                      </td>
                      <td className="py-2 pl-2 text-right font-mono text-muted-foreground">
                        {row.activeDevices}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-3 rounded-card bg-card p-4 sm:p-5 lg:col-span-5">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <GlobeIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-foreground">
                {t("admin.telemetry.featuresTitle")}
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">{t("admin.telemetry.featuresDesc")}</p>
          </div>

          {loading && !data ? (
            <Skeleton className="h-44 w-full rounded-2xl" />
          ) : featureItems.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t("admin.telemetry.noData")}
            </p>
          ) : (
            <div className="space-y-2.5">
              {featureItems.map((item) => (
                <div key={item.key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                    <span className="truncate font-medium text-foreground">{item.label}</span>
                    <span className="shrink-0 font-mono text-muted-foreground">
                      {item.events} · {t("admin.telemetry.devicesCount", { count: item.devices })}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-raised">
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${item.pct}%`,
                        backgroundColor: item.colorVar,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Row C: Connection Modes & Latency + Agent Lifecycle & Client Errors */}
      <div className="grid min-w-0 gap-4 lg:grid-cols-12">
        <div className="flex min-w-0 flex-col gap-4 rounded-card bg-card p-4 sm:p-5 lg:col-span-6">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <WifiIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-foreground">
                {t("admin.telemetry.connectionsTitle")}
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">{t("admin.telemetry.connectionsDesc")}</p>
          </div>

          {loading && !data ? (
            <Skeleton className="h-40 w-full rounded-2xl" />
          ) : (data?.connections ?? []).length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t("admin.telemetry.noData")}
            </p>
          ) : (
            <div className="space-y-3">
              {(data?.connections ?? []).map((conn) => {
                const total = conn.ok_count + conn.error_count
                const ratePct = total > 0 ? Math.round((conn.ok_count / total) * 1000) / 10 : 0
                const labelKey = KNOWN_CONNECTION_LABEL_KEYS[conn.connection]
                const latencyTotal = LATENCY_BUCKET_ORDER.reduce(
                  (sum, b) => sum + (conn.latency_buckets[b] ?? 0),
                  0
                )
                return (
                  <div
                    key={conn.connection}
                    className="space-y-2 rounded-xl bg-background/60 p-3 text-xs tabular-nums"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        {labelKey ? t(labelKey) : conn.connection}
                      </span>
                      <div className="flex items-center gap-2 font-mono">
                        <span className="text-muted-foreground">
                          {t("admin.telemetry.eventsCount", { count: total })} ·{" "}
                          {t("admin.telemetry.devicesCount", { count: conn.devices })}
                        </span>
                        <Badge
                          variant={
                            ratePct >= 95 ? "secondary" : ratePct >= 80 ? "outline" : "destructive"
                          }
                          className="font-mono text-xs font-normal"
                        >
                          {t("admin.telemetry.successRate", { pct: ratePct.toFixed(1) })}
                        </Badge>
                      </div>
                    </div>

                    {latencyTotal > 0 && (
                      <>
                        <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-surface-raised">
                          {LATENCY_BUCKET_ORDER.map((bucket) => {
                            const cnt = conn.latency_buckets[bucket] ?? 0
                            if (cnt <= 0) return null
                            const pct = (cnt / latencyTotal) * 100
                            return (
                              <div
                                key={bucket}
                                className="h-full first:rounded-l-full last:rounded-r-full"
                                style={{
                                  width: `${Math.max(4, pct)}%`,
                                  backgroundColor: LATENCY_BUCKET_COLORS[bucket],
                                }}
                              />
                            )
                          })}
                        </div>
                        <div className="flex flex-wrap gap-2 text-muted-foreground">
                          {LATENCY_BUCKET_ORDER.map((bucket) => {
                            const cnt = conn.latency_buckets[bucket] ?? 0
                            if (cnt <= 0) return null
                            return (
                              <span key={bucket} className="inline-flex items-center gap-1 font-mono">
                                <span
                                  className="size-1.5 rounded-full"
                                  style={{ backgroundColor: LATENCY_BUCKET_COLORS[bucket] }}
                                />
                                {bucket}: {cnt}
                              </span>
                            )
                          })}
                        </div>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-4 lg:col-span-6">
          {/* Agent Lifecycle Reliability */}
          <div className="flex min-w-0 flex-col gap-3 rounded-card bg-card p-4 sm:p-5">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <ShieldCheckIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-foreground">
                  {t("admin.telemetry.lifecycleTitle")}
                </h3>
              </div>
              <p className="text-xs text-muted-foreground">{t("admin.telemetry.lifecycleDesc")}</p>
            </div>

            {loading && !data ? (
              <Skeleton className="h-28 w-full rounded-2xl" />
            ) : lifecycleRows.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">
                {t("admin.telemetry.noData")}
              </p>
            ) : (
              <div className="space-y-2">
                {lifecycleRows.map((row) => {
                  const total = row.ok_count + row.error_count
                  const pct = total > 0 ? Math.round((row.ok_count / total) * 1000) / 10 : 0
                  const opKey = KNOWN_LIFECYCLE_OP_KEYS[row.op]
                  return (
                    <div
                      key={`${row.agent_id}:${row.op}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-background/60 px-3 py-2 text-xs tabular-nums"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span
                          className="font-medium text-foreground"
                          data-agent-id={row.agent_id}
                        >
                          {formatAgentDisplayName(row.agent_id)}
                        </span>
                        <Badge variant="outline" className="font-normal">
                          {opKey ? t(opKey) : row.op}
                        </Badge>
                        {row.top_errors.slice(0, 2).map((err) => (
                          <span
                            key={err.key}
                            className="rounded-full bg-destructive/10 px-2 py-0.5 font-mono text-xs text-destructive"
                          >
                            {err.key} ({err.count})
                          </span>
                        ))}
                      </div>
                      <div className="flex shrink-0 items-center gap-2 font-mono">
                        <span className="text-muted-foreground">
                          {row.ok_count}/{total}
                        </span>
                        <span
                          className={cn(
                            "font-medium",
                            pct >= 95
                              ? "text-success"
                              : pct >= 80
                                ? "text-warning"
                                : "text-destructive"
                          )}
                        >
                          {pct.toFixed(0)}%
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Client Error Modules */}
          <div className="flex min-w-0 flex-col gap-3 rounded-card bg-card p-4 sm:p-5">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <AlertTriangleIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-foreground">
                  {t("admin.telemetry.clientErrorsTitle")}
                </h3>
              </div>
              <p className="text-xs text-muted-foreground">
                {t("admin.telemetry.clientErrorsDesc")}
              </p>
            </div>

            {loading && !data ? (
              <Skeleton className="h-24 w-full rounded-2xl" />
            ) : clientErrorRows.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">
                {t("admin.telemetry.noData")}
              </p>
            ) : (
              <div className="space-y-1.5">
                {clientErrorRows.map((err) => (
                  <div
                    key={`${err.module}:${err.error_code}`}
                    className="flex items-center justify-between gap-2 rounded-xl bg-background/60 px-3 py-2 text-xs tabular-nums"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge variant="secondary" className="font-mono font-normal">
                        {err.module}
                      </Badge>
                      <span className="truncate font-mono text-foreground">{err.error_code}</span>
                    </div>
                    <span className="shrink-0 font-mono text-muted-foreground">
                      {err.events} · {t("admin.telemetry.devicesCount", { count: err.devices })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}

function TelemetryKpiCard({
  icon: Icon,
  label,
  value,
  sublabel,
  loading,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  value: string | number
  sublabel: string
  loading?: boolean
}) {
  return (
    <div className="flex h-full min-w-0 flex-col justify-between gap-3 rounded-card bg-card p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2 text-muted-foreground">
        <span className="text-xs font-medium">{label}</span>
        <Icon className="size-4 shrink-0" aria-hidden="true" />
      </div>
      {loading ? (
        <div className="space-y-2">
          <Skeleton className="h-7 w-20" />
          <Skeleton className="h-3.5 w-36" />
        </div>
      ) : (
        <div className="space-y-1">
          <div className="font-heading text-2xl font-semibold tracking-tight text-foreground tabular-nums">
            {value}
          </div>
          <p className="text-xs leading-snug text-muted-foreground tabular-nums">{sublabel}</p>
        </div>
      )}
    </div>
  )
}
