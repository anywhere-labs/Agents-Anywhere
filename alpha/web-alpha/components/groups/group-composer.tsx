"use client"

import { ArrowUpIcon, AtSignIcon, PlusIcon, UserRoundPlusIcon, MessagesSquareIcon } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { toast } from "sonner"
import { MentionEditor, type MentionEditorHandle } from "@/components/conversation/mention-editor"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { GLASS_PILL_SURFACE } from "@/components/ui/glass-pill"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { groupError } from "@/lib/groups/membership"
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
  leaderName,
  send,
  add,
  create,
}: {
  members: Member[]
  leaderName?: string
  send: GroupActions["send"]
  add?: () => void
  create: () => void
}) {
  const { t } = useI18n()
  const bar = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLDivElement>(null)
  const placeholder = leaderName ? t("group.messageLeader", { name: leaderName }) : t("group.message")
  const editor = useRef<MentionEditorHandle<ParticipantMention>>(null)
  const [draft, setDraft] = useState<Draft>([])
  const [query, setQuery] = useState<string | null>(null)
  const [index, setIndex] = useState(0)
  const [sending, setSending] = useState(false)
  const [menu, setMenu] = useState(false)
  const id = useId()
  const search = query?.toLowerCase() ?? ""
  const choices = members.filter(
    (m) => m.display_name.toLowerCase().includes(search) || m.handle?.toLowerCase().includes(search)
  )
  const current = choices[index] ?? choices[0]
  const ready = hasComposerContent(draft) && !sending
  const [multiline, setMultiline] = useState(false)

  // Use the rendered editor height so soft wraps, inline mentions and manual line breaks agree.
  useEffect(() => {
    const node = input.current
    if (!node) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setMultiline(entry.contentRect.height > parseFloat(getComputedStyle(node).lineHeight) * 1.5)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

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
    } catch (error) {
      toast.error(t(groupError(error)))
    } finally {
      setSending(false)
    }
  }
  return (
    <div
      ref={bar}
      data-group-composer={multiline ? "multiline" : "pill"}
      className="flex w-full items-end gap-[9px]"
    >
      <Popover open={menu} onOpenChange={setMenu}>
        <PopoverTrigger
          render={
            <Button
              aria-label={t("group.more")}
              variant="ghost"
              size="icon"
              className={cn("size-12", GLASS_PILL_SURFACE)}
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
          "relative flex min-h-12 min-w-0 flex-1 items-center py-[11px] leading-6 transition-[corner-shape] duration-200 motion-reduce:transition-none",
          // Let MentionEditor hide the hint during IME composition and reserve the same action inset as the text.
          "**:data-[slot=composer-placeholder]:right-[87px] **:data-[slot=composer-placeholder]:py-0 **:data-[slot=composer-placeholder]:pr-0 **:data-[slot=composer-placeholder]:leading-6 max-md:**:data-[slot=composer-placeholder]:text-base",
          multiline ? "rounded-[24px]" : "rounded-full"
        )}
      >
        <MentionEditor<ParticipantMention>
          ref={editor}
          segments={draft}
          onSegmentsChange={setDraft}
          disabled={sending}
          placeholder={draft.length ? undefined : placeholder}
          ariaLabel={placeholder}
          removeMentionLabel={(name) => t("group.remove", { name })}
          ariaExpanded={query !== null}
          ariaHasPopup="listbox"
          ariaActiveDescendant={query !== null && current ? id + current.id : undefined}
          className="mr-[87px] max-h-[calc(10rem-1.5rem)] min-h-6 min-w-0 overflow-y-auto overscroll-contain py-0 pr-0 pl-4 text-base leading-6 pointer-coarse:text-base md:text-reading md:leading-6"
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
        <div className="absolute right-1.5 bottom-1.5 flex items-center gap-1">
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
              anchor={bar}
              align="end"
              sideOffset={10}
              initialFocus={false}
              finalFocus={false}
              className="max-h-[min(22rem,50dvh,var(--available-height))] w-(--anchor-width) max-w-(--anchor-width) gap-1 overflow-y-auto p-3 shadow-lg md:w-80"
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
