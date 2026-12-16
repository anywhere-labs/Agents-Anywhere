"use client"

// Session Radar shell: the single controller mount for the workbench plus all of its chrome.
//
//   - `RadarShell` mounts `useRadarController()` exactly once (per account/local instance — the
//     controller gates prefs, alerts and actions internally) and renders the board dialog, the
//     in-app alert stack, the mini draggable capsule, and the swarm opt-in (warns that the runtime
//     may activate/load sessions).
//   - `RadarSidebarEntry` is the native sidebar row (mounted by the workbench); it opens the board.
//   - `useRadarScope()` exposes the controller to descendants; following a session uses
//     `scope.radar.follow(deviceId, sessionId)`.
//   - The board reuses `RadarViews({ radar })` from `./views`, which owns the four views, alias,
//     pin, mark, unfollow, team expansion, status, and mode; the shell only switches mode via
//     `radar.configure({ mode })` and wraps `visit` so opening a session closes the board.
//
// Alerts are in-app only: nothing here requests OS notifications, and `radar.alerts` drives the
// stack directly. Empty / unknown / stale states never guess completion, and raw ids are never
// rendered as labels.

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import {
  ActivityIcon,
  PlusIcon,
  RadioIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover"
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import { Switch } from "@/components/ui/switch"
import { useRadarController, type RadarController } from "@/lib/radar/controller"
import type { Item, Mode, Prefs, Status } from "@/lib/radar/model"
import { cn } from "@/lib/utils"

import styles from "./shell.module.css"

/* The four views live in `./views`; the shell renders them and only owns mode switching. */
import { RadarViews } from "./views"

/* --------------------------------------------------------------------------- */
/* Controller scope (shared with the workbench sidebar entry)                  */
/* --------------------------------------------------------------------------- */

export type RadarScope = {
  radar: RadarController
  /** Opens the board dialog; the sidebar entry uses this. */
  openBoard: () => void
}

const RadarScopeContext = createContext<RadarScope | null>(null)

/** Access the workbench-scoped radar controller from anywhere under `RadarShell`. */
export function useRadarScope(): RadarScope {
  const scope = useContext(RadarScopeContext)
  if (!scope) throw new Error("useRadarScope must be used inside <RadarShell>")
  return scope
}

/* --------------------------------------------------------------------------- */
/* Status helpers                                                              */
/* --------------------------------------------------------------------------- */

const STATUS_LABEL = {
  waiting: "radar.legendWaiting",
  running: "radar.legendRunning",
  error: "radar.legendError",
  unread: "radar.legendUnread",
  idle: "radar.legendIdle",
  offline: "radar.legendOffline",
} as const

const MODE_LABEL = {
  radar: "radar.boardViewRadar",
  matrix: "radar.boardViewMatrix",
  board: "radar.boardViewBoard",
  list: "radar.boardViewList",
} as const

const MODES: Mode[] = ["radar", "matrix", "board", "list"]

function toneClass(status: Status): string {
  // Colour comes from semantic theme tokens only (warning / destructive / success / primary).
  switch (status) {
    case "waiting":
      return "text-warning"
    case "running":
      return "text-primary"
    case "error":
      return "text-destructive"
    case "unread":
      return "text-success"
    case "offline":
      return "text-muted-foreground"
    default:
      return "text-muted-foreground"
  }
}

function StatusDot({ status }: { status: Status }) {
  return <span className={cn(styles.statDot, toneClass(status))} aria-hidden="true" />
}

/* --------------------------------------------------------------------------- */
/* Native sidebar entry                                                        */
/* --------------------------------------------------------------------------- */

/**
 * The radar row mounted in the workbench sidebar's top-actions group. Size and mark align with
 * the Orches / Drive entries so the three sit consistently; it opens the board dialog.
 */
export function RadarSidebarEntry() {
  const { t } = useI18n()
  const { openBoard } = useRadarScope()
  return (
    <SidebarMenuItem>
      <SidebarMenuButton type="button" onClick={openBoard}>
        <RadioIcon />
        <span className="min-w-0 flex-1 truncate">{t("radar.title")}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

/* --------------------------------------------------------------------------- */
/* Mini draggable capsule                                                      */
/* --------------------------------------------------------------------------- */

function MiniCapsule({
  prefs,
  items,
  onOpen,
  onClose,
  onPositionChange,
}: {
  prefs: Prefs
  items: Item[]
  onOpen: () => void
  onClose: () => void
  onPositionChange: (pos: { x: number; y: number }) => void
}) {
  const { t } = useI18n()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ id: number; ox: number; oy: number; x: number; y: number; moved: boolean } | null>(null)
  const [dragging, setDragging] = useState(false)
  // A real drag must not leave a synthetic click behind to open the board.
  const suppressClickRef = useRef(false)

  const running = items.filter((item) => item.status === "running").length
  const needsYou = items.filter((item) => item.status === "waiting" || item.status === "error").length
  const newResult = items.filter((item) => item.status === "unread").length
  const agents = items.reduce((sum, item) => sum + (item.active ?? 0), 0)

  const placed = prefs.position != null

  const clamp = useCallback((x: number, y: number) => {
    if (typeof window === "undefined" || !rootRef.current) return { x, y }
    const rect = rootRef.current.getBoundingClientRect()
    const maxX = Math.max(8, window.innerWidth - rect.width - 8)
    const maxY = Math.max(8, window.innerHeight - rect.height - 8)
    return { x: Math.min(Math.max(8, x), maxX), y: Math.min(Math.max(8, y), maxY) }
  }, [])

  useEffect(() => {
    const root = rootRef.current
    const position = prefs.position
    if (!root || !position) return
    const reflow = () => {
      if (dragRef.current) return
      const { x, y } = clamp(position.x, position.y)
      root.style.left = `${x}px`
      root.style.top = `${y}px`
    }
    const observer = new ResizeObserver(reflow)
    observer.observe(root)
    window.addEventListener("resize", reflow)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", reflow)
    }
  }, [clamp, prefs.position])

  const onPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (!rootRef.current || !event.isPrimary || event.button !== 0) return
    suppressClickRef.current = false
    const rect = rootRef.current.getBoundingClientRect()
    dragRef.current = {
      id: event.pointerId,
      x: event.clientX, y: event.clientY, moved: false,
      ox: event.clientX - rect.left,
      oy: event.clientY - rect.top,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) return
    const root = rootRef.current
    if (!root) return
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return
    drag.moved = true
    setDragging(true)
    const next = clamp(event.clientX - drag.ox, event.clientY - drag.oy)
    root.style.left = `${next.x}px`
    root.style.top = `${next.y}px`
    root.style.right = "auto"
    root.style.bottom = "auto"
  }

  const onPointerUp = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) return
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // Pointer already released.
    }
    dragRef.current = null
    setDragging(false)
    const rect = rootRef.current?.getBoundingClientRect()
    if (rect && drag.moved) {
      onPositionChange(clamp(Math.round(rect.left), Math.round(rect.top)))
      suppressClickRef.current = true
    }
  }

  return (
    <div
      ref={rootRef}
      className={cn(styles.mini, placed && styles.miniPlaced, dragging && styles.pillDragging)}
      style={placed && prefs.position ? { left: prefs.position.x, top: prefs.position.y } : undefined}
      data-placed={placed ? "1" : undefined}
      data-drag={dragging ? "1" : undefined}
      data-empty={items.length === 0 ? "1" : undefined}
      data-running={running > 0 ? "1" : undefined}
    >
      <button
        type="button"
        className={cn(styles.pill, !dragging && styles.pillIdle)}
        aria-label={t("radar.openBoard")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={() => {
          // A drag-release emits a trailing click; swallow it so it never opens the board.
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }
          if (!dragging) onOpen()
        }}
      >
        <span className={styles.brand} aria-hidden="true">
          <ActivityIcon className="size-4" />
        </span>
        <span className={styles.label}>{t("radar.title")}</span>
        <span className={styles.stats}>
          {running > 0 && (
            <span className={cn(styles.stat, styles.statRunning)}>
              <StatusDot status="running" />
              {running}
            </span>
          )}
          {needsYou > 0 && (
            <span className={styles.stat}>
              <StatusDot status="waiting" />
              {needsYou}
            </span>
          )}
          {newResult > 0 && (
            <span className={cn(styles.stat, styles.statNewResult)}>
              <StatusDot status="unread" />
              {newResult}
            </span>
          )}
          {agents > 0 && (
            <span className={cn(styles.stat, styles.statAgents)} title={t("radar.miniAgents")}>
              <StatusDot status="running" />
              {agents}
            </span>
          )}
        </span>
      </button>
      {placed && (
        <span className={styles.tip} role="tooltip">
          {t("radar.miniDrag")}
        </span>
      )}
      <button type="button" className={styles.close} aria-label={t("radar.hideMini")} onClick={onClose}>
        <XIcon className="size-3.5" />
      </button>
    </div>
  )
}

/* --------------------------------------------------------------------------- */
/* In-app alert stack                                                          */
/* --------------------------------------------------------------------------- */

function AlertStack({
  alerts,
  itemsByKey,
  miniOn,
  onOpen,
  onDismiss,
}: {
  alerts: Item[]
  itemsByKey: Map<string, Item>
  miniOn: boolean
  onOpen: (item: Item) => void
  onDismiss: (key: string) => void
}) {
  const { t } = useI18n()
  if (alerts.length === 0) return null
  return (
    <div
      className={cn(styles.alerts, miniOn && styles.alertsAboveMini)}
      role="region"
      aria-label={t("radar.alertsTitle")}
    >
      {alerts.map((alert) => {
        const item = itemsByKey.get(alert.key) ?? alert
        return (
          <article className={styles.alert} key={alert.key}>
            <div className={styles.alertRow}>
              <StatusDot status={item.status} />
              <span className={styles.alertTitle}>{item.alias || item.title || t("radar.unknownName")}</span>
            </div>
            <div className={styles.alertMeta}>
              {t(STATUS_LABEL[item.status])}
              {item.device ? ` · ${item.device}` : ""}
            </div>
            <div className={styles.alertActions}>
              <button
                type="button"
                className={cn(styles.alertAction, styles.alertActionPrimary)}
                onClick={() => onOpen(item)}
              >
                {t("radar.open")}
              </button>
              <button type="button" className={styles.alertAction} onClick={() => onDismiss(alert.key)}>
                {t("radar.alertDismiss")}
              </button>
            </div>
          </article>
        )
      })}
    </div>
  )
}

/* --------------------------------------------------------------------------- */
/* Search / add popover                                                        */
/* --------------------------------------------------------------------------- */

function SearchPopover({
  sources,
  watchedKeys,
  onFollow,
  onOpen,
}: {
  sources: RadarController["sources"]
  watchedKeys: Set<string>
  onFollow: (deviceId: string, sessionId: string) => void
  onOpen: (deviceId: string, sessionId: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")

  const results = useMemo(() => {
    const q = query.trim().toLowerCase()
    const pool = q
      ? sources.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            s.device.toLowerCase().includes(q) ||
            s.project.toLowerCase().includes(q)
        )
      : sources
    return pool.slice(0, 40)
  }, [query, sources])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button type="button" variant="outline" className="h-9 w-56 justify-start gap-2.5" aria-label={t("radar.search")} />
        }
      >
        <SearchIcon className="size-4" />
        <span className="flex-1 truncate text-left">{t("radar.searchPlaceholder")}</span>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] max-h-[min(80dvh,var(--available-height))] overflow-y-auto">
        <PopoverHeader>
          <PopoverTitle>{t("radar.search")}</PopoverTitle>
          <PopoverDescription>{t("radar.searchHint")}</PopoverDescription>
        </PopoverHeader>
        <Input
          className={styles.searchInput}
          placeholder={t("radar.searchPlaceholder")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
        <div className={styles.searchList}>
          {results.length === 0 ? (
            <p className={styles.searchEmpty}>{t("radar.searchNoMatch")}</p>
          ) : (
            results.map((source) => {
              const followed = watchedKeys.has(source.key)
              return (
                <button
                  key={source.key}
                  type="button"
                  className={styles.searchRow}
                  onClick={() => {
                    if (followed) {
                      onOpen(source.deviceId, source.sessionId)
                    } else {
                      onFollow(source.deviceId, source.sessionId)
                    }
                    setOpen(false)
                    setQuery("")
                  }}
                >
                  <StatusDot status={source.status} />
                  <span className="min-w-0 flex-1">
                    <span className={styles.searchRowTitle}>{source.title || t("radar.unknownName")}</span>
                    <span className={styles.searchRowMeta}>
                      {source.device || t("radar.boardDeviceUnknown")}
                      {source.project ? ` · ${source.project}` : ""}
                    </span>
                  </span>
                  {followed ? (
                    <span className={styles.searchFollowed}>{t("radar.searchFollowed")}</span>
                  ) : (
                    <PlusIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                </button>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/* --------------------------------------------------------------------------- */
/* Board dialog                                                                */
/* --------------------------------------------------------------------------- */

function BoardDialog({
  open,
  onOpenChange,
  radar,
  onToggleMini,
  onRequestSwarm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  radar: RadarController
  onToggleMini: (enabled: boolean) => void
  onRequestSwarm: () => void
}) {
  const { t } = useI18n()
  const mode = radar.prefs.mode
  const watchedKeys = useMemo(() => new Set(radar.prefs.watches.map((w) => w.key)), [radar.prefs.watches])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={styles.boardBody} showCloseButton>
        <DialogHeader className="pr-10">
          <DialogTitle className="flex items-center gap-2">
            <RadioIcon className="size-4" />
            {t("radar.boardTitle")}
          </DialogTitle>
          <DialogDescription>{t("radar.boardDescription")}</DialogDescription>
        </DialogHeader>

        <div className={styles.boardHeader}>
          <div className={styles.modeGroup}>
            {MODES.map((m) => (
              <button
                key={m}
                type="button"
                className="rounded-full px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors hover:bg-secondary aria-pressed:bg-foreground aria-pressed:text-background"
                aria-pressed={mode === m}
                onClick={() => radar.configure({ mode: m })}
                data-slot={`radar-view-${m}`}
              >
                {t(MODE_LABEL[m])}
              </button>
            ))}
          </div>
          <div className={styles.boardHeaderSpacer} />
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <Switch checked={radar.prefs.mini} onCheckedChange={(value) => onToggleMini(Boolean(value))} />
              <span>{t("radar.mini")}</span>
            </label>
            <Button type="button" size="xs" variant="outline" onClick={onRequestSwarm}>
              <SlidersHorizontalIcon className="size-3.5" />
              {t("radar.swarm")}
            </Button>
          </div>
          <SearchPopover
            sources={radar.sources}
            watchedKeys={watchedKeys}
            onFollow={radar.follow}
            onOpen={(deviceId, sessionId) => {
              const item = radar.items.find((i) => i.deviceId === deviceId && i.sessionId === sessionId)
              if (item) radar.visit(item)
            }}
          />
        </div>

        <div className={styles.boardViews} data-slot="radar-scroll">
          <RadarViews radar={radar} />
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("radar.boardClose")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* --------------------------------------------------------------------------- */
/* Swarm opt-in (warns of runtime activation)                                  */
/* --------------------------------------------------------------------------- */

function SwarmOptInDialog({
  open,
  onOpenChange,
  enabled,
  onToggle,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  enabled: boolean
  onToggle: (enabled: boolean) => void
  onConfirm: () => void
}) {
  const { t } = useI18n()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-3rem)] sm:max-w-md" scrollable>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SlidersHorizontalIcon className="size-4" />
            {t("radar.swarmTitle")}
          </DialogTitle>
          <DialogDescription>{t("radar.swarmWarning")}</DialogDescription>
        </DialogHeader>
        <div className="rounded-card bg-card p-4 text-sm">
          <p className="leading-relaxed text-muted-foreground">{t("radar.swarmWarningDetail")}</p>
          <div className="mt-3 flex items-center justify-between gap-3">
            <span className="text-sm">{t("radar.swarm")}</span>
            <Switch checked={enabled} onCheckedChange={(value) => onToggle(Boolean(value))} />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("radar.swarmClose")}
          </Button>
          <Button type="button" onClick={onConfirm}>
            {t("radar.swarmEnable")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* --------------------------------------------------------------------------- */
/* RadarShell                                                                    */
/* --------------------------------------------------------------------------- */

export function RadarShell({ children }: { children?: ReactNode }) {
  const radar = useRadarController()
  const dialogId = useId()

  const [boardOpen, setBoardOpen] = useState(false)
  // The capsule's presence follows the persisted preference, not a local mirror.
  const miniOn = radar.prefs.mini
  const [swarmPrompt, setSwarmPrompt] = useState(false)
  const [swarmDraft, setSwarmDraft] = useState(radar.prefs.swarm)

  const itemsByKey = useMemo(() => new Map(radar.items.map((i) => [i.key, i])), [radar.items])

  const openBoard = useCallback(() => setBoardOpen(true), [])

  const onPositionChange = useCallback(
    (pos: { x: number; y: number }) => {
      radar.configure({ position: pos })
    },
    [radar]
  )

  // Mini is an immediate preference: the toolbar switch writes straight through.
  const handleToggleMini = (enabled: boolean) => {
    radar.configure({ mini: enabled })
  }

  // Swarm is explicit opt-in: requesting it from the board opens the confirm dialog. The draft
  // mirrors the current preference so the switch starts from reality, and nothing calls
  // configure(true) until the user confirms. Turning off (already on) configures false directly.
  const requestSwarm = () => {
    setSwarmDraft(radar.prefs.swarm)
    setSwarmPrompt(true)
  }

  const handleSwarmToggle = (enabled: boolean) => {
    setSwarmDraft(enabled)
    if (enabled) return // confirm before activating
    // Only an actually-enabled preference is switched off; turning the draft off when it was
    // already off (e.g. canceling the opt-in) must not write anything.
    if (radar.prefs.swarm) radar.configure({ swarm: false })
  }

  const confirmSwarm = () => {
    radar.configure({ swarm: true })
    setSwarmPrompt(false)
  }

  // The shell wraps `visit` so opening a session closes the board.
  const handleVisit = useCallback(
    (item: Item) => {
      // Only cached/known sources can be visited; missing-watch placeholders are refused by the
      // controller, so a guard here keeps the dialog from lingering on a no-op.
      const known = radar.sources.some((s) => s.key === item.key)
      if (!known) return
      radar.visit(item)
      setBoardOpen(false)
    },
    [radar]
  )

  const scope: RadarScope = useMemo(() => ({ radar, openBoard }), [radar, openBoard])

  return (
    <RadarScopeContext.Provider value={scope}>
      {children}

      <BoardDialog
        open={boardOpen}
        onOpenChange={setBoardOpen}
        radar={{ ...radar, visit: handleVisit }}
        onToggleMini={handleToggleMini}
        onRequestSwarm={requestSwarm}
      />

      <AlertStack
        alerts={boardOpen || swarmPrompt ? [] : radar.alerts}
        itemsByKey={itemsByKey}
        miniOn={miniOn}
        onOpen={handleVisit}
        onDismiss={radar.dismiss}
      />

      {miniOn && !boardOpen && !swarmPrompt && (
        <MiniCapsule
          prefs={radar.prefs}
          items={radar.items}
          onOpen={openBoard}
          onClose={() => radar.configure({ mini: false })}
          onPositionChange={onPositionChange}
        />
      )}

      <SwarmOptInDialog
        open={swarmPrompt}
        onOpenChange={setSwarmPrompt}
        enabled={swarmDraft}
        onToggle={handleSwarmToggle}
        onConfirm={confirmSwarm}
      />

      {/* data-testid hook for isolated previews */}
      <span data-slot="radar-shell" data-dialog-id={dialogId} hidden />
    </RadarScopeContext.Provider>
  )
}

/* Re-export the controller hook and the types a consumer may need. */
export { useRadarController }
export type { RadarController, Item, Mode, Prefs, Status }
