"use client"

// The side panel's btw tab: a conversation's side questions (`/btw`) and their answers, with a field to ask another.
// Answers come from the conversation's context in a one-off run on the device, without tools; nothing here is added
// to the conversation, and a turn in progress goes on. The list lives with the page (`useSideQuestions`).
import { useEffect, useRef, useState } from "react"
import { ArrowUpIcon, CopyIcon, LoaderCircleIcon, MessageCircleQuestionMarkIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import type { SideQuestion, SideQuestions } from "@/lib/workbench/use-side-questions"

export interface SideQuestionPanelProps {
  questions: SideQuestions
  /** The session's agent takes side questions. */
  available: boolean
  /** The device cannot be reached (offline, not connected). */
  disabled?: boolean
  agent: string
  /** Changes when something asks for the field (an empty `/btw`, opening the tab from the composer). */
  focusNonce?: number
}

export function SideQuestionPanel({
  questions,
  available,
  disabled,
  agent,
  focusNonce,
  className,
}: SideQuestionPanelProps & { className?: string }) {
  const { t } = useI18n()
  const { entries, ask, remove, clear } = questions
  const [text, setText] = useState("")
  const field = useRef<HTMLTextAreaElement | null>(null)
  const list = useRef<HTMLDivElement | null>(null)
  const canAsk = available && !disabled

  // Opened from the composer, or asked to: ready to type (a phone keeps its keyboard down until tapped).
  useEffect(() => {
    if (!canAsk || window.matchMedia?.("(pointer: coarse)").matches) return
    field.current?.focus()
  }, [canAsk, focusNonce])

  // Follow the newest question and its answer.
  const last = entries.at(-1)
  const lastKey = last ? `${last.id}:${last.state}` : ""
  useEffect(() => {
    const el = list.current
    if (el && lastKey) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
  }, [lastKey])

  const submit = () => {
    const question = text.trim()
    if (!question || !canAsk) return
    setText("")
    void ask(question)
  }

  const copy = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))
  }

  const failureText = (entry: Extract<SideQuestion, { state: "failed" }>) =>
    entry.failure === "timeout"
      ? t("btw.timeout")
      : entry.failure === "unsupported"
        ? t("btw.unsupported", { agent })
        : entry.failure === "busy"
          ? t("btw.busy", { agent })
          : entry.failure === "unsafe"
            ? t("btw.unsafe", { agent })
            : entry.message

  const action = (label: string, onClick: () => void, icon: React.ReactNode) => (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon-xs" aria-label={label} onClick={onClick} />}>
        {icon}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-1">
        {entries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <MessageCircleQuestionMarkIcon className="size-6 stroke-[1.5] text-muted-foreground" aria-hidden />
            <p className="text-sm font-medium text-foreground">{t("btw.emptyTitle")}</p>
            <p className="text-sm text-muted-foreground">
              {available ? t("btw.hint") : t("btw.unsupported", { agent })}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-4 py-3">
            {entries.map((entry) => (
              <section key={entry.id} aria-busy={entry.state === "asking"} className="group/btw flex flex-col gap-2">
                <Bubble align="end" variant="muted">
                  <BubbleContent className="text-sm whitespace-pre-wrap">{entry.question}</BubbleContent>
                </Bubble>
                <div className="min-w-0 px-1">
                  {entry.state === "asking" ? (
                    <p className="flex items-center gap-2 text-sm text-muted-foreground">
                      <LoaderCircleIcon className="size-3.5 animate-spin motion-reduce:animate-none" />
                      {t("btw.asking")}
                    </p>
                  ) : entry.state === "failed" ? (
                    <p className="text-sm text-destructive">{failureText(entry)}</p>
                  ) : entry.answer ? (
                    <Markdown size="compact">{entry.answer}</Markdown>
                  ) : (
                    <p className="text-sm text-muted-foreground">{t("btw.noAnswer")}</p>
                  )}
                </div>
                <div
                  className={cn(
                    "flex items-center gap-0.5 px-0.5",
                    entry.state === "asking" ? "" : "opacity-0 transition-opacity group-hover/btw:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100"
                  )}
                >
                  {entry.state === "answered" &&
                    entry.answer &&
                    action(t("btw.copy"), () => copy(entry.answer ?? ""), <CopyIcon className="size-3" />)}
                  {action(
                    entry.state === "asking" ? t("btw.cancel") : t("btw.remove"),
                    () => remove(entry),
                    <XIcon className="size-3.5" />
                  )}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
      <form
        className="shrink-0 pt-2"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <div className="relative">
          <Textarea
            ref={field}
            value={text}
            rows={1}
            disabled={!canAsk}
            placeholder={t("btw.placeholder", { agent })}
            aria-label={t("panel.btw")}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || isImeComposing(e)) return
              e.preventDefault()
              submit()
            }}
            className="max-h-40 min-h-11 py-2.5 pr-11"
          />
          <Button
            type="submit"
            size="icon-sm"
            variant="default"
            aria-label={t("btw.send")}
            disabled={!canAsk || !text.trim()}
            className="absolute right-1.5 bottom-1.5 rounded-full"
          >
            <ArrowUpIcon className="size-4" />
          </Button>
        </div>
        <div className="flex items-center justify-between gap-2 px-1 pt-1.5">
          <p className="min-w-0 truncate text-xs text-muted-foreground">{entries.length > 0 ? t("btw.hint") : ""}</p>
          {entries.length > 0 && (
            <Button type="button" variant="ghost" size="xs" onClick={() => clear(entries)}>
              {t("btw.clear")}
            </Button>
          )}
        </div>
      </form>
    </div>
  )
}
