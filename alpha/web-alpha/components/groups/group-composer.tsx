"use client"

import { ArrowUpIcon, AtSignIcon, PlusIcon, UserRoundPlusIcon, MessagesSquareIcon } from "lucide-react"
import { useId, useRef, useState } from "react"
import { toast } from "sonner"
import { MentionEditor, type MentionEditorHandle } from "@/components/conversation/mention-editor"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { GLASS_PILL_SURFACE } from "@/components/ui/glass-pill"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useElementWidth } from "@/hooks/use-element-width"
import type { GroupActions, Member, Part } from "@/lib/groups/model"
import { cn } from "@/lib/utils"
import {
  hasComposerContent,
  type ComposerSegment,
  type ParticipantMention,
} from "@/lib/workbench/composer-mentions"
import { MemberIcon } from "./group-thread"

type Draft = ComposerSegment<ParticipantMention>[]
export function GroupComposer({
  members,
  send,
  add,
  create,
}: {
  members: Member[]
  send: GroupActions["send"]
  add?: () => void
  create: () => void
}) {
  const { t } = useI18n()
  const input = useRef<HTMLDivElement>(null)
  const editor = useRef<MentionEditorHandle<ParticipantMention>>(null)
  const [draft, setDraft] = useState<Draft>([])
  const [query, setQuery] = useState<string | null>(null)
  const [index, setIndex] = useState(0)
  const [sending, setSending] = useState(false)
  const [menu, setMenu] = useState(false)
  const id = useId()
  const choices = members.filter((m) => m.display_name.toLowerCase().includes(query?.toLowerCase() ?? ""))
  const current = choices[index] ?? choices[0]
  const ready = hasComposerContent(draft) && !sending
  const [bar, width] = useElementWidth<HTMLDivElement>()
  const [measure, content] = useElementWidth<HTMLSpanElement>()
  // Always compare against the compact editor width, even after the action row moves down.
  const multiline =
    draft.some((p) => p.type === "text" && p.text.includes("\n")) ||
    (width > 0 && content > width - 57 - 16 - 88)
  function pick(member: Member) {
    editor.current?.replaceActiveTrigger({ kind: "participant", key: member.id, label: member.display_name })
    setQuery(null)
  }
  async function submit() {
    if (!ready) return
    const parts = draft.map(
      (seg): Part =>
        seg.type === "text"
          ? { type: "text", text: { text: seg.text } }
          : { type: "mention", mention: { participant_id: seg.mention.key } }
    )
    if (parts.some((p) => p.type === "mention" && !members.some((m) => m.id === p.mention.participant_id))) {
      toast.error(t("group.empty"))
      return
    }
    setSending(true)
    try {
      await send(parts)
      setDraft([])
      setQuery(null)
    } catch {
      toast.error(t("group.failed"))
    } finally {
      setSending(false)
    }
  }
  return (
    <div
      ref={bar}
      data-group-composer={multiline ? "multiline" : "pill"}
      className="relative flex w-full items-end"
    >
      <div aria-hidden className="pointer-events-none invisible absolute inset-x-0 h-0 overflow-hidden">
        <span ref={measure} className="inline-block w-max text-base leading-6 whitespace-pre md:text-reading">
          {draft.map((s, i) =>
            s.type === "text" ? (
              s.text
            ) : (
              <span key={i} className="mx-0.5 inline-block max-w-full px-2 text-sm leading-6 font-medium">
                @{s.mention.label}
              </span>
            )
          )}
        </span>
      </div>
      <Popover open={menu} onOpenChange={setMenu}>
        <PopoverTrigger
          render={
            <Button
              aria-label={t("group.more")}
              variant="ghost"
              size="icon"
              className={cn(
                "absolute z-10 transition-all duration-200 motion-reduce:transition-none",
                multiline ? "bottom-2 left-2 size-9" : "bottom-0 left-0 size-12",
                !multiline && GLASS_PILL_SURFACE
              )}
            />
          }
        >
          <PlusIcon className="size-5" />
        </PopoverTrigger>
        <PopoverContent side="top" align="start" sideOffset={10} className="w-56 gap-0.5 p-2">
          {add && (
            <Button
              variant="ghost"
              className="justify-start"
              onClick={() => {
                setMenu(false)
                add()
              }}
            >
              <UserRoundPlusIcon />
              {t("group.add")}
            </Button>
          )}
          <Button
            variant="ghost"
            className="justify-start"
            onClick={() => {
              setMenu(false)
              create()
            }}
          >
            <MessagesSquareIcon />
            {t("group.create")}
          </Button>
        </PopoverContent>
      </Popover>
      <div
        ref={input}
        data-group-input=""
        className={cn(
          GLASS_PILL_SURFACE,
          "relative flex min-w-0 flex-1 items-center transition-[border-radius,margin,padding] duration-200 ease-out motion-reduce:transition-none",
          multiline ? "ml-0 rounded-3xl pt-[17px] pb-[65px]" : "ml-[57px] h-12 rounded-full pr-[87px]"
        )}
      >
        <div className="relative w-full min-w-0">
          {!draft.length && (
            <span
              aria-hidden
              className="pointer-events-none absolute top-0 left-4 text-base leading-6 text-muted-foreground md:text-reading md:leading-6"
            >
              {t("group.message")}
            </span>
          )}
          <MentionEditor<ParticipantMention>
            ref={editor}
            segments={draft}
            onSegmentsChange={setDraft}
            disabled={sending}
            ariaLabel={t("group.message")}
            removeMentionLabel={(name) => t("group.remove", { name })}
            ariaExpanded={query !== null}
            ariaHasPopup="listbox"
            ariaActiveDescendant={query !== null && current ? id + current.id : undefined}
            className={cn(
              "min-h-6 py-0 pl-[15px] text-base leading-6 pointer-coarse:text-base md:text-reading md:leading-6",
              multiline ? "pr-4" : "pr-0"
            )}
            onAtTriggerChange={(value) => {
              setQuery(value?.query ?? null)
              setIndex(0)
            }}
            onKeyDown={(e) => {
              if (query !== null) {
                if (e.key === "Escape") {
                  e.preventDefault()
                  setQuery(null)
                  return
                }
                if (["ArrowUp", "ArrowDown"].includes(e.key) && choices.length) {
                  e.preventDefault()
                  setIndex((index + choices.length + (e.key === "ArrowDown" ? 1 : -1)) % choices.length)
                  return
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault()
                  if (current) pick(current)
                  return
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                void submit()
              }
            }}
          />
        </div>
        <div
          className={cn(
            "absolute flex items-center gap-1",
            multiline ? "right-2.5 bottom-2.5" : "right-1.5 bottom-1.5"
          )}
        >
          <Popover
            open={query !== null}
            onOpenChange={(open) => {
              if (!open) setQuery(null)
            }}
          >
            <PopoverTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-[34px]"
                  aria-label={t("group.mention")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (query === null) editor.current?.insertAtTrigger()
                  }}
                />
              }
            >
              <AtSignIcon className="size-5" />
            </PopoverTrigger>
            <PopoverContent
              side="top"
              anchor={input}
              alignOffset={multiline ? 0 : -57}
              align="start"
              sideOffset={64}
              initialFocus={false}
              finalFocus={false}
              className="max-h-[min(22rem,50dvh,var(--available-height))] w-80 max-w-[calc(100vw-1.75rem)] gap-1 overflow-y-auto p-3 shadow-lg"
            >
              <div className="px-3 py-2 font-medium">{t("group.members")}</div>
              <div role="listbox" aria-label={t("group.mention")}>
                {choices.map((m) => (
                  <Button
                    key={m.id}
                    id={id + m.id}
                    role="option"
                    aria-selected={current === m}
                    variant="ghost"
                    className={cn(
                      "h-12 w-full justify-start gap-3 px-3",
                      current === m && "bg-surface-raised"
                    )}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(m)}
                  >
                    <MemberIcon member={m} />
                    <span className="truncate">{m.display_name}</span>
                    <span className="ml-auto truncate font-normal text-muted-foreground">
                      {m.agent_label}
                    </span>
                  </Button>
                ))}
                {!choices.length && <p className="px-3 py-2 text-muted-foreground">{t("group.empty")}</p>}
              </div>
            </PopoverContent>
          </Popover>
          <Button
            size="icon"
            aria-label={t("group.send")}
            disabled={!ready}
            variant={ready ? "default" : "secondary"}
            className="size-[34px]"
            onClick={submit}
          >
            <ArrowUpIcon className="size-5" />
          </Button>
        </div>
      </div>
    </div>
  )
}
