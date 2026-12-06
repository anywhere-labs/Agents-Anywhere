"use client"

import { useState } from "react"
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
}: {
  points: { date: string; value: number }[]
  colorVar: string
  ariaLabel: string
  hoveredIdx: number | null
  onHoverIdx: (idx: number | null) => void
}) {
  const values = points.map((p) => p.value)
  const rawMax = values.length > 0 ? Math.max(...values) : 0
  const maxVal = Math.max(1, rawMax)
  const midVal = Math.round(maxVal / 2)

  return (
    <div className="space-y-2">
      <div
        className="relative flex h-48 rounded-2xl bg-background/80 px-3 pt-4 pb-2.5"
        role="img"
        aria-label={ariaLabel}
        onMouseLeave={() => onHoverIdx(null)}
      >
        {/* Subtle Y-axis labels */}
        <div
          aria-hidden="true"
          className="mr-2.5 flex w-7 shrink-0 flex-col justify-between pb-0.5 text-right font-mono text-[10px] text-muted-foreground/75 tabular-nums select-none"
        >
          <span>{maxVal}</span>
          <span>{midVal > 0 && midVal < maxVal ? midVal : ""}</span>
          <span>0</span>
        </div>

        {/* Plot area with dashed reference hairlines */}
        <div className="relative flex flex-1 items-end gap-1">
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
                aria-label={`${pt.date}: ${v}`}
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
      <div className="flex items-center justify-between pl-10 pr-1 font-mono text-[11px] text-muted-foreground tabular-nums">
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
 * Interactive SVG Donut ring + compact legend + segmented platform & version strips.
 * Replaces repetitive full-width progress bars with balanced visual hierarchy.
 */
export function FleetCompositionCard({
  title,
  modeHeading,
  platformHeading,
  versionHeading,
  totalLabel,
  emptyLabel,
  modes,
  platforms,
  versions,
}: {
  title: string
  modeHeading: string
  platformHeading: string
  versionHeading: string
  totalLabel: string
  emptyLabel: string
  modes: DistributionSlice[]
  platforms: DistributionSlice[]
  versions: DistributionSlice[]
}) {
  const [hoveredMode, setHoveredMode] = useState<string | null>(null)
  const [hoveredPlatform, setHoveredPlatform] = useState<string | null>(null)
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
    <section className="@container flex w-full flex-col justify-between gap-5 rounded-card bg-card p-5">
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {modeHeading}
          </span>
        </div>

        {totalDevices === 0 ? (
          <p className="py-10 text-center text-xs text-muted-foreground">{emptyLabel}</p>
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

      {/* Platform & Connector Version Segmented Strips */}
      {(platforms.length > 0 || versions.length > 0) && (
        <div className="space-y-4 border-t border-border/70 pt-4">
          {platforms.length > 0 && (
            <SegmentedDistributionRow
              heading={platformHeading}
              items={platforms}
              hoveredKey={hoveredPlatform}
              onHover={setHoveredPlatform}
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

      {/* Single compact proportional multi-segment bar */}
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

      {/* Compact inline legend chips */}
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
                {item.count} · {pct}%
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * Plausible / Vercel Analytics-style inline proportional ranked breakdown for control actions.
 * Bars scale smoothly against the leading item so long-tail items remain crisp and legible.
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
    <section className="@container flex w-full flex-col gap-4 rounded-card bg-card p-5">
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
            return (
              <div
                key={item.action}
                onMouseEnter={() => setHoveredAction(item.action)}
                className={cn(
                  "relative overflow-hidden rounded-xl bg-background/60 transition-opacity duration-200 motion-reduce:transition-none",
                  dimmed && "opacity-60"
                )}
              >
                {/* Soft proportional fill bar scaled relative to top action */}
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

                {/* Row foreground content */}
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
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
