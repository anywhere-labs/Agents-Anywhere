"use client"

import { useState } from "react"
import { ShrinkIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Progress } from "@/components/ui/progress"
import { formatTokens } from "@/components/conversation/text"
import type { Control } from "@/lib/types/v3"

export function ContextMeterBody({
  usage,
  canCompact = false,
  compactDisabled = false,
  onCompact,
}: {
  usage: NonNullable<Control["usage"]>
  canCompact?: boolean
  compactDisabled?: boolean
  onCompact?: () => void
}) {
  const { t } = useI18n()
  const percent = Math.min(100, Math.round(((usage.used ?? 0) / (usage.size || 1)) * 100))
  const showCompact = Boolean(canCompact && onCompact)
  return (
    <>
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="font-medium">{t("conv.contextTitle")}</span>
        <span className="text-muted-foreground tabular-nums">
          {formatTokens(usage.used ?? 0)} / {formatTokens(usage.size ?? 0)}
        </span>
      </div>
      <Progress value={percent} aria-label={t("conv.contextUsageAria")} />
      {usage.model && <p className="text-xs text-muted-foreground">{usage.model}</p>}
      {showCompact && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={compactDisabled}
          onClick={() => onCompact?.()}
          className="w-full justify-center gap-1.5 rounded-xl text-xs font-medium"
        >
          <ShrinkIcon className="size-3.5" aria-hidden />
          {t("conv.compact")}
        </Button>
      )}
    </>
  )
}

export function ContextMeter({
  usage,
  canCompact = false,
  compactDisabled = false,
  onCompact,
}: {
  usage: Control["usage"]
  /** Show a one-click compact context button when the active agent supports `/compact`. */
  canCompact?: boolean
  /** Disable the compact action while offline, read-only, or mid-turn. */
  compactDisabled?: boolean
  onCompact?: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  if (!usage?.used || !usage.size) return null
  const percent = Math.min(100, Math.round((usage.used / usage.size) * 100))
  const r = 6
  const c = 2 * Math.PI * r

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        openOnHover
        delay={60}
        closeDelay={150}
        render={
          <button
            type="button"
            aria-label={`${t("conv.contextUsageAria")}: ${percent}%`}
            className="flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          />
        }
      >
        <svg viewBox="0 0 16 16" className="size-4 -rotate-90" aria-hidden>
          <circle
            cx="8"
            cy="8"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.2}
            strokeWidth="2"
          />
          <circle
            cx="8"
            cy="8"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={c}
            strokeDashoffset={c * (1 - Math.max(percent, 2) / 100)}
          />
        </svg>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        className="flex w-64 flex-col gap-3 rounded-2xl p-3.5 shadow-lg ring-1 ring-foreground/10"
      >
        <ContextMeterBody
          usage={usage}
          canCompact={canCompact}
          compactDisabled={compactDisabled}
          onCompact={
            onCompact
              ? () => {
                  setOpen(false)
                  onCompact()
                }
              : undefined
          }
        />
      </PopoverContent>
    </Popover>
  )
}
