"use client"

import {
  AudioLinesIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  MessagesSquareIcon,
} from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import { useI18n } from "@/components/i18n-provider"
import { Avatar, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { GlassPillGroup } from "@/components/ui/glass-pill"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useSidebar } from "@/components/ui/sidebar"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { Dock } from "@/components/workbench/dock"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { useElementWidth } from "@/hooks/use-element-width"
import {
  interactionTarget,
  type GroupActions,
  type GroupDirectory,
  type JoinChoice,
  type Member,
  type RoomView,
} from "@/lib/groups/model"
import { cn } from "@/lib/utils"
import { GroupComposer } from "./group-composer"
import { GroupApproval, MemberPanel, ReplyReview } from "./group-details"
import { CreateGroupDialog, GroupSettings } from "./group-dialogs"
import { GroupThread } from "./group-thread"

const membersWidth = { key: "aa.groups.member-width", initial: 330, min: 280, max: () => 520 }
type Overlay = "settings" | "add" | "create" | { kind: "reply"; id: string; forward: boolean }

function GroupAvatarGroup({ members, limit }: { members: readonly Member[]; limit: number }) {
  if (!members.length) return <MessagesSquareIcon />
  const remaining = members.length - limit
  return (
    <AvatarGroup aria-hidden className="-space-x-1">
      {members.slice(0, limit).map((member, index) => (
        <Avatar key={member.id} size="sm" className="after:border-0">
          {member.kind === "human" && member.avatar && (
            <AvatarImage src={member.avatar} alt="" referrerPolicy="no-referrer" />
          )}
          {/* Center each mark in the area left visible by the next avatar and its ring. */}
          <AvatarFallback className={cn("text-foreground uppercase", index < members.length - 1 && "pr-1.5")}>
            {member.kind === "agent" ? (
              <AgentIcon agent={member.agent ?? ""} name={member.display_name} className="size-3.5" />
            ) : (
              Array.from(member.display_name.trim())[0]
            )}
          </AvatarFallback>
        </Avatar>
      ))}
      {remaining > 0 && (
        <AvatarGroupCount className="min-w-fit px-1 text-xs tabular-nums">+{remaining}</AvatarGroupCount>
      )}
    </AvatarGroup>
  )
}

interface Props {
  room: RoomView
  directory: GroupDirectory
  actions: GroupActions
  create: (title: string, choices: JoinChoice[]) => Promise<void>
}
export function GroupConversation(props: Props) {
  return <GroupPane key={props.room.id} {...props} />
}
function GroupPane({ room, directory, actions, create }: Props) {
  const { t } = useI18n()
  const { isMobile, state } = useSidebar()
  const [container, width] = useElementWidth<HTMLDivElement>()
  const [panel, setPanel] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [modal, setModal] = useState<Overlay | null>(null)
  const close = () => setModal((activeModal) => (activeModal === modal ? null : activeModal))
  const add = actions.add ? () => setModal("add") : undefined
  const active = room.members.find((m) => m.activity)
  const leader =
    room.members.find((m) => m.is_leader) ??
    room.members.find((m) => m.id === room.orchestration.leader_participant_id)
  const open = panel !== null
  const members = (
    <MemberPanel
      room={room}
      memberId={panel ?? undefined}
      actions={actions}
      select={setPanel}
      close={() => setPanel(null)}
    />
  )
  const row = modal && typeof modal === "object" ? room.rows.find((r) => r.id === modal.id) : undefined
  const [selection, select] = useState<{ id: string; key: string } | null>(null)
  const selectedRow = selection && room.rows.find((r) => r.id === selection.id)
  const target =
    selectedRow?.kind === "interaction" ? interactionTarget(selectedRow.id, selectedRow.interaction) : null
  const requester = target && room.members.find((m) => m.id === selectedRow?.sender)
  const showApproval = !!(selection && target && requester)
  if (selection && (!requester || JSON.stringify(target) !== selection.key)) select(null)

  const thread = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const viewport = thread.current
    if (!viewport || !selection) return
    const row = viewport
      .querySelector('[data-group-request] [aria-expanded="true"]')
      ?.closest('[data-slot="message"]')
    if (!row) return
    // Only move the thread when the expanding dock would cover the selected message.
    const keepVisible = () => {
      const gap = row.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom
      if (gap > 0) viewport.scrollTop += gap + 16
    }
    keepVisible()
    const observer = new ResizeObserver(keepVisible)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [selection])
  const reply = row?.kind === "message" ? row.reply : undefined
  const author = room.members.find((m) => m.id === reply?.participant_id)
  const overlay = width < 520 + membersWidth.min
  return (
    <div ref={container} data-group-room={room.id} className="relative flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header
          className={cn(
            "desktop-drag relative flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4",
            (!open || overlay) && "desktop-win-header-end",
            (isMobile || state === "collapsed") && "desktop-mac-collapsed-clearance"
          )}
        >
          <SidebarReopen />
          <div className="desktop-no-drag flex min-w-0 items-center">
            <Button
              variant="ghost"
              className="h-10 px-1.5"
              aria-label={t("group.members")}
              aria-pressed={open}
              onClick={() => setPanel(open ? null : "")}
            >
              <GroupAvatarGroup members={room.members} limit={isMobile ? 2 : 3} />
            </Button>
            <Button
              variant="ghost"
              className="h-10 min-w-0 shrink gap-1.5 px-1.5 text-base font-medium"
              onClick={() => setModal("settings")}
            >
              <span className="truncate">{room.title}</span>
              <ChevronDownIcon className="size-3.5 text-muted-foreground" />
            </Button>
          </div>
          <GlassPillGroup className="ml-auto" aria-label={t("group.more")}>
            <Popover open={more} onOpenChange={setMore}>
              <PopoverTrigger render={<Button size="icon-sm" variant="ghost" aria-label={t("group.more")} />}>
                <EllipsisIcon />
              </PopoverTrigger>
              <PopoverContent align="end" className="w-48 gap-0.5 p-2">
                {(["settings", ...(add ? ["add" as const] : []), "create"] as const).map((key) => (
                  <Button
                    key={key}
                    variant="ghost"
                    className="justify-start"
                    onClick={() => {
                      setMore(false)
                      setModal(key)
                    }}
                  >
                    {t(`group.${key}`)}
                  </Button>
                ))}
              </PopoverContent>
            </Popover>
          </GlassPillGroup>
        </header>
        <div
          ref={thread}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-3.5 md:px-8"
        >
          <div className="my-auto">
            <GroupThread
              room={room}
              expandedEvent={selection?.id}
              onInteraction={(id) => {
                const r = room.rows.find((r) => r.id === id)
                const next = r?.kind === "interaction" && interactionTarget(id, r.interaction)
                if (next) select({ id, key: JSON.stringify(next) })
              }}
              onPreview={setPanel}
              onReply={(id, forward) => setModal({ kind: "reply", id, forward })}
            />
          </div>
        </div>
        <div className="shrink-0 px-3.5 pb-[max(1rem,env(safe-area-inset-bottom))] md:px-8 md:pb-7">
          <div className="mx-auto max-w-[720px]">
            {showApproval && (
              <GroupApproval
                key={selection.key}
                member={requester}
                interactionId={target.interaction_id}
                close={() => select((current) => (current === selection ? null : current))}
                load={(signal) => actions.interaction(target, signal)}
              />
            )}
            <div className="mx-auto max-w-[600px]">
              {!showApproval && active?.activity && (
                <Button
                  variant="ghost"
                  data-group-activity=""
                  className="mb-1.5 w-full justify-start gap-2 px-2 font-normal text-muted-foreground"
                  disabled={!active.can_preview}
                  onClick={() => setPanel(active.id)}
                >
                  <AudioLinesIcon />
                  <span className="truncate font-medium text-foreground">{active.display_name}</span>
                  <span className="truncate">{active.activity.label}</span>
                  <span className="ml-auto text-xs tabular-nums">{active.activity.elapsed}</span>
                  <ChevronRightIcon className="size-3.5" />
                </Button>
              )}
              <GroupComposer
                members={room.members}
                leaderName={leader?.display_name}
                send={actions.send}
                add={add}
                create={() => setModal("create")}
              />
            </div>
          </div>
        </div>
      </div>
      {isMobile ? (
        open && members
      ) : (
        <Dock
          open={open}
          spec={membersWidth}
          overlay={overlay}
          cap={overlay ? width : width - 520}
          resizeLabel={t("group.resize")}
          resizeTitle={t("group.resize")}
        >
          {members}
        </Dock>
      )}
      {modal === "settings" && (
        <GroupSettings room={room} actions={actions} close={close} add={() => setModal("add")} />
      )}
      {modal === "create" && <CreateGroupDialog directory={directory} close={close} onSubmit={create} />}
      {modal === "add" && actions.add && (
        <CreateGroupDialog
          addingTo={room}
          directory={directory}
          close={close}
          onSubmit={(_, choices) => actions.add!(choices)}
        />
      )}
      {typeof modal === "object" &&
        modal?.kind === "reply" &&
        reply &&
        author?.can_preview &&
        (!modal.forward || reply.can_forward) && (
          <ReplyReview
            key={reply.delivery_id}
            room={room}
            reply={reply}
            member={author}
            actions={actions}
            forward={modal.forward}
            close={close}
          />
        )}
    </div>
  )
}
