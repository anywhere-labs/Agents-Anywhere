"use client"
import { useEffect, useState, useRef, useMemo, useCallback } from "react"
import {
  CircleAlertIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  FileTextIcon,
  ChevronRightIcon,
  SquareTerminalIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { toast } from "sonner"
import { Markdown } from "./markdown"
import { ChecklistEntriesList } from "./todo-pill"
import { VirtualChunkList } from "./virtual"
import { useI18n } from "@/components/i18n-provider"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { useSlotWatch } from "@/lib/aap/use-slot-watch"
import { applySlotsWatchEvent, type SlotKind, type SlotSummary } from "@/lib/aap/web-client"
import { isUnsupportedSlotsMethodError, type DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { Control, DeviceRecord, BackgroundTask } from "@/lib/types/v3"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { isTerminalStreamError } from "@/lib/platform/reconnect-policy"
import { cn } from "@/lib/utils"
import { panelRow, quiet } from "@/components/workbench/panel-controls"
type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const MAX_NEW_TAB_CACHE_ENTRIES = 32

const panelSlotsCache = new Map<string, SlotSummary[]>()

function writeBoundedCache<V>(cache: Map<string, V>, key: string, value: V) {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_NEW_TAB_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

const PANEL_SLOT_KINDS: SlotKind[] = ["document", "checklist", "log"]
const PANEL_SLOTS_HEALTHY_RESET_MS = 10_000
const PANEL_SLOTS_RECOVERED_MS = 1_600

export type SlotHost = {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  active: boolean
}
export function usePanelSlots({
  device,
  tunnelManager,
  sessionId,
  active,
  control,
}: SlotHost & { control: Control | null }) {
  const { t } = useI18n()
  const [reloadNonce, setReloadNonce] = useState(0)
  const slotsOnline = device?.presence === "online"
  const cachedSlotsKey = device && sessionId ? `${device.id}|${sessionId}` : null
  const slotsKey = tunnelManager && device && slotsOnline && sessionId ? `${device.id}|${sessionId}` : null
  const [panelSlotsState, setPanelSlotsState] = useState<{
    key: string
    slots: SlotSummary[]
    error: string | null
    reconnecting: boolean
    attempt: number
  }>(() => {
    const cached = cachedSlotsKey ? panelSlotsCache.get(cachedSlotsKey) : undefined
    return {
      key: cached && cachedSlotsKey ? cachedSlotsKey : "",
      slots: cached ?? [],
      error: null,
      reconnecting: false,
      attempt: 0,
    }
  })
  const [reconnectedFlash, setReconnectedFlash] = useState(false)
  const hadSlotErrorRef = useRef(false)

  // Non-inline slots (`document`, `checklist`, `log`) are omitted from the main conversation stream
  // and subscribed live here ONLY while this side-panel overview tab is active, with automatic backoff reconnect.
  useEffect(() => {
    if (!active || !slotsKey || !tunnelManager || !device) return
    const abort = new AbortController()
    let current: SlotSummary[] = panelSlotsCache.get(slotsKey) ?? []
    let attempt = 0
    let recoveredTimer: number | null = null

    void (async () => {
      while (!abort.signal.aborted) {
        const startedAt = Date.now()
        try {
          for await (const ev of tunnelManager.watchSessionSlots(
            device,
            sessionId,
            PANEL_SLOT_KINDS,
            abort.signal
          )) {
            if (abort.signal.aborted) break
            if (Date.now() - startedAt >= PANEL_SLOTS_HEALTHY_RESET_MS) {
              attempt = 0
            }
            current = applySlotsWatchEvent(current, ev)
            writeBoundedCache(panelSlotsCache, slotsKey, current)
            setPanelSlotsState({
              key: slotsKey,
              slots: current,
              error: null,
              reconnecting: false,
              attempt: 0,
            })
            if (hadSlotErrorRef.current) {
              hadSlotErrorRef.current = false
              setReconnectedFlash(true)
              if (recoveredTimer !== null) window.clearTimeout(recoveredTimer)
              recoveredTimer = window.setTimeout(() => setReconnectedFlash(false), PANEL_SLOTS_RECOVERED_MS)
            }
          }
          if (abort.signal.aborted) return
          // Stream ended unexpectedly while session overview is mounted: retry with backoff.
          hadSlotErrorRef.current = true
          attempt += 1
          setPanelSlotsState((prev) => ({
            key: slotsKey,
            slots: prev.key === slotsKey ? prev.slots : current,
            error: null,
            reconnecting: true,
            attempt,
          }))
          const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 20_000), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        } catch (err) {
          if (abort.signal.aborted) return
          if (isUnsupportedSlotsMethodError(err)) {
            setPanelSlotsState((prev) => ({
              key: slotsKey,
              slots: prev.key === slotsKey ? prev.slots : current,
              error: null,
              reconnecting: false,
              attempt: 0,
            }))
            return
          }
          const msg = err instanceof Error ? err.message : String(err)
          if (isTerminalStreamError(err)) {
            setPanelSlotsState((prev) => ({
              key: slotsKey,
              slots: prev.key === slotsKey ? prev.slots : current,
              error: msg,
              reconnecting: false,
              attempt: 0,
            }))
            return
          }
          hadSlotErrorRef.current = true
          if (Date.now() - startedAt >= PANEL_SLOTS_HEALTHY_RESET_MS) {
            attempt = 0
          }
          attempt += 1
          setPanelSlotsState((prev) => ({
            key: slotsKey,
            slots: prev.key === slotsKey ? prev.slots : current,
            error: msg,
            reconnecting: true,
            attempt,
          }))
          const outcome = await sleepAbortableWithWake(jitteredBackoffMs(attempt, 1000, 20_000), abort.signal)
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      }
    })()

    return () => {
      abort.abort()
      if (recoveredTimer !== null) window.clearTimeout(recoveredTimer)
    }
  }, [active, device, reloadNonce, sessionId, slotsKey, tunnelManager])

  const activePanelState = cachedSlotsKey && panelSlotsState.key === cachedSlotsKey ? panelSlotsState : null
  const cachedSlots = cachedSlotsKey ? panelSlotsCache.get(cachedSlotsKey) : undefined
  const slots = useMemo(() => {
    const base = control?.slots ?? []
    const extra = activePanelState?.slots ?? cachedSlots ?? []
    if (extra.length === 0) return base
    const byId = new Map<string, SlotSummary>()
    for (const s of base) byId.set(s.id, s)
    for (const s of extra) byId.set(s.id, s)
    return [...byId.values()]
  }, [activePanelState?.slots, cachedSlots, control?.slots])
  const slotsError = activePanelState?.error ?? null
  const slotsReconnecting = Boolean(activePanelState?.reconnecting)
  const slotsAttempt = activePanelState?.attempt ?? 0

  const slotStatusItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!active) return []
    if (slotsReconnecting) {
      return [
        {
          id: "panel-slots-reconnecting",
          tone: "info",
          icon: "reconnecting",
          label: t("statusCapsule.panelSlotsReconnecting"),
          detail:
            slotsAttempt > 0 ? t("statusCapsule.reconnectingAttempt", { attempt: slotsAttempt }) : undefined,
          technicalDetail: slotsError ?? undefined,
          action: {
            label: t("statusCapsule.retryNow"),
            onClick: () => setReloadNonce((n) => n + 1),
          },
        },
      ]
    }
    if (slotsError) {
      return [
        {
          id: "panel-slots-error",
          tone: "danger",
          icon: "danger",
          label: t("statusCapsule.panelSlotsError"),
          technicalDetail: slotsError,
          action: {
            label: t("statusCapsule.retryNow"),
            onClick: () => setReloadNonce((n) => n + 1),
          },
        },
      ]
    }
    if (reconnectedFlash) {
      return [
        {
          id: "panel-slots-reconnected",
          tone: "success",
          icon: "reconnected",
          label: t("statusCapsule.reconnected"),
        },
      ]
    }
    return []
  }, [active, reconnectedFlash, slotsAttempt, slotsError, slotsReconnecting, t])

  const scoped = useStatusCapsuleNotice("panel-slots", slotStatusItems, 70)

  return { slots, hasNotice: scoped && slotStatusItems.length > 0 }
}
export function SlotCard({
  task,
  tunnelManager,
  device,
  sessionId,
  slot,
  active,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  slot: SlotSummary
  task?: BackgroundTask
  active: boolean
}) {
  const { t } = useI18n()
  // Documents and logs open strictly on demand: a session may hold dozens of artifacts and command logs, so
  // collapsed rows render straight from `slot` summary without opening concurrent watchSlot streams.
  const [open, setOpen] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const [stopping, setStopping] = useState(false)
  const isChecklist = slot.kind === "checklist"

  const canStopLog =
    slot.kind === "log" &&
    slot.status === "running" &&
    Boolean(slot.capabilities?.interrupt?.available) &&
    Boolean(tunnelManager && device && device.presence === "online")

  const handleStopLog = useCallback(() => {
    if (!tunnelManager || !device || stopping) return
    setStopping(true)
    void tunnelManager
      .stopSlot(device, sessionId, slot.id)
      .finally(() => setStopping(false))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        toast.error(t("panel.stopTaskFailed", { error: msg }))
      })
  }, [device, sessionId, slot.id, stopping, t, tunnelManager])

  const watchSlotFn = useMemo(
    () =>
      tunnelManager && device && device.presence === "online"
        ? (id: string, signal?: AbortSignal) => tunnelManager.watchSlot(device, sessionId, id, signal)
        : undefined,
    [device, sessionId, tunnelManager]
  )
  const getSlotFn = useMemo(
    () =>
      tunnelManager && device && device.presence === "online"
        ? (id: string) => tunnelManager.getSlot(device, sessionId, id)
        : undefined,
    [device, sessionId, tunnelManager]
  )
  const {
    snapshot: snap,
    loaded,
    error: slotError,
  } = useSlotWatch({
    slotId: slot.id,
    enabled: active && Boolean(watchSlotFn) && (isChecklist || open),
    preserveWhileDisabled: true,
    watchSlot: watchSlotFn,
    getSlot: getSlotFn,
    resetKey: `${device?.id ?? ""}:${sessionId}:${retryNonce}`,
  })

  if (isChecklist) {
    if (!snap) {
      if (slotError) {
        return (
          <div className="flex h-9 items-center gap-2 px-1 text-xs text-muted-foreground">
            <CircleAlertIcon className="size-3.5 shrink-0 text-destructive" />
            <span className="min-w-0 flex-1 truncate">{slot.title}</span>
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-foreground hover:bg-surface-hover"
            >
              <RefreshCwIcon className="size-3" />
              {t("wb.retry")}
            </button>
          </div>
        )
      }
      return (
        <div className="flex h-9 items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
          <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" />
          <span className="min-w-0 truncate">{slot.title}</span>
        </div>
      )
    }
    if (snap.kind !== "checklist") return null
    const doneCount = snap.entries.filter((e) => e.status === "completed").length
    return (
      <div className="space-y-1.5">
        <p className="px-1 text-xs font-medium text-muted-foreground tabular-nums">
          {slot.title} ·{" "}
          {snap.entries.length
            ? t("panel.planProgress", { done: doneCount, total: snap.entries.length })
            : t("panel.slotEmpty")}
        </p>
        <ChecklistEntriesList entries={snap.entries} />
      </div>
    )
  }

  if (slot.kind === "document") {
    return (
      <li>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex h-9 w-full min-w-0 items-center gap-2 px-1 text-left text-sm transition-colors hover:bg-surface-hover/60 focus-visible:bg-surface-hover/60 focus-visible:outline-none"
        >
          <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{slot.title || t("aap.planDocument")}</span>
          {slot.summary && (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{slot.summary}</span>
          )}
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90"
            )}
          />
        </button>
        {open && (
          <div className="pb-2">
            {snap?.kind === "document" ? (
              <div className="rounded-xl bg-card/60 px-2.5 py-2 text-xs">
                <Markdown size="compact">{snap.content}</Markdown>
              </div>
            ) : slotError ? (
              <div className="flex items-center justify-between gap-2 rounded-xl bg-card/60 px-3 py-2 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">{slotError}</span>
                <button
                  type="button"
                  onClick={() => setRetryNonce((n) => n + 1)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-foreground hover:bg-surface-hover"
                >
                  <RefreshCwIcon className="size-3" />
                  {t("wb.retry")}
                </button>
              </div>
            ) : !loaded && watchSlotFn ? (
              <div className="flex items-center gap-2 rounded-xl bg-card/60 px-3 py-2 text-xs text-muted-foreground">
                <LoaderCircleIcon className="size-3.5 animate-spin" />
                <span>{t("common.loading")}</span>
              </div>
            ) : (
              <div className="rounded-xl bg-card/60 px-3 py-2 text-xs text-muted-foreground">
                {t("panel.slotEmpty")}
              </div>
            )}
          </div>
        )}
      </li>
    )
  }

  if (slot.kind !== "log") return null
  return (
    <TaskRow task={task} slot={slot} open={open} toggle={() => setOpen((v) => !v)}>
      {snap?.kind === "log" ? (
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words text-xs">
          {snap.text || t("panel.slotEmpty")}
        </pre>
      ) : slotError ? (
        <Button variant="ghost" size="sm" onClick={() => setRetryNonce((n) => n + 1)}>
          {t("wb.retry")}
        </Button>
      ) : (
        <p>
          {task?.output_tail ||
            slot.summary ||
            (!loaded && watchSlotFn ? t("common.loading") : t("panel.slotEmpty"))}
        </p>
      )}
      {canStopLog && (
        <Button size="sm" variant="secondary" className="mt-2" disabled={stopping} onClick={handleStopLog}>
          {t(stopping ? "panel.stoppingTask" : "panel.stopTask")}
        </Button>
      )}
    </TaskRow>
  )
}

export function TaskRow({
  slot,
  task,
  open,
  toggle,
  children,
}: {
  slot?: SlotSummary
  task?: BackgroundTask
  open: boolean
  toggle: () => void
  children?: React.ReactNode
}) {
  const { t } = useI18n()
  const status = slot?.status ?? task?.status
  const label =
    status === "running"
      ? t("panel.working")
      : status === "failed"
        ? t("panel.failed")
        : status === "cancelled" || status === "killed"
          ? t("panel.stopped")
          : status === "completed"
            ? t("panel.finished")
            : status === "waiting_interaction"
              ? t("panel.waiting")
              : t("panel.background")
  const summary = slot?.summary || task?.output_tail?.trim().split("\n").at(-1)
  return (
    <div className="flex flex-col">
      <button type="button" className={cn(panelRow, "h-11")} aria-expanded={open} onClick={toggle}>
        <SquareTerminalIcon className="size-[18px] shrink-0 text-muted-foreground" strokeWidth={1.65} />
        <span className="truncate">{slot?.title || task?.title || t("panel.background")}</span>
        <span className={cn(quiet, "ml-auto max-w-[45%] truncate tabular-nums shrink-0")}>
          {label}
          {summary && " · " + summary}
        </span>
        <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")} />
      </button>
      {open && (
        <div className="ml-7 mb-2 py-1 px-3 text-sm border-l border-border text-muted-foreground wrap-anywhere">
          {children ?? (
            <pre className="max-h-48 whitespace-pre-wrap overflow-auto text-xs">
              {task?.output_tail || t("panel.slotEmpty")}
            </pre>
          )}
          {task?.exit_code != null && (
            <p className="text-xs mt-1">{t("panel.exitCode", { code: task.exit_code })}</p>
          )}
        </div>
      )}
    </div>
  )
}
export function SlotGroup({
  title,
  slots,
  tunnelManager,
  device,
  sessionId,
  active,
}: {
  title: string
  slots: SlotSummary[]
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  active: boolean
}) {
  if (slots.length === 0) return null
  const isChecklist = slots[0]?.kind === "checklist"
  return (
    <section className="space-y-1.5">
      <p className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        {title}
        <span className="tabular-nums text-muted-foreground/60">{slots.length}</span>
      </p>
      {isChecklist ? (
        <VirtualChunkList
          items={slots}
          scopeKey={`overview-slots:${sessionId}:${slots[0]?.kind ?? "checklist"}`}
          chunkSize={8}
          threshold={12}
          itemEstimatePx={96}
          className="space-y-3"
          chunkClassName="space-y-3"
          isItemPinned={(slot) => slot.status === "running"}
          renderChunk={(chunk) =>
            chunk.map((slot) => (
              <SlotCard
                key={slot.id}
                tunnelManager={tunnelManager}
                device={device}
                sessionId={sessionId}
                slot={slot}
                active={active}
              />
            ))
          }
        />
      ) : (
        <VirtualChunkList
          items={slots}
          scopeKey={`overview-slots:${sessionId}:${slots[0]?.kind ?? "slot"}`}
          chunkSize={12}
          threshold={16}
          itemEstimatePx={36}
          listElement="ul"
          className="flex flex-col divide-y divide-border/60"
          chunkClassName="flex flex-col divide-y divide-border/60"
          isItemPinned={(slot) => slot.status === "running"}
          renderChunk={(chunk) =>
            chunk.map((slot) => (
              <SlotCard
                key={slot.id}
                tunnelManager={tunnelManager}
                device={device}
                sessionId={sessionId}
                slot={slot}
                active={active}
              />
            ))
          }
        />
      )}
    </section>
  )
}
