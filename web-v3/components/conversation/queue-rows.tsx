"use client"

// Messages waiting for the running turn to end (Control.queued), rendered as an attached tray tucked seamlessly
// onto the top edge of the composer (or approval dock). Each row can be steered in immediately, pulled back into
// the composer for editing, or removed.
import { CornerDownRightIcon, PaperclipIcon, PencilIcon, XIcon, ZapIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { openContextMenu } from "@/lib/platform/context-menu"
import type { QueuedMessage } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

export function QueueRows({
  queued,
  canSteer,
  disabled,
  onSteer,
  onEdit,
  onRemove,
  className,
}: {
  queued: QueuedMessage[]
  canSteer: boolean
  disabled?: boolean
  onSteer: (q: QueuedMessage) => void
  onEdit: (q: QueuedMessage) => void
  onRemove: (q: QueuedMessage) => void
  className?: string
}) {
  const { t } = useI18n()
  if (!queued.length) return null

  const action = (
    label: string,
    onClick: () => void,
    icon: React.ReactNode,
    tone?: "default" | "destructive"
  ) => (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
            className={cn(
              "size-6 rounded-full text-muted-foreground hover:text-foreground",
              tone === "destructive" && "hover:text-destructive"
            )}
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )

  return (
    <div
      className={cn(
        "aa-dock-entry mx-6 -mb-px overflow-hidden rounded-t-2xl rounded-b-none border border-b-0 border-input bg-card/85 backdrop-blur-xl backdrop-saturate-150 dark:bg-card/80",
        className
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground-secondary">{t("conv.queueTitle")}</span>
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-secondary px-1.5 text-xs font-medium text-foreground tabular-nums">
            {queued.length}
          </span>
        </div>
        <span className="text-xs text-muted-foreground">{t("conv.queueSubtitle")}</span>
      </div>
      <div className="max-h-40 divide-y divide-border/50 overflow-y-auto">
        {queued.map((q) => (
          <div
            key={q.client_msg_id}
            onContextMenu={(e) =>
              openContextMenu(e, [
                canSteer
                  ? {
                      id: "steer",
                      label: t("conv.queueSteer"),
                      icon: "send",
                      disabled,
                      onSelect: () => onSteer(q),
                    }
                  : null,
                {
                  id: "edit",
                  label: t("conv.queueEdit"),
                  icon: "pencil",
                  disabled,
                  onSelect: () => onEdit(q),
                },
                q.content
                  ? {
                      id: "copy",
                      label: t("contextMenu.copySelected"),
                      icon: "copy",
                      onSelect: () => void navigator.clipboard?.writeText(q.content).catch(() => undefined),
                    }
                  : null,
                { type: "separator" },
                {
                  id: "remove",
                  label: t("conv.queueRemove"),
                  icon: "trash",
                  destructive: true,
                  disabled,
                  onSelect: () => onRemove(q),
                },
              ])
            }
            className="group flex items-center gap-2.5 px-3.5 py-2 transition-colors hover:bg-surface-hover/55"
          >
            <CornerDownRightIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
            <span className="min-w-0 flex-1 truncate text-sm text-foreground">
              {q.content || (q.attachments?.map((a) => a.name).join(", ") ?? "")}
            </span>
            {q.attachments?.length ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-secondary/80 px-2 py-0.5 text-xs text-muted-foreground tabular-nums">
                <PaperclipIcon className="size-3" />
                {q.attachments.length}
              </span>
            ) : null}
            <span className="flex shrink-0 items-center gap-1">
              {canSteer && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        aria-label={t("conv.queueSteer")}
                        disabled={disabled}
                        onClick={() => onSteer(q)}
                        className="h-6 gap-1 rounded-full px-2 text-xs font-medium text-foreground"
                      />
                    }
                  >
                    <ZapIcon className="size-3" />
                    <span>{t("composer.steerShort")}</span>
                  </TooltipTrigger>
                  <TooltipContent>{t("conv.queueSteer")}</TooltipContent>
                </Tooltip>
              )}
              <span className="flex items-center gap-0.5 opacity-75 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                {action(t("conv.queueEdit"), () => onEdit(q), <PencilIcon className="size-3" />)}
                {action(t("conv.queueRemove"), () => onRemove(q), <XIcon className="size-3.5" />, "destructive")}
              </span>
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
