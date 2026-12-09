"use client"

// Centered floating status capsule nestled directly beneath the top bar (Liquid Glass pill surface, zero CLS).
// Shows only the highest-priority notice at rest (plus a quiet `+N` badge when multiple notices are active),
// and reveals full details, technical errors, and recovery actions on click.
import { useEffect, useId, useRef, useState } from "react"
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  BellRingIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleAlertIcon,
  CopyIcon,
  InfoIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { GLASS_PILL_SURFACE } from "@/components/ui/glass-pill"
import { cn } from "@/lib/utils"

export type StatusCapsuleTone = "neutral" | "info" | "success" | "warning" | "danger"

export type StatusCapsuleIconKind =
  | "auto"
  | "offline"
  | "reconnecting"
  | "reconnected"
  | "approval"
  | "warning"
  | "danger"
  | "info"

export interface StatusCapsuleAction {
  label: string
  onClick: () => void
  loading?: boolean
}

export interface StatusCapsuleItem {
  id: string
  tone: StatusCapsuleTone
  icon?: StatusCapsuleIconKind
  /** Short single-line label rendered on the collapsed capsule. */
  label: string
  /** Optional compact right-side pill hint (e.g. "跳转" / "2"). */
  badge?: string
  /** Human-readable explanation displayed inside the expanded popover card. */
  detail?: string
  /** Optional raw technical error text rendered in a copyable monospace box. */
  technicalDetail?: string
  /**
   * When this is the sole active item and has no detail/technicalDetail, clicking the pill invokes `directAction`
   * immediately (e.g. scrolling directly down to a pending approval dock).
   */
  directAction?: () => void
  action?: StatusCapsuleAction
  secondaryAction?: StatusCapsuleAction
}

function CapsuleGlyph({ item }: { item: StatusCapsuleItem }) {
  const kind = item.icon ?? "auto"
  if (kind === "reconnecting") {
    return <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-foreground/80" aria-hidden />
  }
  if (kind === "offline") {
    return <WifiOffIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
  }
  if (kind === "reconnected" || (kind === "auto" && item.tone === "success")) {
    return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden />
  }
  if (kind === "approval") {
    return <BellRingIcon className="size-3.5 shrink-0 text-warning" aria-hidden />
  }
  if (kind === "danger" || (kind === "auto" && item.tone === "danger")) {
    return <CircleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
  }
  if (kind === "warning" || (kind === "auto" && item.tone === "warning")) {
    return <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" aria-hidden />
  }
  return <InfoIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
}

function itemHasPanelContent(item: StatusCapsuleItem): boolean {
  return Boolean(item.detail || item.technicalDetail || item.action || item.secondaryAction)
}

export function StatusCapsule({
  items,
  className,
}: {
  items: StatusCapsuleItem[]
  className?: string
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const panelId = useId()
  const primary = items[0] ?? null
  const extraCount = Math.max(0, items.length - 1)
  const isExpandable = items.length > 1 || (primary != null && itemHasPanelContent(primary))
  const isDirectAction = items.length === 1 && Boolean(primary?.directAction) && !isExpandable
  const interactive = isExpandable || isDirectAction

  const isOpen = open && isExpandable && items.length > 0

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

  if (!primary) return null

  const livePoliteness = primary.tone === "danger" ? "assertive" : "polite"
  const toneRing =
    primary.tone === "danger"
      ? "border-destructive/35 dark:border-destructive/45"
      : primary.tone === "warning"
        ? "border-warning/35 dark:border-warning/40"
        : primary.tone === "success"
          ? "border-success/35 dark:border-success/40"
          : undefined

  return (
    <div
      data-slot="status-capsule-host"
      className={cn(
        "pointer-events-none absolute inset-x-0 top-[calc(3.875rem+env(safe-area-inset-top,0px))] z-30 flex justify-center px-3 sm:px-6",
        className
      )}
    >
      <div
        ref={containerRef}
        role="status"
        aria-live={livePoliteness}
        className="pointer-events-auto relative flex max-w-full flex-col items-center"
      >
        {interactive ? (
          <button
            type="button"
            aria-expanded={isExpandable ? isOpen : undefined}
            aria-controls={isExpandable ? panelId : undefined}
            onClick={() => {
              if (isDirectAction && primary.directAction) {
                primary.directAction()
                return
              }
              if (isExpandable) {
                setOpen((v) => !v)
              }
            }}
            className={cn(
              "aa-status-capsule desktop-no-drag inline-flex h-8 max-w-[min(calc(100vw-2rem),24rem)] cursor-pointer items-center gap-2 rounded-full px-3 text-xs font-medium transition-[background-color,border-color,transform] duration-150 hover:bg-popover/96 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none motion-reduce:active:scale-100",
              GLASS_PILL_SURFACE,
              "bg-popover/88 dark:bg-popover/84",
              toneRing
            )}
          >
            <CapsuleGlyph item={primary} />
            <span className="min-w-0 truncate text-foreground">{primary.label}</span>
            {primary.badge && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-foreground/[0.07] px-1.5 py-0.5 text-[11px] font-medium text-foreground/85 dark:bg-foreground/[0.12]">
                {primary.icon === "approval" && <ArrowDownIcon className="size-2.5" aria-hidden />}
                {primary.badge}
              </span>
            )}
            {extraCount > 0 && (
              <span className="shrink-0 rounded-full bg-foreground/[0.08] px-1.5 py-0.5 text-[11px] text-muted-foreground tabular-nums dark:bg-foreground/[0.14]">
                +{extraCount}
              </span>
            )}
            {isExpandable && (
              <ChevronDownIcon
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                  isOpen && "rotate-180"
                )}
                aria-hidden
              />
            )}
          </button>
        ) : (
          <div
            className={cn(
              "aa-status-capsule inline-flex h-8 max-w-[min(calc(100vw-2rem),24rem)] items-center gap-2 rounded-full px-3 text-xs font-medium",
              GLASS_PILL_SURFACE,
              "bg-popover/88 dark:bg-popover/84",
              toneRing
            )}
          >
            <CapsuleGlyph item={primary} />
            <span className="min-w-0 truncate text-foreground">{primary.label}</span>
            {primary.badge && (
              <span className="shrink-0 rounded-full bg-foreground/[0.07] px-1.5 py-0.5 text-[11px] text-muted-foreground dark:bg-foreground/[0.12]">
                {primary.badge}
              </span>
            )}
          </div>
        )}

        {isOpen && (
          <div
            id={panelId}
            role="region"
            aria-label={primary.label}
            className={cn(
              "aa-status-capsule mt-2 w-[min(calc(100vw-2rem),24rem)] overflow-hidden rounded-2xl border border-border/90 bg-popover/96 p-3 text-popover-foreground shadow-[0_8px_28px_-8px_rgb(0_0_0/0.18)] backdrop-blur-xl dark:border-border/75 dark:bg-popover/95 dark:shadow-[0_12px_32px_-8px_rgb(0_0_0/0.85)]"
            )}
          >
            <div className="flex items-center justify-between gap-2 pb-2">
              <span className="text-[11px] font-medium tracking-wide text-muted-foreground">
                {items.length > 1
                  ? t("statusCapsule.noticesTitle", { count: items.length })
                  : t("statusCapsule.detailTitle")}
              </span>
              <button
                type="button"
                aria-label={t("common.close")}
                onClick={() => setOpen(false)}
                className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
            <div className="max-h-72 space-y-2.5 overflow-y-auto overscroll-contain">
              {items.map((item, idx) => (
                <div
                  key={item.id}
                  className={cn("space-y-2", idx > 0 && "border-t border-border/60 pt-2.5")}
                >
                  <div className="flex items-start gap-2">
                    <span className="mt-0.5">
                      <CapsuleGlyph item={item} />
                    </span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-xs font-medium text-foreground">{item.label}</p>
                      {item.detail && (
                        <p className="text-xs leading-relaxed break-words text-muted-foreground">
                          {item.detail}
                        </p>
                      )}
                    </div>
                  </div>
                  {item.technicalDetail && (
                    <div className="space-y-1.5">
                      <pre className="max-h-28 overflow-auto rounded-xl bg-muted/70 p-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
                        {item.technicalDetail}
                      </pre>
                      <div className="flex justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            void navigator.clipboard
                              ?.writeText(item.technicalDetail!)
                              .then(() => toast.success(t("common.copied")))
                              .catch(() => toast.error(t("common.copyFailed")))
                          }}
                        >
                          <CopyIcon className="size-3" />
                          {t("panel.copyReason")}
                        </Button>
                      </div>
                    </div>
                  )}
                  {(item.action || item.secondaryAction || item.directAction) && (
                    <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
                      {item.secondaryAction && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={item.secondaryAction.loading}
                          onClick={() => {
                            item.secondaryAction!.onClick()
                            setOpen(false)
                          }}
                        >
                          {item.secondaryAction.label}
                        </Button>
                      )}
                      {item.action && (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={item.action.loading}
                          onClick={() => {
                            item.action!.onClick()
                            setOpen(false)
                          }}
                        >
                          {item.action.loading ? (
                            <LoaderCircleIcon className="size-3 animate-spin" />
                          ) : (
                            <RefreshCwIcon className="size-3" />
                          )}
                          {item.action.label}
                        </Button>
                      )}
                      {!item.action && item.directAction && (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            item.directAction!()
                            setOpen(false)
                          }}
                        >
                          {item.badge ?? t("statusCapsule.jump")}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
