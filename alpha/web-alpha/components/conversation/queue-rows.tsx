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
import { parseCompiledComposerPrompt } from "@/lib/workbench/composer-mentions"
import { useThreadEnv } from "./env"
import { UserMessageContent } from "./mention-pill"

export function QueueRows({
  queued,
  canSteer,
  disabled,
  detached = false,
  onSteer,
  onEdit,
  onRemove,
  className,
}: {
  queued: QueuedMessage[]
  canSteer: boolean
  disabled?: boolean
  /** When true (e.g. above a stacked approval deck), render as an independent rounded card instead of nesting behind the composer. */
  detached?: boolean
  onSteer: (q: QueuedMessage) => void
  onEdit: (q: QueuedMessage) => void
  onRemove: (q: QueuedMessage) => void
  className?: string
}) {
  const { t } = useI18n()
  const { mentionOrigin } = useThreadEnv()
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
      data-slot={detached ? "queue-tray-detached" : "queue-tray"}
      className={cn(
        "aa-dock-entry relative z-0 w-full overflow-hidden border border-input bg-muted/85 backdrop-blur-xl backdrop-saturate-150 dark:bg-surface-raised/80",
        detached
          ? "mb-3 rounded-card"
          : "-mb-[var(--radius-card)] rounded-t-card rounded-b-none border-b-0 pb-[var(--radius-card)]",
        className
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-4 pt-2.5 pb-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground-secondary">{t("conv.queueTitle")}</span>
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-secondary px-1.5 text-xs font-medium text-foreground tabular-nums">
            {queued.length}
          </span>
        </div>
        <span className="text-xs text-muted-foreground">{t("conv.queueSubtitle")}</span>
      </div>
      <div className="max-h-40 divide-y divide-border/50 overflow-y-auto">
        {queued.map((q) => {
          const parsed = q.content ? parseCompiledComposerPrompt(q.content, mentionOrigin) : null
          const copyableText = parsed ? parsed.displayText : q.content
          return (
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
                copyableText
                  ? {
                      id: "copy",
                      label: t("contextMenu.copySelected"),
                      icon: "copy",
                      onSelect: () => void navigator.clipboard?.writeText(copyableText).catch(() => undefined),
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
            className="group flex items-center gap-2.5 px-4 py-2 transition-colors hover:bg-surface-hover/55"
          >
            <CornerDownRightIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
            <span className="min-w-0 flex-1 truncate text-sm text-foreground">
              {q.content ? (
                <UserMessageContent text={q.content} parsed={parsed} compact />
              ) : (
                q.attachments?.map((a) => a.name).join(", ") ?? ""
              )}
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
          )
        })}
      </div>
    </div>
  )
}
