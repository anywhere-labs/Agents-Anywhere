"use client"

import { useI18n } from "@/components/i18n-provider"
import type { AgentUpdateInfo } from "@/lib/types/v3"
import { updateManagedByMessageKey } from "@/lib/workbench/agent-update-feedback"
import { cn } from "@/lib/utils"

/** Explains when an installed agent is updated by its desktop app rather than one-click update. */
export function AgentUpdateGuidance({
  info,
  className,
}: {
  info: Pick<AgentUpdateInfo, "update_managed_by"> | null | undefined
  className?: string
}) {
  const { t } = useI18n()
  const key = updateManagedByMessageKey(info?.update_managed_by)
  if (!key) return null
  return <p className={cn("text-xs text-muted-foreground", className)}>{t(key)}</p>
}
