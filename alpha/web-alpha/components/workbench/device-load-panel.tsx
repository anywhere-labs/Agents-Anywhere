"use client"

// Live host load in the device page's Status tab (`aa.v3.Device/watch_load`), shared by the Web / Desktop device page
// and the iOS / Android embedded device view. Compact tiles, one row of four when there is room, two columns on a phone:
// - CPU / GPU: the share, a thin bar per core, a two-minute sparkline; load average, temperature, power, graphics memory.
// - Memory: the share and amount, one thin segmented bar of its parts with a legend, swap.
// - Disks: each volume's share (the fullest first when there are many) and the read / write rates.
// - Network: one strip with the interface (picked here, kept per device), download and upload on one shared scale.
// Tiles the device cannot fill (no GPU, no counters on this platform) are left out. The stream only runs while the
// tab is shown and the page is visible; Connectors without the method get a hint to update.

import { useEffect, useMemo, useRef, useState } from "react"
import {
  ActivityIcon,
  CpuIcon,
  HardDriveIcon,
  MemoryStickIcon,
  MonitorIcon,
  NetworkIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react"

import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Skeleton } from "@/components/ui/skeleton"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import type { DeviceLoadSample, DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { isTerminalStreamError } from "@/lib/platform/reconnect-policy"
import type { MessageKey } from "@/lib/i18n"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
type T = ReturnType<typeof useI18n>["t"]

/** Samples kept for the trends (about two minutes at the Connector's two-second cadence). */
export const LOAD_HISTORY_LENGTH = 60
/** From this share a meter turns amber. */
export const LOAD_WARN_PERCENT = 75
/** From this share a meter turns red and says so in words (never colour alone). */
export const LOAD_HIGH_PERCENT = 90
/** Above this many cores the CPU tile names the busiest core instead of drawing a bar per core. */
const CORE_BARS_MAX = 32
/** Volumes listed in the Disks tile; the rest are counted. */
const VOLUMES_SHOWN = 3
export const ALL_INTERFACES = "__all__"

// ── pure helpers (tested) ───────────────────────────────────────────────────────────────────────────────────────

export function memoryPercent(sample: Pick<DeviceLoadSample, "memory_used_bytes" | "memory_total_bytes">): number {
  if (sample.memory_total_bytes <= 0) return 0
  return Math.min(100, Math.max(0, (sample.memory_used_bytes / sample.memory_total_bytes) * 100))
}

/** Append a sample, keeping only the newest `LOAD_HISTORY_LENGTH`. */
export function pushLoadHistory(history: DeviceLoadSample[], sample: DeviceLoadSample): DeviceLoadSample[] {
  const next = history.length >= LOAD_HISTORY_LENGTH ? history.slice(history.length - LOAD_HISTORY_LENGTH + 1) : history.slice()
  next.push(sample)
  return next
}

/** The interface to show: the kept choice if the device still has it, else the default route's, else the first. */
export function resolveInterface(sample: DeviceLoadSample | null, kept: string | null): string | null {
  const list = sample?.network ?? []
  if (list.length === 0) return null
  if (kept === ALL_INTERFACES && list.length > 1) return ALL_INTERFACES
  if (kept && list.some((n) => n.id === kept)) return kept
  return (list.find((n) => n.is_default) ?? list[0]).id
}

/** Download / upload of one interface (or all of them summed) in a sample; 0 when it is missing from that sample. */
export function interfaceRates(sample: DeviceLoadSample, id: string | null): { down: number; up: number } {
  const list = sample.network ?? []
  const picked = id === ALL_INTERFACES ? list : list.filter((n) => n.id === id)
  return picked.reduce(
    (acc, n) => ({ down: acc.down + n.rx_bytes_per_sec, up: acc.up + n.tx_bytes_per_sec }),
    { down: 0, up: 0 }
  )
}

/**
 * The volumes the Disks tile lists: in the device's order, but any nearly full one always makes the cut so its
 * warning is never hidden; `hidden` counts the rest.
 */
export function volumesToShow<V extends { used_bytes: number; total_bytes: number }>(
  volumes: V[],
  max = VOLUMES_SHOWN
): { shown: V[]; hidden: number } {
  const full = (v: V) => v.total_bytes > 0 && (v.used_bytes / v.total_bytes) * 100 >= LOAD_HIGH_PERCENT
  const picked = new Set(volumes.filter(full).slice(0, max))
  for (const v of volumes) {
    if (picked.size >= max) break
    picked.add(v)
  }
  return { shown: volumes.filter((v) => picked.has(v)), hidden: volumes.length - picked.size }
}

export function formatBytes(n: number): string {
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(2)} TB`
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`
  return `${Math.round(n / 1024)} KB`
}

export function formatRate(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB/s`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} MB/s`
  if (n >= 1e3) return `${Math.round(n / 1e3)} KB/s`
  return `${Math.round(n)} B/s`
}

function clamp(v: number, lo = 0, hi = 100): number {
  return Math.min(hi, Math.max(lo, v))
}

function formatPercent(v: number): string {
  return `${Math.round(v)}%`
}

function formatClock(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
}

function severityFill(p: number): string {
  return p >= LOAD_HIGH_PERCENT ? "bg-destructive" : p >= LOAD_WARN_PERCENT ? "bg-warning" : "bg-series-1"
}

// ── stream ──────────────────────────────────────────────────────────────────────────────────────────────────────

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden")
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== "hidden")
    document.addEventListener("visibilitychange", onChange)
    return () => document.removeEventListener("visibilitychange", onChange)
  }, [])
  return visible
}

function useDeviceLoad(tunnelManager: DeviceTunnelManager | null, device: TunnelDevice | null, enabled: boolean) {
  const [history, setHistory] = useState<DeviceLoadSample[]>([])
  const [unsupported, setUnsupported] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [failed, setFailed] = useState(false)
  // The page remounts this panel per device (`key`), so state never carries over between devices.
  const deviceId = device?.id ?? null
  const deviceRef = useRef(device)
  useEffect(() => {
    deviceRef.current = device
  }, [device])

  useEffect(() => {
    if (!enabled || !tunnelManager || !deviceId || unsupported || failed) return
    const abort = new AbortController()
    void (async () => {
      let attempt = 0
      while (!abort.signal.aborted) {
        const target = deviceRef.current
        if (!target) return
        try {
          for await (const sample of tunnelManager.watchDeviceLoad(target, abort.signal)) {
            if (abort.signal.aborted) return
            attempt = 0
            setReconnecting(false)
            setHistory((prev) => pushLoadHistory(prev, sample))
          }
          if (abort.signal.aborted) return
        } catch (err) {
          if (abort.signal.aborted) return
          if (isMethodNotFound(err)) {
            setUnsupported(true)
            return
          }
          if (isTerminalStreamError(err)) {
            setFailed(true)
            return
          }
        }
        attempt += 1
        setReconnecting(true)
        const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 20_000), abort.signal)
        if (outcome === "aborted") return
        if (outcome === "woken") attempt = 0
      }
    })()
    return () => {
      abort.abort()
      setReconnecting(false)
    }
  }, [enabled, tunnelManager, deviceId, unsupported, failed])

  return { history, unsupported, failed, reconnecting }
}

const NIC_STORAGE_PREFIX = "aa.deviceLoad.interface."

function readKeptInterface(deviceId: string | undefined): string | null {
  if (!deviceId) return null
  try {
    return window.localStorage.getItem(NIC_STORAGE_PREFIX + deviceId)
  } catch {
    return null
  }
}

function keepInterface(deviceId: string | undefined, id: string): void {
  if (!deviceId) return
  try {
    window.localStorage.setItem(NIC_STORAGE_PREFIX + deviceId, id)
  } catch {
    // Storage unavailable (private mode, embedded view): the choice lasts for this page only.
  }
}

// ── marks ───────────────────────────────────────────────────────────────────────────────────────────────────────

function Warning({ label }: { label: string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-destructive">
      <TriangleAlertIcon className="size-3" />
      {label}
    </span>
  )
}

type Tone = "series-1" | "series-2"

const TONE_STROKE: Record<Tone, string> = { "series-1": "stroke-series-1", "series-2": "stroke-series-2" }
const TONE_AREA: Record<Tone, string> = { "series-1": "fill-series-1/10", "series-2": "fill-series-2/10" }
const TONE_DOT: Record<Tone, string> = { "series-1": "bg-series-1", "series-2": "bg-series-2" }

const TREND_W = 300

function trendPoints(values: number[], max: number, height: number): { x: (i: number) => number; y: (v: number) => number; line: string } {
  // Newest sample sits at the right edge; history grows in from the left.
  const offset = LOAD_HISTORY_LENGTH - values.length
  const x = (i: number) => ((offset + i) / (LOAD_HISTORY_LENGTH - 1)) * TREND_W
  const y = (v: number) => height - 1 - (clamp(v, 0, max) / max) * (height - 3)
  return { x, y, line: values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ") }
}

function useHover(count: number) {
  const [hover, setHover] = useState<number | null>(null)
  const offset = LOAD_HISTORY_LENGTH - count
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || count === 0) return
    const slot = Math.round(clamp((event.clientX - rect.left) / rect.width, 0, 1) * (LOAD_HISTORY_LENGTH - 1))
    setHover(clamp(slot - offset, 0, count - 1))
  }
  return { hover: hover !== null && hover < count ? hover : null, onPointerMove, onPointerLeave: () => setHover(null) }
}

function TrendTip({ at, children }: { at: number; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        "pointer-events-none absolute -top-7 z-10 rounded-md bg-popover px-2 py-0.5 text-xs whitespace-nowrap text-popover-foreground tabular-nums shadow-sm",
        at > 0.5 && "-translate-x-full"
      )}
      style={{ left: `${at * 100}%` }}
    >
      {children}
    </span>
  )
}

/** One series over two minutes: a 1.5px line over a 10% wash, fixed 0–max scale, crosshair and value on hover. */
function Sparkline({
  values,
  times,
  label,
  format,
  max = 100,
  height = 24,
}: {
  values: number[]
  times: string[]
  label: string
  format: (v: number) => string
  max?: number
  height?: number
}) {
  const { t } = useI18n()
  const { hover, onPointerMove, onPointerLeave } = useHover(values.length)
  const { x, y, line } = trendPoints(values, max, height)
  const last = values.length - 1
  const shown = hover ?? last
  return (
    <div className="relative w-full touch-none" style={{ height }} onPointerMove={onPointerMove} onPointerLeave={onPointerLeave}>
      <svg
        viewBox={`0 0 ${TREND_W} ${height}`}
        preserveAspectRatio="none"
        className="size-full overflow-visible"
        role="img"
        aria-label={`${label}: ${values.length > 0 ? format(values[last]) : "—"}`}
      >
        {values.length > 1 && (
          <>
            <polygon points={`${x(0)},${height} ${line} ${x(last)},${height}`} className={TONE_AREA["series-1"]} />
            <polyline
              points={line}
              fill="none"
              strokeWidth={1.5}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
              className={TONE_STROKE["series-1"]}
            />
          </>
        )}
        {hover !== null && (
          <line x1={x(hover)} x2={x(hover)} y1={0} y2={height} strokeWidth={1} vectorEffect="non-scaling-stroke" className="stroke-border-strong" />
        )}
      </svg>
      {values.length > 0 && (
        <span
          className="pointer-events-none absolute size-1.5 -translate-1/2 rounded-full bg-foreground ring-2 ring-card"
          style={{ left: `${(x(shown) / TREND_W) * 100}%`, top: y(values[shown]) }}
        />
      )}
      {hover !== null && (
        <TrendTip at={x(hover) / TREND_W}>
          {t("deviceLoad.sampleAt", { value: format(values[hover]), time: formatClock(times[hover] ?? "") })}
        </TrendTip>
      )}
    </div>
  )
}

/** Both directions of one flow on one shared scale, both above the baseline; hover shows both. */
function PairTrend({ a, b, labels, times, height = 32 }: { a: number[]; b: number[]; labels: [string, string]; times: string[]; height?: number }) {
  const { hover, onPointerMove, onPointerLeave } = useHover(a.length)
  const max = Math.max(1e5, ...a, ...b) * 1.1
  const pa = trendPoints(a, max, height)
  const pb = trendPoints(b, max, height)
  const last = a.length - 1
  return (
    <div className="relative w-full touch-none" style={{ height }} onPointerMove={onPointerMove} onPointerLeave={onPointerLeave}>
      <svg viewBox={`0 0 ${TREND_W} ${height}`} preserveAspectRatio="none" className="size-full overflow-visible" aria-hidden>
        <line x1={0} x2={TREND_W} y1={height - 0.5} y2={height - 0.5} strokeWidth={1} vectorEffect="non-scaling-stroke" className="stroke-border" />
        {a.length > 1 && (
          <>
            <polygon points={`${pa.x(0)},${height} ${pa.line} ${pa.x(last)},${height}`} className={TONE_AREA["series-1"]} />
            <polygon points={`${pb.x(0)},${height} ${pb.line} ${pb.x(last)},${height}`} className={TONE_AREA["series-2"]} />
            <polyline points={pa.line} fill="none" strokeWidth={1.5} strokeLinejoin="round" vectorEffect="non-scaling-stroke" className={TONE_STROKE["series-1"]} />
            <polyline points={pb.line} fill="none" strokeWidth={1.5} strokeLinejoin="round" vectorEffect="non-scaling-stroke" className={TONE_STROKE["series-2"]} />
          </>
        )}
        {hover !== null && (
          <line x1={pa.x(hover)} x2={pa.x(hover)} y1={0} y2={height} strokeWidth={1} vectorEffect="non-scaling-stroke" className="stroke-border-strong" />
        )}
      </svg>
      {hover !== null && (
        <TrendTip at={pa.x(hover) / TREND_W}>
          {formatClock(times[hover] ?? "")} · {labels[0]} {formatRate(a[hover] ?? 0)} · {labels[1]} {formatRate(b[hover] ?? 0)}
        </TrendTip>
      )}
    </div>
  )
}

/** One thin bar per logical core in one hue, its height the core's share; figures on hover. */
function CoreBars({ cores }: { cores: number[] }) {
  const { t } = useI18n()
  return (
    <div className="flex h-5 items-end gap-px" aria-hidden>
      {cores.map((p, i) => (
        <div
          key={i}
          title={t("deviceLoad.core", { index: i + 1, percent: formatPercent(p) })}
          className="relative h-full max-w-2 min-w-0 flex-1 overflow-hidden rounded-[2px] bg-foreground/6"
        >
          <div className="absolute inset-x-0 bottom-0 bg-series-1 transition-[height] duration-500" style={{ height: `${Math.max(6, clamp(p))}%` }} />
        </div>
      ))}
    </div>
  )
}

/** A thin meter that turns amber, then red, as it fills. */
function Bar({ percent }: { percent: number }) {
  return (
    <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/8">
      <div className={cn("h-full rounded-full transition-[width] duration-700", severityFill(percent))} style={{ width: `${clamp(percent)}%` }} />
    </div>
  )
}

const MEMORY_TONES: Record<string, string> = {
  app: "bg-series-1",
  used: "bg-series-1",
  wired: "bg-series-2",
  compressed: "bg-series-3",
  cache: "bg-muted-foreground/45",
}

function memoryLabel(t: T, key: string): string {
  switch (key) {
    case "app":
      return t("deviceLoad.memApp")
    case "wired":
      return t("deviceLoad.memWired")
    case "compressed":
      return t("deviceLoad.memCompressed")
    case "cache":
      return t("deviceLoad.memCache")
    case "used":
      return t("deviceLoad.memUsed")
    case "free":
      return t("deviceLoad.memFree")
    default:
      return key
  }
}

type MemoryPart = { key: string; bytes: number }

/** One whole split into its parts with 2px gaps; the legend names them and hover gives the amounts. */
function MemoryBar({ parts, total }: { parts: MemoryPart[]; total: number }) {
  const { t } = useI18n()
  return (
    <div className="flex h-1.5 w-full gap-0.5" aria-hidden>
      {parts.map((p) => (
        <div
          key={p.key}
          title={`${memoryLabel(t, p.key)}: ${formatBytes(p.bytes)}`}
          className={cn("h-full min-w-0.5 rounded-full transition-[width] duration-700", MEMORY_TONES[p.key] ?? "bg-foreground/8")}
          style={{ width: `${total > 0 ? (p.bytes / total) * 100 : 0}%` }}
        />
      ))}
    </div>
  )
}

function MemoryLegend({ parts }: { parts: MemoryPart[] }) {
  const { t } = useI18n()
  return (
    <ul className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
      {parts.map((p) => (
        <li
          key={p.key}
          title={`${memoryLabel(t, p.key)}: ${formatBytes(p.bytes)}${p.key === "cache" ? ` · ${t("deviceLoad.memoryCacheHint")}` : ""}`}
          className="inline-flex items-center gap-1"
        >
          <span className={cn("size-1.5 shrink-0 rounded-full", MEMORY_TONES[p.key] ?? "bg-foreground/15")} aria-hidden />
          {memoryLabel(t, p.key)}
          <span className="sr-only">{formatBytes(p.bytes)}</span>
        </li>
      ))}
    </ul>
  )
}

/** A volume: name and share over a thin bar; a full one turns red with an icon (the tile heading says why). */
function VolumeRow({ name, used, total }: { name: string; used: number; total: number }) {
  const p = total > 0 ? (used / total) * 100 : 0
  return (
    <div className="space-y-1" title={`${name}: ${formatBytes(used)} / ${formatBytes(total)}`}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 truncate">{name}</span>
        <span className={cn("inline-flex shrink-0 items-center gap-1 tabular-nums", p >= LOAD_HIGH_PERCENT ? "font-medium text-destructive" : "text-muted-foreground")}>
          {p >= LOAD_HIGH_PERCENT && <TriangleAlertIcon className="size-3" />}
          {formatPercent(p)}
        </span>
      </div>
      <Bar percent={p} />
    </div>
  )
}

function Rate({ tone, label, value, strong = false }: { tone: Tone; label: string; value: number; strong?: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])} aria-hidden />
      {label}
      <span className={cn("text-foreground tabular-nums", strong && "text-sm font-semibold")}>{formatRate(value)}</span>
    </span>
  )
}

/** A compact tile: icon and name with a short note (or a warning) on the right, then the figures. */
function Tile({
  icon: Icon,
  title,
  right,
  className,
  children,
}: {
  icon: LucideIcon
  title: string
  right?: React.ReactNode
  className?: string
  children: React.ReactNode
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-2.5 rounded-xl bg-card p-3", className)}>
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="shrink-0">{title}</span>
        {right !== undefined && <span className="ml-auto block min-w-0 truncate text-right tabular-nums">{right}</span>}
      </div>
      {children}
    </div>
  )
}

function Headline({ value, sub, title }: { value: string; sub?: string; title?: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-1" title={title}>
      <span className="text-xl leading-none font-semibold tabular-nums">{value}</span>
      {sub && <span className="max-w-full truncate text-xs text-muted-foreground tabular-nums">{sub}</span>}
    </div>
  )
}

function Footnote({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <div className="mt-auto text-xs text-muted-foreground tabular-nums" title={title}>
      {children}
    </div>
  )
}

// ── panel ───────────────────────────────────────────────────────────────────────────────────────────────────────

export function DeviceLoadPanel({
  tunnelManager,
  device,
  online,
  active,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  online: boolean
  /** The Status tab is the one shown. */
  active: boolean
}) {
  const { t } = useI18n()
  const pageVisible = usePageVisible()
  const { history, unsupported, failed, reconnecting } = useDeviceLoad(tunnelManager, device, online && active && pageVisible)
  const [keptInterface, setKeptInterface] = useState<string | null>(() => readKeptInterface(device?.id))

  const latest = history.length > 0 ? history[history.length - 1] : null
  const nic = resolveInterface(latest, keptInterface)
  const series = useMemo(() => {
    const rates = history.map((s) => interfaceRates(s, nic))
    return {
      times: history.map((s) => s.sampled_at),
      cpu: history.map((s) => s.cpu_percent),
      gpu: history.map((s) => s.gpus?.[0]?.utilization_percent ?? 0),
      down: rates.map((r) => r.down),
      up: rates.map((r) => r.up),
    }
  }, [history, nic])

  const notice = loadNoticeKey({ online, unsupported, failed })
  if (notice) return <LoadNotice icon={online}>{t(notice)}</LoadNotice>

  const status = reconnecting
    ? t("deviceLoad.reconnecting")
    : latest
      ? t("deviceLoad.cadence", {
          interval: Math.round(latest.interval_ms / 1000),
          minutes: Math.round((LOAD_HISTORY_LENGTH * latest.interval_ms) / 60_000),
        })
      : t("deviceLoad.waiting")

  return (
    <section aria-label={t("device.tabStatus")} className="@container">
      <p className="mb-2 text-xs text-muted-foreground" aria-live="polite">
        {status}
      </p>
      {!latest ? (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2 @3xl:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-36 rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-14 rounded-xl" />
        </div>
      ) : (
        <LoadCards
          latest={latest}
          series={series}
          nic={nic}
          onPickInterface={(id) => {
            setKeptInterface(id)
            keepInterface(device?.id, id)
          }}
          className={cn(reconnecting && "opacity-60")}
        />
      )}
    </section>
  )
}

/** The line shown in place of the cards, if any: offline, a Connector without `watch_load`, or a stream refused for good. */
export function loadNoticeKey(state: { online: boolean; unsupported: boolean; failed: boolean }): MessageKey | null {
  if (!state.online) return "deviceLoad.offline"
  if (state.unsupported) return "deviceLoad.unsupported"
  if (state.failed) return "deviceLoad.unavailable"
  return null
}

/** A centred line in place of the cards, matching the Logs tab's empty states. */
function LoadNotice({ icon = false, children }: { icon?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 py-16 text-center text-sm text-muted-foreground">
      {icon && <ActivityIcon className="size-6 stroke-[1.5]" aria-hidden />}
      <p className="max-w-sm">{children}</p>
    </div>
  )
}

function LoadCards({
  latest,
  series,
  nic,
  onPickInterface,
  className,
}: {
  latest: DeviceLoadSample
  series: { times: string[]; cpu: number[]; gpu: number[]; down: number[]; up: number[] }
  nic: string | null
  onPickInterface: (id: string) => void
  className?: string
}) {
  const { t } = useI18n()
  const gpu = latest.gpus?.[0] ?? null
  const cores = latest.cpu_cores
  const busiest = cores.length > 0 ? Math.max(...cores) : latest.cpu_percent
  const memPct = memoryPercent(latest)
  const breakdown = (latest.memory_breakdown ?? []).filter((p) => p.bytes > 0)
  const swapTotal = latest.swap_total_bytes ?? 0
  const hasDiskRates = latest.disk_read_bytes_per_sec !== undefined || latest.disk_write_bytes_per_sec !== undefined
  const disks = latest.disks ?? []
  const hasDisks = disks.length > 0 || hasDiskRates
  const { shown: shownDisks, hidden: hiddenDisks } = volumesToShow(disks)
  const fullest = disks.reduce((m, v) => Math.max(m, v.total_bytes > 0 ? (v.used_bytes / v.total_bytes) * 100 : 0), 0)
  const network = latest.network ?? []
  const loadAvg = latest.load_avg && latest.load_avg.length >= 3 ? latest.load_avg : null
  const loadAvgArgs = loadAvg ? { one: loadAvg[0].toFixed(2), five: loadAvg[1].toFixed(2), fifteen: loadAvg[2].toFixed(2) } : null
  const nicOptions = [
    ...network.map((n) => ({ value: n.id, label: n.name === n.id ? n.id : t("deviceLoad.interfaceLabel", { name: n.name, id: n.id }) })),
    ...(network.length > 1 ? [{ value: ALL_INTERFACES, label: t("deviceLoad.allInterfaces") }] : []),
  ]
  const lastDown = series.down[series.down.length - 1] ?? 0
  const lastUp = series.up[series.up.length - 1] ?? 0
  const gpuMemory =
    gpu && gpu.memory_used_bytes !== undefined && gpu.memory_total_bytes !== undefined && gpu.memory_total_bytes > 0
      ? { used: gpu.memory_used_bytes, total: gpu.memory_total_bytes }
      : null
  const gpuShort = gpu
    ? [gpu.temperature_c !== undefined ? `${Math.round(gpu.temperature_c)}°C` : null, gpu.power_watts !== undefined ? `${Math.round(gpu.power_watts)} W` : null]
        .filter(Boolean)
        .join(" · ")
    : ""
  const gpuLong = gpu
    ? [
        gpu.temperature_c !== undefined ? t("deviceLoad.gpuTemp", { value: Math.round(gpu.temperature_c) }) : null,
        gpu.power_watts !== undefined ? t("deviceLoad.gpuPower", { value: Math.round(gpu.power_watts) }) : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : ""
  // Two columns on a phone, one row of tiles once there is room; an odd last tile spans the phone row.
  const tiles = 2 + (gpu ? 1 : 0) + (hasDisks ? 1 : 0)
  const spanLast = tiles === 3 ? "col-span-2 @3xl:col-span-1" : undefined

  return (
    <div className={cn("space-y-2", className)}>
      <div className={cn("grid grid-cols-2 gap-2", tiles === 4 ? "@3xl:grid-cols-4" : tiles === 3 ? "@3xl:grid-cols-3" : undefined)}>
        {/* CPU: share + a bar per core, trend, load average */}
        <Tile
          icon={CpuIcon}
          title={t("deviceLoad.cpu")}
          right={latest.cpu_percent >= LOAD_HIGH_PERCENT ? <Warning label={t("deviceLoad.high")} /> : t("deviceLoad.coresShort", { count: cores.length })}
        >
          <div className="flex items-end gap-3">
            <Headline
              value={formatPercent(latest.cpu_percent)}
              sub={cores.length > CORE_BARS_MAX ? t("deviceLoad.busiestCore", { percent: formatPercent(busiest) }) : undefined}
            />
            {cores.length > 1 && cores.length <= CORE_BARS_MAX && (
              <div className="min-w-0 flex-1">
                <CoreBars cores={cores} />
              </div>
            )}
          </div>
          <Sparkline values={series.cpu} times={series.times} label={t("deviceLoad.cpu")} format={formatPercent} />
          {loadAvgArgs ? (
            <Footnote title={t("deviceLoad.loadAvgLine", loadAvgArgs)}>{t("deviceLoad.loadAvgShort", loadAvgArgs)}</Footnote>
          ) : (
            cores.length > 1 && (
              <Footnote title={t("deviceLoad.noLoadAvg")}>{t("deviceLoad.busiestCore", { percent: formatPercent(busiest) })}</Footnote>
            )
          )}
        </Tile>

        {/* GPU: share (+ temperature / power where reported), trend, graphics memory */}
        {gpu && (
          <Tile
            icon={MonitorIcon}
            title={t("deviceLoad.gpu")}
            right={gpu.utilization_percent >= LOAD_HIGH_PERCENT ? <Warning label={t("deviceLoad.high")} /> : gpu.name}
          >
            <Headline
              value={formatPercent(gpu.utilization_percent)}
              sub={gpuShort || (gpu.core_count !== undefined ? t("deviceLoad.gpuCores", { count: gpu.core_count }) : undefined)}
              title={gpuLong || undefined}
            />
            <Sparkline values={series.gpu} times={series.times} label={t("deviceLoad.gpu")} format={formatPercent} />
            {gpuMemory && (
              <div className="mt-auto space-y-1">
                <div className="flex flex-wrap justify-between gap-x-2 text-xs text-muted-foreground tabular-nums">
                  <span className="max-w-full truncate">{gpu.core_count !== undefined ? t("deviceLoad.sharedGraphicsMemory") : t("deviceLoad.vram")}</span>
                  <span className="max-w-full truncate">{t("deviceLoad.memoryOf", { used: formatBytes(gpuMemory.used), total: formatBytes(gpuMemory.total) })}</span>
                </div>
                <Bar percent={(gpuMemory.used / gpuMemory.total) * 100} />
              </div>
            )}
          </Tile>
        )}

        {/* Memory: share and amount, its parts, swap */}
        <Tile
          icon={MemoryStickIcon}
          title={t("deviceLoad.memory")}
          right={memPct >= LOAD_HIGH_PERCENT ? <Warning label={t("deviceLoad.high")} /> : undefined}
          className={hasDisks ? undefined : spanLast}
        >
          <Headline
            value={formatPercent(memPct)}
            sub={t("deviceLoad.memoryOf", { used: formatBytes(latest.memory_used_bytes), total: formatBytes(latest.memory_total_bytes) })}
          />
          {breakdown.length > 0 ? (
            <>
              <MemoryBar parts={breakdown} total={latest.memory_total_bytes} />
              <MemoryLegend parts={breakdown} />
            </>
          ) : (
            <Bar percent={memPct} />
          )}
          {swapTotal > 0 && (
            <Footnote>
              {t("deviceLoad.swapOf", { used: formatBytes(latest.swap_used_bytes ?? 0), total: formatBytes(swapTotal) })}
            </Footnote>
          )}
        </Tile>

        {/* Disks: each volume's share, read / write */}
        {hasDisks && (
          <Tile
            icon={HardDriveIcon}
            title={t("deviceLoad.disk")}
            right={fullest >= LOAD_HIGH_PERCENT ? <Warning label={t("deviceLoad.lowSpace")} /> : undefined}
            className={spanLast}
          >
            {shownDisks.length > 0 && (
              <div className="space-y-2">
                {shownDisks.map((v) => (
                  <VolumeRow key={v.id} name={v.name} used={v.used_bytes} total={v.total_bytes} />
                ))}
                {hiddenDisks > 0 && <div className="text-xs text-muted-foreground">{t("deviceLoad.moreVolumes", { count: hiddenDisks })}</div>}
              </div>
            )}
            {hasDiskRates && (
              <div className="mt-auto flex flex-wrap gap-x-3 gap-y-0.5">
                <Rate tone="series-1" label={t("deviceLoad.read")} value={latest.disk_read_bytes_per_sec ?? 0} />
                <Rate tone="series-2" label={t("deviceLoad.write")} value={latest.disk_write_bytes_per_sec ?? 0} />
              </div>
            )}
          </Tile>
        )}
      </div>

      {/* Network: interface, download / upload, both on one scale */}
      {network.length > 0 && nic && (
        <div className="flex flex-col gap-2 rounded-xl bg-card p-3 @2xl:flex-row @2xl:items-center @2xl:gap-5">
          <div className="flex min-w-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground @2xl:max-w-64 @2xl:shrink-0">
            <NetworkIcon className="size-3.5 shrink-0" aria-hidden />
            {t("deviceLoad.network")}
            <span className="ml-auto min-w-0 truncate @2xl:ml-1">
              {nicOptions.length > 1 ? (
                <DropdownSelect
                  value={nic}
                  options={nicOptions}
                  onChange={onPickInterface}
                  label={t("deviceLoad.selectInterface")}
                  size="xs"
                  variant="ghost"
                  align="end"
                />
              ) : (
                nicOptions[0]?.label
              )}
            </span>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 @2xl:shrink-0">
            <Rate tone="series-1" label={t("deviceLoad.download")} value={lastDown} strong />
            <Rate tone="series-2" label={t("deviceLoad.upload")} value={lastUp} strong />
          </div>
          <div className="min-w-0 flex-1">
            <PairTrend a={series.down} b={series.up} labels={[t("deviceLoad.download"), t("deviceLoad.upload")]} times={series.times} />
          </div>
        </div>
      )}
    </div>
  )
}
