"use client"

import { useMemo, useState, type ReactNode } from "react"
import { ArrowUpRightIcon, CheckIcon, PencilIcon, PinIcon, XIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

import type { RadarController } from "@/lib/radar/controller"
import type { Item, Mode, Phase, Status } from "@/lib/radar/model"

import { Orbit, type OrbitLabels } from "./orbit"
import styles from "./views.module.css"

/** 取词函数：与 useI18n 的 t 完全同型，避免宽签名导致类型不兼容。 */
type T = ReturnType<typeof useI18n>["t"]

/** 状态 -> 色层类名（颜色全在 CSS，TSX 只选类名）。 */
const TONE_CLASS: Record<Status, string> = {
  waiting: styles.toneWaiting,
  running: styles.toneRunning,
  error: styles.toneError,
  unread: styles.toneUnread,
  idle: styles.toneIdle,
  offline: styles.toneOffline,
}

/** 状态标签文案键。 */
const STATUS_KEY: Record<Status, "radar.legendIdle" | "radar.legendWaiting" | "radar.legendRunning" | "radar.legendError" | "radar.legendUnread" | "radar.legendOffline"> = {
  idle: "radar.legendIdle",
  waiting: "radar.legendWaiting",
  running: "radar.legendRunning",
  error: "radar.legendError",
  unread: "radar.legendUnread",
  offline: "radar.legendOffline",
}

/** 排序：置顶优先，再按留意程度，最后按更新时间，保证各视图顺序一致、稳定。 */
const TONE_RANK: Record<Status, number> = {
  waiting: 0,
  error: 1,
  offline: 2,
  unread: 3,
  running: 4,
  idle: 5,
}

const STATUS_ORDER: Status[] = ["waiting", "error", "offline", "unread", "running", "idle"]

export function orderRadarItems(items: Item[]): Item[] {
  return [...items].sort((a, b) => {
    const pa = a.pinned === true ? 1 : 0
    const pb = b.pinned === true ? 1 : 0
    if (pa !== pb) return pb - pa
    const ra = TONE_RANK[a.status]
    const rb = TONE_RANK[b.status]
    if (ra !== rb) return ra - rb
    return b.updated - a.updated
  })
}

/** 看板/矩阵的四列：把 error 归入“需要我”，保持一屏可读。 */
type Column = "needsYou" | "running" | "newResult" | "idle"

const COLUMN_ORDER: Column[] = ["needsYou", "running", "newResult", "idle"]

function columnOf(status: Status): Column {
  if (status === "waiting" || status === "error") return "needsYou"
  if (status === "running") return "running"
  if (status === "unread") return "newResult"
  return "idle"
}

const COLUMN_LABEL_KEY: Record<Column, "radar.boardColumnNeedsYou" | "radar.boardColumnRunning" | "radar.boardColumnNewResult" | "radar.boardColumnIdle"> = {
  needsYou: "radar.boardColumnNeedsYou",
  running: "radar.boardColumnRunning",
  newResult: "radar.boardColumnNewResult",
  idle: "radar.boardColumnIdle",
}

const PHASE_LABEL_KEY: Record<Phase, "radar.memberPhaseRunning" | "radar.memberPhaseWaiting" | "radar.memberPhaseCompleted" | "radar.memberPhaseFailed" | "radar.memberPhaseCancelled" | "radar.memberPhaseUnknown"> = {
  running: "radar.memberPhaseRunning",
  waiting: "radar.memberPhaseWaiting",
  completed: "radar.memberPhaseCompleted",
  failed: "radar.memberPhaseFailed",
  cancelled: "radar.memberPhaseCancelled",
  unknown: "radar.memberPhaseUnknown",
}

const PHASE_CLASS: Record<Phase, string> = {
  running: styles.phaseRunning,
  waiting: styles.phaseWaiting,
  completed: styles.phaseCompleted,
  failed: styles.phaseFailed,
  cancelled: styles.phaseCancelled,
  unknown: styles.phaseUnknown,
}

/** 状态点/标签类名后缀（如 waiting -> Waiting）。 */
function dotClass(status: Status): string {
  return styles[`dot${status.charAt(0).toUpperCase()}${status.slice(1)}`]
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function timeLabel(updated: number, t: T): string {
  if (!Number.isFinite(updated) || updated <= 0) return ""
  const delta = Date.now() - updated
  if (delta < 60_000) return t("radar.justNow")
  if (delta < 3_600_000) return t("radar.minutesAgo", { n: Math.floor(delta / 60_000) })
  if (delta < 86_400_000) return t("radar.hoursAgo", { n: Math.floor(delta / 3_600_000) })
  const date = new Date(updated)
  return t("radar.dayTime", { month: date.getMonth() + 1, day: date.getDate() })
}

/** 展示名：别名优先，其次标题，绝不使用任何原始 id。 */
function displayName(item: Item, t: T): string {
  const alias = item.alias?.trim()
  if (alias) return alias
  const title = item.title?.trim()
  return title || t("radar.unknownName")
}

function projectLabel(item: Item, t: T): string {
  const project = item.project?.trim()
  return project || t("radar.noProject")
}

function statusLabel(status: Status, t: T): string {
  return t(STATUS_KEY[status])
}

/** 团队概要：真实成员计数 + 名称；未知时明确说明未知，不臆造。计数恒为数值。 */
function teamSummary(item: Item, t: T) {
  const running = item.members.filter((m) => m.phase === "running").length
  const waiting = item.members.filter((m) => m.phase === "waiting").length
  if (!item.known && !item.members.length) {
    return { known: false, hint: t("radar.teamUnknown"), running, waiting, names: [] as string[] }
  }
  const names = item.members.map((m) => m.name || t("radar.unknownName"))
  if (!item.members.length) {
    return { known: true, hint: t("radar.teamEmpty"), running, waiting, names }
  }
  const parts = [t("radar.teamMembers", { count: item.members.length })]
  if (running) parts.push(t("radar.teamRunning", { count: running }))
  if (waiting) parts.push(t("radar.teamWaiting", { count: waiting }))
  return { known: true, hint: parts.join(" · "), running, waiting, names }
}

/** 顶部状态条。 */
function Head({
  counts,
  legend,
  t,
}: {
  counts: { total: number; waiting: number; unread: number }
  legend: Status[]
  t: T
}) {
  return (
    <div className={styles.head}>
      <span className={styles.live}>
        <span className={styles.liveDot} aria-hidden />
        {t("radar.live")}
      </span>
      <span className={styles.stat}>
        <b>{counts.total}</b> {t("radar.signals")}
      </span>
      {counts.waiting > 0 && (
        <span className={cn(styles.stat, styles.statWarning)}>
          <b>{counts.waiting}</b> {t("radar.waiting")}
        </span>
      )}
      {counts.unread > 0 && (
        <span className={cn(styles.stat, styles.statUnread)}>
          <b>{counts.unread}</b> {t("radar.newResults")}
        </span>
      )}
      <span className={styles.legend}>
        {legend.map((status) => (
          <span key={status} className={cn(styles.legendItem, dotClass(status))}>
            <span className={styles.legendDot} aria-hidden />
            {t(STATUS_KEY[status])}
          </span>
        ))}
      </span>
    </div>
  )
}

/** 状态标签胶囊。 */
function StatusTag({ status, t }: { status: Status; t: T }) {
  return <span className={cn(styles.tag, dotClass(status))}>{statusLabel(status, t)}</span>
}

/** 协作胶囊：独立于状态色的品牌紫，可点击展开成员。 */
function TeamBadge({
  item,
  t,
  onToggle,
  expanded,
}: {
  item: Item
  t: T
  onToggle: (key: string) => void
  expanded: boolean
}) {
  const summary = teamSummary(item, t)
  if (!item.known && !item.members.length) {
    // 没有团队信息就不渲染胶囊，避免制造“看起来有协作”的假象。
    return null
  }
  const live = summary.running > 0
  const shown = summary.running > 0 ? summary.running : item.members.length
  return (
    <button
      type="button"
      className={cn(styles.team, live && styles.teamLive)}
      title={summary.hint}
      aria-label={summary.hint}
      aria-expanded={expanded}
      onClick={(event) => {
        event.stopPropagation()
        onToggle(item.key)
      }}
    >
      <span className={styles.teamDot} aria-hidden />
      <span className={styles.teamNum}>{shown}</span>
      <span className={styles.teamLabel}>{t("radar.team")}</span>
    </button>
  )
}

/** 成员快览列表（展开时出现）。 */
function MemberList({ item, t }: { item: Item; t: T }) {
  if (!item.members.length) return <div className={styles.members}>{t("radar.teamEmpty")}</div>
  return (
    <div className={styles.members}>
      {item.members.map((member) => (
        <div key={member.id} className={styles.member}>
          <span className={styles.memberName}>{member.name || t("radar.unknownName")}</span>
          <span className={cn(styles.memberPhase, PHASE_CLASS[member.phase])}>{t(PHASE_LABEL_KEY[member.phase])}</span>
        </div>
      ))}
    </div>
  )
}

/** 行内别名编辑：回车/失焦提交，Esc 取消；最大 120 字符。 */
function AliasEditor({
  item,
  onSubmit,
  onCancel,
  t,
}: {
  item: Item
  onSubmit: (alias: string) => void
  onCancel: () => void
  t: T
}) {
  const [value, setValue] = useState(item.alias ?? "")
  return (
    <input
      className={styles.aliasInput}
      value={value}
      maxLength={120}
      autoFocus
      aria-label={t("radar.editAlias")}
      placeholder={t("radar.aliasPlaceholder")}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => onSubmit(value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault()
          onSubmit(value)
        } else if (event.key === "Escape") {
          event.preventDefault()
          onCancel()
        }
      }}
    />
  )
}

/** 铅笔（别名编辑）按钮：与“打开”按钮并排，编辑永不触发打开。 */
function EditAlias({
  item,
  onStart,
  t,
}: {
  item: Item
  onStart: (key: string) => void
  t: T
}) {
  const label = t("radar.editAlias")
  return (
    <button
      type="button"
      className={styles.edit}
      title={label}
      aria-label={`${label}：${displayName(item, t)}`}
      onClick={(event) => {
        event.stopPropagation()
        onStart(item.key)
      }}
    >
      <PencilIcon className="size-3" aria-hidden />
    </button>
  )
}

/** 顶部操作按钮组：置顶、已读、取消关注。 */
function ActionButtons({
  item,
  onPin,
  onMark,
  onUnfollow,
  t,
}: {
  item: Item
  onPin: (item: Item) => void
  onMark: (item: Item) => void
  onUnfollow: (item: Item) => void
  t: T
}) {
  return (
    <span className={styles.listRowTools}>
      <button
        type="button"
        className={cn(styles.iconAction, item.pinned === true && styles.iconActionActive)}
        title={item.pinned === true ? t("radar.unpin") : t("radar.pin")}
        aria-label={item.pinned === true ? t("radar.unpin") : t("radar.pin")}
        aria-pressed={item.pinned === true}
        onClick={(event) => {
          event.stopPropagation()
          onPin(item)
        }}
      >
        <PinIcon className="size-3.5" aria-hidden />
      </button>
      <button
        type="button"
        className={cn(styles.iconAction, item.unread && styles.iconActionActive)}
        title={item.unread ? t("radar.markRead") : t("radar.markUnread")}
        aria-label={item.unread ? t("radar.markRead") : t("radar.markUnread")}
        aria-pressed={item.unread}
        onClick={(event) => {
          event.stopPropagation()
          onMark(item)
        }}
      >
        <CheckIcon className="size-3.5" aria-hidden />
      </button>
      <button
        type="button"
        className={styles.iconAction}
        title={t("radar.unfollow")}
        aria-label={t("radar.unfollow")}
        onClick={(event) => {
          event.stopPropagation()
          onUnfollow(item)
        }}
      >
        <XIcon className="size-3.5" aria-hidden />
      </button>
    </span>
  )
}

/** 空态。 */
function Blank({ t }: { t: T }) {
  return (
    <div className={styles.blank}>
      <span className={styles.blankTitle}>{t("radar.emptyTitle")}</span>
      <span className={styles.blankText}>{t("radar.emptyHint")}</span>
    </div>
  )
}

/** 雷达视图：图形 + 有序列表。 */
function RadarView({
  items,
  activeKey,
  available,
  editingKey,
  expandedTeams,
  onSelect,
  onOpen,
  onStartEdit,
  onSubmitAlias,
  onCancelEdit,
  onToggleTeam,
  t,
}: ViewProps) {
  const ordered = useMemo(() => orderRadarItems(items), [items])
  const orbitLabels: OrbitLabels = {
    groupId: (count) => t("radar.orbitGroup", { count }),
    signalCaption: t("radar.orbitSignalCaption"),
    noSignalCaption: t("radar.orbitNoSignalCaption"),
    team: t("radar.team"),
    statusLabel: (status) => statusLabel(status, t),
    name: (item) => displayName(item, t),
    signalAria: (name, status, running, teamLabel) =>
      t("radar.orbitSignalAria", { name, status, count: running, team: teamLabel }),
    signalStatusAria: (name, status) => t("radar.orbitSignalStatus", { name, status }),
  }
  const counts = useMemo(
    () => ({
      total: ordered.length,
      waiting: ordered.filter((i) => i.status === "waiting" || i.status === "error").length,
      unread: ordered.filter((i) => i.status === "unread").length,
    }),
    [ordered],
  )
  const legend = useMemo(() => STATUS_ORDER.filter((s) => ordered.some((i) => i.status === s)), [ordered])
  const sections = useMemo(
    () =>
      STATUS_ORDER.map((status) => ({ status, entries: ordered.filter((i) => i.status === status) })).filter((section) => section.entries.length > 0),
    [ordered],
  )

  const activeItem = ordered.find((i) => i.key === activeKey) ?? null

  return (
    <>
      <Head counts={counts} legend={legend} t={t} />
      <div className={styles.radar}>
        <figure className={styles.radarFigure}>
          <Orbit items={ordered} activeKey={activeKey} onSelect={onSelect} labels={orbitLabels} />
          {activeItem ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={styles.readout}
              disabled={!available(activeItem)}
              title={available(activeItem) ? t("radar.open") : t("radar.cannotOpen")}
              onClick={() => onOpen(activeItem)}
            >
              <span className={cn(styles.dot, dotClass(activeItem.status))} aria-hidden />
              <span className={styles.readoutMain}>
                <span className={styles.readoutName}>{displayName(activeItem, t)}</span>
                <span className={styles.readoutSub}>
                  {[projectLabel(activeItem, t), statusLabel(activeItem.status, t), timeLabel(activeItem.updated, t)].filter(Boolean).join(" · ")}
                </span>
              </span>
              <span className={styles.readoutGo}>
                {t("radar.open")} <ArrowUpRightIcon className="size-3 inline" aria-hidden />
              </span>
            </Button>
          ) : (
            <div className={styles.readout}>
              <span className={styles.readoutMain}>
                <span className={styles.readoutName}>{t("radar.signalHint")}</span>
                <span className={styles.readoutSub}>{t("radar.honestNote")}</span>
              </span>
            </div>
          )}
        </figure>

        {sections.length ? (
          <div className={cn(styles.list, ordered.length > 9 && styles.listMore)}>
            {sections.map((section) => (
              <section key={section.status} className={styles.section} aria-label={statusLabel(section.status, t)}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionNum}>{pad2(section.entries.length)}</span>
                  <span>{statusLabel(section.status, t)}</span>
                </div>
                {section.entries.map((item, index) => {
                  const active = item.key === activeKey
                  const editing = editingKey === item.key
                  return (
                    <div
                      key={item.key}
                      className={cn(styles.row, active && styles.rowActive)}
                      title={teamSummary(item, t).hint}
                    >
                      <span className={styles.rowIndex}>{pad2(index + 1)}</span>
                      <span className={cn(styles.dot, dotClass(item.status))} aria-hidden />
                      <span className={styles.rowMeta}>
                        <span className={styles.rowName}>
                          {item.pinned === true && <PinIcon className="size-3 inline shrink-0" aria-hidden />}
                          {displayName(item, t)}
                        </span>
                        <span className={styles.rowSub}>
                          {[projectLabel(item, t), timeLabel(item.updated, t)].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                      <TeamBadge item={item} t={t} onToggle={onToggleTeam} expanded={expandedTeams.has(item.key)} />
                      <StatusTag status={item.status} t={t} />
                      {editing ? (
                        <AliasEditor
                          item={item}
                          t={t}
                          onSubmit={(alias) => onSubmitAlias(item.key, alias)}
                          onCancel={onCancelEdit}
                        />
                      ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className={styles.rowOpen}
                          aria-current={active ? "true" : undefined}
                          disabled={!available(item)}
                          title={available(item) ? t("radar.open") : t("radar.cannotOpen")}
                          onClick={() => onOpen(item)}
                        >
                          {t("radar.open")} <ArrowUpRightIcon className="size-3 inline" aria-hidden />
                        </Button>
                      )}
                      {!editing && (
                        <EditAlias item={item} onStart={onStartEdit} t={t} />
                      )}
                      {expandedTeams.has(item.key) && <MemberList item={item} t={t} />}
                    </div>
                  )
                })}
              </section>
            ))}
          </div>
        ) : (
          <Blank t={t} />
        )}
      </div>
    </>
  )
}

/** 矩阵视图：项目 × 状态 的紧凑表格。 */
function MatrixView({
  items,
  activeKey,
  available,
  editingKey,
  onOpen,
  onStartEdit,
  onSubmitAlias,
  onCancelEdit,
  t,
}: ViewProps) {
  const ordered = useMemo(() => orderRadarItems(items), [items])

  const rows = useMemo(() => {
    const byProject = new Map<string, Item[]>()
    for (const item of ordered) {
      const label = projectLabel(item, t)
      const list = byProject.get(label)
      if (list) list.push(item)
      else byProject.set(label, [item])
    }
    return [...byProject.entries()].map(([label, entries]) => ({ label, entries, total: entries.length }))
  }, [ordered, t])

  if (!ordered.length) return <Blank t={t} />

  const grid: ReactNode[] = [
    <div key="corner" className={cn(styles.matrixHead, styles.matrixHeadCorner)}>
      {t("radar.project")}
    </div>,
  ]
  for (const column of COLUMN_ORDER) {
    grid.push(
      <div key={`h-${column}`} className={styles.matrixHead}>
        {t(COLUMN_LABEL_KEY[column])}
      </div>,
    )
  }

  for (const row of rows) {
    grid.push(
      <div key={`r-${row.label}`} className={styles.matrixProject} title={row.label}>
        <span className={styles.matrixProjectName}>{row.label}</span>
        <span className={styles.matrixProjectMeta}>{t("radar.sessions", { count: row.total })}</span>
      </div>,
    )
    for (const column of COLUMN_ORDER) {
      const cells = row.entries.filter((i) => columnOf(i.status) === column)
      grid.push(
        <div key={`c-${row.label}-${column}`} className={styles.matrixCell}>
          {cells.length ? (
            cells.map((item) => {
              const active = item.key === activeKey
              const editing = editingKey === item.key
              return (
                <div key={item.key} className={cn(styles.chip, active && styles.chipActive)}>
                  {editing ? (
                    <AliasEditor
                      item={item}
                      t={t}
                      onSubmit={(alias) => onSubmitAlias(item.key, alias)}
                      onCancel={onCancelEdit}
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        className={styles.chipOpen}
                        disabled={!available(item)}
                        title={available(item) ? t("radar.open") : t("radar.cannotOpen")}
                        onClick={() => onOpen(item)}
                      >
                        <span className={cn(styles.chipDot, dotClass(item.status))} aria-hidden />
                        <span className={styles.chipName}>{displayName(item, t)}</span>
                        {item.pinned === true && <PinIcon className="size-2.5 shrink-0" aria-hidden />}
                        <StatusTag status={item.status} t={t} />
                      </button>
                      <EditAlias item={item} onStart={onStartEdit} t={t} />
                    </>
                  )}
                </div>
              )
            })
          ) : (
            <span className={styles.chipNone} aria-hidden>
              {t("radar.none")}
            </span>
          )}
        </div>,
      )
    }
  }

  return (
    <>
      <Head
        counts={{
          total: ordered.length,
          waiting: ordered.filter((i) => columnOf(i.status) === "needsYou").length,
          unread: ordered.filter((i) => i.status === "unread").length,
        }}
        legend={legendOf(ordered)}
        t={t}
      />
      <div className={styles.matrixWrap}>
        <div className={styles.matrix}>{grid}</div>
      </div>
      <p className={styles.matrixFoot}>{t("radar.matrixHint")}</p>
    </>
  )
}

/** 看板视图：按状态分列的卡片墙。 */
function BoardView({
  items,
  available,
  editingKey,
  expandedTeams,
  onOpen,
  onPin,
  onMark,
  onUnfollow,
  onStartEdit,
  onSubmitAlias,
  onCancelEdit,
  onToggleTeam,
  t,
}: ViewProps) {
  const ordered = useMemo(() => orderRadarItems(items), [items])
  const columns = useMemo(() => {
    const map = new Map<Column, Item[]>()
    for (const column of COLUMN_ORDER) map.set(column, [])
    for (const item of ordered) map.get(columnOf(item.status))!.push(item)
    return map
  }, [ordered])

  if (!ordered.length) return <Blank t={t} />

  return (
    <>
      <Head
        counts={{
          total: ordered.length,
          waiting: ordered.filter((i) => columnOf(i.status) === "needsYou").length,
          unread: ordered.filter((i) => i.status === "unread").length,
        }}
        legend={legendOf(ordered)}
        t={t}
      />
      <div className={styles.boardColumns}>
        {COLUMN_ORDER.map((column) => {
          const entries = columns.get(column) ?? []
          if (!entries.length) return null
          return (
            <div key={column} className={styles.boardColumn}>
              <div className={styles.boardColumnHead}>
                <span className={cn(styles.legendDot, dotClass(column === "needsYou" ? "waiting" : column === "running" ? "running" : column === "newResult" ? "unread" : "idle"))} aria-hidden />
                <span>{t(COLUMN_LABEL_KEY[column])}</span>
                <span className={styles.boardColumnCount}>{pad2(entries.length)}</span>
              </div>
              <div className={styles.boardGrid}>
                {entries.map((item) => {
                  const editing = editingKey === item.key
                  return (
                    <article key={item.key} className={styles.boardCard}>
                      <div className={styles.boardCardHead}>
                        <span className={styles.boardCardMain}>
                          <span className={styles.boardCardName}>
                            {item.pinned === true && <PinIcon className="size-3 inline shrink-0" aria-hidden />}
                            {displayName(item, t)}
                          </span>
                          <span className={styles.boardCardSub}>
                            {[projectLabel(item, t), statusLabel(item.status, t)].filter(Boolean).join(" · ")}
                          </span>
                        </span>
                        <div className={styles.boardCardTools}>
                          {editing ? (
                            <AliasEditor
                              item={item}
                              t={t}
                              onSubmit={(alias) => onSubmitAlias(item.key, alias)}
                              onCancel={onCancelEdit}
                            />
                          ) : (
                            <>
                              <EditAlias item={item} onStart={onStartEdit} t={t} />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                title={available(item) ? t("radar.open") : t("radar.cannotOpen")}
                                aria-label={t("radar.open")}
                                disabled={!available(item)}
                                onClick={() => onOpen(item)}
                              >
                                <ArrowUpRightIcon className="size-3.5" aria-hidden />
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                      <div className={styles.boardCardBody}>
                        <TeamBadge item={item} t={t} onToggle={onToggleTeam} expanded={expandedTeams.has(item.key)} />
                        {expandedTeams.has(item.key) && <MemberList item={item} t={t} />}
                      </div>
                      <div className={styles.boardCardFoot}>
                        <ActionButtons item={item} onPin={onPin} onMark={onMark} onUnfollow={onUnfollow} t={t} />
                      </div>
                    </article>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
    </>
  )
}

/** 列表视图：紧凑行，别名/置顶/已读/取消关注最直接。 */
function ListView({
  items,
  activeKey,
  available,
  editingKey,
  expandedTeams,
  onOpen,
  onPin,
  onMark,
  onUnfollow,
  onStartEdit,
  onSubmitAlias,
  onCancelEdit,
  onToggleTeam,
  t,
}: ViewProps) {
  const ordered = useMemo(() => orderRadarItems(items), [items])
  if (!ordered.length) return <Blank t={t} />

  return (
    <>
      <Head
        counts={{
          total: ordered.length,
          waiting: ordered.filter((i) => i.status === "waiting" || i.status === "error").length,
          unread: ordered.filter((i) => i.status === "unread").length,
        }}
        legend={legendOf(ordered)}
        t={t}
      />
      <div className={styles.listView}>
        {ordered.map((item) => {
          const active = item.key === activeKey
          const editing = editingKey === item.key
          return (
            <div key={item.key} className={cn(styles.listRow, active && styles.listRowActive)}>
              <span className={cn(styles.dot, dotClass(item.status))} aria-hidden />
              {editing ? (
                <AliasEditor
                  item={item}
                  t={t}
                  onSubmit={(alias) => onSubmitAlias(item.key, alias)}
                  onCancel={onCancelEdit}
                />
              ) : (
                <button
                  type="button"
                  className={styles.listRowMain}
                  disabled={!available(item)}
                  title={available(item) ? t("radar.open") : t("radar.cannotOpen")}
                  onClick={() => onOpen(item)}
                >
                  <span className={styles.listRowName}>
                    {item.pinned === true && <PinIcon className="size-3 inline shrink-0" aria-hidden />}
                    {displayName(item, t)}
                  </span>
                  <span className={styles.listRowSub}>
                    {[projectLabel(item, t), statusLabel(item.status, t), timeLabel(item.updated, t)].filter(Boolean).join(" · ")}
                  </span>
                </button>
              )}
              <TeamBadge item={item} t={t} onToggle={onToggleTeam} expanded={expandedTeams.has(item.key)} />
              <StatusTag status={item.status} t={t} />
              <ActionButtons item={item} onPin={onPin} onMark={onMark} onUnfollow={onUnfollow} t={t} />
              {!editing && <EditAlias item={item} onStart={onStartEdit} t={t} />}
              {expandedTeams.has(item.key) && <MemberList item={item} t={t} />}
            </div>
          )
        })}
      </div>
    </>
  )
}

function legendOf(items: Item[]): Status[] {
  return STATUS_ORDER.filter((s) => items.some((i) => i.status === s))
}

type ViewProps = {
  items: Item[]
  activeKey: string
  available: (item: Item) => boolean
  editingKey: string
  expandedTeams: Set<string>
  onSelect: (key: string) => void
  onOpen: (item: Item) => void
  onPin: (item: Item) => void
  onMark: (item: Item) => void
  onUnfollow: (item: Item) => void
  onStartEdit: (key: string) => void
  onSubmitAlias: (key: string, alias: string) => void
  onCancelEdit: () => void
  onToggleTeam: (key: string) => void
  t: T
}

/**
 * 会话雷达四视图。由 aa-shell 在工作台内挂载一次，当前视图取自控制器偏好。
 * 全部操作通过控制器完成：别名、置顶、已读、取消关注、打开、团队展开。
 */
export function RadarViews({ radar }: { radar: RadarController }) {
  const { t } = useI18n()
  const items = radar.items

  const [activeKey, setActiveKey] = useState("")
  const [editingKey, setEditingKey] = useState("")
  const [expandedTeams, setExpandedTeams] = useState<Set<string>>(() => new Set())

  // 可用来源集合：占位（缺失来源）不可打开，但标记/取消关注仍可用。
  const availableKeys = useMemo(() => new Set(radar.sources.map((s) => s.key)), [radar.sources])
  const available = (item: Item) => availableKeys.has(item.key)

  // 聚焦项消失时清空高亮，避免读数指向不存在的信号。
  const activeExists = items.some((i) => i.key === activeKey)
  const currentActive = activeExists ? activeKey : ""

  function handleSelect(key: string) {
    setActiveKey(key)
    setEditingKey("")
  }

  function handleToggleTeam(key: string) {
    setExpandedTeams((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function handleOpen(item: Item) {
    try {
      radar.visit(item)
    } catch {
      // 控制器已声明 visit 为 void，仍防御性兜底，避免一次打开异常打断整个视图。
    }
  }

  function handlePin(item: Item) {
    radar.update(item.key, { pinned: item.pinned !== true })
  }

  function handleMark(item: Item) {
    // 控制器契约：read=true 表示标记已读（内部以 !read 推导 forceUnread）。
    // 按钮当前文案是「标记已读」时说明 item.unread 为真，应传 true；反之传 false。
    radar.mark(item, item.unread)
  }

  function handleUnfollow(item: Item) {
    radar.follow(item.deviceId, item.sessionId)
  }

  function handleStartEdit(key: string) {
    setEditingKey(key)
    setActiveKey(key)
  }

  function handleSubmitAlias(key: string, alias: string) {
    const trimmed = alias.trim().slice(0, 120).trimEnd()
    radar.update(key, { alias: trimmed })
    setEditingKey("")
  }

  function handleCancelEdit() {
    setEditingKey("")
  }

  const viewProps: ViewProps = {
    items,
    activeKey: currentActive,
    available,
    editingKey,
    expandedTeams,
    onSelect: handleSelect,
    onOpen: handleOpen,
    onPin: handlePin,
    onMark: handleMark,
    onUnfollow: handleUnfollow,
    onStartEdit: handleStartEdit,
    onSubmitAlias: handleSubmitAlias,
    onCancelEdit: handleCancelEdit,
    onToggleTeam: handleToggleTeam,
    t,
  }

  const mode: Mode = radar.prefs.mode

  return (
    <div className={cn(styles.scope, TONE_CLASS.idle)} data-slot="radar-views" data-mode={mode}>
      {mode === "matrix" ? (
        <MatrixView {...viewProps} />
      ) : mode === "board" ? (
        <BoardView {...viewProps} />
      ) : mode === "list" ? (
        <ListView {...viewProps} />
      ) : (
        <RadarView {...viewProps} />
      )}
    </div>
  )
}
