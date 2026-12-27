"use client"

import { useEffect, useState, type ReactNode } from "react"
import { ArrowUpRightIcon, LockKeyholeIcon, MessagesSquareIcon, XIcon } from "lucide-react"
import { toast } from "sonner"
import { ApprovalDock } from "@/components/conversation/approval-dock"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { useIsMobile } from "@/hooks/use-mobile"
import type { GroupActions, InteractionDetail, Member, Reply, RoomView } from "@/lib/groups/model"
import { cn } from "@/lib/utils"
import { MemberIcon, interactionLabel } from "./group-thread"

export function GroupOverlay({
  title,
  children,
  close,
}: {
  title: ReactNode
  children: ReactNode
  close: () => void
}) {
  const mobile = useIsMobile()
  const onOpenChange = (open: boolean) => {
    if (!open) close()
  }
  const heading = "flex min-h-8 items-center gap-2.5 pr-9 text-base font-medium"
  if (mobile)
    return (
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          initialFocus={false}
          className="max-h-[90dvh] gap-3 overflow-y-auto rounded-t-card p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
        >
          <SheetTitle className={heading}>{title}</SheetTitle>
          {children}
        </SheetContent>
      </Sheet>
    )
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent initialFocus={false} className="max-h-[90dvh] gap-4 overflow-y-auto p-5">
        <DialogTitle className={heading}>{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}

// Mounted only while an authorized reader is viewing this exact request, preview or reply.
// Key the reader by the event/version so private data cannot flash on the next selection.
function PrivateRead<T>({
  load,
  children,
}: {
  load: (signal: AbortSignal) => Promise<T>
  children: (value: T) => ReactNode
}) {
  const { t } = useI18n()
  const [read] = useState(() => load)
  const [state, setState] = useState<{ value: T } | { error: true } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void read(signal).then(
      (value) => {
        if (!signal.aborted) setState({ value })
      },
      () => {
        if (!signal.aborted) setState({ error: true })
      }
    )
    return () => controller.abort()
  }, [read])
  if (!state || "error" in state)
    return (
      <p className="py-4 text-sm text-muted-foreground">{t(state ? "group.unavailable" : "group.loading")}</p>
    )
  return children(state.value)
}
export function GroupApproval({
  member,
  load,
  close,
  interactionId,
}: {
  member: Member
  load: (signal: AbortSignal) => Promise<InteractionDetail>
  close: () => void
  interactionId: string
}) {
  const { t } = useI18n()
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [data-slot="popover-content"], [role="menu"]'
        )
      )
        return
      event.preventDefault()
      close()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [close])
  return (
    <section
      data-group-approval=""
      aria-label={member.display_name}
      className="mb-3 flex max-h-[52dvh] flex-col"
    >
      <div className="flex shrink-0 items-center gap-2 px-1 py-1.5 text-sm motion-safe:animate-in motion-safe:fade-in">
        <MemberIcon member={member} />
        <span className="truncate font-medium">{member.display_name}</span>
        <span className="truncate text-muted-foreground">{member.agent_label}</span>
        <Button
          className="ml-auto shrink-0"
          size="icon-sm"
          variant="ghost"
          aria-label={t("common.close")}
          onClick={close}
        >
          <XIcon />
        </Button>
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain rounded-card">
        <PrivateRead load={load}>
          {(detail) =>
            detail.request.request_id !== interactionId ? (
              <p className="py-4 text-sm text-muted-foreground">{t("group.unavailable")}</p>
            ) : (
              <ApprovalDock
                shortcuts={false}
                className="[&_pre]:break-normal [&_pre]:wrap-anywhere"
                pending={[detail.request]}
                messages={detail.messages}
                agent={member.display_name}
                onOpenSlot={detail.onOpenSlot}
                onAnswer={async (id, option, input) => {
                  try {
                    await detail.onAnswer(id, option, input)
                    close()
                  } catch {
                    toast.error(t("group.failed"))
                  }
                }}
              />
            )
          }
        </PrivateRead>
      </div>
    </section>
  )
}

export function ReplyReview({
  room,
  reply,
  member,
  actions,
  forward,
  close,
}: {
  room: RoomView
  reply: Reply
  member: Member
  actions: GroupActions
  forward: boolean
  close: () => void
}) {
  const { t } = useI18n()
  const [confirm, setConfirm] = useState(forward)
  const [sending, setSending] = useState(false)
  const load = (signal: AbortSignal) => actions.reply(reply.delivery_id, signal)
  async function send(text: string) {
    if (!reply.can_forward || sending) return
    setSending(true)
    try {
      await actions.send([{ type: "text", text: { text } }], reply.delivery_id)
      close()
    } catch {
      toast.error(t("group.failed"))
      setSending(false)
    }
  }
  return (
    <GroupOverlay
      title={confirm ? t("group.forwardTitle", { name: room.title }) : t("group.viewReply")}
      close={close}
    >
      <PrivateRead load={load}>
        {(text) => (
          <>
            <div className="flex items-center gap-2 font-medium">
              <MemberIcon member={member} />
              {member.display_name}
            </div>
            <p className="rounded-3xl bg-card p-4 text-reading whitespace-pre-wrap wrap-anywhere">{text}</p>
            {confirm && (
              <div className="flex gap-2 leading-relaxed text-muted-foreground">
                <MessagesSquareIcon className="mt-1 size-4 shrink-0" />
                {t("group.disclose")}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={close}>
                {t("group.cancel")}
              </Button>
              {reply.can_forward && (
                <Button disabled={sending} onClick={() => (confirm ? void send(text) : setConfirm(true))}>
                  {t(confirm ? "group.confirm" : "group.forward")}
                </Button>
              )}
            </div>
          </>
        )}
      </PrivateRead>
    </GroupOverlay>
  )
}

function Preview({ member, actions }: { member: Member; actions: GroupActions }) {
  const { t } = useI18n()
  const load = (signal: AbortSignal) => actions.preview(member.id, signal)
  return (
    <div className="space-y-4 border-t border-border pt-5">
      <div className="text-sm font-medium text-muted-foreground">{t("group.preview")}</div>
      <div className="flex items-center gap-3">
        <MemberIcon member={member} />
        <div className="min-w-0">
          <div className="truncate font-medium">{member.display_name}</div>
          <div className="truncate text-sm text-muted-foreground">{member.agent_label}</div>
        </div>
      </div>
      <PrivateRead load={load}>
        {(text) => <p className="text-reading whitespace-pre-wrap wrap-anywhere">{text}</p>}
      </PrivateRead>
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <LockKeyholeIcon className="size-3.5" />
        {t("group.private")}
      </p>
      {member.can_open_session && (
        <Button variant="outline" className="w-full" onClick={() => actions.openSession(member.id)}>
          {t("group.open")}
          <ArrowUpRightIcon />
        </Button>
      )}
    </div>
  )
}

export function MemberPanel({
  room,
  memberId,
  actions,
  select,
  close,
}: {
  room: RoomView
  memberId?: string
  actions: GroupActions
  select: (id: string) => void
  close: () => void
}) {
  const { t } = useI18n()
  const mobile = useIsMobile()
  const current = room.members.find((m) => m.id === memberId && m.can_preview)
  const title = (
    <>
      {t("group.members")}
      <span className="text-sm font-normal text-muted-foreground">{room.members.length}</span>
    </>
  )
  const body = (
    <>
      <div className="mb-5 flex flex-col gap-1">
        {room.members.map((m) => {
          const pending = room.rows.find(
            (r) => r.kind === "interaction" && r.sender === m.id && r.interaction.status === "pending"
          )
          const status =
            pending?.kind === "interaction"
              ? t(`group.${interactionLabel(pending.interaction)}`)
              : (m.activity?.label ??
                (m.id === room.self
                  ? t("group.me")
                  : room.orchestration.leader_participant_id === m.id
                    ? t("group.leader")
                    : ""))
          const row = (
            <>
              <MemberIcon member={m} />
              <span className="max-w-1/2 truncate">{m.display_name}</span>
              <span className="ml-auto truncate font-normal text-muted-foreground">{status}</span>
            </>
          )
          const css = "flex h-12 w-full items-center justify-start gap-3 px-3 text-sm font-medium"
          return m.can_preview ? (
            <Button
              key={m.id}
              variant="ghost"
              className={cn(css, m === current && "bg-card")}
              onClick={() => select(m.id)}
            >
              {row}
            </Button>
          ) : (
            <div key={m.id} className={css}>
              {row}
            </div>
          )
        })}
      </div>
      {current && <Preview key={current.id} member={current} actions={actions} />}
    </>
  )
  if (mobile)
    return (
      <GroupOverlay title={title} close={close}>
        {body}
      </GroupOverlay>
    )
  return (
    <aside className="flex h-full flex-col px-4">
      <div className="desktop-drag flex h-14 shrink-0 items-center gap-2 font-medium">
        {title}
        <Button
          variant="ghost"
          size="icon-sm"
          className="desktop-no-drag ml-auto"
          aria-label={t("common.close")}
          onClick={close}
        >
          <XIcon />
        </Button>
      </div>
      <div className="min-h-0 overflow-y-auto py-3">{body}</div>
    </aside>
  )
}
