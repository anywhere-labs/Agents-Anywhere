"use client"

import { CheckCheckIcon, CheckIcon, MessageCircleQuestionIcon, ShieldCheckIcon } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { ArtifactBubble } from "./group-artifacts"
import { groupError } from "@/lib/groups/membership"
import { UserAvatar } from "@/components/console/user-avatar"
import { useI18n } from "@/components/i18n-provider"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Button } from "@/components/ui/button"
import { Marker, MarkerContent } from "@/components/ui/marker"
import { Message, MessageContent, MessageFooter, MessageHeader } from "@/components/ui/message"
import { AgentIcon } from "@/components/workbench/agent-icon"
import {
  interactionTarget,
  type Member,
  type GroupActions,
  type Part,
  type RequestStatus,
  type RoomView,
} from "@/lib/groups/model"
import { cn } from "@/lib/utils"

export function MemberIcon({ member }: { member: Member }) {
  return member.kind === "agent" ? (
    <AgentIcon agent={member.agent ?? ""} name={member.display_name} className="size-5" />
  ) : (
    <UserAvatar user={member} className="size-6" />
  )
}

function GroupBubble({ parts, mine }: { parts: Part[]; mine: boolean }) {
  const text = useRef<HTMLDivElement>(null)
  const [single, setSingle] = useState(true)
  useLayoutEffect(() => {
    const node = text.current
    if (!node) return
    // Measure the actual text box (including inline chips) when fonts, dock or viewport change.
    const measure = () =>
      setSingle(node.getBoundingClientRect().height <= parseFloat(getComputedStyle(node).lineHeight) * 1.45)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const pill = single && !parts.some((part) => part.type === "text" && part.text.text.includes("\n"))
  return (
    <Bubble align={mine ? "end" : "start"} variant="secondary" className="max-w-[90%] md:max-w-[82%]">
      <BubbleContent
        data-user-bubble-shape={pill ? "pill" : "multiline"}
        className={cn(
          "border-0 px-4.5 py-2.5 text-reading whitespace-pre-wrap text-foreground",
          mine ? "bg-surface-raised!" : "bg-card!",
          pill ? "rounded-full" : "rounded-3xl"
        )}
      >
        <div ref={text} className="leading-[1.7] [overflow-wrap:anywhere]">
          {parts.map((part, i) =>
            part.type === "text" ? (
              part.text.text
            ) : (
              <span
                key={i}
                className="inline-block max-w-full rounded-full bg-foreground/8 px-2 align-baseline text-sm leading-6 font-medium"
              >
                @{part.mention.display_name}
              </span>
            )
          )}
        </div>
      </BubbleContent>
    </Bubble>
  )
}

export function interactionLabel(ix: RequestStatus) {
  if (ix.status === "pending") return ix.can_open_interaction ? ix.role : "waiting"
  if (ix.status !== "resolved") return "expired"
  return ix.result_code === "resolved" ? "resolved" : "statusUnknown"
}
function InteractionState({
  ix,
  open,
  expanded,
}: {
  ix: RequestStatus
  open?: () => void
  expanded: boolean
}) {
  const { t } = useI18n()
  const pending = ix.status === "pending"
  if (pending && !open)
    return (
      <span data-group-request={ix.status} className="pl-1 text-sm text-muted-foreground">
        {t("group.waiting")}
      </span>
    )
  const Icon = pending ? (ix.role === "question" ? MessageCircleQuestionIcon : ShieldCheckIcon) : CheckIcon
  return (
    <div
      data-group-request={ix.status}
      className={cn(
        "flex w-fit max-w-full items-center gap-2 text-sm",
        pending && open ? "rounded-full bg-card py-1.5 pr-1.5 pl-4" : "text-muted-foreground"
      )}
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span>{t(`group.${interactionLabel(ix)}`)}</span>
      {pending && open && (
        <Button
          variant="outline"
          size="sm"
          className="ml-2 h-9 md:h-8"
          aria-expanded={expanded}
          onClick={open}
        >
          {t("group.details")}
        </Button>
      )}
    </div>
  )
}
export function GroupThread({
  room,
  onInteraction,
  expandedEvent,
  onReply,
  onPreview,
  actions,
  onArtifacts,
}: {
  actions: GroupActions
  onArtifacts: () => void
  room: RoomView
  onInteraction: (id: string) => void
  expandedEvent?: string
  onReply: (id: string, forward: boolean) => void
  onPreview: (id: string) => void
}) {
  const { t, locale } = useI18n()
  const roster = new Map(room.members.map((m) => [m.id, m]))
  const clock = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hour12: false })
  const [loading, load] = useState(false)
  const fail = (err: unknown) => toast.error(t(groupError(err)))
  return (
    <div
      className="mx-auto flex w-full max-w-[720px] flex-col gap-5 py-5 md:gap-6"
      role="log"
      aria-label={room.title}
    >
      {room.hasEarlier && (
        <Button
          variant="ghost"
          className="self-center text-xs text-muted-foreground"
          disabled={loading}
          onClick={() => {
            load(true)
            void actions
              .earlier()
              .catch(fail)
              .finally(() => load(false))
          }}
        >
          {t("group.earlier")}
        </Button>
      )}
      {room.rows.map((row) => {
        if (row.kind === "notice")
          return (
            <Marker key={row.id} className="justify-center text-center text-xs">
              <MarkerContent>{row.label}</MarkerContent>
            </Marker>
          )
        const author =
          row.kind === "message"
            ? row.author
            : (roster.get(row.sender) ?? {
                kind: "agent" as const,
                id: row.sender,
                display_name: t("group.engine"),
              })
        const mine = row.sender === room.self
        const compact = row.kind === "interaction" && row.interaction.status !== "pending"
        const grouped = row.kind === "message" && row.compact
        return (
          <Message
            key={row.id}
            align={mine ? "end" : "start"}
            className={cn("gap-2.5 md:gap-3", grouped && "-mt-3 md:-mt-4")}
          >
            {!mine && (
              <div className="flex size-7 shrink-0 items-center justify-center">
                {grouped ? null : author.can_preview ? (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={author.display_name}
                    onClick={() => onPreview(author.id)}
                  >
                    <MemberIcon member={author} />
                  </Button>
                ) : (
                  <MemberIcon member={author} />
                )}
              </div>
            )}
            <MessageContent className={cn("gap-1.5", compact && "flex-row flex-wrap items-center gap-3")}>
              {!mine && !grouped && (
                <MessageHeader className="gap-2.5 px-1 pt-1">
                  <span className="text-sm text-foreground">{author.display_name}</span>
                  {!compact && Number.isFinite(Date.parse(row.created_at)) && (
                    <time className="font-normal tabular-nums" dateTime={row.created_at}>
                      {clock.format(new Date(row.created_at))}
                    </time>
                  )}
                </MessageHeader>
              )}
              {row.kind === "interaction" ? (
                <InteractionState
                  ix={row.interaction}
                  expanded={expandedEvent === row.id}
                  open={interactionTarget(row.id, row.interaction) ? () => onInteraction(row.id) : undefined}
                />
              ) : (
                <>
                  {row.forwarded && (
                    <span className="px-1 text-xs text-muted-foreground">
                      {t("group.from", { name: row.forwarded })}
                    </span>
                  )}
                  {row.parts.length > 0 && <GroupBubble parts={row.parts} mine={mine} />}
                  {row.files.map((file) => (
                    <ArtifactBubble key={file.id} item={file} open={onArtifacts} />
                  ))}
                </>
              )}
              {mine && row.kind === "message" && row.delivered && (
                <MessageFooter className="gap-1 font-normal">
                  <CheckCheckIcon className="size-3.5" />
                  {t("group.delivered")}
                </MessageFooter>
              )}
              {row.kind === "message" &&
                row.replies.map((reply) => {
                  const source = roster.get(reply.participant_id)
                  if (!source || !reply.can_preview) return null
                  return (
                    <MessageFooter
                      key={reply.delivery_id}
                      className="flex-wrap gap-x-3 gap-y-1 px-1 text-sm font-normal"
                    >
                      <span>{t("group.unshared", { name: source.display_name })}</span>
                      <Button
                        variant="link"
                        size="sm"
                        className="h-7 px-0"
                        onClick={() => onReply(reply.delivery_id, false)}
                      >
                        {t("group.viewReply")}
                      </Button>
                      {reply.can_forward && (
                        <Button
                          variant="link"
                          size="sm"
                          className="h-7 px-0"
                          onClick={() => onReply(reply.delivery_id, true)}
                        >
                          {t("group.forward")}
                        </Button>
                      )}
                    </MessageFooter>
                  )
                })}
              {row.kind === "message" &&
                row.receipts.map((d) => {
                  if (
                    !["offline_queued", "deferred", "paused_e2ee", "failed", "expired", "cancelled"].includes(
                      d.status
                    )
                  )
                    return null
                  const error = groupError(Error(d.error_code || ""))
                  const reason = error === "group.failed" ? groupError(Error(d.reason_code || "")) : error
                  return (
                    <MessageFooter key={d.id} className="gap-2 flex-wrap font-normal">
                      {roster.get(d.target_participant_id)?.display_name} ·{" "}
                      {t(
                        reason !== "group.failed"
                          ? reason
                          : d.status === "cancelled"
                            ? "group.archived"
                            : d.status === "offline_queued"
                              ? "group.disconnected"
                              : d.status === "paused_e2ee"
                                ? "group.e2ee"
                                : d.status === "deferred"
                                  ? "group.queued"
                                  : "group.undelivered"
                      )}
                      {d.retry_after &&
                        Number.isFinite(Date.parse(d.retry_after)) &&
                        t("group.retryAt", { time: clock.format(new Date(d.retry_after)) })}
                      {(["retry", "cancel"] as const).map(
                        (action) =>
                          d.allowed_actions?.includes(action) &&
                          d.version != null && (
                            <Button
                              key={action}
                              size="xs"
                              variant="link"
                              onClick={() => actions.receipt(d.id, action).catch(fail)}
                            >
                              {t(action === "retry" ? "group.retry" : "group.cancelDelivery")}
                            </Button>
                          )
                      )}
                    </MessageFooter>
                  )
                })}
            </MessageContent>
          </Message>
        )
      })}
    </div>
  )
}
