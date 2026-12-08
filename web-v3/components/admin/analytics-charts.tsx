"use client"

import Link from "next/link"
import { useId, useState } from "react"
import { LockIcon, UnlockIcon } from "lucide-react"

import { cn } from "@/lib/utils"

export interface DistributionSlice {
  key: string
  label: string
  count: number
  colorVar: string
  sublabel?: string
  kind?: "encrypted" | "normal"
}

export interface ActionRankItem {
  action: string
  label: string
  count: number
  colorVar: string
  href?: string
}

export interface DriveConsumerRankItem {
  userId: string
  label: string
  sublabel: string
  usedBytes: number
  formattedBytes: string
  fileCount: number
  href: string
}

export interface RetentionCohortRowData {
  cohortStart: string
  cohortEnd: string
  cohortSize: number
  d1Rate: number | null
  d7Rate: number | null
  d30Rate: number | null
}

const SERIES_VARS = [
  "var(--series-1)",
  "var(--series-7)",
  "var(--series-3)",
  "var(--series-2)",
  "var(--series-4)",
  "var(--series-5)",
  "var(--series-6)",
  "var(--series-8)",
] as const

export function seriesVarAt(index: number): string {
  return index < SERIES_VARS.length ? SERIES_VARS[index] : "var(--series-other)"
}

export function actionColorVar(action: string): string {
  if (action.startsWith("tunnel.")) return "var(--series-1)"
  if (action.startsWith("auth.")) return "var(--series-3)"
  if (action.startsWith("device.")) return "var(--series-7)"
  if (action.startsWith("preview.")) return "var(--series-2)"
  if (action.startsWith("mcp.")) return "var(--series-4)"
  if (action.startsWith("drive.")) return "var(--series-5)"
  if (action.startsWith("admin.")) return "var(--series-8)"
  return "var(--series-other)"
}

export function formatPlatformName(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower === "macos" || lower === "darwin") return "macOS"
  if (lower === "linux") return "Linux"
  if (lower === "windows" || lower === "win32") return "Windows"
  if (lower === "ios") return "iOS"
  if (lower === "android") return "Android"
  if (lower === "web") return "Web"
  if (lower === "desktop") return "Desktop"
  if (lower === "cli") return "CLI"
  return raw
}

function formatShortDate(isoDate: string): string {
  const parts = isoDate.split("-")
  if (parts.length !== 3) return isoDate
  return `${parts[1]}/${parts[2]}`
}

/**
 * Interactive daily capsule bar chart with subtle Y-axis reference gridlines
 * and metric-specific semantic color tokens.
 */
export function UsageTrendsChart({
  points,
  colorVar,
  ariaLabel,
  hoveredIdx,
  onHoverIdx,
  formatValue,
}: {
  points: { date: string; value: number }[]
  colorVar: string
  ariaLabel: string
  hoveredIdx: number | null
  onHoverIdx: (idx: number | null) => void
  formatValue?: (value: number) => string
}) {
  const fmt = formatValue ?? ((v: number) => String(v))
  const values = points.map((p) => p.value)
  const rawMax = values.length > 0 ? Math.max(...values) : 0
  const maxVal = Math.max(1, rawMax)
  const midVal = Math.round(maxVal / 2)

  const barGapClass =
    points.length > 45 ? "gap-px" : points.length > 20 ? "gap-0.5" : "gap-1"

  return (
    <div className="min-w-0 space-y-2">
      <div
        className="relative flex h-48 min-w-0 overflow-hidden rounded-2xl bg-background/80 px-2.5 pt-4 pb-2.5 sm:px-3"
        role="img"
        aria-label={ariaLabel}
        onMouseLeave={() => onHoverIdx(null)}
      >
        {/* Subtle Y-axis labels */}
        <div
          aria-hidden="true"
          className="mr-2 flex min-w-8 shrink-0 flex-col justify-between pb-0.5 text-right font-mono text-[10px] text-muted-foreground/75 tabular-nums select-none sm:mr-2.5 sm:min-w-9"
        >
          <span>{rawMax > 0 ? fmt(maxVal) : "1"}</span>
          <span>{midVal > 0 && midVal < maxVal ? fmt(midVal) : ""}</span>
          <span>0</span>
        </div>

        {/* Plot area with dashed reference hairlines */}
        <div className={cn("relative flex min-w-0 flex-1 items-end overflow-hidden", barGapClass)}>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex flex-col justify-between"
          >
            <div className="border-t border-dashed border-border/60" />
            <div className="border-t border-dashed border-border/50" />
            <div className="border-t border-border/80" />
          </div>

          {points.map((pt, idx) => {
            const v = pt.value
            const heightPct = v === 0 ? 2 : Math.max(7, Math.round((v / maxVal) * 100))
            const isHighlighted = hoveredIdx === idx
            const isDimmed = hoveredIdx !== null && hoveredIdx !== idx
            return (
              <button
                key={pt.date}
                type="button"
                aria-label={`${pt.date}: ${fmt(v)}`}
                onMouseEnter={() => onHoverIdx(idx)}
                onFocus={() => onHoverIdx(idx)}
                className="group relative z-10 flex h-full min-w-0 flex-1 flex-col items-center justify-end focus-visible:outline-none"
              >
                <span
                  className={cn(
                    "w-full max-w-[22px] rounded-t-md transition-all duration-200 motion-reduce:transition-none",
                    v === 0 && "bg-surface-raised"
                  )}
                  style={
                    v === 0
                      ? { height: "3px" }
                      : {
                          height: `${heightPct}%`,
                          background: `linear-gradient(180deg, ${colorVar} 0%, color-mix(in srgb, ${colorVar} 70%, transparent) 100%)`,
                          opacity: isDimmed ? 0.35 : isHighlighted ? 1 : 0.88,
                          transform: isHighlighted ? "scaleY(1.03)" : undefined,
                          transformOrigin: "bottom",
                        }
                  }
                />
              </button>
            )
          })}
        </div>
      </div>

      {/* X-axis ticks */}
      <div className="flex min-w-0 items-center justify-between gap-2 pl-10 pr-1 font-mono text-[11px] text-muted-foreground tabular-nums sm:pl-12">
        <span>{formatShortDate(points[0]?.date ?? "")}</span>
        {points.length >= 14 && (
          <span>{formatShortDate(points[Math.floor(points.length * 0.33)]?.date ?? "")}</span>
        )}
        {points.length > 2 && (
          <span>
            {formatShortDate(
              points[
                points.length >= 14
                  ? Math.floor(points.length * 0.66)
                  : Math.floor(points.length / 2)
              ]?.date ?? ""
            )}
          </span>
        )}
        <span>{formatShortDate(points[points.length - 1]?.date ?? "")}</span>
      </div>
    </div>
  )
}

/**
 * Interactive SVG cumulative growth area + line chart using semantic CSS variables.
 */
export function CumulativeGrowthChart({
  points,
  colorVar,
  ariaLabel,
  hoveredIdx,
  onHoverIdx,
}: {
  points: { date: string; value: number }[]
  colorVar: string
  ariaLabel: string
  hoveredIdx: number | null
  onHoverIdx: (idx: number | null) => void
}) {
  const gradId = useId()
  const values = points.map((p) => p.value)
  const rawMax = values.length > 0 ? Math.max(...values) : 0
  const rawMin = values.length > 0 ? Math.min(...values) : 0
  const yMin = rawMax === rawMin ? Math.max(0, rawMin - 1) : Math.max(0, Math.floor(rawMin * 0.9))
  const yMax = Math.max(yMin + 1, rawMax)
  const yMid = Math.round((yMax + yMin) / 2)

  const vbW = 480
  const vbH = 148
  const padY = 10
  const plotH = vbH - padY * 2

  const coords = points.map((pt, i) => {
    const x = points.length <= 1 ? vbW / 2 : (i / (points.length - 1)) * vbW
    const ratio = (pt.value - yMin) / (yMax - yMin)
    const y = padY + plotH - ratio * plotH
    return { x, y, ...pt }
  })

  const linePath = coords
    .map((c, idx) => `${idx === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(" ")
  const areaPath =
    coords.length > 0
      ? `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${vbH} L${coords[0].x.toFixed(1)},${vbH} Z`
      : ""

  const active = hoveredIdx !== null && coords[hoveredIdx] ? coords[hoveredIdx] : null

  return (
    <div className="min-w-0 space-y-2">
      <div
        className="relative flex h-44 min-w-0 overflow-hidden rounded-2xl bg-background/80 px-2.5 pt-3.5 pb-2.5 sm:px-3"
        role="img"
        aria-label={ariaLabel}
        onMouseLeave={() => onHoverIdx(null)}
      >
        <div
          aria-hidden="true"
          className="mr-2.5 flex min-w-8 shrink-0 flex-col justify-between pb-0.5 text-right font-mono text-[10px] text-muted-foreground/75 tabular-nums select-none"
        >
          <span>{yMax}</span>
          <span>{yMid > yMin && yMid < yMax ? yMid : ""}</span>
          <span>{yMin}</span>
        </div>

        <div className="relative flex-1 overflow-hidden">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex flex-col justify-between"
          >
            <div className="border-t border-dashed border-border/60" />
            <div className="border-t border-dashed border-border/50" />
            <div className="border-t border-border/80" />
          </div>

          <svg
            viewBox={`0 0 ${vbW} ${vbH}`}
            preserveAspectRatio="none"
            className="relative z-10 h-full w-full overflow-visible"
          >
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={colorVar} stopOpacity="0.32" />
                <stop offset="100%" stopColor={colorVar} stopOpacity="0.02" />
              </linearGradient>
            </defs>
            {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
            {linePath && (
              <path
                d={linePath}
                fill="none"
                stroke={colorVar}
                strokeWidth="2.25"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            )}
            {active && (
              <line
                x1={active.x}
                y1={0}
                x2={active.x}
                y2={vbH}
                stroke={colorVar}
                strokeOpacity="0.45"
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>

          {/* Accessible hover hit targets aligned to points */}
          <div className="absolute inset-0 z-20 flex">
            {points.map((pt, idx) => (
              <button
                key={pt.date}
                type="button"
                aria-label={`${pt.date}: ${pt.value}`}
                onMouseEnter={() => onHoverIdx(idx)}
                onFocus={() => onHoverIdx(idx)}
                className="h-full flex-1 focus-visible:outline-none"
              />
            ))}
          </div>

          {active && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute z-30 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-background"
              style={{
                left: `${(active.x / vbW) * 100}%`,
                top: `${(active.y / vbH) * 100}%`,
                backgroundColor: colorVar,
              }}
            />
          )}
        </div>
      </div>

      <div className="flex items-center justify-between pl-11 pr-1 font-mono text-[11px] text-muted-foreground tabular-nums">
        <span>{formatShortDate(points[0]?.date ?? "")}</span>
        {points.length > 2 && (
          <span>{formatShortDate(points[Math.floor(points.length / 2)]?.date ?? "")}</span>
        )}
        <span>{formatShortDate(points[points.length - 1]?.date ?? "")}</span>
      </div>
    </div>
  )
}

/**
 * 24-hour local-time activity distribution bar chart for peak traffic analysis.
 */
export function HourlyActivityChart({
  hours,
  emptyLabel,
  ariaLabel,
  peakSummary,
}: {
  hours: { hour: number; events: number }[]
  emptyLabel: string
  ariaLabel: string
  peakSummary: (hour: string, count: number) => string
}) {
  const [hoveredHour, setHoveredHour] = useState<number | null>(null)
  const total = hours.reduce((acc, h) => acc + h.events, 0)
  const maxEvents = hours.reduce((m, h) => Math.max(m, h.events), 0)
  const peakEntry =
    hours.length > 0
      ? hours.reduce((best, cur) => (cur.events > best.events ? cur : best), hours[0])
      : null
  const activeEntry =
    hoveredHour !== null
      ? hours.find((h) => h.hour === hoveredHour) ?? null
      : peakEntry

  if (total === 0) {
    return (
      <div className="flex h-36 items-center justify-center rounded-2xl bg-background/80 text-xs text-muted-foreground">
        {emptyLabel}
      </div>
    )
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
        <span className="text-muted-foreground">00:00 – 23:00</span>
        {activeEntry && (
          <span className="max-w-full truncate rounded-full bg-background px-2.5 py-0.5 font-mono text-[11px] text-foreground">
            {peakSummary(String(activeEntry.hour).padStart(2, "0"), activeEntry.events)}
          </span>
        )}
      </div>

      <div
        className="flex h-32 min-w-0 items-end gap-0.5 overflow-hidden rounded-2xl bg-background/80 px-2.5 pt-4 pb-2 sm:gap-1 sm:px-3"
        role="img"
        aria-label={ariaLabel}
        onMouseLeave={() => setHoveredHour(null)}
      >
        {hours.map((entry) => {
          const isPeak = peakEntry && entry.hour === peakEntry.hour && entry.events > 0
          const isHighlighted = hoveredHour === entry.hour
          const isDimmed = hoveredHour !== null && !isHighlighted
          const pct = entry.events === 0 ? 4 : Math.max(10, Math.round((entry.events / Math.max(1, maxEvents)) * 100))
          const barColor = isPeak || isHighlighted ? "var(--series-1)" : "var(--series-7)"
          return (
            <button
              key={entry.hour}
              type="button"
              aria-label={`${String(entry.hour).padStart(2, "0")}:00 — ${entry.events}`}
              onMouseEnter={() => setHoveredHour(entry.hour)}
              onFocus={() => setHoveredHour(entry.hour)}
              className="flex h-full min-w-0 flex-1 flex-col items-center justify-end focus-visible:outline-none"
            >
              <span
                className={cn(
                  "w-full rounded-t-sm transition-all duration-200 motion-reduce:transition-none",
                  entry.events === 0 && "bg-surface-raised"
                )}
                style={
                  entry.events === 0
                    ? { height: "3px" }
                    : {
                        height: `${pct}%`,
                        backgroundColor: barColor,
                        opacity: isDimmed ? 0.35 : isPeak || isHighlighted ? 1 : 0.72,
                      }
                }
              />
            </button>
          )
        })}
      </div>

      <div className="flex items-center justify-between px-1 font-mono text-[10px] text-muted-foreground tabular-nums">
        <span>00:00</span>
        <span>06:00</span>
        <span>12:00</span>
        <span>18:00</span>
        <span>23:00</span>
      </div>
    </div>
  )
}

/**
 * Compact weekly signup cohort retention table (D1 / D7 / D30).
 */
export function RetentionCohortCard({
  title,
  description,
  emptyLabel,
  headers,
  rows,
}: {
  title: string
  description: string
  emptyLabel: string
  headers: { cohort: string; size: string; d1: string; d7: string; d30: string }
  rows: RetentionCohortRowData[]
}) {
  const renderCell = (rate: number | null) => {
    if (rate === null) {
      return <span className="text-muted-foreground/50">—</span>
    }
    const alpha = Math.min(48, Math.max(8, Math.round(rate * 0.45)))
    return (
      <span
        className="inline-flex min-w-12 justify-center rounded-md px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground tabular-nums"
        style={{
          backgroundColor:
            rate > 0 ? `color-mix(in srgb, var(--series-1) ${alpha}%, transparent)` : "transparent",
        }}
      >
        {rate.toFixed(0)}%
      </span>
    )
  }

  return (
    <section className="flex h-full min-w-0 flex-col gap-3 rounded-card bg-card p-4 sm:p-5">
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>

      {rows.length === 0 ? (
        <p className="py-8 text-center text-xs text-muted-foreground">{emptyLabel}</p>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-label={title}
          className="min-w-0 max-w-full overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border/60 text-[11px] text-muted-foreground">
                <th className="py-2 pr-2 font-medium">{headers.cohort}</th>
                <th className="px-2 py-2 text-right font-medium">{headers.size}</th>
                <th className="px-1.5 py-2 text-center font-medium">{headers.d1}</th>
                <th className="px-1.5 py-2 text-center font-medium">{headers.d7}</th>
                <th className="py-2 pl-1.5 text-center font-medium">{headers.d30}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {rows.map((row) => (
                <tr key={row.cohortStart} className="hover:bg-background/40">
                  <td className="py-2 pr-2 font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                    {formatShortDate(row.cohortStart)}–{formatShortDate(row.cohortEnd)}
                  </td>
                  <td className="px-2 py-2 text-right font-mono font-medium text-foreground tabular-nums">
                    {row.cohortSize}
                  </td>
                  <td className="px-1.5 py-2 text-center">{renderCell(row.d1Rate)}</td>
                  <td className="px-1.5 py-2 text-center">{renderCell(row.d7Rate)}</td>
                  <td className="py-2 pl-1.5 text-center">{renderCell(row.d30Rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

/**
 * Interactive SVG Donut ring + compact legend + segmented platform, client & version strips.
 */
export function FleetCompositionCard({
  title,
  modeHeading,
  platformHeading,
  clientPlatformsHeading,
  versionHeading,
  totalLabel,
  emptyLabel,
  modes,
  platforms,
  clientPlatforms = [],
  versions,
}: {
  title: string
  modeHeading: string
  platformHeading: string
  clientPlatformsHeading?: string
  versionHeading: string
  totalLabel: string
  emptyLabel: string
  modes: DistributionSlice[]
  platforms: DistributionSlice[]
  clientPlatforms?: DistributionSlice[]
  versions: DistributionSlice[]
}) {
  const [hoveredMode, setHoveredMode] = useState<string | null>(null)
  const [hoveredPlatform, setHoveredPlatform] = useState<string | null>(null)
  const [hoveredClient, setHoveredClient] = useState<string | null>(null)
  const [hoveredVersion, setHoveredVersion] = useState<string | null>(null)

  const totalDevices = modes.reduce((sum, item) => sum + item.count, 0)
  const activeMode = modes.find((m) => m.key === hoveredMode) ?? null

  const size = 112
  const strokeWidth = 11
  const radius = (size - strokeWidth) / 2
  const circumference = 2 * Math.PI * radius
  const gapPx = modes.length > 1 ? 3 : 0

  const segments = modes.reduce<
    Array<DistributionSlice & { dash: number; offset: number; pct: number }>
  >((acc, slice) => {
    const consumed = acc.reduce((sum, prev) => sum + prev.dash + gapPx, 0)
    const ratio = totalDevices > 0 ? slice.count / totalDevices : 0
    const rawDash = ratio * circumference
    const dash = Math.max(0, rawDash - gapPx)
    acc.push({
      ...slice,
      dash,
      offset: -consumed,
      pct: Math.round(ratio * 100),
    })
    return acc
  }, [])

  return (
    <section className="@container flex w-full min-w-0 flex-col justify-between gap-5 rounded-card bg-card p-4 sm:p-5">
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {modeHeading}
          </span>
        </div>

        {totalDevices === 0 ? (
          <p className="py-8 text-center text-xs text-muted-foreground">{emptyLabel}</p>
        ) : (
          <div className="flex flex-col items-center gap-4 @[300px]:flex-row @[300px]:gap-5">
            {/* Donut SVG */}
            <div
              className="relative shrink-0"
              style={{ width: size, height: size }}
              onMouseLeave={() => setHoveredMode(null)}
            >
              <svg
                width={size}
                height={size}
                viewBox={`0 0 ${size} ${size}`}
                className="-rotate-90"
                role="img"
                aria-label={modeHeading}
              >
                <circle
                  cx={size / 2}
                  cy={size / 2}
                  r={radius}
                  fill="none"
                  stroke="var(--surface-raised)"
                  strokeWidth={strokeWidth}
                />
                {segments.map((seg) => {
                  const isDimmed = hoveredMode !== null && hoveredMode !== seg.key
                  return (
                    <circle
                      key={seg.key}
                      cx={size / 2}
                      cy={size / 2}
                      r={radius}
                      fill="none"
                      stroke={seg.colorVar}
                      strokeWidth={hoveredMode === seg.key ? strokeWidth + 1.5 : strokeWidth}
                      strokeDasharray={`${seg.dash} ${circumference}`}
                      strokeDashoffset={seg.offset}
                      strokeLinecap={modes.length === 1 ? "round" : "butt"}
                      className="cursor-pointer transition-all duration-200 motion-reduce:transition-none"
                      style={{ opacity: isDimmed ? 0.3 : 1 }}
                      onMouseEnter={() => setHoveredMode(seg.key)}
                    />
                  )
                })}
              </svg>
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                <span className="font-heading text-xl font-semibold tracking-tight text-foreground tabular-nums">
                  {activeMode ? `${Math.round((activeMode.count / totalDevices) * 100)}%` : totalDevices}
                </span>
                <span className="max-w-[74px] truncate text-[10px] text-muted-foreground">
                  {activeMode ? activeMode.label : totalLabel}
                </span>
              </div>
            </div>

            {/* Interactive Mode Legend */}
            <div className="w-full min-w-0 flex-1 space-y-2">
              {segments.map((seg) => {
                const active = hoveredMode === seg.key
                return (
                  <button
                    key={seg.key}
                    type="button"
                    onMouseEnter={() => setHoveredMode(seg.key)}
                    onMouseLeave={() => setHoveredMode(null)}
                    onFocus={() => setHoveredMode(seg.key)}
                    onBlur={() => setHoveredMode(null)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors",
                      active ? "bg-surface-hover" : "bg-background/60 hover:bg-surface-hover/70"
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: seg.colorVar }}
                      />
                      <span className="flex items-center gap-1 truncate text-xs font-medium text-foreground">
                        {seg.kind === "encrypted" ? (
                          <LockIcon className="size-3 shrink-0 text-muted-foreground" />
                        ) : (
                          <UnlockIcon className="size-3 shrink-0 text-muted-foreground" />
                        )}
                        {seg.label}
                      </span>
                    </div>
                    <div className="shrink-0 text-right font-mono text-xs tabular-nums">
                      <span className="font-semibold text-foreground">{seg.count}</span>
                      <span className="ml-1 text-muted-foreground">{seg.pct}%</span>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>

      {/* Platform, Client App & Connector Version Segmented Strips */}
      {(platforms.length > 0 || clientPlatforms.length > 0 || versions.length > 0) && (
        <div className="space-y-4 border-t border-border/70 pt-4">
          {platforms.length > 0 && (
            <SegmentedDistributionRow
              heading={platformHeading}
              items={platforms}
              hoveredKey={hoveredPlatform}
              onHover={setHoveredPlatform}
            />
          )}
          {clientPlatforms.length > 0 && clientPlatformsHeading && (
            <SegmentedDistributionRow
              heading={clientPlatformsHeading}
              items={clientPlatforms}
              hoveredKey={hoveredClient}
              onHover={setHoveredClient}
            />
          )}
          {versions.length > 0 && (
            <SegmentedDistributionRow
              heading={versionHeading}
              items={versions}
              hoveredKey={hoveredVersion}
              onHover={setHoveredVersion}
              monoLabels
            />
          )}
        </div>
      )}
    </section>
  )
}

function SegmentedDistributionRow({
  heading,
  items,
  hoveredKey,
  onHover,
  monoLabels = false,
}: {
  heading: string
  items: DistributionSlice[]
  hoveredKey: string | null
  onHover: (key: string | null) => void
  monoLabels?: boolean
}) {
  const total = items.reduce((sum, item) => sum + item.count, 0)
  if (total === 0) return null

  return (
    <div className="space-y-2" onMouseLeave={() => onHover(null)}>
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-medium text-muted-foreground">{heading}</span>
        <span className="font-mono text-muted-foreground/80 tabular-nums">{items.length}</span>
      </div>

      <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-surface-raised">
        {items.map((item) => {
          const pct = (item.count / total) * 100
          const isDimmed = hoveredKey !== null && hoveredKey !== item.key
          return (
            <div
              key={item.key}
              className="h-full first:rounded-l-full last:rounded-r-full transition-opacity duration-200 motion-reduce:transition-none"
              style={{
                width: `${Math.max(4, pct)}%`,
                backgroundColor: item.colorVar,
                opacity: isDimmed ? 0.3 : 1,
              }}
              onMouseEnter={() => onHover(item.key)}
            />
          )
        })}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {items.map((item) => {
          const pct = Math.round((item.count / total) * 100)
          const active = hoveredKey === item.key
          return (
            <button
              key={item.key}
              type="button"
              onMouseEnter={() => onHover(item.key)}
              onFocus={() => onHover(item.key)}
              onBlur={() => onHover(null)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] transition-colors",
                active ? "bg-surface-hover text-foreground" : "bg-background/70 text-muted-foreground hover:text-foreground"
              )}
            >
              <span
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: item.colorVar }}
              />
              <span className={cn("font-medium text-foreground", monoLabels && "font-mono")}>
                {item.label}
              </span>
              <span className="font-mono tabular-nums">
                {item.sublabel ?? `${item.count} · ${pct}%`}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * Ranked Cloud Drive storage consumers leaderboard with direct quota management links.
 */
export function TopDriveConsumersCard({
  title,
  description,
  emptyLabel,
  items,
}: {
  title: string
  description: string
  emptyLabel: string
  items: DriveConsumerRankItem[]
}) {
  const maxBytes = items.reduce((m, item) => Math.max(m, item.usedBytes), 1)
  return (
    <section className="flex w-full min-w-0 flex-col gap-3 rounded-card bg-card p-4 sm:p-5">
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>

      {items.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">{emptyLabel}</p>
      ) : (
        <div className="space-y-2">
          {items.map((item, idx) => {
            const widthPct = Math.max(5, Math.round((item.usedBytes / maxBytes) * 100))
            return (
              <Link
                key={item.userId}
                href={item.href}
                className="group relative block overflow-hidden rounded-xl bg-background/60 transition-colors hover:bg-background/90"
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-0 rounded-r-lg transition-all duration-300 motion-reduce:transition-none"
                  style={{
                    width: `${widthPct}%`,
                    backgroundColor: "color-mix(in srgb, var(--series-6) 18%, transparent)",
                  }}
                />
                <div className="relative z-10 flex items-center justify-between gap-3 px-3.5 py-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="w-4 shrink-0 font-mono text-[11px] text-muted-foreground/75 tabular-nums">
                      {String(idx + 1).padStart(2, "0")}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-foreground group-hover:text-primary">
                        {item.label}
                      </div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                        {item.sublabel}
                      </div>
                    </div>
                  </div>
                  <div className="shrink-0 text-right font-mono text-xs tabular-nums">
                    <span className="font-semibold text-foreground">{item.formattedBytes}</span>
                    <span className="ml-1.5 text-[11px] text-muted-foreground">
                      ({item.fileCount})
                    </span>
                  </div>
                </div>
              </Link>
            )
          })}
        </div>
      )}
    </section>
  )
}

/**
 * Plausible / Vercel Analytics-style inline proportional ranked breakdown for control actions.
 */
export function TopActionsCard({
  title,
  totalSummary,
  emptyLabel,
  items,
}: {
  title: string
  totalSummary: string
  emptyLabel: string
  items: ActionRankItem[]
}) {
  const [hoveredAction, setHoveredAction] = useState<string | null>(null)
  const total = items.reduce((sum, i) => sum + i.count, 0)
  const maxCount = items.reduce((max, i) => Math.max(max, i.count), 1)

  return (
    <section className="@container flex w-full min-w-0 flex-col gap-4 rounded-card bg-card p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {total > 0 && (
          <span className="rounded-full bg-background/80 px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
            {totalSummary}
          </span>
        )}
      </div>

      {items.length === 0 || total === 0 ? (
        <p className="py-10 text-center text-xs text-muted-foreground">{emptyLabel}</p>
      ) : (
        <div className="space-y-2" onMouseLeave={() => setHoveredAction(null)}>
          {items.map((item, idx) => {
            const sharePct = Math.round((item.count / total) * 100)
            const barWidthPct = Math.max(4, Math.round((item.count / maxCount) * 100))
            const active = hoveredAction === item.action
            const dimmed = hoveredAction !== null && !active
            const inner = (
              <>
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-0 rounded-r-lg transition-all duration-300 motion-reduce:transition-none"
                  style={{
                    width: `${barWidthPct}%`,
                    backgroundColor: active
                      ? `color-mix(in srgb, ${item.colorVar} 26%, transparent)`
                      : `color-mix(in srgb, ${item.colorVar} 16%, transparent)`,
                  }}
                />
                <div className="relative z-10 flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="w-4 shrink-0 font-mono text-[11px] text-muted-foreground/75 tabular-nums">
                      {String(idx + 1).padStart(2, "0")}
                    </span>
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: item.colorVar }}
                    />
                    <span className="truncate text-xs font-medium text-foreground">
                      {item.label}
                    </span>
                    {item.label !== item.action && (
                      <span className="hidden truncate font-mono text-[11px] text-muted-foreground @[440px]:inline">
                        {item.action}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
                    <span className="font-semibold text-foreground">{item.count}</span>
                    <span className="w-10 text-right text-[11px] text-muted-foreground">
                      {sharePct}%
                    </span>
                  </div>
                </div>
              </>
            )
            const rowClass = cn(
              "relative block overflow-hidden rounded-xl bg-background/60 transition-opacity duration-200 motion-reduce:transition-none",
              dimmed && "opacity-60"
            )
            return item.href ? (
              <Link
                key={item.action}
                href={item.href}
                onMouseEnter={() => setHoveredAction(item.action)}
                className={rowClass}
              >
                {inner}
              </Link>
            ) : (
              <div
                key={item.action}
                onMouseEnter={() => setHoveredAction(item.action)}
                className={rowClass}
              >
                {inner}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
