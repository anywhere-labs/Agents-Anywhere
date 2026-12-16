"use client"

import { useId, useMemo } from "react"

import { cn } from "@/lib/utils"

import type { Item, Status } from "@/lib/radar/model"

import styles from "./views.module.css"

/** 雷达盘所需的本地化文案与取词函数（由 views.tsx 从 i18n 传入，保持此处不引入翻译键、不拼裸标点）。 */
export type OrbitLabels = {
  /** 整盘分组可访问名，如“实时雷达，共 N 个信号”。 */
  groupId: (count: number) => string
  /** 圆心计数下的说明：有信号时。 */
  signalCaption: string
  /** 圆心计数下的说明：无信号时。 */
  noSignalCaption: string
  /** 单个信号的展示名（别名/标题，绝不含原始 id）。 */
  name: (item: Item) => string
  /** 状态的本地化显示名。 */
  statusLabel: (status: Status) => string
  /** 协作的本地化名词。 */
  team: string
  /** 单信号可访问名：名称、状态、运行成员数，避免裸枚举与裸标点。 */
  signalAria: (name: string, status: string, running: number, teamLabel: string) => string
  /** 无运行成员时的单信号可访问名：只有名称与状态，避免朗读“0 位”。 */
  signalStatusAria: (name: string, status: string) => string
}

/** 状态 -> 色层类名。所有颜色定义在 CSS 里，TSX 只选类名。 */
const TONE_CLASS: Record<Status, string> = {
  waiting: styles.toneWaiting,
  running: styles.toneRunning,
  error: styles.toneError,
  unread: styles.toneUnread,
  idle: styles.toneIdle,
  offline: styles.toneOffline,
}

const RING_RADII = [84, 63, 42]
/** 单信号卫星上限（避免一个密集团队把盘面糊住）。 */
const MAX_SATELLITES = 4
/** 盘面最多为多少个并行协作信号绘制卫星（多团队同时在场时仍可读）。 */
const MAX_SWARMED_SIGNALS = 6

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function polar(radius: number, deg: number) {
  const rad = (deg * Math.PI) / 180
  return { x: 120 + radius * Math.sin(rad), y: 120 - radius * Math.cos(rad) }
}

function pathOf(from: { x: number; y: number }, to: { x: number; y: number }): string {
  return `M${round2(from.x)} ${round2(from.y)}L${round2(to.x)} ${round2(to.y)}`
}

/** 从圆心到 `radius`、从 12 点顺时针扫过 `span` 度的扇区。 */
function wedgePath(span: number, radius: number): string {
  const tip = polar(radius, span)
  const large = span > 180 ? 1 : 0
  return `M120 120L120 ${round2(120 - radius)}A${radius} ${radius} 0 ${large} 1 ${round2(tip.x)} ${round2(tip.y)}Z`
}

/** 信号所在轨道上的短弧，标记其方位。 */
function arcPath(radius: number, from: number, to: number): string {
  const a = polar(radius, from)
  const b = polar(radius, to)
  const large = Math.abs(to - from) > 180 ? 1 : 0
  return `M${round2(a.x)} ${round2(a.y)}A${radius} ${radius} 0 ${large} 1 ${round2(b.x)} ${round2(b.y)}`
}

/** 协作卫星：真实 running 成员，最多 4 颗，围绕信号对称排布。 */
function satellitePositions(slot: { x: number; y: number; coreR: number; angle: number }, count: number) {
  const out: { x: number; y: number }[] = []
  if (!count) return out
  const radius = Math.max(5, Math.min(9, slot.coreR * 2.6))
  const spread = count > 1 ? 64 : 0
  const inward = slot.angle + 180
  for (let i = 0; i < count; i += 1) {
    const t = count > 1 ? i / (count - 1) - 0.5 : 0
    const theta = ((inward + t * spread) * Math.PI) / 180
    out.push({ x: round2(slot.x + radius * Math.sin(theta)), y: round2(slot.y - radius * Math.cos(theta)) })
  }
  return out
}

/** 轨道容量：把信号铺到最多三层轨道，避免邻点重叠。 */
function ringCaps(total: number): [number, number, number] {
  if (total <= 6) return [total, 0, 0]
  if (total <= 13) {
    const wide = Math.ceil(total * 0.62)
    return [wide, total - wide, 0]
  }
  const outer = Math.ceil(total * 0.46)
  const middle = Math.ceil((total - outer) * 0.6)
  return [outer, middle, total - outer - middle]
}

export function Orbit({
  items,
  activeKey,
  onSelect,
  labels,
}: {
  items: Item[]
  activeKey: string
  onSelect?: (key: string) => void
  labels: OrbitLabels
}) {
  const scopeId = useId()

  const view = useMemo(() => {
    // 布局稳定性：信号位置只由 key 决定，状态变化或高频更新都不会让信号换位。
    // 状态优先只用于右侧列表与看板/矩阵的呈现顺序，不参与盘面定位。
    const list = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

    const caps = ringCaps(list.length)
    const slots: {
      key: string
      item: Item
      tone: Status
      x: number
      y: number
      angle: number
      radius: number
      coreR: number
      hitR: number
      running: number
    }[] = []
    let cursor = 0
    for (let ring = 0; ring < caps.length; ring += 1) {
      const count = caps[ring]
      if (!count) continue
      const radius = RING_RADII[ring]
      const step = 360 / count
      const offset = ring % 2 ? step / 2 : 0
      const gap = count < 2 ? radius : 2 * radius * Math.sin(Math.PI / count)
      const coreR = Math.max(1.8, Math.min(3.4, gap * 0.16))
      const hitR = Math.max(3.6, Math.min(11, gap * 0.42))
      for (let j = 0; j < count; j += 1) {
        const item = list[cursor + j]
        if (!item) break
        const angle = offset + j * step
        const pos = polar(radius, angle)
        slots.push({
          key: item.key,
          item,
          tone: item.status,
          x: round2(pos.x),
          y: round2(pos.y),
          angle,
          radius,
          coreR: round2(coreR),
          hitR: round2(hitR),
          running: item.members.filter((m) => m.phase === "running").length,
        })
      }
      cursor += count
    }

    // 刻度：每 5° 一条短刻度，每 30° 一条主刻度。
    const minor: string[] = []
    const major: string[] = []
    for (let deg = 0; deg < 360; deg += 5) {
      const isMajor = deg % 30 === 0
      const seg = pathOf(polar(isMajor ? 100 : 104, deg), polar(109, deg))
      if (isMajor) major.push(seg)
      else minor.push(seg)
    }

    return { slots, ticks: { minor: minor.join(""), major: major.join("") }, total: list.length }
  }, [items])

  // 任何在场上有并行协作（有 running 成员）的信号都画卫星，不只聚焦的那一个。
  const swarmedSlots = view.slots.filter((slot) => slot.running > 0).slice(0, MAX_SWARMED_SIGNALS)
  const overflow = swarmedSlots.reduce((sum, slot) => sum + Math.max(0, slot.running - MAX_SATELLITES), 0)

  const hubCount = view.total > 99 ? "99+" : String(view.total).padStart(2, "0")

  return (
    <svg
      className={cn(styles.radarSvg)}
      viewBox="0 0 240 240"
      role="group"
      aria-label={labels.groupId(view.total)}
    >
      <defs>
        {/* 扫线拖尾：扇区由淡到亮，读起来是移动的光束而非一块死色。 */}
        <linearGradient id={`${scopeId}-tail`} gradientUnits="userSpaceOnUse" x1={120} y1={120} x2={120} y2={12}>
          <stop offset="0%" stopColor="var(--rv-signal)" stopOpacity="0.02" />
          <stop offset="55%" stopColor="var(--rv-signal)" stopOpacity="0.14" />
          <stop offset="100%" stopColor="var(--rv-signal)" stopOpacity="0.3" />
        </linearGradient>
        <linearGradient id={`${scopeId}-edge`} gradientUnits="userSpaceOnUse" x1={120} y1={120} x2={120} y2={12}>
          <stop offset="0%" stopColor="var(--rv-signal)" stopOpacity="0" />
          <stop offset="100%" stopColor="var(--rv-signal)" stopOpacity="0.85" />
        </linearGradient>
      </defs>

      <path className={styles.tickMinor} d={view.ticks.minor} fill="none" />
      <path className={styles.tickMajor} d={view.ticks.major} fill="none" />

      {RING_RADII.map((radius) => (
        <circle key={`ring-${radius}`} className={styles.ring} cx={120} cy={120} r={radius} />
      ))}
      <circle className={styles.ringStrong} cx={120} cy={120} r={96} />
      <path className={styles.crosshair} d="M120 12L120 228M12 120L228 120" fill="none" />

      <g className={styles.sweep}>
        <path className={styles.sweepTrail} d={wedgePath(58, 96)} fill={`url(#${scopeId}-tail)`} />
        <path className={styles.sweepEdge} d="M120 120L120 24" fill="none" stroke={`url(#${scopeId}-edge)`} />
      </g>

      {view.slots.map((slot) => {
        const active = slot.key === activeKey
        const hot = slot.tone === "waiting" || slot.tone === "error" || slot.tone === "offline"
        const coreR = active ? round2(slot.coreR * 1.45) : slot.coreR
        const ringR = round2(slot.coreR * 2.4 + 1.6)
        // 无运行成员时不朗读“0 位”，改用只含名称与状态的可访问名。
        const accessibleName =
          slot.running > 0
            ? labels.signalAria(labels.name(slot.item), labels.statusLabel(slot.tone), slot.running, labels.team)
            : labels.signalStatusAria(labels.name(slot.item), labels.statusLabel(slot.tone))
        return (
          <g
            key={slot.key}
            className={cn(
              styles.signal,
              TONE_CLASS[slot.tone],
              active && styles.signalIsActive,
              hot && styles.signalHot,
            )}
            role="button"
            tabIndex={0}
            aria-label={accessibleName}
            onClick={() => onSelect?.(slot.key)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault()
                onSelect?.(slot.key)
              }
            }}
          >
            {/* 命中盘在前，视觉标记在后，保证小信号也能点到。 */}
            <circle className={styles.signalHit} cx={slot.x} cy={slot.y} r={slot.hitR} />
            <circle className={styles.signalHalo} cx={slot.x} cy={slot.y} r={ringR} />
            <circle className={styles.signalFocus} cx={slot.x} cy={slot.y} r={round2(slot.coreR + 3.2)} />
            <circle className={styles.signalCore} cx={slot.x} cy={slot.y} r={coreR} />

            {/* 向中心的短刻度线，强化“仪表盘”的读感。 */}
            <line
              className={cn(styles.stick, active && styles.stickActive)}
              x1={round2(polar(96, slot.angle).x)}
              y1={round2(polar(96, slot.angle).y)}
              x2={round2(polar(112, slot.angle).x)}
              y2={round2(polar(112, slot.angle).y)}
            />

            {active && (
              <>
                <line className={styles.lead} x1={120} y1={120} x2={slot.x} y2={slot.y} />
                <path className={styles.azimuth} d={arcPath(slot.radius, slot.angle - 5.5, slot.angle + 5.5)} />
              </>
            )}
          </g>
        )
      })}

      {/* 卫星是装饰：pointer-events:none，点击永远落在信号点上。多团队并行时各自显示。 */}
      {swarmedSlots.length > 0 && (
        <g className={styles.swarm} aria-hidden>
          {swarmedSlots.flatMap((slot) => {
            const shown = Math.min(slot.running, MAX_SATELLITES)
            return satellitePositions(slot, shown).map((sat, index) => (
              <g key={`sat-${slot.key}-${index}`}>
                <line className={styles.swarmLink} x1={slot.x} y1={slot.y} x2={sat.x} y2={sat.y} />
                <circle className={styles.swarmSatellite} cx={sat.x} cy={sat.y} r={2.6} />
                <circle className={styles.swarmCore} cx={sat.x} cy={sat.y} r={1.1} />
              </g>
            ))
          })}
          {overflow > 0 && (
            <text className={styles.swarmCount} x={120} y={222} textAnchor="middle">
              +{overflow}
            </text>
          )}
        </g>
      )}

      <circle className={styles.hub} cx={120} cy={120} r={25} />
      <circle className={styles.hubCore} cx={120} cy={120} r={21} />
      <text className={styles.hubNum} x={120} y={119} textAnchor="middle">
        {hubCount}
      </text>
      <text className={styles.hubCap} x={120} y={130} textAnchor="middle">
        {view.total ? labels.signalCaption : labels.noSignalCaption}
      </text>
    </svg>
  )
}
