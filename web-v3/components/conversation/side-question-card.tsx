"use client"

// A side question (`/btw`) and its answer, above the composer. The answer comes from the conversation's context in a
// one-off run on the device (aa.v3.Agents/side_question): it is never part of the thread, a turn in progress goes on,
// and dismissing the card is the only way to get rid of it (or ask another one, which replaces it).
import { CopyIcon, LoaderCircleIcon, XIcon } from "lucide-react"

import { FLOATING_SURFACE } from "@/components/conversation/composer"
import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export type SideQuestion =
  | { id: number; question: string; state: "asking" }
  | { id: number; question: string; state: "answered"; answer: string | null }
  | { id: number; question: string; state: "failed"; error: string }

export function SideQuestionCard({
  entry,
  onDismiss,
  onCopy,
}: {
  entry: SideQuestion
  onDismiss: () => void
  onCopy: (text: string) => void
}) {
  const { t } = useI18n()
  const action = (label: string, onClick: () => void, icon: React.ReactNode) => (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon-xs" aria-label={label} onClick={onClick} />}>
        {icon}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
  return (
    <section
      aria-live="polite"
      aria-busy={entry.state === "asking"}
      className={cn(
        "mb-2 rounded-card p-3",
        FLOATING_SURFACE,
        "animate-in fade-in slide-in-from-bottom-1 duration-200 motion-reduce:animate-none"
      )}
    >
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 pt-0.5 text-xs text-muted-foreground">
          <span className="font-mono">/btw</span> <span className="break-words">{entry.question}</span>
        </p>
        <span className="flex shrink-0 items-center gap-0.5">
          {entry.state === "answered" &&
            entry.answer &&
            action(t("btw.copy"), () => onCopy(entry.answer ?? ""), <CopyIcon className="size-3" />)}
          {action(
            entry.state === "asking" ? t("btw.cancel") : t("btw.dismiss"),
            onDismiss,
            <XIcon className="size-3.5" />
          )}
        </span>
      </div>
      <div className="mt-1.5 max-h-72 overflow-y-auto px-0.5">
        {entry.state === "asking" ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircleIcon className="size-3.5 animate-spin motion-reduce:animate-none" />
            {t("btw.asking")}
          </p>
        ) : entry.state === "failed" ? (
          <p className="text-sm text-destructive">{entry.error}</p>
        ) : entry.answer ? (
          <Markdown size="compact">{entry.answer}</Markdown>
        ) : (
          <p className="text-sm text-muted-foreground">{t("btw.noAnswer")}</p>
        )}
      </div>
      <p className="mt-1.5 px-0.5 text-xs text-muted-foreground">{t("btw.hint")}</p>
    </section>
  )
}
