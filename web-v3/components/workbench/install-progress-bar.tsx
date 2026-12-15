"use client"

// Semantic native `<progress>` bar for agent installation (determinate 0..100 or smooth indeterminate sweep),
// built per Modern Web Guidance (`progress`) with accessible labeling, RTL mirroring, and reduced-motion support.
import { useI18n } from "@/components/i18n-provider"
import type { MessageKey } from "@/lib/i18n"
import type { AgentInstallJobStage } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

const STAGE_LABEL_KEYS: Record<AgentInstallJobStage, MessageKey> = {
  preparing: "install.stage.preparing",
  probing_registry: "install.stage.probing_registry",
  bootstrapping_runtime: "install.stage.bootstrapping_runtime",
  downloading: "install.stage.downloading",
  installing: "install.stage.installing",
  verifying: "install.stage.verifying",
  succeeded: "install.stage.verifying",
  failed: "install.stage.installing",
}

export function installStageLabelKey(stage: AgentInstallJobStage | null | undefined): MessageKey {
  if (stage && stage in STAGE_LABEL_KEYS) return STAGE_LABEL_KEYS[stage]
  return "install.stage.installing"
}

export function formatInstallElapsed(
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  seconds: number
): string {
  const safe = Math.max(0, Math.floor(seconds))
  if (safe < 60) return t("install.elapsedSeconds", { seconds: safe })
  const minutes = Math.floor(safe / 60)
  const rem = safe % 60
  return t("install.elapsedMinutes", { minutes, seconds: rem })
}

export function InstallProgressBar({
  value,
  ariaLabel,
  size = "md",
  className,
}: {
  /** 0..100 for determinate progress; `null` or `undefined` renders the indeterminate sweep. */
  value?: number | null
  ariaLabel: string
  size?: "sm" | "md"
  className?: string
}) {
  const determinate = typeof value === "number" && Number.isFinite(value)
  const clamped = determinate ? Math.max(0, Math.min(100, Math.round(value))) : undefined

  return (
    <progress
      data-slot="install-progress"
      data-state={determinate ? "determinate" : "indeterminate"}
      max={100}
      value={clamped}
      aria-label={ariaLabel}
      className={cn(
        "aa-install-progress block w-full",
        size === "sm" ? "h-1" : "h-1.5",
        className
      )}
    />
  )
}

export function InstallStageText({
  stage,
  className,
}: {
  stage?: AgentInstallJobStage | null
  className?: string
}) {
  const { t } = useI18n()
  return (
    <span role="status" aria-live="polite" className={className}>
      {t(installStageLabelKey(stage))}
    </span>
  )
}
