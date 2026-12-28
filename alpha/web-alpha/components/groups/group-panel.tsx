"use client"

import { useState } from "react"
import {
  ArrowUpRightIcon,
  AudioLinesIcon,
  BotIcon,
  ChevronRightIcon,
  LayersIcon,
  LockKeyholeIcon,
  MessagesSquareIcon,
  PlusIcon,
  SettingsIcon,
  ShieldCheckIcon,
  UserRoundIcon,
} from "lucide-react"
import { CliGuide } from "@/components/orches/cli-guide"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { groupError } from "@/lib/groups/membership"
import { SidePanel } from "@/components/conversation/side-panel"
import { SessionWorkspace } from "@/components/conversation/session-workspace"
import { useI18n } from "@/components/i18n-provider"
import { Avatar, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { AgentIcon } from "@/components/workbench/agent-icon"
import type { GroupActions, Member, RoomView } from "@/lib/groups/model"
import { cn } from "@/lib/utils"
import { ArtifactTab, RecentArtifacts } from "./group-artifacts"
import { GroupSettings, OwnerMark } from "./group-settings"
import { MemberIcon } from "./group-thread"

export function GroupAvatarGroup({
  members,
  limit,
  large = false,
}: {
  members: readonly Member[]
  limit: number
  large?: boolean
}) {
  if (!members.length) return <MessagesSquareIcon />
  const remaining = members.length - limit
  return (
    <AvatarGroup aria-hidden className={large ? "-space-x-1.5" : "-space-x-1"}>
      {members.slice(0, limit).map((member, index) => (
        <Avatar key={member.id} size={large ? "default" : "sm"} className="after:border-0">
          {member.kind === "human" && member.avatar && (
            <AvatarImage src={member.avatar} alt="" referrerPolicy="no-referrer" />
          )}
          {/* Center each mark in the area left visible by the next avatar and its ring. */}
          <AvatarFallback className={cn("text-foreground uppercase", index < members.length - 1 && "pr-1.5")}>
            {member.kind === "agent" ? (
              <AgentIcon
                agent={member.agent ?? ""}
                name={member.display_name}
                className={large ? "size-[18px]" : "size-3.5"}
              />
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

type ViewProps = { room: RoomView; actions: GroupActions; add?: () => void }
type Tab = { id: string; invite?: boolean }

function Home({ room, actions, open, add }: ViewProps & { open: (id: string, invite?: boolean) => void }) {
  const { t } = useI18n()
  const devices = useOptionalWorkbench()?.devices
  const needsCli = new Set<string>()
  for (const row of room.rows) {
    if (row.kind !== "message") continue
    for (const receipt of row.receipts) {
      const id = receipt.target_participant_id
      const needsInstall = [receipt.error_code, receipt.reason_code].some(
        (code) => code && groupError(Error(code)) === "group.cliRequired"
      )
      if (needsInstall) needsCli.add(id)
      else if (
        receipt.status === "delivered" || receipt.status === "replied" || receipt.status === "steered" ||
        receipt.execution_status === "running" || receipt.execution_status === "completed"
      ) needsCli.delete(id)
    }
  }
  const agents = room.members.filter((m) => m.kind === "agent")
  const people = room.members.filter((m) => m.kind === "human")
  const section = (
    Icon: typeof BotIcon,
    title: string,
    count: number,
    action: string,
    onClick?: () => void,
    more = false
  ) => (
    <div className="flex items-center justify-between h-8 pl-2">
      <h3 className="flex gap-1.5 items-center text-xs font-medium text-muted-foreground">
        <Icon className="size-3.5" strokeWidth={1.6} />
        {title}
        <span className="tabular-nums font-normal text-muted-foreground/75">{count}</span>
      </h3>
      {onClick && (
        <Button
          onClick={onClick}
          variant="ghost"
          size="sm"
          className="gap-1 px-2 text-xs font-normal text-muted-foreground"
        >
          {!more && <PlusIcon className="size-3.5" />}
          {action}
          {more && <ChevronRightIcon className="size-3.5" />}
        </Button>
      )}
    </div>
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] px-4 pt-3 pb-5">
      <button
        type="button"
        aria-label={t("group.settings")}
        onClick={() => open("settings")}
        className="flex shrink-0 flex-col gap-2.5 items-start rounded-2xl px-2 pt-2.5 pb-1.5 text-left transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <GroupAvatarGroup members={room.members} limit={4} large />
        <span className="flex w-full items-center gap-2.5">
          <span className="text-base font-medium truncate">{room.title}</span>
          <span className="text-xs shrink-0 text-muted-foreground">
            {t("group.count", { count: room.members.length })}
          </span>
          <span className="ml-auto shrink-0 flex items-center gap-1 text-muted-foreground text-xs">
            {t("group.settings")}
            <ChevronRightIcon className="size-3.5" />
          </span>
        </span>
      </button>
      <section className="shrink-0 space-y-1">
        {section(BotIcon, t("group.agents"), agents.length, t("group.shortAdd"), add)}
        <div className="divide-y divide-border/60">
          {agents.map((m) => {
            const device = devices?.find((d) => d.id === m.subject?.aap_session?.device_id)
            const waiting = room.rows.some(
              (row) =>
                row.kind === "interaction" && row.sender === m.id && row.interaction.status === "pending"
            )
            return (
              <div key={m.id}>
                <button
                  type="button"
                  disabled={!m.can_open_session}
                  className="flex h-[52px] items-center gap-2.5 px-2 text-left w-full text-sm enabled:hover:bg-surface-hover/60"
                  onClick={() => open(m.id)}
                >
                  <span className="size-6 shrink-0 flex items-center justify-center">
                    <MemberIcon member={m} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 font-medium">
                      <span className="truncate">{m.display_name}</span>
                      {m.is_leader && (
                        <span className="rounded-full shrink-0 bg-muted px-2 py-0.5 text-xs font-normal leading-none text-muted-foreground">
                          {t("group.leader")}
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground mt-0.5">{m.agent_label}</span>
                  </span>
                  <span className="flex max-w-[46%] text-xs items-center gap-1.5 text-muted-foreground">
                    {waiting ? (
                      <>
                        <ShieldCheckIcon className="size-3.5" />
                        {t("group.pendingMember")}
                      </>
                    ) : m.activity ? (
                      <>
                        <AudioLinesIcon className="size-3.5 shrink-0" />
                        <span className="truncate">{m.activity.label}</span>
                        <span className="tabular-nums">{m.activity.elapsed}</span>
                      </>
                    ) : m.offline ? (
                      t("group.disconnected")
                    ) : null}
                  </span>
                  {m.can_open_session && <ChevronRightIcon className="size-3.5 text-muted-foreground" />}
                </button>
                {device && device.orches_cli_installed !== true ? (
                  <div className="pb-2 pl-10 pr-2"><CliGuide device={device} /></div>
                ) : needsCli.has(m.id) ? (
                  <p className="pb-2 pl-10 text-xs text-muted-foreground">{t("group.cliRequired")}</p>
                ) : null}
              </div>
            )
          })}
        </div>
      </section>
      <section className="shrink-0 space-y-1">
        {section(
          UserRoundIcon,
          t("group.human"),
          people.length,
          t("group.shortInvite"),
          actions.invite ? () => open("settings", true) : undefined
        )}
        <div className="divide-y divide-border/60">
          {people.map((m) => (
            <div key={m.id} className="flex items-center gap-2.5 pl-2 pr-1 h-10 text-sm">
              <MemberIcon member={m} />
              <span className="flex items-center min-w-0 font-medium gap-1.5">
                <span className="truncate">{m.display_name}</span>
                {m.owner && <OwnerMark />}
              </span>
              {m.id === room.self && (
                <span className="shrink-0 text-xs text-muted-foreground">{t("group.me")}</span>
              )}
            </div>
          ))}
        </div>
      </section>
      <section className="shrink-0 space-y-1">
        {section(
          LayersIcon,
          t("group.recent"),
          room.artifacts.length,
          t("group.seeAll"),
          () => open("artifacts"),
          true
        )}
        <RecentArtifacts room={room} open={() => open("artifacts")} />
      </section>
    </div>
  )
}

export function useGroupPanel({ room, actions, add, mobile }: ViewProps & { mobile: boolean }) {
  const { t } = useI18n()
  const [tabs, update] = useState<Tab[]>([{ id: "home" }])
  const [active, select] = useState("home")
  const [visible, show] = useState(false)
  const members = new Map(
    room.members.filter((p) => p.can_open_session && p.subject?.aap_session).map((p) => [p.id, p])
  )
  const valid = tabs.filter(({ id }) => ["home", "settings", "artifacts"].includes(id) || members.has(id))
  if (valid.length !== tabs.length) update(valid.length ? valid : [{ id: "home" }])
  const activeId = valid.some((tab) => tab.id === active) ? active : (valid[0]?.id ?? "home")
  const open = (id = "home", invite = false) => {
    if (!tabs.some((tab) => tab.id === id)) {
      const next = [...tabs]
      const blank = next.findIndex((tab) => tab.id === "home")
      if (blank >= 0) next[blank] = { id, invite }
      else next.push({ id, invite })
      update(next)
    } else if (invite) update(tabs.map((tab) => (tab.id === id ? { id, invite } : tab)))
    select(id)
    show(true)
  }
  const drop = (ids: readonly string[]) => {
    const left = tabs.filter((tab) => !ids.includes(tab.id))
    if (!left.length) {
      show(false)
      update([{ id: "home" }])
      select("home")
      return
    }
    update(left)
    if (ids.includes(activeId)) select(left[0].id)
  }
  const icon = (id: string) => {
    const Icon = id === "settings" ? SettingsIcon : id === "artifacts" ? LayersIcon : MessagesSquareIcon
    const member = members.get(id)
    return member ? (
      <AgentIcon agent={member.agent ?? ""} className="size-3.5 shrink-0" />
    ) : (
      <Icon className="size-3.5 shrink-0" />
    )
  }
  const render = (id: string, isActive: boolean) => {
    if (!isActive) return null
    if (id === "home") return <Home room={room} actions={actions} open={open} add={add} />
    if (id === "settings")
      return <GroupSettings room={room} actions={actions} invite={!!tabs.find((tab) => tab.id === id)?.invite} />
    if (id === "artifacts") return <ArtifactTab room={room} retry={actions.retryArtifacts} />
    const target = members.get(id)?.subject?.aap_session
    if (!visible || !target) return null
    const openSession = () => actions.openSession(id)
    return (
      <div className="flex flex-1 min-h-0 flex-col">
        <SessionWorkspace
          key={JSON.stringify(target)}
          deviceId={target.device_id}
          sessionId={target.session_id}
          privateHint={{
            openSession,
            content: (
              <div className="mb-1 flex items-center justify-between gap-1 px-1 text-xs text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  <LockKeyholeIcon className="size-3.5 shrink-0" />
                  {t("group.private")}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="gap-1 px-1 text-xs font-normal"
                  onClick={openSession}
                >
                  {t("group.full")}
                  <ArrowUpRightIcon className="size-3.5" />
                </Button>
              </div>
            ),
          }}
        />
      </div>
    )
  }
  const panel = (
    <SidePanel
      sessionId={room.id}
      tunnelManager={null}
      device={null}
      control={null}
      messages={[]}
      activeId={activeId}
      onActivate={select}
      onNewTab={() => open()}
      onCloseTab={(id) => drop([id])}
      onCloseTabs={drop}
      onReorderTabs={(ids) => update(ids.map((id) => tabs.find((tab) => tab.id === id)!))}
      tabs={valid.map(({ id }) => ({
        id,
        kind: "blank",
        title:
          id === "settings"
            ? t("group.settings")
            : id === "artifacts"
              ? t("group.artifacts")
              : members.get(id)?.display_name,
      }))}
      onClose={() => show(false)}
      clearWinTitlebar={!mobile}
      customTabs={{ icon, render, busy: (id) => !!members.get(id)?.activity }}
      onOpenView={() => open()}
      onOpenPath={() => actions.openSession(activeId)}
      onOpenSubagent={() => actions.openSession(activeId)}
      onTerminal={() => actions.openSession(activeId)}
    />
  )
  return { visible, show, open, panel }
}
