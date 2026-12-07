"use client"

import { LockIcon, RefreshCwIcon } from "lucide-react"

import { FLOATING_SURFACE } from "@/components/conversation/composer"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export function LockedSessionBar({
  agent,
  checking = false,
  disabled = false,
  onRetry,
  className,
}: {
  agent: string
  checking?: boolean
  disabled?: boolean
  onRetry: () => void
  className?: string
}) {
  const { t } = useI18n()

  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="locked-session-bar"
      className={cn(
        FLOATING_SURFACE,
        "flex flex-col gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4",
        className
      )}
    >
      <div className="flex min-w-0 items-start gap-3 sm:items-center">
        <span
          aria-hidden="true"
          className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-warning/12 text-warning sm:mt-0"
        >
          <LockIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium leading-snug text-foreground">
            {t("conv.lockedByOtherTitle", { agent })}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("conv.lockedByOtherDesc")}
          </p>
        </div>
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={checking || disabled}
        aria-busy={checking || undefined}
        onClick={onRetry}
        className="h-8 shrink-0 self-end gap-1.5 rounded-full px-3.5 text-xs font-medium sm:self-center"
      >
        <RefreshCwIcon
          aria-hidden="true"
          className={cn("size-3.5", checking && "motion-safe:animate-spin")}
        />
        <span>{checking ? t("conv.retryingTakeover") : t("conv.retryTakeover")}</span>
      </Button>
    </div>
  )
}
