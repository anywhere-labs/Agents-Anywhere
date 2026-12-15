"use client"

// Floating Todo / Checklist pill tucked onto the same horizontal row as the Scroll-to-Bottom button above the Composer.
// Collapsed by default to a compact `Todo done/total` Liquid Glass pill (zero extra RPCs until expanded); clicking
// floats a frosted checklist card upward above the Composer and subscribes live to the AAP `checklist` slot.
import { useEffect, useId, useMemo, useRef, useState } from "react"
import type * as React from "react"
import {
  ChevronUpIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleIcon,
  CircleMinusIcon,
  ListTodoIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { GLASS_PILL_SURFACE } from "@/components/ui/glass-pill"
import { useSlotWatch } from "@/lib/aap/use-slot-watch"
import type { ChecklistEntry, SlotSnapshot, SlotSummary } from "@/lib/aap/web-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

export interface ChecklistProgress {
  done: number
  /** null means the summary omitted counts. Zero is a confirmed empty checklist. */
  total: number | null
  hasInProgress: boolean
  hasFailed: boolean
  activeText?: string
}

function currentChecklist(slot: SlotSummary, snapshot?: SlotSnapshot | null) {
  if (snapshot?.kind !== "checklist" || snapshot.slot.id !== slot.id) return null
  // A collapsed pill can retain its last snapshot until a newer summary arrives.
  return snapshot.slot.updated_at < slot.updated_at ? null : snapshot
}

/** Pick the primary checklist slot for the conversation (prefers `todos`, otherwise newest checklist slot). */
export function selectPrimaryChecklistSlot(slots: readonly SlotSummary[] | undefined): SlotSummary | null {
  if (!slots || slots.length === 0) return null
  const checklists = slots.filter((s) => s.kind === "checklist")
  if (checklists.length === 0) return null
  const todos = checklists.find((s) => s.id === "todos")
  if (todos) return todos
  return [...checklists].sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""))[0] ?? null
}

/** Derive compact progress counters from a live checklist snapshot or its summary/ext metadata (zero-RPC fallback). */
export function readChecklistSlotProgress(
  slot: SlotSummary,
  snapshot?: SlotSnapshot | null
): ChecklistProgress {
  const entries = currentChecklist(slot, snapshot)?.entries
  if (entries) {
    const done = entries.filter((e) => e.status === "completed").length
    const active = entries.find((e) => e.status === "in_progress")?.text
    return {
      done,
      total: entries.length,
      hasInProgress: Boolean(active),
      hasFailed: entries.some((e) => e.status === "failed"),
      ...(active ? { activeText: active } : {}),
    }
  }
  const ext = slot.ext ?? {}
  const extDone = ext["aap/checklist_done"]
  const extTotal = ext["aap/checklist_total"]
  const extActive = typeof ext["aap/checklist_active"] === "string" ? ext["aap/checklist_active"] : undefined
  const extFailed = ext["aap/checklist_failed"] === true || slot.status === "failed"
  if (extTotal === 0) {
    return { done: 0, total: 0, hasInProgress: false, hasFailed: extFailed }
  }
  if (
    typeof extDone === "number" && Number.isSafeInteger(extDone) && extDone >= 0 &&
    typeof extTotal === "number" && Number.isSafeInteger(extTotal) && extDone <= extTotal
  ) {
    return {
      done: extDone,
      total: extTotal,
      hasInProgress: Boolean(extActive) || (slot.status === "running" && extDone < extTotal),
      hasFailed: extFailed,
      ...(extActive ? { activeText: extActive } : {}),
    }
  }
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(slot.summary ?? "")
  if (match) {
    const done = Number(match[1])
    const total = Number(match[2])
    if (Number.isSafeInteger(total) && done <= total) {
      return {
        done,
        total,
        hasInProgress: slot.status === "running" && done < total,
        hasFailed: extFailed,
      }
    }
  }
  return {
    done: 0,
    total: null,
    hasInProgress: slot.status === "running",
    hasFailed: extFailed,
  }
}

/** Reusable structured checklist renderer shared by the floating Todo card, inline tool detail, and Side Panel. */
export function ChecklistEntriesList({
  entries,
  dense = false,
  className,
}: {
  entries: readonly ChecklistEntry[]
  dense?: boolean
  className?: string
}) {
  return (
    <ul className={cn("flex flex-col divide-y divide-border/50", className)}>
      {entries.map((entry, idx) => (
        <li
          key={entry.id || idx}
          className={cn(
            "flex items-start gap-2.5",
            dense ? "px-1 py-1.5 text-xs" : "px-1 py-2 text-[13px]"
          )}
        >
          {entry.status === "completed" ? (
            <CircleCheckIcon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden />
          ) : entry.status === "in_progress" ? (
            <LoaderCircleIcon className="mt-0.5 size-3.5 shrink-0 animate-spin text-foreground" aria-hidden />
          ) : entry.status === "failed" ? (
            <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden />
          ) : entry.status === "skipped" ? (
            <CircleMinusIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/75" aria-hidden />
          ) : (
            <CircleIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/70" aria-hidden />
          )}
          <span
            className={cn(
              "min-w-0 flex-1 leading-relaxed break-words",
              entry.status === "completed" && "text-muted-foreground line-through decoration-muted-foreground/40",
              entry.status === "in_progress" && "font-medium text-foreground",
              entry.status === "failed" && "text-destructive",
              entry.status === "skipped" && "text-muted-foreground/80 line-through decoration-muted-foreground/35",
              entry.status === "pending" && "text-foreground/85"
            )}
          >
            {entry.text}
          </span>
        </li>
      ))}
    </ul>
  )
}

export function ConversationFloatingBottomRow({
  slots,
  sessionRunning = true,
  tunnelManager,
  device,
  sessionId,
  scrollButton,
  className,
}: {
  slots: readonly SlotSummary[] | undefined
  /** Only display the floating checklist pill above the Composer while the session is actively running. */
  sessionRunning?: boolean
  tunnelManager: DeviceTunnelManager | null
  device: (Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & { name?: string }) | null
  sessionId: string
  scrollButton?: React.ReactNode
  className?: string
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const cardId = useId()

  const slot = useMemo(() => selectPrimaryChecklistSlot(slots), [slots])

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

  const { snapshot, error, reconnecting, deleted } = useSlotWatch({
    slotId: slot?.id ?? "",
    enabled: Boolean(sessionRunning && slot && open && watchSlotFn),
    preserveWhileDisabled: true,
    watchSlot: watchSlotFn,
    getSlot: getSlotFn,
    resetKey: `${device?.id ?? ""}:${sessionId}:${slot?.id ?? ""}:${retryNonce}`,
  })

  const progress = useMemo(
    () => (slot ? readChecklistSlotProgress(slot, snapshot) : null),
    [slot, snapshot]
  )
  const entries = slot ? currentChecklist(slot, snapshot)?.entries : undefined
  const total = progress?.total
  const hasCounts = total != null && total > 0
  const allCompleted = Boolean(
    progress &&
      !progress.hasFailed &&
      !progress.hasInProgress &&
      hasCounts &&
      (progress.done >= total || entries?.every((e) => e.status === "completed" || e.status === "skipped"))
  )
  const hasTodo = Boolean(
    sessionRunning && slot && !allCompleted && (total == null ? slot.status === "running" : hasCounts)
  )
  // The session stream owns slot existence. Drop a terminated detail stream so the
  // next checklist can reuse the same ID without inheriting its deletion.
  if (open && (!hasTodo || deleted)) {
    setOpen(false)
    if (deleted) setRetryNonce((n) => n + 1)
  }
  const isOpen = open && hasTodo

  useEffect(() => {
    if (!isOpen) return
    const onPointerDown = (ev: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpen(false)
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [isOpen])

  const pct = progress && hasCounts ? Math.min(100, Math.round((progress.done / total) * 100)) : 0
  const toneBorder = progress?.hasFailed
    ? "border-destructive/35 dark:border-destructive/45"
    : undefined

  return (
    <div
      data-slot="conversation-floating-bottom-row"
      className={cn(
        "@container/todo pointer-events-none absolute inset-x-0 bottom-[calc(var(--composer-h,0px)+1rem)] z-20 flex flex-col items-center px-3",
        className
      )}
    >
      <div ref={containerRef} className="flex max-w-full flex-col items-center">
        {isOpen && slot && progress && (
          <div
            id={cardId}
            role="region"
            aria-label={t("conv.todoTitle")}
            className="aa-todo-card pointer-events-auto mb-2.5 w-[min(100cqi,26rem)] overflow-hidden rounded-2xl border border-border/90 bg-popover/96 text-popover-foreground shadow-[0_8px_28px_-8px_rgb(0_0_0/0.18)] backdrop-blur-xl dark:border-border/75 dark:bg-popover/95 dark:shadow-[0_12px_32px_-8px_rgb(0_0_0/0.85)]"
          >
            <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <ListTodoIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate text-xs font-medium text-foreground">{t("conv.todoTitle")}</span>
                {hasCounts && (
                  <span className="inline-flex h-4.5 shrink-0 items-center rounded-full bg-secondary px-1.5 text-[11px] font-medium text-foreground tabular-nums">
                    {progress.done}/{progress.total}
                  </span>
                )}
              </div>
              <button
                type="button"
                aria-label={t("common.close")}
                onClick={() => setOpen(false)}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
            {hasCounts && (
              <div className="h-0.5 w-full bg-border/60">
                <div
                  className={cn(
                    "h-full transition-[width] duration-300 ease-out motion-reduce:transition-none",
                    progress.hasFailed ? "bg-destructive" : allCompleted ? "bg-success" : "bg-foreground/75"
                  )}
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
            <div className="max-h-64 overflow-y-auto overscroll-contain px-3 py-1.5">
              {entries ? (
                <ChecklistEntriesList entries={entries} />
              ) : error && !reconnecting ? (
                <div className="flex items-center justify-between gap-2 py-2.5 text-xs text-muted-foreground">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <CircleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
                    <span className="truncate">{t("conv.todoLoadFailed")}</span>
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setRetryNonce((n) => n + 1)}
                  >
                    <RefreshCwIcon className="size-3" />
                    {t("wb.retry")}
                  </Button>
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
                  <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
                  <span>{t("common.loading")}</span>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="flex items-center justify-center gap-2">
          {hasTodo && progress && (
            <button
              type="button"
              data-slot="todo-pill-trigger"
              aria-expanded={isOpen}
              aria-controls={cardId}
              title={progress.activeText || t("conv.todoTitle")}
              onClick={() => setOpen((v) => !v)}
              className={cn(
                "aa-composer-action-in desktop-no-drag pointer-events-auto inline-flex h-8 max-w-[min(100cqi,16rem)] cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-[background-color,border-color,transform] duration-150 hover:bg-popover/96 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none motion-reduce:transition-none motion-reduce:active:scale-100",
                GLASS_PILL_SURFACE,
                "bg-popover/88 dark:bg-popover/84",
                toneBorder
              )}
            >
              {progress.hasFailed ? (
                <CircleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
              ) : progress.hasInProgress ? (
                <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-foreground/80" aria-hidden />
              ) : allCompleted ? (
                <CircleCheckIcon className="size-3.5 shrink-0 text-success" aria-hidden />
              ) : (
                <ListTodoIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              )}
              <span className="truncate tabular-nums text-foreground">
                {total == null ? t("conv.todoPillUnknown") : t("conv.todoPill", { done: progress.done, total })}
              </span>
              <ChevronUpIcon
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                  isOpen && "rotate-180"
                )}
                aria-hidden
              />
            </button>
          )}
          {scrollButton}
        </div>
      </div>
    </div>
  )
}
